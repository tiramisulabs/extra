import { afterEach, describe, expect, test, vi } from 'vitest';
import { OPUS_SILENCE_FRAME } from '../src/media/opus';
import { VoiceAudioTransmission } from '../src/media/transmission';

function createOutput() {
	const frames: Array<{ readonly frame: Uint8Array; readonly samples: number; readonly at: number }> = [];
	const speaking: Array<{ readonly value: boolean; readonly at: number }> = [];
	const advanced: number[] = [];
	return {
		advanced,
		frames,
		speaking,
		output: {
			now: () => Date.now(),
			setSpeaking(value: boolean) {
				speaking.push({ value, at: Date.now() });
			},
			async sendFrame(frame: Uint8Array, samples: number) {
				frames.push({ frame: frame.slice(), samples, at: Date.now() });
			},
			advanceTimestamp(samples: number) {
				advanced.push(samples);
			},
		},
	};
}

async function flushWork(iterations = 8): Promise<void> {
	for (let index = 0; index < iterations; index++) await Promise.resolve();
}

describe('VoiceAudioTransmission', () => {
	afterEach(() => vi.useRealTimers());

	test('paces packets using actual Opus durations and completes with five silence frames', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const harness = createOutput();
		const sixtyMsPacket = Uint8Array.of(0x18);
		const source = {
			async *[Symbol.asyncIterator]() {
				yield OPUS_SILENCE_FRAME;
				yield sixtyMsPacket;
			},
		};
		const transmission = new VoiceAudioTransmission(source, harness.output);
		await flushWork();
		expect(harness.frames).toHaveLength(1);
		expect(transmission.playback.playedDurationMs).toBe(20);
		expect(harness.speaking).toEqual([{ value: true, at: 0 }]);

		await vi.advanceTimersByTimeAsync(180);
		await transmission.playback.done;
		expect(harness.frames).toHaveLength(7);
		expect(transmission.playback.playedDurationMs).toBe(80);
		expect(harness.frames.map(({ at }) => at)).toEqual([0, 20, 80, 100, 120, 140, 160]);
		expect(harness.speaking).toEqual([
			{ value: true, at: 0 },
			{ value: false, at: 180 },
		]);
	});

	test('finishes an underflow cleanly and resumes the same playback when data returns', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const nextPacket = Promise.withResolvers<Uint8Array>();
		const harness = createOutput();
		const source = {
			async *[Symbol.asyncIterator]() {
				yield OPUS_SILENCE_FRAME;
				yield await nextPacket.promise;
			},
		};
		const transmission = new VoiceAudioTransmission(source, harness.output);
		await flushWork();
		await vi.advanceTimersByTimeAsync(200);
		expect(transmission.playback.playedDurationMs).toBe(20);
		expect(harness.speaking.at(-1)).toEqual({ value: false, at: 120 });
		let completed = false;
		void transmission.playback.done.then(() => {
			completed = true;
		});
		await flushWork();
		expect(completed).toBe(false);

		nextPacket.resolve(OPUS_SILENCE_FRAME);
		await flushWork();
		expect(transmission.playback.playedDurationMs).toBe(40);
		expect(harness.advanced).toEqual([3_840]);
		expect(harness.speaking.at(-1)).toEqual({ value: true, at: 200 });
		await vi.advanceTimersByTimeAsync(120);
		await transmission.playback.done;
		expect(harness.speaking.at(-1)).toEqual({ value: false, at: 320 });
	});

	test('fences lookahead packets on stop, stops uncooperative sources, and does not count rejected sends', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const first = Uint8Array.of(0xf8, 1);
		const second = Uint8Array.of(0xf8, 2);
		const h1 = createOutput();
		const t1 = new VoiceAudioTransmission(
			{
				async *[Symbol.asyncIterator]() {
					yield first;
					yield second;
				},
			},
			h1.output,
		);
		await flushWork();
		await vi.advanceTimersByTimeAsync(5);
		const stopped = t1.playback.stop();
		await flushWork();
		expect(h1.frames.map(({ frame }) => frame)).toEqual([first]);
		await vi.advanceTimersByTimeAsync(115);
		await stopped;
		expect(t1.playback.playedDurationMs).toBe(20);
		expect(h1.frames).toHaveLength(6);

		// Stop before first packet on hung source
		const returned = vi.fn();
		const t2 = new VoiceAudioTransmission(
			{
				[Symbol.asyncIterator]: () => ({
					next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
					return: () => {
						returned();
						return new Promise<IteratorResult<Uint8Array>>(() => {});
					},
				}),
			},
			createOutput().output,
		);
		await expect(t2.playback.stop()).resolves.toBeUndefined();
		expect(returned).toHaveBeenCalledOnce();

		// Rejected transport send does not increment played duration
		const failure = new Error('send failed');
		const h3 = createOutput();
		h3.output.sendFrame = vi.fn(async () => {
			throw failure;
		});
		const t3 = new VoiceAudioTransmission(
			{
				async *[Symbol.asyncIterator]() {
					yield OPUS_SILENCE_FRAME;
				},
			},
			h3.output,
		);
		await expect(t3.playback.done).rejects.toBe(failure);
		expect(t3.playback.playedDurationMs).toBe(0);
	});
});
