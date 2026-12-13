/*---------------------------------------------------------------------------------------------
 *  Explorer / editor tab decorations (M, A, D, R, C, !) for files changed in @.
 *
 *  Same approach as GitDecorationProvider in microsoft/vscode
 *  extensions/git/src/decorationProvider.ts: keep the last set of decorated paths per
 *  repository and fire change events only for the union of old and new.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, Event, EventEmitter, FileDecoration, FileDecorationProvider, Uri, window } from 'vscode';
import { Model } from './model';
import { Repository } from './repository';
import { statusColor, statusTooltip } from './scmView';
import { statusLetter } from './status';
import { dispose } from './util';

export class JjDecorationProvider implements FileDecorationProvider, Disposable {

	private readonly _onDidChangeDecorations = new EventEmitter<Uri[]>();
	readonly onDidChangeFileDecorations: Event<Uri[]> = this._onDidChangeDecorations.event;

	private decorated = new Map<Repository, Set<string>>();
	private disposables: Disposable[] = [];

	constructor(private readonly model: Model) {
		this.disposables.push(
			window.registerFileDecorationProvider(this),
			model.onDidOpenRepository(r => this.update(r)),
			model.onDidChangeRepository(r => this.update(r)),
			model.onDidCloseRepository(r => {
				const old = this.decorated.get(r) ?? new Set();
				this.decorated.delete(r);
				this._onDidChangeDecorations.fire([...old].map(p => Uri.file(p)));
			}),
		);
		// Status can change without a new operation being observed (e.g. config changes).
		for (const repository of model.repositories) {
			this.update(repository);
		}
	}

	private update(repository: Repository): void {
		const old = this.decorated.get(repository) ?? new Set<string>();
		const now = new Set(repository.changedFiles.keys());
		this.decorated.set(repository, now);
		const changed = new Set([...old, ...now]);
		if (changed.size > 0) {
			this._onDidChangeDecorations.fire([...changed].map(p => Uri.file(p)));
		}
	}

	provideFileDecoration(uri: Uri): FileDecoration | undefined {
		if (uri.scheme !== 'file') {
			return undefined;
		}
		const change = this.model.getRepository(uri)?.changedFiles.get(uri.fsPath);
		if (!change) {
			return undefined;
		}
		return {
			badge: statusLetter(change),
			tooltip: statusTooltip(change),
			color: statusColor(change),
			propagate: change.status !== 'removed',
		};
	}

	dispose(): void {
		this.disposables = dispose(this.disposables);
	}
}
