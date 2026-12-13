/*---------------------------------------------------------------------------------------------
 *  Undo/redo for the extension. Free of `vscode` imports (unit tested in Node).
 *
 *  Why not `jj undo`? The extension snapshots the working copy constantly, so the newest
 *  operation is usually "snapshot working copy". `jj undo` would undo *that*, silently
 *  reverting the user's file edits instead of the action they meant to undo.
 *
 *  Why not `jj op revert <action>`? If a later snapshot rewrote the same change (e.g. you
 *  `describe` @ and keep editing), reverting the action produces a divergent change.
 *
 *  So undo/redo here = "restore the repo to the operation before X, then carry the working-copy
 *  tree over": `jj op restore <before X>` + `jj restore --from <current @> --into @`.
 *  That is exact when X did not change @'s tree (describe, new, squash, commit, rebase…).
 *  When X did change @'s tree (e.g. discard) *and* there were edits since, carrying the tree
 *  would need a 3-way merge; for now the caller asks before dropping those edits (they stay
 *  recoverable from the op log).
 *
 *  Every command an undo/redo runs is tagged with a no-op `--config=jj-vscode.undo="<id>"`
 *  (or `.redo`), which jj records in the operation's args. The undo/redo stacks are rebuilt
 *  from the op log on every refresh, so they survive reloads and interleave sensibly with
 *  jj commands run in a terminal.
 *--------------------------------------------------------------------------------------------*/

import type { JjOperation, JjRepository, OperationTag } from './jj';

export type TagKind = 'undo' | 'redo';

function operationTag(kind: TagKind, groupId: string): OperationTag {
	return { key: `jj-vscode.${kind}`, value: groupId };
}

const TAG_RE = /jj-vscode\.(undo|redo)=\\?"([0-9a-f]+)\\?"/;

function parseTag(op: JjOperation): { kind: TagKind; target: string } | undefined {
	const m = op.args ? TAG_RE.exec(op.args) : null;
	return m ? { kind: m[1] as TagKind, target: m[2] } : undefined;
}

/** One user-level action: a single operation, or the 1–2 operations of a tagged undo/redo. */
export interface OpGroup {
	/** Oldest operation of the group. Its id identifies the group. */
	first: JjOperation;
	/** Newest operation of the group. */
	last: JjOperation;
}

export interface UndoPlan {
	/** Restore the repo to this operation… */
	restoreTo: string;
	/** …which undoes everything up to and including this operation. */
	undoneThrough: string;
	tag: { kind: TagKind; groupId: string };
}

export interface UndoState {
	/** The action Undo would undo. */
	undoTarget?: OpGroup;
	/** The action Redo would re-apply. */
	redoSubject?: OpGroup;
	undoPlan?: UndoPlan;
	redoPlan?: UndoPlan;
	/** Ids of operations currently undone. */
	undone: Set<string>;
}

/**
 * Operations that are not user actions: working-copy snapshots, fetches (manual or automatic),
 * and git ref imports in colocated repos. Undo skips them, like a text editor skips autosaves.
 */
export function isBackgroundOperation(op: JjOperation): boolean {
	return op.isSnapshot
		|| /^fetch from git remote/.test(op.description)
		|| /^import git (refs|head)/.test(op.description)
		|| /^(args: )?jj\b.*\bgit fetch\b/.test(op.args ?? '');
}

/**
 * @param ops Operations newest first, as `jj op log` returns them.
 */
export function computeUndoState(ops: JjOperation[]): UndoState {
	// Group consecutive non-snapshot operations that carry the same tag, oldest → newest.
	const groups: { group: OpGroup; tag?: { kind: TagKind; target: string } }[] = [];
	for (const op of [...ops].reverse()) {
		if (isBackgroundOperation(op)) {
			continue;
		}
		const tag = parseTag(op);
		const prev = groups[groups.length - 1];
		if (tag && prev?.tag && prev.tag.kind === tag.kind && prev.tag.target === tag.target) {
			prev.group.last = op;
		} else {
			groups.push({ group: { first: op, last: op }, tag });
		}
	}

	const done: OpGroup[] = [];
	const undone: { group: OpGroup; undoGroup: OpGroup }[] = [];

	for (const { group, tag } of groups) {
		if (tag?.kind === 'undo' && done[done.length - 1]?.first.id === tag.target) {
			undone.push({ group: done.pop()!, undoGroup: group });
		} else if (tag?.kind === 'redo' && undone[undone.length - 1]?.group.first.id === tag.target) {
			done.push(undone.pop()!.group);
		} else {
			// Any other operation is new history: it clears the redo stack, like a text editor.
			done.push(group);
			undone.length = 0;
		}
	}

	const undoTarget = done[done.length - 1];
	const redo = undone[undone.length - 1];
	const parentOf = (g: OpGroup) => g.first.parents[0] as string | undefined;

	return {
		undoTarget: undoTarget && parentOf(undoTarget) ? undoTarget : undefined,
		undoPlan: undoTarget && parentOf(undoTarget) ? {
			restoreTo: parentOf(undoTarget)!,
			undoneThrough: undoTarget.last.id,
			tag: { kind: 'undo', groupId: undoTarget.first.id },
		} : undefined,
		redoSubject: redo?.group,
		redoPlan: redo && parentOf(redo.undoGroup) ? {
			// Restoring to just before the undo re-applies the action.
			restoreTo: parentOf(redo.undoGroup)!,
			undoneThrough: redo.undoGroup.last.id,
			tag: { kind: 'redo', groupId: redo.group.first.id },
		} : undefined,
		undone: new Set(undone.flatMap(u => opsBetween(ops, u.group))),
	};
}

function opsBetween(ops: JjOperation[], group: OpGroup): string[] {
	const newest = ops.findIndex(o => o.id === group.last.id);
	const oldest = ops.findIndex(o => o.id === group.first.id);
	return newest < 0 || oldest < 0 ? [] : ops.slice(newest, oldest + 1).map(o => o.id);
}

export type ApplyResult = 'done' | 'wouldDiscardEdits';

/**
 * Carry out an undo/redo plan. The caller must snapshot first.
 *
 * @param discardEdits Proceed even when working-copy edits made since cannot be carried over.
 */
export async function applyPlan(repo: JjRepository, plan: UndoPlan, discardEdits = false): Promise<ApplyResult> {
	const tag = operationTag(plan.tag.kind, plan.tag.groupId);
	const current = await repo.workingCopyCommitAt(undefined);
	const before = await repo.workingCopyCommitAt(plan.restoreTo);
	const after = await repo.workingCopyCommitAt(plan.undoneThrough);

	if (await repo.sameTree(before, after)) {
		// The undone action did not change @'s tree, so the current tree carries over exactly.
		await repo.restoreOperation(plan.restoreTo, { repoOnly: true, tag });
		if (!await repo.sameTree(current, before)) {
			await repo.restoreTreeFrom(current, tag);
		}
		return 'done';
	}

	if (await repo.sameTree(current, after) || discardEdits) {
		// No edits since the action (or the user accepted losing them from the working copy).
		await repo.restoreOperation(plan.restoreTo, { repoOnly: true, tag });
		return 'done';
	}

	return 'wouldDiscardEdits';
}

/** A short, human-readable label for an operation, preferring the command line. */
export function operationLabel(op: JjOperation): string {
	if (!op.args) {
		return op.description;
	}
	const tag = parseTag(op);
	if (tag) {
		return tag.kind === 'undo' ? 'undo (jj-vscode)' : 'redo (jj-vscode)';
	}
	// Hide the global flags this extension adds to every invocation.
	return op.args
		.replace(/^args:\s*/, '')
		.replace(/ '?(--no-pager|--color=never|--ignore-working-copy|--config=ui\.editor=(\\?"false\\?"|\[[^\]]*\]))'?(?= |$)/g, '')
		.trim();
}
