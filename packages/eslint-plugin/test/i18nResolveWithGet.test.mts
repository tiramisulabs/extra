import { ESLintUtils } from '@typescript-eslint/utils';
import i18nResolveWithGetFactory from '../src/rules/i18nResolveWithGet';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/i18n-resolve-with-get');
const rule = i18nResolveWithGetFactory(createRule);

const code = (body: string) =>
	`import { Command, Declare, type CommandContext } from 'seyfert';
const en = { greeting: 'hi', nested: { deep: 'x' } };
declare module 'seyfert' {
	interface SeyfertRegistry {
		langs: typeof en;
	}
}
@Declare({ name: 'c', description: 'd' })
class C extends Command {
	run(ctx: CommandContext) {
${body}
	}
}`;

const invalid = (body: string, count = 1) => ({
	code: code(body),
	errors: Array.from({ length: count }, () => ({ messageId: 'callGet' as const })),
});

createTester().run('i18n-resolve-with-get', rule, {
	valid: [
		// Resolved with `.get()` in template literal and concatenation, plus stored proxy.
		code(
			'\t\tconst proxy = ctx.t.greeting;\n\t\tconst hi = proxy.get();\n\t\treturn `${ctx.t.greeting.get()} ${hi}` + ctx.t.greeting.get();',
		),
		// Soundness: a non-seyfert look-alike with `.get()` is not flagged.
		`const o = { greeting: { get() { return 'x'; } } };
export const s = \`\${o.greeting}\`;
export const t = 'x' + o.greeting;`,
	],
	invalid: [
		// Two proxies (leaf + nested record) inside one template literal -> two reports.
		invalid('\t\treturn `${ctx.t.greeting} ${ctx.t.nested}`;', 2),
		// Proxy in string concatenation (both right and left operands).
		invalid("\t\treturn 'x' + ctx.t.greeting;"),
		invalid("\t\treturn ctx.t.greeting + ' world';"),
	],
});
