import { createMockBot } from '@slipher/testing';
import { assert, describe, test } from 'vitest';
import { opentelemetry } from '../src';
import { installTestTracer } from './helpers/otel-test-provider.mts';

describe('opentelemetry plugin wiring', () => {
	test('setup/teardown with defaults works, exposes trace handles, and rejects setup after teardown', async () => {
		const plugin = opentelemetry({ serviceName: 'plugin-wiring-test' });
		assert.equal(plugin.name, '@slipher/opentelemetry');
		const clientHandle = plugin.client?.trace?.({} as never);
		const ctxHandle = plugin.ctx?.trace?.({} as never, {} as never);
		assert.equal(typeof clientHandle?.record, 'function');
		assert.equal(typeof ctxHandle?.setAttributes, 'function');

		const bot = await createMockBot({ plugins: [plugin] });
		await bot.close();
		assert.throws(() => plugin.setup?.(bot.client), /cannot be set up after teardown; create a new plugin instance/);
	});

	test('repeated setup produces one span and teardown restores the original adapter', async () => {
		const otel = installTestTracer();
		const value = { id: '1' };
		const store = new Map<string, unknown>([['user.1', value]]);
		const adapter = { get: (key: string) => store.get(key) ?? null };
		const originalGet = adapter.get;
		const client = { cache: { adapter }, events: {} };
		const plugin = opentelemetry({
			serviceName: 'plugin-idempotent-test',
			traces: { interactions: false, events: false, rest: false, cache: true },
			metrics: { interactions: false, events: false, rest: false, cache: false },
		});
		try {
			await plugin.setup?.(client as never);
			await plugin.setup?.(client as never);
			assert.equal(adapter.get('user.1'), value);
			assert.equal(otel.exporter.getFinishedSpans().length, 1);
			await plugin.teardown?.({} as never);
			assert.equal(adapter.get, originalGet);
			assert.equal(adapter.get('user.1'), value);
			assert.equal(otel.exporter.getFinishedSpans().length, 1);
		} finally {
			await plugin.teardown?.({} as never);
			await otel.shutdown();
		}
	});
});
