import { createPlugin } from 'seyfert';
import { SeyfertError } from 'seyfert/lib/common';
import { describe, expect, test } from 'vitest';
import { defineRoute, matchRoute } from '../../src';
import { createMockBot } from '../../src/bot/bot';
import { apiError, DiscordErrors, isDiscordError, MockApiHandler, redactRouteTokens } from '../../src/bot/rest';
import { Routes } from '../../src/bot/routes';
import { mockWorld } from '../../src/bot/world';
import { discordErrorDetail, expectDiscordError } from './_setup';

const englishLang = { greeting: 'Hello!' };

declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof englishLang;
	}
}

describe('MockApiHandler and route matching', () => {
	test('redacts credential-bearing route tokens and matches custom path-only route templates', () => {
		for (const [route, expected] of [
			[
				'/webhooks/application/SUPER-SECRET-TOKEN/messages/@original',
				'/webhooks/application/:token/messages/@original',
			],
			['/interactions/interaction/SUPER-SECRET-TOKEN/callback', '/interactions/interaction/:token/callback'],
			['/webhooks/standalone/SUPER-SECRET-TOKEN', '/webhooks/standalone/:token'],
		]) {
			const diagnostic = redactRouteTokens(route);
			expect(diagnostic).toBe(expected);
			expect(diagnostic).not.toContain('SUPER-SECRET-TOKEN');
		}

		const verdict = defineRoute<{ userId: string }, { ok: boolean }>()({
			method: 'POST',
			route: '/organizations/:orgId/verdict',
		});
		expect(matchRoute(verdict, { method: 'POST', route: '/organizations/42/verdict' })).toEqual({ orgId: '42' });
		expect(matchRoute(verdict, { method: 'GET', route: '/organizations/42/verdict' })).toBeUndefined();
		expect(matchRoute(verdict, { method: 'POST', route: '/organizations/42/invite' })).toBeUndefined();

		const ping = defineRoute<never, undefined>()({ method: 'GET', route: '/health' });
		expect(matchRoute(ping, { method: 'GET', route: '/health' })).toEqual({});

		// Templates are path-only: RouteParamNames and compileRoute disagree on an origin, so it must match nothing.
		const withOrigin = defineRoute<never, undefined>()({ method: 'GET', route: 'https://api.example.com/health' });
		expect(matchRoute(withOrigin, { method: 'GET', route: 'https://api.example.com/health' })).toBeUndefined();
		expect(matchRoute(withOrigin, { method: 'GET', route: '/health' })).toBeUndefined();
	});

	test('records requests, preserves array bodies, handles strict vs silent fallbacks, and enforces world lookups', async () => {
		const strict = new MockApiHandler();
		await expect(strict.request('POST', '/not-modeled-route', { body: { content: 'x' } })).rejects.toThrow(
			/no interceptor or world entity/,
		);
		const arrBody = [{ name: 'ping', description: 'Ping' }] as const;
		strict.intercept('PUT', '/applications/:applicationId/commands', action => action.body);
		expect(await strict.request('PUT', '/applications/123/commands', { body: arrBody })).toBe(arrBody);

		const silent = new MockApiHandler({ onUnhandledRest: 'silent' });
		const echo = await silent.request<{ id: string; content: string }>('POST', '/channels/123/messages', {
			body: { content: 'hello' },
			query: { wait: true },
			reason: 'cleanup',
		});
		expect(echo.content).toBe('hello');
		expect(silent.actions[0]).toMatchObject({ method: 'POST', query: { wait: true }, reason: 'cleanup' });
		expect((await silent.request<{ id: string }>('GET', '/webhooks/app/token/messages/@original')).id).toBeTypeOf(
			'string',
		);

		const world = mockWorld();
		const guild = world.registerGuild({ id: 'syn-guild' });
		const channel = world.registerChannel(guild.id, { id: 'syn-channel' });
		const bot = await createMockBot({ world });
		try {
			expect((await bot.rest.request<{ id: string }>('GET', `/channels/${channel.id}`)).id).toBe(channel.id);
			expect(bot.rest.actions.at(-1)?.synthetic).toBeFalsy();
			await expectDiscordError(bot.rest.request('GET', '/channels/does-not-exist'), DiscordErrors.UnknownChannel);
		} finally {
			await bot.close();
		}

		const synthetic = await createMockBot({ onUnhandledRest: 'silent' });
		try {
			expect((await synthetic.rest.request<{ id: string }>('GET', '/channels/does-not-exist')).id).toBe(
				'does-not-exist',
			);
			expect(synthetic.rest.actions.at(-1)?.synthetic).toBe(true);
		} finally {
			await synthetic.close();
		}
	});

	test('interceptors expose typed route params, support disposers, and clear on bot.reset()', async () => {
		const rest = new MockApiHandler({ onUnhandledRest: 'silent' });
		const off = rest.intercept(Routes.fetchGuild, (_action, params) => ({ id: params.guildId, name: 'Typed' }));
		expect(rest.routeUrl(Routes.fetchGuild, { guildId: '999' })).toBe('/guilds/999');
		expect(await rest.call(Routes.fetchGuild, { guildId: '999' })).toEqual({ id: '999', name: 'Typed' });
		expect(rest.matchRouteParams(Routes.fetchGuild, rest.actions[0]!)?.guildId).toBe('999');
		off();
		expect((await rest.request<{ name?: string }>('GET', '/guilds/999')).name).toBeUndefined();

		await using bot = await createMockBot();
		bot.rest.intercept(Routes.fetchGuild, () => ({ id: 'stub', name: 'User Stub' }));
		expect((await bot.rest.request<{ name: string }>('GET', '/guilds/42')).name).toBe('User Stub');
		await bot.reset();
		expect((await bot.rest.request<{ id: string; name: string }>('GET', '/guilds/42')).name).not.toBe('User Stub');
	});

	test('notifies plugin REST observers for success, failure, and 429 ratelimits (including apiError)', async () => {
		const seen: { phase: string; status?: number; body?: unknown }[] = [];
		const requests: { client: unknown; method: string; url: string; query: unknown }[] = [];
		const plugin = createPlugin({
			name: 'slipher-rest-observer',
			register(api) {
				api.rest.observe({
					onRequest: payload => {
						seen.push({ phase: 'request' });
						requests.push({
							client: payload.client,
							method: payload.method,
							url: payload.url,
							query: payload.request.query,
						});
					},
					onSuccess: p => seen.push({ phase: 'success', status: p.response.status }),
					async onRatelimit(p) {
						seen.push({ phase: 'ratelimit', status: p.response.status, body: await p.response.json() });
					},
					onFail: p => seen.push({ phase: 'fail', status: p.statusCode }),
				});
			},
		});
		const bot = await createMockBot({ plugins: [plugin], onUnhandledRest: 'silent' });
		try {
			await bot.rest.request('GET', '/guilds/observer', { query: { with_counts: true } });
			bot.rest.fail(Routes.fetchGuild, DiscordErrors.MissingAccess, { times: 1 });
			await expect(bot.rest.request('GET', '/guilds/blocked')).rejects.toBeInstanceOf(SeyfertError);
			bot.rest.intercept(Routes.createMessage, () => apiError({ ...DiscordErrors.RateLimited, retryAfter: 7 }));
			await expect(bot.rest.request('POST', '/channels/limited/messages')).rejects.toBeInstanceOf(SeyfertError);

			expect(seen).toEqual([
				{ phase: 'request' },
				{ phase: 'success', status: 200 },
				{ phase: 'request' },
				{ phase: 'fail', status: 403 },
				{ phase: 'request' },
				{
					phase: 'ratelimit',
					status: 429,
					body: { code: 0, message: 'You are being rate limited.', retry_after: 7 },
				},
				{ phase: 'fail', status: 429 },
			]);
			expect(requests[0]?.client).toBe(bot.client);
			expect(requests.map(({ method, url, query }) => ({ method, url, query }))).toEqual([
				{ method: 'GET', url: '/guilds/observer?with_counts=true', query: { with_counts: true } },
				{ method: 'GET', url: '/guilds/blocked', query: undefined },
				{ method: 'POST', url: '/channels/limited/messages', query: undefined },
			]);
		} finally {
			await bot.close();
		}
	});

	test('waitUntilAction handles matching, pending, void, errored, and timed-out requests', async () => {
		const rest = new MockApiHandler({ onUnhandledRest: 'silent' });
		const matched = rest.waitUntilAction(Routes.followup, 1000);
		await rest.request('POST', '/webhooks/app/token');
		await expect(matched).resolves.toMatchObject({ method: 'POST' });
		await expect(rest.waitUntilAction(action => action.route === '/never', 20)).rejects.toThrow(/timed out/i);

		let release!: (value: unknown) => void;
		rest.intercept('GET', '/slow', () => new Promise(resolve => (release = resolve)));
		const pendingReq = rest.request('GET', '/slow');
		const waitSlow = rest.waitUntilAction({ method: 'GET', route: '/slow' });
		release({ ok: true });
		await expect(waitSlow).resolves.toMatchObject({ response: { ok: true } });
		await expect(pendingReq).resolves.toEqual({ ok: true });

		rest.intercept('GET', '/void', () => undefined);
		const waitVoid = rest.waitUntilAction({ method: 'GET', route: '/void' });
		await expect(rest.request('GET', '/void')).resolves.toBeUndefined();
		await expect(waitVoid).resolves.toMatchObject({ settled: true, response: undefined });

		rest.intercept('GET', '/explode', () => {
			throw new Error('stub failed');
		});
		const waitErr = rest.waitUntilAction({ method: 'GET', route: '/explode' });
		await expect(rest.request('GET', '/explode')).rejects.toThrow('stub failed');
		await expect(waitErr).resolves.toMatchObject({ error: expect.any(Error) });
	});

	test('fail() builds Discord-faithful SeyfertErrors and supports times, when, retryAfter, and disposers', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'when-guild' });
		const keep = world.registerChannel(guild.id, { id: 'keep-chan' });
		const drop = world.registerChannel(guild.id, { id: 'drop-chan' });
		const bot = await createMockBot({ world });
		try {
			const off = bot.rest.fail(
				Routes.createMessage,
				{ ...DiscordErrors.RateLimited, retryAfter: 5 },
				{
					times: 1,
					when: (_action, params) => params.channelId === 'drop-chan',
				},
			);

			await bot.client.messages.write(keep.id, { content: 'yes' });
			expect(bot.world.query.channel({ id: keep.id })?.lastMessage?.content).toBe('yes');

			const firstDrop = await bot.client.messages.write(drop.id, { content: 'nope' }).then(
				() => undefined,
				(e: unknown) => e as SeyfertError,
			);
			expect(firstDrop).toBeInstanceOf(SeyfertError);
			expect(firstDrop?.code).toBe('API_Too Many Requests_0');
			expect((firstDrop?.metadata as { response?: { retry_after?: number } })?.response?.retry_after).toBe(5);

			// times: 1 exhausted — next call to drop-chan succeeds.
			await expect(bot.client.messages.write(drop.id, { content: 'retry ok' })).resolves.toBeDefined();
			off();

			// Disposer restores normal handling immediately.
			const offAccess = bot.rest.fail(Routes.fetchGuild, DiscordErrors.MissingAccess);
			await expect(bot.rest.request('GET', `/guilds/${guild.id}`)).rejects.toBeInstanceOf(SeyfertError);
			offAccess();
			await expect(bot.rest.request('GET', `/guilds/${guild.id}`)).resolves.toBeDefined();
		} finally {
			await bot.close();
		}
	});

	test('non-payload responder errors name the route, while 204 undefined stays legal', async () => {
		const bot = await createMockBot({});
		try {
			bot.rest.intercept(Routes.createMessage, () => 'not an object' as never);
			await expect(bot.client.messages.write('chan-1', { content: 'x' })).rejects.toThrow(
				/intercept\(POST \/channels\/chan-1\/messages\).*returned the string "not an object"[\s\S]*rest\.fail/,
			);

			bot.rest.intercept(Routes.deleteMessage, () => undefined);
			await expect(bot.client.messages.delete('m-1', 'chan-1')).resolves.toBeUndefined();
		} finally {
			await bot.close();
		}
	});

	test('world guards and rest.fail() share one SeyfertError model and isDiscordError predicate', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'narrow-guild' });
		const channel = world.registerChannel(guild.id);
		const bot = await createMockBot({ world });
		try {
			const guardError = await bot.client.messages.fetch('ghost', channel.id).then(
				() => undefined,
				(reason: unknown) => reason,
			);
			bot.rest.fail(Routes.fetchChannel, DiscordErrors.UnknownChannel);
			const failError = await bot.client.channels.fetch('ghost').then(
				() => undefined,
				(reason: unknown) => reason,
			);

			expect(guardError).toBeInstanceOf(SeyfertError);
			expect(guardError?.constructor).toBe(failError?.constructor);
			expect(isDiscordError(guardError, { status: 404, code: DiscordErrors.UnknownMessage.code })).toBe(true);
			expect(isDiscordError(failError, { status: 404, code: DiscordErrors.UnknownChannel.code })).toBe(true);
			expect(isDiscordError(guardError, { code: DiscordErrors.UnknownChannel.code })).toBe(false);
			expect(isDiscordError(guardError, { status: 403, code: DiscordErrors.UnknownMessage.code })).toBe(false);
			expect(isDiscordError(new Error('not a discord error'))).toBe(false);
			expect(discordErrorDetail(failError)).toBe('Unknown Channel');

			await expectDiscordError(
				bot.rest.request('POST', `/channels/${channel.id}/messages`, { body: { embeds: new Array(11).fill({}) } }),
				DiscordErrors.InvalidFormBody,
				/^Invalid Form Body: a message can have at most 10 embeds$/,
			);
		} finally {
			await bot.close();
		}
	});
});
