/*---------------------------------------------------------------------------------------------
 *  A jj workspace: the state every view shows (working copy, log, operations, undo stack,
 *  sync status, Gerrit config), kept up to date, and the one way to change it (`run`).
 *
 *  Refreshing follows microsoft/vscode extensions/git/src/repository.ts (refresh on file
 *  changes), rewritten for jj's model: there is no index, the working copy *is* a change
 *  (@), and every command may first snapshot the working copy. Presentation lives in the
 *  views (scmView.ts, graphView.ts, ...), which redraw on `onDidChange`.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { Disposable, Event, EventEmitter, FileSystemWatcher, l10n, LogOutputChannel, RelativePattern, Uri, window, workspace } from 'vscode';
import { debounce, throttle } from './decorators';
import { AutoFetcher } from './autofetch';
import { ChangeLog } from './changeLog';
import { FetchOptions, GerritConfig, isStaleWorkingCopy, JjCommit, JjConflict, JjFileChange, JjOperation, JjRepository, JjWorkspace, resolveRevision, SyncStatus, withInheritedConflicts } from './jj';
import { anyEvent, dispose, filterEvent } from './util';
import { computeUndoState, UndoState } from './undoStack';

/** One event for a file watcher's create, change and delete. */
function onAnyChange(watcher: FileSystemWatcher): Event<Uri> {
	return anyEvent(watcher.onDidChange, watcher.onDidCreate, watcher.onDidDelete);
}

export class Repository implements Disposable {

	private _onDidChange = new EventEmitter<void>();
	/** Fires after every refresh that re-read the state (a new operation, or forced). */
	readonly onDidChange: Event<void> = this._onDidChange.event;

	private _onDidChangeSync = new EventEmitter<void>();
	/** Fires when `fetching` or the auto-fetcher's state changes. */
	readonly onDidChangeSync: Event<void> = this._onDidChangeSync.event;

	private _workingCopy: JjCommit | undefined;
	/** @, once the first refresh is done. */
	get workingCopy(): JjCommit | undefined { return this._workingCopy; }

	private _parents: JjCommit[] = [];
	/** @'s parents, in parent order. */
	get parents(): JjCommit[] { return this._parents; }

	private _changes: JjFileChange[] = [];
	/** Files changed in @. */
	get changes(): readonly JjFileChange[] { return this._changes; }

	private _parentChanges: JjFileChange[] = [];
	/** Files changed in @'s parent, when @ has a single mutable parent (else empty). */
	get parentChanges(): readonly JjFileChange[] { return this._parentChanges; }

	private _changedFiles = new Map<string, JjFileChange>();
	/** Absolute path → its change in @. */
	get changedFiles(): ReadonlyMap<string, JjFileChange> { return this._changedFiles; }

	private _conflicts = new Map<string, JjConflict>();
	/** The conflicted files in @, by repo-relative path. */
	get conflicts(): ReadonlyMap<string, JjConflict> { return this._conflicts; }

	private _sync: SyncStatus = { behind: 0, ahead: 0 };
	/** How @ relates to trunk(). */
	get sync(): SyncStatus { return this._sync; }

	private _fetching = false;
	get fetching(): boolean { return this._fetching; }

	readonly autoFetcher: AutoFetcher;

	private _workspaces: JjWorkspace[] = [];
	/** The repository's jj workspaces (`jj workspace list`); usually just `default`. */
	get workspaces(): readonly JjWorkspace[] { return this._workspaces; }

	/** The workspace this window has open: the one whose root is this repository's root. */
	get currentWorkspace(): JjWorkspace | undefined {
		const here = realpath(this.root);
		return this._workspaces.find(w => w.root && realpath(w.root) === here);
	}

	private _gerrit: GerritConfig = {};
	get gerrit(): GerritConfig { return this._gerrit; }

	/** Gerrit mode: `jj.gerrit.enabled` on, or auto and the repo has `gerrit.*` config. */
	get gerritMode(): boolean {
		const setting = workspace.getConfiguration('jj', Uri.file(this.root)).get<'auto' | 'on' | 'off'>('gerrit.enabled', 'auto');
		const g = this._gerrit;
		return setting === 'on' || (setting === 'auto' && !!(g.defaultRemote || g.defaultRemoteBranch || g.reviewUrl));
	}

	private _log = ChangeLog.empty;
	/** Changes shown in the jj Changes views, in `jj log` order. */
	get log(): ChangeLog { return this._log; }

	private _operations: JjOperation[] = [];
	get operations(): JjOperation[] { return this._operations; }

	private _undoState: UndoState = { undone: new Set() };
	get undoState(): UndoState { return this._undoState; }

	/** `.jj/repo/op_heads/heads`: one file per current operation head, named by its id. */
	private readonly opHeads: string | undefined;
	/** The op heads seen by the last full refresh. */
	private lastOpHeads: string | undefined;
	/** The next refresh must re-read everything, even without a new operation (first, config…). */
	private forceRefresh = true;
	private disposed = false;
	private disposables: Disposable[] = [];

	/** `jj` is for reads; changes go through `run`. */
	constructor(readonly jj: JjRepository, private readonly logger: LogOutputChannel) {
		const rootUri = Uri.file(jj.root);

		// Any file change in the workspace (minus jj/git internals) may need a snapshot.
		const fileWatcher = workspace.createFileSystemWatcher(new RelativePattern(rootUri, '**'));
		const onFileChange = filterEvent(onAnyChange(fileWatcher), uri => !/^\.(jj|git)([\\/]|$)/.test(path.relative(this.root, uri.fsPath)));
		this.disposables.push(fileWatcher, onFileChange(() => this.eventuallyRefresh()));

		// New operations from anywhere (e.g. `jj` in a terminal) move the op heads.
		this.opHeads = this.opHeadsDir();
		if (this.opHeads) {
			const opWatcher = workspace.createFileSystemWatcher(new RelativePattern(Uri.file(this.opHeads), '*'));
			this.disposables.push(opWatcher, onAnyChange(opWatcher)(() => this.eventuallyRefresh()));
		}

		// jj config (e.g. gerrit.*) can change without an operation: watch the config files.
		void this.jj.configPaths().then(paths => {
			const watchers = paths.map(p => workspace.createFileSystemWatcher(new RelativePattern(Uri.file(path.dirname(p)), path.basename(p))));
			const listeners = watchers.map(w => onAnyChange(w)(() => this.eventuallyRefresh(true)));
			if (this.disposed) {
				dispose([...watchers, ...listeners]);
			} else {
				this.disposables.push(...watchers, ...listeners);
			}
		});

		this.autoFetcher = new AutoFetcher(this, this.logger);
		this.disposables.push(this.autoFetcher, this.autoFetcher.onDidChange(() => this._onDidChangeSync.fire()));

		// Any jj.* setting may change what's shown.
		this.disposables.push(workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('jj')) {
				void this.refresh(true);
			}
		}));
	}

	get root(): string {
		return this.jj.root;
	}

	/** `.jj/repo` is a directory, or (in secondary workspaces) a file pointing to one. */
	private opHeadsDir(): string | undefined {
		try {
			let repoDir = path.join(this.root, '.jj', 'repo');
			if (fs.statSync(repoDir).isFile()) {
				repoDir = path.resolve(path.join(this.root, '.jj'), fs.readFileSync(repoDir, 'utf8').trim());
			}
			return path.join(repoDir, 'op_heads', 'heads');
		} catch (err) {
			this.logger.warn(`Could not locate op heads for ${this.root}: ${err}`);
			return undefined;
		}
	}

	/**
	 * Change the repository with jj. Saves all editors first (jj works on the files on disk:
	 * unsaved edits would miss its snapshot) and refreshes afterwards, also when `fn` fails
	 * part-way. Every mutation goes through here; `jj` is used directly only for reads.
	 */
	async run<T>(fn: (jj: JjRepository) => Promise<T>): Promise<T> {
		await workspace.saveAll(false);
		try {
			return await fn(this.jj);
		} finally {
			await this.refresh();
		}
	}

	/** Set repository-level jj config values. Not an operation, so the refresh is forced. */
	async setConfig(values: Record<string, string>): Promise<void> {
		for (const [name, value] of Object.entries(values)) {
			await this.jj.setRepoConfig(name, value);
		}
		await this.refresh(true);
	}

	/** A symbolic revision (`@`, `@-`, `@--`) as of the last refresh; other revisions as is. */
	resolveRevision(rev: string): string | undefined {
		return resolveRevision(rev, this._workingCopy, this._parents);
	}

	private eventuallyRefresh(force = false): void {
		this.forceRefresh ||= force;
		this.debouncedRefresh();
	}

	@debounce(500)
	private debouncedRefresh(): void {
		void this.refresh();
	}

	/**
	 * Re-read state. Cheap when nothing happened: it snapshots the working copy and stops if
	 * that created no operation (file events for ignored files, our own commands' op heads).
	 * `force` re-reads everything anyway: for changes that are not operations (settings, jj
	 * config, a manual Refresh).
	 */
	refresh(force = false): Promise<void> {
		this.forceRefresh ||= force;
		return this.throttledRefresh();
	}

	/** The current op heads (normally one), read from disk without running jj. */
	private readOpHeads(): string | undefined {
		try {
			return this.opHeads ? fs.readdirSync(this.opHeads).sort().join(',') : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * The first query snapshots the working copy (at most one snapshot per refresh);
	 * everything after it runs with --ignore-working-copy.
	 */
	@throttle
	private async throttledRefresh(): Promise<void> {
		const force = this.forceRefresh;
		this.forceRefresh = false;
		try {
			const config = workspace.getConfiguration('jj', Uri.file(this.root));
			const { workingCopy, parents } = await this.jj.getWorkingCopyAndParents();
			const opHeads = this.readOpHeads();
			if (!force && opHeads !== undefined && opHeads === this.lastOpHeads) {
				return; // no new operation since the last full refresh: nothing to re-read
			}
			const parent = parents.length === 1 && !parents[0].immutable ? parents[0] : undefined;
			const changesOf = await this.jj.getChangesOf([workingCopy.commitId, ...(parent ? [parent.commitId] : [])]);
			const conflicts = workingCopy.conflict ? await this.jj.getConflicts(workingCopy.commitId) : [];
			const operations = await this.jj.getOperations(Math.max(config.get<number>('operations.limit', 100), 1));
			const log = await this.jj.getLog(config.get<string>('log.revset') || undefined, Math.max(config.get<number>('log.limit', 200), 1));
			const gerrit = await this.jj.getGerritConfig().catch(() => ({}));
			const sync = await this.jj.syncStatus().catch(() => ({ behind: 0, ahead: 0 }));
			const workspaces = await this.jj.getWorkspaces().catch(() => []);

			this._workingCopy = workingCopy;
			this._parents = parents;
			this._changes = withInheritedConflicts(changesOf.get(workingCopy.commitId)!, conflicts);
			this._conflicts = new Map(conflicts.map(c => [c.path, c]));
			this._parentChanges = parent ? changesOf.get(parent.commitId)! : [];
			this._changedFiles = new Map(this._changes.map(c => [path.join(this.root, c.path), c]));
			this._operations = operations;
			this._undoState = computeUndoState(operations);
			this._log = new ChangeLog(log);
			this._gerrit = gerrit;
			this._sync = sync;
			this._workspaces = workspaces;
			this.lastOpHeads = opHeads;
			this.staleOffered = false;
			this._onDidChange.fire();
		} catch (err) {
			this.forceRefresh ||= force;
			this.logger.error(`Refresh failed for ${this.root}: ${err}`);
			if (isStaleWorkingCopy(err)) {
				void this.offerUpdateStale();
			}
		}
	}

	/** Shown once per stale spell: every refresh fails until the workspace is updated. */
	private staleOffered = false;

	private async offerUpdateStale(): Promise<void> {
		if (this.staleOffered) {
			return;
		}
		this.staleOffered = true;
		const update = l10n.t('Update Working Copy');
		const choice = await window.showWarningMessage(
			l10n.t('The working copy of {0} is stale: another workspace rewrote its change. Update it (jj workspace update-stale)? Edits made here since are kept in a divergent copy of the change.', path.basename(this.root)),
			update);
		if (choice !== update) {
			return;
		}
		try {
			await this.jj.updateStale();
		} catch (err) {
			window.showErrorMessage(l10n.t('jj: {0}', err instanceof Error ? err.message : String(err)));
		}
		this.staleOffered = false;
		await this.refresh(true);
	}

	/**
	 * `jj git fetch`. A manual (non-silent) fetch that succeeds also resumes a paused
	 * auto-fetch. Returns jj's summary.
	 */
	async fetch(options: FetchOptions = {}): Promise<string> {
		this.setFetching(true);
		try {
			const summary = await this.jj.gitFetch(options);
			if (!options.silent) {
				this.autoFetcher.resume();
			}
			await this.refresh();
			return summary;
		} finally {
			this.setFetching(false);
		}
	}

	private setFetching(fetching: boolean): void {
		this._fetching = fetching;
		this._onDidChangeSync.fire();
	}

	dispose(): void {
		this.disposed = true;
		this.disposables = dispose(this.disposables);
	}
}

function realpath(p: string): string {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return path.resolve(p);
	}
}
