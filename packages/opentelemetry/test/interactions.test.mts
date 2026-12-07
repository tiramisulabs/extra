import { SpanStatusCode } from '@opentelemetry/api';
import type { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { assert, describe, expect, test } from 'vitest';
import { createInteractionContextScope } from '../src/context-scope';
import { registerInteractionInstrumentation } from '../src/instrument/interactions';
import { opentelemetry } from '../src/plugin';
import { getTracer } from '../src/trace-api';
import { installTestTracer } from './helpers/otel-test-provider.mts';

function withProvider(run: (exporter: InMemorySpanExporter) => Promise<void> | void) {
	const { exporter, shutdown } = installTestTracer();
	return Promise.resolve(run(exporter)).finally(() => shutdown());
}

type ScopeDeps = Parameters<typeof createInteractionContextScope>[0];

function testScope(deps: ScopeDeps) {
	return createInteractionContextScope(deps) as unknown as <T>(context: object, run: () => T) => T;
}

describe('interaction context scope and lifecycle', () => {
	test('traces commands, components, modals, sync throws, and async rejections', async () => {
		await withProvider(async exporter => {
			const scope = testScope({ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: () => undefined });
			assert.equal(
				scope({ fullCommandName: 'ping' }, () => 'ok'),
				'ok',
			);
			scope(
				{ customId: 'btn-1', command: { customId: 'btn-1' }, isComponent: () => true, isModal: () => false },
				() => undefined,
			);
			scope(
				{ customId: 'modal-1', command: { customId: 'modal-1' }, isModal: () => true, isComponent: () => false },
				() => undefined,
			);
			assert.throws(
				() =>
					scope({ fullCommandName: 'fail' }, () => {
						throw new Error('boom');
					}),
				/boom/,
			);
			await expect(
				scope({ fullCommandName: 'async-fail' }, async () => {
					throw new Error('async boom');
				}),
			).rejects.toThrow(/async boom/);

			const spans = exporter.getFinishedSpans();
			assert.deepEqual(
				spans.map(s => [s.name, s.status.code]),
				[
					['command ping', SpanStatusCode.UNSET],
					['component btn-1', SpanStatusCode.UNSET],
					['modal modal-1', SpanStatusCode.UNSET],
					['command fail', SpanStatusCode.ERROR],
					['command async-fail', SpanStatusCode.ERROR],
				],
			);
			assert.ok(spans[3].events.some(e => e.name === 'exception'));
		});
	});

	test('filtering, fail-open filter errors, metrics without tracing, metric error isolation, and cardinality bounds', async () => {
		await withProvider(async exporter => {
			const recorded: Record<string, unknown>[] = [];
			const metrics = () => ({
				recordInteraction(_duration: number, attributes: Record<string, unknown>) {
					recorded.push(attributes);
				},
				recordEvent() {},
				recordRest() {},
				recordCache() {},
			});

			// checkIfShouldTrace false -> zero spans
			const filtered = testScope({ traceEnabled: true, checkIfShouldTrace: () => false, getMetrics: () => undefined });
			assert.equal(
				filtered({ fullCommandName: 'ping' }, () => 'ok'),
				'ok',
			);
			assert.equal(exporter.getFinishedSpans().length, 0);

			// traceEnabled: false -> records metrics with zero spans
			const metricsOnly = testScope({ traceEnabled: false, checkIfShouldTrace: () => true, getMetrics: metrics });
			assert.equal(
				metricsOnly({ fullCommandName: 'ping' }, () => 'ok'),
				'ok',
			);
			assert.equal(recorded[0]['seyfert.command'], 'ping');
			assert.equal(exporter.getFinishedSpans().length, 0);

			// throwing filter fails open; throwing metrics never breaks user return
			const failOpen = testScope({
				traceEnabled: true,
				checkIfShouldTrace: () => {
					throw new Error('filter boom');
				},
				getMetrics: () => ({
					recordInteraction() {
						throw new Error('metrics boom');
					},
					recordEvent() {},
					recordRest() {},
					recordCache() {},
				}),
			});
			assert.equal(
				failOpen({ fullCommandName: 'resilient' }, () => 'still-ok'),
				'still-ok',
			);
			assert.equal(exporter.getFinishedSpans()[0].name, 'command resilient');

			// metrics exclude high-cardinality IDs while spans keep diagnostics
			exporter.reset();
			recorded.length = 0;
			const both = testScope({ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: metrics });
			both(
				{
					customId: 'user-specific:123',
					isComponent: () => true,
					guildId: 'guild-1',
					channelId: 'channel-1',
					author: { id: 'user-1' },
					interaction: { id: 'interaction-1' },
					shardId: 2,
				},
				() => undefined,
			);
			assert.deepEqual(recorded, [
				{ 'seyfert.interaction.kind': 'component', 'seyfert.shard_id': 2, 'seyfert.error': false },
			]);
			assert.equal(exporter.getFinishedSpans()[0].attributes['seyfert.custom_id'], 'user-specific:123');
			assert.equal(exporter.getFinishedSpans()[0].attributes['seyfert.user_id'], 'user-1');
		});
	});

	test('collector clicks, errors, timeouts, and manual stops link to the parent command trace', async () => {
		await withProvider(async exporter => {
			type StopOptions = { timeout?: number; onStop?: (reason: string, restart: () => void) => unknown };
			const values = new Map<string, { callback?: (interaction: object) => unknown }>();
			const components = {
				values,
				modals: new Map<string, (interaction: object) => unknown>(),
				createComponentCollector(messageId: string, _channelId?: string, _guildId?: string, options: StopOptions = {}) {
					const row: { callback?: (interaction: object) => unknown } = {};
					values.set(messageId, row);
					return {
						run(_customId: string, callback: (interaction: object) => unknown) {
							row.callback = callback;
						},
						stop(reason: string) {
							return options.onStop?.(reason, () => undefined);
						},
					};
				},
				async onComponent(messageId: string, interaction: object) {
					try {
						return await values.get(messageId)?.callback?.(interaction);
					} catch {
						return undefined;
					}
				},
				onModalSubmit() {},
			};

			const plugin = opentelemetry({
				traces: { interactions: true, events: false, rest: false, cache: false },
				metrics: { interactions: false, events: false, rest: false, cache: false },
			});
			const scope = plugin.options?.({} as never)?.contextScopes?.[0] as unknown as (
				ctx: object,
				run: () => unknown,
			) => unknown;
			await plugin.setup?.({ components } as never, {} as never);

			let timeoutCollector: { stop(reason: string): unknown } | undefined;
			let stoppedCollector: { stop(reason: string): unknown } | undefined;
			scope({ fullCommandName: 'setup' }, () => {
				getTracer().startActiveSpan('Run', runSpan => {
					components.createComponentCollector('m-ok').run('continue', () => {
						getTracer().startSpan('collector work').end();
					});
					components.createComponentCollector('m-err').run('fail', () => {
						throw new Error('collector failed');
					});
					timeoutCollector = components.createComponentCollector('timeout', undefined, undefined, { timeout: 60_000 });
					stoppedCollector = components.createComponentCollector('stopped');
					runSpan.end();
				});
			});
			await components.onComponent('m-ok', { type: 3, customId: 'continue', id: 'i-2', user: { id: 'u-1' } });
			await components.onComponent('m-err', { type: 3, customId: 'fail', id: 'i-3', user: { id: 'u-1' } });
			timeoutCollector?.stop('timeout');
			stoppedCollector?.stop('cancelled');
			await plugin.teardown?.({} as never);

			const spans = exporter.getFinishedSpans();
			const command = spans.find(s => s.name === 'command setup')!;
			const run = spans.find(s => s.name === 'Run')!;
			const click = spans.find(s => s.name === 'component collector continue')!;
			const work = spans.find(s => s.name === 'collector work')!;
			const failed = spans.find(s => s.name === 'component collector fail')!;
			const timeout = spans.find(s => s.name === 'component collector timeout')!;
			const stopped = spans.find(s => s.name === 'component collector stopped')!;

			assert.equal(click.spanContext().traceId, command.spanContext().traceId);
			assert.equal(click.parentSpanContext?.spanId, run.spanContext().spanId);
			assert.equal(click.attributes['seyfert.flow_id'], command.attributes['seyfert.flow_id']);
			assert.equal(click.attributes['seyfert.collector.result'], 'completed');
			assert.ok(click.events.some(e => e.name === 'seyfert.button.clicked'));
			assert.equal(work.parentSpanContext?.spanId, click.spanContext().spanId);
			assert.equal(failed.attributes['seyfert.collector.result'], 'error');
			assert.equal(failed.status.code, SpanStatusCode.ERROR);
			assert.equal(timeout.attributes['seyfert.collector.result'], 'timeout');
			assert.equal(timeout.attributes['seyfert.collector.timeout_ms'], 60_000);
			assert.equal(stopped.attributes['seyfert.collector.result'], 'stopped');
			assert.equal(stopped.attributes['seyfert.collector.stop_reason'], 'cancelled');
		});
	});

	test('modal submits and nested collectors continue the trace that opened the modal', async () => {
		await withProvider(async exporter => {
			let restObserver: { onSuccess?: (payload: object) => unknown } | undefined;
			const values = new Map<string, { callback?: (interaction: object) => unknown }>();
			const components = {
				values,
				modals: new Map<string, (interaction: object) => unknown>(),
				createComponentCollector(messageId: string) {
					const row: { callback?: (interaction: object) => unknown } = {};
					values.set(messageId, row);
					return {
						run: (_id: string, cb: (i: object) => unknown) => {
							row.callback = cb;
						},
					};
				},
				onComponent: (messageId: string, interaction: object) => values.get(messageId)?.callback?.(interaction),
				onModalSubmit(interaction: object) {
					const userId = (interaction as { user: { id: string } }).user.id;
					const cb = this.modals.get(userId);
					this.modals.delete(userId);
					return cb?.(interaction);
				},
			};
			const plugin = opentelemetry({
				traces: { interactions: true, events: false, rest: false, cache: false },
				metrics: { interactions: false, events: false, rest: false, cache: false },
			});
			const scope = plugin.options?.({} as never)?.contextScopes?.[0] as unknown as (
				ctx: object,
				run: () => unknown,
			) => unknown;
			await plugin.setup?.(
				{ components } as never,
				{
					rest: {
						observe(observer: { onSuccess?: (payload: object) => unknown }) {
							restObserver = observer;
							return () => {
								restObserver = undefined;
							};
						},
					},
				} as never,
			);

			scope({ fullCommandName: 'setup' }, () => {
				getTracer().startActiveSpan('Run', runSpan => {
					components.modals.set('user-1', () => {
						getTracer().startSpan('submit work').end();
						components.createComponentCollector('message-2').run('continue', () => {
							getTracer().startSpan('button work').end();
						});
						restObserver?.onSuccess?.({
							method: 'POST',
							url: '/interactions/2/token/callback',
							request: {
								body: {
									type: 4,
									data: { components: [{ type: 1, components: [{ type: 2, custom_id: 'continue' }] }] },
								},
							},
							response: { status: 204 },
						});
					});
					restObserver?.onSuccess?.({
						method: 'POST',
						url: '/interactions/1/token/callback',
						request: { body: { type: 9, data: { custom_id: 'setup-modal', title: 'Setup', components: [] } } },
						response: { status: 204 },
					});
					runSpan.end();
				});
			});
			await components.onModalSubmit({ type: 5, customId: 'setup-modal', id: 'i-2', user: { id: 'user-1' } });
			await components.onComponent('message-2', { type: 3, customId: 'continue', id: 'i-3', user: { id: 'user-1' } });
			await plugin.teardown?.({} as never);

			const spans = exporter.getFinishedSpans();
			const command = spans.find(s => s.name === 'command setup')!;
			const run = spans.find(s => s.name === 'Run')!;
			const submit = spans.find(s => s.name === 'modal collector setup-modal')!;
			const work = spans.find(s => s.name === 'submit work')!;
			const click = spans.find(s => s.name === 'component collector continue')!;
			const buttonWork = spans.find(s => s.name === 'button work')!;
			assert.ok(run.events.some(e => e.name === 'seyfert.modal.opened'));
			assert.ok(submit.events.some(e => e.name === 'seyfert.modal.submitted'));
			assert.ok(submit.events.some(e => e.name === 'seyfert.button.presented'));
			assert.equal(submit.attributes['seyfert.interaction.response_type'], 'reply');
			assert.equal(typeof submit.attributes['seyfert.interaction.ack_latency_ms'], 'number');
			assert.ok(submit.events.some(e => e.name === 'seyfert.interaction.acknowledged'));
			assert.equal(submit.spanContext().traceId, command.spanContext().traceId);
			assert.equal(submit.parentSpanContext?.spanId, run.spanContext().spanId);
			assert.equal(work.parentSpanContext?.spanId, submit.spanContext().spanId);
			assert.equal(click.parentSpanContext?.spanId, submit.spanContext().spanId);
			assert.equal(buttonWork.parentSpanContext?.spanId, click.spanContext().spanId);
		});
	});

	test('installs defaults, nests Options/Middlewares/Run + subcommands + middleware spans, and closes early exits', async () => {
		await withProvider(async exporter => {
			const hooks: Record<string, (...args: never[]) => unknown> = {};
			const installed: Record<string, Record<string, unknown>> = {};
			const targets: string[] = [];
			let transformer: ((instance: object, metadata: { kind: string }) => void) | undefined;
			const plugin = opentelemetry({
				traces: { interactions: true, events: false, rest: false, cache: false },
				metrics: { interactions: false, events: false, rest: false, cache: false },
			});
			plugin.register?.({
				commands: {
					defaults(h: object) {
						targets.push('commands');
						installed.commands = h as Record<string, unknown>;
						Object.assign(hooks, h);
					},
				},
				components: {
					defaults(h: object) {
						targets.push('components');
						installed.components = h as Record<string, unknown>;
					},
				},
				modals: {
					defaults(h: object) {
						targets.push('modals');
						installed.modals = h as Record<string, unknown>;
					},
				},
				handlers: {
					transform(fn: (instance: object, metadata: { kind: string }) => void) {
						transformer = fn;
					},
				},
			} as never);
			assert.deepEqual(targets, ['commands', 'components', 'modals']);
			const sharedHookKeys = [
				'onBeforeMiddlewares',
				'onAfterRun',
				'onRunError',
				'onMiddlewaresError',
				'onInternalError',
			];
			for (const key of ['onBeforeOptions', 'onOptionsError', ...sharedHookKeys]) {
				assert.equal(typeof installed.commands[key], 'function', `commands defaults missing ${key}`);
			}
			for (const target of ['components', 'modals']) {
				for (const key of sharedHookKeys) {
					assert.equal(typeof installed[target][key], 'function', `${target} defaults missing ${key}`);
				}
			}

			const client = {
				middlewares: {
					usage: async (middle: { context: object; next: () => void }) => {
						getTracer().startSpan('middleware dependency').end();
						middle.next();
					},
				},
			};
			await plugin.setup?.(client as never, {} as never);

			const subcommand = {
				run(ctx: object) {
					getTracer().startSpan('run dependency').end();
					return `ran:${(ctx as { fullCommandName?: string }).fullCommandName}`;
				},
			};
			transformer?.({ options: [subcommand] }, { kind: 'command' });

			const scope = testScope({ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: () => undefined });
			const ctx = { fullCommandName: 'referral stats' };
			const out = scope(ctx, () => {
				hooks.onBeforeOptions?.(ctx as never);
				hooks.onBeforeMiddlewares?.(ctx as never);
				const res = subcommand.run(ctx);
				hooks.onAfterRun?.(ctx as never, undefined as never);
				return res;
			});
			assert.equal(out, 'ran:referral stats');

			const mwCtx = { fullCommandName: 'mw-check' };
			await scope(mwCtx, async () => {
				hooks.onBeforeMiddlewares?.(mwCtx as never);
				await client.middlewares.usage({ context: mwCtx, next() {} });
				hooks.onAfterRun?.(mwCtx as never, undefined as never);
			});

			// Early middleware exit closes its child cleanly
			const earlyCtx = { fullCommandName: 'early-exit' };
			assert.equal(
				scope(earlyCtx, () => {
					hooks.onBeforeMiddlewares?.(earlyCtx as never);
					return 'passed';
				}),
				'passed',
			);
			await plugin.teardown?.({} as never);

			const spans = exporter.getFinishedSpans();
			const root = spans.find(s => s.name === 'command referral stats')!;
			const mwRoot = spans.find(s => s.name === 'command mw-check')!;
			const phase = spans.find(
				s => s.name === 'Middlewares' && s.parentSpanContext?.spanId === mwRoot.spanContext().spanId,
			)!;
			const mw = spans.find(s => s.name === 'middleware usage')!;
			const mwDep = spans.find(s => s.name === 'middleware dependency')!;
			const run = spans.find(s => s.name === 'Run')!;
			const runDep = spans.find(s => s.name === 'run dependency')!;
			assert.equal(spans.find(s => s.name === 'Options')?.parentSpanContext?.spanId, root.spanContext().spanId);
			assert.equal(mw.parentSpanContext?.spanId, phase.spanContext().spanId);
			assert.equal(mwDep.parentSpanContext?.spanId, mw.spanContext().spanId);
			assert.equal(run.parentSpanContext?.spanId, root.spanContext().spanId);
			assert.equal(runDep.parentSpanContext?.spanId, run.spanContext().spanId);
			const earlyRoot = spans.find(s => s.name === 'command early-exit')!;
			assert.ok(earlyRoot);
			assert.ok(
				spans.some(s => s.name === 'Middlewares' && s.parentSpanContext?.spanId === earlyRoot.spanContext().spanId),
				'root scope must end the Middlewares child left open by an early exit',
			);
		});
	});

	test('records failure phases on spans and metrics across middleware, options, run, and filtered interactions without throwing', async () => {
		await withProvider(async exporter => {
			const hooks: Record<string, (...args: never[]) => unknown> = {};
			registerInteractionInstrumentation(
				{
					commands: {
						defaults(h: object) {
							Object.assign(hooks, h);
						},
					},
					components: { defaults() {} },
					modals: { defaults() {} },
				},
				{ checkIfShouldTrace: () => true },
			);
			const recorded: Record<string, unknown>[] = [];
			const metrics = () => ({
				recordInteraction(_d: number, attributes: Record<string, unknown>) {
					recorded.push(attributes);
				},
				recordEvent() {},
				recordRest() {},
				recordCache() {},
			});
			const scope = testScope({ traceEnabled: true, checkIfShouldTrace: () => true, getMetrics: metrics });

			const ctx1 = { fullCommandName: 'mw-denied' };
			scope(ctx1, () => {
				hooks.onBeforeMiddlewares?.(ctx1 as never);
				hooks.onMiddlewaresError?.(
					ctx1 as never,
					'denied' as never,
					{ middleware: 'cooldown', scope: 'global' } as never,
				);
			});
			const ctx2 = { fullCommandName: 'mw-no-meta' };
			scope(ctx2, () => {
				hooks.onBeforeMiddlewares?.(ctx2 as never);
				hooks.onMiddlewaresError?.(ctx2 as never, 'denied' as never, undefined as never);
			});
			const ctx3 = { fullCommandName: 'opt-err' };
			scope(ctx3, () => {
				hooks.onBeforeOptions?.(ctx3 as never);
				hooks.onOptionsError?.(ctx3 as never);
			});
			const ctx4 = { fullCommandName: 'run-err' };
			scope(ctx4, () => {
				hooks.onRunError?.(ctx4 as never, new TypeError('boom') as never);
			});

			const filteredScope = testScope({ traceEnabled: true, checkIfShouldTrace: () => false, getMetrics: metrics });
			const ctx5 = { fullCommandName: 'filtered-denied' };
			filteredScope(ctx5, () => {
				hooks.onMiddlewaresError?.(
					ctx5 as never,
					'denied' as never,
					{ middleware: 'cooldown', scope: 'global' } as never,
				);
			});

			const spans = exporter.getFinishedSpans();
			const mwSpan = spans.find(s => s.name === 'command mw-denied')!;
			assert.equal(mwSpan.attributes['seyfert.failure.phase'], 'middlewares');
			assert.equal(mwSpan.attributes['seyfert.middleware.name'], 'cooldown');
			assert.equal(mwSpan.attributes['seyfert.middleware.scope'], 'global');
			assert.equal(spans.find(s => s.name === 'command mw-no-meta')?.attributes['seyfert.middleware.name'], undefined);
			assert.equal(spans.find(s => s.name === 'command opt-err')?.status.code, SpanStatusCode.ERROR);
			assert.equal(spans.find(s => s.name === 'Options')?.status.code, SpanStatusCode.ERROR);
			assert.equal(spans.find(s => s.name === 'command run-err')?.attributes['error.type'], 'TypeError');
			assert.equal(
				spans.some(s => s.name === 'command filtered-denied'),
				false,
			);
			assert.equal(recorded[0]['seyfert.failure.phase'], 'middlewares');
			assert.equal(recorded[0]['seyfert.middleware.name'], undefined);
			assert.equal(recorded[4]['seyfert.failure.phase'], 'middlewares');

			// Throwing filter never causes hooks to throw
			const badHooks: Record<string, (...args: never[]) => unknown> = {};
			registerInteractionInstrumentation(
				{
					commands: {
						defaults(h: object) {
							Object.assign(badHooks, h);
						},
					},
					components: { defaults() {} },
					modals: { defaults() {} },
				},
				{
					checkIfShouldTrace: () => {
						throw new Error('filter boom');
					},
				},
			);
			badHooks.onBeforeMiddlewares?.({ fullCommandName: 'x' } as never);
			badHooks.onAfterRun?.({ fullCommandName: 'x' } as never, undefined as never);
		});
	});
});
