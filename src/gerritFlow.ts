/*---------------------------------------------------------------------------------------------
 *  Gerrit workflows on top of `jj gerrit upload`: set up a repository, upload changes (with a
 *  dry run, description checks and options), and clean up changes Gerrit has submitted.
 *--------------------------------------------------------------------------------------------*/

import { env, l10n, Memento, Uri, window, workspace } from 'vscode';
import { DescriptionEditor } from './descriptionEditor';
import { firstLine, shortId } from './format';
import { GERRIT_COMMIT_TRAILERS, GerritUploadOptions, ref } from './jj';
import { Repository } from './repository';
import { Ui } from './ui';

export class GerritFlow {

	constructor(
		private readonly ui: Ui,
		private readonly workspaceState: Memento,
		private readonly descriptionEditor: DescriptionEditor,
	) { }

	async setup(repository: Repository): Promise<void> {
		const current = repository.gerrit;
		const remote = await this.pickRemote(repository, l10n.t('Gerrit remote (gerrit.default-remote)'));
		if (!remote) {
			return;
		}
		const branch = await window.showInputBox({
			prompt: l10n.t('Target branch changes are reviewed for (gerrit.default-remote-branch)'),
			value: current.defaultRemoteBranch ?? 'main',
			validateInput: v => v.trim() ? undefined : l10n.t('Enter a branch name'),
		});
		if (!branch) {
			return;
		}
		const reviewUrl = await window.showInputBox({
			prompt: l10n.t('Gerrit web URL, for "Open in Gerrit" (gerrit.review-url; optional)'),
			placeHolder: 'https://review.example.com',
			value: current.reviewUrl ?? '',
			validateInput: v => !v.trim() || /^https?:\/\/\S+$/.test(v.trim()) ? undefined : l10n.t('Enter an http(s) URL, or leave empty'),
		});
		if (reviewUrl === undefined) {
			return;
		}
		await repository.setConfig({
			'gerrit.default-remote': remote,
			'gerrit.default-remote-branch': branch.trim(),
			...(reviewUrl.trim() ? { 'gerrit.review-url': reviewUrl.trim() } : {}),
		});
		if (!current.commitTrailers) {
			await this.offerChangeIdTrailers(repository, true);
		}
		window.showInformationMessage(l10n.t('Gerrit set up: uploads go to {0} → {1}. (Saved in this repository\'s jj config.)', remote, branch.trim()));
	}

	/**
	 * Upload `revisions` (and their mutable ancestors, as jj does): check descriptions, show a
	 * dry run, then upload with the chosen options.
	 */
	async upload(repository: Repository, revisions: string[]): Promise<void> {
		await workspace.saveAll(false);
		const config = repository.gerrit;
		const options: GerritUploadOptions = { revisions };

		// Where to: jj's defaults from config, else ask (and offer to remember).
		if (!config.defaultRemote) {
			options.remote = await this.pickRemote(repository, l10n.t('Gerrit remote'));
			if (!options.remote) {
				return;
			}
		}
		if (!config.defaultRemoteBranch) {
			options.remoteBranch = await window.showInputBox({ prompt: l10n.t('Target branch for review'), value: 'main' });
			if (!options.remoteBranch) {
				return;
			}
		}
		const remote = options.remote ?? config.defaultRemote ?? '';
		const branch = options.remoteBranch ?? config.defaultRemoteBranch ?? '';

		// What: the given revisions and their mutable ancestors.
		const changes = await repository.jj.getCommits(`::(${revisions.join('|')}) & mutable()`);
		if (changes.length === 0) {
			window.showInformationMessage(l10n.t('Nothing to upload: no mutable changes.'));
			return;
		}
		const undescribed = changes.filter(c => !c.description.trim());
		if (undescribed.length > 0) {
			const describe = l10n.t('Describe {0}', shortId(undescribed[0].changeId));
			const choice = await window.showWarningMessage(
				l10n.t('Gerrit needs a description for every uploaded change; {0} has none.', undescribed.map(c => shortId(c.changeId)).join(', ')),
				describe);
			if (choice === describe) {
				await this.descriptionEditor.open(repository, undescribed[0]);
			}
			return;
		}

		// Dry run surfaces configuration problems before anything is pushed.
		await this.ui.withProgress(l10n.t('Checking upload…'), () => repository.jj.gerritUpload(options, true));

		const list = changes.map(c => `• ${shortId(c.changeId)}  ${firstLine(c.description)}   (${c.gerritChangeId.slice(0, 9)}…)`).join('\n');
		const upload = l10n.t('Upload');
		const uploadWip = l10n.t('Upload as WIP');
		const more = l10n.t('Options…');
		const choice = await window.showInformationMessage(
			changes.length === 1
				? l10n.t('Upload 1 change to Gerrit ({0} → {1})?', remote, branch)
				: l10n.t('Upload {0} changes to Gerrit ({1} → {2})?', changes.length, remote, branch),
			{ modal: true, detail: `${list}\n\nNew changes are created; changes with an existing Change-Id get a new patch set.` },
			upload, uploadWip, more);
		if (!choice) {
			return;
		}
		if (choice === uploadWip) {
			options.wip = true;
		} else if (choice === more && !await this.pickUploadOptions(repository, options)) {
			return;
		}

		await this.ui.withProgress(l10n.t('Uploading to Gerrit…'), () => repository.run(jj => jj.gerritUpload(options, false)));

		const reviewUrl = config.reviewUrl;
		const open = l10n.t('Open in Gerrit');
		void window.showInformationMessage(
			changes.length === 1 ? l10n.t('Uploaded 1 change to Gerrit.') : l10n.t('Uploaded {0} changes to Gerrit.', changes.length),
			...(reviewUrl ? [open] : [])).then(c => {
			if (c === open && reviewUrl) {
				const query = changes.length === 1 ? `id/${changes[0].gerritChangeId}` : `q/${encodeURIComponent(changes.map(ch => ch.gerritChangeId).join(' OR '))}`;
				void env.openExternal(Uri.parse(`${reviewUrl}/${query}`));
			}
		});
		if (!config.defaultRemoteBranch && options.remoteBranch) {
			const save = l10n.t('Save as Default');
			if (await window.showInformationMessage(l10n.t('Always upload this repository\'s changes to {0} → {1}?', remote, options.remoteBranch), save) === save) {
				await repository.setConfig({ 'gerrit.default-remote': remote, 'gerrit.default-remote-branch': options.remoteBranch });
			}
		}
		if (!config.commitTrailers) {
			await this.offerChangeIdTrailers(repository, false);
		}
	}

	/** After a fetch: local changes that Gerrit has submitted → offer jj's rebase --skip-emptied cleanup. */
	async cleanupLanded(repository: Repository): Promise<boolean> {
		const landed = await repository.jj.landedChanges();
		if (landed.length === 0) {
			return false;
		}
		const names = landed.map(c => `${shortId(c.changeId)} "${firstLine(c.description)}"`).join(', ');
		const clean = l10n.t('Rebase onto Trunk and Drop Them');
		const choice = await window.showInformationMessage(
			landed.length === 1
				? l10n.t('{0} has been submitted in Gerrit and is on trunk now.', names)
				: l10n.t('{0} changes have been submitted in Gerrit and are on trunk now: {1}', landed.length, names),
			clean);
		if (choice === clean) {
			await this.ui.mutate(repository, l10n.t('Cleaning up submitted changes…'),
				jj => jj.rebaseOntoTrunkSkippingEmptied(landed.map(ref)),
				l10n.t('Rebased onto trunk; submitted changes were dropped.'));
		}
		return true;
	}

	/** The only remote, or one picked from the list. Undefined if there are none or the pick is cancelled. */
	private async pickRemote(repository: Repository, placeHolder: string): Promise<string | undefined> {
		const remotes = await repository.jj.gitRemotes();
		if (remotes.length === 0) {
			window.showWarningMessage(l10n.t('This repository has no git remotes. Add one with jj git remote add.'));
			return undefined;
		}
		const preferred = repository.gerrit.defaultRemote;
		return remotes.length === 1 ? remotes[0].name : (await window.showQuickPick(
			remotes.map(r => ({ label: r.name, description: r.url, picked: r.name === preferred })), { placeHolder }))?.label;
	}

	/** Topic, reviewers, hashtags and flags; remembered per repository. Returns false if cancelled. */
	private async pickUploadOptions(repository: Repository, options: GerritUploadOptions): Promise<boolean> {
		const key = `jj.gerrit.lastOptions:${repository.root}`;
		const last = this.workspaceState.get<{ topic?: string; reviewers?: string; hashtags?: string }>(key, {});
		const topic = await window.showInputBox({ prompt: l10n.t('Topic (optional)'), value: last.topic ?? '' });
		if (topic === undefined) {
			return false;
		}
		const reviewers = await window.showInputBox({ prompt: l10n.t('Reviewers, comma-separated (optional)'), value: last.reviewers ?? '' });
		if (reviewers === undefined) {
			return false;
		}
		const hashtags = await window.showInputBox({ prompt: l10n.t('Hashtags, comma-separated (optional)'), value: last.hashtags ?? '' });
		if (hashtags === undefined) {
			return false;
		}
		const flags = await window.showQuickPick([
			{ label: l10n.t('Work in progress'), flag: 'wip' as const },
			{ label: l10n.t('Ready for review (clear WIP)'), flag: 'ready' as const },
			{ label: l10n.t('Private'), flag: 'private' as const },
		], { canPickMany: true, placeHolder: l10n.t('Flags (optional)') });
		if (flags === undefined) {
			return false;
		}
		const split = (s: string) => s.split(',').map(x => x.trim()).filter(Boolean);
		options.topic = topic.trim() || undefined;
		options.reviewers = split(reviewers);
		options.hashtags = split(hashtags);
		for (const f of flags) {
			options[f.flag] = true;
		}
		await this.workspaceState.update(key, { topic, reviewers, hashtags });
		return true;
	}

	/**
	 * jj adds Change-Ids only to the uploaded copies, which can leave local changes divergent once
	 * Gerrit submits them. jj's docs recommend `templates.commit_trailers` to add them locally.
	 */
	private async offerChangeIdTrailers(repository: Repository, always: boolean): Promise<void> {
		const key = `jj.gerrit.trailersDismissed:${repository.root}`;
		if (!always && this.workspaceState.get<boolean>(key)) {
			return;
		}
		const add = l10n.t('Add Change-Id Trailers');
		const never = l10n.t("Don't Ask Again");
		const choice = await window.showInformationMessage(
			l10n.t('Add Gerrit Change-Id trailers to new local commits? jj recommends this for Gerrit: it avoids divergent changes after reviews are submitted. (Sets templates.commit_trailers in this repository\'s jj config.)'),
			add, ...(always ? [] : [never]));
		if (choice === add) {
			await repository.setConfig({ 'templates.commit_trailers': GERRIT_COMMIT_TRAILERS });
		} else if (choice === never) {
			await this.workspaceState.update(key, true);
		}
	}
}
