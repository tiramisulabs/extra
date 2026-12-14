import { createMockBot } from '@slipher/testing';
import { Client, definePlugins } from 'seyfert';
import { assert, describe, expect, test } from 'vitest';
import {
	createQueues,
	InvalidDurationError,
	memory,
	OnQueueEvent,
	OnWorkerEvent,
	Process,
	Processor,
	type QueueJobOf,
	type QueueRegistration,
	queues,
} from '../src';
import { assertRejects, flushQueueEvents, waitForEvent } from './fake-bullmq';

type MailJob = { job: 'send'; email: string } | { job: 'digest'; email: string; window: 'daily' | 'weekly' };

interface WelcomePayload {
	userId: string;
}

declare module '../src' {
	interface RegisteredQueues {
		mail: QueueRegistration<MailJob, string>;
		priority: QueueRegistration<string, string>;
		welcome: QueueRegistration<WelcomePayload, string>;
	}
}

describe('memory queues', () => {
	test('parses durations, validates timer/delay limits and ambiguous add() calls, and exports InvalidDurationError', async () => {
		const registry = createQueues({ driver: memory({ autostart: false, now: () => 1_000 }) });
		const queue = registry.get('welcome');
		try {
			const job = await queue.add({ userId: 'user-1' }, { delay: '1s 5ms' });
			assert.equal(job.runAt.getTime() - job.createdAt.getTime(), 1005);
			assert.equal(queue.counts().delayed, 1);

			assert.throws(
				() => queue.add({ userId: 'too-late' }, { delay: 2_147_483_648 }),
				/Memory queue delay cannot exceed 2147483647ms/,
			);
			const maxJob = queue.add({ userId: 'latest-supported' }, { delay: 2_147_483_647 });
			assert.equal(maxJob.runAt.getTime() - maxJob.createdAt.getTime(), 2_147_483_647);

			let invalidError: unknown;
			try {
				queue.add({ userId: 'bad' }, { delay: 'soon' });
			} catch (error) {
				invalidError = error;
			}
			assert.instanceOf(invalidError, InvalidDurationError);

			const outbox = registry.get('outbox');
			assert.throws(() => outbox.add('send', { delay: '5s' }), /Ambiguous queue\.add\(\) call/);
			const named = await outbox.add('send', { delay: '5s' }, {});
			assert.equal(named.name, 'send');
			assert.deepEqual(named.data, { delay: '5s' });
		} finally {
			await registry.close();
		}

		const retryRegistry = createQueues({ driver: memory() });
		try {
			const retryQueue = retryRegistry.get('welcome', { attempts: 2, retryDelay: 2_147_483_648 });
			retryQueue.process(() => {
				throw new Error('processing failed');
			});
			const failed = retryQueue.add({ userId: 'user-1' });
			assert.equal(failed.status, 'failed');
			assert.instanceOf(failed.error, AggregateError);
			assert.instanceOf(failed.error.errors[1], RangeError);
		} finally {
			await retryRegistry.close();
		}
	});

	test('processes delayed jobs, honors per-job retryDelay, retries failures, and bounds retention', async () => {
		const registry = createQueues({ driver: memory({ attempts: 2, retention: 2, retryDelay: '1h' }) });
		const queue = registry.get('welcome');
		let attempts = 0;

		queue.process(job => {
			attempts++;
			if (job.data.userId === 'user-1' && attempts === 1) throw new Error('try again');
			return `hello:${job.data.userId}`;
		});
		const retrying = waitForEvent(queue, 'retrying');
		const completed = waitForEvent(queue, 'completed');
		const job = await queue.add({ userId: 'user-1' }, { delay: '50ms', id: 'welcome-1', retryDelay: 0 });
		assert.equal(job.status, 'delayed');

		const retry = await retrying;
		const completedPayload = await completed;
		assert.equal(retry.job, job);
		assert.equal(retry.delay, 0);
		assert.equal(completedPayload.result, 'hello:user-1');
		assert.equal(job.attemptsMade, 2);
		assert.equal(queue.getJob('welcome-1'), job);

		const idle = waitForEvent(queue, 'idle');
		await queue.add({ userId: 'two' }, { id: 'two' });
		await queue.add({ userId: 'three' }, { id: 'three' });
		await idle;
		assert.equal(queue.counts().completed, 2);
		assert.equal(queue.getJob('welcome-1'), undefined);
		assert.ok(queue.getJob('three'));
		await registry.close();
	});

	test('changeDelay reschedules only delayed jobs and 0 runs them right away', async () => {
		const registry = createQueues({ driver: memory({ now: () => 1_000 }) });
		const queue = registry.get('welcome');
		try {
			queue.process(job => `hello:${job.data.userId}`);
			const job = queue.add({ userId: 'user-1' }, { delay: '1h' });
			await job.changeDelay('2h');
			assert.equal(job.runAt?.getTime(), 1_000 + 7_200_000);
			assert.equal(job.status, 'delayed');
			await assertRejects(() => job.changeDelay(2_147_483_648), /Memory queue delay cannot exceed/);

			const completed = waitForEvent(queue, 'completed');
			await job.changeDelay(0);
			assert.equal((await completed).job, job);
			await assertRejects(() => job.changeDelay(0), /Job ".+" is not delayed/);

			queue.pause();
			const waiting = queue.add({ userId: 'user-2' });
			await assertRejects(() => waiting.changeDelay('1m'), /Job ".+" is not delayed/);
			// Like BullMQ, a due job stays delayed until a worker promotes it.
			const due = queue.add({ userId: 'user-3' }, { delay: '1m' });
			await due.changeDelay(0);
			await due.changeDelay('1m');
			assert.equal(due.status, 'delayed');
			assert.equal(due.runAt?.getTime(), 1_000 + 60_000);
			assert.doesNotThrow(() => structuredClone(due));
		} finally {
			await registry.close();
		}
	});

	test('matches BullMQ priority ordering, honors autostart false, and stops pending work on close', async () => {
		const processed: string[] = [];
		let now = 1_000;
		const registry = createQueues({ driver: memory({ now: () => now++ }) });
		const priorityQueue = registry.get('priority', { autostart: false });
		const idle = waitForEvent(priorityQueue, 'idle');

		await priorityQueue.add({ label: 'low' }, { priority: 0 });
		await priorityQueue.add({ label: 'high' }, { priority: 10 });
		priorityQueue.process(job => {
			processed.push(job.data.label);
			return job.data.label;
		});
		await flushQueueEvents();
		assert.deepEqual(processed, []);
		priorityQueue.start();
		await idle;
		assert.deepEqual(processed, ['low', 'high']);

		const gate = Promise.withResolvers<void>();
		const welcomeProcessed: string[] = [];
		const welcomeQueue = registry.get('welcome', { concurrency: 1 });
		welcomeQueue.process(async job => {
			welcomeProcessed.push(job.data.userId);
			if (welcomeProcessed.length === 1) await gate.promise;
			return `done:${job.data.userId}`;
		});
		await welcomeQueue.add({ userId: 'first' });
		await welcomeQueue.add({ userId: 'second' });
		await flushQueueEvents();
		welcomeQueue.close();
		assert.throws(() => welcomeQueue.add({ userId: 'third' }), /closed/);
		assert.throws(() => welcomeQueue.start(), /closed/);
		gate.resolve();
		await flushQueueEvents();
		assert.deepEqual(welcomeProcessed, ['first']);
		assert.equal(welcomeQueue.counts().waiting, 1);
		await registry.close();
	});

	test('isolates sync and async listener errors and supports once listeners', async () => {
		const reported: { event: string; error: unknown }[] = [];
		const registry = createQueues({
			driver: memory({ reportListenerError: (event, error) => reported.push({ event, error }) }),
		});
		const queue = registry.get('welcome');
		const events: string[] = [];
		const onceResults: string[] = [];

		queue.process(job => `welcome:${job.data.userId}`);
		queue.on('completed', () => {
			throw new Error('sync listener failed');
		});
		queue.on('completed', async () => {
			throw new Error('async listener failed');
		});
		queue.on('completed', () => events.push('third'));
		queue.once('completed', payload => onceResults.push(payload.result));

		const idle = waitForEvent(queue, 'idle');
		const first = await queue.add({ userId: 'user-1' });
		await queue.add({ userId: 'user-2' });
		await idle;
		await flushQueueEvents();

		assert.equal(first.status, 'completed');
		assert.deepEqual(events, ['third', 'third']);
		assert.deepEqual(onceResults, ['welcome:user-1']);
		assert.equal(reported.length, 4);
		await registry.close();
	});

	test('warns when retryDelay cannot schedule retries', async () => {
		const originalEmitWarning = process.emitWarning;
		const warnings: { warning: string | Error; options?: ErrorOptions & { code?: string } }[] = [];
		process.emitWarning = ((warning: string | Error, options?: ErrorOptions & { code?: string }) => {
			warnings.push({ options, warning });
			return true;
		}) as typeof process.emitWarning;

		try {
			const registry = createQueues({ driver: memory() });
			const queue = registry.get('welcome', { retryDelay: '5s' });
			await queue.add({ userId: 'user-1' }, { retryDelay: '1s' });
			await registry.close();
		} finally {
			process.emitWarning = originalEmitWarning;
		}

		assert.deepEqual(
			warnings.map(entry => entry.options?.code),
			['SLIPHER_QUEUE_RETRY_DELAY_NO_RETRIES', 'SLIPHER_QUEUE_RETRY_DELAY_NO_RETRIES'],
		);
	});
});

describe('decorated queues', () => {
	test('registers decorated handlers with instance this binding and rejects multiple @Process methods', async () => {
		const events: string[] = [];
		const workerEvents: string[] = [];
		let receivedClient: object | undefined;

		class MailProcessor {
			prefix = 'sent';

			handle(job: QueueJobOf<'mail'>, client?: object) {
				receivedClient = client;
				return `${this.prefix}:${job.data.email}`;
			}

			completed(payload: { job: QueueJobOf<'mail'>; result: string }) {
				events.push(payload.result);
			}

			active(payload: { job: QueueJobOf<'mail'> }) {
				workerEvents.push(payload.job.name);
			}
		}
		Processor('mail')(MailProcessor);
		Process()(MailProcessor.prototype, 'handle');
		OnQueueEvent('completed')(MailProcessor.prototype, 'completed');
		OnWorkerEvent('active')(MailProcessor.prototype, 'active');

		const registry = createQueues({ driver: memory(), processors: [MailProcessor] });
		const completed = waitForEvent(registry.get('mail'), 'completed');
		const job = await registry.get('mail').add('send', { email: 'hi@example.com' });
		const completedPayload = await completed;

		assert.equal(completedPayload.job, job);
		assert.equal(completedPayload.result, 'sent:hi@example.com');
		assert.equal(receivedClient, undefined);
		assert.deepEqual(events, ['sent:hi@example.com']);
		assert.deepEqual(workerEvents, ['send']);
		await registry.close();

		class BadProcessor {
			one() {}
			two() {}
		}
		Processor('welcome')(BadProcessor);
		Process()(BadProcessor.prototype, 'one');
		Process()(BadProcessor.prototype, 'two');
		assert.throws(
			() => createQueues({ driver: memory(), processors: [BadProcessor] }),
			/declare exactly one @Process\(\) handler/,
		);
	});

	test('get(name) without options reuses an optioned queue without fingerprint conflict', () => {
		const registry = createQueues({ driver: memory() });
		const optioned = registry.get('welcome', { attempts: 3 });
		assert.equal(registry.get('welcome'), optioned);
		assert.equal(registry.get('welcome', { attempts: 3 }), optioned);
		assert.throws(() => registry.get('welcome', { attempts: 4 }), /different options/);
		registry.get('dynamic');
		assert.throws(() => registry.get('dynamic', { attempts: 2 }), /different options/);
	});
});

describe('queues plugin', () => {
	test('resolves processors eagerly, binds client on setup and late registration, and exposes read-only client extension', async () => {
		let resolved = false;
		const receivedClients: unknown[] = [];

		class MailProcessor {
			handle(job: QueueJobOf<'mail'>, client: object) {
				receivedClients.push(client);
				return `sent:${job.data.email}`;
			}
		}
		class LateProcessor {
			handle(_job: QueueJobOf<'welcome'>, client: object) {
				receivedClients.push(client);
				return 'late';
			}
		}
		Processor('mail')(MailProcessor);
		Process()(MailProcessor.prototype, 'handle');
		Processor('welcome')(LateProcessor);
		Process()(LateProcessor.prototype, 'handle');

		const plugin = queues({
			driver: memory(),
			processors: [MailProcessor],
			resolve(target) {
				resolved = true;
				return new target();
			},
		});
		const queue = plugin.registry.get('mail');
		const completed = waitForEvent(queue, 'completed');
		const job = await queue.add('send', { email: 'hi@example.com' });
		await flushQueueEvents();
		assert.equal(resolved, true);
		assert.equal(job.status, 'waiting');
		assert.deepEqual(receivedClients, []);

		const bot = await createMockBot({ plugins: [plugin] });
		assert.equal((await completed).result, 'sent:hi@example.com');
		assert.equal(plugin.name, '@slipher/queues');
		assert.equal(plugin.ctx?.queues({}, bot.client), plugin.registry);
		assert.equal(bot.client.queues, plugin.registry);
		assert.equal(Object.getOwnPropertyDescriptor(bot.client, 'queues')?.writable, false);

		await plugin.registry.register({ processors: [LateProcessor] });
		const lateDone = waitForEvent(plugin.registry.get('welcome'), 'completed');
		await plugin.registry.get('welcome').add({ userId: 'u1' });
		await lateDone;
		assert.deepEqual(receivedClients, [bot.client, bot.client]);

		await bot.close();
		assert.equal(bot.client.queues, plugin.registry);
		assert.throws(() => plugin.registry.get('welcome'), /closed/);
	});

	test('does not initialize the driver when teardown wins an asynchronous processor attachment race', async () => {
		const attachment = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let setupCalled = false;

		class MailProcessor {
			handle() {
				return 'sent';
			}
		}
		Processor('mail')(MailProcessor);
		Process()(MailProcessor.prototype, 'handle');

		const driver = memory();
		driver.setup = () => {
			setupCalled = true;
		};
		const plugin = queues({ driver, processors: [MailProcessor] });
		const queue = plugin.registry.get('mail');
		queue.process = async () => {
			started.resolve();
			await attachment.promise;
			return queue;
		};
		const client = new Client({ plugins: definePlugins(plugin) });

		const setup = plugin.setup?.(client);
		await started.promise;
		await plugin.teardown?.(client);
		attachment.resolve();

		await expect(setup).rejects.toThrow('@slipher/queues registry is closed.');
		assert.equal(setupCalled, false);
	});
});
