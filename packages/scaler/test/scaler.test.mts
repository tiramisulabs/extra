import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SeyfertScaler } from '../src/scaler';
import type {
	AllocationIdentity,
	ConnectedScalerHost,
	LogicalWorker,
	ObservedWorker,
	PlacementLocation,
	RemoteWorkerLaunch,
	ShardTopology,
} from '../src/types';

class FakeMaster extends EventEmitter {
	readonly hostMap = new Map<string, ConnectedScalerHost>();
	readonly calls: string[] = [];

	get hosts() {
		return this.hostMap as ReadonlyMap<string, ConnectedScalerHost>;
	}

	async listen() {
		this.calls.push('listen');
	}

	async close() {
		this.calls.push('close');
	}

	async launch(
		target: PlacementLocation,
		workerId: number,
		identity: AllocationIdentity,
		topology: ShardTopology,
		_launch: RemoteWorkerLaunch,
	) {
		this.calls.push(`launch:${workerId}:${target.hostId}:${identity.slot}`);
		const host = this.hostMap.get(target.hostId)!;
		(host.observed as ObservedWorker[]).push({
			workerId,
			identity: { ...identity },
			topology: { ...topology },
			ready: true,
		});
	}

	async stop(target: PlacementLocation, workerId: number, identity: AllocationIdentity) {
		this.calls.push(`stop:${workerId}:${target.hostId}:${identity.slot}`);
		const host = this.hostMap.get(target.hostId);
		if (!host) throw new Error(`Host ${target.hostId} is unavailable`);
		const observed = host.observed as ObservedWorker[];
		const index = observed.findIndex(
			worker => worker.workerId === workerId && worker.identity.token === identity.token,
		);
		if (index === -1) throw new Error('Worker is unavailable');
		observed.splice(index, 1);
	}

	async postMessage(_target: PlacementLocation, workerId: number, _identity: AllocationIdentity, body: unknown) {
		this.calls.push(`post:${workerId}:${JSON.stringify(body)}`);
	}

	disconnect(hostId: string) {
		const host = this.hostMap.get(hostId)!;
		this.hostMap.delete(hostId);
		this.emit('hostDisconnected', { ...host.descriptor });
	}

	workerExit(hostId: string, workerId: number, identity: AllocationIdentity) {
		const current = this.hostMap.get(hostId)!;
		const observed = current.observed as ObservedWorker[];
		const index = observed.findIndex(value => value.workerId === workerId && value.identity.token === identity.token);
		if (index !== -1) observed.splice(index, 1);
		this.emit('workerExit', workerId, identity, 1, null, {
			hostId,
			bootId: current.descriptor.bootId,
		});
	}

	workerReady(hostId: string, workerId: number, identity: AllocationIdentity, topology: ShardTopology) {
		const current = this.hostMap.get(hostId)!;
		(current.observed as ObservedWorker[]).push({ workerId, identity, topology, ready: true });
		this.emit('workerReady', workerId, identity, topology, { hostId, bootId: current.descriptor.bootId }, true);
	}
}

class HangingLaunchMaster extends FakeMaster {
	private launchCount = 0;

	constructor(private readonly hangAfter = 0) {
		super();
	}

	override async launch(
		target: PlacementLocation,
		workerId: number,
		identity: AllocationIdentity,
		topology: ShardTopology,
		launch: RemoteWorkerLaunch,
	) {
		if (this.launchCount++ < this.hangAfter) return super.launch(target, workerId, identity, topology, launch);
		this.calls.push(`launch:${workerId}:${target.hostId}:${identity.slot}`);
		const current = this.hostMap.get(target.hostId)!;
		(current.observed as ObservedWorker[]).push({
			workerId,
			identity: { ...identity },
			topology: { ...topology },
			ready: false,
		});
		await new Promise<void>(() => undefined);
	}
}

class LateRejectingLaunchMaster extends FakeMaster {
	readonly launchStarted: Promise<void>;
	private markLaunchStarted!: () => void;
	private rejectLaunch?: (error: Error) => void;

	constructor() {
		super();
		this.launchStarted = new Promise(resolve => (this.markLaunchStarted = resolve));
	}

	override launch(
		target: PlacementLocation,
		workerId: number,
		identity: AllocationIdentity,
		topology: ShardTopology,
		_launch: RemoteWorkerLaunch,
	) {
		this.calls.push(`launch:${workerId}:${target.hostId}:${identity.slot}`);
		const current = this.hostMap.get(target.hostId)!;
		(current.observed as ObservedWorker[]).push({
			workerId,
			identity: { ...identity },
			topology: { ...topology },
			ready: false,
		});
		const launch = new Promise<void>((_resolve, reject) => (this.rejectLaunch = reject));
		this.markLaunchStarted();
		return launch;
	}

	failLaunch() {
		this.rejectLaunch?.(new Error('late launch failure'));
	}
}

class RejectingNextLaunchMaster extends FakeMaster {
	private rejectNext = false;

	failNextLaunch() {
		this.rejectNext = true;
	}

	override async launch(
		target: PlacementLocation,
		workerId: number,
		identity: AllocationIdentity,
		topology: ShardTopology,
		launch: RemoteWorkerLaunch,
	) {
		await super.launch(target, workerId, identity, topology, launch);
		if (!this.rejectNext) return;
		this.rejectNext = false;
		throw new Error('launch rejected');
	}
}

const worker: LogicalWorker = { workerId: 0, shardStart: 0, shardEnd: 1, totalShards: 1 };
const fastWait = { interval: 1 } as const;

function host(hostId: string, observed: ObservedWorker[] = [], maxWorkers = 1): ConnectedScalerHost {
	return {
		descriptor: { hostId, bootId: `${hostId}-boot`, maxWorkers },
		connectedAt: hostId === 'a' ? 1 : 2,
		lastSeenAt: 1,
		observed,
	};
}

function createLaunch({ worker: value }: { worker: Readonly<LogicalWorker> }) {
	return {
		workerData: {
			intents: 1,
			token: 'discord-token',
			path: '/worker.js',
			shards: Array.from({ length: value.shardEnd - value.shardStart }, (_, index) => value.shardStart + index),
			totalShards: value.totalShards,
			totalWorkers: 1,
			mode: 'clusters' as const,
			workerId: value.workerId,
			debug: false,
			workerProxy: false,
			info: {
				url: 'wss://gateway.discord.gg',
				shards: value.totalShards,
				session_start_limit: { total: 1, remaining: 1, reset_after: 1, max_concurrency: 1 },
			},
			compress: false,
			resharding: false,
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('SeyfertScaler', () => {
	it('launches, publishes BOT_READY, performs rolling handoff, and detaches listeners on stop(false)', async () => {
		const master = new FakeMaster();
		master.hostMap.set('a', host('a'));
		const scaler = new SeyfertScaler({ master, workers: [worker], createLaunch, startupTimeoutMs: 1_000 });
		const assignmentStates: string[] = [];
		const messages = vi.fn();
		scaler.on('assignment', assignment => assignmentStates.push(assignment.state));
		scaler.on('workerMessage', messages);

		await scaler.start();
		const first = scaler.assignments.get(0)!;
		expect(first.state).toBe('routed');
		expect(assignmentStates).toEqual(['launching', 'routed']);
		expect(master.calls.slice(0, 3).map(call => call.split(':')[0])).toEqual(['listen', 'launch', 'post']);

		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
		await scaler.handoff(0, { hostId: 'a', bootId: 'a-boot' });
		const lifecycle = master.calls.filter(call => call.startsWith('launch:') || call.startsWith('stop:'));
		expect(lifecycle.map(call => call.split(':')[0])).toEqual(['launch', 'stop', 'launch']);
		expect(slotOf(lifecycle[1]!)).toBe(slotOf(lifecycle[0]!));
		expect(slotOf(lifecycle[2]!)).not.toBe(slotOf(lifecycle[0]!));

		const current = scaler.assignments.get(0)!;
		if (current.state !== 'routed') throw new Error('Expected routed worker');
		expect(master.listenerCount('workerMessage')).toBe(1);
		await scaler.stop(false);
		for (const event of ['workerReady', 'workerExit', 'workerMessage', 'hostDisconnected', 'hostSnapshot']) {
			expect(master.listenerCount(event)).toBe(0);
		}
		master.emit('workerMessage', 0, current.identity, { after: 'stop' }, current.placement);
		expect(messages).not.toHaveBeenCalled();
		expect(master.calls).not.toContain('close');
	});

	it('rejects resharding launch config before contacting agents and rejects assign() on routed workers', async () => {
		const badMaster = new FakeMaster();
		badMaster.hostMap.set('a', host('a'));
		const badScaler = new SeyfertScaler({
			master: badMaster,
			workers: [worker],
			startupTimeoutMs: 1_000,
			createLaunch: input => {
				const value = createLaunch(input);
				value.workerData.resharding = true;
				return value;
			},
		});
		await expect(badScaler.start()).rejects.toThrow('does not support workerData.resharding=true');
		expect(badMaster.calls.some(call => call.startsWith('launch:'))).toBe(false);
		await badScaler.stop(false);

		const master = new FakeMaster();
		master.hostMap.set('a', host('a'));
		const scaler = new SeyfertScaler({ master, workers: [worker], createLaunch, startupTimeoutMs: 1_000 });
		await scaler.start();
		await expect(scaler.assign(0)).rejects.toThrow('use handoff() to move it');
		await scaler.stop(false);
	});

	it('adopts compatible ready, reconnecting, and still-launching observed workers', async () => {
		const readyMaster = new FakeMaster();
		readyMaster.hostMap.set(
			'a',
			host('a', [
				{
					workerId: 0,
					identity: { slot: 'existing', token: 'existing-token' },
					topology: { ...worker },
					ready: true,
				},
			]),
		);
		const readyScaler = new SeyfertScaler({
			master: readyMaster,
			workers: [worker],
			createLaunch,
			startupTimeoutMs: 1_000,
		});
		await readyScaler.start();
		expect(readyMaster.calls.some(call => call.startsWith('launch:'))).toBe(false);
		expect(readyScaler.assignments.get(0)).toMatchObject({
			state: 'routed',
			identity: { slot: 'existing', token: 'existing-token' },
		});
		await readyScaler.stop(false);

		vi.useFakeTimers();
		const reconnectMaster = new FakeMaster();
		const reconnectScaler = new SeyfertScaler({
			master: reconnectMaster,
			workers: [worker],
			createLaunch,
			startupTimeoutMs: 1_000,
		});
		const reconnectStart = reconnectScaler.start();
		setTimeout(() => {
			reconnectMaster.hostMap.set(
				'a',
				host('a', [
					{
						workerId: 0,
						identity: { slot: 'reconnected', token: 'reconnected-token' },
						topology: { ...worker },
						ready: true,
					},
				]),
			);
		}, 10);
		await vi.advanceTimersByTimeAsync(100);
		await reconnectStart;
		expect(reconnectMaster.calls.some(call => call.startsWith('launch:'))).toBe(false);
		await reconnectScaler.stop(false);

		const launchingMaster = new FakeMaster();
		const observed = {
			workerId: 0,
			identity: { slot: 'launching', token: 'launching-token' },
			topology: { ...worker },
			ready: false,
		};
		launchingMaster.hostMap.set('a', host('a', [observed]));
		setTimeout(() => (observed.ready = true), 10);
		const launchingScaler = new SeyfertScaler({
			master: launchingMaster,
			workers: [worker],
			createLaunch,
			startupTimeoutMs: 1_000,
			readinessTimeoutMs: 1_000,
		});
		const launchingStart = launchingScaler.start();
		await vi.advanceTimersByTimeAsync(100);
		await launchingStart;
		expect(launchingMaster.calls.some(call => call.startsWith('launch:'))).toBe(false);
		expect(launchingScaler.assignments.get(0)?.state).toBe('routed');
		await launchingScaler.stop(false);
	});

	it('requires opt-in for auto re-placement on host loss and supports manual or planned assign', async () => {
		let now = Date.now();
		vi.spyOn(Date, 'now').mockImplementation(() => (now += 6_000));

		const manualMaster = new FakeMaster();
		manualMaster.hostMap.set('a', host('a'));
		manualMaster.hostMap.set('b', host('b'));
		const manualScaler = new SeyfertScaler({
			master: manualMaster,
			workers: [worker],
			createLaunch,
			startupTimeoutMs: 1_000,
		});
		await manualScaler.start();
		manualMaster.disconnect('a');
		await vi.waitFor(() => expect(manualScaler.assignments.get(0)?.state).toBe('unassigned'), fastWait);
		expect(manualMaster.calls.filter(call => call.startsWith('launch:'))).toHaveLength(1);

		await expect(manualScaler.assign(0, { hostId: 'b', bootId: 'b-boot' })).resolves.toMatchObject({
			state: 'routed',
			placement: { hostId: 'b', bootId: 'b-boot' },
		});
		manualMaster.disconnect('b');
		await vi.waitFor(() => expect(manualScaler.assignments.get(0)?.state).toBe('unassigned'), fastWait);
		manualMaster.hostMap.set('b', host('b'));
		await expect(manualScaler.assign(0)).resolves.toMatchObject({ state: 'routed', placement: { hostId: 'b' } });
		await manualScaler.stop(false);

		const autoMaster = new FakeMaster();
		autoMaster.hostMap.set('a', host('a'));
		autoMaster.hostMap.set('b', host('b'));
		const autoScaler = new SeyfertScaler({
			master: autoMaster,
			workers: [worker],
			createLaunch,
			startupTimeoutMs: 1_000,
			autoRePlaceOnHostLoss: true,
		});
		await autoScaler.start();
		autoMaster.disconnect('a');
		await vi.waitFor(
			() => expect(autoMaster.calls.filter(call => call.startsWith('launch:'))).toHaveLength(2),
			fastWait,
		);
		expect(autoScaler.assignments.get(0)).toMatchObject({ state: 'routed', placement: { hostId: 'b' } });
		await autoScaler.stop(false);
	});

	it('accepts matching-slot local respawns and stops stale respawns after reassignment', async () => {
		const master = new FakeMaster();
		master.hostMap.set('a', host('a'));
		master.hostMap.set('b', host('b'));
		const scaler = new SeyfertScaler({ master, workers: [worker], createLaunch, startupTimeoutMs: 1_000 });
		await scaler.start();
		const current = scaler.assignments.get(0)!;
		if (current.state !== 'routed') throw new Error('Expected routed worker');

		master.workerExit('a', 0, current.identity);
		await vi.waitFor(() => expect(scaler.assignments.get(0)?.state).toBe('unassigned'), fastWait);
		const replacement = { slot: current.identity.slot, token: 'replacement-token' };
		master.workerReady('a', 0, replacement, worker);
		await vi.waitFor(
			() => expect(scaler.assignments.get(0)).toMatchObject({ state: 'routed', identity: replacement }),
			fastWait,
		);

		master.disconnect('a');
		await vi.waitFor(() => expect(scaler.assignments.get(0)?.state).toBe('unassigned'), fastWait);
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
		await scaler.assign(0, { hostId: 'b', bootId: 'b-boot' });

		master.hostMap.set('a', host('a'));
		const lateRespawn = { slot: replacement.slot, token: 'late-respawn-token' };
		master.workerReady('a', 0, lateRespawn, worker);
		const reconnected = master.hostMap.get('a')!;
		master.emit('hostSnapshot', reconnected.descriptor, reconnected.observed);

		await vi.waitFor(() => expect(master.calls).toContain(`stop:0:a:${lateRespawn.slot}`), fastWait);
		expect(scaler.assignments.get(0)).toMatchObject({ state: 'routed', placement: { hostId: 'b' } });
		await scaler.stop(false);
	});

	it('reconciles unassigned workers, aggregates partial capacity failures, and replans after launch failure', async () => {
		let now = Date.now();
		vi.spyOn(Date, 'now').mockImplementation(() => (now += 6_000));
		const workers: LogicalWorker[] = [
			{ workerId: 0, shardStart: 0, shardEnd: 1, totalShards: 2 },
			{ workerId: 1, shardStart: 1, shardEnd: 2, totalShards: 2 },
		];

		const fullMaster = new FakeMaster();
		fullMaster.hostMap.set('a', host('a', [], 2));
		fullMaster.hostMap.set('b', host('b', [], 2));
		const fullScaler = new SeyfertScaler({
			master: fullMaster,
			workers,
			createLaunch,
			placementStrategy: 'fill-first',
			startupTimeoutMs: 1_000,
		});
		await fullScaler.start();
		fullMaster.disconnect('a');
		await vi.waitFor(
			() => expect([...fullScaler.assignments.values()].every(a => a.state === 'unassigned')).toBe(true),
			fastWait,
		);
		await fullScaler.reconcile();
		expect([...fullScaler.assignments.values()].every(a => a.state === 'routed' && a.placement.hostId === 'b')).toBe(
			true,
		);
		await fullScaler.stop(false);

		const partialMaster = new FakeMaster();
		partialMaster.hostMap.set('a', host('a', [], 2));
		partialMaster.hostMap.set('b', host('b'));
		const partialScaler = new SeyfertScaler({
			master: partialMaster,
			workers,
			createLaunch,
			placementStrategy: 'fill-first',
			startupTimeoutMs: 1_000,
		});
		await partialScaler.start();
		partialMaster.disconnect('a');
		await vi.waitFor(
			() => expect([...partialScaler.assignments.values()].every(a => a.state === 'unassigned')).toBe(true),
			fastWait,
		);
		const partialError = await partialScaler.reconcile().catch(error => error);
		expect(partialError).toBeInstanceOf(AggregateError);
		expect(partialError.errors).toHaveLength(1);
		expect([...partialScaler.assignments.values()].filter(a => a.state === 'routed')).toHaveLength(1);
		await partialScaler.stop(false);

		const replanMaster = new RejectingNextLaunchMaster();
		replanMaster.hostMap.set('a', host('a', [], 2));
		replanMaster.hostMap.set('b', host('b'));
		const replanScaler = new SeyfertScaler({
			master: replanMaster,
			workers,
			createLaunch,
			placementStrategy: 'fill-first',
			startupTimeoutMs: 1_000,
		});
		await replanScaler.start();
		replanMaster.disconnect('a');
		await vi.waitFor(
			() => expect([...replanScaler.assignments.values()].every(a => a.state === 'unassigned')).toBe(true),
			fastWait,
		);
		replanMaster.failNextLaunch();
		const error = await replanScaler.reconcile().catch(reason => reason);
		expect(error).toBeInstanceOf(AggregateError);
		expect(error.errors).toHaveLength(1);
		expect(replanScaler.assignments.get(0)?.state).toBe('unassigned');
		expect(replanScaler.assignments.get(1)).toMatchObject({ state: 'routed', placement: { hostId: 'b' } });
		await replanScaler.stop(false);
	});

	it('stops a stale snapshot queued during a rejected assign and preserves exact recovery adoption', async () => {
		const master = new RejectingNextLaunchMaster();
		master.hostMap.set('a', host('a'));
		master.hostMap.set('b', host('b'));
		const scaler = new SeyfertScaler({ master, workers: [worker], createLaunch, startupTimeoutMs: 1_000 });
		await scaler.start();
		const original = scaler.assignments.get(0)!;
		if (original.state !== 'routed') throw new Error('Expected routed worker');
		master.disconnect('a');
		await vi.waitFor(() => expect(scaler.assignments.get(0)?.state).toBe('unassigned'), fastWait);
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);

		const staleIdentity = { slot: original.identity.slot, token: 'stale-respawn-token' };
		const reconnected = host('a', [{ workerId: 0, identity: staleIdentity, topology: { ...worker }, ready: true }]);
		master.hostMap.set('a', reconnected);
		master.failNextLaunch();
		const assignment = scaler.assign(0, { hostId: 'b', bootId: 'b-boot' });
		master.emit('hostSnapshot', reconnected.descriptor, reconnected.observed);

		await expect(assignment).rejects.toThrow('launch rejected');
		await vi.waitFor(() => expect(master.calls).toContain(`stop:0:a:${staleIdentity.slot}`), fastWait);
		expect(scaler.assignments.get(0)?.state).toBe('unassigned');

		const failedLaunch = master.calls.findLast(call => call.startsWith('launch:0:b:'))!;
		const recoveryIdentity = { slot: slotOf(failedLaunch), token: 'valid-recovery-token' };
		const target = master.hostMap.get('b')!;
		(target.observed as ObservedWorker[]).push({
			workerId: 0,
			identity: recoveryIdentity,
			topology: { ...worker },
			ready: true,
		});
		master.emit('hostSnapshot', target.descriptor, target.observed);

		await vi.waitFor(
			() =>
				expect(scaler.assignments.get(0)).toMatchObject({
					state: 'routed',
					placement: { hostId: 'b' },
					identity: recoveryIdentity,
				}),
			fastWait,
		);
		await scaler.stop(false);
	});

	it('cleans up abort listeners, launch-gate timers, hanging launches, and late rejections on stop or timeout', async () => {
		const hangingMaster = new HangingLaunchMaster();
		hangingMaster.hostMap.set('a', host('a'));
		const hangingScaler = new SeyfertScaler({
			master: hangingMaster,
			workers: [worker],
			createLaunch,
			startupTimeoutMs: 1_000,
			readinessTimeoutMs: 60_000,
		});
		const startTask = hangingScaler.start();
		await vi.waitFor(() => expect(hangingMaster.calls.some(call => call.startsWith('launch:'))).toBe(true), fastWait);
		await expect(hangingScaler.stop(false)).resolves.toBeUndefined();
		expect(hangingMaster.calls.some(call => call.startsWith('stop:'))).toBe(true);
		await expect(startTask).rejects.toThrow('Scaler stopped');
		expect(hangingScaler.state).toBe('stopped');

		const timeoutMaster = new HangingLaunchMaster(1);
		timeoutMaster.hostMap.set('a', host('a'));
		const timeoutScaler = new SeyfertScaler({
			master: timeoutMaster,
			workers: [worker],
			createLaunch,
			startupTimeoutMs: 1_000,
			readinessTimeoutMs: 10,
		});
		await timeoutScaler.start();
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
		const addListener = vi.spyOn(AbortSignal.prototype, 'addEventListener');
		const removeListener = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
		await expect(timeoutScaler.handoff(0, { hostId: 'a', bootId: 'a-boot' })).rejects.toThrow(
			'Worker 0 readiness timed out',
		);
		const added = addListener.mock.calls.filter(([type]) => type === 'abort').map(([, listener]) => listener);
		const removed = new Set(
			removeListener.mock.calls.filter(([type]) => type === 'abort').map(([, listener]) => listener),
		);
		expect(added.length).toBeGreaterThan(0);
		expect(added.every(listener => removed.has(listener))).toBe(true);
		await timeoutScaler.stop(false);
		vi.restoreAllMocks();

		const timerMaster = new FakeMaster();
		timerMaster.hostMap.set('a', host('a'));
		const timerScaler = new SeyfertScaler({
			master: timerMaster,
			workers: [worker],
			createLaunch,
			startupTimeoutMs: 1_000,
		});
		await timerScaler.start();
		vi.useFakeTimers();
		const handoffTask = timerScaler.handoff(0, { hostId: 'a', bootId: 'a-boot' });
		for (let index = 0; index < 5; index++) await Promise.resolve();
		expect(vi.getTimerCount()).toBe(1);
		const stopTimerTask = timerScaler.stop(false);
		await expect(handoffTask).rejects.toThrow('Scaler stopped');
		await expect(stopTimerTask).resolves.toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
		vi.useRealTimers();

		const lateMaster = new LateRejectingLaunchMaster();
		lateMaster.hostMap.set('a', host('a'));
		const createLaunchStarted = Promise.withResolvers<void>();
		const createLaunchBarrier = Promise.withResolvers<void>();
		const lateScaler = new SeyfertScaler({
			master: lateMaster,
			workers: [worker],
			startupTimeoutMs: 1_000,
			readinessTimeoutMs: 60_000,
			createLaunch: async input => {
				createLaunchStarted.resolve();
				await createLaunchBarrier.promise;
				return createLaunch(input);
			},
		});
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			const lateStart = lateScaler.start();
			await createLaunchStarted.promise;
			const stopLate = lateScaler.stop(false);
			createLaunchBarrier.resolve();
			await lateMaster.launchStarted;
			await expect(lateStart).rejects.toThrow('Scaler stopped');
			await stopLate;
			lateMaster.failLaunch();
			await new Promise(resolve => setImmediate(resolve));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});
});

function slotOf(call: string) {
	return call.split(':').slice(3).join(':');
}
