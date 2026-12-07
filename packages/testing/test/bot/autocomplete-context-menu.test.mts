import {
	Command,
	ContextMenuCommand,
	createBooleanOption,
	createIntegerOption,
	createNumberOption,
	createStringOption,
	Declare,
	type MenuCommandContext,
	Options,
	type UserCommandInteraction,
} from 'seyfert';
import { ApplicationCommandType, InteractionResponseType } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { apiMember, apiMessage, apiUser } from '../../src/bot/payloads';
import { DiscordErrors, isDiscordError } from '../../src/bot/rest';
import { mockWorld } from '../../src/bot/world';
import { discordErrorDetail, ReportMessage, ReportUser, SearchCommand } from './_setup';

const englishLang = { greeting: 'Hello!' };

declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof englishLang;
	}
}

describe('autocomplete and context menus', () => {
	test('autocomplete returns choices, preserves declared number types, and enforces the 25-choice REST cap', async () => {
		const seenTypes: number[] = [];
		@Options({
			ratio: createNumberOption({
				description: 'Decimal ratio',
				required: true,
				autocomplete: async interaction => {
					const focused = interaction.data.options?.find(option => option.name === 'ratio');
					if (focused) seenTypes.push(focused.type);
					await interaction.respond([{ name: 'one', value: 1 }]);
				},
			}),
		})
		@Declare({ name: 'numbers', description: 'Numbers' })
		class NumbersCommand extends Command {}

		@Options({
			q: createStringOption({
				description: 'q',
				autocomplete: async interaction => {
					await interaction.respond(Array.from({ length: 26 }, (_, n) => ({ name: `r${n}`, value: `${n}` })));
				},
			}),
		})
		@Declare({ name: 'too-many', description: 'overflows choice cap' })
		class TooMany extends Command {
			async run() {}
		}

		const bot = await createMockBot({ commands: [SearchCommand, NumbersCommand, TooMany] });
		try {
			const res = await bot.autocomplete({ name: 'search', focused: 'query', value: 'sey' });
			expect(res.choices).toEqual([{ name: 'result:sey', value: 'sey' }]);

			await bot.autocomplete({ name: 'numbers', focused: 'ratio', value: 1 });
			expect(seenTypes).toEqual([10]);

			const overflow = await bot.autocomplete({ name: 'too-many', focused: 'q', value: 'x' });
			const rejected = overflow.actions.filter(action => action.error !== undefined);
			expect(rejected).toHaveLength(1);
			expect(isDiscordError(rejected[0]?.error, { code: DiscordErrors.InvalidFormBody.code })).toBe(true);
			expect(discordErrorDetail(rejected[0]?.error)).toMatch(/at most 25 choices/);
		} finally {
			await bot.close();
		}
	});

	test('autocomplete validates focused option declarations, types, duplicates, and supports validateOptions: false', async () => {
		@Options({ query: createStringOption({ description: 'Plain query' }) })
		@Declare({ name: 'plain-search', description: 'Plain search' })
		class PlainSearchCommand extends Command {
			async run() {}
		}

		@Options({
			query: createStringOption({ description: 'Search', autocomplete: async () => {} }),
			label: createStringOption({ description: 'Label' }),
			ratio: createNumberOption({ description: 'Ratio', autocomplete: async () => {} }),
			count: createIntegerOption({ description: 'Count', autocomplete: async () => {} }),
			flag: Object.assign(createBooleanOption({ description: 'Flag' }), { autocomplete: async () => {} }),
		})
		@Declare({ name: 'strict-ac', description: 'Strict autocomplete' })
		class StrictAcCommand extends Command {
			async run() {}
		}

		const bot = await createMockBot({ commands: [SearchCommand, PlainSearchCommand, StrictAcCommand] });
		try {
			expect(() => bot.autocomplete({ name: 'search', focused: 'missing', value: 'sey' })).toThrow(
				/focused option "missing" is not declared/,
			);
			expect(() => bot.autocomplete({ name: 'plain-search', focused: 'query', value: 'sey' })).toThrow(
				/does not declare an autocomplete callback/,
			);
			expect(() =>
				bot.autocomplete({ name: 'search', focused: 'query', value: 'sey', options: { query: 'dup' } }),
			).toThrow(/focused option "query" must be passed with focused\/value/);
			expect(() =>
				bot.autocomplete({
					name: 'strict-ac',
					focused: 'query',
					value: 'sey',
					options: [
						{ name: 'label', value: 'one' },
						{ name: 'label', value: 'two' },
					],
				}),
			).toThrow(/option "label" is provided more than once/);
			expect(() => bot.autocomplete({ name: 'search', focused: 'query', value: 1 })).toThrow(
				/option "query" must be a string/,
			);
			expect(() => bot.autocomplete({ name: 'strict-ac', focused: 'flag', value: 'true' })).toThrow(
				/cannot autocomplete type 5/,
			);
			expect(() => bot.autocomplete({ name: 'strict-ac', focused: 'ratio', value: Number.NaN })).toThrow(
				/ratio.*finite number/i,
			);
			expect(() =>
				bot.autocomplete({ name: 'strict-ac', focused: 'count', value: Number.MAX_SAFE_INTEGER + 1 }),
			).toThrow(/count.*safe integer/i);
		} finally {
			await bot.close();
		}

		const raw = await createMockBot({ commands: [PlainSearchCommand], validateOptions: false });
		try {
			expect(
				(await raw.autocomplete({ name: 'plain-search', focused: 'query', value: 'sey' })).choices,
			).toBeUndefined();
		} finally {
			await raw.close();
		}
	});

	test('userMenu resolves target user, world member data, and strict result.target', async () => {
		class InspectMember extends ContextMenuCommand {
			type = ApplicationCommandType.User as const;
			name = 'Inspect Member';
			async run(ctx: MenuCommandContext<UserCommandInteraction>) {
				const members = ctx.interaction.data.resolved.members as Record<string, { permissions?: string }> | undefined;
				await ctx.write({ content: members?.[ctx.interaction.data.targetId]?.permissions ? 'member' : 'missing' });
			}
		}

		const world = mockWorld();
		const guild = world.registerGuild({ id: 'menu-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'menu-actor' }) });
		const target = world.registerMember(guild.id, { user: apiUser({ id: '42', username: 'spammer' }) });
		const channel = world.registerChannel(guild.id);
		const bot = await createMockBot({ commands: [ReportUser, InspectMember], world });
		try {
			const res = await bot.userMenu({
				name: 'Report User',
				guildId: guild.id,
				channel,
				user: actor.user,
				target: target.user,
			});
			expect(res.reply?.body).toMatchObject({
				type: InteractionResponseType.ChannelMessageWithSource,
				data: { content: 'Reported spammer' },
			});
			expect(res.target).toMatchObject({ kind: 'user', id: '42', user: { username: 'spammer' } });

			const inspected = await bot.userMenu({
				name: 'Inspect Member',
				guildId: guild.id,
				channel,
				user: actor.user,
				target: target.user,
			});
			expect(inspected.content).toBe('member');
		} finally {
			await bot.close();
		}
	});

	test('messageMenu carries guild_id, resolves world author member, and honors explicit targetMember', async () => {
		const world = mockWorld();
		const guild = world.registerGuild({ id: 'author-guild' });
		const actor = world.registerMember(guild.id, { user: apiUser({ id: 'author-actor' }) });
		const author = world.registerMember(guild.id, { user: apiUser({ id: 'author-1' }), roles: ['mod-role'] });
		const channel = world.registerChannel(guild.id);
		const message = world.registerMessage(channel.id, { id: 'm-1', author: author.user });
		const bot = await createMockBot({ commands: [ReportMessage], world });
		try {
			const defaultTarget = await bot.messageMenu({
				name: 'Report Message',
				guildId: guild.id,
				channel,
				user: actor.user,
			});
			expect(defaultTarget.target.kind).toBe('message');
			expect(defaultTarget.target.message.guild_id).toBe(guild.id);

			const seeded = await bot.messageMenu({
				name: 'Report Message',
				guildId: guild.id,
				channel,
				user: actor.user,
				target: message,
			});
			expect(seeded.target.message.id).toBe('m-1');
			expect(seeded.target.member?.roles).toContain('mod-role');
		} finally {
			await bot.close();
		}

		const worldless = await createMockBot({ commands: [ReportMessage] });
		try {
			const res = await worldless.messageMenu({
				name: 'Report Message',
				target: apiMessage({ id: 'm-9' }),
				targetMember: apiMember({ roles: ['vip'], permissions: '8' }),
			});
			expect(res.target.member?.permissions).toBe('8');
			expect(res.target.member?.roles).toContain('vip');
			expect(res.content).toBe('Reported message m-9');
		} finally {
			await worldless.close();
		}
	});

	test('menu(class) infers target kind and context menu dispatchers reject mismatched command types', async () => {
		const bot = await createMockBot({ commands: [ReportUser, ReportMessage] });
		try {
			expect(() => bot.userMenu({ name: 'Report Message' })).toThrow(/userMenu: command "Report Message"/);
			expect(() => bot.messageMenu({ name: 'Report User' })).toThrow(/messageMenu: command "Report User"/);

			expect((await bot.menu(ReportUser, { target: apiUser({ username: 'spammer' }) })).content).toBe(
				'Reported spammer',
			);
			expect((await bot.menu(ReportMessage, { target: apiMessage({ id: 'msg-7' }) })).content).toBe(
				'Reported message msg-7',
			);

			const wrongKind = () => {
				// @ts-expect-error User menu rejects an ApiMessage target
				bot.menu(ReportUser, { target: apiMessage({ id: 'x' }) });
				// @ts-expect-error Message menu rejects an ApiUser target
				bot.menu(ReportMessage, { target: apiUser() });
			};
			void wrongKind;
		} finally {
			await bot.close();
		}
	});
});
