/*---------------------------------------------------------------------------------------------
 *  Commit graph layout. Pure: used by the extension, bundled into the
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
