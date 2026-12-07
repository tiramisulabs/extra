import { describe, expect, test } from 'vitest';
import { concatenateBytes } from '../src/bytes';
import { VoiceCryptoProvider } from '../src/crypto/provider';
import { DaveIdentity } from '../src/dave/identity';
import { encodeSnowflakeBigEndian } from '../src/dave/verification';
import { DaveMlsGroup } from '../src/mls/group';
import { createExternalProposalPublicMessage, proposalReference } from '../src/mls/handshake';
import {
	CredentialType,
	decodeKeyPackage,
	decodeMlsMessage,
	decodeMlsMessages,
	decodeWelcome,
	encodeMlsMessage,
	encodeMlsMessages,
	type MlsExternalSender,
	type MlsKeyPackage,
	type MlsProposal,
	ProposalType,
	ProtocolVersion,
	WireFormat,
} from '../src/mls/protocol';

const provider = new VoiceCryptoProvider();
const GROUP_ID = encodeSnowflakeBigEndian('555555555555555555');
const USER_A = '111111111111111111';
const USER_B = '222222222222222222';
const USER_C = '333333333333333333';

describe('DAVE MLS group orchestration', () => {
	test('converges creator and joiners through Commit/Welcome, removal path, and self-removal clearing state', () => {
		const external = createExternalSender();
		const a = createGroup(USER_A, external.sender);
		const b = createGroup(USER_B, external.sender);
		const c = createGroup(USER_C, external.sender);
		try {
			const addPayload = encodeExternalProposals(external.identity, 0n, [
				{ type: ProposalType.Add, keyPackage: readKeyPackage(b.group.createKeyPackage()) },
				{ type: ProposalType.Add, keyPackage: readKeyPackage(c.group.createKeyPackage()) },
			]);
			const expectedUsers = new Set([USER_A, USER_B, USER_C]);

			const outbound = a.group.appendProposals(addPayload, expectedUsers);
			if (!outbound?.encodedWelcome) throw new Error('Expected an outbound add commit + Welcome.');
			expect(a.group.established).toBe(false);
			expect(a.group.hasPendingGroup).toBe(true);
			expect(() => decodeWelcome(outbound.encodedWelcome as Uint8Array)).not.toThrow();
			expect(outbound.payload).toEqual(concatenateBytes(outbound.encodedCommit, outbound.encodedWelcome));

			a.group.acceptCommit(outbound.encodedCommit);
			b.group.processWelcome(outbound.encodedWelcome);
			c.group.processWelcome(outbound.encodedWelcome);
			assertConverged([a.group, b.group, c.group], 1n, [USER_A, USER_B, USER_C]);

			const cLeafIndex = a.group.roster.get(USER_C)!.leafIndex;
			const removeC = encodeExternalProposals(external.identity, 1n, [
				{ type: ProposalType.Remove, removed: cLeafIndex },
			]);
			const aRemoval = a.group.appendProposals(removeC, expectedUsers)!;
			const bRemoval = b.group.appendProposals(removeC, expectedUsers)!;
			expect(aRemoval.encodedWelcome).toBeUndefined();
			expect(aRemoval.encodedCommit).not.toEqual(bRemoval.encodedCommit);

			a.group.acceptCommit(aRemoval.encodedCommit);
			b.group.acceptCommit(aRemoval.encodedCommit);
			assertConverged([a.group, b.group], 2n, [USER_A, USER_B]);
			expect(a.group.roster.has(USER_C)).toBe(false);
			expect(() => a.group.getVerificationKey(USER_C)).toThrow('unavailable');
			expect(a.group.exportSecret('test', Uint8Array.of(1, 2, 3), 32)).toEqual(
				b.group.exportSecret('test', Uint8Array.of(1, 2, 3), 32),
			);

			const aLeafIndex = b.group.roster.get(USER_A)!.leafIndex;
			const removeA = encodeExternalProposals(external.identity, 2n, [
				{ type: ProposalType.Remove, removed: aLeafIndex },
			]);
			expect(a.group.appendProposals(removeA, new Set([USER_A, USER_B]))).toBeUndefined();
			const winningRemoveA = b.group.appendProposals(removeA, new Set([USER_A, USER_B]))!;
			expect(a.group.acceptCommit(winningRemoveA.encodedCommit)).toBe('removed');
			expect(a.group.established).toBe(false);
			expect(a.group.epoch).toBeUndefined();
			expect(() => a.group.epochAuthenticator).toThrow('not established');
		} finally {
			a.close();
			b.close();
			c.close();
			external.close();
		}
	});

	test('welcomes a replacement member with path material and supports explicit pending epoch-0 activation', () => {
		const external = createExternalSender();
		const solo = createGroup(USER_A, external.sender);
		const a = createGroup(USER_A, external.sender);
		const b = createGroup(USER_B, external.sender);
		const c = createGroup(USER_C, external.sender);
		try {
			expect(solo.group.established).toBe(false);
			solo.group.activatePending();
			expect(solo.group.established).toBe(true);
			expect(solo.group.epoch).toBe(0n);
			expect([...solo.group.roster]).toHaveLength(1);
			expect(() => solo.group.activatePending()).toThrow('already established');
			expect(() => solo.group.createKeyPackage()).toThrow('unavailable');

			const initial = a.group.appendProposals(
				encodeExternalProposals(external.identity, 0n, [
					{ type: ProposalType.Add, keyPackage: readKeyPackage(b.group.createKeyPackage()) },
				]),
				new Set([USER_A, USER_B]),
			)!;
			a.group.acceptCommit(initial.encodedCommit);
			b.group.processWelcome(initial.encodedWelcome!);

			const replacement = encodeExternalProposals(external.identity, 1n, [
				{ type: ProposalType.Remove, removed: a.group.roster.get(USER_B)!.leafIndex },
				{ type: ProposalType.Add, keyPackage: readKeyPackage(c.group.createKeyPackage()) },
			]);
			const replacementUsers = new Set([USER_A, USER_B, USER_C]);
			const winning = a.group.appendProposals(replacement, replacementUsers)!;
			expect(b.group.appendProposals(replacement, replacementUsers)).toBeUndefined();
			expect(a.group.acceptCommit(winning.encodedCommit)).toBe('accepted');
			expect(b.group.acceptCommit(winning.encodedCommit)).toBe('removed');
			c.group.processWelcome(winning.encodedWelcome!);
			assertConverged([a.group, c.group], 2n, [USER_A, USER_C]);
		} finally {
			solo.close();
			a.close();
			b.close();
			c.close();
			external.close();
		}
	});

	test('enforces queued proposal completeness, revocation invalidation, and soft-ignoring unqueued/foreign commits', () => {
		const external = createExternalSender();
		const creator = createGroup(USER_A, external.sender);
		const b = createGroup(USER_B, external.sender);
		const c = createGroup(USER_C, external.sender);
		try {
			expect(creator.group.acceptCommit(Uint8Array.of(0xff))).toBe('ignored');

			const firstProp = encodeExternalProposals(external.identity, 0n, [
				{ type: ProposalType.Add, keyPackage: readKeyPackage(b.group.createKeyPackage()) },
			]);
			const secondProp = encodeExternalProposals(external.identity, 0n, [
				{ type: ProposalType.Add, keyPackage: readKeyPackage(c.group.createKeyPackage()) },
			]);
			const expectedUsers = new Set([USER_A, USER_B, USER_C]);

			const firstOutbound = creator.group.appendProposals(firstProp, expectedUsers)!;
			const msg = decodeMlsMessage(firstOutbound.encodedCommit);
			if (msg.wireFormat !== WireFormat.PublicMessage) throw new Error('Expected Commit.');
			const otherGroupCommit = encodeMlsMessage({
				...msg,
				publicMessage: { ...msg.publicMessage, content: { ...msg.publicMessage.content, groupId: Uint8Array.of(1) } },
			});
			expect(creator.group.acceptCommit(otherGroupCommit)).toBe('ignored');

			// Appending a second proposal makes the earlier commit incomplete
			creator.group.appendProposals(secondProp, expectedUsers);
			expect(() => creator.group.acceptCommit(firstOutbound.encodedCommit)).toThrow('every queued unrevoked proposal');

			// Revoking both proposals invalidates prepared outbound commits
			const refs = [firstProp, secondProp].map(raw => {
				const parsed = decodeMlsMessages(raw)[0]!;
				if (parsed.wireFormat !== WireFormat.PublicMessage) throw new Error('Expected proposal.');
				return proposalReference(provider, {
					wireFormat: WireFormat.PublicMessage,
					content: parsed.publicMessage.content,
					auth: parsed.publicMessage.auth,
				});
			});
			expect(creator.group.revokeProposals(refs)).toBeUndefined();
			expect(creator.group.acceptCommit(firstOutbound.encodedCommit)).toBe('ignored');
			expect(creator.group.established).toBe(false);
		} finally {
			creator.close();
			b.close();
			c.close();
			external.close();
		}
	});
});

function createGroup(userId: string, externalSender: MlsExternalSender) {
	const identity = new DaveIdentity(provider);
	const group = new DaveMlsGroup(provider, identity, { groupId: GROUP_ID, userId });
	group.installExternalSender(externalSender);
	return {
		group,
		close: () => {
			group.close();
			identity.close();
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

function readKeyPackage(encodedMessage: Uint8Array): MlsKeyPackage {
	return decodeKeyPackage(encodedMessage);
}

function encodeExternalProposals(identity: DaveIdentity, epoch: bigint, proposals: readonly MlsProposal[]): Uint8Array {
	return encodeMlsMessages(
		proposals.map(proposal => ({
			version: ProtocolVersion.Mls10,
			wireFormat: WireFormat.PublicMessage,
			publicMessage: createExternalProposalPublicMessage(identity, {
				groupId: GROUP_ID,
				epoch,
				senderIndex: 0,
				proposal,
			}),
		})),
	);
}

function assertConverged(groups: readonly DaveMlsGroup[], epoch: bigint, expectedUsers: readonly string[]): void {
	const first = groups[0]!;
	const authenticator = first.epochAuthenticator;
	for (const group of groups) {
		expect(group.established).toBe(true);
		expect(group.epoch).toBe(epoch);
		expect(group.epochAuthenticator).toEqual(authenticator);
		expect([...group.roster.keys()].sort()).toEqual([...expectedUsers].sort());
	}
}
