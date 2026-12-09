import { AttachmentBuilder, Command, type CommandContext, Declare, MessageFlags } from 'seyfert';
import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { apiUser } from '../../src/bot/payloads';
import { DiscordErrors } from '../../src/bot/rest';
import { normalizeFile } from '../../src/bot/state';
import { mockWorld } from '../../src/bot/world';
import { expectDiscordError, seedGuildFixture } from './_setup';

describe('message attachments, refs and references', () => {
	test('uploading, clearing attachments, fileViews, and url-backed normalizeFile', async () => {
		const { world, guild, actor, channel } = seedGuildFixture('att');

		@Declare({ name: 'upload-flow', description: 'attaches, clears, and replies with a file' })
		class UploadFlow extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.messages.write(channel.id, {
					content: 'see file',
					files: [new AttachmentBuilder().setName('report.pdf').setFile('buffer', Buffer.from('x'))],
				});
				const cleared = await ctx.client.messages.write(channel.id, {
					files: [new AttachmentBuilder().setName('a.png').setFile('buffer', Buffer.from('x'))],
				});
				await ctx.client.messages.edit(cleared.id, channel.id, { attachments: [] });
				await ctx.write({
					content: 'here you go',
					files: [new AttachmentBuilder().setName('report.csv').setFile('buffer', Buffer.from('id,name\n1,ada'))],
				});
			}
		}

		await using bot = await createMockBot({ commands: [UploadFlow], world });
		const result = await bot.slash({ name: 'upload-flow', guildId: guild.id, channel, user: actor.user });

		const messages = bot.world.all.message({ channelId: channel.id });
		console.log(JSON.stringify(messages.map(m => [m.content, m.attachments])));
		const sent = messages.find(message => message.content === 'see file');
		expect(sent?.attachments).toHaveLength(1);
		expect(sent?.attachments[0]).toMatchObject({ filename: 'report.pdf' });
		expect(sent?.attachments[0]?.url).toBeDefined();
		expect(messages.find(message => message.attachments.length === 0 && message.content === '')).toBeDefined();

		expect(result.fileViews).toHaveLength(1);
		expect(result.fileViews[0]).toMatchObject({
			filename: 'report.csv',
			size: Buffer.byteLength('id,name\n1,ada'),
		});
		expect(String(result.fileViews[0]?.data)).toBe('id,name\n1,ada');
		expect(result.files).toHaveLength(1);

		const urlView = normalizeFile(
			new AttachmentBuilder().setName('remote.png').setFile('url', 'https://cdn.example.com/a.png'),
		);
		expect(urlView).toMatchObject({ filename: 'remote.png', data: 'https://cdn.example.com/a.png' });
		expect(urlView.size).toBeUndefined();
	});

	test('raw uploads become attachments, an edit keeps or replaces them, and storeUpload hosts the bytes', async () => {
		const { world, guild, actor, channel } = seedGuildFixture('att-raw');

		@Declare({ name: 'raw-upload', description: 'uploads files without attachment metadata' })
		class RawUpload extends Command {
			async run(ctx: CommandContext) {
				const messages = ctx.client.proxy.channels(channel.id).messages;
				const kept = await messages.post({
					body: { content: 'calendar' },
					files: [{ filename: 'calendar.png', data: Buffer.from('png') }],
				});
				await messages(kept.id).patch({ body: {}, files: [{ filename: 'notes.txt', data: Buffer.from('hi') }] });
				const replaced = await ctx.client.messages.write(channel.id, {
					content: 'replaced',
					files: [{ filename: 'old.png', data: Buffer.from('old') }],
				});
				await ctx.client.messages.edit(replaced.id, channel.id, {
					attachments: [],
					files: [{ filename: 'new.png', data: Buffer.from('new!') }],
				});
			}
		}

		const stored: string[] = [];
		await using bot = await createMockBot({
			commands: [RawUpload],
			world,
			storeUpload: file => {
				stored.push(`${file.filename}:${file.contentType}:${Buffer.from(file.data).toString()}`);
				return `https://files.example.test/${file.filename}`;
			},
		});
		await bot.slash({ name: 'raw-upload', guildId: guild.id, channel, user: actor.user });

		const messages = bot.world.all.message({ channelId: channel.id });
		expect(messages.find(message => message.content === 'calendar')?.attachments).toEqual([
			expect.objectContaining({
				filename: 'calendar.png',
				size: 3,
				contentType: 'image/png',
				url: 'https://files.example.test/calendar.png',
			}),
			expect.objectContaining({
				filename: 'notes.txt',
				size: 2,
				contentType: 'application/octet-stream',
				url: 'https://files.example.test/notes.txt',
			}),
		]);
		expect(messages.find(message => message.content === 'replaced')?.attachments).toEqual([
			expect.objectContaining({ filename: 'new.png', size: 4 }),
		]);
		expect(stored).toEqual([
			'calendar.png:image/png:png',
			'notes.txt:application/octet-stream:hi',
			'old.png:image/png:old',
			'new.png:image/png:new!',
		]);
	});

	test('attachment:// refs validate embed images and V2 accessories while allowing uploaded files and literal copy', async () => {
		const { world, guild, actor, channel } = seedGuildFixture('att-ref');

		@Declare({ name: 'broken-image', description: 'missing embed file' })
		class BrokenImage extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ embeds: [{ title: 'Logo', image: { url: 'attachment://logo.png' } }] });
			}
		}

		@Declare({ name: 'good-image', description: 'uploaded embed file' })
		class GoodImage extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({
					embeds: [{ title: 'Logo', image: { url: 'attachment://logo.png' } }],
					files: [{ filename: 'logo.png', data: Buffer.from('png') }],
				});
			}
		}

		@Declare({ name: 'literal-copy', description: 'literal attachment string outside media urls' })
		class LiteralCopy extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({
					content: 'Mention attachment://logo.png in copy',
					components: [
						{
							type: 1,
							components: [{ type: 2, style: 1, custom_id: 'literal', label: 'attachment://logo.png' }],
						},
					],
				});
			}
		}

		@Declare({ name: 'broken-accessory', description: 'missing V2 accessory file' })
		class BrokenAccessory extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({
					flags: MessageFlags.IsComponentsV2,
					components: [
						{
							type: 9,
							components: [{ type: 10, content: 'Logo' }],
							accessory: { type: 11, media: { url: 'attachment://logo.png' } },
						},
					],
				});
			}
		}

		await using bot = await createMockBot({
			commands: [BrokenImage, GoodImage, LiteralCopy, BrokenAccessory],
			world,
		});
		const target = { guildId: guild.id, channel, user: actor.user };

		await expectDiscordError(
			bot.slash({ name: 'broken-image', ...target }),
			DiscordErrors.InvalidFormBody,
			/attachment:\/\/logo\.png/,
		);
		await expectDiscordError(
			bot.slash({ name: 'broken-accessory', ...target }),
			DiscordErrors.InvalidFormBody,
			/attachment:\/\/logo\.png/,
		);
		expect((await bot.slash({ name: 'good-image', ...target })).embedView?.title).toBe('Logo');
		await expect(bot.slash({ name: 'literal-copy', ...target })).resolves.toMatchObject({
			content: 'Mention attachment://logo.png in copy',
		});
	});

	test('editing channel messages and @original enforces same-request files for attachment:// refs', async () => {
		const { world, guild, actor, channel } = seedGuildFixture('edit-att');
		let editedId: string | undefined;

		@Declare({ name: 'edit-bad', description: 'channel edit missing attachment' })
		class EditBad extends Command {
			async run(ctx: CommandContext) {
				const msg = await ctx.client.messages.write(channel.id, { content: 'before' });
				await ctx.client.messages.edit(msg.id, channel.id, {
					embeds: [{ image: { url: 'attachment://missing.png' } }],
				});
			}
		}

		@Declare({ name: 'edit-ok', description: 'channel edit with attachment' })
		class EditOk extends Command {
			async run(ctx: CommandContext) {
				const msg = await ctx.client.messages.write(channel.id, { content: 'before' });
				editedId = msg.id;
				await ctx.client.messages.edit(msg.id, channel.id, {
					embeds: [{ image: { url: 'attachment://logo.png' } }],
					files: [new AttachmentBuilder().setName('logo.png').setFile('buffer', Buffer.from('png'))],
				});
				await ctx.write({ content: 'done' });
			}
		}

		@Declare({ name: 'orig-bad', description: '@original edit missing attachment' })
		class OrigBad extends Command {
			async run(ctx: CommandContext) {
				await ctx.deferReply();
				await ctx.editResponse({ embeds: [{ image: { url: 'attachment://missing.png' } }] });
			}
		}

		@Declare({ name: 'orig-ok', description: '@original edit with attachment' })
		class OrigOk extends Command {
			async run(ctx: CommandContext) {
				await ctx.deferReply();
				await ctx.editResponse({
					embeds: [{ image: { url: 'attachment://logo.png' } }],
					files: [new AttachmentBuilder().setName('logo.png').setFile('buffer', Buffer.from('png'))],
				});
			}
		}

		await using bot = await createMockBot({ commands: [EditBad, EditOk, OrigBad, OrigOk], world });
		const target = { guildId: guild.id, channel, user: actor.user };

		await expectDiscordError(
			bot.slash({ name: 'edit-bad', ...target }),
			DiscordErrors.InvalidFormBody,
			/references attachment:\/\/missing\.png/,
		);
		await expect(bot.slash({ name: 'edit-ok', ...target })).resolves.toMatchObject({ content: 'done' });
		expect(bot.world.query.message({ channelId: channel.id, id: editedId ?? '' })?.embeds[0]?.image?.url).toBe(
			'attachment://logo.png',
		);

		await expectDiscordError(
			bot.slash({ name: 'orig-bad', ...target }),
			DiscordErrors.InvalidFormBody,
			/references attachment:\/\/missing\.png/,
		);
		const origResult = await bot.slash({ name: 'orig-ok', ...target });
		const edit = origResult.edits[0] as { embeds?: { image?: { url?: string } }[] } | undefined;
		expect(edit?.embeds?.[0]?.image?.url).toBe('attachment://logo.png');
	});

	test('replies resolve referencedMessage and forwards record a snapshot', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'ref-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'ref-actor' }) });
		const channel = world.registerChannel(guild.id, { id: 'ref-chan' });
		world.registerMessage(channel.id, { id: 'target-msg', content: 'original' });

		@Declare({ name: 'reply-and-forward', description: 'replies and forwards' })
		class ReplyAndForward extends Command {
			async run(ctx: CommandContext) {
				await ctx.client.messages.write(channel.id, {
					content: 'replying',
					message_reference: { message_id: 'target-msg', channel_id: channel.id },
				});
				const forwarded = await ctx.client.messages.write(channel.id, {
					message_reference: { type: 1, message_id: 'target-msg', channel_id: channel.id },
				});
				await ctx.write({ content: forwarded.id });
			}
		}

		await using bot = await createMockBot({ commands: [ReplyAndForward], world });
		const res = await bot.slash({ name: 'reply-and-forward', guildId: guild.id, channel, user: actor.user });

		const reply = bot.world.all.message({ channelId: channel.id }).find(message => message.content === 'replying');
		expect(reply?.reference?.messageId).toBe('target-msg');
		expect(reply?.referencedMessage?.content).toBe('original');

		const forwarded = bot.world.query.message({ channelId: channel.id, id: res.content ?? '' });
		expect(forwarded?.reference?.type).toBe(1);
		expect(forwarded?.snapshots[0]?.content).toBe('original');
	});

	test('a missing message reference is rejected unless fail_if_not_exists is false', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'missing-ref-guild' });
		const channel = world.registerChannel(guild.id, { id: 'missing-ref-chan' });
		await using bot = await createMockBot({ world });

		await expectDiscordError(
			bot.rest.request('POST', `/channels/${channel.id}/messages`, {
				body: {
					content: 'bad ref',
					message_reference: { message_id: 'ghost-msg', channel_id: channel.id },
				},
			}),
			DiscordErrors.InvalidFormBody,
			/referenced message does not exist/,
		);

		await expect(
			bot.rest.request('POST', `/channels/${channel.id}/messages`, {
				body: {
					content: 'soft ref',
					message_reference: { message_id: 'ghost-msg', channel_id: channel.id, fail_if_not_exists: false },
				},
			}),
		).resolves.toBeDefined();
	});
});
