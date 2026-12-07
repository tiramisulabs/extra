import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(join(process.cwd(), 'package.json'));
// TypeScript 7 does not export `typescript/bin/tsc`; its package `bin` entry is the stable path.
const typescriptManifest = require.resolve('typescript/package.json');
const tscPath = join(dirname(typescriptManifest), require(typescriptManifest).bin.tsc);

export function setup() {
	const generatedFixturesDir = join(process.cwd(), 'test/.generated/fixtures');
	rmSync(generatedFixturesDir, { recursive: true, force: true });
	execFileSync(process.execPath, [tscPath, '--project', join(process.cwd(), 'test/fixtures/tsconfig.json')], {
		cwd: process.cwd(),
		stdio: 'inherit',
	});
}
