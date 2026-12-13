/*---------------------------------------------------------------------------------------------
 *  A jj workspace shown in the Source Control view.
 *
 *  Role-equivalent of microsoft/vscode extensions/git/src/repository.ts (resource groups,
 *  quick diff, refresh on file changes), rewritten for jj's model: there is no index, the
 *  working copy *is* a change (@), and every command may first snapshot the working copy.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import {
	Command, Disposable, Event, EventEmitter, FileSystemWatcher, LogOutputChannel, RelativePattern, scm, SourceControl,
	SourceControlResourceDecorations, SourceControlResourceGroup, SourceControlResourceState,
	ThemeColor, Uri, workspace, l10n,
} from 'vscode';
import { debounce, throttle } from './decorators';
import { AutoFetcher } from './autofetch';
import { ChangeLog } from './changeLog';
import { FetchOptions, GerritConfig, JjCommit, JjFileChange, JjFileStatus, JjOperation, JjRepository, SYNC_COUNT_CAP, SyncStatus } from './jj';
import { statusLetter } from './status';
import { baseRev, diffSides, DiffSides, toJjUri } from './uri';
import { firstLine, shortId } from './format';
import { anyEvent, dispose, filterEvent, isDescendant } from './util';
import { computeUndoState, isBackgroundOperation, operationLabel, UndoState } from './undoStack';

export type ResourceGroupId = 'conflicts' | 'workingCopy' | 'parent';

const STATUS_COLOR: Record<JjFileStatus, string> = {
	modified: 'jjDecoration.modifiedResourceForeground',
	added: 'jjDecoration.addedResourceForeground',
	removed: 'jjDecoration.deletedResourceForeground',
	renamed: 'jjDecoration.renamedResourceForeground',
	copied: 'jjDecoration.renamedResourceForeground',
};

/** One event for a file watcher's create, change and delete. */
function onAnyChange(watcher: FileSystemWatcher): Event<Uri> {
	return anyEvent(watcher.onDidChange, watcher.onDidCreate, watcher.onDidDelete);
}

export class Resource implements SourceControlResourceState {

	constructor(
		readonly repository: Repository,
		readonly group: ResourceGroupId,
		readonly change: JjFileChange,
		/** Commit whose version of the file is the "after" side. `undefined` = the file on disk. */
		readonly commitId: string | undefined,
		/** The "before" side: a commit id, or `parents:<id>` for a merge (see uri.ts). */
		readonly baseRev: string | undefined,
	) { }

	get resourceUri(): Uri {
		return Uri.file(path.join(this.repository.root, this.change.path));
	}

	get letter(): string {
		return statusLetter(this.change);
	}

	get color(): ThemeColor {
		return new ThemeColor(this.change.conflict ? 'jjDecoration.conflictingResourceForeground' : STATUS_COLOR[this.change.status]);
	}

	get tooltip(): string {
		return this.change.conflict ? l10n.t('Conflicted') : this.change.status[0].toUpperCase() + this.change.status.slice(1);
	}

	get command(): Command {
		return this.change.conflict
			? { command: 'jj.resolve', title: l10n.t('Resolve in Merge Editor'), arguments: [this] }
			: { command: 'jj.openChange', title: l10n.t('Open Changes'), arguments: [this] };
	}

	get decorations(): SourceControlResourceDecorations {
		return {
			strikeThrough: this.change.status === 'removed',
			tooltip: this.tooltip,
		};
	}

	/** Left and right side of a diff for this resource. */
	get diffUris(): DiffSides {
		return diffSides(this.repository.root, this.change, this.baseRev, this.commitId);
	}
}

export class Repository implements Disposable {

	readonly sourceControl: SourceControl;
	readonly conflictsGroup: SourceControlResourceGroup;
	readonly workingCopyGroup: SourceControlResourceGroup;
	readonly parentGroup: SourceControlResourceGroup;

	private _onDidChange = new EventEmitter<void>();
	/** Fires after every refresh that observed a new operation, or was forced (see refresh). */
	readonly onDidChange: Event<void> = this._onDidChange.event;

	private _workingCopy: JjCommit | undefined;
	get workingCopy(): JjCommit | undefined { return this._workingCopy; }

	private _parents: JjCommit[] = [];
	get parents(): JjCommit[] { return this._parents; }

	private _onDidRefresh = new EventEmitter<void>();
	/** Fires after every successful refresh (state such as config may change without an operation). */
	readonly onDidRefresh: Event<void> = this._onDidRefresh.event;

	private _sync: SyncStatus = { behind: 0, ahead: 0 };
	private fetching = false;
	readonly autoFetcher: AutoFetcher;

	private _gerrit: GerritConfig = {};
	get gerrit(): GerritConfig { return this._gerrit; }

	/** Gerrit mode: `jj.gerrit.enabled` on, or auto and the repo has `gerrit.*` config. */
	get gerritMode(): boolean {
		const setting = workspace.getConfiguration('jj', Uri.file(this.root)).get<'auto' | 'on' | 'off'>('gerrit.enabled', 'auto');
		const g = this._gerrit;
		return setting === 'on' || (setting === 'auto' && !!(g.defaultRemote || g.defaultRemoteBranch || g.reviewUrl));
	}

	private _log = ChangeLog.empty;
	/** Changes shown in the jj Changes view, in `jj log` order. */
	get log(): ChangeLog { return this._log; }

	private _operations: JjOperation[] = [];
	get operations(): JjOperation[] { return this._operations; }

	private _undoState: UndoState = { undone: new Set() };
	get undoState(): UndoState { return this._undoState; }

	/** Path → resource, for file decorations. */
	private _resources = new Map<string, Resource>();
	get resources(): ReadonlyMap<string, Resource> { return this._resources; }

	private lastDescription: string | undefined;
	private lastOperationId: string | undefined;
	/** `.jj/repo/op_heads/heads`: one file per current operation head, named by its id. */
	private readonly opHeads: string | undefined;
	/** The op heads seen by the last full refresh. */
	private lastOpHeads: string | undefined;
	/** The next refresh must re-read everything, even without a new operation (first, config…). */
	private forceRefresh = true;
	private disposed = false;
	private disposables: Disposable[] = [];

	constructor(readonly jj: JjRepository, private readonly logger: LogOutputChannel) {
		const rootUri = Uri.file(jj.root);

		this.sourceControl = scm.createSourceControl('jj', 'jj', rootUri);
		this.updateAcceptInput();
		this.sourceControl.quickDiffProvider = {
			provideOriginalResource: uri => {
				if (uri.scheme !== 'file' || !isDescendant(this.root, uri.fsPath) || !this._workingCopy) {
					return undefined;
				}
				return toJjUri(uri, '@-', { replaceFileExtension: true });
			}
		};
		this.disposables.push(this.sourceControl);

		this.conflictsGroup = this.sourceControl.createResourceGroup('conflicts', l10n.t('Conflicts'));
		this.workingCopyGroup = this.sourceControl.createResourceGroup('workingCopy', l10n.t('Working Copy'));
		this.parentGroup = this.sourceControl.createResourceGroup('parent', l10n.t('Parent'));
		// Working Copy stays visible in an empty change: it anchors Parent and shows which change @ is.
		for (const group of [this.conflictsGroup, this.parentGroup]) {
			group.hideWhenEmpty = true;
		}
		this.disposables.push(this.conflictsGroup, this.workingCopyGroup, this.parentGroup);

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
		this.disposables.push(this.autoFetcher);

		// Any jj.* setting may change what's shown; refreshing also redraws the status bar.
		this.disposables.push(workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('jj')) {
				this.updateAcceptInput();
				this.refresh(true);
			}
		}));
	}

	get root(): string {
		return this.jj.root;
	}

	/** Ctrl+Enter in the input box: `jj describe` (default) or `jj commit` (describe + new). */
	private updateAcceptInput(): void {
		const commit = workspace.getConfiguration('jj', Uri.file(this.root)).get<string>('inputBox.acceptAction', 'describe') === 'commit';
		this.sourceControl.acceptInputCommand = commit
			? { command: 'jj.commit', title: l10n.t('Commit'), arguments: [this.sourceControl] }
			: { command: 'jj.describe', title: l10n.t('Describe'), arguments: [this.sourceControl] };
		this.sourceControl.inputBox.placeholder = commit
			? l10n.t('Description (Ctrl+Enter to commit: describe @ and start a new change)')
			: l10n.t('Description of the working-copy change (Ctrl+Enter to describe)');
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

	/** Resolve the symbolic `@-` (the base of @) using the last refreshed state. */
	resolveRevision(rev: string): string | undefined {
		if (rev === '@') {
			return this._workingCopy?.commitId;
		}
		if (rev === '@-') {
			return this._workingCopy ? baseRev(this._workingCopy) : undefined;
		}
		if (rev === '@--') {
			// The base of @- (only meaningful when @ has a single parent).
			return this._parents.length === 1 ? baseRev(this._parents[0]) : undefined;
		}
		return rev;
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
			const showParent = config.get<boolean>('showParentChanges', true) && parents.length === 1 && !parents[0].immutable;
			const changesOf = await this.jj.getChangesOf([workingCopy.commitId, ...(showParent ? [parents[0].commitId] : [])]);
			const changes = changesOf.get(workingCopy.commitId)!;
			const parentChanges = showParent ? changesOf.get(parents[0].commitId)! : [];
			const operations = await this.jj.getOperations(Math.max(config.get<number>('operations.limit', 100), 1));
			const log = await this.jj.getLog(config.get<string>('log.revset') || undefined, Math.max(config.get<number>('log.limit', 200), 1));
			const gerrit = await this.jj.getGerritConfig().catch(() => ({}));
			const sync = await this.jj.syncStatus().catch(() => ({ behind: 0, ahead: 0 }));

			this._gerrit = gerrit;
			this._sync = sync;
			this._workingCopy = workingCopy;
			this._parents = parents;
			this._operations = operations;
			this._log = new ChangeLog(log);
			this._undoState = computeUndoState(operations);

			const base = baseRev(workingCopy);
			const grandparent = showParent ? baseRev(parents[0]) : undefined;
			const wcResources = changes.map(c => new Resource(this, c.conflict ? 'conflicts' : 'workingCopy', c, undefined, base));
			const parentResources = parentChanges.map(c => new Resource(this, 'parent', c, parents[0].commitId, grandparent));

			this.conflictsGroup.resourceStates = wcResources.filter(r => r.group === 'conflicts');
			this.workingCopyGroup.resourceStates = wcResources.filter(r => r.group === 'workingCopy');
			this.parentGroup.resourceStates = parentResources;
			// 'empty' hides the header's diff / squash all / restore all, which would have nothing to act on.
			this.workingCopyGroup.contextValue = changes.length === 0 ? 'empty' : undefined;
			// Plain text only (no bold): name · jj's shortest unique change id prefix · description.
			this.workingCopyGroup.label = [l10n.t('Working Copy'), workingCopy.changeIdPrefix].join(' · ') + (workingCopy.conflict ? ' ⚠' : '');
			this.parentGroup.label = showParent
				? [l10n.t('Parent'), parents[0].changeIdPrefix, firstLine(parents[0].description)].filter(Boolean).join(' · ')
				: l10n.t('Parent');
			this.sourceControl.count = changes.length;

			this._resources = new Map(wcResources.map(r => [r.resourceUri.fsPath, r]));
			this.lastOpHeads = opHeads;

			this.updateInputBox(workingCopy);
			this.updateStatusBar();

			// A forced refresh may show a different log (jj.log.* settings) without a new operation.
			if (force || operations[0]?.id !== this.lastOperationId) {
				this.lastOperationId = operations[0]?.id;
				this._onDidChange.fire();
			}
			this._onDidRefresh.fire();
		} catch (err) {
			this.forceRefresh ||= force;
			this.logger.error(`Refresh failed for ${this.root}: ${err}`);
		}
	}

	/**
	 * Show @'s description in the input box. Only overwrite the box if the user hasn't typed
	 * something different from the last description we put there.
	 */
	private updateInputBox(workingCopy: JjCommit): void {
		const description = workingCopy.description.replace(/\n$/, '');
		const inputBox = this.sourceControl.inputBox;
		if (this.lastDescription === undefined || inputBox.value === this.lastDescription) {
			inputBox.value = description;
		}
		this.lastDescription = description;
	}

	/**
	 * `jj git fetch`, with a spinning sync item while it runs. A manual (non-silent) fetch that
	 * succeeds also resumes a paused auto-fetch. Returns jj's summary.
	 */
	async fetch(options: FetchOptions = {}): Promise<string> {
		this.fetching = true;
		this.updateStatusBar();
		try {
			const summary = await this.jj.gitFetch(options);
			if (!options.silent) {
				this.autoFetcher.resume();
			}
			await this.refresh();
			return summary;
		} finally {
			this.fetching = false;
			this.updateStatusBar();
		}
	}

	private syncCommand(): Command | undefined {
		const { trunk, behind, ahead } = this._sync;
		const fmt = (n: number) => n > SYNC_COUNT_CAP ? `${SYNC_COUNT_CAP}+` : String(n);
		const paused = this.autoFetcher.enabled ? this.autoFetcher.pausedReason : undefined;
		if (!trunk && !this.fetching && !paused) {
			return undefined; // no remote trunk: nothing to sync against
		}
		const icon = this.fetching ? '$(sync~spin)' : paused ? '$(sync-ignored)' : '$(sync)';
		const counts = trunk ? ` ${fmt(behind)}↓ ${fmt(ahead)}↑` : '';
		const lines = [
			trunk ? l10n.t('{0}: {1} new commit(s) on trunk that your work is not based on.', trunk, fmt(behind)) : undefined,
			trunk ? l10n.t('{0} change(s) of yours not on trunk yet.', fmt(ahead)) : undefined,
			this.autoFetcher.enabled
				? (paused ? l10n.t('Auto-fetch paused: {0}. A successful manual fetch resumes it.', paused) : l10n.t('Auto-fetch is on.'))
				: l10n.t('Auto-fetch is off (jj.autofetch).'),
			l10n.t('Click to fetch.'),
		].filter(Boolean);
		return { command: 'jj.git.fetch', title: `${icon}${counts}`, tooltip: lines.join('\n'), arguments: [this.sourceControl] };
	}

	/** Redraw the status bar items (also when fetch or auto-fetch state changes). */
	updateStatusBar(): void {
		const workingCopy = this._workingCopy;
		if (!workingCopy) {
			return;
		}
		const lastUserOp = this._operations.find(op => !isBackgroundOperation(op));
		const undo = this._undoState.undoTarget;
		this.sourceControl.statusBarCommands = [
			{
				command: 'jj.describeInEditor',
				title: `$(git-commit) ${shortId(workingCopy.changeId)}`,
				tooltip: `@ ${workingCopy.changeId}\n${workingCopy.description || l10n.t('(no description set)')}`,
				arguments: [this.sourceControl],
			},
			...(lastUserOp ? [{
				command: 'jj.operations.focus',
				title: `$(history) ${truncate(operationLabel(lastUserOp), 40)}`,
				tooltip: undo ? l10n.t('Last operation: {0}\nUndo would revert: {1}', operationLabel(lastUserOp), operationLabel(undo.first)) : operationLabel(lastUserOp),
			}] : []),
			...[this.syncCommand()].filter((c): c is Command => !!c),
		];
	}

	dispose(): void {
		this.disposed = true;
		this.disposables = dispose(this.disposables);
	}
}

function truncate(text: string, max: number): string {
	return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
