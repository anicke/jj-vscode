/*---------------------------------------------------------------------------------------------
 *  Runs inside the VS Code extension host (see runTest.ts). Drives the real extension:
 *  activation, SCM groups, the jj: file system, the Changes view, rebase, and undo.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as path from 'path';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as vscode from 'vscode';
import { commands, extensions, Range, Selection, Uri, window, workspace, WorkspaceEdit } from 'vscode';
import type { TestApi } from '../../main';
import { ChangeNode } from '../../changesView';
import { OperationNode } from '../../operationsView';
import { Resource } from '../../scmView';
import { fromJjUri, toJjUri } from '../../uri';

async function waitFor<T>(what: string, fn: () => T | undefined | false, timeoutMs = 15000): Promise<T> {
	const start = Date.now();
	for (; ;) {
		const value = fn();
		if (value) {
			return value;
		}
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise(r => setTimeout(r, 100));
	}
}

const tests: [string, (api: TestApi) => Promise<void>][] = [];
const test = (name: string, fn: (api: TestApi) => Promise<void>) => tests.push([name, fn]);

test('opens the repository and lists the working-copy change', async ({ model }) => {
	const repository = await waitFor('repository', () => model.repositories[0]);
	await waitFor('working copy resources', () => model.scmView(repository).workingCopyGroup.resourceStates.length > 0);
	assert.deepEqual(model.scmView(repository).workingCopyGroup.resourceStates.map(r => path.basename(r.resourceUri.fsPath)), ['A.txt']);
	assert.deepEqual(model.scmView(repository).parentGroup.resourceStates.map(r => path.basename(r.resourceUri.fsPath)), ['C.txt']);
});

test('jj: URIs serve file contents at a revision (quick diff base)', async ({ model }) => {
	const repository = model.repositories[0];
	const uri = toJjUri(Uri.file(path.join(repository.root, 'A.txt')), '@-');
	const content = Buffer.from(await workspace.fs.readFile(uri)).toString();
	assert.equal(content, 'A\n');
});

test('Changes view lists the stack and expands a change to its files', async ({ model, changesView }) => {
	const repository = model.repositories[0];
	const nodes = await changesView.getChildren() as ChangeNode[];
	const titles = nodes.map(n => n.commit.description.trim());
	assert.deepEqual(titles.slice(0, 4), ['', 'C', 'B', 'A']);
	const b = nodes.find(n => n.commit.description === 'B\n')!;
	const files = await changesView.getChildren(b);
	assert.equal(files.length, 1);
	assert.ok(repository.log.commits.length >= 4);
	for (const c of repository.log.commits) {
		assert.ok(c.changeIdPrefix.length > 0 && c.changeId.startsWith(c.changeIdPrefix), `${c.changeIdPrefix} is a prefix of ${c.changeId}`);
	}
});

test('move up (rebase) through the command, then undo it', async ({ model, changesView }) => {
	const repository = model.repositories[0];
	const order = () => repository.log.commits.filter(c => !c.immutable && !c.currentWorkingCopy).map(c => c.description.trim());
	assert.deepEqual(order(), ['C', 'B', 'A']);

	const nodes = await changesView.getChildren() as ChangeNode[];
	const a = nodes.find(n => n.commit.description === 'A\n')!;
	await commands.executeCommand('jj.change.moveUp', a);
	await waitFor('rebased order', () => order().join() === 'C,A,B');

	await commands.executeCommand('jj.undo', model.scmView(repository).sourceControl);
	await waitFor('original order after undo', () => order().join() === 'C,B,A');

	// The working-copy edit survived rebase + undo.
	const disk = Buffer.from(await workspace.fs.readFile(Uri.file(path.join(repository.root, 'A.txt')))).toString();
	assert.equal(disk, 'A modified\n');
});

test('describe from the SCM input box', async ({ model }) => {
	const repository = model.repositories[0];
	model.scmView(repository).sourceControl.inputBox.value = 'hello from vscode';
	await commands.executeCommand('jj.describe', model.scmView(repository).sourceControl);
	await waitFor('description', () => repository.workingCopy?.description === 'hello from vscode\n');
});

test('resolve conflicts in the merge editor (code --wait --merge, via jj resolve), several selected', async ({ model, userDataDir }) => {
	// The `code` CLI must reach *this* test instance, never the developer's own VS Code.
	assert.equal(userDataDir, process.env.JJ_VSCODE_TEST_USER_DATA_DIR, `derived user data dir is the test instance (derived: ${userDataDir})`);
	const repository = model.repositories[0];
	const jj = repository.jj;
	const files = ['conflict.txt', 'conflict2.txt'].map(f => path.join(repository.root, f));
	const writeAll = (text: string) => files.forEach(f => fs.writeFileSync(f, text));

	await jj.new();
	writeAll('base\n'); await jj.commit('cbase');
	writeAll('one\n'); await jj.commit('cone');
	writeAll('two\n'); await jj.commit('ctwo');
	const [cbase] = await jj.getCommits('description(exact:"cbase\n")');
	const [ctwo] = await jj.getCommits('description(exact:"ctwo\n")');
	await jj.rebase('source', [ctwo.changeId], 'onto', [cbase.changeId]);
	// Resolve the jj way, in a new change on top: @ inherits the conflicts without changing the
	// files, so they are not in @'s diff, yet they must be listed under Conflicts.
	await jj.new([ctwo.changeId]);
	await repository.refresh();
	const conflicts = await waitFor('conflict resources', () => {
		const states = model.scmView(repository).conflictsGroup.resourceStates as Resource[];
		return states.length === 2 && states;
	});

	// A multi-selection in the SCM view: VS Code passes each selected resource as its own argument.
	const resolving = commands.executeCommand('jj.resolve', ...conflicts);

	// The merge editor's tab input (TabInputTextMerge) has base/input1/input2/result URIs.
	// jj resolve opens one merge editor per file, the next once the previous one is completed.
	type MergeInput = { base: Uri; input1: Uri; input2: Uri; result: Uri };
	const isMerge = (input: unknown): input is MergeInput => !!input && typeof input === 'object' && 'result' in input && 'input1' in input;
	for (let i = 0; i < files.length; i++) {
		const tab = await waitFor(`merge editor tab ${i + 1}`, () => window.tabGroups.all.flatMap(g => g.tabs).find(t => isMerge(t.input)), 30000);
		const result = (tab.input as MergeInput).result;
		const doc = await workspace.openTextDocument(result);
		// jj pre-fills the output with conflict markers; the merge editor then replaces them with its
		// own starting result (base + non-conflicting changes). Edit only after that, as a user would.
		await waitFor('merge editor to initialize the result', () => !doc.getText().includes('<<<<<<<'), 30000);
		const edit = new WorkspaceEdit();
		edit.replace(result, new Range(0, 0, doc.lineCount, 0), 'merged by test\n');
		await workspace.applyEdit(edit);
		await doc.save();
		await window.tabGroups.close(tab);
		await waitFor('merge editor tab closed', () => !window.tabGroups.all.flatMap(g => g.tabs).includes(tab));
	}

	await resolving;
	await waitFor('conflicts gone', () => model.scmView(repository).conflictsGroup.resourceStates.length === 0);
	for (const file of files) {
		assert.equal(fs.readFileSync(file, 'utf8'), 'merged by test\n');
	}
	assert.ok(!repository.workingCopy?.conflict);
});

/**
 * Commits `base`, then one child of it per side, each made by its function; ends with @ on a new
 * merge of the sides. Returns the change ids of base and the sides.
 */
async function conflictedMerge(repository: TestApi['model']['repositories'][number], name: string, base: () => void, ...sides: (() => void)[]): Promise<{ base: string; sides: string[] }> {
	const jj = repository.jj;
	const changeId = async (description: string) => (await jj.getCommits(`description(exact:"${description}\n")`))[0].changeId;
	await jj.new();
	base(); await jj.commit(`${name} base`);
	const baseId = await changeId(`${name} base`);
	const ids: string[] = [];
	for (const [i, side] of sides.entries()) {
		await jj.new([baseId]);
		side(); await jj.commit(`${name}${i + 1}`);
		ids.push(await changeId(`${name}${i + 1}`));
	}
	await jj.new(ids);
	await repository.refresh();
	return { base: baseId, sides: ids };
}

test('resolve a selection of conflicts of each kind: keep a side of a deletion, edit 3-sided markers away; unconflicted files are skipped', async ({ model }) => {
	const repository = model.repositories[0];
	const root = repository.root;
	const del = path.join(root, 'kinds-deleted.txt');
	const three = path.join(root, 'kinds-three.txt');
	const plain = path.join(root, 'kinds-plain.txt');
	// side1 changes both files, side2 deletes one and changes the other, side3 changes only the
	// other: a 2-sided deletion conflict (side3 kept the base) and a 3-sided text conflict.
	await conflictedMerge(repository, 'kinds',
		() => { fs.writeFileSync(del, 'base\n'); fs.writeFileSync(three, 'base\n'); },
		() => { fs.writeFileSync(del, 'one\n'); fs.writeFileSync(three, 'one\n'); },
		() => { fs.rmSync(del); fs.writeFileSync(three, 'two\n'); },
		() => fs.writeFileSync(three, 'three\n'));
	fs.writeFileSync(plain, 'not conflicted\n');
	await repository.refresh();

	const view = model.scmView(repository);
	const resource = (file: string, states: readonly vscode.SourceControlResourceState[]) => states.find(r => r.resourceUri.fsPath === file) as Resource | undefined;
	const [delR, threeR, plainR] = await waitFor('two conflicts and a changed file', () => {
		const found = [resource(del, view.conflictsGroup.resourceStates), resource(three, view.conflictsGroup.resourceStates), resource(plain, view.workingCopyGroup.resourceStates)];
		return found.every(r => r) && found as Resource[];
	});
	assert.equal(repository.conflicts.get(path.relative(root, del))?.sides.length, 2);
	assert.equal(repository.conflicts.get(path.relative(root, three))?.sides.length, 3);

	const originalPick = window.showQuickPick;
	let offered: { labels: string[]; placeHolder?: string } | undefined;
	(window as { showQuickPick: unknown }).showQuickPick = async (items: readonly vscode.QuickPickItem[], options?: vscode.QuickPickOptions) => {
		offered = { labels: items.map(i => i.label), placeHolder: options?.placeHolder };
		return items.find(i => i.label.includes('kinds1')); // the side that changed the file
	};
	try {
		await commands.executeCommand('jj.resolve', delR, threeR, plainR);
	} finally {
		(window as { showQuickPick: unknown }).showQuickPick = originalPick;
	}

	// The deletion conflict: a quick pick of the two sides, named after their changes.
	assert.ok(offered, 'a quick pick for the deletion conflict');
	assert.equal(offered.labels.length, 2);
	assert.ok(offered.labels.some(l => l.includes('kinds1')) && offered.labels.some(l => l.includes('kinds2')), `side labels: ${offered.labels}`);
	assert.match(offered.placeHolder ?? '', /deleted/);
	assert.equal(fs.readFileSync(del, 'utf8'), 'one\n');

	// The 3-sided conflict: opened in an editor to resolve by hand; removing the markers resolves it.
	const editor = await waitFor('the 3-sided file in an editor', () => window.visibleTextEditors.find(e => e.document.uri.fsPath === three));
	assert.match(editor.document.getText(), /<<<<<<<|%%%%%%%|\+\+\+\+\+\+\+/);
	const edit = new WorkspaceEdit();
	edit.replace(editor.document.uri, new Range(0, 0, editor.document.lineCount, 0), 'resolved by hand\n');
	await workspace.applyEdit(edit);
	await editor.document.save();
	await repository.refresh();

	await waitFor('both conflicts resolved', () => view.conflictsGroup.resourceStates.length === 0 && !repository.workingCopy?.conflict);
	assert.equal(fs.readFileSync(plain, 'utf8'), 'not conflicted\n', 'the unconflicted file is untouched');
	assert.ok(resource(plain, view.workingCopyGroup.resourceStates), 'and still changed in @');
	await commands.executeCommand('workbench.action.closeAllEditors');
});

test('resolve a binary conflict by keeping a side, and a file/directory conflict on disk', async ({ model }) => {
	const repository = model.repositories[0];
	const root = repository.root;
	const binary = path.join(root, 'ondisk.bin');
	const entry = path.join(root, 'ondisk-entry');
	// side1 makes the entry a directory, side2 changes it as a file; both change the binary file.
	await conflictedMerge(repository, 'ondisk',
		() => { fs.writeFileSync(binary, 'base\0'); fs.writeFileSync(entry, 'base\n'); },
		() => { fs.writeFileSync(binary, 'one\0'); fs.rmSync(entry); fs.mkdirSync(entry); fs.writeFileSync(path.join(entry, 'inner.txt'), 'one\n'); },
		() => { fs.writeFileSync(binary, 'two\0'); fs.writeFileSync(entry, 'two\n'); });

	const view = model.scmView(repository);
	const resource = (file: string) => view.conflictsGroup.resourceStates.find(r => r.resourceUri.fsPath === file) as Resource | undefined;
	const [binaryR, entryR] = await waitFor('binary and file/directory conflicts', () => {
		const found = [resource(binary), resource(entry)];
		return found.every(r => r) && found as Resource[];
	});

	const originalPick = window.showQuickPick;
	const originalInfo = window.showInformationMessage;
	let offered: vscode.QuickPickItem[] | undefined;
	const messages: string[] = [];
	(window as { showQuickPick: unknown }).showQuickPick = async (items: readonly vscode.QuickPickItem[]) => {
		offered = [...items];
		return items[1];
	};
	(window as { showInformationMessage: unknown }).showInformationMessage = async (message: string) => { messages.push(message); return undefined; };
	try {
		await commands.executeCommand('jj.resolve', binaryR, entryR);
	} finally {
		(window as { showQuickPick: unknown }).showQuickPick = originalPick;
		(window as { showInformationMessage: unknown }).showInformationMessage = originalInfo;
	}

	// The binary file can't be merged: a quick pick of its two sides, marked as binary.
	assert.ok(offered, 'a quick pick for the binary conflict');
	assert.equal(offered.length, 2);
	assert.ok(offered.every(i => i.description === 'binary file'), `descriptions: ${offered.map(i => i.description)}`);
	const kept = fs.readFileSync(binary, 'utf8');
	assert.ok(kept === 'one\0' || kept === 'two\0', `kept one side as it is: ${JSON.stringify(kept)}`);
	await waitFor('binary conflict resolved', () => !resource(binary));

	// The file/directory conflict: no merge, just what to do on disk, which jj records.
	assert.ok(messages.some(m => m.includes('ondisk-entry') && m.includes('directory') && m.includes('Delete')), `messages: ${messages}`);
	// jj wrote a placeholder file describing the conflict, and ignores edits to it.
	assert.ok(fs.statSync(entry).isFile());
	fs.writeFileSync(entry, 'edited in place\n');
	await repository.refresh();
	assert.ok(resource(entry), 'editing the placeholder does not resolve it');
	// Deleting it does (the snapshot records the deletion); then the path can be made anew.
	fs.rmSync(entry);
	await repository.refresh();
	await waitFor('file/directory conflict resolved', () => view.conflictsGroup.resourceStates.length === 0 && !repository.workingCopy?.conflict);
	fs.mkdirSync(entry);
	fs.writeFileSync(path.join(entry, 'inner.txt'), 'kept the directory\n');
	await repository.refresh();
	assert.ok(!repository.workingCopy?.conflict);
	const changed = (await repository.jj.getChanges((await repository.jj.getWorkingCopy()).commitId)).map(c => c.path);
	assert.ok(changed.includes('ondisk-entry/inner.txt'), `@ has the new directory's file: ${changed}`);
});

test('closing the merge editor keeps the conflict; resolving a conflicted change starts a new change on it', async ({ model, changesView }) => {
	const repository = model.repositories[0];
	const file = path.join(repository.root, 'abandon.txt');
	const { sides } = await conflictedMerge(repository, 'abandon',
		() => fs.writeFileSync(file, 'base\n'), () => fs.writeFileSync(file, 'one\n'), () => fs.writeFileSync(file, 'two\n'));
	const view = model.scmView(repository);
	const conflict = await waitFor('conflict resource', () => view.conflictsGroup.resourceStates[0] as Resource | undefined);
	const markers = fs.readFileSync(file, 'utf8');

	const resolving = commands.executeCommand('jj.resolve', conflict);
	type MergeInput = { result: Uri; input1: Uri };
	const isMerge = (input: unknown): input is MergeInput => !!input && typeof input === 'object' && 'result' in input && 'input1' in input;
	const tab = await waitFor('merge editor tab', () => window.tabGroups.all.flatMap(g => g.tabs).find(t => isMerge(t.input)), 30000);
	// Close it as a user who changed their mind would: without saving the result.
	const doc = await workspace.openTextDocument((tab.input as MergeInput).result);
	await waitFor('merge editor to initialize the result', () => !doc.getText().includes('<<<<<<<'), 30000);
	await commands.executeCommand('workbench.action.files.revert', doc.uri);
	await window.tabGroups.close(tab);
	await resolving;

	await repository.refresh();
	assert.ok(repository.workingCopy?.conflict, 'still conflicted');
	assert.equal(view.conflictsGroup.resourceStates.length, 1);
	assert.equal(fs.readFileSync(file, 'utf8'), markers, 'the file keeps its conflict markers');

	// jj.change.resolve on the conflicted merge, once it is no longer @ (described, so jj keeps it
	// when @ moves away): a new change on top of it.
	await repository.jj.describe('@', 'abandon merge');
	const [merge] = await repository.jj.getCommits('@');
	await repository.jj.new([sides[0]]);
	await repository.refresh();
	const node = (await changesView.getChildren() as ChangeNode[]).find(n => n.commit.changeId === merge.changeId);
	assert.ok(node, 'the conflicted merge is listed');
	assert.ok(node.commit.conflict);
	await commands.executeCommand('jj.change.resolve', node);
	await waitFor('@ on the conflicted merge', () => repository.workingCopy?.parents?.length === 1 && repository.parents[0]?.changeId === merge.changeId);
	assert.ok(repository.workingCopy?.conflict, 'the new change inherits the conflict');
	await waitFor('conflict listed for the new change', () => view.conflictsGroup.resourceStates.length === 1);

	// Leave a resolved working copy for the tests after this one.
	await repository.jj.new([sides[0]]);
	await repository.refresh();
});

test('move selected lines to the parent, then discard the rest from the editor', async ({ model }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	const file = path.join(repository.root, 'lines.txt');

	await jj.new();
	fs.writeFileSync(file, '1\n2\n3\n4\n5\n');
	await jj.commit('lines parent');
	fs.writeFileSync(file, '1\nTWO\n3\n4\nFIVE\n');
	await repository.refresh();

	const editor = await window.showTextDocument(Uri.file(file));
	editor.selections = [new Selection(1, 0, 1, 0)]; // line 2
	await commands.executeCommand('jj.moveSelectedToParent');

	const [parent] = await jj.getCommits('@-');
	assert.equal(parent.description, 'lines parent\n');
	assert.equal((await jj.show(parent.commitId, 'lines.txt'))?.toString(), '1\nTWO\n3\n4\n5\n');
	assert.equal(fs.readFileSync(file, 'utf8'), '1\nTWO\n3\n4\nFIVE\n', 'file on disk unchanged');

	editor.selections = [new Selection(4, 0, 4, 0)]; // line 5
	await commands.executeCommand('jj.discardSelectedRanges');
	assert.equal(fs.readFileSync(file, 'utf8'), '1\nTWO\n3\n4\n5\n');
	await repository.refresh();
	assert.deepEqual(model.scmView(repository).workingCopyGroup.resourceStates.length, 0, 'nothing left in @');
});

test('askpass: git credential prompts during fetch are answered from a VS Code input box', async ({ model }) => {
	const repository = model.repositories[0];

	// A remote that always demands Basic auth and records what it receives.
	const auth: string[] = [];
	const server = http.createServer((req, res) => {
		auth.push(req.headers.authorization ?? '');
		res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' });
		res.end();
	});
	await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
	const port = (server.address() as { port: number }).port;
	execFileSync(process.env.JJ_PATH || 'jj', ['git', 'remote', 'add', 'authtest', `http://127.0.0.1:${port}/repo.git`], { cwd: repository.root });

	// Stand in for the user typing into the input boxes.
	const prompts: string[] = [];
	const original = vscode.window.showInputBox;
	(vscode.window as { showInputBox: unknown }).showInputBox = async (options?: vscode.InputBoxOptions) => {
		prompts.push(`${options?.placeHolder} | ${options?.prompt} | password=${!!options?.password}`);
		return /password/i.test(options?.placeHolder ?? '') ? 'hunter2' : 'jjuser';
	};
	try {
		await repository.jj.gitFetch({ remote: 'authtest' }).catch(() => undefined); // the fake server never succeeds
	} finally {
		(vscode.window as { showInputBox: unknown }).showInputBox = original;
		server.close();
		execFileSync(process.env.JJ_PATH || 'jj', ['git', 'remote', 'remove', 'authtest'], { cwd: repository.root });
	}

	assert.equal(prompts.length, 2, `prompts: ${JSON.stringify(prompts)}`);
	assert.match(prompts[0], /^Username .*password=false/);
	assert.match(prompts[1], /^Password .*password=true/);
	assert.ok(auth.includes('Basic ' + Buffer.from('jjuser:hunter2').toString('base64')), `server saw: ${JSON.stringify(auth)}`);
});

test('describe a change in an editor tab: multi-line, JJ: lines dropped, applied on save', async ({ model, changesView }) => {
	const repository = model.repositories[0];
	const nodes = await changesView.getChildren() as ChangeNode[];
	const node = nodes.find(n => n.commit.currentWorkingCopy)!;
	await commands.executeCommand('jj.change.describe', node);

	const editor = await waitFor('description editor', () => window.visibleTextEditors.find(e => e.document.uri.fsPath.endsWith('.jjdescription')));
	assert.match(editor.document.getText(), /^JJ: Description of change/m);
	await editor.edit(b => b.replace(new Range(0, 0, editor.document.lineCount, 0), 'Title line\n\nBody line one\nBody line two\nJJ: ignored\n'));
	await editor.document.save();
	await waitFor('multi-line description', () => repository.workingCopy?.description === 'Title line\n\nBody line one\nBody line two\n');
	await commands.executeCommand('workbench.action.closeActiveEditor');
});

test('quick diff base for a merge working copy is the merged parents tree', async ({ model }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	const f = path.join(repository.root, 'merged.txt');
	await jj.new();
	fs.writeFileSync(f, '1\n2\n3\n'); await jj.commit('mbase');
	fs.writeFileSync(f, 'ONE\n2\n3\n'); await jj.commit('mleft');
	const [mbase] = await jj.getCommits('description(exact:"mbase\n")');
	const [mleft] = await jj.getCommits('description(exact:"mleft\n")');
	await jj.new([mbase.changeId]);
	fs.writeFileSync(path.join(repository.root, 'other.txt'), 'right side\n');
	await jj.describe('@', 'mright');
	const [mright] = await jj.getCommits('description(exact:"mright\n")');
	await jj.new([mleft.changeId, mright.changeId]);
	fs.writeFileSync(f, 'ONE\n2\nTHREE\n');
	await repository.refresh();
	await waitFor('merge working copy', () => repository.parents.length === 2);

	const base = Buffer.from(await workspace.fs.readFile(toJjUri(Uri.file(f), '@-'))).toString();
	assert.equal(base, 'ONE\n2\n3\n');
	// And the SCM resource's diff has a left side (it had none for merges before).
	const resource = await waitFor('resource', () => model.scmView(repository).workingCopyGroup.resourceStates.find(r => r.resourceUri.fsPath === f) as Resource | undefined);
	assert.ok(resource.diffUris.left, 'diff has a base for a merge');
});

test('graph view: state, a drop (rebase message), and webview context-menu commands', async ({ model, graphView }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	await jj.new();
	for (const name of ['g1', 'g2', 'g3']) {
		fs.writeFileSync(path.join(repository.root, `${name}.txt`), name);
		await jj.commit(name);
	}
	await repository.refresh();
	const find = (d: string) => repository.log.commits.find(c => c.description === `${d}\n`)!;
	const order = () => repository.log.commits.filter(c => /^g\d\n$/.test(c.description)).map(c => c.description.trim());
	assert.deepEqual(order(), ['g3', 'g2', 'g1']);

	// The state the webview renders.
	const state = graphView.buildState();
	assert.equal(state.type, 'state');
	if (state.type === 'state') {
		assert.ok(state.commits.some(c => c.wc), 'working copy present');
		assert.ok(state.commits.find(c => c.root)?.immutable, 'root is immutable');
		assert.ok(state.commits.every(c => c.parents.every(p => typeof p === 'string')));
	}

	// Dropping g1 just above g3 with Alt (= insert after g3, only this change).
	await graphView.handleMessage({ type: 'rebase', op: { mode: 'revision', sources: [find('g1').commitId], placement: 'after', target: find('g3').commitId } });
	await waitFor('g1 moved to the top', () => order().join() === 'g1,g3,g2');

	// Context-menu commands from the webview receive its data-vscode-context object.
	const g2 = find('g2');
	await commands.executeCommand('jj.change.new', { webviewSection: 'change', repoRoot: repository.root, commitId: g2.commitId });
	await waitFor('new change on g2', () => repository.workingCopy?.parents[0] === g2.commitId);
	await commands.executeCommand('jj.undo', model.scmView(repository).sourceControl);
	await commands.executeCommand('jj.undo', model.scmView(repository).sourceControl);
	await waitFor('undo the new and the rebase', () => order().join() === 'g3,g2,g1');
});

test('gerrit: upload a change, submit it on the server, fetch, clean up the landed copy', async ({ model, graphView }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	const jjBin = process.env.JJ_PATH || 'jj';
	const remote = fs.mkdtempSync(path.join(require('os').tmpdir(), 'jj-vscode-it-gerrit-'));
	execFileSync('git', ['init', '--quiet', '--bare', remote]);
	execFileSync('git', ['--git-dir', remote, 'config', 'receive.advertisePushOptions', 'true']);
	execFileSync(jjBin, ['git', 'remote', 'add', 'origin', remote], { cwd: repository.root });
	await jj.setRepoConfig('gerrit.default-remote', 'origin');
	await jj.setRepoConfig('gerrit.default-remote-branch', 'main');
	await jj.setRepoConfig('gerrit.review-url', 'https://review.example.com');

	// A change on root(), so the upload contains just this change.
	const [root] = await jj.getCommits('root()');
	await jj.new([root.changeId]);
	fs.writeFileSync(path.join(repository.root, 'gerrit.txt'), 'for review\n');
	await jj.describe('@', 'Change for review');
	await repository.refresh();
	assert.ok(repository.gerritMode, 'gerrit.* config turns on Gerrit mode');
	const change = repository.workingCopy!;

	// Answer the dialogs as a user would.
	const answers: string[] = [];
	const original = vscode.window.showInformationMessage;
	(vscode.window as { showInformationMessage: unknown }).showInformationMessage = async (message: string, ...rest: unknown[]) => {
		answers.push(message);
		const items = rest.filter((r): r is string => typeof r === 'string');
		if (message.startsWith('Upload 1 change to Gerrit (origin → main)')) { return 'Upload'; }
		if (message.includes('submitted in Gerrit')) { return 'Rebase onto Trunk and Drop Them'; }
		return items.includes("Don't Ask Again") ? "Don't Ask Again" : undefined;
	};
	try {
		const node = graphView.nodeFromContext({ webviewSection: 'change', repoRoot: repository.root, commitId: change.commitId })!;
		await commands.executeCommand('jj.change.gerritUpload', node);
		const uploaded = execFileSync('git', ['--git-dir', remote, 'log', '-1', '--format=%s|%(trailers:key=Link,valueonly)', 'refs/for/main']).toString().trim();
		assert.equal(uploaded, `Change for review|https://review.example.com/id/${change.gerritChangeId}`);

		// Gerrit submits it: the uploaded commit becomes main on the server.
		execFileSync('git', ['--git-dir', remote, 'update-ref', 'refs/heads/main', 'refs/for/main']);
		await commands.executeCommand('jj.git.fetch', model.scmView(repository).sourceControl);
		await waitFor('submitted change cleaned up', () =>
			!repository.log.commits.some(c => c.changeId === change.changeId && !c.immutable), 20000);
		assert.ok(answers.some(a => a.includes('submitted in Gerrit')), `asked about cleanup: ${JSON.stringify(answers)}`);
		assert.equal(fs.readFileSync(path.join(repository.root, 'gerrit.txt'), 'utf8'), 'for review\n', 'content is on trunk');
	} finally {
		(vscode.window as { showInformationMessage: unknown }).showInformationMessage = original;
	}
});

test('every contributed command is registered by the extension', async () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
	const registered = new Set(await commands.getCommands(true));
	const missing = pkg.contributes.commands.map((c: { command: string }) => c.command).filter((c: string) => !registered.has(c));
	assert.deepEqual(missing, []);
});

test('disable and enable VS Code\'s Git extension for this workspace only', async () => {
	const workspaceValue = () => workspace.getConfiguration('git').inspect<boolean>('enabled')?.workspaceValue;
	await commands.executeCommand('jj.disableGit');
	assert.equal(workspaceValue(), false);
	await commands.executeCommand('jj.enableGit');
	assert.equal(workspaceValue(), true);
	await workspace.getConfiguration('git').update('enabled', undefined, vscode.ConfigurationTarget.Workspace);
});

test('keybinding path (no arguments): jj new, squash all, describe in editor, Ctrl+Enter setting', async ({ model }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	const file = path.join(repository.root, 'keys.txt');
	await jj.new();
	fs.writeFileSync(file, 'one\n');
	await jj.describe('@', 'keys parent');
	await repository.refresh();
	await window.showTextDocument(Uri.file(file)); // commands act on the active editor's repo

	// Alt+J N
	const before = repository.workingCopy!.changeId;
	await commands.executeCommand('jj.new');
	await waitFor('new change', () => repository.workingCopy?.changeId !== before && repository.parents[0]?.changeId === before);

	// Alt+J S: edit, then squash everything in @ into @-
	fs.writeFileSync(file, 'one\ntwo\n');
	await commands.executeCommand('jj.squashAll');
	const [parent] = await jj.getCommits('@-');
	assert.equal(parent.changeId, before);
	assert.equal((await jj.show(parent.commitId, 'keys.txt'))?.toString(), 'one\ntwo\n');
	await repository.refresh();
	assert.equal(model.scmView(repository).workingCopyGroup.resourceStates.length, 0, '@ is empty after squash');
	assert.equal(model.scmView(repository).workingCopyGroup.hideWhenEmpty, undefined, 'Working Copy stays visible when empty');
	assert.equal(model.scmView(repository).workingCopyGroup.contextValue, 'empty', 'header actions hidden when empty');
	assert.equal(model.scmView(repository).workingCopyGroup.label, `Working Copy · ${repository.workingCopy!.changeIdPrefix}`);

	// Alt+J D
	await commands.executeCommand('jj.describeInEditor');
	await waitFor('description editor', () => window.visibleTextEditors.find(e => e.document.uri.fsPath.endsWith('.jjdescription')));
	await commands.executeCommand('workbench.action.closeActiveEditor');

	// jj.inputBox.acceptAction switches what Ctrl+Enter runs.
	const config = workspace.getConfiguration('jj');
	await config.update('inputBox.acceptAction', 'commit', vscode.ConfigurationTarget.Global);
	await waitFor('accept = commit', () => model.scmView(repository).sourceControl.acceptInputCommand?.command === 'jj.commit');
	await config.update('inputBox.acceptAction', undefined, vscode.ConfigurationTarget.Global);
	await waitFor('accept = describe', () => model.scmView(repository).sourceControl.acceptInputCommand?.command === 'jj.describe');
});

test('fetch: status bar sync item; silent auto-fetch never prompts and pauses; manual fetch resumes', async ({ model }) => {
	const repository = model.repositories[0];
	const jjBin = process.env.JJ_PATH || 'jj';
	const syncItem = () => model.scmView(repository).sourceControl.statusBarCommands?.find(c => c.command === 'jj.git.fetch');

	// `origin` (from the Gerrit test) has a main bookmark, so there is a trunk to compare with.
	await commands.executeCommand('jj.git.fetch', model.scmView(repository).sourceControl);
	await waitFor('sync item', () => syncItem());
	// Clicking the change id opens the description editor (it used to run jj describe with the
	// input box's contents).
	assert.equal(model.scmView(repository).sourceControl.statusBarCommands?.[0].command, 'jj.describeInEditor');
	assert.match(syncItem()!.title, /^\$\(sync\) \d+↓ \d+↑$/);

	// A remote that demands credentials, fetched in the background.
	const prompts: string[] = [];
	const server = http.createServer((_req, res) => { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }); res.end(); });
	await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
	const port = (server.address() as { port: number }).port;
	execFileSync(jjBin, ['git', 'remote', 'add', 'needsauth', `http://127.0.0.1:${port}/r.git`], { cwd: repository.root });
	execFileSync(jjBin, ['config', 'set', '--repo', 'git.fetch', '["needsauth"]'], { cwd: repository.root });
	const config = workspace.getConfiguration('jj');
	await config.update('autofetch', true, vscode.ConfigurationTarget.Global);
	const original = vscode.window.showInputBox;
	(vscode.window as { showInputBox: unknown }).showInputBox = async (o?: vscode.InputBoxOptions) => { prompts.push(String(o?.placeHolder)); return 'x'; };
	try {
		assert.equal(await repository.autoFetcher.runOnce(), false);
		assert.deepEqual(prompts, [], 'a background fetch never prompts');
		assert.ok(repository.autoFetcher.pausedReason, 'auto-fetch paused after the failure');
		assert.match(syncItem()!.title, /sync-ignored/);
	} finally {
		(vscode.window as { showInputBox: unknown }).showInputBox = original;
		execFileSync(jjBin, ['config', 'unset', '--repo', 'git.fetch'], { cwd: repository.root });
		execFileSync(jjBin, ['git', 'remote', 'remove', 'needsauth'], { cwd: repository.root });
		server.close();
	}

	// A successful manual fetch resumes it.
	await commands.executeCommand('jj.git.fetch', model.scmView(repository).sourceControl);
	await waitFor('auto-fetch resumed', () => !repository.autoFetcher.pausedReason);
	await config.update('autofetch', undefined, vscode.ConfigurationTarget.Global);
});

test('squash workflow: Alt+J V shows all of @; move lines from inside it; views follow; Alt+J Shift+V shows @-', async ({ model, graphView }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	const file = path.join(repository.root, 'flow.txt');
	const other = path.join(repository.root, 'flow2.txt');
	await jj.new();
	fs.writeFileSync(file, '1\n2\n3\n');
	await jj.commit('flow parent');
	fs.writeFileSync(file, '1\nTWO\n3\nFOUR\n');
	fs.writeFileSync(other, 'other\n');
	await repository.refresh();
	const tabs = () => window.tabGroups.all.flatMap(g => g.tabs);

	// Alt+J V: one tab with every file of @.
	await commands.executeCommand('jj.diffWorkingCopy');
	const wcTab = await waitFor('working copy diff tab', () => tabs().find(t => t.label.includes('working copy')));
	assert.ok(wcTab);

	// The right-hand editors of the multi-file diff are the real files: the line commands work there.
	const editor = await waitFor('flow.txt editor inside the diff', () =>
		window.visibleTextEditors.find(e => e.document.uri.scheme === 'file' && e.document.uri.fsPath === file), 10000);
	editor.selections = [new Selection(1, 0, 1, 0)]; // the "TWO" line
	await commands.executeCommand('jj.moveSelectedToParent', editor.document.uri);
	const [parent] = await jj.getCommits('@-');
	assert.equal((await jj.show(parent.commitId, 'flow.txt'))?.toString(), '1\nTWO\n3\n');

	// The diff's left side (@-, symbolic) follows the squash.
	const left = await workspace.openTextDocument(toJjUri(Uri.file(file), '@-'));
	await waitFor('left side refreshed', () => left.getText() === '1\nTWO\n3\n', 10000);

	// Alt+J Shift+V: the change being built (@- against its parent).
	await commands.executeCommand('jj.diffParent');
	await waitFor('parent diff tab', () => tabs().find(t => t.label.startsWith('@- ')));

	// Graph double-click → that change's diff.
	await graphView.handleMessage({ type: 'showDiff', id: parent.commitId });
	await waitFor('change diff tab', () => tabs().find(t => t.label.startsWith(parent.changeId.slice(0, 8))));
	await commands.executeCommand('workbench.action.closeAllEditors');
});

test('split: selected lines out of an earlier change (from its diff tab), then whole files out of @', async ({ model, graphView }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	const file = path.join(repository.root, 'split.txt');
	const other = path.join(repository.root, 'split2.txt');
	await jj.new();
	fs.writeFileSync(file, '1\n2\n3\n4\n5\n');
	await jj.commit('split base');
	fs.writeFileSync(file, '1\nTWO\n3\n4\nFIVE\n');
	fs.writeFileSync(other, 'other\n');
	await jj.commit('split me');
	await repository.refresh();
	const [target] = await jj.getCommits('@-');
	const tabs = () => window.tabGroups.all.flatMap(g => g.tabs);

	const originalInput = window.showInputBox;
	const originalPick = window.showQuickPick;
	(window as { showInputBox: unknown }).showInputBox = async () => 'the TWO line';
	try {
		// Graph double-click → that change's diff; its right side is the change itself (jj: URI).
		await graphView.handleMessage({ type: 'showDiff', id: target.commitId });
		const editor = await waitFor('right side of split.txt in the change diff', () => window.visibleTextEditors.find(e =>
			e.document.uri.scheme === 'jj' && fromJjUri(e.document.uri).rev === target.commitId && fromJjUri(e.document.uri).path === file), 10000);
		editor.selections = [new Selection(1, 0, 1, 0)]; // TWO
		await commands.executeCommand('jj.splitSelectedLines', editor.document.uri);

		const [first] = await jj.getCommits(target.changeId); // jj: the selected part keeps the change id
		assert.equal(first.description, 'the TWO line\n');
		assert.equal((await jj.show(first.commitId, 'split.txt'))?.toString(), '1\nTWO\n3\n4\n5\n');
		const [rest] = await jj.getCommits(`children(${first.commitId})`);
		assert.equal(rest.description, 'split me\n');
		assert.deepEqual((await jj.getChanges(rest.commitId)).map(c => c.path).sort(), ['split.txt', 'split2.txt']);
		// The stale tab of the old commit is replaced by one for the rest.
		await waitFor('diff tab of the rest', () => tabs().find(t => t.label.startsWith(rest.changeId.slice(0, 8))), 10000);
		assert.ok(!tabs().some(t => t.label.startsWith(`${target.changeId.slice(0, 8)}: split me`)), 'old tab closed');
		await commands.executeCommand('workbench.action.closeAllEditors');

		// Alt+J T: whole files out of @.
		fs.writeFileSync(path.join(repository.root, 'wc-a.txt'), 'a\n');
		fs.writeFileSync(path.join(repository.root, 'wc-b.txt'), 'b\n');
		await repository.refresh();
		(window as { showQuickPick: unknown }).showQuickPick = async (items: readonly vscode.QuickPickItem[]) =>
			items.filter(i => i.label.endsWith('wc-a.txt'));
		(window as { showInputBox: unknown }).showInputBox = async () => 'just a';
		await commands.executeCommand('jj.split');
		const [a] = await jj.getCommits('@-');
		assert.equal(a.description, 'just a\n');
		assert.deepEqual((await jj.getChanges(a.commitId)).map(c => c.path), ['wc-a.txt']);
		assert.deepEqual((await jj.getChanges((await jj.getWorkingCopy()).commitId)).map(c => c.path), ['wc-b.txt']);
	} finally {
		(window as { showInputBox: unknown }).showInputBox = originalInput;
		(window as { showQuickPick: unknown }).showQuickPick = originalPick;
	}
});

test('graph webview loads inside VS Code (CSP, script URI) and talks back', async ({ graphView }) => {
	await commands.executeCommand('jj.focusOperations');
	await commands.executeCommand('jj.focusChanges'); // Alt+J G: the graph, by default
	await waitFor('webview script loaded', () => graphView.scriptLoaded, 20000);
});

test('line blame: the cursor line\'s change after it, a hover with links, and Open Changes walks back', async ({ model, blame }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	const file = path.join(repository.root, 'blame.txt');
	await jj.new();
	fs.writeFileSync(file, 'one\ntwo\n');
	await jj.commit('blame base');
	fs.writeFileSync(file, 'one\nTWO\n');
	await repository.refresh();
	// Off by default.
	const config = workspace.getConfiguration('jj');
	await config.update('blame.currentLine', true, vscode.ConfigurationTarget.Global);
	try {
		const editor = await window.showTextDocument(Uri.file(file));
		editor.selections = [new Selection(0, 0, 0, 0)];
		const first = await waitFor('blame of line 1', () => blame.current?.line === 0 && blame.current.commit.description === 'blame base\n' && blame.current, 10000);
		const hovers = await commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', editor.document.uri, new vscode.Position(0, 3));
		const text = hovers.flatMap(h => h.contents).map(c => typeof c === 'string' ? c : (c as vscode.MarkdownString).value).join('\n');
		assert.match(text, /blame base/);
		assert.match(text, /\$\(git-commit\)/);
		assert.match(text, /jj\.blame\.openFileDiff/);

		editor.selections = [new Selection(1, 0, 1, 0)];
		await waitFor('blame of line 2: the working copy', () => blame.current?.line === 1 && blame.current.commit.commitId === repository.workingCopy?.commitId, 10000);

		// Open Changes from line 1's hover: the file as that change made it, blamed in turn.
		await blame.openFileDiff({ root: repository.root, commitId: first.commit.commitId, file, line: first.annotation.originalLine });
		await waitFor('blame inside the jj: document', () => blame.current?.document.uri.scheme === 'jj' && blame.current.commit.commitId === first.commit.commitId, 10000);
		await commands.executeCommand('workbench.action.closeAllEditors');
	} finally {
		await config.update('blame.currentLine', undefined, vscode.ConfigurationTarget.Global);
	}
});

test('Alt+J B: show changes since a base, from the fork point to the files on disk', async () => {
	const originalPick = window.showQuickPick;
	(window as { showQuickPick: unknown }).showQuickPick = async (items: readonly vscode.QuickPickItem[]) => items.find(i => i.label === 'trunk()');
	try {
		await commands.executeCommand('jj.diffSince');
	} finally {
		(window as { showQuickPick: unknown }).showQuickPick = originalPick;
	}
	await waitFor('branch diff tab', () => window.tabGroups.all.flatMap(g => g.tabs).find(t => t.label.startsWith('Since trunk()')));
	await commands.executeCommand('workbench.action.closeAllEditors');
});

test('workspaces: the status bar shows this window\'s workspace once there are several', async ({ model }) => {
	const repository = model.repositories[0];
	const item = () => model.scmView(repository).sourceControl.statusBarCommands?.find(c => c.command === 'jj.workspace.open');
	assert.equal(item(), undefined, 'one workspace: no item');
	const other = `${repository.root}-second`;
	await repository.run(jj => jj.addWorkspace(other, 'second'));
	try {
		const shown = await waitFor('workspace item', () => item());
		assert.match(shown.title, /default/);
	} finally {
		await repository.run(jj => jj.forgetWorkspace('second'));
		fs.rmSync(other, { recursive: true, force: true });
	}
	await waitFor('item gone', () => !item());
});

test('bookmarks: Alt+J M advances; Alt+J K renames; pushing a bookmark-less change offers to move the one behind', async ({ model }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	const file = path.join(repository.root, 'bm.txt');
	await jj.new();
	fs.writeFileSync(file, '1\n');
	await jj.commit('bm one');
	const [one] = await jj.getCommits('@-');
	await jj.setBookmark('bm-feature', one.commitId);
	fs.writeFileSync(file, '2\n');
	await jj.commit('bm two'); // @ is now empty: the work is @-
	await repository.refresh();

	await commands.executeCommand('jj.bookmark.advance');
	let [two] = await jj.getCommits('@-');
	assert.deepEqual(two.bookmarks, ['bm-feature'], 'advanced to @-, not the empty @');

	const originalPick = window.showQuickPick;
	const originalInput = window.showInputBox;
	const originalWarning = window.showWarningMessage;
	const picks: string[] = [];
	(window as { showQuickPick: unknown }).showQuickPick = async (items: readonly vscode.QuickPickItem[]) => {
		const want = picks.shift()!;
		return items.find(i => i.label.includes(want));
	};
	(window as { showInputBox: unknown }).showInputBox = async () => 'bm-renamed';
	(window as { showWarningMessage: unknown }).showWarningMessage = async () => undefined; // decline the push itself
	try {
		picks.push('bm-feature', 'Rename');
		await commands.executeCommand('jj.bookmarks');
		[two] = await jj.getCommits('@-');
		assert.deepEqual(two.bookmarks, ['bm-renamed']);

		fs.writeFileSync(file, '3\n');
		await jj.describe('@', 'bm three');
		await repository.refresh();
		picks.push('Move');
		await commands.executeCommand('jj.change.push', new ChangeNode(repository, repository.workingCopy!));
		const [three] = await jj.getCommits('@');
		assert.deepEqual(three.bookmarks, ['bm-renamed'], 'the bookmark behind moved up instead of a push-<id> one');
	} finally {
		(window as { showQuickPick: unknown }).showQuickPick = originalPick;
		(window as { showInputBox: unknown }).showInputBox = originalInput;
		(window as { showWarningMessage: unknown }).showWarningMessage = originalWarning;
	}
});

test('nested repositories: found by the folder scan and from opened files; the outer one never lists their files', async ({ model }) => {
	const outer = model.repositories[0];
	const init = (dir: string, ...flags: string[]) => {
		fs.mkdirSync(dir, { recursive: true });
		execFileSync(process.env.JJ_PATH || 'jj', ['git', 'init', ...flags], { cwd: dir, stdio: 'ignore' });
	};
	const sub = path.join(outer.root, 'nested-sub'); // like a colocated submodule
	init(sub, '--colocate');
	fs.writeFileSync(path.join(sub, 's.txt'), 's\n');
	const deep = path.join(outer.root, 'nested-deep', 'a', 'b'); // deeper than the scan goes
	init(deep, '--no-colocate');
	fs.writeFileSync(path.join(deep, 'd.txt'), 'd\n');

	// A scan setting change rescans the workspace folders.
	const config = workspace.getConfiguration('jj');
	await config.update('repositoryScanMaxDepth', 2, vscode.ConfigurationTarget.Global);
	try {
		await waitFor('nested-sub opened by the scan', () => model.repositories.find(r => r.root === sub));
		assert.ok(!model.repositories.some(r => r.root === deep), 'three levels down: not scanned');

		const file = Uri.file(path.join(deep, 'd.txt'));
		await window.showTextDocument(file);
		const inner = await waitFor('nested-deep opened from the open file', () => model.repositories.find(r => r.root === deep));
		assert.equal(model.getRepository(file), inner, 'a file belongs to its innermost repository');
		await waitFor('inner working copy lists d.txt', () => inner.changes.some(c => c.path === 'd.txt'));

		await outer.refresh(true);
		assert.deepEqual(outer.changes.filter(c => c.path.startsWith('nested-')), [], 'jj skips nested repositories');
	} finally {
		await config.update('repositoryScanMaxDepth', undefined, vscode.ConfigurationTarget.Global);
		await commands.executeCommand('workbench.action.closeAllEditors');
	}
});

/**
 * Answers `window` dialogs while `fn` runs: each stub replaces that function (e.g. a modal
 * confirmation's showWarningMessage), and the originals are restored afterwards.
 */
async function withDialogs<T>(stubs: Partial<Record<'showQuickPick' | 'showInputBox' | 'showWarningMessage' | 'showInformationMessage', (...args: any[]) => Promise<unknown>>>, fn: () => Promise<T>): Promise<T> {
	const w = window as unknown as Record<string, unknown>;
	const originals = Object.fromEntries(Object.keys(stubs).map(k => [k, w[k]]));
	Object.assign(w, stubs);
	try {
		return await fn();
	} finally {
		Object.assign(w, originals);
	}
}

/** Confirms a modal (Ui.confirm) by choosing its action, or declines it. */
const confirmWith = (accept: boolean) => async (_message: string, ...rest: unknown[]) =>
	accept ? rest.find(r => typeof r === 'string') : undefined;

test('SCM files, several selected: move to parent and back, open, discard (declined, then confirmed)', async ({ model }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	const view = model.scmView(repository);
	const files = ['scm-a.txt', 'scm-b.txt'].map(f => path.join(repository.root, f));
	await jj.new();
	await jj.commit('scm base');
	files.forEach(f => fs.writeFileSync(f, `${path.basename(f)}\n`));
	await repository.refresh();
	const inGroup = (group: vscode.SourceControlResourceGroup) => files.map(f => group.resourceStates.find(r => r.resourceUri.fsPath === f) as Resource | undefined);
	const both = (group: vscode.SourceControlResourceGroup) => waitFor(`both files in ${group.label}`, () => { const rs = inGroup(group); return rs.every(r => r) && rs as Resource[]; });
	const neither = (group: vscode.SourceControlResourceGroup) => waitFor(`neither file in ${group.label}`, () => inGroup(group).every(r => !r));
	const changed = async (rev: string) => (await jj.getChanges((await jj.getCommits(rev))[0].commitId)).map(c => path.join(repository.root, c.path)).sort();

	// VS Code passes a multi-selection as one argument per resource.
	await withDialogs({ showInformationMessage: async () => undefined }, async () => {
		await commands.executeCommand('jj.squash', ...await both(view.workingCopyGroup));
		await neither(view.workingCopyGroup);
		assert.deepEqual(await changed('@-'), files);

		await commands.executeCommand('jj.unsquash', ...await both(view.parentGroup));
		await neither(view.parentGroup);
		assert.deepEqual(await changed('@'), files);
	});

	await commands.executeCommand('workbench.action.closeAllEditors');
	await commands.executeCommand('jj.openFile', ...await both(view.workingCopyGroup));
	await waitFor('both files open', () => files.every(f => window.tabGroups.all.flatMap(g => g.tabs).some(t => t.input instanceof vscode.TabInputText && t.input.uri.fsPath === f)));
	await commands.executeCommand('workbench.action.closeAllEditors');

	await withDialogs({ showWarningMessage: confirmWith(false) }, async () => commands.executeCommand('jj.restore', ...await both(view.workingCopyGroup)));
	assert.ok(files.every(f => fs.existsSync(f)), 'declining keeps the files');
	await withDialogs({ showWarningMessage: confirmWith(true), showInformationMessage: async () => undefined },
		async () => commands.executeCommand('jj.restore', ...await both(view.workingCopyGroup)));
	await neither(view.workingCopyGroup);
	assert.ok(files.every(f => !fs.existsSync(f)), 'discarding added files removes them');
});

test('change commands from the Changes view: rebase, squash into parent, abandon, edit, set and delete a bookmark', async ({ model, changesView }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	await jj.new();
	for (const name of ['x1', 'x2', 'x3', 'x4']) {
		fs.writeFileSync(path.join(repository.root, `${name}.txt`), `${name}\n`);
		await jj.commit(name);
	}
	await repository.refresh();
	const node = async (description: string) => {
		// The view lists repositories first once there are several (see the nested repositories test).
		const found = (await changesView.getChildren(repository) as ChangeNode[]).find(n => n.commit.description === `${description}\n`);
		assert.ok(found, `${description} is listed`);
		return found;
	};
	const commit = async (description: string) => (await jj.getCommits(`description(exact:"${description}\n")`))[0];
	const parentOf = async (description: string) => (await jj.getCommits(`parents(${(await commit(description)).commitId})`)).map(c => c.description.trim());
	const quiet = { showInformationMessage: async () => undefined };

	// Rebase x4 onto x1: pick the destination, then "Move only".
	type RebasePick = vscode.QuickPickItem & { commit?: { description: string }; mode?: string; placement?: string };
	await withDialogs({ ...quiet, showQuickPick: async (items: RebasePick[]) =>
		items.find(i => i.commit?.description === 'x1\n') ?? items.find(i => i.mode === 'revision' && i.placement === 'onto') },
	async () => commands.executeCommand('jj.change.rebase', await node('x4')));
	assert.deepEqual(await parentOf('x4'), ['x1']);
	assert.deepEqual(await parentOf('x3'), ['x2'], 'x3 stays where it was');

	// Squash x3 into x2: one change with both files and both descriptions.
	await withDialogs(quiet, async () => commands.executeCommand('jj.change.squash', await node('x3')));
	const squashed = await commit('x2\n\nx3');
	assert.ok(squashed, 'descriptions combined');
	assert.deepEqual((await jj.getChanges(squashed.commitId)).map(c => c.path).sort(), ['x2.txt', 'x3.txt']);
	assert.equal(await commit('x3'), undefined);

	// Abandon x4: declined, then confirmed.
	await withDialogs({ showWarningMessage: confirmWith(false) }, async () => commands.executeCommand('jj.change.abandon', await node('x4')));
	assert.ok(await commit('x4'), 'declining keeps it');
	await withDialogs({ ...quiet, showWarningMessage: confirmWith(true) }, async () => commands.executeCommand('jj.change.abandon', await node('x4')));
	await repository.refresh();
	assert.equal(await commit('x4'), undefined);

	// Set a new bookmark on x1, then delete it (declined, then confirmed).
	await withDialogs({ ...quiet, showQuickPick: async (items: vscode.QuickPickItem[]) => items[0], showInputBox: async () => 'it-bookmark' },
		async () => commands.executeCommand('jj.change.setBookmark', await node('x1')));
	await repository.refresh();
	assert.deepEqual((await commit('x1')).bookmarks, ['it-bookmark']);
	await withDialogs({ showWarningMessage: confirmWith(false) }, async () => commands.executeCommand('jj.change.deleteBookmark', await node('x1')));
	assert.deepEqual((await commit('x1')).bookmarks, ['it-bookmark'], 'declining keeps it');
	await withDialogs({ ...quiet, showWarningMessage: confirmWith(true) }, async () => commands.executeCommand('jj.change.deleteBookmark', await node('x1')));
	await repository.refresh();
	assert.deepEqual((await commit('x1')).bookmarks, []);

	// Edit x1: it becomes @, its files on disk.
	await commands.executeCommand('jj.change.edit', await node('x1'));
	await waitFor('@ is x1', () => repository.workingCopy?.description === 'x1\n');
	assert.ok(fs.existsSync(path.join(repository.root, 'x1.txt')) && !fs.existsSync(path.join(repository.root, 'x2.txt')));
	await jj.new();
	await repository.refresh();
});

test('operations view: undo one operation, and restore to an earlier one', async ({ model }) => {
	const repository = model.repositories[0];
	const jj = repository.jj;
	await jj.new();
	await repository.refresh();
	const description = async () => (await jj.getCommits('@'))[0].description;
	const latest = () => new OperationNode(repository, repository.operations.find(o => !o.isSnapshot)!);

	await jj.describe('@', 'first');
	await repository.refresh();
	const afterFirst = latest();
	await jj.describe('@', 'second');
	await repository.refresh();

	// Undo the latest operation alone: declined, then confirmed.
	await withDialogs({ showWarningMessage: confirmWith(false) }, async () => commands.executeCommand('jj.op.revert', latest()));
	assert.equal(await description(), 'second\n');
	await withDialogs({ showWarningMessage: confirmWith(true) }, async () => commands.executeCommand('jj.op.revert', latest()));
	assert.equal(await description(), 'first\n');

	await jj.describe('@', 'third');
	await repository.refresh();
	await withDialogs({ showWarningMessage: confirmWith(true) }, async () => commands.executeCommand('jj.op.restore', afterFirst));
	assert.equal(await description(), 'first\n');
	await waitFor('the view follows', () => repository.workingCopy?.description === 'first\n');
});

test('workspaces: add one through its prompts, then forget it', async ({ model }) => {
	const repository = model.repositories[0];
	const folder = `${repository.root}-added`;
	const names = () => repository.workspaces.map(w => w.name).sort();
	const answers = ['added', folder];
	try {
		await withDialogs({ showInputBox: async () => answers.shift(), showInformationMessage: async () => undefined },
			async () => commands.executeCommand('jj.workspace.add', model.scmView(repository).sourceControl));
		assert.ok(fs.existsSync(path.join(folder, '.jj')), 'the new workspace folder');
		await repository.refresh();
		await waitFor('two workspaces', () => names().join() === 'added,default');

		await withDialogs({ showQuickPick: async (items: vscode.QuickPickItem[]) => items.find(i => i.label === 'added'), showWarningMessage: confirmWith(true), showInformationMessage: async () => undefined },
			async () => commands.executeCommand('jj.workspace.forget', model.scmView(repository).sourceControl));
		await waitFor('one workspace', () => names().join() === 'default');
		assert.ok(fs.existsSync(folder), 'its folder stays on disk');
	} finally {
		fs.rmSync(folder, { recursive: true, force: true });
	}
});

const TEST_TIMEOUT_MS = 60_000;

export async function run(): Promise<void> {
	const extension = await waitFor('extension', () => extensions.getExtension<TestApi>('anicke.jj-vscode'));
	const api = await extension.activate();
	assert.ok(api, 'extension returned its test API (is jj on PATH?)');
	// The test window often lacks focus (and window managers refuse to give it), so don't hold
	// jj: document refreshes until it is focused.
	api.fileSystemProvider.waitForWindowFocus = false;

	let failed = 0;
	for (const [name, fn] of tests) {
		// A command that never returns (a modal, jj waiting for input) would otherwise hang the
		// run until CI kills it, with no hint of which test it was.
		let timer: NodeJS.Timeout | undefined;
		const hung = new Promise<'hung'>(resolve => { timer = setTimeout(() => resolve('hung'), TEST_TIMEOUT_MS); });
		try {
			if (await Promise.race([fn(api), hung]) === 'hung') {
				failed++;
				// It is still running and would interfere with later tests: stop here.
				console.error(`  ✖ ${name}\n    timed out after ${TEST_TIMEOUT_MS / 1000}s; skipping the remaining tests`);
				break;
			}
			console.log(`  ✔ ${name}`);
		} catch (err) {
			failed++;
			console.error(`  ✖ ${name}\n    ${(err as Error).stack ?? err}`);
		} finally {
			clearTimeout(timer);
		}
	}
	console.log(`${tests.length - failed} passed, ${failed} failed`);
	if (failed) {
		throw new Error(`${failed} integration test(s) failed`);
	}
}
