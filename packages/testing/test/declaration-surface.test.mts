import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const tsc = createRequire(join(process.cwd(), 'package.json')).resolve('typescript/bin/tsc');

function latestMtimeMs(path: string): number {
	const stat = statSync(path);
	if (!stat.isDirectory()) return stat.mtimeMs;
	let latest = 0;
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const child = join(path, entry.name);
		const mtime = entry.isDirectory() ? latestMtimeMs(child) : statSync(child).mtimeMs;
		if (mtime > latest) latest = mtime;
	}
	return latest;
}

function resolveDeclarationDir(): string {
	const root = process.cwd();
	const libDir = join(root, 'lib');
	const targets = ['bot/bot.d.ts', 'bot/rest.d.ts', 'bot/routes.d.ts'].map(file => join(libDir, file));
	if (targets.every(existsSync)) {
		const newestSource = Math.max(latestMtimeMs(join(root, 'src')), statSync(join(root, 'tsconfig.json')).mtimeMs);
		const oldestOutput = Math.min(...targets.map(file => statSync(file).mtimeMs));
		if (oldestOutput >= newestSource) return libDir;
	}

	const outDir = join(root, 'test/.generated/declarations');
	rmSync(outDir, { recursive: true, force: true });
	execFileSync(
		process.execPath,
		[tsc, '--project', './tsconfig.json', '--emitDeclarationOnly', '--outDir', outDir, '--pretty', 'false'],
		{ cwd: root, stdio: 'pipe' },
	);
	return outDir;
}

describe('emitted declaration surface', () => {
	test('keeps public MockBot readers and strips internal REST history', { timeout: 30_000 }, () => {
		const outDir = resolveDeclarationDir();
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
