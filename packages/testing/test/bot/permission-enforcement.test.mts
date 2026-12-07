import { Command, type CommandContext, Declare } from 'seyfert';
import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { TEST_BOT_ID } from '../../src/bot/constants';
import { apiUser } from '../../src/bot/payloads';
import { DiscordErrors } from '../../src/bot/rest';
import { mockWorld } from '../../src/bot/world';
import { expectDiscordError } from './_setup';

@Declare({ name: 'ban-target', description: 'Bans the seeded target' })
class BanTarget extends Command {
	async run(ctx: CommandContext) {
		await ctx.client.members.ban(ctx.guildId ?? '', 'enforce-target');
		await ctx.write({ content: 'banned' });
	}
}

describe('permission enforcement (opt-in via seeded bot member)', () => {
	test('ban and unban enforce BanMembers permission and role hierarchy', async () => {
		const runBan = async (perms: 'BanMembers'[], botPos: number, targetPos: number) => {
			const world = mockWorld();
			const guild = world.registerGuild({ id: 'enforce-guild', ownerId: 'enforce-owner' });
			const channel = world.registerChannel(guild.id);
			const actor = world.registerMember(guild.id, { user: apiUser({ id: 'enforce-actor' }) });
			const botRole = world.registerRole(guild.id, { id: 'bot-role', permissions: perms, position: botPos });
			const targetRole = world.registerRole(guild.id, { id: 'target-role', position: targetPos });
			world.registerBotMember(guild.id, { roles: [botRole.id] });
			world.registerMember(guild.id, { user: apiUser({ id: 'enforce-target' }), roles: [targetRole.id] });
			const bot = await createMockBot({ commands: [BanTarget], world });
			return { bot, guild, channel, actor };
		};

		// Missing BanMembers rejects both ban and unban.
		{
			const { bot, guild, channel, actor } = await runBan([], 5, 1);
			await expectDiscordError(
				bot.slash({ name: 'ban-target', guildId: guild.id, channel, user: actor.user }),
				DiscordErrors.MissingPermissions,
			);
			await expectDiscordError(
				bot.rest.request('DELETE', `/guilds/${guild.id}/bans/enforce-target`),
				DiscordErrors.MissingPermissions,
			);
			await bot.close();
		}
		// Equal/higher target position is rejected by hierarchy.
		{
			const { bot, guild, channel, actor } = await runBan(['BanMembers'], 5, 5);
			await expectDiscordError(
				bot.slash({ name: 'ban-target', guildId: guild.id, channel, user: actor.user }),
				DiscordErrors.MissingPermissions,
			);
			await bot.close();
		}
		// BanMembers above target succeeds.
		{
			const { bot, guild, channel, actor } = await runBan(['BanMembers'], 5, 1);
			await expect(
				bot.slash({ name: 'ban-target', guildId: guild.id, channel, user: actor.user }),
			).resolves.toMatchObject({ content: 'banned' });
			await bot.close();
		}
	});

	test('role assignment, role edits/deletes, and bulkBan enforce hierarchy and @everyone guards', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'role-guild', ownerId: 'owner-id' });
		const botRole = world.registerRole(guild.id, {
			id: 'bot-role',
			permissions: ['ManageRoles', 'BanMembers'],
			position: 5,
		});
		const highRole = world.registerRole(guild.id, { id: 'high-role', position: 10 });
		world.registerBotMember(guild.id, { roles: [botRole.id] });
		world.registerMember(guild.id, { user: apiUser({ id: 'subject' }), roles: [] });
		world.registerMember(guild.id, { user: apiUser({ id: 'bannable' }), roles: [] });

		const bot = await createMockBot({ world });
		try {
			await expectDiscordError(
				bot.rest.request('PATCH', `/guilds/${guild.id}/members/subject`, { body: { roles: [highRole.id] } }),
				DiscordErrors.MissingPermissions,
			);
			await expectDiscordError(
				bot.rest.request('PUT', `/guilds/${guild.id}/members/subject/roles/${guild.id}`),
				DiscordErrors.InvalidFormBody,
				/@everyone role cannot be added/,
			);
			await expectDiscordError(
				bot.rest.request('PATCH', `/guilds/${guild.id}/roles/${highRole.id}`, { body: { name: 'nope' } }),
				DiscordErrors.MissingPermissions,
			);
			await expectDiscordError(
				bot.rest.request('DELETE', `/guilds/${guild.id}/roles/${highRole.id}`),
				DiscordErrors.MissingPermissions,
			);
			await expectDiscordError(
				bot.rest.request('PATCH', `/guilds/${guild.id}/roles/${guild.id}`, { body: { name: 'everyone' } }),
				DiscordErrors.InvalidFormBody,
				/@everyone role cannot be edited/,
			);
			await expectDiscordError(
				bot.rest.request('DELETE', `/guilds/${guild.id}/roles/${guild.id}`),
				DiscordErrors.InvalidFormBody,
				/@everyone role cannot be deleted/,
			);

			const bulk = (await bot.client.bans.bulkCreate(guild.id, {
				user_ids: ['bannable', 'owner-id'],
			})) as { banned_users: string[]; failed_users: string[] };
			expect(bulk.banned_users).toEqual(['bannable']);
			expect(bulk.failed_users).toEqual(['owner-id']);
			expect(bot.world.query.ban({ guildId: guild.id, userId: 'bannable' })).toBeDefined();
			expect(bot.world.query.ban({ guildId: guild.id, userId: 'owner-id' })).toBeUndefined();
		} finally {
			await bot.close();
		}
	});

	test('channel edits and guild expressions honor role grants and channel deny-overwrites', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'mgmt-guild', ownerId: 'mgmt-owner' });
		const role = world.registerRole(guild.id, { id: 'mgmt-role', permissions: ['ManageChannels'], position: 5 });
		const allowed = world.registerChannel(guild.id, { id: 'allowed-chan' });
		const denied = world.registerChannel(guild.id, {
			id: 'denied-chan',
			overwrites: [{ id: role.id, type: 'role', deny: ['ManageChannels'] }],
		});
		world.registerBotMember(guild.id, { roles: [role.id] });

		const bot = await createMockBot({ world });
		try {
			await expect(
				bot.rest.request('PATCH', `/channels/${allowed.id}`, { body: { name: 'renamed' } }),
			).resolves.toBeDefined();
			await expectDiscordError(
				bot.rest.request('PATCH', `/channels/${denied.id}`, { body: { name: 'renamed' } }),
				DiscordErrors.MissingPermissions,
			);
			await expectDiscordError(
				bot.rest.request('POST', `/guilds/${guild.id}/emojis`, { body: { name: 'sparkle', image: '' } }),
				DiscordErrors.MissingPermissions,
			);
		} finally {
			await bot.close();
		}
	});

	test('thread self-join requires ViewChannel while thread member writes honor parent overwrites', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'thread-perm-guild' });
		const role = world.registerRole(guild.id, {
			id: 'thread-perm-role',
			permissions: ['ViewChannel', 'SendMessagesInThreads'],
			position: 5,
		});
		const parent = world.registerChannel(guild.id, {
			id: 'thread-parent',
			overwrites: [{ id: role.id, type: 'role', deny: ['SendMessagesInThreads'] }],
		});
		const thread = world.registerThread(parent.id, { id: 'thread-child' });
		world.registerBotMember(guild.id, { roles: [role.id] });

		const bot = await createMockBot({ world });
		try {
			await expect(bot.rest.request('PUT', `/channels/${thread.id}/thread-members/@me`)).resolves.toBeUndefined();
			expect(bot.world.all.threadMember({ channelId: thread.id }).map(m => m.userId)).toContain(TEST_BOT_ID);
			await expectDiscordError(
				bot.rest.request('PUT', `/channels/${thread.id}/thread-members/user-1`),
				DiscordErrors.MissingPermissions,
			);
			await expect(bot.rest.request('DELETE', `/channels/${thread.id}/thread-members/@me`)).resolves.toBeUndefined();
			expect(bot.world.all.threadMember({ channelId: thread.id }).map(m => m.userId)).not.toContain(TEST_BOT_ID);
		} finally {
			await bot.close();
		}
	});
});
