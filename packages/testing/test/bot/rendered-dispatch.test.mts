import {
	Command,
	type CommandContext,
	ComponentCommand,
	type ComponentContext,
	Declare,
	Label,
	Middlewares,
	Modal,
	TextInput,
} from 'seyfert';
import { TextInputStyle } from 'seyfert/lib/types';
import { describe, expect, test } from 'vitest';
import { createMockBot, RenderedOutputError, rendered } from '../../src';
import { GreetCommand, SearchCommand, testMiddlewares } from './_setup';

@Declare({ name: 'dispatch-boom', description: 'Throws an unhandled error' })
class BoomCommand extends Command {
	async run(_ctx: CommandContext) {
		throw new Error('kaboom');
	}
}

@Declare({ name: 'dispatch-twice', description: 'Writes twice' })
class WritesTwice extends Command {
	async run(ctx: CommandContext) {
		await ctx.write({ content: 'first' });
		await ctx.write({ content: 'second' });
	}
}

@Declare({ name: 'dispatch-blocked', description: 'Denied by middleware' })
@Middlewares(['blocker'])
class BlockedCommand extends Command {
	async run(ctx: CommandContext) {
		await ctx.write({ content: 'never' });
	}
}

@Declare({
	name: 'dispatch-needs-ban',
	description: 'Needs member ban permission',
	defaultMemberPermissions: ['BanMembers'],
})
class NeedsBanCommand extends Command {
	async onPermissionsFail(ctx: CommandContext) {
		await ctx.editOrReply({ content: 'missing member perms' });
	}
	async run(ctx: CommandContext) {
		await ctx.write({ content: 'member ok' });
	}
}

@Declare({ name: 'dispatch-defer-only', description: 'Defers without visible output' })
class DeferOnlyCommand extends Command {
	async run(ctx: CommandContext) {
		await ctx.deferReply();
	}
}

@Declare({ name: 'dispatch-slow', description: 'Defers, edits, and follows up' })
class SlowDispatchCommand extends Command {
	async run(ctx: CommandContext) {
		await ctx.deferReply();
		await ctx.editOrReply({ content: 'done' });
		await ctx.followup({ content: 'extra' });
	}
}

@Declare({ name: 'dispatch-modal', description: 'Opens a modal' })
class ModalOnlyCommand extends Command {
	async run(ctx: CommandContext) {
		const modal = new Modal()
			.setCustomId('dispatch-modal-form')
			.setTitle('Dispatch Modal')
			.setComponents([
				new Label()
					.setLabel('Reason')
					.setComponent(new TextInput({ custom_id: 'reason', style: TextInputStyle.Short })),
			]);
		await ctx.interaction.modal(modal);
	}
}

class DeferUpdateButton extends ComponentCommand {
	componentType = 'Button' as const;
	filter(ctx: ComponentContext<'Button'>) {
		return ctx.customId === 'dispatch-ack';
	}
	async run(ctx: ComponentContext<'Button'>) {
		await ctx.deferUpdate();
	}
}

describe('dispatch reads on the rendered reader', () => {
	test('reads denials, captured errors, unknown query keys, and clean dispatches', async () => {
		const bot = await createMockBot({
			commands: [GreetCommand, BlockedCommand, NeedsBanCommand, WritesTwice, BoomCommand],
			middlewares: testMiddlewares,
			onCommandError: 'capture',
		});
		try {
			const ok = await bot.slash({ name: 'greet', options: { name: 'x' } });
			const okUi = rendered(ok);
			expect(okUi.query.denial()).toBeUndefined();
			expect(okUi.all.denial()).toEqual([]);
			expect(okUi.query.error()).toBeUndefined();
			expect(() => okUi.get.denial()).toThrow(RenderedOutputError);
			expect(() => okUi.get.error()).toThrow(/onCommandError/);
			expect(() => okUi.get.denial({ permission: 'BanMembers' } as never)).toThrow(/unknown query key/);

			const blocked = await bot.slash({ name: 'dispatch-blocked' });
			expect(rendered(blocked).get.denial({ kind: 'stop', middleware: 'blocker' }).raw).toBe(blocked.denial);
			expect(rendered(blocked).query.denial({ kind: 'permissions' })).toBeUndefined();
			expect(() => rendered(blocked).get.message()).toThrow(/get\.denial\(\{ kind: "stop" \}\)/);
			expect(rendered(blocked).debug()).toMatch(/denied stop middleware=blocker/);

			const denied = await bot.slash({ name: 'dispatch-needs-ban', memberPermissions: [] });
			expect(rendered(denied).get.denial({ kind: 'permissions', missing: 'BanMembers' }).missing).toEqual([
				'BanMembers',
			]);
			expect(() => rendered(denied).get.denial({ missing: 'ManageGuild' })).toThrow(RenderedOutputError);
			rendered(denied).get.message({ content: /missing member perms/ });

			const captured = await bot.slash({ name: 'dispatch-twice' });
			expect(rendered(captured).get.error(/already replied/i).error).toBe(captured.error);
			expect(rendered(captured).get.error({ match: e => e instanceof Error }).kind).toBe('error');
			expect(rendered(captured).query.error('nope')).toBeUndefined();
			expect(() => rendered(captured).get.error({ message: /x/i } as never)).toThrow(TypeError);
			expect(rendered(captured).debug()).toMatch(/\n {2}error \w+: /);
			rendered(captured).get.message({ content: 'first' });
		} finally {
			await bot.close();
		}

		const throwBot = await createMockBot({ commands: [BoomCommand] });
		try {
			await expect(throwBot.slash({ name: 'dispatch-boom' })).rejects.toThrow(/kaboom/);
		} finally {
			await throwBot.close();
		}
	});

	test('non-dispatch subjects reject denial and error reads on every mode', async () => {
		const bot = await createMockBot({ commands: [GreetCommand] });
		try {
			await bot.slash({ name: 'greet', options: { name: 'x' } });
			const flow = bot.actor({ session: false }).slash({ name: 'greet', options: { name: 'y' } });

			for (const subject of [bot, flow, { content: 'hello' }]) {
				expect(() => rendered(subject).get.denial()).toThrow(TypeError);
				expect(() => rendered(subject).query.denial()).toThrow(TypeError);
				expect(() => rendered(subject).all.denial()).toThrow(TypeError);
				expect(() => rendered(subject).all.error()).toThrow(TypeError);
			}
			expect(() => rendered(bot).get.denial()).toThrow(/only a DispatchResult/);
			await flow;
		} finally {
			await bot.close();
		}
	});

	test('defer-only, deferUpdate, deferred edits/followups, modal-only, and autocomplete expose their semantic slots', async () => {
		const bot = await createMockBot({
			commands: [DeferOnlyCommand, SlowDispatchCommand, ModalOnlyCommand, SearchCommand],
			components: [DeferUpdateButton],
		});
		try {
			const deferred = await bot.slash({ name: 'dispatch-defer-only' });
			expect(rendered(deferred).all.message()).toHaveLength(0);
			expect(deferred).toMatchObject({ deferred: true, deferredReply: true, deferredUpdate: false });

			const updated = await bot.clickButton('dispatch-ack', { allowSyntheticSource: true });
			expect(updated).toMatchObject({ deferred: true, deferredUpdate: true, deferredReply: false });

			const slow = await bot.slash({ name: 'dispatch-slow' });
			rendered(slow).get.message({ content: 'done' });
			rendered(slow).get.message({ content: 'extra' });
			expect(slow.deferredReply).toBe(true);

			const modal = await bot.slash({ name: 'dispatch-modal' });
			expect(rendered(modal).get.modal('dispatch-modal-form').title).toBe('Dispatch Modal');
			expect(modal.modal).toMatchObject({ customId: 'dispatch-modal-form', title: 'Dispatch Modal' });

			const ac = await bot.autocomplete({ name: 'search', focused: 'query', value: 'sey' });
			expect(ac.choices).toEqual([{ name: 'result:sey', value: 'sey' }]);
			expect(rendered(ac).query.denial()).toBeUndefined();
		} finally {
			await bot.close();
		}
	});
});
