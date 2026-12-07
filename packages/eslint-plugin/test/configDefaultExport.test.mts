import { ESLintUtils } from '@typescript-eslint/utils';
import configDefaultExportFactory from '../src/rules/configDefaultExport';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/config-default-export');
const rule = configDefaultExportFactory(createRule);

createTester().run('config-default-export', rule, {
	valid: [
		// Idiomatic default exports (bot and http).
		`import { config } from 'seyfert';
export default config.bot({ token: 't', locations: { base: 'src' } });`,
		`import { config } from 'seyfert';
export default config.http({ token: 't', publicKey: 'p', applicationId: 'a', locations: { base: 'src' } });`,
		// Type wrappers (`<T>`, `as`, `satisfies`) around the default export are unwrapped.
		`import { config } from 'seyfert';
export default (<unknown>config.bot({ token: 't', locations: { base: 'src' } }) as unknown) satisfies unknown;`,
		// Wrong-package guard: local non-seyfert `config` is ignored.
		`const config = { bot(_d: unknown) {}, http(_d: unknown) {} };
config.bot({ token: 't' });`,
	],
	invalid: [
		{
			// Bare statement — result is discarded, not exported.
			code: `import { config } from 'seyfert';
config.bot({ token: 't', locations: { base: 'src' } });`,
			errors: [{ messageId: 'mustDefaultExport', data: { method: 'bot' } }],
		},
		{
			// Indirection via const (http variant).
			code: `import { config } from 'seyfert';
const c = config.http({ token: 't', publicKey: 'p', applicationId: 'a', locations: { base: 'src' } });`,
			errors: [{ messageId: 'mustDefaultExport', data: { method: 'http' } }],
		},
	],
});
