import { Command, type CommandContext, Declare } from 'seyfert';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createMockBot, type MockBot } from '../../src/bot/bot';
import { DiscordErrors } from '../../src/bot/rest';
import { expectDiscordError, seedGuildFixture } from './_setup';

describe('world-mode existence enforcement', () => {
	let bot: MockBot;
	let guildId: string;
	let channelId: string;
	let actorUserId: string;
	let realRoleId: string;

	beforeAll(async () => {
		const { world, guild, actor, channel } = seedGuildFixture('exist');
		guildId = guild.id;
		channelId = channel.id;
		actorUserId = actor.user.id;
		realRoleId = world.registerRole(guild.id, { id: 'real-role' }).id;
		world.registerMessage(channel.id, { id: 'human-msg', author: actor.user, content: 'theirs' });
		bot = await createMockBot({ world });
	});

	afterAll(async () => {
		await bot.close();
	});

	test('rejects missing guilds, channels, messages, and foreign message edits', async () => {
		await expectDiscordError(bot.rest.request('PUT', '/guilds/ghost-guild/bans/victim'), DiscordErrors.UnknownGuild);
		expect(bot.world.query.ban({ guildId: 'ghost-guild', userId: 'victim' })).toBeUndefined();
		await expectDiscordError(bot.rest.request('GET', '/guilds/ghost-guild/bans/victim'), DiscordErrors.UnknownGuild);
		await expectDiscordError(
			bot.rest.request('POST', '/channels/ghost-channel/messages', { body: { content: 'hi' } }),
			DiscordErrors.UnknownChannel,
		);
		await expectDiscordError(
			bot.rest.request('PATCH', '/channels/ghost-channel', { body: { name: 'renamed' } }),
			DiscordErrors.UnknownChannel,
		);
		await expectDiscordError(bot.rest.request('DELETE', '/channels/ghost-channel'), DiscordErrors.UnknownChannel);

		await expectDiscordError(
			bot.rest.request('PATCH', `/channels/${channelId}/messages/human-msg`, { body: { content: 'hijacked' } }),
			DiscordErrors.CannotEditAnotherUsersMessage,
		);
		expect(bot.world.query.message({ channelId, id: 'human-msg' })?.content).toBe('theirs');

		await expectDiscordError(
			bot.rest.request('DELETE', `/channels/${channelId}/messages/nope`),
			DiscordErrors.UnknownMessage,
		);
		await expectDiscordError(
			bot.rest.request('DELETE', `/channels/${channelId}/messages/ghost-msg/reactions/%F0%9F%91%8D/@me`),
			DiscordErrors.UnknownMessage,
		);
		await expectDiscordError(
			bot.rest.request('POST', `/channels/${channelId}/messages/ghost-message/threads`, { body: { name: 'thread' } }),
			DiscordErrors.UnknownMessage,
		);
		await expectDiscordError(
			bot.rest.request('PUT', `/channels/${channelId}/messages/pins/ghost-message`),
			DiscordErrors.UnknownMessage,
		);
		await expectDiscordError(
			bot.rest.request('GET', `/channels/${channelId}/messages/ghost-message/reactions/thumb`),
			DiscordErrors.UnknownMessage,
		);
		await expectDiscordError(
			bot.rest.request('POST', `/channels/${channelId}/polls/ghost-message/expire`),
			DiscordErrors.UnknownMessage,
		);
		await expectDiscordError(
			bot.rest.request('GET', `/channels/${channelId}/polls/ghost-message/answers/0`),
			DiscordErrors.UnknownMessage,
		);
	});

	test('rejects missing members, users, roles, and bans without phantom writes', async () => {
		await expectDiscordError(
			bot.rest.request('GET', `/guilds/${guildId}/members/ghost-user`),
			DiscordErrors.UnknownMember,
		);
		await expectDiscordError(
			bot.rest.request('PATCH', `/guilds/${guildId}/members/ghost-user`, { body: { nick: 'x' } }),
			DiscordErrors.UnknownMember,
		);
		await expectDiscordError(
			bot.rest.request('DELETE', `/guilds/${guildId}/members/ghost-user`),
			DiscordErrors.UnknownMember,
		);
		await expectDiscordError(
			bot.rest.request('POST', '/users/@me/channels', { body: { recipient_id: 'ghost-user' } }),
			DiscordErrors.UnknownUser,
		);
		await expectDiscordError(
			bot.rest.request('PUT', `/guilds/${guildId}/members/${actorUserId}/roles/ghost-role`),
			DiscordErrors.UnknownRole,
		);
		expect(bot.world.query.member({ guildId, userId: actorUserId })?.roles ?? []).not.toContain('ghost-role');
		await expectDiscordError(
			bot.rest.request('PUT', `/guilds/${guildId}/members/ghost-user/roles/${realRoleId}`),
			DiscordErrors.UnknownMember,
		);
		await expectDiscordError(
			bot.rest.request('PATCH', `/guilds/${guildId}/roles/ghost-role`, { body: { name: 'x' } }),
			DiscordErrors.UnknownRole,
		);
		await expectDiscordError(
			bot.rest.request('DELETE', `/guilds/${guildId}/roles/ghost-role`),
			DiscordErrors.UnknownRole,
		);
		await expectDiscordError(
			bot.rest.request('DELETE', `/guilds/${guildId}/bans/never-banned`),
			DiscordErrors.UnknownBan,
		);
		await expectDiscordError(
			bot.rest.request('GET', `/channels/${channelId}/thread-members/ghost-user`),
			DiscordErrors.UnknownMember,
		);
	});

	test('rejects missing invites, emojis, webhooks, templates, stages, and parent-scoped lists', async () => {
		await expectDiscordError(bot.rest.request('GET', '/invites/ghost-code'), DiscordErrors.UnknownInvite);
		await expectDiscordError(bot.rest.request('DELETE', '/invites/ghost-code'), DiscordErrors.UnknownInvite);
		await expectDiscordError(
			bot.rest.request('PATCH', `/guilds/${guildId}/emojis/ghost-emoji`, { body: { name: 'x' } }),
			DiscordErrors.UnknownEmoji,
		);
		await expectDiscordError(
			bot.rest.request('PATCH', '/webhooks/ghost-webhook', { body: { name: 'x' } }),
			DiscordErrors.UnknownWebhook,
		);
		await expectDiscordError(
			bot.rest.request('GET', '/guilds/templates/ghost-template'),
			DiscordErrors.UnknownGuildTemplate,
		);
		await expectDiscordError(
			bot.rest.request('POST', '/stage-instances', { body: { channel_id: 'ghost-channel' } }),
			DiscordErrors.UnknownChannel,
		);
		await expectDiscordError(
			bot.rest.request('GET', `/stage-instances/${channelId}`),
			DiscordErrors.UnknownStageInstance,
		);
		await expectDiscordError(
			bot.rest.request('DELETE', `/stage-instances/${channelId}`),
			DiscordErrors.UnknownStageInstance,
		);
		await expect(bot.rest.request('GET', `/guilds/${guildId}/templates`)).resolves.toEqual([]);

		for (const route of [
			'/guilds/ghost-guild/roles',
			'/guilds/ghost-guild/channels',
			'/guilds/ghost-guild/bans',
			'/guilds/ghost-guild/threads/active',
			'/guilds/ghost-guild/audit-logs',
			'/guilds/ghost-guild/emojis',
			'/guilds/ghost-guild/emojis/ghost-emoji',
			'/guilds/ghost-guild/auto-moderation/rules',
			'/guilds/ghost-guild/auto-moderation/rules/ghost-rule',
			'/guilds/ghost-guild/stickers',
			'/guilds/ghost-guild/stickers/ghost-sticker',
			'/guilds/ghost-guild/scheduled-events',
			'/guilds/ghost-guild/scheduled-events/ghost-event',
			'/guilds/ghost-guild/templates',
			'/guilds/ghost-guild/soundboard-sounds',
		] as const) {
			await expectDiscordError(bot.rest.request('GET', route), DiscordErrors.UnknownGuild);
		}
		for (const route of [
			'/channels/ghost-channel/messages',
			'/channels/ghost-channel/messages/pins',
			'/channels/ghost-channel/invites',
			'/channels/ghost-channel/webhooks',
			'/channels/ghost-channel/thread-members',
		] as const) {
			await expectDiscordError(bot.rest.request('GET', route), DiscordErrors.UnknownChannel);
		}
		for (const [method, route, body, error] of [
			['PATCH', '/channels/ghost-channel/messages/ghost-message', { content: 'x' }, DiscordErrors.UnknownChannel],
			['DELETE', '/channels/ghost-channel/messages/ghost-message', undefined, DiscordErrors.UnknownChannel],
			['POST', '/channels/ghost-channel/webhooks', { name: 'logs' }, DiscordErrors.UnknownChannel],
			['POST', '/guilds/ghost-guild/templates', { name: 'template' }, DiscordErrors.UnknownGuild],
		] as const) {
			await expectDiscordError(bot.rest.request(method, route, { body }), error);
		}
	});

	test('worldless mode stays lenient: a ban in any guild succeeds', async () => {
		@Declare({ name: 'ban-anywhere', description: 'bans with no world seeded' })
		class BanAnywhere extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.members.ban('any-guild', 'victim');
				await ctx.write({ content: 'banned' });
			}
		}

		const lenient = await createMockBot({ commands: [BanAnywhere], onUnhandledRest: 'silent' });
		const result = await lenient.slash({ name: 'ban-anywhere' });
		expect(result.content).toBe('banned');
		await lenient.close();
	});
});
