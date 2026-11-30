/*---------------------------------------------------------------------------------------------
 *  The "jj Changes" graph: a WebviewView in the Source Control container. Renders `jj log` as
 *  a graph (webview/graph.ts) and turns webview actions into the extension's commands, so
 *  undo, notifications and conflict reporting are shared with the rest of the extension.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as path from 'path';
import { commands, Disposable, Uri, WebviewView, WebviewViewProvider, window } from 'vscode';
import { ChangeFileNode, ChangeNode } from './changesView';
import { FromWebview, GraphCommit, ToWebview } from './graph/protocol';
import { JjCommit } from './jj';
import { Model } from './model';
import { Repository } from './repository';
import { dispose } from './util';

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
		const repository = node.repository;
		const selected = this.selected
			.map(id => repository.log.find(c => c.commitId === id))
			.filter((c): c is JjCommit => !!c)
			.map(c => new ChangeNode(repository, c, 'graph'));
		return selected.some(n => n.commit.commitId === node.commit.commitId) ? selected : [node];
	}

	/** Build a ChangeNode from a webview context-menu argument (`data-vscode-context`). */
	nodeFromContext(arg: unknown): ChangeNode | undefined {
		if (!arg || typeof arg !== 'object' || (arg as { webviewSection?: string }).webviewSection !== 'change') {
			return undefined;
		}
		const { repoRoot, commitId } = arg as { repoRoot: string; commitId: string };
		const repository = this.model.repositories.find(r => r.root === repoRoot);
		const commit = repository?.log.find(c => c.commitId === commitId);
		return repository && commit ? new ChangeNode(repository, commit, 'graph') : undefined;
	}

	async handleMessage(msg: FromWebview): Promise<void> {
		const repository = this.repository;
		const node = (id: string) => {
			const commit = repository?.log.find(c => c.commitId === id);
			return repository && commit ? new ChangeNode(repository, commit, 'graph') : undefined;
		};
		switch (msg.type) {
			case 'ready':
				this.scriptLoaded = true;
				this.postState();
				break;
			case 'selectRepository':
				this.repositoryRoot = msg.root;
				this.selected = [];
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

	/** The state message for the current repository (also used by tests). */
	buildState(): ToWebview {
		const repository = this.repository;
		const highlight = this.pendingHighlight;
		this.pendingHighlight = [];
		return {
			type: 'state',
			repoRoot: repository?.root ?? '',
			repoName: repository ? path.basename(repository.root) : '',
			repositories: this.model.repositories.map(r => ({ root: r.root, name: path.basename(r.root) })),
			commits: (repository?.log ?? []).map(toGraphCommit),
			highlight,
		};
	}

	private postState(): void {
		if (this.view) {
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

function toGraphCommit(c: JjCommit): GraphCommit {
	return {
		id: c.commitId,
		changeId: c.changeId,
		parents: c.parents,
		description: c.description.split('\n')[0],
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
