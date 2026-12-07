import { defineConfig } from 'vitest/config';

export default defineConfig({
	oxc: {
		decorator: { emitDecoratorMetadata: true, legacy: true },
	},
	test: {
		maxWorkers: 4,
		testTimeout: 15_000,
	},
});
