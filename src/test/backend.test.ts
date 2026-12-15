/*---------------------------------------------------------------------------------------------
 *  Backend tests: run the real `jj` binary against throwaway repos. No VS Code needed.
 *  Run with `npm run test:backend`.
 *--------------------------------------------------------------------------------------------*/

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as http from 'node:http';
import { BookmarkBackwardsError, changeIdFromTrailers, changePaths, isPullRequestLink, isStaleWorkingCopy, GERRIT_COMMIT_TRAILERS, gerritUploadArgs, Jj, JjRepository, Logger, parsePushOutput, rebaseArgs, ref, withInheritedConflicts, conflictKind, conflictSideLabels, ConflictSide, JjConflict, parseResolveList } from '../jj';
import { applyPlan, computeUndoState, isBackgroundOperation, operationLabel } from '../undoStack';
import { computeLineChanges } from '../lineDiff';
import { firstLine, relativeTime } from '../format';
import { findJjRoot, findNestedJjRoots } from '../discovery';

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

// `"` and `*` are not allowed in Windows file names; spaces and parens still exercise quoting.
const AWKWARD = process.platform === 'win32' ? 'b (paren) [bracket] glob.txt' : 'b "quoted" *glob*.txt';

test('status: working copy changes, including awkward file names', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'a.txt', 'a\n');
	write(root, AWKWARD, 'b\n');
	await repo.commit('first');
	write(root, 'a.txt', 'a2\n');
	fs.rmSync(path.join(root, AWKWARD));
	write(root, 'c with space.txt', 'c\n');

	const wc = await repo.getWorkingCopy();
	const changes = await repo.getChanges(wc.commitId);
	assert.deepEqual(changes.map(c => [c.status, c.path]).sort(), [
		['added', 'c with space.txt'],
		['modified', 'a.txt'],
		['removed', AWKWARD],
	]);

	const [parent] = await repo.getCommits(wc.parents.join('|'));
	assert.equal(parent.description, 'first\n');
	assert.equal((await repo.show(parent.commitId, 'a.txt'))?.toString(), 'a\n');
	assert.equal((await repo.show(parent.commitId, AWKWARD))?.toString(), 'b\n');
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

test('discarding a rename restores the source; discarding a copy leaves the source alone', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'old.txt', 'line 1\nline 2\nline 3\n');
	write(root, 'orig.txt', 'one\ntwo\nthree\n');
	await repo.commit('base');
	fs.renameSync(path.join(root, 'old.txt'), path.join(root, 'new.txt'));
	let wc = await repo.getWorkingCopy();
	const [rename] = await repo.getChanges(wc.commitId);
	assert.equal(rename.status, 'renamed');
	await repo.restore('@', changePaths(rename));
	wc = await repo.getWorkingCopy();
	assert.deepEqual(await repo.getChanges(wc.commitId), [], 'the whole rename is undone');
	assert.equal(read(root, 'old.txt'), 'line 1\nline 2\nline 3\n');

	// A copy plus an edit of the original (jj reports the copy with the original as source).
	fs.copyFileSync(path.join(root, 'orig.txt'), path.join(root, 'orig.txt.bak'));
	write(root, 'orig.txt', 'one\ntwo\nthree\nfour\n');
	wc = await repo.getWorkingCopy();
	const copy = (await repo.getChanges(wc.commitId)).find(c => c.path === 'orig.txt.bak')!;
	if (copy.status === 'copied') {
		assert.deepEqual(changePaths(copy), ['orig.txt.bak']);
	}
	await repo.restore('@', changePaths(copy));
	assert.ok(!fs.existsSync(path.join(root, 'orig.txt.bak')));
	assert.equal(read(root, 'orig.txt'), 'one\ntwo\nthree\nfour\n', 'the edit of the original is kept');
});

test('a workspace whose change another workspace rewrote is detected as stale and updated', async () => {
	const { root, repo, jj } = await makeRepo();
	write(root, 'a.txt', 'a\n');
	await repo.commit('base');
	const other = `${root}-ws2`;
	await jj.exec(root, ['workspace', 'add', '--name', 'ws2', other]);
	const otherRepo = jj.open(other);
	write(root, 'b.txt', 'b\n');
	await jj.exec(root, ['squash', '--into', 'ws2@']);

	await assert.rejects(otherRepo.getWorkingCopy(), err => isStaleWorkingCopy(err));
	await otherRepo.updateStale();
	await otherRepo.getWorkingCopy();
	assert.equal(read(other, 'b.txt'), 'b\n');
});

test('findNestedJjRoots: subfolders holding .jj, by depth, skipping ignored, hidden and symlinked folders', async () => {
	const top = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-scan-'));
	const repo = (...p: string[]) => { fs.mkdirSync(path.join(top, ...p, '.jj'), { recursive: true }); return path.join(top, ...p); };
	const a = repo('a');
	const aInner = repo('a', 'inner'); // nested in another repository (a submodule)
	const deep = repo('x', 'y', 'deep');
	repo('node_modules', 'pkg');
	repo('.hidden', 'r');
	fs.symlinkSync(a, path.join(top, 'link'), 'junction'); // junction: no admin rights needed on Windows

	assert.deepEqual(await findNestedJjRoots(top, 0, []), []);
	assert.deepEqual(await findNestedJjRoots(top, 1, ['node_modules']), [a]);
	assert.deepEqual(await findNestedJjRoots(top, 3, ['node_modules']), [a, aInner, deep]);
	assert.equal(findJjRoot(path.join(aInner, 'src')), aInner);
});

test('getChangesBetween and fork_point: a branch diff leaves out what landed on the base meanwhile', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'base.txt', 'base\n');
	await repo.commit('base');
	const [base] = await repo.getCommits('@-');
	write(root, 'mine.txt', 'mine\n');
	await repo.commit('mine');
	write(root, 'mine.txt', 'mine, edited\n'); // in @
	const branchTip = await repo.getWorkingCopy();
	await repo.new([base.commitId]);
	write(root, 'landed.txt', 'landed\n');
	await repo.commit('landed on main');
	const [landed] = await repo.getCommits('@-');
	await repo.edit(branchTip.changeId);

	const [forkPoint] = await repo.getCommits(`fork_point(${landed.commitId} | @)`);
	assert.equal(forkPoint.commitId, base.commitId);
	const wc = await repo.getWorkingCopy();
	const changes = await repo.getChangesBetween(forkPoint.commitId, wc.commitId);
	assert.deepEqual(changes.map(c => [c.status, c.path]), [['added', 'mine.txt']]);
	assert.deepEqual((await repo.getChangesBetween(landed.commitId, wc.commitId)).map(c => c.path).sort(), ['landed.txt', 'mine.txt'], 'a plain diff would show it reversed');
});

test('annotate: the commit that last changed each line, and the line number there', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'f.txt', 'one\ntwo\n');
	await repo.commit('first');
	const [first] = await repo.getCommits('@-');
	write(root, 'f.txt', 'zero\none\ntwo, edited\n');
	await repo.describe('@', 'second');
	const wc = await repo.getWorkingCopy();
	assert.deepEqual(await repo.annotate(wc.commitId, 'f.txt'), [
		{ commitId: wc.commitId, originalLine: 0 },
		{ commitId: first.commitId, originalLine: 0 },
		{ commitId: wc.commitId, originalLine: 2 },
	]);
	assert.equal(await repo.annotate(first.commitId, 'missing.txt'), undefined);
});

test('workspaces: list with roots, add, forget', async () => {
	const { root, repo } = await makeRepo();
	const [only] = await repo.getWorkspaces();
	assert.equal(only.name, 'default');
	assert.equal(fs.realpathSync.native(only.root!), fs.realpathSync.native(root));
	const other = `${root}-second`;
	await repo.addWorkspace(other, 'second');
	const all = await repo.getWorkspaces();
	assert.deepEqual(all.map(w => w.name).sort(), ['default', 'second']);
	assert.equal(fs.realpathSync.native(all.find(w => w.name === 'second')!.root!), fs.realpathSync.native(other));
	await repo.forgetWorkspace('second');
	assert.deepEqual((await repo.getWorkspaces()).map(w => w.name), ['default']);
	assert.ok(fs.existsSync(other), 'forget leaves the files');
});

test('relativeTime', () => {
	const now = Date.parse('2026-12-14T12:00:00Z');
	assert.equal(relativeTime('2026-12-11T12:00:00Z', 'en', now), '3 days ago');
	assert.equal(relativeTime('2026-12-13T12:00:00Z', 'en', now), 'yesterday');
	assert.equal(relativeTime('2026-12-14T11:59:50Z', 'en', now), 'now');
	assert.equal(relativeTime('2025-12-14T12:00:00Z', 'en', now), 'last year');
});

test('firstLine skips leading blank lines', () => {
	assert.equal(firstLine('\nfirst was empty\n\nblah\n'), 'first was empty');
	assert.equal(firstLine('title\nbody'), 'title');
	assert.equal(firstLine(''), '');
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

// --- Phase 2: bookmarks, fetch, push ----------------------------------------------------------

test('parsePushOutput', () => {
	const plan = parsePushOutput([
		'Creating bookmark push-zyqtrrununyk for revision zyqtrrununyk',
		'Changes to push to origin:',
		'  bookmark: push-zyqtrrununyk [add to 82cfae024df5]',
		'  bookmark: main [move forward from 00ffcb0e3cd7 to cbc2366b585d]',
		'Dry-run requested, not pushing.',
	].join('\n'));
	assert.deepEqual(plan.changes, ['bookmark: push-zyqtrrununyk [add to 82cfae024df5]', 'bookmark: main [move forward from 00ffcb0e3cd7 to cbc2366b585d]']);
	assert.deepEqual(plan.notes, ['Creating bookmark push-zyqtrrununyk for revision zyqtrrununyk']);
	assert.deepEqual(parsePushOutput('Nothing changed.\n'), { changes: [], notes: ['Nothing changed.'], links: [] });

	// What git hosts send back after a push (jj passes `remote:` lines through, padded).
	const github = parsePushOutput([
		'Changes to push to origin:',
		'  bookmark: feature [add to 06b476415e39]',
		'remote: ',
		'remote: Create a pull request for \'feature\' on GitHub by visiting:        ',
		'remote:      https://github.com/o/r/pull/new/feature        ',
	].join('\n'));
	assert.deepEqual(github.links, ['https://github.com/o/r/pull/new/feature']);
	assert.ok(isPullRequestLink(github.links[0]));
	const gitlab = parsePushOutput('remote: To create a merge request for feature, visit:\nremote:   https://gitlab.com/o/r/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature\n');
	assert.ok(isPullRequestLink(gitlab.links[0]));
	assert.ok(!isPullRequestLink('https://github.com/o/r/pull/12'), 'an existing pull request is no "create" link');
});

test('bookmarks: advance moves the nearest mutable bookmarks up, never trunk\'s', async () => {
	const { root, repo, jj } = await makeRepo();
	const { A, B, C } = await stack(root, repo);
	await repo.setBookmark('main', ref(A));
	await jj.exec(root, ['config', 'set', '--repo', 'revset-aliases."immutable_heads()"', 'main']);
	assert.deepEqual(await repo.bookmarksToAdvance(C.commitId), [], 'main is immutable: working on top never moves it');

	await repo.setBookmark('feature', ref(B));
	await repo.setBookmark('feature-2', ref(B));
	assert.deepEqual((await repo.bookmarksToAdvance(C.commitId)).sort(), ['feature', 'feature-2']);
	await repo.moveBookmarks(['feature'], ref(C));
	const [c] = await repo.getCommits(ref(C));
	assert.deepEqual(c.bookmarks, ['feature']);
	assert.deepEqual(await repo.bookmarksToAdvance(C.commitId), [], 'a bookmark on the target itself is not behind');

	await repo.renameBookmark('feature', 'feat*ure');
	await repo.deleteBookmarks(['feat*ure']); // a literal name, not a glob
	assert.deepEqual((await repo.getBookmarks()).map(b => b.name).sort(), ['feature-2', 'main']);
});

test('bookmarks: list with remote state, track and untrack, conflicts show as name??', async () => {
	const { root, repo, jj } = await makeRepo();
	const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-remote-'));
	execFileSync('git', ['init', '--quiet', '--bare', remote]);
	await jj.exec(root, ['git', 'remote', 'add', 'origin', remote]);
	const { A, B, C } = await stack(root, repo);
	await repo.setBookmark('feature', ref(B));
	await repo.setBookmark('other', ref(A));
	await repo.gitPush({ bookmarks: ['feature', 'other'] }, false);
	await repo.setBookmark('feature', ref(C));

	let all = await repo.getBookmarks();
	const local = all.find(b => b.name === 'feature' && !b.remote)!;
	const origin = all.find(b => b.name === 'feature' && b.remote === 'origin')!;
	assert.deepEqual([local.synced, local.targets], [false, [C.commitId]]);
	assert.deepEqual([origin.tracked, origin.localAhead, origin.localBehind], [true, 1, 0]);
	assert.ok(!all.some(b => b.remote === 'git'), 'no internal @git bookmarks');

	await repo.untrackBookmark('other', 'origin');
	all = await repo.getBookmarks();
	assert.equal(all.find(b => b.name === 'other' && b.remote === 'origin')!.tracked, false);
	await repo.trackBookmark('other', 'origin');
	all = await repo.getBookmarks();
	assert.equal(all.find(b => b.name === 'other' && b.remote === 'origin')!.tracked, true);

	// A conflicted bookmark: two concurrent operations move it to unrelated changes (one an
	// ancestor of the other would resolve by itself).
	await jj.exec(root, ['new', '--no-edit', '-m', 'side', '-r', A.commitId]);
	const [side] = await repo.getCommits('description(exact:"side\n")');
	const [op] = await repo.getOperations(1);
	await repo.setBookmark('other', ref(B));
	await jj.exec(root, ['--at-op', op.id, 'bookmark', 'set', 'other', '-r', side.commitId]);
	const conflicted = (await repo.getBookmarks()).find(b => b.name === 'other' && !b.remote)!;
	assert.equal(conflicted.conflict, true);
	assert.equal(conflicted.targets.length, 2);
	const [b] = await repo.getCommits(ref(B));
	assert.deepEqual(b.bookmarkLabels, ['other??']);
});

test('bookmarks: set, refuse backwards unless allowed, delete', async () => {
	const { root, repo } = await makeRepo();
	const { A, B } = await stack(root, repo);
	await repo.setBookmark('feat', ref(B));
	assert.deepEqual(await repo.listBookmarks(), ['feat']);
	let [b] = await repo.getCommits(ref(B));
	assert.deepEqual(b.bookmarks, ['feat']);
	assert.deepEqual(b.bookmarkLabels, ['feat']);

	await assert.rejects(repo.setBookmark('feat', ref(A)), BookmarkBackwardsError);
	assert.deepEqual((await repo.getCommits(ref(B)))[0].bookmarks, ['feat'], 'refused: not moved');
	await repo.setBookmark('feat', ref(A), true);
	assert.deepEqual((await repo.getCommits(ref(A)))[0].bookmarks, ['feat']);

	await repo.deleteBookmarks(['feat']);
	assert.deepEqual(await repo.listBookmarks(), []);
	[b] = await repo.getCommits(ref(B));
	assert.deepEqual(b.bookmarks, []);
});

test('push: dry run changes nothing; push and fetch against a bare remote', async () => {
	const { root, repo, jj } = await makeRepo();
	const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-remote-'));
	execFileSync('git', ['init', '--quiet', '--bare', remote]);
	await jj.exec(root, ['git', 'remote', 'add', 'origin', remote]);
	const { B, C } = await stack(root, repo);
	await repo.setBookmark('main', ref(B));

	// Dry run reports the change but pushes nothing.
	let plan = await repo.gitPush({ bookmarks: ['main'] }, true);
	assert.equal(plan.changes.length, 1);
	assert.match(plan.changes[0], /bookmark: main \[add to/);
	assert.throws(() => execFileSync('git', ['--git-dir', remote, 'rev-parse', 'main'], { stdio: 'pipe' }));

	plan = await repo.gitPush({ bookmarks: ['main'] }, false);
	assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'main']).toString().trim(), B.commitId);
	let [b] = await repo.getCommits(ref(B));
	assert.deepEqual(b.remoteBookmarks, ['main@origin']);
	assert.deepEqual(b.bookmarkLabels, ['main'], 'in sync → no *');

	// Moving the bookmark makes it unsynced (main*); default push picks it up.
	await repo.setBookmark('main', ref(C));
	const [c] = await repo.getCommits(ref(C));
	assert.deepEqual(c.bookmarkLabels, ['main*']);
	plan = await repo.gitPush({}, true);
	assert.match(plan.changes[0], /move forward/);

	// Pushing a change without a bookmark creates push-<id>; the dry run must not create it.
	await repo.describe('@', 'wip');
	const [wc] = await repo.getCommits('@');
	plan = await repo.gitPush({ changes: [ref(wc)] }, true);
	assert.match(plan.changes.join('\n'), /push-/);
	assert.deepEqual(await repo.listBookmarks(), ['main'], 'dry run did not create a bookmark');

	// Fetch: someone else moves main on the remote.
	const [aBefore] = await repo.getCommits('description(exact:"A\n")');
	execFileSync('git', ['--git-dir', remote, 'update-ref', 'refs/heads/main', aBefore.commitId]);
	await repo.gitFetch();
	const [a] = await repo.getCommits('description(exact:"A\n")');
	assert.deepEqual(a.remoteBookmarks, ['main@origin']);
});

// --- Phase 2: conflict resolution -------------------------------------------------------------

test('resolveWith: external merge program resolves, or leaves the conflict when abandoned', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'f.txt', 'base\n');
	await repo.commit('base');
	write(root, 'f.txt', 'one\n');
	await repo.commit('one');
	write(root, 'f.txt', 'two\n');
	await repo.commit('two');
	const log = await repo.getLog('mutable()', 50);
	const base = log.find(c => c.description === 'base\n')!;
	const two = log.find(c => c.description === 'two\n')!;
	await repo.rebase('source', [ref(two)], 'onto', [ref(base)]);
	await repo.edit(ref(two));
	assert.ok((await repo.getWorkingCopy()).conflict);

	// The "merge editor": a script that receives left right base output.
	const tool = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-tool-')), 'tool.js');
	fs.writeFileSync(tool, `
		const fs = require('fs');
		const [left, right, base, output] = process.argv.slice(2);
		fs.writeFileSync(output + '.seen', JSON.stringify({
			left: fs.readFileSync(left, 'utf8'), right: fs.readFileSync(right, 'utf8'),
			base: fs.readFileSync(base, 'utf8'), output: fs.readFileSync(output, 'utf8') }));
		if (process.env.RESOLVE) fs.writeFileSync(output, 'merged\\n');
	`);

	// Abandoned (output untouched) → still conflicted.
	assert.equal(await repo.resolveWith(process.execPath, [tool], ['f.txt']), false);
	assert.ok((await repo.getWorkingCopy()).conflict);

	// A merge program that never exits (e.g. the merge editor never appeared): cancelling kills
	// jj, which has written nothing yet, so the conflict is untouched.
	const hang = path.join(path.dirname(tool), 'hang.js');
	fs.writeFileSync(hang, 'setInterval(() => {}, 1000);');
	const abort = new AbortController();
	setTimeout(() => abort.abort(), 500);
	assert.equal(await repo.resolveWith(process.execPath, [hang], ['f.txt'], abort.signal), false);
	assert.ok((await repo.getWorkingCopy()).conflict, 'still conflicted after cancel');

	process.env.RESOLVE = '1';
	try {
		assert.equal(await repo.resolveWith(process.execPath, [tool], ['f.txt']), true);
	} finally {
		delete process.env.RESOLVE;
	}
	const wc = await repo.getWorkingCopy();
	assert.ok(!wc.conflict);
	assert.equal(read(root, 'f.txt'), 'merged\n');
});

test('conflicts @ inherits (a new change on a conflicted one, a conflicted merge) are listed and resolvable', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'f.txt', 'base\n');
	write(root, 'g.txt', 'g\n');
	await repo.commit('base');
	write(root, 'f.txt', 'one\n');
	await repo.commit('one');
	const byDescription = async (d: string) => (await repo.getLog('mutable()', 50)).find(c => c.description === d + '\n')!;
	await repo.new([ref(await byDescription('base'))]);
	write(root, 'f.txt', 'two\n');
	await repo.commit('two');
	const one = await byDescription('one');
	const two = await byDescription('two');

	for (const parents of [[ref(one), ref(two)], undefined]) {
		await repo.new(parents); // a conflicted merge, then an empty change on top of it
		const wc = await repo.getWorkingCopy();
		assert.ok(wc.conflict);
		const changes = await repo.getChanges(wc.commitId);
		assert.ok(!changes.some(c => c.path === 'f.txt'), "@'s diff doesn't list the inherited conflict");
		const conflicts = await repo.getConflicts(wc.commitId);
		assert.deepEqual(conflicts.map(c => c.path), ['f.txt']);
		assertSides(conflicts[0], ['file', 'file']);
		assert.deepEqual(withInheritedConflicts(changes, conflicts), [{ status: 'modified', path: 'f.txt', source: 'f.txt', conflict: true }]);
	}

	const tool = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-tool-')), 'tool.js');
	fs.writeFileSync(tool, `require('fs').writeFileSync(process.argv[5], 'merged\\n');`);
	assert.equal(await repo.resolveWith(process.execPath, [tool], ['f.txt']), true);
	assert.ok(!(await repo.getWorkingCopy()).conflict);
	assert.equal(read(root, 'f.txt'), 'merged\n');
});

test('withInheritedConflicts marks listed files conflicted and keeps the rest', () => {
	const changes = [
		{ status: 'modified' as const, path: 'a', source: 'a', conflict: false },
		{ status: 'added' as const, path: 'b', source: 'b', conflict: false },
	];
	const conflicts = ['a', 'c'].map(p => ({ path: p, sides: ['file', 'file'] as ConflictSide[] }));
	assert.deepEqual(withInheritedConflicts(changes, conflicts), [
		{ status: 'modified', path: 'a', source: 'a', conflict: true },
		changes[1],
		{ status: 'modified', path: 'c', source: 'c', conflict: true },
	]);
	assert.equal(withInheritedConflicts(changes, [])[0], changes[0]);
});

/** `expected` in side order; in any order where jj can't tell it (jj 0.44, see JjConflict). */
function assertSides(conflict: JjConflict, expected: ConflictSide[]): void {
	const sorted = (sides: ConflictSide[]) => conflict.unordered ? [...sides].sort() : sides;
	assert.deepEqual(sorted(conflict.sides), sorted(expected));
}

test('parseResolveList reads the kinds of each conflict\'s sides', () => {
	assert.deepEqual(parseResolveList([
		'd    2-sided conflict including 1 deletion',
		'f    2-sided conflict',
		'my file.txt    3-sided conflict',
		's    2-sided conflict including a symlink',
		'x    2-sided conflict including 1 deletion and a directory',
		'',
	].join('\n')), [
		{ path: 'd', sides: ['file', 'absent'], unordered: true },
		{ path: 'f', sides: ['file', 'file'], unordered: true },
		{ path: 'my file.txt', sides: ['file', 'file', 'file'], unordered: true },
		{ path: 's', sides: ['file', 'symlink'], unordered: true },
		{ path: 'x', sides: ['absent', 'tree'], unordered: true },
	]);
});

/**
 * A conflicted merge of changes made on top of a common base: `base` sets up the base, each of
 * `sides` makes one side. Returns with @ on the merge.
 */
async function conflictedMerge(base: (root: string) => void, ...sides: ((root: string) => void)[]) {
	const r = await makeRepo();
	base(r.root);
	await r.repo.commit('base');
	const baseRef = ref((await r.repo.getLog('description(exact:"base\n")', 1))[0]);
	const refs: string[] = [];
	for (const [i, side] of sides.entries()) {
		await r.repo.new([baseRef]);
		side(r.root);
		await r.repo.commit(`side${i + 1}`);
		refs.push(ref((await r.repo.getLog(`description(exact:"side${i + 1}\n")`, 1))[0]));
	}
	await r.repo.new(refs);
	const wc = await r.repo.getWorkingCopy();
	assert.ok(wc.conflict);
	return { ...r, conflicts: await r.repo.getConflicts(wc.commitId) };
}

test('conflicts: each kind is classified for how it can be resolved', async () => {
	const text = await conflictedMerge(root => write(root, 'f', 'a\n'), root => write(root, 'f', '1\n'), root => write(root, 'f', '2\n'));
	assert.deepEqual(text.conflicts.map(c => c.path), ['f']);
	assertSides(text.conflicts[0], ['file', 'file']);
	assert.equal(conflictKind(text.conflicts[0], false), 'merge');
	assert.equal(conflictKind(text.conflicts[0], true), 'pickSide', 'binary');
	assert.deepEqual(conflictSideLabels(read(text.root, 'f')), ['side1', 'side2']);

	const three = await conflictedMerge(root => write(root, 'f', 'a\n'),
		root => write(root, 'f', '1\n'), root => write(root, 'f', '2\n'), root => write(root, 'f', '3\n'));
	assertSides(three.conflicts[0], ['file', 'file', 'file']);
	assert.equal(conflictKind(three.conflicts[0], false), 'markers');
	assert.deepEqual(conflictSideLabels(read(three.root, 'f')), ['side1', 'side2', 'side3']);
	// Editing the markers away resolves it, which is what 'markers' tells the user to do.
	write(three.root, 'f', 'resolved\n');
	assert.ok(!(await three.repo.getWorkingCopy()).conflict);

	const dir = await conflictedMerge(root => write(root, 'x', 'a\n'),
		root => { fs.rmSync(path.join(root, 'x')); fs.mkdirSync(path.join(root, 'x')); write(root, 'x/y', '1\n'); },
		root => write(root, 'x', '2\n'));
	assertSides(dir.conflicts[0], ['tree', 'file']);
	assert.equal(conflictKind(dir.conflicts[0], false), 'onDisk');
});

test('conflicts: keep one side of a deletion conflict or a binary file', async () => {
	const deletion = async () => conflictedMerge(root => write(root, 'f', 'a\n'), root => write(root, 'f', '1\n'), root => fs.rmSync(path.join(root, 'f')));
	const keep = await deletion();
	assertSides(keep.conflicts[0], ['file', 'absent']);
	// The jj 0.44 path (no added_values), forced on any jj: same kinds, from `jj resolve --list`.
	keep.jj.hasAddedValues = false;
	const listed = await keep.repo.getConflicts((await keep.repo.getWorkingCopy()).commitId);
	assert.deepEqual(listed, [{ path: 'f', sides: ['file', 'absent'], unordered: true }]);
	assert.equal(conflictKind(listed[0], false), 'pickSide');
	assert.equal(conflictKind(keep.conflicts[0], false), 'pickSide');
	assert.deepEqual(conflictSideLabels(read(keep.root, 'f')), ['side1', 'side2']);
	await keep.repo.keepConflictSide('f', 0);
	assert.ok(!(await keep.repo.getWorkingCopy()).conflict);
	assert.equal(read(keep.root, 'f'), '1\n');

	const del = await deletion();
	await del.repo.keepConflictSide('f', 1);
	assert.ok(!(await del.repo.getWorkingCopy()).conflict);
	assert.ok(!fs.existsSync(path.join(del.root, 'f')));

	const binary = await conflictedMerge(root => write(root, 'b', 'a\0'), root => write(root, 'b', '1\0'), root => write(root, 'b', '2\0'));
	await binary.repo.keepConflictSide('b', 1);
	assert.ok(!(await binary.repo.getWorkingCopy()).conflict);
	assert.equal(read(binary.root, 'b'), '2\0');
});

test('conflictSideLabels reads jj diff, snapshot and git marker styles', () => {
	assert.deepEqual(conflictSideLabels([
		'<<<<<<< conflict 1 of 2',
		'%%%%%%% diff from: aaaa 1111 "base"',
		'\\\\\\\\\\\\\\        to: bbbb 2222 "one"',
		'-a',
		'+b',
		'+++++++ cccc 3333 "two \\"quoted\\""',
		'c',
		'>>>>>>> conflict 1 of 2 ends',
		'<<<<<<< conflict 2 of 2',
		'+++++++ dddd 4444 "later"',
	].join('\n')), ['one', 'two \\"quoted\\"']);
	assert.deepEqual(conflictSideLabels('x\n<<<<<<< aaaa 1111 "one"\na\n||||||| base\n=======\nb\n>>>>>>> bbbb 2222 "two"\n'), ['one', 'two']);
	assert.equal(conflictSideLabels('no markers\n'), undefined);
});

// --- Phase 2: line-level changes ------------------------------------------------------------

test('computeLineChanges uses VS Code LineChange conventions', () => {
	// modification of line 2
	assert.deepEqual(computeLineChanges('1\n2\n3\n', '1\nTWO\n3\n'),
		[{ originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 }]);
	// insertion after line 1
	assert.deepEqual(computeLineChanges('1\n3\n', '1\n2\n3\n'),
		[{ originalStartLineNumber: 1, originalEndLineNumber: 0, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 }]);
	// insertion at the top
	assert.deepEqual(computeLineChanges('1\n', '0\n1\n'),
		[{ originalStartLineNumber: 0, originalEndLineNumber: 0, modifiedStartLineNumber: 1, modifiedEndLineNumber: 1 }]);
	// deletion of lines 2-3
	assert.deepEqual(computeLineChanges('1\n2\n3\n4\n', '1\n4\n'),
		[{ originalStartLineNumber: 2, originalEndLineNumber: 3, modifiedStartLineNumber: 1, modifiedEndLineNumber: 0 }]);
	// two separate hunks; CRLF vs LF is not a change
	assert.equal(computeLineChanges('1\r\n2\r\n3\r\n4\r\n5\r\n', '1\nTWO\n3\n4\nFIVE\n').length, 2);
	assert.deepEqual(computeLineChanges('a\n', 'a\n'), []);
});

test('squashFileContent moves exactly the given content into the parent', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'f.txt', '1\n2\n3\n4\n5\n');
	write(root, 'g.txt', 'x\n');
	fs.mkdirSync(path.join(root, 'sub'));
	await repo.commit('parent');
	write(root, 'f.txt', '1\nTWO\n3\n4\nFIVE\n');
	write(root, 'g.txt', 'y\n');
	write(root, 'sub/new.txt', 'new\n');

	await repo.squashFileContent('@', '@-', 'f.txt', '1\nTWO\n3\n4\n5\n');
	const [parent] = await repo.getCommits('@-');
	assert.equal(parent.description, 'parent\n', 'parent keeps its description');
	assert.equal((await repo.show(parent.commitId, 'f.txt'))?.toString(), '1\nTWO\n3\n4\n5\n');
	assert.equal((await repo.show(parent.commitId, 'g.txt'))?.toString(), 'x\n', 'other files untouched');
	assert.equal(read(root, 'f.txt'), '1\nTWO\n3\n4\nFIVE\n', 'working copy unchanged on disk');
	const wc = await repo.getWorkingCopy();
	assert.deepEqual((await repo.getChanges(wc.commitId)).map(c => c.path).sort(), ['f.txt', 'g.txt', path.join('sub', 'new.txt')]);

	// A new file in a new directory can be moved too.
	await repo.squashFileContent('@', '@-', path.join('sub', 'new.txt'), 'new\n');
	assert.equal((await repo.show((await repo.getCommits('@-'))[0].commitId, path.join('sub', 'new.txt')))?.toString(), 'new\n');
});

test('splitFiles moves whole files into a new change before the original', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'a.txt', 'a\n');
	write(root, 'b.txt', 'b\n');
	write(root, 'c.txt', 'c\n');
	await repo.describe('@', 'three files');
	const before = await repo.getWorkingCopy();

	await repo.splitFiles('@', ['a.txt', 'c.txt'], 'a and c');
	const wc = await repo.getWorkingCopy();
	const [first] = await repo.getCommits('@-');
	// jj's rule: the selected part keeps the change id; the rest (still @) gets a new one.
	assert.equal(first.changeId, before.changeId);
	assert.notEqual(wc.changeId, before.changeId);
	assert.equal(wc.description, 'three files\n');
	assert.equal(first.description, 'a and c\n');
	assert.deepEqual((await repo.getChanges(first.commitId)).map(c => c.path).sort(), ['a.txt', 'c.txt']);
	assert.deepEqual((await repo.getChanges(wc.commitId)).map(c => c.path), ['b.txt']);
});

test('splitFileContent splits part of a file, in @ or in an earlier change', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'f.txt', '1\n2\n3\n4\n5\n');
	await repo.commit('base');
	write(root, 'f.txt', '1\nTWO\n3\n4\nFIVE\n');
	write(root, 'g.txt', 'g\n');
	await repo.describe('@', 'mixed');
	await repo.commit('mixed');
	const [mixed] = await repo.getCommits('@-');

	// Not @: split the TWO line (and nothing of g.txt) out of `mixed`.
	await repo.splitFileContent(mixed.commitId, 'f.txt', '1\nTWO\n3\n4\n5\n', 'the TWO fix');
	const [first] = await repo.getCommits(mixed.changeId); // the selected part keeps the change id
	const [rest] = await repo.getCommits(`children(${first.commitId}) & description(exact:"mixed\\n")`);
	assert.equal(first.description, 'the TWO fix\n');
	assert.equal(rest.description, 'mixed\n', 'the original keeps its description');
	assert.equal((await repo.show(first.commitId, 'f.txt'))?.toString(), '1\nTWO\n3\n4\n5\n');
	assert.equal(await repo.show(first.commitId, 'g.txt'), undefined, 'other files stay');
	assert.equal((await repo.show(rest.commitId, 'f.txt'))?.toString(), '1\nTWO\n3\n4\nFIVE\n', 'the original ends as before');
	assert.equal(read(root, 'f.txt'), '1\nTWO\n3\n4\nFIVE\n', 'files on disk unchanged');

	// @ itself: the files on disk stay as they are.
	write(root, 'f.txt', '1\nTWO\nTHREE\n4\nFIVE\nSIX\n');
	await repo.splitFileContent('@', 'f.txt', '1\nTWO\n3\n4\nFIVE\nSIX\n', 'six');
	const [six] = await repo.getCommits('@-');
	assert.equal(six.description, 'six\n');
	assert.equal((await repo.show(six.commitId, 'f.txt'))?.toString(), '1\nTWO\n3\n4\nFIVE\nSIX\n');
	assert.equal(read(root, 'f.txt'), '1\nTWO\nTHREE\n4\nFIVE\nSIX\n');
});

// --- Smaller gaps -----------------------------------------------------------------------------

test('a command that needs an editor fails fast instead of hanging (all platforms)', async () => {
	const { root, jj } = await makeRepo();
	const start = Date.now();
	await assert.rejects(jj.exec(root, ['describe']), /Failed to edit description/);
	assert.ok(Date.now() - start < 15000, 'failed fast');
});

test('parentTreeFile: the auto-merged parents base of a merge commit', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'f.txt', '1\n2\n3\n');
	write(root, 'g.txt', 'g\n');
	await repo.commit('base');
	write(root, 'f.txt', 'ONE\n2\n3\n');             // left changes f
	await repo.commit('left');
	const [base] = await repo.getCommits('description(exact:"base\n")');
	await repo.new([base.changeId]);
	write(root, 'g.txt', 'G\n');                       // right changes g
	await repo.describe('@', 'right');
	const [left] = await repo.getCommits('description(exact:"left\n")');
	const [right] = await repo.getCommits('description(exact:"right\n")');
	await repo.new([left.changeId, right.changeId]);  // @ = merge(left, right)
	write(root, 'f.txt', 'ONE\n2\nTHREE\n');           // edit in the merge itself
	write(root, 'new.txt', 'new\n');

	const wc = await repo.getWorkingCopy();
	assert.equal(wc.parents.length, 2);
	// Changed in @: base is the merged parents' version (left's change included).
	assert.equal((await repo.parentTreeFile(wc.commitId, 'f.txt'))?.toString(), 'ONE\n2\n3\n');
	// Unchanged in @: base is the file itself (right's change included).
	assert.equal((await repo.parentTreeFile(wc.commitId, 'g.txt'))?.toString(), 'G\n');
	// Added in @: no base.
	assert.equal(await repo.parentTreeFile(wc.commitId, 'new.txt'), undefined);
});

// --- Gerrit -----------------------------------------------------------------------------------

test('changeIdFromTrailers: Change-Id and Link forms', () => {
	const id = 'I91e2e637a34ef4f3579fef741dd206076a6a6964';
	assert.equal(changeIdFromTrailers([`Change-Id: ${id}`]), id);
	assert.equal(changeIdFromTrailers(['Signed-off-by: x', `Link: https://review.example.com/id/${id}`]), id);
	assert.equal(changeIdFromTrailers(['Link: https://example.com/docs']), undefined);
	assert.equal(changeIdFromTrailers([]), undefined);
});

test('gerritUploadArgs', () => {
	assert.deepEqual(gerritUploadArgs({ revisions: ['x'], remote: 'gerrit', remoteBranch: 'main', topic: ' t ', reviewers: ['a@x', ' '], hashtags: ['h'], wip: true }, true),
		['gerrit', 'upload', '-r', 'x', '--remote', 'gerrit', '--remote-branch', 'main', '--topic', 't', '--reviewer', 'a@x', '--hashtag', 'h', '--wip', '--dry-run']);
	assert.deepEqual(gerritUploadArgs({}, false), ['gerrit', 'upload']);
});

async function gerritRepo() {
	const { root, repo, jj } = await makeRepo();
	const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-gerrit-'));
	execFileSync('git', ['init', '--quiet', '--bare', remote]);
	// Gerrit takes topic/reviewers/WIP as push options; a plain git server must opt in.
	execFileSync('git', ['--git-dir', remote, 'config', 'receive.advertisePushOptions', 'true']);
	await jj.exec(root, ['git', 'remote', 'add', 'origin', remote]);
	write(root, 'base.txt', 'base\n');
	await repo.commit('base');
	await repo.setBookmark('main', '@-');
	await repo.gitPush({ bookmarks: ['main'] }, false);
	return { root, repo, jj, remote };
}

const remoteRef = (remote: string, ref: string) => {
	try {
		return execFileSync('git', ['--git-dir', remote, 'rev-parse', '--verify', '-q', ref]).toString().trim();
	} catch {
		return undefined;
	}
};

test('gerrit: config, Change-Ids, dry run, upload with options', async () => {
	const { root, repo, remote } = await gerritRepo();
	assert.deepEqual(await repo.getGerritConfig(), { defaultRemote: undefined, defaultRemoteBranch: undefined, reviewUrl: undefined, commitTrailers: undefined });
	await repo.setRepoConfig('gerrit.default-remote', 'origin');
	await repo.setRepoConfig('gerrit.default-remote-branch', 'main');
	await repo.setRepoConfig('gerrit.review-url', 'https://review.example.com/');
	assert.deepEqual(await repo.getGerritConfig(), { defaultRemote: 'origin', defaultRemoteBranch: 'main', reviewUrl: 'https://review.example.com', commitTrailers: undefined });
	assert.deepEqual(await repo.gitRemotes().then(r => r.map(x => x.name)), ['origin']);

	write(root, 'b.txt', 'b\n');
	await repo.commit('Add b');
	write(root, 'c.txt', 'c\n');
	await repo.describe('@', 'Add c');
	const [b] = await repo.getCommits('description(exact:"Add b\n")');
	const [c] = await repo.getCommits('@');
	assert.match(c.gerritChangeId, /^I[0-9a-f]{40}$/);
	assert.equal(c.hasChangeIdTrailer, false);

	const report = await repo.gerritUpload({ revisions: ['@'] }, true);
	assert.match(report, /Would push/);
	assert.equal(remoteRef(remote, 'refs/for/main'), undefined, 'dry run pushed nothing');

	await repo.gerritUpload({ revisions: ['@'], topic: 'my-topic', reviewers: ['r@example.com'], wip: true }, false);
	// With gerrit.review-url set, jj writes `Link: <url>/id/<Change-Id>` instead of `Change-Id:`.
	const uploaded = execFileSync('git', ['--git-dir', remote, 'log', '--format=%(trailers:key=Link,valueonly)', '-2', 'refs/for/main']).toString().split('\n').map(s => s.trim()).filter(Boolean);
	assert.deepEqual(uploaded, [`https://review.example.com/id/${c.gerritChangeId}`, `https://review.example.com/id/${b.gerritChangeId}`], 'one review per change, with the Change-Ids we show');

	// No description → jj refuses (the extension checks this before uploading).
	await repo.new();
	write(root, 'd.txt', 'd\n');
	await assert.rejects(repo.gerritUpload({ revisions: ['@'] }, true), /no description/);
});

test('gerrit: local Change-Id trailers via templates.commit_trailers', async () => {
	const { root, repo } = await gerritRepo();
	await repo.setRepoConfig('templates.commit_trailers', GERRIT_COMMIT_TRAILERS);
	assert.equal((await repo.getGerritConfig()).commitTrailers, GERRIT_COMMIT_TRAILERS);
	write(root, 'x.txt', 'x\n');
	await repo.commit('Add x');
	const [x] = await repo.getCommits('@-');
	assert.equal(x.hasChangeIdTrailer, true);
	assert.match(x.description, new RegExp(`Change-Id: ${x.gerritChangeId}`));
});

for (const reviewUrl of [undefined, 'https://review.example.com']) test(`gerrit: a submitted change is detected after fetch and cleaned up (${reviewUrl ? 'Link' : 'Change-Id'} trailers)`, async () => {
	const { root, repo, remote } = await gerritRepo();
	if (reviewUrl) {
		await repo.setRepoConfig('gerrit.review-url', reviewUrl);
	}
	write(root, 'b.txt', 'b\n');
	await repo.commit('Add b');
	write(root, 'c.txt', 'c\n');
	await repo.commit('Add c');                      // @ is now an empty change on top
	await repo.gerritUpload({ revisions: ['@-'], remote: 'origin', remoteBranch: 'main' }, false);

	// "Submit" in Gerrit: the uploaded commits (with Change-Id trailers) become main.
	execFileSync('git', ['--git-dir', remote, 'update-ref', 'refs/heads/main', remoteRef(remote, 'refs/for/main')!]);
	await repo.gitFetch();

	const landed = await repo.landedChanges();
	assert.deepEqual(landed.map(c => c.description).sort(), ['Add b\n', 'Add c\n']);

	await repo.rebaseOntoTrunkSkippingEmptied(landed.map(ref));
	assert.deepEqual(await repo.landedChanges(), []);
	const mutable = await repo.getCommits('mutable() & ~empty()');
	assert.deepEqual(mutable, [], 'local copies were abandoned');
	const [wc] = await repo.getCommits('@');
	const [trunk] = await repo.getCommits('trunk()');
	assert.deepEqual(wc.parents, [trunk.commitId], '@ now sits on the new trunk');
	assert.equal(read(root, 'c.txt'), 'c\n');
});

// --- Fetch: sync status, undo across fetches, timeouts -----------------------------------------

/** A repo with an `origin` that another clone ("upstream") can push to. */
async function syncRepos() {
	const { root, repo, jj } = await makeRepo();
	const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-sync-'));
	execFileSync('git', ['init', '--quiet', '--bare', remote]);
	await jj.exec(root, ['git', 'remote', 'add', 'origin', remote]);
	write(root, 'base.txt', 'base\n');
	await repo.commit('base');
	await repo.setBookmark('main', '@-');
	await repo.gitPush({ bookmarks: ['main'] }, false);

	const upRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-upstream-'));
	await jj.exec(upRoot, ['git', 'clone', remote, 'up']);
	const upDir = path.join(upRoot, 'up');
	await jj.exec(upDir, ['config', 'set', '--repo', 'user.name', 'Up']);
	await jj.exec(upDir, ['config', 'set', '--repo', 'user.email', 'up@example.com']);
	// Newer jj no longer tracks the remote's bookmarks on clone (older jj did: then this is a no-op).
	await jj.exec(upDir, ['bookmark', 'track', 'main@origin']).catch(() => undefined);
	const up = jj.open(upDir);
	const pushUpstream = async (...names: string[]) => {
		await jj.exec(upDir, ['new', 'main@origin']);
		for (const n of names) {
			write(upDir, `${n}.txt`, n);
			await up.commit(n);
		}
		await jj.exec(upDir, ['bookmark', 'set', 'main', '-r', '@-', '--allow-backwards']);
		await jj.exec(upDir, ['git', 'push', '-b', 'main']);
	};
	return { root, repo, remote, pushUpstream };
}

test('syncStatus: behind/ahead of trunk', async () => {
	const { root, repo, pushUpstream } = await syncRepos();
	write(root, 'mine.txt', 'mine\n');
	await repo.commit('my change');
	let sync = await repo.syncStatus();
	assert.deepEqual(sync, { trunk: 'main@origin', behind: 0, ahead: 1 });

	await pushUpstream('u1', 'u2');
	await repo.gitFetch();
	sync = await repo.syncStatus();
	assert.deepEqual(sync, { trunk: 'main@origin', behind: 2, ahead: 1 });
});

test('undo skips fetches and keeps what they brought in', async () => {
	const { repo, pushUpstream } = await syncRepos();
	await repo.describe('@', 'an action');
	await pushUpstream('u1');
	await repo.gitFetch();
	const [fetchedTrunk] = await repo.getCommits('main@origin');
	assert.match(fetchedTrunk.description, /u1/);

	// Undo targets the describe, not the fetch…
	await repo.snapshot();
	const state = computeUndoState(await repo.getOperations(100));
	assert.match(operationLabel(state.undoTarget!.first), /describe/);
	assert.equal((await applyPlan(repo, state.undoPlan!)), 'done');
	assert.equal((await repo.getWorkingCopy()).description, '');
	// …and the fetched remote bookmark survives the undo (op restore --what repo).
	const [trunkAfter] = await repo.getCommits('main@origin');
	assert.equal(trunkAfter.commitId, fetchedTrunk.commitId);
});

test('isBackgroundOperation', () => {
	const op = (description: string, args?: string, isSnapshot = false) => ({ id: 'x', parents: ['p'], description, time: { start: '', end: '' }, isSnapshot, args });
	assert.ok(isBackgroundOperation(op('snapshot working copy', undefined, true)));
	assert.ok(isBackgroundOperation(op('fetch from git remote(s) origin', 'jj git fetch')));
	assert.ok(isBackgroundOperation(op('import git refs', 'jj log')));
	assert.ok(!isBackgroundOperation(op('describe commit abc', 'jj describe -m x')));
	assert.ok(!isBackgroundOperation(op('push bookmark main', 'jj git push -b main')));
});

test('a fetch that hangs is aborted (process group killed)', async () => {
	const { root, repo, jj } = await makeRepo();
	const sockets: import('node:net').Socket[] = [];
	const server = http.createServer(() => { /* never answer */ });
	server.on('connection', s => sockets.push(s));
	await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
	const port = (server.address() as { port: number }).port;
	await jj.exec(root, ['git', 'remote', 'add', 'origin', `http://127.0.0.1:${port}/repo.git`]);
	try {
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 1500);
		const start = Date.now();
		await assert.rejects(repo.gitFetch({ signal: abort.signal }), (e: { cancelled?: boolean }) => e.cancelled === true);
		assert.ok(Date.now() - start < 10_000, 'returned promptly after abort');
		// The repository's command queue is usable again.
		assert.ok((await repo.getWorkingCopy()).commitId);
	} finally {
		sockets.forEach(s => s.destroy());
		server.close();
	}
});

test('Jj.atLeast compares the major.minor of jj --version', () => {
	const at = (version: string) => new Jj('jj', version, { info() { }, warn() { }, error() { }, trace() { } } as unknown as Logger);
	assert.ok(at('0.48.0-7c41378fabc3').atLeast(0, 48));
	assert.ok(at('0.48.1').atLeast(0, 47));
	assert.ok(at('1.2.0').atLeast(0, 48));
	assert.ok(!at('0.47.1-d16ee1fc').atLeast(0, 48));
	assert.ok(!at('0.44.0').atLeast(0, 48));
});

test('getWorkingCopyAndParents and getChangesOf: one query each, in parent order', async () => {
	const { root, repo } = await makeRepo();
	write(root, 'a.txt', 'a\n');
	await repo.describe('@', 'A');
	const [a] = await repo.getCommits('@');
	const [rootCommit] = await repo.getCommits('root()');
	await repo.new([rootCommit.commitId]); // an empty change beside A
	const [empty] = await repo.getCommits('@');
	await repo.new([ref(empty), ref(a)]); // merge: parents in this order
	write(root, 'm.txt', 'm\n');

	const { workingCopy, parents } = await repo.getWorkingCopyAndParents();
	assert.ok(workingCopy.currentWorkingCopy);
	assert.deepEqual(parents.map(p => p.changeId), [empty.changeId, a.changeId]);

	const changes = await repo.getChangesOf([workingCopy.commitId, ...parents.map(p => p.commitId)]);
	assert.deepEqual(changes.get(workingCopy.commitId)!.map(c => c.path), ['m.txt']);
	assert.deepEqual(changes.get(parents[0].commitId), []);
	assert.deepEqual(changes.get(parents[1].commitId)!.map(c => c.path), ['a.txt']);
	assert.deepEqual((await repo.getChanges(parents[1].commitId)).map(c => c.path), ['a.txt'], 'served from the cache');
});
