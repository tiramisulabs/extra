import { ESLintUtils } from '@typescript-eslint/utils';
import requiredOptionsOrderFactory from '../src/rules/requiredOptionsOrder';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/required-options-order');
const rule = requiredOptionsOrderFactory(createRule);

const code = (body: string) =>
	`import { Command, SubCommand, Declare, Options, createStringOption } from 'seyfert';\n${body}`;

createTester().run('required-options-order', rule, {
	valid: [
		// Required before optional (including ES2015 shorthand `required`) and all-optional.
		code(`const required = true;
@Declare({ name: 'c', description: 'c' })
@Options({ a: createStringOption({ description: 'a', required }), b: createStringOption({ description: 'b', required: false }) })
class C extends Command {}
@Options({ a: createStringOption({ description: 'a' }), b: createStringOption({ description: 'b' }) })
class OptOnly extends Command {}`),
		// Unknown `required` (spread or non-literal) never creates an optional boundary.
		code(`const base = { description: 'a', required: true } as const;
const flag = Math.random() > 0.5;
@Options({ a: createStringOption({ ...base }), b: createStringOption({ description: 'b', required: flag }), c: createStringOption({ description: 'c', required: true }) })
class C extends Command {}`),
		// Subcommand array form of @Options is untouched.
		code(`@Declare({ name: 's', description: 's' }) class Sub extends SubCommand {}
@Options([Sub]) class C extends Command {}`),
		// Wrong-package guard: local non-seyfert `Options` is ignored.
		`function Options(_options: unknown) { return (_target: unknown) => {}; }
@Options({ a: { description: 'a', required: false }, b: { description: 'b', required: true } })
class C {}`,
	],
	invalid: [
		{
			code: code(`@Options({ a: createStringOption({ description: 'a' }), b: createStringOption({ description: 'b', required: true }) })
class C extends Command {}`),
			errors: [{ messageId: 'requiredAfterOptional' }],
		},
		{
			code: code(`@Options({ a: createStringOption({ description: 'a', required: false }), b: createStringOption({ description: 'b', required: true }) })
class C extends Command {}`),
			errors: [{ messageId: 'requiredAfterOptional' }],
		},
		{
			code: code(`const o = { a: createStringOption({ description: 'a' }), b: createStringOption({ description: 'b', required: true }) };
@Options(o)
class C extends Command {}`),
			errors: [{ messageId: 'requiredAfterOptional' }],
		},
	],
});
