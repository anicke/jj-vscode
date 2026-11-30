/*---------------------------------------------------------------------------------------------
 *  Launches VS Code with the extension on a throwaway jj repo and runs suite.ts inside it.
 *  `npm run test:integration` (opens a VS Code window for a few seconds unless run under Xvfb).
 *
 *  Uses an installed VS Code if VSCODE_EXECUTABLE is set (or /usr/share/code/code exists),
 *  otherwise downloads one into .vscode-test/.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

function jj(cwd: string, ...args: string[]): void {
	execFileSync(process.env.JJ_PATH || 'jj', args, { cwd, stdio: 'ignore' });
}

async function main(): Promise<void> {
	const extensionDevelopmentPath = path.resolve(__dirname, '..');
	const extensionTestsPath = path.resolve(__dirname, 'integration-suite.js');

	// Fixture: a stack A ← B ← C, then @ with a modified file.
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-it-'));
	jj(repo, 'git', 'init');
	jj(repo, 'config', 'set', '--repo', 'user.name', 'Test');
	jj(repo, 'config', 'set', '--repo', 'user.email', 'test@example.com');
	for (const name of ['A', 'B', 'C']) {
		fs.writeFileSync(path.join(repo, `${name}.txt`), `${name}\n`);
		jj(repo, 'commit', '-m', name);
	}
	fs.writeFileSync(path.join(repo, 'A.txt'), 'A modified\n');

	const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-it-user-'));
	fs.mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
	fs.writeFileSync(path.join(userDataDir, 'User', 'settings.json'), JSON.stringify({
		'jj.confirmUndo': false,
		'jj.promptToDisableGitInColocatedRepos': false,
		'git.enabled': false,
		'security.workspace.trust.enabled': false,
		'workbench.startupEditor': 'none',
		// A downloaded VS Code has no setuid chrome-sandbox, so the short-lived Electron process the
		// `code` CLI starts would crash; the test instance itself runs with --no-sandbox too.
		'jj.mergeEditor.cliArgs': ['--no-sandbox'],
	}));

	// JJ_VSCODE_TEST_DOWNLOAD=1 forces a downloaded VS Code (what CI uses) even if one is installed.
	const installed = process.env.JJ_VSCODE_TEST_DOWNLOAD ? undefined
		: process.env.VSCODE_EXECUTABLE ?? (fs.existsSync('/usr/share/code/code') ? '/usr/share/code/code' : undefined);

	await runTests({
		vscodeExecutablePath: installed,
		extensionDevelopmentPath,
		extensionTestsPath,
		launchArgs: [repo, '--disable-extensions', '--user-data-dir', userDataDir, '--skip-welcome', '--skip-release-notes'],
		extensionTestsEnv: { JJ_VSCODE_TEST_REPO: repo, JJ_VSCODE_TEST_USER_DATA_DIR: userDataDir },
	});
}

main().catch(err => {
	console.error(err);
	process.exit(1);
});
