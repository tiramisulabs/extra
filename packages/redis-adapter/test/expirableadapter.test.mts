import { createClient, type RedisClientType } from '@redis/client';
import { Cache, CacheFrom, RoleFlags } from 'seyfert';
import { afterAll, assert, beforeAll, describe, expect, test } from 'vitest';
import { ExpirableRedisAdapter, type ExpirableRedisAdapterOptions, RedisAdapter } from '../src';

const redisUrl = process.env.SLIPHER_REDIS_URL ?? 'redis://127.0.0.1:6379';
const adapters: ExpirableRedisAdapter[] = [];
let sharedClient: RedisClientType;
let namespaceSequence = 0;

class InspectableExpirableRedisAdapter extends ExpirableRedisAdapter {
	get cachedEntryCount() {
		let count = 0;
		for (const bucket of this.ondemandCache.values()) count += bucket.size;
		return count;
	}
}

async function createAdapter(options: ExpirableRedisAdapterOptions = {}, customNamespace?: string) {
	const namespace = customNamespace ?? `slipher_expirable_${process.pid}_${namespaceSequence++}`;
	const adapter = new InspectableExpirableRedisAdapter({ redisOptions: { url: redisUrl }, namespace }, options);
	await adapter.start();
	adapters.push(adapter);
	return { adapter, namespace };
}

function userEntry(id: string, value: Record<string, unknown> = { id }) {
	return [`user.${id}`, value, ['user', id]] as const;
}

function channelEntry(guildId: string, name = guildId) {
	return [
		'channel.channel-1',
		{ id: 'channel-1', guild_id: guildId, name },
		[`channel.${guildId}`, 'channel-1'],
	] as const;
}

const delay = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

describe('ExpirableRedisAdapter', () => {
	beforeAll(async () => {
		sharedClient = createClient({ url: redisUrl }) as RedisClientType;
		await sharedClient.connect();
	});

	afterAll(async () => {
		await Promise.all(
			adapters.map(async adapter => {
				await adapter.flush();
				adapter.client.close();
			}),
		);
		sharedClient.close();
	});

	test('supports atomic operations, message scopes, patch type changes, and Seyfert guild resources', async () => {
		const { adapter } = await createAdapter({ default: { expire: 2_000, ondemand: true } });

		await adapter.set(...userEntry('primary', { id: 'primary', stale: true, value: 'old' }));
		await adapter.set(...userEntry('primary', { id: 'primary', value: 'current' }));
		await adapter.bulkSet([userEntry('one'), userEntry('two')]);
		await adapter.patch(...userEntry('primary', { patched: true }));
		await adapter.bulkPatch([userEntry('one', { patched: 1 }), userEntry('two', { patched: 2 })]);

		assert.deepEqual(await adapter.get('user.primary'), { id: 'primary', patched: true, value: 'current' });
		assert.deepEqual(await adapter.bulkGet(['user.one', 'user.two']), [
			{ id: 'one', patched: 1 },
			{ id: 'two', patched: 2 },
		]);
		assert.equal(await adapter.count('user'), 3);

		for (const value of [{ nested: true }, 42, false, 'final']) {
			await adapter.patch(...userEntry('typed', { value }));
			assert.deepEqual(await adapter.get('user.typed'), { value });
		}

		await adapter.set('message.message-1', { id: 'message-1', guild_id: 'guild-1', channel_id: 'channel-1' }, [
			'message.channel-1',
			'message-1',
		]);
		await adapter.patch('message.message-1', { edited: true }, ['message.channel-1', 'message-1']);
		assert.equal(await adapter.contains('message.channel-1', 'message-1'), true);
		assert.deepEqual(await adapter.keys('message.channel-1'), ['message.message-1']);

		const cache = new Cache(0, adapter, {}, {} as never);
		await cache.roles?.set(CacheFrom.Test, 'one', 'guild', {
			color: 0,
			colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
			flags: RoleFlags.InPrompt,
			hoist: false,
			id: 'one',
			managed: false,
			mentionable: false,
			name: 'Role One',
			permissions: '0',
			position: 1,
		});
		const roles = await cache.roles?.valuesRaw('guild');
		assert.equal(roles?.length, 1);
		assert.equal((roles?.[0] as { guild_id: string } | undefined)?.guild_id, 'guild');
	});

	test('enforces on-demand LRU inheritance, resource cache opt-outs, and constructor validation', async () => {
		assert.throws(() => new ExpirableRedisAdapter(undefined, { user: { expire: 1.5 } }), /expire/);
		assert.throws(() => new ExpirableRedisAdapter(undefined, { user: { limit: -1 } }), /limit/);
		assert.doesNotThrow(() => new ExpirableRedisAdapter(undefined, { user: { limit: Number.POSITIVE_INFINITY } }));

		const inherited = await createAdapter({ default: { limit: 2, ondemand: true }, user: { expire: 1_000 } });
		await inherited.adapter.set(...userEntry('cached-one'));
		await inherited.adapter.set(...userEntry('cached-two'));
		await inherited.adapter.get('user.cached-one');
		await inherited.adapter.set(...userEntry('cached-three'));
		await sharedClient.del([
			`${inherited.namespace}:user.cached-one`,
			`${inherited.namespace}:user.cached-two`,
			`${inherited.namespace}:user.cached-three`,
		]);
		assert.deepEqual(await inherited.adapter.get('user.cached-one'), { id: 'cached-one' });
		assert.equal(await inherited.adapter.get('user.cached-two'), undefined);
		assert.deepEqual(await inherited.adapter.get('user.cached-three'), { id: 'cached-three' });

		const optOut = await createAdapter({
			default: { ondemand: true },
			guild: { ondemand: false },
			message: { limit: 0 },
			user: { native: true },
		});
		await optOut.adapter.set('guild.one', { id: 'one' }, ['guild', 'one']);
		await optOut.adapter.set('message.one', { id: 'one' }, ['message.channel', 'one']);
		await optOut.adapter.set(...userEntry('native'));
		await sharedClient.del([
			`${optOut.namespace}:guild.one`,
			`${optOut.namespace}:message.one`,
			`${optOut.namespace}:user.native`,
		]);
		assert.equal(await optOut.adapter.get('guild.one'), undefined);
		assert.equal(await optOut.adapter.get('message.one'), undefined);
		assert.equal(await optOut.adapter.get('user.native'), undefined);
	});

	test('aligns expiration authorities, applies refresh/preserve/persist policies, and ignores reads or failed patches', async () => {
		const aligned = await createAdapter({ channel: { expire: 5_000 }, user: { expire: 5_000 } });
		await aligned.adapter.set(...channelEntry('guild-one'));
		const valueExpiry = await sharedClient.pExpireTime(`${aligned.namespace}:channel.channel-1`);
		const [relationshipExpiry] = (await sharedClient.sendCommand([
			'HPEXPIRETIME',
			`${aligned.namespace}:relationships:channel.guild-one`,
			'FIELDS',
			'1',
			'channel-1',
		])) as number[];
		const [ownerExpiry] = (await sharedClient.sendCommand([
			'HPEXPIRETIME',
			`${aligned.namespace}:relationships:owners`,
			'FIELDS',
			'1',
			'channel.channel-1',
		])) as number[];
		assert.isAbove(valueExpiry, Date.now());
		assert.equal(relationshipExpiry, valueExpiry);
		assert.equal(ownerExpiry, valueExpiry);

		// Reads and failed reads/patches do not refresh TTL
		await aligned.adapter.set(...userEntry('read'));
		// Age the key below its 5s policy so a refresh on read would move the deadline forward.
		await sharedClient.pExpire(`${aligned.namespace}:user.read`, 2_000);
		const initialDeadline = await sharedClient.pExpireTime(`${aligned.namespace}:user.read`);
		assert.deepEqual(await aligned.adapter.get('user.read'), { id: 'read' });
		assert.equal(await sharedClient.pExpireTime(`${aligned.namespace}:user.read`), initialDeadline);
		await sharedClient.hSet(`${aligned.namespace}:user.read`, { O_corrupt: '{' });
		await expect(aligned.adapter.get('user.read')).rejects.toThrow();
		await expect(aligned.adapter.patch(...userEntry('read', { name: 'new' }))).rejects.toThrow();
		assert.equal(await sharedClient.pExpireTime(`${aligned.namespace}:user.read`), initialDeadline);

		await expect(
			aligned.adapter.patch('channel.channel-1', { invalid: undefined }, ['channel.guild-one', 'channel-1']),
		).rejects.toThrow('cannot encode');
		assert.equal(await sharedClient.pExpireTime(`${aligned.namespace}:channel.channel-1`), valueExpiry);

		// Refresh, persist, preserve policies
		await aligned.adapter.set(...userEntry('one'));
		await sharedClient.pExpire(`${aligned.namespace}:user.one`, 100);
		await aligned.adapter.set(...userEntry('one', { id: 'one', refreshed: true }));
		assert.isAbove(await sharedClient.pTTL(`${aligned.namespace}:user.one`), 2_000);

		const persistent = await createAdapter({ user: { expire: 0 } });
		await persistent.adapter.set(...userEntry('one'));
		await sharedClient.pExpire(`${persistent.namespace}:user.one`, 2_000);
		await persistent.adapter.set(...userEntry('one', { id: 'one', persisted: true }));
		assert.equal(await sharedClient.pTTL(`${persistent.namespace}:user.one`), -1);

		const preserving = await createAdapter({ user: { expire: undefined } });
		await preserving.adapter.set(...userEntry('one'));
		await sharedClient.pExpire(`${preserving.namespace}:user.one`, 2_000);
		const beforePreserve = await sharedClient.pExpireTime(`${preserving.namespace}:user.one`);
		await preserving.adapter.set(...userEntry('one', { id: 'one', preserved: true }));
		assert.closeTo(await sharedClient.pExpireTime(`${preserving.namespace}:user.one`), beforePreserve, 5);
	});

	test('expires entries and reverse lookups and reclaims expired local cache entries', async () => {
		const { adapter, namespace } = await createAdapter({ user: { expire: 60, ondemand: true } });
		await adapter.set(...userEntry('short'));
		assert.equal(adapter.cachedEntryCount, 1);
		await delay(90);

		assert.equal(await adapter.get('user.short'), undefined);
		assert.equal(await adapter.contains('user', 'short'), false);
		assert.deepEqual(await adapter.getToRelationship('user'), []);
		assert.equal(await sharedClient.hExists(`${namespace}:relationships:owners`, 'user.short'), 0);

		await adapter.set(...userEntry('live'));
		assert.equal(adapter.cachedEntryCount, 1);
	});

	test('preflights encoding, key types, and deadline limits before mutating Redis or local state', async () => {
		const { adapter, namespace } = await createAdapter({
			channel: { expire: 800, ondemand: true },
			user: { expire: 5_000, ondemand: true },
		});

		await expect(
			adapter.bulkSet([userEntry('one'), userEntry('two', { id: 'two', invalid: undefined })]),
		).rejects.toThrow('cannot encode');
		assert.equal(await adapter.get('user.one'), undefined);
		assert.equal(adapter.cachedEntryCount, 0);

		await adapter.bulkSet([userEntry('p1'), userEntry('p2')]);
		await expect(
			adapter.bulkPatch([userEntry('p1', { patched: true }), userEntry('p2', { invalid: undefined })]),
		).rejects.toThrow('cannot encode');
		assert.deepEqual(await adapter.get('user.p1'), { id: 'p1' });

		const invalidRelationship = `${namespace}:relationships:channel.guild-invalid`;
		await sharedClient.set(invalidRelationship, 'wrong type');
		try {
			await expect(
				adapter.set('channel.invalid', { id: 'invalid' }, ['channel.guild-invalid', 'invalid']),
			).rejects.toThrow('WRONGTYPE');
			assert.equal(await adapter.get('channel.invalid'), undefined);
		} finally {
			await sharedClient.del(invalidRelationship);
		}

		await adapter.set(...userEntry('deadline', { id: 'deadline', value: 'old' }));
		const valueDeadline = await sharedClient.pExpireTime(`${namespace}:user.deadline`);
		adapter.options.user!.expire = Number.MAX_SAFE_INTEGER;
		await expect(adapter.set('user.deadline', { id: 'deadline', value: 'new' }, ['user', 'deadline'])).rejects.toThrow(
			'cache expiry exceeds Redis hash-field deadline limit',
		);
		assert.deepEqual(await adapter.get('user.deadline'), { id: 'deadline', value: 'old' });
		assert.equal(await sharedClient.pExpireTime(`${namespace}:user.deadline`), valueDeadline);
	});

	test('bulk patches skip undecodable entries and bulk writes publish only confirmed entries locally', async () => {
		const { adapter, namespace } = await createAdapter({ default: { ondemand: true } });
		await adapter.bulkSet([userEntry('corrupt'), userEntry('valid'), userEntry('replaced')]);
		await sharedClient.hSet(`${namespace}:user.corrupt`, { O_corrupt: '{' });
		await sharedClient.hSet(`${namespace}:user.replaced`, { O_corrupt: '{' });

		const error = await adapter
			.bulkPatch([
				userEntry('corrupt', { patched: true }),
				['user.replaced', [{ id: 'replacement' }], ['user', 'replaced']],
				userEntry('valid', { patched: true }),
			])
			.catch(reason => reason);
		expect(error).toBeInstanceOf(AggregateError);
		expect((error as AggregateError).errors).toHaveLength(1);
		assert.equal(await sharedClient.hGet(`${namespace}:user.corrupt`, 'B_patched'), null);
		assert.deepEqual(await adapter.get('user.valid'), { id: 'valid', patched: true });
		assert.deepEqual(await adapter.get('user.replaced'), [{ id: 'replacement' }]);
		const reader = new RedisAdapter({ client: sharedClient, namespace });
		assert.deepEqual(await reader.get('user.replaced'), await adapter.get('user.replaced'));

		const partial = await createAdapter({ default: { ondemand: true } });
		const invalidRelationship = `${partial.namespace}:relationships:channel.invalid`;
		await sharedClient.set(invalidRelationship, 'wrong type');
		try {
			await expect(
				partial.adapter.bulkSet([
					userEntry('confirmed-one'),
					['channel.rejected', { id: 'rejected' }, ['channel.invalid', 'rejected']],
					userEntry('confirmed-two'),
				]),
			).rejects.toThrow('RedisAdapter bulk operation failed for 1 entries');
			assert.equal(partial.adapter.cachedEntryCount, 2);
			await sharedClient.del([`${partial.namespace}:user.confirmed-one`, `${partial.namespace}:user.confirmed-two`]);
			assert.deepEqual(await partial.adapter.get('user.confirmed-one'), { id: 'confirmed-one' });
			assert.equal(await partial.adapter.get('channel.rejected'), undefined);
		} finally {
			await sharedClient.del(invalidRelationship);
		}
	});

	test('invalidates local entries on bulk, relationship, missing-member, and flush operations', async () => {
		const { adapter, namespace } = await createAdapter({ user: { ondemand: true } });
		await adapter.bulkSet([userEntry('one'), userEntry('two'), userEntry('three')]);
		assert.equal(adapter.cachedEntryCount, 3);
		await adapter.bulkRemove(['user.one', 'user.two', 'user.three']);
		assert.deepEqual(await adapter.bulkGet(['user.one', 'user.two', 'user.three']), []);
		assert.equal(adapter.cachedEntryCount, 0);

		await expect(adapter.removeToRelationship('user', 'missing')).resolves.toBeUndefined();

		await adapter.set(...userEntry('a'));
		await adapter.set(...userEntry('b'));
		await adapter.removeToRelationship('user', 'a');
		assert.equal(await adapter.get('user.a'), undefined);
		assert.deepEqual(await adapter.get('user.b'), { id: 'b' });
		await adapter.removeRelationship('user');
		assert.equal(adapter.cachedEntryCount, 0);

		const stringKey = `${namespace}:application:string`;
		const setKey = `${namespace}:application:set`;
		await adapter.set(...userEntry('kept'));
		await sharedClient.set(stringKey, 'value');
		await sharedClient.sAdd(setKey, 'member');
		await adapter.flush();
		assert.equal(await adapter.get('user.kept'), undefined);
		assert.equal(await sharedClient.get(stringKey), 'value');
		assert.deepEqual(await sharedClient.sMembers(setKey), ['member']);
		await sharedClient.del([stringKey, setKey]);
	});

	test('prevents stale in-flight reads and concurrent removals from poisoning on-demand cache', async () => {
		const { adapter, namespace } = await createAdapter({ user: { ondemand: true } });
		const mutableClient = adapter.client as unknown as {
			evalSha: typeof adapter.client.evalSha;
			multi: typeof adapter.client.multi;
		};
		const originalEvalSha = adapter.client.evalSha.bind(adapter.client);
		const originalMulti = adapter.client.multi.bind(adapter.client);

		// Concurrent write during removeToRelationship
		const relCaptured = Promise.withResolvers<void>();
		const relGate = Promise.withResolvers<void>();
		let interceptRel = true;
		mutableClient.evalSha = (async (...args: Parameters<typeof sharedClient.evalSha>) => {
			if (interceptRel) {
				interceptRel = false;
				relCaptured.resolve();
				await relGate.promise;
			}
			return originalEvalSha(...args);
		}) as typeof sharedClient.evalSha;
		try {
			const removing = adapter.removeToRelationship('user', 'one');
			await relCaptured.promise;
			await adapter.set(...userEntry('one', { id: 'one', value: 'written-during-remove' }));
			relGate.resolve();
			await removing;
			assert.equal(await adapter.get('user.one'), undefined);
		} finally {
			mutableClient.evalSha = originalEvalSha;
			relGate.resolve();
		}

		// Stale read completing after newer write
		const key = `${namespace}:user.two`;
		await sharedClient.hSet(key, { id: 'two', value: 'stale' });
		const readGate = Promise.withResolvers<void>();
		const readCaptured = Promise.withResolvers<void>();
		let interceptRead = true;
		mutableClient.multi = ((...args: Parameters<typeof sharedClient.multi>) => {
			const transaction = originalMulti(...args);
			if (!interceptRead) return transaction;
			interceptRead = false;
			const mutableTx = transaction as unknown as { exec: typeof transaction.exec };
			const originalExec = transaction.exec.bind(transaction);
			mutableTx.exec = (async () => {
				const result = await originalExec();
				readCaptured.resolve();
				await readGate.promise;
				return result;
			}) as typeof transaction.exec;
			return transaction;
		}) as typeof sharedClient.multi;
		try {
			const staleRead = adapter.get('user.two');
			await readCaptured.promise;
			await adapter.set(...userEntry('two', { id: 'two', value: 'new' }));
			readGate.resolve();
			assert.deepEqual(await staleRead, { id: 'two', value: 'stale' });
			await sharedClient.del(key);
			assert.deepEqual(await adapter.get('user.two'), { id: 'two', value: 'new' });
		} finally {
			mutableClient.multi = originalMulti;
			readGate.resolve();
		}

		// Read while atomic remove is in flight
		await adapter.set(...userEntry('three', { id: 'three', value: 'soon-removed' }));
		const removeGate = Promise.withResolvers<void>();
		let interceptRemove = true;
		mutableClient.evalSha = (async (...args: Parameters<typeof sharedClient.evalSha>) => {
			if (interceptRemove) {
				interceptRemove = false;
				await removeGate.promise;
			}
			return originalEvalSha(...args);
		}) as typeof sharedClient.evalSha;
		try {
			const removing = adapter.remove('user.three');
			await Promise.resolve();
			assert.deepEqual(await adapter.get('user.three'), { id: 'three', value: 'soon-removed' });
			removeGate.resolve();
			await removing;
			assert.equal(await adapter.get('user.three'), undefined);
		} finally {
			mutableClient.evalSha = originalEvalSha;
			removeGate.resolve();
		}
	});

	test('migrates legacy strings, sets, and marker hashes only when enabled, pruning stale markers', async () => {
		const enabledNs = `slipher_migration_${process.pid}_${namespaceSequence++}`;
		await sharedClient.hSet(`${enabledNs}:member.guild.user`, { id: 'user', guild_id: 'guild' });
		await sharedClient.pExpire(`${enabledNs}:member.guild.user`, 5_000);
		await sharedClient.set(`${enabledNs}:member.guild.uset.user`, 's', { PX: 5_000 });
		await sharedClient.sAdd(`${enabledNs}:member.guild:set`, 'user');
		await sharedClient.hSet(`${enabledNs}:relationships:member.guild`, { user: '1' });
		await sharedClient.hSet(`${enabledNs}:relationships:user`, { ghost: '1' });

		const { adapter } = await createAdapter({ migrateLegacyRelationships: true }, enabledNs);
		assert.deepEqual(await adapter.getToRelationship('member.guild'), ['user']);
		assert.deepEqual(await adapter.keys('member.guild'), ['member.guild.user']);
		assert.equal(
			await sharedClient.hGet(`${enabledNs}:relationships:owners`, 'member.guild.user'),
			'member.guild.user',
		);
		assert.equal(await sharedClient.exists(`${enabledNs}:member.guild.uset.user`), 0);
		assert.equal(await sharedClient.exists(`${enabledNs}:member.guild:set`), 0);
		const [relationshipTtl] = (await sharedClient.hpTTL(`${enabledNs}:relationships:member.guild`, 'user')) ?? [];
		assert.isAbove(relationshipTtl ?? -2, 0);
		assert.equal(await adapter.contains('user', 'ghost'), false);
		assert.equal(await sharedClient.hExists(`${enabledNs}:relationships:owners`, 'user.ghost'), 0);

		const disabledNs = `slipher_migration_disabled_${process.pid}_${namespaceSequence++}`;
		const legacyValueKey = `${disabledNs}:member.guild.user`;
		const legacySetKey = `${disabledNs}:member.guild:set`;
		await sharedClient.hSet(legacyValueKey, { id: 'user', guild_id: 'guild' });
		await sharedClient.sAdd(legacySetKey, 'user');
		await createAdapter({}, disabledNs);
		assert.equal(await sharedClient.exists(legacyValueKey), 1);
		assert.deepEqual(await sharedClient.sMembers(legacySetKey), ['user']);
		assert.equal(await sharedClient.hLen(`${disabledNs}:relationships:owners`), 0);
		await sharedClient.del([legacyValueKey, legacySetKey]);
	});
});
