import type { VoicePlaybackSource } from '@slipher/voice';
import { describe, expect, test, vi } from 'vitest';
import { GuildPlayer, type GuildPlayerActions, type GuildPlayerController } from '../src/player';
import type {
	GuildPlayerState,
	MediaProviderOpenContext,
	MediaResource,
	MediaTimeline,
	MediaTrack,
	PlayerCustomEvents,
	PlayerQueueItem,
	PlayerTrackEndReason,
} from '../src/types';

function track(identifier: string, timeline: MediaTimeline = FINITE_TIMELINE): MediaTrack {
	return Object.freeze({ provider: 'test', identifier, title: identifier, timeline });
}

function createHarness(voiceAvailable = true, historyLimit = 100) {
	const opens: OpenRecord[] = [];
	const playbacks: FakePlayback[] = [];
	const events: EventRecord[] = [];
	const destroyed = vi.fn();
	const actions: GuildPlayerActions = {
		open: vi.fn(async (media, context) => {
			const source = new ControlledSource();
			const resource = {
				packets: source,
				close: vi.fn(async () => source.close()),
			};
			opens.push({ media, context, source, resource });
			return resource;
		}),
		play: vi.fn(source => {
			const playback = new FakePlayback(source);
			playbacks.push(playback);
			return playback.playback;
		}),
		emit: (name, ...args) =>
			events.push({ name, args, state: controller?.player.state, current: controller?.player.current }),
		onDestroy: destroyed,
	};
	let controller: GuildPlayerController | undefined;
	controller = GuildPlayer.create(GUILD_ID, actions, voiceAvailable, historyLimit);
	return { actions, controller, destroyed, events, opens, player: controller.player, playbacks };
}

async function flushWork(iterations = 12): Promise<void> {
	for (let index = 0; index < iterations; index++) await Promise.resolve();
}

describe('GuildPlayer', () => {
	test('serializes enqueue, inserts batches at position, exposes defensive snapshots, and advances on completion', async () => {
		const harness = createHarness();
		const [firstItem, secondItem] = await harness.player.enqueue([track('first'), track('second')]);
		expect(harness.player.current).toBe(firstItem);
		const snapshot = harness.player.queue;
		expect(snapshot).toEqual([secondItem]);
		const inserted = await harness.player.enqueue([track('next'), track('after-next')], { position: 0 });
		expect(harness.player.queue.map(item => item.track.identifier)).toEqual(['next', 'after-next', 'second']);
		expect(harness.player.queue.slice(0, 2)).toEqual(inserted);
		await harness.player.clear();
		expect(snapshot).toEqual([secondItem]);

		await harness.player.enqueue(track('final'));
		await flushWork();
		harness.playbacks[0]!.finish();
		await flushWork();
		expect(harness.player.current?.track.identifier).toBe('final');
		expect(harness.opens).toHaveLength(2);
		expect(trackEndReasons(harness.events)).toEqual(['finished']);
	});

	test('validates boundary arguments and owns immutable track snapshots without freezing callers', async () => {
		const harness = createHarness(false);
		await expect(harness.player.enqueue([])).rejects.toMatchObject({ code: 'PLAYER_INVALID_ARGUMENT' });
		await expect(harness.player.enqueue({} as MediaTrack)).rejects.toMatchObject({ code: 'PLAYER_INVALID_ARGUMENT' });
		await expect(
			harness.player.enqueue(track('invalid-timeline', { kind: 'finite', durationMs: Number.NaN, seekable: true })),
		).rejects.toMatchObject({ code: 'PLAYER_INVALID_ARGUMENT' });

		const timeline = { kind: 'finite', durationMs: 10_000, seekable: true } as const;
		const input: MediaTrack = { provider: 'test', identifier: 'before', title: 'Before', timeline };
		const item = await harness.player.enqueue(input);
		(input as { identifier: string }).identifier = 'after';
		(timeline as { seekable: boolean }).seekable = false;
		expect(item.track).not.toBe(input);
		expect(item.track.identifier).toBe('before');
		expect(item.track.timeline).toEqual({ kind: 'finite', durationMs: 10_000, seekable: true });
		expect(Object.isFrozen(item.track)).toBe(true);
		expect(Object.isFrozen(item.track.timeline)).toBe(true);

		await expect(harness.player.enqueue(track('before'), { position: -1 })).rejects.toMatchObject({
			code: 'PLAYER_INVALID_ARGUMENT',
		});
		await expect(harness.player.enqueue(track('after'), { position: 2 })).rejects.toMatchObject({
			code: 'PLAYER_INVALID_ARGUMENT',
		});
		await expect(harness.player.skip(0)).rejects.toMatchObject({ code: 'PLAYER_INVALID_ARGUMENT' });
		await expect(harness.player.skip(2)).rejects.toMatchObject({ code: 'PLAYER_INVALID_ARGUMENT' });
		await expect(harness.player.move(item.id, 1)).rejects.toMatchObject({ code: 'PLAYER_INVALID_ARGUMENT' });
		await expect(harness.player.setRepeat('invalid' as never)).rejects.toMatchObject({
			code: 'PLAYER_INVALID_ARGUMENT',
		});
	});

	test('skip and stop bypass repeat, drop requested pending counts, and handle unavailable voice cleanly', async () => {
		const harness = createHarness();
		await expect(harness.player.skip()).resolves.toBeUndefined();
		await harness.player.setRepeat('track');
		await harness.player.enqueue([track('first'), track('second'), track('third'), track('fourth')]);
		await harness.player.skip(3);
		expect(harness.player.current?.track.identifier).toBe('fourth');
		expect(harness.player.queue).toEqual([]);
		expect(harness.player.history.map(entry => entry.item.track.identifier)).toEqual(['first']);
		await harness.player.stop();
		expect(harness.player.current).toBeNull();
		expect(trackEndReasons(harness.events)).toEqual(['skipped', 'stopped']);

		const offline = createHarness(false);
		await offline.player.enqueue([track('a'), track('b'), track('c')]);
		await offline.player.skip(2);
		expect(offline.player.current).toBeNull();
		expect(offline.player.queue.map(item => item.track.identifier)).toEqual(['c']);
		expect(offline.player.history).toEqual([]);
		expect(offline.player.state).toEqual({ status: 'waiting', reason: 'voice-unavailable' });
	});

	test('keeps bounded frozen history snapshots and emits terminal snapshots before track/queue end', async () => {
		const harness = createHarness(true, 2);
		const items = await harness.player.enqueue([track('first'), track('second'), track('third')], {
			metadata: { payload: new Uint8Array(1_024) },
		});
		await flushWork();
		harness.playbacks[0]!.finish();
		await flushWork();
		await harness.player.skip();
		await harness.player.stop();

		const history = harness.player.history;
		expect(history.map(entry => [entry.item.track.identifier, entry.reason])).toEqual([
			['second', 'skipped'],
			['third', 'stopped'],
		]);
		expect(history[0]!.item).not.toBe(items[1]);
		expect(history[0]!.item.metadata).toBeUndefined();
		expect(Object.isFrozen(history)).toBe(true);
		expect(Object.isFrozen(history[0])).toBe(true);
		expect(Object.isFrozen(history[0]!.item)).toBe(true);
		expect(harness.player.previous).toBe(history.at(-1));
		await harness.player.clearHistory();
		expect(harness.player.history).toEqual([]);
		expect(harness.player.previous).toBeNull();

		const terminal = createHarness();
		await terminal.player.enqueue(track('only'));
		await flushWork();
		terminal.playbacks[0]!.finish();
		await flushWork();
		const names = terminal.events.map(event => event.name);
		expect(names.indexOf('playerTrackEnd')).toBeLessThan(names.indexOf('playerQueueEnd'));
		const ended = terminal.events.find(event => event.name === 'playerTrackEnd');
		expect(ended?.state).toEqual({ status: 'idle' });
		expect(ended?.current).toBeNull();
	});

	test('tracks finite position across seeks, hides live position, and applies track/queue repeat naturally', async () => {
		const finite = createHarness();
		await finite.player.enqueue(track('finite'));
		expect(finite.player.positionMs).toBe(0);
		await flushWork();
		finite.playbacks[0]!.advance(1_250);
		expect(finite.player.positionMs).toBe(1_250);
		await finite.player.seek(3_000);
		expect(finite.player.positionMs).toBe(3_000);
		await flushWork();
		finite.playbacks[1]!.advance(250);
		expect(finite.player.positionMs).toBe(3_250);
		finite.playbacks[1]!.finish();
		await flushWork();
		expect(finite.player.positionMs).toBeNull();

		const live = createHarness();
		await live.player.enqueue(track('radio', { kind: 'live' }));
		await flushWork();
		live.playbacks[0]!.advance(5_000);
		expect(live.player.positionMs).toBeNull();

		const trackRepeat = createHarness();
		await trackRepeat.player.setRepeat('track');
		await trackRepeat.player.enqueue(track('first'));
		await flushWork();
		trackRepeat.playbacks[0]!.finish();
		await flushWork();
		expect(trackRepeat.player.current?.track.identifier).toBe('first');
		expect(trackRepeat.opens).toHaveLength(2);

		const queueRepeat = createHarness();
		await queueRepeat.player.setRepeat('queue');
		await queueRepeat.player.enqueue([track('first'), track('second')]);
		await flushWork();
		queueRepeat.playbacks[0]!.finish();
		await flushWork();
		expect(queueRepeat.player.current?.track.identifier).toBe('second');
		expect(queueRepeat.player.queue.map(item => item.track.identifier)).toEqual(['first']);
	});

	test('clear, stop, and remove transition an unavailable waiting queue to idle and end it once', async () => {
		for (const operation of ['clear', 'stop', 'remove'] as const) {
			const harness = createHarness(false);
			const item = await harness.player.enqueue(track('waiting'));
			if (operation === 'clear') {
				await harness.player.clear();
				await harness.player.clear();
			} else if (operation === 'stop') {
				await harness.player.stop();
			} else {
				await harness.player.remove(item.id);
			}
			expect(harness.player.state).toEqual({ status: 'idle' });
			expect(harness.player.queue).toEqual([]);
			expect(harness.events.filter(event => event.name === 'playerQueueEnd')).toHaveLength(1);
		}
	});

	test('finite pause gates new, pending, and loading pulls until resume', async () => {
		const harness = createHarness();
		await harness.player.enqueue(track('finite'));
		await flushWork();
		const iterator = harness.playbacks[0]!.source[Symbol.asyncIterator]();

		// Pending pull before pause
		let delivered = false;
		const pending = iterator.next().then(result => {
			delivered = true;
			return result;
		});
		await harness.player.pause();
		harness.opens[0]!.source.push(Uint8Array.of(1));
		await flushWork();
		expect(delivered).toBe(false);
		await harness.player.resume();
		await expect(pending).resolves.toEqual({ done: false, value: Uint8Array.of(1) });

		// New pull while paused
		await harness.player.pause();
		let pulled = false;
		const gated = iterator.next().then(result => {
			pulled = true;
			return result;
		});
		harness.opens[0]!.source.push(Uint8Array.of(2));
		await flushWork();
		expect(pulled).toBe(false);
		await harness.player.resume();
		await expect(gated).resolves.toEqual({ done: false, value: Uint8Array.of(2) });

		// Pause while loading
		const deferred = Promise.withResolvers<MediaResource>();
		const loading = createHarness();
		vi.mocked(loading.actions.open).mockReturnValueOnce(deferred.promise);
		await loading.player.enqueue(track('slow'));
		await loading.player.pause();
		expect(loading.player.state.status).toBe('paused');
		deferred.resolve(createResource());
		await flushWork();
		expect(loading.player.state.status).toBe('paused');
		await loading.player.resume();
		expect(loading.player.state.status).toBe('playing');
	});

	test('live pause closes or aborts open resources and resume reopens at the live edge', async () => {
		const active = createHarness();
		await active.player.enqueue(track('radio', { kind: 'live' }));
		await flushWork();
		await active.player.pause();
		expect(active.opens[0]!.resource.close).toHaveBeenCalledOnce();
		expect(active.player.state.status).toBe('paused');
		await active.player.resume();
		await flushWork();
		expect(active.opens).toHaveLength(2);
		expect(active.opens[1]!.context.startAtMs).toBeUndefined();
		expect(active.events.filter(event => event.name === 'playerTrackStart')).toHaveLength(1);

		const deferred = Promise.withResolvers<MediaResource>();
		const pending = createHarness();
		let signal: AbortSignal | undefined;
		vi.mocked(pending.actions.open).mockImplementationOnce(async (_media, context) => {
			signal = context.signal;
			return deferred.promise;
		});
		await pending.player.enqueue(track('radio', { kind: 'live' }));
		await pending.player.pause();
		expect(signal?.aborted).toBe(true);
		const stale = createResource();
		deferred.resolve(stale);
		await flushWork();
		expect(stale.close).toHaveBeenCalledOnce();
		await pending.player.resume();
		await flushWork();
		expect(pending.opens).toHaveLength(1);
		expect(pending.player.state.status).toBe('playing');
	});

	test('seek rejects live timelines and reopens seekable or loading media without duplicate starts', async () => {
		const live = createHarness();
		await live.player.enqueue(track('radio', { kind: 'live' }));
		await expect(live.player.seek(100)).rejects.toMatchObject({ code: 'PLAYER_OPERATION_UNSUPPORTED' });

		const finite = createHarness();
		await finite.player.enqueue(track('finite'));
		await flushWork();
		await finite.player.seek(1_500);
		expect(finite.opens[0]!.resource.close).toHaveBeenCalledOnce();
		expect(finite.opens[1]!.context.startAtMs).toBe(1_500);
		expect(finite.events.filter(event => event.name === 'playerTrackStart')).toHaveLength(1);

		const deferred = Promise.withResolvers<MediaResource>();
		const loading = createHarness();
		vi.mocked(loading.actions.open).mockReturnValueOnce(deferred.promise);
		await loading.player.enqueue(track('slow'));
		await loading.player.seek(2_000);
		await flushWork();
		expect(loading.opens).toHaveLength(1);
		expect(loading.opens[0]!.context.startAtMs).toBe(2_000);
		const stale = createResource();
		deferred.resolve(stale);
		await flushWork();
		expect(stale.close).toHaveBeenCalledOnce();
		expect(loading.events.filter(event => event.name === 'playerTrackStart')).toHaveLength(1);
	});

	test('fences late playback and open results across voice loss, sync open failure, stop, and destroy', async () => {
		const voiceLoss = createHarness();
		await voiceLoss.player.enqueue(track('first'));
		const second = await voiceLoss.player.enqueue(track('second'));
		await flushWork();
		const lost = voiceLoss.controller.setVoiceAvailable(false);
		voiceLoss.playbacks[0]!.fail(new Error('transport lost'));
		await lost;
		await flushWork();
		expect(voiceLoss.player.state).toEqual({ status: 'waiting', reason: 'voice-unavailable' });
		expect(trackEndReasons(voiceLoss.events)).toEqual(['connection-unavailable']);
		expect(voiceLoss.events.filter(event => event.name === 'playerTrackError')).toHaveLength(0);
		await voiceLoss.controller.setVoiceAvailable(true);
		expect(voiceLoss.player.current).toBe(second);

		const syncFailure = createHarness();
		vi.mocked(syncFailure.actions.open).mockImplementationOnce(() => {
			throw new Error('sync open failure');
		});
		await syncFailure.player.enqueue([track('broken'), track('next')]);
		await flushWork();
		expect(syncFailure.player.current?.track.identifier).toBe('next');
		expect(trackEndReasons(syncFailure.events)).toEqual(['load-failed']);
		expect(syncFailure.events.filter(event => event.name === 'playerTrackError')).toHaveLength(1);

		for (const operation of ['voice-loss', 'stop', 'destroy'] as const) {
			const deferred = Promise.withResolvers<MediaResource>();
			const harness = createHarness();
			let signal: AbortSignal | undefined;
			vi.mocked(harness.actions.open).mockImplementationOnce(async (_media, context) => {
				signal = context.signal;
				return deferred.promise;
			});
			await harness.player.enqueue(track('slow'));
			const pending =
				operation === 'voice-loss'
					? harness.controller.setVoiceAvailable(false)
					: operation === 'stop'
						? harness.player.stop()
						: harness.player.destroy();
			await expect(pending).resolves.toBeUndefined();
			expect(signal?.aborted).toBe(true);
			const stale = createResource();
			deferred.resolve(stale);
			await flushWork();
			expect(stale.close).toHaveBeenCalledOnce();
			if (operation === 'voice-loss') {
				expect(harness.player.current).toBeNull();
				expect(trackEndReasons(harness.events)).toEqual(['connection-unavailable']);
			}
		}
	});

	test('destroy is idempotent, commits terminal state, and aggregates cleanup failures', async () => {
		const clean = createHarness();
		await clean.player.enqueue(track('first'));
		await flushWork();
		await Promise.all([clean.player.destroy(), clean.player.destroy()]);
		expect(clean.player.state).toEqual({ status: 'destroyed' });
		expect(clean.opens[0]!.resource.close).toHaveBeenCalledOnce();
		expect(clean.playbacks[0]!.stop).toHaveBeenCalledOnce();
		expect(clean.destroyed).toHaveBeenCalledExactlyOnceWith(clean.player);
		expect(clean.events.filter(event => event.name === 'playerQueueEnd')).toHaveLength(0);
		const ended = clean.events.find(event => event.name === 'playerTrackEnd');
		expect(ended?.state).toEqual({ status: 'destroyed' });
		expect(ended?.current).toBeNull();
		await expect(clean.player.enqueue(track('later'))).rejects.toMatchObject({ code: 'PLAYER_DESTROYED' });

		const failing = createHarness();
		const stopFailure = new Error('stop failed');
		const closeFailure = new Error('close failed');
		await failing.player.enqueue(track('first'));
		await flushWork();
		failing.playbacks[0]!.stop.mockRejectedValueOnce(stopFailure);
		failing.opens[0]!.resource.close.mockRejectedValueOnce(closeFailure);
		await expect(failing.player.destroy()).rejects.toEqual(
			expect.objectContaining({ errors: [stopFailure, closeFailure] }),
		);
		expect(failing.player.state).toEqual({ status: 'destroyed' });
		expect(failing.destroyed).toHaveBeenCalledExactlyOnceWith(failing.player);
	});
});

class ControlledSource implements AsyncIterable<Uint8Array>, AsyncIterator<Uint8Array> {
	readonly #values: Uint8Array[] = [];
	readonly #waiters: Array<(result: IteratorResult<Uint8Array>) => void> = [];
	#closed = false;

	[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
		return this;
	}

	next(): Promise<IteratorResult<Uint8Array>> {
		const value = this.#values.shift();
		if (value) return Promise.resolve({ done: false, value });
		if (this.#closed) return Promise.resolve({ done: true, value: undefined });
		return new Promise(resolve => this.#waiters.push(resolve));
	}

	return(): Promise<IteratorResult<Uint8Array>> {
		this.close();
		return Promise.resolve({ done: true, value: undefined });
	}

	push(value: Uint8Array): void {
		const waiter = this.#waiters.shift();
		if (waiter) waiter({ done: false, value });
		else this.#values.push(value);
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const waiter of this.#waiters.splice(0)) waiter({ done: true, value: undefined });
	}
}

class FakePlayback {
	readonly source: VoicePlaybackSource;
	readonly #completion = Promise.withResolvers<void>();
	readonly stop = vi.fn(async () => this.#completion.resolve());
	readonly playback: {
		readonly done: Promise<void>;
		readonly playedDurationMs: number;
		stop(): Promise<void>;
	};
	#playedDurationMs = 0;

	constructor(source: VoicePlaybackSource) {
		this.source = source;
		const playback = this;
		this.playback = {
			done: this.#completion.promise,
			get playedDurationMs() {
				return playback.#playedDurationMs;
			},
			stop: this.stop,
		};
	}

	advance(durationMs: number): void {
		this.#playedDurationMs += durationMs;
	}

	finish(): void {
		this.#completion.resolve();
	}

	fail(error: unknown): void {
		this.#completion.reject(error);
	}
}

function createResource(): MediaResource & { readonly close: ReturnType<typeof vi.fn> } {
	return {
		packets: new ControlledSource(),
		close: vi.fn(async () => undefined),
	};
}

function trackEndReasons(events: readonly EventRecord[]): PlayerTrackEndReason[] {
	return events.filter(event => event.name === 'playerTrackEnd').map(event => event.args[2] as PlayerTrackEndReason);
}

const GUILD_ID = '200000000000000001';
const FINITE_TIMELINE = Object.freeze({ kind: 'finite', durationMs: 10_000, seekable: true } as const);

interface OpenRecord {
	readonly media: MediaTrack;
	readonly context: MediaProviderOpenContext;
	readonly source: ControlledSource;
	readonly resource: MediaResource & { readonly close: ReturnType<typeof vi.fn> };
}

interface EventRecord {
	readonly name: keyof PlayerCustomEvents;
	readonly args: readonly unknown[];
	readonly state?: GuildPlayerState;
	readonly current?: PlayerQueueItem | null;
}
