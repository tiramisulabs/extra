import { metrics } from '@opentelemetry/api';
import { DataPointType, type MetricData, type MetricReader, type ScopeMetrics } from '@opentelemetry/sdk-metrics';
import { assert, describe, test } from 'vitest';
import { instrumentGateway } from '../src/instrument/gateway';
import { installTestMeter } from './helpers/otel-test-provider.mts';

async function withMeter(run: (reader: MetricReader) => Promise<void>): Promise<void> {
	metrics.disable();
	const { reader, provider } = installTestMeter();
	try {
		await run(reader);
	} finally {
		await provider.shutdown();
		metrics.disable();
	}
}

function findMetric(scopeMetrics: ScopeMetrics | undefined, name: string): MetricData | undefined {
	return scopeMetrics?.metrics.find(metric => metric.descriptor.name === name);
}

function pointsOf(scopeMetrics: ScopeMetrics | undefined, name: string): [unknown, unknown][] {
	return (findMetric(scopeMetrics, name)?.dataPoints ?? []).map(p => [p.attributes['seyfert.shard_id'], p.value]);
}

function dataPointCount(scopeMetrics: ScopeMetrics | undefined, name: string): number {
	return findMetric(scopeMetrics, name)?.dataPoints.length ?? 0;
}

describe('instrumentGateway', () => {
	test('resolves late-assigned gateway/shards, reports connected per shard, and omits non-finite/closed latencies', async () => {
		await withMeter(async reader => {
			const client: { gateway?: Map<number, { isOpen: boolean; latency: number }> } = {};
			const cleanup = instrumentGateway({ client, api: undefined });

			const before = await reader.collect();
			assert.equal(dataPointCount(before.resourceMetrics.scopeMetrics[0], 'seyfert.gateway.shard.connected'), 0);

			client.gateway = new Map([
				[0, { isOpen: true, latency: 42 }],
				[1, { isOpen: false, latency: Number.POSITIVE_INFINITY }],
				[2, { isOpen: true, latency: Number.POSITIVE_INFINITY }],
			]);
			const { resourceMetrics } = await reader.collect();
			const scopeMetrics = resourceMetrics.scopeMetrics[0];
			assert.equal(scopeMetrics.scope.name, '@slipher/opentelemetry');
			assert.equal(findMetric(scopeMetrics, 'seyfert.gateway.shard.connected')?.dataPointType, DataPointType.SUM);
			assert.deepEqual(pointsOf(scopeMetrics, 'seyfert.gateway.shard.connected'), [
				[0, 1],
				[1, 0],
				[2, 1],
			]);
			assert.deepEqual(pointsOf(scopeMetrics, 'seyfert.gateway.shard.latency'), [[0, 0.042]]);
			cleanup();
		});
	});

	test('cleanup unregisters callbacks and throwing shard iteration never breaks collection', async () => {
		await withMeter(async reader => {
			const cleanClient = { gateway: new Map([[0, { isOpen: true, latency: 10 }]]) };
			instrumentGateway({ client: cleanClient, api: undefined })();
			assert.equal(
				dataPointCount((await reader.collect()).resourceMetrics.scopeMetrics[0], 'seyfert.gateway.shard.connected'),
				0,
			);

			const throwingClient = {
				gateway: {
					size: 1,
					forEach() {
						throw new Error('shard boom');
					},
				},
			};
			const cleanup = instrumentGateway({ client: throwingClient, api: undefined });
			assert.equal(
				dataPointCount((await reader.collect()).resourceMetrics.scopeMetrics[0], 'seyfert.gateway.shard.connected'),
				0,
			);
			cleanup();
		});
	});
});
