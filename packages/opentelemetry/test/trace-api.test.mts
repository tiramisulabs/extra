import { SpanStatusCode } from '@opentelemetry/api';
import type { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { assert, describe, test } from 'vitest';
import { getCurrentSpan, record, setAttributes } from '../src/trace-api';
import { installTestTracer } from './helpers/otel-test-provider.mts';

function withProvider(run: (exporter: InMemorySpanExporter) => Promise<void> | void) {
	const { exporter, shutdown } = installTestTracer();
	return Promise.resolve(run(exporter)).finally(() => shutdown());
}

describe('trace API', () => {
	test('record ends spans with package scope, applies setAttributes/getCurrentSpan, and records errors', async () => {
		assert.equal(setAttributes({ a: 1 }), false);

		await withProvider(async exporter => {
			const value = await record('work', async span => {
				assert.ok(getCurrentSpan());
				assert.equal(setAttributes({ a: 1 }), true);
				span.setAttribute('k', 2);
				return 42;
			});
			assert.equal(value, 42);

			const err = new Error('boom');
			assert.throws(
				() =>
					record('fail', () => {
						throw err;
					}),
				/boom/,
			);

			const [okSpan, errSpan] = exporter.getFinishedSpans();
			assert.equal(okSpan.name, 'work');
			assert.equal(okSpan.attributes.a, 1);
			assert.equal(okSpan.attributes.k, 2);
			assert.equal(okSpan.instrumentationScope.name, '@slipher/opentelemetry');
			assert.equal(okSpan.instrumentationScope.version, undefined);
			assert.equal(errSpan.status.code, SpanStatusCode.ERROR);
		});
	});
});
