import http from 'node:http';
import { ApiHandler, WorkerClient } from 'seyfert';
import { afterEach, assert, describe, test, vi } from 'vitest';
import { createProxy, createServiceCredential, ProxyApiHandler, ProxyError } from '../src';
import { deferred, response, startProxy } from './helpers.mts';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

describe('ProxyApiHandler integration', () => {
	test('runs through WorkerClient and preserves JSON, arrays, query, reason, auth, and 204 responses', async () => {
		const commands = [{ name: 'ping', description: 'Ping' }] as const;
		const fetcher = vi.fn<typeof fetch>(async (url, init) => {
			const target = String(url);
			if (target.endsWith('/channels/123?limit=1')) {
				const headers = init?.headers as Record<string, string>;
				assert.equal(headers.Authorization, 'Bot discord-token');
				assert.equal(headers['X-Audit-Log-Reason'], 'integration');
				assert.equal(init?.body, JSON.stringify({ content: 'hello' }));
				return response(200, { id: 'message' });
			}
			if (target.endsWith('/applications/1/commands')) {
				assert.equal(init?.body, JSON.stringify(commands));
				return response(200, commands);
			}
			return new Response(undefined, { status: 204 });
		});
		const fixture = await startProxy(fetcher);
		cleanups.push(() => fixture.close());
		const worker = new WorkerClient();
		worker.setServices({ rest: fixture.handler });

		assert.deepEqual(
			await worker.rest.request<{ id: string }>('POST', '/channels/123', {
				query: { limit: 1 },
				body: { content: 'hello' },
				reason: 'integration',
			}),
			{ id: 'message' },
		);
		assert.deepEqual(await fixture.handler.request('PUT', '/applications/1/commands', { body: commands }), commands);
		assert.equal(await fixture.handler.request('DELETE', '/channels/123/messages/123'), undefined);
		assert.equal(fetcher.mock.calls.length, 3);
	});

	test('round-trips files without base64 and supports auth false', async () => {
		const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
			const headers = init?.headers as Record<string, string>;
			assert.equal(headers.Authorization, undefined);
			assert.instanceOf(init?.body, FormData);
			const form = init?.body as FormData;
			const payloadParts = form.getAll('payload_json');
			assert.equal(
				payloadParts.find(part => typeof part === 'string'),
				JSON.stringify({ content: 'file' }),
			);
			const file = form.get('files[0]');
			assert.ok(file && typeof file !== 'string');
			assert.equal(file.name, 'hello.txt');
			assert.equal(file.type, 'text/plain; charset=utf-8');
			assert.equal(await file.text(), 'hello');
			const collision = payloadParts.find(part => typeof part !== 'string');
			assert.ok(collision && typeof collision !== 'string');
			assert.equal(collision.name, 'collision.txt');
			assert.equal(await collision.text(), 'collision');
			return response(200, { ok: true });
		});
		const fixture = await startProxy(fetcher);
		cleanups.push(() => fixture.close());

		assert.deepEqual(
			await fixture.handler.request('POST', '/interactions/1/token/callback', {
				auth: false,
				body: { content: 'file' },
				files: [
					{ filename: 'hello.txt', contentType: 'text/plain; charset=utf-8', data: Buffer.from('hello') },
					{ key: 'payload_json', filename: 'collision.txt', data: Buffer.from('collision') },
				],
			}),
			{ ok: true },
		);
	});

	test('isolates token overrides and creates one context for concurrent default token rotation', async () => {
		const authorizations: (string | undefined)[] = [];
		const factoryRelease = deferred<void>();
		let gateRotation = false;
		const createRestForToken = vi.fn(async (token: string) => {
			if (gateRotation) await factoryRelease.promise;
			return new ApiHandler({ token, workerProxy: false });
		});
		const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
			authorizations.push((init?.headers as Record<string, string>).Authorization);
			return response(200, {});
		});
		const fixture = await startProxy(fetcher, { createRestForToken });
		cleanups.push(() => fixture.close());

		await fixture.handler.request('GET', '/gateway/bot');
		await fixture.handler.request('GET', '/gateway/bot', { token: 'other' });
		await fixture.handler.request('GET', '/users/@me', { token: 'other' });
		assert.deepEqual(authorizations, ['Bot discord-token', 'Bot other', 'Bot other']);
		assert.equal(createRestForToken.mock.calls.length, 1);

		gateRotation = true;
		fixture.rest.options.token = 'rotated';
		const first = fixture.handler.request('GET', '/channels/1');
		const second = fixture.handler.request('GET', '/channels/2');
		await vi.waitUntil(() => createRestForToken.mock.calls.length === 2, { interval: 1 });
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(createRestForToken.mock.calls.length, 2);
		factoryRelease.resolve();
		await Promise.all([first, second]);
		assert.equal(createRestForToken.mock.calls.length, 2);
	});

	test('does not evict a token context before an exhausted route bucket resets', async () => {
		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		const createRestForToken = vi.fn((token: string) => new ApiHandler({ token, workerProxy: false }));
		const fixture = await startProxy(
			async () =>
				response(
					200,
					{ ok: true },
					{ 'x-ratelimit-limit': '1', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0.04' },
				),
			{ createRestForToken, maxTokenContexts: 1 },
		);
		cleanups.push(() => {
			clock.mockRestore();
			return fixture.close();
		});

		await fixture.handler.request('GET', '/channels/1', { token: 'first' });
		const blocked = await fixture.handler.request('GET', '/channels/2', { token: 'second' }).catch(value => value);
		assert.instanceOf(blocked, ProxyError);
		assert.equal(blocked.code, 'PROXY_TOKEN_CONTEXT_UNAVAILABLE');

		clock.mockReturnValue(now + 41);
		assert.deepEqual(await fixture.handler.request('GET', '/channels/2', { token: 'second' }), { ok: true });
		assert.equal(createRestForToken.mock.calls.length, 2);
	});

	test('rejects invalid proxy URLs, loop handlers, and invalid or missing token context factories', async () => {
		assert.throws(() => new ProxyApiHandler({ url: 'https://proxy.internal/base', credential: 'service' }), /pathname/);

		const service = createServiceCredential('loop-guard');
		const loopHandler = new ProxyApiHandler({ url: 'http://127.0.0.1:4444', credential: service.credential });
		const loopError = await createProxy({ rest: loopHandler, credentials: [service.hash], port: 0 }).catch(
			value => value,
		);
		assert.instanceOf(loopError, ProxyError);
		assert.equal(loopError.code, 'PROXY_UNSUPPORTED_SEYFERT');

		const shared = new ApiHandler({ token: 'first', workerProxy: false });
		const reused = await startProxy(async () => response(200, {}), {
			maxTokenContexts: 1,
			createRestForToken: token => {
				shared.options.token = token;
				return shared;
			},
		});
		cleanups.push(() => reused.close());
		await reused.handler.request('GET', '/gateway/bot', { token: 'first' });
		const reuseError = await reused.handler.request('GET', '/gateway/bot', { token: 'second' }).catch(value => value);
		assert.instanceOf(reuseError, ProxyError);
		assert.equal(reuseError.code, 'PROXY_TOKEN_CONTEXT_UNAVAILABLE');
		assert.equal(reuseError.outcome, 'not_dispatched');

		const workerProxyFixture = await startProxy(async () => response(200, {}), {
			createRestForToken: token => {
				const rest = new ApiHandler({ token, workerProxy: false });
				rest.options.workerProxy = true;
				return rest;
			},
		});
		cleanups.push(() => workerProxyFixture.close());
		const workerProxyError = await workerProxyFixture.handler
			.request('GET', '/gateway/bot', { token: 'other' })
			.catch(value => value);
		assert.instanceOf(workerProxyError, ProxyError);
		assert.equal(workerProxyError.code, 'PROXY_TOKEN_CONTEXT_UNAVAILABLE');

		const fetcher = vi.fn<typeof fetch>(async () => response(200, {}));
		const noFactory = await startProxy(fetcher, { createRestForToken: undefined });
		cleanups.push(() => noFactory.close());
		const noFactoryError = await noFactory.handler
			.request('GET', '/gateway/bot', { token: 'other' })
			.catch(value => value);
		assert.instanceOf(noFactoryError, ProxyError);
		assert.equal(noFactoryError.code, 'PROXY_TOKEN_CONTEXT_UNAVAILABLE');
		assert.equal(noFactoryError.phase, 'admission');
		assert.equal(noFactoryError.instanceId, noFactory.proxy.instanceId);
		assert.equal(fetcher.mock.calls.length, 0);
	});

	test('classifies refused connections as not dispatched and stalled requests as unknown', async () => {
		const unavailable = http.createServer();
		await new Promise<void>(resolve => unavailable.listen(0, resolve));
		const unavailableAddress = unavailable.address();
		assert.ok(unavailableAddress && typeof unavailableAddress !== 'string');
		await new Promise<void>(resolve => unavailable.close(() => resolve()));
		const refused = await new ProxyApiHandler({
			url: `http://127.0.0.1:${unavailableAddress.port}`,
			credential: 'service',
		})
			.request('GET', '/gateway/bot')
			.catch(value => value);
		assert.instanceOf(refused, ProxyError);
		assert.equal(refused.outcome, 'not_dispatched');

		const stalled = http.createServer(() => {});
		await new Promise<void>(resolve => stalled.listen(0, resolve));
		const stalledAddress = stalled.address();
		assert.ok(stalledAddress && typeof stalledAddress !== 'string');
		try {
			const timeout = await new ProxyApiHandler({
				url: `http://127.0.0.1:${stalledAddress.port}`,
				credential: 'service',
				requestTimeout: 15,
			})
				.request('GET', '/gateway/bot')
				.catch(value => value);
			assert.instanceOf(timeout, ProxyError);
			assert.equal(timeout.outcome, 'unknown');
			assert.match(timeout.message, /timed out/i);
		} finally {
			stalled.closeAllConnections();
			await new Promise<void>(resolve => stalled.close(() => resolve()));
		}
	});
});
