import { createHash } from 'node:crypto';
import { createClient, type RedisClientOptions, type RedisClientType } from '@redis/client';
import type { Adapter, AdapterEntry, AdapterRelationship } from 'seyfert';

const BULK_BATCH_SIZE = 100;
const RELATIONSHIP_PREFIX = 'relationships:';
const RELATIONSHIP_OWNERS = `${RELATIONSHIP_PREFIX}owners`;
const EMPTY_OBJECT_FIELD = '\0';

const SCRIPT_HELPERS = `
local function type_name(key)
	local reply = redis.call('TYPE', key)
	if type(reply) == 'table' then return reply.ok end
	return reply
end

local function hash_type_error(key)
	local keyType = type_name(key)
	if keyType ~= 'none' and keyType ~= 'hash' then
		return 'WRONGTYPE expected hash or none for ' .. key
	end
end

local function assert_hash_or_none(key)
	local message = hash_type_error(key)
	if message then error(message) end
end

local function parse_owner(owner)
	if not owner then return nil, nil end
	local to, id = string.match(owner, '^(.*)%.([^%.]+)$')
	if not to or not id then error('ERR invalid cache relationship owner') end
	return to, id
end

local function hset_with_expiry(key, field, value, expiresAt)
	if expiresAt >= 0 then
		redis.call('HSETEX', key, 'PXAT', tostring(expiresAt), 'FIELDS', 1, field, value)
	else
		redis.call('HSETEX', key, 'FIELDS', 1, field, value)
	end
end
`;

const WRITE_SCRIPT_HELPERS = `${SCRIPT_HELPERS}
local function expiration_deadline(valueKey, expirationMode, expirationMs)
local expiresAt = -1
if expirationMode == 'preserve' then
	expiresAt = redis.call('PEXPIRETIME', valueKey)
elseif expirationMode == 'expire' then
	local time = redis.call('TIME')
	expiresAt = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000) + expirationMs
end
if expiresAt > 70368744177663 then
	return nil, 'ERR cache expiry exceeds Redis hash-field deadline limit'
end
return expiresAt, nil
end

local function write_entry(valueKey, relationshipKey, lookupKey, logicalKey, relationshipTo, relationshipId, operation, expiresAt, fields, logicalFields, returnValue)
if operation == 'replace' then
	redis.call('DEL', valueKey)
else
	for index = 1, #logicalFields do
		local field = logicalFields[index]
		redis.call('HDEL', valueKey, field, 'B_' .. field, 'N_' .. field, 'O_' .. field)
	end
end
local command = {'HSET', valueKey}
for index = 1, #fields do table.insert(command, fields[index]) end
redis.call(unpack(command))

if expiresAt >= 0 then redis.call('PEXPIREAT', valueKey, expiresAt)
else redis.call('PERSIST', valueKey) end

hset_with_expiry(relationshipKey, relationshipId, logicalKey, expiresAt)
hset_with_expiry(lookupKey, logicalKey, relationshipTo .. '.' .. relationshipId, expiresAt)

if returnValue then
	return {redis.call('HGETALL', valueKey), redis.call('PTTL', valueKey)}
end
return 1
end
`;

const WRITE_ENTRY_SCRIPT = `${WRITE_SCRIPT_HELPERS}
local logicalKey = ARGV[1]
local relationshipTo = ARGV[2]
local relationshipId = ARGV[3]
local operation = ARGV[4]
local expirationMode = ARGV[5]
local expirationMs = tonumber(ARGV[6])
local fieldCount = tonumber(ARGV[7])
local logicalFieldCount = tonumber(ARGV[8])
local fields = {}
local logicalFields = {}

assert_hash_or_none(KEYS[1])
assert_hash_or_none(KEYS[2])
assert_hash_or_none(KEYS[3])

local expiresAt, expirationError = expiration_deadline(KEYS[1], expirationMode, expirationMs)
if expirationError then error(expirationError) end
for index = 1, fieldCount * 2 do fields[index] = ARGV[8 + index] end
local logicalFieldsOffset = 8 + fieldCount * 2
for index = 1, logicalFieldCount do logicalFields[index] = ARGV[logicalFieldsOffset + index] end
local returnValue = ARGV[9 + fieldCount * 2 + logicalFieldCount] == '1'
return write_entry(KEYS[1], KEYS[2], KEYS[3], logicalKey, relationshipTo, relationshipId, operation, expiresAt, fields, logicalFields, returnValue)
`;

const BULK_WRITE_SCRIPT = `${WRITE_SCRIPT_HELPERS}
local entries = cjson.decode(ARGV[1])
local lookupKey = KEYS[1]
local lookupError = hash_type_error(lookupKey)
local relationshipErrors = {}
local prepared = {}
local results = {}

for index, entry in ipairs(entries) do
	local valueKey = KEYS[index * 2]
	local relationshipKey = KEYS[index * 2 + 1]
	local relationshipError = relationshipErrors[relationshipKey]
	if relationshipError == nil then
		relationshipError = hash_type_error(relationshipKey) or false
		relationshipErrors[relationshipKey] = relationshipError
	end
	local message = lookupError or hash_type_error(valueKey) or relationshipError
	local expiresAt = nil
	if not message then expiresAt, message = expiration_deadline(valueKey, entry[5], entry[6]) end
	prepared[index] = {expiresAt = expiresAt, message = message}
end

for index, entry in ipairs(entries) do
	local state = prepared[index]
	if state.message then
		results[index] = {'error', state.message}
	else
		local result = write_entry(
			KEYS[index * 2],
			KEYS[index * 2 + 1],
			lookupKey,
			entry[1],
			entry[2],
			entry[3],
			entry[4],
			state.expiresAt,
			entry[7],
			entry[8],
			entry[9]
		)
		if entry[9] then results[index] = {'ok', result[1], result[2]}
		else results[index] = {'ok'} end
	end
end
return results
`;

const INCREMENT_SCRIPT = `${WRITE_SCRIPT_HELPERS}
local logicalKey = ARGV[1]
local field = 'N_' .. ARGV[2]
local delta = tonumber(ARGV[3])
local minimum = tonumber(ARGV[4])

local function finite(value)
	return value and value == value and value ~= math.huge and value ~= -math.huge
end

assert_hash_or_none(KEYS[1])
if redis.call('HEXISTS', KEYS[1], 'ARRAY_OF') == 1 then return false end
local previous = tonumber(redis.call('HGET', KEYS[1], field))
if not finite(previous) then return false end
local value = previous + delta
if minimum and value < minimum then value = minimum end
if not finite(value) then error('ERR cache increment result must be finite') end

assert_hash_or_none(KEYS[2])
local owner = redis.call('HGET', KEYS[2], logicalKey)
local to, id = parse_owner(owner)
local relationshipKey = nil
if to then
	local relationshipPrefix = string.sub(KEYS[2], 1, string.len(KEYS[2]) - string.len('owners'))
	relationshipKey = relationshipPrefix .. to
	assert_hash_or_none(relationshipKey)
end
local expiresAt, expirationError = expiration_deadline(KEYS[1], ARGV[5], tonumber(ARGV[6]))
if expirationError then error(expirationError) end

-- Lua's numeric replies truncate fractions; use a round-trippable double for storage and the reply.
local encoded = string.format('%.17g', value)
redis.call('HSET', KEYS[1], field, encoded)
if expiresAt >= 0 then redis.call('PEXPIREAT', KEYS[1], expiresAt)
else redis.call('PERSIST', KEYS[1]) end
if relationshipKey then
	hset_with_expiry(relationshipKey, id, logicalKey, expiresAt)
	hset_with_expiry(KEYS[2], logicalKey, owner, expiresAt)
end
return encoded
`;

const REMOVE_ENTRY_SCRIPT = `${SCRIPT_HELPERS}
local logicalKey = ARGV[1]
local relationshipPrefix = string.sub(KEYS[2], 1, string.len(KEYS[2]) - string.len('owners'))

assert_hash_or_none(KEYS[1])
assert_hash_or_none(KEYS[2])

local owner = redis.call('HGET', KEYS[2], logicalKey)
local to, id = parse_owner(owner)
local relationshipKey = nil
if to then
	relationshipKey = relationshipPrefix .. to
	assert_hash_or_none(relationshipKey)
end

redis.call('DEL', KEYS[1])
if relationshipKey then redis.call('HDEL', relationshipKey, id) end
redis.call('HDEL', KEYS[2], logicalKey)
return 1
`;

const REMOVE_RELATIONSHIP_MEMBER_SCRIPT = `${SCRIPT_HELPERS}
local relationshipTo = ARGV[1]
local relationshipId = ARGV[2]
local valuePrefix = ARGV[3]

assert_hash_or_none(KEYS[1])
assert_hash_or_none(KEYS[2])

local logicalKey = redis.call('HGET', KEYS[1], relationshipId)
if not logicalKey then return false end
local expectedOwner = relationshipTo .. '.' .. relationshipId
local owner = redis.call('HGET', KEYS[2], logicalKey)
if owner == expectedOwner then
	local valueKey = valuePrefix .. logicalKey
	assert_hash_or_none(valueKey)
	redis.call('DEL', valueKey)
	redis.call('HDEL', KEYS[2], logicalKey)
	redis.call('HDEL', KEYS[1], relationshipId)
	return logicalKey
end
redis.call('HDEL', KEYS[1], relationshipId)
return false
`;

const REMOVE_RELATIONSHIP_SCRIPT = `${SCRIPT_HELPERS}
local relationshipTo = ARGV[1]
local valuePrefix = ARGV[2]

assert_hash_or_none(KEYS[1])
assert_hash_or_none(KEYS[2])

local entries = redis.call('HGETALL', KEYS[1])
for index = 1, #entries, 2 do
	local id = entries[index]
	local logicalKey = entries[index + 1]
	local expectedOwner = relationshipTo .. '.' .. id
	if redis.call('HGET', KEYS[2], logicalKey) == expectedOwner then
		assert_hash_or_none(valuePrefix .. logicalKey)
	end
end

for index = 1, #entries, 2 do
	local id = entries[index]
	local logicalKey = entries[index + 1]
	local expectedOwner = relationshipTo .. '.' .. id
	if redis.call('HGET', KEYS[2], logicalKey) == expectedOwner then
		redis.call('DEL', valuePrefix .. logicalKey)
		redis.call('HDEL', KEYS[2], logicalKey)
	end
end
redis.call('DEL', KEYS[1])
return #entries / 2
`;

const MIGRATE_ENTRY_SCRIPT = `${SCRIPT_HELPERS}
local logicalKey = ARGV[1]
local relationshipTo = ARGV[2]
local relationshipId = ARGV[3]

assert_hash_or_none(KEYS[1])
assert_hash_or_none(KEYS[2])
assert_hash_or_none(KEYS[3])
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end

local expiresAt = redis.call('PEXPIRETIME', KEYS[1])
hset_with_expiry(KEYS[2], relationshipId, logicalKey, expiresAt)
hset_with_expiry(KEYS[3], logicalKey, relationshipTo .. '.' .. relationshipId, expiresAt)
return 1
`;

const CACHE_SCRIPTS = [
	INCREMENT_SCRIPT,
	WRITE_ENTRY_SCRIPT,
	BULK_WRITE_SCRIPT,
	REMOVE_ENTRY_SCRIPT,
	REMOVE_RELATIONSHIP_MEMBER_SCRIPT,
	REMOVE_RELATIONSHIP_SCRIPT,
	MIGRATE_ENTRY_SCRIPT,
] as const;
const CACHE_SCRIPT_SHAS: ReadonlyMap<string, string> = new Map(
	CACHE_SCRIPTS.map(script => [script, createHash('sha1').update(script).digest('hex')]),
);

function isNoScriptError(error: unknown) {
	return error instanceof Error && error.message.includes('NOSCRIPT');
}

function hashReply(value: unknown, adapterName = 'RedisAdapter'): Record<string, any> {
	if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Error) {
		throw new TypeError(`${adapterName} expected HGETALL to return an object`);
	}
	return value as Record<string, any>;
}

function flatHashReply(value: unknown, adapterName = 'RedisAdapter') {
	if (!Array.isArray(value) || value.length % 2 !== 0) {
		throw new TypeError(`${adapterName} expected HGETALL to return field-value pairs`);
	}
	const hash: Record<string, any> = {};
	for (let index = 0; index < value.length; index += 2) {
		const field = value[index];
		if (typeof field !== 'string') throw new TypeError(`${adapterName} expected a string hash field`);
		hash[field] = value[index + 1];
	}
	return hash;
}

function integerReply(command: string, value: unknown, adapterName = 'RedisAdapter'): number {
	if (typeof value !== 'number') throw new TypeError(`${adapterName} expected ${command} to return a number`);
	return value;
}

function encodeEntryData(data: any) {
	const fields = Object.entries(toDb(data)).flatMap(([field, value]) => {
		if (typeof value !== 'string') throw new TypeError(`RedisAdapter cannot encode field ${field}`);
		return [field, value];
	});
	return { fields, logicalFields: Array.isArray(data) ? [] : Object.keys(data) };
}

interface EncodedWrite {
	encoded: ReturnType<typeof encodeEntryData>;
	key: string;
	relationship: AdapterRelationship;
	replace: boolean;
}

type WriteOutcome =
	| { result?: { observedAt: number; ttl: number; value: ReturnType<typeof toNormal> }; status: 'fulfilled' }
	| { reason: unknown; status: 'rejected' };

type ExpirationPolicy = { type: 'preserve' } | { type: 'expire'; milliseconds: number } | { type: 'persist' };

export interface RedisAdapterIncrementOptions {
	/** Clamp the updated value to this finite minimum. */
	min?: number;
}

export interface RedisAdapterOptions {
	namespace?: string;
}

export class RedisAdapter<SupportsAtomicCooldowns extends boolean = true> implements Adapter {
	isAsync = true;
	readonly supportsAtomicCooldowns: SupportsAtomicCooldowns;

	client: RedisClientType;
	namespace: string;

	/** Scripts sent with EVALSHA whose reply has not been handled yet. */
	private unhandledScriptReplies = 0;
	/** Scripts called while a NOSCRIPT retry is pending, sent in call order once every earlier reply is handled. */
	private deferredScripts: (() => void)[] | undefined;
	/** Number of scripts sent with EVALSHA so far. */
	private sentScripts = 0;
	/** Value of sentScripts when every cache script was last reloaded after a NOSCRIPT. */
	private scriptsReloadedAfter = 0;

	constructor(
		data?: ({ client: RedisClientType } | { redisOptions: RedisClientOptions }) & RedisAdapterOptions,
		supportsAtomicCooldowns: SupportsAtomicCooldowns = true as SupportsAtomicCooldowns,
	) {
		this.client = data && 'client' in data ? data.client : createClient(data?.redisOptions);
		this.namespace = data?.namespace ?? 'seyfert';
		this.supportsAtomicCooldowns = supportsAtomicCooldowns;
	}

	async start() {
		await this.client.connect();
		await Promise.all(CACHE_SCRIPTS.map(script => this.client.scriptLoad(script)));
	}

	protected get relationshipPrefix() {
		return this.buildKey(RELATIONSHIP_PREFIX);
	}

	protected relationshipKey(to: string) {
		const namespace = `${this.namespace}:`;
		return `${this.relationshipPrefix}${to.startsWith(namespace) ? to.slice(namespace.length) : to}`;
	}

	protected get relationshipOwnersKey() {
		return this.buildKey(RELATIONSHIP_OWNERS);
	}

	/**
	 * Sends a cache script before returning. One connection runs commands in the order they are sent, so scripts
	 * apply in call order; callers must not await anything between their public entry point and this call.
	 */
	protected runScript<T>(script: string, keys: string[], args: string[]): Promise<T> {
		const options = { arguments: args, keys };
		const deferred = this.deferredScripts;
		if (!deferred) return this.sendScript<T>(script, options);
		return new Promise<T>((resolve, reject) => {
			deferred.push(() => this.sendScript<T>(script, options).then(resolve, reject));
		});
	}

	private async sendScript<T>(script: string, options: { arguments: string[]; keys: string[] }): Promise<T> {
		this.unhandledScriptReplies++;
		const sent = ++this.sentScripts;
		let pending = true;
		const handled = () => {
			if (!pending) return;
			pending = false;
			if (--this.unhandledScriptReplies > 0 || !this.deferredScripts) return;
			const deferred = this.deferredScripts;
			this.deferredScripts = undefined;
			for (const send of deferred) send();
		};
		try {
			return (await this.client.evalSha(CACHE_SCRIPT_SHAS.get(script)!, options)) as T;
		} catch (error) {
			if (!isNoScriptError(error)) throw error;
			// Redis ran nothing, and the EVAL below reloads the script: a script sent from now on could run before this
			// retry. Hold new scripts until every earlier reply is handled, so retries are sent first, in call order.
			this.deferredScripts ??= [];
			// EVAL reloads only its own script. While some scripts are loaded and others are not, a later EVALSHA of a
			// loaded script runs before the retry of an earlier one whose script is missing. Reload every script now, unless
			// a reload was already sent after this EVALSHA: EVALSHAs sent before the reload reach Redis first, fail the same
			// way and are retried in call order, and those sent after it succeed.
			if (sent > this.scriptsReloadedAfter) {
				this.scriptsReloadedAfter = this.sentScripts;
				for (const cached of CACHE_SCRIPTS) this.client.scriptLoad(cached).catch(() => undefined);
			}
			const retry = this.client.eval(script, options);
			handled();
			return (await retry) as T;
		} finally {
			handled();
		}
	}

	protected getExpirationPolicy(_key: string): ExpirationPolicy {
		return { type: 'persist' };
	}

	protected async *scanKeyBatches(query: string, type: 'hash' | 'set' | 'string') {
		for await (const keys of this.client.scanIterator({ MATCH: this.buildKey(query), TYPE: type })) yield keys;
	}

	protected async scanKeys(query: string, type: 'hash' | 'set' | 'string') {
		const keys: string[] = [];
		for await (const batch of this.scanKeyBatches(query, type)) keys.push(...batch);
		return keys;
	}

	protected async removeScannedKeys(
		query: string,
		type: 'hash' | 'set' | 'string',
		filter: (key: string) => boolean = () => true,
	) {
		let removed: number;
		do {
			removed = 0;
			for await (const batch of this.scanKeyBatches(query, type)) {
				const keys = batch.filter(filter);
				if (!keys.length) continue;
				await this.deleteRedisKeys(keys);
				removed += keys.length;
			}
		} while (removed > 0);
	}

	protected async runInBatches<T>(items: T[], operation: (batch: T[]) => Promise<unknown>) {
		for (let offset = 0; offset < items.length; offset += BULK_BATCH_SIZE) {
			await operation(items.slice(offset, offset + BULK_BATCH_SIZE));
		}
	}

	protected async runBulk<T>(items: T[], operation: (item: T) => Promise<unknown>) {
		// Start every operation before awaiting any, so a call made after this one cannot run first.
		const results = await Promise.allSettled(items.map(operation));
		const failures = results.flatMap(result => (result.status === 'rejected' ? [result.reason] : []));
		if (failures.length) {
			throw new AggregateError(failures, `RedisAdapter bulk operation failed for ${failures.length} entries`);
		}
	}

	protected async deleteRedisKeys(keys: string[]) {
		if (!keys.length) return;
		await this.runInBatches(keys, batch => this.client.del(batch));
	}

	async scan(query: string, returnKeys?: false): Promise<any[]>;
	async scan(query: string, returnKeys: true): Promise<string[]>;
	async scan(query: string, returnKeys = false) {
		const namespace = `${this.namespace}:`;
		const keys = (await this.scanKeys(query, 'hash'))
			.filter(key => !key.startsWith(this.relationshipPrefix))
			.map(key => key.slice(namespace.length));
		return returnKeys ? keys : this.bulkGet(keys);
	}

	async bulkGet(keys: string[]) {
		const values = await Promise.all(keys.map(key => this.client.hGetAll(this.buildKey(key))));
		return values.map(value => toNormal(hashReply(value))).filter(value => value !== undefined);
	}

	async get(key: string): Promise<any> {
		return toNormal(hashReply(await this.client.hGetAll(this.buildKey(key))));
	}

	/** Atomically updates an existing numeric field without reading the full record. */
	async increment(
		key: string,
		field: string,
		delta: number,
		options?: RedisAdapterIncrementOptions,
	): Promise<number | undefined> {
		if (!Number.isFinite(delta)) throw new RangeError('RedisAdapter increment delta must be finite');
		if (options?.min !== undefined && !Number.isFinite(options.min)) {
			throw new RangeError('RedisAdapter increment minimum must be finite');
		}
		const valueKey = this.buildKey(key);
		const expiration = this.getExpirationPolicy(key);
		const result = await this.runScript<string | null>(
			INCREMENT_SCRIPT,
			[valueKey, this.relationshipOwnersKey],
			[
				valueKey.slice(this.namespace.length + 1),
				field,
				String(delta),
				options?.min === undefined ? '' : String(options.min),
				expiration.type,
				expiration.type === 'expire' ? String(expiration.milliseconds) : '0',
			],
		);
		return result === null ? undefined : Number(result);
	}

	protected async writeEntry(
		key: string,
		relationship: AdapterRelationship,
		replace: boolean,
		encoded: { fields: string[]; logicalFields: string[] },
		returnValue = false,
	) {
		const { fields, logicalFields } = encoded;
		const expiration = this.getExpirationPolicy(key);
		const observedAt = Date.now();
		const result = await this.runScript<unknown[]>(
			WRITE_ENTRY_SCRIPT,
			[this.buildKey(key), this.relationshipKey(relationship[0]), this.relationshipOwnersKey],
			[
				key,
				relationship[0],
				relationship[1],
				replace ? 'replace' : 'patch',
				expiration.type,
				expiration.type === 'expire' ? String(expiration.milliseconds) : '0',
				String(fields.length / 2),
				String(logicalFields.length),
				...fields,
				...logicalFields,
				returnValue ? '1' : '0',
			],
		);
		return returnValue ? { ...this.parseWriteResult(result), observedAt } : undefined;
	}

	protected async writeEncodedEntry(
		key: string,
		relationship: AdapterRelationship,
		replace: boolean,
		encoded: { fields: string[]; logicalFields: string[] },
	) {
		await this.writeEntry(key, relationship, replace, encoded);
	}

	protected async writeEncodedBatch(
		entries: EncodedWrite[],
		returnValues: readonly boolean[] = [],
	): Promise<WriteOutcome[]> {
		if (!entries.length) return [];

		const keys = [this.relationshipOwnersKey];
		const payload = entries.map((entry, index) => {
			const returnValue = returnValues[index] ?? false;
			keys.push(this.buildKey(entry.key), this.relationshipKey(entry.relationship[0]));
			const expiration = this.getExpirationPolicy(entry.key);
			return [
				entry.key,
				entry.relationship[0],
				entry.relationship[1],
				entry.replace ? 'replace' : 'patch',
				expiration.type,
				expiration.type === 'expire' ? expiration.milliseconds : 0,
				entry.encoded.fields,
				entry.encoded.logicalFields,
				returnValue,
			];
		});
		const observedAt = Date.now();
		const replies = await this.runScript<unknown[]>(BULK_WRITE_SCRIPT, keys, [JSON.stringify(payload)]);
		if (!Array.isArray(replies) || replies.length !== entries.length) {
			throw new TypeError('RedisAdapter expected the bulk write script to return one result per entry');
		}
		return replies.map((reply, index): WriteOutcome => {
			if (!Array.isArray(reply) || (reply[0] !== 'ok' && reply[0] !== 'error')) {
				throw new TypeError('RedisAdapter expected a valid bulk write result');
			}
			if (reply[0] === 'error') return { reason: new Error(String(reply[1])), status: 'rejected' };
			if (!returnValues[index]) return { status: 'fulfilled' };
			return { result: { ...this.parseWriteResult([reply[1], reply[2]]), observedAt }, status: 'fulfilled' };
		});
	}

	protected async settleEncodedBatches(
		entries: EncodedWrite[],
		operation: (batch: EncodedWrite[]) => Promise<WriteOutcome[]>,
	) {
		// Send every chunk before awaiting any reply, so a call made after this one cannot run before a later chunk.
		const batches: EncodedWrite[][] = [];
		for (let offset = 0; offset < entries.length; offset += BULK_BATCH_SIZE) {
			batches.push(entries.slice(offset, offset + BULK_BATCH_SIZE));
		}
		const settled = await Promise.allSettled(batches.map(operation));
		const failures = settled.flatMap((result, index) => {
			if (result.status === 'rejected') return batches[index]!.map(() => result.reason);
			return result.value.flatMap(outcome => (outcome.status === 'rejected' ? [outcome.reason] : []));
		});
		if (failures.length) {
			throw new AggregateError(failures, `RedisAdapter bulk operation failed for ${failures.length} entries`);
		}
	}

	protected async writeEncodedEntries(entries: EncodedWrite[]) {
		await this.settleEncodedBatches(entries, batch => this.writeEncodedBatch(batch));
	}

	protected parseWriteResult(result: unknown[]) {
		if (!Array.isArray(result) || result.length !== 2) {
			throw new TypeError('RedisAdapter expected the write script to return value and TTL');
		}
		return {
			ttl: integerReply('PTTL', result[1]),
			value: toNormal(flatHashReply(result[0])),
		};
	}

	async bulkSet(entries: AdapterEntry[]) {
		const prepared = entries.map(([key, value, relationship]) => ({
			encoded: encodeEntryData(value),
			key,
			relationship,
			replace: true,
		}));
		await this.writeEncodedEntries(prepared);
	}

	async set(key: string, data: any, relationship: AdapterRelationship) {
		await this.writeEncodedEntry(key, relationship, true, encodeEntryData(data));
	}

	async bulkPatch(entries: AdapterEntry[]) {
		const prepared = entries.map(([key, value, relationship]) => ({
			encoded: encodeEntryData(value),
			key,
			relationship,
			replace: Array.isArray(value),
		}));
		await this.writeEncodedEntries(prepared);
	}

	async patch(key: string, data: any, relationship: AdapterRelationship): Promise<void> {
		await this.writeEncodedEntry(key, relationship, Array.isArray(data), encodeEntryData(data));
	}

	async eval<T = unknown>(script: string, keys: string[] = [], args: string[] = []): Promise<T> {
		return this.client.eval(script, {
			arguments: args,
			keys: keys.map(key => this.buildKey(key)),
		}) as Promise<T>;
	}

	async values(to: string): Promise<any[]> {
		return this.bulkGet(await this.keys(to));
	}

	async keys(to: string): Promise<string[]> {
		return this.client.hVals(this.relationshipKey(to));
	}

	async count(to: string): Promise<number> {
		return this.client.hLen(this.relationshipKey(to));
	}

	async bulkRemove(keys: string[]) {
		await this.runBulk(keys, key => this.remove(key));
	}

	async remove(key: string): Promise<void> {
		await this.runScript(REMOVE_ENTRY_SCRIPT, [this.buildKey(key), this.relationshipOwnersKey], [key]);
	}

	async flush(): Promise<void> {
		await this.removeScannedKeys('*', 'hash');
	}

	async contains(to: string, key: string): Promise<boolean> {
		return (await this.client.hExists(this.relationshipKey(to), key)) > 0;
	}

	getToRelationship(to: string): Promise<string[]> {
		return this.client.hKeys(this.relationshipKey(to));
	}

	protected async removeRelationshipMember(to: string, id: string) {
		return this.runScript<string | null>(
			REMOVE_RELATIONSHIP_MEMBER_SCRIPT,
			[this.relationshipKey(to), this.relationshipOwnersKey],
			[to, id, `${this.namespace}:`],
		);
	}

	async removeToRelationship(to: string, keys: string | string[]): Promise<void> {
		const ids = Array.isArray(keys) ? keys : [keys];
		const results = await Promise.allSettled(ids.map(id => this.removeRelationshipMember(to, id)));
		const failure = results.find(result => result.status === 'rejected');
		if (failure) throw failure.reason;
	}

	async removeRelationship(to: string | string[]): Promise<void> {
		const relationships = Array.isArray(to) ? to : [to];
		// Exact relationships are sent before the first await. A wildcard must scan for its matches first, so a write
		// called after this method can run before the relationships that pattern matches are removed.
		const removals = relationships.map(async relationship => {
			if (!relationship.includes('*')) return this.removeExactRelationship(relationship);
			const keys = (await this.scanKeys(`${RELATIONSHIP_PREFIX}${relationship}`, 'hash')).filter(
				key => key !== this.relationshipOwnersKey,
			);
			const results = await Promise.allSettled(
				keys.map(key => this.removeExactRelationship(key.slice(this.relationshipPrefix.length))),
			);
			const failure = results.find(result => result.status === 'rejected');
			if (failure) throw failure.reason;
		});
		const results = await Promise.allSettled(removals);
		const failure = results.find(result => result.status === 'rejected');
		if (failure) throw failure.reason;
	}

	protected async migrateEntry(logicalKey: string, relationship: AdapterRelationship) {
		return this.runScript<number>(
			MIGRATE_ENTRY_SCRIPT,
			[this.buildKey(logicalKey), this.relationshipKey(relationship[0]), this.relationshipOwnersKey],
			[logicalKey, relationship[0], relationship[1]],
		);
	}

	private async removeExactRelationship(to: string) {
		await this.runScript(
			REMOVE_RELATIONSHIP_SCRIPT,
			[this.relationshipKey(to), this.relationshipOwnersKey],
			[to, `${this.namespace}:`],
		);
	}

	protected buildKey(key: string) {
		return key.startsWith(`${this.namespace}:`) ? key : `${this.namespace}:${key}`;
	}
}

export const isObject = (o: unknown) => {
	return !!o && typeof o === 'object' && !Array.isArray(o);
};

export function toNormal(target: Record<string, any>): undefined | Record<string, any> | Record<string, any>[] {
	if (typeof target.ARRAY_OF === 'string') return JSON.parse(target.ARRAY_OF as string).map(toNormal);
	if (!Object.keys(target).length) return undefined;
	const result: Record<string, any> = {};
	for (const [key, value] of Object.entries(target)) {
		if (key === EMPTY_OBJECT_FIELD) continue;
		if (key.startsWith('O_')) result[key.slice(2)] = JSON.parse(value);
		else if (key.startsWith('N_')) result[key.slice(2)] = Number(value);
		else if (key.startsWith('B_')) result[key.slice(2)] = value === 't';
		else result[key] = value;
	}
	return result;
}

export function toDb(target: Record<string, any> | Record<string, any>[]): Record<string, string> {
	if (Array.isArray(target)) return { ARRAY_OF: JSON.stringify(target.map(toDb)) };
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(target)) {
		switch (typeof value) {
			case 'boolean':
				result[`B_${key}`] = value ? 't' : 'f';
				break;
			case 'number':
				result[`N_${key}`] = `${value}`;
				break;
			case 'object':
				result[`O_${key}`] = value === null ? 'null' : JSON.stringify(value);
				break;
			case 'string':
				result[key] = value;
				break;
			default:
				throw new TypeError(`RedisAdapter cannot encode ${typeof value} field ${key}`);
		}
	}
	if (!Object.keys(result).length) result[EMPTY_OBJECT_FIELD] = '1';
	return result;
}
