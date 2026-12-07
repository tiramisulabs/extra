import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		// Share warm TypeScript ProjectService instances across rule files within a
		// small worker pool so parallel files don't each cold-start seyfert's .d.ts.
		isolate: false,
		maxWorkers: 3,
		testTimeout: 30_000,
	},
});
