/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See THIRD_PARTY_LICENSE-vscode.txt in the project root.
 *
 *  Adapted from microsoft/vscode extensions/git/src/askpass-main.ts (env names changed).
 *  Run by askpass.sh / ssh-askpass.sh with VS Code's Electron as Node; posts the prompt
 *  to the extension over IPC and writes the answer to a temp file the script prints.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import { IPCClient } from './ipc/ipcClient';

function fatal(err: unknown): void {
	console.error('Missing or invalid credentials.');
	console.error(err);
	process.exit(1);
}

function main(argv: string[]): void {
	if (!process.env['JJ_VSCODE_ASKPASS_PIPE']) {
		return fatal('Missing pipe');
	}

	if (!process.env['JJ_VSCODE_ASKPASS_TYPE']) {
		return fatal('Missing type');
	}

	if (process.env['JJ_VSCODE_ASKPASS_TYPE'] !== 'https' && process.env['JJ_VSCODE_ASKPASS_TYPE'] !== 'ssh') {
		return fatal(`Invalid type: ${process.env['JJ_VSCODE_ASKPASS_TYPE']}`);
	}

	// Background (silent) fetches must never prompt: fail the credential request immediately.
	if (process.env['JJ_VSCODE_ASKPASS_SILENT']) {
		return fatal('Silent mode: not prompting');
	}

	const output = process.env['JJ_VSCODE_ASKPASS_PIPE'];
	const askpassType = process.env['JJ_VSCODE_ASKPASS_TYPE'] as 'https' | 'ssh';

	const ipcClient = new IPCClient('askpass');
	ipcClient.call({ askpassType, argv })
		.then(res => {
			fs.writeFileSync(output, res + '\n');
			setTimeout(() => process.exit(0), 0);
		}).catch(err => fatal(err));
}

main(process.argv);
