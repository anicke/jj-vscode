/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See THIRD_PARTY_LICENSE-vscode.txt in the project root.
 *
 *  Adapted from microsoft/vscode extensions/git/src/uri.ts for the `jj:` scheme.
 *--------------------------------------------------------------------------------------------*/

import { Uri } from 'vscode';

export const JJ_SCHEME = 'jj';

export interface JjUriParams {
	/** Absolute file system path of the file. */
	path: string;
	/** A commit id, or the symbolic `@-` (resolved to the single parent of @ at read time). */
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

export function toJjUri(uri: Uri, rev: string, options: JjUriOptions = {}): Uri {
	const params: JjUriParams = { path: uri.fsPath, rev };
	const path = options.replaceFileExtension ? `${uri.path}.jj` : uri.path;
	return uri.with({ scheme: JJ_SCHEME, path, query: JSON.stringify(params) });
}
