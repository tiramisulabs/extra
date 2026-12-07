import { describe, expect, test, vi } from 'vitest';
import { concatenateBytes } from '../src/bytes';
import { VoiceCryptoProvider } from '../src/crypto/provider';
import { DaveIdentity } from '../src/dave/identity';
import { DaveMlsProposalOperation } from '../src/dave/protocol';
import { createDaveSessionFactory } from '../src/dave/session';
import type { DaveSessionFactoryResource, DaveSessionInput } from '../src/dave/types';
import { encodeSnowflakeBigEndian } from '../src/dave/verification';
import { DaveVerificationError } from '../src/dave/verification-error';
import { MlsWriter } from '../src/mls/codec';
import { createExternalProposalPublicMessage, proposalReference } from '../src/mls/handshake';
import {
	CredentialType,
	decodeKeyPackage,
	decodeMlsMessage,
	decodeWelcome,
	encodeMlsMessage,
	type MlsExternalSender,
	type MlsKeyPackage,
	ProposalType,
	ProtocolVersion,
	WireFormat,
} from '../src/mls/protocol';

const provider = new VoiceCryptoProvider();
const CHANNEL_ID = '555555555555555555';
const USER_A = '111111111111111111';
const USER_B = '222222222222222222';

describe('DAVE session engine', () => {
	test('handles pre-description external sender, fresh KeyPackages, passthrough readiness, and v0->v1 transition zero', async () => {
		const external = createExternalSender();
		const harness = createSession();
		try {
			await harness.session.handleBinaryMessage(25, encodeExternalSender(external.sender));
			expect(harness.binary).not.toHaveBeenCalled();

			await harness.session.setProtocolVersion(1);
			expect(harness.session.ready).toBe(true);
			const passthroughFrame = Uint8Array.of(0xf8, 0xff, 0xfe);
			const passthrough = harness.session.transformAudioFrame(passthroughFrame);
			expect(passthrough).toEqual(passthroughFrame);
			expect(passthrough).not.toBe(passthroughFrame);
			expect(harness.recovering).not.toHaveBeenCalled();

			await harness.session.handleJsonMessage(24, { protocol_version: 1, epoch: 1, transition_id: 41 });
			const keyPackages = binaryPayloads(harness.binary, 26);
			expect(keyPackages).toHaveLength(2);
			expect(keyPackages[0]?.subarray(0, 4)).toEqual(Uint8Array.of(0, 1, 0, 2));
			const first = readKeyPackage(keyPackages[0] as Uint8Array);
			const second = readKeyPackage(keyPackages[1] as Uint8Array);
			expect(second.leafNode.signatureKey).toEqual(first.leafNode.signatureKey);
			expect(second.leafNode.encryptionKey).not.toEqual(first.leafNode.encryptionKey);
			expect(second.initKey).not.toEqual(first.initKey);

			await harness.session.handleJsonMessage(21, { protocol_version: 1, transition_id: 0 });
			const encrypted = harness.session.transformAudioFrame(Uint8Array.of(1, 2, 3));
			expect(encrypted.byteLength).toBeGreaterThan(3);
			expect(encrypted.at(-4)).toBe(1);
			expect(encrypted.subarray(-2)).toEqual(Uint8Array.of(0xfa, 0xfa));
			await harness.session.handleJsonMessage(21, { protocol_version: 1, transition_id: 0 });
			expect(harness.session.transformAudioFrame(Uint8Array.of(1, 2, 3)).at(-4)).toBe(2);
			expect(harness.json).not.toHaveBeenCalledWith(23, expect.anything());
			expect(harness.privacy).toHaveBeenLastCalledWith(null);
			await expect(harness.session.getVerificationCode(USER_A)).rejects.toThrow('unavailable');
		} finally {
			await harness.close();
			external.close();
		}
	});

	test('validates transitions, idempotent/conflicting prepares, malformed envelopes, and unqueued commits', async () => {
		const external = createExternalSender();
		const other = createExternalSender();
		const harness = createSession();
		try {
			await expect(harness.session.handleJsonMessage(22, { transition_id: 10 })).rejects.toThrow('unknown');
			await expect(harness.session.handleBinaryMessage(27, Uint8Array.of(0xff))).rejects.toThrow('unsupported');
			expect(harness.binary).not.toHaveBeenCalledWith(28, expect.anything());

			await establishSoleMember(harness, external.sender);
			await expect(harness.session.handleBinaryMessage(25, encodeExternalSender(other.sender))).rejects.toThrow(
				/conflicting/i,
			);
			await expect(harness.session.handleBinaryMessage(30, Uint8Array.of(1))).rejects.toThrow(/truncated|MLS/i);
			expect(harness.json).not.toHaveBeenCalledWith(31, { transition_id: 0 });

			// Unqueued commit is soft-ignored without starting recovery
			await harness.session.handleBinaryMessage(29, transitionPayload(80, Uint8Array.of(0xff)));
			expect(harness.json).not.toHaveBeenCalledWith(31, expect.anything());
			expect(harness.recovering).not.toHaveBeenCalled();

			// Idempotent repeat prepare, conflicting reuse rejection, and downgrade execution
			await harness.session.handleJsonMessage(21, { protocol_version: 0, transition_id: 7 });
			await harness.session.handleJsonMessage(21, { protocol_version: 0, transition_id: 7 });
			expect(harness.json.mock.calls.filter(call => call[0] === 23 && call[1]?.transition_id === 7)).toHaveLength(1);
			await expect(harness.session.handleJsonMessage(21, { protocol_version: 1, transition_id: 7 })).rejects.toThrow(
				'conflicting',
			);

			await harness.session.handleJsonMessage(22, { transition_id: 7 });
			expect(harness.session.ready).toBe(true);
			expect(harness.privacy).toHaveBeenLastCalledWith(null);
			await expect(harness.session.handleJsonMessage(22, { transition_id: 7 })).rejects.toThrow('unknown');
		} finally {
			await harness.close();
			external.close();
			other.close();
		}
	});

	test('converges proposals/commits/Welcome, enforces single-use decryption, and resets sender ratchets on execution', async () => {
		const external = createExternalSender();
		const a = createSession(undefined, { channelId: CHANNEL_ID, userId: USER_A });
		const b = createSession(undefined, { channelId: CHANNEL_ID, userId: USER_B });
		try {
			await initializePending(a, external.sender);
			await initializePending(b, external.sender);
			await a.session.handleJsonMessage(11, { user_ids: [USER_B] });
			await b.session.handleJsonMessage(11, { user_ids: [USER_A] });

			const proposal = createAddProposal(external.identity, 0n, readLatestKeyPackage(b.binary));
			await a.session.handleBinaryMessage(27, appendProposalPayload(proposal.encoded));
			expect(binaryPayloads(a.binary, 28)).toHaveLength(1);
			await a.session.handleBinaryMessage(27, revokeProposalPayload(proposal.reference));
			expect(binaryPayloads(a.binary, 28)).toHaveLength(1);

			// Re-append and converge via winning commit + Welcome
			await a.session.handleBinaryMessage(27, appendProposalPayload(proposal.encoded));
			const outbound = latestBinaryPayload(a.binary, 28);
			await a.session.handleBinaryMessage(29, transitionPayload(70, readCommitFromOutbound(outbound)));
			await b.session.handleBinaryMessage(30, transitionPayload(70, readWelcomeFromOutbound(outbound)));

			expect(a.json).toHaveBeenCalledWith(23, { transition_id: 70 });
			expect(b.json).toHaveBeenCalledWith(23, { transition_id: 70 });
			expect(a.privacy).toHaveBeenLastCalledWith(expect.stringMatching(/^\d{30}$/));
			expect(b.privacy).toHaveBeenLastCalledWith(a.privacy.mock.calls.at(-1)?.[0]);
			await expect(a.session.getVerificationCode(USER_B)).resolves.toMatch(/^\d{45}$/);

			await a.session.handleJsonMessage(22, { transition_id: 70 });
			await b.session.handleJsonMessage(22, { transition_id: 70 });

			// Single-use decryption and tampering/unknown-sender rejection
			const frame = Uint8Array.of(1, 2, 3, 4);
			const encrypted = b.session.transformAudioFrame(frame);
			const tampered = encrypted.slice();
			tampered[0] = (tampered[0] as number) ^ 1;
			expect(a.session.transformReceivedAudioFrame(USER_B, tampered)).toBeUndefined();
			expect(a.session.transformReceivedAudioFrame(USER_B, encrypted)).toEqual(frame);
			expect(a.session.transformReceivedAudioFrame(USER_B, encrypted)).toBeUndefined();
			expect(a.session.transformReceivedAudioFrame('333333333333333333', encrypted)).toBeUndefined();

			// Sender ratchet advances on old epoch until execution resets it for the new epoch
			expect(a.session.transformAudioFrame(frame).at(-4)).toBe(1);
			const remove = createRemoveProposal(external.identity, 1n, 1);
			await a.session.handleBinaryMessage(27, appendProposalPayload(remove));
			await a.session.handleBinaryMessage(
				29,
				transitionPayload(76, readCommitFromOutbound(latestBinaryPayload(a.binary, 28))),
			);
			expect(a.session.transformAudioFrame(frame).at(-4)).toBe(2);
			await a.session.handleJsonMessage(22, { transition_id: 76 });
			expect(a.session.transformAudioFrame(frame).at(-4)).toBe(1);
		} finally {
			await Promise.all([a.close(), b.close()]);
			external.close();
		}
	});

	test('enforces the 10s grace period for previous receive epochs and plaintext while always passing Opus silence', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const pair = await establishTwoMemberGroup();
		try {
			const plaintext = Uint8Array.of(1, 2, 3);
			expect(pair.a.session.transformReceivedAudioFrame(USER_B, plaintext)).toEqual(plaintext);

			const first = pair.b.session.transformAudioFrame(Uint8Array.of(1));
			const second = pair.b.session.transformAudioFrame(Uint8Array.of(2));
			const third = pair.b.session.transformAudioFrame(Uint8Array.of(3));
			const remove = createRemoveProposal(pair.external.identity, 1n, 1);
			await pair.a.session.handleBinaryMessage(27, appendProposalPayload(remove));
			await pair.a.session.handleBinaryMessage(
				29,
				transitionPayload(77, readCommitFromOutbound(latestBinaryPayload(pair.a.binary, 28))),
			);

			expect(pair.a.session.transformReceivedAudioFrame(USER_B, first)).toEqual(Uint8Array.of(1));
			await pair.a.session.handleJsonMessage(22, { transition_id: 77 });
			expect(pair.a.session.transformReceivedAudioFrame(USER_B, second)).toEqual(Uint8Array.of(2));

			await vi.advanceTimersByTimeAsync(10_001);
			expect(pair.a.session.transformReceivedAudioFrame(USER_B, third)).toBeUndefined();
			expect(pair.a.session.transformReceivedAudioFrame(USER_B, plaintext)).toBeUndefined();

			const silence = Uint8Array.of(0xf8, 0xff, 0xfe);
			const received = pair.a.session.transformReceivedAudioFrame(USER_B, silence);
			expect(received).toEqual(silence);
			expect(received).not.toBe(silence);
		} finally {
			await pair.close();
			vi.useRealTimers();
		}
	});

	test('handles self-removal commits, epoch-1 resets, and retained epoch correlation requirements', async () => {
		const pair = await establishTwoMemberGroup();
		try {
			await expect(pair.a.session.handleJsonMessage(24, { protocol_version: 1, epoch: 2 })).rejects.toThrow(
				/match|transition ID/,
			);

			const remove = createRemoveProposal(pair.external.identity, 1n, 0);
			const payload = appendProposalPayload(remove);
			await pair.a.session.handleBinaryMessage(27, payload);
			await pair.b.session.handleBinaryMessage(27, payload);
			const winningCommit = readCommitFromOutbound(latestBinaryPayload(pair.b.binary, 28));

			await pair.a.session.handleBinaryMessage(29, transitionPayload(75, winningCommit));
			expect(pair.a.json).toHaveBeenCalledWith(23, { transition_id: 75 });
			expect(pair.a.json).not.toHaveBeenCalledWith(31, expect.anything());
			expect(pair.a.session.ready).toBe(false);
			expect(pair.a.recovering).toHaveBeenCalledTimes(1);
			expect(pair.a.privacy).toHaveBeenLastCalledWith(null);
			await pair.a.session.handleJsonMessage(22, { transition_id: 75 });
			expect(pair.a.session.ready).toBe(false);

			// Epoch 1 reset on b clears verification and emits fresh KeyPackage without acknowledging
			const keyPackagesBefore = binaryPayloads(pair.b.binary, 26).length;
			const acksBefore = pair.b.json.mock.calls.filter(call => call[0] === 23).length;
			await pair.b.session.handleJsonMessage(24, { protocol_version: 1, epoch: 1 });
			expect(pair.b.privacy).toHaveBeenLastCalledWith(null);
			await expect(pair.b.session.getVerificationCode(USER_A)).rejects.toMatchObject({
				reason: 'participant_not_present',
			});
			expect(binaryPayloads(pair.b.binary, 26)).toHaveLength(keyPackagesBefore + 1);
			expect(pair.b.json.mock.calls.filter(call => call[0] === 23)).toHaveLength(acksBefore);
		} finally {
			await pair.close();
		}
	});

	test('recovers from invalid commits (ignoring stale proposals) and rejoins after an invalid Welcome', async () => {
		const pair = await establishTwoMemberGroup();
		try {
			// Invalid commit reports opcode 31, sends fresh KeyPackage, clears verification, and ignores stale proposals
			const remove = createRemoveProposal(pair.external.identity, 1n, 1);
			await pair.a.session.handleBinaryMessage(27, appendProposalPayload(remove));
			const before = pair.a.binary.mock.calls.length;
			await pair.a.session.handleBinaryMessage(29, transitionPayload(81, Uint8Array.of(0xff)));

			expect(pair.a.session.ready).toBe(false);
			expect(pair.a.recovering).toHaveBeenCalledTimes(1);
			expect(pair.a.json).toHaveBeenCalledWith(31, { transition_id: 81 });
			expect(pair.a.binary.mock.calls.slice(before).map(call => call[0])).toEqual([26]);
			expect(pair.a.privacy).toHaveBeenLastCalledWith(null);
			await expect(pair.a.session.getVerificationCode(USER_B)).rejects.toBeInstanceOf(DaveVerificationError);

			const outboundBefore = binaryPayloads(pair.a.binary, 28).length;
			await expect(
				pair.a.session.handleBinaryMessage(27, appendProposalPayload(Uint8Array.of(0))),
			).resolves.toBeUndefined();
			await expect(
				pair.a.session.handleBinaryMessage(27, revokeProposalPayload(new Uint8Array(31))),
			).resolves.toBeUndefined();
			expect(binaryPayloads(pair.a.binary, 28)).toHaveLength(outboundBefore);

			// Invalid Welcome recovery and rejoin via combined remove+add
			await pair.a.session.handleBinaryMessage(30, transitionPayload(82, Uint8Array.of(0xff)));
			expect(pair.a.json).toHaveBeenCalledWith(31, { transition_id: 82 });

			const removeOldA = createRemoveProposal(pair.external.identity, 1n, 0);
			const addFreshA = createAddProposal(pair.external.identity, 1n, readLatestKeyPackage(pair.a.binary)).encoded;
			const replacement = appendProposalPayload(concatenateBytes(removeOldA, addFreshA));
			await pair.a.session.handleBinaryMessage(27, replacement);
			expect(binaryPayloads(pair.a.binary, 28)).toHaveLength(outboundBefore);

			await pair.b.session.handleBinaryMessage(27, replacement);
			const outbound = latestBinaryPayload(pair.b.binary, 28);
			await pair.b.session.handleBinaryMessage(29, transitionPayload(83, readCommitFromOutbound(outbound)));
			await pair.a.session.handleBinaryMessage(30, transitionPayload(83, readWelcomeFromOutbound(outbound)));
			await pair.b.session.handleJsonMessage(22, { transition_id: 83 });
			await pair.a.session.handleJsonMessage(22, { transition_id: 83 });

			expect(pair.a.session.ready).toBe(true);
			expect(pair.a.privacy).toHaveBeenLastCalledWith(expect.stringMatching(/^\d{30}$/));
		} finally {
			await pair.close();
		}
	});

	test('factory shares identity across live/retained sessions, rotates after last close, and cleans up on close error', async () => {
		const factory = createDaveSessionFactory();
		const first = createSession(factory);
		const second = createSession(factory, { channelId: CHANNEL_ID, userId: USER_B });
		await first.session.setProtocolVersion(1);
		await second.session.setProtocolVersion(1);
		const firstKey = readLatestKeyPackage(first.binary).leafNode.signatureKey;
		expect(readLatestKeyPackage(second.binary).leafNode.signatureKey).toEqual(firstKey);

		const release = factory.retain();
		await first.close(false);
		await second.close(false);
		const retained = createSession(factory, { channelId: CHANNEL_ID, userId: USER_B });
		await retained.session.setProtocolVersion(1);
		expect(readLatestKeyPackage(retained.binary).leafNode.signatureKey).toEqual(firstKey);
		release();

		retained.privacy.mockImplementation(() => {
			throw new Error('privacy callback failed');
		});
		await expect(retained.session.close()).rejects.toThrow('privacy callback failed');

		const fresh = createSession(factory, { channelId: '999999999999999999', userId: USER_A });
		await fresh.session.setProtocolVersion(1);
		expect(readLatestKeyPackage(fresh.binary).leafNode.signatureKey).not.toEqual(firstKey);
		await fresh.close(false);
		await factory.close();
	});
});

function createSession(
	factory: DaveSessionFactoryResource = createDaveSessionFactory(),
	input: DaveSessionInput = { channelId: CHANNEL_ID, userId: USER_A },
) {
	const json = vi.fn();
	const binary = vi.fn();
	const ready = vi.fn();
	const recovering = vi.fn();
	const privacy = vi.fn();
	const session = factory(input, {
		sendJson: json,
		sendBinary: binary,
		onReady: ready,
		onRecovering: recovering,
		onVoicePrivacyCodeChange: privacy,
	});
	return {
		session,
		json,
		binary,
		ready,
		recovering,
		privacy,
		async close(closeFactory = true) {
			await session.close();
			if (closeFactory) await factory.close();
		},
	};
}

async function initializePending(harness: SessionHarness, sender: MlsExternalSender): Promise<void> {
	await harness.session.handleBinaryMessage(25, encodeExternalSender(sender));
	await harness.session.setProtocolVersion(1);
}

async function establishSoleMember(harness: SessionHarness, sender: MlsExternalSender): Promise<void> {
	await initializePending(harness, sender);
	await harness.session.handleJsonMessage(21, { protocol_version: 1, transition_id: 0 });
}

async function establishTwoMemberGroup() {
	const external = createExternalSender();
	const a = createSession(undefined, { channelId: CHANNEL_ID, userId: USER_A });
	const b = createSession(undefined, { channelId: CHANNEL_ID, userId: USER_B });
	await initializePending(a, external.sender);
	await initializePending(b, external.sender);
	await a.session.handleJsonMessage(11, { user_ids: [USER_B] });
	await b.session.handleJsonMessage(11, { user_ids: [USER_A] });
	const proposal = appendProposalPayload(
		createAddProposal(external.identity, 0n, readLatestKeyPackage(b.binary)).encoded,
	);
	await a.session.handleBinaryMessage(27, proposal);
	const outbound = latestBinaryPayload(a.binary, 28);
	const transitionId = 50;
	await a.session.handleBinaryMessage(29, transitionPayload(transitionId, readCommitFromOutbound(outbound)));
	await b.session.handleBinaryMessage(30, transitionPayload(transitionId, readWelcomeFromOutbound(outbound)));
	await a.session.handleJsonMessage(22, { transition_id: transitionId });
	await b.session.handleJsonMessage(22, { transition_id: transitionId });
	return {
		a,
		b,
		external,
		async close() {
			await Promise.all([a.close(), b.close()]);
			external.close();
		},
	};
}

function createExternalSender() {
	const identity = new DaveIdentity(provider);
	return {
		identity,
		sender: {
			signatureKey: identity.publicKey,
			credential: { type: CredentialType.Basic, identity: Uint8Array.of(1) },
		} satisfies MlsExternalSender,
		close: () => identity.close(),
	};
}

function createAddProposal(identity: DaveIdentity, epoch: bigint, keyPackage: MlsKeyPackage) {
	const message = {
		version: ProtocolVersion.Mls10,
		wireFormat: WireFormat.PublicMessage,
		publicMessage: createExternalProposalPublicMessage(identity, {
			groupId: encodeSnowflakeBigEndian(CHANNEL_ID),
			epoch,
			senderIndex: 0,
			proposal: { type: ProposalType.Add, keyPackage },
		}),
	} as const;
	const encoded = encodeMlsMessage(message);
	const reference = proposalReference(provider, {
		wireFormat: WireFormat.PublicMessage,
		content: message.publicMessage.content,
		auth: message.publicMessage.auth,
	});
	return { encoded, reference };
}

function createRemoveProposal(identity: DaveIdentity, epoch: bigint, removed: number): Uint8Array {
	return encodeMlsMessage({
		version: ProtocolVersion.Mls10,
		wireFormat: WireFormat.PublicMessage,
		publicMessage: createExternalProposalPublicMessage(identity, {
			groupId: encodeSnowflakeBigEndian(CHANNEL_ID),
			epoch,
			senderIndex: 0,
			proposal: { type: ProposalType.Remove, removed },
		}),
	});
}

function encodeExternalSender(sender: MlsExternalSender): Uint8Array {
	return new MlsWriter()
		.vector(sender.signatureKey)
		.uint16(sender.credential.type)
		.vector(sender.credential.identity)
		.finish();
}

function appendProposalPayload(encoded: Uint8Array): Uint8Array {
	return new MlsWriter().uint8(DaveMlsProposalOperation.Append).vector(encoded).finish();
}

function revokeProposalPayload(reference: Uint8Array): Uint8Array {
	return new MlsWriter()
		.uint8(DaveMlsProposalOperation.Revoke)
		.vectorWith(writer => writer.vector(reference))
		.finish();
}

function transitionPayload(transitionId: number, encodedMessage: Uint8Array): Uint8Array {
	return new MlsWriter().uint16(transitionId).bytes(encodedMessage).finish();
}

function readLatestKeyPackage(binary: ReturnType<typeof vi.fn>): MlsKeyPackage {
	return readKeyPackage(latestBinaryPayload(binary, 26));
}

function readKeyPackage(encodedMessage: Uint8Array): MlsKeyPackage {
	return decodeKeyPackage(encodedMessage);
}

function readCommitFromOutbound(outbound: Uint8Array): Uint8Array {
	for (let length = 1; length <= outbound.byteLength; length++) {
		try {
			const commit = outbound.subarray(0, length);
			const message = decodeMlsMessage(commit);
			if (message.wireFormat !== WireFormat.PublicMessage) continue;
			return commit;
		} catch {}
	}
	throw new Error('Expected an MLS commit PublicMessage.');
}

function readWelcomeFromOutbound(outbound: Uint8Array): Uint8Array {
	const commit = readCommitFromOutbound(outbound);
	const welcome = outbound.subarray(commit.byteLength);
	decodeWelcome(welcome);
	return welcome;
}

function latestBinaryPayload(binary: ReturnType<typeof vi.fn>, opcode: number): Uint8Array {
	const payload = binary.mock.calls.filter(call => call[0] === opcode).at(-1)?.[1];
	if (!(payload instanceof Uint8Array)) throw new Error(`Expected binary opcode ${opcode}.`);
	return payload;
}

function binaryPayloads(binary: ReturnType<typeof vi.fn>, opcode: number): Uint8Array[] {
	return binary.mock.calls.filter(call => call[0] === opcode).map(call => call[1] as Uint8Array);
}

type SessionHarness = ReturnType<typeof createSession>;
