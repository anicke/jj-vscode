/*---------------------------------------------------------------------------------------------
 *  The "jj Changes" graph: a WebviewView in the Source Control container. Renders `jj log` as
 *  a graph (webview/graph.ts) and turns webview actions into the extension's commands, so
 *  undo, notifications and conflict reporting are shared with the rest of the extension.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as path from 'path';
import { commands, Disposable, l10n, QuickPickItem, Uri, WebviewView, WebviewViewProvider, window } from 'vscode';
import { ChangeFileNode, ChangeNode } from './changesView';
import { FromWebview, GraphCommit, ToWebview } from './graph/protocol';
import { JjCommit } from './jj';
import { Model } from './model';
import { Repository } from './repository';
import { dispose, firstLine } from './util';

export class GraphView implements WebviewViewProvider, Disposable {

	static readonly viewId = 'jj.graph';

	private view: WebviewView | undefined;
	private repositoryRoot: string | undefined;
	private selected: string[] = [];
	private pendingHighlight: string[] = [];
	/** Set once the webview script has loaded and said hello (CSP and resource URIs work). */
	scriptLoaded = false;
	private disposables: Disposable[] = [];

	constructor(private readonly model: Model, private readonly extensionUri: Uri) {
		this.disposables.push(
			window.registerWebviewViewProvider(GraphView.viewId, this, { webviewOptions: { retainContextWhenHidden: true } }),
			model.onDidOpenRepository(() => this.postState()),
			model.onDidCloseRepository(() => this.postState()),
			model.onDidChangeRepository(r => r === this.repository && this.postState()),
		);
	}

	get repository(): Repository | undefined {
		const repositories = this.model.repositories;
		return repositories.find(r => r.root === this.repositoryRoot) ?? repositories[0];
	}

	resolveWebviewView(view: WebviewView): void {
		this.view = view;
		const scriptRoot = Uri.joinPath(this.extensionUri, 'dist', 'webview');
		view.webview.options = { enableScripts: true, localResourceRoots: [scriptRoot] };
		const nonce = crypto.randomBytes(16).toString('base64');
		const script = view.webview.asWebviewUri(Uri.joinPath(scriptRoot, 'graph.js'));
		view.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body><script nonce="${nonce}" src="${script}"></script></body>
</html>`;
		this.disposables.push(
			view.webview.onDidReceiveMessage((msg: FromWebview) => this.handleMessage(msg)),
			view.onDidDispose(() => { this.view = undefined; }),
		);
	}

	/** Changes for a command invoked from the graph: the selection if `node` is part of it. */
	selectionFor(node: ChangeNode): ChangeNode[] {
		const selected = this.selected.map(id => nodeFor(node.repository, id)).filter((n): n is ChangeNode => !!n);
		return selected.some(n => n.commit.commitId === node.commit.commitId) ? selected : [node];
	}

	/** Build a ChangeNode from a webview context-menu argument (`data-vscode-context`). */
	nodeFromContext(arg: unknown): ChangeNode | undefined {
		if (!arg || typeof arg !== 'object' || (arg as { webviewSection?: string }).webviewSection !== 'change') {
			return undefined;
		}
		const { repoRoot, commitId } = arg as { repoRoot: string; commitId: string };
		return nodeFor(this.model.repositories.find(r => r.root === repoRoot), commitId);
	}

	async handleMessage(msg: FromWebview): Promise<void> {
		const repository = this.repository;
		const node = (id: string) => nodeFor(repository, id);
		switch (msg.type) {
			case 'ready':
				this.scriptLoaded = true;
				this.postState();
				break;
			case 'select':
				this.selected = msg.ids;
				break;
			case 'expand': {
				const n = node(msg.id);
				if (n) {
					const files = await n.repository.jj.getChanges(n.commit.commitId);
					this.post({ type: 'files', id: msg.id, files: files.map(f => ({ path: f.path, status: f.status, conflict: f.conflict })) });
				}
				break;
			}
			case 'openFile': {
				const n = node(msg.id);
				const change = n && (await n.repository.jj.getChanges(n.commit.commitId)).find(f => f.path === msg.path);
				if (n && change) {
					await commands.executeCommand('jj.change.openFile', new ChangeFileNode(n.repository, n.commit, change));
				}
				break;
			}
			case 'showDiff': {
				const n = node(msg.id);
				if (n) {
					await commands.executeCommand('jj.change.showDiff', n);
				}
				break;
			}
			case 'rebase': {
				if (!repository) {
					break;
				}
				this.pendingHighlight = msg.op.sources.map(id => repository.log.find(c => c.commitId === id)?.changeId).filter((x): x is string => !!x);
				await commands.executeCommand('jj.change.rebaseDirect', repository, msg.op);
				break;
			}
			case 'move': {
				const n = node(msg.id);
				if (n) {
					await commands.executeCommand(msg.direction === 'up' ? 'jj.change.moveUp' : 'jj.change.moveDown', n);
				}
				break;
			}
			case 'undo':
			case 'redo':
				if (repository) {
					await commands.executeCommand(msg.type === 'undo' ? 'jj.undo' : 'jj.redo', repository.sourceControl);
				}
				break;
		}
	}

	/** The title bar's repository picker (shown with more than one repository), like the SCM Graph's. */
	async pickRepository(): Promise<void> {
		const current = this.repository;
		type Pick = QuickPickItem & { repository: Repository };
		const picks: Pick[] = this.model.repositories.map(r => ({ label: path.basename(r.root), description: r.root, repository: r }));
		// A QuickPick, not showQuickPick, so the shown repository starts out highlighted.
		const quickPick = window.createQuickPick<Pick>();
		quickPick.placeholder = l10n.t('Select a repository');
		quickPick.matchOnDescription = true;
		quickPick.items = picks;
		quickPick.activeItems = picks.filter(p => p.repository === current);
		const pick = await new Promise<Pick | undefined>(resolve => {
			quickPick.onDidAccept(() => resolve(quickPick.selectedItems[0]));
			quickPick.onDidHide(() => resolve(undefined));
			quickPick.show();
		});
		quickPick.dispose();
		if (pick && pick.repository !== current) {
			this.repositoryRoot = pick.repository.root;
			this.selected = [];
			this.postState();
		}
	}

	/** The state message for the current repository (also used by tests). */
	buildState(): ToWebview {
		const repository = this.repository;
		const highlight = this.pendingHighlight;
		this.pendingHighlight = [];
		return {
			type: 'state',
			repoRoot: repository?.root ?? '',
			commits: (repository?.log ?? []).map(toGraphCommit),
			highlight,
		};
	}

	private postState(): void {
		if (this.view) {
			// Which repository is shown, next to the view title, once there is a choice.
			const repository = this.repository;
			this.view.description = repository && this.model.repositories.length > 1 ? path.basename(repository.root) : undefined;
			this.post(this.buildState());
		}
	}

	private post(msg: ToWebview): void {
		void this.view?.webview.postMessage(msg);
	}

	dispose(): void {
		this.disposables = dispose(this.disposables);
	}
}

/** The commit `commitId` from a repository's log, as a graph ChangeNode. */
function nodeFor(repository: Repository | undefined, commitId: string): ChangeNode | undefined {
	const commit = repository?.log.find(c => c.commitId === commitId);
	return repository && commit ? new ChangeNode(repository, commit, 'graph') : undefined;
}

function toGraphCommit(c: JjCommit): GraphCommit {
	return {
		id: c.commitId,
		changeId: c.changeId,
		changeIdPrefix: c.changeIdPrefix,
		parents: c.parents,
		elidedParents: c.elidedParents,
		description: firstLine(c.description),
		author: c.author.name,
		timestamp: c.author.timestamp,
		bookmarks: c.bookmarkLabels,
		remoteBookmarks: c.remoteBookmarks,
		wc: c.currentWorkingCopy,
		immutable: c.immutable,
		conflict: c.conflict,
		empty: c.empty,
		divergent: c.divergent,
		root: c.root,
		gerritChangeId: c.gerritChangeId,
	};
}
