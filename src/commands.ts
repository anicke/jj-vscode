/*---------------------------------------------------------------------------------------------
 *  Command center.
 *
 *  The `@command` decorator + registration loop follow microsoft/vscode
 *  extensions/git/src/commands.ts (CommandCenter); the commands themselves are jj-specific.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { commands, Disposable, env, l10n, LogOutputChannel, Memento, ProgressLocation, QuickPickItem, QuickPickItemKind, SourceControl, Uri, window, workspace } from 'vscode';
import { ChangeFileNode, ChangeNode, ChangesView } from './changesView';
import { BookmarkFlow } from './bookmarks';
import { mergeCli } from './codeCli';
import { DescriptionEditor } from './descriptionEditor';
import { firstLine, shortId } from './format';
import { GerritFlow } from './gerritFlow';
import type { RebaseOp } from './graph/rebase';
import { GraphView } from './graphView';
import { baseRev, changePaths, ConflictKind, conflictKind, conflictSideLabels, isPullRequestLink, JjCommit, PushTarget, RebaseMode, RebasePlacement, rebaseArgs, ref } from './jj';
import { LineChange } from './lineDiff';
import { Model, pickRepository, setGitEnabled } from './model';
import { OperationNode } from './operationsView';
import { PartialChanges } from './partialChanges';
import { Repository } from './repository';
import { Resource } from './scmView';
import { changeDiffTitle, changeTitle, describeCommit, openChanges, Ui } from './ui';
import { operationLabel } from './undoStack';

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
	private readonly bookmarks: BookmarkFlow;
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
		this.bookmarks = new BookmarkFlow(this.ui, {
			push: (repository, target) => this.push(repository, target),
			showBranchDiff: (repository, base, head) => this.showBranchDiff(repository, base, head),
		});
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

	/** The base last used by "Show Changes Since…", per repository root. */
	private lastDiffBase = new Map<string, string>();

	/**
	 * Alt+J B: everything your branch changed since a base (default `trunk()`), like a pull
	 * request's diff: from where @ forked off the base (`fork_point(base | @)`) to the files on
	 * disk, so commits that landed on the base meanwhile don't show up reversed.
	 */
	@command('jj.diffSince', { repository: true })
	async diffSince(repository: Repository): Promise<void> {
		const wc = repository.workingCopy;
		if (!wc) {
			return;
		}
		const base = await this.pickDiffBase(repository);
		if (base) {
			this.lastDiffBase.set(repository.root, base);
			await this.showBranchDiff(repository, base, undefined);
		}
	}

	/**
	 * Everything `head` changed since it forked off `base` (`fork_point(base | head)`), in one
	 * multi-file diff. `head` undefined: @, with the files on disk (editable) as the right side.
	 */
	private async showBranchDiff(repository: Repository, base: string, head: JjCommit | undefined): Promise<void> {
		const headRev = head?.commitId ?? repository.workingCopy?.commitId;
		if (!headRev) {
			return;
		}
		const [forkPoint, ...more] = await repository.jj.getCommits(`fork_point((${base}) | ${headRev})`);
		if (!forkPoint || more.length > 0) {
			window.showErrorMessage(l10n.t('jj: {0} and {1} have no single common ancestor.', base, head ? shortId(head.changeId) : '@'));
			return;
		}
		const changes = await repository.jj.getChangesBetween(forkPoint.commitId, headRev);
		const title = head
			? l10n.t('{0} since {1} ({2})', shortId(head.changeId), base, shortId(forkPoint.changeId))
			: l10n.t('Since {0} ({1})', base, shortId(forkPoint.changeId));
		await openChanges(repository, title, changes, forkPoint.commitId, head?.commitId);
	}

	private async pickDiffBase(repository: Repository): Promise<string | undefined> {
		type Pick = QuickPickItem & { revset?: string };
		const bookmarks = repository.log.commits
			.filter(c => !c.currentWorkingCopy && c.bookmarks.length > 0)
			.flatMap(c => c.bookmarks.map(b => ({ label: b, description: changeTitle(c), revset: JSON.stringify(b) })));
		const last = this.lastDiffBase.get(repository.root);
		const picks: Pick[] = [
			...(last && last !== 'trunk()' ? [{ label: last, description: l10n.t('last used'), revset: last }] : []),
			{ label: 'trunk()', description: repository.sync.trunk ?? l10n.t('the main bookmark of the default remote'), revset: 'trunk()' },
			...(bookmarks.length ? [{ label: l10n.t('Bookmarks'), kind: QuickPickItemKind.Separator }, ...bookmarks] : []),
			{ label: '', kind: QuickPickItemKind.Separator },
			{ label: l10n.t('$(edit) Revset…') },
		];
		const pick = await window.showQuickPick(picks, { placeHolder: l10n.t('Show what changed since… (from where @ forked off it)'), matchOnDescription: true });
		if (!pick) {
			return undefined;
		}
		if (pick.revset) {
			return pick.revset;
		}
		return (await window.showInputBox({ prompt: l10n.t('Base revset'), value: last ?? 'trunk()' }))?.trim() || undefined;
	}

	// --- Workspaces (jj workspace) ------------------------------------------------------------

	/** Alt+J W / the status bar: open another workspace of this repository in a new window. */
	@command('jj.workspace.open', { repository: true })
	async openWorkspace(repository: Repository): Promise<void> {
		await repository.refresh();
		const current = repository.currentWorkspace;
		type Pick = QuickPickItem & { root?: string; add?: boolean };
		const picks: Pick[] = [
			...repository.workspaces.filter(w => w !== current).map(w => ({
				label: w.name,
				description: `${shortId(w.changeId)} ${firstLine(w.description) || l10n.t('(no description set)')}`,
				detail: w.root ?? l10n.t('(location unknown)'),
				root: w.root,
			})),
			{ label: l10n.t('$(add) Add Workspace…'), add: true },
		];
		const pick = await window.showQuickPick(picks, {
			placeHolder: current ? l10n.t('This window is workspace {0}. Open which workspace in a new window?', current.name) : l10n.t('Open which workspace in a new window?'),
		});
		if (pick?.add) {
			return this.addWorkspace(repository);
		}
		if (pick?.root) {
			await commands.executeCommand('vscode.openFolder', Uri.file(pick.root), { forceNewWindow: true });
		}
	}

	/** `jj workspace add`: a second working copy of the repository, next to this one by default. */
	@command('jj.workspace.add', { repository: true })
	async addWorkspace(repository: Repository): Promise<void> {
		const taken = new Set(repository.workspaces.map(w => w.name));
		const name = (await window.showInputBox({
			prompt: l10n.t('Name of the new jj workspace'),
			validateInput: v => !v.trim() ? l10n.t('Enter a name.') : taken.has(v.trim()) ? l10n.t('A workspace named {0} exists.', v.trim()) : undefined,
		}))?.trim();
		if (!name) {
			return;
		}
		const suggested = path.join(path.dirname(repository.root), `${path.basename(repository.root)}-${name}`);
		const destination = (await window.showInputBox({
			prompt: l10n.t('Folder for workspace {0} (must not exist yet, or be empty)', name),
			value: suggested,
			valueSelection: [path.dirname(suggested).length + 1, suggested.length],
		}))?.trim();
		if (!destination) {
			return;
		}
		await this.ui.withProgress(l10n.t('Adding workspace…'), () => repository.run(jj => jj.addWorkspace(path.resolve(repository.root, destination), name)));
		const open = l10n.t('Open in New Window');
		if (await window.showInformationMessage(l10n.t('Added jj workspace {0}, with a new change on top of @\'s parent.', name), open) === open) {
			await commands.executeCommand('vscode.openFolder', Uri.file(path.resolve(repository.root, destination)), { forceNewWindow: true });
		}
	}

	/** `jj workspace forget`: stop tracking another workspace; its folder stays on disk. */
	@command('jj.workspace.forget', { repository: true })
	async forgetWorkspace(repository: Repository): Promise<void> {
		await repository.refresh();
		const current = repository.currentWorkspace;
		const others = repository.workspaces.filter(w => w !== current);
		if (others.length === 0) {
			window.showInformationMessage(l10n.t('This repository has no other jj workspaces.'));
			return;
		}
		const pick = await window.showQuickPick(others.map(w => ({ label: w.name, description: w.root, workspace: w })), { placeHolder: l10n.t('Forget which jj workspace?') });
		if (!pick || !await this.ui.confirm(l10n.t('Forget jj workspace {0}?', pick.workspace.name), l10n.t('Forget'),
			l10n.t('jj stops tracking it; its folder and files stay on disk (delete them yourself). Its working-copy change stays too, unless it is empty. This can be undone with jj: Undo.'))) {
			return;
		}
		await this.ui.mutate(repository, l10n.t('Forgetting workspace…'), jj => jj.forgetWorkspace(pick.workspace.name), l10n.t('Forgot jj workspace {0}.', pick.workspace.name));
	}

	/** `jj workspace update-stale`, also offered automatically when a refresh finds @ stale. */
	@command('jj.workspace.updateStale', { repository: true })
	async updateStale(repository: Repository): Promise<void> {
		await this.ui.withProgress(l10n.t('Updating working copy…'), () => repository.run(jj => jj.updateStale()));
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
		await this.ui.mutate(repository, l10n.t('Discarding…'), jj => jj.restore(commitId, paths(resources)), l10n.t('Discarded changes to {0}.', what));
	}

	@command('jj.squash')
	async squash(resource: Resource, selection?: Resource[]): Promise<void> {
		const { repository, resources } = selected(resource, selection);
		await this.ui.mutate(repository, l10n.t('Moving to parent…'), jj => jj.squash('@', '@-', paths(resources)), l10n.t('Moved {0} file(s) into the parent change.', resources.length));
	}

	@command('jj.squashAll', { repository: true })
	async squashAll(repository: Repository): Promise<void> {
		await this.ui.mutate(repository, l10n.t('Moving to parent…'), jj => jj.squash('@', '@-', undefined), l10n.t('Moved all changes into the parent change.'));
	}

	@command('jj.unsquash')
	async unsquash(resource: Resource, selection?: Resource[]): Promise<void> {
		const { repository, resources } = selected(resource, selection);
		await this.ui.mutate(repository, l10n.t('Moving to working copy…'), jj => jj.squash('@-', '@', paths(resources)), l10n.t('Moved {0} file(s) into the working copy.', resources.length));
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
		const parents = node.selection.map(n => ref(n.commit));
		await this.ui.mutate(node.repository, l10n.t('Creating new change…'), jj => jj.new(parents));
	}

	/** Opens the full (multi-line) description in an editor tab; saving applies it. */
	@command('jj.change.describe')
	async describeChange(node: ChangeNode): Promise<void> {
		await this.descriptionEditor.open(node.repository, node.commit);
	}

	@command('jj.change.abandon')
	async abandonChange(node: ChangeNode): Promise<void> {
		const nodes = node.selection.filter(n => !n.commit.immutable);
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
		const sources = node.selection.map(n => n.commit);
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
		await this.bookmarks.setOn(node.repository, node.commit);
	}

	@command('jj.change.renameBookmark')
	async renameBookmark(node: ChangeNode): Promise<void> {
		await this.bookmarks.rename(node.repository, node.commit.bookmarks);
	}

	/** Alt+J M: move the nearest bookmarks behind your work up to it. */
	@command('jj.bookmark.advance', { repository: true })
	async advanceBookmarks(repository: Repository): Promise<void> {
		await this.bookmarks.advance(repository);
	}

	/** Alt+J K: every bookmark, its state against the remote, and what you can do with it. */
	@command('jj.bookmarks', { repository: true })
	async listBookmarks(repository: Repository): Promise<void> {
		await this.bookmarks.list(repository);
	}

	@command('jj.change.deleteBookmark')
	async deleteBookmark(node: ChangeNode): Promise<void> {
		const { bookmarks } = node.commit;
		const names = bookmarks.length === 1 ? bookmarks
			: (await window.showQuickPick(bookmarks, { canPickMany: true, placeHolder: l10n.t('Bookmarks to delete') }));
		if (names?.length) {
			await this.bookmarks.delete(node.repository, names);
		}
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
		// Nothing to push is often a bookmark left behind by `jj commit`: offer to advance it.
		await this.push(repository, {}, async nothing => {
			const advanced = await this.bookmarks.offerAdvanceAndPush(repository, nothing);
			if (advanced) {
				await this.push(repository, advanced);
			}
		});
	}

	@command('jj.change.push')
	async pushChange(node: ChangeNode): Promise<void> {
		const commits = node.selection.map(n => n.commit);
		if (commits.length === 1 && commits[0].bookmarks.length === 0) {
			// One change without a bookmark: move the one behind it, name one, or push-<id>.
			const target = await this.bookmarks.pushTargetFor(node.repository, commits[0]);
			return target && this.push(node.repository, target);
		}
		// Push existing bookmarks as they are; give bookmark-less changes a push-<id> bookmark.
		const bookmarks = commits.flatMap(c => c.bookmarks);
		const changes = commits.filter(c => c.bookmarks.length === 0).map(ref);
		await this.push(node.repository, { bookmarks, changes });
	}

	/**
	 * Dry run first and show exactly what would be pushed, then push on confirmation.
	 * `whenNothing` gets jj's message when there is nothing to push (default: show it).
	 */
	private async push(repository: Repository, target: PushTarget, whenNothing = async (message: string) => { window.showInformationMessage(message); }): Promise<void> {
		await workspace.saveAll(false);
		const plan = await this.ui.withProgress(l10n.t('Checking what to push…'), () => repository.jj.gitPush(target, true));
		if (plan.changes.length === 0) {
			return whenNothing(plan.notes.join('\n') || l10n.t('Nothing to push.'));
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
		const summary = l10n.t('Pushed: {0}', result.changes.join(' · ') || l10n.t('done'));
		// The git host's link for opening a pull / merge request for the pushed bookmark.
		const prLink = result.links.find(isPullRequestLink);
		if (prLink) {
			const create = l10n.t('Create Pull Request');
			if (await window.showInformationMessage(summary, create) === create) {
				await env.openExternal(Uri.parse(prLink));
			}
		} else {
			window.setStatusBarMessage(`$(cloud-upload) ${summary}`, 6000);
		}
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
		await this.gerrit.upload(node.repository, node.selection.map(n => ref(n.commit)));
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
	 * Resolve conflicted files in @, each the way its conflict allows (see conflictKind): two
	 * text files in the merge editor, a binary file or a deletion by keeping one side, 3+ sides
	 * by editing the conflict markers, a symlink or directory on disk.
	 */
	@command('jj.resolve')
	async resolve(resource: Resource, selection?: Resource[]): Promise<void> {
		const resources = (selection ?? [resource]).filter(r => r.change.conflict);
		if (resources.length === 0) {
			return;
		}
		const kinds = new Map(resources.map(r => [r, this.conflictKind(r)]));
		const merges = resources.filter(r => kinds.get(r) === 'merge');
		if (merges.length > 0) {
			await this.resolveInMergeEditor(merges);
		}
		for (const r of resources) {
			switch (kinds.get(r)) {
				case 'pickSide': await this.keepConflictSide(r); break;
				case 'markers': await this.resolveWithMarkers(r); break;
				case 'onDisk': await this.resolveOnDisk(r); break;
			}
		}
	}

	/** Resolve a 2-sided conflict by keeping one side as it is. */
	@command('jj.resolveKeepSide')
	async keepConflictSide(resource: Resource): Promise<void> {
		const conflict = resource.repository.conflicts.get(resource.change.path);
		if (!conflict) {
			return;
		}
		const kind = this.conflictKind(resource);
		if (kind === 'markers' || kind === 'onDisk') {
			return kind === 'markers' ? this.resolveWithMarkers(resource) : this.resolveOnDisk(resource);
		}
		const name = path.basename(conflict.path);
		const content = this.readConflictFile(resource);
		const labels = conflictSideLabels(content?.toString('utf8') ?? '');
		const binary = isBinary(content);
		const items = conflict.sides.map((side, i) => ({
			label: labels?.length === 2 ? l10n.t('Keep "{0}"', labels[i]) : l10n.t('Keep Side {0}', i + 1),
			// Which side is the deletion is unknown when the sides are unordered (jj 0.44).
			description: side === 'absent' && !conflict.unordered ? l10n.t('deletes {0}', name) : binary ? l10n.t('binary file') : undefined,
			side: i as 0 | 1,
		}));
		const pick = await window.showQuickPick(items, {
			title: l10n.t('Resolve {0}', name),
			placeHolder: conflict.sides.includes('absent')
				? l10n.t('One side changed {0} and the other deleted it. Which do you keep?', name)
				: l10n.t('Which side of {0} do you keep?', name),
		});
		if (pick) {
			await this.ui.mutate(resource.repository, l10n.t('Resolving {0}…', name), jj => jj.keepConflictSide(conflict.path, pick.side));
			window.setStatusBarMessage(l10n.t('$(check) Resolved {0}', name), 5000);
		}
	}

	private conflictKind(resource: Resource): ConflictKind {
		const conflict = resource.repository.conflicts.get(resource.change.path);
		// Not listed (yet): the merge editor, as before; jj reports whatever is wrong.
		return conflict ? conflictKind(conflict, isBinary(this.readConflictFile(resource))) : 'merge';
	}

	/** The working-copy file with jj's conflict markers, or undefined if it is not a file. */
	private readConflictFile(resource: Resource): Buffer | undefined {
		try {
			return fs.readFileSync(resource.resourceUri.fsPath);
		} catch {
			return undefined;
		}
	}

	/** jj can't hand 3+-sided conflicts to a merge tool; it marks the file resolved once its markers are gone. */
	private async resolveWithMarkers(resource: Resource): Promise<void> {
		const name = path.basename(resource.change.path);
		const sides = resource.repository.conflicts.get(resource.change.path)?.sides.length ?? 3;
		await window.showTextDocument(resource.resourceUri, { preview: false });
		void window.showInformationMessage(l10n.t('{0} has a {1}-sided conflict, which the merge editor can\'t show. Edit the text between the conflict markers into the result and remove the markers; jj marks the file resolved once they are gone. To delete the file instead, delete it.', name, sides));
	}

	/** A symlink, directory or submodule is involved: jj resolves to whatever is on disk. */
	private async resolveOnDisk(resource: Resource): Promise<void> {
		const name = path.basename(resource.change.path);
		await commands.executeCommand('revealInExplorer', resource.resourceUri);
		void window.showInformationMessage(l10n.t('{0} has a conflict involving a symlink, directory or submodule, which jj can\'t merge. Make {0} on disk what it should be (replace it, or delete it); jj records that as the resolution.', name));
	}

	/**
	 * Resolve conflicted files in VS Code's 3-way merge editor: `jj resolve` runs
	 * `code --wait --merge left right base output`, which opens the merge editor in this window
	 * and returns when the merge is completed (or the editor is closed).
	 */
	private async resolveInMergeEditor(resources: Resource[]): Promise<void> {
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
			return repository.run(jj => jj.resolveWith(program, args, paths(resources), abort.signal));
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

/** Git's heuristic: a NUL byte in the first 8000 bytes. */
function isBinary(content: Buffer | undefined): boolean {
	return !!content && content.subarray(0, 8000).includes(0);
}

function paths(resources: Resource[]): string[] {
	return resources.flatMap(r => changePaths(r.change));
}
