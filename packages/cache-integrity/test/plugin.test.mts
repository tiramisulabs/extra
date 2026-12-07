import { createMockBot } from '@slipher/testing';
import { type Adapter, Client, definePlugins, MemoryAdapter, WorkerAdapter } from 'seyfert';
import { describe, expect, it } from 'vitest';
import { CacheIntegrityAdapter } from '../src/adapter';
import { cacheIntegrity } from '../src/plugin';

const options = { maxAge: 60_000 };

function createClient(adapter: Adapter): Client {
	const client = new Client({ plugins: definePlugins(cacheIntegrity(options)) });
	client.setServices({ cache: { adapter } });
	return client;
}

describe('cacheIntegrity', () => {
	it('wraps configured adapter on setup, restores on teardown, and respects later replacements', async () => {
		const original = new MemoryAdapter();
		const client = createClient(original);
		const bot = await createMockBot({ client });
		expect(client.cache.adapter).toBeInstanceOf(CacheIntegrityAdapter);
		expect((client.cache.adapter as CacheIntegrityAdapter).inner).toBe(original);
		expect((client.cache.adapter as CacheIntegrityAdapter).maxAge).toBe(options.maxAge);
		await bot.close();
		expect(client.cache.adapter).toBe(original);

		const replacedClient = createClient(new MemoryAdapter());
		const replacedBot = await createMockBot({ client: replacedClient });
		const replacement = new MemoryAdapter();
		replacedClient.cache.adapter = replacement;
		await replacedBot.close();
		expect(replacedClient.cache.adapter).toBe(replacement);
	});

	it('rejects WorkerAdapter on startup and invalid maxAge values', async () => {
		for (const maxAge of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
			expect(() => cacheIntegrity({ maxAge })).toThrow('maxAge must be a positive finite number');
		}
		const original = new WorkerAdapter({} as never);
		const client = createClient(original);
		await expect(createMockBot({ client })).rejects.toThrow('cannot wrap WorkerAdapter');
		expect(client.cache.adapter).toBe(original);
	});
});
