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
 *  Edges to an elided parent (a shown ancestor reached through hidden commits, like jj log's
 *  "(elided revisions)") are marked `elided` along their whole lane.
 *--------------------------------------------------------------------------------------------*/

export interface GraphNodeInput {
	id: string;
	parents: string[];
	/** Shown ancestors reached through parents outside the shown set. */
	elidedParents?: string[];
}

export interface GraphLine {
	kind: 'pass' | 'in' | 'out' | 'stub';
	from: number;
	to: number;
	color: number;
	elided?: boolean;
}

export interface GraphRow {
	id: string;
	lane: number;
	color: number;
	lines: GraphLine[];
	/** Lanes active below this row (for drawing continuation lines under expanded rows). */
	below: { lane: number; color: number; elided?: boolean }[];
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
	/** Whether lane i leads to an elided parent. */
	const laneElided: boolean[] = [];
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

	const elided = (i: number) => laneElided[i] ? { elided: true } : {};

	const rows: GraphRow[] = commits.map(commit => {
		const lines: GraphLine[] = [];

		// Lanes arriving at this commit from above.
		const incoming: number[] = [];
		lanes.forEach((waiting, i) => waiting === commit.id && incoming.push(i));
		const lane = incoming.length > 0 ? incoming[0] : allocate(commit.id);
		const color = laneColor[lane];
		for (const i of incoming) {
			lines.push({ kind: 'in', from: i, to: lane, color: laneColor[i], ...elided(i) });
		}
		// Converging lanes are done (as is a lane just allocated for a head); the node's lane is
		// reused for its first parent below.
		for (const i of [...incoming, lane]) {
			lanes[i] = null;
		}

		// Everyone else passes straight through.
		lanes.forEach((waiting, i) => {
			if (waiting !== null) {
				lines.push({ kind: 'pass', from: i, to: i, color: laneColor[i], ...elided(i) });
			}
		});

		// Outgoing edges: shown parents, then elided ones; an elided first parent keeps our lane.
		const direct = commit.parents.filter(p => visible.has(p));
		const indirect = (commit.elidedParents ?? []).filter(p => visible.has(p));
		const shown = direct.map(id => ({ id, elided: false })), hidden = indirect.map(id => ({ id, elided: true }));
		const edges = commit.parents.length > 0 && !visible.has(commit.parents[0]) ? [...hidden, ...shown] : [...shown, ...hidden];
		if (direct.length < commit.parents.length && indirect.length === 0) {
			lines.push({ kind: 'stub', from: lane, to: lane, color });
		}
		edges.forEach(({ id: parent, elided: isElided }, index) => {
			const existing = lanes.indexOf(parent);
			let target: number;
			if (existing >= 0) {
				target = existing; // another child already leads there: join its lane
			} else if (index === 0 && lanes[lane] === null) {
				target = lane; // first parent continues in our own lane and colour
				lanes[lane] = parent;
				laneElided[lane] = isElided;
			} else {
				target = allocate(parent);
				laneElided[target] = isElided;
			}
			lines.push({ kind: 'out', from: lane, to: target, color: target === lane ? color : laneColor[target], ...(isElided ? { elided: true } : {}) });
		});

		width = Math.max(width, lanes.length, lane + 1);
		const below = lanes.flatMap((waiting, i) => waiting !== null ? [{ lane: i, color: laneColor[i], ...elided(i) }] : []);
		return { id: commit.id, lane, color, lines, below };
	});

	return { rows, width };
}

// --- Rebase preview ---------------------------------------------------------------------------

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
