/*---------------------------------------------------------------------------------------------
 *  Periodic background fetch (`jj.autofetch`), modelled on microsoft/vscode
 *  extensions/git/src/autofetch.ts: runs only while the window is focused, never prompts for
 *  credentials, never hangs the repository's command queue (timeout), and pauses itself after
 *  a failure until a manual fetch succeeds.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, Event, EventEmitter, LogOutputChannel, Uri, window, workspace } from 'vscode';
import type { Repository } from './repository';
import { eventToPromise, filterEvent } from './util';

const TIMEOUT_MS = 120_000;

export class AutoFetcher implements Disposable {

	private timer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;
	private disposables: Disposable[] = [];

	private _onDidChange = new EventEmitter<void>();
	/** Fires when `pausedReason` changes. */
	readonly onDidChange: Event<void> = this._onDidChange.event;

	/** Set when the last background fetch failed; cleared by a successful fetch. */
	pausedReason: string | undefined;

	constructor(private readonly repository: Repository, private readonly logger: LogOutputChannel) {
		this.disposables.push(workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('jj.autofetch') || e.affectsConfiguration('jj.autofetchPeriod')) {
				this.schedule(5_000);
			}
		}));
		this.schedule(10_000); // first fetch shortly after opening, like the git extension
	}

	get enabled(): boolean {
		return workspace.getConfiguration('jj', Uri.file(this.repository.root)).get<boolean>('autofetch', false);
	}

	private get periodMs(): number {
		const seconds = workspace.getConfiguration('jj', Uri.file(this.repository.root)).get<number>('autofetchPeriod', 180);
		return Math.max(seconds, 30) * 1000;
	}

	private schedule(delayMs: number): void {
		clearTimeout(this.timer);
		if (this.disposed || !this.enabled) {
			return;
		}
		this.timer = setTimeout(() => void this.tick(), delayMs);
	}

	private async tick(): Promise<void> {
		if (!this.enabled || this.disposed) {
			return;
		}
		if (!window.state.focused) {
			await eventToPromise(filterEvent(window.onDidChangeWindowState, s => s.focused));
		}
		if (!this.pausedReason) {
			await this.runOnce();
		}
		this.schedule(this.periodMs);
	}

	/** One silent fetch with a timeout. Returns whether it succeeded. */
	async runOnce(): Promise<boolean> {
		const abort = new AbortController();
		const timeout = setTimeout(() => abort.abort(), TIMEOUT_MS);
		try {
			await this.repository.fetch({ silent: true, signal: abort.signal });
			return true;
		} catch (err) {
			const reason = abort.signal.aborted ? `timed out after ${TIMEOUT_MS / 1000}s` : String((err as Error).message ?? err);
			this.logger.warn(`Auto-fetch failed for ${this.repository.root}: ${reason}`);
			// Most failures (credentials, network, no remote) won't fix themselves; stop trying
			// until a manual fetch works.
			this.pausedReason = reason;
			this._onDidChange.fire();
			return false;
		} finally {
			clearTimeout(timeout);
		}
	}

	/** A manual fetch succeeded: resume. */
	resume(): void {
		if (this.pausedReason) {
			this.pausedReason = undefined;
			this._onDidChange.fire();
		}
	}

	dispose(): void {
		this.disposed = true;
		clearTimeout(this.timer);
		this.disposables.forEach(d => d.dispose());
		this._onDidChange.dispose();
	}
}
