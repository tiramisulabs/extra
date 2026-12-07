import { createContextKey, context as otelContext } from '@opentelemetry/api';
import { Client, Command, createPlugin, definePlugins } from 'seyfert';
import { assert, describe, test, vi } from 'vitest';
import { createInteractionContextScope } from '../src/context-scope';
import { opentelemetry } from '../src/plugin';
import { getTracer } from '../src/trace-api';
import { installTestTracer } from './helpers/otel-test-provider.mts';

type AnyFn = (...args: never[]) => unknown;
type MiddlewareRecord = Record<string, AnyFn>;

function withProvider(run: (exporter: ReturnType<typeof installTestTracer>['exporter']) => Promise<void> | void) {
	const { exporter, shutdown } = installTestTracer();
	return Promise.resolve(run(exporter)).finally(() => shutdown());
}

function middlewares(client: Client): MiddlewareRecord {
	return (client.middlewares ?? {}) as unknown as MiddlewareRecord;
}

function createTestClient(plugins: unknown): Client {
	const client = new Client({
		plugins,
		getRC: () => ({ token: 'x', intents: 0, debug: false, locations: { base: '.' } }),
	} as never);
	(client as unknown as { gateway: unknown }).gateway = { spawnShards: async () => undefined };
	return client;
}

function otelPlugin() {
	return opentelemetry({
		serviceName: 'plugin-middlewares',
		traces: { interactions: true, events: false, rest: false, cache: false },
		metrics: { interactions: false, events: false, rest: false, cache: false, gateway: false, memory: false },
	});
}

function middlewarePlugin(name: string, middleware: AnyFn) {
	return createPlugin({
		name: `test-${name}`,
		register(api) {
			(api.middlewares.add as (n: string, m: AnyFn) => void)(name, middleware);
		},
	});
}

type CommandDefaults = {
	onBeforeOptions?: (context: object) => unknown;
	onBeforeMiddlewares?: (context: object) => unknown;
	onAfterRun?: (context: object, error?: unknown) => unknown;
};

function commandDefaults(client: Client): CommandDefaults {
	const defaults = client.options.commands?.defaults as CommandDefaults | undefined;
	assert.ok(defaults?.onBeforeMiddlewares, 'plugin command defaults are installed');
	return defaults;
}

function scopeFor() {
	return createInteractionContextScope({
		traceEnabled: true,
		checkIfShouldTrace: () => true,
		getMetrics: () => undefined,
	}) as unknown as <T>(context: object, run: () => T) => T;
}

function supportsMiddlewareWrappers(): boolean {
	let supported = false;
	const probe = createPlugin({
		name: 'test-middleware-wrapper-api',
		register(api) {
			supported = typeof (api.middlewares as { wrap?: unknown }).wrap === 'function';
		},
	});
	createTestClient(definePlugins(probe));
	return supported;
}

const hasMiddlewareWrappers = supportsMiddlewareWrappers();

describe('plugin-contributed middlewares', () => {
	test('start, contribution refresh, and middleware chains preserve plugin identity and trace cleanly', async () => {
		await withProvider(async exporter => {
			const contributed: AnyFn = (({ next }: { next: () => void }) => {
				getTracer().startSpan('plugin work').end();
				next();
			}) as unknown as AnyFn;
			const usage: AnyFn = (({ next }: { next: () => void }) => next()) as unknown as AnyFn;

			const otel = otelPlugin();
			const client = createTestClient(definePlugins(middlewarePlugin('cooldown', contributed), otel));
			client.setServices({ middlewares: { usage } as never });
			await client.start({}, false);

			const refresh = (client as unknown as { refreshPluginContributions: () => void }).refreshPluginContributions;
			refresh.call(client);
			await client.reloadPluginContributions();
			assert.equal(middlewares(client).cooldown, contributed);

			const hooks = commandDefaults(client);
			const context = { client, fullCommandName: 'ping' };
			const runChain = async (chain: string[]) => {
				const command = new Command();
				command.middlewares = chain as never;
				await scopeFor()(context, async () => {
					hooks.onBeforeMiddlewares?.(context);
					assert.deepEqual(await client.handleCommand.runMiddlewares(command, context as never), {});
					hooks.onAfterRun?.(context, undefined);
				});
			};

			try {
				for (const { chain, parent } of [
					{ chain: ['cooldown', 'usage'], parent: 'command ping' },
					{ chain: ['usage', 'cooldown'], parent: 'Middlewares' },
				]) {
					exporter.reset();
					await runChain(chain);
					const spans = exporter.getFinishedSpans();
					const phase = spans.find(s => s.name === 'Middlewares')!;
					const usageSpan = spans.find(s => s.name === 'middleware usage')!;
					const pluginSpan = spans.find(s => s.name === 'middleware cooldown');
					const work = spans.find(s => s.name === 'plugin work')!;
					assert.equal(usageSpan.parentSpanContext?.spanId, phase.spanContext().spanId);
					if (hasMiddlewareWrappers) {
						assert.ok(pluginSpan);
						assert.equal(pluginSpan.parentSpanContext?.spanId, phase.spanContext().spanId);
						assert.equal(work.parentSpanContext?.spanId, pluginSpan.spanContext().spanId);
						assert.equal(middlewares(client).usage, usage);
					} else {
						assert.isUndefined(pluginSpan);
						assert.equal(work.parentSpanContext?.spanId, spans.find(s => s.name === parent)?.spanContext().spanId);
					}
				}
			} finally {
				await client.close();
			}

			exporter.reset();
			await runChain(['cooldown', 'usage']);
			assert.isFalse(exporter.getFinishedSpans().some(s => s.name.startsWith('middleware ')));
		});
	});

	test('the wrapper API opens the phase with custom hooks, preserves context through next(), and detaches on teardown', async () => {
		await withProvider(async exporter => {
			type Invocation = { name: string; context: object; next: () => void };
			type Wrapper = (invocation: Invocation, run: (invocation: Invocation) => void) => void;

			const otel = otelPlugin();
			const client = createTestClient(definePlugins(otel));
			const detach = vi.fn();
			const wrap = vi.fn((_wrapper: Wrapper) => detach);
			await otel.setup?.(client as never, { middlewares: { wrap } } as never);
			try {
				const wrapper = wrap.mock.calls[0]?.[0]!;
				const key = createContextKey('middleware context');
				const context = { fullCommandName: 'ping' };
				const hooks = commandDefaults(client);
				await scopeFor()(context, () => {
					hooks.onBeforeOptions?.(context);
					wrapper(
						{
							name: 'usage',
							context,
							next: () => {
								assert.equal(otelContext.active().getValue(key), 'from middleware');
							},
						},
						({ next }) => otelContext.with(otelContext.active().setValue(key, 'from middleware'), next),
					);
					hooks.onAfterRun?.(context, undefined);
				});
				const spans = exporter.getFinishedSpans();
				const root = spans.find(s => s.name === 'command ping')!;
				const phase = spans.find(s => s.name === 'Middlewares')!;
				const usage = spans.find(s => s.name === 'middleware usage')!;
				assert.equal(phase.parentSpanContext?.spanId, root.spanContext().spanId);
				assert.equal(usage.parentSpanContext?.spanId, phase.spanContext().spanId);
			} finally {
				await otel.teardown?.(client as never, {} as never);
			}
			assert.equal(detach.mock.calls.length, 1);
		});
	});

	test.skipIf(hasMiddlewareWrappers)('legacy setServices middlewares wrap once and restore on teardown', async () => {
		await withProvider(async exporter => {
			const usage: AnyFn = (async ({ next }: { next: () => void }) => {
				getTracer().startSpan('middleware dependency').end();
				next();
			}) as unknown as AnyFn;
			const contributed: AnyFn = (async ({ next }: { next: () => void }) => next()) as unknown as AnyFn;

			const otel = otelPlugin();
			const client = createTestClient(definePlugins(middlewarePlugin('cooldown', contributed), otel));
			client.setServices({ middlewares: { usage } as never });
			await client.start({}, false);
			await otel.setup?.(client as never, {} as never);

			assert.notEqual(middlewares(client).usage, usage);
			assert.equal(middlewares(client).cooldown, contributed);

			const hooks = commandDefaults(client);
			const context = { fullCommandName: 'ping' };
			await scopeFor()(context, async () => {
				hooks.onBeforeMiddlewares?.(context);
				await (middlewares(client).usage as (m: object) => Promise<void>)({ context, next() {} });
				hooks.onAfterRun?.(context, undefined);
			});

			assert.equal(exporter.getFinishedSpans().filter(s => s.name === 'middleware usage').length, 1);
			await otel.teardown?.(client as never, {} as never);
			assert.equal(middlewares(client).usage, usage);
			assert.equal(middlewares(client).cooldown, contributed);
		});
	});
});
