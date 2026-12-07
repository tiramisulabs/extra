import { describe, expect, test } from 'vitest';
import { hpkeOpenBase, hpkeSealBase } from '../src/crypto/hpke';
import { VoiceCryptoProvider } from '../src/crypto/provider';

function fromHex(value: string): Uint8Array {
	return Uint8Array.from(value.match(/.{2}/g) ?? [], byte => Number.parseInt(byte, 16));
}

function toHex(value: Uint8Array): string {
	return Array.from(value, byte => byte.toString(16).padStart(2, '0')).join('');
}

describe('VoiceCryptoProvider & HPKE', () => {
	test('HKDF-SHA256, P-256 sign/verify/ECDH, AES-GCM (128/256), and XChaCha20-Poly1305', () => {
		const provider = new VoiceCryptoProvider();
		const prk = provider.hkdfExtract(new Uint8Array(22).fill(0x0b), fromHex('000102030405060708090a0b0c'));
		expect(toHex(prk)).toBe('077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5');
		expect(toHex(provider.hkdfExpand(prk, fromHex('f0f1f2f3f4f5f6f7f8f9'), 42))).toBe(
			'3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
		);

		const alice = provider.generateP256KeyPair();
		const bob = provider.generateP256KeyPair();
		const msg = new TextEncoder().encode('discord voice');
		const sig = provider.signP256(msg, alice.secretKey);
		expect(provider.verifyP256(sig, msg, alice.publicKey)).toBe(true);
		expect(provider.verifyP256(sig, new TextEncoder().encode('different'), alice.publicKey)).toBe(false);
		expect(provider.p256SharedSecret(alice.secretKey, bob.publicKey)).toEqual(
			provider.p256SharedSecret(bob.secretKey, alice.publicKey),
		);
		expect(() => provider.validateP256PublicKey(new Uint8Array(65))).toThrow(TypeError);

		const aad = new TextEncoder().encode('header');
		const pt = new TextEncoder().encode('voice frame');
		for (const keyLength of [16, 32]) {
			const key = provider.randomBytes(keyLength);
			const nonce = provider.randomBytes(12);
			const ct = provider.aesGcmSeal(key, nonce, aad, pt);
			expect(provider.aesGcmOpen(key, nonce, aad, ct)).toEqual(pt);
			const bad = ct.slice();
			bad[bad.length - 1] ^= 1;
			expect(() => provider.aesGcmOpen(key, nonce, aad, bad)).toThrow();
		}

		const xKey = provider.randomBytes(32);
		const xNonce = provider.randomBytes(24);
		const xCt = provider.xchacha20Poly1305Seal(xKey, xNonce, aad, pt);
		expect(provider.xchacha20Poly1305Open(xKey, xNonce, aad, xCt)).toEqual(pt);
		const xBad = xCt.slice();
		xBad[xBad.length - 1] ^= 1;
		expect(() => provider.xchacha20Poly1305Open(xKey, xNonce, aad, xBad)).toThrow();
	});

	test('HPKE Base mode matches RFC 9180 P-256/HKDF-SHA256/AES-128-GCM vector', () => {
		const provider = new VoiceCryptoProvider();
		const recipientSecretKey = fromHex('f3ce7fdae57e1a310d87f1ebbde6f328be0a99cdbcadf4d6589cf29de4b8ffd2');
		const recipientPublicKey = fromHex(
			'04fe8c19ce0905191ebc298a9245792531f26f0cece2460639e8bc39cb7f706a826a779b4cf969b8a0e539c7f62fb3d30ad6aa8f80e30f1d128aafd68a2ce72ea0',
		);
		const ephemeralSecretKey = fromHex('4995788ef4b9d6132b249ce59a77281493eb39af373d236a1fe415cb0c2d7beb');
		const info = fromHex('4f6465206f6e2061204772656369616e2055726e');
		const additionalData = fromHex('436f756e742d30');
		const plaintext = fromHex('4265617574792069732074727574682c20747275746820626561757479');
		const sealed = hpkeSealBase(provider, recipientPublicKey, info, additionalData, plaintext, ephemeralSecretKey);

		expect(toHex(sealed.kemOutput)).toBe(
			'04a92719c6195d5085104f469a8b9814d5838ff72b60501e2c4466e5e67b325ac98536d7b61a1af4b78e5b7f951c0900be863c403ce65c9bfcb9382657222d18c4',
		);
		expect(toHex(sealed.ciphertext)).toBe(
			'5ad590bb8baa577f8619db35a36311226a896e7342a6d836d8b7bcd2f20b6c7f9076ac232e3ab2523f39513434',
		);
		expect(
			hpkeOpenBase(provider, recipientSecretKey, sealed.kemOutput, info, additionalData, sealed.ciphertext),
		).toEqual(plaintext);
	});
});
