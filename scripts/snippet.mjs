// Builds the analytics tag: one minified classic script, no module wrapper.
import { build } from 'esbuild';

await build({
	entryPoints: ['src/snippet.ts'],
	outfile: 'dist/a.js',
	bundle: true,
	minify: true,
	format: 'iife',
	target: ['es2019'],
	legalComments: 'none'
});
