import { assert, describe, test } from 'vitest';
import {
	DEFAULT_CACHE_SKIP_RESOURCES,
	DEFAULT_SERVICE_NAME,
	resolveMetricFlags,
	resolvePluginOptions,
	resolveTraceFlags,
} from '../src/options';

describe('resolvePluginOptions', () => {
	test('resolves default signal flags, serviceName, skipResources, and per-surface overrides', () => {
		assert.deepEqual(resolveTraceFlags(), { interactions: true, events: true, rest: true, cache: false });
		assert.deepEqual(resolveMetricFlags(), {
			interactions: true,
			events: true,
			rest: true,
			cache: true,
			gateway: true,
			memory: true,
			collectors: true,
		});
		assert.equal(resolveTraceFlags({ cache: true }).cache, true);
		assert.equal(resolveMetricFlags({ rest: false }).rest, false);

		const resolved = resolvePluginOptions({});
		assert.equal(resolved.serviceName, DEFAULT_SERVICE_NAME);
		assert.deepEqual([...resolved.cache.skipResources], [...DEFAULT_CACHE_SKIP_RESOURCES]);
		assert.equal(resolved.checkIfShouldTrace({ kind: 'event', name: 'x', args: [] }), true);
	});

	test('forwards remaining NodeSDK fields on sdk and strips plugin-only keys', () => {
		const spanProcessors: never[] = [];
		const resolved = resolvePluginOptions({
			serviceName: 'custom',
			traces: { rest: false },
			metrics: { cache: false },
			cache: { skipResources: ['members'] },
			checkIfShouldTrace: () => false,
			spanProcessors,
		});
		for (const key of ['serviceName', 'traces', 'metrics', 'cache', 'checkIfShouldTrace']) {
			assert.equal(key in resolved.sdk, false);
		}
		assert.equal(resolved.sdk.spanProcessors, spanProcessors);
	});
});
