import { assert, describe, test } from 'vitest';
import { extractInteractionAttributes, interactionSpanName } from '../src/attributes';

describe('interaction attributes and span naming', () => {
	test('extractInteractionAttributes extracts command, guild, user, and shard fields', () => {
		const attrs = extractInteractionAttributes('command', {
			fullCommandName: 'admin ban',
			guildId: 'g1',
			channelId: 'c1',
			author: { id: 'u1' },
			interaction: { id: 'i1' },
			shardId: 2,
		});
		assert.equal(attrs['seyfert.interaction.kind'], 'command');
		assert.equal(attrs['seyfert.command'], 'admin ban');
		assert.equal(attrs['seyfert.guild_id'], 'g1');
		assert.equal(attrs['seyfert.user_id'], 'u1');
		assert.equal(attrs['seyfert.shard_id'], 2);
	});

	test('interactionSpanName follows spanName > string customId > class name > unknown without leaking runtime customId', () => {
		class VoteButton {
			customId = /^vote:\d+$/;
		}
		class ConfirmModal {
			filter() {
				return true;
			}
		}

		assert.equal(interactionSpanName('command', { fullCommandName: 'ping' }), 'command ping');
		assert.equal(
			interactionSpanName('component', { customId: 'open-settings:a1b2', command: { spanName: 'open-settings' } }),
			'component open-settings',
		);
		assert.equal(
			interactionSpanName('component', {
				customId: 'menu:profile',
				command: { spanName: (ctx: unknown) => `menu:${String((ctx as { customId: string }).customId).split(':')[1]}` },
			}),
			'component menu:profile',
		);
		assert.equal(
			interactionSpanName('component', {
				customId: 'btn-1',
				command: {
					customId: 'vote',
					spanName: () => {
						throw new Error('boom');
					},
				},
			}),
			'component vote',
		);
		assert.equal(
			interactionSpanName('component', { customId: 'vote', command: { customId: 'vote' } }),
			'component vote',
		);
		assert.equal(
			interactionSpanName('component', { customId: 'vote:849201', command: new VoteButton() }),
			'component VoteButton',
		);
		assert.equal(
			interactionSpanName('modal', { customId: 'confirm:849201', command: new ConfirmModal() }),
			'modal ConfirmModal',
		);
		assert.equal(interactionSpanName('component', { customId: 'vote:849201:yes' }), 'component unknown');
	});
});
