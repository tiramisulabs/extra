import {
	ActionRow,
	Button,
	Command,
	type CommandContext,
	ComponentCommand,
	type ComponentContext,
	Declare,
	Embed,
} from 'seyfert';
import { ButtonStyle } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { rendered } from '../../src';
import { createMockBot } from '../../src/bot/bot';
import { mockWorld } from '../../src/bot/world';

function parkingCommand(name: string, buttonId: string, events: string[]): typeof Command {
	@Declare({ name, description: 'replies with a button then awaits a click' })
	class Parking extends Command {
		async run(ctx: CommandContext) {
			await ctx.deferReply();
			const row = new ActionRow<Button>().setComponents([
				new Button().setCustomId(buttonId).setLabel('Go').setStyle(ButtonStyle.Primary),
			]);
			const message = await ctx.editOrReply({ content: 'ready', components: [row] }, true);
			const interaction = await message.createComponentCollector().waitFor(buttonId, 30_000);
			if (interaction) {
				events.push(`resumed:${buttonId}`);
				await interaction.write({ content: `done:${buttonId}` });
			}
		}
	}
	return Parking;
}

describe('dispatch, collector, and click DX', () => {
	test('Dispatch supports Promise .catch and .finally, and slash accepts userId shorthand', async () => {
		@Declare({ name: 'who', description: 'reports the caller' })
		class WhoCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.write({ content: ctx.author.id });
			}
		}

		const bot = await createMockBot({ commands: [WhoCommand] });
		try {
			let ranFinally = false;
			const res = await bot.slash({ name: 'who', userId: '99' }).finally(() => {
				ranFinally = true;
			});
			expect(ranFinally).toBe(true);
			expect(res.content).toBe('99');
			expect((await bot.slash({ name: 'who', userId: '42' }).catch(() => null))?.content).toBe('42');
		} finally {
			await bot.close();
		}
	});

	test('component clicks inherit source guild/channel and explicit historical source overrides current session', async () => {
		const seen: { guildId: string | undefined; channelId: string }[] = [];
		class GoButton extends ComponentCommand {
			componentType = 'Button' as const;
			customId = 'go';
			async run(ctx: ComponentContext<'Button'>) {
				seen.push({ guildId: ctx.guildId, channelId: (await ctx.channel()).id });
				await ctx.write({ content: 'ok' });
			}
		}
		@Declare({ name: 'open', description: 'sends a button' })
		class OpenCommand extends Command {
			async run(ctx: CommandContext) {
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('go').setLabel('Go').setStyle(ButtonStyle.Primary),
				]);
				await ctx.write({ content: 'pick', components: [row] });
			}
		}

		const world = mockWorld();
		const g1 = world.registerGuild({ id: '111111111111111111' });
		const c1 = world.registerChannel(g1.id, { id: '222222222222222222' });
		const g2 = world.registerGuild({ id: 'source-guild' });
		const c2 = world.registerChannel(g2.id, { id: 'source-channel' });
		const bot = await createMockBot({ commands: [OpenCommand], components: [GoButton], world });
		try {
			await bot.slash({ name: 'open', guildId: g1.id, channel: c1 });
			await bot.clickButton('go');
			expect(seen).toEqual([{ guildId: g1.id, channelId: c1.id }]);

			await bot.rest.request('POST', `/channels/${c2.id}/messages`, {
				body: {
					content: 'historical source',
					components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: 'go', label: 'Go' }] }],
				},
			});
			const source = bot.rest.actions.at(-1)!;
			await bot.clickButton('go', { source });
			expect(seen.at(-1)).toEqual({ guildId: g2.id, channelId: c2.id });
		} finally {
			await bot.close();
		}
	});

	test('stateful steps park at waitFor and source-less raw clicks reject when 2+ dispatches are in flight', async () => {
		const events: string[] = [];
		const LaunchA = parkingCommand('launch-a', 'btn-a', events);
		const LaunchB = parkingCommand('launch-b', 'btn-b', events);
		const bot = await createMockBot({ commands: [LaunchA, LaunchB] });
		try {
			await bot.slash({ name: 'launch-a' });
			expect(events).toEqual([]);
			await bot.clickButton('btn-a');
			expect(events).toEqual(['resumed:btn-a']);

			events.length = 0;
			const raw = bot.actor({ session: false });
			const a = raw.slash({ name: 'launch-a' });
			const b = raw.slash({ name: 'launch-b' });
			const aReply = await a.untilComponent('btn-a');
			const bReply = await b.untilComponent('btn-b');
			expect(() => raw.clickButton('btn-a')).toThrow(/2 dispatches are still running/);

			await raw.clickButton('btn-a', { source: aReply });
			await raw.clickButton('btn-b', { source: bReply });
			await a;
			await b;
			expect(events.sort()).toEqual(['resumed:btn-a', 'resumed:btn-b']);
		} finally {
			await bot.close();
		}
	});

	test('stateful slash and raw untilComponent wait across a non-REST gap before rendering a collector button', async () => {
		const events: string[] = [];
		@Declare({ name: 'reopen', description: 'defers, awaits non-REST work, then renders a confirm button' })
		class ReopenCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.deferReply();
				await new Promise<void>(resolve => setTimeout(resolve, 10));
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('confirm').setLabel('Confirm').setStyle(ButtonStyle.Primary),
				]);
				const message = await ctx.editOrReply({ content: 'Reopen?', components: [row] }, true);
				const interaction = await message.createComponentCollector().waitFor('confirm', 20_000);
				if (interaction) {
					events.push('confirmed');
					await interaction.write({ content: 'reopened' });
				}
			}
		}

		const bot = await createMockBot({ commands: [ReopenCommand] });
		try {
			await bot.slash({ name: 'reopen' });
			expect(events).toEqual([]);
			await bot.clickButton('confirm');
			expect(events).toEqual(['confirmed']);

			events.length = 0;
			const flow = bot.actor({ session: false }).slash({ name: 'reopen' });
			const reply = await flow.untilComponent('confirm');
			await bot.clickButton('confirm', { source: reply });
			await flow;
			expect(events).toEqual(['confirmed']);
		} finally {
			await bot.close();
		}
	});

	test('parked flow exposes rendered(flow), untilComponent miss names rendered output, and dynamic ComponentCommand requires synthetic opt-in', async () => {
		const clicked: string[] = [];
		class SubmitButton extends ComponentCommand {
			componentType = 'Button' as const;
			filter(ctx: ComponentContext<'Button'>) {
				return ctx.customId.startsWith('submit:auto:');
			}
			async run(ctx: ComponentContext<'Button'>) {
				clicked.push(ctx.customId);
				await ctx.write({ content: 'ok' });
			}
		}
		@Declare({ name: 'launch', description: 'replies then waits' })
		class LaunchCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.deferReply();
				const row = new ActionRow<Button>().setComponents([
					new Button().setCustomId('go').setLabel('Go').setStyle(ButtonStyle.Primary),
				]);
				const message = await ctx.editOrReply(
					{ content: 'Ready?', embeds: [new Embed().setTitle('Launch')], components: [row] },
					true,
				);
				await message.createComponentCollector().waitFor('go', 30_000);
			}
		}
		@Declare({ name: 'reject', description: 'renders a rejection then settles' })
		class RejectCommand extends Command {
			async run(ctx: CommandContext) {
				await ctx.editOrReply({ embeds: [new Embed().setTitle('Not allowed')] }, true);
			}
		}

		const bot = await createMockBot({ commands: [LaunchCommand, RejectCommand], components: [SubmitButton] });
		try {
			const flow = bot.actor({ session: false }).slash({ name: 'launch' });
			const source = await flow.untilComponent('go');
			expect(rendered(flow).get.embed().title).toBe('Launch');
			expect(rendered(flow).get.button('go').customId).toBe('go');
			await bot.clickButton('go', { source });
			await flow;

			await expect(
				bot.actor({ session: false }).slash({ name: 'reject' }).untilComponent('confirm-menu'),
			).rejects.toThrow(/Not allowed/);

			await expect(bot.clickButton('submit:auto:c1')).rejects.toThrow(/not available in the current state/);
			expect((await bot.clickButton('submit:auto:c1', { allowSyntheticSource: true })).content).toBe('ok');
			expect(clicked).toEqual(['submit:auto:c1']);
		} finally {
			await bot.close();
		}
	});

	test('unscoped settle() exhaustion diagnostics redact interaction tokens', async () => {
		const secretToken = 'SUPER-SECRET-TOKEN';
		const secretRoute = `/interactions/diagnostic-interaction/${secretToken}/callback` as const;
		const bot = await createMockBot({});
		let release!: (value: { ok: true }) => void;
		bot.rest.intercept(
			'POST',
			secretRoute,
			() =>
				new Promise(resolve => {
					release = resolve;
				}),
		);
		const retained = bot.rest.request('POST', secretRoute);

		try {
			const error = await bot.settle().catch(cause => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).cause).toBeUndefined();
			const diagnostic = (error as Error).message;
			expect(diagnostic).not.toContain(secretToken);
			expect(diagnostic).toContain('POST /interactions/diagnostic-interaction/:token/callback');
		} finally {
			release({ ok: true });
			await retained;
			await bot.close();
		}
	});
});
