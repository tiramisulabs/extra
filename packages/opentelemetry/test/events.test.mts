import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { assert, describe, expect, test } from 'vitest';
import { type EventsApi, instrumentEvents } from '../src/instrument/events';
import { installTestTracer } from './helpers/otel-test-provider.mts';

function withProvider(run: (exporter: InMemorySpanExporter) => Promise<void> | void) {
	const { exporter, shutdown } = installTestTracer();
	return Promise.resolve(run(exporter)).finally(() => shutdown());
}

function fakeClient(runEvent?: (name: string, ...args: unknown[]) => unknown) {
	const calls: string[] = [];
	const client = {
		events: {
			runEvent(name: string, ...args: unknown[]): unknown {
				calls.push(name);
				return runEvent ? runEvent(name, ...args) : 'ok';
			},
		},
	};
	return { client, calls };
}

function fakeEventApi() {
	let errorHandler: ((error: unknown, name: string) => unknown) | undefined;
	let disposed = false;
	const api: EventsApi = {
		events: {
			onError(handler) {
				errorHandler = handler;
				return () => {
					disposed = true;
					errorHandler = undefined;
				};
			},
		},
	};
	return { api, emitError: (error: unknown, name: string) => errorHandler?.(error, name), isDisposed: () => disposed };
}

describe('instrumentEvents (gateway runEvent)', () => {
	test('emits CONSUMER spans and metrics, restores original runEvent on cleanup, and tolerates missing events', async () => {
		await withProvider(async exporter => {
			const recorded: Record<string, unknown>[] = [];
			const { client, calls } = fakeClient();
			const original = client.events.runEvent;
			const cleanup = instrumentEvents(
				{ client, api: undefined },
				{
					traceEnabled: true,
					checkIfShouldTrace: () => true,
					getMetrics: () => ({
						recordInteraction() {},
						recordEvent(_d, attributes) {
							recorded.push(attributes as Record<string, unknown>);
						},
						recordRest() {},
						recordCache() {},
					}),
				},
			);

			assert.equal(await client.events.runEvent('messageCreate', client, { content: 'hi' }, 0), 'ok');
			cleanup();
			assert.equal(client.events.runEvent, original);
			await client.events.runEvent('messageCreate', client, {}, 0);

			assert.deepEqual(calls, ['messageCreate', 'messageCreate']);
			const spans = exporter.getFinishedSpans();
			assert.equal(spans.length, 1);
			assert.equal(spans[0].name, 'event messageCreate');
			assert.equal(spans[0].kind, SpanKind.CONSUMER);
			assert.equal(spans[0].attributes['seyfert.event.name'], 'messageCreate');
			assert.equal(spans[0].attributes['seyfert.shard_id'], 0);
			assert.equal(recorded[0]['seyfert.event.name'], 'messageCreate');
			assert.equal(recorded[0]['seyfert.error'], false);

			instrumentEvents(
				{ client: {}, api: undefined },
				{ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: () => undefined },
			)();
		});
	});

	test('respects checkIfShouldTrace:false and records event metrics when tracing is disabled', async () => {
		await withProvider(async exporter => {
			const recorded: Record<string, unknown>[] = [];
			const { client } = fakeClient();
			const c1 = instrumentEvents(
				{ client, api: undefined },
				{ traceEnabled: true, checkIfShouldTrace: () => false, getMetrics: () => undefined },
			);
			assert.equal(await client.events.runEvent('messageCreate', client, {}, 0), 'ok');
			c1();

			const c2 = instrumentEvents(
				{ client, api: undefined },
				{
					traceEnabled: false,
					checkIfShouldTrace: () => true,
					getMetrics: () => ({
						recordInteraction() {},
						recordEvent(_d, attributes) {
							recorded.push(attributes as Record<string, unknown>);
						},
						recordRest() {},
						recordCache() {},
					}),
				},
			);
			await client.events.runEvent('messageCreate', client, {}, 0);
			c2();

			assert.equal(exporter.getFinishedSpans().length, 0);
			assert.equal(recorded.length, 1);
			assert.equal(recorded[0]['seyfert.event.name'], 'messageCreate');
		});
	});

	test('marks spans ERROR on sync throw, async rejection, and Seyfert-reported onError callbacks', async () => {
		await withProvider(async exporter => {
			const recorded: Record<string, unknown>[] = [];
			const eventApi = fakeEventApi();
			const { client } = fakeClient(name => {
				if (name === 'sync') throw new Error('handler boom');
				if (name === 'async') return Promise.reject(new Error('async boom'));
				return Promise.resolve(eventApi.emitError(new Error('reported boom'), name)).then(() => undefined);
			});
			const cleanup = instrumentEvents(
				{ client, api: eventApi.api },
				{
					traceEnabled: true,
					checkIfShouldTrace: () => true,
					getMetrics: () => ({
						recordInteraction() {},
						recordEvent(_d, attributes) {
							recorded.push(attributes as Record<string, unknown>);
						},
						recordRest() {},
						recordCache() {},
					}),
				},
			);

			assert.throws(() => client.events.runEvent('sync', client, {}, 0), /handler boom/);
			await expect(client.events.runEvent('async', client, {}, 2)).rejects.toThrow(/async boom/);
			await client.events.runEvent('reported', client, {}, 1);
			cleanup();

			assert.equal(eventApi.isDisposed(), true);
			const spans = exporter.getFinishedSpans();
			assert.equal(spans.length, 3);
			assert.ok(spans.every(s => s.status.code === SpanStatusCode.ERROR && s.events.some(e => e.name === 'exception')));
			assert.equal(spans[1].attributes['seyfert.shard_id'], 2);
			assert.equal(recorded[2]['seyfert.error'], true);
		});
	});
});
