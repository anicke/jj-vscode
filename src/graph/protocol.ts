/*---------------------------------------------------------------------------------------------
 *  Messages between the extension (graphView.ts) and the graph webview (webview/graph.ts).
 *  Pure types: imported by both sides.
 *--------------------------------------------------------------------------------------------*/

import type { RebaseOp } from './layout';

export interface GraphCommit {
	/** Commit id (graph node id; parents refer to these). */
	id: string;
	changeId: string;
	/** Shortest unique prefix of changeId (highlighted, like jj log). */
	changeIdPrefix: string;
	parents: string[];
	/** Shown ancestors reached through commits outside the graph (drawn dashed). */
	elidedParents: string[];
	description: string;
	author: string;
	timestamp: string;
	bookmarks: string[];
	remoteBookmarks: string[];
	wc: boolean;
	immutable: boolean;
	conflict: boolean;
	empty: boolean;
	divergent: boolean;
	root: boolean;
	gerritChangeId: string;
}

export interface GraphFile {
	path: string;
	status: 'modified' | 'added' | 'removed' | 'copied' | 'renamed';
	conflict: boolean;
}

export type ToWebview =
	| {
		type: 'state';
		repoRoot: string;
		repositories: { root: string; name: string }[];
		commits: GraphCommit[];
		/** Change ids to flash briefly (e.g. just rebased). */
		highlight: string[];
	}
	| { type: 'files'; id: string; files: GraphFile[] };

export type FromWebview =
	| { type: 'ready' }
	| { type: 'selectRepository'; root: string }
	| { type: 'select'; ids: string[] }
	| { type: 'expand'; id: string }
	| { type: 'openFile'; id: string; path: string }
	| { type: 'showDiff'; id: string }
	| { type: 'rebase'; op: RebaseOp }
	| { type: 'move'; id: string; direction: 'up' | 'down' }
	| { type: 'undo' }
	| { type: 'redo' };

/** Short display form of an id, as elsewhere in the extension. */
export function short(id: string): string {
	return id.slice(0, 8);
}

/** The jj command a rebase op corresponds to (for labels; ids shortened). */
export function rebaseCommand(op: RebaseOp, changeIdOf: (commitId: string) => string): string {
	const modeFlag = { revision: '-r', source: '-s', branch: '-b' }[op.mode];
	const placeFlag = { onto: '-o', after: '-A', before: '-B' }[op.placement];
	return ['jj rebase', ...op.sources.map(s => `${modeFlag} ${short(changeIdOf(s))}`), `${placeFlag} ${short(changeIdOf(op.target))}`].join(' ');
}
