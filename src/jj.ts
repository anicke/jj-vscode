/*---------------------------------------------------------------------------------------------
 *  jj CLI backend. Deliberately free of `vscode` imports so it can be tested in plain Node.
 *
 *  Role-equivalent of microsoft/vscode extensions/git/src/git.ts, but written from scratch:
 *  all structured data comes from jj templates emitting JSON (`json(...)`), never from
 *  parsing human-readable output.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LruCache } from './lruCache';
import type { FileStatus } from './status';
import { REBASE_MODE_FLAG, REBASE_PLACEMENT_FLAG, type RebaseMode, type RebasePlacement } from './graph/rebase';

export type { RebaseMode, RebasePlacement };

export interface Logger {
	trace(message: string): void;
	info(message: string): void;
	warn(message: string): void;
	error(message: string | Error): void;
}

/** setBookmark: the move is backwards or sideways and was not allowed. */
export class BookmarkBackwardsError extends Error { }

/** jj refuses to run because another workspace rewrote this one's working-copy change. */
export function isStaleWorkingCopy(err: unknown): boolean {
	return err instanceof JjError && /working copy is stale/i.test(err.stderr);
}

export class JjError extends Error {
	constructor(
		message: string,
		readonly args: string[],
		readonly exitCode: number | null,
		readonly stderr: string,
		readonly cancelled = false,
	) {
		super(message);
	}
}

export interface JjSignature {
	name: string;
	email: string;
	timestamp: string;
}

export interface JjCommit {
	commitId: string;
	changeId: string;
	/** The shortest unique prefix of the change id, as jj log highlights it. */
	changeIdPrefix: string;
	/** Commit ids of the parents. */
	parents: string[];
	/**
	 * Only filled in by getLog: when a parent is outside the log, the nearest ancestors that are in
	 * it (what `jj log` connects through "(elided revisions)").
	 */
	elidedParents: string[];
	description: string;
	author: JjSignature;
	conflict: boolean;
	empty: boolean;
	immutable: boolean;
	/** Local bookmark names. */
	bookmarks: string[];
	/** Local bookmarks for display: `name*` when not in sync with its remote. */
	bookmarkLabels: string[];
	/** Remote bookmarks pointing here, as `name@remote` (excluding the internal `@git`). */
	remoteBookmarks: string[];
	currentWorkingCopy: boolean;
	divergent: boolean;
	root: boolean;
	/**
	 * The Gerrit Change-Id this change has or would get on upload: its own `Change-Id:` trailer
	 * if present, else the one `jj gerrit upload` derives from the change id.
	 */
	gerritChangeId: string;
	/** Whether the description itself carries a Change-Id trailer. */
	hasChangeIdTrailer: boolean;
}

/** How to refer to a commit in a command: its change id, unless that is ambiguous. */
export function ref(commit: Pick<JjCommit, 'changeId' | 'commitId' | 'divergent'>): string {
	return commit.divergent ? commit.commitId : commit.changeId;
}

/**
 * A mark on an operation, found again in its args (JjOperation.args): a config setting that
 * has no effect, such as undoStack.ts's `jj-vscode.undo = "<id>"`.
 */
export interface OperationTag {
	key: string;
	value: string;
}

function tagArgs(tag: OperationTag | undefined): string[] {
	return tag ? [`--config=${tag.key}=${JSON.stringify(tag.value)}`] : [];
}

// --- Revisions ------------------------------------------------------------------------------
// The revisions the extension reads files at (jj: URIs, see uri.ts):
//   - a commit id;
//   - `parents:<commit id>`: the auto-merged tree of that commit's parents, the diff base of a
//     merge (jj has no revset for it);
//   - symbolic `@`, `@-` (the base of @) and `@--` (the base of @-): resolved against the
//     current state at read time, so open diffs of @ follow squashes and rebases.

export type SymbolicRevision = '@' | '@-' | '@--';

const PARENTS_PREFIX = 'parents:';

/** The diff base of a commit: its parent's commit id, or the merged parents tree of a merge. */
export function baseRev(commit: { commitId: string; parents: string[] }): string {
	return commit.parents.length === 1 ? commit.parents[0] : `${PARENTS_PREFIX}${commit.commitId}`;
}

/** Whether `rev` points somewhere else after every operation (`@`, `@-`, `@--`). */
export function isSymbolic(rev: string): rev is SymbolicRevision {
	return rev === '@' || rev === '@-' || rev === '@--';
}

/** Whether `rev` is the merged parents tree of a commit (see baseRev). */
export function isParentsTree(rev: string): boolean {
	return rev.startsWith(PARENTS_PREFIX);
}

/** A symbolic revision as a commit id or parents tree, given @ and its parents; others as is. */
export function resolveRevision(rev: string, workingCopy: JjCommit | undefined, parents: readonly JjCommit[]): string | undefined {
	switch (rev) {
		case '@': return workingCopy?.commitId;
		case '@-': return workingCopy ? baseRev(workingCopy) : undefined;
		// The base of @- (only meaningful when @ has a single parent).
		case '@--': return parents.length === 1 ? baseRev(parents[0]) : undefined;
		default: return rev;
	}
}

export function rebaseArgs(mode: RebaseMode, sources: string[], placement: RebasePlacement, targets: string[]): string[] {
	const modeFlag = REBASE_MODE_FLAG[mode];
	const placeFlag = REBASE_PLACEMENT_FLAG[placement];
	return ['rebase', ...sources.flatMap(s => [modeFlag, rev(s)]), ...targets.flatMap(t => [placeFlag, rev(t)])];
}

export type JjFileStatus = FileStatus;

export interface JjFileChange {
	status: JjFileStatus;
	/** Repo-relative path, using the platform separator. */
	path: string;
	/** Repo-relative source path (differs from `path` for renames and copies). */
	source: string;
	conflict: boolean;
}

/**
 * The paths a command must name to act on all of `change`: a rename is the new path plus the
 * deleted source (naming only the new path would leave half a rename behind). A copy leaves its
 * source in place, so the source is not part of it.
 */
export function changePaths(change: Pick<JjFileChange, 'status' | 'path' | 'source'>): string[] {
	return change.status === 'renamed' && change.source !== change.path ? [change.source, change.path] : [change.path];
}

/** A line of `jj file annotate`: the commit that last changed it, and its line number there (0-based). */
export interface JjAnnotation {
	commitId: string;
	originalLine: number;
}

/** A local bookmark, or a remote one (`remote` set), from `jj bookmark list --all-remotes`. */
export interface JjBookmark {
	name: string;
	remote: string | undefined;
	/** False for a local bookmark deleted locally but still on a tracked remote. */
	present: boolean;
	conflict: boolean;
	/** Remote bookmarks: tracked by the local one. */
	tracked: boolean;
	/** Local bookmarks: the same as on all tracked remotes. */
	synced: boolean;
	/** Remote bookmarks: commits the local bookmark has that the remote lacks (to push), and the reverse. */
	localAhead: number;
	localBehind: number;
	/** Commit ids it points at: one, several when conflicted, none when deleted. */
	targets: string[];
}

/** A jj workspace of the repository (`jj workspace list`). */
export interface JjWorkspace {
	name: string;
	/** Its working-copy commit. */
	changeId: string;
	commitId: string;
	description: string;
	/** Where its files are, if jj recorded it. */
	root: string | undefined;
}

export interface JjOperation {
	id: string;
	parents: string[];
	description: string;
	time: { start: string; end: string };
	isSnapshot: boolean;
	/** The command line that created the operation, e.g. `jj describe -m foo`. */
	args?: string;
}

// --- Templates ------------------------------------------------------------------------------
// Each record is one line of tab-separated JSON values. `json()` escapes tabs and newlines
// inside strings, so splitting on '\n' and '\t' is safe.

/** The given template expressions, tab-separated. */
function tabbed(fields: string[]): string {
	return fields.join(' ++ "\\t" ++ ');
}

/** One record per line: the given template expressions, tab-separated. */
function record(fields: string[]): string {
	return tabbed(fields) + ' ++ "\\n"';
}

/** A commit's Change-Id / Link trailers as "Key: value" strings (see changeIdFromTrailers). */
const CHANGE_ID_TRAILERS = 'json(self.trailers().filter(|t| t.key() == "Change-Id" || t.key() == "Link").map(|t| stringify(t.key() ++ ": " ++ t.value())))';

/** Remote bookmarks as `name@remote`, without the internal `@git`. */
const REMOTE_BOOKMARKS = 'json(self.remote_bookmarks().filter(|b| b.remote() != "git").map(|b| stringify(b.name() ++ "@" ++ b.remote())))';

const COMMIT_TEMPLATE = record([
	'json(self)',
	'json(self.conflict())',
	'json(self.empty())',
	'json(self.immutable())',
	'json(self.local_bookmarks().map(|b| b.name()))',
	'json(self.current_working_copy())',
	'json(self.divergent())',
	'json(self.root())',
	'json(self.local_bookmarks().map(|b| stringify(b.name() ++ if(b.conflict(), "??", if(b.synced(), "", "*")))))',
	REMOTE_BOOKMARKS,
	'json(stringify(format_gerrit_change_id_trailer(self)))',
	CHANGE_ID_TRAILERS,
	'json(self.change_id().shortest().prefix())',
]);

/** Per changed file: the commit it belongs to, then the file. */
const FILES_TEMPLATE = 'self.diff().files().map(|f| ' + record([
	'json(commit_id)',
	'json(f.status())',
	'json(f.path().display())',
	'json(f.source().path().display())',
	'json(f.target().conflict())',
]) + ').join("")';

const OPERATION_TEMPLATE = 'json(self) ++ "\\n"';

/** `jj diff -T`: one changed file per line (TreeDiffEntry). */
const DIFF_FILES_TEMPLATE = record([
	'json(self.status())',
	'json(self.path().display())',
	'json(self.source().path().display())',
	'json(self.target().conflict())',
]);

const BOOKMARK_TEMPLATE = record([
	'json(name)',
	'json(remote)',
	'json(present)',
	'json(conflict)',
	'json(tracked)',
	'json(synced)',
	// On a tracked remote bookmark, "ahead" counts its commits the local bookmark lacks.
	'if(remote && tracked, json(tracking_behind_count.lower()), "0")',
	'if(remote && tracked, json(tracking_ahead_count.lower()), "0")',
	'json(added_targets.map(|c| c.commit_id()))',
]);

const WORKSPACE_TEMPLATE = record([
	'json(name)',
	'json(target.change_id())',
	'json(target.commit_id())',
	'json(target.description())',
	'if(self.root(), json(self.root()), "null")',
]);

function lines(stdout: string): string[] {
	return stdout.split('\n').filter(l => l.length > 0);
}

export function parseCommits(stdout: string): JjCommit[] {
	return lines(stdout).map(line => {
		const [self, conflict, empty, immutable, bookmarks, currentWorkingCopy, divergent, root, bookmarkLabels, remoteBookmarks, derivedChangeId, changeIdTrailers, changeIdPrefix] = line.split('\t').map(v => JSON.parse(v));
		const trailer = changeIdFromTrailers(changeIdTrailers as string[]);
		return {
			commitId: self.commit_id,
			changeId: self.change_id,
			changeIdPrefix,
			parents: self.parents,
			elidedParents: [],
			description: self.description,
			author: self.author,
			conflict, empty, immutable, bookmarks, currentWorkingCopy, divergent, root, bookmarkLabels, remoteBookmarks,
			gerritChangeId: trailer || String(derivedChangeId).replace(/^Change-Id:\s*/, '').trim(),
			hasChangeIdTrailer: !!trailer,
		};
	});
}

/**
 * The Gerrit Change-Id in a commit's trailers: `Change-Id: I…`, or, when `gerrit.review-url` is
 * set, jj writes `Link: <review-url>/id/I…` instead. `trailers` are "Key: value" strings.
 */
export function changeIdFromTrailers(trailers: string[]): string | undefined {
	for (const t of trailers) {
		const m = /^Change-Id:\s*(I[0-9a-f]{40})\s*$/.exec(t) ?? /^Link:\s*\S*\/id\/(I[0-9a-f]{40})\/?\s*$/.exec(t);
		if (m) {
			return m[1];
		}
	}
	return undefined;
}

/** Output of FILES_TEMPLATE, by commit id (commits without changes are absent). */
export function parseFileChanges(stdout: string): Map<string, JjFileChange[]> {
	const byCommit = new Map<string, JjFileChange[]>();
	for (const line of lines(stdout)) {
		const [commitId, status, p, source, conflict] = line.split('\t').map(v => JSON.parse(v));
		let changes = byCommit.get(commitId);
		if (!changes) {
			byCommit.set(commitId, changes = []);
		}
		changes.push({ status, path: p, source, conflict });
	}
	return byCommit;
}

/** A conflicted file: what each side of the conflict has at its path, in jj's side order. */
export interface JjConflict {
	path: string;
	sides: ConflictSide[];
	/**
	 * The sides' kinds are known but not which is which: jj without `added_values` in templates
	 * (0.44), read from `jj resolve --list`.
	 */
	unordered?: true;
}

export type ConflictSide = 'file' | 'symlink' | 'tree' | 'git-submodule' | 'absent';

const CONFLICTS_TEMPLATE = 'self.conflicted_files().map(|e| ' + record([
	'json(e.path().display())',
	'json(e.added_values().map(|v| stringify(if(v, v.file_type(), "absent"))))',
]) + ').join("")';

/**
 * `jj resolve --list` lines (`path    2-sided conflict including 1 deletion`): the number of
 * sides and their kinds, in no particular order (files first).
 */
export function parseResolveList(stdout: string): JjConflict[] {
	return lines(stdout).flatMap(line => {
		const m = /^(.*?)\s+(\d+)-sided conflict(?: including (.*))?$/.exec(line);
		if (!m) {
			return [];
		}
		const including = m[3] ?? '';
		const others: ConflictSide[] = [
			...Array<ConflictSide>(Number(/(\d+) deletions?/.exec(including)?.[1] ?? 0)).fill('absent'),
			...([['symlink', 'symlink'], ['director', 'tree'], ['submodule', 'git-submodule']] as const)
				.filter(([word]) => including.includes(word)).map(([, side]) => side),
		];
		const count = Number(m[2]);
		const sides = [...Array<ConflictSide>(Math.max(count - others.length, 0)).fill('file'), ...others].slice(0, count);
		return [{ path: m[1], sides, unordered: true as const }];
	});
}

/**
 * How a conflict can be resolved:
 * - `merge`: two text files, in the 3-way merge editor (jj only hands 2-sided conflicts of
 *   regular files to a merge tool);
 * - `pickSide`: two sides that are a binary file or a deletion: keep one of them;
 * - `markers`: 3 or more sides of files: edit the conflict markers jj wrote into the file;
 * - `onDisk`: a symlink, directory or submodule is involved, which jj cannot resolve: jj writes a
 *   placeholder file describing the conflict and ignores edits to it; deleting it resolves the
 *   conflict, after which the path can be created as it should be.
 */
export type ConflictKind = 'merge' | 'pickSide' | 'markers' | 'onDisk';

export function conflictKind(conflict: JjConflict, binary: boolean): ConflictKind {
	if (!conflict.sides.every(s => s === 'file' || s === 'absent')) {
		return 'onDisk';
	}
	if (conflict.sides.length !== 2) {
		return 'markers';
	}
	return conflict.sides.includes('absent') || binary ? 'pickSide' : 'merge';
}

/**
 * The side labels of the first conflict in a file jj materialized with conflict markers, in
 * side order, or undefined if they can't be read. Handles jj's "diff", "snapshot" and "git"
 * marker styles. A label like `kmqsmwvk 98b8fd9e "two"` becomes its description, `two`.
 */
export function conflictSideLabels(text: string): string[] | undefined {
	const labels: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const m = /^(?:\+{7,} |\\{7,}\s+to: |<{7,} |>{7,} )(.*)$/.exec(line);
		const end = /^>{7,}/.test(line);
		if (m && !/^conflict \d+ of \d+( ends)?$/.test(m[1])) {
			labels.push(/^\S+ \S+ "(.*)"$/.exec(m[1])?.[1] ?? m[1]);
		}
		if (end) {
			break;
		}
	}
	return labels.length > 0 ? labels : undefined;
}

/**
 * `changes` plus a conflicted entry for each of `conflicts` the diff doesn't list, so
 * conflicts @ inherits from its parents show up too. Listed paths get their conflict flag set.
 */
export function withInheritedConflicts(changes: JjFileChange[], conflicts: readonly JjConflict[]): JjFileChange[] {
	const conflicted = conflicts.map(c => c.path);
	const inDiff = new Set(changes.map(c => c.path));
	const conflictedSet = new Set(conflicted);
	return [
		...changes.map(c => conflictedSet.has(c.path) && !c.conflict ? { ...c, conflict: true } : c),
		...conflicted.filter(p => !inDiff.has(p)).map(p => ({ status: 'modified' as const, path: p, source: p, conflict: true })),
	];
}

export function parseOperations(stdout: string): JjOperation[] {
	return lines(stdout).map(line => {
		const op = JSON.parse(line);
		const args: unknown = op.attributes?.args;
		return {
			id: op.id,
			parents: op.parents,
			description: op.description,
			time: op.time,
			isSnapshot: !!op.is_snapshot,
			args: typeof args === 'string' ? args : undefined,
		};
	});
}

/**
 * A bookmark name as an exact string pattern, so `*`, `?` and `glob:` in names are literal.
 * Every bookmark argument that jj reads as a pattern goes through this.
 */
export function exactPattern(name: string): string {
	return `exact:${JSON.stringify(name)}`;
}

/** `name@remote` as a revset symbol, quoted so any name works. */
export function remoteBookmarkSymbol(name: string, remote: string): string {
	return `${JSON.stringify(name)}@${JSON.stringify(remote)}`;
}

/** Remote bookmarks worth showing beside a commit: those whose local bookmark is elsewhere (or absent). */
export function remoteBookmarksElsewhere(commit: Pick<JjCommit, 'bookmarks' | 'remoteBookmarks'>): string[] {
	return commit.remoteBookmarks.filter(r => !commit.bookmarks.includes(r.slice(0, r.lastIndexOf('@'))));
}

/**
 * Quote a repo-relative path as a fileset that matches exactly that file, so paths containing
 * spaces, globs or fileset operators are never misinterpreted.
 */
export function fileset(relPath: string): string {
	const posix = relPath.split(path.sep).join('/');
	return `root-file:"${posix.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * `--config` arguments defining a jj merge/diff tool on the command line, so the user's jj
 * config is untouched. JSON values are valid TOML for strings, arrays and booleans.
 */
function toolConfig(name: string, settings: Record<string, string | string[] | boolean>): string[] {
	return Object.entries(settings).map(([key, value]) => `--config=merge-tools.${name}.${key}=${JSON.stringify(value)}`);
}

/** Name of the one-off script tools defined by JjRepository.withScriptTool. */
const SCRIPT_TOOL = 'jj-vscode-tool';

/** Lets a script tool run on VS Code's Electron binary as plain Node. */
const RUN_AS_NODE = { ELECTRON_RUN_AS_NODE: '1' };

/** Quote an id for use inside a revset (ids are hex / reverse-hex, but be defensive). */
function rev(id: string): string {
	if (!/^[0-9a-z]+$/.test(id) && id !== '@' && id !== '@-') {
		throw new Error(`Invalid revision id: ${id}`);
	}
	return id;
}

export interface PushPlan {
	/** e.g. `bookmark: main [move forward from 00ffcb0e3cd7 to cbc2366b585d]` */
	changes: string[];
	/** Other informational lines jj printed (e.g. "Creating bookmark push-xyz …"). */
	notes: string[];
	/**
	 * Links the git host sent back (`remote:` lines), e.g. GitHub's "Create a pull request …
	 * by visiting: <url>" or GitLab's merge request link.
	 */
	links: string[];
}

/** Parse the stderr of `jj git push [--dry-run]`. */
export function parsePushOutput(stderr: string): PushPlan {
	const changes: string[] = [];
	const notes: string[] = [];
	const links: string[] = [];
	let inChanges = false;
	for (const line of stderr.split('\n')) {
		const link = /^remote:.*?(https?:\/\/\S+)/.exec(line)?.[1];
		if (link && !links.includes(link)) {
			links.push(link);
		}
		if (/^Changes to push to /.test(line)) {
			inChanges = true;
		} else if (inChanges && /^\s+\S/.test(line)) {
			changes.push(line.trim());
		} else if (line.trim() && !/^Dry-run requested/.test(line)) {
			inChanges = false;
			notes.push(line.trim());
		}
	}
	return { changes, notes, links };
}

/** Whether a link from a push is one for opening a pull / merge request. */
export function isPullRequestLink(url: string): boolean {
	return /\/pull\/new\/|\/merge_requests\/new|\/pull-requests\/new|\/compare\//.test(url);
}

export interface GerritConfig {
	defaultRemote?: string;
	defaultRemoteBranch?: string;
	reviewUrl?: string;
	/** `templates.commit_trailers`, which adds Change-Id trailers to local commits if set up. */
	commitTrailers?: string;
}

/** jj's documented template for adding Change-Id trailers to local commits (docs: Gerrit). */
export const GERRIT_COMMIT_TRAILERS = 'if(!trailers.contains_key("Change-Id"), format_gerrit_change_id_trailer(self))';

export interface GerritUploadOptions {
	/** Revsets; mutable ancestors are uploaded too. Undefined: jj's default (@, or @- if @ has no description). */
	revisions?: string[];
	remote?: string;
	remoteBranch?: string;
	topic?: string;
	reviewers?: string[];
	cc?: string[];
	hashtags?: string[];
	labels?: string[];
	wip?: boolean;
	ready?: boolean;
	private?: boolean;
	message?: string;
}

export function gerritUploadArgs(o: GerritUploadOptions, dryRun: boolean): string[] {
	const many = (flag: string, values: string[] | undefined) => (values ?? []).filter(v => v.trim()).flatMap(v => [flag, v.trim()]);
	return ['gerrit', 'upload',
		...(o.revisions ?? []).flatMap(r => ['-r', r]),
		...(o.remote ? ['--remote', o.remote] : []),
		...(o.remoteBranch ? ['--remote-branch', o.remoteBranch] : []),
		...(o.topic?.trim() ? ['--topic', o.topic.trim()] : []),
		...many('--reviewer', o.reviewers),
		...many('--cc', o.cc),
		...many('--hashtag', o.hashtags),
		...many('--label', o.labels),
		...(o.wip ? ['--wip'] : []),
		...(o.ready ? ['--ready'] : []),
		...(o.private ? ['--private'] : []),
		...(o.message ? ['--message', o.message] : []),
		...(dryRun ? ['--dry-run'] : []),
	];
}

export interface SyncStatus {
	/** trunk() as `name@remote`, or undefined when there is no remote trunk (trunk() = root). */
	trunk?: string;
	/** Commits on trunk that @ is not based on (capped at SYNC_COUNT_CAP + 1). */
	behind: number;
	/** Non-empty changes in @'s ancestry that are not on trunk. */
	ahead: number;
}

export const SYNC_COUNT_CAP = 999;

export interface FetchOptions {
	/** Never prompt for credentials (background fetch). */
	silent?: boolean;
	/** Abort (kills jj and git) e.g. on timeout. */
	signal?: AbortSignal;
	remote?: string;
}

/** What to push: nothing given = jj's default (tracked bookmarks between the remote and @). */
export interface PushTarget {
	bookmarks?: string[];
	/** Push these changes, creating `push-<change id>` bookmarks for them if needed. */
	changes?: string[];
}

// --- Process execution

/**
 * An "editor" that exits with an error immediately. POSIX has `false`; elsewhere use this
 * process's own runtime (Node, or VS Code's Electron with ELECTRON_RUN_AS_NODE, see execRaw).
 * As a TOML value for `--config=ui.editor=…`.
 */
const FAILING_EDITOR = process.platform === 'win32'
	? JSON.stringify([process.execPath, '-e', 'process.exit(1)'])
	: '"false"';

export interface ExecOptions {
	/** Pass `--ignore-working-copy`: don't snapshot, don't touch files on disk. For read-only queries. */
	ignoreWorkingCopy?: boolean;
	/** Return stdout as raw bytes (for file contents). */
	binary?: boolean;
	/** Extra environment variables. */
	env?: Record<string, string>;
	/** Kill the jj process when aborted (it rejects with a JjError marked `cancelled`). */
	signal?: AbortSignal;
}

export interface ExecResult<T extends string | Buffer = string> {
	stdout: T;
	stderr: string;
}

export class Jj {

	/** Global arguments that keep jj non-interactive and machine-friendly. */
	private static readonly GLOBAL_ARGS = [
		'--no-pager',
		'--color=never',
		// Never block on an editor: if a command unexpectedly needs one, fail fast instead.
		`--config=ui.editor=${FAILING_EDITOR}`,
	];

	/**
	 * Extra environment for commands that talk to git remotes (askpass); set by the extension.
	 * `silent`: never prompt (background fetches); credential requests fail immediately.
	 */
	gitEnv: (silent?: boolean) => Record<string, string> = () => ({});

	/** False once jj said its templates have no `TreeEntry.added_values` (jj 0.44). */
	hasAddedValues = true;

	constructor(readonly jjPath: string, readonly version: string, private readonly logger: Logger) { }

	/** Whether this jj is `major.minor` or newer (`version` is e.g. `0.48.0-7c41378f`). */
	atLeast(major: number, minor: number): boolean {
		const [, ma, mi] = /^(\d+)\.(\d+)/.exec(this.version) ?? [];
		return ma === undefined || Number(ma) > major || (Number(ma) === major && Number(mi) >= minor);
	}

	static async find(hint: string | null | undefined, logger: Logger): Promise<Jj> {
		const candidate = hint || 'jj';
		const { stdout } = await execRaw(candidate, ['--version'], process.cwd(), false);
		const version = String(stdout).trim().replace(/^jj\s+/, '');
		logger.info(`Using jj ${version} from ${candidate}`);
		return new Jj(candidate, version, logger);
	}

	async exec(cwd: string, args: string[], options: ExecOptions & { binary: true }): Promise<ExecResult<Buffer>>;
	async exec(cwd: string, args: string[], options?: ExecOptions): Promise<ExecResult<string>>;
	async exec(cwd: string, args: string[], options: ExecOptions = {}): Promise<ExecResult<string | Buffer>> {
		const fullArgs = [...Jj.GLOBAL_ARGS, ...(options.ignoreWorkingCopy ? ['--ignore-working-copy'] : []), ...args];
		const start = Date.now();
		try {
			const result = await execRaw(this.jjPath, fullArgs, cwd, !!options.binary, options.env, options.signal);
			this.logger.trace(`> jj ${args.join(' ')} [${Date.now() - start}ms]`);
			return result;
		} catch (err) {
			this.logger.error(`> jj ${args.join(' ')} [${Date.now() - start}ms] failed: ${(err as JjError).stderr ?? err}`);
			throw err;
		}
	}

	open(root: string): JjRepository {
		return new JjRepository(this, root);
	}
}

function execRaw(file: string, args: string[], cwd: string, binary: boolean, extraEnv: Record<string, string> = {}, signal?: AbortSignal): Promise<ExecResult<string | Buffer>> {
	return new Promise((resolve, reject) => {
		// GIT_TERMINAL_PROMPT=0: jj runs `git` for fetch/push; with no terminal attached, a terminal
		// credential prompt would hang forever. Prompts go through askpass instead (see askpass.ts).
		// JJ_EDITOR would take precedence over our --config=ui.editor, so drop the user's.
		const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv };
		delete env.JJ_EDITOR;
		if (process.platform === 'win32') {
			env.ELECTRON_RUN_AS_NODE = '1'; // for FAILING_EDITOR under VS Code's Electron
		}
		// Cancellable commands get their own process group (POSIX) so cancelling also kills the
		// programs jj started (e.g. a merge tool), which would otherwise be orphaned and keep
		// jj's pipes open.
		const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: !!signal && process.platform !== 'win32' });
		const onAbort = () => {
			if (child.pid === undefined) {
				return;
			}
			if (process.platform === 'win32') {
				spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
			} else {
				try {
					process.kill(-child.pid, 'SIGTERM');
				} catch {
					child.kill();
				}
			}
			child.stdout.destroy();
			child.stderr.destroy();
		};
		signal?.addEventListener('abort', onAbort, { once: true });
		if (signal) {
			// After a cancel, settle on exit; don't wait for pipes a grandchild might still hold.
			child.on('exit', code => {
				if (signal.aborted) {
					reject(new JjError('Cancelled', args, code, '', true));
				}
			});
		}
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on('data', (b: Buffer) => out.push(b));
		child.stderr.on('data', (b: Buffer) => err.push(b));
		child.on('error', e => reject(new JjError(`Failed to run ${file}: ${e.message}`, args, null, e.message)));
		child.on('close', code => {
			signal?.removeEventListener('abort', onAbort);
			if (signal?.aborted) {
				reject(new JjError('Cancelled', args, code, '', true));
				return;
			}
			const stdout = Buffer.concat(out);
			const stderr = Buffer.concat(err).toString('utf8');
			if (code === 0) {
				resolve({ stdout: binary ? stdout : stdout.toString('utf8'), stderr });
			} else {
				const firstLine = stderr.split('\n').find(l => l.startsWith('Error:')) ?? stderr.split('\n')[0];
				reject(new JjError(firstLine || `jj exited with code ${code}`, args, code, stderr));
			}
		});
	});
}

// --- Repository -----------------------------------------------------------------------------

/** Commits whose changed files JjRepository keeps (oldest dropped first). */
const CHANGES_CACHE_ENTRIES = 500;

/** Bounds of the file content cache. */
const CONTENT_CACHE_ENTRIES = 200;
const CONTENT_CACHE_BYTES = 64 * 1024 * 1024;

/** A full commit id (change ids use the letters k–z instead of hex digits). */
function isCommitId(id: string): boolean {
	return /^[0-9a-f]{40,}$/.test(id);
}

/** Most commits getLog fetches to connect elided parents in one query (see there). */
const ELIDED_GRAPH_CAP = 10_000;

/**
 * `heads(shown & ::starts)` within `graph` (commit id → parent ids): the shown ancestors of
 * `starts` (inclusive) that are not ancestors of another of them. `graph` must hold every
 * commit on the paths between them; ids outside it are dead ends.
 */
export function nearestShownAncestors(starts: string[], shown: ReadonlySet<string>, graph: ReadonlyMap<string, string[]>): string[] {
	const reach = (from: string[]): Set<string> => {
		const seen = new Set<string>();
		const stack = [...from];
		while (stack.length) {
			const id = stack.pop()!;
			if (!seen.has(id)) {
				seen.add(id);
				stack.push(...graph.get(id) ?? []);
			}
		}
		return seen;
	};
	const hits = [...reach(starts)].filter(id => shown.has(id));
	const belowHits = reach(hits.flatMap(id => graph.get(id) ?? []));
	return hits.filter(id => !belowHits.has(id));
}

/**
 * A jj workspace. All commands go through a single queue: running jj commands concurrently
 * against the same repo creates divergent operations, so even reads are serialized.
 */
export class JjRepository {

	private queue: Promise<unknown> = Promise.resolve();
	/** Changed files by commit id. A commit's diff never changes, so entries never go stale. */
	private changesCache = new LruCache<JjFileChange[]>(CHANGES_CACHE_ENTRIES);
	/** File contents by revision and path; never stale, as fileAt only takes fixed revisions. */
	private contentCache = new LruCache<Buffer | undefined>(CONTENT_CACHE_ENTRIES, CONTENT_CACHE_BYTES, b => b?.byteLength ?? 0);
	/**
	 * getLog's last elided parents (commit id → elidedParents), for the set of shown commits in
	 * `shown`. They depend only on that set (commit ids never change), so the same set reuses them.
	 */
	private lastElided: { shown: string; byCommit: Map<string, string[]> } | undefined;

	constructor(private readonly jj: Jj, readonly root: string) { }

	private run<T>(fn: () => Promise<T>): Promise<T> {
		const result = this.queue.then(fn, fn);
		this.queue = result.catch(() => undefined);
		return result;
	}

	private exec(args: string[], options?: ExecOptions): Promise<string> {
		return this.run(async () => (await this.jj.exec(this.root, args, options)).stdout);
	}

	// Queries. Only `getWorkingCopy` and `getWorkingCopyAndParents` snapshot; everything else
	// uses --ignore-working-copy so a refresh produces at most one snapshot operation.

	async getWorkingCopy(): Promise<JjCommit> {
		const [commit] = parseCommits(await this.exec(['log', '--no-graph', '-r', '@', '-T', COMMIT_TEMPLATE]));
		return commit;
	}

	/** @ and its parents (in @'s parent order), in one query that snapshots like getWorkingCopy. */
	async getWorkingCopyAndParents(): Promise<{ workingCopy: JjCommit; parents: JjCommit[] }> {
		const commits = parseCommits(await this.exec(['log', '--no-graph', '-r', '@ | parents(@)', '-T', COMMIT_TEMPLATE]));
		const workingCopy = commits.find(c => c.currentWorkingCopy)!;
		const byId = new Map(commits.map(c => [c.commitId, c]));
		return { workingCopy, parents: workingCopy.parents.map(p => byId.get(p)).filter((c): c is JjCommit => !!c) };
	}

	/**
	 * The files that differ between two revisions (`jj diff --from --to`), as if `to` were a
	 * change on top of `from`.
	 */
	async getChangesBetween(from: string, to: string): Promise<JjFileChange[]> {
		const out = await this.exec(['diff', '--from', rev(from), '--to', rev(to), '-T', DIFF_FILES_TEMPLATE], { ignoreWorkingCopy: true });
		return lines(out).map(l => {
			const [status, p, source, conflict] = l.split('\t').map(v => JSON.parse(v));
			return { status, path: p, source, conflict };
		});
	}

	/**
	 * `jj file annotate` of `relPath` at `revision` (a commit id): per line, the commit that last
	 * changed it. Undefined if the file isn't in `revision`. Read-only: no snapshot.
	 */
	async annotate(revision: string, relPath: string): Promise<JjAnnotation[] | undefined> {
		try {
			const out = await this.exec(['file', 'annotate', '-r', rev(revision), '-T', 'commit.commit_id() ++ "\\t" ++ original_line_number ++ "\\n"', '--', relPath], { ignoreWorkingCopy: true });
			return lines(out).map(l => {
				const [commitId, line] = l.split('\t');
				return { commitId, originalLine: Number(line) - 1 };
			});
		} catch (err) {
			if (err instanceof JjError && err.exitCode !== null) {
				return undefined;
			}
			throw err;
		}
	}

	async getWorkspaces(): Promise<JjWorkspace[]> {
		const out = await this.exec(['workspace', 'list', '-T', WORKSPACE_TEMPLATE], { ignoreWorkingCopy: true });
		return lines(out).map(l => {
			const [name, changeId, commitId, description, root] = l.split('\t').map(v => JSON.parse(v));
			return { name, changeId, commitId, description, root: root ?? undefined };
		});
	}

	/** `jj workspace add`: a new workspace at `destination` (absolute), with a new change on @'s parents. */
	async addWorkspace(destination: string, name: string): Promise<void> {
		await this.exec(['workspace', 'add', '--name', name, '--', destination]);
	}

	/** `jj workspace forget`: jj stops tracking the workspace; its files stay on disk. */
	async forgetWorkspace(name: string): Promise<void> {
		await this.exec(['workspace', 'forget', '--', name]);
	}

	async getCommits(revset: string): Promise<JjCommit[]> {
		return parseCommits(await this.exec(['log', '--no-graph', '-r', revset, '-T', COMMIT_TEMPLATE], { ignoreWorkingCopy: true }));
	}

	/** `revset` undefined = the user's `revsets.log` (what plain `jj log` shows). */
	async getLog(revset: string | undefined, limit: number): Promise<JjCommit[]> {
		const r = revset ? ['-r', revset] : [];
		const log = parseCommits(await this.exec(['log', '--no-graph', ...r, '-n', String(limit), '-T', COMMIT_TEMPLATE], { ignoreWorkingCopy: true }));
		const shown = new Set(log.map(c => c.commitId));
		const elided = log.filter(c => c.parents.some(p => !shown.has(p)));
		if (elided.length === 0) {
			return log;
		}
		const all = log.map(c => rev(c.commitId)).join('|');
		const key = [...shown].sort().join(',');
		if (this.lastElided?.shown === key) {
			for (const c of elided) {
				c.elidedParents = this.lastElided.byCommit.get(c.commitId) ?? [];
			}
			return log;
		}
		// For each, the nearest shown ancestors, minus those already reachable through a shown
		// parent: `heads(L & ::parents) ~ parents`. Every path from a parent down to a shown
		// ancestor lies in `L::parents`, so fetch that graph once and walk it here.
		const targets = [...new Set(elided.flatMap(c => c.parents))].map(rev).join('|');
		const out = await this.exec(['log', '--no-graph', '-r', `(${all})::(${targets})`, '-n', String(ELIDED_GRAPH_CAP),
			'-T', 'commit_id ++ "\\t" ++ parents.map(|p| p.commit_id()).join(",") ++ "\\n"'], { ignoreWorkingCopy: true });
		const graph = new Map(lines(out).map(l => {
			const [id, parents] = l.split('\t');
			return [id, parents ? parents.split(',') : []] as [string, string[]];
		}));
		for (const c of elided) {
			if (graph.size < ELIDED_GRAPH_CAP) {
				c.elidedParents = nearestShownAncestors(c.parents, shown, graph).filter(id => !c.parents.includes(id));
			} else {
				// A huge span between shown commits (e.g. a revset with both root() and trunk()):
				// let jj compute it per commit instead of transferring the whole history.
				const heads = await this.exec(['log', '--no-graph', '-r', `heads((${all}) & ::(${c.parents.map(rev).join('|')}))`, '-T', 'commit_id ++ "\\n"'], { ignoreWorkingCopy: true });
				c.elidedParents = lines(heads).filter(id => !c.parents.includes(id));
			}
		}
		this.lastElided = { shown: key, byCommit: new Map(elided.map(c => [c.commitId, c.elidedParents])) };
		return log;
	}

	/** Files changed in `revision` (a commit id, or for tests any single revision). */
	async getChanges(revision: string): Promise<JjFileChange[]> {
		if (isCommitId(revision)) {
			return (await this.getChangesOf([revision])).get(revision)!;
		}
		const byCommit = parseFileChanges(await this.exec(['log', '--no-graph', '-r', rev(revision), '-T', FILES_TEMPLATE], { ignoreWorkingCopy: true }));
		return [...byCommit.values()][0] ?? [];
	}

	/** Files changed in each of `commitIds`, from the cache or one query for the rest. */
	async getChangesOf(commitIds: string[]): Promise<Map<string, JjFileChange[]>> {
		const query = (ids: string[]) =>
			this.exec(['log', '--no-graph', '-r', ids.map(rev).join('|'), '-T', FILES_TEMPLATE], { ignoreWorkingCopy: true }).then(parseFileChanges);
		const missing = [...new Set(commitIds.filter(id => !this.changesCache.has(id)))];
		const batch = missing.length > 0 ? query(missing) : undefined;
		const entries = await Promise.all(commitIds.map(async id =>
			[id, await this.changesCache.get(id, async () => (await (batch ?? query([id]))).get(id) ?? [])] as const));
		return new Map(entries);
	}

	/**
	 * Every conflicted file in `commitId`'s tree, including conflicts it inherits from its parents
	 * without touching the file (a conflicted merge, or a new change on a conflicted one), which
	 * its diff doesn't list.
	 */
	async getConflicts(commitId: string): Promise<JjConflict[]> {
		if (this.jj.hasAddedValues) {
			try {
				const out = await this.exec(['log', '--no-graph', '-r', rev(commitId), '-T', CONFLICTS_TEMPLATE], { ignoreWorkingCopy: true });
				return lines(out).map(l => {
					const [p, sides] = l.split('\t').map(v => JSON.parse(v));
					return { path: p, sides };
				});
			} catch (err) {
				if (!(err instanceof JjError && /added_values/.test(err.stderr))) {
					throw err;
				}
				this.jj.hasAddedValues = false;
			}
		}
		try {
			return parseResolveList(await this.exec(['resolve', '--list', '-r', rev(commitId)], { ignoreWorkingCopy: true }));
		} catch (err) {
			if (err instanceof JjError && /no conflicts/i.test(err.stderr)) {
				return [];
			}
			throw err;
		}
	}

	/**
	 * A file at a commit id or parents tree (see Revisions), or undefined where it does not
	 * exist. Cached: those revisions always have the same content.
	 */
	fileAt(revision: string, relPath: string): Promise<Buffer | undefined> {
		return this.contentCache.get(`${revision}\0${relPath}`, () => isParentsTree(revision)
			? this.parentTreeFile(revision.slice(PARENTS_PREFIX.length), relPath)
			: this.show(revision, relPath));
	}

	/**
	 * A file as it is in the auto-merged tree of `revision`'s parents: the base `jj diff` uses,
	 * and the only meaningful base when `revision` is a merge. jj materializes that tree for a
	 * diff tool as `$left`, so a tiny tool (like squashFileContent's) copies the file out.
	 * Files that `revision` does not change are not in `$left`; their base is the file itself.
	 */
	async parentTreeFile(revision: string, relPath: string): Promise<Buffer | undefined> {
		return this.withScriptTool([
			'const [left, right, rel, out] = process.argv.slice(2);',
			'const src = path.join(left, rel);',
			'if (fs.existsSync(src)) fs.copyFileSync(src, out);',
			// Only changed files are materialized: absent left but present right = added.
			'else if (fs.existsSync(path.join(right, rel))) fs.writeFileSync(out + ".added", "");',
		], async (dir, tool) => {
			const out = path.join(dir, 'out');
			await this.exec([...tool('diff-args', ['$left', '$right', relPath, out]),
				'diff', '-r', rev(revision), '--tool', SCRIPT_TOOL, '--', fileset(relPath)], { ignoreWorkingCopy: true, env: RUN_AS_NODE });
			if (fs.existsSync(out)) {
				return fs.readFileSync(out); // changed in `revision`: $left has the merged base
			}
			// Added in `revision`: no base. Unchanged: the base is the file itself.
			return fs.existsSync(`${out}.added`) ? undefined : this.show(revision, relPath);
		});
	}

	/**
	 * Run `fn` with a temp dir holding a small Node tool script (the given lines, with `fs` and
	 * `path` in scope). `tool(argsKey, args)` returns the `--config` defining it as SCRIPT_TOOL,
	 * run on this process's own runtime (Node, or VS Code's Electron with RUN_AS_NODE).
	 */
	private async withScriptTool<T>(script: string[], fn: (dir: string, tool: (argsKey: 'diff-args' | 'edit-args', args: string[]) => string[]) => Promise<T>): Promise<T> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-vscode-tool-'));
		try {
			const scriptPath = path.join(dir, 'tool.js');
			fs.writeFileSync(scriptPath, ['const fs = require("fs"), path = require("path");', ...script].join('\n'));
			return await fn(dir, (argsKey, args) => toolConfig(SCRIPT_TOOL, { program: process.execPath, [argsKey]: [scriptPath, ...args] }));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	/** Contents of a file at a revision, or undefined if it does not exist there. */
	async show(revision: string, relPath: string): Promise<Buffer | undefined> {
		return this.run(async () => {
			try {
				const { stdout } = await this.jj.exec(this.root, ['file', 'show', '-r', rev(revision), '--', fileset(relPath)], { ignoreWorkingCopy: true, binary: true });
				return stdout;
			} catch (err) {
				if (err instanceof JjError && err.exitCode !== null) {
					return undefined;
				}
				throw err;
			}
		});
	}

	async getOperations(limit: number): Promise<JjOperation[]> {
		return parseOperations(await this.exec(['op', 'log', '--no-graph', '-n', String(limit), '-T', OPERATION_TEMPLATE], { ignoreWorkingCopy: true }));
	}

	async showOperation(id: string): Promise<string> {
		return this.exec(['op', 'show', '--git', rev(id)], { ignoreWorkingCopy: true });
	}

	// Mutations. These snapshot first (jj's default), so pending edits are never lost.

	/**
	 * `jj workspace update-stale`: check out @ again after another workspace rewrote it. Edits not
	 * yet snapshotted are kept in a divergent copy of the change.
	 */
	async updateStale(): Promise<void> {
		await this.exec(['workspace', 'update-stale']);
	}

	async snapshot(): Promise<void> {
		await this.exec(['util', 'snapshot']);
	}

	async describe(revision: string, message: string): Promise<void> {
		await this.exec(['describe', '-r', rev(revision), '-m', message]);
	}

	async commit(message: string): Promise<void> {
		await this.exec(['commit', '-m', message]);
	}

	async new(parents: string[] = []): Promise<void> {
		await this.exec(['new', ...parents.map(rev)]);
	}

	async edit(revision: string): Promise<void> {
		await this.exec(['edit', rev(revision)]);
	}

	async abandon(revisions: string[]): Promise<void> {
		await this.exec(['abandon', ...revisions.map(rev)]);
	}

	async rebase(mode: RebaseMode, sources: string[], placement: RebasePlacement, targets: string[]): Promise<void> {
		await this.exec(rebaseArgs(mode, sources, placement, targets));
	}

	/** Discard changes to `paths` in `revision` (restores them from its parents). */
	async restore(revision: string, paths: string[]): Promise<void> {
		await this.exec(['restore', '--changes-in', rev(revision), '--', ...paths.map(fileset)]);
	}

	/**
	 * Move changes to `paths` from `from` into `into`. `--keep-emptied` and
	 * `--use-destination-message` keep this non-interactive: no description editor, and the
	 * source change is never abandoned behind the user's back.
	 */
	async squash(from: string, into: string, paths: string[] | undefined): Promise<void> {
		await this.exec(['squash', '--from', rev(from), '--into', rev(into), '--keep-emptied', '--use-destination-message', ...(paths ? ['--', ...paths.map(fileset)] : [])]);
	}

	/**
	 * Squash all of `from` into `into` (abandoning `from`). `message` undefined keeps the
	 * destination's description; otherwise it becomes the combined description. Never opens an editor.
	 */
	async squashChange(from: string, into: string, message: string | undefined): Promise<void> {
		await this.exec(['squash', '--from', rev(from), '--into', rev(into), ...(message === undefined ? ['--use-destination-message'] : ['-m', message])]);
	}

	/** Local and remote bookmarks (without the internal `@git` ones). */
	async getBookmarks(): Promise<JjBookmark[]> {
		const out = await this.exec(['bookmark', 'list', '--all-remotes', '-T', BOOKMARK_TEMPLATE], { ignoreWorkingCopy: true });
		return lines(out).map(l => {
			const [name, remote, present, conflict, tracked, synced, localAhead, localBehind, targets] = l.split('\t').map(v => JSON.parse(v));
			return { name, remote: remote ?? undefined, present, conflict, tracked, synced, localAhead, localBehind, targets };
		}).filter(b => b.remote !== 'git');
	}

	/**
	 * The local bookmarks `jj bookmark advance --to <to>` would move: those on the nearest
	 * bookmarked ancestors of `to` (not on `to` itself), if those are mutable. A bookmark like
	 * `main` on trunk is immutable, so working on top of it never moves it.
	 */
	async bookmarksToAdvance(to: string): Promise<string[]> {
		const out = await this.exec(['log', '--no-graph', '-r', `(heads(::${rev(to)} & bookmarks()) & mutable()) ~ ${rev(to)}`,
			'-T', 'self.local_bookmarks().map(|b| json(b.name()) ++ "\\n").join("")'], { ignoreWorkingCopy: true });
		return lines(out).map(l => JSON.parse(l));
	}

	/** Move bookmarks forward to `to` (never backwards: jj refuses). */
	async moveBookmarks(names: string[], to: string): Promise<void> {
		await this.exec(['bookmark', 'move', '--to', rev(to), '--', ...names.map(exactPattern)]);
	}

	async renameBookmark(from: string, to: string): Promise<void> {
		await this.exec(['bookmark', 'rename', '--', from, to]);
	}

	/** `jj bookmark track name@remote`: a local bookmark follows the remote one (created if needed). */
	async trackBookmark(name: string, remote: string): Promise<void> {
		await this.exec(['bookmark', 'track', '--', remoteBookmarkSymbol(name, remote)]);
	}

	async untrackBookmark(name: string, remote: string): Promise<void> {
		await this.exec(['bookmark', 'untrack', '--', remoteBookmarkSymbol(name, remote)]);
	}

	async listBookmarks(): Promise<string[]> {
		const out = await this.exec(['bookmark', 'list', '-T', 'if(!remote, json(name) ++ "\\n")'], { ignoreWorkingCopy: true });
		return lines(out).map(l => JSON.parse(l));
	}

	/**
	 * Point bookmark `name` at `revision`. A move backwards or sideways (to a revision that does
	 * not descend from where the bookmark is) throws BookmarkBackwardsError unless
	 * `allowBackwards`. Checked here: jj 0.48 and later make such moves without asking, and
	 * deprecate the `--allow-backwards` that older jj needs for them.
	 */
	async setBookmark(name: string, revision: string, allowBackwards = false): Promise<void> {
		if (!allowBackwards) {
			const notBehind = await this.exec(['log', '--no-graph', '-r', `bookmarks(${exactPattern(name)}) ~ ::${rev(revision)}`,
				'-T', '"x\\n"'], { ignoreWorkingCopy: true });
			if (notBehind.trim()) {
				throw new BookmarkBackwardsError(`Moving bookmark ${name} backwards or sideways`);
			}
		}
		const flag = allowBackwards && !this.jj.atLeast(0, 48) ? ['--allow-backwards'] : [];
		await this.exec(['bookmark', 'set', ...flag, '-r', rev(revision), '--', name]);
	}

	async deleteBookmarks(names: string[]): Promise<void> {
		await this.exec(['bookmark', 'delete', '--', ...names.map(exactPattern)]);
	}

	/** Commands that talk to git remotes: run with the askpass environment; jj reports on stderr. */
	private execRemote(args: string[], options: { silent?: boolean; signal?: AbortSignal } = {}): Promise<string> {
		return this.run(async () => (await this.jj.exec(this.root, args, { env: this.jj.gitEnv(options.silent), signal: options.signal })).stderr);
	}

	/** Returns jj's summary of what was fetched (stderr). */
	async gitFetch(options: FetchOptions = {}): Promise<string> {
		return this.execRemote(['git', 'fetch', ...(options.remote ? ['--remote', options.remote] : [])], options);
	}

	/** How @'s ancestry relates to trunk(): for the status bar. Read-only, no snapshot. */
	async syncStatus(): Promise<SyncStatus> {
		const BEHIND = '::trunk() ~ ::@', AHEAD = '(::@ ~ ::trunk()) ~ empty()';
		// Usually one query: trunk itself (its name), then one line per commit behind (b) or ahead (a).
		const limit = 2 * (SYNC_COUNT_CAP + 1) + 1;
		const out = lines(await this.exec(['log', '--no-graph', '-r', `trunk() | (${BEHIND}) | (${AHEAD})`, '-n', String(limit), '-T',
			'if(self.contained_in("trunk()"), '
			+ tabbed(['"t" ++ json(root)', 'json(self.contained_in("::@"))', REMOTE_BOOKMARKS, 'json(self.local_bookmarks().map(|b| b.name()))'])
			+ ', if(self.contained_in("::trunk()"), "b", "a")) ++ "\\n"'], { ignoreWorkingCopy: true }));
		const trunkLine = out.find(l => l.startsWith('t'));
		if (!trunkLine) {
			return { behind: 0, ahead: 0 };
		}
		const [isRoot, based, remote, local] = trunkLine.slice(1).split('\t').map(v => JSON.parse(v)) as [boolean, boolean, string[], string[]];
		if (isRoot) {
			return { behind: 0, ahead: 0 }; // trunk() is the root: no remote trunk to sync against
		}
		// Trunk itself is behind too when @ is not based on it.
		let behind = out.filter(l => l === 'b').length + (based ? 0 : 1);
		let ahead = out.filter(l => l === 'a').length;
		if (out.length >= limit) {
			// Truncated: count each side up to its own cap.
			const count = async (revset: string) => lines(await this.exec(
				['log', '--no-graph', '-r', revset, '-n', String(SYNC_COUNT_CAP + 1), '-T', '"x\\n"'], { ignoreWorkingCopy: true })).length;
			behind = await count(BEHIND);
			ahead = await count(AHEAD);
		}
		return { trunk: remote[0] ?? local[0], behind, ahead };
	}

	async gitPush(target: PushTarget, dryRun: boolean): Promise<PushPlan> {
		const args = ['git', 'push',
			...(target.bookmarks ?? []).flatMap(b => ['-b', exactPattern(b)]),
			...(target.changes ?? []).flatMap(c => ['-c', rev(c)]),
			...(dryRun ? ['--dry-run'] : [])];
		return parsePushOutput(await this.execRemote(args));
	}

	/**
	 * Resolve conflicted files in @ with an external 3-way merge program, defined on the command
	 * line so the user's jj config is untouched. The program gets `left right base output`.
	 * jj pre-fills `output` with git-style conflict markers; if the program leaves it unchanged
	 * (merge abandoned), jj keeps the conflict and this returns false.
	 */
	async resolveWith(program: string, programArgs: string[], paths: string[], signal?: AbortSignal): Promise<boolean> {
		const config = toolConfig('jj-vscode-merge', {
			program,
			'merge-args': [...programArgs, '$left', '$right', '$base', '$output'],
			'merge-tool-edits-conflict-markers': true,
			'conflict-marker-style': 'git',
		});
		try {
			await this.exec([...config, 'resolve', '--tool', 'jj-vscode-merge', '--', ...paths.map(fileset)], { signal });
			return true;
		} catch (err) {
			// Cancelled: jj writes nothing until the merge program exits, so killing it is safe.
			if (err instanceof JjError && (err.cancelled || /unchanged or empty after the editor quit/.test(err.stderr))) {
				return false;
			}
			throw err;
		}
	}

	/**
	 * Resolve a 2-sided conflict in @ by keeping one side as it is (jj's built-in `:ours` /
	 * `:theirs`). Works for binary files and when one side deletes the file.
	 */
	async keepConflictSide(relPath: string, side: 0 | 1): Promise<void> {
		await this.exec(['resolve', '--tool', side === 0 ? ':ours' : ':theirs', '--', fileset(relPath)]);
	}

	/**
	 * Make `relPath` in `into` have exactly `content`, taking the difference from `from`
	 * (normally @ → @-), via `jj squash -i` with a diff-editor tool defined on the command line.
	 * @'s tree and the files on disk are not changed: the moved lines simply stop being part of
	 * @'s diff.
	 */
	async squashFileContent(from: string, into: string, relPath: string, content: string | Uint8Array): Promise<void> {
		await this.withFileContentTool(relPath, content, ['squash', '--interactive', '--keep-emptied', '--use-destination-message',
			'--from', rev(from), '--into', rev(into)]);
	}

	/**
	 * `jj split`: the whole files `paths` move into a new change with `message`, inserted before
	 * `revision` (as its parent); everything else stays in `revision`.
	 */
	async splitFiles(revision: string, paths: string[], message: string): Promise<void> {
		await this.exec(['split', '-r', rev(revision), '-m', message, '--', ...paths.map(fileset)]);
	}

	/**
	 * `jj split` of part of one file: the new change (before `revision`, described `message`)
	 * gets `relPath` as `content`, normally the base version plus the selected lines; the rest of
	 * the file and every other file stay in `revision`. Files on disk are not changed.
	 */
	async splitFileContent(revision: string, relPath: string, content: string | Uint8Array, message: string): Promise<void> {
		await this.withFileContentTool(relPath, content, ['split', '--interactive', '-r', rev(revision), '-m', message]);
	}

	/**
	 * Run an interactive jj command (`args`, limited to `relPath`) with a diff-editor tool that
	 * sets `relPath` in the selection ($right) to `content`. The tool is a tiny Node script run
	 * with this process's own runtime (VS Code's Electron in the extension host, hence
	 * ELECTRON_RUN_AS_NODE).
	 */
	private async withFileContentTool(relPath: string, content: string | Uint8Array, args: string[]): Promise<void> {
		await this.withScriptTool([
			'const [right, content, rel] = process.argv.slice(2);',
			'const target = path.join(right, rel);',
			'fs.mkdirSync(path.dirname(target), { recursive: true });',
			'fs.copyFileSync(content, target);',
		], async (dir, tool) => {
			const contentFile = path.join(dir, 'content');
			fs.writeFileSync(contentFile, content);
			await this.exec([...tool('edit-args', ['$right', contentFile, relPath]),
				...args, '--tool', SCRIPT_TOOL, '--', fileset(relPath)], { env: RUN_AS_NODE });
		});
	}

	// --- Gerrit ---------------------------------------------------------------------------------

	async getGerritConfig(): Promise<GerritConfig> {
		const out = await this.exec(['config', 'list', '-T', record(['name', 'json(value)'])], { ignoreWorkingCopy: true });
		const values = new Map(lines(out).map(l => {
			const tab = l.indexOf('\t');
			return [l.slice(0, tab), JSON.parse(l.slice(tab + 1))] as [string, unknown];
		}));
		const str = (k: string) => {
			const v = values.get(k);
			return typeof v === 'string' && v.trim() ? v.trim() : undefined;
		};
		return {
			defaultRemote: str('gerrit.default-remote'),
			defaultRemoteBranch: str('gerrit.default-remote-branch'),
			reviewUrl: str('gerrit.review-url')?.replace(/\/+$/, ''),
			commitTrailers: str('templates.commit_trailers'),
		};
	}

	/** The user and repository config files (either may not exist yet). */
	async configPaths(): Promise<string[]> {
		const paths: string[] = [];
		for (const level of ['--user', '--repo']) {
			try {
				paths.push((await this.exec(['config', 'path', level], { ignoreWorkingCopy: true })).trim());
			} catch {
				// e.g. no user config location on this system
			}
		}
		return paths.filter(Boolean);
	}

	async setRepoConfig(name: string, value: string): Promise<void> {
		await this.exec(['config', 'set', '--repo', name, value], { ignoreWorkingCopy: true });
	}

	async gitRemotes(): Promise<{ name: string; url: string }[]> {
		const out = await this.exec(['git', 'remote', 'list'], { ignoreWorkingCopy: true });
		return lines(out).map(l => {
			const [name, ...url] = l.split(' ');
			return { name, url: url.join(' ') };
		});
	}

	/** Returns jj's report (stderr): "Would push …" / "Pushing …" lines and notes. */
	async gerritUpload(options: GerritUploadOptions, dryRun: boolean): Promise<string> {
		return this.execRemote(gerritUploadArgs(options, dryRun));
	}

	/**
	 * Local (mutable) changes whose Change-Id is already on trunk: i.e. they were submitted in
	 * Gerrit and fetched back, typically as a different commit (Gerrit adds the trailer or
	 * rebases), which leaves the local copy behind or divergent.
	 */
	async landedChanges(searchDepth = 2000): Promise<JjCommit[]> {
		const local = await this.getCommits('mutable() & ~empty()');
		if (local.length === 0) {
			return [];
		}
		const out = await this.exec(['log', '--no-graph', '-r', `ancestors(trunk(), ${searchDepth}) & ~mutable()`,
			'-T', record([CHANGE_ID_TRAILERS])], { ignoreWorkingCopy: true });
		const onTrunk = new Set(lines(out).map(l => changeIdFromTrailers(JSON.parse(l))).filter((x): x is string => !!x));
		return local.filter(c => onTrunk.has(c.gerritChangeId));
	}

	/**
	 * jj's recommended cleanup after changes land: move their branches onto trunk; the local
	 * copies become empty (their content is in trunk) and `--skip-emptied` abandons them.
	 */
	async rebaseOntoTrunkSkippingEmptied(branches: string[]): Promise<void> {
		await this.exec(['rebase', ...branches.flatMap(b => ['-b', rev(b)]), '-o', 'trunk()', '--skip-emptied']);
	}

	async revertOperation(id: string): Promise<void> {
		await this.exec(['op', 'revert', rev(id)]);
	}

	/**
	 * `repoOnly`: restore the repo and local bookmarks but keep remote-tracking bookmarks, so
	 * undo never throws away what a later fetch brought in (`--what repo`).
	 */
	async restoreOperation(id: string, options: { repoOnly?: boolean; tag?: OperationTag } = {}): Promise<void> {
		await this.exec([...tagArgs(options.tag), 'op', 'restore', ...(options.repoOnly ? ['--what', 'repo'] : []), rev(id)]);
	}

	/** Make @'s tree identical to `commitId`'s tree (keeps @'s description and parents). */
	async restoreTreeFrom(commitId: string, tag?: OperationTag): Promise<void> {
		await this.exec([...tagArgs(tag), 'restore', '--from', rev(commitId), '--into', '@']);
	}

	/** The commit id of @ as of an operation (`undefined` = now, without snapshotting). */
	async workingCopyCommitAt(operationId: string | undefined): Promise<string> {
		const at = operationId ? ['--at-op', rev(operationId)] : [];
		return (await this.exec([...at, 'log', '--no-graph', '-r', '@', '-T', 'commit_id'], { ignoreWorkingCopy: true })).trim();
	}

	async sameTree(a: string, b: string): Promise<boolean> {
		if (a === b) {
			return true;
		}
		const diff = await this.exec(['diff', '--summary', '--from', rev(a), '--to', rev(b)], { ignoreWorkingCopy: true });
		return diff.trim() === '';
	}
}
