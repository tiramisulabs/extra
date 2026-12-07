import { ESLintUtils } from '@typescript-eslint/utils';
import preferTypedGroupFactory from '../src/rules/preferTypedGroup';
import { createTester } from './_tester';

const createRule = ESLintUtils.RuleCreator(() => 'https://example.com/seyfert-eslint/prefer-typed-group');
const rule = preferTypedGroupFactory(createRule);

createTester().run('prefer-typed-group', rule, {
	valid: [
		// Typed two-argument overload with `defineGroups`.
		`import { Group, SubCommand, defineGroups } from 'seyfert';
const groups = defineGroups({ admin: { defaultDescription: 'Admin' } });
@Group(groups, 'admin')
class S extends SubCommand {}`,
		// Wrong-package guard: local non-seyfert `Group` is ignored.
		`function Group(_n: string) { return (_t: unknown) => {}; }
@Group('admin')
class X {}`,
	],
	invalid: [
		{
			code: `import { Group, SubCommand } from 'seyfert';
@Group('admin')
class S extends SubCommand {}`,
			errors: [{ messageId: 'preferTypedGroup' }],
		},
		{
			code: `import { Group, SubCommand } from 'seyfert';
const name = 'admin';
@Group(name)
class S extends SubCommand {}`,
			errors: [{ messageId: 'preferTypedGroup' }],
		},
	],
});
