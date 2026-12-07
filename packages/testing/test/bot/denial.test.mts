import { Command, type CommandContext, Declare, Middlewares } from 'seyfert';
import { beforeEach, describe, expect, test } from 'vitest';
import { createMockBot } from '../../src/bot/bot';
import { apiRole } from '../../src/bot/payloads';
import { GreetCommand, testMiddlewares } from './_setup';

describe('structured denial info on dispatch results', () => {
	const bodyRan: string[] = [];
	beforeEach(() => {
		bodyRan.length = 0;
	});

	@Declare({ name: 'blocked-command', description: 'Blocked by middleware' })
	@Middlewares(['blocker'])
	class BlockedCommand extends Command {
		async onMiddlewaresError(ctx: CommandContext, error: string) {
			await ctx.write({ content: `middleware:${error}` });
		}
		async run(ctx: CommandContext) {
			bodyRan.push('blocked-command');
			await ctx.write({ content: 'should not run' });
		}
	}

	@Declare({ name: 'denied-command', description: 'Denied by a no-next guard' })
	@Middlewares(['denier'])
	class DeniedCommand extends Command {
		async run(ctx: CommandContext) {
			bodyRan.push('denied-command');
			await ctx.write({ content: 'should not run' });
		}
	}

	@Declare({ name: 'skipped-command', description: 'Skipped by a stop() gate' })
	@Middlewares(['skipper'])
	class PassedCommand extends Command {
		async run(ctx: CommandContext) {
			bodyRan.push('skipped-command');
			await ctx.write({ content: 'should not run' });
		}
	}

	@Declare({
		name: 'needs-member-ban',
		description: 'Needs member ban permission',
		defaultMemberPermissions: ['BanMembers'],
	})
	class NeedsMemberBan extends Command {
		async onPermissionsFail(ctx: CommandContext) {
			await ctx.editOrReply({ content: 'missing member perms' });
		}
		async run(ctx: CommandContext) {
			bodyRan.push('needs-member-ban');
			await ctx.write({ content: 'member ok' });
		}
	}

	@Declare({
		name: 'needs-bot-ban',
		description: 'Needs bot ban permission',
		botPermissions: ['BanMembers'],
	})
	class NeedsBotBan extends Command {
		async onBotPermissionsFail(ctx: CommandContext) {
			await ctx.editOrReply({ content: 'missing bot perms' });
		}
		async run(ctx: CommandContext) {
			bodyRan.push('needs-bot-ban');
			await ctx.write({ content: 'bot ok' });
		}
	}

	function RequiredRoles(...roleIds: string[]) {
		return <T extends abstract new (...args: never[]) => object>(target: T) => {
			(target.prototype as { requiredRoles?: string[] }).requiredRoles = roleIds;
		};
	}

	@Declare({ name: 'role-gated', description: 'Requires a role' })
	@Middlewares(['requireRoles'])
	@RequiredRoles('admin-role')
	class RoleGated extends Command {
		async run(ctx: CommandContext) {
			bodyRan.push('role-gated');
			await ctx.write({ content: 'role ok' });
		}
	}

	test('middleware stop(reason), stop(), and no-next surface structured denials without running the command', async () => {
		const bot = await createMockBot({
			commands: [BlockedCommand, DeniedCommand, PassedCommand],
			middlewares: testMiddlewares,
		});
		try {
			const blocked = await bot.slash({ name: 'blocked-command' });
			expect(blocked.denied).toBe(true);
			expect(blocked.denial).toMatchObject({ kind: 'stop', reason: 'blocked', middleware: 'blocker' });

			const skipped = await bot.slash({ name: 'skipped-command' });
			expect(skipped.denied).toBe(true);
			expect(skipped.denial).toMatchObject({ kind: 'stop', middleware: 'skipper' });
			expect(skipped.denial?.reason).toBeUndefined();

			const noNext = await bot.slash({ name: 'denied-command' });
			expect(noNext.denied).toBe(true);
			expect(noNext.denial).toMatchObject({ kind: 'no-next', middleware: 'denier' });

			expect(bodyRan).toEqual([]);
		} finally {
			await bot.close();
		}
	});

	test('member and bot permission failures surface structured permissions/bot-permissions denials', async () => {
		const bot = await createMockBot({ commands: [NeedsMemberBan, NeedsBotBan] });
		try {
			const memberDenied = await bot.slash({ name: 'needs-member-ban', memberPermissions: [] });
			expect(memberDenied.denied).toBe(true);
			expect(memberDenied.denial?.kind).toBe('permissions');
			expect(memberDenied.denial?.missing).toContain('BanMembers');

			const botDenied = await bot.slash({ name: 'needs-bot-ban', permissions: [] });
			expect(botDenied.denied).toBe(true);
			expect(botDenied.denial?.kind).toBe('bot-permissions');
			expect(botDenied.denial?.missing).toContain('BanMembers');

			expect(bodyRan).toEqual([]);
		} finally {
			await bot.close();
		}
	});

	test('custom-decorator role gate denies missing roles, allows matching roles, and clean runs are not denied', async () => {
		const bot = await createMockBot({ commands: [RoleGated, GreetCommand], middlewares: testMiddlewares });
		try {
			const denied = await bot.slash({ name: 'role-gated', memberRoles: [] });
			expect(denied.denied).toBe(true);
			expect(denied.denial).toMatchObject({ kind: 'stop', reason: 'missing-role' });
			expect(bodyRan).toEqual([]);

			const allowed = await bot.slash({ name: 'role-gated', memberRoles: [apiRole({ id: 'admin-role' })] });
			expect(allowed.denied).toBe(false);
			expect(allowed.denial).toBeUndefined();
			expect(bodyRan).toEqual(['role-gated']);

			const ok = await bot.slash({ name: 'greet', options: { name: 'world' } });
			expect(ok.denied).toBe(false);
			expect(ok.denial).toBeUndefined();
		} finally {
			await bot.close();
		}
	});
});
