/*---------------------------------------------------------------------------------------------
 *  What every command needs around running jj: progress, confirmations, errors, and the
 *  mutate/undo pair (run a change, offer to undo exactly it). Shared by CommandCenter and
 *  the feature modules (gerritFlow.ts, partialChanges.ts).
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import { commands, l10n, LogOutputChannel, ProgressLocation, Uri, window, workspace } from 'vscode';
import { firstLine, shortId } from './format';
import { JjCommit, JjError, JjRepository } from './jj';
import { Repository } from './repository';
import { applyPlan, operationLabel } from './undoStack';
import { diffSides } from './uri';

export class Ui {

	constructor(private readonly logger: LogOutputChannel) { }

	/** Repository.run with progress, and an Undo button on `doneMessage` if one is given. */
	async mutate(repository: Repository, title: string, fn: (jj: JjRepository) => Promise<void>, doneMessage?: string | (() => string)): Promise<void> {
		await this.withProgress(title, () => repository.run(fn));

		const opId = repository.undoState.undoTarget?.first.id;
		if (doneMessage && opId) {
			const message = typeof doneMessage === 'function' ? doneMessage() : doneMessage;
			void window.showInformationMessage(message, l10n.t('Undo')).then(async choice => {
				if (choice) {
					await this.undoOrRedo(repository, 'undo', opId).catch(err => this.showError(err));
				}
			});
		}
	}

	/** `expectedTarget`: only undo if this operation is still what Undo would undo. */
	async undoOrRedo(repository: Repository, kind: 'undo' | 'redo', expectedTarget?: string): Promise<void> {
		// Refreshing snapshots first, so pending edits are captured and carried over (see undoStack.ts).
		await workspace.saveAll(false);
		await repository.refresh();

		const state = repository.undoState;
		if (expectedTarget && state.undoTarget?.first.id !== expectedTarget) {
			window.showWarningMessage(l10n.t('Other operations happened since. Use the jj Operations view to undo this one.'));
			return;
		}
		const [plan, subject] = kind === 'undo' ? [state.undoPlan, state.undoTarget] : [state.redoPlan, state.redoSubject];
		if (!plan || !subject) {
			window.showInformationMessage(kind === 'undo' ? l10n.t('Nothing to undo.') : l10n.t('Nothing to redo.'));
			return;
		}

		const label = operationLabel(subject.first);
		const action = kind === 'undo' ? l10n.t('Undo') : l10n.t('Redo');
		if (!await this.confirmUndo(kind === 'undo' ? l10n.t('Undo "{0}"?', label) : l10n.t('Redo "{0}"?', label), action)) {
			return;
		}

		let result = await this.withProgress(l10n.t('{0}…', action), () => repository.run(jj => applyPlan(jj, plan)));
		if (result === 'wouldDiscardEdits') {
			const proceed = await this.confirm(
				l10n.t('"{0}" changed the working copy, and there are edits made since then that cannot be carried over automatically yet.', label),
				l10n.t('{0} and Drop Edits', action),
				l10n.t('The dropped edits stay recoverable from the jj Operations view (Restore to the latest snapshot).'));
			if (!proceed) {
				return;
			}
			result = await this.withProgress(l10n.t('{0}…', action), () => repository.run(jj => applyPlan(jj, plan, true)));
		}

		window.setStatusBarMessage(kind === 'undo' ? l10n.t('$(discard) Undid: {0}', label) : l10n.t('$(redo) Redid: {0}', label), 5000);
	}

	withProgress<T>(title: string, fn: () => Promise<T>): Promise<T> {
		return Promise.resolve(window.withProgress({ location: ProgressLocation.SourceControl, title }, fn));
	}

	async confirm(message: string, action: string, detail?: string): Promise<boolean> {
		return await window.showWarningMessage(message, { modal: true, detail }, action) === action;
	}

	private async confirmUndo(message: string, action: string): Promise<boolean> {
		if (!workspace.getConfiguration('jj').get<boolean>('confirmUndo', true)) {
			return true;
		}
		return this.confirm(message, action, l10n.t('Pending edits have been snapshotted first and are kept.'));
	}

	showError(err: unknown): void {
		const message = err instanceof JjError ? err.message.replace(/^Error:\s*/, '') : String(err);
		this.logger.error(err instanceof JjError ? `${message}\n${err.stderr}` : message);
		void window.showErrorMessage(l10n.t('jj: {0}', message), l10n.t('Show Output')).then(choice => choice && this.logger.show());
	}
}

/**
 * Open VS Code's multi-file diff editor. `after` undefined = the files on disk (editable, so
 * the line commands work on them).
 */
export async function openChanges(repository: Repository, title: string, changes: { path: string; source: string; status: string }[], before: string, after: string | undefined): Promise<void> {
	if (changes.length === 0) {
		window.showInformationMessage(l10n.t('No changes in {0}.', title));
		return;
	}
	const resources: [Uri, Uri | undefined, Uri | undefined][] = changes.map(c => {
		const { left, right } = diffSides(repository.root, c, before, after);
		return [Uri.file(path.join(repository.root, c.path)), left, right];
	});
	await commands.executeCommand('vscode.changes', title, resources);
}

/** Title of a change's whole-diff tab (graph double-click). */
export function changeDiffTitle(commit: JjCommit): string {
	return `${shortId(commit.changeId)}: ${changeTitle(commit)}`;
}

/** A change's first description line, or a placeholder. */
export function changeTitle(commit: JjCommit): string {
	return firstLine(commit.description) || l10n.t('(no description set)');
}

export function describeCommit(commit: JjCommit): string {
	return `${shortId(commit.changeId)} "${changeTitle(commit)}"`;
}
