import { Command, type CommandContext, Declare } from 'seyfert';
import { ChannelType } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { createMockBot, WORLD_EVENT_NAMES } from '../../src/bot/bot';
import { TEST_BOT_ID } from '../../src/bot/constants';
import { apiMember, apiUser } from '../../src/bot/payloads';
import { mockWorld } from '../../src/bot/world';

const englishLang = { greeting: 'Hello!' };

declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof englishLang;
	}
}

describe('world state views and event bridges', () => {
	test('materializes created channels, embeds, components, replies, followups, DMs, and history ordering', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'state-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'state-actor' }) });
		const first = world.registerChannel(guild.id, { id: 'dup-1', name: 'dupe' });
		const second = world.registerChannel(guild.id, { id: 'dup-2', name: 'dupe' });
		world.registerMessage(first.id, { id: 'old-message', content: 'old' });
		world.registerMessage(first.id, { id: 'new-message', content: 'new' });
		let fetchedOriginalId: string | undefined;
		let historyIds: string | undefined;

		@Declare({ name: 'state-flow', description: 'Exercises channel, message, reply, followup, DM, and history views' })
		class StateFlow extends Command {
			async run(ctx: CommandContext) {
				const created = await ctx.client.guilds.channels.create(ctx.guildId ?? '', {
					name: 'acme-s1',
					type: ChannelType.GuildText,
				});
				await ctx.client.messages.write(created.id, {
					content: 'Welcome Acme S1',
					embeds: [{ title: 'Acme S1', fields: [{ name: 'Budget', value: '$5,000' }] }],
					components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: 'approve', label: 'Approve' }] }],
				});

				const history = await ctx.client.channels.fetchMessages(first.id);
				historyIds = history.map(m => m.id).join(',');
				await ctx.client.messages.delete('old-message', first.id);

				await ctx.write({ content: 'initial' });
				fetchedOriginalId = (await ctx.fetchResponse()).id;
				const kept = await ctx.followup({ content: 'followup' });
				const removed = await ctx.followup({ content: 'temp' });
				await ctx.interaction.editMessage(kept.id, { content: 'followup edited' });
				await ctx.interaction.deleteMessage(removed.id);
				await ctx.editOrReply({ content: 'original edited' });
				await ctx.author.write({ content: 'dm hi' });
			}
		}

		await using bot = await createMockBot({ commands: [StateFlow], world });
		await bot.slash({ name: 'state-flow', guildId: guild.id, channel: second, user: actor.user });
		expect(historyIds).toBe('new-message,old-message');

		const created = bot.world.get.channel({ guildId: guild.id, name: 'acme-s1' });
		expect(created?.lastMessage?.content).toContain('Welcome Acme S1');
		expect(created?.lastMessage?.interactiveComponents).toMatchObject([{ customId: 'approve', label: 'Approve' }]);
		expect(created?.lastMessage?.embeds[0]).toMatchObject({
			title: 'Acme S1',
			fields: [{ name: 'Budget', value: '$5,000' }],
		});

		const messages = bot.world.query.channel({ guildId: guild.id, id: second.id })?.messages;
		expect(messages?.map(m => m.content)).toEqual(['original edited', 'followup edited']);
		expect(messages?.[0]?.id).toBe(fetchedOriginalId);
		expect(bot.world.query.dm({ userId: actor.user.id })?.lastMessage?.content).toBe('dm hi');
		expect(bot.world.all.channel({ guildId: guild.id, name: 'dupe' }).map(c => c.id)).toEqual([first.id, second.id]);
		expect(bot.world.query.guild({ id: guild.id })).not.toBe(bot.world.query.guild({ id: guild.id }));
	});

	test('emit bridges member, channel, and message events, respects updateCache:false, and reflects REST role mutations', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'bridge-guild' });
		const role = world.registerRole(guild.id, { id: 'cached-role' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'bridge-actor' }) });
		world.registerMember(guild.id, { user: apiUser({ id: 'cached-target' }), roles: [] });
		const dispatchChannel = world.registerChannel(guild.id);

		@Declare({ name: 'grant', description: 'grants a role' })
		class Grant extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.members.addRole(ctx.guildId ?? '', 'cached-target', role.id);
				await ctx.write({ content: 'granted' });
			}
		}

		await using bot = await createMockBot({ commands: [Grant], world });

		await bot.emit(
			'GUILD_MEMBER_ADD',
			{ guild_id: guild.id, ...apiMember({ user: apiUser({ id: 'joiner' }), roles: ['r1'] }) },
			{ allowNoHandler: true },
		);
		expect(bot.world.query.member({ guildId: guild.id, userId: 'joiner' })?.roles).toEqual(['r1']);

		await bot.emit(
			'GUILD_MEMBER_UPDATE',
			{ guild_id: guild.id, user: apiUser({ id: 'joiner' }), roles: ['r1', 'r2'], nick: 'Joey' },
			{ allowNoHandler: true },
		);
		expect(bot.world.query.member({ guildId: guild.id, userId: 'joiner' })).toMatchObject({
			roles: ['r1', 'r2'],
			nick: 'Joey',
		});

		await bot.emit(
			'GUILD_MEMBER_REMOVE',
			{ guild_id: guild.id, user: apiUser({ id: 'joiner' }) },
			{ allowNoHandler: true },
		);
		expect(bot.world.query.member({ guildId: guild.id, userId: 'joiner' })).toBeUndefined();

		await bot.emit(
			'GUILD_MEMBER_ADD',
			{ guild_id: guild.id, ...apiMember({ user: apiUser({ id: 'ghost' }) }) },
			{ updateCache: false, allowNoHandler: true },
		);
		expect(bot.world.query.member({ guildId: guild.id, userId: 'ghost' })).toBeUndefined();

		await bot.emit(
			'CHANNEL_CREATE',
			{ id: 'c1', guild_id: guild.id, name: 'new-chan', type: 0 },
			{ allowNoHandler: true },
		);
		await bot.emit(
			'MESSAGE_CREATE',
			{ id: 'm1', channel_id: 'c1', author: apiUser({ id: 'u1' }), content: 'hi' },
			{ allowNoHandler: true },
		);
		expect(bot.world.query.channel({ guildId: guild.id, id: 'c1' })?.lastMessage?.content).toBe('hi');
		await bot.emit('MESSAGE_DELETE', { id: 'm1', channel_id: 'c1' }, { allowNoHandler: true });
		expect(bot.world.query.channel({ guildId: guild.id, id: 'c1' })?.messages).toEqual([]);
		await bot.emit('CHANNEL_DELETE', { id: 'c1', guild_id: guild.id }, { allowNoHandler: true });
		expect(bot.world.query.channel({ guildId: guild.id, name: 'new-chan' })).toBeUndefined();

		await bot.slash({ name: 'grant', guildId: guild.id, channel: dispatchChannel, user: actor.user });
		expect(bot.world.query.member({ guildId: guild.id, userId: 'cached-target' })?.roles).toContain('cached-role');
		expect(bot.world.query.member({ guildId: guild.id, userId: 'absent' })).toBeUndefined();
	});

	test('emit bridges reactions (matching REST emoji key), voice state updates, and threads', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'bridge-extra-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'bridge-extra-actor' }) });
		const channel = world.registerChannel(guild.id, { id: 'bridge-extra-channel' });
		const message = world.registerMessage(channel.id, { id: 'bridge-extra-message' });

		@Declare({ name: 'react', description: 'Reacts via REST' })
		class React extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.reactions.add(message.id, channel.id, '🔥');
				await ctx.write({ content: 'reacted' });
			}
		}

		await using bot = await createMockBot({ commands: [React], world });
		expect([...WORLD_EVENT_NAMES].sort()).toEqual(
			[
				'CHANNEL_CREATE',
				'CHANNEL_DELETE',
				'GUILD_MEMBER_ADD',
				'GUILD_MEMBER_REMOVE',
				'GUILD_MEMBER_UPDATE',
				'MESSAGE_CREATE',
				'MESSAGE_DELETE',
				'MESSAGE_REACTION_ADD',
				'MESSAGE_REACTION_REMOVE',
				'MESSAGE_REACTION_REMOVE_ALL',
				'MESSAGE_REACTION_REMOVE_EMOJI',
				'VOICE_STATE_UPDATE',
				'THREAD_CREATE',
				'THREAD_DELETE',
			].sort(),
		);

		await bot.slash({ name: 'react', guildId: guild.id, channel, user: actor.user });
		await bot.emit(
			'MESSAGE_REACTION_ADD',
			{
				channel_id: channel.id,
				message_id: message.id,
				user_id: 'event-reactor',
				emoji: { name: '🔥', id: null },
				guild_id: guild.id,
			},
			{ updateCache: true, allowNoHandler: true },
		);
		expect(bot.world.query.reaction({ channelId: channel.id, messageId: message.id, emoji: '🔥' })?.users).toEqual([
			TEST_BOT_ID,
			'event-reactor',
		]);
		expect(bot.world.query.message({ channelId: channel.id, id: message.id })?.reaction('🔥')).toMatchObject({
			emoji: '🔥',
			count: 2,
		});

		await bot.emit(
			'VOICE_STATE_UPDATE',
			{ guild_id: guild.id, user_id: 'speaker', channel_id: channel.id },
			{ updateCache: true, allowNoHandler: true },
		);
		expect(bot.world.query.voiceState({ guildId: guild.id, userId: 'speaker' })?.channel_id).toBe(channel.id);
		await bot.emit(
			'VOICE_STATE_UPDATE',
			{ guild_id: guild.id, user_id: 'speaker', channel_id: null },
			{ updateCache: true, allowNoHandler: true },
		);
		expect(bot.world.query.voiceState({ guildId: guild.id, userId: 'speaker' })).toBeUndefined();

		await bot.emit(
			'THREAD_CREATE',
			{
				id: 'event-thread',
				guild_id: guild.id,
				parent_id: channel.id,
				type: 11,
				thread_metadata: { archived: false, locked: false, auto_archive_duration: 1440 },
			},
			{ allowNoHandler: true },
		);
		expect(bot.world.query.thread({ guildId: guild.id, id: 'event-thread' })).toMatchObject({
			id: 'event-thread',
			parentId: channel.id,
		});
		await bot.emit('THREAD_DELETE', { id: 'event-thread', guild_id: guild.id }, { allowNoHandler: true });
		expect(bot.world.query.thread({ guildId: guild.id, id: 'event-thread' })).toBeUndefined();
	});
});
