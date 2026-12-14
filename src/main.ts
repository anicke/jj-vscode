/*---------------------------------------------------------------------------------------------
 *  Extension entry point.
 *--------------------------------------------------------------------------------------------*/

import { ExtensionContext, l10n, window, workspace } from 'vscode';
import { ChangesView } from './changesView';
import { Askpass } from './askpass';
import { BlameController } from './blame';
import { userDataDirFrom } from './codeCli';
import { CommandCenter } from './commands';
import { DescriptionEditor } from './descriptionEditor';
import { GraphView } from './graphView';
import { JjDecorationProvider } from './decorationProvider';
import { JjFileSystemProvider } from './fileSystemProvider';
import { Jj } from './jj';
import { Model } from './model';
import { OperationsView } from './operationsView';

/** Returned from activate() for the integration tests. Not a public API. */
export interface TestApi {
	model: Model;
	changesView: ChangesView;
	graphView: GraphView;
	fileSystemProvider: JjFileSystemProvider;
	userDataDir: string | undefined;
	blame: BlameController;
}

export async function activate(context: ExtensionContext): Promise<TestApi | undefined> {
	const logger = window.createOutputChannel('jj', { log: true });
	context.subscriptions.push(logger);

	if (!workspace.isTrusted) {
		context.subscriptions.push(workspace.onDidGrantWorkspaceTrust(() => activate(context)));
		return undefined;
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
		return undefined;
	}

	// Credential prompts for jj git fetch/push (git's GIT_ASKPASS, ssh's SSH_ASKPASS).
	const askpass = await Askpass.create(context.globalStorageUri.fsPath, context.asAbsolutePath('dist/askpass-main.js'), logger);
	if (askpass) {
		context.subscriptions.push(askpass);
		jj.gitEnv = silent => askpass.getEnv(silent);
	}

	const model = new Model(jj, logger, context.workspaceState);
	const changesView = new ChangesView(model);
	const descriptionEditor = new DescriptionEditor(logger);
	const graphView = new GraphView(model, context.extensionUri);
	context.subscriptions.push(graphView);
	context.subscriptions.push(descriptionEditor);
	const fileSystemProvider = new JjFileSystemProvider(model);
	const userDataDir = userDataDirFrom(context.globalStorageUri);
	logger.info(`User data dir: ${userDataDir ?? '(unknown; the merge editor uses the default VS Code instance)'}`);
	context.subscriptions.push(
		model,
		changesView,
		new CommandCenter(model, changesView, logger, userDataDir, descriptionEditor, graphView, context.workspaceState),
		fileSystemProvider,
		new JjDecorationProvider(model),
		new OperationsView(model),
	);
	const blame = new BlameController(model);
	context.subscriptions.push(blame);
	return { model, changesView, graphView, fileSystemProvider, userDataDir, blame };
}

export function deactivate(): void { }
