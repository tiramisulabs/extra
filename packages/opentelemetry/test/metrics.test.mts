import { DataPointType } from '@opentelemetry/sdk-metrics';
import { assert, describe, test, vi } from 'vitest';
import { createCoreMetrics, durationSecondsSince } from '../src/metrics';
import { installTestMeter } from './helpers/otel-test-provider.mts';

describe('core metrics', () => {
	test('handles disabled instruments safely and emits package-scoped histograms with sub-ms cache buckets', async () => {
		const off = createCoreMetrics({ interactions: false, events: false, rest: false, cache: false });
		off.recordInteraction(0.01, {});
		off.recordEvent(0.02, {});
		off.recordRest(0.03, {});
		off.recordCache(0.04, {});

		const { provider, reader } = installTestMeter();
		try {
			const core = createCoreMetrics({ interactions: true, events: true, rest: true, cache: true });
			core.recordInteraction(0.01, { 'seyfert.interaction.kind': 'command' });
			core.recordEvent(0.02, {});
			core.recordRest(0.03, {});
			core.recordCache(0.000_02, { 'seyfert.cache.op': 'get' });

			const { resourceMetrics } = await reader.collect();
			const scopeMetrics = resourceMetrics.scopeMetrics[0];
			assert.equal(scopeMetrics.scope.name, '@slipher/opentelemetry');
			assert.ok(!scopeMetrics.scope.version);

			const interaction = scopeMetrics.metrics.find(m => m.descriptor.name === 'seyfert.interaction.duration');
			const cache = scopeMetrics.metrics.find(m => m.descriptor.name === 'seyfert.cache.operation.duration');
			if (interaction?.dataPointType !== DataPointType.HISTOGRAM || cache?.dataPointType !== DataPointType.HISTOGRAM) {
				throw new Error('Expected histogram metric data');
			}
			assert.equal(interaction.dataPoints[0].value.buckets.boundaries[0], 0.005);
			assert.ok(cache.dataPoints[0].value.buckets.boundaries[0] < 0.005);
		} finally {
			await provider.shutdown();
		}
	});

	test('durationSecondsSince converts elapsed milliseconds to seconds', () => {
		const clock = vi.spyOn(performance, 'now').mockReturnValue(3_750);
		try {
			assert.equal(durationSecondsSince(1_250), 2.5);
			assert.equal(durationSecondsSince(3_750), 0);
		} finally {
			clock.mockRestore();
		}
	});
});
