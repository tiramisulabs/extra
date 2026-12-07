import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { MessageFlags } from 'seyfert';
import { expect, test } from 'vitest';
import { defineProject, defineScenario, type LabAction, type Project } from '../src';
import { validateLabAction } from '../src/protocol';
import { createCheckpoint, createSession, replay } from '../src/runtime';

const fixture = resolve(process.cwd(), 'test/fixtures/project.cjs');
const require = createRequire(fixture);
const { project } = require(fixture) as { project: Project };
const preset = { scenario: { id: 'flow', version: 1 } };
const slash = { kind: 'user', actor: 'alice', verb: 'slash', command: 'flow' } as const;
const click = {
	kind: 'user',
	actor: 'alice',
	verb: 'click',
	customId: 'open',
	source: { channel: 'channel', contains: 'Panel', customId: 'open' },
} as const;
const modal = async (session: ReturnType<typeof createSession>, actor = 'alice') => {
	const userId = (await session.describe()).refs[actor];
	return (
		(await session.inspect()).pending as {
			modals: {
				userId: string;
				interactionId: string;
				closed: boolean;
				customId: string;
				source?: {
					channelId?: string;
					messageId?: string;
					customId?: string;
					commandName?: string;
					group?: string;
					subcommand?: string;
					options?: unknown;
				};
			}[];
		}
	).modals.find(item => item.userId === userId);
};

test('closing, trigger reopening, reused customId isolation, and submit keep modal state consistent', async () => {
	const session = createSession(project, preset);
	await session.start();
	try {
		await session.act(slash);
		await session.act(slash);
		const panels = (await session.view('alice', 'channel')).messages.filter(item => item.payload.content === 'Panel');
		expect(panels).toHaveLength(2);
		const firstClick = { ...click, source: { channel: 'channel', messageRef: panels[0].id, customId: 'open' } };
		await session.act(firstClick);
		const first = await modal(session);
		const description = await session.describe();
		expect(first).toMatchObject({
			customId: 'answer',
			closed: false,
			source: { channelId: description.refs.channel, messageId: panels[0].id, customId: 'open' },
		});

		await session.act({ kind: 'local', op: 'closeModal', actor: 'alice', customId: 'answer' });
		expect((await modal(session))?.closed).toBe(true);
		// Reused customId on another message cannot reopen the first modal.
		await expect(
			session.act({ ...click, source: { channel: 'channel', messageRef: panels[1].id, customId: 'open' } }),
		).rejects.toThrow('unfinished form “Answer”');
		expect(await session.act(firstClick)).toMatchObject({ dispatchIds: [], summary: 'modal reopened' });
		expect(await modal(session)).toMatchObject({ interactionId: first?.interactionId, closed: false });

		await session.act({ kind: 'local', op: 'closeModal', actor: 'alice', customId: 'answer' });
		await session.act({ kind: 'local', op: 'reopenModal', actor: 'alice', customId: 'answer' });
		expect((await modal(session))?.closed).toBe(false);
		await expect(session.act({ ...slash, command: 'private-panel' })).rejects.toThrow('unfinished form “Answer”');

		await session.act({
			kind: 'user',
			actor: 'alice',
			verb: 'submitModal',
			customId: 'answer',
			fields: { value: 'yes' },
		});
		expect(await modal(session)).toBeUndefined();
		await session.act(firstClick);
		expect((await modal(session))?.interactionId).not.toBe(first?.interactionId);
		await session.reset();
		expect((await session.inspect()).pending).toMatchObject({ modals: [] });
	} finally {
		await session.dispose();
	}
});

test('slash opener matches channel/subcommand/options and modal timeout permits a new dispatch', async () => {
	const session = createSession(project, preset);
	await session.start();
	try {
		const command = {
			kind: 'user',
			actor: 'alice',
			verb: 'slash',
			command: 'support',
			subcommand: 'form',
			options: { topic: 'a' },
		} as const;
		await session.act(command);
		await session.act({ kind: 'local', op: 'closeModal', actor: 'alice', customId: 'support-form' });
		for (const different of [
			{ ...command, channel: 'other-channel' },
			{ ...command, subcommand: 'other', options: undefined },
			{ ...command, options: { topic: 'b' } },
		])
			await expect(session.act(different)).rejects.toThrow('unfinished form “Support form”');
		const first = await modal(session);
		expect(first?.source).toMatchObject({
			channelId: (await session.describe()).refs.channel,
			commandName: 'support',
			subcommand: 'form',
			options: { topic: 'a' },
		});
		expect(first?.source?.group).toBeUndefined();
		expect(await session.act(command)).toMatchObject({ dispatchIds: [], summary: 'modal reopened' });
		expect(await modal(session)).toMatchObject({ interactionId: first?.interactionId, closed: false });
		await session.act({
			kind: 'user',
			actor: 'alice',
			verb: 'submitModal',
			customId: 'support-form',
			fields: { value: 'done' },
		});

		await session.act({ kind: 'user', actor: 'alice', verb: 'slash', command: 'short-flow' });
		const shortClick = {
			...click,
			customId: 'open-short',
			source: { channel: 'channel', contains: 'Short panel', customId: 'open-short' },
		} as const;
		await session.act(shortClick);
		const stale = await modal(session);
		await new Promise(done => setTimeout(done, 150));
		expect(await modal(session)).toBeUndefined();
		expect((await session.act(shortClick)).dispatchIds).toHaveLength(1);
		expect((await modal(session))?.interactionId).not.toBe(stale?.interactionId);
	} finally {
		await session.dispose();
	}
});

test('dismiss is owner-local, rejects double dismiss, excludes locate, and replays exact creation', async () => {
	const session = createSession(project, preset);
	await session.start();
	let checkpoint;
	try {
		await session.act({ kind: 'user', actor: 'alice', verb: 'slash', command: 'private-panel' });
		await session.act({ kind: 'user', actor: 'alice', verb: 'slash', command: 'private-panel' });
		await session.act({ kind: 'user', actor: 'bob', verb: 'slash', command: 'private-panel' });
		const aliceMessages = (await session.view('alice', 'channel')).messages.filter(
			item => item.payload.content === 'private panel',
		);
		expect(aliceMessages).toHaveLength(2);

		const dismissFirst = {
			kind: 'local',
			op: 'dismissMessage',
			actor: 'alice',
			source: { channel: 'channel', messageRef: aliceMessages[0].id },
		} as const;
		await session.act(dismissFirst);
		// Second dismiss of the same message must fail instead of consuming the newer identical ephemeral.
		await expect(session.act(dismissFirst)).rejects.toThrow('Message is no longer visible');
		expect(
			(await session.view('alice', 'channel')).messages
				.filter(item => item.payload.content === 'private panel')
				.map(item => item.id),
		).toEqual([aliceMessages[1].id]);
		// Bob's own ephemeral is untouched.
		expect((await session.view('bob', 'channel')).messages.some(item => item.payload.content === 'private panel')).toBe(
			true,
		);

		// Dismissing the remaining one excludes it from locate().
		await session.act({
			kind: 'local',
			op: 'dismissMessage',
			actor: 'alice',
			source: { channel: 'channel', contains: 'private panel' },
		});
		await expect(
			session.act({
				kind: 'user',
				actor: 'alice',
				verb: 'click',
				customId: 'private',
				source: { channel: 'channel', contains: 'private panel' },
			}),
		).rejects.toThrow('Locator matched 0');

		checkpoint = createCheckpoint(await session.log(), 'identical_ephemeral', [
			{ view: { actor: 'bob', channel: 'channel' }, contains: 'private panel' },
		]);
		expect(checkpoint.actions[3]).toMatchObject({ source: { sequence: aliceMessages[0].sequence } });
		expect(checkpoint.actions[3]).not.toHaveProperty('source.messageRef');
		// Reset must clear the dismissals recorded above, so the empty map is not vacuous.
		expect((await session.inspect()).local?.dismissed.alice).toHaveLength(2);
		await session.reset();
		expect((await session.inspect()).local).toEqual({ dismissed: {} });
	} finally {
		await session.dispose();
	}
	const replayed = await replay(project, checkpoint);
	const world = replayed.inspect.world as { messages: { id: string }[] };
	expect(replayed.inspect.local?.dismissed.alice).toEqual([world.messages[0].id, world.messages[1].id]);
});

test('replay maps embed-only and normalized V2 file ephemeral dismisses to visible text', async () => {
	const cases = [
		{ payload: { embeds: [{ title: 'Private title' }] }, text: 'Private title' },
		{
			payload: {
				flags: 32768,
				content: 'Hidden legacy content',
				embeds: [{ title: 'Hidden legacy embed' }],
				components: [
					{
						type: 13,
						id: 4,
						name: 'lab-parity.txt',
						size: 44,
						file: { url: 'https://cdn.discordapp.com/lab-parity.txt' },
					},
				],
			},
			text: 'lab-parity.txt',
		},
	];
	for (const { payload, text } of cases) {
		const embedded = defineProject({
			name: 'embed-dismiss',
			scenarios: [
				defineScenario({
					id: 'embed',
					version: 1,
					title: 'Embed',
					world(world) {
						const guild = world.guild('guild', { everyonePermissions: ['ViewChannel'] });
						const channel = world.channel('channel', guild);
						const alice = world.member('alice', guild);
						world.message('embed', channel, {
							...payload,
							flags: MessageFlags.Ephemeral | (payload.flags ?? 0),
							ownerId: alice,
						});
					},
					actors: () => ({ alice: { userId: 'alice', guildId: 'guild', channelId: 'channel' } }),
				}),
			],
			bot: () => ({}),
		});
		const embedPreset = { scenario: { id: 'embed', version: 1 } };
		const session = createSession(embedded, embedPreset);
		await session.start();
		let checkpoint;
		try {
			await session.act({
				kind: 'local',
				op: 'dismissMessage',
				actor: 'alice',
				source: { channel: 'channel', messageRef: 'embed' },
			});
			checkpoint = createCheckpoint(await session.log(), 'embed_dismiss', [
				{ view: { actor: 'alice', channel: 'channel' }, contains: text, absent: true },
			]);
			expect(checkpoint.actions[0]).toMatchObject({ source: { messageRef: 'embed', contains: text } });
		} finally {
			await session.dispose();
		}
		expect((await replay(embedded, checkpoint)).log.entries[0].outcome.ok).toBe(true);
	}
});

test('validates all local operations', () => {
	for (const action of [
		{ kind: 'local', op: 'closeModal', actor: 'alice', customId: 'answer' },
		{ kind: 'local', op: 'reopenModal', actor: 'alice', customId: 'answer' },
		{ kind: 'local', op: 'dismissMessage', actor: 'alice', source: { channel: 'channel', contains: 'private' } },
	] satisfies LabAction[])
		expect(() => validateLabAction(action)).not.toThrow();
	for (const action of [
		{ kind: 'local', op: 'dismissMessage', actor: 'alice', source: { channel: 'channel' } },
		{ kind: 'local', op: 'reopenModal', actor: 'alice' },
	])
		expect(() => validateLabAction(action)).toThrow('Invalid protocol');
});
