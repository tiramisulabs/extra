import { randomUUID } from 'node:crypto';
import {
	context as otelContext,
	ROOT_CONTEXT,
	type Span,
	type SpanContext,
	SpanKind,
	SpanStatusCode,
	trace,
} from '@opentelemetry/api';
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions';
import type { ContextScope } from 'seyfert';
import {
	collectorSpanName,
	extractInteractionAttributes,
	type InteractionKind,
	interactionSpanName,
} from './attributes';
import {
	FlowSpan,
	type InteractionFlowCarrier,
	type InteractionFlowControl,
	type PendingModalWait,
	unwrapFlowSpan,
	type WaitForResumeOptions,
	withInteractionFlow,
} from './flow';
import type { InstrumentDeps } from './instrument/deps';
import { finishInteractionLifecycle, type InteractionFailure, takeInteractionFailure } from './instrument/interactions';
import { durationSecondsSince } from './metrics';
import type { TraceSource } from './options';
import { getTracer } from './trace-api';

type ContextMarkers = {
	isModal?: () => boolean;
	isComponent?: () => boolean;
	isChat?: () => boolean;
	isMenu?: () => boolean;
	isEntryPoint?: () => boolean;
	customId?: unknown;
	command?: unknown;
	fullCommandName?: unknown;
	commandName?: unknown;
	interaction?: unknown;
	values?: unknown;
};

type ModalCapable = {
	modal?: (body: unknown, options?: unknown) => unknown;
};

function callMarker(context: ContextMarkers, name: keyof ContextMarkers): boolean {
	const fn = context[name];
	if (typeof fn !== 'function') return false;
	try {
		return Boolean((fn as () => boolean).call(context));
	} catch {
		return false;
	}
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
	return typeof (value as { then?: unknown }).then === 'function';
}

function recordOf(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function resolveModalTarget(context: unknown): ModalCapable | undefined {
	if (context === null || typeof context !== 'object') return undefined;
	const candidate = (context as { interaction?: unknown }).interaction;
	if (candidate !== null && typeof candidate === 'object' && typeof (candidate as ModalCapable).modal === 'function') {
		return candidate as ModalCapable;
	}
	if (typeof (context as ModalCapable).modal === 'function') {
		return context as ModalCapable;
	}
	return undefined;
}

/**
 * Wrap `interaction.modal(body, options)` for the active interaction scope so
 * `waitFor` modals resume a linked continuation span when submitted or timed out.
 */
function wrapScopedModal(context: unknown, control: InteractionFlowControl): () => void {
	const target = resolveModalTarget(context);
	const original = target?.modal;
	if (!target || typeof original !== 'function') return () => undefined;

	const hasOwn = Object.prototype.hasOwnProperty.call(target, 'modal');
	const wrapped = function otelWaitForModal(this: unknown, body: unknown, options?: unknown) {
		if (options === undefined) {
			return original.call(this, body, options);
		}
		const opts = recordOf(options);
		const timeoutMs = typeof opts.waitFor === 'number' && opts.waitFor > 0 ? opts.waitFor : undefined;
		const pending: PendingModalWait = { timeoutMs, suspended: false };
		control.pendingModalWait = pending;

		let result: unknown;
		try {
			result = original.call(this, body, options);
		} catch (error) {
			if (control.pendingModalWait === pending) control.pendingModalWait = undefined;
			throw error;
		}
		if (!isPromiseLike(result)) {
			if (control.pendingModalWait === pending) control.pendingModalWait = undefined;
			return result;
		}
		return Promise.resolve(result).then(
			submit => {
				if (control.pendingModalWait === pending) control.pendingModalWait = undefined;
				if (pending.suspended) {
					control.resume({
						kind: 'modal',
						interaction: submit,
						registeredAt: pending.registeredAt ?? performance.now(),
						timeoutMs,
					});
				}
				return submit;
			},
			error => {
				if (control.pendingModalWait === pending) control.pendingModalWait = undefined;
				throw error;
			},
		);
	};

	target.modal = wrapped;
	return () => {
		if (target.modal === wrapped) {
			if (hasOwn) target.modal = original;
			else delete target.modal;
		}
	};
}

/**
 * Prefer Seyfert BaseContext markers (`isModal` / `isComponent` / `isChat` / …),
 * then fall back to structural fields for plain test objects.
 */
function detectKind(context: unknown): InteractionKind {
	const source: ContextMarkers = context !== null && typeof context === 'object' ? (context as ContextMarkers) : {};

	if (callMarker(source, 'isModal')) return 'modal';
	if (callMarker(source, 'isComponent')) return 'component';
	if (callMarker(source, 'isChat')) return 'command';
	if (callMarker(source, 'isMenu')) return 'command';
	if (callMarker(source, 'isEntryPoint')) return 'command';

	if (source.customId !== undefined && source.customId !== null) {
		const interaction =
			source.interaction !== null && typeof source.interaction === 'object'
				? (source.interaction as Record<string, unknown>)
				: (source as Record<string, unknown>);
		// Discord interaction type 5 = ModalSubmit, 3 = MessageComponent
		if (interaction.type === 5) return 'modal';
		if (interaction.type === 3) return 'component';
		return 'component';
	}

	if (source.command !== undefined || source.fullCommandName !== undefined || source.commandName !== undefined) {
		return 'command';
	}

	return 'command';
}

/**
 * Root interaction span via Seyfert `contextScopes`.
 * Wraps the command/component/modal pipeline so nested REST/cache spans parent correctly.
 *
 * Fail-open: a throwing `checkIfShouldTrace` still traces. Finish/metrics errors never
 * escape into user code — only the user's own throw/reject is rethrown.
 */
export interface InteractionScopeOptions {
	kind?: InteractionKind;
	spanName?: string;
	parent?: InteractionFlowCarrier;
}

export interface InteractionContextScope extends ContextScope {
	<T>(context: unknown, run: () => T, options?: InteractionScopeOptions): T;
}

export function createInteractionContextScope(deps: InstrumentDeps): InteractionContextScope {
	return ((context: unknown, run: () => unknown, options?: InteractionScopeOptions) => {
		const kind = options?.kind ?? detectKind(context);
		const source: TraceSource = { kind, context };
		const name = options?.spanName ?? interactionSpanName(kind, context);
		const attributes = extractInteractionAttributes(kind, context);
		const flowId = options?.parent?.flowId ?? randomUUID();
		attributes['seyfert.flow_id'] = flowId;
		const start = performance.now();

		let phaseKind: InteractionKind = kind;
		let phaseStart = start;
		let phaseCommand = typeof attributes['seyfert.command'] === 'string' ? attributes['seyfert.command'] : undefined;
		let phaseShard = typeof attributes['seyfert.shard_id'] === 'number' ? attributes['seyfert.shard_id'] : undefined;
		let phaseIsCollectorWait = false;
		let phaseIsTimeout = false;
		let suspended = false;
		let lastEndedSpanContext: SpanContext | undefined = options?.parent?.spanContext;
		let activeSpanSlot: FlowSpan | undefined;
		let childSpanSlot: FlowSpan | undefined;

		const recordMetrics = (error?: unknown, failure?: InteractionFailure) => {
			try {
				deps.getMetrics()?.recordInteraction(durationSecondsSince(phaseStart), {
					'seyfert.interaction.kind': phaseKind,
					...(phaseCommand ? { 'seyfert.command': phaseCommand } : {}),
					...(phaseShard !== undefined ? { 'seyfert.shard_id': phaseShard } : {}),
					'seyfert.error': error !== undefined,
					// Phase only: bounded to four values. The middleware name stays span-only.
					...(failure ? { 'seyfert.failure.phase': failure.phase } : {}),
				});
			} catch {
				// metrics must not break handlers
			}
		};

		const annotateFailure = (span: Span, failure: InteractionFailure) => {
			try {
				span.setAttributes({
					'seyfert.failure.phase': failure.phase,
					...(failure.errorType ? { [ATTR_ERROR_TYPE]: failure.errorType } : {}),
					...(failure.middleware ? { 'seyfert.middleware.name': failure.middleware } : {}),
					...(failure.middlewareScope ? { 'seyfert.middleware.scope': failure.middlewareScope } : {}),
				});
			} catch {
				// never throw instrumentation errors into user code
			}
		};

		const execute = (finish: (error?: unknown) => void) => {
			try {
				const result = run();
				if (isPromiseLike(result)) {
					return Promise.resolve(result).then(
						value => {
							finish();
							return value;
						},
						error => {
							finish(error);
							throw error;
						},
					);
				}
				finish();
				return result;
			} catch (error) {
				finish(error);
				throw error;
			}
		};

		let shouldTrace = deps.traceEnabled;
		if (shouldTrace) {
			try {
				shouldTrace = deps.checkIfShouldTrace(source);
			} catch {
				// Fail open: prefer a span over silently dropping telemetry.
				shouldTrace = true;
			}
		}

		const carrier: InteractionFlowCarrier = {
			flowId,
			spanContext: options?.parent?.spanContext,
			interactionStartedAt: start,
		};

		const control: InteractionFlowControl = {
			bindChildSlot(slot: FlowSpan) {
				childSpanSlot = slot;
			},
			suspend() {
				if (suspended) return lastEndedSpanContext;
				const activeBeforeSuspend =
					unwrapFlowSpan(trace.getActiveSpan())?.spanContext() ?? activeSpanSlot?.spanContext();
				finishInteractionLifecycle(context);
				recordMetrics();
				if (activeSpanSlot) {
					const span = activeSpanSlot.current;
					if (phaseIsCollectorWait) {
						try {
							span.setAttribute('seyfert.collector.result', phaseIsTimeout ? 'timeout' : 'completed');
						} catch {
							// never throw instrumentation errors into user code
						}
					}
					try {
						span.end();
					} catch {
						// never throw instrumentation errors into user code
					}
				}
				lastEndedSpanContext = activeBeforeSuspend ?? lastEndedSpanContext;
				carrier.spanContext = lastEndedSpanContext;
				suspended = true;
				return lastEndedSpanContext;
			},
			resume(resumeOptions: WaitForResumeOptions) {
				if (!suspended) return;
				suspended = false;
				const now = performance.now();
				phaseKind = resumeOptions.kind;
				phaseStart = now;
				phaseCommand = undefined;
				phaseIsCollectorWait = true;
				phaseIsTimeout = resumeOptions.interaction === null || resumeOptions.interaction === undefined;
				carrier.interactionStartedAt = now;

				if (!activeSpanSlot) return;

				const waitDurationMs = now - resumeOptions.registeredAt;
				const baseAttrs: Record<string, string | number | boolean> = {
					'seyfert.flow_id': flowId,
					'seyfert.collector.type': resumeOptions.kind,
					'seyfert.collector.wait_duration_ms': waitDurationMs,
					...(resumeOptions.matcher ? { 'seyfert.collector.matcher': resumeOptions.matcher } : {}),
					...(resumeOptions.timeoutMs === undefined ? {} : { 'seyfert.collector.timeout_ms': resumeOptions.timeoutMs }),
				};

				const parentCtx = lastEndedSpanContext
					? trace.setSpanContext(ROOT_CONTEXT, lastEndedSpanContext)
					: ROOT_CONTEXT;

				let continuation: Span;
				if (phaseIsTimeout) {
					continuation = getTracer().startSpan(
						`${resumeOptions.kind} collector timeout`,
						{
							kind: SpanKind.CONSUMER,
							attributes: {
								...baseAttrs,
								'seyfert.collector.result': 'timeout',
							},
						},
						parentCtx,
					);
				} else {
					const interactionAttrs = extractInteractionAttributes(resumeOptions.kind, resumeOptions.interaction);
					phaseShard =
						typeof interactionAttrs['seyfert.shard_id'] === 'number'
							? interactionAttrs['seyfert.shard_id']
							: phaseShard;
					continuation = getTracer().startSpan(
						collectorSpanName(resumeOptions.kind, resumeOptions.interaction),
						{
							kind: SpanKind.CONSUMER,
							attributes: {
								...interactionAttrs,
								...baseAttrs,
							},
						},
						parentCtx,
					);
					const customId = recordOf(resumeOptions.interaction).customId;
					try {
						continuation.addEvent(
							resumeOptions.kind === 'component' ? 'seyfert.button.clicked' : 'seyfert.modal.submitted',
							{
								...(typeof customId === 'string' ? { 'seyfert.custom_id': customId } : {}),
							},
						);
					} catch {
						// never throw instrumentation errors into user code
					}
				}

				activeSpanSlot.current = continuation;
				if (childSpanSlot) childSpanSlot.current = continuation;
				carrier.spanContext = continuation.spanContext();
			},
		};
		carrier.control = control;

		const restoreModal = wrapScopedModal(context, control);

		if (!shouldTrace) {
			return withInteractionFlow(carrier, () =>
				execute(error => {
					restoreModal();
					if (suspended) return;
					recordMetrics(error, takeInteractionFailure(context));
				}),
			);
		}

		const tracer = getTracer();
		const parentContext = options?.parent?.spanContext
			? trace.setSpanContext(ROOT_CONTEXT, options.parent.spanContext)
			: ROOT_CONTEXT;

		const initialSpan = tracer.startSpan(name, { kind: SpanKind.CONSUMER, attributes }, parentContext);
		activeSpanSlot = new FlowSpan(initialSpan);
		carrier.spanContext = initialSpan.spanContext();

		const finish = (error?: unknown) => {
			restoreModal();
			if (suspended) return;
			const targetSpan = activeSpanSlot.current;
			finishInteractionLifecycle(context, error);
			const failure = takeInteractionFailure(context);
			if (failure) annotateFailure(targetSpan, failure);
			if (phaseIsCollectorWait) {
				try {
					const errored = error !== undefined || failure !== undefined;
					targetSpan.setAttribute(
						'seyfert.collector.result',
						errored ? 'error' : phaseIsTimeout ? 'timeout' : 'completed',
					);
				} catch {
					// never throw instrumentation errors into user code
				}
			}
			if (error !== undefined) {
				try {
					const err = error instanceof Error ? error : new Error(String(error));
					targetSpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
					targetSpan.recordException(err);
				} catch {
					// never throw instrumentation errors into user code
				}
			}
			recordMetrics(error, failure);
			try {
				targetSpan.end();
			} catch {
				// never throw instrumentation errors into user code
			}
		};

		return otelContext.with(trace.setSpan(parentContext, activeSpanSlot), () =>
			withInteractionFlow(carrier, () => execute(finish)),
		);
	}) as InteractionContextScope;
}
