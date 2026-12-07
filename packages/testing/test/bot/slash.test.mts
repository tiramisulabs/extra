import { Command, type CommandContext, createEvent, Declare } from 'seyfert';
import { InteractionResponseType } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { TEST_CHANNEL_ID, TEST_GUILD_ID, TEST_USER_ID } from '../../src/bot/constants';
import { apiMember, apiUser } from '../../src/bot/payloads';
import { mockWorld } from '../../src/bot/world';
import {
	ConfigCommand,
	ConfigSetSub,
	ConfirmButton,
	DeniedCommand,
	deniedBodyRan,
	denierCalls,
	FeedbackModal,
	GreetCommand,
	GuardedCommand,
	guardCalls,
	InventoryAddSub,
	InventoryCommand,
	SLOW_DENIER_CHANNEL_ID,
	SlowCommand,
	SlowDeniedCommand,
	slowDenierCalls,
	testMiddlewares,
} from './_setup';

const englishLang = { greeting: 'Hello!' };

declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof englishLang;
	}
}

describe('createMockBot slash & pipeline', () => {
	test('dispatches slash commands with stable defaults, OutgoingMessage typing, and world cache seeding', async () => {
		const seen: { guildId?: string; channelId?: string }[] = [];
		@Declare({ name: 'location', description: 'Captures dispatch location' })
		class LocationCommand extends Command {
			async run(ctx: CommandContext) {
				seen.push({ guildId: ctx.guildId, channelId: ctx.channelId });
				const guild = await ctx.guild();
				await ctx.write({ content: guild?.name ?? `${ctx.guildId}:${ctx.channelId}` });
			}
		}

		const bot = await createMockBot({ commands: [GreetCommand, LocationCommand] });
		try {
			const result = await bot.slash({ name: 'greet', options: { name: 'slipher' } });
			expect(result.content).toBe('Hello, slipher!');
			expect(result.reply?.body).toMatchObject({
				type: InteractionResponseType.ChannelMessageWithSource,
				data: { content: 'Hello, slipher!' },
			});
			const message = result.messages[0];
			// @ts-expect-error flgs is not a field on OutgoingMessage
			expect(message?.flgs).toBeUndefined();

			await bot.slash({ name: 'location' });
			await bot.slash({ name: 'location' });
			expect(seen).toEqual([
				{ guildId: TEST_GUILD_ID, channelId: TEST_CHANNEL_ID },
				{ guildId: TEST_GUILD_ID, channelId: TEST_CHANNEL_ID },
			]);
		} finally {
			await bot.close();
		}

		const world = mockWorld();
		const guild = world.registerGuild({ name: 'Slipher Lab' });
		world.registerChannel(guild.id);
		world.registerMember(guild.id, { user: apiUser({ id: TEST_USER_ID, username: 'slipher-tester' }) });
		const seeded = await createMockBot({ commands: [LocationCommand], world });
		try {
			expect((await seeded.slash({ name: 'location', guildId: guild.id })).content).toBe('Slipher Lab');
		} finally {
			await seeded.close();
		}
	});

	test('classifies deferrals, edits, files, and followup edits semantically', async () => {
		const editEmbed = { title: 'Edited' };
		const followupEmbed = { title: 'Followup' };

		@Declare({ name: 'files', description: 'Sends files after defer and edits followup' })
		class FilesCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.deferReply();
				await ctx.editOrReply({
					content: 'edited',
					embeds: [editEmbed],
					files: [{ filename: 'edited.txt', data: 'edited' }],
				});
				const fu = await ctx.followup({
					content: 'followup',
					embeds: [followupEmbed],
					files: [{ filename: 'followup.txt', data: 'followup' }],
					flags: 64,
				});
				await ctx.interaction.editMessage(fu.id, { content: 'followup edited' });
			}
		}

		const bot = await createMockBot({ commands: [SlowCommand, FilesCommand] });
		try {
			const slow = await bot.slash({ name: 'slow' });
			expect(slow.deferred).toBe(true);
			expect(slow.edits).toMatchObject([{ content: 'done' }]);
			expect(slow.followups).toMatchObject([{ content: 'extra' }]);
			expect(slow.reply?.body).toMatchObject({ type: InteractionResponseType.DeferredChannelMessageWithSource });

			const files = await bot.slash({ name: 'files' });
			expect(files.edits[0]?.files).toMatchObject([{ filename: 'edited.txt' }]);
			expect(files.followups[0]?.files).toMatchObject([{ filename: 'followup.txt' }]);
			expect(files.embeds).toEqual([editEmbed, followupEmbed]);
			expect(files.embed).toEqual(editEmbed);
			expect(files.files).toMatchObject([{ filename: 'edited.txt' }, { filename: 'followup.txt' }]);
			expect(files.ephemeral).toBe(false);
			expect(files.content).toBe('followup edited');
		} finally {
			await bot.close();
		}
	});

	test('runs middlewares and drains silent middleware denials across multi-tick REST', async () => {
		guardCalls.length = 0;
		denierCalls.length = 0;
		slowDenierCalls.length = 0;
		deniedBodyRan.length = 0;

		const bot = await createMockBot({
			commands: [GuardedCommand, DeniedCommand, SlowDeniedCommand],
			middlewares: testMiddlewares,
		});
		try {
			expect((await bot.slash({ name: 'guarded' })).reply?.body).toMatchObject({ data: { content: 'passed' } });
			expect(guardCalls).toEqual(['guard']);

			expect((await bot.slash({ name: 'denied' })).content).toBe('denied');
			expect(denierCalls).toEqual(['denier']);
			expect(deniedBodyRan).toEqual([]);

			bot.rest.intercept('GET', `/channels/${SLOW_DENIER_CHANNEL_ID}`, async () => {
				for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve));
				return { id: SLOW_DENIER_CHANNEL_ID, type: 0 };
			});
			expect((await bot.slash({ name: 'slow-denied' })).content).toBe('denied');
			expect(slowDenierCalls).toEqual(['slowDenier']);
			expect(deniedBodyRan).toEqual([]);
		} finally {
			await bot.close();
		}
	});

	test('rejects instead of hanging when a denial drain cannot reach quiescence', async () => {
		slowDenierCalls.length = 0;
		deniedBodyRan.length = 0;
		const bot = await createMockBot({
			commands: [SlowDeniedCommand],
			middlewares: testMiddlewares,
		});
		let release!: (value: { id: string; type: number }) => void;
		bot.rest.intercept(
			'GET',
			`/channels/${SLOW_DENIER_CHANNEL_ID}`,
			() =>
				new Promise(resolve => {
					release = resolve;
				}),
		);
		try {
			await expect(bot.slash({ name: 'slow-denied' })).rejects.toThrow(/middleware denial drain/);
			expect(deniedBodyRan).toEqual([]);
		} finally {
			release({ id: SLOW_DENIER_CHANNEL_ID, type: 0 });
			await bot.settle();
			await bot.close();
		}
	});

	test('dispatches flat, subcommand, grouped, and class-based commands and validates parent registration', async () => {
		await expect(createMockBot({ commands: [ConfigSetSub] })).rejects.toThrow(/parent command/);

		const bot = await createMockBot({
			commands: [GreetCommand, ConfigCommand, ConfigSetSub, InventoryCommand],
			components: [ConfirmButton],
		});
		try {
			expect((await bot.slash({ name: 'greet', options: { name: 'x' } })).command).toEqual({ name: 'greet' });
			expect((await bot.slash({ name: 'config', subcommand: 'set' })).command).toEqual({
				name: 'config',
				subcommand: 'set',
			});
			expect((await bot.slash(ConfigSetSub)).command).toEqual({ name: 'config', subcommand: 'set' });
			expect((await bot.slash({ name: 'inventory', group: 'items', subcommand: 'add' })).command).toEqual({
				name: 'inventory',
				group: 'items',
				subcommand: 'add',
			});
			expect((await bot.slash(InventoryAddSub)).command).toEqual({
				name: 'inventory',
				group: 'items',
				subcommand: 'add',
			});
			await expect(bot.slash({ name: 'config' })).rejects.toThrow(/requires a subcommand/);
			await expect(bot.slash({ name: 'inventory', group: 'items' })).rejects.toThrow(/requires a subcommand/);
			expect((await bot.clickButton('confirm', { allowSyntheticSource: true })).command).toBeUndefined();
		} finally {
			await bot.close();
		}
	});

	test('dispatches synthetic modals and gateway events to registered handlers', async () => {
		const joined: string[] = [];
		const onJoin = createEvent({
			data: { name: 'guildMemberAdd' },
			run(member) {
				joined.push(member.user.username);
			},
		});
		const bot = await createMockBot({ components: [ConfirmButton, FeedbackModal], events: [onJoin] });
		try {
			const modal = await bot.submitModal('feedback', { rating: '5' }, { allowSyntheticSource: true });
			expect(modal.content).toBe('Thanks!');

			await bot.emit('GUILD_MEMBER_ADD', {
				...apiMember({ user: apiUser({ username: 'newbie' }) }),
				guild_id: '123',
			});
			expect(joined).toEqual(['newbie']);
		} finally {
			await bot.close();
		}
	});
});
