import { ESLintUtils } from '@typescript-eslint/utils';
import { describe, expect, it } from 'vitest';
import requireDeclareFactory from '../src/rules/requireDeclare';
import { lintProject } from './_disk';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/require-declare');
const rule = requireDeclareFactory(createRule);

createTester().run('require-declare', rule, {
	valid: [
		// Decorated Command, SubCommand, abstract intermediate base, and inherited @Declare.
		`import { Command, SubCommand, Declare } from 'seyfert';
@Declare({ name: 'ping', description: 'Pong' }) class Ping extends Command {}
class LoudPing extends Ping {}
@Declare({ name: 'sub', description: 'Sub' }) class Sub extends SubCommand {}
abstract class Base extends Command {}`,
		// Plain non-seyfert class and wrong-package local `Command` shadow.
		`class Foo {}
class Command {}
class Mine extends Command {}`,
		// Uninspectable bases (factory call and ambient class) are never guessed.
		`import { Command, Declare } from 'seyfert';
function defineCommand(name: string, description: string) {
	@Declare({ name, description }) class Defined extends Command {}
	return Defined;
}
declare class Shared extends Command {}
class FromFactory extends defineCommand('ping', 'Pong') {}
class FromAmbient extends Shared {}`,
	],
	invalid: [
		{
			code: `import { Command } from 'seyfert';
class Ping extends Command {}`,
			errors: [{ messageId: 'missingDeclare' }],
		},
		{
			code: `import { SubCommand } from 'seyfert';
class Sub extends SubCommand {}`,
			errors: [{ messageId: 'missingDeclare' }],
		},
		{
			// Transitive through a generic intermediate class.
			code: `import { Command } from 'seyfert';
abstract class Guild<T> extends Command { state?: T }
abstract class Music extends Guild<string> {}
class Skip extends Music {}`,
			errors: [{ messageId: 'missingDeclare' }],
		},
	],
});

describe('require-declare (disk fixtures)', () => {
	it('flags a command missing @Declare across multiple files', async () => {
		const results = await lintProject(
			{
				'base.ts': `import { Command } from 'seyfert';
export abstract class Base extends Command {}`,
				'ping.ts': `import { Base } from './base';
export class Ping extends Base {}`,
			},
			{ 'seyfert/require-declare': 'error' },
		);

		const ping = results.find(result => result.file.endsWith('ping.ts'));
		expect(ping?.messages.map(message => message.messageId)).toContain('missingDeclare');
	});
});
