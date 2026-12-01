import {
	type Attributes,
	type AttributeValue,
	context,
	createContextKey,
	type Exception,
	type Link,
	type Span,
	type SpanContext,
	type SpanStatus,
	type TimeInput,
} from '@opentelemetry/api';

/**
 * Mutable Span proxy held in OTel context so `waitFor` suspend/resume can swap
 * the active phase span while preserving AsyncLocalStorage propagation across `await`.
 */
export class FlowSpan implements Span {
	current: Span;

	constructor(initial: Span) {
		this.current = initial;
	}

	spanContext(): SpanContext {
		return this.current.spanContext();
	}

	setAttribute(key: string, value: AttributeValue): this {
		this.current.setAttribute(key, value);
		return this;
	}

	setAttributes(attributes: Attributes): this {
		this.current.setAttributes(attributes);
		return this;
	}

	addEvent(name: string, attributesOrStartTime?: Attributes | TimeInput, startTime?: TimeInput): this {
		this.current.addEvent(name, attributesOrStartTime, startTime);
		return this;
	}

	addLink(link: Link): this {
		this.current.addLink(link);
		return this;
	}

	addLinks(links: Link[]): this {
		this.current.addLinks(links);
		return this;
	}

	setStatus(status: SpanStatus): this {
		this.current.setStatus(status);
		return this;
	}

	updateName(name: string): this {
		this.current.updateName(name);
		return this;
	}

	end(endTime?: TimeInput): void {
		this.current.end(endTime);
	}

	isRecording(): boolean {
		return this.current.isRecording();
	}

	recordException(exception: Exception, time?: TimeInput): void {
		this.current.recordException(exception, time);
	}
}

export function unwrapFlowSpan(span: Span | undefined): Span | undefined {
	let current = span;
	while (current instanceof FlowSpan) {
		current = current.current;
	}
	return current;
}

export interface WaitForResumeOptions {
	kind: 'component' | 'modal';
	interaction: unknown;
	registeredAt: number;
	timeoutMs?: number;
	matcher?: string;
}

export interface PendingModalWait {
	timeoutMs?: number;
	registeredAt?: number;
	suspended: boolean;
}

export interface InteractionFlowControl {
	suspend(): SpanContext | undefined;
	resume(options: WaitForResumeOptions): void;
	bindChildSlot(slot: FlowSpan): void;
	pendingModalWait?: PendingModalWait;
}

export interface InteractionFlowCarrier {
	flowId: string;
	spanContext?: SpanContext;
	interactionStartedAt?: number;
	control?: InteractionFlowControl;
}

const FLOW_CARRIER = createContextKey('@slipher/opentelemetry interaction flow');

export function currentInteractionFlow(): InteractionFlowCarrier | undefined {
	return context.active().getValue(FLOW_CARRIER) as InteractionFlowCarrier | undefined;
}

export function withInteractionFlow<T>(carrier: InteractionFlowCarrier, run: () => T): T {
	return context.with(context.active().setValue(FLOW_CARRIER, carrier), run);
}
