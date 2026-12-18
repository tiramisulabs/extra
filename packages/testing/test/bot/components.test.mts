import {
	ActionRow,
	Button,
	Command,
	type CommandContext,
	ComponentCommand,
	type ComponentContext,
	Declare,
	Label,
	MessageFlags,
	Modal,
	ModalCommand,
	type ModalContext,
	StringSelectMenu,
	type StringSelectMenuInteraction,
	StringSelectOption,
	TextInput,
} from 'seyfert';
import { ButtonStyle, ComponentType, TextInputStyle } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { createMockBot, Dispatch } from '../../src/bot/bot';
import { apiActionRow, apiButton, apiSelect, apiTextInput, apiUser } from '../../src/bot/payloads';
import { mockWorld } from '../../src/bot/world';
import { rendered } from '../../src/rendered-output';
import { ConfirmButton, seedGuildFixture } from './_setup';

const englishLang = { greeting: 'Hello!' };

declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof englishLang;
	}
}

describe('component flows', () => {
	test('clickButton and selectMenu reach collectors, expose component views, and accept component factories', async () => {
		const clicked: string[] = [];
		const selected: string[][] = [];

		@Declare({ name: 'panel', description: 'Posts button and select collectors' })
		class PanelCommand extends Command {
			async run(ctx: CommandContext) {
				const rows = [
					new ActionRow().setComponents([
						new Button().setCustomId('poll/yes').setLabel('Yes').setStyle(ButtonStyle.Primary),
					]),
					new ActionRow().setComponents([
						new StringSelectMenu()
							.setCustomId('pick')
							.setOptions([new StringSelectOption().setLabel('Red').setValue('red')]),
					]),
				];
				await ctx.write({ content: 'Vote now', components: rows });
				const message = await ctx.fetchResponse();
				const collector = message.createComponentCollector();
				collector.run('poll/yes', async interaction => {
					clicked.push(interaction.customId);
					await interaction.write({ content: 'Voted!' });
				});
				collector.run<StringSelectMenuInteraction>('pick', async interaction => {
					selected.push(interaction.values);
					await interaction.write({ content: `Picked ${interaction.values.join(',')}` });
				});
			}
		}

		const { world, guild, actor, channel } = seedGuildFixture('panel');
		world.registerMessage(channel.id, {
			id: 'panel-message',
			components: [apiActionRow(apiButton({ customId: 'confirm', label: 'Confirm', style: 'danger' }))],
		});

		await using bot = await createMockBot({ commands: [PanelCommand], components: [ConfirmButton], world });
		const panel = await bot.slash({ name: 'panel', guildId: guild.id, channel, user: actor.user });
		expect(panel.components.find(component => component.label === 'Yes')?.customId).toBe('poll/yes');
		expect(panel.components.find(component => component.customId === 'pick')?.type).toBe(3);

		const buttonResult = await bot.clickButton('poll/yes', { guildId: guild.id, channel, user: actor.user });
		expect(clicked).toEqual(['poll/yes']);
		expect(buttonResult.content).toBe('Voted!');

		const selectResult = await bot.selectMenu('pick', ['red'], {
			source: bot.world.query.channel({ id: channel.id })?.messages.find(m => m.content === 'Vote now')?.id,
			guildId: guild.id,
			channel,
			user: actor.user,
		});
		expect(selected).toEqual([['red']]);
		expect(selectResult.content).toBe('Picked red');

		const seededResult = await bot.clickButton('confirm', {
			source: 'panel-message',
			guildId: guild.id,
			channel,
			user: actor.user,
		});
		expect(rendered(seededResult).get.message().content).toBe('Confirmed!');

		const select = apiSelect({ customId: 'pick', placeholder: 'Choose', options: [{ label: 'One', value: '1' }] });
		const userSelect = apiSelect({ customId: 'who', type: 'user' });
		const input = apiTextInput({ customId: 'title', label: 'Title', style: 2 });
		expect(select).toMatchObject({
			type: 3,
			custom_id: 'pick',
			placeholder: 'Choose',
			options: [{ label: 'One', value: '1' }],
		});
		expect(userSelect).toMatchObject({ type: 5, custom_id: 'who' });
		expect(userSelect).not.toHaveProperty('options');
		expect(input).toMatchObject({ type: 4, custom_id: 'title', label: 'Title', style: 2 });
	});

	test('interaction replies are button sources, including owner-only ephemeral replies', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'reply-source-guild', everyonePermissions: ['ViewChannel'] });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'reply-source-owner' }) });
		const channel = world.registerChannel(guild.id);
		const other = world.registerMember(guild.id, { user: apiUser({ id: 'reply-source-other' }) });
		const row = new ActionRow().setComponents([
			new Button().setCustomId('reply-source-button').setLabel('Open').setStyle(ButtonStyle.Primary),
		]);

		@Declare({ name: 'public-source', description: 'Public button response' })
		class PublicSource extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'public button', components: [row] });
			}
		}

		@Declare({ name: 'private-source', description: 'Ephemeral button response' })
		class PrivateSource extends Command {
			async run(ctx: CommandContext) {
				await ctx.editOrReply({ content: 'private button', components: [row], flags: MessageFlags.Ephemeral });
			}
		}

		class ReplyButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'reply-source-button';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: 'opened' });
			}
		}

		await using bot = await createMockBot({
			commands: [PublicSource, PrivateSource],
			components: [ReplyButton],
			world,
		});
		const ownerActor = bot.actor({ member: actor, guildId: guild.id, channel });
		const otherActor = bot.actor({ member: other, guildId: guild.id, channel });

		await ownerActor.slash({ name: 'public-source' });
		const publicSource = bot.conversation({ userId: other.user.id, channelId: channel.id }).messages.at(-1);
		if (!publicSource) throw new Error('public response missing from world');
		expect(await otherActor.clickButton('reply-source-button', { source: publicSource.id })).toMatchObject({
			content: 'opened',
		});

		await ownerActor.slash({ name: 'private-source' });
		const privateSource = bot.conversation({ userId: actor.user.id, channelId: channel.id }).messages.at(-1);
		if (!privateSource) throw new Error('ephemeral response missing from owner world');
		expect(privateSource.visibility).toBe('ephemeral');
		expect(await ownerActor.clickButton('reply-source-button', { source: privateSource.id })).toMatchObject({
			content: 'opened',
		});
		await expect(otherActor.clickButton('reply-source-button', { source: privateSource.id })).rejects.toThrow(
			/ephemeral.*owner/,
		);
	});

	test('source validation, allowSyntheticSource, and missing-handler diagnostics', async () => {
		@Declare({ name: 'wrong-source', description: 'Posts unrelated components' })
		class WrongSourceCommand extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('other-confirm').setLabel('Other').setStyle(ButtonStyle.Primary),
				]);
				await ctx.write({ content: 'Wrong source', components: [row] });
			}
		}

		class PickComponent extends ComponentCommand {
			componentType = 'StringSelect' as const;
			filter(ctx: ComponentContext<'StringSelect'>) {
				return ctx.customId === 'pick-synthetic';
			}
			async run(ctx: ComponentContext<'StringSelect'>) {
				await ctx.write({ content: ctx.interaction.values.join(',') });
			}
		}

		class PollButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'poll/yes';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: 'voted' });
			}
		}

		const { world, guild, actor, channel } = seedGuildFixture('src');
		world.registerMessage(channel.id, {
			id: 'source-message',
			components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: 'other-confirm', label: 'Other' }] }],
		});

		await using bot = await createMockBot({
			commands: [WrongSourceCommand],
			components: [ConfirmButton, PickComponent, PollButton],
			world,
		});
		const target = { guildId: guild.id, channel, user: actor.user };

		await expect(bot.clickButton('confirm', target)).rejects.toThrow(/not available in the current state/);
		await expect(bot.selectMenu('pick-synthetic', ['red'], target)).rejects.toThrow(
			/not available in the current state/,
		);
		await expect(bot.clickButton('confirm', { source: 'missing-msg', ...target })).rejects.toThrow(
			/source message "missing-msg" was not found/,
		);
		await expect(bot.clickButton('confirm', { source: 'source-message', ...target })).rejects.toThrow(
			/source message "source-message" does not contain a component with customId "confirm"/,
		);

		await bot.slash({ name: 'wrong-source', ...target });
		const raw = bot.actor({ session: false, ...target });
		expect(() => raw.clickButton('confirm')).toThrow(
			/source message ".+" does not contain a component with customId "confirm"/,
		);
		expect(() => raw.selectMenu('pick-synthetic', ['red'])).toThrow(
			/source message ".+" does not contain a component with customId "pick-synthetic"/,
		);

		expect(await raw.clickButton('confirm', { allowSyntheticSource: true })).toMatchObject({ content: 'Confirmed!' });
		expect(await bot.selectMenu('pick-synthetic', ['red'], { ...target, allowSyntheticSource: true })).toMatchObject({
			content: 'red',
		});

		await expect(bot.clickButton('missing-confirm', { ...target, allowSyntheticSource: true })).rejects.toThrow(
			/no handler matched customId "missing-confirm".+ConfirmButton \(filter rejected "missing-confirm"\)/s,
		);

		const customIdErr = await bot.clickButton('poll_yes', { ...target, allowSyntheticSource: true }).then(
			() => undefined,
			(reason: unknown) => reason as Error,
		);
		expect(customIdErr).toBeInstanceOf(TypeError);
		expect(customIdErr?.message).toContain('PollButton');
		expect(customIdErr?.message).toContain('customId "poll/yes" rejected "poll_yes"');
	});

	test('disabled buttons, invalid select options, allowTamperedInput, and wrong-verb checks', async () => {
		class PickOne extends ComponentCommand {
			componentType = 'StringSelect' as const;
			filter(ctx: ComponentContext<'StringSelect'>) {
				return ctx.customId === 'pick';
			}
			async run(ctx: ComponentContext<'StringSelect'>) {
				await ctx.write({ content: ctx.interaction.values.join(',') });
			}
		}

		await using bot = await createMockBot({ components: [ConfirmButton, PickOne] });
		await bot.rest.request('POST', '/channels/forge-channel/messages', {
			body: {
				content: 'mixed',
				components: [
					{
						type: 1,
						components: [{ type: 2, style: 1, custom_id: 'confirm', label: 'Confirm', disabled: true }],
					},
					{
						type: 1,
						components: [
							{
								type: 3,
								custom_id: 'pick',
								options: [
									{ label: 'One', value: '1' },
									{ label: 'Two', value: '2' },
								],
							},
						],
					},
				],
			},
		});
		const source = bot.rest.actions.at(-1)!;

		await expect(bot.clickButton('confirm', { source })).rejects.toThrow(/component "confirm".+disabled/);
		await expect(bot.clickButton('confirm', { source, allowTamperedInput: true })).resolves.toMatchObject({
			content: 'Confirmed!',
		});

		await expect(bot.selectMenu('pick', ['abc'], { source })).rejects.toThrow(/not an option for "pick"/);
		await expect(bot.selectMenu('pick', ['1', '2'], { source })).rejects.toThrow(/above max_values 1/);
		await expect(bot.selectMenu('pick', ['abc'], { source, allowTamperedInput: true })).resolves.toMatchObject({
			content: 'abc',
		});
		await expect(bot.selectMenu('absent', ['1'], { source, allowTamperedInput: true })).rejects.toThrow(
			/does not contain a component with customId "absent"/,
		);

		await expect(bot.clickButton('pick', { source })).rejects.toThrow(
			/is a select menu \(type 3\), not a button.+selectMenu/s,
		);
		await expect(bot.selectMenu('confirm', ['x'], { source })).rejects.toThrow(
			/is a button \(type 2\), not a select menu.+clickButton/s,
		);
	});

	test('entity selects enforce channel/guild/distinct rules and auto-resolve seeded roles and members', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'select-home' });
		const other = world.registerGuild({ id: 'select-other' });
		const role = world.registerRole(guild.id, { id: 'select-role', name: 'Mods' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'select-user' }), roles: [role.id] });
		const target = world.registerMember(guild.id, { user: apiUser({ id: 'select-target', username: 'target' }) });
		const text = world.registerChannel(guild.id, { id: 'select-text', type: 0 });
		const voice = world.registerChannel(guild.id, { id: 'select-voice', type: 2 });
		const foreign = world.registerChannel(other.id, { id: 'select-foreign', type: 0 });

		class PickChannel extends ComponentCommand {
			componentType = 'ChannelSelect' as const;
			customId = 'pick-channel';
			async run(ctx: ComponentContext<'ChannelSelect'>) {
				await ctx.write({ content: ctx.interaction.values.join(',') });
			}
		}

		class RoleSelectComponent extends ComponentCommand {
			componentType = 'RoleSelect' as const;
			customId = 'settings/mod';
			async run(ctx: ComponentContext<'RoleSelect'>) {
				const memberRoles = await ctx.member!.roles.list();
				await ctx.write({
					content: `${ctx.interaction.roles.map(r => r.name).join(',')}|${memberRoles.map(r => r.id).join(',')}`,
				});
			}
		}

		class UserSelectComponent extends ComponentCommand {
			componentType = 'UserSelect' as const;
			customId = 'settings/user';
			async run(ctx: ComponentContext<'UserSelect'>) {
				await ctx.write({ content: ctx.interaction.members.map(m => m.user.username).join(',') });
			}
		}

		await using bot = await createMockBot({
			world,
			components: [PickChannel, RoleSelectComponent, UserSelectComponent],
		});
		await bot.rest.request('POST', `/channels/${text.id}/messages`, {
			body: {
				components: [
					{ type: 1, components: [{ type: 8, custom_id: 'pick-channel', channel_types: [0], max_values: 2 }] },
				],
			},
		});
		const source = bot.rest.actions.at(-1)!;
		const options = { source, guildId: guild.id, channel: text, user: actor.user };

		await expect(bot.selectMenu('pick-channel', [voice.id], options)).rejects.toThrow(/not available/);
		await expect(bot.selectMenu('pick-channel', [foreign.id], options)).rejects.toThrow(/not available/);
		await expect(bot.selectMenu('pick-channel', [text.id, text.id], options)).rejects.toThrow(/duplicate/);
		await expect(bot.selectMenu('pick-channel', [text.id], options)).resolves.toMatchObject({ content: text.id });
		await expect(
			bot.selectMenu('pick-channel', [voice.id], { ...options, allowTamperedInput: true }),
		).resolves.toMatchObject({ content: voice.id });

		const roleResult = await bot.selectMenu('settings/mod', [role.id], {
			componentType: 'role',
			guildId: guild.id,
			channel: text,
			user: actor.user,
			allowSyntheticSource: true,
		});
		expect(roleResult.content).toContain('Mods|');
		expect(roleResult.content).toContain(role.id);

		expect(() =>
			bot.actor({ session: false }).selectMenu('settings/mod', ['missing-role'], {
				componentType: 'role',
				guildId: guild.id,
				channel: text,
				user: actor.user,
				allowSyntheticSource: true,
			}),
		).toThrow(/Seeded roles: select-home, select-other, select-role/);

		const userResult = await bot.selectMenu('settings/user', [target.user.id], {
			componentType: 'user',
			guildId: guild.id,
			channel: text,
			user: actor.user,
			allowSyntheticSource: true,
		});
		expect(userResult.content).toBe('target');
	});

	test('submitModal reaches ModalCommand getInputValue and diagnoses unmatched customIds', async () => {
		class ProfileModal extends ModalCommand {
			filter(ctx: ModalContext) {
				return ctx.customId === 'profile';
			}
			async run(ctx: ModalContext) {
				const username = ctx.interaction.getInputValue('username', true);
				await ctx.write({ content: `profile:${username}` });
			}
		}

		await using bot = await createMockBot({ components: [ProfileModal] });
		expect(await bot.submitModal('profile', { username: 'neo' }, { allowSyntheticSource: true })).toMatchObject({
			content: 'profile:neo',
		});
		await expect(
			bot.submitModal('missing-profile', { username: 'neo' }, { allowSyntheticSource: true }),
		).rejects.toThrow(
			/no handler matched customId "missing-profile".+ProfileModal \(filter rejected "missing-profile"\)/s,
		);
	});

	test('button-opened modal resolves for the opening user and rejects wrong customIds and ghost fields', async () => {
		const submitted: string[] = [];

		class FeedbackButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'open-feedback';
			async run(ctx: ComponentContext<'Button'>) {
				const modal = new Modal()
					.setCustomId('feedback-modal')
					.setTitle('Feedback')
					.setComponents([
						new Label()
							.setLabel('Rating')
							.setComponent(new TextInput({ custom_id: 'rating', style: TextInputStyle.Short })),
					]);
				const submit = await ctx.interaction.modal(modal, { waitFor: 2000 });
				if (submit) {
					submitted.push(submit.user.id);
					await submit.write({ content: 'thanks' });
				}
			}
		}

		await using bot = await createMockBot({ components: [FeedbackButton] });
		const user = apiUser({ id: '777' });
		const raw = bot.actor({ session: false });

		const opener = raw.clickButton('open-feedback', { user, allowSyntheticSource: true });
		await opener.untilModal();
		expect(() => raw.submitModal('wrong-modal', { rating: '5' }, { user })).toThrow(
			/displayed modal's customId is "feedback-modal", not "wrong-modal"/,
		);
		expect(() => raw.submitModal('feedback-modal', { bogus: 'x' }, { user })).toThrow(
			/field\(s\) "bogus" are not inputs on the displayed modal.+Known inputs: rating/s,
		);
		const modal = await raw.submitModal('feedback-modal', { rating: '5' }, { user });
		await opener;

		expect(submitted).toEqual(['777']);
		expect(modal.reply?.body).toMatchObject({ data: { content: 'thanks' } });
	});

	test('actor keeps allowSyntheticSource and locale bound across dispatches', async () => {
		const { world, guild, actor: seeded, channel } = seedGuildFixture('actor-id');
		const seen: string[] = [];

		@Declare({ name: 'lang', description: 'reports its locale' })
		class Lang extends Command {
			async run(ctx: CommandContext) {
				seen.push(ctx.interaction?.locale ?? 'none');
				await ctx.write({ content: 'ok' });
			}
		}

		await using bot = await createMockBot({ commands: [Lang], components: [ConfirmButton], world });
		const actor = bot.actor({
			user: seeded.user,
			guildId: guild.id,
			channel,
			allowSyntheticSource: true,
			locale: 'es-ES',
		});

		const click = await actor.clickButton('confirm');
		expect(rendered(click).get.message().content).toBe('Confirmed!');
		await actor.slash({ name: 'lang' });
		await actor.slash({ name: 'lang' });
		expect(seen).toEqual(['es-ES', 'es-ES']);
	});
});

// The pinned Seyfert devDependency predates Menu Action Items: it routes component_type 26 to no interaction class and
// has no 'MenuActionItem' component command type. Source lookup and refusals are the mock's own and run everywhere;
// the dispatches that need Seyfert to route the click run only against a Seyfert that knows the type.
const seyfertRoutesMenuItems = 'MenuActionItem' in ComponentType;
const MENU_ACTION_ITEM = 'MenuActionItem' as string as ComponentCommand['componentType'];

const menuItem = (customId: string, extra: Record<string, unknown> = {}) => ({
	type: 26,
	custom_id: customId,
	label: customId,
	style: 1,
	...extra,
});

/** Container > Collapsible item > Section whose accessory is an Overflow Menu, plus an action row in a second item. */
function nestedMenuMessage() {
	return {
		id: 'menu-message',
		flags: MessageFlags.IsComponentsV2,
		components: [
			{
				type: 17,
				components: [
					{
						type: 24,
						items: [
							{
								label: 'Moderation',
								components: [
									{
										type: 9,
										components: [{ type: 10, content: 'Member actions' }],
										accessory: {
											type: 25,
											groups: [
												{
													label: 'Actions',
													components: [menuItem('kick', { id: 41 }), menuItem('ban', { style: 2, disabled: true })],
												},
												// Discord forbids a custom_id on a link item; seeding one is the only way to aim a click at it.
												{ components: [menuItem('history', { style: 3, url: 'https://example.com/history' })] },
											],
										},
									},
								],
							},
							{
								label: 'Panel',
								components: [
									{
										type: 1,
										components: [{ type: 2, custom_id: 'refresh', label: 'Refresh', style: ButtonStyle.Primary }],
									},
								],
							},
						],
					},
				],
			},
		],
	};
}

class KickItem extends ComponentCommand {
	componentType = MENU_ACTION_ITEM;
	customId = 'kick';
	async run(ctx: ComponentContext) {
		await ctx.write({ content: `kick:${ctx.interaction.componentType}:${ctx.interaction.user.id}` });
	}
}

class RefreshButton extends ComponentCommand {
	componentType = 'Button' as const;
	customId = 'refresh';
	async run(ctx: ComponentContext<'Button'>) {
		await ctx.write({ content: 'refreshed' });
	}
}

describe('menu action items', () => {
	test('lookups descend into collapsible items and overflow menus; links, disabled items and wrong verbs are refused', async () => {
		const { world, guild, actor, channel } = seedGuildFixture('menu-guards');
		world.registerMessage(channel.id, nestedMenuMessage());
		await using bot = await createMockBot({ components: [RefreshButton], world });
		const source = 'menu-message';
		const identity = { source, guildId: guild.id, channel, user: actor.user };

		expect((await bot.clickButton('refresh', identity)).content).toBe('refreshed');
		await expect(bot.clickMenuItem('history', identity)).rejects.toThrow(/component "history".+is a link/);
		await expect(bot.clickMenuItem('history', { ...identity, allowTamperedInput: true })).rejects.toThrow(/is a link/);
		await expect(bot.clickMenuItem('ban', identity)).rejects.toThrow(/component "ban".+disabled/);
		await expect(bot.clickButton('kick', identity)).rejects.toThrow(
			/is a menu action item \(type 26\), not a button.+clickMenuItem\("kick"\)/s,
		);
		await expect(bot.selectMenu('kick', ['x'], identity)).rejects.toThrow(/is a menu action item \(type 26\)/);
		await expect(bot.clickMenuItem('refresh', identity)).rejects.toThrow(
			/is a button \(type 2\), not a menu action item.+clickButton\("refresh"\)/s,
		);
		await expect(bot.clickMenuItem('absent', identity)).rejects.toThrow(
			/does not contain a component with customId "absent"/,
		);
	});

	test.skipIf(!seyfertRoutesMenuItems)(
		'a MenuActionItem component command receives nested clicks from the bot, actors, dispatchers and synthetic sources',
		async () => {
			const { world, guild, actor, channel } = seedGuildFixture('menu-click');
			world.registerMessage(channel.id, nestedMenuMessage());
			await using bot = await createMockBot({ components: [KickItem], world });
			const source = 'menu-message';
			// 26 is ComponentType.MenuActionItem, which the pinned Seyfert's types do not declare.
			const expected = `kick:26:${actor.user.id}`;

			expect((await bot.clickMenuItem('kick', { source, guildId: guild.id, channel, user: actor.user })).content).toBe(
				expected,
			);
			const stateful = bot.actor({ member: actor, guildId: guild.id, channel });
			expect((await stateful.clickMenuItem('kick', { source })).content).toBe(expected);
			const raw = bot.actor({ member: actor, guildId: guild.id, channel, session: false });
			const flow = raw.clickMenuItem('kick', { source });
			expect(flow).toBeInstanceOf(Dispatch);
			expect((await flow).content).toBe(expected);
			const panelist = bot.actor({ member: actor, guildId: guild.id, channel, allowSyntheticSource: true });
			expect((await panelist.clickMenuItem('kick')).content).toBe(expected);
		},
	);

	test.skipIf(!seyfertRoutesMenuItems)('a collector on the reply receives a source-less menu item click', async () => {
		const picked: string[] = [];
		@Declare({ name: 'moderate', description: 'Posts an overflow menu' })
		class ModerateCommand extends Command {
			async run(ctx: CommandContext) {
				const row = { type: 1, components: [{ type: 25, groups: [{ components: [menuItem('warn')] }] }] };
				// The pinned Seyfert's write() types do not list Overflow Menus yet.
				await ctx.write({ flags: MessageFlags.IsComponentsV2, components: [row] as never });
				const message = await ctx.fetchResponse();
				message.createComponentCollector().run('warn', async interaction => {
					picked.push(interaction.customId);
					await interaction.write({ content: 'warned' });
				});
			}
		}

		await using bot = await createMockBot({ commands: [ModerateCommand] });
		const moderator = bot.actor({ user: apiUser({ id: 'menu-moderator' }) });
		await moderator.slash({ name: 'moderate' });
		expect((await moderator.clickMenuItem('warn')).content).toBe('warned');
		expect(picked).toEqual(['warn']);
	});
});
