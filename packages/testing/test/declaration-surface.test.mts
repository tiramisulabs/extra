import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';

// Resolve the installed tsc and run it via node directly — `pnpm exec` isn't
// cross-platform (Node can't resolve the `pnpm` shim without a shell on Windows).
// TypeScript 7 does not export `typescript/bin/tsc`, so go through its package `bin` entry.
const require = createRequire(join(process.cwd(), 'package.json'));
const typescriptManifest = require.resolve('typescript/package.json');
const tsc = join(dirname(typescriptManifest), require(typescriptManifest).bin.tsc);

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

function moduleStems(dir: string, suffix: string, prefix = ''): string[] {
	const stems: string[] = [];
	for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) stems.push(...moduleStems(dir, suffix, relative));
		else if (relative.endsWith(suffix) && (suffix === '.d.ts' || !relative.endsWith('.d.ts'))) {
			stems.push(relative.slice(0, -suffix.length));
		}
	}
	return stems.sort();
}

// `lib` is reused only when it is provably a build of the current sources: every compiler input (sources, the
// package and root tsconfig, package.json) is older than the oldest checked output, and the emitted declaration
// set matches the source module set, so a deleted or renamed source file forces a fresh tsc emit.
function isLibFresh(root: string, libDir: string, targets: string[]): boolean {
	if (!targets.every(existsSync)) return false;
	const srcDir = join(root, 'src');
	const declarations = moduleStems(libDir, '.d.ts');
	const sources = moduleStems(srcDir, '.ts');
	if (declarations.length !== sources.length || declarations.some((stem, i) => stem !== sources[i])) return false;
	const inputs = [join(root, 'tsconfig.json'), join(root, '../../tsconfig.json'), join(root, 'package.json')];
	const newestInput = Math.max(latestMtimeMs(srcDir), ...inputs.map(file => statSync(file).mtimeMs));
	const oldestOutput = Math.min(...targets.map(file => statSync(file).mtimeMs));
	return oldestOutput >= newestInput;
}

function resolveDeclarationDir(): string {
	const root = process.cwd();
	const libDir = join(root, 'lib');
	const targets = ['bot/bot.d.ts', 'bot/rest.d.ts', 'bot/routes.d.ts'].map(file => join(libDir, file));
	if (isLibFresh(root, libDir, targets)) return libDir;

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
