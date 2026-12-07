import { describe, expect, test } from 'vitest';
import { type P256KeyPair, VoiceCryptoProvider } from '../src/crypto/provider';
import { DaveIdentity } from '../src/dave/identity';
import { encodeSnowflakeBigEndian } from '../src/dave/verification';
import { refHash, verifyWithLabel } from '../src/mls/crypto';
import {
	createDaveJoinKeyPackage,
	createDaveKeyPackage,
	createDaveKeyPackageFromLeaf,
	createDaveLeafMaterial,
	validateDaveKeyPackage,
	validateDaveLeafNode,
} from '../src/mls/profile';
import {
	CipherSuite,
	CredentialType,
	decodeMlsMessage,
	ExtensionType,
	encodeKeyPackage,
	encodeKeyPackageTbs,
	encodeLeafNodeTbs,
	LeafNodeSource,
	type MlsCapabilities,
	type MlsKeyPackage,
	type MlsLeafNode,
	ProposalType,
	ProtocolVersion,
	WireFormat,
} from '../src/mls/protocol';

const USER_ID = '123456789012345678';
const OTHER_USER_ID = '987654321098765432';
const GREASE_EXTENSION = 0x0a0a;
const EMPTY_BYTES = new Uint8Array();

describe('DAVE v1 MLS profile', () => {
	test('creates valid signed KeyPackages and fresh join KeyPackages over one persistent leaf', () => {
		const provider = new VoiceCryptoProvider();
		const identity = new DaveIdentity(provider);
		const leaf = createDaveLeafMaterial(provider, identity, USER_ID);
		const join1 = createDaveJoinKeyPackage(provider, identity, leaf);
		const join2 = createDaveJoinKeyPackage(provider, identity, leaf);
		const standalone = createDaveKeyPackage(provider, identity, USER_ID);
		try {
			expect(join1.keyPackage.leafNode).toEqual(leaf.leafNode);
			expect(join2.keyPackage.initKey).not.toEqual(join1.keyPackage.initKey);
			expect(join2.reference).not.toEqual(join1.reference);

			const { keyPackage, message } = standalone;
			expect(message).toEqual({ version: ProtocolVersion.Mls10, wireFormat: WireFormat.KeyPackage, keyPackage });
			expect(decodeMlsMessage(standalone.encodedMessage)).toEqual(message);
			expect(standalone.reference).toEqual(
				refHash(provider, 'MLS 1.0 KeyPackage Reference', encodeKeyPackage(keyPackage)),
			);
			expect(keyPackage.leafNode.credential).toEqual({
				type: CredentialType.Basic,
				identity: encodeSnowflakeBigEndian(USER_ID),
			});
			expect(
				verifyWithLabel(
					provider,
					keyPackage.leafNode.signatureKey,
					'LeafNodeTBS',
					encodeLeafNodeTbs(keyPackage.leafNode),
					keyPackage.leafNode.signature,
				),
			).toBe(true);
			expect(
				verifyWithLabel(
					provider,
					keyPackage.leafNode.signatureKey,
					'KeyPackageTBS',
					encodeKeyPackageTbs(keyPackage),
					keyPackage.signature,
				),
			).toBe(true);
			expect(() => validateDaveKeyPackage(provider, keyPackage, USER_ID)).not.toThrow();
		} finally {
			join1.close();
			join2.close();
			standalone.close();
			leaf.close();
			identity.close();
		}
	});

	test('returns defensive secret copies, transfers leaf ownership, and zeroizes secrets on close or errors', () => {
		const provider = new TrackingCryptoProvider();
		const identity = new DaveIdentity(provider);
		const material = createDaveKeyPackage(provider, identity, USER_ID);
		const initCopy = material.initSecretKey;
		initCopy.fill(0);
		expect(isAllZero(material.initSecretKey)).toBe(false);
		material.close();
		material.close();
		expect(isAllZero(provider.generatedSecrets[1]!)).toBe(true);
		expect(isAllZero(provider.generatedSecrets[2]!)).toBe(true);
		expect(() => material.initSecretKey).toThrow('closed');

		// Building from an existing leaf reuses its HPKE secret and closes it with the KeyPackage
		const leafMaterial = createDaveLeafMaterial(provider, identity, USER_ID);
		const leafOwnedSecret = provider.generatedSecrets.at(-1)!;
		const fromLeaf = createDaveKeyPackageFromLeaf(provider, identity, leafMaterial);
		expect(fromLeaf.keyPackage.leafNode).toBe(leafMaterial.leafNode);
		fromLeaf.close();
		expect(isAllZero(leafOwnedSecret)).toBe(true);
		expect(() => leafMaterial.encryptionSecretKey).toThrow('closed');

		// Wrong signer closes transferred leaf; failing init-key generation erases leaf material
		const badLeaf = createDaveLeafMaterial(provider, identity, USER_ID);
		const other = new DaveIdentity(provider);
		try {
			expect(() => createDaveKeyPackageFromLeaf(provider, other, badLeaf)).toThrow(
				'must own the leaf node signature key',
			);
			expect(() => badLeaf.encryptionSecretKey).toThrow('closed');
		} finally {
			other.close();
			identity.close();
		}

		const failingProvider = new FailingInitCryptoProvider();
		const failId = new DaveIdentity(failingProvider);
		try {
			expect(() => createDaveKeyPackage(failingProvider, failId, USER_ID)).toThrow('injected init-key failure');
			expect(isAllZero(failingProvider.generatedSecrets[1]!)).toBe(true);
		} finally {
			failId.close();
		}
	});

	test('validates leaf and KeyPackage semantics, capabilities, extensions, key separation, and signatures', () => {
		const provider = new VoiceCryptoProvider();
		const identity = new DaveIdentity(provider);
		const material = createDaveKeyPackage(provider, identity, USER_ID);
		try {
			const { keyPackage } = material;
			const { leafNode } = keyPackage;
			expect(() => validateDaveLeafNode(provider, leafNode)).not.toThrow();
			expect(() => validateDaveLeafNode(provider, leafNode, OTHER_USER_ID)).toThrow('expected Discord user');
			expect(() =>
				validateDaveLeafNode(
					provider,
					resignLeaf(identity, leafNode, { credential: { type: CredentialType.Basic, identity: new Uint8Array(8) } }),
				),
			).toThrow('zero snowflake');
			expect(() =>
				validateDaveLeafNode(
					provider,
					resignLeaf(identity, leafNode, { credential: { type: CredentialType.Basic, identity: new Uint8Array(7) } }),
				),
			).toThrow('8-byte');
			for (const [name, capabilities] of invalidCapabilities(leafNode.capabilities)) {
				expect(() => validateDaveLeafNode(provider, resignLeaf(identity, leafNode, { capabilities })), name).toThrow();
			}
			expect(() =>
				validateDaveLeafNode(
					provider,
					resignLeaf(identity, leafNode, {
						capabilities: {
							versions: [ProtocolVersion.Mls10, 0xaaaa],
							cipherSuites: [CipherSuite.Dave, 0xaaaa],
							extensions: [GREASE_EXTENSION],
							proposals: [0x1a1a],
							credentials: [CredentialType.Basic, 0xaaaa],
						},
					}),
				),
			).not.toThrow();
			expect(() =>
				validateDaveLeafNode(
					provider,
					resignLeaf(identity, leafNode, {
						source: { type: LeafNodeSource.KeyPackage, lifetime: { notBefore: 1n, notAfter: 0xffff_ffff_ffff_ffffn } },
					}),
				),
			).toThrow('lifetime');
			expect(() =>
				validateDaveLeafNode(provider, { ...leafNode, signature: flipFirstByte(leafNode.signature) }),
			).toThrow('signature is invalid');
			expect(() =>
				validateDaveLeafNode(provider, {
					...leafNode,
					credential: { type: 2, identity: leafNode.credential.identity },
				} as unknown as MlsLeafNode),
			).toThrow('Basic credential');
			expect(() =>
				validateDaveLeafNode(provider, { ...leafNode, source: { type: LeafNodeSource.Update } } as MlsLeafNode),
			).toThrow('key_package source');
			expect(() =>
				validateDaveLeafNode(
					provider,
					resignLeaf(identity, leafNode, {
						capabilities: { ...leafNode.capabilities, extensions: [GREASE_EXTENSION] },
						extensions: [{ type: GREASE_EXTENSION, data: Uint8Array.of(1) }],
					}),
				),
			).toThrow('cannot contain extensions');
			expect(() => validateDaveLeafNode(provider, { ...leafNode, encryptionKey: new Uint8Array(65) })).toThrow('P-256');
			expect(() => validateDaveLeafNode(provider, { ...leafNode, signatureKey: new Uint8Array(65) })).toThrow('P-256');

			const extension = { type: GREASE_EXTENSION, data: Uint8Array.of(1, 2, 3) };
			const capableLeaf = resignLeaf(identity, leafNode, {
				capabilities: { ...leafNode.capabilities, extensions: [GREASE_EXTENSION] },
			});
			expect(() =>
				validateDaveKeyPackage(
					provider,
					resignKeyPackage(identity, keyPackage, { leafNode: capableLeaf, extensions: [extension] }),
					USER_ID,
				),
			).not.toThrow();
			expect(() =>
				validateDaveKeyPackage(provider, resignKeyPackage(identity, keyPackage, { extensions: [extension] })),
			).toThrow('not advertised');
			expect(() =>
				validateDaveKeyPackage(
					provider,
					resignKeyPackage(identity, keyPackage, {
						leafNode: capableLeaf,
						extensions: [extension, { ...extension, data: Uint8Array.of(4) }],
					}),
				),
			).toThrow('duplicate');
			expect(() =>
				validateDaveKeyPackage(
					provider,
					resignKeyPackage(identity, keyPackage, {
						extensions: [{ type: ExtensionType.RatchetTree, data: EMPTY_BYTES }],
					}),
				),
			).toThrow('not valid in a KeyPackage');
			expect(() =>
				validateDaveKeyPackage(provider, resignKeyPackage(identity, keyPackage, { initKey: leafNode.encryptionKey })),
			).toThrow('must be distinct');
			expect(() => validateDaveKeyPackage(provider, { ...keyPackage, initKey: new Uint8Array(65) })).toThrow('P-256');
			expect(() =>
				validateDaveKeyPackage(provider, { ...keyPackage, signature: flipFirstByte(keyPackage.signature) }),
			).toThrow('signature is invalid');
			expect(() => validateDaveKeyPackage(provider, { ...keyPackage, version: 2 } as unknown as MlsKeyPackage)).toThrow(
				'MLS 1.0',
			);
			expect(() =>
				validateDaveKeyPackage(provider, { ...keyPackage, cipherSuite: 1 } as unknown as MlsKeyPackage),
			).toThrow('ciphersuite 2');
		} finally {
			material.close();
			identity.close();
		}
	});
});

class TrackingCryptoProvider extends VoiceCryptoProvider {
	readonly generatedSecrets: Uint8Array[] = [];
	override generateP256KeyPair(): P256KeyPair {
		const keyPair = super.generateP256KeyPair();
		this.generatedSecrets.push(keyPair.secretKey);
		return keyPair;
	}
}

class FailingInitCryptoProvider extends TrackingCryptoProvider {
	#calls = 0;
	override generateP256KeyPair(): P256KeyPair {
		if (++this.#calls === 3) throw new Error('injected init-key failure');
		return super.generateP256KeyPair();
	}
}

function resignLeaf(identity: DaveIdentity, leafNode: MlsLeafNode, changes: Partial<MlsLeafNode>): MlsLeafNode {
	const unsigned = { ...leafNode, ...changes, signature: EMPTY_BYTES };
	return { ...unsigned, signature: identity.sign('LeafNodeTBS', encodeLeafNodeTbs(unsigned)) };
}

function resignKeyPackage(
	identity: DaveIdentity,
	keyPackage: MlsKeyPackage,
	changes: Partial<MlsKeyPackage>,
): MlsKeyPackage {
	const unsigned = { ...keyPackage, ...changes, signature: EMPTY_BYTES };
	return { ...unsigned, signature: identity.sign('KeyPackageTBS', encodeKeyPackageTbs(unsigned)) };
}

function invalidCapabilities(capabilities: MlsCapabilities): readonly (readonly [string, MlsCapabilities])[] {
	return [
		['missing MLS 1.0', { ...capabilities, versions: [] }],
		['missing ciphersuite 2', { ...capabilities, cipherSuites: [] }],
		['missing Basic', { ...capabilities, credentials: [] }],
		['reserved version', { ...capabilities, versions: [0, ProtocolVersion.Mls10] }],
		['default extension', { ...capabilities, extensions: [ExtensionType.RatchetTree] }],
		['default proposal', { ...capabilities, proposals: [ProposalType.Add] }],
	];
}

function flipFirstByte(value: Uint8Array): Uint8Array {
	const output = value.slice();
	output[0] = (output[0] as number) ^ 1;
	return output;
}

function isAllZero(value: Uint8Array): boolean {
	return value.every(byte => byte === 0);
}
