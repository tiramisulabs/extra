import { Command, type CommandContext, createEvent, Declare } from 'seyfert';
import { SeyfertError } from 'seyfert/lib/common';
import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { apiMember, apiUser } from '../../src/bot/payloads';
import { apiError, DiscordErrors, isDiscordError } from '../../src/bot/rest';
import { Routes } from '../../src/bot/routes';
import { mockWorld } from '../../src/bot/world';

const englishLang = { greeting: 'Hello!' };

declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof englishLang;
	}
}

describe('stateful world defaults', () => {
	test('world-backed member/user reads, synthetic reads, intercept overrides, and onUnhandledRest: error', async () => {
		const targetId = 'fetch-target';

		@Declare({ name: 'fetch-member-world', description: 'Fetches a member through REST' })
		class FetchMemberWorld extends Command {
			async run(ctx: CommandContext) {
				const member = await ctx.client.members.raw(ctx.guildId ?? 'synthetic-guild', targetId, true);
				await ctx.write({ content: `${member.user.username}:${member.roles.join(',')}` });
			}
		}

		@Declare({ name: 'fetch-users', description: 'Fetches seeded and missing users' })
		class FetchUsers extends Command {
			async run(ctx: CommandContext) {
				const seeded = await ctx.client.users.fetch('seed-user', true);
				try {
					await ctx.client.users.fetch('missing-user', true);
					await ctx.write({ content: 'missing passed' });
				} catch (error) {
					const unknownUser = isDiscordError(error, { code: DiscordErrors.UnknownUser.code });
					await ctx.write({ content: `${seeded.username}:${unknownUser ? 'Unknown User' : 'error'}` });
				}
			}
		}

		@Declare({ name: 'crosspost', description: 'Calls an unhandled modeled route' })
		class Crosspost extends Command {
			async run(ctx: CommandContext) {
				try {
					await ctx.client.messages.crosspost('some-message', ctx.channelId);
					await ctx.write({ content: 'created' });
				} catch {
					await ctx.write({ content: 'rejected' });
				}
			}
		}

		const world = mockWorld();
		const guild = world.registerGuild({ id: 'fetch-guild' });
		const role = world.registerRole(guild.id, { id: 'seed-role' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'fetch-actor' }) });
		world.registerMember(guild.id, { user: apiUser({ id: targetId, username: 'seeded' }), roles: [role.id] });
		world.registerUser({ id: 'seed-user', username: 'Seeded' });
		const channel = world.registerChannel(guild.id);

		await using bot = await createMockBot({
			commands: [FetchMemberWorld, FetchUsers, Crosspost],
			world,
			onUnhandledRest: 'error',
		});
		const target = { guildId: guild.id, channel, user: actor.user };

		await expect(bot.slash({ name: 'fetch-member-world', ...target })).resolves.toMatchObject({
			content: 'seeded:seed-role',
		});
		await expect(bot.slash({ name: 'fetch-users', ...target })).resolves.toMatchObject({
			content: 'Seeded:Unknown User',
		});
		await expect(bot.slash({ name: 'crosspost', ...target })).resolves.toMatchObject({ content: 'rejected' });

		bot.rest.intercept(Routes.fetchMember, () =>
			apiMember({ user: apiUser({ id: targetId, username: 'stubbed' }), roles: ['stub-role'] }),
		);
		await expect(bot.slash({ name: 'fetch-member-world', ...target })).resolves.toMatchObject({
			content: 'stubbed:stub-role',
		});

		await using synthetic = await createMockBot({ commands: [FetchMemberWorld] });
		await expect(synthetic.slash({ name: 'fetch-member-world' })).resolves.toMatchObject({
			content: 'slipher-test-user:',
		});
	});

	test('member list, role managers, timeouts with simulateGateway:false, and editChannel mutate world and cache', async () => {
		const updates: string[] = [];
		const onUpdate = createEvent({
			data: { name: 'guildMemberUpdate' },
			run([member]) {
				updates.push(member.user.id);
			},
		});
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'mutate-guild' });
		const role = world.registerRole(guild.id, { id: 'bulk-role' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'mutate-actor' }) });
		const targetA = world.registerMember(guild.id, { user: apiUser({ id: 'bulk-target-a' }), roles: [role.id] });
		const targetB = world.registerMember(guild.id, { user: apiUser({ id: 'bulk-target-b' }), roles: [role.id] });
		const channel = world.registerChannel(guild.id, { name: 'before' });
		const timeoutAt = new Date(Date.now() + 60_000).toISOString();

		@Declare({ name: 'mutate-all', description: 'Lists members, mutates roles/timeouts, and renames channel' })
		class MutateAll extends Command {
			async run(ctx: CommandContext) {
				const guildObj = await ctx.guild();
				const members = await guildObj!.members.list({ limit: 1000 }, true);
				const removed: string[] = [];
				for (const member of members) {
					if (!member.roles.keys.includes(role.id)) continue;
					removed.push(member.user.id);
					await member.roles.remove(role.id);
				}

				await ctx.member!.roles.add(role.id);
				await ctx.member!.roles.remove(role.id);
				await ctx.client.members.addRole(ctx.guildId ?? '', targetA.user.id, role.id);
				await ctx.client.members.edit(ctx.guildId ?? '', targetA.user.id, {
					communication_disabled_until: timeoutAt,
				});
				const updatedChan = await ctx.client.channels.edit(channel.id, { name: 'after' }, { guildId: ctx.guildId });
				await ctx.write({
					content: `${removed.join(',')}|${'name' in updatedChan ? (updatedChan.name ?? '') : ''}`,
				});
			}
		}

		await using bot = await createMockBot({
			commands: [MutateAll],
			events: [onUpdate],
			world,
			simulateGateway: false,
		});
		const result = await bot.slash({ name: 'mutate-all', guildId: guild.id, channel, user: actor.user });
		expect(result.content).toBe('bulk-target-a,bulk-target-b|after');
		expect(bot.world.query.member({ guildId: guild.id, userId: targetA.user.id })).toMatchObject({
			roles: [role.id],
			communicationDisabledUntil: timeoutAt,
		});
		expect(bot.world.query.member({ guildId: guild.id, userId: targetB.user.id })?.roles).toEqual([]);
		expect(bot.world.query.member({ guildId: guild.id, userId: actor.user.id })?.roles).toEqual([]);
		expect(bot.world.query.channel({ guildId: guild.id, id: channel.id })?.name).toBe('after');
		await expect(bot.client.members.raw(guild.id, targetB.user.id)).resolves.toMatchObject({ roles: [] });
		expect(updates).toEqual([]);
	});

	test('ban/unban sync world, cache, fetchBans, and remove events, and apiError responders throw SeyfertError', async () => {
		const removed: string[] = [];
		const onRemove = createEvent({
			data: { name: 'guildMemberRemove' },
			run(member) {
				removed.push(member.user.id);
			},
		});
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'ban-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'ban-actor' }) });
		const target = world.registerMember(guild.id, { user: apiUser({ id: 'ban-target' }) });
		const channel = world.registerChannel(guild.id);

		@Declare({ name: 'ban-flow', description: 'Bans, verifies UnknownMember, lists bans, and unbans' })
		class BanFlow extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.members.ban(ctx.guildId ?? '', target.user.id);
				let unknownMember = false;
				try {
					await ctx.client.members.fetch(ctx.guildId ?? '', target.user.id, true);
				} catch (error) {
					unknownMember = isDiscordError(error, { code: DiscordErrors.UnknownMember.code });
				}
				const listed = (await ctx.client.bans.list(ctx.guildId ?? '', undefined, true)).map(b => b.user.id);
				await ctx.client.bans.remove(ctx.guildId ?? '', target.user.id);
				const afterUnban = await ctx.client.bans.list(ctx.guildId ?? '', undefined, true);
				await ctx.write({ content: `${unknownMember}:${listed.join(',')}:${afterUnban.length}` });
			}
		}

		@Declare({ name: 'catch-rest-error', description: 'Catches apiError responder' })
		class CatchRestError extends Command {
			async run(ctx: CommandContext) {
				try {
					await ctx.client.members.ban(ctx.guildId ?? '', 'error-target');
					await ctx.write({ content: 'banned' });
				} catch (error) {
					if (!isDiscordError(error, { status: 403, code: DiscordErrors.MissingPermissions.code })) throw error;
					await ctx.write({ content: 'no permission' });
				}
			}
		}

		await using bot = await createMockBot({ commands: [BanFlow, CatchRestError], events: [onRemove], world });
		const ctxTarget = { guildId: guild.id, channel, user: actor.user };

		await expect(bot.slash({ name: 'ban-flow', ...ctxTarget })).resolves.toMatchObject({
			content: `true:${target.user.id}:0`,
		});
		expect(bot.world.query.member({ guildId: guild.id, userId: target.user.id })).toBeUndefined();
		await expect(Promise.resolve(bot.client.cache.members?.get(target.user.id, guild.id))).resolves.toBeUndefined();
		expect(bot.world.query.guild({ id: guild.id })?.bans).toEqual([]);
		expect(removed).toEqual([target.user.id]);

		bot.rest.intercept(Routes.ban, () => apiError(DiscordErrors.MissingPermissions));
		await expect(bot.slash({ name: 'catch-rest-error', ...ctxTarget })).resolves.toMatchObject({
			content: 'no permission',
		});
		expect(bot.restCalls(Routes.ban).at(-1)?.error).toBeInstanceOf(SeyfertError);
	});

	test('fetchBans pages in ascending id order and lets before win over after', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'ban-page-guild' });
		for (const userId of ['100', '8', '30', '9', '20', '10']) world.registerBan(guild.id, { userId });

		await using bot = await createMockBot({ world });
		const page = async (query?: { limit?: number; before?: string; after?: string }) =>
			(await bot.client.bans.list(guild.id, query, true)).map(ban => ban.user.id);

		expect(await page()).toEqual(['8', '9', '10', '20', '30', '100']);
		expect(await page({ limit: 2 })).toEqual(['8', '9']);
		expect(await page({ after: '9', limit: 2 })).toEqual(['10', '20']);
		expect(await page({ before: '30', limit: 2 })).toEqual(['10', '20']);
		expect(await page({ before: '30', after: '20', limit: 3 })).toEqual(['9', '10', '20']);
	});

	test('member search matches username and nickname prefixes, lowest ids first', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'search-guild' });
		world.registerMember(guild.id, { user: apiUser({ id: '100', username: 'ALpha' }) });
		world.registerMember(guild.id, { user: apiUser({ id: '8', username: 'unrelated', globalName: 'Alpha' }) });
		world.registerMember(guild.id, { user: apiUser({ id: '30', username: 'alpha-three' }) });
		world.registerMember(guild.id, { user: apiUser({ id: '9', username: 'by-nick' }), nick: 'aLpHa nick' });
		world.registerMember(guild.id, { user: apiUser({ id: '10', username: 'contains-alpha' }) });
		world.registerMember(guild.id, { user: apiUser({ id: '7', username: 'alpha-kicked' }) });

		await using bot = await createMockBot({ world });
		const search = async (query: { query: string; limit?: number }) =>
			(await bot.client.members.search(guild.id, query, true)).map(member => member.user.id);

		expect(await search({ query: 'AlP', limit: 1000 })).toEqual(['7', '9', '30', '100']);
		expect(await search({ query: 'alp', limit: 2 })).toEqual(['7', '9']);
		expect(await search({ query: 'alp' })).toEqual(['7']);
		await bot.client.members.kick(guild.id, '7');
		expect(await search({ query: 'alp', limit: 1000 })).toEqual(['9', '30', '100']);
		expect(await search({ query: 'nobody', limit: 1000 })).toEqual([]);
		expect(bot.restCalls(Routes.searchMembers)).toHaveLength(5);

		const rejected = await bot.client.members.search(guild.id, { query: '' }, true).catch((error: unknown) => error);
		expect(isDiscordError(rejected, { code: DiscordErrors.InvalidFormBody.code })).toBe(true);
	});
});
