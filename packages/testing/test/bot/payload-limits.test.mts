import { MessageFlags } from 'seyfert';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createMockBot, type MockBot } from '../../src/bot/bot';
import { TEST_BOT_ID } from '../../src/bot/constants';
import { apiUser } from '../../src/bot/payloads';
import { DiscordErrors } from '../../src/bot/rest';
import { expectDiscordError, seedGuildFixture } from './_setup';

describe('outgoing payload limits (fail loud)', () => {
	let bot: MockBot;
	let channelId: string;
	let categoryId: string;
	let botMessageId: string;

	beforeAll(async () => {
		const { world, guild, channel } = seedGuildFixture('lim');
		channelId = channel.id;
		categoryId = world.registerChannel(guild.id, { id: 'a-category', type: 4 }).id;
		botMessageId = world.registerMessage(channel.id, {
			id: 'poll-edit-msg',
			author: apiUser({ id: TEST_BOT_ID }),
			content: 'hi',
		}).id;
		bot = await createMockBot({ world });
	});

	afterAll(async () => {
		await bot.close();
	});

	const post = (body: Record<string, unknown>, target = channelId) =>
		bot.rest.request('POST', `/channels/${target}/messages`, { body });
	const button = (extra: Record<string, unknown>) => ({ type: 2, style: 1, ...extra });
	const row = (...children: unknown[]) => ({ type: 1, components: children });

	test('rejects invalid message bodies, stickers, v2+content, and category posts', async () => {
		await expectDiscordError(post({ content: 'x'.repeat(2001) }), DiscordErrors.InvalidFormBody, /2000 or fewer/);
		await expectDiscordError(post({}), DiscordErrors.CannotSendEmptyMessage);
		await expectDiscordError(post({ content: '   \n  ' }), DiscordErrors.CannotSendEmptyMessage);
		await expectDiscordError(post({ content: 'nope' }, categoryId), DiscordErrors.CannotExecuteOnChannelType);
		await expectDiscordError(
			post({
				content: 'not allowed',
				flags: MessageFlags.IsComponentsV2,
				components: [row(button({ custom_id: 'ok', label: 'A' }))],
			}),
			DiscordErrors.InvalidFormBody,
			/IsComponentsV2/,
		);
		await expectDiscordError(
			post({ content: 'x', sticker_ids: ['1', '2', '3', '4'] }),
			DiscordErrors.InvalidFormBody,
			/3 stickers/,
		);
		await expectDiscordError(
			bot.rest.request('PATCH', `/channels/${channelId}`, { body: { name: 'x'.repeat(101) } }),
			DiscordErrors.InvalidFormBody,
			/channel name must be between 1 and 100/,
		);
	});

	test('enforces embed count, length, color, URL, and icon-requires-text rules', async () => {
		await expectDiscordError(
			post({ embeds: Array.from({ length: 11 }, () => ({ title: 't' })) }),
			DiscordErrors.InvalidFormBody,
			/10 embeds/,
		);
		await expectDiscordError(
			post({ embeds: [{ fields: [{ name: 'n', value: 'x'.repeat(1025) }] }] }),
			DiscordErrors.InvalidFormBody,
			/field value must be between 1 and 1024/,
		);
		await expectDiscordError(
			post({ embeds: [{ footer: { text: 'x'.repeat(2049) } }] }),
			DiscordErrors.InvalidFormBody,
			/footer text must be 2048/,
		);
		await expectDiscordError(
			post({ embeds: [{ author: { name: 'x'.repeat(257) } }] }),
			DiscordErrors.InvalidFormBody,
			/author name must be 256/,
		);
		await expectDiscordError(
			post({ embeds: [{ description: 'x'.repeat(4096) }, { description: 'y'.repeat(4096) }] }),
			DiscordErrors.InvalidFormBody,
			/combined length of all embeds must be 6000/,
		);
		await expectDiscordError(
			post({ embeds: [{ title: 't', color: 0x1000000 }] }),
			DiscordErrors.InvalidFormBody,
			/color must be an integer/,
		);
		await expectDiscordError(
			post({ embeds: [{ title: 't', url: 'javascript:alert(1)' }] }),
			DiscordErrors.InvalidFormBody,
			/embed url is not a valid URL/,
		);
		await expectDiscordError(
			post({ embeds: [{ description: 'hi', footer: { icon_url: 'https://x/y.png' } }] }),
			DiscordErrors.InvalidFormBody,
			/footer\.text is required/,
		);
		await expectDiscordError(
			post({ embeds: [{ description: 'hi', author: { icon_url: 'https://x/y.png' } }] }),
			DiscordErrors.InvalidFormBody,
			/author\.name is required/,
		);
		await expect(
			bot.client.messages.write(channelId, {
				embeds: [{ title: 't', image: { url: 'attachment://logo.png' } }],
				files: [{ filename: 'logo.png', data: Buffer.from('png') }],
			}),
		).resolves.toBeDefined();
	});

	test('enforces action row, button, and select structural constraints', async () => {
		await expectDiscordError(
			post({ components: [row()] }),
			DiscordErrors.InvalidFormBody,
			/action row must contain a component/,
		);
		await expectDiscordError(
			post({ components: [row(button({ custom_id: 'dup', label: 'A' }), button({ custom_id: 'dup', label: 'B' }))] }),
			DiscordErrors.InvalidFormBody,
			/duplicate component custom_id/,
		);
		await expectDiscordError(
			post({ components: [row(button({ custom_id: 'b', label: 'x'.repeat(81) }))] }),
			DiscordErrors.InvalidFormBody,
			/button label must be 80/,
		);
		await expectDiscordError(
			post({ components: [row({ type: 3, custom_id: 's', options: [{ label: 'x'.repeat(101), value: 'v' }] })] }),
			DiscordErrors.InvalidFormBody,
			/select option label must be between 1 and 100/,
		);
		await expectDiscordError(
			post({ components: Array.from({ length: 6 }, (_, i) => row(button({ custom_id: `b${i}`, label: 'x' }))) }),
			DiscordErrors.InvalidFormBody,
			/at most 5 action rows/,
		);
		await expectDiscordError(
			post({
				components: [
					row(button({ custom_id: 'b', label: 'x' }), {
						type: 3,
						custom_id: 's',
						options: [{ label: 'a', value: 'a' }],
					}),
				],
			}),
			DiscordErrors.InvalidFormBody,
			/cannot mix buttons and a select/,
		);
		await expectDiscordError(
			post({
				flags: MessageFlags.IsComponentsV2,
				components: [row(...Array.from({ length: 6 }, (_, i) => button({ custom_id: `b${i}`, label: 'x' })))],
			}),
			DiscordErrors.InvalidFormBody,
			/at most 5 buttons/,
		);
		await expectDiscordError(
			post({ components: [row({ type: 3, custom_id: 's', max_values: 5, options: [{ label: 'a', value: 'a' }] })] }),
			DiscordErrors.InvalidFormBody,
			/max_values cannot exceed the number of options/,
		);
		await expectDiscordError(
			post({ components: [row({ type: 3, custom_id: 's', min_values: 2, options: [{ label: 'a', value: 'a' }] })] }),
			DiscordErrors.InvalidFormBody,
			/min_values cannot exceed the number of options/,
		);
	});

	test('enforces link vs interactive button rules', async () => {
		await expectDiscordError(
			post({ components: [row(button({ label: 'no id' }))] }),
			DiscordErrors.InvalidFormBody,
			/requires a non-empty custom_id/,
		);
		await expect(
			post({ components: [row({ type: 2, style: 5, label: 'Open', url: 'https://example.com' })] }),
		).resolves.toBeDefined();
		await expectDiscordError(
			post({ components: [row({ type: 2, style: 5, label: 'Open' })] }),
			DiscordErrors.InvalidFormBody,
			/link button requires a url/,
		);
		await expectDiscordError(
			post({ components: [row({ type: 2, style: 5, label: 'Open', url: 'attachment://logo.png' })] }),
			DiscordErrors.InvalidFormBody,
			/link button url is not a valid URL/,
		);
		await expectDiscordError(
			post({ components: [row({ type: 2, style: 5, label: 'Open', url: 'https://example.com', custom_id: 'open' })] }),
			DiscordErrors.InvalidFormBody,
			/link button cannot have custom_id/,
		);
		await expectDiscordError(
			post({ components: [row(button({ custom_id: 'open', label: 'Open', url: 'https://example.com' }))] }),
			DiscordErrors.InvalidFormBody,
			/non-link buttons cannot have url/,
		);
	});

	test('enforces poll answer, question, and edit restrictions', async () => {
		await expectDiscordError(
			post({
				poll: {
					question: { text: 'Pick' },
					answers: Array.from({ length: 11 }, (_, i) => ({ poll_media: { text: `A${i}` } })),
				},
			}),
			DiscordErrors.InvalidFormBody,
			/10 answers/,
		);
		await expectDiscordError(
			post({ poll: { question: { text: 'Best?' }, answers: [] } }),
			DiscordErrors.InvalidFormBody,
			/poll must have between 1 and 10 answers/,
		);
		await expectDiscordError(
			post({ poll: { question: {}, answers: [{ poll_media: { text: 'A' } }] } }),
			DiscordErrors.InvalidFormBody,
			/poll\.question\.text is required/,
		);
		await expectDiscordError(
			bot.rest.request('PATCH', `/channels/${channelId}/messages/${botMessageId}`, {
				body: { poll: { question: { text: 'Q' }, answers: [{ poll_media: { text: 'A' } }] } },
			}),
			DiscordErrors.InvalidFormBody,
			/poll cannot be edited/,
		);
	});
});
