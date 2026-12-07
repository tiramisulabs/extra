import { describe, expect, test } from 'vitest';
import { bytes, createMediaTrack, file, getByteTrackData, radio, url } from '../src/track';
import type { MediaTrack } from '../src/types';

function finiteTrack(overrides: Partial<MediaTrack> = {}): MediaTrack {
	return {
		provider: 'test',
		identifier: 'id',
		title: 'title',
		timeline: { kind: 'finite', durationMs: null, seekable: false },
		...overrides,
	};
}

describe('media track helpers', () => {
	test('creates immutable tracks, validates timelines, and infers only unambiguous Opus extensions', () => {
		const track = createMediaTrack(finiteTrack());
		expect(track).toEqual({
			provider: 'test',
			identifier: 'id',
			title: 'title',
			format: 'unknown',
			timeline: { kind: 'finite', durationMs: null, seekable: false },
		});
		expect(Object.isFrozen(track)).toBe(true);
		expect(Object.isFrozen(track.timeline)).toBe(true);
		expect(() =>
			createMediaTrack(finiteTrack({ timeline: { kind: 'finite', durationMs: -1, seekable: false } })),
		).toThrow('non-negative');
		expect(() => createMediaTrack(finiteTrack({ format: 'mp3' as never }))).toThrow('format');
		expect(() =>
			createMediaTrack(finiteTrack({ timeline: { kind: 'finite', durationMs: null, seekable: 'yes' as never } })),
		).toThrow('seekable');
		expect(() => createMediaTrack(finiteTrack({ provider: 1 as never }))).toThrow('provider');

		expect(file('/music/song.opus').format).toBe('ogg-opus');
		expect(file('/music/song.ogg').format).toBe('unknown');
		expect(file('/music/song.webm').format).toBe('unknown');
		expect(file('/music/song.webm', { format: 'webm-opus' }).format).toBe('webm-opus');
	});

	test('builds remote/live tracks and keeps byte track data process-local and immutable', () => {
		const remote = url('https://example.com/%E0%A4%A.ogg');
		expect(remote.title).toBe('%E0%A4%A.ogg');
		expect(remote.timeline).toEqual({ kind: 'finite', durationMs: null, seekable: false });
		expect(radio('https://example.com/live')).toMatchObject({ provider: 'radio', timeline: { kind: 'live' } });
		expect(() => url('file:///tmp/audio.opus')).toThrow('HTTP or HTTPS');

		const input = Uint8Array.of(1, 2, 3);
		const byteTrack = bytes(input, { format: 'ogg-opus' });
		input[0] = 9;
		expect(getByteTrackData(byteTrack)).toEqual(Uint8Array.of(1, 2, 3));
		expect(getByteTrackData({ ...byteTrack })).toBeUndefined();
	});
});
