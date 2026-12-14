import { assert, describe, test } from 'vitest';
import {
	createQueues,
	OnQueueEvent,
	OnWorkerEvent,
	Process,
	Processor,
	persistent,
	type QueueJob,
	type QueueJobOf,
	type QueueRegistration,
} from '../src';
import { assertRejects, createFakeBullMQ, flushQueueEvents, waitForEvent } from './fake-bullmq';

type MailJob = { job: 'send'; email: string } | { job: 'digest'; email: string; window: 'daily' | 'weekly' };

declare module '../src' {
	interface RegisteredQueues {
		mail: QueueRegistration<MailJob, string>;
	}
}

describe('persistent queues', () => {
	test('defers BullMQ construction to setup, awaits full and late readiness, and closes on teardown', async () => {
		const readiness = Promise.withResolvers<void>();
		const workerReadiness = Promise.withResolvers<void>();
		const fake = createFakeBullMQ({ readiness: readiness.promise });
		const registry = createQueues({
			driver: persistent({
				bullmq: fake.module,
				connection: { host: '127.0.0.1', port: 6379 },
				prefix: 'slipher-test',
			}),
		});
		const queue = registry.get('mail', { concurrency: 2 });
		queue.process(job => `sent:${job.data.email}`);
		assert.equal(fake.queues.length, 0);
		await assertRejects(() => queue.add('send', { email: 'early@example.com' }), /not initialized/);

		const setup = registry.setup({ initialized: true });
		await flushQueueEvents();
		let addSettled = false;
		const add = queue.add('send', { email: 'while-starting@example.com' }).then(job => {
			addSettled = true;
			return job;
		});
		await flushQueueEvents();
		assert.equal(addSettled, false);
		assert.equal(fake.queues[0].waitedUntilReady, true);
		assert.equal(fake.queueEvents[0].waitedUntilReady, true);
		assert.equal(fake.workers[0].waitedUntilReady, true);

		readiness.resolve();
		await setup;
		await add;
		assert.equal(fake.workers[0].options.concurrency, 2);
		await registry.close();
		assert.equal(fake.workers[0].closed, true);
		assert.equal(fake.queueEvents[0].closed, true);
		assert.equal(fake.queues[0].closed, true);

		const lateFake = createFakeBullMQ({ workerReadiness: workerReadiness.promise });
		const lateRegistry = createQueues({ driver: persistent({ bullmq: lateFake.module }) });
		await lateRegistry.setup({ initialized: true });
		const lateQueue = lateRegistry.get<{ value: number }, number>('late');
		await lateQueue.add({ value: 21 });
		assert.equal(lateFake.queues[0].waitedUntilReady, true);
		let processorReady = false;
		const process = Promise.resolve(lateQueue.process(job => job.data.value * 2)).then(() => {
			processorReady = true;
		});
		const start = lateQueue.start();
		await flushQueueEvents();
		assert.equal(processorReady, false);
		workerReadiness.resolve();
		await Promise.all([process, start]);

		class LateProcessor {
			handle() {
				return 'done';
			}
		}
		Processor('registered-late')(LateProcessor);
		Process()(LateProcessor.prototype, 'handle');
		await lateRegistry.register({ processors: [LateProcessor] });
		assert.equal(lateFake.workers.length, 2);
		await lateRegistry.close();
	});

	test('rolls back BullMQ resources when construction or readiness fails', async () => {
		const readiness = Promise.withResolvers<void>();
		const fake = createFakeBullMQ({ readiness: readiness.promise });
		const registry = createQueues({ driver: persistent({ bullmq: fake.module }) });
		registry.get('mail').process(() => 'sent');
		const setup = registry.setup({ initialized: true });
		await flushQueueEvents();
		readiness.reject(new Error('redis unavailable'));
		await assertRejects(() => setup, /redis unavailable/);
		assert.equal(fake.queues[0].closed, true);
		assert.equal(fake.queueEvents[0].closed, true);
		assert.equal(fake.workers[0].closed, true);
		assert.throws(() => registry.get('mail'), /closed/);

		let queueClosed = false;
		const partialRegistry = createQueues({
			driver: persistent({
				bullmq: {
					Queue: class {
						add() {
							throw new Error('not used');
						}
						async close() {
							queueClosed = true;
						}
					},
					QueueEvents: class {
						constructor() {
							throw new Error('queue events failed');
						}
					},
					Worker: class {},
				},
			}),
		});
		partialRegistry.get('mail');
		await assertRejects(() => partialRegistry.setup({ initialized: true }), /queue events failed/);
		assert.equal(queueClosed, true);
	});

	test('maps autostart, queue/job defaults, counts, and rejects function retryDelay', async () => {
		const fake = createFakeBullMQ();
		const registry = createQueues({
			driver: persistent({
				bullmq: fake.module,
				connection: { host: '127.0.0.1', port: 6379 },
				defaultJobOptions: { delay: 250, priority: 7, removeOnComplete: true },
				prefix: 'slipher-test',
				queueOptions: { settings: { stalledInterval: 1_000 } },
				queueEventsOptions: { blockingTimeout: 1_000 },
			}),
		});
		const queue = registry.get('mail', { attempts: 3, autostart: false, retryDelay: '5s' });
		queue.process(job => `sent:${job.data.email}`);
		await registry.setup({ initialized: true });

		assert.equal(fake.workers[0].options.autorun, false);
		assert.equal(fake.workers[0].runCalled, false);
		await queue.start();
		await flushQueueEvents();
		assert.equal(fake.workers[0].runCalled, true);
		await queue.pause();
		assert.equal(fake.workers[0].paused, true);

		const job = await queue.add('send', { email: 'hi@example.com' }, { attempts: 4, delay: '1s', id: 'job-1' });
		await queue.add('send', { email: 'default-delay@example.com' });
		assert.equal(job.id, 'job-1');
		assert.deepEqual(fake.queues[0].options, {
			connection: { host: '127.0.0.1', port: 6379 },
			defaultJobOptions: { delay: 250, priority: 7, removeOnComplete: true },
			prefix: 'slipher-test',
			settings: { stalledInterval: 1_000 },
		});
		assert.deepEqual(fake.queueEvents[0].options, {
			blockingTimeout: 1_000,
			connection: { host: '127.0.0.1', port: 6379 },
			prefix: 'slipher-test',
		});
		assert.deepEqual(fake.queues[0].adds[0].options, {
			attempts: 4,
			backoff: { delay: 5000, type: 'fixed' },
			delay: 1000,
			jobId: 'job-1',
			priority: 7,
			removeOnComplete: true,
		});
		assert.equal((fake.queues[0].adds[1].options as { delay?: number }).delay, 250);

		fake.queues[0].jobCounts = {
			active: 5,
			completed: 6,
			delayed: 4,
			failed: 7,
			paused: 2,
			prioritized: 3,
			waiting: 1,
			'waiting-children': 8,
		};
		assert.deepEqual(await queue.counts(), { active: 5, completed: 6, delayed: 4, failed: 7, total: 36, waiting: 14 });
		assert.deepEqual(fake.queues[0].countTypes[0], [
			'waiting',
			'prioritized',
			'paused',
			'waiting-children',
			'delayed',
			'active',
			'completed',
			'failed',
		]);
		await registry.close();

		const invalidRegistry = createQueues({ driver: persistent({ bullmq: createFakeBullMQ().module }) });
		invalidRegistry.get('mail', { retryDelay: () => 100 });
		await assertRejects(
			() => invalidRegistry.setup({ initialized: true }),
			/does not support function-form retryDelay/,
		);
	});

	test('keeps worker handlers separate from QueueEvents and does not fabricate removed jobs', async () => {
		const fake = createFakeBullMQ();
		const client = { initialized: true };
		const queueEvents: string[] = [];
		const workerEvents: string[] = [];
		let receivedClient: object | undefined;

		class MailProcessor {
			handle(job: QueueJobOf<'mail'>, activeClient: object) {
				receivedClient = activeClient;
				return `worker:${job.name}:${job.data.email}`;
			}
			queueCompleted(payload: { job: QueueJobOf<'mail'> | undefined; jobId: string; result: string }) {
				queueEvents.push(payload.result);
			}
			workerCompleted(payload: { job: QueueJobOf<'mail'>; result: string }) {
				workerEvents.push(payload.result);
			}
		}
		Processor('mail')(MailProcessor);
		Process()(MailProcessor.prototype, 'handle');
		OnQueueEvent('completed')(MailProcessor.prototype, 'queueCompleted');
		OnWorkerEvent('completed')(MailProcessor.prototype, 'workerCompleted');

		const registry = createQueues({ driver: persistent({ bullmq: fake.module }), processors: [MailProcessor] });
		await registry.setup(client);
		let lookups = 0;
		fake.queues[0].getJob = async () => {
			lookups++;
			return undefined;
		};

		const bullJob = { data: { email: 'hi@example.com' }, id: 'job-1', name: 'send' };
		const result = await fake.workers[0].processor(bullJob);
		fake.workers[0].emit('completed', bullJob, result);
		assert.deepEqual(queueEvents, []);
		assert.deepEqual(workerEvents, ['worker:send:hi@example.com']);
		assert.equal(receivedClient, client);

		const queue = registry.get('mail');
		const completed = waitForEvent(queue, 'completed');
		fake.queueEvents[0].emit('completed', { jobId: 'job-1', returnvalue: 'queue:send:hi@example.com' });
		const payload = await completed;
		assert.equal(payload.job, undefined);
		assert.equal(payload.jobId, 'job-1');
		assert.equal(lookups, 0);
		assert.deepEqual(queueEvents, ['queue:send:hi@example.com']);

		await registry.close();
		assert.equal(fake.queues[0].closed, true);
		await assertRejects(() => queue.add('send', { email: 'after@example.com' }), /closed|stopped/);
	});

	test('emits retrying only when BullMQ will retry and uses BullMQ resolved delay and runAt', async () => {
		const fake = createFakeBullMQ();
		const events: string[] = [];
		class MailProcessor {
			handle() {
				return 'sent';
			}
			retrying(payload: { job: QueueJob<unknown, unknown> }) {
				events.push(`retrying:${payload.job.status}`);
			}
			failed() {
				events.push('failed');
			}
		}
		Processor('mail')(MailProcessor);
		Process()(MailProcessor.prototype, 'handle');
		OnWorkerEvent('retrying')(MailProcessor.prototype, 'retrying');
		OnWorkerEvent('failed')(MailProcessor.prototype, 'failed');

		const registry = createQueues({ driver: persistent({ bullmq: fake.module }), processors: [MailProcessor] });
		await registry.setup({ initialized: true });
		const queue = registry.get('mail');
		const retryable = {
			attemptsMade: 1,
			data: {},
			delay: 0,
			getState: async () => 'waiting',
			id: 'retry',
			name: 'send',
			opts: { attempts: 3 },
		};
		fake.workers[0].emit('failed', retryable, new Error('retry'));
		fake.workers[0].emit(
			'failed',
			{ ...retryable, finishedOn: Date.now(), getState: async () => 'failed', id: 'backoff-stop' },
			new Error('stop'),
		);
		const unrecoverable = Object.assign(new Error('unrecoverable'), { name: 'UnrecoverableError' });
		fake.workers[0].emit('failed', { ...retryable, id: 'unrecoverable' }, unrecoverable);
		fake.workers[0].emit('failed', { ...retryable, discarded: true, id: 'discarded' }, new Error('discarded'));
		await flushQueueEvents();
		assert.deepEqual(events, ['retrying:waiting', 'failed', 'failed', 'failed']);

		const retrying = waitForEvent(queue, 'retrying');
		fake.queues[0].setDelayedRunAt('custom-retry', 10_137);
		fake.workers[0].emit(
			'failed',
			{
				attemptsMade: 1,
				data: { email: 'retry@example.com' },
				delay: 137,
				getState: async () => 'delayed',
				id: 'custom-retry',
				name: 'send',
				opts: { attempts: 3, backoff: { delay: 5_000, jitter: 0.5, type: 'custom' } },
			},
			new Error('retry'),
		);
		const payload = await retrying;
		assert.equal(payload.delay, 137);
		assert.equal(payload.job.status, 'delayed');
		assert.equal(payload.job.runAt?.getTime(), 10_137);
		await registry.close();
	});

	test('changeDelay delegates to the BullMQ job and moves runAt', async () => {
		const fake = createFakeBullMQ();
		const registry = createQueues({ driver: persistent({ bullmq: fake.module }) });
		await registry.setup({ initialized: true });
		const queue = registry.get<{ value: number }>('reminders');
		try {
			const job = await queue.add({ value: 1 }, { delay: '1h', id: 'reminder-1' });
			const before = Date.now();
			await job.changeDelay('5s');
			const after = Date.now();
			assert.deepEqual(fake.queues[0].delayChanges, [{ id: 'reminder-1', delay: 5_000 }]);
			assert.equal(job.status, 'delayed');
			assert.isAtLeast(job.runAt?.getTime() ?? 0, before + 5_000);
			assert.isAtMost(job.runAt?.getTime() ?? Infinity, after + 5_000);

			await registry.close();
			await assertRejects(() => job.changeDelay(0), /closed/);
			assert.equal(fake.queues[0].delayChanges.length, 1);
		} finally {
			await registry.close();
		}
	});

	test('fails without retrying when a processor result cannot be stored as JSON', async () => {
		const fake = createFakeBullMQ();
		const registry = createQueues({ driver: persistent({ bullmq: fake.module }) });
		const queue = registry.get<unknown, unknown>('replies', { attempts: 3 });
		queue.process(() => {
			const client: { rest: { client?: unknown } } = { rest: {} };
			client.rest.client = client;
			return { client };
		});
		await registry.setup({ initialized: true });
		try {
			let thrown: unknown;
			try {
				await fake.workers[0].processor({ data: {}, id: 'reply-1', name: 'default' });
			} catch (error) {
				thrown = error;
			}
			assert.instanceOf(thrown, Error);
			assert.equal(thrown.name, 'UnrecoverableError');
			assert.match(thrown.message, /Queue "replies" job "reply-1" returned a value that cannot be stored as JSON/);
		} finally {
			await registry.close();
		}
	});

	test('does not infer completion from BullMQ returnvalue null', async () => {
		const fake = createFakeBullMQ();
		const registry = createQueues({ driver: persistent({ bullmq: fake.module }) });
		const queue = registry.get('mail');
		await registry.setup({ initialized: true });
		fake.queues[0].getJob = async id => {
			if (id === 'completed') return { data: {}, finishedOn: Date.now(), id, name: 'send', returnvalue: null };
			if (id === 'delayed') {
				return { data: {}, delay: 300, getState: async () => 'delayed', id, name: 'send', processedOn: 1_000 };
			}
			return { data: {}, id, name: 'send', returnvalue: null };
		};

		assert.equal((await queue.getJob('waiting'))?.status, 'waiting');
		const completed = await queue.getJob('completed');
		assert.equal(completed?.status, 'completed');
		assert.equal(completed?.result, null);
		const delayed = await queue.getJob('delayed');
		assert.equal(delayed?.status, 'delayed');
		assert.equal(delayed?.runAt, undefined);
		await registry.close();
	});
});
