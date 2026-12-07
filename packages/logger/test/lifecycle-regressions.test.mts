import { createMockBot } from '@slipher/testing';
import { createDrainPipeline } from 'evlog/pipeline';
import {
	Client,
	Command,
	ComponentCommand,
	createMiddleware,
	createPlugin,
	ModalCommand,
	Logger as SeyfertLogger,
} from 'seyfert';
import { assert, describe, test } from 'vitest';
import { evlogTransport, type LogEntry, type LoggerAdapter, logger, useLogger } from '../src';

type LoggerPlugin = ReturnType<typeof logger>;

class RecordingAdapter implements LoggerAdapter {
	readonly entries: LogEntry[] = [];

	write(entry: LogEntry): void {
		this.entries.push(entry);
	}
}

class SkipCommand extends Command {
	run(): void {}
}

class CustomCommand extends Command {
	name = 'custom-command';
	description = 'custom command';
	contexts = [0] as never;
	readonly afterErrors: unknown[] = [];
	readonly optionErrors: unknown[] = [];
	permissionCalls = 0;
	readonly runErrors: unknown[] = [];
	throwOnPermissions = false;
	throwOnRun = false;

	run(): void {
		if (this.throwOnRun) throw new Error('command run failed');
	}

	onRunError(_context: unknown, error: unknown): void {
		this.runErrors.push(error);
	}

	onOptionsError(_context: unknown, metadata: unknown): void {
		this.optionErrors.push(metadata);
	}

	onPermissionsFail(): void {
		this.permissionCalls++;
		if (this.throwOnPermissions) throw new Error('permission hook failed');
	}

	onAfterRun(_context: unknown, error: unknown): void {
		this.afterErrors.push(error);
	}
}

class CustomComponent extends ComponentCommand {
	componentType = 'Button' as const;
	customId = 'custom:component';
	readonly afterErrors: unknown[] = [];
	readonly runErrors: unknown[] = [];
	throwOnRun = false;

	run(): void {
		if (this.throwOnRun) throw new Error('component run failed');
	}

	onRunError(_context: unknown, error: unknown): void {
		this.runErrors.push(error);
	}

	onAfterRun(_context: unknown, error: unknown): void {
		this.afterErrors.push(error);
	}
}

class CustomModal extends ModalCommand {
	customId = 'custom:modal';
	readonly afterErrors: unknown[] = [];
	readonly runErrors: unknown[] = [];
	throwOnRun = false;

	run(): void {
		if (this.throwOnRun) throw new Error('modal run failed');
	}

	onRunError(_context: unknown, error: unknown): void {
		this.runErrors.push(error);
	}

	onAfterRun(_context: unknown, error: unknown): void {
		this.afterErrors.push(error);
	}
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
		components: { defaults: (hooks: object) => Object.assign(defaults.components, hooks) },
		modals: { defaults: (hooks: object) => Object.assign(defaults.modals, hooks) },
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

function fakeClient() {
	return { commands: {}, components: {}, events: {}, langs: {}, cache: {} };
}

function interactionContext(extra: Record<string, unknown> = {}) {
	return {
		client: { middlewares: {}, logger: { warn() {} } },
		fullCommandName: 'admin skip',
		globalMetadata: {},
		metadata: {},
		...extra,
	};
}

async function setupLifecycleClient(adapter: LoggerAdapter) {
	const command = new CustomCommand();
	const component = new CustomComponent();
	const modal = new CustomModal();
	const loggerPlugin = logger({ renderer: adapter });
	const fixtures = createPlugin({
		name: '@test/logger-lifecycle-fixtures',
		register: api => {
			api.commands.add(command);
			api.components.add(component);
			api.modals.add(modal);
		},
	});
	const bot = await createMockBot({
		plugins: [loggerPlugin, fixtures],
		prefixes: ['!'],
		validateOptions: false,
		clientOptions: { logger: { active: false } },
	});
	return { bot, client: bot.client, command, component, modal };
}

describe('logger lifecycle regressions', () => {
	test('bare stop() emits one skipped event while other terminal paths stay singular', async () => {
		const adapter = new RecordingAdapter();
		const plugin = logger({ renderer: adapter });
		const options = getLoggerPluginOptions(plugin);
		const skip = createMiddleware<void>(({ stop }) => stop());
		const command = new SkipCommand();
		command.middlewares = ['skip'] as never;
		const client = new Client({ logger: { active: false } });
		client.setServices({ middlewares: { skip } as never });
		const context = interactionContext({ client });

		await options.contextScopes?.[0]?.(context, async () => {
			await options.commands.defaults.onBeforeMiddlewares(context);
			const result = await (
				command as unknown as { __runMiddlewares(ctx: unknown): Promise<{ pass?: boolean }> }
			).__runMiddlewares(context);
			assert.equal(result.pass, true);
		});
		assert.equal(adapter.entries.length, 1);
		assert.equal(adapter.entries[0].data.outcome, 'skipped');

		for (const [outcome, terminal] of [
			['success', (ctx: unknown) => options.commands.defaults.onAfterRun(ctx, undefined)],
			['denied', (ctx: unknown) => options.commands.defaults.onMiddlewaresError(ctx, 'owner only', {})],
			['error', (ctx: unknown) => options.commands.defaults.onRunError(ctx, new Error('boom'))],
		] as const) {
			const before = adapter.entries.length;
			const nextContext = interactionContext();
			await options.contextScopes?.[0]?.(nextContext, () => terminal(nextContext));
			assert.equal(adapter.entries.length, before + 1);
			assert.equal(adapter.entries.at(-1)?.data.outcome, outcome);
		}
	});

	test('real Seyfert handlers compose custom success, error, and option hooks with singular terminal events', async () => {
		const adapter = new RecordingAdapter();
		const { bot, command, component, modal } = await setupLifecycleClient(adapter);
		try {
			await bot.slash({ name: 'custom-command' });
			await bot.clickButton('custom:component', { allowSyntheticSource: true });
			await bot.submitModal('custom:modal', {}, { allowSyntheticSource: true });

			command.throwOnRun = true;
			component.throwOnRun = true;
			modal.throwOnRun = true;
			await bot.slash({ name: 'custom-command' });
			await bot.clickButton('custom:component', { allowSyntheticSource: true });
			await bot.submitModal('custom:modal', {}, { allowSyntheticSource: true });

			command.throwOnRun = false;
			command.options = [{ name: 'required', required: true }] as never;
			await bot.slash({ name: 'custom-command' });
		} finally {
			await bot.close();
		}

		for (const artifact of [command, component, modal]) {
			assert.equal(artifact.runErrors.length, 1);
			assert.equal(artifact.afterErrors.length, 2);
			assert.equal(artifact.afterErrors[0], undefined);
			assert.equal(artifact.afterErrors[1], artifact.runErrors[0]);
		}
		assert.equal(command.optionErrors.length, 1);
		assert.deepEqual(
			adapter.entries.map(entry => entry.data.outcome),
			['success', 'success', 'success', 'error', 'error', 'error', 'error'],
		);
		assert.equal(adapter.entries.at(-1)?.message, 'command options failed');
	});

	test('real prefix runtime and permission hook failures emit one correlated error event each', async () => {
		const adapter = new RecordingAdapter();
		const { bot, client, command } = await setupLifecycleClient(adapter);
		try {
			command.throwOnRun = true;
			await bot.say('!custom-command');

			command.throwOnRun = false;
			command.defaultMemberPermissions = 8n;
			command.throwOnPermissions = true;
			(client.members as unknown as { permissions(): Promise<unknown> }).permissions = async () => ({
				has: () => false,
				keys: () => ['Administrator'],
				missings: () => [8n],
				values: () => [8n],
			});
			(client.guilds as unknown as { raw(): Promise<unknown> }).raw = async () => ({ owner_id: 'owner-1' });
			await bot.say('!custom-command');
		} finally {
			await bot.close();
		}

		assert.equal(command.runErrors.length, 1);
		assert.equal(command.permissionCalls, 1);
		assert.equal(adapter.entries.length, 2);
		assert.equal(adapter.entries[0].message, 'command failed');
		assert.equal(adapter.entries[1].message, 'command internal error');
	});

	test('multiple clients require explicit ambient association and teardown stays client-local', async () => {
		const firstAdapter = new RecordingAdapter();
		const secondAdapter = new RecordingAdapter();
		const first = logger({ renderer: firstAdapter });
		const second = logger({ renderer: secondAdapter });
		const firstClient = fakeClient();
		const secondClient = fakeClient();
		const hostRecords: unknown[][] = [];
		const hostConsole: unknown[][] = [];
		const restoreHostLogger = SeyfertLogger.customize((self, level, args) => {
			hostRecords.push([self.name, level, args]);
			return args;
		});
		const originalLog = console.log;
		console.log = (...args: unknown[]) => hostConsole.push(args);

		try {
			await first.setup?.(firstClient);
			await second.setup?.(secondClient);

			assert.throws(() => useLogger(), /Multiple @slipher\/logger clients are active/);
			await useLogger(firstClient).info('first');
			await useLogger({ client: secondClient }).info('second');

			new SeyfertLogger({ name: '[API]', active: true }).info('ambiguous internal');
			await Promise.resolve();
			assert.deepEqual(
				firstAdapter.entries.map(entry => entry.message),
				['first'],
			);
			assert.deepEqual(
				secondAdapter.entries.map(entry => entry.message),
				['second'],
			);
			assert.deepEqual(hostRecords, [['[API]', 1, ['ambiguous internal']]]);

			await first.teardown?.(firstClient);
			await useLogger().info('second remains');
			assert.deepEqual(
				secondAdapter.entries.map(entry => entry.message),
				['second', 'second remains'],
			);
		} finally {
			await first.teardown?.(firstClient);
			await second.teardown?.(secondClient);
			restoreHostLogger();
			console.log = originalLog;
		}
		assert.throws(() => useLogger(), /before the @slipher\/logger plugin is set up/);
	});

	test('evlogTransport flushes owned batched drains and component/modal internal hooks log their error argument', async () => {
		const batches: unknown[][] = [];
		const drain = createDrainPipeline({ batch: { size: 50, intervalMs: 60_000 } })(batch => {
			batches.push(batch);
		});
		const batched = evlogTransport({ _suppressDrainWarning: true, drain });
		await batched.write({
			bindings: {},
			data: { jobId: 'job-1' },
			level: 'info',
			message: 'queued',
			time: new Date('2026-07-10T12:00:00.000Z'),
		});
		assert.equal(batches.length, 0);
		await batched.flush?.();
		assert.equal(batches.length, 1);

		for (const kind of ['components', 'modals'] as const) {
			const adapter = new RecordingAdapter();
			const plugin = logger({ renderer: adapter });
			const options = getLoggerPluginOptions(plugin);
			const error = new Error(`${kind} exploded`);
			const context = interactionContext({ customId: `${kind}:confirm` });
			await options.contextScopes?.[0]?.(context, () =>
				options[kind].defaults.onInternalError({}, { customId: `${kind}:confirm` }, error),
			);
			assert.equal(adapter.entries.length, 1);
			assert.equal((adapter.entries[0].data.error as Record<string, unknown>).message, `${kind} exploded`);
			assert.equal(adapter.entries[0].message, `${kind === 'components' ? 'component' : 'modal'} internal error`);
		}
	});
});
