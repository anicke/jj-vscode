/*---------------------------------------------------------------------------------------------
 *  Static checks on package.json contributions: a misspelt command id in a keybinding or menu
 *  fails silently in VS Code, so catch it here.
 *--------------------------------------------------------------------------------------------*/

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const declared = new Set<string>(pkg.contributes.commands.map((c: { command: string }) => c.command));

test('every keybinding and menu item refers to a declared command', () => {
	const used: [string, string][] = [
		...pkg.contributes.keybindings.map((k: { command: string }) => ['keybindings', k.command] as [string, string]),
		...Object.entries(pkg.contributes.menus as Record<string, { command: string }[]>)
			.flatMap(([menu, items]) => items.map(i => [menu, i.command] as [string, string])),
	];
	const missing = used.filter(([, cmd]) => !declared.has(cmd));
	assert.deepEqual(missing, []);
});

test('Alt+J chords: one action per chord, all guarded by jj.hasRepository', () => {
	const chords = pkg.contributes.keybindings.filter((k: { key: string }) => k.key.startsWith('alt+j '));
	assert.ok(chords.length >= 10);
	const keys = chords.map((k: { key: string }) => k.key);
	assert.equal(new Set(keys).size, keys.length, `duplicate chords: ${keys}`);
	for (const k of chords) {
		assert.match(k.when, /jj\.hasRepository/, `${k.key} must only apply in jj workspaces`);
	}
	const byKey = Object.fromEntries(chords.map((k: { key: string; command: string }) => [k.key, k.command]));
	assert.equal(byKey['alt+j n'], 'jj.new');
	assert.equal(byKey['alt+j s'], 'jj.squashAll');
	assert.equal(byKey['alt+j shift+s'], 'jj.moveSelectedToParent');
	assert.equal(byKey['alt+j g'], 'jj.focusChanges');
	assert.equal(byKey['alt+j o'], 'jj.focusOperations');
	assert.equal(byKey['alt+j t'], 'jj.split');
	assert.equal(byKey['alt+j shift+t'], 'jj.splitSelectedLines');
});

test('README documents every setting', () => {
	const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
	const missing = Object.keys(pkg.contributes.configuration.properties).filter(k => !readme.includes(`\`${k}\``));
	assert.deepEqual(missing, []);
});
