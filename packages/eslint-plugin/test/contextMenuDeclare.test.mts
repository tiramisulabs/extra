import { ESLintUtils } from '@typescript-eslint/utils';
import contextMenuDeclareFactory from '../src/rules/contextMenuDeclare';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/context-menu-declare');
const rule = contextMenuDeclareFactory(createRule);

const code = (body: string) =>
	`import { ContextMenuCommand, Command, Declare, ApplicationCommandType } from 'seyfert';\n${body}`;

createTester().run('context-menu-declare', rule, {
	valid: [
		// Shorthand `type` and computed `['type']` keys satisfy `type` requirement.
		code(`const type = ApplicationCommandType.User;
@Declare({ name: 'avatar', type }) class U extends ContextMenuCommand {}
@Declare({ name: 'msg', ['type']: ApplicationCommandType.Message }) class M extends ContextMenuCommand {}`),
		// Chat command is unrelated and ignored.
		code(`@Declare({ name: 'c', description: 'd' }) class C extends Command {}`),
		// Type supplied through a spread is unknown -> no false positive.
		code(
			`const base = { type: ApplicationCommandType.Message } as const;\n@Declare({ ...base, name: 'm' }) class M extends ContextMenuCommand {}`,
		),
		// Soundness: a seyfert menu decorated with a non-seyfert `Declare` is ignored.
		`import { ContextMenuCommand } from 'seyfert';
function Declare(_o: unknown) { return (_t: unknown) => {}; }
@Declare({ name: 'm' }) class M extends ContextMenuCommand {}`,
	],
	invalid: [
		{
			// Menu base reached through a generic intermediate class with forbidden description.
			code: code(
				`abstract class Menu<T> extends ContextMenuCommand { state?: T }\nabstract class UserMenu extends Menu<string> {}\n@Declare({ type: ApplicationCommandType.User, name: 'm', description: 'd' }) class M extends UserMenu {}`,
			),
			errors: [{ messageId: 'hasDescription' }],
		},
		{
			// Chat-shaped @Declare on a menu: missing type and carrying a description.
			code: code(`@Declare({ name: 'm', description: 'd' }) class M extends ContextMenuCommand {}`),
			errors: [{ messageId: 'missingType' }, { messageId: 'hasDescription' }],
		},
		{
			// Resolved through a same-file const.
			code: code(`const opts = { name: 'm', description: 'd' };\n@Declare(opts) class M extends ContextMenuCommand {}`),
			errors: [{ messageId: 'hasDescription' }, { messageId: 'missingType' }],
		},
	],
});
