/*---------------------------------------------------------------------------------------------
 *  Working with parts of changes. The jj counterpart of git's "Stage Selected Ranges": move
 *  lines of @ into its parent, discard lines, and `jj split` a change by files or lines (what
 *  you select moves into a new change placed before the rest; jj keeps the change id on that
 *  new part, the rest gets a new id and keeps the description).
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import { l10n, QuickPickItem, Range, Selection, TextDocument, TextEditor, Uri, window, workspace, WorkspaceEdit } from 'vscode';
import { shortId } from './format';
import { baseRev, isParentsTree, JjCommit, ref } from './jj';
import { computeLineChanges, LineChange } from './lineDiff';
import { Model } from './model';
import { Repository } from './repository';
import { applyLineChanges, getModifiedRange, intersectDiffWithRange, toLineRanges } from './staging';
import { statusLetter } from './status';
import { changeDiffTitle, changeTitle, openChanges, Ui } from './ui';
import { fromJjUri, isJjUri, toJjUri } from './uri';
import { relativePath } from './util';

export class PartialChanges {

	constructor(private readonly model: Model, private readonly ui: Ui) { }

	async moveSelectedToParent(uri?: Uri): Promise<void> {
		const editor = this.textEditorFor(uri);
		if (!editor) {
			return;
		}
		await this.moveLinesToParent(editor, (changes, doc) => selectedParts(changes, editor.selections, doc));
	}

	/** Quick diff peek "Move to Parent" button: VS Code passes its own line changes for the file. */
	async moveHunkToParent(uri: Uri, changes: LineChange[], index: number): Promise<void> {
		const editor = this.textEditorFor(uri);
		if (editor && changes?.[index]) {
			await this.moveLinesToParent(editor, ours => sameHunk(ours, changes[index]));
		}
	}

	async discardSelected(uri?: Uri): Promise<void> {
		const editor = this.textEditorFor(uri);
		if (!editor) {
			return;
		}
		await this.discardLines(editor, (changes, doc) => changes.filter(change => {
			const modified = getModifiedRange(doc, change);
			return editor.selections.some(selection => selection.intersection(modified));
		}));
	}

	async discardHunk(uri: Uri, changes: LineChange[], index: number): Promise<void> {
		const editor = this.textEditorFor(uri);
		if (editor && changes?.[index]) {
			await this.discardLines(editor, ours => sameHunk(ours, changes[index]));
		}
	}

	async splitFiles(repository: Repository, commit: JjCommit): Promise<void> {
		if (!this.splittable(commit)) {
			return;
		}
		const changes = await repository.jj.getChanges(commit.commitId);
		if (changes.length < 2) {
			window.showInformationMessage(changes.length === 0
				? l10n.t('{0} has no changes to split.', shortId(commit.changeId))
				: l10n.t('{0} changes a single file: select lines in its diff and use Split Selected Lines.', shortId(commit.changeId)));
			return;
		}
		type Pick = QuickPickItem & { paths: string[] };
		const picks = await window.showQuickPick<Pick>(changes.map(c => {
			const dir = path.dirname(c.path);
			return {
				label: `${statusLetter(c)}  ${path.basename(c.path)}`,
				description: dir === '.' ? undefined : dir,
				paths: c.source !== c.path ? [c.source, c.path] : [c.path],
			};
		}), { canPickMany: true, placeHolder: l10n.t('Files to move into a new change before {0}: {1}', shortId(commit.changeId), changeTitle(commit)) });
		if (!picks?.length) {
			return;
		}
		if (picks.length === changes.length) {
			window.showInformationMessage(l10n.t('Leave at least one file: the files you pick move into the new change, the rest stays.'));
			return;
		}
		const message = await this.splitDescription(picks.length === 1 ? path.basename(picks[0].paths.at(-1)!) : l10n.t('{0} files', picks.length));
		if (message === undefined) {
			return;
		}
		await this.ui.mutate(repository, l10n.t('Splitting…'),
			jj => jj.splitFiles(ref(commit), picks.flatMap(p => p.paths), message),
			l10n.t('Split {0} file(s) out of {1} into a new change.', picks.length, shortId(commit.changeId)));
	}

	/**
	 * Alt+J Shift+T: split the selected lines into a new change. In a file of @, or in the right
	 * side of any change's diff (graph double-click), so any mutable change can be split by lines.
	 */
	async splitSelectedLines(uri?: Uri): Promise<void> {
		const editor = this.textEditorFor(uri, true);
		if (!editor) {
			return;
		}
		if (editor.document.isDirty) {
			await editor.document.save(); // jj splits the file on disk
		}
		const target = await this.splitTarget(editor.document.uri);
		if (!target || !this.splittable(target.commit)) {
			return;
		}
		const { repository, commit, file } = target;
		const doc = editor.document;
		const original = await workspace.openTextDocument(toJjUri(file, baseRev(commit)));
		const selected = selectedParts(computeLineChanges(original.getText(), doc.getText()), editor.selections, doc);
		if (selected.length === 0) {
			window.showInformationMessage(l10n.t('The selection does not contain any changes.'));
			return;
		}
		const count = lineCount(selected);
		const message = await this.splitDescription(l10n.t('{0} line(s) of {1}', count, path.basename(file.fsPath)));
		if (message === undefined) {
			return;
		}
		const rel = relativePath(repository.root, file.fsPath);
		await this.ui.mutate(repository, l10n.t('Splitting…'),
			jj => jj.splitFileContent(ref(commit), rel, applyLineChanges(original, doc, selected), message),
			l10n.t('Split {0} line(s) of {1} out of {2} into a new change.', count, path.basename(rel), shortId(commit.changeId)));

		// A diff tab of a specific commit now shows the old version: show the rest instead (the
		// child of the new part). Tabs of @ and @- use symbolic revisions and follow by themselves.
		if (isJjUri(doc.uri) && !fromJjUri(doc.uri).rev.startsWith('@')) {
			const [rest] = await repository.jj.getCommits(`children(${ref(commit)})`);
			if (rest) {
				const stale = window.tabGroups.all.flatMap(g => g.tabs).filter(t => t.label === changeDiffTitle(commit));
				await window.tabGroups.close(stale);
				await openChanges(repository, changeDiffTitle(rest), await repository.jj.getChanges(rest.commitId), baseRev(rest), rest.commitId);
			}
		}
	}

	/** The change and file an editor shows: @ for a file on disk; the right side of a jj: diff. */
	private async splitTarget(uri: Uri): Promise<{ repository: Repository; commit: JjCommit; file: Uri } | undefined> {
		if (uri.scheme === 'file') {
			const repository = this.model.getRepository(uri);
			return repository?.workingCopy && { repository, commit: repository.workingCopy, file: uri };
		}
		const { path: fsPath, rev } = fromJjUri(uri);
		const repository = this.model.getRepository(fsPath);
		if (!repository) {
			return undefined;
		}
		if (isParentsTree(rev)) {
			window.showInformationMessage(l10n.t('Select lines on the right side of the diff: that is the change being split.'));
			return undefined;
		}
		const [commit] = await repository.jj.getCommits(rev);
		return commit && { repository, commit, file: Uri.file(fsPath) };
	}

	private splittable(commit: JjCommit): boolean {
		if (commit.immutable) {
			window.showWarningMessage(l10n.t('{0} is immutable and cannot be split.', shortId(commit.changeId)));
		}
		return !commit.immutable;
	}

	/** The new change's description; undefined if cancelled. Empty is allowed (no description). */
	private splitDescription(what: string): Thenable<string | undefined> {
		return window.showInputBox({
			prompt: l10n.t('Description for the new change with {0} (it goes before the rest)', what),
			placeHolder: l10n.t('(no description)'),
			ignoreFocusOut: true,
		});
	}

	/** The editor showing `uri` (default: the active one), if it shows a file on disk (or with `allowJj`, a jj: revision). */
	private textEditorFor(uri: Uri | undefined, allowJj = false): TextEditor | undefined {
		const editor = uri ? window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString()) : window.activeTextEditor;
		const docUri = editor?.document.uri;
		return docUri && (docUri.scheme === 'file' || (allowJj && isJjUri(docUri))) ? editor : undefined;
	}

	/** The file's content in @'s parent (the base of quick diff), plus the repository. */
	private async lineContext(editor: TextEditor) {
		const doc = editor.document;
		const repository = this.model.getRepository(doc.uri);
		if (!repository) {
			return undefined;
		}
		const parent = repository.parents.length === 1 ? repository.parents[0] : undefined;
		if (!parent) {
			window.showWarningMessage(l10n.t('The working-copy change has several parents; moving lines needs a single parent.'));
			return undefined;
		}
		const original = await workspace.openTextDocument(toJjUri(doc.uri, parent.commitId));
		return { doc, repository, parent, original, changes: computeLineChanges(original.getText(), doc.getText()) };
	}

	private async moveLinesToParent(editor: TextEditor, select: (changes: LineChange[], doc: typeof editor.document) => LineChange[]): Promise<void> {
		if (editor.document.isDirty) {
			// jj works on the file on disk; save first so @ and the editor agree.
			await editor.document.save();
		}
		const ctx = await this.lineContext(editor);
		if (!ctx) {
			return;
		}
		const { doc, repository, parent, original, changes } = ctx;
		if (parent.immutable) {
			window.showWarningMessage(l10n.t('The parent change {0} is immutable.', shortId(parent.changeId)));
			return;
		}
		const selected = select(changes, doc);
		if (selected.length === 0) {
			window.showInformationMessage(l10n.t('The selection does not contain any changes.'));
			return;
		}
		const content = applyLineChanges(original, doc, selected);
		const rel = relativePath(repository.root, doc.uri.fsPath);
		const lines = lineCount(selected);
		await this.ui.mutate(repository, l10n.t('Moving lines to parent…'),
			jj => jj.squashFileContent('@', '@-', rel, content),
			l10n.t('Moved {0} line(s) of {1} into {2}.', lines, path.basename(rel), shortId(parent.changeId)));
		editor.selections = [new Selection(selected[0].modifiedStartLineNumber, 0, selected[0].modifiedStartLineNumber, 0)];
	}

	/** Revert lines in the editor to the parent's version (an editor edit; undo with Ctrl+Z). */
	private async discardLines(editor: TextEditor, select: (changes: LineChange[], doc: typeof editor.document) => LineChange[]): Promise<void> {
		const ctx = await this.lineContext(editor);
		if (!ctx) {
			return;
		}
		const { doc, original, changes } = ctx;
		const discard = new Set(select(changes, doc));
		if (discard.size === 0) {
			window.showInformationMessage(l10n.t('The selection does not contain any changes.'));
			return;
		}
		const content = applyLineChanges(original, doc, changes.filter(c => !discard.has(c)));
		const visible = editor.visibleRanges[0];
		const edit = new WorkspaceEdit();
		edit.replace(doc.uri, new Range(0, 0, doc.lineCount, 0), content);
		await workspace.applyEdit(edit);
		await doc.save();
		if (visible) {
			editor.revealRange(visible);
		}
	}
}

/** The parts of `changes` inside the selected lines. */
function selectedParts(changes: LineChange[], selections: readonly Selection[], doc: TextDocument): LineChange[] {
	const lines = toLineRanges(selections, doc);
	return changes
		.map(change => lines.reduce<LineChange | null>((found, range) => found || intersectDiffWithRange(doc, change, range), null))
		.filter((c): c is LineChange => !!c);
}

/** Lines a set of changes covers on the modified side (a pure deletion counts as one). */
function lineCount(changes: LineChange[]): number {
	return changes.reduce((n, c) => n + Math.max(c.modifiedEndLineNumber - c.modifiedStartLineNumber + 1, 1), 0);
}

/** Our own line change for the hunk VS Code's gutter peek passed (same base, so same ranges). */
function sameHunk(ours: LineChange[], target: LineChange): LineChange[] {
	return ours.filter(c => c.modifiedStartLineNumber === target.modifiedStartLineNumber && c.modifiedEndLineNumber === target.modifiedEndLineNumber);
}
