/*---------------------------------------------------------------------------------------------
 *  Running VS Code's own `code` CLI from a child process (used by jj resolve to open the
 *  merge editor in this window).
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { env, Uri } from 'vscode';

/**
 * How to open the merge editor in *this* VS Code from a child process. In a remote extension
 * host, VSCODE_IPC_HOOK_CLI routes the CLI to this window. Locally it is not set, and the CLI
 * finds the running instance by user data dir, so pass ours explicitly (it differs from the
 * default for portable installs, `--user-data-dir`, and tests).
 */
export function mergeCli(userDataDir: string | undefined, extraArgs: string[] = []): { program: string; args: string[] } {
	const target = !process.env.VSCODE_IPC_HOOK_CLI && userDataDir ? ['--user-data-dir', userDataDir] : [];
	return { program: findCodeCli(), args: [...extraArgs, '--wait', '--reuse-window', ...target, '--merge'] };
}

/** `<userDataDir>/User/[profiles/<id>/]globalStorage/<ext>` → `<userDataDir>`. */
export function userDataDirFrom(globalStorage: Uri): string | undefined {
	// Recent VS Code versions use `vscode-userdata:` with the file-system path as the URI path.
	if (globalStorage.scheme !== 'file' && globalStorage.scheme !== 'vscode-userdata') {
		return undefined;
	}
	for (let dir = globalStorage.with({ scheme: 'file' }).fsPath; dir !== path.dirname(dir); dir = path.dirname(dir)) {
		if (path.basename(dir) === 'User') {
			return path.dirname(dir);
		}
	}
	return undefined;
}

/**
 * The `code` CLI of the running VS Code: `<appRoot>/bin/<name>` on macOS,
 * `<appRoot>/../../bin/<name>` on Linux/Windows. Falls back to `code` on PATH.
 */
function findCodeCli(): string {
	const names = process.platform === 'win32'
		? ['code.cmd', 'code-insiders.cmd', 'codium.cmd']
		: ['code', 'code-insiders', 'codium', 'code-oss'];
	for (const dir of [path.join(env.appRoot, 'bin'), path.join(env.appRoot, '..', '..', 'bin')]) {
		for (const name of names) {
			const candidate = path.join(dir, name);
			if (fs.existsSync(candidate)) {
				return candidate;
			}
		}
	}
	return 'code';
}
