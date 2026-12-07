import { ESLintUtils } from '@typescript-eslint/utils';
import noMethodDestructureFactory from '../src/rules/noMethodDestructure';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/no-method-destructure');
const rule = noMethodDestructureFactory(createRule);

createTester().run('no-method-destructure', rule, {
	valid: [
		// Middleware arg fields (`context`/`next`/`stop`) are function-typed properties, not methods.
		`import { createMiddleware } from 'seyfert';
export default createMiddleware<void>(({ context, next, stop }) => {
	if (!context.inGuild()) return stop('nope');
	next();
});`,
		// Getters and plain properties on seyfert classes are safe to destructure.
		`import { ActionRow, type CommandContext } from 'seyfert';
function f(ctx: CommandContext, row: ActionRow) {
	const { author, client } = ctx;
	const { components, data } = row;
	return { author, client, components, data };
}`,
		// Non-seyfert plain object or local class with a same-named method is not flagged.
		`const obj = { editOrReply() {} };
const { editOrReply } = obj;
class Fake { editOrReply() {} }
const { editOrReply: fakeReply } = new Fake();
editOrReply();
fakeReply();`,
	],
	invalid: [
		{
			// Renamed destructure still detaches the method.
			code: `import { type CommandContext } from 'seyfert';
function f(ctx: CommandContext) { const { editOrReply: reply } = ctx; reply({ content: 'x' }); }`,
			errors: [{ messageId: 'methodDestructure', data: { name: 'editOrReply' } }],
		},
		{
			// Function parameter destructure (non-VariableDeclarator source).
			code: `import { type CommandContext } from 'seyfert';
function f({ editOrReply }: CommandContext) { editOrReply({ content: 'x' }); }`,
			errors: [{ messageId: 'methodDestructure', data: { name: 'editOrReply' } }],
		},
		{
			// Real-world crash: destructuring a context method inside a middleware.
			code: `import { createMiddleware } from 'seyfert';
export default createMiddleware<void>((middle) => {
	const { editOrReply } = middle.context;
	editOrReply({ content: 'x' });
});`,
			errors: [{ messageId: 'methodDestructure', data: { name: 'editOrReply' } }],
		},
		{
			// Representative builder methods and string-literal property key.
			code: `import { Button } from 'seyfert';
declare const btn: Button;
const { setLabel, 'setStyle': style } = btn;`,
			errors: [
				{ messageId: 'methodDestructure', data: { name: 'setLabel' } },
				{ messageId: 'methodDestructure', data: { name: 'setStyle' } },
			],
		},
		{
			// Union type containing a seyfert class still flags its detached method.
			code: `import { type CommandContext } from 'seyfert';
declare const maybe: CommandContext | { editOrReply?: () => void };
const { editOrReply } = maybe;`,
			errors: [{ messageId: 'methodDestructure', data: { name: 'editOrReply' } }],
		},
	],
});
