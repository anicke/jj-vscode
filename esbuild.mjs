import * as esbuild from 'esbuild';
import { readdirSync } from 'node:fs';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');
const test = process.argv.includes('--test');

/** @type {esbuild.BuildOptions} */
const options = test
	? {
		// Backend tests run in plain Node (no VS Code), so only vscode-free modules are bundled.
		entryPoints: readdirSync('src/test').filter(f => f.endsWith('.test.ts')).map(f => `src/test/${f}`),
		outdir: 'dist-test',
		bundle: true,
		platform: 'node',
		format: 'cjs',
		target: 'node20',
		sourcemap: true,
	}
	: {
		entryPoints: ['src/main.ts'],
		outfile: 'dist/main.js',
		bundle: true,
		platform: 'node',
		format: 'cjs',
		target: 'node20',
		external: ['vscode'],
		sourcemap: !production,
		minify: production,
	};

if (watch) {
	const ctx = await esbuild.context(options);
	await ctx.watch();
	console.log('[esbuild] watching…');
} else {
	await esbuild.build(options);
}
