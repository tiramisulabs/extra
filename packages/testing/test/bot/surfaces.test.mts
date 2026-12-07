import {
	Command,
	type CommandContext,
	ComponentCommand,
	type ComponentContext,
	createAttachmentOption,
	createChannelOption,
	createIntegerOption,
	createMentionableOption,
	createNumberOption,
	createUserOption,
	Declare,
	EntryPointCommand,
	Label,
	Modal,
	ModalCommand,
	type ModalContext,
	Options,
	TextInput,
} from 'seyfert';
import {
	ApplicationCommandOptionType,
	ChannelType,
	EntryPointCommandHandlerType,
	TextInputStyle,
} from 'seyfert/lib/types';
import { describe, expect, test, vi } from 'vitest';
import { createMockBot, Dispatch } from '../../src/bot/bot';
import { TEST_USER_ID } from '../../src/bot/constants';
import { attachmentOption, chatInputInteraction, mentionableOption } from '../../src/bot/interactions';
import { apiAttachment, apiChannel, apiUser } from '../../src/bot/payloads';
import { Routes } from '../../src/bot/routes';
import { mockWorld } from '../../src/bot/world';
import { seedGuildFixture } from './_setup';

const englishLang = { greeting: 'Hello!' };

declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof englishLang;
	}
}

describe('command surfaces, option resolution, and actor session modes', () => {
	const attachmentOptions = { file: createAttachmentOption({ description: 'Evidence', required: true }) };
	const mentionableOptions = { target: createMentionableOption({ description: 'Target', required: true }) };
	const numericOptions = {
		count: createIntegerOption({ description: 'Whole count', required: true, min_value: 1, max_value: 10 }),
		ratio: createNumberOption({ description: 'Decimal ratio', required: true }),
	};
	const channelOptions = {
		room: createChannelOption({ description: 'Text channel', required: true, channel_types: [ChannelType.GuildText] }),
	};
	const userOptions = { who: createUserOption({ description: 'A user', required: true }) };

	@Declare({ name: 'attachment-check', description: 'Checks attachment option' })
	@Options(attachmentOptions)
	class AttachmentCheckCommand extends Command {
		async run(ctx: CommandContext<typeof attachmentOptions>) {
			await ctx.write({ content: ctx.options.file.filename });
		}
	}

	@Declare({ name: 'mentionable-check', description: 'Checks mentionable option' })
	@Options(mentionableOptions)
	class MentionableCheckCommand extends Command {
		async run(ctx: CommandContext<typeof mentionableOptions>) {
			const target = ctx.options.target;
			await ctx.write({ content: 'username' in target ? `user:${target.id}` : `role:${target.id}` });
		}
	}

	@Declare({ name: 'route-two-writes', description: 'Writes two side messages' })
	class RouteTwoWritesCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.client.messages.write('first-channel', { content: 'first' });
			await ctx.client.messages.write('second-channel', { content: 'second' });
			await ctx.write({ content: 'done' });
		}
	}

	const numericPayloads: unknown[] = [];
	@Declare({ name: 'numeric-check', description: 'Checks numeric option encoding' })
	@Options(numericOptions)
	class NumericCheckCommand extends Command {
		async run(ctx: CommandContext<typeof numericOptions>) {
			numericPayloads.push(ctx.interaction.data.options);
			await ctx.write({ content: `${ctx.options.count}:${ctx.options.ratio}` });
		}
	}

	@Declare({ name: 'channel-check', description: 'Checks channel option validation' })
	@Options(channelOptions)
	class ChannelCheckCommand extends Command {
		async run(ctx: CommandContext<typeof channelOptions>) {
			await ctx.write({ content: ctx.options.room.id });
		}
	}

	@Declare({ name: 'user-check', description: 'Checks user option coercion' })
	@Options(userOptions)
	class UserCheckCommand extends Command {
		async run(ctx: CommandContext<typeof userOptions>) {
			await ctx.write({ content: `${ctx.options.who.id}:${ctx.options.who.username}` });
		}
	}

	class LaunchEntryPoint extends EntryPointCommand {
		name = 'launch';
		description = 'Launches';
		handler = EntryPointCommandHandlerType.AppHandler;
		async run(ctx: Parameters<NonNullable<EntryPointCommand['run']>>[0]) {
			await ctx.write({ content: 'launched' });
		}
	}

	test('entity options resolve wrapped payloads, coerce plain objects by type/shape, and reject raw string ids', async () => {
		const bot = await createMockBot({
			commands: [AttachmentCheckCommand, MentionableCheckCommand, UserCheckCommand, ChannelCheckCommand],
		});
		try {
			await expect(
				bot.slash({
					name: 'attachment-check',
					options: { file: attachmentOption(apiAttachment({ filename: 'evidence.png' })) },
				}),
			).resolves.toMatchObject({ content: 'evidence.png' });
			await expect(
				bot.slash({ name: 'attachment-check', options: { file: apiAttachment({ filename: 'proof.pdf' }) } }),
			).resolves.toMatchObject({ content: 'proof.pdf' });
			await expect(bot.slash({ name: 'attachment-check', options: { file: 'attachment-id' } })).rejects.toThrow(
				/attachmentOption/,
			);

			const user = apiUser({ id: 'mention-user' });
			const role = { id: 'mention-role', name: 'mod' };
			await expect(
				bot.slash({ name: 'mentionable-check', options: { target: mentionableOption(user) } }),
			).resolves.toMatchObject({ content: `user:${user.id}` });
			await expect(
				bot.slash({ name: 'mentionable-check', options: { target: mentionableOption(role) } }),
			).resolves.toMatchObject({ content: `role:${role.id}` });
			await expect(
				bot.slash({ name: 'mentionable-check', options: { target: { id: 'u9', username: 'eve' } } }),
			).resolves.toMatchObject({ content: 'user:u9' });
			await expect(
				bot.slash({ name: 'mentionable-check', options: { target: { id: 'r9', name: 'admin' } } }),
			).resolves.toMatchObject({ content: 'role:r9' });
			await expect(bot.slash({ name: 'mentionable-check', options: { target: 'mention-user' } })).rejects.toThrow(
				/mentionableOption/,
			);

			await expect(
				bot.slash({ name: 'user-check', options: { who: { id: 'u1', username: 'bob' } } }),
			).resolves.toMatchObject({ content: 'u1:bob' });
			await expect(bot.slash({ name: 'channel-check', options: { room: { id: 'c1' } } })).resolves.toMatchObject({
				content: 'c1',
			});
		} finally {
			await bot.close();
		}
	});

	test('slash validates numeric bounds, duplicates, channel_types, and unregistered subcommands with opt-out support', async () => {
		numericPayloads.length = 0;
		const bot = await createMockBot({ commands: [NumericCheckCommand, ChannelCheckCommand] });
		try {
			const res = await bot.slash({
				name: 'numeric-check',
				options: [
					{ name: 'ratio', value: 1 },
					{ name: 'count', value: 2 },
				],
			});
			expect(res.content).toBe('2:1');
			expect(numericPayloads[0]).toEqual([
				{ name: 'ratio', type: 10, value: 1 },
				{ name: 'count', type: 4, value: 2 },
			]);

			await expect(bot.slash({ name: 'numeric-check', options: { count: 11, ratio: 1 } })).rejects.toThrow(
				/count.*greater than 10/i,
			);
			await expect(
				bot.slash({
					name: 'numeric-check',
					options: [
						{ name: 'count', value: 1 },
						{ name: 'count', value: 2 },
						{ name: 'ratio', value: 1 },
					],
				}),
			).rejects.toThrow(/option "count" is provided more than once/);
			await expect(bot.slash({ name: 'numeric-check', options: { count: Number.NaN, ratio: 1 } })).rejects.toThrow(
				/count.*finite number/i,
			);
			await expect(
				bot.slash({ name: 'numeric-check', options: { count: Number.MAX_SAFE_INTEGER + 1, ratio: 1 } }),
			).rejects.toThrow(/count.*safe integer/i);
			await expect(
				bot.slash({ name: 'numeric-check', subcommand: 'missing', options: { count: 2, ratio: 1 } }),
			).rejects.toThrow(/subcommand "missing" is not registered/i);

			const channel = apiChannel({ id: 'text-channel', type: ChannelType.GuildText });
			await expect(
				bot.slash({
					name: 'channel-check',
					options: {
						room: {
							__slipherOption: true,
							type: ApplicationCommandOptionType.Channel,
							value: 'missing-type',
							resolved: { channels: { 'missing-type': { id: 'missing-type' } } },
						},
					},
				}),
			).rejects.toThrow(/resolved channel is missing a numeric type/);
			await expect(
				bot.slash({
					name: 'channel-check',
					options: {
						room: {
							__slipherOption: true,
							type: ApplicationCommandOptionType.Channel,
							value: channel.id,
							resolved: { channels: { [channel.id]: channel } },
						},
					},
				}),
			).resolves.toMatchObject({ content: channel.id });
		} finally {
			await bot.close();
		}

		const raw = await createMockBot({ commands: [NumericCheckCommand], validateOptions: false });
		try {
			await expect(raw.slash({ name: 'numeric-check', options: { count: 11, ratio: 1 } })).resolves.toMatchObject({
				content: '11:1',
			});
		} finally {
			await raw.close();
		}
	});

	test('entryPoint, interaction context metadata, onUnhandledRest modes, PATCH fallback, and world-builder isolation work', async () => {
		const payload = chatInputInteraction({
			name: 'context-check',
			context: 1,
			guildLocale: 'es-ES',
			integrationOwners: { '1': 'owner-user' },
		});
		expect(payload).toMatchObject({
			context: 1,
			guild_locale: 'es-ES',
			authorizing_integration_owners: { '1': 'owner-user' },
		});

		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		try {
			const noisy = await createMockBot({ onUnhandledRest: 'warn' });
			await noisy.rest.request('GET', '/applications/missing');
			await noisy.rest.request('GET', '/applications/missing');
			expect(warn).toHaveBeenCalledTimes(1);
			await noisy.close();

			warn.mockClear();
			const silent = await createMockBot({ onUnhandledRest: 'silent' });
			await silent.rest.request('GET', '/applications/missing');
			expect(warn).not.toHaveBeenCalled();
			await silent.close();
		} finally {
			warn.mockRestore();
		}

		@Declare({ name: 'open-modal-check', description: 'Opens a modal' })
		class OpenModalCheckCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.interaction.modal(
					new Modal()
						.setCustomId('slash-modal')
						.setTitle('Slash Modal')
						.setComponents([
							new Label()
								.setLabel('Rating')
								.setComponent(new TextInput({ custom_id: 'rating', style: TextInputStyle.Short })),
						]),
				);
			}
		}

		const world = mockWorld();
		const guild = world.registerGuild({ id: 'clone-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'clone-actor' }) });
		world.registerMember(guild.id, { user: apiUser({ id: 'clone-target' }) });
		const channel = world.registerChannel(guild.id);
		const worldless = await createMockBot({ commands: [LaunchEntryPoint, OpenModalCheckCommand] });
		try {
			expect((await worldless.actor({ session: false }).entryPoint()).content).toBe('launched');
			expect((await worldless.slash({ name: 'open-modal-check' })).modal).toEqual({
				customId: 'slash-modal',
				title: 'Slash Modal',
			});
			expect(
				await worldless.rest.request('PATCH', '/channels/789/messages/456', { body: { content: 'edited' } }),
			).toMatchObject({ id: '456', channel_id: '789', content: 'edited' });
		} finally {
			await worldless.close();
		}

		const bot = await createMockBot({ world });
		try {
			await bot.client.members.ban(guild.id, 'clone-target');
			expect(bot.world.query.member({ guildId: guild.id, userId: 'clone-target' })).toBeUndefined();
			expect(world.build().members.some(e => e.member.user.id === 'clone-target')).toBe(true);
			// The clone keeps every untouched entity: only the banned member left the bot's world.
			expect(bot.world.query.member({ guildId: guild.id, userId: actor.user.id })).toBeDefined();
			expect(bot.world.query.channel({ guildId: guild.id, id: channel.id })).toBeDefined();
		} finally {
			await bot.close();
		}
	});

	test('requireRestCall returns typed first match, formats misses without tokens, and scopes by actor', async () => {
		const bot = await createMockBot({ commands: [RouteTwoWritesCommand] });
		try {
			expect(() => bot.requireRestCall(Routes.fetchGuild)).toThrow(
				'No REST call matched GET /guilds/:guildId. Calls seen: (none)',
			);

			const alice = bot.actor({ user: apiUser({ id: 'alice' }) });
			const bob = bot.actor({ user: apiUser({ id: 'bob' }) });
			await alice.slash({ name: 'route-two-writes' });

			const call = bot.requireRestCall(Routes.createMessage);
			expect(call.params.channelId).toBe('first-channel');
			expect(call.body?.content).toBe('first');
			expect(call).toEqual(bot.restCalls(Routes.createMessage)[0]);

			let message = '';
			try {
				bot.requireRestCall(Routes.fetchGuild);
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message).toContain('No REST call matched GET /guilds/:guildId. Calls seen: ');
			expect(message).toContain('POST /channels/first-channel/messages, POST /channels/second-channel/messages');
			expect(message).toMatch(/\/interactions\/[^/]+\/:token\/callback/);

			expect(alice.requireRestCall(Routes.createMessage).body?.content).toBe('first');
			expect(() => bob.requireRestCall(Routes.createMessage)).toThrow(
				'No REST call matched POST /channels/:channelId/messages',
			);
		} finally {
			await bot.close();
		}
	});

	test('session: false binds identity for concurrent Dispatch flows while stateful sessions serialize', async () => {
		class PanelButton extends ComponentCommand {
			componentType = 'Button' as const;
			filter(ctx: ComponentContext<'Button'>) {
				return ctx.customId === 'panel:confirm';
			}
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({
					content: `panel:${ctx.interaction.user.id}:${ctx.interaction.guildId}:${ctx.interaction.locale}`,
				});
			}
		}
		@Declare({ name: 'slowpost', description: 'Writes then replies' })
		class SlowPostCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.messages.write('gate-channel', { content: `first:${ctx.interaction.user.id}` });
				await ctx.write({ content: 'done' });
			}
		}

		const { world, guild, actor } = seedGuildFixture('merged-raw');
		const bot = await createMockBot({ components: [PanelButton], world });
		try {
			const raw = bot.actor({ member: actor, locale: 'es-ES', allowSyntheticSource: true, session: false });
			const flow = raw.clickButton('panel:confirm');
			expect(flow).toBeInstanceOf(Dispatch);
			expect((await flow).content).toBe(`panel:${actor.user.id}:${guild.id}:es-ES`);
		} finally {
			await bot.close();
		}

		const concBot = await createMockBot({ commands: [SlowPostCommand] });
		try {
			const rawConc = concBot.actor({ user: apiUser({ id: 'concurrent-one' }), session: false });
			const first = rawConc.slash({ name: 'slowpost' });
			const second = rawConc.slash({ name: 'slowpost' });
			await Promise.all([first.until(Routes.createMessage), second.until(Routes.createMessage)]);
			expect(concBot.diagnostics().pending.filter(entry => entry.started && !entry.settled)).toHaveLength(2);
			await Promise.all([first, second]);

			const stateful = concBot.actor({ user: apiUser({ id: 'concurrent-one' }) });
			const parked = stateful.slash({ name: 'slowpost' });
			await expect(stateful.slash({ name: 'slowpost' })).rejects.toThrow(/already has a pending flow/);
			await parked;
		} finally {
			await concBot.close();
		}
	});

	test('allowSyntheticSource binds on actors for buttons, selects, and modals even after unrelated output', async () => {
		class PanelButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'panel:confirm';
			async run(ctx: ComponentContext<'Button'>) {
				await ctx.write({ content: `panel:${ctx.interaction.user.id}:${ctx.interaction.locale}` });
			}
		}
		class PanelSelect extends ComponentCommand {
			componentType = 'StringSelect' as const;
			customId = 'panel:theme';
			async run(ctx: ComponentContext<'StringSelect'>) {
				await ctx.write({ content: `theme:${ctx.interaction.values.join(',')}` });
			}
		}
		class PanelModal extends ModalCommand {
			customId = 'panel:feedback';
			async run(ctx: ModalContext) {
				await ctx.write({ content: `feedback:${ctx.interaction.user.id}:${ctx.interaction.locale}` });
			}
		}
		@Declare({ name: 'brief', description: 'Unrelated output' })
		class BriefCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'briefing' });
			}
		}

		const { world, actor } = seedGuildFixture('merged-panel');
		const bot = await createMockBot({
			commands: [BriefCommand],
			components: [PanelButton, PanelSelect, PanelModal],
			world,
		});
		try {
			const panelist = bot.actor({ member: actor, locale: 'es-ES', allowSyntheticSource: true });
			await panelist.slash({ name: 'brief' });
			expect((await panelist.clickButton('panel:confirm')).content).toBe(`panel:${actor.user.id}:es-ES`);
			expect((await panelist.selectMenu('panel:theme', ['dark'])).content).toBe('theme:dark');
			expect((await panelist.submitModal('panel:feedback', { rating: '5' })).content).toBe(
				`feedback:${actor.user.id}:es-ES`,
			);
			// The bound actor, not the default test user, reached every handler above.
			expect(actor.user.id).not.toBe(TEST_USER_ID);
		} finally {
			await bot.close();
		}
	});
});
