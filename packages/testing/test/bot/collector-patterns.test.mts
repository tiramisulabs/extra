import {
	ActionRow,
	Button,
	Command,
	type CommandContext,
	Declare,
	FileUpload,
	Label,
	Modal,
	ModalCommand,
	type ModalContext,
	TextInput,
} from 'seyfert';
import { ButtonStyle, TextInputStyle } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { rendered } from '../../src';
import { createMockBot } from '../../src/bot/bot';
import { apiAttachment } from '../../src/bot/payloads';
import { DiscordErrors } from '../../src/bot/rest';
import { mockWorld } from '../../src/bot/world';
import { expectDiscordError } from './_setup';

describe('collector patterns', () => {
	test('collectors on deferred replies, modal replies, and opener continuations update rendered(bot) for text and embeds', async () => {
		const launched: string[] = [];

		@Declare({ name: 'launch', description: 'Deferred reply regex collector' })
		class LaunchCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.deferReply();
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('launch:camp_abc').setLabel('Launch').setStyle(ButtonStyle.Primary),
				]);
				const message = await ctx.editOrReply({ content: 'Confirm?', components: [row] }, true);
				message.createComponentCollector().run(/^launch:/, async interaction => {
					launched.push(interaction.customId);
					await interaction.write({
						content: 'launched',
						embeds: [{ title: 'Launched', description: 'campaign is live' }],
					});
				});
			}
		}

		@Declare({ name: 'setup', description: 'Modal opener continuation collector' })
		class SetupCommand extends Command {
			async run(ctx: CommandContext) {
				const submit = await ctx.interaction.modal(
					new Modal().setCustomId('setup-modal').setTitle('Setup').setComponents([]),
					{ waitFor: 30_000 },
				);
				if (!submit) return;
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('setup-continue').setLabel('Continue').setStyle(ButtonStyle.Primary),
				]);
				const message = await submit.editOrReply({ content: 'Summary', components: [row] }, true);
				message.createComponentCollector().run('setup-continue', async i => {
					await i.write({ content: 'created channels' });
				});
			}
		}

		class ConfirmModal extends ModalCommand {
			customId = 'confirm-modal';
			async run(ctx: ModalContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('modal-continue').setLabel('Continue').setStyle(ButtonStyle.Primary),
				]);
				const message = await ctx.editOrReply({ content: 'Modal summary', components: [row] }, true);
				message.createComponentCollector().run('modal-continue', async i => {
					await i.write({ content: 'from modal command' });
				});
			}
		}

		await using bot = await createMockBot({
			commands: [LaunchCommand, SetupCommand],
			components: [ConfirmModal],
		});

		await bot.slash({ name: 'launch' });
		await bot.clickButton('launch:camp_abc');
		expect(launched).toEqual(['launch:camp_abc']);
		expect(rendered(bot).get.message().content).toBe('launched');
		expect(rendered(bot).get.embed({ contains: /campaign is live/ }).title).toBe('Launched');

		await bot.slash({ name: 'setup' });
		await bot.submitModal('setup-modal', {});
		const setupRes = await bot.clickButton('setup-continue');
		expect(setupRes.reply?.body).toMatchObject({ data: { content: 'created channels' } });

		const modalRes = await bot.submitModal('confirm-modal', { name: 'x' }, { allowSyntheticSource: true });
		const sourceId = (
			modalRes.actions.find(a => a.route.includes('/callback'))?.response as
				| { resource?: { message?: { id?: string } } }
				| undefined
		)?.resource?.message?.id;
		expect(sourceId).toBeTruthy();
		await expect(bot.clickButton('modal-continue', { source: sourceId })).resolves.toMatchObject({
			content: 'from modal command',
		});
	});

	test('submitModal fills FileUpload attachments and synthetic submits ignore unrelated retained REST', async () => {
		const seen: string[] = [];

		@Declare({ name: 'upload', description: 'Upload flow with a file input' })
		class UploadCommand extends Command {
			async run(ctx: CommandContext) {
				const modal = new Modal()
					.setCustomId('upload-modal')
					.setTitle('Upload')
					.setComponents([
						new Label()
							.setLabel('Note')
							.setComponent(new TextInput({ custom_id: 'note', style: TextInputStyle.Short })),
						new Label().setLabel('File').setComponent(new FileUpload({ custom_id: 'attachment' })),
					]);
				const submit = await ctx.interaction.modal(modal, { waitFor: 30_000 });
				if (!submit) return;
				const files = submit.getFiles('attachment') ?? [];
				seen.push(files.map(f => f.filename).join(','));
				await submit.write({ content: `note:${submit.getInputValue('note')} files:${files.length}` });
			}
		}

		class IsolatedModal extends ModalCommand {
			customId = 'isolated-modal';
			async run(ctx: ModalContext) {
				await ctx.write({ content: 'modal completed' });
			}
		}

		await using bot = await createMockBot({ commands: [UploadCommand], components: [IsolatedModal] });
		await bot.slash({ name: 'upload' });
		const uploadRes = await bot.submitModal('upload-modal', {
			note: 'hello',
			attachment: [apiAttachment({ filename: 'evidence.pdf', contentType: 'application/pdf' })],
		});
		expect(uploadRes.content).toBe('note:hello files:1');
		expect(seen[0]).toContain('evidence.pdf');

		let release!: (value: { ok: true }) => void;
		bot.rest.intercept(
			'GET',
			'/retained-out-of-band',
			() =>
				new Promise(resolve => {
					release = resolve;
				}),
		);
		const retained = bot.rest.request('GET', '/retained-out-of-band');
		try {
			await expect(bot.submitModal('isolated-modal', {}, { allowSyntheticSource: true })).resolves.toMatchObject({
				content: 'modal completed',
			});
			expect(bot.rest.pendingRequests(action => action.route === '/retained-out-of-band')).toHaveLength(1);
		} finally {
			release({ ok: true });
			await retained;
		}
	});

	test('DM collectors work for registered world users and unregistered DM recipients fail with a directed error', async () => {
		const events: string[] = [];

		@Declare({ name: 'massdm', description: 'DM the author with a confirm button' })
		class MassDmCommand extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('confirm-mass-dm').setLabel('Confirm').setStyle(ButtonStyle.Primary),
				]);
				const dm = await ctx.author.write({ content: 'Confirm the mass DM?', components: [row] });
				dm.createComponentCollector().run('confirm-mass-dm', async i => {
					events.push('confirmed');
					await i.write({ content: 'sent' });
				});
			}
		}

		const world = mockWorld();
		const guild = world.registerGuild({ id: 'g1' });
		const author = world.registerUser({ id: 'author-1' });
		await using bot = await createMockBot({ commands: [MassDmCommand], world });

		await bot.slash({ name: 'massdm', guildId: guild.id, user: author });
		await bot.clickButton('confirm-mass-dm', { user: author });
		expect(events).toEqual(['confirmed']);

		await expectDiscordError(
			bot.slash({ name: 'massdm', guildId: guild.id }),
			DiscordErrors.UnknownUser,
			/world\.registerUser/,
		);
	});

	test('a click that opens a nested collector yields when the nested component renders', async () => {
		const events: string[] = [];

		@Declare({ name: 'wizard', description: 'Two-step nested collector flow' })
		class WizardCommand extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('open').setLabel('Open').setStyle(ButtonStyle.Primary),
				]);
				const message = await ctx.write({ content: 'step 1', components: [row] }, true);
				message.createComponentCollector().run('open', async interaction => {
					const nested = new ActionRow<Button>().setComponents([
						new Button().setCustomId('confirm-nested').setLabel('Confirm').setStyle(ButtonStyle.Primary),
					]);
					const second = await interaction.write({ content: 'step 2', components: [nested] }, true);
					const nestedInteraction = await second.createComponentCollector().waitFor('confirm-nested');
					events.push(`done:${nestedInteraction?.customId ?? 'none'}`);
				});
			}
		}

		await using bot = await createMockBot({ commands: [WizardCommand] });
		await bot.slash({ name: 'wizard' });
		await bot.clickButton('open');
		expect(events).toEqual([]);
		rendered(bot).get.button('confirm-nested');
	});
});
