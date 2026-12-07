import { Command, type CommandContext, Declare } from 'seyfert';
import { describe, expect, test } from 'vitest';
import { type ApiUser, createMockBot, mockWorld, richUser, TEST_BOT_ID, TEST_USER_ID } from '../../src';
import { apiUser } from '../../src/bot/payloads';
import { DiscordErrors } from '../../src/bot/rest';
import { expectDiscordError } from './_setup';

@Declare({ name: 'whoami', description: 'Reports who is running it and where' })
class WhoAmI extends Command {
	async run(ctx: CommandContext) {
		await ctx.write({ content: `${ctx.author.id}@${ctx.guildId}` });
	}
}

@Declare({ name: 'where-here', description: 'Reports the channel it ran in' })
class WhereHere extends Command {
	async run(ctx: CommandContext) {
		await ctx.write({ content: `${ctx.channelId}` });
	}
}

@Declare({ name: 'ban-target', description: 'Bans the seeded target' })
class BanTarget extends Command {
	async run(ctx: CommandContext) {
		await ctx.client.members.ban(ctx.guildId ?? '', 'identity-target');
		await ctx.write({ content: 'banned' });
	}
}

describe('bot identity and profile synchronization', () => {
	test('configured botUser authors seeded, REST, and interaction messages across guilds and stays frozen after start', async () => {
		const world = mockWorld();
		const identity = world.botUser({
			id: '900000000000000099',
			username: 'my-bot',
			globalName: 'My Bot',
			avatar: 'avatar-hash',
		});
		const first = world.registerGuild({ id: 'profile-a' });
		const second = world.registerGuild({ id: 'profile-b' });
		const here = world.registerBotMember(first.id);
		const there = world.registerBotMember(second.id);
		const channel = world.registerChannel(first.id, { id: 'profile-channel' });
		const actor = world.registerMember(first.id, { user: apiUser({ id: 'profile-actor' }) });
		world.registerMessage(channel.id, { author: world.botUser(), content: 'seeded' });

		@Declare({ name: 'identity', description: 'Replies as the bot' })
		class Identity extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'original' });
				await ctx.followup({ content: 'followup' });
				await ctx.editResponse({ content: 'edited original' });
			}
		}

		await using bot = await createMockBot({ world, commands: [Identity] });
		const expected = {
			id: identity.id,
			username: 'my-bot',
			global_name: 'My Bot',
			avatar: 'avatar-hash',
			bot: true,
		};
		expect(here.user).toMatchObject(expected);
		expect(there.user).toMatchObject(expected);
		// Mutating the builder after boot must not change the running bot's identity.
		world.botUser({ username: 'mutated-after-start' });
		expect(bot.client.botId).toBe(identity.id);
		expect(bot.world.snapshot().botUser).toMatchObject(expected);
		expect(bot.client.me).toMatchObject({ id: identity.id, username: 'my-bot', globalName: 'My Bot', bot: true });

		const rest = await bot.client.messages.write(channel.id, { content: 'REST' });
		await bot.client.messages.edit(rest.id, channel.id, { content: 'REST edited' });
		await bot.slash({ name: 'identity', guildId: first.id, channel, user: actor.user });
		for (const content of ['seeded', 'REST edited', 'edited original', 'followup']) {
			expect(
				bot.inspectChannel(channel.id).messages.find(message => message.payload.content === content)?.payload.author,
			).toMatchObject(expected);
		}

		await bot.seed(builder => {
			const later = builder.registerGuild({ id: 'profile-later' });
			builder.registerBotMember(later.id);
		});
		expect(await bot.client.cache.members?.raw(identity.id, 'profile-later')).toMatchObject({ user: expected });
	});

	test('default profile, username-only fallback, and worldless botUser match across client and REST', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'default-profile-guild' });
		const channel = world.registerChannel(guild.id);
		const member = world.registerBotMember(guild.id);
		world.registerMessage(channel.id, { author: world.botUser(), content: 'seeded default' });
		await using defaultBot = await createMockBot({ world });
		await defaultBot.client.messages.write(channel.id, { content: 'REST default' });
		expect(defaultBot.client.me).toMatchObject({
			id: TEST_BOT_ID,
			username: 'slipher-test-bot',
			globalName: 'Slipher Test Bot',
		});
		expect(member.user.username).toBe('slipher-test-bot');
		expect(defaultBot.inspectChannel(channel.id).messages.map(m => m.payload.author.username)).toEqual([
			'slipher-test-bot',
			'slipher-test-bot',
		]);

		await using standalone = await createMockBot({
			botUser: { id: '900000000000000098', username: 'standalone-bot' },
		});
		expect(standalone.client.me).toMatchObject({
			id: '900000000000000098',
			username: 'standalone-bot',
			globalName: 'standalone-bot',
		});
		const msg = await standalone.client.messages.write('standalone-channel', { content: 'hello' });
		expect(msg.author).toMatchObject({ id: '900000000000000098', username: 'standalone-bot', bot: true });
	});

	test('botId/botUser on createMockBot updates pre-seeded bot members/messages, supports world reuse, and reaches permissions', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'reuse-guild', ownerId: 'reuse-owner' });
		const channel = world.registerChannel(guild.id);
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'identity-actor' }) });
		const botRole = world.registerRole(guild.id, { id: 'identity-bot-role', position: 5 });
		const targetRole = world.registerRole(guild.id, { id: 'identity-target-role', position: 1 });
		const member = world.registerBotMember(guild.id, { roles: [botRole.id] });
		world.registerMember(guild.id, { user: apiUser({ id: 'identity-target' }), roles: [targetRole.id] });
		const seeded = world.registerMessage(channel.id, { author: world.botUser(), content: 'before boot' });

		{
			await using bot = await createMockBot({
				commands: [BanTarget],
				world,
				botUser: { id: '900000000000000097', username: 'option-bot', globalName: 'Option Bot' },
			});
			expect(member.user.id).toBe('900000000000000097');
			expect(seeded.author.id).toBe('900000000000000097');
			await expectDiscordError(
				bot.slash({ name: 'ban-target', guildId: guild.id, channel, user: actor.user }),
				DiscordErrors.MissingPermissions,
			);
		}
		{
			await using reused = await createMockBot({ world, botId: '999' });
			expect(reused.client.botId).toBe('999');
			expect(member.user.id).toBe('999');
		}
	});

	test('conflicting bot ids and pinned world bot ids are enforced', async () => {
		await expect(createMockBot({ botUser: { id: 'profile-id' }, botId: 'other-id' })).rejects.toThrow(
			/conflicts with botId/,
		);

		const w1 = mockWorld();
		w1.botUser({ id: 'world-id' });
		await expect(createMockBot({ world: w1, botId: 'other-id' })).rejects.toThrow(/conflicts with world\.botUser/);

		const w2 = mockWorld();
		const g1 = w2.registerGuild({ id: 'pinned-a' });
		const g2 = w2.registerGuild({ id: 'pinned-b' });
		w2.registerBotMember(g1.id, { botId: 'pinned-bot' });
		expect(() => w2.registerBotMember(g2.id, { botId: 'other-bot' })).toThrow(/already pinned/);
		await expect(createMockBot({ world: w2, botId: 'options-bot' })).rejects.toThrow(
			/conflicts with registerBotMember\(\{ botId: "pinned-bot" \}\)/,
		);
		await using pinned = await createMockBot({ world: w2 });
		expect(pinned.client.botId).toBe('pinned-bot');
	});
});

describe('default dispatch identity and actor binding', () => {
	test('defaultUser follows a sole human member across guilds and falls back to TEST_USER_ID otherwise', async () => {
		const soleWorld = mockWorld();
		const g1 = soleWorld.registerGuild({ id: 'person-a' });
		const g2 = soleWorld.registerGuild({ id: 'person-b' });
		const channel = soleWorld.registerChannel(g1.id);
		soleWorld.registerBotMember(g1.id);
		const user = apiUser({ id: 'travelling-user' });
		soleWorld.registerMember(g1.id, { user });
		soleWorld.registerMember(g2.id, { user });
		await using soleBot = await createMockBot({ commands: [WhoAmI], world: soleWorld });
		expect(soleBot.defaultUser.id).toBe('travelling-user');
		await expect(soleBot.slash({ name: 'whoami', guildId: g1.id, channel })).resolves.toMatchObject({
			content: `travelling-user@${g1.id}`,
		});

		const crowdWorld = mockWorld();
		const cg = crowdWorld.registerGuild({ id: 'crowd-guild' });
		crowdWorld.registerMember(cg.id, { user: apiUser({ id: 'crowd-one' }) });
		crowdWorld.registerMember(cg.id, { user: apiUser({ id: 'crowd-two' }) });
		await using crowdBot = await createMockBot({ world: crowdWorld });
		expect(crowdBot.defaultUser.id).toBe(TEST_USER_ID);

		await using bareBot = await createMockBot({});
		expect(bareBot.defaultUser.id).toBe(TEST_USER_ID);
	});

	test('actor binding derives sole guild/channel (ignoring threads) and rejects mismatched or ambiguous bindings', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'actor-guild' });
		const other = world.registerGuild({ id: 'other-guild' });
		const channel = world.registerChannel(guild.id);
		world.registerThread(channel.id, { id: 'actor-thread' });
		const elsewhere = world.registerChannel(other.id);
		const member = world.registerMember(guild.id, { user: apiUser({ id: 'actor-user' }) });

		await using bot = await createMockBot({ commands: [WhoAmI, WhereHere], world });
		await expect(bot.actor({ user: member.user }).slash({ name: 'whoami' })).resolves.toMatchObject({
			content: `${member.user.id}@${guild.id}`,
		});
		await expect(bot.actor({ member }).slash({ name: 'where-here' })).resolves.toMatchObject({
			content: channel.id,
		});
		expect(() => bot.actor({ member, guildId: other.id })).toThrow(/is not a member of guild "other-guild"/);
		expect(() => bot.actor({ member, channel: elsewhere })).toThrow(/belongs to guild "other-guild"/);

		// Multiple channels or multiple guilds require disambiguation.
		const multiWorld = mockWorld();
		const m1 = multiWorld.registerGuild({ id: 'multi-a' });
		const m2 = multiWorld.registerGuild({ id: 'multi-b' });
		multiWorld.registerChannel(m1.id, { id: 'ch-1' });
		const ch2 = multiWorld.registerChannel(m1.id, { id: 'ch-2' });
		const mUser = apiUser({ id: 'multi-user' });
		const mMember = multiWorld.registerMember(m1.id, { user: mUser });
		multiWorld.registerMember(m2.id, { user: mUser });
		await using multiBot = await createMockBot({ commands: [WhereHere], world: multiWorld });
		expect(() => multiBot.actor({ member: mMember })).toThrow(/is a member of 2 guilds/);
		expect(() => multiBot.actor({ member: mMember, guildId: m1.id })).toThrow(/has 2 channels/);
		await expect(
			multiBot.actor({ member: mMember, guildId: m1.id, channel: ch2 }).slash({ name: 'where-here' }),
		).resolves.toMatchObject({ content: 'ch-2' });
	});

	test('seeding a richUser fixture into a world fails legibly instead of throwing DataCloneError', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'fixture-guild' });
		world.registerMember(guild.id, { user: richUser({ id: 'fixture-user' }) as unknown as ApiUser });

		const error = await createMockBot({ world }).then(
			() => undefined,
			(reason: unknown) => reason,
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		// Each part is asserted alone so Node's raw DataCloneError ("could not be cloned") cannot satisfy it.
		expect(message).toMatch(/apiUser/);
		expect(message).toMatch(/mockCommandContext/);
		// the underlying cause is preserved, not swallowed
		expect(message).toMatch(/could not be cloned/);
	});
});
