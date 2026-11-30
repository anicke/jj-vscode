/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See THIRD_PARTY_LICENSE-vscode.txt in the project root.
 *
 *  Adapted from microsoft/vscode extensions/git/src/askpass.ts and askpass.sh /
 *  ssh-askpass.sh (4bff655fd34eef3155dacc0a0a91a07d77b3b738). The prompt handlers are
 *  upstream's; the git-extension credential-provider API and terminal integration are gone,
 *  env names are jj-vscode's own, and the shell scripts are written at activation.
 *
 *  Flow: jj → git/ssh → $GIT_ASKPASS or $SSH_ASKPASS (askpass.sh) → askpass-main.js (on
 *  VS Code's Electron as Node) → IPC socket → Askpass.handle → input box → back the same way.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { window, InputBoxOptions, Disposable, workspace, QuickPickOptions, l10n, LogOutputChannel } from 'vscode';
import { createIPCServer, IIPCHandler, IPCServer } from './ipc/ipcServer';
import { extractFilePathFromArgs } from './util';

const SCRIPT = (type: 'https' | 'ssh') => `#!/bin/sh
JJ_VSCODE_ASKPASS_PIPE=\`mktemp\`
ELECTRON_RUN_AS_NODE="1" JJ_VSCODE_ASKPASS_PIPE="$JJ_VSCODE_ASKPASS_PIPE" JJ_VSCODE_ASKPASS_TYPE="${type}" "$JJ_VSCODE_ASKPASS_NODE" "$JJ_VSCODE_ASKPASS_MAIN" $*
cat $JJ_VSCODE_ASKPASS_PIPE
rm $JJ_VSCODE_ASKPASS_PIPE
`;

export class Askpass implements IIPCHandler, Disposable {

	private disposables: Disposable[] = [];

	private constructor(
		private readonly ipc: IPCServer,
		private readonly scripts: { askpass: string; sshAskpass: string },
		private readonly askpassMain: string,
		private readonly logger: LogOutputChannel,
	) {
		this.disposables.push(ipc, ipc.registerHandler('askpass', this));
	}

	/**
	 * @param storageDir where to write the two shell scripts
	 * @param askpassMain the bundled askpass-main.js
	 */
	static async create(storageDir: string, askpassMain: string, logger: LogOutputChannel): Promise<Askpass | undefined> {
		try {
			fs.mkdirSync(storageDir, { recursive: true });
			const askpass = path.join(storageDir, 'askpass.sh');
			const sshAskpass = path.join(storageDir, 'ssh-askpass.sh');
			fs.writeFileSync(askpass, SCRIPT('https'), { mode: 0o755 });
			fs.writeFileSync(sshAskpass, SCRIPT('ssh'), { mode: 0o755 });
			fs.chmodSync(askpass, 0o755);
			fs.chmodSync(sshAskpass, 0o755);
			const ipc = await createIPCServer();
			return new Askpass(ipc, { askpass, sshAskpass }, askpassMain, logger);
		} catch (err) {
			logger.warn(`Integrated askpass unavailable: ${err}`);
			return undefined;
		}
	}

	async handle(payload: { askpassType: 'https' | 'ssh'; argv: string[] }): Promise<string> {
		this.logger.trace(`[Askpass][handle] ${JSON.stringify(payload)}`);
		return payload.askpassType === 'https'
			? await this.handleAskpass(payload.argv)
			: await this.handleSSHAskpass(payload.argv);
	}

	async handleAskpass(argv: string[]): Promise<string> {
		// HTTPS (username | password)
		// Username for 'https://github.com':
		// Password for 'https://github.com':
		const request = argv[2];
		const host = argv[4].replace(/^["']+|["':]+$/g, '');

		this.logger.trace(`[Askpass][handleAskpass] request: ${request}, host: ${host}`);

		const password = /password/i.test(request);
		const options: InputBoxOptions = {
			password,
			placeHolder: request,
			prompt: `jj (git): ${host}`,
			ignoreFocusOut: true
		};

		return await window.showInputBox(options) || '';
	}

	async handleSSHAskpass(argv: string[]): Promise<string> {
		// SSH (passphrase | authenticity)
		const request = argv[3];

		// passphrase
		if (/passphrase/i.test(request)) {
			// Commit signing - Enter passphrase:
			// Commit signing - Enter passphrase for '/c/Users/<username>/.ssh/id_ed25519':
			// Git operation  - Enter passphrase for key '/c/Users/<username>/.ssh/id_ed25519':
			let file: string | undefined = undefined;
			if (argv[5] && !/key/i.test(argv[5])) {
				file = extractFilePathFromArgs(argv, 5);
			} else if (argv[6]) {
				file = extractFilePathFromArgs(argv, 6);
			}

			this.logger.trace(`[Askpass][handleSSHAskpass] request: ${request}, file: ${file}`);

			const options: InputBoxOptions = {
				password: true,
				placeHolder: l10n.t('Passphrase'),
				prompt: file ? `SSH Key: ${file}` : undefined,
				ignoreFocusOut: true
			};

			return await window.showInputBox(options) || '';
		}

		// authenticity
		const host = argv[6].replace(/^["']+|["':]+$/g, '');
		const fingerprint = argv[15];

		this.logger.trace(`[Askpass][handleSSHAskpass] request: ${request}, host: ${host}, fingerprint: ${fingerprint}`);

		const options: QuickPickOptions = {
			canPickMany: false,
			ignoreFocusOut: true,
			placeHolder: l10n.t('Are you sure you want to continue connecting?'),
			title: l10n.t('"{0}" has fingerprint "{1}"', host ?? '', fingerprint ?? '')
		};
		const items = [l10n.t('yes'), l10n.t('no')];
		return await window.showQuickPick(items, options) ?? '';
	}

	/**
	 * Environment for jj commands that may run git against a remote (fetch, push, clone).
	 * `silent` (background fetches): the scripts are still installed, but refuse at once, so
	 * neither git nor ssh can fall back to prompting on a terminal and hang.
	 */
	getEnv(silent = false): { [key: string]: string } {
		if (!silent && !workspace.getConfiguration('jj').get<boolean>('useIntegratedAskPass', true)) {
			return {};
		}
		return {
			...(silent ? { JJ_VSCODE_ASKPASS_SILENT: '1' } : {}),
			...this.ipc.getEnv(),
			GIT_ASKPASS: this.scripts.askpass,
			SSH_ASKPASS: this.scripts.sshAskpass,
			SSH_ASKPASS_REQUIRE: 'force',
			JJ_VSCODE_ASKPASS_NODE: process.execPath,
			JJ_VSCODE_ASKPASS_MAIN: this.askpassMain,
		};
	}

	dispose(): void {
		this.disposables.forEach(d => d.dispose());
	}
}
