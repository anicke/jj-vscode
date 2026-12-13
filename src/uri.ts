/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See THIRD_PARTY_LICENSE-vscode.txt in the project root.
 *
 *  Adapted from microsoft/vscode extensions/git/src/uri.ts for the `jj:` scheme.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import { Uri } from 'vscode';

export const JJ_SCHEME = 'jj';

export interface JjUriParams {
	/** Absolute file system path of the file. */
	path: string;
	/**
	 * A commit id; `parents:<commitId>` for the auto-merged tree of that commit's parents (the
	 * diff base of a merge); or the symbolic `@-` (the base of @, resolved at read time).
	 */
	rev: string;
}

export function isJjUri(uri: Uri): boolean {
	return uri.scheme === JJ_SCHEME;
}

export function fromJjUri(uri: Uri): JjUriParams {
	return JSON.parse(uri.query);
}

export interface JjUriOptions {
	/**
	 * As a mitigation for extensions like ESLint showing warnings and errors for jj URIs, the
	 * quick diff original resource gets a `.jj` extension (mirrors upstream's `.git`).
	 */
	replaceFileExtension?: boolean;
}

export const PARENTS_PREFIX = 'parents:';

/** The diff base of a commit: its parent's commit id, or the merged parents tree of a merge. */
export function baseRev(commit: { commitId: string; parents: string[] }): string {
	return commit.parents.length === 1 ? commit.parents[0] : `${PARENTS_PREFIX}${commit.commitId}`;
}

export interface DiffSides {
	left: Uri | undefined;
	right: Uri | undefined;
}

/**
 * The two sides of a changed file's diff. `before`: the revision of the left side (undefined:
 * none). `after`: the revision of the right side (undefined: the file on disk, editable).
 * Added files have no left side, removed ones no right side.
 */
export function diffSides(root: string, change: { path: string; source: string; status: string }, before: string | undefined, after: string | undefined): DiffSides {
	const file = Uri.file(path.join(root, change.path));
	return {
		left: change.status === 'added' || !before ? undefined : toJjUri(Uri.file(path.join(root, change.source)), before),
		right: change.status === 'removed' ? undefined : after ? toJjUri(file, after) : file,
	};
}

export function toJjUri(uri: Uri, rev: string, options: JjUriOptions = {}): Uri {
	const params: JjUriParams = { path: uri.fsPath, rev };
	const path = options.replaceFileExtension ? `${uri.path}.jj` : uri.path;
	return uri.with({ scheme: JJ_SCHEME, path, query: JSON.stringify(params) });
}
