import { ESLintUtils } from '@typescript-eslint/utils';
import decoratorOnCommandFactory from '../src/rules/decoratorOnCommand';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/decorator-on-command');
const rule = decoratorOnCommandFactory(createRule);

const code = (body: string) =>
	`import { Command, SubCommand, ComponentCommand, ModalCommand, Declare, Options, Middlewares, Locales, LocalesT, createStringOption } from 'seyfert';\n${body}`;
const onCommandOnly = (body: string) => ({ code: code(body), errors: [{ messageId: 'onCommandOnly' as const }] });
const onCommandOrComponentOnly = (body: string) => ({
	code: code(body),
	errors: [{ messageId: 'onCommandOrComponentOnly' as const }],
});

const BUTTON = `componentType = 'Button' as const; run() {}`;
const MODAL = 'run() {}';

createTester().run('decorator-on-command', rule, {
	valid: [
		// All command decorators stacked on Command.
		code(
			`@Declare({ name: 'c', description: 'd' }) @Options({ a: createStringOption({ description: 'a' }) }) @Middlewares([]) @Locales({}) @LocalesT() class C extends Command {}`,
		),
		// SubCommand is also a command base.
		code(`@Declare({ name: 's', description: 'd' }) class S extends SubCommand {}`),
		// Exact repro from tiramisulabs/extra#49: @Middlewares on ComponentCommand.
		`import { ComponentCommand, type GuildComponentContext, Middlewares } from 'seyfert';

@Middlewares(['checkNodes', 'checkPlayer'])
export default class PauseTrackComponent extends ComponentCommand {
	override componentType = 'Button' as const;
	override customId = 'player-pauseTrack';

	async run(ctx: GuildComponentContext<typeof this.componentType>): Promise<void> {}
}`,
		// @Middlewares on ModalCommand.
		code(`@Middlewares([]) class M extends ModalCommand { ${MODAL} }`),
		// Generic intermediate class chain to seyfert base.
		code(
			`abstract class Paged<T> extends ComponentCommand { page?: T }\nabstract class QueuePage extends Paged<string> {}\n@Middlewares([]) class Next extends QueuePage { ${BUTTON} }`,
		),
		// Base produced by a generic class factory.
		code(
			`function button<const Id extends string>(customId: Id) {\n\tabstract class Base extends ComponentCommand { override customId = customId; }\n\treturn Base;\n}\n@Middlewares([]) class Pause extends button('pause') { ${BUTTON} }`,
		),
		// Wrong-package guard: local Declare is ignored.
		`function Declare(_options: unknown) { return (_target: unknown) => {}; }
@Declare({ name: 'x', description: 'd' }) class X {}`,
	],
	invalid: [
		onCommandOnly(`@Declare({ name: 'x', description: 'd' }) class X {}`),
		onCommandOrComponentOnly(`@Middlewares([]) class X {}`),
		onCommandOnly(
			`@Options({ a: createStringOption({ description: 'a' }) }) class M extends ModalCommand { ${MODAL} }`,
		),
		onCommandOnly(`@Locales({}) class B extends ComponentCommand { ${BUTTON} }`),
		onCommandOnly(`@LocalesT() class M extends ModalCommand { ${MODAL} }`),
		// Stacked on a component: only the command-only decorator is reported.
		onCommandOnly(
			`@Declare({ name: 'x', description: 'd' }) @Middlewares([]) class B extends ComponentCommand { ${BUTTON} }`,
		),
		// Wrong-package guard: local ComponentCommand shadow is not seyfert's.
		{
			code: `import { Middlewares } from 'seyfert';\nclass ComponentCommand {}\n@Middlewares([]) class X extends ComponentCommand {}`,
			errors: [{ messageId: 'onCommandOrComponentOnly' }],
		},
		// Non-seyfert generic chain still fails.
		onCommandOrComponentOnly(
			`class Local<T> { value?: T }\nclass Mid extends Local<string> {}\n@Middlewares([]) class X extends Mid {}`,
		),
	],
});
