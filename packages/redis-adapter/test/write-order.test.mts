import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { ExpirableRedisAdapter, RedisAdapter } from '../src';

const url = process.env.SLIPHER_REDIS_URL ?? 'redis://127.0.0.1:6379';

function channel(id: string, name: string, guildId = 'g') {
	return [`channel.${id}`, { id, guild_id: guildId, name }, [`channel.${guildId}`, id]] as const;
}

function channels(prefix: string, count: number, name: string) {
	return Array.from({ length: count }, (_, index) => channel(`${prefix}${index}`, name));
}

describe.each([
	['RedisAdapter', (namespace: string) => new RedisAdapter({ redisOptions: { url }, namespace })],
	[
		'ExpirableRedisAdapter',
		(namespace: string) =>
			new ExpirableRedisAdapter({ redisOptions: { url }, namespace }, { default: { expire: 60_000, ondemand: true } }),
	],
])('%s applies writes in call order', (name, create) => {
	const namespace = `slipher_write_order_${process.pid}_${name}`;
	const adapter = create(namespace);
	// Reads Redis directly, bypassing any adapter-local cache.
	const reader = new RedisAdapter({ client: adapter.client, namespace });

	async function expectStored(key: string, value: Record<string, unknown> | undefined) {
		expect(await reader.get(key)).toEqual(value);
		expect(await adapter.get(key)).toEqual(value);
	}

	beforeAll(async () => {
		await adapter.start();
		await adapter.flush();
	});

	afterAll(async () => {
		await adapter.flush();
		adapter.client.close();
	});

	test('a set issued after a patch is not overtaken by it', async () => {
		await adapter.set(...channel('patched', 'old'));
		await Promise.all([adapter.patch(...channel('patched', 'snapshot')), adapter.set(...channel('patched', 'new'))]);
		await expectStored('channel.patched', { id: 'patched', guild_id: 'g', name: 'new' });
	});

	test('a set or remove issued after a multi-chunk bulkPatch is not overtaken by its last chunk', async () => {
		const snapshot = [
			...channels('patch-filler-', 250, 'filler'),
			channel('patch-updated', 'snapshot'),
			channel('patch-deleted', 'snapshot'),
		];
		await adapter.bulkSet(snapshot);
		await Promise.all([
			adapter.bulkPatch(snapshot),
			adapter.set(...channel('patch-updated', 'new')),
			adapter.remove('channel.patch-deleted'),
		]);
		await expectStored('channel.patch-updated', { id: 'patch-updated', guild_id: 'g', name: 'new' });
		await expectStored('channel.patch-deleted', undefined);
		expect(await adapter.contains('channel.g', 'patch-deleted')).toBe(false);
	});

	test('a set or remove issued after a multi-chunk bulkSet is not overtaken by its third chunk', async () => {
		// Replace-only writes: this depends on chunk dispatch order alone, not on the patch decode check.
		const snapshot = channels('set-', 300, 'snapshot');
		await Promise.all([
			adapter.bulkSet(snapshot),
			adapter.set(...channel('set-250', 'new')),
			adapter.remove('channel.set-251'),
		]);
		await expectStored('channel.set-250', { id: 'set-250', guild_id: 'g', name: 'new' });
		await expectStored('channel.set-251', undefined);
		expect(await adapter.contains('channel.g', 'set-251')).toBe(false);
		await expectStored('channel.set-299', { id: 'set-299', guild_id: 'g', name: 'snapshot' });
	});

	test('a set issued after a multi-chunk bulkRemove is not overtaken by its second chunk', async () => {
		const snapshot = channels('remove-', 150, 'old');
		await adapter.bulkSet(snapshot);
		await Promise.all([
			adapter.bulkRemove(snapshot.map(([key]) => key)),
			adapter.set(...channel('remove-149', 'recreated')),
		]);
		await expectStored('channel.remove-149', { id: 'remove-149', guild_id: 'g', name: 'recreated' });
		expect(await adapter.contains('channel.g', 'remove-149')).toBe(true);
		await expectStored('channel.remove-148', undefined);
	});

	test('a set issued after removeToRelationship is not overtaken by a later member removal', async () => {
		await adapter.bulkSet([channel('member-1', 'old'), channel('member-2', 'old')]);
		await Promise.all([
			adapter.removeToRelationship('channel.g', ['member-1', 'member-2']),
			adapter.set(...channel('member-2', 'new')),
		]);
		expect(await adapter.contains('channel.g', 'member-1')).toBe(false);
		expect(await adapter.contains('channel.g', 'member-2')).toBe(true);
		await expectStored('channel.member-2', { id: 'member-2', guild_id: 'g', name: 'new' });
	});

	test('a set issued after removeRelationship is not overtaken by a later exact relationship', async () => {
		await adapter.bulkSet([channel('exact-a', 'old', 'exact-a'), channel('exact-b', 'old', 'exact-b')]);
		await Promise.all([
			adapter.removeRelationship(['channel.exact-a', 'channel.exact-b']),
			adapter.set(...channel('exact-b', 'new', 'exact-b')),
		]);
		await expectStored('channel.exact-a', undefined);
		await expectStored('channel.exact-b', { id: 'exact-b', guild_id: 'exact-b', name: 'new' });
		expect(await adapter.contains('channel.exact-b', 'exact-b')).toBe(true);
	});

	test('a remove whose script is still missing after a NOSCRIPT is not overtaken by a later set', async () => {
		await adapter.set(...channel('mixed', 'old'));
		await adapter.client.scriptFlush();
		// The NOSCRIPT retry of this write reloads the write script; the remove script must not stay missing.
		await adapter.set(...channel('mixed-unrelated', 'value'));
		await Promise.all([adapter.remove('channel.mixed'), adapter.set(...channel('mixed', 'new'))]);
		await expectStored('channel.mixed', { id: 'mixed', guild_id: 'g', name: 'new' });
		expect(await adapter.contains('channel.g', 'mixed')).toBe(true);
	});

	test('a script retried after NOSCRIPT keeps its place ahead of writes issued later', async () => {
		await adapter.set(...channel('retried', 'old'));
		await adapter.client.scriptFlush();
		const delayedKey = `${namespace}:channel.retried`;
		const originalEvalSha = adapter.client.evalSha.bind(adapter.client);
		const mutableClient = adapter.client as unknown as { evalSha: typeof adapter.client.evalSha };
		const { promise: gate, resolve: releaseReply } = Promise.withResolvers<void>();
		let delayed = false;
		// Sends every command immediately but holds back one reply, as a later socket read would.
		mutableClient.evalSha = (async (...args: Parameters<typeof adapter.client.evalSha>) => {
			const reply = originalEvalSha(...args);
			if (delayed || !args[1]?.keys?.includes(delayedKey)) return reply;
			delayed = true;
			reply.catch(() => undefined);
			await gate;
			return reply;
		}) as typeof adapter.client.evalSha;

		try {
			const unrelated = adapter.set(...channel('retry-unrelated', 'value'));
			const earlier = adapter.set(...channel('retried', 'earlier'));
			// The unrelated retry reloads the write script, so a later write could now run before the earlier retry.
			await unrelated;
			const later = adapter.set(...channel('retried', 'later'));
			await adapter.client.ping();
			releaseReply();
			await Promise.all([earlier, later]);
		} finally {
			releaseReply();
			mutableClient.evalSha = originalEvalSha;
		}
		expect(delayed).toBe(true);
		await expectStored('channel.retried', { id: 'retried', guild_id: 'g', name: 'later' });
	});
});
