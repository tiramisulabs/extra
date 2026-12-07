import { ESLintUtils } from '@typescript-eslint/utils';
import { describe, expect, it } from 'vitest';
import optionsUseBuildersFactory from '../src/rules/optionsUseBuilders';
import { lintProject } from './_disk';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/options-use-builders');
const rule = optionsUseBuildersFactory(createRule);

createTester().run('options-use-builders', rule, {
	valid: [
		// Inline, same-file const with seyfert builders, and subcommand array form.
		`import { Command, SubCommand, Declare, Options, createStringOption } from 'seyfert';
const opts = { query: createStringOption({ description: 'q' }) };
@Declare({ name: 's', description: 's' }) class Sub extends SubCommand {}
@Declare({ name: 'c1', description: 'c' }) @Options({ query: createStringOption({ description: 'q' }) }) class C1 extends Command {}
@Declare({ name: 'c2', description: 'c' }) @Options(opts) class C2 extends Command {}
@Declare({ name: 'c3', description: 'c' }) @Options([Sub]) class C3 extends Command {}`,
		// Wrong-package guard: local non-seyfert `Options` is ignored.
		`function Options(_options: unknown) { return (_target: unknown) => {}; }
@Options({ query: { description: 'q' } }) class C {}`,
	],
	invalid: [
		{
			// Inline raw object.
			code: `import { Command, Declare, Options } from 'seyfert';
@Declare({ name: 'c', description: 'c' })
@Options({ query: { description: 'q' } })
class C extends Command {}`,
			errors: [{ messageId: 'useBuilder' }],
		},
		{
			// Same-file const with raw object — resolved through variable.
			code: `import { Command, Declare, Options } from 'seyfert';
const opts = { query: { description: 'q' } };
@Declare({ name: 'c', description: 'c' })
@Options(opts)
class C extends Command {}`,
			errors: [{ messageId: 'useBuilder' }],
		},
		{
			// Local function named `createStringOption` is NOT a seyfert builder.
			code: `import { Command, Declare, Options } from 'seyfert';
function createStringOption(data: { description: string }) { return data; }
const opts = { query: createStringOption({ description: 'q' }) };
@Declare({ name: 'c', description: 'c' })
@Options(opts)
class C extends Command {}`,
			errors: [{ messageId: 'useBuilder' }],
		},
	],
});

describe('options-use-builders (disk fixtures)', () => {
	it('resolves imported option records across files, flagging only raw options', async () => {
		const results = await lintProject(
			{
				'opts.ts': `import { createStringOption, createNumberOption } from 'seyfert';
export const goodOpts = { a: createStringOption({ description: 'a' }), b: createNumberOption({ description: 'b' }) };
export const badOpts = { good: createStringOption({ description: 'g' }), bad: { description: 'b' } };`,
				'good.ts': `import { Command, Declare, Options } from 'seyfert';
import { goodOpts } from './opts';
@Declare({ name: 'g', description: 'g' })
@Options(goodOpts)
export class Good extends Command {}`,
				'bad.ts': `import { Command, Declare, Options } from 'seyfert';
import { badOpts } from './opts';
@Declare({ name: 'b', description: 'b' })
@Options(badOpts)
export class Bad extends Command {}`,
			},
			{ 'seyfert/options-use-builders': 'error' },
		);

		expect(results.find(r => r.file.endsWith('good.ts'))?.messages).toHaveLength(0);
		expect(results.find(r => r.file.endsWith('bad.ts'))?.messages.map(m => m.messageId)).toContain('useBuilder');
	});
});
