import { ESLintUtils } from '@typescript-eslint/utils';
import { describe, expect, it } from 'vitest';
import groupExistsFactory from '../src/rules/groupExists';
import { lintProject } from './_disk';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/group-exists');
const rule = groupExistsFactory(createRule);

// ---- Mode A (explicit `@Options([Sub])`), single-file via the rule tester ----
createTester().run('group-exists', rule, {
	valid: [
		// Groups declared through seyfert's `defineGroups` helper.
		`import { Command, SubCommand, Declare, Options, Group, Groups, defineGroups } from 'seyfert';
@Declare({ name: 's', description: 'd' }) @Group('mod') class Sub extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Groups(defineGroups({ mod: { defaultDescription: 'm' } })) @Options([Sub]) class C extends Command {}`,
		// Groups merged via spread + shorthand entry.
		`import { Command, SubCommand, Declare, Options, Group, Groups } from 'seyfert';
const SHARED = { shared: { defaultDescription: 's' } };
const extra = { defaultDescription: 'e' };
@Declare({ name: 's', description: 'd' }) @Group('shared') class Sub extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Groups({ ...SHARED, extra }) @Options([Sub]) class C extends Command {}`,
		// Group referenced by an alias supplied through a const array reference.
		`import { Command, SubCommand, Declare, Options, Group, Groups } from 'seyfert';
const MOD_ALIASES = ['m'];
@Declare({ name: 's', description: 'd' }) @Group('m') class Sub extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Groups({ mod: { defaultDescription: 'm', aliases: MOD_ALIASES } }) @Options([Sub]) class C extends Command {}`,
		// `@Groups` and `@GroupsT` merged on one command.
		`import { Command, SubCommand, Declare, Options, Group, Groups, GroupsT } from 'seyfert';
@Declare({ name: 's', description: 'd' }) @Group('admin') class Sub extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Groups({ mod: { defaultDescription: 'm' } }) @GroupsT({ admin: { defaultDescription: 'a' } }) @Options([Sub]) class C extends Command {}`,
		// Top-level subcommand (no @Group) and non-literal @Group(g) are not flagged.
		`import { Command, SubCommand, Declare, Options, Group, Groups } from 'seyfert';
const g = 'whatever';
@Declare({ name: 's1', description: 'd' }) class Sub1 extends SubCommand {}
@Declare({ name: 's2', description: 'd' }) @Group(g) class Sub2 extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Groups({ mod: { defaultDescription: 'm' } }) @Options([Sub1, Sub2]) class C extends Command {}`,
		// Plain options record (not subcommands) and non-seyfert command base are skipped.
		`import { Command, SubCommand, Declare, Options, Group, Groups, createStringOption } from 'seyfert';
class Local {}
@Declare({ name: 's', description: 'd' }) @Group('typo') class Sub extends SubCommand {}
@Groups({ mod: { defaultDescription: 'm' } }) @Options([Sub]) class Ignored extends Local {}
@Declare({ name: 'c', description: 'd' }) @Options({ q: createStringOption({ description: 'q' }) }) class C extends Command {}`,
		// Unresolvable dynamic groups (member expression, computed key, class field override) are never guessed.
		`import { Command, SubCommand, Declare, Options, Group, Groups } from 'seyfert';
const config = { groups: { mod: { defaultDescription: 'm' } } };
@Declare({ name: 's', description: 'd' }) @Group('mod') class Sub extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Groups(config.groups) @Options([Sub]) class C extends Command {}`,
		`import { Command, SubCommand, Declare, Options, Group } from 'seyfert';
@Declare({ name: 's', description: 'd' }) @Group('mod') class Sub extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Options([Sub]) class C extends Command { override groups = { mod: { defaultDescription: 'm' } }; }`,
		// Groups inherited from a base command class.
		`import { Command, SubCommand, Declare, Options, Group, Groups } from 'seyfert';
@Groups({ mod: { defaultDescription: 'm' } }) class Base extends Command {}
@Declare({ name: 's', description: 'd' }) @Group('mod') class Sub extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Options([Sub]) class C extends Base {}`,
	],
	invalid: [
		{
			// Subcommand and command reached through generic intermediate classes with undeclared group.
			code: `import { Command, SubCommand, Declare, Options, Group, Groups } from 'seyfert';
abstract class GuildSub<T> extends SubCommand { state?: T }
abstract class ModSub extends GuildSub<string> {}
abstract class GuildCommand<T> extends Command { state?: T }
abstract class ModCommand extends GuildCommand<string> {}
@Declare({ name: 's', description: 'd' }) @Group('typo') class Sub extends ModSub {}
@Declare({ name: 'c', description: 'd' }) @Groups({ mod: { defaultDescription: 'm' } }) @Options([Sub]) class C extends ModCommand {}`,
			errors: [{ messageId: 'unknownGroup', data: { group: 'typo' } }],
		},
		{
			// Subcommand uses a group but the command declares none.
			code: `import { Command, SubCommand, Declare, Options, Group } from 'seyfert';
@Declare({ name: 's', description: 'd' }) @Group('mod') class Sub extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Options([Sub]) class C extends Command {}`,
			errors: [{ messageId: 'unknownGroup', data: { group: 'mod' } }],
		},
		{
			// Typed `@Group(defs, 'mod')` mismatching the parent command's groups.
			code: `import { Command, SubCommand, Declare, Options, Group, Groups } from 'seyfert';
@Declare({ name: 's', description: 'd' }) @Group({ mod: { defaultDescription: 'm' } }, 'mod') class Sub extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Groups({ admin: { defaultDescription: 'a' } }) @Options([Sub]) class C extends Command {}`,
			errors: [{ messageId: 'unknownGroup', data: { group: 'mod' } }],
		},
		{
			// Inherited groups are still checked against typos.
			code: `import { Command, SubCommand, Declare, Options, Group, Groups } from 'seyfert';
@Groups({ mod: { defaultDescription: 'm' } }) class Base extends Command {}
@Declare({ name: 's', description: 'd' }) @Group('typo') class Sub extends SubCommand {}
@Declare({ name: 'c', description: 'd' }) @Options([Sub]) class C extends Base {}`,
			errors: [{ messageId: 'unknownGroup', data: { group: 'typo' } }],
		},
	],
});

// ---- Mode A cross-file + Mode B (`@AutoLoad`), via the disk harness ----
const sub = (name: string, group: string) =>
	`import { SubCommand, Declare, Group } from 'seyfert';
@Declare({ name: '${name}', description: 'd' }) @Group('${group}')
export default class ${name[0].toUpperCase()}${name.slice(1)} extends SubCommand {}`;

describe('group-exists (disk fixtures)', () => {
	it('does not crash on a circular `@Options` reference', async () => {
		const results = await lintProject(
			{
				'commands/a.ts': "import { b } from './b';\nexport const a: unknown[] = b;",
				'commands/b.ts': "import { a } from './a';\nexport const b: unknown[] = a;",
				'commands/cmd.ts': `import { Command, Declare, Groups, Options } from 'seyfert';
import { a } from './a';
@Declare({ name: 'c', description: 'd' }) @Groups({ mod: { defaultDescription: 'm' } }) @Options(a as never)
export default class C extends Command {}`,
			},
			{ 'seyfert/group-exists': 'error' },
		);
		const cmd = results.find(r => r.file.endsWith('cmd.ts'));
		expect(cmd?.messages.filter(m => m.ruleId === 'seyfert/group-exists')).toHaveLength(0);
	});

	it('Mode A: flags a cross-file subcommand whose group is undeclared', async () => {
		const results = await lintProject(
			{
				'commands/sub.ts': sub('ban', 'typo'),
				'commands/cmd.ts': `import { Command, Declare, Options, Groups } from 'seyfert';
import Ban from './sub';
@Declare({ name: 'c', description: 'd' }) @Groups({ mod: { defaultDescription: 'm' } }) @Options([Ban])
export default class C extends Command {}`,
			},
			{ 'seyfert/group-exists': 'error' },
		);
		const cmd = results.find(r => r.file.endsWith('cmd.ts'));
		expect(cmd?.messages.map(m => m.messageId)).toContain('unknownGroup');
	});

	it('Mode B: @AutoLoad scans sibling and nested subcommands, flagging only undeclared groups', async () => {
		const results = await lintProject(
			{
				'commands/admin/admin.ts': `import { Command, Declare, AutoLoad, Groups } from 'seyfert';
@Declare({ name: 'admin', description: 'd' }) @AutoLoad() @Groups({ mod: { defaultDescription: 'm' } })
export default class Admin extends Command {}`,
				'commands/admin/ban.ts': sub('ban', 'mod'),
				'commands/admin/kick.ts': sub('kick', 'typo'),
				'commands/admin/sub/mute.ts': sub('mute', 'missing'),
			},
			{ 'seyfert/group-exists': 'error' },
		);
		const parent = results.find(r => r.file.endsWith('admin.ts'));
		const messages = parent?.messages ?? [];
		expect(messages.map(m => m.messageId)).toEqual(['unknownGroupAutoload', 'unknownGroupAutoload']);
		expect(messages.some(m => m.message.includes('typo') && m.message.includes('Kick'))).toBe(true);
		expect(messages.some(m => m.message.includes('missing') && m.message.includes('Mute'))).toBe(true);
		expect(messages.some(m => m.message.includes('Ban'))).toBe(false);
	});
});
