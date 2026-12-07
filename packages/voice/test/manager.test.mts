import { type GatewayDispatchPayload, GatewayOpcodes, type GatewayVoiceStateUpdate } from 'seyfert';
import { describe, expect, test, vi } from 'vitest';
import { VoiceConnection } from '../src/connection';
import { createDaveSessionFactory } from '../src/dave/session';
import { DaveVerificationError } from '../src/dave/verification-error';
import { VoiceManager } from '../src/manager';
import { VoicePlayback } from '../src/media/playback';
import { decodeKeyPackage } from '../src/mls/protocol';
import type {
	VoiceTransportCallbacks,
	VoiceTransportFactory,
	VoiceTransportInput,
	VoiceTransportSession,
} from '../src/transport';

const BOT_ID = '100000000000000001';
const OTHER_ID = '100000000000000002';
const GUILD_ID = '200000000000000001';
const CHANNEL_ONE = '300000000000000001';
const CHANNEL_TWO = '300000000000000002';

class Deferred<T> {
	readonly promise: Promise<T>;
	resolve!: (value: T | PromiseLike<T>) => void;
	reject!: (reason?: unknown) => void;

	constructor() {
		this.promise = new Promise<T>((resolve, reject) => {
			this.resolve = resolve;
			this.reject = reject;
		});
	}
}

class FakeTransport implements VoiceTransportSession {
	readonly readiness = new Deferred<void>();
	readonly ready = this.readiness.promise;
	readonly close = vi.fn(async () => {});
	readonly abortPlayback = vi.fn();
	readonly play = vi.fn(() => {
		const done = Promise.resolve();
		return VoicePlayback.create(
			done,
			() => done,
			() => 0,
		);
	});
	readonly getVerificationCode = vi.fn(async () => '123451234512345123451234512345123451234512345');

	constructor(
		readonly input: VoiceTransportInput,
		readonly callbacks: VoiceTransportCallbacks,
	) {}
}

function createHarness(operationTimeoutMs = 1_000, onCreateTransport?: (input: VoiceTransportInput) => void) {
	const sent: GatewayVoiceStateUpdate[] = [];
	const events: { name: string; args: readonly unknown[]; stateWasCommitted: boolean }[] = [];
	const transports: FakeTransport[] = [];
	const client = {
		me: { id: BOT_ID },
		gateway: {
			calculateShardId: () => 0,
			send: async (_shardId: number, payload: GatewayVoiceStateUpdate) => {
				sent.push(payload);
				return true;
			},
		},
		events: {
			emit(name: string, ...args: readonly unknown[]) {
				const connection = args[0] as VoiceConnection;
				const next = args[1];
				events.push({
					name,
					args,
					stateWasCommitted: name !== 'voiceConnectionStateChange' || connection.state === next,
				});
			},
		},
		logger: { warn: vi.fn() },
	};
	const transportFactory: VoiceTransportFactory = (input, callbacks) => {
		onCreateTransport?.(input);
		const transport = new FakeTransport(input, callbacks);
		transports.push(transport);
		return transport;
	};
	const manager = VoiceManager.create({ operationTimeoutMs }, transportFactory);
	manager.attach(client);
	return { client, events, manager, sent, transportFactory, transports };
}

function voiceStatePacket(options: {
	channelId: string | null;
	sessionId?: string;
	selfMute?: boolean;
	selfDeaf?: boolean;
}): GatewayDispatchPayload {
	return {
		op: GatewayOpcodes.Dispatch,
		t: 'VOICE_STATE_UPDATE',
		s: 1,
		d: {
			guild_id: GUILD_ID,
			channel_id: options.channelId,
			user_id: BOT_ID,
			session_id: options.sessionId ?? 'session-one',
			deaf: false,
			mute: false,
			self_deaf: options.selfDeaf ?? true,
			self_mute: options.selfMute ?? false,
			self_video: false,
			suppress: false,
			request_to_speak_timestamp: null,
		},
	} as GatewayDispatchPayload;
}

function voiceServerPacket(
	token = 'token-one',
	endpoint: string | null = 'voice.example.test',
): GatewayDispatchPayload {
	return {
		op: GatewayOpcodes.Dispatch,
		t: 'VOICE_SERVER_UPDATE',
		s: 2,
		d: { guild_id: GUILD_ID, token, endpoint },
	} as GatewayDispatchPayload;
}

async function flushGatewayWork(iterations = 8) {
	for (let index = 0; index < iterations; index++) await Promise.resolve();
}

async function connectReady(harness: ReturnType<typeof createHarness>, selfDeaf = true) {
	const pending = harness.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_ONE, selfDeaf });
	harness.manager.enqueueGatewayDispatch(voiceServerPacket(), 0);
	harness.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_ONE, selfDeaf }), 0);
	await flushGatewayWork();
	const transport = harness.transports.at(-1)!;
	transport.readiness.resolve();
	const connection = await pending;
	return { connection, transport };
}

describe('VoiceManager', () => {
	test('play and receive enforce readiness, undeafened state, bounds, and bounded recovery buffering', async () => {
		const harness = createHarness();
		const { connection, transport } = await connectReady(harness, true);
		const source = {
			async *[Symbol.asyncIterator]() {
				yield Uint8Array.of(0xf8, 0xff, 0xfe);
			},
		};
		expect(connection.play(source)).toBeInstanceOf(VoicePlayback);
		expect(transport.play).toHaveBeenCalledExactlyOnceWith(source);
		expect(() => connection.receive(OTHER_ID)).toThrowError(
			expect.objectContaining({
				code: 'VOICE_NOT_CONNECTED',
				metadata: expect.objectContaining({ reason: 'self-deafened' }),
			}),
		);

		const undeaf = connection.setSelfState({ selfDeaf: false });
		harness.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_ONE, selfDeaf: false }), 0);
		await flushGatewayWork();
		await undeaf;
		expect(() => connection.receive(OTHER_ID, { maxBufferedPackets: 0 })).toThrowError(
			expect.objectContaining({ code: 'VOICE_INVALID_ARGUMENT' }),
		);

		const stream = connection.receive(OTHER_ID, { maxBufferedPackets: 1 });
		const pkt1 = { userId: OTHER_ID, opus: Uint8Array.of(1), sequence: 1, timestamp: 960, ssrc: 42 };
		const pkt2 = { ...pkt1, opus: Uint8Array.of(2), sequence: 2, timestamp: 1_920 };
		transport.callbacks.onAudioPacket(pkt1);
		transport.callbacks.onAudioPacket(pkt2);
		pkt2.opus[0] = 9;
		expect(await stream.next()).toEqual({
			done: false,
			value: expect.objectContaining({ opus: Uint8Array.of(2), sequence: 2 }),
		});

		transport.callbacks.onRecovering();
		expect(() => connection.play(source)).toThrowError(expect.objectContaining({ code: 'VOICE_NOT_CONNECTED' }));
		const pending = stream.next();
		transport.callbacks.onAudioPacket({ ...pkt2, opus: Uint8Array.of(3), sequence: 3 });
		transport.callbacks.onRecovered();
		transport.callbacks.onAudioPacket({ ...pkt2, opus: Uint8Array.of(4), sequence: 4 });
		expect(await pending).toEqual({
			done: false,
			value: expect.objectContaining({ opus: Uint8Array.of(4), sequence: 4 }),
		});

		await harness.manager.close();
		expect(await stream.next()).toEqual({ done: true, value: undefined });
	});

	test('deduplicates connect, snapshots Gateway packets, freezes committed state, and isolates recreated connections', async () => {
		const harness = createHarness();
		const first = harness.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_ONE });
		expect(harness.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_ONE })).toBe(first);
		const connection = harness.manager.connections.get(GUILD_ID)!;
		expect(connection.channelId).toBeNull();
		expect(harness.sent).toEqual([
			{
				op: GatewayOpcodes.VoiceStateUpdate,
				d: { guild_id: GUILD_ID, channel_id: CHANNEL_ONE, self_mute: false, self_deaf: true },
			},
		]);
		expect('set' in harness.manager.connections).toBe(false);

		const serverPacket = voiceServerPacket('token-before-mutation');
		harness.manager.enqueueGatewayDispatch(serverPacket, 0);
		(serverPacket.d as { token: string }).token = 'token-after-mutation';
		harness.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_ONE }), 0);
		await flushGatewayWork();

		expect(harness.transports[0].input).toMatchObject({
			guildId: GUILD_ID,
			channelId: CHANNEL_ONE,
			token: 'token-before-mutation',
			endpoint: 'voice.example.test',
		});
		harness.transports[0].readiness.resolve();
		await expect(first).resolves.toBe(connection);
		expect(Object.isFrozen(connection.state)).toBe(true);
		expect(Object.isFrozen(connection.state.confirmed)).toBe(true);
		expect(harness.events.every(e => e.stateWasCommitted)).toBe(true);

		// Queued dispatches after terminal destroy do not leak into a newly created connection
		let reconnecting: Promise<VoiceConnection> | undefined;
		harness.client.events.emit = (name, _conn, next) => {
			if (name === 'voiceConnectionStateChange' && (next as { status?: unknown }).status === 'destroyed') {
				reconnecting = harness.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_ONE });
			}
		};
		harness.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: null }), 0);
		harness.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: null }), 0);
		await flushGatewayWork();
		expect(connection.state.status).toBe('destroyed');
		expect(harness.manager.connections.get(GUILD_ID)?.state.status).toBe('connecting');

		harness.manager.enqueueGatewayDispatch(voiceServerPacket('token-two'), 0);
		harness.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_ONE, sessionId: 'session-two' }), 0);
		await flushGatewayWork();
		harness.transports.at(-1)!.readiness.resolve();
		await expect(reconnecting).resolves.toBe(harness.manager.connections.get(GUILD_ID));
	});

	test('requires explicit move, preserves identity, handles external moves, and confirms atomic self-state updates', async () => {
		const harness = createHarness();
		const { connection, transport: firstTransport } = await connectReady(harness);

		await expect(harness.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO })).rejects.toMatchObject({
			code: 'VOICE_MOVE_REQUIRED',
		});

		const moved = harness.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO, move: true });
		harness.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_TWO, sessionId: 'session-two' }), 0);
		harness.manager.enqueueGatewayDispatch(voiceServerPacket('token-two'), 0);
		await flushGatewayWork();
		expect(firstTransport.close).toHaveBeenCalledOnce();
		harness.transports[1].readiness.resolve();
		await expect(moved).resolves.toBe(connection);
		expect(connection.state).toMatchObject({ status: 'ready', confirmed: { channelId: CHANNEL_TWO } });

		// Self-state update confirms without replacing transport, while mismatched authoritative state conflicts
		const mismatch = harness.manager
			.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO, selfMute: true })
			.catch(error => error);
		harness.manager.enqueueGatewayDispatch(
			voiceStatePacket({ channelId: CHANNEL_TWO, sessionId: 'session-two', selfMute: false, selfDeaf: true }),
			0,
		);
		await flushGatewayWork();
		await expect(mismatch).resolves.toMatchObject({ code: 'VOICE_OPERATION_CONFLICT' });

		const updated = connection.setSelfState({ selfMute: true });
		expect(harness.sent.at(-1)).toEqual({
			op: GatewayOpcodes.VoiceStateUpdate,
			d: { guild_id: GUILD_ID, channel_id: CHANNEL_TWO, self_mute: true, self_deaf: true },
		});
		harness.manager.enqueueGatewayDispatch(
			voiceStatePacket({ channelId: CHANNEL_TWO, sessionId: 'session-two', selfMute: true, selfDeaf: true }),
			0,
		);
		await flushGatewayWork();
		await expect(updated).resolves.toBeUndefined();
		expect(connection.state).toMatchObject({ status: 'ready', confirmed: { selfMute: true, selfDeaf: true } });
		expect(harness.transports).toHaveLength(2);

		// External channel move waits for a new session before replacing transport
		harness.manager.enqueueGatewayDispatch(voiceServerPacket('token-three'), 0);
		await flushGatewayWork();
		expect(harness.transports).toHaveLength(2);
		expect(connection.state.status).toBe('recovering');
		harness.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_ONE, sessionId: 'session-three' }), 0);
		await flushGatewayWork();
		expect(harness.transports).toHaveLength(3);
		harness.transports[2].readiness.resolve();
		await flushGatewayWork();
		expect(connection.state).toMatchObject({ status: 'ready', confirmed: { channelId: CHANNEL_ONE } });
	});

	test('retains DAVE identity/resources across same-channel recovery and endpoint-null gaps, but not across channel moves', async () => {
		const daveFactory = createDaveSessionFactory();
		const signatureKeys: Uint8Array[] = [];
		const transportFactory: VoiceTransportFactory = (input, callbacks) => {
			const session = daveFactory(
				{ channelId: input.channelId, userId: input.userId },
				{
					sendJson: () => {},
					sendBinary: (opcode, payload) => {
						if (opcode === 26) signatureKeys.push(decodeKeyPackage(payload).leafNode.signatureKey);
					},
					onReady: () => {},
					onRecovering: callbacks.onRecovering,
					onVoicePrivacyCodeChange: callbacks.onVoicePrivacyCodeChange,
				},
			);
			void session.setProtocolVersion(1);
			return {
				ready: Promise.resolve(),
				play: () =>
					VoicePlayback.create(
						Promise.resolve(),
						() => Promise.resolve(),
						() => 0,
					),
				abortPlayback: () => {},
				close: async () => session.close(),
				getVerificationCode: userId => session.getVerificationCode(userId),
			};
		};
		transportFactory.retainResourcesForReplacement = () => daveFactory.retain();
		const harness = createHarness();
		const manager = VoiceManager.create({ operationTimeoutMs: 1_000 }, transportFactory);
		manager.attach(harness.client);

		const connected = manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_ONE });
		manager.enqueueGatewayDispatch(voiceServerPacket(), 0);
		manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_ONE }), 0);
		await connected;
		const firstKey = signatureKeys[0]!;

		// Endpoint-null failover reuses session and retains identity
		manager.enqueueGatewayDispatch(voiceServerPacket('unallocated', null), 0);
		await flushGatewayWork();
		manager.enqueueGatewayDispatch(voiceServerPacket('token-two', 'voice-two.example.test'), 0);
		await flushGatewayWork();
		expect(signatureKeys[1]).toEqual(firstKey);

		// Same-channel session replacement retains identity
		manager.enqueueGatewayDispatch(voiceServerPacket('token-three'), 0);
		manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_ONE, sessionId: 'session-two' }), 0);
		await flushGatewayWork();
		expect(signatureKeys[2]).toEqual(firstKey);

		// Channel move replaces identity
		const moved = manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO, move: true });
		manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_TWO, sessionId: 'session-three' }), 0);
		manager.enqueueGatewayDispatch(voiceServerPacket('token-four'), 0);
		await moved;
		expect(signatureKeys[3]).not.toEqual(firstKey);

		await manager.close();
		await daveFactory.close();
	});

	test('releases replacement resource leases on close/construct errors, failover close errors, and manager teardown', async () => {
		for (const failure of ['close', 'construct'] as const) {
			const order: string[] = [];
			const harness = createHarness(1_000, input => {
				if (failure === 'construct' && input.sessionId === 'session-two') {
					order.push('construct');
					throw new Error('construct failed');
				}
			});
			harness.transportFactory.retainResourcesForReplacement = () => {
				order.push('acquire');
				return () => order.push('release');
			};
			const { connection, transport } = await connectReady(harness);
			transport.close.mockImplementation(async () => {
				order.push('close');
				if (failure === 'close') throw new Error('close failed');
			});
			harness.manager.enqueueGatewayDispatch(voiceServerPacket('token-two'), 0);
			harness.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_ONE, sessionId: 'session-two' }), 0);
			await flushGatewayWork();
			expect(order).toEqual(
				failure === 'close' ? ['acquire', 'close', 'release'] : ['acquire', 'close', 'construct', 'release'],
			);
			expect(connection.state).toMatchObject({ status: 'destroyed', reason: 'terminal-failure' });
		}

		// Endpoint-null close failure logs warn and releases lease on manager teardown
		const gapOrder: string[] = [];
		const gapHarness = createHarness();
		gapHarness.transportFactory.retainResourcesForReplacement = () => {
			gapOrder.push('acquire');
			return () => gapOrder.push('release');
		};
		const { connection: gapConn, transport: gapTransport } = await connectReady(gapHarness);
		const closeErr = new Error('UDP close failed');
		gapTransport.close.mockRejectedValueOnce(closeErr);
		gapHarness.manager.enqueueGatewayDispatch(voiceServerPacket('unallocated', null), 0);
		await flushGatewayWork();
		expect(gapConn.state.status).toBe('recovering');
		expect(gapHarness.client.logger.warn).toHaveBeenCalledWith('@slipher/voice transport close', closeErr);
		await gapHarness.manager.close();
		expect(gapOrder).toEqual(['acquire', 'release']);

		// Pending transport close invalidated by manager close releases lease once
		const pendingOrder: string[] = [];
		const closeDeferred = new Deferred<void>();
		const pendingHarness = createHarness();
		pendingHarness.transportFactory.retainResourcesForReplacement = () => {
			pendingOrder.push('acquire');
			return () => pendingOrder.push('release');
		};
		const { transport: pendingTransport } = await connectReady(pendingHarness);
		pendingTransport.close.mockImplementation(async () => {
			pendingOrder.push('close');
			return closeDeferred.promise;
		});
		pendingHarness.manager.enqueueGatewayDispatch(voiceServerPacket('token-two'), 0);
		pendingHarness.manager.enqueueGatewayDispatch(
			voiceStatePacket({ channelId: CHANNEL_ONE, sessionId: 'session-two' }),
			0,
		);
		await flushGatewayWork();
		const closing = pendingHarness.manager.close();
		expect(pendingOrder).toEqual(['acquire', 'close', 'release']);
		closeDeferred.resolve();
		await closing;
		expect(pendingOrder).toEqual(['acquire', 'close', 'release']);
	});

	test('handles overridden intents, rejected moves, and previous-transport recovery during pending moves', async () => {
		// Overridden initial intent adopts authoritative Discord channel
		const h1 = createHarness();
		const overridden = h1.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_ONE }).catch(e => e);
		h1.manager.enqueueGatewayDispatch(voiceServerPacket(), 0);
		h1.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_TWO, sessionId: 'session-two' }), 0);
		await flushGatewayWork();
		await expect(overridden).resolves.toMatchObject({
			code: 'VOICE_OPERATION_CONFLICT',
			metadata: expect.objectContaining({ reason: 'authoritative-state-overrode-intent' }),
		});
		h1.transports[0].readiness.resolve();
		await flushGatewayWork();
		expect(h1.manager.connections.get(GUILD_ID)?.state).toMatchObject({
			status: 'ready',
			confirmed: { channelId: CHANNEL_TWO },
		});

		// Discord rejecting a move preserves ready or recovering state without closing transport
		for (const recovering of [false, true]) {
			const h = createHarness();
			const { connection, transport } = await connectReady(h);
			if (recovering) transport.callbacks.onRecovering();
			const rejected = h.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO, move: true }).catch(e => e);
			h.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_ONE }), 0);
			await flushGatewayWork();
			await expect(rejected).resolves.toMatchObject({ code: 'VOICE_OPERATION_CONFLICT' });
			expect(connection.state).toMatchObject({
				status: recovering ? 'recovering' : 'ready',
				confirmed: { channelId: CHANNEL_ONE },
			});
			expect(transport.close).not.toHaveBeenCalled();
			if (recovering) {
				transport.callbacks.onRecovered();
				expect(connection.state.status).toBe('ready');
			}
		}

		// Previous transport recovering does not complete a pending move
		const h3 = createHarness();
		const { connection: c3, transport: t3 } = await connectReady(h3);
		t3.callbacks.onRecovering();
		const moved = h3.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO, move: true });
		t3.callbacks.onRecovered();
		expect(c3.state).toMatchObject({ status: 'moving', target: { channelId: CHANNEL_TWO } });
		h3.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_TWO, sessionId: 'session-two' }), 0);
		h3.manager.enqueueGatewayDispatch(voiceServerPacket('token-two'), 0);
		await flushGatewayWork();
		h3.transports[1].readiness.resolve();
		await expect(moved).resolves.toBe(c3);
	});

	test('recovers cleanly when move or same-channel send fails before or after authoritative confirmation', async () => {
		for (const recovering of [false, true]) {
			const h = createHarness();
			const { connection, transport } = await connectReady(h);
			if (recovering) transport.callbacks.onRecovering();
			h.client.gateway.send = async () => false;
			await expect(h.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO, move: true })).rejects.toMatchObject({
				code: 'VOICE_CONNECTION_FAILED',
			});
			expect(connection.state).toMatchObject({
				status: recovering ? 'recovering' : 'ready',
				confirmed: { channelId: CHANNEL_ONE },
			});
		}

		// Move send vetoed/rejected after Discord confirms target channel enters recovering and applies next server update
		for (const settleSend of [
			(send: Deferred<boolean>) => send.resolve(false),
			(send: Deferred<boolean>) => send.reject(new Error('Gateway unavailable')),
		]) {
			const h = createHarness();
			const { connection, transport } = await connectReady(h);
			const send = new Deferred<boolean>();
			h.client.gateway.send = () => send.promise;
			const moved = h.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO, move: true }).catch(e => e);
			h.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_TWO, sessionId: 'session-two' }), 0);
			await flushGatewayWork();
			settleSend(send);
			await expect(moved).resolves.toMatchObject({ code: 'VOICE_CONNECTION_FAILED' });
			expect(connection.state).toMatchObject({ status: 'recovering', confirmed: { channelId: CHANNEL_TWO } });
			expect(transport.close).not.toHaveBeenCalled();
			h.manager.enqueueGatewayDispatch(voiceServerPacket('token-two'), 0);
			await flushGatewayWork();
			h.transports[1].readiness.resolve();
			await flushGatewayWork();
			expect(connection.state).toMatchObject({ status: 'ready', confirmed: { channelId: CHANNEL_TWO } });
		}

		// Same-channel update failing during recovery keeps recovering
		const h3 = createHarness();
		const { connection: c3, transport: t3 } = await connectReady(h3);
		const sendResult = new Deferred<boolean>();
		h3.client.gateway.send = () => sendResult.promise;
		const updated = h3.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_ONE, selfMute: true });
		t3.callbacks.onRecovering();
		sendResult.resolve(false);
		await expect(updated).rejects.toMatchObject({ code: 'VOICE_CONNECTION_FAILED' });
		expect(c3.state).toMatchObject({ status: 'recovering', confirmed: { channelId: CHANNEL_ONE } });
	});

	test('disconnect, external destroy, and manager close deregister before terminal events and tolerate transport close failures', async () => {
		// Early disconnect before confirmed state
		const h1 = createHarness();
		const connecting = h1.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_ONE }).catch(e => e);
		const disconnected = h1.manager.disconnect(GUILD_ID);
		expect(h1.manager.connections.get(GUILD_ID)?.state).toMatchObject({ status: 'disconnecting', confirmed: null });
		await expect(connecting).resolves.toMatchObject({ code: 'VOICE_OPERATION_CONFLICT' });
		await flushGatewayWork();
		h1.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: CHANNEL_ONE }), 0);
		await flushGatewayWork();
		// Discord confirming the join while disconnecting must re-send the leave, not adopt the channel
		expect(h1.manager.connections.get(GUILD_ID)?.state).toMatchObject({
			status: 'disconnecting',
			confirmed: { channelId: CHANNEL_ONE },
		});
		expect(h1.sent.filter(payload => payload.d.channel_id === null).length).toBeGreaterThanOrEqual(2);
		h1.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: null }), 0);
		await flushGatewayWork();
		await expect(disconnected).resolves.toBeUndefined();
		expect(h1.manager.connections.has(GUILD_ID)).toBe(false);

		// External destroy and manager.close both remove connection before emitting destroyed
		for (const mode of ['external', 'close'] as const) {
			const h = createHarness();
			const { connection } = await connectReady(h);
			const observations: { registered: boolean; stateWasCommitted: boolean }[] = [];
			h.client.events.emit = (name, ...args) => {
				if (name !== 'voiceConnectionStateChange') return;
				const conn = args[0] as VoiceConnection;
				const next = args[1] as { status?: unknown };
				if (next.status !== 'destroyed') return;
				observations.push({
					registered: h.manager.connections.has(conn.guildId),
					stateWasCommitted: conn.state === next,
				});
			};
			if (mode === 'external') {
				h.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: null }), 0);
				await flushGatewayWork();
			} else {
				await h.manager.close();
			}
			expect(connection.state.status).toBe('destroyed');
			expect(observations).toEqual([{ registered: false, stateWasCommitted: true }]);
		}

		// Explicit disconnect continues when transport.close rejects
		const h3 = createHarness();
		const { transport: t3 } = await connectReady(h3);
		const closeErr = new Error('UDP close failed');
		t3.close.mockRejectedValueOnce(closeErr);
		const disc = h3.manager.disconnect(GUILD_ID);
		await flushGatewayWork();
		expect(h3.client.logger.warn).toHaveBeenCalledWith('@slipher/voice transport close', closeErr);
		h3.manager.enqueueGatewayDispatch(voiceStatePacket({ channelId: null }), 0);
		await flushGatewayWork();
		await expect(disc).resolves.toBeUndefined();
	});

	test('restores move coordination when a superseding disconnect fails or times out', async () => {
		vi.useFakeTimers();
		try {
			const cases: Array<{ expectedCode: string; sendLeave: () => Promise<boolean> }> = [
				{ expectedCode: 'VOICE_CONNECTION_FAILED', sendLeave: async () => false },
				{ expectedCode: 'VOICE_CONNECTION_FAILED', sendLeave: async () => Promise.reject(new Error('Gateway down')) },
				{ expectedCode: 'VOICE_OPERATION_TIMEOUT', sendLeave: () => new Promise<boolean>(() => {}) },
			];
			for (const { expectedCode, sendLeave } of cases) {
				const h = createHarness(25);
				const { connection } = await connectReady(h);
				h.client.gateway.send = async (_shardId, payload) =>
					payload.d.channel_id === CHANNEL_TWO ? true : sendLeave();
				const moved = h.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO, move: true }).catch(e => e);
				const disconnected = h.manager.disconnect(GUILD_ID).catch(e => e);
				if (expectedCode === 'VOICE_OPERATION_TIMEOUT') await vi.advanceTimersByTimeAsync(25);

				await expect(moved).resolves.toMatchObject({ code: 'VOICE_OPERATION_CONFLICT' });
				await expect(disconnected).resolves.toMatchObject({ code: expectedCode });
				await flushGatewayWork();
				expect(connection.state).toMatchObject({ status: 'recovering', confirmed: { channelId: CHANNEL_ONE } });
				expect(h.transports[1].input).toMatchObject({
					channelId: CHANNEL_ONE,
					sessionId: 'session-one',
					token: 'token-one',
				});
				h.transports[1].readiness.resolve();
				await flushGatewayWork();
				expect(connection.state).toMatchObject({ status: 'ready', confirmed: { channelId: CHANNEL_ONE } });
			}
		} finally {
			vi.useRealTimers();
		}
	});

	test('exposes DAVE verification codes and normalizes inactive, typed, recovering, invalid, and destroyed errors', async () => {
		const harness = createHarness();
		const { connection, transport } = await connectReady(harness);

		await expect(connection.getVerificationCode(OTHER_ID)).rejects.toMatchObject({
			code: 'VOICE_VERIFICATION_UNAVAILABLE',
			metadata: { reason: 'dave_inactive' },
		});
		expect(transport.getVerificationCode).not.toHaveBeenCalled();

		const code = '123451234512345123451234512345';
		transport.callbacks.onVoicePrivacyCodeChange(code);
		expect(connection.voicePrivacyCode).toBe(code);
		expect(harness.events.at(-1)).toMatchObject({ name: 'voicePrivacyCodeChange' });
		await expect(connection.getVerificationCode(OTHER_ID)).resolves.toHaveLength(45);
		await expect(connection.getVerificationCode('not-a-snowflake')).rejects.toMatchObject({
			code: 'VOICE_INVALID_ARGUMENT',
		});
		await expect(connection.getVerificationCode(BOT_ID)).rejects.toMatchObject({
			code: 'VOICE_INVALID_ARGUMENT',
			metadata: { reason: 'self-verification' },
		});

		const untypedCause = new Error('participant left during verification');
		transport.getVerificationCode.mockRejectedValueOnce(untypedCause);
		const untypedFail = await connection.getVerificationCode(OTHER_ID).catch(e => e);
		expect(untypedFail).toMatchObject({
			code: 'VOICE_VERIFICATION_UNAVAILABLE',
			metadata: { guildId: GUILD_ID, userId: OTHER_ID, status: 'ready', reason: 'derivation_failed' },
		});
		expect(untypedFail.cause).toBe(untypedCause);

		for (const reason of ['participant_not_present', 'participant_changed'] as const) {
			transport.getVerificationCode.mockRejectedValueOnce(
				new DaveVerificationError(reason, { cause: new Error('hidden') }),
			);
			const failure = await connection.getVerificationCode(OTHER_ID).catch(e => e);
			expect(failure).toMatchObject({ code: 'VOICE_VERIFICATION_UNAVAILABLE', metadata: { reason } });
			expect(failure.cause).toBeUndefined();
		}

		const scryptCause = new Error('scrypt failed');
		transport.getVerificationCode.mockRejectedValueOnce(
			new DaveVerificationError('derivation_failed', { cause: scryptCause }),
		);
		const derivedFail = await connection.getVerificationCode(OTHER_ID).catch(e => e);
		expect(derivedFail).toMatchObject({
			code: 'VOICE_VERIFICATION_UNAVAILABLE',
			metadata: { reason: 'derivation_failed' },
		});
		expect(derivedFail.cause).toBe(scryptCause);

		// Recovery starting during derivation rejects with connection_not_ready
		const inFlight = new Deferred<string>();
		transport.getVerificationCode.mockReturnValueOnce(inFlight.promise);
		const pendingCode = connection.getVerificationCode(OTHER_ID);
		transport.callbacks.onRecovering();
		inFlight.resolve('123451234512345123451234512345123451234512345');
		await expect(pendingCode).rejects.toMatchObject({
			code: 'VOICE_VERIFICATION_UNAVAILABLE',
			metadata: { status: 'recovering', reason: 'connection_not_ready' },
		});
		await expect(connection.getVerificationCode(OTHER_ID)).rejects.toMatchObject({
			code: 'VOICE_VERIFICATION_UNAVAILABLE',
			metadata: { status: 'recovering', reason: 'connection_not_ready' },
		});

		await harness.manager.close();
		await expect(connection.getVerificationCode(OTHER_ID)).rejects.toMatchObject({
			code: 'VOICE_CONNECTION_DESTROYED',
		});
	});

	test('times out initial connects and restores ready/recovering/endpoint-null states when moves time out', async () => {
		vi.useFakeTimers();
		try {
			// Initial connect timeout destroys record and sends leave
			const h1 = createHarness(25);
			const initial = h1.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_ONE }).catch(e => e);
			await vi.advanceTimersByTimeAsync(25);
			await expect(initial).resolves.toMatchObject({ code: 'VOICE_OPERATION_TIMEOUT' });
			expect(h1.manager.connections.has(GUILD_ID)).toBe(false);
			expect(h1.sent.map(p => p.d.channel_id)).toEqual([CHANNEL_ONE, null]);

			// Move timeouts restore ready or recovering state
			for (const recovering of [false, true]) {
				const h = createHarness(25);
				const { connection, transport } = await connectReady(h);
				if (recovering) transport.callbacks.onRecovering();
				const moved = h.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO, move: true }).catch(e => e);
				await vi.advanceTimersByTimeAsync(25);
				await expect(moved).resolves.toMatchObject({ code: 'VOICE_OPERATION_TIMEOUT' });
				expect(connection.state).toMatchObject({
					status: recovering ? 'recovering' : 'ready',
					confirmed: { channelId: CHANNEL_ONE },
				});
				if (recovering) {
					transport.callbacks.onRecovered();
					expect(connection.state.status).toBe('ready');
				}
			}

			// Move timeout during endpoint-null gap retains session coordination for next server update
			const h3 = createHarness(25);
			const { connection: c3 } = await connectReady(h3);
			h3.manager.enqueueGatewayDispatch(voiceServerPacket('unallocated', null), 0);
			await flushGatewayWork();
			const moved = h3.manager.connect({ guildId: GUILD_ID, channelId: CHANNEL_TWO, move: true }).catch(e => e);
			await vi.advanceTimersByTimeAsync(25);
			await expect(moved).resolves.toMatchObject({ code: 'VOICE_OPERATION_TIMEOUT' });
			expect(c3.state).toMatchObject({ status: 'recovering', confirmed: { channelId: CHANNEL_ONE } });
			h3.manager.enqueueGatewayDispatch(voiceServerPacket('token-two', 'voice-two.example.test'), 0);
			await flushGatewayWork();
			expect(h3.transports[1].input).toMatchObject({
				channelId: CHANNEL_ONE,
				sessionId: 'session-one',
				token: 'token-two',
			});
		} finally {
			vi.useRealTimers();
		}
	});
});
