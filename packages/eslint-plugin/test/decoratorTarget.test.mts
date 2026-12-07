import { ESLintUtils } from '@typescript-eslint/utils';
import decoratorTargetFactory from '../src/rules/decoratorTarget';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/decorator-target');
const rule = decoratorTargetFactory(createRule);

const code = (body: string) =>
	`import { Command, SubCommand, Group, Groups, GroupsT, AutoLoad, Declare } from 'seyfert';\n${body}`;
const wrong = (body: string) => ({ code: code(body), errors: [{ messageId: 'wrongTarget' as const }] });

createTester().run('decorator-target', rule, {
	valid: [
		code(`@Declare({ name: 's', description: 'd' }) @Group('g') class S extends SubCommand {}`),
		code(`@AutoLoad() @Groups({}) @GroupsT({}) @Declare({ name: 'c', description: 'd' }) class C extends Command {}`),
		// Generic intermediate class chain to SubCommand / Command.
		code(
			`abstract class Guild<T> extends SubCommand { state?: T }\nabstract class Mod extends Guild<string> {}\n@Group('g') class S extends Mod {}`,
		),
		code(
			`abstract class Guild<T> extends Command { state?: T }\nabstract class Music extends Guild<string> {}\n@AutoLoad() class C extends Music {}`,
		),
		// Wrong-package guard: local Group is ignored.
		`function Group(_n: string) { return (_t: unknown) => {}; }
@Group('g') class X {}`,
	],
	invalid: [
		wrong(`@Group('g') class C extends Command {}`),
		wrong(`@Groups({}) class S extends SubCommand {}`),
		wrong(`@GroupsT({}) class S extends SubCommand {}`),
		wrong(`@AutoLoad() class S extends SubCommand {}`),
		{
			code: code(`@Group('g') @AutoLoad() class X {}`),
			errors: [{ messageId: 'wrongTarget' }, { messageId: 'wrongTarget' }],
		},
	],
});
