import { ESLintUtils } from '@typescript-eslint/utils';
import noHangingMiddlewareFactory from '../src/rules/noHangingMiddleware';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/no-hanging-middleware');
const rule = noHangingMiddlewareFactory(createRule);

const mw = (body: string) => `import { createMiddleware } from 'seyfert';\nexport const m = ${body};`;
const mwd = (decls: string, body: string) =>
	`import { createMiddleware } from 'seyfert';\n${decls}\nexport const m = ${body};`;

const ifCond = (cond: string) => mw(`createMiddleware(({ next }) => { if (${cond}) { next(); } })`);
const ifCondD = (decls: string, cond: string) =>
	mwd(decls, `createMiddleware(({ next }) => { if (${cond}) { next(); } })`);
const hang = (code: string) => ({ code, errors: [{ messageId: 'mayHang' as const }] });

createTester().run('no-hanging-middleware', rule, {
	valid: [
		// --- control flow ---
		mw(`createMiddleware(({ next }) => { next(); })`),
		mw(`createMiddleware(({ next, stop }) => { if (Math.random() > 0.5) return stop('e'); next(); })`),
		mw(`createMiddleware(({ next, stop }) => { if (Math.random() > 0.5) next(); else stop('e'); })`),
		mw(`createMiddleware(m => m.next())`),
		mw(`createMiddleware(({ next, stop }) => {
	switch (Math.floor(Math.random() * 2)) {
		case 0:
			return next();
		default:
			return stop('e');
	}
})`),
		mw(`createMiddleware(({ next }) => { if (Math.random() > 0.5) throw new Error('x'); next(); })`),
		`function createMiddleware(cb: (c: { next: () => void }) => void) { return cb; }
const m = createMiddleware(() => {});`,

		// --- type-aware always-truthy / always-falsy suppression (one per constituentTruthiness branch) ---
		ifCond('true'),
		ifCond('1'),
		ifCond('1n'),
		ifCond("'go'"),
		ifCondD('declare const o: { a: number };', 'o'),
		mw(`createMiddleware(({ next }) => { if (false) {} else { next(); } })`),
		mwd('declare const u: undefined;', `createMiddleware(({ next }) => { if (u) {} else { next(); } })`),
	],
	invalid: [
		// --- real hangs ---
		hang(mw(`createMiddleware(({ next }) => { if (Math.random() > 0.5) next(); })`)),
		hang(mw(`createMiddleware(() => {})`)),
		hang(mw(`createMiddleware(({ next }) => { if (Math.random() > 0.5) return; next(); })`)),
		hang(mw(`createMiddleware(({ pass }) => { pass(); })`)),
		hang(
			mw(`createMiddleware(({ next }) => {
	switch (Math.floor(Math.random() * 2)) {
		case 0:
			next();
			break;
	}
})`),
		),

		// --- always-falsy conditions without else ---
		hang(ifCond('false')),
		hang(ifCond('0')),
		hang(ifCond("''")),
		hang(ifCond('null')),

		// --- undeterminable types must NOT be suppressed ---
		hang(ifCondD('declare const b: boolean;', 'b')),
		hang(ifCondD("declare const u: 'a' | '';", 'u')),

		// --- constant-true condition whose taken branch still doesn't advance ---
		hang(mw(`createMiddleware(({ next }) => { if (true) { return; } next(); })`)),
	],
});
