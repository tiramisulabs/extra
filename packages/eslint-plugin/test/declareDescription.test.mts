import { ESLintUtils } from '@typescript-eslint/utils';
import declareDescriptionFactory from '../src/rules/declareDescription';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/declare-description');
const rule = declareDescriptionFactory(createRule);

const long = 'a'.repeat(101);

createTester().run('declare-description', rule, {
	valid: [
		// Emoji are measured by code point (Discord's unit), not UTF-16: 51 code points <= 100.
		`import { Command, Declare } from 'seyfert';
@Declare({ name: 'c', description: '${'📊'.repeat(51)}' })
class C extends Command {}`,
		// Valid 100-char command description and option builder description.
		`import { Command, SubCommand, Declare, Options, createStringOption } from 'seyfert';
@Declare({ name: 'c', description: '${'a'.repeat(100)}' })
@Options({ query: createStringOption({ description: 'q' }) })
class C extends Command {}
@Declare({ name: 's', description: 'sub' })
class S extends SubCommand {}`,
		// Context-menu @Declare (no description) and non-literal description are skipped.
		`import { Command, ContextMenuCommand, Declare, ApplicationCommandType } from 'seyfert';
const d = String(Date.now());
@Declare({ name: 'c', description: d }) class C extends Command {}
@Declare({ type: ApplicationCommandType.Message, name: 'm' }) class M extends ContextMenuCommand {}`,
		// Soundness: local non-seyfert `Declare` and `createStringOption` are ignored.
		`import { Command } from 'seyfert';
function Declare(_o: { name: string; description: string }) { return (_t: unknown) => {}; }
function createStringOption(data: { description: string }) { return data; }
@Declare({ name: 'c', description: '' }) class C extends Command {}
createStringOption({ description: '' });`,
	],
	invalid: [
		{
			// Empty chat description on a command reached through a generic intermediate class.
			code: `import { Command, Declare } from 'seyfert';
abstract class Guild<T> extends Command { state?: T }
abstract class Music extends Guild<string> {}
@Declare({ name: 'c', description: '' })
class C extends Music {}`,
			errors: [{ messageId: 'emptyDescription', data: { what: 'Command' } }],
		},
		{
			// 101-character chat description.
			code: `import { Command, Declare } from 'seyfert';
@Declare({ name: 'c', description: '${long}' })
class C extends Command {}`,
			errors: [{ messageId: 'descriptionTooLong', data: { what: 'Command', length: 101 } }],
		},
		{
			// Empty option description.
			code: `import { Command, Declare, Options, createStringOption } from 'seyfert';
@Declare({ name: 'c', description: 'c' })
@Options({ query: createStringOption({ description: '' }) })
class C extends Command {}`,
			errors: [{ messageId: 'emptyDescription', data: { what: 'Option' } }],
		},
		{
			// 101-character option description.
			code: `import { Command, Declare, Options, createStringOption } from 'seyfert';
@Declare({ name: 'c', description: 'c' })
@Options({ query: createStringOption({ description: '${long}' }) })
class C extends Command {}`,
			errors: [{ messageId: 'descriptionTooLong', data: { what: 'Option', length: 101 } }],
		},
	],
});
