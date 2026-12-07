import { ApiHandler } from 'seyfert';
import { assert, describe, test, vi } from 'vitest';
import type { RestContext } from '../src/contexts';
import { SlidingWindow } from '../src/gates';
import { ProxyError } from '../src/protocol';
import { RequestScheduler } from '../src/scheduler';
import { deferred } from './helpers.mts';

function context(key: string, gate = new SlidingWindow(50, 1_000)): RestContext {
	return {
		key,
		gate,
		rest: new ApiHandler({ token: key, workerProxy: false }),
		override: false,
		token: key,
		activeRequests: 0,
		lastUsedAt: Date.now(),
	};
}

function thrown(callback: () => unknown): unknown {
	try {
		callback();
	} catch (error) {
		return error;
	}
	throw new Error('Expected callback to throw.');
}

describe('proactive gates', () => {
	test('SlidingWindow enforces deterministic sliding capacity, explicit retry delays, and expiry', () => {
		const gate = new SlidingWindow(2, 1_000);
		gate.record(0);
		gate.record(1);
		assert.equal(gate.occupancy(999), 2);
		assert.equal(gate.blockedFor(999), 1);
		assert.equal(gate.blockedFor(1_000), 0);
		assert.equal(gate.occupancy(1_000), 1);

		const retryGate = new SlidingWindow(50, 1_000);
		retryGate.blockFor(250, 1_000);
		assert.equal(retryGate.blockedFor(1_100), 150);
		assert.equal(retryGate.blockedFor(1_250), 0);

		const budget = new SlidingWindow(2, 10_000);
		budget.record(100);
		budget.record(200);
		budget.record(300);
		assert.equal(budget.remaining(200), 0);
		assert.equal(budget.blockedFor(300), 9_900);
		assert.equal(budget.remaining(10_100), 0);
		assert.equal(budget.blockedFor(10_100), 100);
		assert.equal(budget.remaining(10_200), 1);
	});

	test('RequestScheduler enforces admission capacity, queue timeout, and per-token fairness', async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(1_000);
			const blocked = new SlidingWindow(1, 1_000);
			blocked.record(Date.now());
			const timeoutScheduler = new RequestScheduler(1, 10, new SlidingWindow(10, 1_000), () => {});
			const queued = timeoutScheduler
				.submitReserved(timeoutScheduler.reserve('queued'), {
					requestId: 'queued',
					context: context('blocked', blocked),
					run: async () => undefined,
				})
				.catch(error => error);

			const overload = thrown(() => timeoutScheduler.reserve('overloaded'));
			assert.instanceOf(overload, ProxyError);
			assert.equal(overload.code, 'PROXY_OVERLOADED');
			await vi.advanceTimersByTimeAsync(10);
			const timeout = await queued;
			assert.instanceOf(timeout, ProxyError);
			assert.equal(timeout.code, 'PROXY_QUEUE_TIMEOUT');

			const fairnessGate = new SlidingWindow(1, 1_000);
			fairnessGate.record(Date.now());
			const fairnessScheduler = new RequestScheduler(2, 2_000, new SlidingWindow(10, 1_000), () => {});
			const dispatched: string[] = [];
			const blockedWork = fairnessScheduler.submitReserved(fairnessScheduler.reserve('blocked'), {
				requestId: 'blocked',
				context: context('first', fairnessGate),
				run: async () => dispatched.push('blocked'),
			});
			const independent = fairnessScheduler.submitReserved(fairnessScheduler.reserve('independent'), {
				requestId: 'independent',
				context: context('second'),
				run: async () => dispatched.push('independent'),
			});

			await independent;
			assert.deepEqual(dispatched, ['independent']);
			await vi.advanceTimersByTimeAsync(1_000);
			await blockedWork;
			assert.deepEqual(dispatched, ['independent', 'blocked']);
		} finally {
			vi.useRealTimers();
		}
	});

	test('RequestScheduler counts in-flight work against admission and drains admitted entries', async () => {
		const held = deferred<void>();
		const scheduler = new RequestScheduler(1, 1_000, new SlidingWindow(10, 1_000), () => {});
		const first = scheduler.submitReserved(scheduler.reserve('first'), {
			requestId: 'first',
			context: context('token'),
			run: () => held.promise,
		});
		assert.equal(scheduler.inFlightCount, 1);
		assert.equal(scheduler.admittedCount, 1);
		const overload = thrown(() => scheduler.reserve('second'));
		assert.instanceOf(overload, ProxyError);
		assert.equal(overload.code, 'PROXY_OVERLOADED');

		scheduler.startDraining();
		const draining = thrown(() => scheduler.reserve('new'));
		assert.instanceOf(draining, ProxyError);
		assert.equal(draining.code, 'PROXY_DRAINING');

		held.resolve();
		await first;
	});
});
