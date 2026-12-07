import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';

// Resolve the installed tsc and run it via node directly — `pnpm exec` isn't
// cross-platform (Node can't resolve the `pnpm` shim without a shell on Windows).
// TypeScript 7 does not export `typescript/bin/tsc`, so go through its package `bin` entry.
const require = createRequire(join(process.cwd(), 'package.json'));
const typescriptManifest = require.resolve('typescript/package.json');
const tsc = join(dirname(typescriptManifest), require(typescriptManifest).bin.tsc);

describe('emitted declaration surface', () => {
	test('keeps public MockBot readers and strips internal REST history', { timeout: 30_000 }, () => {
		const outDir = join(process.cwd(), 'test/.generated/declarations');
		rmSync(outDir, { recursive: true, force: true });
		execFileSync(
			process.execPath,
			[tsc, '--project', './tsconfig.json', '--emitDeclarationOnly', '--outDir', outDir, '--pretty', 'false'],
			{ cwd: process.cwd(), stdio: 'pipe' },
		);

		const botDts = readFileSync(join(outDir, 'bot/bot.d.ts'), 'utf8');
		const restDts = readFileSync(join(outDir, 'bot/rest.d.ts'), 'utf8');
		const routesDts = readFileSync(join(outDir, 'bot/routes.d.ts'), 'utf8');
		expect(botDts).toMatch(/get world\(\): WorldStateReader;/);
		expect(restDts).not.toMatch(/readonly actions: RecordedAction\[\];/);
		expect(restDts).toMatch(
			/interface RouteMatcher<TRoute extends string = string, TBody = unknown, TResponse = unknown>/,
		);
		expect(restDts).toMatch(
			/type RestCall<TParams extends Record<string, string \| undefined> = Record<string, undefined>, TBody = NonNullable<RecordedAction\['body'\]>, TResponse = unknown>/,
		);
		expect(routesDts).toMatch(
			/createMessage: RouteMatcher<"\/channels\/:channelId\/messages", API\.RESTPostAPIChannelMessageJSONBody, API\.APIMessage>/,
		);
		expect(routesDts).toMatch(
			/deleteMessage: RouteMatcher<"\/channels\/:channelId\/messages\/:messageId", never, undefined>/,
		);
	});
});
