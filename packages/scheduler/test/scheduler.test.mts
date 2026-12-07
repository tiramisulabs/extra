import { createMockBot } from '@slipher/testing';
import { Cron as Croner } from 'croner';
import { assert, describe, test } from 'vitest';
import {
	Cron,
	type CronerFactoryOptions,
	createScheduler,
	Interval,
	memory,
	persistent,
	type ScheduledTask,
	type SchedulerEventName,
	type SchedulerEventPayloads,
	type SchedulerRegistry,
	scheduler,
} from '../src';
import { parseDuration } from '../src/duration';
import { createFakeBullMQ } from './fake-bullmq';

class FakeCronerJob {
	private busy = false;
	paused: boolean;
	stopped = false;

	constructor(
		readonly expression: string,
		readonly options: CronerFactoryOptions,
		private readonly runner: () => unknown,
	) {
		this.paused = options.paused === true;
	}

	trigger() {
		if (this.paused) return undefined;
		if (this.busy && this.options.protect) {
			this.options.protect();
			return undefined;
		}
		this.busy = true;
		return Promise.resolve()
			.then(() => this.runner())
			.catch(() => undefined)
			.finally(() => {
				this.busy = false;
			});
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

	nextRun() {
		return new Date('2026-05-29T10:05:00.000Z');
	}
}

function createFakeCroner() {
	const jobs: FakeCronerJob[] = [];
	return {
		jobs,
		factory: (expression: string, options: CronerFactoryOptions, runner: () => unknown) => {
			const job = new FakeCronerJob(expression, options, runner);
			jobs.push(job);
			return job;
		},
	};
}

async function flushMicrotasks() {
	for (let index = 0; index < 100; index += 1) await Promise.resolve();
}

function waitForEvent<TEvent extends SchedulerEventName>(registry: SchedulerRegistry, event: TEvent) {
	return new Promise<SchedulerEventPayloads[TEvent]>(resolve => {
		registry.once(event, resolve);
	});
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

function applyMethodDecorator(decorator: MethodDecorator, target: object, propertyKey: string) {
	const descriptor = Object.getOwnPropertyDescriptor(target, propertyKey);
	if (!descriptor) throw new Error(`Missing method descriptor for ${propertyKey}`);
	decorator(target, propertyKey, descriptor);
}

describe('scheduler', () => {
	test('runs interval/cron tasks with Croner memory driver, parses durations, and validates add() schedules', async () => {
		assert.equal(parseDuration('10ms'), 10);
		assert.equal(parseDuration('1s 5ms'), 1005);
		assert.equal(parseDuration('2h'), 7_200_000);
		assert.throws(() => parseDuration('soon'), /Invalid duration/);

		const croner = createFakeCroner();
		const registry = createScheduler({
			driver: memory({
				croner(expression, options, runner) {
					if (expression === 'soon') throw new Error('Croner opaque parse failure');
					return croner.factory(expression, options, runner);
				},
			}),
		});
		const started = waitForEvent(registry, 'started');
		const completed = waitForEvent(registry, 'completed');
		const runs: string[] = [];

		const heartbeat = registry.interval('heartbeat', '5m', current => {
			runs.push(current.id);
			return 'ok';
		});
		const report = registry.cron('morning-report', '0 9 * * *', () => undefined, {
			timezone: 'America/Santo_Domingo',
		});
		const reminder = registry.add('reminder', '30m', () => undefined);
		const daily = registry.add('daily', '0 0 * * *', () => undefined);
		assert.throws(
			() => registry.add('bad-schedule', 'soon', () => undefined),
			/Scheduler schedule "soon" for task "bad-schedule" is not a valid duration or cron expression/,
		);

		assert.equal(croner.jobs[0]!.options.interval, 300);
		assert.equal(croner.jobs[0]!.paused, true);
		assert.equal(heartbeat.status, 'scheduled');
		assert.equal(report.snapshot().timezone, 'America/Santo_Domingo');
		assert.equal(reminder.intervalMs, 1_800_000);
		assert.equal(daily.expression, '0 0 * * *');

		await registry.setup({ initialized: true });
		await croner.jobs[0]!.trigger();
		assert.deepEqual(runs, ['heartbeat']);
		assert.equal((await started).task.id, 'heartbeat');
		assert.equal((await completed).result, 'ok');
		assert.equal(heartbeat.runCount, 1);
		assert.equal(heartbeat.status, 'completed');
		assert.equal(heartbeat.lastRunAt instanceof Date, true);
		assert.equal(heartbeat.nextRunAt?.toISOString(), '2026-05-29T10:05:00.000Z');
		assert.equal(registry.get('heartbeat'), heartbeat);

		await registry.close();
		assert.equal(croner.jobs[0]!.stopped, true);
	});

	test('settles rejected Croner callbacks cleanly and keeps memory jobs and immediate runs paused until setup', async () => {
		let job: Croner | undefined;
		const failingRegistry = createScheduler({
			driver: memory({
				croner(expression, options, runner) {
					job = new Croner(expression, options, async () => {
						await runner();
					});
					return job;
				},
			}),
		});
		const failure = new Error('memory task failed');
		const task = failingRegistry.interval('failing', '1h', () => {
			throw failure;
		});
		const failed = waitForEvent(failingRegistry, 'failed');
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => unhandled.push(error);
		process.on('unhandledRejection', onUnhandled);
		try {
			await failingRegistry.setup({ initialized: true });
			void job!.trigger();
			const payload = await failed;
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(payload.error, failure);
			assert.equal(task.status, 'failed');
			assert.equal(task.lastError, failure);
			assert.equal(job!.isBusy(), false);
			assert.deepEqual(unhandled, []);
		} finally {
			process.off('unhandledRejection', onUnhandled);
			await failingRegistry.close();
		}

		const events: string[] = [];
		const deferredRegistry = createScheduler({
			driver: memory({
				croner(expression, options, runner) {
					const fake = new FakeCronerJob(expression, options, runner);
					void Promise.resolve().then(() => fake.trigger());
					return fake;
				},
			}),
		});
		const completed = waitForEvent(deferredRegistry, 'completed');
		deferredRegistry.on('scheduled', () => {
			events.push('scheduled');
		});
		deferredRegistry.on('started', () => {
			events.push('started');
		});
		deferredRegistry.interval(
			'boot',
			'1s',
			() => {
				events.push('runner');
			},
			{ runImmediately: true },
		);
		await flushMicrotasks();
		assert.deepEqual(events, ['scheduled']);

		await deferredRegistry.setup({ initialized: true });
		await completed;
		assert.deepEqual(events, ['scheduled', 'started', 'runner']);
		await deferredRegistry.close();
	});

	test('supports allow (default) and skip overlap policies for memory runs', async () => {
		const croner = createFakeCroner();
		const registry = createScheduler({ driver: memory({ croner: croner.factory }) });
		const allowReleases: Array<() => void> = [];
		let active = 0;
		let maxActive = 0;
		const allowTask = registry.interval('allow-overlap', '1s', async () => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			await new Promise<void>(resolve => allowReleases.push(resolve));
			active -= 1;
		});
		let skipRelease: (() => void) | undefined;
		const skipTask = registry.interval(
			'skip-overlap',
			'1s',
			() => new Promise<void>(resolve => (skipRelease = resolve)),
			{ overlap: 'skip' },
		);
		const skipped = waitForEvent(registry, 'skipped');

		await registry.setup({ initialized: true });
		const firstAllow = croner.jobs[0]!.trigger();
		await flushMicrotasks();
		const secondAllow = croner.jobs[0]!.trigger();
		await flushMicrotasks();
		assert.equal(allowTask.overlap, 'allow');
		assert.equal(maxActive, 2);
		for (const release of allowReleases) release();
		await Promise.all([firstAllow, secondAllow]);

		const firstSkip = croner.jobs[1]!.trigger();
		await flushMicrotasks();
		assert.equal(croner.jobs[1]!.trigger(), undefined);
		const payload = await skipped;
		assert.equal(payload.task, skipTask);
		assert.equal(payload.reason, 'overlap');
		assert.equal(skipTask.runCount, 1);
		skipRelease?.();
		await firstSkip;
		assert.equal(skipTask.status, 'completed');
		await registry.close();
	});

	test('registers decorated class methods and exposes the registry through the seyfert plugin context', async () => {
		const croner = createFakeCroner();
		const runs: string[] = [];
		const clients: unknown[] = [];

		class MaintenanceTasks {
			heartbeat(task: ScheduledTask, client: unknown) {
				runs.push(task.id);
				clients.push(client);
			}
			daily(task: ScheduledTask, client: unknown) {
				runs.push(task.id);
				clients.push(client);
			}
		}
		applyMethodDecorator(Interval('5m', { id: 'heartbeat' }), MaintenanceTasks.prototype, 'heartbeat');
		applyMethodDecorator(Cron('0 0 * * *', { id: 'daily', timezone: 'Etc/UTC' }), MaintenanceTasks.prototype, 'daily');

		const plugin = scheduler({ driver: memory({ croner: croner.factory }), tasks: [MaintenanceTasks] });
		const bot = await createMockBot({ plugins: [plugin] });
		assert.equal(
			croner.jobs.every(job => !job.paused),
			true,
		);
		assert.equal(plugin.name, '@slipher/scheduler');
		assert.equal(bot.client.scheduler, plugin.registry);
		assert.equal(plugin.ctx?.scheduler({} as never, bot.client), plugin.registry);
		assert.equal(croner.jobs[1]!.options.timezone, 'Etc/UTC');

		await croner.jobs[0]!.trigger();
		await croner.jobs[1]!.trigger();
		assert.deepEqual(runs, ['heartbeat', 'daily']);
		assert.deepEqual(clients, [bot.client, bot.client]);
		await bot.close();
	});

	test('persistent driver upserts BullMQ job schedulers, uses default queue name, runs worker, and rejects skip overlap', async () => {
		const bullmq = createFakeBullMQ();
		const connection = { host: '127.0.0.1' };
		const registry = createScheduler({
			driver: persistent({ bullmq: bullmq.module, connection, prefix: 'slipher-test', queueName: 'scheduler' }),
		});
		const runs: string[] = [];

		assert.throws(
			() => registry.interval('exclusive', '1m', () => undefined, { overlap: 'skip' }),
			/does not support overlap: "skip"/,
		);
		assert.equal(registry.get('exclusive'), undefined);

		registry.cron(
			'daily',
			'0 0 * * *',
			task => {
				runs.push(task.id);
				return 'cron-result';
			},
			{ timezone: 'Etc/UTC' },
		);
		registry.interval('heartbeat', '30s', task => {
			runs.push(task.id);
			return 'interval-result';
		});
		assert.equal(bullmq.state.queues.length, 0);

		await registry.setup({ initialized: true });
		assert.equal(bullmq.state.queues[0]!.name, 'scheduler');
		assert.equal(bullmq.state.workers[0]!.name, 'scheduler');
		assert.equal(bullmq.state.queueEvents[0]!.name, 'scheduler');
		assert.deepEqual(bullmq.state.queues[0]!.options, { connection, prefix: 'slipher-test' });
		assert.deepEqual(bullmq.state.workers[0]!.options, { autorun: false, connection, prefix: 'slipher-test' });
		assert.deepEqual(bullmq.state.queues[0]!.schedulers, [
			{
				id: 'daily',
				repeat: { pattern: '0 0 * * *', tz: 'Etc/UTC' },
				template: { name: 'daily', data: { taskId: 'daily' } },
			},
			{ id: 'heartbeat', repeat: { every: 30_000 }, template: { name: 'heartbeat', data: { taskId: 'heartbeat' } } },
		]);

		assert.equal(await bullmq.state.workers[0]!.processor({ name: 'daily', data: { taskId: 'daily' } }), 'cron-result');
		assert.deepEqual(runs, ['daily']);

		const queueEventCompletions: string[] = [];
		registry.once('completed', ({ task }) => {
			queueEventCompletions.push(task.id);
		});
		bullmq.state.jobs.set('opaque-job-id', { data: { taskId: 'heartbeat' }, id: 'opaque-job-id', name: 'opaque' });
		bullmq.state.queueEvents[0]!.emit('completed', { jobId: 'opaque-job-id', returnvalue: 'queue-event-result' });
		await flushMicrotasks();
		assert.deepEqual(queueEventCompletions, ['heartbeat']);

		await registry.close();
		assert.equal(bullmq.state.queues[0]!.closed, true);
		assert.equal(bullmq.state.queueEvents[0]!.closed, true);
		assert.equal(bullmq.state.workers[0]!.closed, true);

		const defaultBullmq = createFakeBullMQ();
		const defaultRegistry = createScheduler({ driver: persistent({ bullmq: defaultBullmq.module }) });
		defaultRegistry.interval('heartbeat', '30s', () => undefined);
		await defaultRegistry.setup({ initialized: true });
		assert.equal(defaultBullmq.state.queues[0]!.name, 'slipher-scheduler');
		assert.equal(defaultBullmq.state.workers[0]!.name, 'slipher-scheduler');
		assert.equal(defaultBullmq.state.queueEvents[0]!.name, 'slipher-scheduler');
		await defaultRegistry.close();
	});

	test('updates persistent task snapshots before emitting queue lifecycle events', async () => {
		const bullmq = createFakeBullMQ();
		const registry = createScheduler({ driver: persistent({ bullmq: bullmq.module }) });
		const events: Array<{
			event: string;
			status: string;
			runCount: number;
			lastRunAt: boolean;
			lastError: unknown;
			error?: string;
			result?: unknown;
		}> = [];
		const snapshot = (task: { status: string; runCount: number; lastRunAt?: Date; lastError?: unknown }) => ({
			status: task.status,
			runCount: task.runCount,
			lastRunAt: task.lastRunAt instanceof Date,
			lastError: task.lastError instanceof Error ? task.lastError.message : task.lastError,
		});

		registry.interval('heartbeat', '30s', () => 'ok');
		registry.interval('cleanup', '30s', () => 'ok');
		registry.on('started', ({ task }) => {
			events.push({ event: 'started', ...snapshot(task) });
		});
		registry.on('completed', ({ task, result }) => {
			events.push({ event: 'completed', ...snapshot(task), result });
		});
		registry.on('failed', ({ task, error }) => {
			events.push({
				event: 'failed',
				...snapshot(task),
				error: error instanceof Error ? error.message : String(error),
			});
		});

		await registry.setup({ initialized: true });
		bullmq.state.jobs.set('heartbeat-job', { data: { taskId: 'heartbeat' }, id: 'heartbeat-job', name: 'opaque' });
		bullmq.state.jobs.set('cleanup-job', { data: { taskId: 'cleanup' }, id: 'cleanup-job', name: 'opaque' });
		bullmq.state.queueEvents[0]!.emit('active', { jobId: 'heartbeat-job' });
		bullmq.state.queueEvents[0]!.emit('completed', { jobId: 'heartbeat-job', returnvalue: 'queue-event-result' });
		bullmq.state.queueEvents[0]!.emit('failed', { jobId: 'cleanup-job', failedReason: 'boom' });
		await flushMicrotasks();

		assert.deepEqual(events, [
			{ event: 'started', status: 'running', runCount: 1, lastRunAt: true, lastError: undefined },
			{
				event: 'completed',
				status: 'completed',
				runCount: 1,
				lastRunAt: true,
				lastError: undefined,
				result: 'queue-event-result',
			},
			{ event: 'failed', status: 'failed', runCount: 1, lastRunAt: true, lastError: 'boom', error: 'boom' },
		]);
		await registry.close();
	});

	test('deduplicates early, duplicate, and late QueueEvents around local processor success and failure', async () => {
		const bullmq = createFakeBullMQ();
		const registry = createScheduler({ driver: persistent({ bullmq: bullmq.module }) });
		const okTask = registry.interval('heartbeat', '30s', () => 'ok');
		const failTask = registry.interval('cleanup', '30s', () => {
			throw new Error('boom');
		});
		let started = 0;
		let completed = 0;
		let failed = 0;
		registry.on('started', () => {
			started++;
		});
		registry.on('completed', () => {
			completed++;
		});
		registry.on('failed', () => {
			failed++;
		});

		await registry.setup({ initialized: true });
		bullmq.state.jobs.set('hb-1', { data: { taskId: 'heartbeat' }, id: 'hb-1', name: 'heartbeat' });
		bullmq.state.queueEvents[0]!.emit('active', { jobId: 'hb-1' });
		await flushMicrotasks();
		await bullmq.state.workers[0]!.processor({ data: { taskId: 'heartbeat' }, id: 'hb-1', name: 'heartbeat' });
		bullmq.state.queueEvents[0]!.emit('waiting', { jobId: 'hb-1' });
		bullmq.state.queueEvents[0]!.emit('active', { jobId: 'hb-1', name: 'heartbeat' });
		bullmq.state.queueEvents[0]!.emit('completed', { jobId: 'hb-1', name: 'heartbeat' });
		bullmq.state.queueEvents[0]!.emit('completed', { jobId: 'hb-1', name: 'heartbeat' });

		await assertRejects(
			() =>
				Promise.resolve(
					bullmq.state.workers[0]!.processor({ data: { taskId: 'cleanup' }, id: 'cl-1', name: 'cleanup' }),
				),
			/boom/,
		);
		bullmq.state.queueEvents[0]!.emit('failed', { failedReason: 'boom', jobId: 'cl-1', name: 'cleanup' });
		bullmq.state.queueEvents[0]!.emit('active', { jobId: 'cl-1', name: 'cleanup' });
		await flushMicrotasks();

		assert.equal(okTask.runCount, 1);
		assert.equal(failTask.runCount, 1);
		assert.equal(started, 2);
		assert.equal(completed, 1);
		assert.equal(failed, 1);
		await registry.close();
	});

	test('tracks BullMQ retries across same job id, catch-up QueueEvents, and serialized async reprocessing', async () => {
		for (const catchUpAfter of [false, true]) {
			const bullmq = createFakeBullMQ();
			let attempts = 0;
			const registry = createScheduler({ driver: persistent({ bullmq: bullmq.module }) });
			const task = registry.interval('cleanup', '30s', () => {
				if (++attempts === 1) throw new Error('retry me');
				return 'ok';
			});
			let started = 0;
			registry.on('started', () => {
				started++;
			});
			await registry.setup({ initialized: true });
			const job = { attemptsMade: 0, data: { taskId: 'cleanup' }, id: 'cleanup-job', name: 'cleanup' };
			bullmq.state.jobs.set(job.id, job);

			if (!catchUpAfter) {
				bullmq.state.queueEvents[0]!.emit('active', { jobId: job.id, prev: 'waiting' });
				await flushMicrotasks();
				await assertRejects(() => Promise.resolve(bullmq.state.workers[0]!.processor(job)), /retry me/);
				bullmq.state.queueEvents[0]!.emit('waiting', { jobId: job.id, prev: 'active' });
				bullmq.state.queueEvents[0]!.emit('active', { jobId: job.id, prev: 'waiting' });
				await flushMicrotasks();
				job.attemptsMade = 1;
				await bullmq.state.workers[0]!.processor(job);
			} else {
				await assertRejects(() => Promise.resolve(bullmq.state.workers[0]!.processor(job)), /retry me/);
				job.attemptsMade = 1;
				await bullmq.state.workers[0]!.processor(job);
				bullmq.state.queueEvents[0]!.emit('active', { jobId: job.id, prev: 'waiting' });
				bullmq.state.queueEvents[0]!.emit('waiting', { jobId: job.id, prev: 'active' });
				bullmq.state.queueEvents[0]!.emit('active', { jobId: job.id, prev: 'waiting' });
				bullmq.state.queueEvents[0]!.emit('completed', { jobId: job.id, returnvalue: 'ok' });
				await flushMicrotasks();
			}
			assert.equal(task.runCount, 2);
			assert.equal(started, 2);
			assert.equal(task.status, 'completed');
			await registry.close();
		}

		// Serializes async QueueEvents for a reprocessed job
		const bullmq = createFakeBullMQ();
		const registry = createScheduler({ driver: persistent({ bullmq: bullmq.module }) });
		const task = registry.interval('cleanup', '30s', () => 'ok');
		let started = 0;
		let completed = 0;
		registry.on('started', () => {
			started++;
		});
		registry.on('completed', () => {
			completed++;
		});
		await registry.setup({ initialized: true });
		bullmq.state.jobs.set('cleanup-job', { data: { taskId: 'cleanup' }, id: 'cleanup-job', name: 'cleanup' });
		bullmq.state.queueEvents[0]!.emit('active', { jobId: 'cleanup-job' });
		await flushMicrotasks();
		const lookupGate = Promise.withResolvers<void>();
		bullmq.state.jobLookupGate = lookupGate.promise;
		bullmq.state.queueEvents[0]!.emit('completed', { jobId: 'cleanup-job', returnvalue: 'first' });
		bullmq.state.queueEvents[0]!.emit('waiting', { jobId: 'cleanup-job', prev: 'completed' });
		bullmq.state.queueEvents[0]!.emit('active', { jobId: 'cleanup-job' });
		lookupGate.resolve();
		await flushMicrotasks();
		await flushMicrotasks();
		assert.equal(task.runCount, 2);
		assert.equal(task.status, 'running');
		assert.equal(started, 2);
		assert.equal(completed, 1);
		await registry.close();
	});

	test('persistent setup/close rolls back failures, coalesces callers, drains terminal events, and rejects after close', async () => {
		const bullmq = createFakeBullMQ();
		const registry = createScheduler({ driver: persistent({ bullmq: bullmq.module }) });
		const task = registry.interval('heartbeat', '30s', () => undefined);
		let completed = 0;
		registry.on('completed', () => {
			completed++;
		});
		bullmq.state.failUpserts = 1;

		await assertRejects(() => registry.setup({ initialized: true }), /upsert failed/);
		assert.equal(bullmq.state.queues[0]!.closed, true);

		await Promise.all([registry.setup({ initialized: true }), registry.setup({ initialized: true })]);
		assert.equal(bullmq.state.queues.length, 2);

		bullmq.state.jobs.set('heartbeat-job', { data: { taskId: 'heartbeat' }, id: 'heartbeat-job', name: 'heartbeat' });
		bullmq.state.queueEvents[1]!.emit('completed', { jobId: 'heartbeat-job', returnvalue: 'ok' });

		const closeGate = Promise.withResolvers<void>();
		bullmq.state.closeGate = closeGate.promise;
		let secondCloseResolved = false;
		const firstClose = registry.close();
		const secondClose = registry.close().then(() => {
			secondCloseResolved = true;
		});
		await flushMicrotasks();
		assert.equal(secondCloseResolved, false);
		await assertRejects(() => registry.setup({ initialized: true }), /has been stopped/);
		closeGate.resolve();
		await Promise.all([firstClose, secondClose]);

		assert.equal(task.status, 'completed');
		assert.equal(completed, 1);
		await assertRejects(() => registry.setup({ initialized: true }), /has been stopped/);
		assert.equal(bullmq.state.queues.length, 2);
	});

	test('persistent pause/resume manages schedulers and validates deduplication windows and explicit decorated ids', async () => {
		const bullmq = createFakeBullMQ();
		for (const immediateRunDeduplicationMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			assert.throws(() => persistent({ bullmq: bullmq.module, immediateRunDeduplicationMs }), /positive integer/);
		}

		class Tasks {
			implicit() {}
		}
		applyMethodDecorator(Interval('5m'), Tasks.prototype, 'implicit');
		const badRegistry = createScheduler({ driver: persistent({ bullmq: bullmq.module }), tasks: [Tasks] });
		await assertRejects(() => badRegistry.setup({ initialized: true }), /requires explicit task ids.*Tasks\.implicit/);
		assert.equal(bullmq.state.queues.length, 0);

		const registry = createScheduler({ driver: persistent({ bullmq: bullmq.module }) });
		registry.cron('daily', '0 0 * * *', () => undefined);
		await registry.setup({ initialized: true });
		const resumed = waitForEvent(registry, 'resumed');
		await registry.pause('daily');
		assert.equal(registry.get('daily')?.status, 'paused');
		await registry.resume('daily');
		assert.equal(registry.get('daily')?.status, 'scheduled');
		assert.deepEqual(bullmq.state.queues[0]!.removed, ['daily']);
		assert.deepEqual(
			bullmq.state.queues[0]!.schedulers.map(item => item.id),
			['daily', 'daily'],
		);
		assert.equal((await resumed).task.id, 'daily');
		await registry.close();
	});

	test('persistent setup warns/purges orphans and attaches error handlers before starting worker', async () => {
		const warned: unknown[] = [];
		const warnedBullmq = createFakeBullMQ();
		warnedBullmq.state.jobSchedulers.push({ id: 'old-task' }, { id: 'daily' });
		const loggedErrors: unknown[] = [];
		const errors: Array<{ source: string; error: unknown }> = [];
		const warnRegistry = createScheduler({
			driver: persistent({ bullmq: warnedBullmq.module }),
			logger: {
				warn: (...args: unknown[]) => warned.push(args),
				error: (...args: unknown[]) => loggedErrors.push(args),
			},
		});
		warnRegistry.on('error', payload => {
			errors.push(payload);
		});
		warnRegistry.cron('daily', '0 0 * * *', () => undefined);
		await warnRegistry.setup({ initialized: true });

		assert.equal(warned.length, 1);
		assert.deepEqual(warnedBullmq.state.workerRunErrorListenerCounts, [1]);
		await warnRegistry.removeOrphan('old-task');
		assert.deepEqual(warnedBullmq.state.queues[0]!.removed, ['old-task']);
		await assertRejects(() => warnRegistry.removeOrphan('daily'), /is registered; use remove\('daily'\)/);

		const queueError = new Error('queue failed');
		const queueEventsError = new Error('queue events failed');
		const workerError = new Error('worker failed');
		warnedBullmq.state.queues[0]!.emit('error', queueError);
		warnedBullmq.state.queueEvents[0]!.emit('error', queueEventsError);
		warnedBullmq.state.workers[0]!.emit('error', workerError);
		assert.deepEqual(errors, [
			{ source: 'queue', error: queueError },
			{ source: 'queue-events', error: queueEventsError },
			{ source: 'worker', error: workerError },
		]);
		assert.equal(loggedErrors.length, 3);
		await warnRegistry.close();

		const purged = createFakeBullMQ();
		purged.state.jobSchedulers.push({ id: 'old-task' });
		const purgeRegistry = createScheduler({
			driver: persistent({ bullmq: purged.module, purgeOrphansOnStartup: true }),
		});
		purgeRegistry.cron('daily', '0 0 * * *', () => undefined);
		await purgeRegistry.setup({ initialized: true });
		assert.deepEqual(purged.state.queues[0]!.removed, ['old-task']);
		await purgeRegistry.close();
	});
});
