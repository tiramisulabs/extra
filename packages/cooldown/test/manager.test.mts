import { ExpirableRedisAdapter, RedisAdapter } from '@slipher/redis-adapter';
import { createMockBot } from '@slipher/testing';
import {
	type AnyContext,
	Cache,
	CacheFrom,
	Client,
	Command,
	Declare,
	Logger,
	MemoryAdapter,
	SubCommand,
} from 'seyfert';
import type { Adapter } from 'seyfert/lib/cache';
import { HandleCommand } from 'seyfert/lib/commands/handle';
import { CommandHandler } from 'seyfert/lib/commands/handler.js';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { Cooldown, CooldownManager, type CooldownProps, type CooldownResult, cooldown as cooldownPlugin } from '../src';
import type { CooldownData } from '../src/resource';

type CooldownContextScope = (context: AnyContext, run: () => unknown) => unknown;

function makeCommand(overrides: Record<string, unknown>) {
	return Object.assign(new (class extends Command {})(), overrides);
}

function makeSub(overrides: Record<string, unknown>) {
	return Object.assign(new (class extends SubCommand {})(), overrides);
}

function propsFrom(decorator: ClassDecorator): CooldownProps {
	class CommandTarget {}
	const Decorated = (decorator(CommandTarget) ?? CommandTarget) as typeof CommandTarget;
	return (new Decorated() as CommandTarget & { cooldown: CooldownProps }).cooldown;
}

function commandContext(overrides: Record<string, unknown> = {}) {
	return {
		command: {},
		fullCommandName: 'ping',
		author: { id: 'user1' },
		guildId: 'guild1',
		channelId: 'channel1',
		...overrides,
	} as unknown as AnyContext;
}

function createClient(commands: Command[] = [], adapter: Adapter = new MemoryAdapter()) {
	const client = new Client({
		getRC: () => ({ debug: false, intents: 0, token: '', locations: { base: '', output: '' } }),
	});
	const handler = new CommandHandler(new Logger({ active: false }), client);
	handler.values = commands;
	client.commands = handler;
	client.handleCommand = new HandleCommand(client);
	client.cache = new Cache(0, adapter, {}, client);
	return client;
}

function createScopedPlugin(client: Client, plugin = cooldownPlugin()) {
	plugin.setup(client);
	const scope = plugin.options?.({} as never).contextScopes?.[0] as CooldownContextScope | undefined;
	if (!scope) throw new Error('Missing cooldown context scope');
	return { plugin, scope };
}

class EvalOnlyMemoryAdapter extends MemoryAdapter {
	evalCalls = 0;

	async eval() {
		this.evalCalls++;
		throw new Error('eval should not be used without an explicit cooldown atomic opt-in');
	}
}

function createAsyncMemoryAdapter() {
	const storage = new MemoryAdapter();
	const adapter = new Proxy(storage, {
		get(target, property, receiver) {
			if (property === 'isAsync') return true;
			const value = Reflect.get(target, property, receiver);
			if (typeof value !== 'function') return value;
			return (...args: unknown[]) => Promise.resolve().then(() => Reflect.apply(value, target, args));
		},
	});
	return { adapter, storage };
}

@Declare({ name: 'global-cooldown', description: 'Command with a global cooldown middleware' })
@Cooldown.user(1_000)
class GlobalCooldownCommand extends Command {
	onMiddlewaresError() {}
	run() {}
}

@Declare({ name: 'default-cooldown', description: 'Command with the default cooldown middleware' })
@Cooldown.user(1_000)
class DefaultCooldownCommand extends Command {
	middlewares = ['cooldown'] as never;
	onMiddlewaresError() {}
	run() {}
}

describe('CooldownManager — explicit check / consume / reset', () => {
	let client: Client;
	let manager: CooldownManager;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(0));

		client = createClient([
			makeCommand({
				name: 'guildOnly',
				description: 'Guild command',
				cooldown: { type: 'user', interval: 1_000, uses: 2 },
				guildId: ['124'],
			}),
			makeCommand({
				name: 'ping',
				description: 'Ping',
				cooldown: { type: 'user', interval: 1_000, uses: 2 },
			}),
			makeCommand({
				name: 'unbounded',
				description: 'No cooldown configured',
			}),
		]);
		manager = new CooldownManager(client);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test('consume tracks limits, blocks when exhausted, refills after interval, and check peeks without mutating', async () => {
		const peek = await manager.check({ name: 'ping', target: 'u1' });
		assert.ok(peek);
		assert.equal(peek.allowed, true);
		assert.equal(peek.remainingUses, 1);
		assert.equal(manager.resource.get('ping:user:u1'), undefined);

		const first = await manager.consume({ name: 'ping', target: 'u1' });
		assert.ok(first);
		assert.equal(first.allowed, true);
		assert.equal(first.remainingMs, 0);
		assert.equal(first.limit, 2);
		assert.equal(first.remainingUses, 1);
		assert.equal(first.key, 'ping:user:u1');
		assert.equal('reason' in first, false);
		assert.equal(manager.resource.get('ping:user:u1')?.lastDrip, first.retryAfter.getTime());

		await manager.consume({ name: 'ping', target: 'u1' });
		const blocked = await manager.consume({ name: 'ping', target: 'u1' });
		assert.ok(blocked);
		assert.equal(blocked.allowed, false);
		assert.equal(blocked.remainingUses, 0);
		assert.equal(blocked.remainingMs, 1_000);
		assert.equal(blocked.retryAfter.getTime(), 1_000);

		vi.advanceTimersByTime(1_500);
		const refilled = await manager.consume({ name: 'ping', target: 'u1' });
		assert.equal(refilled?.allowed, true);
		assert.equal(refilled?.remainingUses, 1);
	});

	test('supports multi-use costs and validates intervals, limits, and costs before mutating', async () => {
		assert.throws(() => manager.consume({ name: 'ping', target: 'u1', cost: 5 }), RangeError);
		assert.throws(() => manager.check({ name: 'ping', target: 'u1', cost: 5 }), RangeError);
		assert.equal(manager.resource.get('ping:user:u1'), undefined);

		const preview = await manager.check({ name: 'ping', target: 'u1', cost: 2 });
		const consumed = await manager.consume({ name: 'ping', target: 'u1', cost: 2 });
		const blocked = await manager.consume({ name: 'ping', target: 'u1' });
		assert.equal(preview?.remainingUses, 0);
		assert.equal(consumed?.allowed, true);
		assert.equal(blocked?.allowed, false);

		const ping = client.commands!.values.find(command => command.name === 'ping')!;
		ping.cooldown = { interval: 0 };
		assert.throws(() => manager.consume({ name: 'ping', target: 'u2' }), /interval/);
		ping.cooldown = { interval: 1_000, uses: 1.5 };
		assert.throws(() => manager.consume({ name: 'ping', target: 'u2' }), /safe integer/);
		ping.cooldown = { interval: 1_000, uses: 2 };
		assert.throws(() => manager.consume({ name: 'ping', target: 'u2', cost: 1.5 }), /safe integer/);
		assert.equal(manager.resource.get('ping:user:u2'), undefined);
	});

	test('reset and explicit guildId scoping resolve global/guild commands without scanning unrelated guilds', async () => {
		assert.equal(await manager.consume({ name: 'guildOnly', target: 'u1' }), undefined);
		assert.equal(await manager.consume({ name: 'guildOnly', target: 'u1', guildId: '123' }), undefined);
		assert.equal((await manager.consume({ name: 'ping', target: 'u1', guildId: '124' }))?.key, 'ping:user:u1');

		await manager.consume({ name: 'guildOnly', target: 'u1', guildId: '124' });
		await manager.consume({ name: 'guildOnly', target: 'u1', guildId: '124' });
		assert.equal(await manager.reset({ name: 'guildOnly', target: 'u1', guildId: '124' }), true);
		const afterReset = await manager.consume({ name: 'guildOnly', target: 'u1', guildId: '124' });
		assert.equal(afterReset?.allowed, true);
		assert.equal(manager.resource.get('guildOnly:user:u1')?.remaining, 1);
	});

	test('returns undefined/false for unbounded or misspelled command names without mutating root buckets', async () => {
		for (const name of ['unbounded', 'ping typo']) {
			assert.equal(await manager.consume({ name, target: 'u1' }), undefined);
			assert.equal(await manager.check({ name, target: 'u1' }), undefined);
			assert.equal(await manager.reset({ name, target: 'u1' }), false);
		}
		assert.equal(manager.resource.get('ping:user:u1'), undefined);
	});

	test('consume replaces corrupt stored buckets with canonical state', async () => {
		const corruptBuckets = [
			{ lastDrip: 1, remaining: 0 },
			{ lastDrip: Number.MAX_SAFE_INTEGER + 1, remaining: 0 },
			{ lastDrip: 0, remaining: 1.5 },
			{ lastDrip: 0, remaining: -1 },
			{ lastDrip: 0, remaining: 3 },
		];
		for (const [index, bucket] of corruptBuckets.entries()) {
			const target = `corrupt-${index}`;
			const key = `ping:user:${target}`;
			await manager.resource.set(CacheFrom.Gateway, key, { interval: 1_000, ...bucket });
			const result = await manager.consume({ name: 'ping', target });
			assert.ok(result?.allowed);
			assert.deepEqual(await manager.resource.get(key), { interval: 1_000, lastDrip: 0, remaining: 1 });
		}
	});
});

describe('CooldownManager — implicit scoped check / consume / reset', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	test('zero-arg verbs throw outside scope and resolve active context without re-resolving by name', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(0));
		const command = makeCommand({ name: 'ping', cooldown: { type: 'user', interval: 1_000, uses: 3 } });
		const client = createClient([command]);
		const { plugin, scope } = createScopedPlugin(client);
		const manager = plugin.manager;

		assert.throws(() => manager.consume(), /Use the explicit/);
		assert.throws(() => manager.check(), /Use the explicit/);
		assert.throws(() => manager.reset(), /Use the explicit/);

		client.handleCommand = {
			resolveCommandFromContent() {
				throw new Error('implicit path should not resolve the command by name');
			},
			getCommandFromContent() {
				throw new Error('implicit path should not resolve the command by name');
			},
		} as never;

		const context = commandContext({ client, command, fullCommandName: 'ping' });
		const first = await scope(context, () => manager.consume());
		assert.equal(first?.key, 'ping:user:user1');
		assert.equal((await scope(context, () => manager.check()))?.remainingUses, 1);
		assert.equal(await scope(context, () => manager.reset()), true);
		assert.equal((await scope(context, () => manager.consume()))?.remainingUses, 2);
	});

	test('implicit path inherits parent cooldown for subcommands and defaults guildId from context', async () => {
		const child = makeSub({ name: 'child' });
		const parent = makeCommand({
			name: 'parent',
			cooldown: { type: 'user', interval: 1_000, uses: 1 },
			options: [child],
		});
		const guildOnly = makeCommand({
			name: 'guildOnly',
			cooldown: { type: 'user', interval: 1_000, uses: 1 },
			guildId: ['124'],
		});
		const client = createClient([parent, guildOnly]);
		const { plugin, scope } = createScopedPlugin(client);

		const subResult = await scope(commandContext({ client, command: child, fullCommandName: 'parent child' }), () =>
			plugin.manager.consume(),
		);
		assert.equal(subResult?.key, 'parent%20child:user:user1');

		const guildResult = await scope(
			commandContext({ client, command: guildOnly, fullCommandName: 'guildOnly', guildId: '124' }),
			() => plugin.manager.consume(),
		);
		assert.equal(guildResult?.key, 'guildOnly:user:user1');
	});
});

describe('CooldownManager — custom target resolver, shared groups, and targets', () => {
	test('encodes custom groups and resolver targets to prevent key collisions', async () => {
		const plain = makeCommand({ name: 'custom', cooldown: { type: () => 'static-target', interval: 1_000 } });
		const encoded = makeCommand({
			name: 'encoded',
			cooldown: { group: 'heavy:jobs', interval: 1_000, type: () => 'tenant:a b' },
		});
		const client = createClient([plain, encoded]);
		const { plugin, scope } = createScopedPlugin(client);

		assert.equal(
			(
				await scope(commandContext({ client, command: plain, fullCommandName: 'custom' }), () =>
					plugin.manager.consume(),
				)
			)?.key,
			'custom:custom:static-target',
		);
		assert.equal(
			(
				await scope(commandContext({ client, command: encoded, fullCommandName: 'encoded' }), () =>
					plugin.manager.consume(),
				)
			)?.key,
			'heavy%3Ajobs:custom:tenant%3Aa%20b',
		);
	});

	test('shared groups and global cooldowns collapse cache keys across commands and users', async () => {
		const client = createClient([
			makeCommand({ name: 'ban', cooldown: { type: 'user', interval: 1_000, group: 'mod' } }),
			makeCommand({ name: 'kick', cooldown: { type: 'user', interval: 1_000, group: 'mod' } }),
			makeCommand({ name: 'broadcast', cooldown: { type: 'global', interval: 1_000 } }),
			makeCommand({ name: 'untyped', cooldown: { interval: 1_000 } }),
		]);
		const manager = new CooldownManager(client);

		assert.equal((await manager.consume({ name: 'untyped', target: 'u1' }))?.key, 'untyped:user:u1');

		const ban = await manager.consume({ name: 'ban', target: 'u1' });
		const kick = await manager.consume({ name: 'kick', target: 'u1' });
		assert.equal(ban?.allowed, true);
		assert.equal(kick?.allowed, false);
		assert.equal(kick?.key, 'mod:user:u1');

		const firstGlobal = await manager.consume({ name: 'broadcast', target: 'u1' });
		const otherUser = await manager.consume({ name: 'broadcast', target: 'u2' });
		assert.equal(firstGlobal?.key, 'broadcast:global:global');
		assert.equal(otherUser?.allowed, false);
		assert.equal(await manager.reset({ name: 'broadcast', target: 'u-arbitrary' }), true);
		assert.equal((await manager.consume({ name: 'broadcast', target: 'u3' }))?.allowed, true);
	});

	test('guild and channel targets fall back to author id in DMs', async () => {
		const guildCommand = makeCommand({ name: 'guildTarget', cooldown: { type: 'guild', interval: 1_000 } });
		const channelCommand = makeCommand({ name: 'channelTarget', cooldown: { type: 'channel', interval: 1_000 } });
		const client = createClient([guildCommand, channelCommand]);
		const { plugin, scope } = createScopedPlugin(client);

		const guildResult = await scope(
			commandContext({ client, command: guildCommand, fullCommandName: 'guildTarget', guildId: undefined }),
			() => plugin.manager.consume(),
		);
		const channelResult = await scope(
			commandContext({ client, command: channelCommand, fullCommandName: 'channelTarget', channelId: undefined }),
			() => plugin.manager.consume(),
		);
		assert.equal(guildResult?.key, 'guildTarget:guild:user1');
		assert.equal(channelResult?.key, 'channelTarget:channel:user1');
	});
});

describe('CooldownManager — atomic storage', () => {
	test('atomic adapter opt-in uses eval, rejects malformed results, and non-opted-in adapters stay on fallback', async () => {
		const ping = () => makeCommand({ name: 'ping', cooldown: { type: 'user', interval: 1_000, uses: 2 } });

		const evalReceipt = vi.fn().mockResolvedValue([0, 750, 750, 2, 0]);
		const optedIn = Object.assign(new MemoryAdapter(), { supportsAtomicCooldowns: true, eval: evalReceipt });
		const optedClient = createClient([ping()], optedIn);
		const optedManager = new CooldownManager(optedClient);
		assert.deepEqual(await optedManager.consume({ name: 'ping', target: 'u1' }), {
			allowed: false,
			remainingMs: 750,
			retryAfter: new Date(750),
			limit: 2,
			remainingUses: 0,
			key: 'ping:user:u1',
		});
		expect(evalReceipt).toHaveBeenCalledOnce();

		const malformed = Object.assign(new MemoryAdapter(), {
			supportsAtomicCooldowns: true,
			eval: vi.fn().mockResolvedValue([1, 0, Number.NaN, 2, 1]),
		});
		await expect(
			new CooldownManager(createClient([ping()], malformed)).consume({ name: 'ping', target: 'u1' }),
		).rejects.toThrow(/invalid result/);

		const evalOnly = new EvalOnlyMemoryAdapter();
		const fallbackManager = new CooldownManager(createClient([ping()], evalOnly));
		const fallback = await fallbackManager.consume({ name: 'ping', target: 'u1' });
		assert.equal(fallback?.allowed, true);
		assert.equal(evalOnly.evalCalls, 0);
		assert.equal(evalOnly.contains('cooldowns', 'ping:user:u1'), true);
	});

	test('serializes concurrent fallback consumes for async non-atomic adapters', async () => {
		const { adapter, storage } = createAsyncMemoryAdapter();
		const client = createClient(
			[makeCommand({ name: 'ping', cooldown: { type: 'user', interval: 1_000, uses: 2 } })],
			adapter as never,
		);
		const manager = new CooldownManager(client);
		const results = await Promise.all(Array.from({ length: 5 }, () => manager.consume({ name: 'ping', target: 'u1' })));
		assert.deepEqual(
			results.filter(r => r?.allowed).map(r => r?.remainingUses),
			[1, 0],
		);
		assert.equal(results.filter(r => r && !r.allowed).length, 3);
		assert.equal((storage.get('cooldowns.ping:user:u1') as CooldownData | null)?.remaining, 0);
	});

	test('Redis atomic path preserves concurrency, dotted key cleanup, and corrupt bucket recovery', async () => {
		const adapter = new RedisAdapter({
			namespace: `cooldown-integration-${process.pid}-${Date.now()}`,
			redisOptions: { url: process.env.SLIPHER_REDIS_URL ?? 'redis://127.0.0.1:6379' },
		});
		const interval = 60_000;
		await adapter.start();
		const client = createClient(
			[
				makeCommand({ name: 'ping', cooldown: { type: 'user', interval, uses: 2 } }),
				makeCommand({
					name: 'dotted',
					cooldown: { group: 'api.v2', type: () => 'tenant.example', interval: 1_000, uses: 1 },
				}),
			],
			adapter,
		);
		const manager = new CooldownManager(client);

		try {
			const results = await Promise.all(
				Array.from({ length: 5 }, () => manager.consume({ name: 'ping', target: 'u1' })),
			);
			assert.equal(results.filter(r => r?.allowed).length, 2);
			assert.equal(results.filter(r => r && !r.allowed).length, 3);
			assert.equal(await adapter.contains('cooldowns', 'ping:user:u1'), true);
			await manager.reset({ name: 'ping', target: 'u1' });
			assert.equal(await adapter.get('cooldowns.ping:user:u1'), undefined);

			await manager.consume({ name: 'dotted', target: 'tenant.example' });
			const dottedId = 'api%2Ev2:custom:tenant%2Eexample';
			assert.equal(await adapter.contains('cooldowns', dottedId), true);
			await manager.reset({ name: 'dotted', target: 'tenant.example' });
			assert.equal(await adapter.contains('cooldowns', dottedId), false);

			const serverTime = async () => {
				const [seconds, microseconds] = (await adapter.client.sendCommand(['TIME'])) as [string, string];
				return Number(seconds) * 1_000 + Math.floor(Number(microseconds) / 1_000);
			};
			const observedAt = await serverTime();
			for (const [index, bucket] of [
				{ lastDrip: Number.MAX_SAFE_INTEGER, remaining: 0 },
				{ lastDrip: Number.MAX_SAFE_INTEGER + 1, remaining: 0 },
				{ lastDrip: observedAt, remaining: 1.5 },
				{ lastDrip: observedAt, remaining: -1 },
				{ lastDrip: observedAt, remaining: 3 },
			].entries()) {
				const target = `corrupt-${index}`;
				const id = `ping:user:${target}`;
				const key = `cooldowns.${id}`;
				await adapter.set(key, { interval, ...bucket }, ['cooldowns', id]);
				const before = await serverTime();
				const result = await manager.consume({ name: 'ping', target });
				const after = await serverTime();
				const stored = (await adapter.get(key)) as CooldownData;
				assert.ok(result?.allowed);
				assert.equal(result.remainingUses, 1);
				assert.equal(stored.interval, interval);
				assert.equal(stored.remaining, 1);
				assert.isAtLeast(stored.lastDrip, before);
				assert.isAtMost(stored.lastDrip, after);
				assert.equal(result.retryAfter.getTime(), stored.lastDrip);
				assert.equal(await adapter.contains('cooldowns', id), true);
				assert.equal(await adapter.client.hGet(`${adapter.namespace}:relationships:owners`, key), key);
			}
		} finally {
			await adapter.flush();
			adapter.client.close();
		}
	});

	test('expirable Redis writes cooldowns with aligned expiration TTLs', async () => {
		const namespace = `cooldown-expirable-${process.pid}-${Date.now()}`;
		const adapter = new ExpirableRedisAdapter(
			{ namespace, redisOptions: { url: process.env.SLIPHER_REDIS_URL ?? 'redis://127.0.0.1:6379' } },
			{ default: { expire: 1_000 } },
		);
		await adapter.start();
		const manager = new CooldownManager(
			createClient([makeCommand({ name: 'ping', cooldown: { type: 'user', interval: 1_000, uses: 2 } })], adapter),
		);
		try {
			await manager.consume({ name: 'ping', target: 'u1' });
			assert.isAbove(await adapter.client.pTTL(`${namespace}:cooldowns.ping:user:u1`), 0);
			const [relationshipTtl] =
				(await adapter.client.hpTTL(`${namespace}:relationships:cooldowns`, 'ping:user:u1')) ?? [];
			assert.isAbove(relationshipTtl ?? -2, 0);
		} finally {
			await adapter.flush();
			adapter.client.close();
		}
	});
});

describe('Cooldown decorators & plugin', () => {
	test('decorator shortcuts assign scoped props, default uses, resolvers, and shared groups', () => {
		assert.deepInclude(propsFrom(Cooldown.user(5_000)), { type: 'user', interval: 5_000, uses: 1 });
		assert.deepInclude(propsFrom(Cooldown.guild(1_000, { uses: 3 })), { type: 'guild', interval: 1_000, uses: 3 });
		assert.equal(propsFrom(Cooldown.channel(1_000)).type, 'channel');
		assert.equal(propsFrom(Cooldown.global(1_000)).type, 'global');
		assert.equal(propsFrom(Cooldown.user(1_000, { uses: 1, group: 'mod' })).group, 'mod');
		const resolver = () => 'k';
		const custom = propsFrom(Cooldown.custom(resolver, 1_000, { group: 'mod' }));
		assert.equal(custom.type, resolver);
		assert.equal(custom.group, 'mod');
	});

	test('installs non-writable client extension, skips default middleware, and rejects re-setup on another client', async () => {
		const plugin = cooldownPlugin();
		assert.equal(plugin.name, '@slipher/cooldown');
		assert.equal(plugin.client?.cooldown({} as never), plugin.manager);
		assert.equal(plugin.ctx?.cooldown({} as never, {} as never), plugin.manager);

		const middlewares: unknown[] = [];
		plugin.register?.({
			middlewares: { add: (...args: unknown[]) => middlewares.push(args) },
			options: { set() {} },
		} as never);
		assert.deepEqual(middlewares, []);

		const bot = await createMockBot({ plugins: [plugin] });
		const client = bot.client as typeof bot.client & { cooldown: CooldownManager };
		assert.equal(client.cooldown, plugin.manager);
		assert.equal(Object.getOwnPropertyDescriptor(client, 'cooldown')?.writable, false);
		assert.throws(() => plugin.setup(createClient()), /another client/);
		await bot.close();
	});

	test('registers optional cooldown middleware with custom global or default friendly messages', async () => {
		const customPlugin = cooldownPlugin({
			middleware: {
				global: true,
				message: (result: CooldownResult, context: AnyContext) =>
					`${'fullCommandName' in context ? context.fullCommandName : 'unknown'}:${result.remainingMs}`,
				name: 'commandCooldown',
			},
		});
		const customBot = await createMockBot({ commands: [GlobalCooldownCommand], plugins: [customPlugin] });
		assert.equal((await customBot.slash({ name: 'global-cooldown' })).denied, false);
		const customBlocked = await customBot.slash({ name: 'global-cooldown' });
		assert.equal(customBlocked.denied, true);
		assert.equal(customBlocked.denial?.middleware, 'commandCooldown');
		assert.match(String(customBlocked.denial?.reason ?? ''), /^global-cooldown:\d+$/);
		await customBot.close();

		const defaultBot = await createMockBot({
			commands: [DefaultCooldownCommand],
			plugins: [cooldownPlugin({ middleware: true })],
		});
		assert.equal((await defaultBot.slash({ name: 'default-cooldown' })).denied, false);
		const defaultBlocked = await defaultBot.slash({ name: 'default-cooldown' });
		assert.equal(defaultBlocked.denial?.middleware, 'cooldown');
		assert.match(String(defaultBlocked.denial?.reason ?? ''), /^This command is cooling down\. Try again <t:\d+:R>\.$/);
		await defaultBot.close();
	});
});
