// Size budgets, enforced in CI. Each entry is bundled and minified the way an app's bundler
// would, then measured raw and gzipped. Raise a budget only on purpose, in its own commit.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const budgets = [
	// The contract's hard limit for the tag is 3 KiB (3072 B) raw with v2; ours is tighter.
	{ name: 'analytics tag (dist/a.js)', file: 'dist/a.js', raw: 2300, gzip: 1250 },
	{ name: '@oxarium/sdk/client', entry: 'dist/client.js', raw: 850, gzip: 500 },
	{ name: '@oxarium/sdk/jwt', entry: 'dist/jwt.js', raw: 3200, gzip: 1700 },
	{ name: '@oxarium/sdk/webhooks', entry: 'dist/webhooks.js', raw: 4200, gzip: 2100 },
	{ name: '@oxarium/sdk/sandboxes', entry: 'dist/sandboxes.js', raw: 7000, gzip: 3100 },
	{ name: '@oxarium/sdk (everything)', entry: 'dist/index.js', raw: 28500, gzip: 11000 },
	// Tree shaking: importing one name must not bring the rest of the server SDK along.
	{ name: 'import { isOxariumError }', code: "import { isOxariumError } from './dist/index.js'; console.log(isOxariumError)", raw: 600, gzip: 400 }
];

let failed = false;
const rows = [];
for (const budget of budgets) {
	let bytes;
	if (budget.file) {
		bytes = readFileSync(budget.file);
	} else {
		const result = await build({
			...(budget.entry
				? { entryPoints: [budget.entry] }
				: { stdin: { contents: budget.code, resolveDir: process.cwd(), loader: 'js' } }),
			bundle: true,
			minify: true,
			format: 'esm',
			platform: 'neutral',
			write: false,
			legalComments: 'none'
		});
		bytes = Buffer.from(result.outputFiles[0].contents);
	}
	const raw = bytes.length;
	const gzip = gzipSync(bytes, { level: 9 }).length;
	const ok = raw <= budget.raw && gzip <= budget.gzip;
	failed ||= !ok;
	rows.push(
		`${ok ? 'ok  ' : 'OVER'}  ${budget.name.padEnd(30)} ${String(raw).padStart(6)} B raw (max ${Math.round(budget.raw)})  ${String(gzip).padStart(5)} B gzip (max ${Math.round(budget.gzip)})`
	);
}
console.log(rows.join('\n'));
if (failed) {
	console.error('\nsize budget exceeded');
	process.exit(1);
}
