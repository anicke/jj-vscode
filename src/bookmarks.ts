/*---------------------------------------------------------------------------------------------
 *  The bookmark workflow: setting, renaming, deleting and advancing bookmarks, choosing what a
 *  push of a bookmark-less change does, and the bookmarks list (Alt+J K) with its actions.
 *--------------------------------------------------------------------------------------------*/

import { env, l10n, QuickPickItem, QuickPickItemKind, QuickPickOptions, window } from 'vscode';
import { shortId } from './format';
import { BookmarkBackwardsError, JjBookmark, JjCommit, PushTarget, ref } from './jj';
import { Repository } from './repository';
import { changeTitle, describeCommit, Ui } from './ui';

/** What the bookmark flow needs from the command center. */
export interface BookmarkActions {
	push(repository: Repository, target: PushTarget): Promise<void>;
	/** Everything `head` (undefined: @, on disk) changed since it forked off `base`. */
	showBranchDiff(repository: Repository, base: string, head: JjCommit | undefined): Promise<void>;
}

interface WorkTarget {
	commit: JjCommit;
	symbol: '@' | '@-';
}

/**
 * Where your work is: @, or @- when @ is empty and undescribed (just after `jj commit` or
 * `jj new`). What Advance moves bookmarks to and where Create puts a new one.
 */
function workTarget(repository: Repository): WorkTarget | undefined {
	const wc = repository.workingCopy;
	if (!wc) {
		return undefined;
	}
	if (wc.empty && !wc.description.trim() && repository.parents.length === 1 && !repository.parents[0].root) {
		return { commit: repository.parents[0], symbol: '@-' };
	}
	return { commit: wc, symbol: '@' };
}

function describeTarget(target: WorkTarget): string {
	return `${target.symbol} ${describeCommit(target.commit)}`;
}

/** A commit in a quick pick's description. */
function commitLabel(commit: JjCommit): string {
	return `${shortId(commit.changeId)} ${changeTitle(commit)}`;
}

/** The commit a bookmark points at, unless it is conflicted or deleted. */
function singleCommit(b: JjBookmark, commits: Map<string, JjCommit>): JjCommit | undefined {
	return b.targets.length === 1 ? commits.get(b.targets[0]) : undefined;
}

type Action<T = unknown> = QuickPickItem & { run?: () => Promise<T> };

/** Show `items` and run the one picked. */
async function pickAndRun<T>(items: Action<T>[], options: QuickPickOptions): Promise<T | undefined> {
	return (await window.showQuickPick(items, options))?.run?.();
}

export class BookmarkFlow {

	constructor(private readonly ui: Ui, private readonly actions: BookmarkActions) { }

	/** Graph / list: create a bookmark on `commit`, or move an existing one there. */
	async setOn(repository: Repository, commit: JjCommit): Promise<void> {
		const existing = await repository.jj.listBookmarks();
		const name = await pickAndRun<string | undefined>([
			{ label: l10n.t('$(add) New bookmark…'), run: () => this.askNewName(existing) },
			...existing.map(name => ({
				label: `$(bookmark) ${name}`,
				description: commit.bookmarks.includes(name) ? l10n.t('already here') : undefined,
				run: async () => name,
			})),
		], { placeHolder: l10n.t('Set bookmark on {0}', shortId(commit.changeId)) });
		if (name) {
			await this.setBookmarkTo(repository, name, commit);
		}
	}

	/** Set bookmark `name` on `commit`, confirming a move backwards or sideways. */
	async setBookmarkTo(repository: Repository, name: string, commit: JjCommit): Promise<void> {
		try {
			await this.ui.mutate(repository, l10n.t('Setting bookmark…'), jj => jj.setBookmark(name, ref(commit)));
		} catch (err) {
			if (!(err instanceof BookmarkBackwardsError)) {
				throw err;
			}
			if (await this.ui.confirm(l10n.t('Move bookmark "{0}" backwards or sideways to {1}?', name, shortId(commit.changeId)), l10n.t('Move Bookmark'),
				l10n.t('{0} is not a descendant of where the bookmark is now. Pushing it will need a force push.', shortId(commit.changeId)))) {
				await this.ui.mutate(repository, l10n.t('Setting bookmark…'), jj => jj.setBookmark(name, ref(commit), true));
			}
		}
	}

	async delete(repository: Repository, names: string[]): Promise<void> {
		const what = names.join(', ');
		if (await this.ui.confirm(l10n.t('Delete bookmark {0}?', what), l10n.t('Delete'), l10n.t('The deletion is propagated to the remote on the next push. Changes are not abandoned.'))) {
			await this.ui.mutate(repository, l10n.t('Deleting bookmark…'), jj => jj.deleteBookmarks(names), l10n.t('Deleted bookmark {0}.', what));
		}
	}

	/** `existing`: the local bookmark names, if already at hand. */
	async rename(repository: Repository, names: string[], existing?: string[]): Promise<void> {
		const name = names.length === 1 ? names[0] : await window.showQuickPick(names, { placeHolder: l10n.t('Rename which bookmark?') });
		const to = name && await this.askNewName(existing ?? await repository.jj.listBookmarks(), name);
		if (name && to && to !== name) {
			await this.ui.mutate(repository, l10n.t('Renaming bookmark…'), jj => jj.renameBookmark(name, to), l10n.t('Renamed {0} to {1}.', name, to));
		}
	}

	/** A name for a new bookmark (or the new name of `current`), not one of `existing`. */
	private async askNewName(existing: string[], current?: string): Promise<string | undefined> {
		const name = await window.showInputBox({
			prompt: current ? l10n.t('New name for bookmark {0}', current) : l10n.t('New bookmark name'),
			value: current,
			validateInput: v => !v.trim() ? l10n.t('Enter a name') : v.trim() !== current && existing.includes(v.trim()) ? l10n.t('A bookmark named {0} exists.', v.trim()) : undefined,
		});
		return name?.trim() || undefined;
	}

	/** Alt+J M: move the nearest bookmarks behind your work up to it (`jj bookmark move`). */
	async advance(repository: Repository): Promise<void> {
		await repository.refresh();
		const target = workTarget(repository);
		if (!target) {
			return;
		}
		const names = await repository.jj.bookmarksToAdvance(target.commit.commitId);
		if (names.length === 0) {
			window.showInformationMessage(l10n.t('No bookmark to advance: no mutable change before {0} has one. Set one with Alt+J K or Set Bookmark… in the graph.', target.symbol));
			return;
		}
		await this.ui.mutate(repository, l10n.t('Advancing bookmarks…'), jj => jj.moveBookmarks(names, ref(target.commit)),
			l10n.t('Moved {0} to {1}.', names.join(', '), describeTarget(target)));
	}

	/**
	 * What to push for a change without a bookmark: move the bookmark(s) behind it up to it, a
	 * new named bookmark, or jj's generated `push-<change id>`. Undefined if cancelled.
	 */
	async pushTargetFor(repository: Repository, commit: JjCommit): Promise<PushTarget | undefined> {
		const behind = await repository.jj.bookmarksToAdvance(commit.commitId);
		return pickAndRun<PushTarget | undefined>([
			...(behind.length ? [{
				label: l10n.t('$(arrow-up) Move {0} here and push', behind.join(', ')),
				description: l10n.t('the bookmark of the changes before this one'),
				run: async () => {
					await this.ui.mutate(repository, l10n.t('Moving bookmark…'), jj => jj.moveBookmarks(behind, ref(commit)));
					return { bookmarks: behind };
				},
			}] : []),
			{
				label: l10n.t('$(bookmark) New bookmark…'), description: l10n.t('name it, then push'), run: async () => {
					const name = await this.askNewName(await repository.jj.listBookmarks());
					if (!name) {
						return undefined;
					}
					await this.ui.mutate(repository, l10n.t('Setting bookmark…'), jj => jj.setBookmark(name, ref(commit)));
					return { bookmarks: [name] };
				},
			},
			{ label: l10n.t('$(add) Generated name'), description: `push-${commit.changeId.slice(0, 12)}…`, run: async () => ({ changes: [ref(commit)] }) },
		], { placeHolder: l10n.t('{0} has no bookmark. Push it as…', shortId(commit.changeId)) });
	}

	/**
	 * Nothing to push: offer to advance the bookmarks behind your work and push those. Shows
	 * `nothingMessage` instead when no bookmark is behind.
	 */
	async offerAdvanceAndPush(repository: Repository, nothingMessage: string): Promise<PushTarget | undefined> {
		const target = workTarget(repository);
		const names = target && await repository.jj.bookmarksToAdvance(target.commit.commitId);
		if (!target || !names?.length) {
			window.showInformationMessage(nothingMessage);
			return undefined;
		}
		const action = l10n.t('Advance and Push');
		const choice = await window.showInformationMessage(
			l10n.t('Nothing to push: {0} is behind your work. Move it to {1} and push?', names.join(', '), describeTarget(target)), action);
		if (choice !== action) {
			return undefined;
		}
		await this.ui.mutate(repository, l10n.t('Advancing bookmarks…'), jj => jj.moveBookmarks(names, ref(target.commit)));
		return { bookmarks: names };
	}

	// --- The bookmarks list (Alt+J K) ---------------------------------------------------------

	async list(repository: Repository): Promise<void> {
		await repository.refresh();
		const all = await repository.jj.getBookmarks();
		const commits = await this.commitsOf(repository, all.flatMap(b => b.targets));
		const localNames = all.filter(b => !b.remote).map(b => b.name);
		const remotesByName = new Map<string, JjBookmark[]>();
		for (const b of all.filter(b => b.remote)) {
			remotesByName.set(b.name, [...remotesByName.get(b.name) ?? [], b]);
		}
		const untracked = all.filter(b => b.remote && !b.tracked);
		const target = workTarget(repository);
		const commitText = (b: JjBookmark) => {
			const commit = singleCommit(b, commits);
			return commit && commitLabel(commit);
		};

		await pickAndRun([
			...(target ? [{ label: l10n.t('$(add) Create Bookmark at {0}…', target.symbol), description: commitLabel(target.commit), run: () => this.create(repository, target, localNames) }] : []),
			{ label: l10n.t('$(arrow-up) Advance Bookmarks to Your Work'), description: 'Alt+J M', run: () => this.advance(repository) },
			{ label: l10n.t('Bookmarks'), kind: QuickPickItemKind.Separator },
			...all.filter(b => !b.remote).map(b => {
				const remotes = remotesByName.get(b.name) ?? [];
				return {
					label: `$(${b.conflict ? 'warning' : 'bookmark'}) ${b.name}${b.conflict ? '??' : ''}`,
					description: b.conflict ? l10n.t('conflicted: points at {0} changes', b.targets.length) : commitText(b) ?? (b.present ? '' : l10n.t('deleted')),
					detail: syncText(b, remotes),
					run: () => this.bookmarkActions(repository, b, remotes, commits, target, localNames),
				};
			}),
			...(untracked.length ? [{ label: l10n.t('Remote bookmarks you don\'t track'), kind: QuickPickItemKind.Separator }] : []),
			...untracked.map(b => ({
				label: `$(cloud) ${b.name}@${b.remote}`,
				description: commitText(b),
				run: () => this.remoteActions(repository, b, commits),
			})),
		], { placeHolder: l10n.t('jj bookmarks: pick one for actions'), matchOnDescription: true, matchOnDetail: true });
	}

	private async create(repository: Repository, target: WorkTarget, existing: string[]): Promise<void> {
		const name = await this.askNewName(existing);
		if (name) {
			await this.ui.mutate(repository, l10n.t('Setting bookmark…'), jj => jj.setBookmark(name, ref(target.commit)),
				l10n.t('Created {0} at {1}.', name, describeTarget(target)));
		}
	}

	/** The commits bookmarks point at: from the log when shown there, one query for the rest. */
	private async commitsOf(repository: Repository, ids: string[]): Promise<Map<string, JjCommit>> {
		const commits = new Map<string, JjCommit>();
		const missing: string[] = [];
		for (const id of new Set(ids)) {
			const commit = repository.log.get(id);
			if (commit) {
				commits.set(id, commit);
			} else {
				missing.push(id);
			}
		}
		for (const commit of missing.length ? await repository.jj.getCommits(missing.join('|')) : []) {
			commits.set(commit.commitId, commit);
		}
		return commits;
	}

	/** Actions on the commit a bookmark points at; `symbol` names it as jj would. */
	private commitActions(repository: Repository, commit: JjCommit, symbol: string): Action[] {
		return [
			{ label: l10n.t('$(add) New Change on Top'), description: `jj new ${symbol}`, run: () => this.ui.mutate(repository, l10n.t('Creating new change…'), jj => jj.new([commit.commitId])) },
			{ label: l10n.t('$(git-compare) Show Changes Since trunk()'), run: () => this.actions.showBranchDiff(repository, 'trunk()', commit) },
		];
	}

	private track(repository: Repository, r: JjBookmark): Promise<void> {
		return this.ui.mutate(repository, l10n.t('Tracking…'), jj => jj.trackBookmark(r.name, r.remote!), l10n.t('Tracking {0}@{1}.', r.name, r.remote!));
	}

	private async bookmarkActions(repository: Repository, b: JjBookmark, remotes: JjBookmark[], commits: Map<string, JjCommit>, target: WorkTarget | undefined, localNames: string[]): Promise<void> {
		const commit = singleCommit(b, commits);
		const tracked = remotes.some(r => r.tracked);
		const actions: Action[] = [];
		if (commit) {
			actions.push(...this.commitActions(repository, commit, b.name));
			if (!commit.immutable && !commit.currentWorkingCopy) {
				actions.push({ label: l10n.t('$(edit) Edit'), description: `jj edit ${b.name}`, run: () => this.ui.mutate(repository, l10n.t('Editing…'), jj => jj.edit(ref(commit))) });
			}
			if (target && target.commit.commitId !== commit.commitId) {
				actions.push({ label: l10n.t('$(arrow-right) Move to {0}', target.symbol), description: commitLabel(target.commit), run: () => this.setBookmarkTo(repository, b.name, target.commit) });
			}
		}
		if (b.conflict) {
			actions.push({ label: l10n.t('$(warning) Resolve: Keep One Target…'), run: () => this.resolveConflict(repository, b, commits) });
		}
		// Something to push: out of sync with (or deleted since) a tracked remote, or never pushed.
		if (tracked ? !b.synced || !b.present : b.present) {
			actions.push({
				label: b.present ? l10n.t('$(cloud-upload) Push') : l10n.t('$(cloud-upload) Push the Deletion'),
				description: tracked ? undefined : l10n.t('not on any remote yet'),
				run: () => this.actions.push(repository, { bookmarks: [b.name] }),
			});
		}
		if (b.present) {
			actions.push(
				{ label: l10n.t('$(pencil) Rename…'), run: () => this.rename(repository, [b.name], localNames) },
				{ label: l10n.t('$(trash) Delete'), description: l10n.t('also on the remote at the next push'), run: () => this.delete(repository, [b.name]) },
			);
		}
		for (const r of remotes) {
			actions.push(r.tracked
				? { label: l10n.t('$(debug-disconnect) Stop Tracking {0}@{1}', r.name, r.remote!), run: () => this.ui.mutate(repository, l10n.t('Untracking…'), jj => jj.untrackBookmark(r.name, r.remote!)) }
				: { label: l10n.t('$(plug) Track {0}@{1}', r.name, r.remote!), run: () => this.track(repository, r) });
		}
		actions.push({ label: l10n.t('$(copy) Copy Name'), run: () => Promise.resolve(env.clipboard.writeText(b.name)) });
		await pickAndRun(actions, { placeHolder: [b.name, commit && changeTitle(commit)].filter(Boolean).join(': ') });
	}

	private async remoteActions(repository: Repository, b: JjBookmark, commits: Map<string, JjCommit>): Promise<void> {
		const commit = singleCommit(b, commits);
		const symbol = `${b.name}@${b.remote}`;
		await pickAndRun([
			{ label: l10n.t('$(plug) Track'), description: l10n.t('a local bookmark {0} follows it from now on', b.name), run: () => this.track(repository, b) },
			...(commit ? this.commitActions(repository, commit, symbol) : []),
		], { placeHolder: symbol });
	}

	private async resolveConflict(repository: Repository, b: JjBookmark, commits: Map<string, JjCommit>): Promise<void> {
		const picks = b.targets.map(id => {
			const c = commits.get(id);
			return { label: c ? shortId(c.changeId) : id.slice(0, 12), description: c ? changeTitle(c) : undefined, id };
		});
		const pick = await window.showQuickPick(picks, { placeHolder: l10n.t('Point {0} at which change?', b.name) });
		if (pick) {
			await this.ui.mutate(repository, l10n.t('Setting bookmark…'), jj => jj.setBookmark(b.name, pick.id, true), l10n.t('{0} now points at {1}.', b.name, pick.label));
		}
	}
}

/** How a local bookmark compares with one tracked remote bookmark. */
function remoteSync(r: JjBookmark): string {
	if (!r.localAhead && !r.localBehind) {
		return l10n.t('in sync with {0}', r.remote!);
	}
	const parts = [
		r.localAhead ? l10n.t('{0} to push', r.localAhead) : undefined,
		r.localBehind ? l10n.t('{0} new on {1}', r.localBehind, r.remote!) : undefined,
	];
	return `${parts.filter(Boolean).join(', ')} (${r.remote})`;
}

/** A bookmark's state against its remotes, for the list. */
function syncText(b: JjBookmark, remotes: JjBookmark[]): string {
	const tracked = remotes.filter(r => r.tracked);
	if (!b.present) {
		return l10n.t('deleted here; push to delete it on {0}', tracked.map(r => r.remote).join(', '));
	}
	if (tracked.length === 0) {
		return remotes.length ? l10n.t('not tracking {0}', remotes.map(r => `${r.name}@${r.remote}`).join(', ')) : l10n.t('local only (not pushed)');
	}
	return tracked.map(remoteSync).join(' · ');
}
