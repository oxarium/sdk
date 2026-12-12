import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
	test: {
		include: ['test/**/*.test.ts'],
		// The example apps import the package by name; the tests run them against the source.
		alias: [
			{ find: /^@oxarium\/sdk$/, replacement: source('./src/index.ts') },
			{ find: /^@oxarium\/sdk\/client$/, replacement: source('./src/client.ts') }
		]
	}
});
