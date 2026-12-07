import { context, TraceFlags, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { afterAll, assert, beforeAll, describe, test } from 'vitest';
import { createLogger, type LogEntry, type LoggerAdapter } from '../src';

class RecordingAdapter implements LoggerAdapter {
	readonly entries: LogEntry[] = [];

	write(entry: LogEntry): void {
		this.entries.push(entry);
	}
}

const contextManager = new AsyncLocalStorageContextManager();

beforeAll(() => {
	context.disable();
	assert.equal(context.setGlobalContextManager(contextManager.enable()), true);
});

afterAll(() => {
	context.disable();
	contextManager.disable();
});

describe('OpenTelemetry log correlation', () => {
	test('correlates valid active spans across adapters, lets explicit trace_id win, and ignores invalid spans', async () => {
		const renderer = new RecordingAdapter();
		const transport = new RecordingAdapter();
		const logger = createLogger({ renderer, transports: [transport] });
		const traceId = '0af7651916cd43dd8448eb211c80319c';
		const spanId = 'b7ad6b7169203331';
		const validSpan = trace.wrapSpanContext({ traceId, spanId, traceFlags: TraceFlags.SAMPLED });

		await context.with(trace.setSpan(context.active(), validSpan), async () => {
			await Promise.resolve();
			await logger.info({ jobId: 'job-1' }, 'processing job');
			await logger.info({ jobId: 'job-3', trace_id: 'ffffffffffffffffffffffffffffffff' }, 'relaying');
		});

		assert.deepEqual(renderer.entries[0]?.data, { jobId: 'job-1', trace_id: traceId, span_id: spanId });
		assert.deepEqual(transport.entries[0]?.data, { jobId: 'job-1', trace_id: traceId, span_id: spanId });
		assert.deepEqual(renderer.entries[1]?.data, {
			jobId: 'job-3',
			span_id: spanId,
			trace_id: 'ffffffffffffffffffffffffffffffff',
		});

		const invalidSpan = trace.wrapSpanContext({
			traceId: '00000000000000000000000000000000',
			spanId: '0000000000000000',
			traceFlags: TraceFlags.NONE,
		});
		await context.with(trace.setSpan(context.active(), invalidSpan), () =>
			logger.info({ jobId: 'job-2' }, 'processing job'),
		);
		assert.deepEqual(renderer.entries[2]?.data, { jobId: 'job-2' });
	});
});
