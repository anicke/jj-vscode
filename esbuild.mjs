import * as esbuild from 'esbuild';
import { readdirSync } from 'node:fs';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');
const test = process.argv.includes('--test');
const integration = process.argv.includes('--integration');

const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node20', sourcemap: true };

/** @type {esbuild.BuildOptions[]} */
const integrationOptions = [
	// Launcher: plain Node, starts VS Code.
	{ ...common, entryPoints: ['src/test/integration/runTest.ts'], outfile: 'dist-test/runTest.js', external: ['@vscode/test-electron'] },
	// Suite: runs inside the extension host next to dist/main.js.
	{ ...common, entryPoints: ['src/test/integration/suite.ts'], outfile: 'dist-test/integration-suite.js', external: ['vscode'] },
];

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
		// askpass-main runs outside VS Code (spawned by git via askpass.sh), so it is its own bundle.
		entryPoints: { main: 'src/main.ts', 'askpass-main': 'src/askpass-main.ts' },
		outdir: 'dist',
		bundle: true,
		platform: 'node',
		format: 'cjs',
		target: 'node20',
		external: ['vscode'],
		sourcemap: !production,
		minify: production,
	};

/** The graph webview: browser bundle, CSS inlined as text. */
const webviewOptions = {
	entryPoints: ['src/webview/graph.ts'],
	outfile: 'dist/webview/graph.js',
	bundle: true,
	platform: 'browser',
	format: 'iife',
	target: 'es2022',
	loader: { '.css': 'text' },
	sourcemap: !production,
	minify: production,
};

if (test) {
	await esbuild.build(options);
} else if (integration) {
	await Promise.all([esbuild.build(options), esbuild.build(webviewOptions), ...integrationOptions.map(o => esbuild.build(o))]);
} else if (watch) {
	const contexts = await Promise.all([esbuild.context(options), esbuild.context(webviewOptions)]);
	await Promise.all(contexts.map(c => c.watch()));
	console.log('[esbuild] watching…');
} else {
	await Promise.all([esbuild.build(options), esbuild.build(webviewOptions)]);
}
