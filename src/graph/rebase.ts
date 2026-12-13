/*---------------------------------------------------------------------------------------------
 *  `jj rebase` as the graph drags it: the modes and placements, their flags, and a preview of
 *  the graph after the rebase. Pure: used by the extension, bundled into the webview, and unit
 *  tested in Node. No `vscode` or DOM imports.
 *--------------------------------------------------------------------------------------------*/

import type { GraphNodeInput } from './layout';

/** What `jj rebase` moves: -r (just these), -s (these and descendants), -b (whole branch). */
export type RebaseMode = 'revision' | 'source' | 'branch';
/** Where it goes: -o (onto), -A (insert after), -B (insert before). */
export type RebasePlacement = 'onto' | 'after' | 'before';

export const REBASE_MODE_FLAG: Record<RebaseMode, string> = { revision: '-r', source: '-s', branch: '-b' };
export const REBASE_PLACEMENT_FLAG: Record<RebasePlacement, string> = { onto: '-o', after: '-A', before: '-B' };

export interface RebaseOp {
	mode: RebaseMode;
	sources: string[];
	placement: RebasePlacement;
	target: string;
}

/**
 * Predict the graph after `jj rebase`, for the drag preview. Mirrors jj's documented semantics
 * on the visible commits; jj's real result is shown once the command has run.
 * Returns commits (copies) with rewritten parents, in a stable topological order.
 */
export function previewRebase<T extends GraphNodeInput>(commits: T[], op: RebaseOp): T[] {
	const byId = new Map(commits.map(c => [c.id, { ...c, parents: [...c.parents] }]));
	const children = (id: string) => [...byId.values()].filter(c => c.parents.includes(id));
	/** Everything reachable from `id` (including it) by following `next`, within the shown commits. */
	const reach = (id: string, next: (id: string) => string[]): Set<string> => {
		const seen = new Set<string>();
		const stack = [id];
		while (stack.length) {
			const x = stack.pop()!;
			if (!seen.has(x) && byId.has(x)) {
				seen.add(x);
				stack.push(...next(x));
			}
		}
		return seen;
	};
	const ancestors = (id: string) => reach(id, x => byId.get(x)!.parents);
	const descendants = (id: string) => reach(id, x => children(x).map(c => c.id));

	const target = byId.get(op.target);
	if (!target || op.sources.includes(op.target)) {
		return commits;
	}

	// 1. Which commits move.
	let roots: string[];
	let moved: Set<string>;
	if (op.mode === 'revision') {
		moved = new Set(op.sources);
		roots = op.sources;
		// Children left behind are reattached to the nearest ancestors that are not moving.
		// (remainingParents only follows moving commits, whose parents this loop never changes.)
		const remainingParents = (id: string): string[] => byId.get(id)!.parents.flatMap(p => moved.has(p) && byId.has(p) ? remainingParents(p) : [p]);
		for (const c of byId.values()) {
			if (!moved.has(c.id) && c.parents.some(p => moved.has(p))) {
				c.parents = unique(c.parents.flatMap(p => moved.has(p) ? remainingParents(p) : [p]));
			}
		}
	} else {
		if (op.mode === 'branch') {
			// -b S: the roots of (T..S), i.e. ancestors of S that are not ancestors of T.
			const targetAncestors = ancestors(op.target);
			const range = new Set<string>();
			for (const s of op.sources) {
				for (const a of ancestors(s)) {
					if (!targetAncestors.has(a)) {
						range.add(a);
					}
				}
			}
			roots = [...range].filter(id => byId.get(id)!.parents.every(p => !range.has(p)));
		} else {
			roots = op.sources;
		}
		moved = new Set(roots.flatMap(r => [...descendants(r)]));
	}
	if (moved.has(op.target)) {
		return commits; // jj refuses to rebase onto a descendant of the moved set
	}

	// Roots keep parents that also move (relative structure is preserved).
	const outsideParentsReplaced = (id: string, replacement: string[]) => {
		const c = byId.get(id)!;
		const inside = c.parents.filter(p => moved.has(p));
		c.parents = inside.length ? inside : replacement;
	};
	const heads = [...moved].filter(id => !children(id).some(c => moved.has(c.id)));

	// 2. Where they go.
	if (op.placement === 'onto') {
		roots.forEach(r => outsideParentsReplaced(r, [op.target]));
	} else if (op.placement === 'after') {
		const targetChildren = children(op.target).filter(c => !moved.has(c.id));
		roots.forEach(r => outsideParentsReplaced(r, [op.target]));
		for (const child of targetChildren) {
			child.parents = unique(child.parents.flatMap(p => p === op.target ? heads : [p]));
		}
	} else {
		const targetParents = [...target.parents];
		roots.forEach(r => outsideParentsReplaced(r, targetParents));
		target.parents = heads;
	}

	return topoSort(commits.map(c => byId.get(c.id)! as T));
}

/** Children before parents; among the ready ones, keep the original order. */
function topoSort<T extends GraphNodeInput>(commits: T[]): T[] {
	const index = new Map(commits.map((c, i) => [c.id, i]));
	const pendingChildren = new Map<string, number>(commits.map(c => [c.id, 0]));
	for (const c of commits) {
		for (const p of c.parents) {
			if (pendingChildren.has(p)) {
				pendingChildren.set(p, pendingChildren.get(p)! + 1);
			}
		}
	}
	const result: T[] = [];
	const ready = commits.filter(c => pendingChildren.get(c.id) === 0);
	while (ready.length) {
		ready.sort((a, b) => index.get(a.id)! - index.get(b.id)!);
		const c = ready.shift()!;
		result.push(c);
		for (const p of c.parents) {
			if (!pendingChildren.has(p)) {
				continue;
			}
			const n = pendingChildren.get(p)! - 1;
			pendingChildren.set(p, n);
			if (n === 0) {
				ready.push(commits[index.get(p)!]);
			}
		}
	}
	// A cycle cannot happen for valid ops; fall back to the input order if it somehow does.
	return result.length === commits.length ? result : commits;
}

function unique<T>(xs: T[]): T[] {
	return [...new Set(xs)];
}
