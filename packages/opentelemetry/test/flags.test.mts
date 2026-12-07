import type { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { assert, describe, test } from 'vitest';
import { opentelemetry } from '../src';
import type { SignalFlags } from '../src/options';
import { installTestTracer } from './helpers/otel-test-provider.mts';

const ALL_OFF: Required<SignalFlags> = { interactions: false, events: false, rest: false, cache: false };

function withProvider(run: (exporter: InMemorySpanExporter) => Promise<void> | void) {
	const { exporter, shutdown } = installTestTracer();
	return Promise.resolve(run(exporter)).finally(() => shutdown());
}

function fakeApi() {
	const defaultsCalls: string[] = [];
	let observeCalls = 0;
	let restObserver: object | undefined;
	const api = {
		rest: {
			observe(obs: object) {
				observeCalls += 1;
				restObserver = obs;
				return () => {
					restObserver = undefined;
				};
			},
		},
		commands: {
			defaults() {
				defaultsCalls.push('commands');
			},
		},
		components: {
			defaults() {
				defaultsCalls.push('components');
			},
		},
		modals: {
			defaults() {
				defaultsCalls.push('modals');
			},
		},
	};
	return { api, defaultsCalls, getObserveCalls: () => observeCalls, getRestObserver: () => restObserver };
}

function fakeClient() {
	const eventCalls: string[] = [];
	const originalRunEvent = (name: string, ..._args: unknown[]) => {
		eventCalls.push(name);
		return 'ok';
	};
	const originalGet = (key: string) => (key === 'user.1' ? { id: '1' } : null);
	const adapter = { get: originalGet as (key: string) => unknown };
	const client = {
		events: { runEvent: originalRunEvent as (name: string, ...args: unknown[]) => unknown },
		cache: { adapter },
	};
	return { client, eventCalls, originalRunEvent, originalGet, adapter };
}

describe('signal flags', () => {
	test('all signals false wraps no surfaces and produces no spans', async () => {
		await withProvider(async exporter => {
			const { client, originalRunEvent, originalGet, adapter } = fakeClient();
			const { api, defaultsCalls, getObserveCalls } = fakeApi();
			const plugin = opentelemetry({ serviceName: 'flags-all-off', traces: { ...ALL_OFF }, metrics: { ...ALL_OFF } });

			assert.deepEqual(plugin.options?.({} as never), {});
			plugin.register?.(api as never);
			assert.deepEqual(defaultsCalls, []);
			await plugin.setup?.(client as never, api as never);
			assert.equal(getObserveCalls(), 0);
			assert.equal(client.events.runEvent, originalRunEvent);
			assert.equal(adapter.get, originalGet);
			await client.events.runEvent('messageCreate', client, {}, 0);
			assert.deepEqual(adapter.get('user.1'), { id: '1' });
			assert.equal(exporter.getFinishedSpans().length, 0);
			await plugin.teardown?.(client as never);
		});
	});

	test('each signal flag enables only its own surface and cleans up on teardown', async () => {
		await withProvider(async exporter => {
			// interactions
			const intApi = fakeApi();
			const intPlugin = opentelemetry({ traces: { ...ALL_OFF, interactions: true }, metrics: { ...ALL_OFF } });
			assert.equal(intPlugin.options?.({} as never)?.contextScopes?.length, 1);
			intPlugin.register?.(intApi.api as never);
			assert.deepEqual(intApi.defaultsCalls, ['commands', 'components', 'modals']);

			// events
			const ev = fakeClient();
			const evApi = fakeApi();
			const evPlugin = opentelemetry({ traces: { ...ALL_OFF, events: true }, metrics: { ...ALL_OFF } });
			await evPlugin.setup?.(ev.client as never, evApi.api as never);
			await ev.client.events.runEvent('messageCreate', ev.client, {}, 0);
			assert.equal(exporter.getFinishedSpans().at(-1)?.name, 'event messageCreate');
			assert.equal(evApi.getObserveCalls(), 0);
			await evPlugin.teardown?.(ev.client as never);

			// rest
			const restApi = fakeApi();
			const restPlugin = opentelemetry({ traces: { ...ALL_OFF, rest: true }, metrics: { ...ALL_OFF } });
			await restPlugin.setup?.(fakeClient().client as never, restApi.api as never);
			assert.equal(restApi.getObserveCalls(), 1);
			assert.ok(restApi.getRestObserver());
			await restPlugin.teardown?.({} as never);
			assert.equal(restApi.getRestObserver(), undefined);

			// cache traces vs cache metrics-only
			exporter.reset();
			const c = fakeClient();
			const cacheTrace = opentelemetry({ traces: { ...ALL_OFF, cache: true }, metrics: { ...ALL_OFF } });
			await cacheTrace.setup?.(c.client as never, fakeApi().api as never);
			c.adapter.get('user.1');
			assert.equal(exporter.getFinishedSpans().length, 1);
			await cacheTrace.teardown?.(c.client as never);
			assert.equal(c.adapter.get, c.originalGet);

			exporter.reset();
			const cacheMetrics = opentelemetry({ traces: { ...ALL_OFF }, metrics: { ...ALL_OFF, cache: true } });
			await cacheMetrics.setup?.(c.client as never, fakeApi().api as never);
			assert.notEqual(c.adapter.get, c.originalGet);
			c.adapter.get('user.1');
			assert.equal(exporter.getFinishedSpans().length, 0);
			await cacheMetrics.teardown?.(c.client as never);
			assert.equal(c.adapter.get, c.originalGet);
		});
	});
});
