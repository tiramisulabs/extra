import { createMockBot } from '@slipher/testing';
import { initLogger } from 'evlog';
import { LogLevels, Logger as SeyfertLogger } from 'seyfert';
import { assert, describe, test } from 'vitest';
import {
	ConsoleLoggerAdapter,
	createLogger,
	evlogTransport,
	extractSeyfertLogContext,
	type LogEntry,
	type LoggerAdapter,
	logger,
	pinoAdapter,
	type RootLogger,
	useLogger,
	type WideEventLogger,
	withLoggerScope,
} from '../src';

type LoggerPlugin = ReturnType<typeof logger>;

class RecordingAdapter implements LoggerAdapter {
	readonly entries: LogEntry[] = [];
	flushes = 0;

	write(entry: LogEntry): void {
		this.entries.push(entry);
	}

	flush(): void {
		this.flushes++;
	}
}

class RejectingFlushAdapter extends RecordingAdapter {
	readonly flushError = new Error('flush failed');

	override flush(): Promise<void> {
		this.flushes++;
		return Promise.reject(this.flushError);
	}
}

class BlockingAdapter extends RecordingAdapter {
	private releaseWrite?: () => void;
	private readonly pendingWrite = new Promise<void>(resolve => {
		this.releaseWrite = resolve;
	});

	override write(entry: LogEntry): Promise<void> {
		this.entries.push(entry);
		return this.pendingWrite;
	}

	release(): void {
		this.releaseWrite?.();
	}
}

function commandContext(loggerInstance: WideEventLogger) {
	return {
		logger: loggerInstance,
		fullCommandName: 'admin ban',
		guildId: 'guild-1',
		channelId: 'channel-1',
		shardId: 2,
		author: { id: 'user-1', username: 'Socram' },
		interaction: { id: 'interaction-1', locale: 'es-ES' },
	};
}

function getLoggerPluginOptions(plugin: LoggerPlugin) {
	const fragment = (plugin.options?.({} as never) ?? {}) as Record<string, unknown>;
	const defaults = { commands: {}, components: {}, modals: {} };
	let transform: ((instance: object, metadata: { kind: 'command' | 'component' | 'modal' }) => unknown) | undefined;
	plugin.register?.({
		commands: {
			observe: (observer: object) => Object.assign(defaults.commands, observer),
			defaults: () => undefined,
		},
		components: { defaults: (h: object) => Object.assign(defaults.components, h) },
		modals: { defaults: (h: object) => Object.assign(defaults.modals, h) },
		handlers: {
			transform: (handler: typeof transform) => {
				transform = handler;
			},
		},
	} as never);
	transform?.(defaults.components, { kind: 'component' });
	transform?.(defaults.modals, { kind: 'modal' });
	return {
		...fragment,
		commands: { defaults: defaults.commands },
		components: { defaults: defaults.components },
		modals: { defaults: defaults.modals },
	} as never;
}

function getLoggerContext(plugin: LoggerPlugin, source: unknown): { logger: WideEventLogger } {
	const loggerInstance = plugin.ctx?.logger(source, {} as never);
	if (!loggerInstance) throw new Error('Logger plugin did not expose ctx.logger.');
	return { logger: loggerInstance };
}

describe('logger plugin', () => {
	test('emits wide events for component and modal collector callbacks', async () => {
		const adapter = new RecordingAdapter();
		const plugin = logger({ renderer: adapter });
		const componentRows = new Map<string, { callback?: (interaction: object) => unknown }>();
		const components = {
			values: componentRows,
			modals: new Map<string, (interaction: object) => unknown>(),
			createComponentCollector(messageId: string) {
				const row: { callback?: (interaction: object) => unknown } = {};
				componentRows.set(messageId, row);
				return {
					run(_match: string | RegExp, callback: (interaction: object) => unknown) {
						row.callback = callback;
					},
				};
			},
			onComponent(messageId: string, interaction: object) {
				return componentRows.get(messageId)?.callback?.(interaction);
			},
			onModalSubmit(interaction: object) {
				const userId = (interaction as { user: { id: string } }).user.id;
				const callback = this.modals.get(userId);
				this.modals.delete(userId);
				return callback?.(interaction);
			},
		};
		const client = { components };
		await plugin.setup?.(client as never, undefined as never);

		const options = getLoggerPluginOptions(plugin);
		const scope = options.contextScopes?.[0] as unknown as (context: object, run: () => unknown) => unknown;
		await scope(
			{
				fullCommandName: 'submission-history',
				interaction: { id: 'command-interaction' },
				author: { id: 'user-1' },
			},
			() => {
				components.createComponentCollector('message-1').run(/^submission-history:/, () => {
					useLogger().add({ page: 2 });
				});
				components.modals.set('user-1', () => {
					useLogger().add({ valid: false });
				});
			},
		);

		await components.onComponent('message-1', {
			customId: 'submission-history:next',
			guildId: 'guild-1',
			channelId: 'channel-1',
			id: 'component-interaction',
			user: { id: 'user-1' },
		});
		await components.onModalSubmit({
			customId: 'dashboard-invite:test',
			guildId: 'guild-1',
			channelId: 'channel-1',
			id: 'modal-interaction',
			user: { id: 'user-1' },
		});
		await plugin.teardown?.(client as never);

		const collectorEntries = adapter.entries.filter(entry => entry.data.collector === true);
		assert.equal(collectorEntries.length, 2);
		assert.deepEqual(collectorEntries[0].data, {
			channelId: 'channel-1',
			collector: true,
			collectorMatch: '/^submission-history:/',
			collectorResult: 'completed',
			command: 'submission-history',
			customId: 'submission-history:next',
			durationMs: collectorEntries[0].data.durationMs,
			guildId: 'guild-1',
			interactionId: 'component-interaction',
			kind: 'component',
			parentInteractionId: 'command-interaction',
			outcome: 'success',
			page: 2,
			userId: 'user-1',
			waitDurationMs: collectorEntries[0].data.waitDurationMs,
		});
		assert.equal(collectorEntries[1].data.kind, 'modal');
		assert.equal(collectorEntries[1].data.parentInteractionId, 'command-interaction');
		assert.equal(collectorEntries[1].data.valid, false);
		assert.equal(collectorEntries[1].message, 'modal collector completed');
	});

	test('level methods emit immediately, wide events omit logs array, and currentContext is frozen', async () => {
		const adapter = new RecordingAdapter();
		const plugin = logger({
			renderer: adapter,
			now: clock([
				new Date('2026-05-29T10:00:00.000Z'),
				new Date('2026-05-29T10:00:00.042Z'),
				new Date('2026-05-29T10:00:00.100Z'),
			]),
		});
		const options = getLoggerPluginOptions(plugin);
		const extension = getLoggerContext(plugin, {
			id: 'interaction-1',
			guildId: 'guild-1',
			channelId: 'channel-1',
			shardId: 2,
			user: { id: 'user-1', username: 'Socram' },
		});

		extension.logger.add({ actorRole: 'admin' });
		const snapshot = extension.logger.currentContext;
		assert.equal(Object.isFrozen(snapshot), true);
		assert.equal(snapshot.actorRole, 'admin');

		extension.logger.warn('target not in guild', { targetUser: 'user-2' });
		assert.equal(adapter.entries.length, 1);
		assert.deepEqual(adapter.entries[0].data, { targetUser: 'user-2' });

		await options.commands?.defaults?.onAfterRun?.(commandContext(extension.logger), undefined);
		assert.equal(adapter.entries.length, 2);
		assert.equal(adapter.entries[1].message, 'command completed');
		assert.deepEqual(adapter.entries[1].data, {
			actorRole: 'admin',
			channelId: 'channel-1',
			command: 'admin ban',
			durationMs: 100,
			guildId: 'guild-1',
			interactionId: 'interaction-1',
			kind: 'command',
			outcome: 'success',
			userId: 'user-1',
		});
		assert.equal('logs' in adapter.entries[1], false);
		assert.equal('levelValue' in adapter.entries[1], false);
	});

	test('extractSeyfertLogContext filters defaults, ignores snake_case, and allows explicit add overrides', async () => {
		const source = {
			fullCommandName: 'image anime',
			guildId: 'guild-1',
			channelId: 'channel-1',
			shardId: 2,
			author: { id: 'user-1', username: 'Socram' },
			interaction: { id: 'interaction-1', locale: 'es-ES' },
		};
		assert.deepEqual(extractSeyfertLogContext(source), {
			channelId: 'channel-1',
			command: 'image anime',
			guildId: 'guild-1',
			interactionId: 'interaction-1',
			userId: 'user-1',
		});
		assert.deepEqual(extractSeyfertLogContext(source, { shardId: true, channelId: false }), {
			command: 'image anime',
			guildId: 'guild-1',
			interactionId: 'interaction-1',
			shardId: 2,
			userId: 'user-1',
		});
		assert.deepEqual(
			extractSeyfertLogContext({
				customId: 'confirm:1',
				guildId: 'guild-1',
				channelId: 'channel-1',
				author: { id: 'user-1' },
				interaction: { id: 'interaction-1' },
			}),
			{
				channelId: 'channel-1',
				customId: 'confirm:1',
				guildId: 'guild-1',
				interactionId: 'interaction-1',
				userId: 'user-1',
			},
		);
		assert.deepEqual(extractSeyfertLogContext({ guild_id: 'g', channel_id: 'c', custom_id: 'x' }), {});

		const adapter = new RecordingAdapter();
		const plugin = logger({ renderer: adapter });
		const options = getLoggerPluginOptions(plugin);
		const extension = getLoggerContext(plugin, { id: 'interaction-1', user: { id: 'user-1', username: 'auto-noise' } });
		extension.logger.add({ username: 'manual' });
		await options.commands?.defaults?.onAfterRun?.(commandContext(extension.logger), undefined);
		assert.equal(adapter.entries[0].data.username, 'manual');
	});

	test('guards concurrent emits, records single error wide events, and logs middleware stops as denials', async () => {
		const blocking = new BlockingAdapter();
		const blockPlugin = logger({ renderer: blocking });
		const blockOptions = getLoggerPluginOptions(blockPlugin);
		const blockExt = getLoggerContext(blockPlugin, { id: 'interaction-1' });
		const first = blockOptions.commands?.defaults?.onAfterRun?.(commandContext(blockExt.logger), undefined);
		const second = blockOptions.commands?.defaults?.onAfterRun?.(commandContext(blockExt.logger), undefined);
		await Promise.resolve();
		assert.equal(blocking.entries.length, 1);
		blocking.release();
		await Promise.all([first, second]);
		assert.equal(blocking.entries.length, 1);

		const adapter = new RecordingAdapter();
		const plugin = logger({ renderer: adapter });
		const options = getLoggerPluginOptions(plugin);
		const errorExt = getLoggerContext(plugin, { id: 'interaction-1', guildId: 'guild-1' });
		const context = commandContext(errorExt.logger);
		const error = new Error('boom');
		await options.commands?.defaults?.onRunError?.(context, error);
		await options.commands?.defaults?.onAfterRun?.(context, error);
		assert.equal(adapter.entries.length, 1);
		assert.equal(adapter.entries[0].level, 'error');
		assert.equal(adapter.entries[0].data.outcome, 'error');
		assert.equal((adapter.entries[0].data.error as Record<string, unknown>).message, 'boom');

		const deniedExt = getLoggerContext(plugin, { id: 'interaction-2' });
		await options.commands?.defaults?.onMiddlewaresError?.(commandContext(deniedExt.logger), 'owner only', {} as never);
		assert.equal(adapter.entries.length, 2);
		assert.equal(adapter.entries[1].level, 'warn');
		assert.equal(adapter.entries[1].data.outcome, 'denied');
		assert.equal(adapter.entries[1].data.reason, 'owner only');
		assert.equal('error' in adapter.entries[1].data, false);
	});

	test('setup installs on Seyfert subsystems, chains internal logs, and restores cleanly even when flush rejects', async () => {
		const previousCustomizer = (SeyfertLogger as unknown as { __callback?: unknown }).__callback;
		for (const rejectFlush of [false, true]) {
			const adapter = rejectFlush ? new RejectingFlushAdapter() : new RecordingAdapter();
			const plugin = logger({ renderer: adapter });
			const previousCommandsLogger = { previous: 'commands' };
			const previousCacheInternalLogger = { previous: 'cache-internal' };
			const client = {
				commands: { logger: previousCommandsLogger },
				components: {},
				events: {},
				langs: {},
				cache: { __logger__: previousCacheInternalLogger },
			};
			await plugin.setup?.(client);
			const rootLogger = client.commands.logger as RootLogger;
			assert.equal(client.components.logger, rootLogger);
			assert.equal(client.events.logger, rootLogger);
			assert.equal(client.langs.logger, rootLogger);
			assert.equal(client.cache.logger, rootLogger);
			assert.equal(client.cache.__logger__, rootLogger);

			if (!rejectFlush) {
				await useLogger().info('member joined', { memberId: 'user-1' });
				assert.equal(adapter.entries[0].message, 'member joined');
				await plugin.teardown?.(client);
			} else {
				let thrown: unknown;
				try {
					await plugin.teardown?.(client);
				} catch (error) {
					thrown = error;
				}
				assert.equal(thrown, (adapter as RejectingFlushAdapter).flushError);
			}

			assert.equal(adapter.flushes, 1);
			assert.equal(client.commands.logger, previousCommandsLogger);
			assert.equal('logger' in client.components, false);
			assert.equal('logger' in client.events, false);
			assert.equal('logger' in client.langs, false);
			assert.equal('logger' in client.cache, false);
			assert.equal(client.cache.__logger__, previousCacheInternalLogger);
			assert.equal((SeyfertLogger as unknown as { __callback?: unknown }).__callback, previousCustomizer);
			assert.throws(() => useLogger(), /before the @slipher\/logger plugin is set up/);
		}

		const adapter = new RecordingAdapter();
		const chained: unknown[][] = [];
		const originalLog = console.log;
		console.log = () => undefined;
		SeyfertLogger.customize((self, level, args) => {
			chained.push([self.name, level, args]);
			return args;
		});
		const bot = await createMockBot({
			plugins: [logger({ renderer: adapter, now: () => new Date('2026-05-29T10:00:00.000Z') })],
		});
		try {
			new SeyfertLogger({ name: '[API]', active: true }).info('identify', { requestId: 'req-1' });
			new SeyfertLogger({ name: '[Gateway]', active: true }).error('lost shard', new Error('socket closed'));
		} finally {
			await bot.close();
			SeyfertLogger.customize((_self, _level, args) => args);
			console.log = originalLog;
		}
		assert.equal(adapter.entries.length, 2);
		assert.deepEqual(adapter.entries[0].data, { _source: 'seyfert:API', details: { requestId: 'req-1' } });
		assert.equal((adapter.entries[1].data.err as Record<string, unknown>).message, 'socket closed');
		assert.deepEqual(chained[0], ['[API]', LogLevels.Info, ['identify', { requestId: 'req-1' }]]);
	});

	test('useLogger and withLoggerScope handle ambient events, failures, and out-of-order teardown', async () => {
		const firstAdapter = new RecordingAdapter();
		const secondAdapter = new RecordingAdapter();
		const firstBot = await createMockBot({ plugins: [logger({ renderer: firstAdapter })] });
		const secondBot = await createMockBot({ plugins: [logger({ renderer: secondAdapter })] });

		await firstBot.close();
		await useLogger().info('ready');
		assert.equal(firstAdapter.entries.length, 0);
		assert.equal(secondAdapter.entries[0].message, 'ready');

		const event = useLogger();
		event.add({ source: 'event', interactionId: 'interaction-1' });
		await event.emit({ message: 'interactionCreate received' });
		assert.equal(secondAdapter.entries[1].data.outcome, 'success');

		const result = await withLoggerScope({ kind: 'job', jobId: 'job-1' }, () => {
			useLogger().add({ processed: 2 });
			return 'done';
		});
		assert.equal(result, 'done');
		assert.equal(secondAdapter.entries[2].data.kind, 'job');
		assert.equal(secondAdapter.entries[2].data.jobId, 'job-1');
		assert.equal(secondAdapter.entries[2].data.processed, 2);
		assert.equal(secondAdapter.entries[2].data.outcome, 'success');

		const boom = new Error('boom');
		let thrown: unknown;
		try {
			await withLoggerScope({ kind: 'job' }, () => {
				throw boom;
			});
		} catch (error) {
			thrown = error;
		}
		assert.equal(thrown, boom);
		assert.equal(secondAdapter.entries[3].data.outcome, 'error');
		assert.equal((secondAdapter.entries[3].data.error as Record<string, unknown>).message, 'boom');

		await secondBot.close();
		assert.throws(() => useLogger(), /before the @slipher\/logger plugin is set up/);
	});

	test('context scopes expose command logger without mutating contexts or hard-coding component kind', async () => {
		const adapter = new RecordingAdapter();
		const plugin = logger({ renderer: adapter, level: 'debug' });
		const options = getLoggerPluginOptions(plugin);
		const extension = getLoggerContext(plugin, { id: 'interaction-1' });
		const context = commandContext(extension.logger);

		await options.contextScopes?.[0]?.(context, async () => {
			await options.commands?.defaults?.onBeforeMiddlewares?.(context);
			const scopedLogger = useLogger();
			assert.equal(scopedLogger, extension.logger);
			scopedLogger.add({ serviceUser: 'user-1' });
			scopedLogger.info('loaded user service');
			await options.commands?.defaults?.onAfterRun?.(context, undefined);
		});
		assert.deepEqual(
			adapter.entries.map(entry => entry.message),
			['command received', 'loaded user service', 'command completed'],
		);
		assert.equal(adapter.entries[2].data.serviceUser, 'user-1');

		const plainContext = { fullCommandName: 'ping' };
		await options.contextScopes?.[0]?.(plainContext, async () => {
			useLogger().add({ requestId: 'request-1' });
			await options.commands?.defaults?.onAfterRun?.(plainContext, undefined);
		});
		assert.equal('logger' in plainContext, false);
		assert.equal(adapter.entries[3].data.requestId, 'request-1');

		const componentExt = getLoggerContext(plugin, { customId: 'button:confirm' });
		assert.equal(componentExt.logger.currentContext.kind, undefined);
		await options.components?.defaults?.onAfterRun?.(
			{ logger: componentExt.logger, customId: 'button:confirm' },
			undefined,
		);
		assert.equal(adapter.entries[4].data.kind, 'component');
	});
});

describe('logger adapters', () => {
	test('ConsoleLoggerAdapter formats pretty text, colorizes errors under any field, and keeps plain objects', async () => {
		const calls: unknown[][] = [];
		const originalNoColor = process.env.NO_COLOR;
		const originalForceColor = process.env.FORCE_COLOR;
		const originalInfo = console.info;
		const originalError = console.error;
		console.info = (...args: unknown[]) => calls.push(args);
		console.error = (...args: unknown[]) => calls.push(args);

		try {
			process.env.NO_COLOR = '1';
			new ConsoleLoggerAdapter().write({
				bindings: { name: 'bot', shardId: 1 },
				data: { guildId: 'guild-1', level: 'critical', message: 'override' },
				level: 'info',
				message: 'ready',
				time: new Date('2026-05-29T10:00:00.000Z'),
			});
			assert.equal(calls[0][0], '10:00:00.000 CRITICAL [bot] override\n    shardId   1\n    guildId   guild-1');

			await createLogger({ now: () => new Date('2026-05-29T10:00:00.000Z') }).error(
				{ cause: new Error('socket closed'), command: 'ban' },
				'command failed',
			);
			const anyFieldOutput = calls[1][0] as string;
			assert.ok(anyFieldOutput.includes('    Error: socket closed'));
			assert.equal(/cause\s+\{/.test(anyFieldOutput), false);

			new ConsoleLoggerAdapter().write({
				bindings: {},
				data: { notification: { name: 'welcome', message: 'hello' } },
				level: 'info',
				message: 'received',
				time: new Date('2026-05-29T10:00:00.000Z'),
			});
			assert.match(calls[2][0] as string, /notification\s+\{"name":"welcome","message":"hello"\}/);

			delete process.env.NO_COLOR;
			process.env.FORCE_COLOR = '1';
			await createLogger({ now: () => new Date('2026-05-29T10:00:00.000Z') }).error(
				{ command: 'ban' },
				'command failed',
				new Error('socket closed'),
			);
			const colored = calls[3][0] as string;
			assert.ok(colored.includes('ERROR\x1b[0m'));
			assert.ok(colored.includes('    Error: socket closed'));
		} finally {
			if (originalNoColor === undefined) delete process.env.NO_COLOR;
			else process.env.NO_COLOR = originalNoColor;
			if (originalForceColor === undefined) delete process.env.FORCE_COLOR;
			else process.env.FORCE_COLOR = originalForceColor;
			console.info = originalInfo;
			console.error = originalError;
		}
	});

	test('ConsoleLoggerAdapter writes JSON in production including serialized Error fields', () => {
		const calls: unknown[][] = [];
		const originalEnv = process.env.NODE_ENV;
		const originalInfo = console.info;
		const originalError = console.error;
		process.env.NODE_ENV = 'production';
		console.info = (...args: unknown[]) => calls.push(args);
		console.error = (...args: unknown[]) => calls.push(args);

		try {
			new ConsoleLoggerAdapter().write({
				bindings: { name: 'bot' },
				data: { guildId: 'guild-1' },
				level: 'info',
				message: 'ready',
				time: new Date('2026-05-29T10:00:00.000Z'),
			});
			new ConsoleLoggerAdapter().write({
				bindings: {},
				data: { error: new Error('Missing Permissions') },
				level: 'error',
				message: 'command failed',
				time: new Date('2026-05-29T10:00:00.000Z'),
			});
		} finally {
			if (originalEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = originalEnv;
			console.info = originalInfo;
			console.error = originalError;
		}

		assert.equal(
			calls[0][0],
			JSON.stringify({
				time: '2026-05-29T10:00:00.000Z',
				level: 'info',
				message: 'ready',
				name: 'bot',
				guildId: 'guild-1',
			}),
		);
		const parsed = JSON.parse(calls[1][0] as string);
		assert.equal(parsed.error.message, 'Missing Permissions');
		assert.equal(typeof parsed.error.stack, 'string');
	});

	test('pinoAdapter forwards unapplied bindings, propagates child bindings, and receives serialized errors', async () => {
		const childCalls: unknown[] = [];
		const calls: unknown[][] = [];
		const target = {
			child(bindings: Record<string, unknown>) {
				childCalls.push(bindings);
				return this;
			},
			info: (...args: unknown[]) => calls.push(args),
			error: (...args: unknown[]) => calls.push(args),
		};
		const adapter = pinoAdapter(target).child?.({ name: 'bot', shardId: 1 }) ?? pinoAdapter(target);
		await adapter.write({
			bindings: { cluster: 'use1', name: 'bot', region: 'us-east', shardId: 1 },
			data: { guildId: 'guild-1', region: 'runtime' },
			level: 'info',
			message: 'ready',
			time: new Date('2026-05-29T10:00:00.000Z'),
		});
		assert.deepEqual(childCalls, [{ name: 'bot', shardId: 1 }]);
		assert.deepEqual(calls[0], [{ cluster: 'use1', region: 'runtime', guildId: 'guild-1' }, 'ready']);

		const root = createLogger({ renderer: new RecordingAdapter(), transports: [pinoAdapter(target)] });
		await root.error({ operation: 'sync' }, 'request failed', new Error('connection closed'));
		const payload = calls[1][0] as Record<string, unknown>;
		assert.equal((payload.error as Record<string, unknown>).message, 'connection closed');
	});

	test('evlogTransport routes redacted entries, wide warns without HTTP fields, and immediate defaults', async () => {
		const events: Array<Record<string, unknown>> = [];
		initLogger({
			_suppressDrainWarning: true,
			silent: true,
			redact: { paths: ['secret'], builtins: false },
			drain(context) {
				events.push(context.event as Record<string, unknown>);
			},
		});
		const adapter = evlogTransport();
		await adapter.write({
			bindings: { service: 'bot' },
			data: { command: 'deploy', secret: 'token' },
			level: 'info',
			message: 'command completed',
			time: new Date('2026-05-29T10:00:00.000Z'),
		});
		await adapter.write({
			bindings: {},
			data: { durationMs: 12, kind: 'command', outcome: 'denied' },
			level: 'warn',
			message: 'command permission denied',
			shape: 'wide',
			time: new Date('2026-05-29T10:00:00.000Z'),
		});
		await adapter.write({
			bindings: {},
			data: { durationMs: 12, kind: 'command', outcome: 'success' },
			level: 'info',
			message: 'looks wide but is not declared',
			time: new Date('2026-05-29T10:00:00.000Z'),
		});
		await flushEvlogDrain();

		assert.equal(events.length, 3);
		assert.equal(events[0]!.secret, '[REDACTED]');
		assert.equal('status' in events[1]!, false);
		assert.equal('method' in events[1]!, false);
		assert.equal(events[2]!.source, 'app');
	});

	test('evlogTransport serializes error causes, preserves derived source/tag, and supports config init', async () => {
		const events: Array<Record<string, unknown>> = [];
		initLogger({
			_suppressDrainWarning: true,
			silent: true,
			drain(context) {
				events.push(context.event as Record<string, unknown>);
			},
		});
		const adapter = evlogTransport();
		const root = createLogger({ name: 'service', renderer: new RecordingAdapter(), transports: [adapter] });
		const cause = new TypeError('database unavailable');
		const error = Object.assign(new Error('request failed', { cause }), { code: 'E_REQUEST_FAILED' });
		await root.event({ operation: 'sync', requestId: 'request-1' }).emit({ error, message: 'request failed' });

		await adapter.write({
			bindings: { name: 'bot-service' },
			data: { _source: 'seyfert:Gateway', source: 'webhook' },
			level: 'info',
			message: 'ready',
			time: new Date('2026-05-29T10:00:00.000Z'),
		});
		await adapter.write({
			bindings: { name: 'tohka-bot' },
			data: {},
			level: 'info',
			message: 'Tohka is ready',
			time: new Date('2026-05-29T10:00:00.000Z'),
		});
		await adapter.write({
			bindings: { name: 'bot-service' },
			data: { _source: 'seyfert:Gateway', durationMs: 3, kind: 'event', outcome: 'success', source: 'webhook' },
			level: 'info',
			message: 'BOT_READY completed',
			shape: 'wide',
			time: new Date('2026-05-29T10:00:01.000Z'),
		});
		await flushEvlogDrain();

		const serialized = JSON.parse(JSON.stringify(events[0])) as Record<string, unknown>;
		const serializedError = serialized.error as Record<string, unknown>;
		assert.equal(serializedError.code, 'E_REQUEST_FAILED');
		assert.equal((serializedError.cause as Record<string, unknown>).message, 'database unavailable');
		assert.equal(events[1]!.source, 'seyfert:Gateway');
		assert.equal(events[2]!.tag, 'tohka-bot');
		assert.equal('name' in events[2]!, false);
		assert.equal(events[3]!.source, 'seyfert:Gateway');

		const configuredEvents: Array<Record<string, unknown>> = [];
		const configured = evlogTransport({
			_suppressDrainWarning: true,
			drain(context: { event: Record<string, unknown> }) {
				configuredEvents.push(context.event);
			},
		});
		await configured.write({
			bindings: { name: 'svc-from-name' },
			data: {},
			level: 'info',
			message: 'ready',
			time: new Date('2026-05-29T10:00:00.000Z'),
		});
		await flushEvlogDrain();
		assert.equal(configuredEvents[0]!.service, 'svc-from-name');
	});

	test('evlogTransport maps snake_case trace fields while letting caller-supplied traceId win', async () => {
		const events: Array<Record<string, unknown>> = [];
		initLogger({
			_suppressDrainWarning: true,
			env: { service: 'bot-service' },
			silent: true,
			drain(context) {
				events.push(context.event as Record<string, unknown>);
			},
		});
		const adapter = evlogTransport();
		const traceId = '0af7651916cd43dd8448eb211c80319c';
		const spanId = 'b7ad6b7169203331';

		await adapter.write({
			bindings: { name: 'bot-service' },
			data: {
				_source: 'seyfert:Seyfert',
				durationMs: 12,
				kind: 'event',
				outcome: 'success',
				span_id: spanId,
				trace_id: traceId,
			},
			level: 'info',
			message: 'BOT_READY completed',
			shape: 'wide',
			time: new Date('2026-05-29T10:00:00.000Z'),
		});
		await adapter.write({
			bindings: { name: 'bot-service' },
			data: {
				span_id: spanId,
				spanId: 'aaaaaaaaaaaaaaaa',
				trace_id: traceId,
				traceId: 'ffffffffffffffffffffffffffffffff',
			},
			level: 'info',
			message: 'relaying upstream work',
			time: new Date('2026-05-29T10:00:01.000Z'),
		});
		await adapter.write({
			bindings: { name: 'bot-service' },
			data: { _source: 'seyfert:Seyfert', span_id: spanId, trace_id: traceId },
			level: 'info',
			message: 'ready',
			time: new Date('2026-05-29T10:00:02.000Z'),
		});
		await flushEvlogDrain();

		assert.equal(events.length, 3);
		for (const event of [events[0]!, events[2]!]) {
			assert.equal(event.service, 'bot-service');
			assert.equal(event.source, 'seyfert:Seyfert');
			assert.equal(event.traceId, traceId);
			assert.equal(event.spanId, spanId);
			assert.equal('trace_id' in event, false);
			assert.equal('span_id' in event, false);
		}
		assert.equal(events[1]!.traceId, 'ffffffffffffffffffffffffffffffff');
		assert.equal(events[1]!.spanId, 'aaaaaaaaaaaaaaaa');
		assert.equal('trace_id' in events[1]!, false);
		assert.equal('span_id' in events[1]!, false);
	});
});

describe('createLogger', () => {
	test('stores name/child bindings and serializes Error values in bindings and arbitrary data fields', async () => {
		const adapter = new RecordingAdapter();
		const root = createLogger({
			renderer: adapter,
			name: 'slipher-bot',
			bindings: { app: 'bot', bootError: new Error('boot failed') },
		}).child({ shardId: 1, shardError: new Error('shard lost') });
		const metadata = { message: 'not an error', name: 'metadata' };

		await root.error({ arbitraryField: new Error('connection closed'), metadata }, 'sync failed');
		await root.event({ job: 'sync-guild' }).emit({ message: 'guild sync completed' });

		assert.equal(adapter.entries.length, 2);
		assert.equal(adapter.entries[0].bindings.name, 'slipher-bot');
		assert.equal(adapter.entries[0].bindings.shardId, 1);
		assert.equal(adapter.entries[0].bindings.bootError instanceof Error, false);
		assert.equal((adapter.entries[0].bindings.bootError as { message: string }).message, 'boot failed');
		assert.equal(adapter.entries[0].bindings.shardError instanceof Error, false);
		assert.equal((adapter.entries[0].bindings.shardError as { message: string }).message, 'shard lost');
		assert.equal(adapter.entries[0].data.arbitraryField instanceof Error, false);
		assert.equal((adapter.entries[0].data.arbitraryField as { message: string }).message, 'connection closed');
		assert.equal(adapter.entries[0].data.metadata, metadata);
		assert.equal('name' in adapter.entries[1], false);
		assert.equal('levelValue' in adapter.entries[0], false);
	});

	test('fans out to renderer and transports and waits for in-flight writes on flush', async () => {
		const renderer = new RecordingAdapter();
		const a = new RecordingAdapter();
		const b = new RecordingAdapter();
		const root = createLogger({ renderer, transports: [a, b] }).child({ shardId: 2 });
		await root.info('hi');
		await root.flush();
		for (const sink of [renderer, a, b]) {
			assert.equal(sink.entries.length, 1);
			assert.deepEqual(sink.entries[0].bindings, { shardId: 2 });
			assert.equal(sink.flushes, 1);
		}

		const blocking = new BlockingAdapter();
		const pendingRoot = createLogger({ renderer: blocking });
		const write = pendingRoot.info('pending');
		const flush = pendingRoot.flush();
		await Promise.resolve();
		assert.equal(blocking.flushes, 0);
		blocking.release();
		await Promise.all([write, flush]);
		assert.equal(blocking.flushes, 1);
	});

	test('isolates sync and async adapter write failures without rejecting callers or blocking transports', async () => {
		const calls: unknown[][] = [];
		const originalError = console.error;
		console.error = (...args: unknown[]) => calls.push(args);
		const good = new RecordingAdapter();
		try {
			const syncLogger = createLogger({
				renderer: {
					write() {
						throw new Error('sync sink failed');
					},
				},
				transports: [good],
			});
			const asyncLogger = createLogger({
				renderer: {
					write() {
						return Promise.reject(new Error('async sink failed'));
					},
				},
			});
			await syncLogger.info('still ships');
			await asyncLogger.info('async failure');
		} finally {
			console.error = originalError;
		}
		assert.equal(good.entries.length, 1);
		assert.equal(good.entries[0].message, 'still ships');
		assert.equal(calls.length, 2);
	});
});

function clock(values: Date[]): () => Date {
	let index = 0;
	return () => values[Math.min(index++, values.length - 1)];
}

async function flushEvlogDrain(): Promise<void> {
	await new Promise(resolve => setTimeout(resolve, 0));
}
