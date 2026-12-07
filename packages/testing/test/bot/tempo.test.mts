import { Command, type CommandContext, ComponentCommand, type ComponentContext, Declare } from 'seyfert';
import { describe, expect, test, vi } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { TEST_USER_ID } from '../../src/bot/constants';
import { apiUser } from '../../src/bot/payloads';
import { Routes } from '../../src/bot/routes';
import { mockWorld } from '../../src/bot/world';
import { GreetCommand } from './_setup';

const englishLang = { greeting: 'Hello!' };

declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof englishLang;
	}
}

describe('actors and dispatch tempo', () => {
	@Declare({ name: 'actor-ban', description: 'Needs actor ban permission', defaultMemberPermissions: ['BanMembers'] })
	class ActorBanCommand extends Command {
		async onPermissionsFail(ctx: CommandContext) {
			await ctx.editOrReply({ content: 'blocked' });
		}
		async run(ctx: CommandContext) {
			await ctx.client.messages.write(ctx.channelId, { content: 'side' });
			await ctx.write({ content: `ok:${ctx.author.id}:${ctx.channelId}` });
		}
	}

	@Declare({ name: 'slowban', description: 'Bans and logs' })
	class SlowBanCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.client.members.ban('1', '42');
			await ctx.write({ content: 'banned' });
			await ctx.followup({ content: 'logged' });
		}
	}

	class OnlyFooButton extends ComponentCommand {
		componentType = 'Button' as const;
		customId = 'foo';
		async run(ctx: ComponentContext) {
			await ctx.write({ content: 'foo' });
		}
	}

	test('actor binds seeded member identity across dispatchers and restCalls exposes populated responses', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'actor-guild' });
		const modRole = world.registerRole(guild.id, { id: 'actor-mod', permissions: ['BanMembers'] });
		const aliceMember = world.registerMember(guild.id, { user: apiUser({ id: 'alice' }), roles: [modRole.id] });
		const bobMember = world.registerMember(guild.id, { user: apiUser({ id: 'bob' }) });
		const channel = world.registerChannel(guild.id, { id: 'actor-channel' });

		await using bot = await createMockBot({ commands: [ActorBanCommand], world });
		const alice = bot.actor({ member: aliceMember });
		const bob = bot.actor({ member: bobMember });

		await expect(alice.slash({ name: 'actor-ban' })).resolves.toMatchObject({
			content: `ok:${aliceMember.user.id}:${channel.id}`,
		});
		expect((bot.restCalls(Routes.createMessage)[0]?.response as { id?: string } | undefined)?.id).toBeDefined();
		await expect(bob.slash({ name: 'actor-ban' })).resolves.toMatchObject({ content: 'blocked' });
	});

	test('await runs full dispatch, until() suspends and chains checkpoints, and rejecting dispatches surface immediately', async () => {
		await using bot = await createMockBot({ commands: [SlowBanCommand], components: [OnlyFooButton] });

		const full = await bot.slash({ name: 'slowban' });
		expect(full.content).toBe('logged');
		expect(full.messages).toMatchObject([{ content: 'banned' }, { content: 'logged' }]);
		expect(full.followups).toMatchObject([{ content: 'logged' }]);

		const raw = bot.actor({ session: false });
		const stepped = raw.slash({ name: 'slowban' });
		const ban = await stepped.until(Routes.ban);
		expect(ban.response).toBeUndefined();
		expect(bot.rest.matchRouteParams(Routes.ban, ban)).toMatchObject({ guildId: '1', userId: '42' });
		const log = await stepped.until(Routes.followup);
		expect(log.body).toMatchObject({ content: 'logged' });
		expect((await stepped).content).toBe('logged');

		await expect(
			raw.clickButton('nomatch', { allowSyntheticSource: true }).until(Routes.createMessage),
		).rejects.toThrow(/no handler matched customId "nomatch"/);
	});

	test('the until() gate holds the dispatch until release, not just until the wait resolves', async () => {
		@Declare({ name: 'spam', description: 'posts three messages back to back' })
		class SpamCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.messages.write(ctx.channelId, { content: 'one' });
				await ctx.client.messages.write(ctx.channelId, { content: 'two' });
				await ctx.client.messages.write(ctx.channelId, { content: 'three' });
			}
		}

		await using bot = await createMockBot({ commands: [SpamCommand] });
		const dispatch = bot.actor({ session: false }).slash({ name: 'spam' });

		const hit = await dispatch.until(Routes.createMessage);
		expect(hit.settled).toBe(false);
		expect(hit.response).toBeUndefined();
		expect(bot.restCalls(Routes.createMessage)).toHaveLength(1);

		for (let turn = 0; turn < 2; turn++) await new Promise(resolve => setImmediate(resolve));
		expect(bot.restCalls(Routes.createMessage)).toHaveLength(1);

		await dispatch;
		expect(bot.restCalls(Routes.createMessage)).toHaveLength(3);
	});

	test('unawaited raw dispatches stay lazy and warn on close, while async disposal closes cleanly', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		try {
			const bot = await createMockBot({ commands: [SlowBanCommand] });
			bot.actor({ session: false }).slash({ name: 'slowban' });
			await new Promise(resolve => setImmediate(resolve));
			expect(bot.rest.actions).toHaveLength(0);
			await bot.close();
			expect(warn).toHaveBeenCalledWith(expect.stringContaining('dispatch(es) were created but never awaited'));

			warn.mockClear();
			{
				await using cleanBot = await createMockBot({ commands: [GreetCommand] });
				expect(cleanBot.defaultUser.id).toBe(TEST_USER_ID);
			}
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});
});
