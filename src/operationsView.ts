/*---------------------------------------------------------------------------------------------
 *  "jj Operations" tree view: the op log, with undo/redo state marked.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, Event, EventEmitter, MarkdownString, ThemeColor, ThemeIcon, TreeDataProvider, TreeItem, TreeItemCollapsibleState, window, workspace, l10n } from 'vscode';
import * as path from 'path';
import { JjOperation } from './jj';
import { Model } from './model';
import { Repository } from './repository';
import { operationLabel } from './undoStack';
import { fromNow } from './format';
import { dispose } from './util';

export class OperationNode {
	constructor(readonly repository: Repository, readonly operation: JjOperation) { }
}

type Node = Repository | OperationNode;

export class OperationsView implements TreeDataProvider<Node>, Disposable {

	private _onDidChangeTreeData = new EventEmitter<Node | undefined>();
	readonly onDidChangeTreeData: Event<Node | undefined> = this._onDidChangeTreeData.event;

	private disposables: Disposable[] = [];

	constructor(private readonly model: Model) {
		const refresh = () => this._onDidChangeTreeData.fire(undefined);
		this.disposables.push(
			window.createTreeView('jj.operations', { treeDataProvider: this }),
			model.onDidOpenRepository(refresh),
			model.onDidCloseRepository(refresh),
			model.onDidChangeRepository(refresh),
			workspace.onDidChangeConfiguration(e => e.affectsConfiguration('jj.operations') && refresh()),
		);
	}

	getChildren(element?: Node): Node[] {
		if (!element) {
			const repositories = this.model.repositories;
			// Only group by repository when there is more than one.
			return repositories.length === 1 ? this.operationsOf(repositories[0]) : repositories;
		}
		return element instanceof Repository ? this.operationsOf(element) : [];
	}

	private operationsOf(repository: Repository): OperationNode[] {
		const showSnapshots = workspace.getConfiguration('jj').get<boolean>('operations.showSnapshots', false);
		return repository.operations
			.filter(op => showSnapshots || !op.isSnapshot)
			.map(op => new OperationNode(repository, op));
	}

	getTreeItem(element: Node): TreeItem {
		if (element instanceof Repository) {
			const item = new TreeItem(path.basename(element.root), TreeItemCollapsibleState.Expanded);
			item.iconPath = new ThemeIcon('repo');
			item.tooltip = element.root;
			return item;
		}

		const { operation: op, repository } = element;
		const undoState = repository.undoState;
		const isUndone = undoState.undone.has(op.id);
		const isUndoTarget = undoState.undoTarget?.last.id === op.id;
		const isRoot = op.parents.length === 0;

		const item = new TreeItem(operationLabel(op), TreeItemCollapsibleState.None);
		item.id = `${repository.root}:${op.id}`;
		item.description = [
			fromNow(op.time.end, (m, ...a) => l10n.t(m, ...a)),
			isUndone ? l10n.t('undone') : undefined,
			isUndoTarget ? l10n.t('← undo') : undefined,
		].filter(Boolean).join(' · ');
		item.iconPath = op.isSnapshot ? new ThemeIcon('device-camera', new ThemeColor('disabledForeground'))
			: isUndone ? new ThemeIcon('debug-step-back', new ThemeColor('disabledForeground'))
				: new ThemeIcon('history');
		item.tooltip = new MarkdownString()
			.appendCodeblock(operationLabel(op), 'shell')
			.appendMarkdown(`\n${op.description}\n\n\`${op.id.slice(0, 12)}\` · ${new Date(op.time.end).toLocaleString()}`);
		// `operation` items can be reverted; root and snapshot ops only restored to.
		item.contextValue = isRoot ? 'operation-root' : op.isSnapshot ? 'operation-snapshot' : 'operation';
		item.command = { command: 'jj.op.show', title: l10n.t('Show Operation'), arguments: [element] };
		return item;
	}

	dispose(): void {
		this.disposables = dispose(this.disposables);
	}
}
