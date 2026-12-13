import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { LruCache } from '../lruCache';
import { baseRev, isParentsTree, isSymbolic, JjCommit, resolveRevision } from '../jj';

test('LruCache: shares loads, evicts least recently used by count and size, forgets failures', async () => {
	let loads = 0;
	const cache = new LruCache<string>(2, 10, v => v.length);
	const load = (v: string) => async () => { loads++; return v; };

	const [a1, a2] = await Promise.all([cache.get('a', load('aaa')), cache.get('a', load('xxx'))]);
	assert.deepEqual([a1, a2, loads], ['aaa', 'aaa', 1], 'concurrent gets share one load');

	await cache.get('b', load('bb'));
	await cache.get('a', load('-'));          // touch a: b is now the oldest
	await cache.get('c', load('c'));          // 3 entries > 2: b goes
	assert.deepEqual([cache.has('a'), cache.has('b'), cache.has('c')], [true, false, true]);

	await cache.get('d', load('dddddddddd')); // size 3 + 1 + 10 > 10: oldest go until it fits
	assert.deepEqual([cache.has('a'), cache.has('c'), cache.has('d')], [false, false, true]);

	await assert.rejects(cache.get('e', async () => { throw new Error('no'); }));
	assert.equal(cache.has('e'), false, 'a failed load is not kept');
});

test('revisions: base of a commit, symbolic revisions resolved against @ and its parents', () => {
	const commit = (commitId: string, parents: string[]) => ({ commitId, parents }) as JjCommit;
	const parent = commit('p', ['g']);
	const wc = commit('w', ['p']);
	const merge = commit('m', ['p', 'q']);

	assert.equal(baseRev(wc), 'p');
	assert.ok(isParentsTree(baseRev(merge)), 'a merge diffs against its merged parents');
	assert.deepEqual(['@', '@-', '@--', 'p', baseRev(merge)].map(isSymbolic), [true, true, true, false, false]);

	assert.equal(resolveRevision('@', wc, [parent]), 'w');
	assert.equal(resolveRevision('@-', wc, [parent]), 'p');
	assert.equal(resolveRevision('@--', wc, [parent]), 'g');
	assert.equal(resolveRevision('@--', merge, [parent, commit('q', [])]), undefined, 'no single base below a merge');
	assert.equal(resolveRevision('@-', undefined, []), undefined, 'before the first refresh');
	assert.equal(resolveRevision('abc', wc, [parent]), 'abc');
});
