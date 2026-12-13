/*---------------------------------------------------------------------------------------------
 *  Messages between the extension (graphView.ts) and the graph webview (webview/graph.ts).
 *  Pure types: imported by both sides.
 *--------------------------------------------------------------------------------------------*/

import type { FileStatus } from '../status';
import { REBASE_MODE_FLAG, REBASE_PLACEMENT_FLAG, type RebaseOp } from './layout';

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

/** A changed file (the same shape as JjFileChange). */
export interface GraphFile {
	path: string;
	/** Differs from `path` for renames and copies. */
	source: string;
	status: FileStatus;
	conflict: boolean;
}

export type ToWebview =
	| {
		type: 'state';
		repoRoot: string;
		commits: GraphCommit[];
		/** Change ids to flash briefly (e.g. just rebased). */
		highlight: string[];
	}
	| { type: 'files'; id: string; files: GraphFile[] };

export type FromWebview =
	| { type: 'ready' }
	| { type: 'select'; ids: string[] }
	| { type: 'expand'; id: string }
	| { type: 'openFile'; id: string; file: GraphFile }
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
	return ['jj rebase', ...op.sources.map(s => `${REBASE_MODE_FLAG[op.mode]} ${short(changeIdOf(s))}`),
		`${REBASE_PLACEMENT_FLAG[op.placement]} ${short(changeIdOf(op.target))}`].join(' ');
}
