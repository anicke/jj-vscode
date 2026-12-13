/*---------------------------------------------------------------------------------------------
 *  The changes `jj log` shows, with the lookups every view and command needs (by commit id,
 *  position, children, the parent within the log). Built once per refresh. Free of `vscode`
 *  imports (unit tested in Node).
 *--------------------------------------------------------------------------------------------*/

import type { JjCommit } from './jj';

export class ChangeLog {

	static readonly empty = new ChangeLog([]);

	private readonly byId: Map<string, JjCommit>;
	private readonly positions: Map<string, number>;
	private readonly childrenById = new Map<string, JjCommit[]>();

	/** `commits` in `jj log` order: children above parents. */
	constructor(readonly commits: readonly JjCommit[]) {
		this.byId = new Map(commits.map(c => [c.commitId, c]));
		this.positions = new Map(commits.map((c, i) => [c.commitId, i]));
		for (const c of commits) {
			for (const p of c.parents) {
				let children = this.childrenById.get(p);
				if (!children) {
					this.childrenById.set(p, children = []);
				}
				children.push(c);
			}
		}
	}

	get(commitId: string): JjCommit | undefined {
		return this.byId.get(commitId);
	}

	/** Index in log order, if shown. */
	position(commitId: string): number | undefined {
		return this.positions.get(commitId);
	}

	/** The row below `commitId` in the log. */
	next(commitId: string): JjCommit | undefined {
		const i = this.positions.get(commitId);
		return i === undefined ? undefined : this.commits[i + 1];
	}

	/** Shown children of `commitId`. */
	children(commitId: string): readonly JjCommit[] {
		return this.childrenById.get(commitId) ?? [];
	}

	/** The parent of a single-parent change, if it is shown. */
	onlyParent(commit: JjCommit): JjCommit | undefined {
		return commit.parents.length === 1 ? this.byId.get(commit.parents[0]) : undefined;
	}

	/** Change ids of the conflicted changes. */
	conflicted(): Set<string> {
		return new Set(this.commits.filter(c => c.conflict).map(c => c.changeId));
	}
}
