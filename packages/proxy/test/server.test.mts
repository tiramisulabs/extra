import http from 'node:http';
import { SeyfertError } from 'seyfert';
import { afterEach, assert, describe, test, vi } from 'vitest';
import { ProxyError, type ProxyObservation } from '../src';
import { deferred, request, response, startProxy } from './helpers.mts';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('proxy server', () => {
	test('authenticates health/stats, returns 404 protocol envelope, and observes detached stats', async () => {
		const fixture = await startProxy(async () => response(200, { ok: true }), {
			globalLimit: { perMs: 60_000 },
			unauthenticatedLimit: { perMs: 60_000 },
		});
		cleanups.push(() => fixture.close());

		assert.equal((await request(fixture.proxy.url, { path: '/health/live' })).status, 401);
		assert.deepEqual(
			await request(fixture.proxy.url, { path: '/health/live', credential: fixture.service.credential }),
			{ status: 200, body: '' },
		);
		assert.equal((await request(fixture.proxy.url, { path: '/health/ready' })).status, 401);
		assert.equal(
			(await request(fixture.proxy.url, { path: '/health/ready', credential: fixture.service.credential })).status,
			200,
		);

		const missing = await request(fixture.proxy.url, { path: '/missing', credential: fixture.service.credential });
		assert.equal(missing.status, 404);
		assert.deepInclude(JSON.parse(missing.body), {
			kind: 'proxy_error',
			code: 'PROXY_NOT_FOUND',
			phase: 'routing',
			instanceId: fixture.proxy.instanceId,
		});

		const observations: ProxyObservation[] = [];
		const dispose = fixture.proxy.observe(observation => observations.push({ ...observation }));
		await fixture.handler.request('GET', '/channels/1');
		await fixture.handler.request('GET', '/channels/2', { token: 'override-token' });
		await fixture.handler.request('POST', '/interactions/1/token/callback', { auth: false });
		dispose();

		const statsResponse = await request(fixture.proxy.url, { path: '/stats', credential: fixture.service.credential });
		const snapshot = JSON.parse(statsResponse.body);
		assert.equal(statsResponse.status, 200);
		assert.deepInclude(snapshot, {
			instanceId: fixture.proxy.instanceId,
			pendingRequests: 0,
			inFlightRequests: 0,
			admittedRequests: 0,
			bufferedBytes: 0,
			tokenContexts: 2,
			deduplicationEntries: 3,
			invalidBudgetRemaining: 10_000,
			authenticatedGateOccupancy: 2,
			unauthenticatedGateOccupancy: 1,
			outcomes: { not_dispatched: 0, completed: 3, unknown: 0 },
		});
		assert.equal('globalGateOccupancy' in snapshot, false);
		assert.equal(statsResponse.body.includes('discord-token'), false);
		assert.equal(statsResponse.body.includes(fixture.service.credential), false);

		const detached = fixture.proxy.getStats();
		detached.outcomes.completed = 999;
		assert.equal(fixture.proxy.getStats().outcomes.completed, 3);
		const completed = observations.find(
			observation => observation.type === 'request' && observation.outcome === 'completed',
		);
		assert.ok(completed);
		assert.deepInclude(completed, { type: 'request', serviceId: 'test-service', outcome: 'completed' });
		assert.equal('url' in completed, false);
	});

	test('fails closed when a custom authentication service is unavailable', async () => {
		const fixture = await startProxy(async () => response(200, {}), {
			authenticate: async () => {
				throw new Error('private upstream failure');
			},
		});
		cleanups.push(() => fixture.close());

		const result = await request(fixture.proxy.url, {
			path: '/health/live',
			credential: fixture.service.credential,
		});
		assert.equal(result.status, 503);
		assert.deepInclude(JSON.parse(result.body), {
			code: 'PROXY_AUTHENTICATION_UNAVAILABLE',
			phase: 'authentication',
		});
		assert.equal(result.body.includes('private upstream failure'), false);
	});

	test('reuses completed deduplication results and rejects conflicting request IDs', async () => {
		const fetcher = vi.fn<typeof fetch>(async () => response(200, { ok: true }));
		const fixture = await startProxy(fetcher);
		cleanups.push(() => fixture.close());
		const wire = {
			method: 'POST',
			url: '/channels/1/messages',
			requestId: 'stable-request',
			body: { content: 'same' },
		};
		const send = (body: unknown) =>
			request(fixture.proxy.url, {
				path: '/v1/requests',
				method: 'POST',
				credential: fixture.service.credential,
				contentType: 'application/json',
				body: JSON.stringify(body),
			});

		assert.equal((await send(wire)).status, 200);
		assert.equal((await send(wire)).status, 200);
		assert.equal(fetcher.mock.calls.length, 1);
		const conflict = await send({ ...wire, body: { content: 'different' } });
		assert.equal(conflict.status, 409);
		assert.equal(JSON.parse(conflict.body).code, 'PROXY_REQUEST_ID_CONFLICT');
		const authorizationConflict = await send({ ...wire, token: 'other' });
		assert.equal(authorizationConflict.status, 409);
		assert.equal(JSON.parse(authorizationConflict.body).code, 'PROXY_REQUEST_ID_CONFLICT');
		assert.equal(fetcher.mock.calls.length, 1);
	});

	test('caches queue timeouts but releases disconnected not-dispatched request IDs', async () => {
		const fetcher = vi.fn<typeof fetch>(async () => response(200, { ok: true }));
		const fixture = await startProxy(fetcher, {
			globalLimit: { max: 1, perMs: 10_000 },
			queueTimeout: 30,
		});
		cleanups.push(() => fixture.close());
		await fixture.handler.request('GET', '/gateway/bot');

		const timedOutPayload = JSON.stringify({
			method: 'GET',
			url: '/channels/1',
			requestId: 'cached-timeout',
		});
		const sendTimedOut = () =>
			request(fixture.proxy.url, {
				path: '/v1/requests',
				method: 'POST',
				credential: fixture.service.credential,
				contentType: 'application/json',
				requestId: 'cached-timeout',
				body: timedOutPayload,
			});
		const timedOut = await sendTimedOut();
		assert.equal(timedOut.status, 504);
		assert.equal(JSON.parse(timedOut.body).code, 'PROXY_QUEUE_TIMEOUT');
		const cached = await sendTimedOut();
		assert.equal(cached.status, 504);
		assert.equal(fetcher.mock.calls.length, 1);
	});

	test('releases request IDs that disconnect before dispatch', async () => {
		const fetcher = vi.fn<typeof fetch>(async () => response(200, { ok: true }));
		// A long queue timeout keeps the disconnected request pending until the client aborts it.
		const fixture = await startProxy(fetcher, {
			globalLimit: { max: 1, perMs: 10_000 },
			queueTimeout: 10_000,
		});
		cleanups.push(() => fixture.close());

		const disconnectedToken = 'disconnected-token';
		await fixture.handler.request('GET', '/gateway/bot', { token: disconnectedToken });
		const disconnectedPayload = JSON.stringify({
			method: 'GET',
			url: '/channels/2',
			requestId: 'disconnected-before-dispatch',
			token: disconnectedToken,
		});
		const disconnected = http.request(new URL('/v1/requests', fixture.proxy.url), {
			method: 'POST',
			headers: {
				authorization: `Bearer ${fixture.service.credential}`,
				'content-length': Buffer.byteLength(disconnectedPayload),
				'content-type': 'application/json',
				'x-proxy-request-id': 'disconnected-before-dispatch',
			},
		});
		disconnected.on('error', () => {});
		disconnected.end(disconnectedPayload);
		await vi.waitUntil(() => fixture.proxy.getStats().pendingRequests > 0, { interval: 1, timeout: 5_000 });
		disconnected.destroy();
		await vi.waitUntil(() => fixture.proxy.getStats().pendingRequests === 0, { interval: 1, timeout: 5_000 });

		const retried = await request(fixture.proxy.url, {
			path: '/v1/requests',
			method: 'POST',
			credential: fixture.service.credential,
			contentType: 'application/json',
			requestId: 'disconnected-before-dispatch',
			body: JSON.stringify({
				method: 'GET',
				url: '/channels/2',
				requestId: 'disconnected-before-dispatch',
				token: 'retry-token',
			}),
		});
		assert.equal(retried.status, 200);
		assert.equal(fetcher.mock.calls.length, 2);
	}, 10_000);

	test('counts in-flight duplicates against admission and enforces overload bounds', async () => {
		const held = deferred<void>();
		const fetcher = vi.fn<typeof fetch>(async () => {
			await held.promise;
			return response(200, { ok: true });
		});
		const fixture = await startProxy(fetcher, { maxAdmittedRequests: 2 });
		cleanups.push(() => fixture.close());
		const payload = JSON.stringify({
			method: 'GET',
			url: '/gateway/bot',
			requestId: 'bounded-duplicate',
		});
		const send = () =>
			request(fixture.proxy.url, {
				path: '/v1/requests',
				method: 'POST',
				credential: fixture.service.credential,
				contentType: 'application/json',
				requestId: 'bounded-duplicate',
				body: payload,
			});
		const first = send();
		const duplicate = send();
		const expectedBufferedBytes = Buffer.byteLength(payload);
		const activeStats = await vi.waitUntil(
			() => {
				const stats = fixture.proxy.getStats();
				return stats.admittedRequests >= 2 &&
					stats.bufferedBytes === expectedBufferedBytes &&
					stats.authenticatedGateOccupancy === 1
					? stats
					: false;
			},
			{ interval: 1 },
		);

		assert.deepInclude(activeStats, {
			admittedRequests: 2,
			bufferedBytes: expectedBufferedBytes,
			tokenContexts: 1,
			deduplicationEntries: 1,
		});
		assert.equal(fetcher.mock.calls.length, 1);
		const overloaded = await request(fixture.proxy.url, {
			path: '/v1/requests',
			method: 'POST',
			credential: fixture.service.credential,
			contentType: 'application/json',
			requestId: 'third-request',
			body: JSON.stringify({ method: 'GET', url: '/channels/3', requestId: 'third-request' }),
		});
		assert.equal(overloaded.status, 503);
		assert.equal(JSON.parse(overloaded.body).code, 'PROXY_OVERLOADED');

		held.resolve();
		assert.equal((await first).status, 200);
		assert.equal((await duplicate).status, 200);
		assert.equal(fixture.proxy.getStats().outcomes.completed, 2);
	});

	test('keeps Discord 429 retries and route buckets centralized and snapshots token before wait', async () => {
		let calls = 0;
		const retryFixture = await startProxy(async () => {
			if (++calls === 1) {
				return response(
					429,
					{ message: 'rate limited' },
					{
						'x-ratelimit-global': 'true',
						'x-ratelimit-scope': 'global',
						'x-ratelimit-reset-after': '0.1',
					},
				);
			}
			return response(200, { ok: true });
		});
		cleanups.push(() => retryFixture.close());

		const first = retryFixture.handler.request('GET', '/gateway/bot');
		await vi.waitUntil(() => calls > 0, { interval: 1 });
		await new Promise(resolve => setImmediate(resolve));
		const second = retryFixture.handler.request('GET', '/channels/1');
		await vi.waitUntil(() => retryFixture.proxy.getStats().admittedRequests >= 2, { interval: 1 });
		assert.equal(retryFixture.proxy.getStats().inFlightRequests, 1);
		assert.equal(retryFixture.proxy.getStats().pendingRequests, 1);
		assert.deepEqual(await first, { ok: true });
		assert.deepEqual(await second, { ok: true });
		assert.equal(calls, 3);

		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		const authorizations: string[] = [];
		let bucketCalls = 0;
		const bucketFixture = await startProxy(
			async (_url, init) => {
				bucketCalls++;
				authorizations.push((init?.headers as Record<string, string>).Authorization);
				return response(
					200,
					{ ok: true },
					{ 'x-ratelimit-limit': '1', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0.02' },
				);
			},
			{ globalLimit: { max: 1, perMs: 25 } },
		);
		cleanups.push(() => {
			clock.mockRestore();
			return bucketFixture.close();
		});

		await bucketFixture.handler.request('GET', '/channels/123/messages');
		const queued = bucketFixture.handler.request('GET', '/channels/123/messages');
		await vi.waitUntil(
			() =>
				bucketFixture.proxy.getStats().pendingRequests > 0 && bucketFixture.proxy.getStats().deduplicationEntries === 2,
			{ interval: 1 },
		);
		assert.equal(bucketCalls, 1);
		bucketFixture.rest.options.token = 'rotated';
		clock.mockReturnValue(now + 26);
		assert.deepEqual(await queued, { ok: true });
		clock.mockReturnValue(now + 52);
		await bucketFixture.handler.request('GET', '/channels/3');
		assert.deepEqual(authorizations, ['Bot discord-token', 'Bot discord-token', 'Bot rotated']);
	});

	test('keeps route buckets centralized with Discord reset headers', async () => {
		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		let calls = 0;
		const fixture = await startProxy(async () => {
			calls++;
			return response(
				200,
				{ ok: true },
				{ 'x-ratelimit-limit': '1', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0.02' },
			);
		});
		cleanups.push(() => {
			clock.mockRestore();
			return fixture.close();
		});

		await fixture.handler.request('GET', '/channels/123/messages');
		const second = fixture.handler.request('GET', '/channels/123/messages');
		await vi.waitUntil(() => fixture.proxy.getStats().inFlightRequests === 1, { interval: 1 });
		assert.equal(calls, 1);

		clock.mockReturnValue(now + 21);
		assert.deepEqual(await second, { ok: true });
		assert.equal(calls, 2);
	});

	test('quarantines rejected tokens, marks unbacked rotation unready, and recovers from invalid-budget exhaustion', async () => {
		const tokenFetcher = vi.fn<typeof fetch>(async (_url, init) => {
			const authorization = (init?.headers as Record<string, string>).Authorization;
			return authorization === 'Bot discord-token'
				? response(401, { code: 0, message: '401: Unauthorized' })
				: response(200, { ok: true });
		});
		const tokenFixture = await startProxy(tokenFetcher);
		cleanups.push(() => tokenFixture.close());

		assert.instanceOf(await tokenFixture.handler.request('GET', '/users/@me').catch(value => value), SeyfertError);
		const rejected = await tokenFixture.handler.request('GET', '/gateway/bot').catch(value => value);
		assert.instanceOf(rejected, ProxyError);
		assert.equal(rejected.code, 'PROXY_TOKEN_REJECTED');
		assert.equal(rejected.outcome, 'not_dispatched');
		assert.deepEqual(await tokenFixture.handler.request('GET', '/gateway/bot', { token: 'rotated' }), { ok: true });
		assert.equal(tokenFetcher.mock.calls.length, 2);

		const unavailable = await request(tokenFixture.proxy.url, {
			path: '/health/ready',
			credential: tokenFixture.service.credential,
		});
		assert.equal(unavailable.status, 503);
		assert.equal(JSON.parse(unavailable.body).code, 'PROXY_TOKEN_REJECTED');
		assert.equal(tokenFixture.proxy.getStats().state, 'unavailable');
		tokenFixture.rest.options.token = 'rotated';
		assert.equal(
			(await request(tokenFixture.proxy.url, { path: '/health/ready', credential: tokenFixture.service.credential }))
				.status,
			200,
		);

		const unbacked = await startProxy(async () => response(200, {}), { createRestForToken: undefined });
		cleanups.push(() => unbacked.close());
		unbacked.rest.options.token = 'rotated';
		const unready = await request(unbacked.proxy.url, {
			path: '/health/ready',
			credential: unbacked.service.credential,
		});
		assert.equal(unready.status, 503);
		assert.equal(JSON.parse(unready.body).code, 'PROXY_TOKEN_CONTEXT_UNAVAILABLE');

		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		const invalidFetcher = vi.fn<typeof fetch>(async () =>
			response(403, { code: 50013, message: 'Missing Permissions' }),
		);
		const invalidFixture = await startProxy(invalidFetcher, { invalidWindow: { max: 1, perMs: 20 } });
		cleanups.push(() => {
			clock.mockRestore();
			return invalidFixture.close();
		});
		const states: string[] = [];
		const dispose = invalidFixture.proxy.observe(observation => {
			if (observation.type === 'state') states.push(observation.state);
		});

		assert.instanceOf(await invalidFixture.handler.request('GET', '/channels/1').catch(value => value), SeyfertError);
		const blocked = await invalidFixture.handler.request('GET', '/channels/2').catch(value => value);
		assert.instanceOf(blocked, ProxyError);
		assert.equal(blocked.code, 'PROXY_INVALID_REQUEST_BUDGET_EXHAUSTED');
		await vi.waitUntil(() => states.includes('quarantined'), { interval: 1 });
		clock.mockReturnValue(now + 21);
		await vi.waitUntil(() => states.includes('ready'), { interval: 1 });
		dispose();
		assert.instanceOf(await invalidFixture.handler.request('GET', '/channels/3').catch(value => value), SeyfertError);
		assert.equal(invalidFetcher.mock.calls.length, 2);
	});

	test('enforces request size and aggregate buffered byte limits and accepts raw token overrides', async () => {
		const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
			assert.equal((init?.headers as Record<string, string>).Authorization, 'Bot other');
			return response(200, {});
		});
		const sizedFixture = await startProxy(fetcher, { maxRequestBytes: 256 });
		cleanups.push(() => sizedFixture.close());

		const oversized = await sizedFixture.handler
			.request('POST', '/channels/1/messages', { body: { content: 'x'.repeat(512) } })
			.catch(value => value);
		assert.instanceOf(oversized, ProxyError);
		assert.equal(oversized.code, 'PROXY_PAYLOAD_TOO_LARGE');

		const raw = await request(sizedFixture.proxy.url, {
			path: '/v1/requests',
			method: 'POST',
			credential: sizedFixture.service.credential,
			contentType: 'application/json',
			body: JSON.stringify({ method: 'GET', url: '/gateway/bot', requestId: 'raw-token-override', token: 'other' }),
		});
		assert.equal(raw.status, 200);
		assert.equal(JSON.parse(raw.body).kind, 'success');
		assert.equal(fetcher.mock.calls.length, 1);

		const chunkedFetcher = vi.fn<typeof fetch>(async () => response(200, {}));
		const bufferedFixture = await startProxy(chunkedFetcher, { maxBufferedBytes: 32 });
		cleanups.push(() => bufferedFixture.close());
		const chunked = await new Promise<{ status: number; body: string }>((resolve, reject) => {
			const req = http.request(
				new URL('/v1/requests', bufferedFixture.proxy.url),
				{
					method: 'POST',
					headers: {
						authorization: `Bearer ${bufferedFixture.service.credential}`,
						'content-type': 'application/json',
					},
				},
				res => {
					const chunks: Buffer[] = [];
					res.on('data', chunk => chunks.push(Buffer.from(chunk)));
					res.on('end', () => resolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks).toString() }));
				},
			);
			req.once('error', reject);
			req.write('x'.repeat(64));
		});
		assert.equal(chunked.status, 413);
		assert.equal(JSON.parse(chunked.body).code, 'PROXY_PAYLOAD_TOO_LARGE');
		assert.equal(chunkedFetcher.mock.calls.length, 0);
	});

	test('reserves admission before body read, bounds stalled shutdown, and deduplicates drain ambiguity', async () => {
		const uploadFixture = await startProxy(async () => response(200, {}), { maxAdmittedRequests: 1 });
		cleanups.push(() => uploadFixture.close());
		const slow = http.request(new URL('/v1/requests', uploadFixture.proxy.url), {
			method: 'POST',
			headers: {
				authorization: `Bearer ${uploadFixture.service.credential}`,
				'content-length': '1024',
				'content-type': 'application/json',
			},
		});
		slow.on('error', () => {});
		slow.flushHeaders();
		slow.write('{"method":');
		await vi.waitUntil(() => uploadFixture.proxy.getStats().pendingRequests > 0, { interval: 1 });

		const overloaded = await request(uploadFixture.proxy.url, {
			path: '/v1/requests',
			method: 'POST',
			credential: uploadFixture.service.credential,
			contentType: 'application/json',
			body: JSON.stringify({ method: 'GET', url: '/gateway/bot', requestId: 'overloaded' }),
		});
		assert.equal(overloaded.status, 503);
		assert.equal(JSON.parse(overloaded.body).code, 'PROXY_OVERLOADED');
		await uploadFixture.close(15);
		assert.equal(uploadFixture.proxy.getStats().state, 'closed');
		slow.destroy();

		const held = deferred<Response>();
		const fetcher = vi.fn<typeof fetch>(() => held.promise);
		const drainFixture = await startProxy(fetcher);
		const payload = JSON.stringify({
			method: 'POST',
			url: '/interactions/1/token/callback',
			requestId: 'duplicate-drain',
			auth: false,
			body: { type: 4 },
		});
		const send = () =>
			request(drainFixture.proxy.url, {
				path: '/v1/requests',
				method: 'POST',
				credential: drainFixture.service.credential,
				contentType: 'application/json',
				body: payload,
			}).catch(value => value);
		const first = send();
		const duplicate = send();
		await vi.waitUntil(() => drainFixture.proxy.getStats().inFlightRequests >= 1, { interval: 1 });
		assert.equal(fetcher.mock.calls.length, 1);

		vi.useFakeTimers();
		const closing = drainFixture.close(50);
		await vi.advanceTimersByTimeAsync(50);
		await closing;
		assert.equal(drainFixture.proxy.getStats().outcomes.unknown, 1);
		assert.equal(drainFixture.proxy.getStats().state, 'closed');
		held.resolve(response(200, { ok: true }));
		await Promise.allSettled([first, duplicate]);
	});

	test('drains without cancelling dispatched work and counts timeout ambiguity once', async () => {
		const held = deferred<Response>();
		const fixture = await startProxy(() => held.promise);
		const pending = fixture.handler.request('GET', '/gateway/bot').catch(value => value);
		await vi.waitUntil(() => fixture.proxy.getStats().inFlightRequests > 0, { interval: 1 });

		vi.useFakeTimers();
		const closing = fixture.close(50);
		await vi.advanceTimersByTimeAsync(50);
		await closing;
		const result = await pending;
		assert.instanceOf(result, ProxyError);
		assert.equal(result.outcome, 'unknown');
		assert.equal(fixture.proxy.getStats().outcomes.unknown, 1);
		assert.equal(fixture.proxy.getStats().state, 'closed');
		held.resolve(response(200, { ok: true }));
	});
});
