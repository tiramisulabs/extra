import { ESLintUtils } from '@typescript-eslint/utils';
import noDeepImportsFactory from '../src/rules/noDeepImports';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/no-deep-imports');
const rule = noDeepImportsFactory(createRule);

createTester().run('no-deep-imports', rule, {
	valid: [
		// Deep-only symbol (not re-exported from root) — must NOT be flagged.
		"import { CommandHandler } from 'seyfert/lib/commands/handler';",
		// Already importing from the package root or an unrelated package.
		"import { readFileSync } from 'node:fs';\nimport { Command } from 'seyfert';",
	],
	invalid: [
		{
			// Single root-available symbol -> rewrite source preserving quote style.
			code: 'import { Command } from "seyfert/lib/commands/applications/chat";',
			output: 'import { Command } from "seyfert";',
			errors: [{ messageId: 'preferRoot' }],
		},
		{
			// Default specifier present -> report without auto-rewriting.
			code: "import def, { Command } from 'seyfert/lib/commands/applications/chat';",
			output: null,
			errors: [{ messageId: 'preferRoot' }],
		},
		{
			// Bare `seyfert/lib` barrel resolves to root -> rewrite.
			code: "import { AutoLoad } from 'seyfert/lib';",
			output: "import { AutoLoad } from 'seyfert';",
			errors: [{ messageId: 'preferRoot' }],
		},
	],
});
