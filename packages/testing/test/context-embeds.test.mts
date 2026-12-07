import { ActionRow, Button, Command, type CommandContext, Declare, Embed, MessageFlags } from 'seyfert';
import { ButtonStyle } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { mockCommandContext, mockComponentContext, rendered } from '../src';
import { createMockBot } from '../src/bot/bot';
import { apiUser } from '../src/bot/payloads';
import { mockWorld } from '../src/bot/world';

describe('context accessors and rendered readers', () => {
	test('lastEmbed / lastEmbeds normalize Embed builders, throw when missing, and work on component contexts', async () => {
		const ctx = mockCommandContext();
		expect(() => ctx.lastEmbed()).toThrow(/no responses were captured/);

		await ctx.write({ content: 'plain text' });
		expect(() => ctx.lastEmbed()).toThrow(/no embeds/);
		expect(ctx.lastEmbeds()).toEqual([]);

		await ctx.write({ embeds: [{ title: 'A' }, new Embed().setTitle('Reopen').setDescription('are you sure?')] });
		expect(ctx.lastEmbeds().map(embed => embed.title)).toEqual(['A', 'Reopen']);
		expect(ctx.lastEmbed(1).description).toBe('are you sure?');
		expect(() => ctx.lastEmbed(3)).toThrow(/out of range/);

		const comp = mockComponentContext();
		await comp.write({ embeds: [new Embed().setDescription('from a button')] });
		expect(comp.lastEmbed().description).toBe('from a button');
	});

	test('rendered embed reader matches normalized fields, RegExp patterns, absence via all, and DispatchResult', async () => {
		const ctx = mockCommandContext();
		await ctx.write({ content: 'no embed' });
		expect(() => rendered(ctx).get.embed()).toThrow(/matched none of \d+ embeds/);
		expect(rendered(ctx).all.embed({ contains: /anything/ })).toHaveLength(0);

		await ctx.write({
			embeds: [
				new Embed()
					.setTitle('Order #12')
					.setDescription('shipped today')
					.setFooter({ text: 'logistics' })
					.addFields({ name: 'state', value: 'reopened' }),
			],
		});
		expect(rendered(ctx).get.embed({ title: /Order/, description: /shipped/, footer: 'logistics' }).title).toBe(
			'Order #12',
		);
		rendered(ctx).get.embed({ contains: /reopened/ });
		rendered(ctx).get.embed({ field: { name: 'state', value: /reopen/ } });
		expect(rendered(ctx).all.embed({ contains: /currently owned by/ })).toHaveLength(0);
		expect(() => rendered(ctx).get.embed({ contains: /needle/ })).toThrow(/\/needle\//);

		@Declare({ name: 'card', description: 'replies with an embed and button' })
		class CardCommand extends Command {
			async run(c: CommandContext) {
				await c.write({
					embeds: [new Embed().setTitle('Card').setDescription('body text')],
					components: [
						new ActionRow<Button>().setComponents([
							new Button().setCustomId('sample:link:item-1').setLabel('Link').setStyle(ButtonStyle.Primary),
						]),
					],
				});
			}
		}
		const bot = await createMockBot({ commands: CardCommand });
		try {
			const res = await bot.slash({ name: 'card' });
			rendered(res).get.embed({ title: 'Card', description: /body/ });
			rendered(res).get.button({ customId: /sample:link/ });
		} finally {
			await bot.close();
		}
	});

	test('lastComponents and rendered component readers normalize builders, raw payloads, and selects', async () => {
		const ctx = mockCommandContext();
		await ctx.write({ content: 'no components' });
		expect(() => rendered(ctx).get.button()).toThrow(/matched none of \d+ buttons/);

		await ctx.write({
			components: [
				new ActionRow<Button>().setComponents([
					new Button().setCustomId('go').setLabel('Go').setStyle(ButtonStyle.Primary).setDisabled(true),
				]),
				{ type: 1, components: [{ type: 3, custom_id: 'pick', options: [{ label: 'Display c1', value: 'c1' }] }] },
			],
		});
		const [button] = ctx.lastComponents();
		expect(button).toMatchObject({ customId: 'go', label: 'Go', type: 2 });
		expect(rendered(ctx).get.button({ customId: 'go', disabled: true }).customId).toBe('go');
		expect(() => rendered(ctx).get.button('nope')).toThrow(/matched none of \d+ buttons/);
		rendered(ctx).get.select({ type: 'string', option: { label: /Display/, value: 'c1' } });

		const rawComponents = [
			new ActionRow<Button>()
				.setComponents([new Button().setCustomId('sample-action').setLabel('Run Action').setStyle(ButtonStyle.Success)])
				.toJSON(),
		];
		expect(rendered({ components: rawComponents }).get.button('sample-action').label).toBe('Run Action');
	});

	test('rendered message content reader matches objects and bare strings without matching embeds', async () => {
		const ctx = mockCommandContext();
		await ctx.write({ content: 'reopened record' });
		expect(rendered(ctx).get.message({ content: /reopened/ }).content).toBe('reopened record');
		expect(() => rendered(ctx).get.message({ content: 'closed' })).toThrow(/matched none of \d+ messages/);

		const bare = mockCommandContext();
		await bare.write('bare string reply');
		rendered(bare).get.message({ content: /bare/ });

		const noContent = mockCommandContext();
		await noContent.write({ embeds: [{ title: 'x' }] });
		expect(() => rendered(noContent).get.message({ content: /x/ })).toThrow(/matched none of \d+ messages/);
	});

	test('rendered and all* readers span all responses while last* readers stay on the last response', async () => {
		const ctx = mockCommandContext();
		await ctx.write({
			embeds: [{ title: 'First' }],
			components: [
				{ type: 1, components: [{ type: 3, custom_id: 'delete_item_menu', options: [] }] },
				{ type: 17, components: [{ type: 10, content: 'Page 1' }] },
			],
		});
		await ctx.write({
			components: [{ type: 17, components: [{ type: 10, content: 'Page 2' }] }],
		});

		expect(ctx.lastComponents()).toEqual([]);
		expect(ctx.allComponents().map(c => c.customId)).toContain('delete_item_menu');
		expect(ctx.allEmbeds().map(e => e.title)).toContain('First');
		expect(ctx.lastTexts()).toEqual(['Page 2']);
		expect(ctx.allTexts()).toEqual(['Page 1', 'Page 2']);
		expect(() => rendered(ctx).get.select('delete_item_menu')).not.toThrow();
		expect(() => rendered(ctx).get.embed({ title: 'First' })).not.toThrow();
		expect(
			rendered(ctx)
				.get.container({ content: /Page 2/ })
				.get.content().text,
		).toBe('Page 2');
	});

	test('Components V2 world views expose textDisplays, componentTypes, and flat interactive components', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'cv2-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'cv2-actor' }) });
		const channel = world.registerChannel(guild.id, { id: 'cv2-chan' });

		@Declare({ name: 'panel', description: 'v2 panel' })
		class Panel extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({
					flags: MessageFlags.IsComponentsV2,
					components: [
						{ type: 17, components: [{ type: 10, content: 'Welcome!' }] },
						{
							type: 9,
							components: [{ type: 10, content: 'Accessory section' }],
							accessory: { type: 2, style: 1, label: 'Accessory', custom_id: 'accessory' },
						},
						{ type: 1, components: [{ type: 2, style: 1, label: 'Click', custom_id: 'btn' }] },
					],
				});
			}
		}
		@Declare({ name: 'plain', description: 'plain' })
		class Plain extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'hi' });
			}
		}

		const bot = await createMockBot({ commands: [Panel, Plain], world });
		try {
			await bot.slash({ name: 'panel', guildId: guild.id, channel, user: actor.user });
			const v2 = bot.world.query.channel({ guildId: guild.id, id: 'cv2-chan' })?.lastMessage;
			expect(v2?.isComponentsV2).toBe(true);
			expect(v2?.textDisplays).toContain('Welcome!');
			expect(v2?.componentTypes).toEqual(expect.arrayContaining([17, 10, 1, 2]));
			expect(v2?.interactiveComponents.map(c => c.customId)).toEqual(expect.arrayContaining(['accessory', 'btn']));
			expect(v2?.component('Accessory')).toBeDefined();

			await bot.slash({ name: 'plain', guildId: guild.id, channel, user: actor.user });
			const classic = bot.world.query.channel({ guildId: guild.id, id: 'cv2-chan' })?.lastMessage;
			expect(classic?.isComponentsV2).toBe(false);
			expect(classic?.textDisplays).toEqual([]);
		} finally {
			await bot.close();
		}
	});

	test('light harness directs collector/fetch calls to createMockBot and supports non-enumerable interaction.modal', async () => {
		const ctx = mockCommandContext();
		const reply = (await ctx.write({ content: 'x' })) as { createComponentCollector(): unknown };
		expect(() => reply.createComponentCollector()).toThrow(/createMockBot/);
		expect(ctx.responses).toEqual([{ content: 'x' }]);
		expect(() => ctx.client.guilds.fetch('1')).toThrow(/createMockBot/);
		expect(() => ctx.client.channels.fetch('1')).toThrow(/createMockBot/);
		expect(() => ctx.client.users.fetch('1')).toThrow(/createMockBot/);
		expect(Object.keys(ctx)).not.toContain('interaction');

		await ctx.interaction.modal({
			custom_id: 'embed-create',
			title: 'New embed',
			components: [{ type: 1, components: [{ type: 4, custom_id: 'title', label: 'Title' }] }],
		});
		expect(ctx.modals).toHaveLength(1);
		expect(rendered(ctx).get.modal('embed-create').title).toBe('New embed');
		expect(rendered(ctx).get.input('title').label).toBe('Title');

		const shown: unknown[] = [];
		const replaceable = mockCommandContext();
		replaceable.interaction = {
			async modal(payload: unknown) {
				shown.push(payload);
			},
		};
		await replaceable.interaction.modal({ custom_id: 'mine' });
		expect(shown).toEqual([{ custom_id: 'mine' }]);
		expect(replaceable.modals).toEqual([]);
	});
});
