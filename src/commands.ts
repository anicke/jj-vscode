/*---------------------------------------------------------------------------------------------
 *  Command center.
 *
 *  The `@command` decorator + registration loop follow microsoft/vscode
 *  extensions/git/src/commands.ts (CommandCenter); the commands themselves are jj-specific.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import { commands, Disposable, env, Memento, QuickPickItem, QuickPickItemKind, Range, Selection, TextDocument, TextEditor, WorkspaceEdit, LogOutputChannel, SourceControl, Uri, window, workspace, l10n, ProgressLocation } from 'vscode';
import { BookmarkBackwardsError, GERRIT_COMMIT_TRAILERS, GerritUploadOptions, JjCommit, JjError, PushTarget, RebaseMode, RebasePlacement, rebaseArgs, ref } from './jj';
import { ChangeFileNode, ChangeNode, ChangesView } from './changesView';
import { DescriptionEditor } from './descriptionEditor';
import { GraphView } from './graphView';
import type { RebaseOp } from './graph/layout';
import { Model, setGitEnabled } from './model';
import { OperationNode } from './operationsView';
import { Repository, Resource } from './repository';
import { applyPlan, operationLabel } from './undoStack';
import { computeLineChanges, LineChange } from './lineDiff';
import { applyLineChanges, getModifiedRange, intersectDiffWithRange, toLineRanges } from './staging';
import { baseRev, diffSides, fromJjUri, isJjUri, PARENTS_PREFIX, toJjUri } from './uri';
import { mergeCli } from './codeCli';
import { firstLine, relativePath, shortId } from './util';
import { statusLetter } from './status';

interface CommandOptions {
	/** Resolve the repository from the arguments (SourceControl, Resource, or a quick pick). */
	repository?: boolean;
}

interface ScmCommand {
	commandId: string;
	key: string;
	method: Function;
	options: CommandOptions;
}

const Commands: ScmCommand[] = [];

function command(commandId: string, options: CommandOptions = {}): MethodDecorator {
	return (_target: any, key: string | symbol, descriptor: PropertyDescriptor): void => {
		if (typeof descriptor.value !== 'function') {
			throw new Error('not supported');
		}
		Commands.push({ commandId, key: String(key), method: descriptor.value, options });
	};
}

export class CommandCenter implements Disposable {

	private disposables: Disposable[];

	constructor(
		private readonly model: Model,
		private readonly changesView: ChangesView,
		private readonly logger: LogOutputChannel,
		/** This VS Code's user data dir, so the `code` CLI talks to this instance (see mergeCli). */
		private readonly userDataDir: string | undefined,
		private readonly descriptionEditor: DescriptionEditor,
		private readonly graphView: GraphView,
		private readonly workspaceState: Memento,
	) {
		this.disposables = Commands.map(({ commandId, method, options }) =>
			commands.registerCommand(commandId, async (...args: any[]) => {
				// Context menus in the graph webview pass their `data-vscode-context` object.
				args = args.map(a => this.graphView.nodeFromContext(a) ?? a);
				try {
					if (options.repository) {
						const repository = await this.resolveRepository(args[0]);
						if (!repository) {
							return;
						}
						return await method.apply(this, [repository, ...args]);
					}
					return await method.apply(this, args);
				} catch (err) {
					this.showError(err);
				}
			}));
	}

	// --- Working copy ---------------------------------------------------------------------

	@command('jj.refresh', { repository: true })
	async refresh(repository: Repository): Promise<void> {
		await repository.refresh(true);
	}

	@command('jj.describe', { repository: true })
	async describe(repository: Repository): Promise<void> {
		const message = repository.sourceControl.inputBox.value;
		if (!message.trim() && !await this.confirm(l10n.t('Clear the description of the working-copy change?'), l10n.t('Clear Description'))) {
			return;
		}
		await this.mutate(repository, l10n.t('Describing…'), () => repository.jj.describe('@', message));
	}

	@command('jj.commit', { repository: true })
	async commit(repository: Repository): Promise<void> {
		let message = repository.sourceControl.inputBox.value;
		if (!message.trim()) {
			message = await window.showInputBox({ prompt: l10n.t('Description for the change being committed'), ignoreFocusOut: true }) ?? '';
			if (!message.trim()) {
				return;
			}
		}
		await this.mutate(repository, l10n.t('Committing…'), () => repository.jj.commit(message));
		// The new @ is empty and undescribed; start the input box fresh.
		repository.sourceControl.inputBox.value = '';
	}

	@command('jj.new', { repository: true })
	async new(repository: Repository): Promise<void> {
		await this.mutate(repository, l10n.t('Creating new change…'), () => repository.jj.new());
		repository.sourceControl.inputBox.value = '';
	}

	/** Describe @ in an editor tab (multi-line), like `jj describe` without -m. */
	@command('jj.describeInEditor', { repository: true })
	async describeInEditor(repository: Repository): Promise<void> {
		if (!repository.workingCopy) {
			await repository.refresh();
		}
		if (repository.workingCopy) {
			await this.descriptionEditor.open(repository, repository.workingCopy);
		}
	}

	/** `jj edit`: pick which change to make the working copy. */
	@command('jj.editPick', { repository: true })
	async editPick(repository: Repository): Promise<void> {
		type Pick = QuickPickItem & { commit: JjCommit };
		const picks: Pick[] = repository.log.filter(c => !c.immutable && !c.currentWorkingCopy).map(c => ({
			label: changeTitle(c),
			description: [shortId(c.changeId), ...c.bookmarkLabels].join('  '),
			commit: c,
		}));
		if (picks.length === 0) {
			window.showInformationMessage(l10n.t('No other mutable changes to edit.'));
			return;
		}
		const pick = await window.showQuickPick(picks, { placeHolder: l10n.t('jj edit: make this change the working copy'), matchOnDescription: true });
		if (pick) {
			await this.mutate(repository, l10n.t('Editing…'), () => repository.jj.edit(ref(pick.commit)));
		}
	}

	/** Push, or Upload to Gerrit in Gerrit mode (one keybinding for "send my work"). */
	@command('jj.pushOrUpload', { repository: true })
	async pushOrUpload(repository: Repository): Promise<void> {
		await (repository.gerritMode ? this.gerritUpload(repository) : this.gitPush(repository));
	}

	// --- Whole-change diffs (multi-file diff editor) -------------------------------------------
	// The "look" half of the squash workflow: `jj diff` for @, @- or any change in one tab.
	// @ and @- use symbolic jj: URIs (`@-`, `@--`), so open tabs follow squashes and rebases.

	/** Alt+J V: everything in @ against @- (`jj diff`). */
	@command('jj.diffWorkingCopy', { repository: true })
	async diffWorkingCopy(repository: Repository): Promise<void> {
		const wc = repository.workingCopy;
		if (!wc) {
			return;
		}
		const changes = await repository.jj.getChanges(wc.commitId);
		await this.openChanges(repository, l10n.t('@ {0}: working copy', shortId(wc.changeId)), changes, '@-', undefined);
	}

	/** Alt+J Shift+V: everything in @- against its parent (`jj diff -r @-`): the change you're building. */
	@command('jj.diffParent', { repository: true })
	async diffParent(repository: Repository): Promise<void> {
		const parent = repository.parents.length === 1 ? repository.parents[0] : undefined;
		if (!parent) {
			window.showInformationMessage(l10n.t('The working copy has several parents; open a parent from the graph instead.'));
			return;
		}
		const changes = await repository.jj.getChanges(parent.commitId);
		await this.openChanges(repository, l10n.t('@- {0}: {1}', shortId(parent.changeId), changeTitle(parent)), changes, '@--', '@-');
	}

	/** Graph / list: all files of any change (`jj diff -r X`). */
	@command('jj.change.showDiff')
	async showChangeDiff(node: ChangeNode): Promise<void> {
		const { repository, commit } = node;
		if (commit.currentWorkingCopy) {
			return this.diffWorkingCopy(repository);
		}
		const changes = await repository.jj.getChanges(commit.commitId);
		await this.openChanges(repository, changeDiffTitle(commit), changes, baseRev(commit), commit.commitId);
	}

	/**
	 * Open VS Code's multi-file diff editor. `after` undefined = the files on disk (editable, so
	 * the line commands work on them).
	 */
	private async openChanges(repository: Repository, title: string, changes: { path: string; source: string; status: string }[], before: string, after: string | undefined): Promise<void> {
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

	// --- Resources --------------------------------------------------------------------------

	@command('jj.openChange')
	async openChange(resource: Resource): Promise<void> {
		if (!(resource instanceof Resource)) {
			return;
		}
		const where = resource.group === 'parent' ? `@- ${shortId(resource.repository.parents[0]?.changeId ?? '')}` : '@';
		await openDiff(resource.diffUris, `${path.basename(resource.change.path)} (${where})`);
	}

	@command('jj.openFile')
	async openFile(resource: Resource, selection?: Resource[]): Promise<void> {
		for (const r of selection ?? [resource]) {
			if (r.change.status !== 'removed') {
				await commands.executeCommand('vscode.open', r.resourceUri);
			}
		}
	}

	@command('jj.restore')
	async restore(resource: Resource, selection?: Resource[]): Promise<void> {
		const resources = selection ?? [resource];
		await this.restoreResources(resources[0].repository, resources[0].group === 'parent' ? '@-' : '@', resources);
	}

	@command('jj.restoreAll', { repository: true })
	async restoreAll(repository: Repository): Promise<void> {
		await this.restoreResources(repository, '@', repository.workingCopyGroup.resourceStates as Resource[]);
	}

	private async restoreResources(repository: Repository, revision: '@' | '@-', resources: Resource[]): Promise<void> {
		if (resources.length === 0) {
			return;
		}
		const what = resources.length === 1 ? path.basename(resources[0].change.path) : l10n.t('{0} files', resources.length);
		const where = revision === '@' ? l10n.t('the working copy') : l10n.t('the parent change');
		if (!await this.confirm(l10n.t('Discard changes to {0} in {1}?', what, where), l10n.t('Discard'), l10n.t('This can be undone with jj: Undo.'))) {
			return;
		}
		const commitId = revision === '@' ? repository.workingCopy!.commitId : repository.parents[0].commitId;
		await this.mutate(repository, l10n.t('Discarding…'), () => repository.jj.restore(commitId, paths(repository, resources)), l10n.t('Discarded changes to {0}.', what));
	}

	@command('jj.squash')
	async squash(resource: Resource, selection?: Resource[]): Promise<void> {
		const { repository, resources } = selected(resource, selection);
		await this.mutate(repository, l10n.t('Moving to parent…'), () => repository.jj.squash('@', '@-', paths(repository, resources)), l10n.t('Moved {0} file(s) into the parent change.', resources.length));
	}

	@command('jj.squashAll', { repository: true })
	async squashAll(repository: Repository): Promise<void> {
		await this.mutate(repository, l10n.t('Moving to parent…'), () => repository.jj.squash('@', '@-', undefined), l10n.t('Moved all changes into the parent change.'));
	}

	@command('jj.unsquash')
	async unsquash(resource: Resource, selection?: Resource[]): Promise<void> {
		const { repository, resources } = selected(resource, selection);
		await this.mutate(repository, l10n.t('Moving to working copy…'), () => repository.jj.squash('@-', '@', paths(repository, resources)), l10n.t('Moved {0} file(s) into the working copy.', resources.length));
	}

	// --- Undo / redo / operations -------------------------------------------------------------

	@command('jj.undo', { repository: true })
	async undo(repository: Repository): Promise<void> {
		await this.undoOrRedo(repository, 'undo');
	}

	@command('jj.redo', { repository: true })
	async redo(repository: Repository): Promise<void> {
		await this.undoOrRedo(repository, 'redo');
	}

	/** `expectedTarget`: only undo if this operation is still what Undo would undo. */
	private async undoOrRedo(repository: Repository, kind: 'undo' | 'redo', expectedTarget?: string): Promise<void> {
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

		let result = await this.withProgress(l10n.t('{0}…', action), () => applyPlan(repository.jj, plan));
		if (result === 'wouldDiscardEdits') {
			const proceed = await this.confirm(
				l10n.t('"{0}" changed the working copy, and there are edits made since then that cannot be carried over automatically yet.', label),
				l10n.t('{0} and Drop Edits', action),
				l10n.t('The dropped edits stay recoverable from the jj Operations view (Restore to the latest snapshot).'));
			if (!proceed) {
				return;
			}
			result = await this.withProgress(l10n.t('{0}…', action), () => applyPlan(repository.jj, plan, true));
		}

		await repository.refresh();
		window.setStatusBarMessage(kind === 'undo' ? l10n.t('$(discard) Undid: {0}', label) : l10n.t('$(redo) Redid: {0}', label), 5000);
	}

	@command('jj.op.revert')
	async revertOperation(node: OperationNode): Promise<void> {
		const { repository, operation } = node;
		if (!await this.confirm(l10n.t('Undo "{0}"?', operationLabel(operation)), l10n.t('Undo'),
			l10n.t('Applies the inverse of this one operation. Later operations are kept.'))) {
			return;
		}
		await this.mutate(repository, l10n.t('Undoing…'), () => repository.jj.revertOperation(operation.id));
	}

	@command('jj.op.restore')
	async restoreOperation(node: OperationNode): Promise<void> {
		const { repository, operation } = node;
		if (!await this.confirm(l10n.t('Restore the repository to how it was after "{0}"?', operationLabel(operation)), l10n.t('Restore'),
			l10n.t('Everything done after this operation is undone, including working-copy edits snapshotted since. The restore itself can be undone.'))) {
			return;
		}
		await this.mutate(repository, l10n.t('Restoring…'), () => repository.jj.restoreOperation(operation.id));
	}

	@command('jj.op.show')
	async showOperation(node: OperationNode): Promise<void> {
		const content = await node.repository.jj.showOperation(node.operation.id);
		const document = await workspace.openTextDocument({ content, language: 'diff' });
		await window.showTextDocument(document, { preview: true });
	}

	@command('jj.op.refresh')
	@command('jj.changes.refresh')
	async refreshAll(): Promise<void> {
		await Promise.all(this.model.repositories.map(r => r.refresh(true)));
	}

	@command('jj.graph.selectRepository')
	async selectGraphRepository(): Promise<void> {
		await this.graphView.pickRepository();
	}

	// --- Going to the jj views --------------------------------------------------------------

	/** The changes graph, or the list variant (`jj.changesView`). */
	@command('jj.focusChanges')
	async focusChanges(): Promise<void> {
		const list = workspace.getConfiguration('jj').get<string>('changesView') === 'list';
		await commands.executeCommand(list ? 'jj.changes.focus' : 'jj.graph.focus');
	}

	@command('jj.focusOperations')
	async focusOperations(): Promise<void> {
		await commands.executeCommand('jj.operations.focus');
	}

	// --- VS Code's Git extension (colocated repositories) -----------------------------------

	@command('jj.disableGit')
	async disableGit(): Promise<void> {
		await setGitEnabled(false);
	}

	@command('jj.enableGit')
	async enableGit(): Promise<void> {
		await setGitEnabled(true);
	}

	@command('jj.showOutput')
	showOutput(): void {
		this.logger.show();
	}

	// --- Changes view -------------------------------------------------------------------------

	@command('jj.change.openFile')
	async openChangeFile(node: ChangeFileNode): Promise<void> {
		await openDiff(node.diffUris, `${path.basename(node.change.path)} (${shortId(node.commit.changeId)})`);
	}

	@command('jj.change.copyId')
	async copyChangeId(node: ChangeNode): Promise<void> {
		await env.clipboard.writeText(node.commit.changeId);
		window.setStatusBarMessage(l10n.t('Copied {0}', node.commit.changeId), 3000);
	}

	@command('jj.change.edit')
	async editChange(node: ChangeNode): Promise<void> {
		await this.mutate(node.repository, l10n.t('Editing…'), () => node.repository.jj.edit(ref(node.commit)));
	}

	@command('jj.change.new')
	async newChange(node: ChangeNode): Promise<void> {
		// With several changes selected this creates a merge of all of them.
		const parents = this.selectionFor(node).map(n => ref(n.commit));
		await this.mutate(node.repository, l10n.t('Creating new change…'), () => node.repository.jj.new(parents));
	}

	/** Opens the full (multi-line) description in an editor tab; saving applies it. */
	@command('jj.change.describe')
	async describeChange(node: ChangeNode): Promise<void> {
		await this.descriptionEditor.open(node.repository, node.commit);
	}

	@command('jj.change.abandon')
	async abandonChange(node: ChangeNode): Promise<void> {
		const nodes = this.selectionFor(node).filter(n => !n.commit.immutable);
		if (nodes.length === 0) {
			return;
		}
		const what = nodes.length === 1 ? describeCommit(nodes[0].commit) : l10n.t('{0} changes', nodes.length);
		if (!await this.confirm(l10n.t('Abandon {0}?', what), l10n.t('Abandon'), l10n.t('Descendants are rebased onto the parent. This can be undone.'))) {
			return;
		}
		await this.mutate(node.repository, l10n.t('Abandoning…'), () => node.repository.jj.abandon(nodes.map(n => ref(n.commit))), l10n.t('Abandoned {0}.', what));
	}

	@command('jj.change.squash')
	async squashChangeIntoParent(node: ChangeNode): Promise<void> {
		const { commit, repository } = node;
		const parent = repository.log.find(c => c.commitId === commit.parents[0]) ?? (await repository.jj.getCommits(commit.parents[0]))[0];
		if (commit.parents.length !== 1 || !parent || parent.immutable) {
			window.showWarningMessage(l10n.t('{0} has no single mutable parent to squash into.', shortId(commit.changeId)));
			return;
		}
		// Combine descriptions the way jj's editor template would, but without an editor.
		const child = commit.description.trim();
		const dest = parent.description.trim();
		const message = !child ? undefined : !dest ? child : `${dest}\n\n${child}`;
		await this.mutate(repository, l10n.t('Squashing…'), () => repository.jj.squashChange(ref(commit), ref(parent), message),
			l10n.t('Squashed {0} into {1}.', shortId(commit.changeId), shortId(parent.changeId)));
	}

	@command('jj.change.moveUp')
	async moveChangeUp(node?: ChangeNode): Promise<void> {
		await this.moveInStack(node, 'up');
	}

	@command('jj.change.moveDown')
	async moveChangeDown(node?: ChangeNode): Promise<void> {
		await this.moveInStack(node, 'down');
	}

	/** Swap a change with its only child (up) or only parent (down) in a linear stack. */
	private async moveInStack(node: ChangeNode | undefined, direction: 'up' | 'down'): Promise<void> {
		node ??= this.changesView.selectedChanges[0];
		if (!node || node.commit.immutable) {
			return;
		}
		const { commit, repository } = node;
		if (direction === 'up') {
			const children = repository.log.filter(c => c.parents.includes(commit.commitId));
			if (children.length !== 1) {
				window.setStatusBarMessage(l10n.t('Can only move up a change with exactly one child.'), 4000);
				return;
			}
			await this.rebase(repository, [commit], 'revision', 'after', children[0]);
		} else {
			const parent = commit.parents.length === 1 ? repository.log.find(c => c.commitId === commit.parents[0]) : undefined;
			if (!parent || parent.immutable) {
				window.setStatusBarMessage(l10n.t('Can only move down onto a single mutable parent.'), 4000);
				return;
			}
			await this.rebase(repository, [commit], 'revision', 'before', parent);
		}
	}

	/** From the graph: the drop already says exactly which rebase, so no picker. */
	@command('jj.change.rebaseDirect')
	async rebaseDirect(repository: Repository, op: RebaseOp): Promise<void> {
		const commit = (id: string) => repository.log.find(c => c.commitId === id);
		const sources = op.sources.map(commit).filter((c): c is JjCommit => !!c);
		const target = commit(op.target);
		if (sources.length > 0 && target) {
			await this.rebase(repository, sources, op.mode, op.placement, target);
		}
	}

	/** Drag-and-drop target: show the rebase choices for dropping `sources` on `target`. */
	@command('jj.change.rebaseOnto')
	async rebaseOnto(sources: ChangeNode[], target: ChangeNode): Promise<void> {
		await this.pickAndRebase(target.repository, sources.map(s => s.commit), target.commit);
	}

	/** Context menu: pick a destination, then a rebase mode. */
	@command('jj.change.rebase')
	async rebaseChange(node: ChangeNode): Promise<void> {
		const sources = this.selectionFor(node).map(n => n.commit);
		const repository = node.repository;
		const sourceIds = new Set(sources.map(s => s.commitId));
		type Pick = QuickPickItem & { commit?: JjCommit; revset?: boolean };
		const picks: Pick[] = [
			{ label: l10n.t('$(symbol-misc) Enter a revset…'), revset: true },
			{ label: '', kind: QuickPickItemKind.Separator },
			...repository.log.filter(c => !sourceIds.has(c.commitId) && !c.root).map(c => ({
				label: `${c.currentWorkingCopy ? '@ ' : ''}${changeTitle(c)}`,
				description: [shortId(c.changeId), ...c.bookmarks].join('  '),
				commit: c,
			})),
		];
		const pick = await window.showQuickPick(picks, { placeHolder: l10n.t('Rebase {0} onto…', sources.map(s => shortId(s.changeId)).join(', ')), matchOnDescription: true });
		if (!pick) {
			return;
		}
		let target = pick.commit;
		if (pick.revset) {
			const revset = await window.showInputBox({ prompt: l10n.t('Destination revset (must resolve to one change)'), value: 'trunk()' });
			if (!revset) {
				return;
			}
			const resolved = await repository.jj.getCommits(revset);
			if (resolved.length !== 1) {
				window.showErrorMessage(l10n.t('"{0}" resolved to {1} changes; expected exactly one.', revset, resolved.length));
				return;
			}
			target = resolved[0];
		}
		await this.pickAndRebase(repository, sources, target!);
	}

	private async pickAndRebase(repository: Repository, sources: JjCommit[], target: JjCommit): Promise<void> {
		if (sources.some(s => s.commitId === target.commitId) || !this.rebasable(sources)) {
			return;
		}
		const s = sources.map(c => shortId(c.changeId)).join(', ');
		const t = shortId(target.changeId);
		const cmd = (mode: RebaseMode, placement: RebasePlacement) =>
			'jj ' + rebaseArgs(mode, sources.map(c => shortId(ref(c))), placement, [shortId(ref(target))]).join(' ');
		type Pick = QuickPickItem & { mode: RebaseMode; placement: RebasePlacement };
		const option = (label: string, mode: RebaseMode, placement: RebasePlacement): Pick =>
			({ label, detail: cmd(mode, placement), mode, placement });
		const picks: (Pick | QuickPickItem)[] = [
			{ label: l10n.t('Onto {0} (as its child)', t), kind: QuickPickItemKind.Separator },
			option(l10n.t('$(type-hierarchy-sub) Move {0} and descendants', s), 'source', 'onto'),
			option(l10n.t('$(git-commit) Move only {0}', s), 'revision', 'onto'),
			option(l10n.t('$(git-branch) Move the whole branch of {0}', s), 'branch', 'onto'),
			{ label: l10n.t('Into the stack at {0}', t), kind: QuickPickItemKind.Separator },
			option(l10n.t('$(arrow-up) Insert {0} after {1}', s, t), 'revision', 'after'),
			option(l10n.t('$(arrow-down) Insert {0} before {1}', s, t), 'revision', 'before'),
			option(l10n.t('$(arrow-up) Insert {0} and descendants after {1}', s, t), 'source', 'after'),
			option(l10n.t('$(arrow-down) Insert {0} and descendants before {1}', s, t), 'source', 'before'),
		];
		const pick = await window.showQuickPick(picks, { placeHolder: l10n.t('Rebase {0} → {1}', s, t) }) as Pick | undefined;
		if (!pick) {
			return;
		}
		await this.rebase(repository, sources, pick.mode, pick.placement, target);
	}

	/** Immutable changes can't be rebased; say which one instead of letting jj fail. */
	private rebasable(sources: JjCommit[]): boolean {
		const immutable = sources.find(s => s.immutable);
		if (immutable) {
			window.showWarningMessage(l10n.t('{0} is immutable and cannot be rebased.', shortId(immutable.changeId)));
		}
		return !immutable;
	}

	private async rebase(repository: Repository, sources: JjCommit[], mode: RebaseMode, placement: RebasePlacement, target: JjCommit): Promise<void> {
		if (!this.rebasable(sources)) {
			return;
		}
		const conflictsBefore = new Set(repository.log.filter(c => c.conflict).map(c => c.changeId));
		await this.mutate(repository, l10n.t('Rebasing…'),
			() => repository.jj.rebase(mode, sources.map(ref), placement, [ref(target)]),
			() => {
				const newConflicts = repository.log.filter(c => c.conflict && !conflictsBefore.has(c.changeId)).length;
				const done = l10n.t('Rebased {0}.', sources.map(c => shortId(c.changeId)).join(', '));
				return newConflicts > 0 ? `${done} ${l10n.t('⚠ {0} change(s) now have conflicts.', newConflicts)}` : done;
			});
	}

	// --- Bookmarks and remotes --------------------------------------------------------------

	@command('jj.change.setBookmark')
	async setBookmark(node: ChangeNode): Promise<void> {
		const { repository, commit } = node;
		const existing = await repository.jj.listBookmarks();
		type Pick = QuickPickItem & { name?: string };
		const picks: Pick[] = [
			{ label: l10n.t('$(add) New bookmark…') },
			...existing.map(name => ({
				label: `$(bookmark) ${name}`,
				description: commit.bookmarks.includes(name) ? l10n.t('already here') : undefined,
				name,
			})),
		];
		const pick = await window.showQuickPick(picks, { placeHolder: l10n.t('Set bookmark on {0}', shortId(commit.changeId)) });
		if (!pick) {
			return;
		}
		const name = pick.name ?? await window.showInputBox({
			prompt: l10n.t('New bookmark name'),
			validateInput: v => !v.trim() ? l10n.t('Enter a name') : existing.includes(v.trim()) ? l10n.t('Bookmark exists; pick it from the list to move it') : undefined,
		});
		if (!name) {
			return;
		}
		try {
			await this.mutate(repository, l10n.t('Setting bookmark…'), () => repository.jj.setBookmark(name.trim(), ref(commit)));
		} catch (err) {
			if (!(err instanceof BookmarkBackwardsError)) {
				throw err;
			}
			if (await this.confirm(l10n.t('Move bookmark "{0}" backwards or sideways to {1}?', name, shortId(commit.changeId)), l10n.t('Move Bookmark'),
				l10n.t('{0} is not a descendant of where the bookmark is now. Pushing it will need a force push.', shortId(commit.changeId)))) {
				await this.mutate(repository, l10n.t('Setting bookmark…'), () => repository.jj.setBookmark(name.trim(), ref(commit), true));
			}
		}
	}

	@command('jj.change.deleteBookmark')
	async deleteBookmark(node: ChangeNode): Promise<void> {
		const { repository, commit } = node;
		const names = commit.bookmarks.length === 1 ? commit.bookmarks
			: (await window.showQuickPick(commit.bookmarks.map(b => ({ label: b, picked: false })), { canPickMany: true, placeHolder: l10n.t('Bookmarks to delete') }))?.map(p => p.label);
		if (!names?.length) {
			return;
		}
		if (!await this.confirm(l10n.t('Delete bookmark {0}?', names.join(', ')), l10n.t('Delete'), l10n.t('The deletion is propagated to the remote on the next push. Changes are not abandoned.'))) {
			return;
		}
		await this.mutate(repository, l10n.t('Deleting bookmark…'), () => repository.jj.deleteBookmarks(names), l10n.t('Deleted bookmark {0}.', names.join(', ')));
	}

	@command('jj.git.fetch', { repository: true })
	async gitFetch(repository: Repository): Promise<void> {
		const summary = await this.withProgress(l10n.t('Fetching…'), () => repository.fetch());
		const lines = summary.split('\n').map(l => l.trim()).filter(Boolean);
		window.setStatusBarMessage(`$(cloud-download) ${lines.length ? lines.join(' · ') : l10n.t('Fetched.')}`, 6000);
		if (repository.gerritMode) {
			void this.offerLandedCleanup(repository).catch(err => this.showError(err));
		}
	}

	@command('jj.git.push', { repository: true })
	async gitPush(repository: Repository): Promise<void> {
		await this.push(repository, {});
	}

	@command('jj.change.push')
	async pushChange(node: ChangeNode): Promise<void> {
		const commits = this.selectionFor(node).map(n => n.commit);
		// Push existing bookmarks as they are; give bookmark-less changes a push-<id> bookmark.
		const bookmarks = commits.flatMap(c => c.bookmarks);
		const changes = commits.filter(c => c.bookmarks.length === 0).map(ref);
		await this.push(node.repository, { bookmarks, changes });
	}

	/** Dry run first and show exactly what would be pushed, then push on confirmation. */
	private async push(repository: Repository, target: PushTarget): Promise<void> {
		await workspace.saveAll(false);
		const plan = await this.withProgress(l10n.t('Checking what to push…'), () => repository.jj.gitPush(target, true));
		if (plan.changes.length === 0) {
			window.showInformationMessage(plan.notes.join('\n') || l10n.t('Nothing to push.'));
			return;
		}
		const force = plan.changes.some(c => /move sideways|move backward/.test(c));
		const proceed = await this.confirm(
			force ? l10n.t('Force push to the remote?') : l10n.t('Push to the remote?'),
			force ? l10n.t('Force Push') : l10n.t('Push'),
			[...plan.notes.filter(n => !/^Changes to push/.test(n)), ...plan.changes].join('\n'));
		if (!proceed) {
			return;
		}
		const result = await this.withProgress(l10n.t('Pushing…'), () => repository.jj.gitPush(target, false));
		await repository.refresh();
		window.setStatusBarMessage(`$(cloud-upload) ${l10n.t('Pushed: {0}', result.changes.join(' · ') || l10n.t('done'))}`, 6000);
	}

	// --- Gerrit ---------------------------------------------------------------------------------

	/** SCM title / palette: what `jj gerrit upload` uploads by default (@, or @- if @ is undescribed). */
	@command('jj.gerrit.upload', { repository: true })
	async gerritUpload(repository: Repository): Promise<void> {
		const wc = repository.workingCopy;
		await this.uploadToGerrit(repository, [wc && wc.description.trim() ? '@' : '@-']);
	}

	@command('jj.change.gerritUpload')
	async gerritUploadChange(node: ChangeNode): Promise<void> {
		await this.uploadToGerrit(node.repository, this.selectionFor(node).map(n => ref(n.commit)));
	}

	@command('jj.change.openInGerrit')
	async openInGerrit(node: ChangeNode): Promise<void> {
		const url = node.repository.gerrit.reviewUrl;
		if (!url) {
			window.showWarningMessage(l10n.t('Set gerrit.review-url (jj: Set Up Gerrit…) to open changes in Gerrit.'));
			return;
		}
		// Gerrit resolves <review-url>/id/<Change-Id> to the change.
		await env.openExternal(Uri.parse(`${url}/id/${node.commit.gerritChangeId}`));
	}

	@command('jj.gerrit.setup', { repository: true })
	async gerritSetup(repository: Repository): Promise<void> {
		const current = repository.gerrit;
		const remote = await this.pickRemote(repository, l10n.t('Gerrit remote (gerrit.default-remote)'));
		if (!remote) {
			return;
		}
		const branch = await window.showInputBox({
			prompt: l10n.t('Target branch changes are reviewed for (gerrit.default-remote-branch)'),
			value: current.defaultRemoteBranch ?? 'main',
			validateInput: v => v.trim() ? undefined : l10n.t('Enter a branch name'),
		});
		if (!branch) {
			return;
		}
		const reviewUrl = await window.showInputBox({
			prompt: l10n.t('Gerrit web URL, for "Open in Gerrit" (gerrit.review-url; optional)'),
			placeHolder: 'https://review.example.com',
			value: current.reviewUrl ?? '',
			validateInput: v => !v.trim() || /^https?:\/\/\S+$/.test(v.trim()) ? undefined : l10n.t('Enter an http(s) URL, or leave empty'),
		});
		if (reviewUrl === undefined) {
			return;
		}
		await this.saveGerritDefaults(repository, remote, branch.trim());
		if (reviewUrl.trim()) {
			await repository.jj.setRepoConfig('gerrit.review-url', reviewUrl.trim());
		}
		if (!current.commitTrailers) {
			await this.offerChangeIdTrailers(repository, true);
		}
		await repository.refresh(true);
		window.showInformationMessage(l10n.t('Gerrit set up: uploads go to {0} → {1}. (Saved in this repository\'s jj config.)', remote, branch.trim()));
	}

	@command('jj.gerrit.cleanupLanded', { repository: true })
	async gerritCleanupLanded(repository: Repository): Promise<void> {
		if (!await this.offerLandedCleanup(repository)) {
			window.showInformationMessage(l10n.t('No local changes have landed on trunk.'));
		}
	}

	/**
	 * Upload `revisions` (and their mutable ancestors, as jj does): check descriptions, show a
	 * dry run, then upload with the chosen options.
	 */
	private async uploadToGerrit(repository: Repository, revisions: string[]): Promise<void> {
		await workspace.saveAll(false);
		const config = repository.gerrit;
		const options: GerritUploadOptions = { revisions };

		// Where to: jj's defaults from config, else ask (and offer to remember).
		if (!config.defaultRemote) {
			options.remote = await this.pickRemote(repository, l10n.t('Gerrit remote'));
			if (!options.remote) {
				return;
			}
		}
		if (!config.defaultRemoteBranch) {
			options.remoteBranch = await window.showInputBox({ prompt: l10n.t('Target branch for review'), value: 'main' });
			if (!options.remoteBranch) {
				return;
			}
		}
		const remote = options.remote ?? config.defaultRemote ?? '';
		const branch = options.remoteBranch ?? config.defaultRemoteBranch ?? '';

		// What: the given revisions and their mutable ancestors.
		const changes = await repository.jj.getCommits(`::(${revisions.join('|')}) & mutable()`);
		if (changes.length === 0) {
			window.showInformationMessage(l10n.t('Nothing to upload: no mutable changes.'));
			return;
		}
		const undescribed = changes.filter(c => !c.description.trim());
		if (undescribed.length > 0) {
			const describe = l10n.t('Describe {0}', shortId(undescribed[0].changeId));
			const choice = await window.showWarningMessage(
				l10n.t('Gerrit needs a description for every uploaded change; {0} has none.', undescribed.map(c => shortId(c.changeId)).join(', ')),
				describe);
			if (choice === describe) {
				await this.descriptionEditor.open(repository, undescribed[0]);
			}
			return;
		}

		// Dry run surfaces configuration problems before anything is pushed.
		await this.withProgress(l10n.t('Checking upload…'), () => repository.jj.gerritUpload(options, true));

		const list = changes.map(c => `• ${shortId(c.changeId)}  ${firstLine(c.description)}   (${c.gerritChangeId.slice(0, 9)}…)`).join('\n');
		const upload = l10n.t('Upload');
		const uploadWip = l10n.t('Upload as WIP');
		const more = l10n.t('Options…');
		const choice = await window.showInformationMessage(
			changes.length === 1
				? l10n.t('Upload 1 change to Gerrit ({0} → {1})?', remote, branch)
				: l10n.t('Upload {0} changes to Gerrit ({1} → {2})?', changes.length, remote, branch),
			{ modal: true, detail: `${list}\n\nNew changes are created; changes with an existing Change-Id get a new patch set.` },
			upload, uploadWip, more);
		if (!choice) {
			return;
		}
		if (choice === uploadWip) {
			options.wip = true;
		} else if (choice === more && !await this.pickUploadOptions(repository, options)) {
			return;
		}

		await this.withProgress(l10n.t('Uploading to Gerrit…'), () => repository.jj.gerritUpload(options, false));
		await repository.refresh();

		const reviewUrl = config.reviewUrl;
		const open = l10n.t('Open in Gerrit');
		void window.showInformationMessage(
			changes.length === 1 ? l10n.t('Uploaded 1 change to Gerrit.') : l10n.t('Uploaded {0} changes to Gerrit.', changes.length),
			...(reviewUrl ? [open] : [])).then(c => {
			if (c === open && reviewUrl) {
				const query = changes.length === 1 ? `id/${changes[0].gerritChangeId}` : `q/${encodeURIComponent(changes.map(ch => ch.gerritChangeId).join(' OR '))}`;
				void env.openExternal(Uri.parse(`${reviewUrl}/${query}`));
			}
		});
		if (!config.defaultRemoteBranch && options.remoteBranch) {
			const save = l10n.t('Save as Default');
			if (await window.showInformationMessage(l10n.t('Always upload this repository\'s changes to {0} → {1}?', remote, options.remoteBranch), save) === save) {
				await this.saveGerritDefaults(repository, remote, options.remoteBranch);
				await repository.refresh(true);
			}
		}
		if (!config.commitTrailers) {
			await this.offerChangeIdTrailers(repository, false);
		}
	}

	/** The only remote, or one picked from the list. Undefined if there are none or the pick is cancelled. */
	private async pickRemote(repository: Repository, placeHolder: string): Promise<string | undefined> {
		const remotes = await repository.jj.gitRemotes();
		if (remotes.length === 0) {
			window.showWarningMessage(l10n.t('This repository has no git remotes. Add one with jj git remote add.'));
			return undefined;
		}
		const preferred = repository.gerrit.defaultRemote;
		return remotes.length === 1 ? remotes[0].name : (await window.showQuickPick(
			remotes.map(r => ({ label: r.name, description: r.url, picked: r.name === preferred })), { placeHolder }))?.label;
	}

	private async saveGerritDefaults(repository: Repository, remote: string, branch: string): Promise<void> {
		await repository.jj.setRepoConfig('gerrit.default-remote', remote);
		await repository.jj.setRepoConfig('gerrit.default-remote-branch', branch);
	}

	/** Topic, reviewers, hashtags and flags; remembered per repository. Returns false if cancelled. */
	private async pickUploadOptions(repository: Repository, options: GerritUploadOptions): Promise<boolean> {
		const key = `jj.gerrit.lastOptions:${repository.root}`;
		const last = this.workspaceState.get<{ topic?: string; reviewers?: string; hashtags?: string }>(key, {});
		const topic = await window.showInputBox({ prompt: l10n.t('Topic (optional)'), value: last.topic ?? '' });
		if (topic === undefined) {
			return false;
		}
		const reviewers = await window.showInputBox({ prompt: l10n.t('Reviewers, comma-separated (optional)'), value: last.reviewers ?? '' });
		if (reviewers === undefined) {
			return false;
		}
		const hashtags = await window.showInputBox({ prompt: l10n.t('Hashtags, comma-separated (optional)'), value: last.hashtags ?? '' });
		if (hashtags === undefined) {
			return false;
		}
		const flags = await window.showQuickPick([
			{ label: l10n.t('Work in progress'), flag: 'wip' as const },
			{ label: l10n.t('Ready for review (clear WIP)'), flag: 'ready' as const },
			{ label: l10n.t('Private'), flag: 'private' as const },
		], { canPickMany: true, placeHolder: l10n.t('Flags (optional)') });
		if (flags === undefined) {
			return false;
		}
		const split = (s: string) => s.split(',').map(x => x.trim()).filter(Boolean);
		options.topic = topic.trim() || undefined;
		options.reviewers = split(reviewers);
		options.hashtags = split(hashtags);
		for (const f of flags) {
			options[f.flag] = true;
		}
		await this.workspaceState.update(key, { topic, reviewers, hashtags });
		return true;
	}

	/**
	 * jj adds Change-Ids only to the uploaded copies, which can leave local changes divergent once
	 * Gerrit submits them. jj's docs recommend `templates.commit_trailers` to add them locally.
	 */
	private async offerChangeIdTrailers(repository: Repository, always: boolean): Promise<void> {
		const key = `jj.gerrit.trailersDismissed:${repository.root}`;
		if (!always && this.workspaceState.get<boolean>(key)) {
			return;
		}
		const add = l10n.t('Add Change-Id Trailers');
		const never = l10n.t("Don't Ask Again");
		const choice = await window.showInformationMessage(
			l10n.t('Add Gerrit Change-Id trailers to new local commits? jj recommends this for Gerrit: it avoids divergent changes after reviews are submitted. (Sets templates.commit_trailers in this repository\'s jj config.)'),
			add, ...(always ? [] : [never]));
		if (choice === add) {
			await repository.jj.setRepoConfig('templates.commit_trailers', GERRIT_COMMIT_TRAILERS);
			await repository.refresh(true);
		} else if (choice === never) {
			await this.workspaceState.update(key, true);
		}
	}

	/** After a fetch: local changes that Gerrit has submitted → offer jj's rebase --skip-emptied cleanup. */
	private async offerLandedCleanup(repository: Repository): Promise<boolean> {
		const landed = await repository.jj.landedChanges();
		if (landed.length === 0) {
			return false;
		}
		const names = landed.map(c => `${shortId(c.changeId)} "${firstLine(c.description)}"`).join(', ');
		const clean = l10n.t('Rebase onto Trunk and Drop Them');
		const choice = await window.showInformationMessage(
			landed.length === 1
				? l10n.t('{0} has been submitted in Gerrit and is on trunk now.', names)
				: l10n.t('{0} changes have been submitted in Gerrit and are on trunk now: {1}', landed.length, names),
			clean);
		if (choice === clean) {
			await this.mutate(repository, l10n.t('Cleaning up submitted changes…'),
				() => repository.jj.rebaseOntoTrunkSkippingEmptied(landed.map(ref)),
				l10n.t('Rebased onto trunk; submitted changes were dropped.'));
		}
		return true;
	}

	// --- Conflicts ------------------------------------------------------------------------------

	/**
	 * Resolve a conflicted file in VS Code's 3-way merge editor: `jj resolve` runs
	 * `code --wait --merge left right base output`, which opens the merge editor in this window
	 * and returns when the merge is completed (or the editor is closed).
	 */
	@command('jj.resolve')
	async resolve(resource: Resource, selection?: Resource[]): Promise<void> {
		const resources = (selection ?? [resource]).filter(r => r.change.conflict);
		if (resources.length === 0) {
			return;
		}
		const repository = resources[0].repository;
		const { program, args } = mergeCli(this.userDataDir, workspace.getConfiguration('jj').get<string[]>('mergeEditor.cliArgs', []));
		await workspace.saveAll(false);

		const names = resources.map(r => path.basename(r.change.path)).join(', ');
		const resolved = await window.withProgress({
			location: ProgressLocation.Notification,
			title: l10n.t('Resolving {0}: use "Complete Merge" in the merge editor, or close it to keep the conflict.', names),
			// If the merge editor never shows up (e.g. the `code` CLI cannot start), don't leave jj
			// waiting forever while it holds the repository's command queue.
			cancellable: true,
		}, (_progress, token) => {
			const abort = new AbortController();
			token.onCancellationRequested(() => abort.abort());
			return repository.jj.resolveWith(program, args, paths(repository, resources), abort.signal);
		});

		await repository.refresh();
		if (resolved) {
			window.setStatusBarMessage(l10n.t('$(check) Resolved {0}', names), 5000);
		} else {
			window.setStatusBarMessage(l10n.t('Merge abandoned; {0} is still conflicted.', names), 5000);
		}
	}

	/** jj's way to resolve conflicts in a change: start a new change on top of it, resolve there. */
	@command('jj.change.resolve')
	async resolveChange(node: ChangeNode): Promise<void> {
		if (!node.commit.currentWorkingCopy) {
			await this.mutate(node.repository, l10n.t('Creating new change…'), () => node.repository.jj.new([ref(node.commit)]));
		}
		await commands.executeCommand('workbench.view.scm');
		window.showInformationMessage(l10n.t('Conflicted files are listed under "Conflicts". Resolve them, then squash the resolution into {0} if you like.', shortId(node.commit.changeId)));
	}

	// --- Line-level changes ---------------------------------------------------------------------
	// The jj counterpart of git's "Stage Selected Ranges": move lines from @ into @- (the parent).

	@command('jj.moveSelectedToParent')
	async moveSelectedToParent(uri?: Uri): Promise<void> {
		const editor = this.textEditorFor(uri);
		if (!editor) {
			return;
		}
		await this.moveLinesToParent(editor, (changes, doc) => selectedParts(changes, editor.selections, doc));
	}

	/** Quick diff peek "Move to Parent" button: VS Code passes its own line changes for the file. */
	@command('jj.moveChangeToParent')
	async moveChangeToParent(uri: Uri, changes: LineChange[], index: number): Promise<void> {
		const editor = this.textEditorFor(uri);
		if (editor && changes?.[index]) {
			await this.moveLinesToParent(editor, ours => sameHunk(ours, changes[index]));
		}
	}

	// --- Split ---------------------------------------------------------------------------------
	// `jj split`: what you select moves into a new change placed before the rest. jj keeps the
	// change id on that new (selected) part; the rest gets a new id and keeps the description.

	/** Alt+J T: split whole files out of @. */
	@command('jj.split', { repository: true })
	async split(repository: Repository): Promise<void> {
		if (repository.workingCopy) {
			await this.splitFiles(repository, repository.workingCopy);
		}
	}

	/** Graph / list: split whole files out of any mutable change. */
	@command('jj.change.split')
	async splitChange(node: ChangeNode): Promise<void> {
		await this.splitFiles(node.repository, node.commit);
	}

	private async splitFiles(repository: Repository, commit: JjCommit): Promise<void> {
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
		await this.mutate(repository, l10n.t('Splitting…'),
			() => repository.jj.splitFiles(ref(commit), picks.flatMap(p => p.paths), message),
			l10n.t('Split {0} file(s) out of {1} into a new change.', picks.length, shortId(commit.changeId)));
	}

	/**
	 * Alt+J Shift+T: split the selected lines into a new change. In a file of @, or in the right
	 * side of any change's diff (graph double-click), so any mutable change can be split by lines.
	 */
	@command('jj.splitSelectedLines')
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
		await this.mutate(repository, l10n.t('Splitting…'),
			() => repository.jj.splitFileContent(ref(commit), rel, applyLineChanges(original, doc, selected), message),
			l10n.t('Split {0} line(s) of {1} out of {2} into a new change.', count, path.basename(rel), shortId(commit.changeId)));

		// A diff tab of a specific commit now shows the old version: show the rest instead (the
		// child of the new part). Tabs of @ and @- use symbolic revisions and follow by themselves.
		if (isJjUri(doc.uri) && !fromJjUri(doc.uri).rev.startsWith('@')) {
			const [rest] = await repository.jj.getCommits(`children(${ref(commit)})`);
			if (rest) {
				const stale = window.tabGroups.all.flatMap(g => g.tabs).filter(t => t.label === changeDiffTitle(commit));
				await window.tabGroups.close(stale);
				await this.openChanges(repository, changeDiffTitle(rest), await repository.jj.getChanges(rest.commitId), baseRev(rest), rest.commitId);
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
		if (rev.startsWith(PARENTS_PREFIX)) {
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

	@command('jj.discardSelectedRanges')
	async discardSelectedRanges(uri?: Uri): Promise<void> {
		const editor = this.textEditorFor(uri);
		if (!editor) {
			return;
		}
		await this.discardLines(editor, (changes, doc) => changes.filter(change => {
			const modified = getModifiedRange(doc, change);
			return editor.selections.some(selection => selection.intersection(modified));
		}));
	}

	@command('jj.discardChange')
	async discardChange(uri: Uri, changes: LineChange[], index: number): Promise<void> {
		const editor = this.textEditorFor(uri);
		if (editor && changes?.[index]) {
			await this.discardLines(editor, ours => sameHunk(ours, changes[index]));
		}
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
		await this.mutate(repository, l10n.t('Moving lines to parent…'),
			() => repository.jj.squashFileContent('@', '@-', rel, content),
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

	// --- Helpers ------------------------------------------------------------------------------

	/** The changes a command applies to: the selection of the view `node` came from. */
	private selectionFor(node: ChangeNode): ChangeNode[] {
		return node.origin === 'graph' ? this.graphView.selectionFor(node) : this.changesView.selectionFor(node);
	}

	/**
	 * Save all editors, run a mutating jj command, then refresh. If `doneMessage` is given, show it with an Undo
	 * button that reverts exactly this operation (`jj op revert`), so later edits survive.
	 */
	private async mutate(repository: Repository, title: string, fn: () => Promise<void>, doneMessage?: string | (() => string)): Promise<void> {
		// jj works on the files on disk: unsaved editors would be left out of the snapshot.
		await workspace.saveAll(false);
		await this.withProgress(title, fn);
		await repository.refresh();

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

	private withProgress<T>(title: string, fn: () => Promise<T>): Promise<T> {
		return Promise.resolve(window.withProgress({ location: ProgressLocation.SourceControl, title }, fn));
	}

	private async resolveRepository(arg: unknown): Promise<Repository | undefined> {
		if (arg instanceof Resource) {
			return arg.repository;
		}
		if (arg && typeof arg === 'object' && 'resourceStates' in arg) {
			// A resource group header (scm/resourceGroup/context).
			return this.model.repositories.find(r => [r.workingCopyGroup, r.parentGroup, r.conflictsGroup].includes(arg as never));
		}
		if (arg && typeof arg === 'object' && 'rootUri' in arg) {
			return this.model.getRepository((arg as SourceControl).rootUri);
		}
		if (arg instanceof Uri) {
			return this.model.getRepository(arg);
		}

		const repositories = this.model.repositories;
		if (repositories.length <= 1) {
			if (repositories.length === 0) {
				window.showWarningMessage(l10n.t('No jj repository is open.'));
			}
			return repositories[0];
		}

		// Keybindings pass no argument: act on the repository of the file being edited.
		const active = window.activeTextEditor?.document.uri;
		const activeRepository = active && this.model.getRepository(active);
		if (activeRepository) {
			return activeRepository;
		}
		const picks = repositories.map(r => ({ label: path.basename(r.root), description: r.root, repository: r }));
		return (await window.showQuickPick(picks, { placeHolder: l10n.t('Choose a repository') }))?.repository;
	}

	private async confirm(message: string, action: string, detail?: string): Promise<boolean> {
		return await window.showWarningMessage(message, { modal: true, detail }, action) === action;
	}

	private async confirmUndo(message: string, action: string): Promise<boolean> {
		if (!workspace.getConfiguration('jj').get<boolean>('confirmUndo', true)) {
			return true;
		}
		return this.confirm(message, action, l10n.t('Pending edits have been snapshotted first and are kept.'));
	}

	private showError(err: unknown): void {
		const message = err instanceof JjError ? err.message.replace(/^Error:\s*/, '') : String(err);
		this.logger.error(err instanceof JjError ? `${message}\n${err.stderr}` : message);
		void window.showErrorMessage(l10n.t('jj: {0}', message), l10n.t('Show Output')).then(choice => choice && this.logger.show());
	}

	dispose(): void {
		this.disposables.forEach(d => d.dispose());
	}
}

/** A resource command's targets: the selection if given, else the clicked resource. */
function selected(resource: Resource, selection?: Resource[]): { repository: Repository; resources: Resource[] } {
	const resources = selection ?? [resource];
	return { repository: resources[0].repository, resources };
}

/** A diff when both sides exist, else just open the side that does (added / deleted files). */
async function openDiff({ left, right }: { left: Uri | undefined; right: Uri | undefined }, title: string): Promise<void> {
	if (left && right) {
		await commands.executeCommand('vscode.diff', left, right, title);
	} else {
		await commands.executeCommand('vscode.open', left ?? right);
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

function paths(repository: Repository, resources: Resource[]): string[] {
	return resources.map(r => relativePath(repository.root, r.resourceUri.fsPath));
}

/** Title of a change's whole-diff tab (graph double-click). */
function changeDiffTitle(commit: JjCommit): string {
	return `${shortId(commit.changeId)}: ${changeTitle(commit)}`;
}

/** A change's first description line, or a placeholder. */
function changeTitle(commit: JjCommit): string {
	return firstLine(commit.description) || l10n.t('(no description set)');
}

function describeCommit(commit: JjCommit): string {
	return `${shortId(commit.changeId)} "${changeTitle(commit)}"`;
}
