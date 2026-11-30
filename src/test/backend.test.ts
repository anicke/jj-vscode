/*---------------------------------------------------------------------------------------------
 *  Backend tests: run the real `jj` binary against throwaway repos. No VS Code needed.
 *  Run with `npm run test:backend`.
 *--------------------------------------------------------------------------------------------*/

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Jj, JjRepository, Logger } from '../jj';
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
