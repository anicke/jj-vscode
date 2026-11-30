/*---------------------------------------------------------------------------------------------
 *  Line diff producing VS Code's LineChange shape (the same one quick diff and the git
 *  extension's staging helpers use), so staging.ts can be reused unchanged.
 *
 *  Conventions (1-based lines):
 *   - modification: both ranges set
 *   - insertion:    originalEndLineNumber = 0, originalStartLineNumber = line it follows
 *   - deletion:     modifiedEndLineNumber = 0, modifiedStartLineNumber = line it follows
 *
 *  Free of `vscode` imports (unit tested in Node).
 *--------------------------------------------------------------------------------------------*/

import { diffLines } from 'diff';

export interface LineChange {
	readonly originalStartLineNumber: number;
	readonly originalEndLineNumber: number;
	readonly modifiedStartLineNumber: number;
	readonly modifiedEndLineNumber: number;
}

export function computeLineChanges(original: string, modified: string): LineChange[] {
	const result: LineChange[] = [];
	let o = 1; // next line in original
	let m = 1; // next line in modified
	let removed = 0;
	let added = 0;

	const flush = () => {
		if (removed > 0 && added > 0) {
			result.push({ originalStartLineNumber: o, originalEndLineNumber: o + removed - 1, modifiedStartLineNumber: m, modifiedEndLineNumber: m + added - 1 });
		} else if (removed > 0) {
			result.push({ originalStartLineNumber: o, originalEndLineNumber: o + removed - 1, modifiedStartLineNumber: m - 1, modifiedEndLineNumber: 0 });
		} else if (added > 0) {
			result.push({ originalStartLineNumber: o - 1, originalEndLineNumber: 0, modifiedStartLineNumber: m, modifiedEndLineNumber: m + added - 1 });
		}
		o += removed;
		m += added;
		removed = added = 0;
	};

	for (const part of diffLines(normalizeEol(original), normalizeEol(modified))) {
		const count = part.count ?? 0;
		if (part.removed) {
			removed += count;
		} else if (part.added) {
			added += count;
		} else {
			flush();
			o += count;
			m += count;
		}
	}
	flush();
	return result;
}

/** Compare by lines, not line endings (the document's EOLs are preserved when applying). */
function normalizeEol(text: string): string {
	return text.replace(/\r\n/g, '\n');
}
