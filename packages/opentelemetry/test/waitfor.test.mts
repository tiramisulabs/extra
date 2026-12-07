import { SpanStatusCode } from '@opentelemetry/api';
import {
	AggregationTemporality,
	InMemoryMetricExporter,
	PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { createMockBot } from '@slipher/testing';
import {
	ActionRow,
	Button,
	ComponentCommand,
	type ComponentContext,
	Label,
	MessageFlags,
	Modal,
	TextInput,
	TextInputStyle,
} from 'seyfert';
import { ButtonStyle } from 'seyfert/lib/types';
import { assert, describe, test } from 'vitest';
import { getTracer, opentelemetry } from '../src';

const sampleModal = (customId = 'sample-modal') =>
	new Modal()
		.setCustomId(customId)
		.setTitle('Sample')
		.addComponents(
			new Label()
				.setLabel('Value')
				.setComponent(new TextInput().setCustomId('value').setStyle(TextInputStyle.Short).setRequired(true)),
		);

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const durationMs = (span: { duration: [number, number] }) => span.duration[0] * 1_000 + span.duration[1] / 1e6;

// "Excludes the wait" is asserted by ordering, not by a fixed millisecond cut-off that slow CI runners overshoot:
// a span that parks must already be finished when the triggering call returns, and a continuation's duration
// must fit in the `performance.now()` window of the call that resumed it (span durations use the same clock).
const finishedSpan = (exporter: InMemorySpanExporter, name: string) =>
	exporter.getFinishedSpans().some(span => span.name === name);

describe('waitFor span splitting', () => {
	test('splits modal waitFor into opener and linked continuation spans without including user wait time', async () => {
		const exporter = new InMemorySpanExporter();
		const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
		const metricReader = new PeriodicExportingMetricReader({
			exporter: metricExporter,
			exportIntervalMillis: 60_000,
		});
		const plugin = opentelemetry({
			autoDetectResources: false,
			spanProcessors: [new SimpleSpanProcessor(exporter)],
			metricReader,
			traces: { interactions: true, events: false, rest: false, cache: false },
			metrics: {
				interactions: true,
				events: false,
				rest: false,
				cache: false,
				gateway: false,
				memory: false,
				collectors: false,
			},
		});

		class OpenModalButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'open-modal';
			async run(ctx: ComponentContext<typeof this.componentType>) {
				const submit = await ctx.modal(sampleModal('sample-modal:42'), { waitFor: 5 * 60_000 });
				if (!submit) return;
				await submit.deferReply(MessageFlags.Ephemeral);
				getTracer().startSpan('post-modal work').end();
				await submit.editOrReply({ content: `got:${submit.getInputValue('value', true)}` });
			}
		}

		await using bot = await createMockBot({
			components: [OpenModalButton],
			plugins: [plugin],
		});

		await bot.clickButton('open-modal', { allowSyntheticSource: true });
		const clickEndedAt = performance.now();
		assert.ok(
			finishedSpan(exporter, 'component open-modal'),
			'opener span should end as soon as modal waitFor parks, before the user wait starts',
		);
		await sleep(50);
		assert.equal(
			finishedSpan(exporter, 'modal collector sample-modal'),
			false,
			'continuation span should not exist before user submits',
		);

		const submitStartedAt = performance.now();
		const result = await bot.submitModal('sample-modal:42', { value: 'hello' });
		assert.equal(result.content, 'got:hello');

		await metricReader.forceFlush();

		const spans = exporter.getFinishedSpans();
		const submitWindowMs = performance.now() - submitStartedAt;
		const opener = spans.find(span => span.name === 'component open-modal');
		const modalSpans = spans.filter(span => span.name === 'modal collector sample-modal');
		const work = spans.find(span => span.name === 'post-modal work');

		assert.ok(opener);
		assert.equal(modalSpans.length, 1, 'should emit exactly one modal continuation span, not a duplicate');
		const modalSpan = modalSpans[0];
		assert.ok(work);

		assert.ok(
			durationMs(modalSpan) <= submitWindowMs,
			`modal span should start at submit, after the wait: ${durationMs(modalSpan)}ms > ${submitWindowMs}ms submit window`,
		);
		assert.ok(
			Number(modalSpan.attributes['seyfert.collector.wait_duration_ms']) >= submitStartedAt - clickEndedAt,
			`wait_duration_ms should cover the wait between click and submit (${submitStartedAt - clickEndedAt}ms), got ${modalSpan.attributes['seyfert.collector.wait_duration_ms']}`,
		);

		assert.equal(modalSpan.spanContext().traceId, opener.spanContext().traceId);
		assert.equal(modalSpan.parentSpanContext?.spanId, opener.spanContext().spanId);
		assert.equal(modalSpan.attributes['seyfert.flow_id'], opener.attributes['seyfert.flow_id']);
		assert.equal(modalSpan.attributes['seyfert.collector.type'], 'modal');
		assert.equal(modalSpan.attributes['seyfert.collector.timeout_ms'], 5 * 60_000);
		assert.equal(modalSpan.attributes['seyfert.collector.result'], 'completed');
		assert.ok(modalSpan.events.some(event => event.name === 'seyfert.modal.submitted'));
		assert.equal(modalSpan.attributes['seyfert.interaction.response_type'], 'defer');
		assert.equal(work.parentSpanContext?.spanId, modalSpan.spanContext().spanId);
		assert.ok(opener.events.some(event => event.name === 'seyfert.modal.opened'));
		assert.ok(
			opener.events.some(
				event =>
					event.name === 'seyfert.collector.registered' && event.attributes?.['seyfert.collector.type'] === 'modal',
			),
		);

		const durationMetrics = metricExporter
			.getMetrics()
			.flatMap(rm => rm.scopeMetrics)
			.flatMap(sm => sm.metrics)
			.filter(m => m.descriptor.name === 'seyfert.interaction.duration');
		const kinds = durationMetrics.flatMap(m =>
			(m.dataPoints as Array<{ attributes: Record<string, unknown> }>).map(
				point => point.attributes['seyfert.interaction.kind'],
			),
		);
		assert.ok(kinds.includes('component'));
		assert.ok(kinds.includes('modal'));
	});

	test('records modal waitFor timeout in a linked timeout span', async () => {
		const exporter = new InMemorySpanExporter();
		const plugin = opentelemetry({
			autoDetectResources: false,
			spanProcessors: [new SimpleSpanProcessor(exporter)],
			traces: { interactions: true, events: false, rest: false, cache: false },
			metrics: {
				interactions: false,
				events: false,
				rest: false,
				cache: false,
				gateway: false,
				memory: false,
				collectors: false,
			},
		});

		class TimeoutModalButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'timeout-modal';
			async run(ctx: ComponentContext<typeof this.componentType>) {
				const submit = await ctx.modal(sampleModal('timeout-form'), { waitFor: 60_000 });
				if (!submit) {
					getTracer().startSpan('timeout cleanup').end();
					return;
				}
			}
		}

		await using bot = await createMockBot({
			components: [TimeoutModalButton],
			plugins: [plugin],
		});

		const raw = bot.actor({ session: false, allowSyntheticSource: true });
		await raw.clickButton('timeout-modal').timeoutModal();

		const spans = exporter.getFinishedSpans();
		const opener = spans.find(span => span.name === 'component timeout-modal');
		const timeoutSpan = spans.find(span => span.name === 'modal collector timeout');
		const cleanup = spans.find(span => span.name === 'timeout cleanup');

		assert.ok(opener);
		assert.ok(timeoutSpan);
		assert.ok(cleanup);
		assert.equal(timeoutSpan.spanContext().traceId, opener.spanContext().traceId);
		assert.equal(timeoutSpan.attributes['seyfert.flow_id'], opener.attributes['seyfert.flow_id']);
		assert.equal(timeoutSpan.attributes['seyfert.collector.type'], 'modal');
		assert.equal(timeoutSpan.attributes['seyfert.collector.result'], 'timeout');
		assert.equal(timeoutSpan.attributes['seyfert.collector.timeout_ms'], 60_000);
		assert.equal(cleanup.parentSpanContext?.spanId, timeoutSpan.spanContext().spanId);
	});

	test('splits chained modal waitFor -> collector.waitFor into three linked spans', async () => {
		const exporter = new InMemorySpanExporter();
		const plugin = opentelemetry({
			autoDetectResources: false,
			spanProcessors: [new SimpleSpanProcessor(exporter)],
			traces: { interactions: true, events: false, rest: false, cache: false },
			metrics: {
				interactions: false,
				events: false,
				rest: false,
				cache: false,
				gateway: false,
				memory: false,
				collectors: false,
			},
		});

		class ChainedButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'chained-flow';
			async run(ctx: ComponentContext<typeof this.componentType>) {
				const submit = await ctx.modal(sampleModal('remove-videos'), { waitFor: 10 * 60_000 });
				if (!submit) return;
				await submit.deferReply(MessageFlags.Ephemeral);
				getTracer().startSpan('match clips').end();
				const reply = await submit.editOrReply(
					{
						content: 'Confirm?',
						components: [
							new ActionRow<Button>().addComponents(
								new Button().setCustomId('remove-confirm:1').setLabel('Confirm').setStyle(ButtonStyle.Danger),
							),
						],
					},
					true,
				);
				const collector = reply.createComponentCollector();
				const confirm = await collector.waitFor('remove-confirm:1', 60_000);
				collector.stop();
				if (!confirm) return;
				await confirm.deferUpdate();
				getTracer().startSpan('delete clips').end();
				await confirm.editOrReply({ content: 'Removed', components: [] });
			}
		}

		await using bot = await createMockBot({
			components: [ChainedButton],
			plugins: [plugin],
		});

		await bot.clickButton('chained-flow', { allowSyntheticSource: true });
		await bot.submitModal('remove-videos', { value: 'https://example.com' });
		const submitEndedAt = performance.now();

		// While parked on collector.waitFor, the modal continuation span must ALREADY be ended.
		assert.ok(
			exporter.getFinishedSpans().some(span => span.name === 'modal collector remove-videos'),
			'modal phase should finish as soon as collector.waitFor parks',
		);

		await sleep(40);
		const confirmStartedAt = performance.now();
		await bot.clickButton('remove-confirm:1');

		const spans = exporter.getFinishedSpans();
		const confirmWindowMs = performance.now() - confirmStartedAt;
		const opener = spans.find(span => span.name === 'component chained-flow');
		const modalSpan = spans.find(span => span.name === 'modal collector remove-videos');
		const matchWork = spans.find(span => span.name === 'match clips');
		const confirmSpans = spans.filter(span => span.name === 'component collector remove-confirm');
		const deleteWork = spans.find(span => span.name === 'delete clips');

		assert.ok(opener);
		assert.ok(modalSpan);
		assert.ok(matchWork);
		assert.equal(confirmSpans.length, 1, 'should emit exactly one component continuation span');
		const confirmSpan = confirmSpans[0];
		assert.ok(deleteWork);

		assert.equal(modalSpan.spanContext().traceId, opener.spanContext().traceId);
		assert.equal(modalSpan.parentSpanContext?.spanId, opener.spanContext().spanId);
		assert.equal(modalSpan.attributes['seyfert.collector.result'], 'completed');
		assert.equal(matchWork.parentSpanContext?.spanId, modalSpan.spanContext().spanId);

		assert.equal(confirmSpan.spanContext().traceId, opener.spanContext().traceId);
		assert.equal(confirmSpan.parentSpanContext?.spanId, modalSpan.spanContext().spanId);
		assert.equal(confirmSpan.attributes['seyfert.flow_id'], opener.attributes['seyfert.flow_id']);
		assert.equal(confirmSpan.attributes['seyfert.collector.type'], 'component');
		assert.equal(confirmSpan.attributes['seyfert.collector.matcher'], 'remove-confirm:1');
		assert.equal(confirmSpan.attributes['seyfert.collector.result'], 'completed');
		assert.ok(
			Number(confirmSpan.attributes['seyfert.collector.wait_duration_ms']) >= confirmStartedAt - submitEndedAt,
			`wait_duration_ms should cover the wait between submit and confirm (${confirmStartedAt - submitEndedAt}ms), got ${confirmSpan.attributes['seyfert.collector.wait_duration_ms']}`,
		);
		assert.ok(
			durationMs(confirmSpan) <= confirmWindowMs,
			`confirm span should start at the click, after the wait: ${durationMs(confirmSpan)}ms > ${confirmWindowMs}ms click window`,
		);
		assert.ok(confirmSpan.events.some(event => event.name === 'seyfert.button.clicked'));
		assert.equal(confirmSpan.attributes['seyfert.interaction.response_type'], 'defer');
		assert.equal(deleteWork.parentSpanContext?.spanId, confirmSpan.spanContext().spanId);
	});

	test('records collector.waitFor timeout in a linked timeout span', async () => {
		const exporter = new InMemorySpanExporter();
		const plugin = opentelemetry({
			autoDetectResources: false,
			spanProcessors: [new SimpleSpanProcessor(exporter)],
			traces: { interactions: true, events: false, rest: false, cache: false },
			metrics: {
				interactions: false,
				events: false,
				rest: false,
				cache: false,
				gateway: false,
				memory: false,
				collectors: false,
			},
		});

		let openerEndedBeforeTimeout = false;
		class ExpiringConfirmButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'expiring-confirm';
			async run(ctx: ComponentContext<typeof this.componentType>) {
				const reply = await ctx.editOrReply(
					{
						content: 'Confirm?',
						components: [
							new ActionRow<Button>().addComponents(
								new Button().setCustomId('confirm:1').setLabel('Confirm').setStyle(ButtonStyle.Danger),
							),
						],
					},
					true,
				);
				const collector = reply.createComponentCollector();
				const confirm = await collector.waitFor('confirm:1', 30);
				openerEndedBeforeTimeout = finishedSpan(exporter, 'component expiring-confirm');
				collector.stop();
				if (!confirm) {
					getTracer().startSpan('confirm timeout edit').end();
					await ctx.editOrReply({ content: 'Expired', components: [] });
				}
			}
		}

		await using bot = await createMockBot({
			components: [ExpiringConfirmButton],
			plugins: [plugin],
		});

		const raw = bot.actor({ session: false, allowSyntheticSource: true });
		await raw.clickButton('expiring-confirm');

		const spans = exporter.getFinishedSpans();
		const opener = spans.find(span => span.name === 'component expiring-confirm');
		const timeoutSpan = spans.find(span => span.name === 'component collector timeout');
		const editWork = spans.find(span => span.name === 'confirm timeout edit');

		assert.ok(opener);
		assert.ok(timeoutSpan);
		assert.ok(editWork);
		assert.ok(openerEndedBeforeTimeout, 'opener span should end when collector.waitFor parks, before the 30ms timeout');
		assert.equal(timeoutSpan.spanContext().traceId, opener.spanContext().traceId);
		assert.equal(timeoutSpan.attributes['seyfert.flow_id'], opener.attributes['seyfert.flow_id']);
		assert.equal(timeoutSpan.attributes['seyfert.collector.type'], 'component');
		assert.equal(timeoutSpan.attributes['seyfert.collector.result'], 'timeout');
		assert.equal(timeoutSpan.attributes['seyfert.collector.timeout_ms'], 30);
		assert.equal(editWork.parentSpanContext?.spanId, timeoutSpan.spanContext().spanId);
	});

	test('marks only the continuation span ERROR when post-waitFor handler throws', async () => {
		const exporter = new InMemorySpanExporter();
		const plugin = opentelemetry({
			autoDetectResources: false,
			spanProcessors: [new SimpleSpanProcessor(exporter)],
			traces: { interactions: true, events: false, rest: false, cache: false },
			metrics: {
				interactions: false,
				events: false,
				rest: false,
				cache: false,
				gateway: false,
				memory: false,
				collectors: false,
			},
		});

		class FailingModalButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'failing-modal';
			async run(ctx: ComponentContext<typeof this.componentType>) {
				const submit = await ctx.modal(sampleModal('boom-modal'), { waitFor: 60_000 });
				if (!submit) return;
				throw new Error('post-submit failure');
			}
		}

		await using bot = await createMockBot({
			components: [FailingModalButton],
			plugins: [plugin],
			onCommandError: 'capture',
		});

		const raw = bot.actor({ session: false, allowSyntheticSource: true });
		await raw.clickButton('failing-modal').submitModal('boom-modal', { value: 'x' });

		const spans = exporter.getFinishedSpans();
		const opener = spans.find(span => span.name === 'component failing-modal');
		const modalSpan = spans.find(span => span.name === 'modal collector boom-modal');

		assert.ok(opener);
		assert.ok(modalSpan);
		assert.equal(opener.status.code, SpanStatusCode.UNSET);
		assert.equal(modalSpan.status.code, SpanStatusCode.ERROR);
		assert.equal(modalSpan.attributes['seyfert.collector.result'], 'error');
		assert.equal(modalSpan.attributes['seyfert.failure.phase'], 'run');
	});

	test('ends the Run child span on waitFor park and re-parents post-await work under the continuation span', async () => {
		const exporter = new InMemorySpanExporter();
		const plugin = opentelemetry({
			autoDetectResources: false,
			spanProcessors: [new SimpleSpanProcessor(exporter)],
			traces: { interactions: true, events: false, rest: false, cache: false },
			metrics: {
				interactions: false,
				events: false,
				rest: false,
				cache: false,
				gateway: false,
				memory: false,
				collectors: false,
			},
		});

		class TransformedModalButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'transformed-modal';
			async run(ctx: ComponentContext<typeof this.componentType>) {
				const submit = await ctx.modal(sampleModal('transformed-form'), { waitFor: 60_000 });
				if (!submit) return;
				await submit.deferReply(MessageFlags.Ephemeral);
				getTracer().startSpan('inside-run-after-modal').end();
				await submit.editOrReply({ content: 'done' });
			}
		}

		await using bot = await createMockBot({
			plugins: [plugin],
		});
		// Register after plugin startup so Seyfert runs plugin handler transforms (wrapping `run` in `Run`).
		const loadOptions = (
			bot.client as unknown as {
				createPluginComponentLoadOptions?: () => Parameters<typeof bot.client.components.set>[1];
			}
		).createPluginComponentLoadOptions?.();
		bot.client.components.set([TransformedModalButton], loadOptions);

		await bot.clickButton('transformed-modal', { allowSyntheticSource: true });
		assert.ok(
			finishedSpan(exporter, 'Run'),
			'Run child span should end as soon as modal waitFor parks, before the user wait starts',
		);
		await sleep(40);

		const result = await bot.submitModal('transformed-form', { value: 'ok' });
		assert.equal(result.content, 'done');

		const spans = exporter.getFinishedSpans();
		const opener = spans.find(span => span.name === 'component transformed-modal');
		const runSpans = spans.filter(span => span.name === 'Run');
		const modalSpan = spans.find(span => span.name === 'modal collector transformed-form');
		const work = spans.find(span => span.name === 'inside-run-after-modal');

		assert.ok(opener);
		assert.equal(runSpans.length, 1);
		const run = runSpans[0];
		assert.ok(modalSpan);
		assert.ok(work);

		assert.equal(modalSpan.spanContext().traceId, opener.spanContext().traceId);
		assert.equal(modalSpan.parentSpanContext?.spanId, run.spanContext().spanId);
		assert.equal(work.parentSpanContext?.spanId, modalSpan.spanContext().spanId);
	});

	test('metrics-only mode excludes waitFor think time from seyfert.interaction.duration', async () => {
		const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
		const metricReader = new PeriodicExportingMetricReader({
			exporter: metricExporter,
			exportIntervalMillis: 60_000,
		});
		const plugin = opentelemetry({
			autoDetectResources: false,
			metricReader,
			traces: { interactions: false, events: false, rest: false, cache: false },
			metrics: {
				interactions: true,
				events: false,
				rest: false,
				cache: false,
				gateway: false,
				memory: false,
				collectors: false,
			},
		});

		class MetricsOnlyButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'metrics-only-modal';
			async run(ctx: ComponentContext<typeof this.componentType>) {
				const submit = await ctx.modal(sampleModal('metrics-form'), { waitFor: 60_000 });
				if (!submit) return;
				await submit.write({ content: 'ok' });
			}
		}

		await using bot = await createMockBot({
			components: [MetricsOnlyButton],
			plugins: [plugin],
		});

		const durationPoints = () =>
			// The exporter keeps every export; the last one holds the current cumulative state.
			metricExporter
				.getMetrics()
				.slice(-1)
				.flatMap(rm => rm.scopeMetrics)
				.flatMap(sm => sm.metrics)
				.filter(m => m.descriptor.name === 'seyfert.interaction.duration')
				.flatMap(
					m => m.dataPoints as Array<{ attributes: Record<string, unknown>; value: { sum?: number; max?: number } }>,
				);
		const pointOf = (points: ReturnType<typeof durationPoints>, kind: string) =>
			points.find(p => p.attributes['seyfert.interaction.kind'] === kind);

		await bot.clickButton('metrics-only-modal', { allowSyntheticSource: true });
		await metricReader.forceFlush();
		const parkedComponentPoint = pointOf(durationPoints(), 'component');
		assert.ok(parkedComponentPoint, 'opener metric should be recorded when modal waitFor parks, before the wait');
		await sleep(50);

		const submitStartedAt = performance.now();
		await bot.submitModal('metrics-form', { value: 'v' });
		await metricReader.forceFlush();
		const submitWindowMs = performance.now() - submitStartedAt;

		const points = durationPoints();
		const componentPoint = pointOf(points, 'component');
		const modalPoint = pointOf(points, 'modal');
		assert.ok(componentPoint);
		assert.ok(modalPoint);
		assert.equal(
			componentPoint.value.max,
			parkedComponentPoint.value.max,
			'opener metric should not grow while the user is waiting',
		);
		assert.ok(
			(modalPoint.value.max ?? 0) * 1_000 <= submitWindowMs,
			`continuation metric should start at submit, after the wait: ${modalPoint.value.max}s > ${submitWindowMs}ms submit window`,
		);
	});
});
