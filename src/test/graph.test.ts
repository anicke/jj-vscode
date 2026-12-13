/*---------------------------------------------------------------------------------------------
 *  Graph layout and rebase preview. The preview tests run the real `jj rebase` afterwards and
 *  require the predicted parent structure to match what jj actually did.
 *--------------------------------------------------------------------------------------------*/

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fromNow } from '../format';
import { layout } from '../graph/layout';
import { previewRebase, RebaseMode, RebasePlacement } from '../graph/rebase';
import { Jj, JjCommit, JjRepository, Logger, nearestShownAncestors, ref } from '../jj';

const logger: Logger = { trace() { }, info() { }, warn() { }, error() { } };

test('layout: linear stack stays in one lane', () => {
	const { rows, width } = layout([
		{ id: 'c', parents: ['b'] },
		{ id: 'b', parents: ['a'] },
		{ id: 'a', parents: [] },
	]);
	assert.equal(width, 1);
	assert.deepEqual(rows.map(r => r.lane), [0, 0, 0]);
	assert.deepEqual(rows[0].lines, [{ kind: 'out', from: 0, to: 0, color: rows[0].color }]);
	assert.deepEqual(rows[1].lines.map(l => l.kind), ['in', 'out']);
	assert.deepEqual(rows[2].lines.map(l => l.kind), ['in']);
});

test('layout: two branches from a fork point, then a merge', () => {
	//  m        merge of x and y
	//  x  y     (y in its own lane)
	//  base
	const { rows, width } = layout([
		{ id: 'm', parents: ['x', 'y'] },
		{ id: 'x', parents: ['base'] },
		{ id: 'y', parents: ['base'] },
		{ id: 'base', parents: [] },
	]);
	assert.equal(width, 2);
	const [m, x, y, base] = rows;
	assert.equal(m.lane, 0);
	assert.deepEqual(m.lines.filter(l => l.kind === 'out').map(l => l.to), [0, 1], 'merge has two outgoing edges');
	assert.equal(x.lane, 0);
	assert.ok(x.lines.some(l => l.kind === 'pass' && l.from === 1), 'y lane passes x');
	assert.equal(y.lane, 1);
	// y's edge joins the lane already waiting for base (a diagonal at y's row), like git log --graph.
	assert.deepEqual(y.lines.filter(l => l.kind === 'out').map(l => [l.from, l.to]), [[1, 0]]);
	assert.equal(base.lane, 0);
	assert.deepEqual(base.lines.filter(l => l.kind === 'in').map(l => l.from), [0]);
});

test('layout: parents outside the shown set become stubs', () => {
	const { rows } = layout([{ id: 'x', parents: ['hidden'] }]);
	assert.deepEqual(rows[0].lines.map(l => l.kind), ['stub']);
	assert.deepEqual(rows[0].below, []);
});

test('layout: an old fork point reached through hidden commits gets a dashed edge, not a free lane', () => {
	// main and a branch both descend from base through commits outside the shown set.
	const { rows } = layout([
		{ id: 'main', parents: ['h1'], elidedParents: ['base'] },
		{ id: 'branch', parents: ['h2'], elidedParents: ['base'] },
		{ id: 'base', parents: [] },
	]);
	const [main, branch, base] = rows;
	assert.deepEqual(main.lines, [{ kind: 'out', from: 0, to: 0, color: main.color, elided: true }]);
	assert.equal(branch.lane, 1, 'branch does not take the lane under main as if it were its child');
	assert.ok(branch.lines.some(l => l.kind === 'pass' && l.from === 0 && l.elided), 'main\'s dashed lane passes the branch');
	assert.deepEqual(branch.lines.filter(l => l.kind === 'out').map(l => [l.from, l.to, l.elided]), [[1, 0, true]]);
	assert.deepEqual(base.lines.filter(l => l.kind === 'in').map(l => l.from), [0]);
});

// --- Preview vs. real jj ----------------------------------------------------------------------

async function makeRepo(): Promise<{ root: string; repo: JjRepository }> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-graph-'));
	const jj = await Jj.find(process.env.JJ_PATH, logger);
	await jj.exec(root, ['git', 'init']);
	await jj.exec(root, ['config', 'set', '--repo', 'user.name', 'Test']);
	await jj.exec(root, ['config', 'set', '--repo', 'user.email', 'test@example.com']);
	return { root, repo: jj.open(root) };
}

/**
 *        D   F
 *        C   E
 *         \ /
 *          B
 *          A
 *        trunk (root's child)
 * Each change touches its own file, so no rebase here conflicts.
 */
async function fixture() {
	const { root, repo } = await makeRepo();
	const make = async (name: string, parent?: string) => {
		if (parent) {
			await repo.new([parent]);
		}
		fs.writeFileSync(path.join(root, `${name}.txt`), name);
		await repo.describe('@', name);
		const [c] = await repo.getCommits('@');
		await repo.new();
		return c.changeId;
	};
	const A = await make('A');
	const B = await make('B', A);
	const C = await make('C', B);
	const D = await make('D', C);
	const E = await make('E', B);
	const F = await make('F', E);
	await repo.edit(D); // park @ on an existing change so no extra empty commits move around
	await repo.abandon(['all() ~ ::(' + [D, F].join('|') + ')']).catch(() => undefined);
	return { root, repo, ids: { A, B, C, D, E, F } };
}

/** Parent structure as "child<-parent,parent" lines over change ids, sorted. */
function structure(commits: { changeId: string; parents: string[] }[], idToChange: Map<string, string>, names: Map<string, string>): string[] {
	return commits
		.filter(c => names.has(c.changeId))
		.map(c => `${names.get(c.changeId)}<-${c.parents.map(p => names.get(idToChange.get(p) ?? '') ?? '·').sort().join(',')}`)
		.sort();
}

const CASES: [RebaseMode, string, RebasePlacement, string][] = [
	['source', 'C', 'onto', 'E'],    // move C (and D) onto E
	['revision', 'C', 'onto', 'F'],  // move only C; D drops to B
	['branch', 'D', 'onto', 'F'],    // whole C-D branch onto F
	['revision', 'E', 'after', 'C'], // insert E between C and D; F follows to B
	['revision', 'D', 'before', 'B'],// insert D between A and B
	['source', 'E', 'before', 'C'],  // E (+F) between B and C
	['source', 'C', 'after', 'E'],   // C (+D) between E and F
];

for (const [mode, source, placement, target] of CASES) {
	test(`preview matches jj: rebase ${mode} ${source} ${placement} ${target}`, async () => {
		const { repo, ids } = await fixture();
		const names = new Map(Object.entries(ids).map(([n, id]) => [id, n]));
		const before: JjCommit[] = await repo.getLog('all()', 100);
		const idToChange = new Map(before.map(c => [c.commitId, c.changeId]));

		const nodes = before.map(c => ({ id: c.commitId, parents: c.parents, changeId: c.changeId }));
		const byName = (n: string) => before.find(c => c.changeId === (ids as Record<string, string>)[n])!;
		const predicted = previewRebase(nodes, { mode, sources: [byName(source).commitId], placement, target: byName(target).commitId });

		await repo.rebase(mode, [ref(byName(source))], placement, [ref(byName(target))]);
		const after = await repo.getLog('all()', 100);
		const afterIdToChange = new Map(after.map(c => [c.commitId, c.changeId]));

		assert.deepEqual(
			structure(predicted.map(p => ({ changeId: p.changeId, parents: p.parents })), idToChange, names),
			structure(after, afterIdToChange, names),
		);

		// And the preview's order is a valid display order (children above parents).
		const position = new Map(predicted.map((p, i) => [p.id, i]));
		for (const p of predicted) {
			for (const parent of p.parents) {
				if (position.has(parent)) {
					assert.ok(position.get(parent)! > position.get(p.id)!, 'parent below child');
				}
			}
		}
	});
}

test('getLog: parents outside the log resolve to the nearest shown ancestors', async () => {
	const { repo, ids } = await fixture();
	const log = await repo.getLog(`${ids.D} | ${ids.F} | ${ids.A}`, 10);
	const byChange = (id: string) => log.find(c => c.changeId === id)!;
	const a = byChange(ids.A).commitId;
	assert.deepEqual(byChange(ids.D).elidedParents, [a], 'D reaches A through hidden C and B');
	assert.deepEqual(byChange(ids.F).elidedParents, [a], 'F reaches A through hidden E and B');
	assert.deepEqual(byChange(ids.A).elidedParents, [], 'nothing shown below A');

	// The same shown set again: the elided parents are reused, and fresh objects get them.
	const again = await repo.getLog(`${ids.D} | ${ids.F} | ${ids.A}`, 10);
	assert.deepEqual(again.find(c => c.changeId === ids.D)!.elidedParents, [a]);
	// A different set is computed anew: with B shown, D and F reach B instead.
	const withB = await repo.getLog(`${ids.D} | ${ids.F} | ${ids.B} | ${ids.A}`, 10);
	const b = withB.find(c => c.changeId === ids.B)!.commitId;
	assert.deepEqual(withB.find(c => c.changeId === ids.D)!.elidedParents, [b]);
});

test('nearestShownAncestors: heads of the shown ancestors, through hidden commits', () => {
	// Shown: X, A, B, M. Hidden: h1, h2, h3.   X ← h1 ← A ← h2 ← B
	//                                           X ← h3 ← M ← B   (M is a shown parent of X)
	const graph = new Map(Object.entries({
		h1: ['A'], A: ['h2'], h2: ['B'], B: [],
		h3: ['M'], M: ['B'],
	}));
	const shown = new Set(['X', 'A', 'B', 'M']);
	assert.deepEqual(nearestShownAncestors(['h1'], shown, graph), ['A'], 'B is below A');
	assert.deepEqual(nearestShownAncestors(['h1', 'h3'], shown, graph).sort(), ['A', 'M']);
	assert.deepEqual(nearestShownAncestors(['h1', 'M'], shown, graph).sort(), ['A', 'M'], 'a shown parent counts itself');
	assert.deepEqual(nearestShownAncestors(['outside'], shown, graph), [], 'ids outside the graph are dead ends');
});

test('getLog: elided parents with a shown parent and nested shown ancestors', async () => {
	const { repo, ids } = await fixture();
	// D's parent C is shown; F reaches B through hidden E, and A is below B (not a head).
	const log = await repo.getLog(`${ids.D} | ${ids.C} | ${ids.F} | ${ids.B} | ${ids.A}`, 10);
	const byChange = (id: string) => log.find(c => c.changeId === id)!;
	assert.deepEqual(byChange(ids.D).elidedParents, []);
	assert.deepEqual(byChange(ids.F).elidedParents, [byChange(ids.B).commitId]);
});

test('fromNow: compact ages, translatable', () => {
	const now = Date.parse('2026-06-01T12:00:00Z');
	const ago = (s: number) => new Date(now - s * 1000).toISOString();
	assert.equal(fromNow(ago(30), undefined, now), 'now');
	assert.equal(fromNow(ago(5 * 60), undefined, now), '5m');
	assert.equal(fromNow(ago(3 * 3600), undefined, now), '3h');
	assert.equal(fromNow(ago(12 * 86400), undefined, now), '12d');
	assert.equal(fromNow(ago(90 * 86400), undefined, now), new Date(ago(90 * 86400)).toLocaleDateString());
	assert.equal(fromNow(ago(5 * 60), (t, ...a) => `[${t}|${a.join()}]`, now), '[{0}m|5]');
});
