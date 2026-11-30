/*---------------------------------------------------------------------------------------------
 *  Backend tests: run the real `jj` binary against throwaway repos. No VS Code needed.
 *  Run with `npm run test:backend`.
 *--------------------------------------------------------------------------------------------*/

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Jj, JjRepository, Logger, rebaseArgs, ref } from '../jj';
import { applyPlan, computeUndoState, operationLabel } from '../undoStack';

const logger: Logger = { trace() { }, info() { }, warn() { }, error() { } };

async function makeRepo(): Promise<{ root: string; repo: JjRepository; jj: Jj }> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-test-'));
	const jj = await Jj.find(process.env.JJ_PATH, logger);
	await jj.exec(root, ['git', 'init', '--config=user.name="Test"', '--config=user.email="test@example.com"']);
	await jj.exec(root, ['config', 'set', '--repo', 'user.name', 'Test']);
	await jj.exec(root, ['config', 'set', '--repo', 'user.email', 'test@example.com']);
	return { root, repo: jj.open(root), jj };
}

const write = (root: string, file: string, content: string) => fs.writeFileSync(path.join(root, file), content);
const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), 'utf8');

test('status: working copy changes, including awkward file names', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'a.txt', 'a\n');
	write(root, 'b "quoted" *glob*.txt', 'b\n');
	await repo.commit('first');
	write(root, 'a.txt', 'a2\n');
	fs.rmSync(path.join(root, 'b "quoted" *glob*.txt'));
	write(root, 'c with space.txt', 'c\n');

	const wc = await repo.getWorkingCopy();
	const changes = await repo.getChanges(wc.commitId);
	assert.deepEqual(changes.map(c => [c.status, c.path]).sort(), [
		['added', 'c with space.txt'],
		['modified', 'a.txt'],
		['removed', 'b "quoted" *glob*.txt'],
	]);

	const [parent] = await repo.getCommits(wc.parents.join('|'));
	assert.equal(parent.description, 'first\n');
	assert.equal((await repo.show(parent.commitId, 'a.txt'))?.toString(), 'a\n');
	assert.equal((await repo.show(parent.commitId, 'b "quoted" *glob*.txt'))?.toString(), 'b\n');
	assert.equal(await repo.show(parent.commitId, 'c with space.txt'), undefined);
});

test('restore and squash only touch the given files and never open an editor', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'a.txt', 'a\n');
	write(root, 'b.txt', 'b\n');
	await repo.commit('first');
	await repo.describe('@', 'second');
	write(root, 'a.txt', 'a2\n');
	write(root, 'b.txt', 'b2\n');

	await repo.squash('@', '@-', ['a.txt']);
	let wc = await repo.getWorkingCopy();
	assert.deepEqual((await repo.getChanges(wc.commitId)).map(c => c.path), ['b.txt']);
	assert.equal(wc.description, 'second\n', 'source keeps its description');
	const [parent] = await repo.getCommits('@-');
	assert.equal(parent.description, 'first\n', 'destination keeps its description');

	await repo.restore('@', ['b.txt']);
	wc = await repo.getWorkingCopy();
	assert.deepEqual(await repo.getChanges(wc.commitId), []);
	assert.equal(read(root, 'b.txt'), 'b\n');
	assert.equal(read(root, 'a.txt'), 'a2\n');
});

/** What the jj.undo / jj.redo commands do (minus UI). */
async function undo(repo: JjRepository, discardEdits = false) {
	await repo.snapshot();
	const state = computeUndoState(await repo.getOperations(100));
	assert.ok(state.undoPlan, 'something to undo');
	return { label: operationLabel(state.undoTarget!.first), result: await applyPlan(repo, state.undoPlan, discardEdits) };
}

async function redo(repo: JjRepository) {
	await repo.snapshot();
	const state = computeUndoState(await repo.getOperations(100));
	assert.ok(state.redoPlan, 'something to redo');
	return { label: operationLabel(state.redoSubject!.first), result: await applyPlan(repo, state.redoPlan) };
}

async function divergent(repo: JjRepository): Promise<number> {
	return (await repo.getCommits('divergent()')).length;
}

test('undo reverts the last action, not the snapshot of pending edits', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'a.txt', 'a\n');
	await repo.describe('@', 'work');
	await repo.new();
	await repo.describe('@', 'top');
	write(root, 'a.txt', 'EDITED\n'); // pending, not yet snapshotted

	let r = await undo(repo);
	assert.match(r.label, /describe -r @ -m top/);
	assert.equal(r.result, 'done');
	assert.equal(read(root, 'a.txt'), 'EDITED\n', 'pending edit survives');
	assert.equal((await repo.getWorkingCopy()).description, '');
	assert.equal(await divergent(repo), 0, 'no divergent changes');

	// Undo again → undoes `new`; the edit is carried into the old @.
	write(root, 'a.txt', 'EDITED AGAIN\n');
	r = await undo(repo);
	assert.match(r.label, /^jj new/);
	assert.equal((await repo.getWorkingCopy()).description, 'work\n');
	assert.equal(read(root, 'a.txt'), 'EDITED AGAIN\n');

	// Redo twice → re-applies `new`, then `describe top`, still keeping the edits.
	r = await redo(repo);
	assert.match(r.label, /^jj new/);
	assert.equal((await repo.getWorkingCopy()).description, '');
	r = await redo(repo);
	assert.match(r.label, /-m top/);
	assert.equal((await repo.getWorkingCopy()).description, 'top\n');
	assert.equal(read(root, 'a.txt'), 'EDITED AGAIN\n');
	assert.equal(await divergent(repo), 0);

	// Nothing left to redo; Undo would undo `describe top` again.
	const state = computeUndoState(await repo.getOperations(100));
	assert.equal(state.redoPlan, undefined);
	assert.match(operationLabel(state.undoTarget!.first), /-m top/);
});

test('a new action after undo clears the redo stack', async () => {
	const { repo } = await makeRepo();
	await repo.describe('@', 'one');
	await undo(repo);
	assert.ok(computeUndoState(await repo.getOperations(100)).redoPlan);

	await repo.describe('@', 'two');
	const state = computeUndoState(await repo.getOperations(100));
	assert.equal(state.redoPlan, undefined);
	assert.match(operationLabel(state.undoTarget!.first), /-m two/);
});

test('undoing a discard restores the discarded content', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'a.txt', 'a\n');
	await repo.commit('first');
	write(root, 'a.txt', 'precious\n');
	await repo.restore('@', ['a.txt']);
	assert.equal(read(root, 'a.txt'), 'a\n');

	const r = await undo(repo);
	assert.match(r.label, /restore/);
	assert.equal(r.result, 'done');
	assert.equal(read(root, 'a.txt'), 'precious\n');
});

test('undoing a discard after further edits asks before dropping them', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'a.txt', 'a\n');
	write(root, 'b.txt', 'b\n');
	await repo.commit('first');
	write(root, 'a.txt', 'precious\n');
	await repo.restore('@', ['a.txt']);
	write(root, 'b.txt', 'later edit\n');

	assert.equal((await undo(repo)).result, 'wouldDiscardEdits');
	assert.equal(read(root, 'b.txt'), 'later edit\n', 'nothing changed yet');

	assert.equal((await undo(repo, true)).result, 'done');
	assert.equal(read(root, 'a.txt'), 'precious\n');
	assert.equal(read(root, 'b.txt'), 'b\n', 'later edit dropped from the working copy (still in the op log)');
});

// --- Phase 2: changes / rebase ----------------------------------------------------------------

/** Build a linear stack A ← B ← C (C is @'s parent) and return the commits by description. */
async function stack(root: string, repo: JjRepository) {
	for (const name of ['A', 'B', 'C']) {
		write(root, `${name}.txt`, `${name}\n`);
		await repo.commit(name);
	}
	const log = await repo.getLog('mutable()', 50);
	const by = (d: string) => log.find(c => c.description === `${d}\n`)!;
	return { A: by('A'), B: by('B'), C: by('C'), log };
}

test('log exposes the fields the Changes view needs', async () => {
	const { root, repo } = await makeRepo();
	const { A, log } = await stack(root, repo);
	const wc = log.find(c => c.currentWorkingCopy)!;
	assert.ok(wc, 'working copy is in the log');
	assert.equal(A.immutable, false);
	assert.equal(A.divergent, false);
	assert.equal(ref(A), A.changeId);
	const [root0] = await repo.getCommits('root()');
	assert.equal(root0.root, true);
	assert.equal(root0.immutable, true);
});

test('rebaseArgs builds the expected command lines', () => {
	assert.deepEqual(rebaseArgs('source', ['x'], 'onto', ['y']), ['rebase', '-s', 'x', '-o', 'y']);
	assert.deepEqual(rebaseArgs('revision', ['x', 'z'], 'after', ['y']), ['rebase', '-r', 'x', '-r', 'z', '-A', 'y']);
	assert.deepEqual(rebaseArgs('branch', ['x'], 'before', ['y']), ['rebase', '-b', 'x', '-B', 'y']);
	assert.throws(() => rebaseArgs('source', ['x; rm -rf'], 'onto', ['y']));
});

test('move up / down in a stack (rebase -r -A / -B) and undo it', async () => {
	const { root, repo } = await makeRepo();
	const { A, B } = await stack(root, repo);
	const order = async () => (await repo.getLog('::@- & mutable()', 50)).map(c => c.description.trim());
	assert.deepEqual(await order(), ['C', 'B', 'A']);

	// Move A up (swap with its child B): rebase -r A -A B
	await repo.rebase('revision', [ref(A)], 'after', [ref(B)]);
	assert.deepEqual(await order(), ['C', 'A', 'B']);
	assert.ok(fs.existsSync(path.join(root, 'A.txt')), 'files still present');

	// Undo restores the original order.
	assert.equal((await undo(repo)).result, 'done');
	assert.deepEqual(await order(), ['C', 'B', 'A']);

	// Move C down (before its parent B): rebase -r C -B B
	const { C } = { C: (await repo.getLog('description(exact:"C\n")', 1))[0] };
	await repo.rebase('revision', [ref(C)], 'before', [ref(B)]);
	assert.deepEqual(await order(), ['B', 'C', 'A']);
});

test('rebase that conflicts records the conflict, and undo removes it', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'f.txt', 'base\n');
	await repo.commit('base');
	write(root, 'f.txt', 'one\n');
	await repo.commit('one');
	write(root, 'f.txt', 'two\n');
	await repo.commit('two');
	const log = await repo.getLog('mutable()', 50);
	const one = log.find(c => c.description === 'one\n')!;
	const base = log.find(c => c.description === 'base\n')!;
	const two = log.find(c => c.description === 'two\n')!;

	// Move "two" directly onto "base": its diff (one→two) no longer applies cleanly.
	await repo.rebase('source', [ref(two)], 'onto', [ref(base)]);
	const after = await repo.getLog('mutable()', 50);
	assert.ok(after.find(c => c.changeId === two.changeId)!.conflict, 'two is now conflicted');
	assert.ok(!after.find(c => c.changeId === one.changeId)!.conflict);

	await undo(repo);
	const restored = await repo.getLog('mutable()', 50);
	assert.ok(!restored.some(c => c.conflict), 'no conflicts after undo');
});

test('squash a whole change into its parent combines descriptions without an editor', async () => {
	const { root, repo } = await makeRepo();
	const { B, C } = await stack(root, repo);
	await repo.squashChange(ref(C), ref(B), 'B\n\nC');
	const log = await repo.getLog('mutable()', 50);
	assert.equal(log.find(c => c.changeId === C.changeId), undefined, 'C abandoned');
	const merged = log.find(c => c.changeId === B.changeId)!;
	assert.equal(merged.description, 'B\n\nC\n');
	assert.equal((await repo.show(merged.commitId, 'C.txt'))?.toString(), 'C\n');
});
