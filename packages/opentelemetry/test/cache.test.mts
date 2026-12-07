import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { assert, describe, expect, test } from 'vitest';
import { type CacheClient, extractCacheResource, instrumentCache } from '../src/instrument/cache';
import { installTestTracer } from './helpers/otel-test-provider.mts';

function withProvider(run: (exporter: InMemorySpanExporter) => Promise<void> | void) {
	const { exporter, shutdown } = installTestTracer();
	return Promise.resolve(run(exporter)).finally(() => shutdown());
}

function fakeAdapter(store = new Map<string, unknown>()) {
	const adapter: Record<string, unknown> = {
		start() {},
		scan(query: string) {
			const prefix = query.replace(/\*$/, '');
			return [...store.entries()].filter(([key]) => key.startsWith(prefix)).map(([, value]) => value);
		},
		get: (key: string) => (store.has(key) ? store.get(key) : null),
		set: (key: string, data: unknown) => {
			store.set(key, data);
		},
		remove: (key: string) => {
			store.delete(key);
		},
		patch: (key: string, data: unknown) => {
			store.set(key, data);
		},
		bulkGet: (keys: string[]) => keys.map(k => store.get(k)).filter(v => v !== undefined),
		bulkSet: (entries: [string, unknown][]) => {
			for (const [k, v] of entries) store.set(k, v);
		},
		bulkRemove: (keys: string[]) => {
			for (const k of keys) store.delete(k);
		},
		bulkPatch: (entries: [string, unknown][]) => {
			for (const [k, v] of entries) store.set(k, v);
		},
		getToRelationship: (to: string) => (store.has(`rel:${to}`) ? (store.get(`rel:${to}`) as string[]) : []),
		values: (to: string) => [...store.entries()].filter(([k]) => k.startsWith(`${to}.`)).map(([, v]) => v),
		keys: (to: string) => [...store.keys()].filter(k => k.startsWith(`${to}.`)),
		count: (to: string) => [...store.keys()].filter(k => k.startsWith(`${to}.`)).length,
		flush: () => {
			store.clear();
		},
		contains: (to: string, key: string) => store.has(`${to}.${key}`),
		removeToRelationship() {},
		removeRelationship() {},
	};
	return { adapter, store };
}

function fakeClient(adapter: Record<string, unknown>): CacheClient {
	return { cache: { adapter } };
}

describe('cache instrumentation', () => {
	test('extractCacheResource parses bulk lists/tuples and falls back to unknown', () => {
		assert.equal(extractCacheResource([['user.1', 'user.2']]), 'user');
		assert.equal(extractCacheResource([[['channel.9', { id: '9' }, ['channel.guild', '9']]]]), 'channel');
		assert.equal(extractCacheResource([]), 'unknown');
		assert.equal(extractCacheResource([42]), 'unknown');
	});

	test('wraps full Adapter data surface, records hit/miss/bulkGet spans & metrics, and restores identities on cleanup', async () => {
		await withProvider(async exporter => {
			const methods = [
				'scan',
				'bulkGet',
				'get',
				'bulkSet',
				'set',
				'bulkPatch',
				'patch',
				'values',
				'keys',
				'count',
				'bulkRemove',
				'remove',
				'flush',
				'contains',
				'getToRelationship',
				'removeToRelationship',
				'removeRelationship',
			] as const;
			const recorded: Record<string, unknown>[] = [];
			const { adapter, store } = fakeAdapter();
			store.set('user.1', { id: '1', username: 'a' });
			store.set('emoji.1', { id: '1' });
			const originals = new Map(methods.map(m => [m, adapter[m]]));
			const originalStart = adapter.start;

			const cleanup = instrumentCache(
				{ client: fakeClient(adapter), api: undefined },
				{
					traceEnabled: true,
					checkIfShouldTrace: () => true,
					skipResources: new Set(),
					getMetrics: () => ({
						recordInteraction() {},
						recordEvent() {},
						recordRest() {},
						recordCache(_d, attributes) {
							recorded.push(attributes as Record<string, unknown>);
						},
					}),
				},
			);

			for (const method of methods) assert.notEqual(adapter[method], originals.get(method), method);
			assert.equal(adapter.start, originalStart);

			assert.deepEqual((adapter.get as (k: string) => unknown)('user.1'), { id: '1', username: 'a' });
			assert.equal((adapter.get as (k: string) => unknown)('user.missing'), null);
			assert.deepEqual((adapter.bulkGet as (keys: string[]) => unknown[])(['emoji.1']), [{ id: '1' }]);

			cleanup();
			for (const method of methods) assert.equal(adapter[method], originals.get(method), method);
			(adapter.get as (k: string) => unknown)('user.1');

			const spans = exporter.getFinishedSpans();
			assert.equal(spans.length, 3);
			assert.equal(spans[0].name, 'cache get user');
			assert.equal(spans[0].kind, SpanKind.INTERNAL);
			assert.equal(spans[0].attributes['seyfert.cache.op'], 'get');
			assert.equal(spans[0].attributes['seyfert.cache.resource'], 'user');
			assert.equal(spans[0].attributes['seyfert.cache.hit'], true);
			assert.equal(spans[1].attributes['seyfert.cache.hit'], false);
			assert.equal(spans[2].name, 'cache bulkGet emoji');
			assert.equal(spans[2].attributes['seyfert.cache.op'], 'bulkGet');
			// hit only applies to singular get
			assert.equal(spans[2].attributes['seyfert.cache.hit'], undefined);
			assert.equal(recorded[0]['seyfert.cache.op'], 'get');
			assert.equal(recorded[0]['seyfert.cache.resource'], 'user');
			assert.equal(recorded[0]['seyfert.cache.hit'], true);
		});
	});

	test('respects skipResources, checkIfShouldTrace, metrics-only mode, and missing cache.adapter', async () => {
		await withProvider(async exporter => {
			const { adapter, store } = fakeAdapter();
			store.set('presence.1', { status: 'online' });
			store.set('role.1', { id: '1' });
			const sources: unknown[] = [];

			const c1 = instrumentCache(
				{ client: fakeClient(adapter), api: undefined },
				{
					traceEnabled: true,
					checkIfShouldTrace: source => {
						sources.push(source);
						return source.kind !== 'cache' || source.resource !== 'guild';
					},
					skipResources: new Set(['presence', 'voice_state']),
					getMetrics: () => undefined,
				},
			);
			assert.deepEqual((adapter.get as (k: string) => unknown)('presence.1'), { status: 'online' });
			(adapter.get as (k: string) => unknown)('voice_state.guild.user');
			(adapter.set as (k: string, v: unknown) => void)('guild.1', { id: '1' });
			(adapter.set as (k: string, v: unknown) => void)('user.2', { id: '2' });
			c1();
			assert.equal(exporter.getFinishedSpans().length, 1);
			assert.equal(exporter.getFinishedSpans()[0].name, 'cache set user');
			assert.deepEqual(sources[0], { kind: 'cache', op: 'set', resource: 'guild' });

			// Metrics without tracing + missing adapter no-op
			exporter.reset();
			const recorded: Record<string, unknown>[] = [];
			const c2 = instrumentCache(
				{ client: fakeClient(adapter), api: undefined },
				{
					traceEnabled: false,
					checkIfShouldTrace: () => true,
					skipResources: new Set(),
					getMetrics: () => ({
						recordInteraction() {},
						recordEvent() {},
						recordRest() {},
						recordCache(_d, attributes) {
							recorded.push(attributes as Record<string, unknown>);
						},
					}),
				},
			);
			(adapter.get as (k: string) => unknown)('role.1');
			c2();
			assert.equal(recorded[0]['seyfert.cache.hit'], true);
			assert.equal(exporter.getFinishedSpans().length, 0);

			instrumentCache(
				{ client: {}, api: undefined },
				{ traceEnabled: true, checkIfShouldTrace: () => true, skipResources: new Set(), getMetrics: () => undefined },
			)();
		});
	});

	test('records ERROR status and rethrows for both sync throws and async rejections', async () => {
		await withProvider(async exporter => {
			const { adapter } = fakeAdapter();
			adapter.get = () => {
				throw new Error('adapter boom');
			};
			adapter.set = async () => {
				throw new Error('async boom');
			};
			const cleanup = instrumentCache(
				{ client: fakeClient(adapter), api: undefined },
				{ traceEnabled: true, checkIfShouldTrace: () => true, skipResources: new Set(), getMetrics: () => undefined },
			);

			assert.throws(() => (adapter.get as (k: string) => unknown)('user.1'), /adapter boom/);
			await expect((adapter.set as (k: string, v: unknown) => Promise<void>)('channel.1', {})).rejects.toThrow(
				/async boom/,
			);
			cleanup();

			const spans = exporter.getFinishedSpans();
			assert.equal(spans.length, 2);
			assert.equal(spans[0].status.code, SpanStatusCode.ERROR);
			assert.ok(spans[0].events.some(e => e.name === 'exception'));
			assert.equal(spans[1].name, 'cache set channel');
			assert.equal(spans[1].status.code, SpanStatusCode.ERROR);
		});
	});
});
