/*---------------------------------------------------------------------------------------------
 *  File status letters, shared by the Source Control view, Explorer decorations, the list and
 *  the graph webview. Pure (no Node or VS Code imports), so the webview can bundle it.
 *--------------------------------------------------------------------------------------------*/

export type FileStatus = 'modified' | 'added' | 'removed' | 'copied' | 'renamed';

const LETTERS: Record<FileStatus, string> = { modified: 'M', added: 'A', removed: 'D', renamed: 'R', copied: 'C' };

/** M / A / D / R / C, or `!` for a conflicted file. */
export function statusLetter(file: { status: FileStatus; conflict: boolean }): string {
	return file.conflict ? '!' : LETTERS[file.status];
}
