import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ChangeLog } from '../changeLog';
import type { JjCommit } from '../jj';

const commit = (commitId: string, parents: string[], extra: Partial<JjCommit> = {}) =>
	({ commitId, changeId: `ch-${commitId}`, parents, conflict: false, ...extra }) as JjCommit;

test('ChangeLog: lookups by id, position, children and the shown parent', () => {
	// d is a merge of b and c; b and c are on a; a's parent is not shown.
	const log = new ChangeLog([
		commit('d', ['b', 'c'], { conflict: true }),
		commit('c', ['a']),
		commit('b', ['a']),
		commit('a', ['hidden']),
	]);
	assert.equal(log.get('c')?.changeId, 'ch-c');
	assert.equal(log.get('hidden'), undefined);
	assert.equal(log.position('b'), 2);
	assert.equal(log.next('c')?.commitId, 'b');
	assert.equal(log.next('a'), undefined);
	assert.deepEqual(log.children('a').map(c => c.commitId), ['c', 'b']);
	assert.deepEqual(log.children('d'), []);
	assert.equal(log.onlyParent(log.get('b')!)?.commitId, 'a');
	assert.equal(log.onlyParent(log.get('d')!), undefined, 'a merge has no single parent');
	assert.equal(log.onlyParent(log.get('a')!), undefined, 'parent not shown');
	assert.deepEqual([...log.conflicted()], ['ch-d']);
});
