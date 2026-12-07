import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { apiUser } from '../../src/bot/payloads';
import { DiscordErrors, isDiscordError } from '../../src/bot/rest';
import { mockWorld } from '../../src/bot/world';

describe('message fetch and pagination', () => {
	test('resolves a seeded message from state and rejects a missing one', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'fetch-one-guild' });
		world.registerMember(guild.id, { user: apiUser({ id: 'fetch-one-actor' }) });
		const channel = world.registerChannel(guild.id, { id: 'fetch-one-channel' });
		world.registerMessage(channel.id, { id: 'seeded-message', content: 'real content' });

		const bot = await createMockBot({ world });
		try {
			const seeded = await bot.client.messages.fetch('seeded-message', channel.id, true);
			expect(seeded.id).toBe('seeded-message');
			expect(seeded.content).toBe('real content');
			expect(bot.world.query.message({ channelId: channel.id, id: 'seeded-message' })?.content).toBe('real content');
			expect(bot.world.query.message({ channelId: channel.id, id: 'missing' })).toBeUndefined();
			await expect(bot.client.messages.fetch('not-seeded', channel.id, true)).rejects.toSatisfy(error =>
				isDiscordError(error, { code: DiscordErrors.UnknownMessage.code }),
			);
		} finally {
			await bot.close();
		}
	});

	test('paginates messages newest-first across limit, before, after, boundary, and unknown anchors', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'page-guild' });
		const channel = world.registerChannel(guild.id, { id: 'page-channel' });
		for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) {
			world.registerMessage(channel.id, { id, content: id });
		}

		const bot = await createMockBot({ world });
		try {
			const fetchIds = async (query: Record<string, unknown>) =>
				(await bot.client.channels.fetchMessages(channel.id, query)).map(m => m.id);

			expect(await fetchIds({ limit: 2 })).toEqual(['m5', 'm4']);
			expect(await fetchIds({ before: 'm3' })).toEqual(['m2', 'm1']);
			expect(await fetchIds({ after: 'm3' })).toEqual(['m5', 'm4']);
			expect(await fetchIds({ before: 'm5', limit: 2 })).toEqual(['m4', 'm3']);
			expect(await fetchIds({ before: 'm1' })).toEqual([]);
			expect(await fetchIds({ after: 'm5' })).toEqual([]);
			expect(await fetchIds({ limit: 0 })).toEqual([]);
			// Unknown anchor falls back to unfiltered newest-first page.
			expect(await fetchIds({ before: 'does-not-exist' })).toEqual(['m5', 'm4', 'm3', 'm2', 'm1']);
			expect(await fetchIds({ after: 'does-not-exist' })).toEqual(['m5', 'm4', 'm3', 'm2', 'm1']);
		} finally {
			await bot.close();
		}
	});
});
