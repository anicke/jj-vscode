/*---------------------------------------------------------------------------------------------
 *  Messages between the extension (graphView.ts) and the graph webview (webview/graph.ts).
 *  Pure types: imported by both sides.
 *--------------------------------------------------------------------------------------------*/

import { shortId } from '../format';
import type { FileStatus } from '../status';
import { REBASE_MODE_FLAG, REBASE_PLACEMENT_FLAG, type RebaseOp } from './rebase';

export interface GraphCommit {
	/** Commit id (graph node id; parents refer to these). */
	id: string;
	changeId: string;
	/** Shortest unique prefix of changeId (highlighted, like jj log). */
	changeIdPrefix: string;
	parents: string[];
	/** Shown ancestors reached through commits outside the graph (drawn dashed). */
	elidedParents: string[];
	/** First line of the description. */
	description: string;
	/** The rest of the description, trimmed (for the hover). */
	body: string;
	author: string;
	authorEmail: string;
	timestamp: string;
	bookmarks: string[];
	/** Remote bookmarks whose local bookmark is elsewhere or absent (`name@remote`). */
	remoteBookmarks: string[];
	wc: boolean;
	immutable: boolean;
	conflict: boolean;
	empty: boolean;
	divergent: boolean;
	root: boolean;
	gerritChangeId: string;
	/** The description carries the Change-Id trailer (so the body shows it). */
	hasChangeIdTrailer: boolean;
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

/** The jj command a rebase op corresponds to (for labels; ids shortened). */
export function rebaseCommand(op: RebaseOp, changeIdOf: (commitId: string) => string): string {
	return ['jj rebase', ...op.sources.map(s => `${REBASE_MODE_FLAG[op.mode]} ${shortId(changeIdOf(s))}`),
		`${REBASE_PLACEMENT_FLAG[op.placement]} ${shortId(changeIdOf(op.target))}`].join(' ');
}
