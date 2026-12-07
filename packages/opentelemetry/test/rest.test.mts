import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { SeyfertError } from 'seyfert';
import { assert, describe, test } from 'vitest';
import {
	instrumentRest,
	type RestObserver,
	type RestObserverFailPayload,
	type RestObserverRatelimitPayload,
	type RestObserverRequestPayload,
	type RestObserverSuccessPayload,
	sanitizeRestTarget,
} from '../src/instrument/rest';
import { record } from '../src/trace-api';
import { installTestTracer } from './helpers/otel-test-provider.mts';

function withProvider(run: (exporter: InMemorySpanExporter) => Promise<void> | void) {
	const { exporter, shutdown } = installTestTracer();
	return Promise.resolve(run(exporter)).finally(() => shutdown());
}

function fakeRestApi() {
	let observer: RestObserver | undefined;
	let disposed = false;
	const api = {
		rest: {
			observe(obs: RestObserver) {
				observer = obs;
				return () => {
					disposed = true;
					observer = undefined;
				};
			},
		},
	};
	return { api, getObserver: () => observer, isDisposed: () => disposed };
}

function requestPayload(
	partial: Partial<RestObserverRequestPayload> & Pick<RestObserverRequestPayload, 'method' | 'url'>,
): RestObserverRequestPayload {
	return {
		client: {},
		request: Object.freeze({ auth: true, token: 'super-secret-token', body: { content: 'hi' } }),
		...partial,
	};
}

function successPayload(
	partial: Partial<RestObserverSuccessPayload> & Pick<RestObserverSuccessPayload, 'method' | 'url' | 'response'>,
): RestObserverSuccessPayload {
	return { ...requestPayload(partial), response: partial.response };
}

function failPayload(
	partial: Partial<RestObserverFailPayload> & Pick<RestObserverFailPayload, 'method' | 'url' | 'error'>,
): RestObserverFailPayload {
	return { ...requestPayload(partial), error: partial.error, statusCode: partial.statusCode };
}

function ratelimitPayload(
	partial: Partial<RestObserverRatelimitPayload> & Pick<RestObserverRatelimitPayload, 'method' | 'url' | 'response'>,
): RestObserverRatelimitPayload {
	return { ...requestPayload(partial), response: partial.response };
}

const SENSITIVE_ATTR_KEYS = ['authorization', 'Authorization', 'token', 'auth', 'cookie', 'body', 'request'];

function assertNoSensitiveAttributes(attrs: Record<string, unknown>): void {
	for (const forbidden of SENSITIVE_ATTR_KEYS) {
		assert.ok(!Object.keys(attrs).includes(forbidden), `attributes must not include "${forbidden}"`);
	}
	for (const key of Object.keys(attrs)) {
		assert.ok(!/authori[sz]ation|token|cookie|password|secret/i.test(key), `sensitive key: ${key}`);
	}
	const serialized = JSON.stringify(attrs);
	for (const secret of ['super-secret-token', 'Bot.leaked', 'SUPER_SECRET_WEBHOOK_TOKEN']) {
		assert.ok(!serialized.includes(secret), `leaked secret "${secret}"`);
	}
}

describe('REST instrumentation', () => {
	test('sanitizeRestTarget redacts tokens, drops queries, and templates distinct and fallback route params', () => {
		assert.deepEqual(sanitizeRestTarget('/webhooks/123/SUPER_SECRET_WEBHOOK_TOKEN?wait=true'), {
			path: '/webhooks/123/REDACTED',
			template: '/webhooks/{webhook_id}/{token}',
		});
		assert.deepEqual(sanitizeRestTarget('/interactions/456/interaction-secret/callback'), {
			path: '/interactions/456/REDACTED/callback',
			template: '/interactions/{interaction_id}/{token}/callback',
		});
		assert.deepEqual(sanitizeRestTarget('/channels/123/messages/456'), {
			path: '/channels/123/messages/456',
			template: '/channels/{channel_id}/messages/{message_id}',
		});
		assert.equal(sanitizeRestTarget('/invites/user-controlled-code').template, '/invites/{code}');
		assert.equal(
			sanitizeRestTarget('/guilds/1297522927922712608/members/1418688009540206773').template,
			'/guilds/{guild_id}/members/{user_id}',
		);
		assert.equal(
			sanitizeRestTarget('/channels/1/messages/2/reactions/%F0%9F%91%8D/3').template,
			'/channels/{channel_id}/messages/{message_id}/reactions/{emoji}/{user_id}',
		);
		assert.equal(sanitizeRestTarget('/lobbies/123').template, '/lobbies/{id}');
	});

	test('emits HTTP CLIENT semantic conventions, canonicalizes methods, strips secrets, and respects configured domains', async () => {
		await withProvider(async exporter => {
			const { api, getObserver } = fakeRestApi();
			const cleanup = instrumentRest(
				{ client: undefined, api },
				{ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: () => undefined },
			);
			const observer = getObserver()!;

			await observer.onRequest!(
				requestPayload({
					method: 'PATCH',
					url: '/users/@me',
					request: Object.freeze({
						auth: true,
						token: 'Bot.leaked',
						authorization: 'Bearer leaked',
						Authorization: 'Bearer leaked',
					}),
				}),
			);
			await observer.onSuccess!(successPayload({ method: 'PATCH', url: '/users/@me', response: { status: 200 } }));

			await observer.onRequest!(requestPayload({ method: 'CUSTOM', url: '/gateway/bot' }));
			await observer.onSuccess!(successPayload({ method: 'CUSTOM', url: '/gateway/bot', response: { status: 200 } }));

			await observer.onRequest!(requestPayload({ method: 'get', url: '/gateway/bot' }));
			await observer.onSuccess!(successPayload({ method: 'get', url: '/gateway/bot', response: { status: 200 } }));
			cleanup();

			const [patchSpan, customSpan, lowerSpan] = exporter.getFinishedSpans();
			assert.equal(patchSpan.name, 'PATCH /users/@me');
			assert.equal(patchSpan.kind, SpanKind.CLIENT);
			assert.equal(patchSpan.attributes['server.address'], 'discord.com');
			assert.equal(patchSpan.attributes['server.port'], 443);
			assert.equal(patchSpan.attributes['url.full'], 'https://discord.com/api/v10/users/@me');
			assertNoSensitiveAttributes(patchSpan.attributes as Record<string, unknown>);
			assert.deepEqual(Object.keys(patchSpan.attributes).sort(), [
				'http.request.method',
				'http.response.status_code',
				'server.address',
				'server.port',
				'url.full',
				'url.path',
				'url.template',
			]);
			assert.equal(customSpan.name, 'HTTP /gateway/bot');
			assert.equal(customSpan.attributes['http.request.method'], '_OTHER');
			assert.equal(customSpan.attributes['http.request.method_original'], 'CUSTOM');
			assert.equal(lowerSpan.name, 'GET /gateway/bot');
			assert.equal(lowerSpan.attributes['http.request.method'], 'GET');
			assert.equal(lowerSpan.attributes['http.request.method_original'], 'get');

			// Configured custom domain & invalid domain
			exporter.reset();
			const custom = fakeRestApi();
			const c1 = instrumentRest(
				{
					client: { rest: { options: { domain: 'https://proxy.internal:8080', baseUrl: 'api/v10' } } },
					api: custom.api,
				},
				{ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: () => undefined },
			);
			await custom.getObserver()!.onRequest!(requestPayload({ method: 'GET', url: '/users/@me' }));
			await custom.getObserver()!.onSuccess!(
				successPayload({ method: 'GET', url: '/users/@me', response: { status: 200 } }),
			);
			c1();

			const badDomain = fakeRestApi();
			const c2 = instrumentRest(
				{ client: { rest: { options: { domain: 'not a url' } } }, api: badDomain.api },
				{ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: () => undefined },
			);
			await badDomain.getObserver()!.onRequest!(requestPayload({ method: 'GET', url: '/users/@me' }));
			await badDomain.getObserver()!.onSuccess!(
				successPayload({ method: 'GET', url: '/users/@me', response: { status: 200 } }),
			);
			c2();

			const [proxySpan, invalidDomainSpan] = exporter.getFinishedSpans();
			assert.equal(proxySpan.attributes['server.address'], 'proxy.internal');
			assert.equal(proxySpan.attributes['server.port'], 8080);
			assert.equal(proxySpan.attributes['url.full'], 'https://proxy.internal:8080/api/v10/users/@me');
			assert.equal(invalidDomainSpan.attributes['server.address'], undefined);
			assert.equal(invalidDomainSpan.attributes['url.full'], undefined);
		});
	});

	test('records network/Discord 4xx error details and ratelimit headers without leaking response secrets', async () => {
		await withProvider(async exporter => {
			const { api, getObserver } = fakeRestApi();
			const cleanup = instrumentRest(
				{ client: undefined, api },
				{ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: () => undefined },
			);
			const observer = getObserver()!;
			const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name] ?? null });

			await observer.onRequest!(requestPayload({ method: 'POST', url: '/channels/1/messages' }));
			await observer.onFail!(
				failPayload({ method: 'POST', url: '/channels/1/messages', error: new Error('network down') }),
			);

			await observer.onRequest!(requestPayload({ method: 'GET', url: '/users/0' }));
			await observer.onFail!(
				failPayload({
					method: 'GET',
					url: '/users/0',
					error: new SeyfertError('API_Not Found_10013', {
						metadata: { response: { code: 10013, message: 'Unknown User', token: 'SUPER_SECRET_WEBHOOK_TOKEN' } },
					}),
					statusCode: 404,
				}),
			);

			await observer.onRequest!(requestPayload({ method: 'GET', url: '/users/@me' }));
			await observer.onSuccess!(
				successPayload({
					method: 'GET',
					url: '/users/@me',
					response: { status: 200, headers: headers({ 'x-ratelimit-bucket': 'abcd1234' }) },
				}),
			);

			await observer.onRequest!(requestPayload({ method: 'POST', url: '/channels/1/messages' }));
			await observer.onRatelimit!(
				ratelimitPayload({
					method: 'POST',
					url: '/channels/1/messages',
					response: {
						status: 429,
						headers: headers({ 'x-ratelimit-bucket': 'efgh5678', 'x-ratelimit-scope': 'shared', 'retry-after': '1.5' }),
					},
				}),
			);
			await observer.onRequest!(requestPayload({ method: 'POST', url: '/channels/1/messages' }));
			await observer.onSuccess!(
				successPayload({ method: 'POST', url: '/channels/1/messages', response: { status: 200 } }),
			);
			cleanup();

			const [network, notFound, ok, limited, retried] = exporter.getFinishedSpans();
			assert.equal(network.name, 'POST /channels/{channel_id}/messages');
			assert.equal(network.kind, SpanKind.CLIENT);
			assert.equal(network.status.code, SpanStatusCode.ERROR);
			assert.equal(network.attributes['error.type'], 'Error');
			assert.equal(network.attributes['http.response.status_code'], undefined);
			assert.ok(network.events.some(e => e.name === 'exception'));
			assertNoSensitiveAttributes(network.attributes as Record<string, unknown>);

			const exception = notFound.events.find(event => event.name === 'exception');
			assert.equal(notFound.attributes['http.response.status_code'], 404);
			assert.equal(notFound.attributes['error.type'], '404');
			assert.equal(notFound.attributes['discord.error.code'], 10013);
			assert.equal(notFound.status.code, SpanStatusCode.ERROR);
			assert.equal(notFound.status.message, 'Unknown User');
			// The original error is recorded, so OTel reports Seyfert's structured code.
			// Discord's own message stays on the span status.
			assert.equal(exception?.attributes?.['exception.type'], 'API_Not Found_10013');
			assert.ok(exception?.attributes?.['exception.stacktrace']);
			assert.ok(!JSON.stringify(notFound.events).includes('SUPER_SECRET_WEBHOOK_TOKEN'));

			assert.equal(ok.attributes['discord.ratelimit.bucket'], 'abcd1234');
			assert.equal(ok.attributes['discord.ratelimit.scope'], undefined);
			assert.equal(limited.attributes['http.response.status_code'], 429);
			assert.equal(limited.attributes['seyfert.rest.ratelimited'], true);
			assert.equal(limited.status.code, SpanStatusCode.ERROR);
			assert.equal(limited.attributes['discord.ratelimit.scope'], 'shared');
			assert.deepEqual(limited.attributes['http.response.header.retry-after'], ['1.5']);
			assert.equal(retried.attributes['http.response.status_code'], 200);
		});
	});

	test('aggregates 50x retries into one span and correlates concurrent same-route requests via FIFO', async () => {
		await withProvider(async exporter => {
			const { api, getObserver } = fakeRestApi();
			const cleanup = instrumentRest(
				{ client: undefined, api },
				{ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: () => undefined },
			);
			const observer = getObserver()!;

			await observer.onRequest!(requestPayload({ method: 'GET', url: '/gateway/bot' }));
			await observer.onRequest!(
				requestPayload({ method: 'GET', url: '/gateway/bot', request: Object.freeze({ auth: true, _50xRetries: 1 }) }),
			);
			await observer.onSuccess!(successPayload({ method: 'GET', url: '/gateway/bot', response: { status: 200 } }));

			let firstParentId = '';
			let secondParentId = '';
			record('first parent', p => {
				firstParentId = p.spanContext().spanId;
				observer.onRequest!(requestPayload({ method: 'GET', url: '/channels/1' }));
			});
			record('second parent', p => {
				secondParentId = p.spanContext().spanId;
				observer.onRequest!(requestPayload({ method: 'GET', url: '/channels/1' }));
			});
			await observer.onSuccess!(successPayload({ method: 'GET', url: '/channels/1', response: { status: 200 } }));
			await observer.onFail!(
				failPayload({ method: 'GET', url: '/channels/1', error: new Error('boom'), statusCode: 500 }),
			);
			cleanup();

			const retrySpan = exporter.getFinishedSpans().find(s => s.name === 'GET /gateway/bot')!;
			assert.equal(retrySpan.attributes['http.request.resend_count'], 1);

			const fifoSpans = exporter.getFinishedSpans().filter(s => s.name === 'GET /channels/{channel_id}');
			assert.equal(fifoSpans.length, 2);
			assert.equal(fifoSpans[0].parentSpanContext?.spanId, firstParentId);
			assert.equal(fifoSpans[0].status.code, SpanStatusCode.UNSET);
			assert.equal(fifoSpans[1].parentSpanContext?.spanId, secondParentId);
			assert.equal(fifoSpans[1].status.code, SpanStatusCode.ERROR);
		});
	});

	test('redacts before filtering/metrics, supports metrics-only mode, missing observe, and cleanup disposal', async () => {
		await withProvider(async exporter => {
			const sources: unknown[] = [];
			const recorded: Record<string, unknown>[] = [];
			const metrics = () => ({
				recordInteraction() {},
				recordEvent() {},
				recordRest(_d: number, attributes: Record<string, unknown>) {
					recorded.push(attributes);
				},
				recordCache() {},
			});

			const { api, getObserver, isDisposed } = fakeRestApi();
			const cleanup = instrumentRest(
				{ client: undefined, api },
				{
					traceEnabled: true,
					checkIfShouldTrace: source => {
						sources.push(source);
						return source.kind === 'rest' && !source.path.includes('skip');
					},
					getMetrics: metrics,
				},
			);
			const url = '/webhooks/123/SUPER_SECRET_WEBHOOK_TOKEN?wait=true';
			await getObserver()!.onRequest!(requestPayload({ method: 'POST', url }));
			await getObserver()!.onSuccess!(successPayload({ method: 'POST', url, response: { status: 204 } }));
			await getObserver()!.onRequest!(requestPayload({ method: 'GET', url: '/skip' }));
			await getObserver()!.onSuccess!(successPayload({ method: 'GET', url: '/skip', response: { status: 200 } }));
			cleanup();

			assert.equal(isDisposed(), true);
			assert.deepEqual(sources[0], { kind: 'rest', method: 'POST', path: '/webhooks/123/REDACTED' });
			const [webhookSpan, ...otherSpans] = exporter.getFinishedSpans();
			assert.equal(otherSpans.length, 0);
			assert.equal(webhookSpan.attributes['url.path'], '/webhooks/123/REDACTED');
			assert.equal(webhookSpan.attributes['url.template'], '/webhooks/{webhook_id}/{token}');
			assertNoSensitiveAttributes(webhookSpan.attributes as Record<string, unknown>);
			assert.equal(recorded[0]['http.request.method'], 'POST');
			assert.equal(recorded[0]['url.template'], '/webhooks/{webhook_id}/{token}');
			assert.equal(recorded[0]['http.response.status_code'], 204);
			assert.equal(recorded[0]['seyfert.error'], false);
			assertNoSensitiveAttributes(recorded[0]);

			// Metrics without tracing + missing rest.observe no-op
			exporter.reset();
			recorded.length = 0;
			const mOnly = fakeRestApi();
			const c2 = instrumentRest(
				{ client: undefined, api: mOnly.api },
				{ traceEnabled: false, checkIfShouldTrace: () => true, getMetrics: metrics },
			);
			await mOnly.getObserver()!.onRequest!(requestPayload({ method: 'GET', url: '/gateway/bot' }));
			await mOnly.getObserver()!.onSuccess!(
				successPayload({ method: 'GET', url: '/gateway/bot', response: { status: 200 } }),
			);
			c2();
			assert.equal(recorded.length, 1);
			assert.equal(recorded[0]['http.request.method'], 'GET');
			assert.equal(recorded[0]['url.template'], '/gateway/bot');
			assert.equal(recorded[0]['http.response.status_code'], 200);
			assert.equal(recorded[0]['seyfert.error'], false);
			assert.equal(exporter.getFinishedSpans().length, 0);

			instrumentRest(
				{ client: undefined, api: {} },
				{ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: () => undefined },
			)();
		});
	});
});
