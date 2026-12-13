/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See THIRD_PARTY_LICENSE-vscode.txt in the project root.
 *
 *  Adapted from microsoft/vscode extensions/git/src/fileSystemProvider.ts: a read-only file
 *  system serving file contents at a jj revision (`jj file show`) for diff editors and quick
 *  diff. Submodule, index and empty-tree handling are gone; symbolic revisions are resolved
 *  through the repository's cached state, and contents are cached by the resolved commit.
 *--------------------------------------------------------------------------------------------*/

import { workspace, Uri, Disposable, Event, EventEmitter, window, FileSystemProvider, FileChangeEvent, FileStat, FileType, FileChangeType, FileSystemError } from 'vscode';
import { debounce, throttle } from './decorators';
import { fromJjUri, JJ_SCHEME, PARENTS_PREFIX } from './uri';
import { Model } from './model';
import { filterEvent, eventToPromise, isDescendant, pathEquals, EmptyDisposable, relativePath } from './util';

interface CacheRow {
	uri: Uri;
	timestamp: number;
}

const THREE_MINUTES = 1000 * 60 * 3;
const FIVE_MINUTES = 1000 * 60 * 5;

/** Bounds of the content cache (least recently used entries go first). */
const CONTENT_CACHE_ENTRIES = 200;
const CONTENT_CACHE_BYTES = 64 * 1024 * 1024;

interface ContentEntry {
	content: Promise<Uint8Array>;
	/** Known once loaded. */
	size: number;
}

/** Revisions like `@-`: what they point to changes with every operation. */
function isSymbolic(rev: string): boolean {
	return rev.startsWith('@');
}

export class JjFileSystemProvider implements FileSystemProvider {

	private _onDidChangeFile = new EventEmitter<FileChangeEvent[]>();
	readonly onDidChangeFile: Event<FileChangeEvent[]> = this._onDidChangeFile.event;

	/** Hold change events until the window is focused, like the Git extension. Tests turn it off. */
	waitForWindowFocus = true;
	private changedRepositoryRoots = new Set<string>();
	private cache = new Map<string, CacheRow>();
	/**
	 * File contents by repository, resolved revision and path. A commit id (or `parents:<id>`)
	 * always has the same tree, so entries never go stale. Lets stat and readFile share one
	 * `jj file show`, and makes re-reads after an operation free when `@-` did not move.
	 */
	private contents = new Map<string, ContentEntry>();
	private contentBytes = 0;
	private mtime = new Date().getTime();
	private disposables: Disposable[] = [];

	constructor(private readonly model: Model) {
		const cleanupHandle = setInterval(() => this.cleanup(), FIVE_MINUTES);

		this.disposables.push(
			model.onDidChangeRepository(repository => {
				this.changedRepositoryRoots.add(repository.root);
				this.eventuallyFireChangeEvents();
			}),
			workspace.registerFileSystemProvider(JJ_SCHEME, this, { isReadonly: true, isCaseSensitive: true }),
			new Disposable(() => clearInterval(cleanupHandle)),
		);
	}

	@debounce(1100)
	private eventuallyFireChangeEvents(): void {
		this.fireChangeEvents();
	}

	@throttle
	private async fireChangeEvents(): Promise<void> {
		if (this.waitForWindowFocus && !window.state.focused) {
			const onDidFocusWindow = filterEvent(window.onDidChangeWindowState, e => e.focused);
			await eventToPromise(onDidFocusWindow);
		}

		const events: FileChangeEvent[] = [];

		for (const { uri } of this.cache.values()) {
			// A jj: URI of a specific commit shows the same content forever.
			if (!isSymbolic(fromJjUri(uri).rev)) {
				continue;
			}
			const fsPath = uri.fsPath;

			for (const root of this.changedRepositoryRoots) {
				if (isDescendant(root, fsPath)) {
					events.push({ type: FileChangeType.Changed, uri });
					break;
				}
			}
		}

		if (events.length > 0) {
			this.mtime = new Date().getTime();
			this._onDidChangeFile.fire(events);
		}

		this.changedRepositoryRoots.clear();
	}

	private cleanup(): void {
		const now = new Date().getTime();
		const cache = new Map<string, CacheRow>();

		for (const row of this.cache.values()) {
			const { path } = fromJjUri(row.uri);
			const isOpen = workspace.textDocuments
				.filter(d => d.uri.scheme === 'file')
				.some(d => pathEquals(d.uri.fsPath, path));

			if (isOpen || now - row.timestamp < THREE_MINUTES) {
				cache.set(row.uri.toString(), row);
			}
		}

		this.cache = cache;
	}

	watch(): Disposable {
		return EmptyDisposable;
	}

	async stat(uri: Uri): Promise<FileStat> {
		const content = await this.readFile(uri);
		return { type: FileType.File, size: content.byteLength, mtime: this.mtime, ctime: 0 };
	}

	readDirectory(): Thenable<[string, FileType][]> {
		throw new Error('Method not implemented.');
	}

	createDirectory(): void {
		throw new Error('Method not implemented.');
	}

	async readFile(uri: Uri): Promise<Uint8Array> {
		await this.model.isInitialized;

		const { path, rev } = fromJjUri(uri);
		const repository = this.model.getRepository(Uri.file(path));

		if (!repository) {
			throw FileSystemError.FileNotFound();
		}

		this.cache.set(uri.toString(), { uri, timestamp: new Date().getTime() });

		const resolved = repository.resolveRevision(rev);
		if (!resolved) {
			throw FileSystemError.FileNotFound();
		}
		const relPath = relativePath(repository.root, path);
		return this.content(`${repository.root}\0${resolved}\0${relPath}`, async () => {
			const content = resolved.startsWith(PARENTS_PREFIX)
				? await repository.jj.parentTreeFile(resolved.slice(PARENTS_PREFIX.length), relPath)
				: await repository.jj.show(resolved, relPath);
			// A file that does not exist at the revision (added later) diffs against empty content.
			return content ?? new Uint8Array(0);
		});
	}

	private content(key: string, load: () => Promise<Uint8Array>): Promise<Uint8Array> {
		const cached = this.contents.get(key);
		if (cached) {
			// Most recently used last.
			this.contents.delete(key);
			this.contents.set(key, cached);
			return cached.content;
		}
		const entry: ContentEntry = { content: load(), size: 0 };
		this.contents.set(key, entry);
		entry.content.then(content => {
			if (this.contents.get(key) === entry) {
				entry.size = content.byteLength;
				this.contentBytes += entry.size;
				this.evictContents();
			}
		}, () => {
			// Not cached: a later read tries again.
			if (this.contents.get(key) === entry) {
				this.contents.delete(key);
			}
		});
		return entry.content;
	}

	private evictContents(): void {
		for (const [key, entry] of this.contents) {
			if (this.contents.size <= CONTENT_CACHE_ENTRIES && this.contentBytes <= CONTENT_CACHE_BYTES) {
				break;
			}
			this.contents.delete(key);
			this.contentBytes -= entry.size;
		}
	}

	writeFile(): void {
		throw new Error('Method not implemented.');
	}

	delete(): void {
		throw new Error('Method not implemented.');
	}

	rename(): void {
		throw new Error('Method not implemented.');
	}

	dispose(): void {
		this.disposables.forEach(d => d.dispose());
	}
}
