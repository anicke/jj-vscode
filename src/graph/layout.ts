/*---------------------------------------------------------------------------------------------
 *  Commit graph layout and rebase preview. Pure: used by the extension, bundled into the
 *  webview, and unit tested in Node. No `vscode` or DOM imports.
 *
 *  Rows are in `jj log` order (children above parents). Each commit sits in a lane; lanes are
 *  "waiting for" a commit id. Per row we emit line segments for an SVG cell:
 *    - pass:  a lane going straight through the row (waiting for someone further down)
 *    - in:    from a lane at the top edge into the node (children converging on this commit)
 *    - out:   from the node to a lane at the bottom edge (one per visible parent)
 *    - stub:  from the node downwards to nowhere (a parent outside the shown revset)
 *--------------------------------------------------------------------------------------------*/

export interface GraphNodeInput {
	id: string;
	parents: string[];
}

export interface GraphLine {
	kind: 'pass' | 'in' | 'out' | 'stub';
	from: number;
	to: number;
	color: number;
}

export interface GraphRow {
	id: string;
	lane: number;
	color: number;
	lines: GraphLine[];
	/** Lanes active below this row (for drawing continuation lines under expanded rows). */
	below: { lane: number; color: number }[];
}

export interface GraphLayout {
	rows: GraphRow[];
	/** Number of lanes used (max lane index + 1). */
	width: number;
}

export const COLORS = 8;

export function layout(commits: GraphNodeInput[]): GraphLayout {
	const visible = new Set(commits.map(c => c.id));
	/** lanes[i] = the commit id lane i is waiting for, or null when free. */
	const lanes: (string | null)[] = [];
	const laneColor: number[] = [];
	let nextColor = 0;
	let width = 0;

	const allocate = (id: string): number => {
		let i = lanes.indexOf(null);
		if (i < 0) {
			i = lanes.length;
			lanes.push(null);
		}
		lanes[i] = id;
		laneColor[i] = nextColor++ % COLORS;
		return i;
	};

	const rows: GraphRow[] = commits.map(commit => {
		const lines: GraphLine[] = [];

		// Lanes arriving at this commit from above.
		const incoming: number[] = [];
		lanes.forEach((waiting, i) => waiting === commit.id && incoming.push(i));
		const lane = incoming.length > 0 ? incoming[0] : allocate(commit.id);
		const color = laneColor[lane];
		for (const i of incoming) {
			lines.push({ kind: 'in', from: i, to: lane, color: laneColor[i] });
		}
		// Converging lanes are done (including a lane just allocated for a head); the node's lane
		// continues with its first parent below.
		for (const i of incoming) {
			lanes[i] = null;
		}
		lanes[lane] = null;

		// Everyone else passes straight through.
		lanes.forEach((waiting, i) => {
			if (waiting !== null) {
				lines.push({ kind: 'pass', from: i, to: i, color: laneColor[i] });
			}
		});

		// Outgoing edges to parents.
		commit.parents.forEach((parent, index) => {
			if (!visible.has(parent)) {
				lines.push({ kind: 'stub', from: lane, to: lane, color });
				return;
			}
			const existing = lanes.indexOf(parent);
			let target: number;
			if (existing >= 0) {
				target = existing; // another child already leads there: join its lane
			} else if (index === 0 && lanes[lane] === null) {
				target = lane; // first parent continues in our own lane and colour
				lanes[lane] = parent;
			} else {
				target = allocate(parent);
			}
			lines.push({ kind: 'out', from: lane, to: target, color: target === lane ? color : laneColor[target] });
		});

		width = Math.max(width, lanes.length, lane + 1);
		const below = lanes.flatMap((waiting, i) => waiting !== null ? [{ lane: i, color: laneColor[i] }] : []);
		return { id: commit.id, lane, color, lines, below };
	});

	return { rows, width };
}

// --- Rebase preview ---------------------------------------------------------------------------

export type RebaseMode = 'revision' | 'source' | 'branch';
export type RebasePlacement = 'onto' | 'after' | 'before';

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
	const ancestors = (id: string): Set<string> => {
		const seen = new Set<string>();
		const stack = [id];
		while (stack.length) {
			const x = stack.pop()!;
			if (seen.has(x) || !byId.has(x)) {
				continue;
			}
			seen.add(x);
			stack.push(...byId.get(x)!.parents);
		}
		return seen;
	};
	const descendants = (id: string): Set<string> => {
		const seen = new Set<string>();
		const stack = [id];
		while (stack.length) {
			const x = stack.pop()!;
			if (seen.has(x)) {
				continue;
			}
			seen.add(x);
			stack.push(...children(x).map(c => c.id));
		}
		return seen;
	};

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
		const remainingParents = (id: string): string[] => byId.get(id)!.parents.flatMap(p => moved.has(p) && byId.has(p) ? remainingParents(p) : [p]);
		const newParentsOf = new Map<string, string[]>();
		for (const c of byId.values()) {
			if (!moved.has(c.id) && c.parents.some(p => moved.has(p))) {
				newParentsOf.set(c.id, unique(c.parents.flatMap(p => moved.has(p) ? remainingParents(p) : [p])));
			}
		}
		for (const [id, parents] of newParentsOf) {
			byId.get(id)!.parents = parents;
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
