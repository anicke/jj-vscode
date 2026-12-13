/*---------------------------------------------------------------------------------------------
 *  "jj Changes" as a plain list (`"jj.changesView": "list"`; the default is the graph,
 *  graphView.ts): `jj log` as a tree of changes, each expandable to its files.
 *
 *  Dragging changes onto another change rebases them (the drop opens a quick pick of rebase
 *  modes, each showing the exact jj command), via the stable TreeDragAndDropController API.
 *
 *  ChangeNode / ChangeFileNode are also the argument type of the change commands, whichever
 *  view they come from.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import {
	CancellationToken, commands, DataTransfer, DataTransferItem, Disposable, Event, EventEmitter, MarkdownString,
	ThemeColor, ThemeIcon, TreeDataProvider, TreeDragAndDropController, TreeItem, TreeItemCollapsibleState, TreeView,
	Uri, window, l10n,
} from 'vscode';
import { JjCommit, JjFileChange } from './jj';
import { Model } from './model';
import { Repository } from './repository';
import { baseRev, diffSides, DiffSides } from './uri';
import { statusLetter } from './status';
import { firstLine, shortId } from './format';
import { dispose } from './util';

export class ChangeNode {
	/** `origin` tells commands which view's selection applies. */
	constructor(readonly repository: Repository, readonly commit: JjCommit, readonly origin: 'list' | 'graph' = 'list') { }
}

export class ChangeFileNode {
	constructor(readonly repository: Repository, readonly commit: JjCommit, readonly change: JjFileChange) { }

	get uri(): Uri {
		return Uri.file(path.join(this.repository.root, this.change.path));
	}

	/** Left and right side of this file's diff within the change. */
	get diffUris(): DiffSides {
		const { commit } = this;
		// The working-copy change is the file on disk, so the diff is editable.
		return diffSides(this.repository.root, this.change, commit.root ? undefined : baseRev(commit), commit.currentWorkingCopy ? undefined : commit.commitId);
	}
}

type Node = Repository | ChangeNode | ChangeFileNode;

const MIME = 'application/vnd.code.tree.jj.changes';

export class ChangesView implements TreeDataProvider<Node>, TreeDragAndDropController<Node>, Disposable {

	readonly dragMimeTypes = [MIME];
	readonly dropMimeTypes = [MIME];

	private _onDidChangeTreeData = new EventEmitter<Node | undefined>();
	readonly onDidChangeTreeData: Event<Node | undefined> = this._onDidChangeTreeData.event;

	private readonly treeView: TreeView<Node>;
	private disposables: Disposable[] = [];

	constructor(private readonly model: Model) {
		this.treeView = window.createTreeView('jj.changes', {
			treeDataProvider: this,
			dragAndDropController: this,
			canSelectMany: true,
			showCollapseAll: true,
		});
		const refresh = () => this._onDidChangeTreeData.fire(undefined);
		this.disposables.push(
			this.treeView,
			model.onDidOpenRepository(refresh),
			model.onDidCloseRepository(refresh),
			// Also fires after a jj.log.* setting change (the refresh it triggers is forced).
			model.onDidChangeRepository(refresh),
		);
	}

	get selectedChanges(): ChangeNode[] {
		return this.treeView.selection.filter((n): n is ChangeNode => n instanceof ChangeNode);
	}

	/** The selected changes, or just `node` if it is not part of the selection. */
	selectionFor(node: ChangeNode): ChangeNode[] {
		const selected = this.selectedChanges;
		return selected.some(n => n.commit.commitId === node.commit.commitId) ? selected : [node];
	}

	// --- Data -------------------------------------------------------------------------------

	async getChildren(element?: Node): Promise<Node[]> {
		if (!element) {
			const repositories = this.model.repositories;
			return repositories.length === 1 ? this.changesOf(repositories[0]) : repositories;
		}
		if (element instanceof Repository) {
			return this.changesOf(element);
		}
		if (element instanceof ChangeNode) {
			const changes = await element.repository.jj.getChanges(element.commit.commitId);
			return changes.map(c => new ChangeFileNode(element.repository, element.commit, c));
		}
		return [];
	}

	/** Commit id → index in `log`, built once per log (each refresh makes a new array). */
	private positions = new WeakMap<readonly JjCommit[], Map<string, number>>();

	private positionsIn(log: readonly JjCommit[]): Map<string, number> {
		let positions = this.positions.get(log);
		if (!positions) {
			positions = new Map(log.map((c, i) => [c.commitId, i]));
			this.positions.set(log, positions);
		}
		return positions;
	}

	private changesOf(repository: Repository): ChangeNode[] {
		return repository.log.map(c => new ChangeNode(repository, c));
	}

	getTreeItem(element: Node): TreeItem {
		if (element instanceof Repository) {
			const item = new TreeItem(path.basename(element.root), TreeItemCollapsibleState.Expanded);
			item.iconPath = new ThemeIcon('repo');
			return item;
		}
		if (element instanceof ChangeFileNode) {
			return this.fileItem(element);
		}
		return this.changeItem(element);
	}

	private changeItem(node: ChangeNode): TreeItem {
		const { commit, repository } = node;
		const log = repository.log;
		const positions = this.positionsIn(log);
		const next = log[(positions.get(commit.commitId) ?? -2) + 1];

		const title = firstLine(commit.description) || l10n.t('(no description set)');
		const item = new TreeItem(commit.empty && !commit.root ? `${title} ${l10n.t('(empty)')}` : title,
			commit.root ? TreeItemCollapsibleState.None : TreeItemCollapsibleState.Collapsed);
		item.id = `${repository.root}:${commit.commitId}`;

		// A minimal graph hint in a flat list: say where a change's parent is, unless it is the
		// next row (the common case in a linear stack).
		const parentHint = commit.parents.length > 1 ? l10n.t('merge')
			: commit.parents.length === 1 && next && next.commitId !== commit.parents[0]
				? `↳ ${shortId(log[positions.get(commit.parents[0]) ?? -1]?.changeId ?? commit.parents[0])}`
				: undefined;
		item.description = [
			shortId(commit.changeId),
			...commit.bookmarkLabels,
			// Remote bookmarks are only worth showing when the local one is elsewhere (or absent).
			...commit.remoteBookmarks.filter(r => !commit.bookmarks.includes(r.slice(0, r.lastIndexOf('@')))),
			commit.divergent ? l10n.t('divergent') : undefined,
			parentHint,
		].filter(Boolean).join('  ');

		item.iconPath = commit.conflict ? new ThemeIcon('warning', new ThemeColor('jjDecoration.conflictingResourceForeground'))
			: commit.currentWorkingCopy ? new ThemeIcon('circle-large-filled', new ThemeColor('charts.green'))
				: commit.root ? new ThemeIcon('root-folder')
					: commit.immutable ? new ThemeIcon('lock-small')
						: commit.parents.length > 1 ? new ThemeIcon('git-merge')
							: new ThemeIcon('circle-large-outline');

		const tooltip = new MarkdownString(undefined, true);
		tooltip.appendMarkdown(`**${shortId(commit.changeId)}** \`${shortId(commit.commitId)}\``);
		if (commit.bookmarkLabels.length || commit.remoteBookmarks.length) {
			tooltip.appendMarkdown(` · $(bookmark) ${[...commit.bookmarkLabels, ...commit.remoteBookmarks].join(', ')}`);
		}
		tooltip.appendMarkdown(`\n\n${commit.author.name} <${commit.author.email}> · ${new Date(commit.author.timestamp).toLocaleString()}\n\n`);
		tooltip.appendText(commit.description || l10n.t('(no description set)'));
		if (commit.immutable) {
			tooltip.appendMarkdown(`\n\n$(lock) ${l10n.t('immutable')}`);
		}
		if (commit.conflict) {
			tooltip.appendMarkdown(`\n\n$(warning) ${l10n.t('has conflicts')}`);
		}
		item.tooltip = tooltip;

		// Space-separated flags, matched with regexes in package.json `when` clauses.
		item.contextValue = ['change',
			commit.immutable ? 'immutable' : 'mutable',
			commit.currentWorkingCopy ? 'wc' : '',
			commit.parents.length === 1 ? 'singleParent' : '',
			commit.bookmarks.length ? 'bookmarked' : '',
			commit.conflict ? 'conflict' : '',
		].filter(Boolean).join(' ');
		return item;
	}

	private fileItem(node: ChangeFileNode): TreeItem {
		const item = new TreeItem(node.uri, TreeItemCollapsibleState.None);
		const dir = path.dirname(node.change.path);
		item.description = `${dir === '.' ? '' : dir}  ${statusLetter(node.change)}`.trim();
		item.contextValue = 'changeFile';
		item.command = { command: 'jj.change.openFile', title: l10n.t('Open Changes'), arguments: [node] };
		return item;
	}

	// --- Drag and drop ----------------------------------------------------------------------

	handleDrag(sources: readonly Node[], dataTransfer: DataTransfer): void {
		const changes = sources.filter((n): n is ChangeNode => n instanceof ChangeNode);
		if (changes.length > 0) {
			dataTransfer.set(MIME, new DataTransferItem(changes));
		}
	}

	async handleDrop(target: Node | undefined, dataTransfer: DataTransfer, _token: CancellationToken): Promise<void> {
		const sources = dataTransfer.get(MIME)?.value as ChangeNode[] | undefined;
		if (!sources?.length || !(target instanceof ChangeNode)) {
			return;
		}
		await commands.executeCommand('jj.change.rebaseOnto', sources, target);
	}

	dispose(): void {
		this.disposables = dispose(this.disposables);
	}
}

