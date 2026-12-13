/*---------------------------------------------------------------------------------------------
 *  A repository in the Source Control view: resource groups (Conflicts, Working Copy,
 *  Parent), the description input box, quick diff and the status bar items. Draws the
 *  Repository's state whenever it changes; holds no state of its own beyond the input box.
 *
 *  Role-equivalent of the SourceControl half of microsoft/vscode
 *  extensions/git/src/repository.ts.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import {
	Command, Disposable, l10n, scm, SourceControl, SourceControlResourceDecorations, SourceControlResourceGroup,
	SourceControlResourceState, ThemeColor, Uri, workspace,
} from 'vscode';
import { firstLine, shortId } from './format';
import { JjFileChange, JjFileStatus, SYNC_COUNT_CAP } from './jj';
import { Repository } from './repository';
import { isBackgroundOperation, operationLabel } from './undoStack';
import { baseRev, diffSides, DiffSides, toJjUri } from './uri';
import { dispose, isDescendant } from './util';

export type ResourceGroupId = 'conflicts' | 'workingCopy' | 'parent';

const STATUS_COLOR: Record<JjFileStatus, string> = {
	modified: 'jjDecoration.modifiedResourceForeground',
	added: 'jjDecoration.addedResourceForeground',
	removed: 'jjDecoration.deletedResourceForeground',
	renamed: 'jjDecoration.renamedResourceForeground',
	copied: 'jjDecoration.renamedResourceForeground',
};

/** A changed file's colour, in the Source Control view and the Explorer alike. */
export function statusColor(change: JjFileChange): ThemeColor {
	return new ThemeColor(change.conflict ? 'jjDecoration.conflictingResourceForeground' : STATUS_COLOR[change.status]);
}

export function statusTooltip(change: JjFileChange): string {
	return change.conflict ? l10n.t('Conflicted') : change.status[0].toUpperCase() + change.status.slice(1);
}

export class Resource implements SourceControlResourceState {

	constructor(
		readonly repository: Repository,
		readonly group: ResourceGroupId,
		readonly change: JjFileChange,
		/** Commit whose version of the file is the "after" side. `undefined` = the file on disk. */
		readonly commitId: string | undefined,
		/** The "before" side: a commit id, or `parents:<id>` for a merge (see uri.ts). */
		readonly baseRev: string | undefined,
	) { }

	get resourceUri(): Uri {
		return Uri.file(path.join(this.repository.root, this.change.path));
	}

	get command(): Command {
		return this.change.conflict
			? { command: 'jj.resolve', title: l10n.t('Resolve in Merge Editor'), arguments: [this] }
			: { command: 'jj.openChange', title: l10n.t('Open Changes'), arguments: [this] };
	}

	get decorations(): SourceControlResourceDecorations {
		return {
			strikeThrough: this.change.status === 'removed',
			tooltip: statusTooltip(this.change),
		};
	}

	/** Left and right side of a diff for this resource. */
	get diffUris(): DiffSides {
		return diffSides(this.repository.root, this.change, this.baseRev, this.commitId);
	}
}

export class ScmView implements Disposable {

	readonly sourceControl: SourceControl;
	readonly conflictsGroup: SourceControlResourceGroup;
	readonly workingCopyGroup: SourceControlResourceGroup;
	readonly parentGroup: SourceControlResourceGroup;

	/** The description last put into the input box (see renderInputBox). */
	private lastDescription: string | undefined;
	private disposables: Disposable[] = [];

	constructor(readonly repository: Repository) {
		this.sourceControl = scm.createSourceControl('jj', 'jj', Uri.file(repository.root));
		this.sourceControl.quickDiffProvider = {
			provideOriginalResource: uri => {
				if (uri.scheme !== 'file' || !isDescendant(repository.root, uri.fsPath) || !repository.workingCopy) {
					return undefined;
				}
				return toJjUri(uri, '@-', { replaceFileExtension: true });
			},
		};
		this.conflictsGroup = this.sourceControl.createResourceGroup('conflicts', l10n.t('Conflicts'));
		this.workingCopyGroup = this.sourceControl.createResourceGroup('workingCopy', l10n.t('Working Copy'));
		this.parentGroup = this.sourceControl.createResourceGroup('parent', l10n.t('Parent'));
		// Working Copy stays visible in an empty change: it anchors Parent and shows which change @ is.
		for (const group of [this.conflictsGroup, this.parentGroup]) {
			group.hideWhenEmpty = true;
		}
		this.disposables.push(
			this.sourceControl, this.conflictsGroup, this.workingCopyGroup, this.parentGroup,
			// jj.* settings force a refresh, so onDidChange covers them too.
			repository.onDidChange(() => this.render()),
			repository.onDidChangeSync(() => this.renderStatusBar()),
		);
		this.render();
	}

	/** Whether `arg` (a command argument) is this view's SourceControl or one of its groups. */
	owns(arg: unknown): boolean {
		return arg === this.sourceControl || [this.conflictsGroup, this.workingCopyGroup, this.parentGroup].includes(arg as never);
	}

	private render(): void {
		this.renderAcceptInput();
		const { repository } = this;
		const workingCopy = repository.workingCopy;
		if (!workingCopy) {
			return;
		}
		// The Parent group: @'s single mutable parent, unless turned off.
		const showParent = workspace.getConfiguration('jj', Uri.file(repository.root)).get<boolean>('showParentChanges', true);
		const parent = showParent && repository.parents.length === 1 && !repository.parents[0].immutable ? repository.parents[0] : undefined;

		const base = baseRev(workingCopy);
		const wcResources = repository.changes.map(c => new Resource(repository, c.conflict ? 'conflicts' : 'workingCopy', c, undefined, base));
		this.conflictsGroup.resourceStates = wcResources.filter(r => r.group === 'conflicts');
		this.workingCopyGroup.resourceStates = wcResources.filter(r => r.group === 'workingCopy');
		this.parentGroup.resourceStates = parent
			? repository.parentChanges.map(c => new Resource(repository, 'parent', c, parent.commitId, baseRev(parent)))
			: [];
		// 'empty' hides the header's diff / squash all / restore all, which would have nothing to act on.
		this.workingCopyGroup.contextValue = repository.changes.length === 0 ? 'empty' : undefined;
		// Plain text only (no bold): name · jj's shortest unique change id prefix · description.
		this.workingCopyGroup.label = [l10n.t('Working Copy'), workingCopy.changeIdPrefix].join(' · ') + (workingCopy.conflict ? ' ⚠' : '');
		this.parentGroup.label = parent
			? [l10n.t('Parent'), parent.changeIdPrefix, firstLine(parent.description)].filter(Boolean).join(' · ')
			: l10n.t('Parent');
		this.sourceControl.count = repository.changes.length;

		this.renderInputBox(workingCopy.description);
		this.renderStatusBar();
	}

	/** Ctrl+Enter in the input box: `jj describe` (default) or `jj commit` (describe + new). */
	private renderAcceptInput(): void {
		const commit = workspace.getConfiguration('jj', Uri.file(this.repository.root)).get<string>('inputBox.acceptAction', 'describe') === 'commit';
		this.sourceControl.acceptInputCommand = commit
			? { command: 'jj.commit', title: l10n.t('Commit'), arguments: [this.sourceControl] }
			: { command: 'jj.describe', title: l10n.t('Describe'), arguments: [this.sourceControl] };
		this.sourceControl.inputBox.placeholder = commit
			? l10n.t('Description (Ctrl+Enter to commit: describe @ and start a new change)')
			: l10n.t('Description of the working-copy change (Ctrl+Enter to describe)');
	}

	/**
	 * Show @'s description in the input box. Only overwrite the box if the user hasn't typed
	 * something different from the last description we put there.
	 */
	private renderInputBox(rawDescription: string): void {
		const description = rawDescription.replace(/\n$/, '');
		const inputBox = this.sourceControl.inputBox;
		if (this.lastDescription === undefined || inputBox.value === this.lastDescription) {
			inputBox.value = description;
		}
		this.lastDescription = description;
	}

	private renderStatusBar(): void {
		const { repository } = this;
		const workingCopy = repository.workingCopy;
		if (!workingCopy) {
			return;
		}
		const lastUserOp = repository.operations.find(op => !isBackgroundOperation(op));
		const undo = repository.undoState.undoTarget;
		this.sourceControl.statusBarCommands = [
			{
				command: 'jj.describeInEditor',
				title: `$(git-commit) ${shortId(workingCopy.changeId)}`,
				tooltip: `@ ${workingCopy.changeId}\n${workingCopy.description || l10n.t('(no description set)')}`,
				arguments: [this.sourceControl],
			},
			...(lastUserOp ? [{
				command: 'jj.operations.focus',
				title: `$(history) ${truncate(operationLabel(lastUserOp), 40)}`,
				tooltip: undo ? l10n.t('Last operation: {0}\nUndo would revert: {1}', operationLabel(lastUserOp), operationLabel(undo.first)) : operationLabel(lastUserOp),
			}] : []),
			...[this.syncCommand()].filter((c): c is Command => !!c),
		];
	}

	private syncCommand(): Command | undefined {
		const { repository } = this;
		const { trunk, behind, ahead } = repository.sync;
		const fetcher = repository.autoFetcher;
		const fmt = (n: number) => n > SYNC_COUNT_CAP ? `${SYNC_COUNT_CAP}+` : String(n);
		const paused = fetcher.enabled ? fetcher.pausedReason : undefined;
		if (!trunk && !repository.fetching && !paused) {
			return undefined; // no remote trunk: nothing to sync against
		}
		const icon = repository.fetching ? '$(sync~spin)' : paused ? '$(sync-ignored)' : '$(sync)';
		const counts = trunk ? ` ${fmt(behind)}↓ ${fmt(ahead)}↑` : '';
		const lines = [
			trunk ? l10n.t('{0}: {1} new commit(s) on trunk that your work is not based on.', trunk, fmt(behind)) : undefined,
			trunk ? l10n.t('{0} change(s) of yours not on trunk yet.', fmt(ahead)) : undefined,
			fetcher.enabled
				? (paused ? l10n.t('Auto-fetch paused: {0}. A successful manual fetch resumes it.', paused) : l10n.t('Auto-fetch is on.'))
				: l10n.t('Auto-fetch is off (jj.autofetch).'),
			l10n.t('Click to fetch.'),
		].filter(Boolean);
		return { command: 'jj.git.fetch', title: `${icon}${counts}`, tooltip: lines.join('\n'), arguments: [this.sourceControl] };
	}

	dispose(): void {
		this.disposables = dispose(this.disposables);
	}
}

function truncate(text: string, max: number): string {
	return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
