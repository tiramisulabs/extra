import { createEvent, createPlugin } from 'seyfert';
import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import {
	apiMember,
	apiMessage,
	apiUser,
	channelCreateEvent,
	memberAddEvent,
	memberRemoveEvent,
	messageCreateEvent,
	messageReactionAddEvent,
	messageReactionRemoveEvent,
	threadCreateEvent,
	voiceStateUpdateEvent,
} from '../../src/bot/payloads';
import { isDiscordError } from '../../src/bot/rest';
import { mockWorld } from '../../src/bot/world';

declare module 'seyfert/lib/events/event' {
	interface CustomEvents {
		'di:ready': (payload: { id: string }) => void;
	}
}

describe('emit, event builders, and world bridge', () => {
	test('dispatches SCREAMING_SNAKE, camelCase, and custom plugin events and rejects unhandled events cleanly', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: '123' });
		const welcomeChannel = world.registerChannel(guild.id, { id: 'welcome-channel' });
		world.registerChannel(guild.id, { id: 'custom-event-channel' });
		const seen: string[] = [];
		const onJoin = createEvent({
			data: { name: 'guildMemberAdd' },
			async run(member, client) {
				await client.messages.write(welcomeChannel.id, { content: `Welcome ${member.user.username}` });
			},
		});
		const plugin = createPlugin({
			name: 'custom-event-plugin',
			register(api) {
				api.events.on('di:ready', async (payload, client) => {
					seen.push(payload.id);
					await client.messages.write('custom-event-channel', { content: `custom:${payload.id}` });
				});
			},
		});

		const bot = await createMockBot({ events: [onJoin], plugins: [plugin], world });
		try {
			expect(bot.registeredEvents()).toContain('GUILD_MEMBER_ADD');

			const snake = await bot.emit(
				'GUILD_MEMBER_ADD',
				memberAddEvent(apiMember({ user: apiUser({ id: 'u1', username: 'newbie' }) }), { guildId: guild.id }),
			);
			expect(snake.content).toBe('Welcome newbie');

			const camel = await bot.emit(
				'guildMemberAdd',
				memberAddEvent(apiMember({ user: apiUser({ id: 'u2', username: 'camel' }) }), { guildId: guild.id }),
			);
			expect(camel.content).toBe('Welcome camel');

			const custom = await bot.emit('di:ready', { id: 'container' });
			expect(seen).toEqual(['container']);
			expect(custom.content).toBe('custom:container');

			await expect(bot.emit('custom:missing')).rejects.toThrow(/no custom handler ran/);
			await expect(bot.emit('GUILD_MEMBER_ADDD', { guild_id: '1' })).rejects.toThrow(/no custom handler ran/);
			await expect(
				bot.emit('GUILD_MEMBER_REMOVE', { guild_id: guild.id, user: apiUser({ id: 'u1' }) }),
			).rejects.toThrow(/no handler ran/);
			// Rejected emit did not dirty the world.
			expect(bot.world.query.member({ guildId: guild.id, userId: 'u1' })).toBeDefined();
			await expect(
				bot.emit('CHANNEL_CREATE', { id: 'c', guild_id: guild.id, name: 'x', type: 0 }, { allowNoHandler: true }),
			).resolves.toBeDefined();
		} finally {
			await bot.close();
		}
	});

	test('actor.emit auto-fills guild_id and bound user for SCREAMING_SNAKE and camelCase events', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'evt-guild' });
		const alice = world.registerMember(guild.id, { user: apiUser({ id: 'alice' }), roles: [] });
		const bot = await createMockBot({ world });
		try {
			const actor = bot.actor({ member: alice, guildId: guild.id });
			await actor.emit('GUILD_MEMBER_UPDATE', { roles: ['r1'] }, { allowNoHandler: true });
			expect(bot.world.query.member({ guildId: guild.id, userId: 'alice' })?.roles).toEqual(['r1']);

			await actor.emit('guildMemberUpdate', { roles: ['r2'] }, { allowNoHandler: true });
			expect(bot.world.query.member({ guildId: guild.id, userId: 'alice' })?.roles).toEqual(['r2']);
		} finally {
			await bot.close();
		}
	});

	test('GUILD_MEMBER_ADD replaces data while GUILD_MEMBER_UPDATE upserts and preserves existing fields', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'member-replacement-guild' });
		const bot = await createMockBot({ world });
		try {
			// Upsert unseeded member via UPDATE.
			await bot.emit(
				'GUILD_MEMBER_UPDATE',
				{ guild_id: guild.id, user: apiUser({ id: 'ghost-member' }), roles: ['r1'], nick: 'Ghost' },
				{ allowNoHandler: true },
			);
			expect(bot.world.query.member({ guildId: guild.id, userId: 'ghost-member' })).toMatchObject({
				roles: ['r1'],
				nick: 'Ghost',
			});
			await expect(Promise.resolve(bot.client.cache.members?.raw('ghost-member', guild.id))).resolves.toMatchObject({
				roles: ['r1'],
				nick: 'Ghost',
			});

			const user = apiUser({ id: 'rejoined-member' });
			await bot.emit(
				'GUILD_MEMBER_ADD',
				{
					guild_id: guild.id,
					...apiMember({ user, nick: 'Old', roles: ['old-role'], communicationDisabledUntil: '2030-01-01T00:00:00Z' }),
				},
				{ allowNoHandler: true },
			);
			await bot.emit(
				'GUILD_MEMBER_ADD',
				{
					guild_id: guild.id,
					...apiMember({ user, nick: 'New', roles: ['new-role'], joinedAt: '2026-09-29T00:00:00Z' }),
				},
				{ allowNoHandler: true },
			);
			const replaced = bot.world.query.member({ guildId: guild.id, userId: user.id });
			expect(replaced).toMatchObject({ nick: 'New', roles: ['new-role'] });
			expect(replaced?.communicationDisabledUntil).toBeUndefined();
			await expect(Promise.resolve(bot.client.cache.members?.raw(user.id, guild.id))).resolves.toMatchObject({
				nick: 'New',
				roles: ['new-role'],
			});

			await bot.emit(
				'GUILD_MEMBER_UPDATE',
				{ guild_id: guild.id, user: { id: user.id }, roles: ['updated-role'] },
				{ allowNoHandler: true },
			);
			expect(bot.world.query.member({ guildId: guild.id, userId: user.id })).toMatchObject({
				nick: 'New',
				roles: ['updated-role'],
			});
			await expect(Promise.resolve(bot.client.cache.members?.raw(user.id, guild.id))).resolves.toMatchObject({
				nick: 'New',
				roles: ['updated-role'],
				joined_at: '2026-09-29T00:00:00Z',
			});
		} finally {
			await bot.close();
		}
	});

	test('gateway event validation and REST-parity bridge guards fail as harness errors without dirtying world', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'invalid-event-guild' });
		const channel = world.registerChannel(guild.id, { id: 'invalid-event-channel' });
		const bot = await createMockBot({ world, onCommandError: 'capture' });
		try {
			await expect(
				bot.emit(
					'MESSAGE_CREATE',
					{ ...apiMessage({ id: 'invalid-message', channelId: channel.id }), author: undefined },
					{ allowNoHandler: true },
				),
			).rejects.toThrow(/MESSAGE_CREATE requires id, channel_id, and author\.id/);
			expect(bot.world.query.message({ channelId: channel.id, id: 'invalid-message' })).toBeUndefined();

			await expect(
				bot.emit(
					'THREAD_CREATE',
					{ id: 'guildless-thread', parent_id: channel.id, type: 11 },
					{ allowNoHandler: true },
				),
			).rejects.toThrow(/THREAD_CREATE requires guild_id/);
			expect(bot.world.query.channel({ id: 'guildless-thread' })).toBeUndefined();

			const error = await bot
				.emit('MESSAGE_CREATE', { id: 'bridge-guard-msg', channel_id: channel.id, author: apiUser() } as never, {
					allowNoHandler: true,
				})
				.then(
					() => undefined,
					(reason: unknown) => reason,
				);
			expect(isDiscordError(error)).toBe(false);
			expect((error as Error).message).toMatch(
				/emit\("MESSAGE_CREATE"\).*Cannot send an empty message[\s\S]*updateCache: false/s,
			);
			expect(bot.world.query.message({ channelId: channel.id, id: 'bridge-guard-msg' })).toBeUndefined();
		} finally {
			await bot.close();
		}
	});

	test('world event builders produce payloads that emit applies across entities', async () => {
		const left: string[] = [];
		const onLeave = createEvent({
			data: { name: 'guildMemberRemove' },
			run(member) {
				left.push(member.user.username);
			},
		});
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'builder-guild' });
		const channel = world.registerChannel(guild.id, { id: 'builder-channel' });
		const bot = await createMockBot({ events: [onLeave], world });
		try {
			await bot.emit('GUILD_MEMBER_REMOVE', memberRemoveEvent(apiUser({ username: 'gone' }), { guildId: guild.id }));
			expect(left).toEqual(['gone']);

			await bot.emit(
				'MESSAGE_CREATE',
				messageCreateEvent({ id: 'builder-message', channelId: channel.id, guildId: guild.id, content: 'created' }),
				{ allowNoHandler: true },
			);
			expect(bot.world.query.message({ channelId: channel.id, id: 'builder-message' })?.content).toBe('created');

			await bot.emit(
				'CHANNEL_CREATE',
				channelCreateEvent({ id: 'builder-created-channel', guildId: guild.id, name: 'created-channel' }),
				{ allowNoHandler: true },
			);
			expect(bot.world.query.channel({ id: 'builder-created-channel' })?.name).toBe('created-channel');

			await bot.emit(
				'THREAD_CREATE',
				threadCreateEvent({ id: 'builder-thread', parentId: channel.id, guildId: guild.id, name: 'thread' }),
				{ allowNoHandler: true },
			);
			expect(bot.world.query.channel({ id: 'builder-thread' })?.parentId).toBe(channel.id);

			await bot.emit(
				'VOICE_STATE_UPDATE',
				voiceStateUpdateEvent({ userId: 'voice-user', channelId: channel.id }, { guildId: guild.id }),
				{ allowNoHandler: true },
			);
			expect(bot.world.query.voiceState({ guildId: guild.id, userId: 'voice-user' })?.channel_id).toBe(channel.id);

			await bot.emit(
				'MESSAGE_REACTION_ADD',
				messageReactionAddEvent({
					channelId: channel.id,
					messageId: 'builder-message',
					userId: 'reactor',
					emoji: 'ok:123',
				}),
				{ allowNoHandler: true },
			);
			expect(
				bot.world.query.message({ channelId: channel.id, id: 'builder-message' })?.reaction('ok:123')?.users,
			).toContain('reactor');
			await bot.emit(
				'MESSAGE_REACTION_REMOVE',
				messageReactionRemoveEvent({
					channelId: channel.id,
					messageId: 'builder-message',
					userId: 'reactor',
					emoji: 'ok:123',
				}),
				{ allowNoHandler: true },
			);
			expect(
				bot.world.query.message({ channelId: channel.id, id: 'builder-message' })?.reaction('ok:123'),
			).toBeUndefined();
		} finally {
			await bot.close();
		}
	});

	test('unbridged events warn once unless updateCache: false, while bridged events stay silent', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'bridge-guild' });
		const onBan = createEvent({ data: { name: 'guildBanAdd' }, async run() {} });
		const onJoin = createEvent({ data: { name: 'guildMemberAdd' }, async run() {} });
		const warnings: string[] = [];
		const warn = console.warn;
		console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
		try {
			const bot = await createMockBot({ events: [onBan, onJoin], world });
			try {
				await bot.emit('GUILD_MEMBER_ADD', { guild_id: guild.id, ...apiMember({ user: apiUser({ id: 'j1' }) }) });
				expect(warnings).toEqual([]);

				await bot.emit('GUILD_BAN_ADD', { guild_id: guild.id, user: apiUser({ id: 'b0' }) }, { updateCache: false });
				expect(warnings).toEqual([]);

				await bot.emit('GUILD_BAN_ADD', { guild_id: guild.id, user: apiUser({ id: 'b1' }) });
				await bot.emit('GUILD_BAN_ADD', { guild_id: guild.id, user: apiUser({ id: 'b2' }) });
				expect(warnings).toHaveLength(1);
				expect(warnings[0]).toMatch(/no world bridge.*world state is unchanged/s);
			} finally {
				await bot.close();
			}
		} finally {
			console.warn = warn;
		}
	});
});
