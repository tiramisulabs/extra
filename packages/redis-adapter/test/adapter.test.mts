import { afterAll, assert, beforeAll, describe, expect, test } from 'vitest';
import { RedisAdapter } from '../src';

const namespace = `slipher_adapter_${process.pid}`;
const adapter = new RedisAdapter({
	redisOptions: { url: process.env.SLIPHER_REDIS_URL ?? 'redis://127.0.0.1:6379' },
	namespace,
});

function userEntry(id: string, value: Record<string, unknown> = { id }) {
	return [`user.${id}`, value, ['user', id]] as const;
}

function channelEntry(id: string, guildId: string, name = guildId) {
	return [`channel.${id}`, { id, guild_id: guildId, name }, [`channel.${guildId}`, id]] as const;
}

describe('RedisAdapter', () => {
	beforeAll(async () => {
		await adapter.start();
		await adapter.flush();
	});

	afterAll(async () => {
		await adapter.flush();
		adapter.client.close();
	});

	test('supports atomic CRUD, scanning, message scopes, and namespace boundaries', async () => {
		assert.equal(await adapter.get('user.missing'), undefined);

		await adapter.set(...userEntry('primary', { id: 'primary', stale: true, value: 'old' }));
		await adapter.set(...userEntry('primary', { id: 'primary', value: 'current' }));
		await adapter.bulkSet([
			userEntry('one', { id: 'one', value: 'one' }),
			userEntry('two', { id: 'two', value: 'two' }),
		]);
		await adapter.patch(...userEntry('primary', { patched: true }));
		await adapter.bulkPatch([userEntry('one', { patched: 1 }), userEntry('two', { patched: 2 })]);

		assert.deepEqual(await adapter.get('user.primary'), { id: 'primary', patched: true, value: 'current' });
		assert.deepEqual(await adapter.bulkGet(['user.one', 'user.two']), [
			{ id: 'one', patched: 1, value: 'one' },
			{ id: 'two', patched: 2, value: 'two' },
		]);
		assert.deepEqual((await adapter.keys('user')).sort(), ['user.one', 'user.primary', 'user.two']);
		assert.deepEqual((await adapter.getToRelationship('user')).sort(), ['one', 'primary', 'two']);
		assert.equal(await adapter.count('user'), 3);
		assert.equal(await adapter.contains('user', 'one'), true);
		assert.equal((await adapter.scan('user.*')).length, 3);

		await adapter.set('message.message-1', { id: 'message-1', guild_id: 'guild-1', channel_id: 'channel-1' }, [
			'message.channel-1',
			'message-1',
		]);
		assert.deepEqual(await adapter.keys('message.channel-1'), ['message.message-1']);
		assert.equal(await adapter.contains('message.channel-1', 'message-1'), true);

		const collidingKey = `${namespace}_other.key`;
		await adapter.set(collidingKey, { value: 'namespaced' }, [`${namespace}_other`, 'key']);
		assert.equal(await adapter.client.exists(collidingKey), 0);
		assert.equal(await adapter.client.exists(`${namespace}:${collidingKey}`), 1);
	});

	test('replaces object/array representations and field types without retaining stale fields', async () => {
		await adapter.set('user.representation', { stale: true, value: 'object' }, ['user', 'representation']);
		await adapter.patch('user.representation', [{ value: 'array' }], ['user', 'representation']);
		assert.deepEqual(await adapter.get('user.representation'), [{ value: 'array' }]);
		await adapter.patch('user.representation', [], ['user', 'representation']);
		assert.deepEqual(await adapter.get('user.representation'), []);
		await adapter.set('user.representation', { value: 'replacement' }, ['user', 'representation']);
		assert.deepEqual(await adapter.get('user.representation'), { value: 'replacement' });

		await adapter.set(...userEntry('typed', { id: 'typed', value: 'string' }));
		for (const value of [{ nested: true }, 42, false, 'final']) {
			await adapter.patch(...userEntry('typed', { value }));
			assert.deepEqual(await adapter.get('user.typed'), { id: 'typed', value });
		}
	});

	test('preflights encoding and Redis key types before mutating single or bulk state', async () => {
		await adapter.set(...channelEntry('encoding', 'guild-old', 'old'));
		await expect(
			adapter.set('channel.encoding', { id: 'encoding', invalid: undefined }, ['channel.guild-old', 'encoding']),
		).rejects.toThrow('cannot encode');
		assert.deepEqual(await adapter.get('channel.encoding'), { guild_id: 'guild-old', id: 'encoding', name: 'old' });

		const invalidRelationship = `${namespace}:relationships:channel.guild-invalid`;
		await adapter.client.set(invalidRelationship, 'wrong type');
		try {
			await expect(
				adapter.set('channel.invalid', { id: 'invalid' }, ['channel.guild-invalid', 'invalid']),
			).rejects.toThrow('WRONGTYPE');
			assert.equal(await adapter.get('channel.invalid'), undefined);
			assert.equal(await adapter.client.hExists(`${namespace}:relationships:owners`, 'channel.invalid'), 0);
		} finally {
			await adapter.client.del(invalidRelationship);
		}

		await expect(
			adapter.bulkSet([
				userEntry('bulk-one'),
				userEntry('bulk-two', { id: 'bulk-two', invalid: undefined }),
				userEntry('bulk-three'),
			]),
		).rejects.toThrow('cannot encode');
		assert.equal(await adapter.get('user.bulk-one'), undefined);
		assert.equal(await adapter.contains('user', 'bulk-one'), false);

		await adapter.bulkSet([userEntry('patch-one'), userEntry('patch-two')]);
		await expect(
			adapter.bulkPatch([userEntry('patch-one', { patched: true }), userEntry('patch-two', { invalid: undefined })]),
		).rejects.toThrow('cannot encode');
		assert.deepEqual(await adapter.get('user.patch-one'), { id: 'patch-one' });
	});

	test('bulk writes settle chunks sequentially, aggregate failures, and recover after scriptFlush', async () => {
		const invalidRelationships = ['bulk.invalid-first', 'bulk.invalid-second'];
		for (const relationship of invalidRelationships) {
			await adapter.client.set(`${namespace}:relationships:${relationship}`, 'wrong type');
		}
		const entries = Array.from({ length: 202 }, (_, index) => {
			const relationship =
				index === 1 || index === 2 ? invalidRelationships[0] : index === 101 ? invalidRelationships[1] : 'bulk.valid';
			return [
				`bulk.best-effort-${index}`,
				{ id: `best-effort-${index}` },
				[relationship, `best-effort-${index}`],
			] as const;
		});
		const originalEvalSha = adapter.client.evalSha.bind(adapter.client);
		const mutableClient = adapter.client as unknown as { evalSha: typeof adapter.client.evalSha };
		const { promise: firstChunkReady, resolve: markFirstChunkReady } = Promise.withResolvers<void>();
		const { promise: firstChunkGate, resolve: releaseFirstChunk } = Promise.withResolvers<void>();
		const firstValueKey = `${namespace}:bulk.best-effort-0`;
		const secondValueKey = `${namespace}:bulk.best-effort-100`;
		let activeChunks = 0;
		let bulkCalls = 0;
		let maxActiveChunks = 0;
		let activeWhenLaterChunkStarted: number | undefined;
		mutableClient.evalSha = (async (...args: Parameters<typeof adapter.client.evalSha>) => {
			const keys = args[1]?.keys ?? [];
			const isFirstChunk = keys.includes(firstValueKey);
			const isLaterChunk = keys.includes(secondValueKey);
			if (!isFirstChunk && !isLaterChunk && !keys.includes(`${namespace}:bulk.best-effort-200`)) {
				return originalEvalSha(...args);
			}
			if (isLaterChunk && activeWhenLaterChunkStarted === undefined) activeWhenLaterChunkStarted = activeChunks;
			activeChunks++;
			bulkCalls++;
			maxActiveChunks = Math.max(maxActiveChunks, activeChunks);
			if (isFirstChunk) markFirstChunkReady();
			try {
				if (isFirstChunk) await firstChunkGate;
				return await originalEvalSha(...args);
			} finally {
				activeChunks--;
			}
		}) as typeof adapter.client.evalSha;
		let operation: Promise<void> | undefined;

		try {
			operation = adapter.bulkSet(entries);
			await firstChunkReady;
			assert.equal(bulkCalls, 1);
			assert.equal(maxActiveChunks, 1);
			releaseFirstChunk();

			const error = await operation.catch(reason => reason);
			expect(error).toBeInstanceOf(AggregateError);
			expect(error).toHaveProperty('message', 'RedisAdapter bulk operation failed for 3 entries');
			expect((error as AggregateError).errors).toHaveLength(3);
			assert.equal(activeWhenLaterChunkStarted, 0);
			assert.equal(maxActiveChunks, 1);
			assert.equal(bulkCalls, 3);
			assert.equal(await adapter.get('bulk.best-effort-1'), undefined);
			assert.equal(await adapter.get('bulk.best-effort-101'), undefined);
			assert.deepEqual(await adapter.get('bulk.best-effort-201'), { id: 'best-effort-201' });
			assert.equal(await adapter.contains('bulk.valid', 'best-effort-201'), true);
		} finally {
			releaseFirstChunk();
			await operation?.catch(() => undefined);
			mutableClient.evalSha = originalEvalSha;
			await adapter.client.del(invalidRelationships.map(relationship => `${namespace}:relationships:${relationship}`));
		}

		await adapter.client.scriptFlush();
		await adapter.bulkSet([userEntry('noscript-one'), userEntry('noscript-two')]);
		assert.deepEqual((await adapter.getToRelationship('user')).filter(id => id.startsWith('noscript-')).sort(), [
			'noscript-one',
			'noscript-two',
		]);
	});

	test('removes values and reverse lookups via direct, scan, exact relationship, and wildcard surfaces', async () => {
		await adapter.set(...userEntry('direct'));
		await adapter.remove('user.direct');
		assert.equal(await adapter.get('user.direct'), undefined);
		assert.equal(await adapter.contains('user', 'direct'), false);

		await adapter.set(...channelEntry('remove', 'guild-remove'));
		await adapter.removeToRelationship('channel.guild-remove', 'remove');
		assert.equal(await adapter.get('channel.remove'), undefined);
		assert.equal(await adapter.contains('channel.guild-remove', 'remove'), false);

		await adapter.set(...userEntry('scan-one'));
		await adapter.set(...userEntry('scan-two'));
		const keys = await adapter.scan('user.scan-*', true);
		assert.deepEqual(keys.sort(), ['user.scan-one', 'user.scan-two']);
		await adapter.bulkRemove(keys);
		assert.equal(await adapter.contains('user', 'scan-one'), false);
		assert.equal(await adapter.contains('user', 'scan-two'), false);

		await adapter.set('role.exact-one', { id: 'exact-one' }, ['role.guild-exact', 'exact-one']);
		await adapter.set('role.exact-two', { id: 'exact-two' }, ['role.guild-exact', 'exact-two']);
		await adapter.removeRelationship('role.guild-exact');
		assert.equal(await adapter.get('role.exact-one'), undefined);
		assert.deepEqual(await adapter.getToRelationship('role.guild-exact'), []);
		assert.equal(await adapter.client.hExists(`${namespace}:relationships:owners`, 'role.exact-one'), 0);

		await adapter.set('role.one', { id: 'one' }, ['role.guild-one', 'one']);
		await adapter.set('role.two', { id: 'two' }, ['role.guild-two', 'two']);
		await adapter.set('member.guild-one.one', { id: 'one' }, ['member.guild-one', 'one']);
		await adapter.removeRelationship('role.*');
		assert.equal(await adapter.get('role.one'), undefined);
		assert.equal(await adapter.get('role.two'), undefined);
		assert.deepEqual(await adapter.get('member.guild-one.one'), { id: 'one' });
		assert.equal(
			await adapter.client.hGet(`${namespace}:relationships:owners`, 'member.guild-one.one'),
			'member.guild-one.one',
		);
	});

	test('exposes the documented atomic cooldown script bridge with namespace boundaries', async () => {
		const result = await adapter.eval<string>(
			"redis.call('SET', KEYS[1], ARGV[1]); return KEYS[1]",
			['cooldown'],
			['one'],
		);
		assert.equal(result, `${namespace}:cooldown`);
		assert.equal(await adapter.client.get(`${namespace}:cooldown`), 'one');
		await adapter.client.del(`${namespace}:cooldown`);
	});
});
