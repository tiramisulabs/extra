import type { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { assert, describe, test } from 'vitest';
import { createTraceHandle } from '../src/handle';
import { record } from '../src/trace-api';
import { installTestTracer } from './helpers/otel-test-provider.mts';

function withProvider(run: (exporter: InMemorySpanExporter) => Promise<void> | void) {
	const { exporter, shutdown } = installTestTracer();
	return Promise.resolve(run(exporter)).finally(() => shutdown());
}

describe('TraceHandle', () => {
	test('no-ops outside active spans and forwards attributes, exceptions, and child records inside spans', async () => {
		const handle = createTraceHandle();
		assert.equal(handle.span, undefined);
		assert.equal(handle.setAttributes({ a: 1 }), false);
		handle.recordException(new Error('outside'));

		await withProvider(async exporter => {
			await record('work', async span => {
				assert.equal(handle.span, span);
				assert.equal(handle.setAttributes({ a: 1 }), true);
				handle.recordException(new Error('handled'));
				await handle.record('child', () => {
					assert.ok(handle.span);
				});
			});
			const spans = exporter.getFinishedSpans();
			assert.deepEqual(
				spans.map(s => s.name),
				['child', 'work'],
			);
			assert.equal(spans[1].attributes.a, 1);
			assert.ok(spans[1].events.some(e => e.name === 'exception'));
		});
	});
});
