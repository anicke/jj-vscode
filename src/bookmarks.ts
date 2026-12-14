/*---------------------------------------------------------------------------------------------
 *  The bookmark workflow: advancing bookmarks to your work, choosing what a push of a
 *  bookmark-less change does, the bookmarks list (Alt+J K) with its actions, and renaming.
 *--------------------------------------------------------------------------------------------*/

import { env, l10n, QuickPickItem, QuickPickItemKind, window } from 'vscode';
import { firstLine, shortId } from './format';
import { BookmarkBackwardsError, JjBookmark, JjCommit, PushTarget, ref } from './jj';
import { Repository } from './repository';
import { changeTitle, Ui } from './ui';

/** What the bookmark flow needs from the command center. */
export interface BookmarkActions {
	push(repository: Repository, target: PushTarget): Promise<void>;
	/** Everything `head` (undefined: @, on disk) changed since it forked off `base`. */
	showBranchDiff(repository: Repository, base: string, head: JjCommit | undefined): Promise<void>;
}

/**
 * Where your work is: @, or @- when @ is empty and undescribed (just after `jj commit` or
 * `jj new`). What Advance moves bookmarks to and where Create puts a new one.
 */
export function workTarget(repository: Repository): { commit: JjCommit; symbol: '@' | '@-' } | undefined {
	const wc = repository.workingCopy;
	if (!wc) {
		return undefined;
	}
	if ((wc.empty && !wc.description.trim()) && repository.parents.length === 1 && !repository.parents[0].root) {
		return { commit: repository.parents[0], symbol: '@-' };
	}
	return { commit: wc, symbol: '@' };
}

function describeTarget(target: { commit: JjCommit; symbol: string }): string {
	return `${target.symbol} ${shortId(target.commit.changeId)} "${changeTitle(target.commit)}"`;
}

type Action = QuickPickItem & { run?: () => Promise<unknown> };

export class BookmarkFlow {

	constructor(private readonly ui: Ui, private readonly actions: BookmarkActions) { }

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
		const picks: (QuickPickItem & { choice: 'move' | 'name' | 'generated' })[] = [
			...(behind.length ? [{
				label: l10n.t('$(arrow-up) Move {0} here and push', behind.join(', ')),
				description: l10n.t('the bookmark of the changes before this one'),
				choice: 'move' as const,
			}] : []),
			{ label: l10n.t('$(bookmark) New bookmark…'), description: l10n.t('name it, then push'), choice: 'name' },
			{ label: l10n.t('$(add) Generated name'), description: `push-${commit.changeId.slice(0, 12)}…`, choice: 'generated' },
		];
		const pick = await window.showQuickPick(picks, { placeHolder: l10n.t('{0} has no bookmark. Push it as…', shortId(commit.changeId)) });
		switch (pick?.choice) {
			case 'move':
				await this.ui.mutate(repository, l10n.t('Moving bookmark…'), jj => jj.moveBookmarks(behind, ref(commit)));
				return { bookmarks: behind };
			case 'name': {
				const name = await this.askNewName(repository);
				if (!name) {
					return undefined;
				}
				await this.ui.mutate(repository, l10n.t('Setting bookmark…'), jj => jj.setBookmark(name, ref(commit)));
				return { bookmarks: [name] };
			}
			case 'generated':
				return { changes: [ref(commit)] };
			default:
				return undefined;
		}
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

	async rename(repository: Repository, names: string[]): Promise<void> {
		const name = names.length === 1 ? names[0] : await window.showQuickPick(names, { placeHolder: l10n.t('Rename which bookmark?') });
		if (!name) {
			return;
		}
		const to = await this.askNewName(repository, name);
		if (to && to !== name) {
			await this.ui.mutate(repository, l10n.t('Renaming bookmark…'), jj => jj.renameBookmark(name, to), l10n.t('Renamed {0} to {1}.', name, to));
		}
	}

	private async askNewName(repository: Repository, value?: string): Promise<string | undefined> {
		const existing = new Set(await repository.jj.listBookmarks());
		const name = await window.showInputBox({
			prompt: value ? l10n.t('New name for bookmark {0}', value) : l10n.t('New bookmark name'),
			value,
			validateInput: v => !v.trim() ? l10n.t('Enter a name') : v.trim() !== value && existing.has(v.trim()) ? l10n.t('A bookmark named {0} exists.', v.trim()) : undefined,
		});
		return name?.trim() || undefined;
	}

	// --- The bookmarks list (Alt+J K) ---------------------------------------------------------

	async list(repository: Repository): Promise<void> {
		await repository.refresh();
		const all = await repository.jj.getBookmarks();
		const commits = await this.commitsOf(repository, all.flatMap(b => b.targets));
		const local = all.filter(b => !b.remote);
		const remotesOf = (name: string) => all.filter(b => b.remote && b.name === name);
		const untracked = all.filter(b => b.remote && !b.tracked);
		const target = workTarget(repository);

		type Pick = QuickPickItem & { run?: () => Promise<void> };
		const commitText = (ids: string[]) => ids.length === 1 && commits.get(ids[0])
			? `${shortId(commits.get(ids[0])!.changeId)} ${changeTitle(commits.get(ids[0])!)}`
			: undefined;
		const picks: Pick[] = [
			...(target ? [{ label: l10n.t('$(add) Create Bookmark at {0}…', target.symbol), description: `${shortId(target.commit.changeId)} ${changeTitle(target.commit)}`, run: () => this.create(repository) }] : []),
			{ label: l10n.t('$(arrow-up) Advance Bookmarks to Your Work'), description: 'Alt+J M', run: () => this.advance(repository) },
			{ label: l10n.t('Bookmarks'), kind: QuickPickItemKind.Separator },
			...local.map(b => ({
				label: `$(${b.conflict ? 'warning' : 'bookmark'}) ${b.name}${b.conflict ? '??' : ''}`,
				description: b.conflict ? l10n.t('conflicted: points at {0} changes', b.targets.length) : commitText(b.targets) ?? (b.present ? '' : l10n.t('deleted')),
				detail: syncText(b, remotesOf(b.name)),
				run: () => this.bookmarkActions(repository, b, remotesOf(b.name), commits),
			})),
			...(untracked.length ? [{ label: l10n.t('Remote bookmarks you don\'t track'), kind: QuickPickItemKind.Separator }] : []),
			...untracked.map(b => ({
				label: `$(cloud) ${b.name}@${b.remote}`,
				description: commitText(b.targets),
				run: () => this.remoteActions(repository, b, commits),
			})),
		];
		const pick = await window.showQuickPick(picks, { placeHolder: l10n.t('jj bookmarks: pick one for actions'), matchOnDescription: true, matchOnDetail: true });
		await pick?.run?.();
	}

	private async create(repository: Repository): Promise<void> {
		const target = workTarget(repository);
		const name = target && await this.askNewName(repository);
		if (target && name) {
			await this.ui.mutate(repository, l10n.t('Setting bookmark…'), jj => jj.setBookmark(name, ref(target.commit)),
				l10n.t('Created {0} at {1}.', name, describeTarget(target)));
		}
	}

	private async commitsOf(repository: Repository, ids: string[]): Promise<Map<string, JjCommit>> {
		const unique = [...new Set(ids)];
		const commits = unique.length ? await repository.jj.getCommits(unique.join('|')) : [];
		return new Map(commits.map(c => [c.commitId, c]));
	}

	private async bookmarkActions(repository: Repository, b: JjBookmark, remotes: JjBookmark[], commits: Map<string, JjCommit>): Promise<void> {
		const commit = b.targets.length === 1 ? commits.get(b.targets[0]) : undefined;
		const target = workTarget(repository);
		const actions: Action[] = [];
		if (commit) {
			actions.push(
				{ label: l10n.t('$(add) New Change on Top'), description: `jj new ${b.name}`, run: () => this.ui.mutate(repository, l10n.t('Creating new change…'), j => j.new([commit.commitId])) },
				...(!commit.immutable && !commit.currentWorkingCopy ? [{ label: l10n.t('$(edit) Edit'), description: `jj edit ${b.name}`, run: () => this.ui.mutate(repository, l10n.t('Editing…'), j => j.edit(ref(commit))) }] : []),
				{ label: l10n.t('$(git-compare) Show Changes Since trunk()'), run: () => this.actions.showBranchDiff(repository, 'trunk()', commit) },
				...(target && target.commit.commitId !== commit.commitId
					? [{ label: l10n.t('$(arrow-right) Move to {0}', target.symbol), description: `${shortId(target.commit.changeId)} ${changeTitle(target.commit)}`, run: () => this.setBookmarkTo(repository, b.name, target.commit) }]
					: []),
			);
		}
		if (b.conflict) {
			actions.push({ label: l10n.t('$(warning) Resolve: Keep One Target…'), run: () => this.resolveConflict(repository, b, commits) });
		}
		if (remotes.some(r => r.tracked) && (!b.synced || !b.present)) {
			actions.push({ label: b.present ? l10n.t('$(cloud-upload) Push') : l10n.t('$(cloud-upload) Push the Deletion'), run: () => this.actions.push(repository, { bookmarks: [b.name] }) });
		} else if (!remotes.some(r => r.tracked) && b.present) {
			actions.push({ label: l10n.t('$(cloud-upload) Push'), description: l10n.t('not on any remote yet'), run: () => this.actions.push(repository, { bookmarks: [b.name] }) });
		}
		if (b.present) {
			actions.push(
				{ label: l10n.t('$(pencil) Rename…'), run: () => this.rename(repository, [b.name]) },
				{
					label: l10n.t('$(trash) Delete'), description: l10n.t('also on the remote at the next push'), run: async () => {
						if (await this.ui.confirm(l10n.t('Delete bookmark {0}?', b.name), l10n.t('Delete'), l10n.t('The deletion is propagated to the remote on the next push. Changes are not abandoned.'))) {
							await this.ui.mutate(repository, l10n.t('Deleting bookmark…'), j => j.deleteBookmarks([b.name]), l10n.t('Deleted bookmark {0}.', b.name));
						}
					},
				},
			);
		}
		for (const r of remotes) {
			actions.push(r.tracked
				? { label: l10n.t('$(debug-disconnect) Stop Tracking {0}@{1}', r.name, r.remote!), run: () => this.ui.mutate(repository, l10n.t('Untracking…'), j => j.untrackBookmark(r.name, r.remote!)) }
				: { label: l10n.t('$(plug) Track {0}@{1}', r.name, r.remote!), run: () => this.ui.mutate(repository, l10n.t('Tracking…'), j => j.trackBookmark(r.name, r.remote!)) });
		}
		actions.push({
			label: l10n.t('$(copy) Copy Name'), run: async () => {
				await env.clipboard.writeText(b.name);
			},
		});
		const pick = await window.showQuickPick(actions, { placeHolder: [b.name, commit && firstLine(commit.description)].filter(Boolean).join(': ') });
		await pick?.run?.();
	}

	private async remoteActions(repository: Repository, b: JjBookmark, commits: Map<string, JjCommit>): Promise<void> {
		const commit = b.targets.length === 1 ? commits.get(b.targets[0]) : undefined;
		const symbol = `${b.name}@${b.remote}`;
		const actions: Action[] = [
			{ label: l10n.t('$(plug) Track'), description: l10n.t('a local bookmark {0} follows it from now on', b.name), run: () => this.ui.mutate(repository, l10n.t('Tracking…'), jj => jj.trackBookmark(b.name, b.remote!), l10n.t('Tracking {0}.', symbol)) },
			...(commit ? [
				{ label: l10n.t('$(add) New Change on Top'), description: `jj new ${symbol}`, run: () => this.ui.mutate(repository, l10n.t('Creating new change…'), jj => jj.new([commit.commitId])) },
				{ label: l10n.t('$(git-compare) Show Changes Since trunk()'), run: () => this.actions.showBranchDiff(repository, 'trunk()', commit) },
			] : []),
		];
		const pick = await window.showQuickPick(actions, { placeHolder: symbol });
		await pick?.run?.();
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

/** A bookmark's state against its remotes, for the list. */
function syncText(b: JjBookmark, remotes: JjBookmark[]): string {
	if (!b.present) {
		return l10n.t('deleted here; push to delete it on {0}', remotes.filter(r => r.tracked).map(r => r.remote).join(', '));
	}
	const tracked = remotes.filter(r => r.tracked);
	if (tracked.length === 0) {
		return remotes.length ? l10n.t('not tracking {0}', remotes.map(r => `${r.name}@${r.remote}`).join(', ')) : l10n.t('local only (not pushed)');
	}
	return tracked.map(r => r.localAhead || r.localBehind
		? [r.localAhead ? l10n.t('{0} to push', r.localAhead) : '', r.localBehind ? l10n.t('{0} new on {1}', r.localBehind, r.remote!) : ''].filter(Boolean).join(', ') + ` (${r.remote})`
		: l10n.t('in sync with {0}', r.remote!)).join(' · ');
}
