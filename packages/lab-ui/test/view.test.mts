import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveView } from '../src/app/state';
import type { LabSnapshot } from '../src/bridge';
import { FixtureClient } from '../src/dev/FixtureClient';

test('resolveView picks default, honors valid selections, follows guild across channels, and clears when empty', async () => {
	const snapshot = await new FixtureClient().connect();
	assert.deepEqual(resolveView(snapshot, {}), { actor: 'alice', guildId: 'guild', channel: 'general' });
	assert.deepEqual(resolveView(snapshot, { actor: 'bob', channel: 'staff' }), {
		actor: 'bob',
		guildId: 'guild',
		channel: 'staff',
	});
	assert.deepEqual(resolveView(snapshot, { actor: 'gone', channel: 'deleted' }), {
		actor: 'alice',
		guildId: 'guild',
		channel: 'general',
	});

	const session = snapshot.session;
	assert.ok(session);
	const withSecondGuild: LabSnapshot = {
		...snapshot,
		session: {
			...session,
			guilds: [
				...session.guilds,
				{
					id: 'other',
					name: 'Other',
					roles: [],
					members: [],
					channels: [{ id: 'lobby', name: 'lobby', type: 0, visibleTo: ['alice'] }],
				},
			],
		},
	};
	assert.deepEqual(resolveView(withSecondGuild, { channel: 'lobby' }), {
		actor: 'alice',
		guildId: 'other',
		channel: 'lobby',
	});
	assert.deepEqual(resolveView({ ...snapshot, session: undefined }, { actor: 'bob', channel: 'staff' }), {
		actor: '',
		guildId: '',
		channel: '',
	});
});
