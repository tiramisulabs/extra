import {
	type Context,
	type ContextManager,
	context,
	metrics,
	ProxyTracerProvider,
	ROOT_CONTEXT,
	trace,
} from '@opentelemetry/api';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { assert, describe, test } from 'vitest';
// startOpenTelemetry is the early-bootstrap entrypoint, so it must stay importable from the package root.
import { startOpenTelemetry } from '../src';
import { resolvePluginOptions } from '../src/options';
import { startOwnedSdk } from '../src/sdk';

class CountingContextManager implements ContextManager {
	disableCalls = 0;
	enableCalls = 0;
	private current: Context = ROOT_CONTEXT;
	active(): Context {
		return this.current;
	}
	with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
		ctx: Context,
		fn: F,
		thisArg?: ThisParameterType<F>,
		...args: A
	): ReturnType<F> {
		const previous = this.current;
		this.current = ctx;
		try {
			return fn.call(thisArg, ...args);
		} finally {
			this.current = previous;
		}
	}
	bind<T>(_ctx: Context, target: T): T {
		return target;
	}
	enable(): this {
		this.enableCalls += 1;
		return this;
	}
	disable(): this {
		this.disableCalls += 1;
		this.current = ROOT_CONTEXT;
		return this;
	}
}

describe('SDK bootstrap and startOwnedSdk', () => {
	test('starts and restarts NodeSDK on a bare proxy, and warns / returns undefined when a provider is already registered', async () => {
		const contextManager = new CountingContextManager();
		const owned = startOwnedSdk(
			resolvePluginOptions({
				autoDetectResources: false,
				contextManager,
				serviceName: 'test-owned-sdk',
				spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())],
			}),
		);
		assert.ok(owned?.sdk);
		assert.ok(contextManager.enableCalls > 0);
		await owned.shutdown();

		const secondExporter = new InMemorySpanExporter();
		const second = startOwnedSdk(
			resolvePluginOptions({
				autoDetectResources: false,
				serviceName: 'test-owned-sdk-second',
				spanProcessors: [new SimpleSpanProcessor(secondExporter)],
			}),
		);
		assert.ok(second);
		trace.getTracer('restart-test').startSpan('second setup').end();
		assert.equal(secondExporter.getFinishedSpans().length, 1);
		await second.shutdown();

		// Existing real provider: startOpenTelemetry warns and startOwnedSdk returns undefined
		const warnings: unknown[] = [];
		const originalWarn = console.warn;
		const existing = new BasicTracerProvider();
		try {
			const globalProvider = trace.getTracerProvider();
			if (globalProvider instanceof ProxyTracerProvider) {
				globalProvider.setDelegate(existing);
			} else {
				trace.setGlobalTracerProvider(existing);
			}
			console.warn = (...args: unknown[]) => {
				warnings.push(args[0]);
			};
			assert.equal(startOpenTelemetry(), undefined);
			assert.equal(startOwnedSdk(resolvePluginOptions({})), undefined);
		} finally {
			console.warn = originalWarn;
			trace.disable();
			await existing.shutdown();
		}
		assert.equal(warnings.length, 1);
		assert.match(String(warnings[0]), /startOpenTelemetry\(\) did nothing/);
	});

	test('shutdown preserves context and metrics providers that the host already owned', async () => {
		const hostContext = new CountingContextManager();
		const hostMetrics = new MeterProvider();
		assert.equal(context.setGlobalContextManager(hostContext), true);
		assert.equal(metrics.setGlobalMeterProvider(hostMetrics), true);
		try {
			const owned = startOwnedSdk(
				resolvePluginOptions({
					autoDetectResources: false,
					spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())],
				}),
			);
			assert.ok(owned);
			await owned.shutdown();
			assert.equal(hostContext.disableCalls, 0);
			assert.equal(metrics.getMeterProvider(), hostMetrics);
		} finally {
			context.disable();
			metrics.disable();
			await hostMetrics.shutdown();
		}
	});
});
