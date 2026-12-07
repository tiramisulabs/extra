import { describe, expect, test } from 'vitest';
import { concatenateBytes as concatenate } from '../src/bytes';
import { encodeVariableLength, MlsReader, MlsWriter } from '../src/mls/codec';

describe('MLS presentation codec', () => {
	test('encodes and decodes canonical variable-length headers including the max bound', () => {
		for (const [length, hex] of [
			[0, '00'],
			[63, '3f'],
			[64, '4040'],
			[16_383, '7fff'],
			[16_384, '80004000'],
		] as const) {
			const encoded = encodeVariableLength(length);
			expect(Buffer.from(encoded).toString('hex')).toBe(hex);
			const reader = new MlsReader(concatenate(encoded, new Uint8Array(length)));
			expect(reader.vector()).toHaveLength(length);
			reader.assertEnd();
		}
		expect(Buffer.from(encodeVariableLength(0x3fff_ffff)).toString('hex')).toBe('bfffffff');
	});

	test('rejects invalid varint headers, truncated/oversized/trailing input, and malformed optionals/items', () => {
		for (const hex of ['4000', '80000000', 'c0']) {
			expect(() => new MlsReader(Buffer.from(hex, 'hex')).vector()).toThrow();
		}
		expect(() => new MlsReader(Uint8Array.of(2, 1)).vector()).toThrow('truncated');
		expect(() => new MlsReader(Uint8Array.of(2, 1, 2), 1).vector()).toThrow('configured limit');
		expect(() => new MlsReader(Uint8Array.of(1)).assertEnd()).toThrow('trailing');
		expect(() => new MlsReader(Uint8Array.of(2)).optional(value => value.uint8())).toThrow('presence marker');
		expect(() => new MlsReader(Uint8Array.of(1, 0)).vectorItems(() => 1)).toThrow('did not consume');
	});

	test('round-trips fixed integers, vectors, optionals, item vectors, and defensive byte copies', () => {
		const bytes = new MlsWriter()
			.uint8(0xab)
			.uint16(0xcdef)
			.uint32(0x1234_5678)
			.uint64(0x1234_5678_9abc_def0n)
			.vector(Uint8Array.of(1, 2, 3))
			.optional('yes', (writer, value) => writer.vector(new TextEncoder().encode(value)))
			.optional(undefined, () => {})
			.vectorWith(writer => writer.uint16(3).uint16(5).uint16(8))
			.finish();
		const reader = new MlsReader(bytes);
		expect(reader.uint8()).toBe(0xab);
		expect(reader.uint16()).toBe(0xcdef);
		expect(reader.uint32()).toBe(0x1234_5678);
		expect(reader.uint64()).toBe(0x1234_5678_9abc_def0n);
		expect(reader.vector()).toEqual(Uint8Array.of(1, 2, 3));
		expect(new TextDecoder().decode(reader.optional(value => value.vector()))).toBe('yes');
		expect(reader.optional(value => value.uint8())).toBeUndefined();
		expect(reader.vectorItems(value => value.uint16())).toEqual([3, 5, 8]);
		reader.assertEnd();

		const input = Uint8Array.of(1, 2);
		const encoded = new MlsWriter().bytes(input).finish();
		input[0] = 9;
		const decoded = new MlsReader(encoded).bytes(2);
		decoded[1] = 9;
		expect(encoded).toEqual(Uint8Array.of(1, 2));

		const buf = Buffer.from([1, 2, 3]);
		const bufDecoded = new MlsReader(buf).bytes(3);
		buf[0] = 9;
		expect(bufDecoded).toEqual(Uint8Array.of(1, 2, 3));
	});
});
