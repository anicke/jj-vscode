/*---------------------------------------------------------------------------------------------
 *  Finding jj repositories on disk (no VS Code imports, so the backend tests can use it).
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';

/** Walk up from `start` looking for a directory containing `.jj/`. */
export function findJjRoot(start: string): string | undefined {
	let dir = path.resolve(start);
	for (; ;) {
		try {
			if (fs.statSync(path.join(dir, '.jj')).isDirectory()) {
				return dir;
			}
		} catch {
			// not here
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			return undefined;
		}
		dir = parent;
	}
}

/**
 * Folders below `folder` (not `folder` itself) holding `.jj/`, at most `maxDepth` levels down
 * (1 = immediate subfolders; 0 = none). Skips hidden folders, `ignored` folder names and
 * symlinks (no loops). Descends into repositories too, for repositories nested in them.
 */
export async function findNestedJjRoots(folder: string, maxDepth: number, ignored: readonly string[]): Promise<string[]> {
	const found: string[] = [];
	const ignore = new Set(ignored);
	const walk = async (dir: string, depth: number): Promise<void> => {
		if (depth > maxDepth) {
			return;
		}
		let entries: fs.Dirent[];
		try {
			entries = await fs.promises.readdir(dir, { withFileTypes: true });
		} catch {
			return; // unreadable
		}
		const subdirs = entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && !ignore.has(e.name));
		await Promise.all(subdirs.map(async e => {
			const sub = path.join(dir, e.name);
			if (await fs.promises.stat(path.join(sub, '.jj')).then(st => st.isDirectory(), () => false)) {
				found.push(sub);
			}
			await walk(sub, depth + 1);
		}));
	};
	await walk(folder, 1);
	return found.sort();
}
