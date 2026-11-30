/*---------------------------------------------------------------------------------------------
 *  Extension entry point.
 *--------------------------------------------------------------------------------------------*/

import { ExtensionContext, l10n, window, workspace } from 'vscode';
import { CommandCenter } from './commands';
import { JjDecorationProvider } from './decorationProvider';
import { JjFileSystemProvider } from './fileSystemProvider';
import { Jj } from './jj';
import { Model } from './model';
import { OperationsView } from './operationsView';

export async function activate(context: ExtensionContext): Promise<void> {
	const logger = window.createOutputChannel('jj', { log: true });
	context.subscriptions.push(logger);

	if (!workspace.isTrusted) {
		context.subscriptions.push(workspace.onDidGrantWorkspaceTrust(() => activate(context)));
		return;
	}

	let jj: Jj;
	try {
		jj = await Jj.find(workspace.getConfiguration('jj').get<string | null>('path'), logger);
	} catch (err) {
		logger.warn(`jj not found: ${err}`);
		// Only nag when there is actually a jj repo in the workspace.
		if (await workspace.findFiles('.jj/repo/**', null, 1).then(f => f.length > 0)) {
			void window.showWarningMessage(l10n.t('jj was not found. Install it or set "jj.path".'));
		}
		return;
	}

	const model = new Model(jj, logger, context.workspaceState);
	context.subscriptions.push(
		model,
		new CommandCenter(model, logger),
		new JjFileSystemProvider(model),
		new JjDecorationProvider(model),
		new OperationsView(model),
	);
}

export function deactivate(): void { }
