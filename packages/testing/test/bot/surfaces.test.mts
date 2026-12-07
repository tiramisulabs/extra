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

describe('additional command surfaces', () => {
	const attachmentOptions = {
		file: createAttachmentOption({ description: 'Evidence', required: true }),
	};
	const mentionableOptions = {
		target: createMentionableOption({ description: 'Target', required: true }),
	};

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

	class LaunchEntryPoint extends EntryPointCommand {
		name = 'launch';
		description = 'Launches';
		handler = EntryPointCommandHandlerType.AppHandler;

		async run(ctx: Parameters<NonNullable<EntryPointCommand['run']>>[0]) {
			await ctx.write({ content: 'launched' });
		}
	}

	@Declare({ name: 'identity-check', description: 'Checks stable identity' })
	class IdentityCheckCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.write({ content: ctx.author.id });
		}
	}

	@Declare({ name: 'ephemeral-check', description: 'Checks ephemeral replies' })
	class EphemeralCheckCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.write({ content: 'secret', flags: 64 });
		}
	}

	@Declare({ name: 'open-modal-check', description: 'Opens a modal' })
	class OpenModalCheckCommand extends Command {
		async run(ctx: CommandContext) {
			const modal = new Modal()
				.setCustomId('slash-modal')
				.setTitle('Slash Modal')
				.setComponents([
					new Label()
						.setLabel('Rating')
						.setComponent(new TextInput({ custom_id: 'rating', style: TextInputStyle.Short })),
				]);
			await ctx.interaction.modal(modal);
		}
	}

	@Declare({ name: 'clone-ban', description: 'Bans in cloned world' })
	class CloneBanCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.client.members.ban(ctx.guildId ?? '', 'clone-target');
			await ctx.write({ content: 'banned' });
		}
	}

	@Declare({ name: 'route-fetch-guild', description: 'Fetches guild through descriptor route' })
	class RouteFetchGuildCommand extends Command {
		async run(ctx: CommandContext) {
			const guild = await ctx.client.guilds.raw(ctx.guildId ?? '9');
			await ctx.write({ content: guild.name });
		}
	}

	@Declare({ name: 'route-message-write', description: 'Writes a side message' })
	class RouteMessageWriteCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.client.messages.write('route-channel', { content: 'side' });
			await ctx.write({ content: 'done' });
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

	const numericOptions = {
		count: createIntegerOption({ description: 'Whole count', required: true, min_value: 1, max_value: 10 }),
		ratio: createNumberOption({ description: 'Decimal ratio', required: true }),
	};
	const numericPayloads: unknown[] = [];

	@Declare({ name: 'numeric-check', description: 'Checks numeric option encoding' })
	@Options(numericOptions)
	class NumericCheckCommand extends Command {
		async run(ctx: CommandContext<typeof numericOptions>) {
			numericPayloads.push(ctx.interaction.data.options);
			await ctx.write({ content: `${ctx.options.count}:${ctx.options.ratio}` });
		}
	}

	const channelOptions = {
		room: createChannelOption({
			description: 'Text channel',
			required: true,
			channel_types: [ChannelType.GuildText],
		}),
	};

	@Declare({ name: 'channel-check', description: 'Checks channel option validation' })
	@Options(channelOptions)
	class ChannelCheckCommand extends Command {
		async run(ctx: CommandContext<typeof channelOptions>) {
			await ctx.write({ content: ctx.options.room.id });
		}
	}

	const userOptions = {
		who: createUserOption({ description: 'A user', required: true }),
	};

	@Declare({ name: 'user-check', description: 'Checks user option coercion' })
	@Options(userOptions)
	class UserCheckCommand extends Command {
		async run(ctx: CommandContext<typeof userOptions>) {
			await ctx.write({ content: `${ctx.options.who.id}:${ctx.options.who.username}` });
		}
	}

	test('attachment options resolve through the real option resolver', async () => {
		const bot = await createMockBot({ commands: [AttachmentCheckCommand] });
		const result = await bot.slash({
			name: 'attachment-check',
			options: { file: attachmentOption(apiAttachment({ filename: 'evidence.png' })) },
		});
		expect(result.content).toBe('evidence.png');
		await bot.close();
	});

	test('attachment options require resolved attachment payloads by default', async () => {
		const bot = await createMockBot({ commands: [AttachmentCheckCommand] });

		await expect(bot.slash({ name: 'attachment-check', options: { file: 'attachment-id' } })).rejects.toThrow(
			/attachmentOption/,
		);
		await bot.close();
	});

	test('mentionable options resolve users and roles', async () => {
		const user = apiUser({ id: 'mention-user' });
		const role = { id: 'mention-role', name: 'mod' };
		const bot = await createMockBot({ commands: [MentionableCheckCommand] });

		await expect(
			bot.slash({ name: 'mentionable-check', options: { target: mentionableOption(user) } }),
		).resolves.toMatchObject({ content: `user:${user.id}` });
		await expect(
			bot.slash({ name: 'mentionable-check', options: { target: mentionableOption(role) } }),
		).resolves.toMatchObject({ content: `role:${role.id}` });
		await bot.close();
	});

	test('mentionable options require resolved user or role payloads by default', async () => {
		const bot = await createMockBot({ commands: [MentionableCheckCommand] });

		await expect(bot.slash({ name: 'mentionable-check', options: { target: 'mention-user' } })).rejects.toThrow(
			/mentionableOption/,
		);
		await bot.close();
	});

	test('a plain entity object is coerced to the right option by declared type', async () => {
		const bot = await createMockBot({ commands: [UserCheckCommand, ChannelCheckCommand] });

		// The headline ergonomic: no userOption(...) wrapper — a loose { id, username } is completed and resolved.
		await expect(
			bot.slash({ name: 'user-check', options: { who: { id: 'u1', username: 'bob' } } }),
		).resolves.toMatchObject({ content: 'u1:bob' });

		// A loose { id } works too; missing fields fall back to api* defaults.
		await expect(bot.slash({ name: 'channel-check', options: { room: { id: 'c1' } } })).resolves.toMatchObject({
			content: 'c1',
		});
		await bot.close();
	});

	test('mentionable coercion routes objects to user vs role by shape', async () => {
		const bot = await createMockBot({ commands: [MentionableCheckCommand] });

		await expect(
			bot.slash({ name: 'mentionable-check', options: { target: { id: 'u9', username: 'eve' } } }),
		).resolves.toMatchObject({ content: 'user:u9' });
		await expect(
			bot.slash({ name: 'mentionable-check', options: { target: { id: 'r9', name: 'admin' } } }),
		).resolves.toMatchObject({ content: 'role:r9' });
		await bot.close();
	});

	test('a full api entity object passes through coercion unchanged', async () => {
		const bot = await createMockBot({ commands: [AttachmentCheckCommand] });
		await expect(
			bot.slash({ name: 'attachment-check', options: { file: apiAttachment({ filename: 'proof.pdf' }) } }),
		).resolves.toMatchObject({ content: 'proof.pdf' });
		await bot.close();
	});

	test('interaction payloads carry context and integration owners', () => {
		const payload = chatInputInteraction({
			name: 'context-check',
			context: 1,
			guildLocale: 'es-ES',
			integrationOwners: { '1': 'owner-user' },
		});

		expect(payload.context).toBe(1);
		expect(payload.guild_locale).toBe('es-ES');
		expect(payload.authorizing_integration_owners).toEqual({ '1': 'owner-user' });
	});

	test('un-sessioned entry point commands dispatch and capture replies', async () => {
		const bot = await createMockBot({ commands: [LaunchEntryPoint] });
		const result = await bot.actor({ session: false }).entryPoint();

		expect(result.content).toBe('launched');
		await bot.close();
	});

	test('onUnhandledRest defaults strict, can warn once, or stay silent', async () => {
		const strictDefault = await createMockBot();
		await expect(strictDefault.rest.request('GET', '/applications/missing')).rejects.toThrow(
			/no interceptor or world entity/,
		);
		await strictDefault.close();

		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const noisy = await createMockBot({ onUnhandledRest: 'warn' });
		await noisy.rest.request('GET', '/applications/missing');
		await noisy.rest.request('GET', '/applications/missing');
		expect(warn).toHaveBeenCalledTimes(1);
		await noisy.close();

		const strict = await createMockBot({ onUnhandledRest: 'error' });
		await expect(strict.rest.request('GET', '/applications/missing')).rejects.toThrow(/no interceptor or world entity/);
		await strict.close();

		warn.mockClear();
		const silent = await createMockBot({ onUnhandledRest: 'silent' });
		await silent.rest.request('GET', '/applications/missing');
		expect(warn).not.toHaveBeenCalled();
		await silent.close();
		warn.mockRestore();
	});

	test('message PATCH fallbacks reuse route ids', async () => {
		const bot = await createMockBot();
		const response = await bot.rest.request<{ id: string; channel_id: string }>('PATCH', '/channels/789/messages/456', {
			body: { content: 'edited' },
		});

		expect(response).toMatchObject({ id: '456', channel_id: '789', content: 'edited' });
		await bot.close();
	});

	test('bare dispatches reuse the stable default user id', async () => {
		const bot = await createMockBot({ commands: [IdentityCheckCommand] });
		const first = await bot.slash({ name: 'identity-check' });
		const second = await bot.slash({ name: 'identity-check' });

		expect(first.content).toBe(TEST_USER_ID);
		expect(second.content).toBe(TEST_USER_ID);
		await bot.close();
	});

	test('ephemeral and modal getters expose semantic reply state', async () => {
		const bot = await createMockBot({ commands: [EphemeralCheckCommand, OpenModalCheckCommand] });
		const ephemeral = await bot.slash({ name: 'ephemeral-check' });
		const modal = await bot.slash({ name: 'open-modal-check' });

		expect(ephemeral.ephemeral).toBe(true);
		expect(ephemeral.reply?.body).toMatchObject({ data: { flags: 64 } });
		expect(modal.modal).toEqual({ customId: 'slash-modal', title: 'Slash Modal' });
		await bot.close();
	});

	test('world mutations do not leak back to the original builder', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'clone-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'clone-actor' }) });
		world.registerMember(guild.id, { user: apiUser({ id: 'clone-target' }) });
		const channel = world.registerChannel(guild.id);

		const bot = await createMockBot({ commands: [CloneBanCommand], world });
		await bot.slash({ name: 'clone-ban', guildId: guild.id, channel, user: actor.user });

		expect(bot.world.query.member({ guildId: guild.id, userId: 'clone-target' })).toBeUndefined();
		expect(world.build().members.some(entry => entry.member.user.id === 'clone-target')).toBe(true);
		await bot.close();
	});

	test('route descriptors intercept and query REST calls without raw endpoints', async () => {
		const bot = await createMockBot({ commands: [RouteFetchGuildCommand] });
		bot.rest.intercept(Routes.fetchGuild, () => ({ id: '9', name: 'Stubbed' }));

		const result = await bot.slash({ name: 'route-fetch-guild', guildId: '9' });
		expect(result.content).toBe('Stubbed');
		expect(bot.restCalls(Routes.fetchGuild)[0]?.params).toMatchObject({ guildId: '9' });
		await bot.close();
	});

	test('restCalls reads route descriptors after the stateful step settles', async () => {
		const bot = await createMockBot({ commands: [RouteMessageWriteCommand] });
		await bot.slash({ name: 'route-message-write' });

		const calls = bot.restCalls(Routes.createMessage);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			body: { content: 'side' },
			params: { channelId: 'route-channel' },
		});
		await bot.close();
	});

	test('requireRestCall returns the first matching call with typed params and body', async () => {
		const bot = await createMockBot({ commands: [RouteTwoWritesCommand] });
		await bot.slash({ name: 'route-two-writes' });

		const call = bot.requireRestCall(Routes.createMessage);
		expect(call.params.channelId).toBe('first-channel');
		expect(call.body?.content).toBe('first');
		expect(call).toEqual(bot.restCalls(Routes.createMessage)[0]);
		await bot.close();
	});

	test('requireRestCall names the matcher and the calls seen, without interaction tokens, when nothing matches', async () => {
		const bot = await createMockBot({ commands: [RouteTwoWritesCommand] });
		expect(() => bot.requireRestCall(Routes.fetchGuild)).toThrow(
			'No REST call matched GET /guilds/:guildId. Calls seen: (none)',
		);

		await bot.slash({ name: 'route-two-writes' });
		let message = '';
		try {
			bot.requireRestCall(Routes.fetchGuild);
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain('No REST call matched GET /guilds/:guildId. Calls seen: ');
		expect(message).toContain('POST /channels/first-channel/messages, POST /channels/second-channel/messages');
		expect(message).toMatch(/\/interactions\/[^/]+\/:token\/callback/);
		await bot.close();
	});

	test("actor.requireRestCall reads only that actor's calls", async () => {
		const bot = await createMockBot({ commands: [RouteTwoWritesCommand] });
		const alice = bot.actor({ user: apiUser({ id: 'alice' }) });
		const bob = bot.actor({ user: apiUser({ id: 'bob' }) });
		await alice.slash({ name: 'route-two-writes' });

		expect(alice.requireRestCall(Routes.createMessage).body?.content).toBe('first');
		expect(() => bob.requireRestCall(Routes.createMessage)).toThrow(
			'No REST call matched POST /channels/:channelId/messages',
		);
		await bot.close();
	});

	test('slash accepts array-form option inputs and preserves declared number option types', async () => {
		numericPayloads.length = 0;
		const bot = await createMockBot({ commands: [NumericCheckCommand] });
		const result = await bot.slash({
			name: 'numeric-check',
			options: [
				{ name: 'ratio', value: 1 },
				{ name: 'count', value: 2 },
			],
		});

		expect(result.content).toBe('2:1');
		expect(numericPayloads[0]).toEqual([
			{ name: 'ratio', type: 10, value: 1 },
			{ name: 'count', type: 4, value: 2 },
		]);
		await bot.close();
	});

	test('slash validates options before dispatching to Seyfert by default', async () => {
		const bot = await createMockBot({ commands: [NumericCheckCommand] });

		await expect(bot.slash({ name: 'numeric-check', options: { count: 11, ratio: 1 } })).rejects.toThrow(
			/count.*greater than 10/i,
		);
		await bot.close();
	});

	test('slash rejects duplicate option names in array payloads by default', async () => {
		const bot = await createMockBot({ commands: [NumericCheckCommand] });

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
		await bot.close();
	});

	test('slash rejects non-finite and unsafe numeric option values by default', async () => {
		const bot = await createMockBot({ commands: [NumericCheckCommand] });

		await expect(bot.slash({ name: 'numeric-check', options: { count: Number.NaN, ratio: 1 } })).rejects.toThrow(
			/count.*finite number/i,
		);
		await expect(
			bot.slash({ name: 'numeric-check', options: { count: 1, ratio: Number.POSITIVE_INFINITY } }),
		).rejects.toThrow(/ratio.*finite number/i);
		await expect(
			bot.slash({ name: 'numeric-check', options: { count: Number.MAX_SAFE_INTEGER + 1, ratio: 1 } }),
		).rejects.toThrow(/count.*safe integer/i);
		await bot.close();
	});

	test('channel option validation requires resolved channel payloads to include type when channel_types is declared', async () => {
		const channel = apiChannel({ id: 'text-channel', type: ChannelType.GuildText });
		const bot = await createMockBot({ commands: [ChannelCheckCommand] });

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
		await bot.close();
	});

	test('slash can opt out of option validation for raw payload experiments', async () => {
		const bot = await createMockBot({ commands: [NumericCheckCommand], validateOptions: false });

		await expect(bot.slash({ name: 'numeric-check', options: { count: 11, ratio: 1 } })).resolves.toMatchObject({
			content: '11:1',
		});
		await bot.close();
	});

	test('slash throws for an unregistered subcommand target', async () => {
		const bot = await createMockBot({ commands: [NumericCheckCommand] });

		await expect(
			bot.slash({ name: 'numeric-check', subcommand: 'missing', options: { count: 2, ratio: 1 } }),
		).rejects.toThrow(/subcommand "missing" is not registered/i);
		await bot.close();
	});
});

describe('one dispatcher: the identity binds, the session is the option', () => {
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

	class PanelSelect extends ComponentCommand {
		componentType = 'StringSelect' as const;
		filter(ctx: ComponentContext<'StringSelect'>) {
			return ctx.customId === 'panel:theme';
		}
		async run(ctx: ComponentContext<'StringSelect'>) {
			await ctx.write({ content: `theme:${ctx.interaction.values.join(',')}` });
		}
	}

	class PanelModal extends ModalCommand {
		filter(ctx: ModalContext) {
			return ctx.customId === 'panel:feedback';
		}
		async run(ctx: ModalContext) {
			await ctx.write({ content: `feedback:${ctx.interaction.user.id}:${ctx.interaction.locale}` });
		}
	}

	@Declare({ name: 'slowpost', description: 'Writes, waits on a gate, then writes again' })
	class SlowPostCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.client.messages.write('gate-channel', { content: `first:${ctx.interaction.user.id}` });
			await ctx.write({ content: 'done' });
		}
	}

	test('session: false keeps the whole bound identity instead of restating it per call', async () => {
		const { world, guild, actor, channel } = seedGuildFixture('merged-raw');
		const bot = await createMockBot({ components: [PanelButton], world });

		// Reaching the un-sessioned handle used to mean abandoning actor() and restating user/guild/channel/locale.
		const raw = bot.actor({ member: actor, locale: 'es-ES', allowSyntheticSource: true, session: false });
		const flow = raw.clickButton('panel:confirm');

		expect(flow).toBeInstanceOf(Dispatch);
		const result = await flow;
		expect(result.content).toBe(`panel:${actor.user.id}:${guild.id}:es-ES`);
		expect(bot.restCalls().some(call => call.route.includes(channel.id))).toBe(false);
		await bot.close();
	});

	test('session: false is the concurrency hatch: one identity, two flows in flight', async () => {
		const bot = await createMockBot({ commands: [SlowPostCommand] });
		const raw = bot.actor({ user: apiUser({ id: 'concurrent-one' }), session: false });

		const first = raw.slash({ name: 'slowpost' });
		const second = raw.slash({ name: 'slowpost' });
		await Promise.all([first.until(Routes.createMessage), second.until(Routes.createMessage)]);
		expect(bot.diagnostics().pending.filter(entry => entry.started && !entry.settled)).toHaveLength(2);

		await Promise.all([first, second]);
		// The same two actions through the session surface are refused, which is what makes them different modes.
		const stateful = bot.actor({ user: apiUser({ id: 'concurrent-one' }) });
		const parked = stateful.slash({ name: 'slowpost' });
		await expect(stateful.slash({ name: 'slowpost' })).rejects.toThrow(/already has a pending flow/);
		await parked;
		await bot.close();
	});

	test('allowSyntheticSource binds on the modal step, not only on the un-sessioned one', async () => {
		const { world, actor } = seedGuildFixture('merged-modal');
		const bot = await createMockBot({ components: [PanelModal], world });

		// Per call...
		await expect(
			bot.submitModal('panel:feedback', { rating: '5' }, { allowSyntheticSource: true }),
		).resolves.toMatchObject({ content: `feedback:${actor.user.id}:en-US` });
		// ...and once, on the actor, for the whole flow.
		const panelist = bot.actor({ member: actor, locale: 'es-ES', allowSyntheticSource: true });
		await expect(panelist.submitModal('panel:feedback', { rating: '5' })).resolves.toMatchObject({
			content: `feedback:${actor.user.id}:es-ES`,
		});
		await bot.close();
	});

	test("a synthetic select carries its values, and the actor's opt-in reaches it", async () => {
		const { world, actor } = seedGuildFixture('merged-select');
		const bot = await createMockBot({ components: [PanelSelect], world });
		const panelist = bot.actor({ member: actor, allowSyntheticSource: true });

		// `values` is positional, not part of the options bag: reading it off the bag dispatched an empty selection.
		await expect(panelist.selectMenu('panel:theme', ['dark'])).resolves.toMatchObject({ content: 'theme:dark' });
		await expect(bot.selectMenu('panel:theme', ['light'], { allowSyntheticSource: true })).resolves.toMatchObject({
			content: 'theme:light',
		});
		await bot.close();
	});

	test('a step whose own output does not carry the panel still reaches it synthetically', async () => {
		@Declare({ name: 'brief', description: 'Replies with something unrelated to the panel' })
		class BriefCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'briefing' });
			}
		}

		const { world, guild, actor } = seedGuildFixture('merged-panel');
		const bot = await createMockBot({ commands: [BriefCommand], components: [PanelButton], world });
		const panelist = bot.actor({ member: actor, allowSyntheticSource: true });

		// The panel bot's real shape: every step renders SOMETHING, and none of it is the panel. Taking the last
		// rendered message as the source made the opt-in inert here, which is why these flows dropped to raw.
		await panelist.slash({ name: 'brief' });
		await expect(panelist.clickButton('panel:confirm')).resolves.toMatchObject({
			content: `panel:${actor.user.id}:${guild.id}:en-US`,
		});
		await bot.close();
	});
});
