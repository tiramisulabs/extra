import { join } from 'node:path';
import { Command, type CommandContext, createEvent, createPlugin, Declare, MessageFlags, Middlewares } from 'seyfert';
import { describe, expect, test, vi } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { apiMember, apiUser } from '../../src/bot/payloads';
import { Routes } from '../../src/bot/routes';
import { GreetCommand, globalCalls, seedGuildFixture, testMiddlewares } from './_setup';

const englishLang = { greeting: 'Hello!' };
const missingVideoMessage = {
	flags: MessageFlags.IsComponentsV2,
	components: [
		{
			type: 12,
			items: [{ media: { url: 'attachment://vid7.mp4', content_type: 'video/mp4' } }],
		},
	],
};

declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof englishLang;
	}
}

describe('middlewares, error hooks, and lifecycle', () => {
	@Declare({ name: 'also-greet', description: 'Second command' })
	class AlsoGreetCommand extends Command {
		async run(ctx: CommandContext) {
			await ctx.write({ content: 'also' });
		}
	}

	@Declare({ name: 'blocked-command', description: 'Blocked by middleware' })
	@Middlewares(['blocker'])
	class BlockedCommand extends Command {
		async onMiddlewaresError(ctx: CommandContext, error: string) {
			await ctx.write({ content: `middleware:${error}` });
		}
		async run(ctx: CommandContext) {
			await ctx.write({ content: 'should not run' });
		}
	}

	@Declare({ name: 'throwing-command', description: 'Throws' })
	class ThrowingCommand extends Command {
		async onRunError(ctx: CommandContext, error: unknown) {
			await ctx.write({ content: error instanceof Error ? error.message : 'unknown' });
		}
		async run() {
			throw new Error('boom');
		}
	}

	@Declare({ name: 'default-throwing-command', description: 'Throws for defaults' })
	class DefaultThrowingCommand extends Command {
		async run() {
			throw new Error('default boom');
		}
	}

	@Declare({ name: 'twice', description: 'Writes twice' })
	class WritesTwice extends Command {
		async run(ctx: CommandContext) {
			await ctx.write({ content: 'first' });
			await ctx.write({ content: 'second' });
		}
	}

	test('global middlewares, onMiddlewaresError, command onRunError, and client defaults onRunError all fire', async () => {
		globalCalls.length = 0;
		const bot = await createMockBot({
			commands: [GreetCommand, AlsoGreetCommand, BlockedCommand, ThrowingCommand, DefaultThrowingCommand],
			middlewares: testMiddlewares,
			globalMiddlewares: ['globalCounter'],
			clientOptions: {
				commands: {
					defaults: {
						onRunError: async ctx => {
							await ctx.write({ content: 'default handled' });
						},
					},
				},
			},
		});
		try {
			await bot.slash({ name: 'greet', options: { name: 'one' } });
			await bot.slash({ name: 'also-greet' });
			expect(globalCalls).toEqual(['global', 'global']);

			expect((await bot.slash({ name: 'blocked-command' })).content).toBe('middleware:blocked');
			expect((await bot.slash({ name: 'throwing-command' })).content).toBe('boom');
			expect((await bot.slash({ name: 'default-throwing-command' })).content).toBe('default handled');
		} finally {
			await bot.close();
		}
	});

	test('unhandled command and event errors throw by default and capture onto result.error when configured', async () => {
		const onJoin = createEvent({
			data: { name: 'guildMemberAdd' },
			run() {
				throw new Error('event boom');
			},
		});
		const { world, guild, actor, channel } = seedGuildFixture('err');
		const strict = await createMockBot({ commands: [WritesTwice], events: [onJoin], world });
		try {
			await expect(strict.slash({ name: 'twice', guildId: guild.id, channel, user: actor.user })).rejects.toThrow(
				/already replied/i,
			);
			await expect(
				strict.emit('GUILD_MEMBER_ADD', { guild_id: guild.id, ...apiMember({ user: apiUser() }) }),
			).rejects.toThrow(/event boom/);
		} finally {
			await strict.close();
		}

		const capturedBot = await createMockBot({ commands: [WritesTwice], world, onCommandError: 'capture' });
		try {
			const res = await capturedBot.slash({ name: 'twice', guildId: guild.id, channel, user: actor.user });
			expect(res.error).toBeInstanceOf(Error);
			expect((res.error as Error).message).toMatch(/already replied/i);
			expect(res.content).toBe('first');
		} finally {
			await capturedBot.close();
		}
	});

	test('onCommandError capture covers plugin-loaded and commandsDir REST validation failures without FATAL noise', async () => {
		const { world, guild, actor, channel } = seedGuildFixture('rest-capture');
		const logs: unknown[][] = [];
		const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
			logs.push(args);
		});

		@Declare({ name: 'plugin-broken-video', description: 'Sends a missing attachment ref' })
		class PluginBrokenVideo extends Command {
			async run(ctx: CommandContext) {
				await ctx.proxy.channels(channel.id).messages.post({ body: missingVideoMessage });
			}
		}
		const plugin = createPlugin({
			name: 'plugin-rest-capture',
			register(api) {
				api.commands.add(PluginBrokenVideo);
			},
		});

		const bot = await createMockBot({
			plugins: [plugin],
			commandsDir: join(process.cwd(), 'test/fixtures/e2e-commands'),
			loadModule: path => import(path),
			world,
			onCommandError: 'capture',
		});
		try {
			const pluginRes = await bot.slash({ name: 'plugin-broken-video', guildId: guild.id, channel, user: actor.user });
			expect(pluginRes.error).toBeInstanceOf(Error);
			expect(bot.restCalls(Routes.createMessage)).toHaveLength(1);

			const dirRes = await bot.slash({ name: 'dir-broken-video', guildId: guild.id, channel, user: actor.user });
			expect(dirRes.error).toBeInstanceOf(Error);
			const created = bot.restCalls(Routes.createMessage);
			expect(created).toHaveLength(2);
			expect(created.every(c => c.error instanceof Error)).toBe(true);
			expect(logs.flat().some(value => String(value).includes('FATAL'))).toBe(false);
		} finally {
			await bot.close();
			logSpy.mockRestore();
		}
	});

	test('close is idempotent and reset clears recorded REST actions for reuse', async () => {
		const bot = await createMockBot({ commands: [AlsoGreetCommand] });
		await bot.rest.request('POST', '/channels/reset/messages', { body: { content: 'before reset' } });
		expect(bot.rest.actions.length).toBeGreaterThan(0);

		await bot.reset();
		expect(bot.rest.actions).toHaveLength(0);
		await expect(bot.slash({ name: 'also-greet' })).resolves.toMatchObject({ content: 'also' });

		await bot.close();
		await expect(bot.close()).resolves.toBeUndefined();
		await expect(bot.slash({ name: 'also-greet' })).rejects.toThrow(/closed/i);
	});
});
