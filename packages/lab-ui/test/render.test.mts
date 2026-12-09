import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResumeForms, unreachableForms } from '../src/app/ResumeForms';
import type { PendingModal } from '../src/bridge';
import { messageText } from '../src/messages';
import { Component, selectOptions } from '../src/render/Component';
import { avatarUrl, mediaUrl } from '../src/render/cdn';
import { Emoji } from '../src/render/Emoji';
import { continues } from '../src/render/grouping';
import { Markdown } from '../src/render/Markdown';
import { Message } from '../src/render/Message';
import { Modal, modalFieldError } from '../src/render/Modal';

test('modal fields, defaults, draft overrides, and multi-select validation render cleanly', () => {
	const guild = { id: 'g', name: 'Guild', roles: [], channels: [], members: [{ id: 'u', name: 'Alice', bot: false }] };
	const modal: PendingModal = {
		userId: 'u',
		interactionId: 'all-fields',
		customId: 'all',
		payload: {
			custom_id: 'all',
			title: 'All fields',
			components: [
				{ type: 1, components: [{ type: 4, custom_id: 'legacy', label: 'Legacy', value: 'Prefilled' }] },
				{
					type: 18,
					label: 'Reason',
					description: 'Why this needs review',
					component: { type: 4, custom_id: 'reason', value: 'Bot prefill' },
				},
				{
					type: 18,
					label: 'Tags',
					component: {
						type: 3,
						custom_id: 'tags',
						min_values: 2,
						max_values: 2,
						options: [
							{ label: 'One', value: 'one', default: true },
							{ label: 'Two', value: 'two' },
						],
					},
				},
				{
					type: 18,
					label: 'Assignee',
					component: { type: 5, custom_id: 'who', default_values: [{ id: 'u', type: 'user' }] },
				},
				{
					type: 18,
					label: 'Radio',
					component: {
						type: 21,
						custom_id: 'radio',
						options: [
							{ label: 'A', value: 'a', default: true },
							{ label: 'B', value: 'b' },
						],
					},
				},
				{
					type: 18,
					label: 'Checks',
					component: { type: 22, custom_id: 'checks', options: [{ label: 'A', value: 'a', default: true }] },
				},
				{ type: 18, label: 'Confirm', component: { type: 23, custom_id: 'confirm', default: true } },
				{ type: 18, label: 'Files', component: { type: 19, custom_id: 'files', required: false } },
			],
		},
	};
	const html = renderToStaticMarkup(createElement(Modal, { modal, guild, onClose() {}, onSubmit() {} }));
	assert.doesNotMatch(html, /Unsupported/);
	assert.match(html, /value="Prefilled"/);
	assert.match(html, /id="reason-description"[^>]*>Why this needs review<\/p>/);
	// The select trigger lives inside the form, so it must not submit it.
	const trigger = /<button\b[^>]*id="tags"[^>]*>/.exec(html)?.[0];
	assert.ok(trigger);
	assert.match(trigger, /type="button"/);
	assert.match(trigger, /aria-haspopup="listbox"/);
	assert.match(trigger, /aria-expanded="false"/);
	assert.match(html, />One<\/span>/);
	assert.match(html, /type="radio"[^>]*checked=""[^>]*value="a"/);
	assert.match(html, /id="confirm"[^>]*type="checkbox"[^>]*checked=""/);
	assert.match(html, /type="checkbox"[^>]*name="checks"[^>]*checked=""[^>]*value="a"/);
	assert.match(html, /type="file"/);
	assert.match(html, /Alice/);
	assert.equal(modalFieldError({ type: 3, min_values: 2, max_values: 2 }, ['one']), 'Select 2.');
	assert.equal(modalFieldError({ type: 3, min_values: 2, max_values: 2 }, ['one', 'two']), undefined);

	// Reopened modal prefers the user's saved draft over bot defaults.
	const withDraft = renderToStaticMarkup(
		createElement(Modal, {
			modal,
			guild,
			draft: { reason: 'User draft', tags: ['two'] },
			onClose() {},
			onSubmit() {},
		}),
	);
	assert.match(withDraft, /value="User draft"/);
	assert.doesNotMatch(withDraft, /Bot prefill/);
	assert.match(withDraft, />Two<\/span>/);
});

test('messageText prefers content, then embed, then first text display', () => {
	assert.equal(messageText({ content: 'Hello', embeds: [{ title: 'Embed' }] }), 'Hello');
	assert.equal(messageText({ embeds: [{ color: 1 }, { description: 'Second embed' }] }), 'Second embed');
	assert.equal(
		messageText({
			components: [
				{
					type: 17,
					components: [
						{ type: 9, components: [{ type: 10, content: 'Inside a section' }] },
						{ type: 10, content: 'After the section' },
					],
				},
			],
		}),
		'Inside a section',
	);
	assert.equal(
		messageText({ components: [{ type: 1, components: [{ type: 2, label: 'Only a button' }] }] }),
		undefined,
	);
});

test('markdown, buttons, and CDN helpers load custom emojis and reject unsafe URLs', () => {
	const html = renderToStaticMarkup(
		createElement(Markdown, {
			text: '### 21. Age\n<a:Arrow_Green:1304880812281434212> Click **Accept** in [the guide](https://example.com/g) snake_case_name\n> quoted\n- one\n- two',
		}),
	);
	assert.match(html, /<h3[^>]*>21\. Age<\/h3>/);
	assert.match(
		html,
		/<img[^>]*src="https:\/\/cdn\.discordapp\.com\/emojis\/1304880812281434212\.webp\?size=64&amp;animated=true" alt=":Arrow_Green:"/,
	);
	assert.match(html, /<a href="https:\/\/example\.com\/g"[^>]*>the guide<\/a>/);
	assert.doesNotMatch(html, /<em>case<\/em>/);
	assert.match(html, /<blockquote[^>]*>/);
	assert.match(html, /<ul[^>]*><li>one<\/li><li>two<\/li><\/ul>/);

	const button = renderToStaticMarkup(
		createElement(Component, {
			component: {
				type: 2,
				style: 5,
				url: 'https://example.com',
				label: 'Get started',
				emoji: { name: 'MoneySoaring', id: '1349674855439532043' },
			},
			messageId: 'm',
			onIntent() {},
		}),
	);
	assert.match(
		button,
		/<img[^>]*src="https:\/\/cdn\.discordapp\.com\/emojis\/1349674855439532043\.webp[^"]*" alt=":MoneySoaring:"/,
	);
	assert.ok(!/<img class="([^"]*)"/.exec(button)?.[1].split(' ').includes('button'));

	const invalid = renderToStaticMarkup(createElement(Emoji, { emoji: { name: 'broken', id: 'not-a-snowflake' } }));
	assert.match(invalid, /:broken:/);
	assert.doesNotMatch(invalid, /<img/);
	assert.equal(
		avatarUrl({ id: '1349674855439532043', avatar: '../../etc' }),
		'https://cdn.discordapp.com/embed/avatars/5.png',
	);
	assert.equal(mediaUrl('http://example.com/x.png'), undefined);
	assert.equal(mediaUrl('javascript:alert(1)'), undefined);
	assert.equal(mediaUrl('https://i.imgur.com/icon.png'), 'https://i.imgur.com/icon.png');
	const labFile = 'http://127.0.0.1:4173/api/files/local/abc/report.png';
	Object.defineProperty(globalThis, 'location', { value: { origin: 'http://127.0.0.1:4173' }, configurable: true });
	try {
		assert.equal(mediaUrl(labFile), labFile);
		assert.equal(mediaUrl('http://127.0.0.1:9999/api/files/local/abc/report.png'), undefined);
	} finally {
		Reflect.deleteProperty(globalThis, 'location');
	}
});

test('ephemeral messages never merge into previous messages and only the owner sees Dismiss', () => {
	const bot = { id: '2181717408122346670', username: 'bot', bot: true };
	const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, seconds)).toISOString();
	const message = (
		id: string,
		seconds: number,
		extra: { visibility?: 'public' | 'ephemeral'; flags?: number } = {},
	) => ({
		id,
		channelId: 'c',
		sequence: seconds,
		visibility: extra.visibility ?? ('public' as const),
		ownerId: 'alice',
		payload: { id, author: bot, content: id, timestamp: at(seconds), flags: extra.flags },
	});
	assert.equal(continues(message('a', 0), message('b', 30)), true);
	assert.equal(continues(message('a', 0), message('b', 30, { visibility: 'ephemeral' })), false);
	assert.equal(continues(message('a', 0, { flags: 64 }), message('b', 30)), false);
	assert.equal(continues(message('a', 0), message('b', 8 * 60)), false);

	const eph = message('m1', 1, { visibility: 'ephemeral', flags: 64 });
	const own = renderToStaticMarkup(
		createElement(Message, { message: eph, onIntent: () => undefined, onDismiss: () => undefined }),
	);
	assert.match(own, /Only you can see this/);
	assert.match(own, /Dismiss message/);
	const other = renderToStaticMarkup(createElement(Message, { message: eph, onIntent: () => undefined }));
	assert.doesNotMatch(other, /Dismiss message/);
});

test('unreachableForms offers Reopen only when a closed form trigger is missing or disabled', () => {
	const form: PendingModal = {
		userId: 'alice',
		interactionId: 'i-1',
		customId: 'verify:1',
		closed: true,
		source: { channelId: 'c1', messageId: 'm-verify', customId: 'verify' },
		payload: { custom_id: 'verify:1', title: 'Verify email', components: [] },
	};
	const trigger = {
		id: 'm-verify',
		channelId: 'c1',
		sequence: 1,
		visibility: 'ephemeral' as const,
		payload: { id: 'm-verify' },
	};
	const live = {
		...trigger,
		payload: {
			id: 'm-verify',
			components: [{ type: 1, components: [{ type: 2, custom_id: 'verify', label: 'Verify' }] }],
		},
	};
	const disabled = {
		...trigger,
		payload: {
			id: 'm-verify',
			components: [{ type: 1, components: [{ type: 2, custom_id: 'verify', label: 'Verify', disabled: true }] }],
		},
	};
	assert.deepEqual(unreachableForms([form], ['i-1'], 'alice', []), [form]);
	assert.deepEqual(unreachableForms([form], ['i-1'], 'alice', [live]), []);
	assert.deepEqual(unreachableForms([form], ['i-1'], 'alice', [disabled]), [form]);
	assert.deepEqual(unreachableForms([form], [], 'alice', []), []);
	assert.deepEqual(unreachableForms([form], ['i-1'], 'bob', []), []);
	const html = renderToStaticMarkup(createElement(ResumeForms, { forms: [form], onReopen: () => undefined }));
	assert.match(html, /Verify email/);
	assert.match(html, />Reopen</);
});

test('attachments and V2 media resolve inline without exposing spoilers or legacy fields', () => {
	const legacy = {
		id: 'attachment-message',
		channelId: 'channel',
		sequence: 1,
		visibility: 'public' as const,
		payload: {
			content: 'Files',
			attachments: [
				{
					id: 'image',
					filename: 'photo.png',
					url: 'https://cdn.discordapp.com/photo.png',
					content_type: 'image/png',
					description: 'A photo',
					size: 20,
				},
				{ id: 'file', filename: 'report.csv', url: 'attachment://report.csv', size: 42 },
				{
					id: 'spoiler',
					filename: 'SPOILER_private.png',
					url: 'https://cdn.discordapp.com/private.png',
					content_type: 'image/png',
				},
			],
		},
	};
	const legacyHtml = renderToStaticMarkup(createElement(Message, { message: legacy, onIntent() {} }));
	assert.match(legacyHtml, /alt="A photo"/);
	assert.match(legacyHtml, /42 bytes/);
	assert.match(legacyHtml, /File preview unavailable/);
	assert.match(legacyHtml, /Reveal spoiler attachment/);
	assert.doesNotMatch(legacyHtml, /src="https:\/\/cdn\.discordapp\.com\/private.png"/);

	const v2 = {
		id: 'v2-media',
		channelId: 'c',
		sequence: 1,
		visibility: 'public' as const,
		payload: {
			flags: 32768,
			content: 'Hidden legacy content',
			embeds: [{ title: 'Hidden legacy embed' }],
			attachments: [
				{ id: 'image', filename: 'photo.png', url: 'https://cdn.discordapp.com/photo.png' },
				{ id: 'report', filename: 'report.csv', url: 'https://cdn.discordapp.com/report.csv', size: 12 },
				{ id: 'unexposed', filename: 'unexposed.txt', url: 'https://cdn.discordapp.com/unexposed.txt' },
			],
			components: [
				{
					type: 17,
					accent_color: 0x123456,
					components: [
						{ type: 10, content: 'Visible V2 content' },
						{ type: 12, items: [{ media: { url: 'attachment://photo.png' }, description: 'Photo' }] },
						{ type: 13, file: { url: 'attachment://report.csv' } },
						{
							type: 13,
							id: 4,
							name: 'lab-parity.txt',
							size: 44,
							file: { url: 'https://cdn.discordapp.com/lab-parity.txt', attachment_id: 'file' },
						},
					],
				},
			],
		},
	};
	const v2Html = renderToStaticMarkup(createElement(Message, { message: v2, onIntent() {} }));
	assert.match(v2Html, /src="https:\/\/cdn\.discordapp\.com\/photo.png"/);
	assert.match(v2Html, /href="https:\/\/cdn\.discordapp\.com\/lab-parity.txt"/);
	assert.match(v2Html, /44 bytes/);
	// attachment:// V2 files resolve to their attachment once, at the component position only.
	assert.match(v2Html, /href="https:\/\/cdn\.discordapp\.com\/report.csv"/);
	assert.equal(v2Html.match(/report.csv<\/a>/g)?.length, 1);
	assert.match(v2Html, /border-left-color:#123456/);
	assert.doesNotMatch(v2Html, /Hidden legacy|unexposed.txt/);
	assert.doesNotMatch(v2Html, /file-placeholder/);
	assert.equal(
		messageText({
			flags: 32768,
			attachments: [],
			components: [
				{
					type: 13,
					id: 4,
					name: 'lab-parity.txt',
					size: 44,
					file: { url: 'https://cdn.discordapp.com/lab-parity.txt', attachment_id: 'file' },
				},
			],
		}),
		'lab-parity.txt',
	);
});

test('entity select choices stay in the source guild and preserve allowed defaults', () => {
	const guild = {
		id: 'home',
		name: 'Home',
		members: [{ id: 'member', name: 'Member', bot: false }],
		roles: [{ id: 'role', name: 'Role', position: 1, permissions: '0' }],
		channels: [
			{ id: 'text', name: 'general', type: 0, visibleTo: [] },
			{ id: 'voice', name: 'Voice', type: 2, visibleTo: [] },
		],
	};
	const names = {
		users: { foreign: 'Other member' },
		roles: { foreign: 'Other role' },
		channels: { foreign: 'Other channel' },
	};
	assert.deepEqual(
		selectOptions({ type: 8, channel_types: [0], default_values: [{ id: 'text', type: 'channel' }] }, names, guild),
		[{ value: 'text', label: 'general', default: true }],
	);
	assert.deepEqual(
		selectOptions({ type: 7 }, names, guild).map(option => option.value),
		['member', 'role'],
	);
	assert.deepEqual(
		selectOptions({ type: 5 }, names, guild).map(option => option.value),
		['member'],
	);
	assert.deepEqual(
		selectOptions({ type: 6 }, names, guild).map(option => option.value),
		['role'],
	);
});
