/*---------------------------------------------------------------------------------------------
 *  Command center.
 *
 *  The `@command` decorator + registration loop follow microsoft/vscode
 *  extensions/git/src/commands.ts (CommandCenter); the commands themselves are jj-specific.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import { commands, Disposable, LogOutputChannel, SourceControl, Uri, window, workspace, l10n, ProgressLocation } from 'vscode';
import { JjError } from './jj';
import { Model } from './model';
import { OperationNode } from './operationsView';
import { Repository, Resource, shortId } from './repository';
import { applyPlan, operationLabel } from './undoStack';
import { relativePath } from './util';

interface CommandOptions {
	/** Resolve the repository from the arguments (SourceControl, Resource, or a quick pick). */
	repository?: boolean;
}

interface ScmCommand {
	commandId: string;
	key: string;
	method: Function;
	options: CommandOptions;
}

const Commands: ScmCommand[] = [];

function command(commandId: string, options: CommandOptions = {}): MethodDecorator {
	return (_target: any, key: string | symbol, descriptor: PropertyDescriptor): void => {
		if (typeof descriptor.value !== 'function') {
			throw new Error('not supported');
		}
		Commands.push({ commandId, key: String(key), method: descriptor.value, options });
	};
}

export class CommandCenter implements Disposable {

	private disposables: Disposable[];

	constructor(private readonly model: Model, private readonly logger: LogOutputChannel) {
		this.disposables = Commands.map(({ commandId, method, options }) =>
			commands.registerCommand(commandId, async (...args: any[]) => {
				try {
					if (options.repository) {
						const repository = await this.resolveRepository(args[0]);
						if (!repository) {
							return;
						}
						return await method.apply(this, [repository, ...args]);
					}
					return await method.apply(this, args);
				} catch (err) {
					this.showError(err);
				}
			}));
	}

	// --- Working copy ---------------------------------------------------------------------

	@command('jj.refresh', { repository: true })
	async refresh(repository: Repository): Promise<void> {
		await repository.refresh();
	}

	@command('jj.describe', { repository: true })
	async describe(repository: Repository): Promise<void> {
		const message = repository.sourceControl.inputBox.value;
		if (!message.trim() && !await this.confirm(l10n.t('Clear the description of the working-copy change?'), l10n.t('Clear Description'))) {
			return;
		}
		await this.mutate(repository, l10n.t('Describing…'), () => repository.jj.describe('@', message));
	}

	@command('jj.commit', { repository: true })
	async commit(repository: Repository): Promise<void> {
		let message = repository.sourceControl.inputBox.value;
		if (!message.trim()) {
			message = await window.showInputBox({ prompt: l10n.t('Description for the change being committed'), ignoreFocusOut: true }) ?? '';
			if (!message.trim()) {
				return;
			}
		}
		await this.mutate(repository, l10n.t('Committing…'), () => repository.jj.commit(message));
		// The new @ is empty and undescribed; start the input box fresh.
		repository.sourceControl.inputBox.value = '';
	}

	@command('jj.new', { repository: true })
	async new(repository: Repository): Promise<void> {
		await this.mutate(repository, l10n.t('Creating new change…'), () => repository.jj.new());
		repository.sourceControl.inputBox.value = '';
	}

	// --- Resources --------------------------------------------------------------------------

	@command('jj.openChange')
	async openChange(resource: Resource): Promise<void> {
		if (!(resource instanceof Resource)) {
			return;
		}
		const { left, right } = resource.diffUris;
		const name = path.basename(resource.change.path);
		const where = resource.group === 'parent' ? `@- ${shortId(resource.repository.parents[0]?.changeId ?? '')}` : '@';
		if (left && right) {
			await commands.executeCommand('vscode.diff', left, right, `${name} (${where})`);
		} else {
			await commands.executeCommand('vscode.open', left ?? right);
		}
	}

	@command('jj.openFile')
	async openFile(resource: Resource, selection?: Resource[]): Promise<void> {
		for (const r of selection ?? [resource]) {
			if (r.change.status !== 'removed') {
				await commands.executeCommand('vscode.open', r.resourceUri);
			}
		}
	}

	@command('jj.restore')
	async restore(resource: Resource, selection?: Resource[]): Promise<void> {
		const resources = selection ?? [resource];
		await this.restoreResources(resources[0].repository, resources[0].group === 'parent' ? '@-' : '@', resources);
	}

	@command('jj.restoreAll', { repository: true })
	async restoreAll(repository: Repository): Promise<void> {
		await this.restoreResources(repository, '@', repository.workingCopyGroup.resourceStates as Resource[]);
	}

	private async restoreResources(repository: Repository, revision: '@' | '@-', resources: Resource[]): Promise<void> {
		if (resources.length === 0) {
			return;
		}
		const what = resources.length === 1 ? path.basename(resources[0].change.path) : l10n.t('{0} files', resources.length);
		const where = revision === '@' ? l10n.t('the working copy') : l10n.t('the parent change');
		if (!await this.confirm(l10n.t('Discard changes to {0} in {1}?', what, where), l10n.t('Discard'), l10n.t('This can be undone with jj: Undo.'))) {
			return;
		}
		await workspace.saveAll(false);
		const commitId = revision === '@' ? repository.workingCopy!.commitId : repository.parents[0].commitId;
		await this.mutate(repository, l10n.t('Discarding…'), () => repository.jj.restore(commitId, paths(repository, resources)), l10n.t('Discarded changes to {0}.', what));
	}

	@command('jj.squash')
	async squash(resource: Resource, selection?: Resource[]): Promise<void> {
		const resources = selection ?? [resource];
		const repository = resources[0].repository;
		await workspace.saveAll(false);
		await this.mutate(repository, l10n.t('Moving to parent…'), () => repository.jj.squash('@', '@-', paths(repository, resources)), l10n.t('Moved {0} file(s) into the parent change.', resources.length));
	}

	@command('jj.squashAll', { repository: true })
	async squashAll(repository: Repository): Promise<void> {
		await workspace.saveAll(false);
		await this.mutate(repository, l10n.t('Moving to parent…'), () => repository.jj.squash('@', '@-', undefined), l10n.t('Moved all changes into the parent change.'));
	}

	@command('jj.unsquash')
	async unsquash(resource: Resource, selection?: Resource[]): Promise<void> {
		const resources = selection ?? [resource];
		const repository = resources[0].repository;
		await workspace.saveAll(false);
		await this.mutate(repository, l10n.t('Moving to working copy…'), () => repository.jj.squash('@-', '@', paths(repository, resources)), l10n.t('Moved {0} file(s) into the working copy.', resources.length));
	}

	// --- Undo / redo / operations -------------------------------------------------------------

	@command('jj.undo', { repository: true })
	async undo(repository: Repository): Promise<void> {
		await this.undoOrRedo(repository, 'undo');
	}

	@command('jj.redo', { repository: true })
	async redo(repository: Repository): Promise<void> {
		await this.undoOrRedo(repository, 'redo');
	}

	private async undoOrRedo(repository: Repository, kind: 'undo' | 'redo'): Promise<void> {
		// Snapshot first so pending edits are captured and carried over (see undoStack.ts).
		await workspace.saveAll(false);
		await repository.jj.snapshot();
		await repository.refresh();

		const state = repository.undoState;
		const [plan, subject] = kind === 'undo' ? [state.undoPlan, state.undoTarget] : [state.redoPlan, state.redoSubject];
		if (!plan || !subject) {
			window.showInformationMessage(kind === 'undo' ? l10n.t('Nothing to undo.') : l10n.t('Nothing to redo.'));
			return;
		}

		const label = operationLabel(subject.first);
		const action = kind === 'undo' ? l10n.t('Undo') : l10n.t('Redo');
		if (!await this.confirmUndo(kind === 'undo' ? l10n.t('Undo "{0}"?', label) : l10n.t('Redo "{0}"?', label), action)) {
			return;
		}

		let result = await this.withProgress(l10n.t('{0}…', action), () => applyPlan(repository.jj, plan));
		if (result === 'wouldDiscardEdits') {
			const proceed = await this.confirm(
				l10n.t('"{0}" changed the working copy, and there are edits made since then that cannot be carried over automatically yet.', label),
				l10n.t('{0} and Drop Edits', action),
				l10n.t('The dropped edits stay recoverable from the jj Operations view (Restore to the latest snapshot).'));
			if (!proceed) {
				return;
			}
			result = await this.withProgress(l10n.t('{0}…', action), () => applyPlan(repository.jj, plan, true));
		}

		await repository.refresh();
		window.setStatusBarMessage(kind === 'undo' ? l10n.t('$(discard) Undid: {0}', label) : l10n.t('$(redo) Redid: {0}', label), 5000);
	}

	@command('jj.op.revert')
	async revertOperation(node: OperationNode): Promise<void> {
		const { repository, operation } = node;
		if (!await this.confirm(l10n.t('Undo "{0}"?', operationLabel(operation)), l10n.t('Undo'),
			l10n.t('Applies the inverse of this one operation. Later operations are kept.'))) {
			return;
		}
		await workspace.saveAll(false);
		await this.mutate(repository, l10n.t('Undoing…'), () => repository.jj.revertOperation(operation.id));
	}

	@command('jj.op.restore')
	async restoreOperation(node: OperationNode): Promise<void> {
		const { repository, operation } = node;
		if (!await this.confirm(l10n.t('Restore the repository to how it was after "{0}"?', operationLabel(operation)), l10n.t('Restore'),
			l10n.t('Everything done after this operation is undone, including working-copy edits snapshotted since. The restore itself can be undone.'))) {
			return;
		}
		await workspace.saveAll(false);
		await this.mutate(repository, l10n.t('Restoring…'), () => repository.jj.restoreOperation(operation.id));
	}

	@command('jj.op.show')
	async showOperation(node: OperationNode): Promise<void> {
		const content = await node.repository.jj.showOperation(node.operation.id);
		const document = await workspace.openTextDocument({ content, language: 'diff' });
		await window.showTextDocument(document, { preview: true });
	}

	@command('jj.op.refresh')
	async refreshOperations(): Promise<void> {
		await Promise.all(this.model.repositories.map(r => r.refresh()));
	}

	@command('jj.showOutput')
	showOutput(): void {
		this.logger.show();
	}

	// --- Helpers ------------------------------------------------------------------------------

	/**
	 * Run a mutating jj command, then refresh. If `doneMessage` is given, show it with an Undo
	 * button that reverts exactly this operation (`jj op revert`), so later edits survive.
	 */
	private async mutate(repository: Repository, title: string, fn: () => Promise<void>, doneMessage?: string): Promise<void> {
		await this.withProgress(title, fn);
		await repository.refresh();

		const opId = repository.undoState.undoTarget?.first.id;
		if (doneMessage && opId) {
			void window.showInformationMessage(doneMessage, l10n.t('Undo')).then(async choice => {
				if (!choice) {
					return;
				}
				await repository.refresh();
				if (repository.undoState.undoTarget?.first.id !== opId) {
					window.showWarningMessage(l10n.t('Other operations happened since. Use the jj Operations view to undo this one.'));
					return;
				}
				await this.undoOrRedo(repository, 'undo').catch(err => this.showError(err));
			});
		}
	}

	private withProgress<T>(title: string, fn: () => Promise<T>): Promise<T> {
		return Promise.resolve(window.withProgress({ location: ProgressLocation.SourceControl, title }, fn));
	}

	private async resolveRepository(arg: unknown): Promise<Repository | undefined> {
		if (arg instanceof Resource) {
			return arg.repository;
		}
		if (arg && typeof arg === 'object' && 'rootUri' in arg) {
			return this.model.getRepository((arg as SourceControl).rootUri);
		}
		if (arg instanceof Uri) {
			return this.model.getRepository(arg);
		}

		const repositories = this.model.repositories;
		if (repositories.length <= 1) {
			if (repositories.length === 0) {
				window.showWarningMessage(l10n.t('No jj repository is open.'));
			}
			return repositories[0];
		}

		const active = window.activeTextEditor?.document.uri;
		const activeRepository = active && this.model.getRepository(active);
		const picks = repositories.map(r => ({ label: path.basename(r.root), description: r.root, repository: r }))
			.sort((a, b) => (a.repository === activeRepository ? -1 : b.repository === activeRepository ? 1 : 0));
		return (await window.showQuickPick(picks, { placeHolder: l10n.t('Choose a repository') }))?.repository;
	}

	private async confirm(message: string, action: string, detail?: string): Promise<boolean> {
		return await window.showWarningMessage(message, { modal: true, detail }, action) === action;
	}

	private async confirmUndo(message: string, action: string): Promise<boolean> {
		if (!workspace.getConfiguration('jj').get<boolean>('confirmUndo', true)) {
			return true;
		}
		return this.confirm(message, action, l10n.t('Pending edits have been snapshotted first and are kept.'));
	}

	private showError(err: unknown): void {
		const message = err instanceof JjError ? err.message.replace(/^Error:\s*/, '') : String(err);
		this.logger.error(err instanceof JjError ? `${message}\n${err.stderr}` : message);
		void window.showErrorMessage(l10n.t('jj: {0}', message), l10n.t('Show Output')).then(choice => choice && this.logger.show());
	}

	dispose(): void {
		this.disposables.forEach(d => d.dispose());
	}
}

function paths(repository: Repository, resources: Resource[]): string[] {
	return resources.map(r => relativePath(repository.root, r.resourceUri.fsPath));
}
