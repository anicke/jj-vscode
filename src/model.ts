/*---------------------------------------------------------------------------------------------
 *  Repository discovery and lifecycle.
 *
 *  Follows the shape of microsoft/vscode extensions/git/src/model.ts (open repositories per
 *  workspace folder, `getRepository(uri)` by longest root, open/close events), much reduced.
 *  A jj workspace is found by walking up from each workspace folder looking for `.jj/`, by
 *  scanning the folder's subfolders (`jj.repositoryScanMaxDepth`), and by walking up from
 *  each file opened inside a workspace folder. jj skips folders holding their own `.jj` or
 *  `.git`, so a nested repository's files never show up in the outer one.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { commands, ConfigurationTarget, Disposable, Event, EventEmitter, LogOutputChannel, QuickPickItem, TextEditor, Uri, window, workspace, WorkspaceFolder, l10n } from 'vscode';
import { findJjRoot, findNestedJjRoots } from './discovery';
import { Jj } from './jj';
import { Repository } from './repository';
import { ScmView } from './scmView';
import { dispose, isDescendant, pathEquals } from './util';

export class Model implements Disposable {

	private _onDidOpenRepository = new EventEmitter<Repository>();
	readonly onDidOpenRepository: Event<Repository> = this._onDidOpenRepository.event;

	private _onDidCloseRepository = new EventEmitter<Repository>();
	readonly onDidCloseRepository: Event<Repository> = this._onDidCloseRepository.event;

	private _onDidChangeRepository = new EventEmitter<Repository>();
	/** A repository re-read its state (a new operation, or a forced refresh). */
	readonly onDidChangeRepository: Event<Repository> = this._onDidChangeRepository.event;

	private openRepositories: { repository: Repository; scmView: ScmView; disposable: Disposable }[] = [];
	get repositories(): Repository[] { return this.openRepositories.map(r => r.repository); }

	readonly isInitialized: Promise<void>;
	private disposables: Disposable[] = [];

	constructor(readonly jj: Jj, private readonly logger: LogOutputChannel) {
		this.disposables.push(workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
			for (const folder of removed) {
				this.closeRepositoriesOutside(folder);
			}
			void Promise.all(added.map(f => this.scanFolder(f)));
		}));
		this.disposables.push(workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('jj.repositoryScanMaxDepth') || e.affectsConfiguration('jj.repositoryScanIgnoredFolders')) {
				void this.scanWorkspaceFolders();
			}
		}));
		this.disposables.push(window.onDidChangeVisibleTextEditors(editors => this.openRepositoriesOf(editors)));
		this.isInitialized = this.scanWorkspaceFolders().then(() => this.openRepositoriesOf(window.visibleTextEditors));
	}

	private async scanWorkspaceFolders(): Promise<void> {
		await Promise.all((workspace.workspaceFolders ?? []).map(f => this.scanFolder(f)));
	}

	/** The repository holding the folder (or one above it), and those in its subfolders. */
	private async scanFolder(folder: WorkspaceFolder): Promise<void> {
		const root = findJjRoot(folder.uri.fsPath);
		const config = workspace.getConfiguration('jj', folder.uri);
		const nested = await findNestedJjRoots(folder.uri.fsPath,
			config.get<number>('repositoryScanMaxDepth', 1),
			config.get<string[]>('repositoryScanIgnoredFolders', ['node_modules']));
		for (const r of [...(root ? [root] : []), ...nested]) {
			await this.openRepository(r);
		}
	}

	/**
	 * Open the repository of each file shown in an editor, if it is inside a workspace folder
	 * and not open yet: finds repositories deeper than the scan goes (like VS Code's Git).
	 */
	private async openRepositoriesOf(editors: readonly TextEditor[]): Promise<void> {
		const folders = (workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
		for (const editor of editors) {
			const uri = editor.document.uri;
			if (uri.scheme !== 'file' || !folders.some(f => isDescendant(f, uri.fsPath))) {
				continue;
			}
			const root = findJjRoot(path.dirname(uri.fsPath));
			if (root && !this.openRepositories.some(r => pathEquals(r.repository.root, root))) {
				await this.openRepository(root);
			}
		}
	}

	async openRepository(root: string): Promise<void> {
		if (this.openRepositories.some(r => pathEquals(r.repository.root, root))) {
			return;
		}

		this.logger.info(`Opening jj repository at ${root}`);
		const repository = new Repository(this.jj.open(root), this.logger);
		const scmView = new ScmView(repository);
		const disposable = Disposable.from(
			scmView,
			repository.onDidChange(() => {
				this.updateContextKeys();
				this._onDidChangeRepository.fire(repository);
			}),
		);
		this.openRepositories.push({ repository, scmView, disposable });
		void commands.executeCommand('setContext', 'jj.hasRepository', true);

		await repository.refresh();
		this._onDidOpenRepository.fire(repository);
		void this.maybePromptToDisableGit(root);
	}

	private closeRepositoriesOutside(folder: WorkspaceFolder): void {
		const remainingFolders = (workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
		for (const open of [...this.openRepositories]) {
			const root = open.repository.root;
			const related = (f: string) => isDescendant(root, f) || isDescendant(f, root);
			if (related(folder.uri.fsPath) && !remainingFolders.some(related)) {
				this.openRepositories = this.openRepositories.filter(r => r !== open);
				open.disposable.dispose();
				open.repository.dispose();
				this._onDidCloseRepository.fire(open.repository);
			}
		}
		void commands.executeCommand('setContext', 'jj.hasRepository', this.openRepositories.length > 0);
		this.updateContextKeys();
	}

	/** Context keys for menus: Gerrit mode replaces Push with Upload; review URL enables links. */
	private updateContextKeys(): void {
		const repositories = this.repositories;
		void commands.executeCommand('setContext', 'jj.multipleRepositories', repositories.length > 1);
		void commands.executeCommand('setContext', 'jj.gerritMode', repositories.some(r => r.gerritMode));
		void commands.executeCommand('setContext', 'jj.gerritReviewUrl', repositories.some(r => r.gerritMode && !!r.gerrit.reviewUrl));
	}

	/** The Source Control view of an open repository. */
	scmView(repository: Repository): ScmView {
		const open = this.openRepositories.find(r => r.repository === repository);
		if (!open) {
			throw new Error(`Not an open repository: ${repository.root}`);
		}
		return open.scmView;
	}

	/** The repository whose Source Control view `arg` (a SourceControl or resource group) belongs to. */
	repositoryOfScm(arg: unknown): Repository | undefined {
		return this.openRepositories.find(r => r.scmView.owns(arg))?.repository;
	}

	/** The repository containing `uri` (the most deeply nested one, if several do). */
	getRepository(hint: Uri | string | undefined): Repository | undefined {
		if (!hint) {
			return undefined;
		}
		const fsPath = typeof hint === 'string' ? hint : hint.fsPath;
		return this.repositories
			.filter(r => isDescendant(r.root, fsPath))
			.sort((a, b) => b.root.length - a.root.length)[0];
	}

	/**
	 * In a colocated repo (.jj next to .git), VS Code's Git extension shows the same repo as a
	 * detached HEAD with confusing state. Offer to turn it off for this workspace,
	 * if `jj.promptToDisableGitInColocatedRepos` is on (off by default).
	 */
	private async maybePromptToDisableGit(root: string): Promise<void> {
		const config = workspace.getConfiguration();
		if (!fs.existsSync(path.join(root, '.git'))
			|| !config.get<boolean>('jj.promptToDisableGitInColocatedRepos', false)
			|| config.get<boolean>('git.enabled', true) === false) {
			return;
		}

		const disable = l10n.t('Disable Git for This Workspace');
		const never = l10n.t("Don't Ask Again");
		const choice = await window.showInformationMessage(
			l10n.t('{0} is a colocated jj + git repository. VS Code\'s Git extension will show it as a detached HEAD alongside jj. Disable the Git extension for this workspace?', path.basename(root)),
			disable, never);

		if (choice === disable) {
			await setGitEnabled(false);
		} else if (choice === never) {
			// For every repo, not just this one.
			await config.update('jj.promptToDisableGitInColocatedRepos', false, ConfigurationTarget.Global);
		}
	}

	dispose(): void {
		for (const { repository, disposable } of this.openRepositories) {
			disposable.dispose();
			repository.dispose();
		}
		this.openRepositories = [];
		this.disposables = dispose(this.disposables);
	}
}

/**
 * Turn VS Code's Git extension on or off for this workspace only (`git.enabled` in workspace
 * settings). The Git extension picks the change up without a reload.
 */
export async function setGitEnabled(enabled: boolean): Promise<void> {
	await workspace.getConfiguration().update('git.enabled', enabled, ConfigurationTarget.Workspace);
}

/**
 * Let the user choose one of `repositories`, with `current` highlighted (a QuickPick, not
 * showQuickPick, so the highlight can be set). Undefined if cancelled.
 */
export async function pickRepository(repositories: Repository[], placeholder: string, current?: Repository): Promise<Repository | undefined> {
	type Pick = QuickPickItem & { repository: Repository };
	const picks: Pick[] = repositories.map(r => ({ label: path.basename(r.root), description: r.root, repository: r }));
	const quickPick = window.createQuickPick<Pick>();
	quickPick.placeholder = placeholder;
	quickPick.matchOnDescription = true;
	quickPick.items = picks;
	quickPick.activeItems = picks.filter(p => p.repository === current);
	const pick = await new Promise<Pick | undefined>(resolve => {
		quickPick.onDidAccept(() => resolve(quickPick.selectedItems[0]));
		quickPick.onDidHide(() => resolve(undefined));
		quickPick.show();
	});
	quickPick.dispose();
	return pick?.repository;
}
