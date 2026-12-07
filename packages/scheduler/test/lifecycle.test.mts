import { createMockBot } from '@slipher/testing';
import { createPlugin } from 'seyfert';
import { assert, describe, test } from 'vitest';
import {
	type CronerFactoryOptions,
	createScheduler,
	memory,
	persistent,
	type SchedulerEventName,
	type SchedulerEventPayloads,
	type SchedulerRegistry,
	scheduler,
} from '../src';
import { createFakeBullMQ } from './fake-bullmq';

class FakeCronerJob {
	paused = true;
	stopped = false;

	constructor(private readonly runner: () => unknown) {}

	trigger() {
		if (this.paused) return undefined;
		return this.runner();
	}

	pause() {
		this.paused = true;
	}

	resume() {
		this.paused = false;
	}

	stop() {
		this.stopped = true;
	}
}

function createFakeCroner() {
	const jobs: FakeCronerJob[] = [];
	return {
		jobs,
		factory: (_expression: string, _options: CronerFactoryOptions, runner: () => unknown) => {
			const job = new FakeCronerJob(runner);
			jobs.push(job);
			return job;
		},
	};
}

function waitForEvent<TEvent extends SchedulerEventName>(registry: SchedulerRegistry, event: TEvent) {
	return new Promise<SchedulerEventPayloads[TEvent]>(resolve => {
		registry.once(event, resolve);
	});
}

async function flushMicrotasks() {
	for (let index = 0; index < 100; index += 1) await Promise.resolve();
}

async function assertRejects(run: () => Promise<unknown>, expected: RegExp) {
	let thrown: unknown;
	try {
		await run();
	} catch (error) {
		thrown = error;
	}
	assert.instanceOf(thrown, Error);
	assert.match((thrown as Error).message, expected);
}

describe('scheduler lifecycle', () => {
	test('late memory schedules recur/run immediately once, and driver loggers stay fallback after attachment', async () => {
		const croner = createFakeCroner();
		const errors: unknown[] = [];
		const registry = createScheduler({
			driver: memory({ croner: croner.factory, logger: { error: (...args: unknown[]) => errors.push(args) } }),
		});
		const runs: string[] = [];
		await registry.setup({ initialized: true });

		registry.interval('recurring', '1s', () => runs.push('recurring'));
		const immediateCompleted = waitForEvent(registry, 'completed');
		registry.interval('immediate', '1s', () => runs.push('immediate'), { runImmediately: true });
		registry.interval(
			'failing-immediate',
			'1s',
			() => {
				throw new Error('immediate failed');
			},
			{ runImmediately: true },
		);

		assert.equal(croner.jobs[0]!.paused, false);
		await immediateCompleted;
		await croner.jobs[0]!.trigger();
		await croner.jobs[1]!.trigger();
		assert.deepEqual(runs, ['immediate', 'recurring', 'immediate']);
		assert.equal(registry.get('immediate')?.runCount, 2);
		await flushMicrotasks();
		assert.equal(errors.length, 1);
		assert.match(String((errors[0] as unknown[])[1]), /failed to run immediate task/);
		await registry.close();

		const bullmq = createFakeBullMQ();
		const warnings: unknown[] = [];
		bullmq.state.jobSchedulers.push({ id: 'old-task' });
		const persistentRegistry = createScheduler({
			driver: persistent({ bullmq: bullmq.module, logger: { warn: (...args: unknown[]) => warnings.push(args) } }),
		});
		await persistentRegistry.setup({ initialized: true });
		assert.equal(warnings.length, 1);
		assert.match(String((warnings[0] as unknown[])[1]), /removeOrphan/);
		await persistentRegistry.close();
	});

	test('real Seyfert lifecycle prepares before downstream setup, activates at plugins:ready, and rejects prepare failures', async () => {
		const bullmq = createFakeBullMQ();
		const schedulerPlugin = scheduler({ driver: persistent({ bullmq: bullmq.module }) });
		let downstreamReady = false;
		let runnerObservedReady = false;
		let runnerClient: unknown;
		let processorCompletion: Promise<unknown> | undefined;
		schedulerPlugin.registry.interval('boot', '1s', (_task, client) => {
			runnerObservedReady = downstreamReady;
			runnerClient = client;
		});
		const downstream = createPlugin({
			name: 'scheduler-lifecycle-downstream',
			async setup() {
				assert.equal(bullmq.state.workers[0]!.running, true);
				processorCompletion = Promise.resolve(
					bullmq.state.workers[0]!.processor({ id: 'boot-job', name: 'boot', data: { taskId: 'boot' } }),
				);
				await flushMicrotasks();
				assert.equal(runnerObservedReady, false);
				downstreamReady = true;
			},
		});
		const bot = await createMockBot({ plugins: [schedulerPlugin, downstream] });
		await processorCompletion;
		assert.equal(runnerObservedReady, true);
		assert.equal(runnerClient, bot.client);
		await bot.close();

		const failingBullmq = createFakeBullMQ();
		failingBullmq.state.failUpserts = 1;
		const failingPlugin = scheduler({ driver: persistent({ bullmq: failingBullmq.module }) });
		failingPlugin.registry.interval('heartbeat', '30s', () => undefined);
		let downstreamSetup = false;
		const failingDownstream = createPlugin({
			name: 'scheduler-failed-prepare-downstream',
			setup() {
				downstreamSetup = true;
			},
		});
		await assertRejects(() => createMockBot({ plugins: [failingPlugin, failingDownstream] }), /upsert failed/);
		assert.equal(downstreamSetup, false);
		assert.equal(failingBullmq.state.workers[0]!.closed, true);
	});

	test('Worker.run rejection fails setup before task callbacks activate', async () => {
		const bullmq = createFakeBullMQ();
		bullmq.state.failWorkerRuns = 1;
		const logged: unknown[] = [];
		const registry = createScheduler({
			driver: persistent({ bullmq: bullmq.module }),
			logger: { error: (...args: unknown[]) => logged.push(args) },
		});
		const workerError = waitForEvent(registry, 'error');
		registry.interval('heartbeat', '30s', () => undefined);

		await assertRejects(() => registry.setup({ initialized: true }), /worker run failed/);
		assert.match(String((await workerError).error), /worker run failed/);
		assert.equal(logged.length, 1);
		assert.equal(bullmq.state.workers[0]!.closed, true);
		await registry.close();
	});
});
