import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
	test: {
		include: ['test/**/*.test.ts'],
		// The example apps import the package by name; the tests run them against the source.
		alias: [
			{ find: /^@oxarium\/sdk$/, replacement: source('./src/index.ts') },
			{ find: /^@oxarium\/sdk\/client$/, replacement: source('./src/client.ts') },
			// The CLI's templates (test/templates.test.ts) live outside this repository, with no
			// node_modules of their own: their Hono comes from here.
			{ find: /^hono$/, replacement: fileURLToPath(import.meta.resolve('hono')) }
		]
	}
});
