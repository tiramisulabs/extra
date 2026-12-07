import { RuleTester } from '@typescript-eslint/rule-tester';
import { describe, it } from 'vitest';

// Wire @typescript-eslint/rule-tester to the vitest runner.
// Leave `afterAll` as a no-op because vitest runs all rule files sequentially in one
// non-isolated worker: clearing `@typescript-eslint/parser`'s cache after every file
// forces all 15 files to rebuild the `seyfert` TypeScript program from scratch.
RuleTester.afterAll = () => {};
RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

/**
 * A RuleTester with full type information. Inline test cases are type-checked
 * against the real `seyfert` types resolved from `node_modules`, so the
 * type-aware rules behave exactly as they would in a consumer project.
 */
let sharedTester: RuleTester | undefined;

export function createTester(): RuleTester {
	return (sharedTester ??= new RuleTester({
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ['*.ts*'],
					defaultProject: 'tsconfig.json',
				},
				tsconfigRootDir: import.meta.dirname,
			},
		},
	}));
}
