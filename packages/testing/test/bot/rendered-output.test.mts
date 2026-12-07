import {
	ActionRow,
	Button,
	Command,
	type CommandContext,
	Declare,
	Embed,
	FileUpload,
	Label,
	Modal,
	StringSelectMenu,
	StringSelectOption,
	TextInput,
} from 'seyfert';
import { MessageFlags, TextInputStyle } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { createMockBot, type RecordedAction, RenderedOutputError, rendered } from '../../src';

function catchRenderedOutputError(run: () => unknown): RenderedOutputError {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(RenderedOutputError);
		return error as RenderedOutputError;
	}
	throw new Error('Expected RenderedOutputError.');
}

describe('rendered reader contracts', () => {
	test('subject guards reject primitives, bare builders, and un-awaited promises with actionable errors', async () => {
		expect(() => rendered(42 as never)).toThrow(/expected a MockBot, Actor, DispatchResult.*got the number 42/s);
		expect(() => rendered(null as never)).toThrow(/got null/);
		expect(() => rendered('Ready' as never)).toThrow(/got the string "Ready"/);

		const row = new ActionRow<Button>().addComponents(new Button().setCustomId('go').setLabel('Go'));
		const embed = new Embed().setTitle('T');
		expect(() => rendered(row)).toThrow(/bare component builder.*components: \[row\]/s);
		expect(() => rendered(embed)).toThrow(/bare embed builder.*embeds: \[embed\]/s);
		expect(rendered({ content: 'hi', components: [row] }).all.button()).toHaveLength(1);
		expect(rendered({ embeds: [embed] }).all.embed()).toHaveLength(1);

		const pending = Promise.resolve({ content: 'Ready' });
		expect(() => rendered(pending)).toThrow(/got a promise, not rendered output.*await the dispatch first/s);
		await pending;
	});

	test('miss diagnostics distinguish nothing-rendered, wrong-kind fallback, and deduplicated candidates', () => {
		const miss = catchRenderedOutputError(() =>
			rendered([{ content: 'Hi', embeds: [{ title: 'Actual Title' }, { title: 'Second Embed' }] }]).get.embed({
				title: /Nonexistent/,
			}),
		);
		expect(miss.message).toContain('matched none of 2 embeds');
		expect(miss.message).toContain('title="Actual Title"');
		expect(miss.message).not.toContain('Near misses');
		expect(miss.message.match(/Actual Title/g)).toHaveLength(1);

		const wrongKind = catchRenderedOutputError(() =>
			rendered([{ content: 'Banned spammer' }]).get.embed({ contains: /Banned/ }),
		);
		expect(wrongKind.message).toContain('Nothing of kind "embed" was rendered.');
		expect(wrongKind.message).toContain('content="Banned spammer"');

		const empty = catchRenderedOutputError(() => rendered({ responses: [] }).get.message());
		expect(empty.message).toContain('The subject rendered no output at all.');
	});

	test('get/query/all enforce cardinality across readers, reject unknown keys, and scope duplicates by message', () => {
		const ui = rendered([
			{
				content: 'Profile',
				embeds: [{ title: 'One' }, { title: 'Two' }],
				components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: 'edit', label: 'Edit' }] }],
			},
			{
				content: 'Settings',
				components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: 'edit', label: 'Edit' }] }],
			},
		]);

		expect(ui.query.button('missing')).toBeUndefined();
		expect(() => ui.query.button('edit')).toThrow(/found 2 buttons/);
		expect(ui.all.button('edit')).toHaveLength(2);
		expect(() => ui.get.button('edit')).toThrow(/all\.button/);
		expect(ui.get.message({ content: 'Settings' }).get.button('edit').label).toBe('Edit');
		expect(() => ui.get.button({ customID: 'edit' } as never)).toThrow(/unknown query key/);

		expect(ui.query.embed({ title: 'Nope' })).toBeUndefined();
		expect(ui.query.embed({ title: 'One' })?.title).toBe('One');
		expect(() => ui.query.embed()).toThrow(RenderedOutputError);
		expect(ui.all.embed()).toHaveLength(2);
	});

	test('Components V2 containers, sections, media, and selects stay separate from plain message content', () => {
		const plainErr = catchRenderedOutputError(() => rendered({ content: 'Ready' }).get.message({ content: /nope/ }));
		expect(plainErr.message).not.toContain('For Components V2 panels');

		const ui = rendered({
			flags: MessageFlags.IsComponentsV2,
			components: [
				{
					type: 17,
					accent_color: 0x00aa88,
					components: [
						{ type: 10, content: 'Settings' },
						{
							type: 9,
							components: [{ type: 10, content: 'Danger zone' }],
							accessory: { type: 2, style: 4, custom_id: 'delete', label: 'Delete' },
						},
						{
							type: 12,
							items: [
								{
									media: { url: 'attachment://preview.png', content_type: 'image/png' },
									description: 'Preview',
								},
							],
						},
						{
							type: 1,
							components: [
								{
									type: 3,
									custom_id: 'reason',
									placeholder: 'Reason',
									options: [{ label: 'Spam', value: 'spam' }],
								},
							],
						},
					],
				},
			],
		});

		const msgErr = catchRenderedOutputError(() => ui.get.message({ content: /Settings/ }));
		expect(msgErr.message).toContain('Container content matched');
		expect(msgErr.message).not.toContain('get.container');

		const panel = ui.get.container({ content: /Settings/, has: { kind: 'select', query: 'reason' } });
		expect(panel.accentColor).toBe(0x00aa88);
		expect(panel.get.content({ text: 'Settings' }).text).toBe('Settings');
		expect(panel.get.select('reason').options.map(o => o.value)).toEqual(['spam']);
		expect(panel.get.media({ url: /preview\.png$/ }).contentType).toBe('image/png');
		expect(
			panel.get
				.section({ content: /Danger/ })
				.accessory()
				.get.button('delete').label,
		).toBe('Delete');
	});

	test('folds edits (including explicit clears), preserves raw flags, and normalizes raw callback bodies', async () => {
		@Declare({ name: 'fold-rendered', description: 'edits the original response' })
		class FoldOutput extends Command {
			async run(ctx: CommandContext) {
				await ctx.deferReply();
				await ctx.editOrReply({ content: 'Loading' });
				await ctx.editOrReply({
					flags: MessageFlags.IsComponentsV2,
					components: [{ type: 17, components: [{ type: 10, content: 'Done' }] }],
				});
			}
		}

		const bot = await createMockBot({ commands: [FoldOutput] });
		try {
			const result = await bot.slash({ name: 'fold-rendered' });
			const ui = rendered(result);
			const message = ui.get.message();
			expect(message.history).toHaveLength(2);
			expect(ui.query.message({ content: 'Loading' })).toBeUndefined();
			expect((message.raw.body as { flags?: number }).flags).toBe(MessageFlags.IsComponentsV2);
		} finally {
			await bot.close();
		}

		// Explicit null/[] edit clears content and files.
		const actions = [
			{
				seq: 1,
				method: 'POST',
				route: '/interactions/interaction-1/token-1/callback',
				body: { type: 4, data: { content: 'Loading', attachments: [{ id: 'file-1' }] } },
				settled: true,
				response: {},
			},
			{
				seq: 2,
				method: 'PATCH',
				route: '/webhooks/app/token-1/messages/@original',
				body: { content: null, attachments: [] },
				settled: true,
				response: {},
			},
		] satisfies RecordedAction[];
		const cleared = rendered({ actions }).get.message();
		expect(cleared.content).toBeUndefined();
		expect(cleared.files).toEqual([]);
		expect(cleared.history).toHaveLength(2);

		// Raw callback bodies normalize as messages or modals.
		const rawMsg = rendered({
			type: 4,
			data: {
				content: 'Saved',
				components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: 'save', label: 'Save' }] }],
			},
		}).get.message({ content: 'Saved' });
		expect(rawMsg.transport).toBe('reply');
		expect(rendered({ body: { type: 4, data: rawMsg.raw.body } }).get.button('save').label).toBe('Save');

		const rawModal = rendered({
			type: 9,
			data: {
				custom_id: 'raw-modal',
				title: 'Raw Modal',
				components: [
					{
						type: 18,
						label: 'Notes',
						component: { type: 4, custom_id: 'notes', required: true, style: TextInputStyle.Paragraph },
					},
				],
			},
		}).get.modal('raw-modal');
		expect(rawModal.get.input('notes').label).toBe('Notes');
	});

	test('displayed modal components are readable without settling the opener', async () => {
		@Declare({ name: 'unrelated-rendered', description: 'adds an unrelated action' })
		class UnrelatedOutput extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: 'unrelated' });
			}
		}

		@Declare({ name: 'reject-flow', description: 'opens a modal' })
		class RejectFlow extends Command {
			async run(ctx: CommandContext) {
				const modal = new Modal()
					.setCustomId('reject-request')
					.setTitle('Reject request')
					.setComponents([
						new Label()
							.setLabel('Reason')
							.setComponent(
								new StringSelectMenu()
									.setCustomId('reason')
									.setOptions([new StringSelectOption().setLabel('Spam').setValue('spam')]),
							),
						new Label()
							.setLabel('Notes')
							.setDescription('Required context')
							.setComponent(new TextInput({ custom_id: 'notes', required: true, style: TextInputStyle.Paragraph })),
						new Label().setLabel('Evidence').setComponent(new FileUpload({ custom_id: 'evidence', required: false })),
					]);
				await ctx.interaction.modal(modal, { waitFor: 30_000 });
			}
		}

		const bot = await createMockBot({ commands: [UnrelatedOutput, RejectFlow] });
		try {
			await bot.slash({ name: 'unrelated-rendered' });
			await bot.slash({ name: 'reject-flow' });
			expect(rendered(bot).query.message({ content: 'unrelated' })).toBeUndefined();

			const modal = rendered(bot).get.modal('reject-request');
			expect(modal.title).toBe('Reject request');
			expect(modal.get.select('reason').options.map(o => o.value)).toEqual(['spam']);
			expect(modal.get.input('notes').required).toBe(true);
			expect(modal.get.component('fileUpload', 'evidence').label).toBe('Evidence');
			expect(() => modal.get.input('missing')).toThrow(/Fields in modal "reject-request"[\s\S]*input#notes/);
		} finally {
			await bot.close();
		}
	});
});
