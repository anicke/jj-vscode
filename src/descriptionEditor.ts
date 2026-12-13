/*---------------------------------------------------------------------------------------------
 *  Edit a change's description in a normal editor tab, like `jj describe` opening $EDITOR:
 *  save to apply (as often as you like), close to finish. Lines starting with "JJ:" are
 *  dropped, as in jj's own description template.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Disposable, l10n, LogOutputChannel, TextDocument, Uri, window, workspace } from 'vscode';
import { JjCommit, ref } from './jj';
import { Repository } from './repository';
import { shortId } from './format';
import { dispose } from './util';

interface Session {
	repository: Repository;
	/** Change id (or commit id if divergent): stays valid while the change is rewritten. */
	target: string;
	label: string;
	lastApplied: string;
}

export function parseDescription(text: string): string {
	const lines = text.replace(/\r\n/g, '\n').split('\n').filter(l => !l.startsWith('JJ:'));
	const body = lines.join('\n').trim();
	return body ? `${body}\n` : '';
}

export class DescriptionEditor implements Disposable {

	private sessions = new Map<string, Session>();
	private readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-describe-'));
	private disposables: Disposable[] = [];

	constructor(private readonly logger: LogOutputChannel) {
		this.disposables.push(
			workspace.onDidSaveTextDocument(doc => this.onSave(doc)),
			workspace.onDidCloseTextDocument(doc => this.onClose(doc)),
		);
	}

	async open(repository: Repository, commit: JjCommit): Promise<void> {
		const label = shortId(commit.changeId);
		const file = path.join(this.dir, `${label}.jjdescription`);
		const existing = this.sessions.get(file);
		if (!existing) {
			fs.writeFileSync(file, [
				commit.description.replace(/\n$/, ''),
				'',
				`JJ: Description of change ${label}. Save to apply; close the tab when done.`,
				'JJ: Lines starting with "JJ:" are ignored.',
				'',
			].join('\n'));
			this.sessions.set(file, { repository, target: ref(commit), label, lastApplied: commit.description });
		}
		const doc = await workspace.openTextDocument(Uri.file(file));
		await window.showTextDocument(doc, { preview: false });
	}

	private async onSave(doc: TextDocument): Promise<void> {
		const session = this.sessions.get(doc.uri.fsPath);
		if (!session) {
			return;
		}
		const description = parseDescription(doc.getText());
		if (description === session.lastApplied) {
			return;
		}
		try {
			await session.repository.jj.describe(session.target, description);
			session.lastApplied = description;
			await session.repository.refresh();
			window.setStatusBarMessage(l10n.t('$(check) Described {0}', session.label), 4000);
		} catch (err) {
			this.logger.error(`describe ${session.target} failed: ${err}`);
			void window.showErrorMessage(l10n.t('jj: could not describe {0}: {1}', session.label, String((err as Error).message ?? err)));
		}
	}

	private onClose(doc: TextDocument): void {
		if (this.sessions.delete(doc.uri.fsPath)) {
			fs.rmSync(doc.uri.fsPath, { force: true });
		}
	}

	dispose(): void {
		this.disposables = dispose(this.disposables);
		fs.rmSync(this.dir, { recursive: true, force: true });
	}
}
