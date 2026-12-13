/*---------------------------------------------------------------------------------------------
 *  Command center.
 *
 *  The `@command` decorator + registration loop follow microsoft/vscode
 *  extensions/git/src/commands.ts (CommandCenter); the commands themselves are jj-specific.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import { commands, Disposable, env, l10n, LogOutputChannel, Memento, ProgressLocation, QuickPickItem, QuickPickItemKind, SourceControl, Uri, window, workspace } from 'vscode';
import { ChangeFileNode, ChangeNode, ChangesView } from './changesView';
import { mergeCli } from './codeCli';
import { DescriptionEditor } from './descriptionEditor';
import { shortId } from './format';
import { GerritFlow } from './gerritFlow';
import type { RebaseOp } from './graph/layout';
import { GraphView } from './graphView';
import { baseRev, BookmarkBackwardsError, JjCommit, PushTarget, RebaseMode, RebasePlacement, rebaseArgs, ref } from './jj';
import { LineChange } from './lineDiff';
import { Model, pickRepository, setGitEnabled } from './model';
import { OperationNode } from './operationsView';
import { PartialChanges } from './partialChanges';
import { Repository } from './repository';
import { Resource } from './scmView';
import { changeDiffTitle, changeTitle, describeCommit, openChanges, Ui } from './ui';
import { operationLabel } from './undoStack';
import { relativePath } from './util';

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

	private readonly ui: Ui;
	private readonly gerrit: GerritFlow;
	private readonly partial: PartialChanges;
	private disposables: Disposable[];

	constructor(
		private readonly model: Model,
		private readonly changesView: ChangesView,
		private readonly logger: LogOutputChannel,
		/** This VS Code's user data dir, so the `code` CLI talks to this instance (see mergeCli). */
		private readonly userDataDir: string | undefined,
		private readonly descriptionEditor: DescriptionEditor,
		private readonly graphView: GraphView,
		workspaceState: Memento,
	) {
		this.ui = new Ui(logger);
		this.gerrit = new GerritFlow(this.ui, workspaceState, descriptionEditor);
		this.partial = new PartialChanges(model, this.ui);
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
					this.ui.showError(err);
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
		const message = this.inputBox(repository).value;
		if (!message.trim() && !await this.ui.confirm(l10n.t('Clear the description of the working-copy change?'), l10n.t('Clear Description'))) {
			return;
		}
		await this.ui.mutate(repository, l10n.t('Describing…'), jj => jj.describe('@', message));
	}

	@command('jj.commit', { repository: true })
	async commit(repository: Repository): Promise<void> {
		let message = this.inputBox(repository).value;
		if (!message.trim()) {
			message = await window.showInputBox({ prompt: l10n.t('Description for the change being committed'), ignoreFocusOut: true }) ?? '';
			if (!message.trim()) {
				return;
			}
		}
		await this.ui.mutate(repository, l10n.t('Committing…'), jj => jj.commit(message));
		// The new @ is empty and undescribed; start the input box fresh.
		this.inputBox(repository).value = '';
	}

	@command('jj.new', { repository: true })
	async new(repository: Repository): Promise<void> {
		await this.ui.mutate(repository, l10n.t('Creating new change…'), jj => jj.new());
		this.inputBox(repository).value = '';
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
		const picks: Pick[] = repository.log.commits.filter(c => !c.immutable && !c.currentWorkingCopy).map(c => ({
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
			await this.ui.mutate(repository, l10n.t('Editing…'), jj => jj.edit(ref(pick.commit)));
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
		await openChanges(repository, l10n.t('@ {0}: working copy', shortId(wc.changeId)), changes, '@-', undefined);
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
		await openChanges(repository, l10n.t('@- {0}: {1}', shortId(parent.changeId), changeTitle(parent)), changes, '@--', '@-');
	}

	/** Graph / list: all files of any change (`jj diff -r X`). */
	@command('jj.change.showDiff')
	async showChangeDiff(node: ChangeNode): Promise<void> {
		const { repository, commit } = node;
		if (commit.currentWorkingCopy) {
			return this.diffWorkingCopy(repository);
		}
		const changes = await repository.jj.getChanges(commit.commitId);
		await openChanges(repository, changeDiffTitle(commit), changes, baseRev(commit), commit.commitId);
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
		await this.restoreResources(repository, '@', this.model.scmView(repository).workingCopyGroup.resourceStates as Resource[]);
	}

	private async restoreResources(repository: Repository, revision: '@' | '@-', resources: Resource[]): Promise<void> {
		if (resources.length === 0) {
			return;
		}
		const what = resources.length === 1 ? path.basename(resources[0].change.path) : l10n.t('{0} files', resources.length);
		const where = revision === '@' ? l10n.t('the working copy') : l10n.t('the parent change');
		if (!await this.ui.confirm(l10n.t('Discard changes to {0} in {1}?', what, where), l10n.t('Discard'), l10n.t('This can be undone with jj: Undo.'))) {
			return;
		}
		const commitId = revision === '@' ? repository.workingCopy!.commitId : repository.parents[0].commitId;
		await this.ui.mutate(repository, l10n.t('Discarding…'), jj => jj.restore(commitId, paths(repository, resources)), l10n.t('Discarded changes to {0}.', what));
	}

	@command('jj.squash')
	async squash(resource: Resource, selection?: Resource[]): Promise<void> {
		const { repository, resources } = selected(resource, selection);
		await this.ui.mutate(repository, l10n.t('Moving to parent…'), jj => jj.squash('@', '@-', paths(repository, resources)), l10n.t('Moved {0} file(s) into the parent change.', resources.length));
	}

	@command('jj.squashAll', { repository: true })
	async squashAll(repository: Repository): Promise<void> {
		await this.ui.mutate(repository, l10n.t('Moving to parent…'), jj => jj.squash('@', '@-', undefined), l10n.t('Moved all changes into the parent change.'));
	}

	@command('jj.unsquash')
	async unsquash(resource: Resource, selection?: Resource[]): Promise<void> {
		const { repository, resources } = selected(resource, selection);
		await this.ui.mutate(repository, l10n.t('Moving to working copy…'), jj => jj.squash('@-', '@', paths(repository, resources)), l10n.t('Moved {0} file(s) into the working copy.', resources.length));
	}

	// --- Undo / redo / operations -------------------------------------------------------------

	@command('jj.undo', { repository: true })
	async undo(repository: Repository): Promise<void> {
		await this.ui.undoOrRedo(repository, 'undo');
	}

	@command('jj.redo', { repository: true })
	async redo(repository: Repository): Promise<void> {
		await this.ui.undoOrRedo(repository, 'redo');
	}

	@command('jj.op.revert')
	async revertOperation(node: OperationNode): Promise<void> {
		const { repository, operation } = node;
		if (!await this.ui.confirm(l10n.t('Undo "{0}"?', operationLabel(operation)), l10n.t('Undo'),
			l10n.t('Applies the inverse of this one operation. Later operations are kept.'))) {
			return;
		}
		await this.ui.mutate(repository, l10n.t('Undoing…'), jj => jj.revertOperation(operation.id));
	}

	@command('jj.op.restore')
	async restoreOperation(node: OperationNode): Promise<void> {
		const { repository, operation } = node;
		if (!await this.ui.confirm(l10n.t('Restore the repository to how it was after "{0}"?', operationLabel(operation)), l10n.t('Restore'),
			l10n.t('Everything done after this operation is undone, including working-copy edits snapshotted since. The restore itself can be undone.'))) {
			return;
		}
		await this.ui.mutate(repository, l10n.t('Restoring…'), jj => jj.restoreOperation(operation.id));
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
		await this.ui.mutate(node.repository, l10n.t('Editing…'), jj => jj.edit(ref(node.commit)));
	}

	@command('jj.change.new')
	async newChange(node: ChangeNode): Promise<void> {
		// With several changes selected this creates a merge of all of them.
		const parents = this.selectionFor(node).map(n => ref(n.commit));
		await this.ui.mutate(node.repository, l10n.t('Creating new change…'), jj => jj.new(parents));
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
		if (!await this.ui.confirm(l10n.t('Abandon {0}?', what), l10n.t('Abandon'), l10n.t('Descendants are rebased onto the parent. This can be undone.'))) {
			return;
		}
		await this.ui.mutate(node.repository, l10n.t('Abandoning…'), jj => jj.abandon(nodes.map(n => ref(n.commit))), l10n.t('Abandoned {0}.', what));
	}

	@command('jj.change.squash')
	async squashChangeIntoParent(node: ChangeNode): Promise<void> {
		const { commit, repository } = node;
		const parent = commit.parents.length === 1 ? repository.log.onlyParent(commit) ?? (await repository.jj.getCommits(commit.parents[0]))[0] : undefined;
		if (!parent || parent.immutable) {
			window.showWarningMessage(l10n.t('{0} has no single mutable parent to squash into.', shortId(commit.changeId)));
			return;
		}
		// Combine descriptions the way jj's editor template would, but without an editor.
		const child = commit.description.trim();
		const dest = parent.description.trim();
		const message = !child ? undefined : !dest ? child : `${dest}\n\n${child}`;
		await this.ui.mutate(repository, l10n.t('Squashing…'), jj => jj.squashChange(ref(commit), ref(parent), message),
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
			const children = repository.log.children(commit.commitId);
			if (children.length !== 1) {
				window.setStatusBarMessage(l10n.t('Can only move up a change with exactly one child.'), 4000);
				return;
			}
			await this.rebase(repository, [commit], 'revision', 'after', children[0]);
		} else {
			const parent = repository.log.onlyParent(commit);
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
		const commit = (id: string) => repository.log.get(id);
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
			...repository.log.commits.filter(c => !sourceIds.has(c.commitId) && !c.root).map(c => ({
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
		const conflictsBefore = repository.log.conflicted();
		await this.ui.mutate(repository, l10n.t('Rebasing…'),
			jj => jj.rebase(mode, sources.map(ref), placement, [ref(target)]),
			() => {
				const newConflicts = [...repository.log.conflicted()].filter(id => !conflictsBefore.has(id)).length;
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
			await this.ui.mutate(repository, l10n.t('Setting bookmark…'), jj => jj.setBookmark(name.trim(), ref(commit)));
		} catch (err) {
			if (!(err instanceof BookmarkBackwardsError)) {
				throw err;
			}
			if (await this.ui.confirm(l10n.t('Move bookmark "{0}" backwards or sideways to {1}?', name, shortId(commit.changeId)), l10n.t('Move Bookmark'),
				l10n.t('{0} is not a descendant of where the bookmark is now. Pushing it will need a force push.', shortId(commit.changeId)))) {
				await this.ui.mutate(repository, l10n.t('Setting bookmark…'), jj => jj.setBookmark(name.trim(), ref(commit), true));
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
		if (!await this.ui.confirm(l10n.t('Delete bookmark {0}?', names.join(', ')), l10n.t('Delete'), l10n.t('The deletion is propagated to the remote on the next push. Changes are not abandoned.'))) {
			return;
		}
		await this.ui.mutate(repository, l10n.t('Deleting bookmark…'), jj => jj.deleteBookmarks(names), l10n.t('Deleted bookmark {0}.', names.join(', ')));
	}

	@command('jj.git.fetch', { repository: true })
	async gitFetch(repository: Repository): Promise<void> {
		const summary = await this.ui.withProgress(l10n.t('Fetching…'), () => repository.fetch());
		const lines = summary.split('\n').map(l => l.trim()).filter(Boolean);
		window.setStatusBarMessage(`$(cloud-download) ${lines.length ? lines.join(' · ') : l10n.t('Fetched.')}`, 6000);
		if (repository.gerritMode) {
			void this.gerrit.cleanupLanded(repository).catch(err => this.ui.showError(err));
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
		const plan = await this.ui.withProgress(l10n.t('Checking what to push…'), () => repository.jj.gitPush(target, true));
		if (plan.changes.length === 0) {
			window.showInformationMessage(plan.notes.join('\n') || l10n.t('Nothing to push.'));
			return;
		}
		const force = plan.changes.some(c => /move sideways|move backward/.test(c));
		const proceed = await this.ui.confirm(
			force ? l10n.t('Force push to the remote?') : l10n.t('Push to the remote?'),
			force ? l10n.t('Force Push') : l10n.t('Push'),
			[...plan.notes.filter(n => !/^Changes to push/.test(n)), ...plan.changes].join('\n'));
		if (!proceed) {
			return;
		}
		const result = await this.ui.withProgress(l10n.t('Pushing…'), () => repository.run(jj => jj.gitPush(target, false)));
		window.setStatusBarMessage(`$(cloud-upload) ${l10n.t('Pushed: {0}', result.changes.join(' · ') || l10n.t('done'))}`, 6000);
	}

	// --- Gerrit (gerritFlow.ts) -----------------------------------------------------------------

	/** SCM title / palette: what `jj gerrit upload` uploads by default (@, or @- if @ is undescribed). */
	@command('jj.gerrit.upload', { repository: true })
	async gerritUpload(repository: Repository): Promise<void> {
		const wc = repository.workingCopy;
		await this.gerrit.upload(repository, [wc && wc.description.trim() ? '@' : '@-']);
	}

	@command('jj.change.gerritUpload')
	async gerritUploadChange(node: ChangeNode): Promise<void> {
		await this.gerrit.upload(node.repository, this.selectionFor(node).map(n => ref(n.commit)));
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
		await this.gerrit.setup(repository);
	}

	@command('jj.gerrit.cleanupLanded', { repository: true })
	async gerritCleanupLanded(repository: Repository): Promise<void> {
		if (!await this.gerrit.cleanupLanded(repository)) {
			window.showInformationMessage(l10n.t('No local changes have landed on trunk.'));
		}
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
			return repository.run(jj => jj.resolveWith(program, args, paths(repository, resources), abort.signal));
		});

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
			await this.ui.mutate(node.repository, l10n.t('Creating new change…'), jj => jj.new([ref(node.commit)]));
		}
		await commands.executeCommand('workbench.view.scm');
		window.showInformationMessage(l10n.t('Conflicted files are listed under "Conflicts". Resolve them, then squash the resolution into {0} if you like.', shortId(node.commit.changeId)));
	}

	// --- Parts of changes: lines and files (partialChanges.ts) ------------------------------------

	@command('jj.moveSelectedToParent')
	async moveSelectedToParent(uri?: Uri): Promise<void> {
		await this.partial.moveSelectedToParent(uri);
	}

	/** Quick diff peek "Move to Parent" button: VS Code passes its own line changes for the file. */
	@command('jj.moveChangeToParent')
	async moveChangeToParent(uri: Uri, changes: LineChange[], index: number): Promise<void> {
		await this.partial.moveHunkToParent(uri, changes, index);
	}

	/** Alt+J T: split whole files out of @. */
	@command('jj.split', { repository: true })
	async split(repository: Repository): Promise<void> {
		if (repository.workingCopy) {
			await this.partial.splitFiles(repository, repository.workingCopy);
		}
	}

	/** Graph / list: split whole files out of any mutable change. */
	@command('jj.change.split')
	async splitChange(node: ChangeNode): Promise<void> {
		await this.partial.splitFiles(node.repository, node.commit);
	}

	/**
	 * Alt+J Shift+T: split the selected lines into a new change. In a file of @, or in the right
	 * side of any change's diff (graph double-click), so any mutable change can be split by lines.
	 */
	@command('jj.splitSelectedLines')
	async splitSelectedLines(uri?: Uri): Promise<void> {
		await this.partial.splitSelectedLines(uri);
	}

	@command('jj.discardSelectedRanges')
	async discardSelectedRanges(uri?: Uri): Promise<void> {
		await this.partial.discardSelected(uri);
	}

	@command('jj.discardChange')
	async discardChange(uri: Uri, changes: LineChange[], index: number): Promise<void> {
		await this.partial.discardHunk(uri, changes, index);
	}

	// --- Helpers ------------------------------------------------------------------------------

	/** The changes a command applies to: the selection of the view `node` came from. */
	private selectionFor(node: ChangeNode): ChangeNode[] {
		return node.origin === 'graph' ? this.graphView.selectionFor(node) : this.changesView.selectionFor(node);
	}

	/** The Source Control input box: the description `jj describe` and `jj commit` use. */
	private inputBox(repository: Repository) {
		return this.model.scmView(repository).sourceControl.inputBox;
	}

	private async resolveRepository(arg: unknown): Promise<Repository | undefined> {
		if (arg instanceof Resource) {
			return arg.repository;
		}
		if (arg && typeof arg === 'object' && 'resourceStates' in arg) {
			// A resource group header (scm/resourceGroup/context).
			return this.model.repositoryOfScm(arg);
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
		return pickRepository(repositories, l10n.t('Choose a repository'));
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

function paths(repository: Repository, resources: Resource[]): string[] {
	return resources.map(r => relativePath(repository.root, r.resourceUri.fsPath));
}
