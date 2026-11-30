/*---------------------------------------------------------------------------------------------
 *  Runs inside the VS Code extension host (see runTest.ts). Drives the real extension:
 *  activation, SCM groups, the jj: file system, the Changes view, rebase, and undo.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as path from 'path';
import { commands, extensions, Uri, workspace } from 'vscode';
import type { TestApi } from '../../main';
import { ChangeNode } from '../../changesView';
import { toJjUri } from '../../uri';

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
	await waitFor('working copy resources', () => repository.workingCopyGroup.resourceStates.length > 0);
	assert.deepEqual(repository.workingCopyGroup.resourceStates.map(r => path.basename(r.resourceUri.fsPath)), ['A.txt']);
	assert.deepEqual(repository.parentGroup.resourceStates.map(r => path.basename(r.resourceUri.fsPath)), ['C.txt']);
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
	assert.ok(repository.log.length >= 4);
});

test('move up (rebase) through the command, then undo it', async ({ model, changesView }) => {
	const repository = model.repositories[0];
	const order = () => repository.log.filter(c => !c.immutable && !c.currentWorkingCopy).map(c => c.description.trim());
	assert.deepEqual(order(), ['C', 'B', 'A']);

	const nodes = await changesView.getChildren() as ChangeNode[];
	const a = nodes.find(n => n.commit.description === 'A\n')!;
	await commands.executeCommand('jj.change.moveUp', a);
	await waitFor('rebased order', () => order().join() === 'C,A,B');

	await commands.executeCommand('jj.undo', repository.sourceControl);
	await waitFor('original order after undo', () => order().join() === 'C,B,A');

	// The working-copy edit survived rebase + undo.
	const disk = Buffer.from(await workspace.fs.readFile(Uri.file(path.join(repository.root, 'A.txt')))).toString();
	assert.equal(disk, 'A modified\n');
});

test('describe from the SCM input box', async ({ model }) => {
	const repository = model.repositories[0];
	repository.sourceControl.inputBox.value = 'hello from vscode';
	await commands.executeCommand('jj.describe', repository.sourceControl);
	await waitFor('description', () => repository.workingCopy?.description === 'hello from vscode\n');
});

export async function run(): Promise<void> {
	const extension = await waitFor('extension', () => extensions.getExtension<TestApi>('jj-vscode.jj-vscode'));
	const api = await extension.activate();
	assert.ok(api, 'extension returned its test API (is jj on PATH?)');

	let failed = 0;
	for (const [name, fn] of tests) {
		try {
			await fn(api);
			console.log(`  ✔ ${name}`);
		} catch (err) {
			failed++;
			console.error(`  ✖ ${name}\n    ${(err as Error).stack ?? err}`);
		}
	}
	console.log(`${tests.length - failed} passed, ${failed} failed`);
	if (failed) {
		throw new Error(`${failed} integration test(s) failed`);
	}
}
