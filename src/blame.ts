/*---------------------------------------------------------------------------------------------
 *  Current-line blame (`jj file annotate`): after the cursor's line, who last changed it, when,
 *  and in which change. Hovering that text shows the change and links to open its diff at this
 *  line, its whole diff, copy its id, or edit it.
 *
 *  Works in files on disk (annotated at @, as of the last snapshot; not while the file has
 *  unsaved edits) and in jj: documents (a diff's sides, annotated at their revision), so
 *  "Open Changes" on a line and then blame on its left side walks back through a line's history.
 *  Only the cursor's line is annotated: annotating every line squeezes the editor.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import {
	commands, DecorationRangeBehavior, Disposable, env, Hover, l10n, languages, MarkdownString, Position, Range, TextDocument,
	TextEditor, TextEditorDecorationType, ThemeColor, window, workspace,
} from 'vscode';
import { ChangeNode } from './changesView';
import { relativeTime, shortId } from './format';
import { baseRev, isParentsTree, isSymbolic, JjAnnotation, JjCommit } from './jj';
import { LruCache } from './lruCache';
import { Model } from './model';
import { Repository } from './repository';
import { changeTitle } from './ui';
import { diffSides, fromJjUri, isJjUri } from './uri';
import { dispose } from './util';

/** What a document is annotated as: a file of `repository` at commit `rev`. */
interface Target {
	repository: Repository;
	rev: string;
	/** Absolute path. */
	file: string;
}

interface Current {
	document: TextDocument;
	line: number;
	target: Target;
	annotation: JjAnnotation;
	commit: JjCommit;
}

/** The arguments of the hover's command links (JSON, so plain data). */
interface LinkArgs {
	root: string;
	commitId: string;
	file: string;
	line: number;
}

const UPDATE_DELAY_MS = 150;

export class BlameController implements Disposable {

	private readonly decoration: TextEditorDecorationType;
	private readonly annotations = new LruCache<JjAnnotation[] | undefined>(50);
	private readonly commits = new LruCache<JjCommit | undefined>(500);
	private _current: Current | undefined;
	/** The annotated line now shown (for tests and the hover). */
	get current(): Current | undefined { return this._current; }
	private decorated: TextEditor | undefined;
	private timer: NodeJS.Timeout | undefined;
	private generation = 0;
	private disposables: Disposable[] = [];

	constructor(private readonly model: Model) {
		this.decoration = window.createTextEditorDecorationType({
			after: { color: new ThemeColor('editorCodeLens.foreground'), fontStyle: 'italic', margin: '0 0 0 3em' },
			rangeBehavior: DecorationRangeBehavior.ClosedOpen,
		});
		const schedule = () => this.schedule();
		this.disposables.push(
			this.decoration,
			window.onDidChangeTextEditorSelection(schedule),
			window.onDidChangeActiveTextEditor(schedule),
			workspace.onDidChangeTextDocument(e => e.document === window.activeTextEditor?.document && schedule()),
			model.onDidChangeRepository(schedule),
			workspace.onDidChangeConfiguration(e => e.affectsConfiguration('jj.blame') && schedule()),
			languages.registerHoverProvider([{ scheme: 'file' }, { scheme: 'jj' }], { provideHover: (doc, pos) => this.provideHover(doc, pos) }),
			commands.registerCommand('jj.blame.toggle', () => this.toggle()),
			commands.registerCommand('jj.blame.openFileDiff', (args: LinkArgs) => this.openFileDiff(args)),
			commands.registerCommand('jj.blame.showChange', (args: LinkArgs) => this.onChange(args, 'jj.change.showDiff')),
			commands.registerCommand('jj.blame.copyChangeId', (args: LinkArgs) => this.onChange(args, 'jj.change.copyId')),
			commands.registerCommand('jj.blame.editChange', (args: LinkArgs) => this.onChange(args, 'jj.change.edit')),
		);
		schedule();
	}

	private get enabled(): boolean {
		return workspace.getConfiguration('jj').get<boolean>('blame.currentLine', false);
	}

	private async toggle(): Promise<void> {
		await workspace.getConfiguration('jj').update('blame.currentLine', !this.enabled, true);
	}

	private schedule(): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.update().catch(() => this.clear()), UPDATE_DELAY_MS);
	}

	/** Recompute the annotation for the active editor's cursor line. */
	async update(): Promise<void> {
		const generation = ++this.generation;
		const editor = window.activeTextEditor;
		const target = editor && this.enabled && editor.selections.length === 1 ? this.target(editor.document) : undefined;
		if (!editor || !target) {
			return this.clear();
		}
		const line = editor.selection.active.line;
		const { repository, rev, file } = target;
		const relPath = path.relative(repository.root, file);
		const annotations = await this.annotations.get(`${repository.root}\0${rev}\0${relPath}`, () => repository.jj.annotate(rev, relPath));
		const annotation = annotations?.[line];
		const commit = annotation && await this.commit(repository, annotation.commitId);
		if (generation !== this.generation) {
			return; // the cursor moved on meanwhile
		}
		if (!annotation || !commit) {
			return this.clear();
		}
		if (this.decorated && this.decorated !== editor) {
			this.decorated.setDecorations(this.decoration, []);
		}
		const end = editor.document.lineAt(line).range.end;
		editor.setDecorations(this.decoration, [{ range: new Range(end, end), renderOptions: { after: { contentText: this.label(commit, repository) } } }]);
		this.decorated = editor;
		this._current = { document: editor.document, line, target, annotation, commit };
	}

	private clear(): void {
		this.decorated?.setDecorations(this.decoration, []);
		this.decorated = undefined;
		this._current = undefined;
	}

	/** What `doc` is annotated as, if anything. */
	private target(doc: TextDocument): Target | undefined {
		if (doc.uri.scheme === 'file') {
			const repository = this.model.getRepository(doc.uri);
			// Annotated at @ as of the last snapshot: unsaved edits would shift the lines.
			const rev = repository?.workingCopy?.commitId;
			return repository && rev && !doc.isDirty ? { repository, rev, file: doc.uri.fsPath } : undefined;
		}
		if (isJjUri(doc.uri)) {
			const { path: file, rev } = fromJjUri(doc.uri);
			const repository = this.model.getRepository(file);
			const resolved = repository && (isSymbolic(rev) ? repository.resolveRevision(rev) : rev);
			// A merge's auto-merged parents tree is no commit, so it has nothing to annotate.
			return repository && resolved && !isParentsTree(resolved) ? { repository, rev: resolved, file } : undefined;
		}
		return undefined;
	}

	private commit(repository: Repository, commitId: string): Promise<JjCommit | undefined> {
		return this.commits.get(`${repository.root}\0${commitId}`, async () => (await repository.jj.getCommits(commitId))[0]);
	}

	private isWorkingCopy(commit: JjCommit, repository: Repository): boolean {
		return commit.commitId === repository.workingCopy?.commitId;
	}

	private label(commit: JjCommit, repository: Repository): string {
		if (this.isWorkingCopy(commit, repository)) {
			return l10n.t('Working copy (@) · {0}', changeTitle(commit));
		}
		const who = commit.author.name || commit.author.email || l10n.t('(no author)');
		return `${who}, ${relativeTime(commit.author.timestamp, env.language)} · ${changeTitle(commit)}`;
	}

	/** Over the annotation only (at or past the end of the annotated line), not the code. */
	private provideHover(doc: TextDocument, pos: Position): Hover | undefined {
		const current = this._current;
		if (!current || current.document !== doc || pos.line !== current.line || pos.character < doc.lineAt(pos.line).range.end.character) {
			return undefined;
		}
		return new Hover(this.hoverMarkdown(current));
	}

	hoverMarkdown({ commit, target, annotation }: Current): MarkdownString {
		const { repository, file } = target;
		const args: LinkArgs = { root: repository.root, commitId: commit.commitId, file, line: annotation.originalLine };
		const link = (icon: string, title: string, command: string) =>
			`[$(${icon}) ${title}](command:${command}?${encodeURIComponent(JSON.stringify([args]))} "${title}")`;
		const md = new MarkdownString('', true);
		md.isTrusted = { enabledCommands: ['jj.blame.openFileDiff', 'jj.blame.showChange', 'jj.blame.copyChangeId', 'jj.blame.editChange'] };

		const { name, email, timestamp } = commit.author;
		const who = [name, name && email ? `<${email}>` : email].filter(Boolean).join(' ') || l10n.t('(no author)');
		md.appendMarkdown(`$(account) ${escape(who)}, ${escape(relativeTime(timestamp, env.language))} (${escape(new Date(timestamp).toLocaleString(env.language))})\n\n`);
		const labels = [
			...(this.isWorkingCopy(commit, repository) ? ['@'] : []),
			...commit.bookmarkLabels,
			...(commit.immutable ? [l10n.t('immutable')] : []),
		];
		md.appendMarkdown([`$(git-commit) \`${shortId(commit.changeId)}\``, escape(l10n.t('commit {0}', commit.commitId.slice(0, 12))), ...labels.map(escape)].join(' · '));
		md.appendMarkdown('\n\n---\n\n');
		const description = commit.description.trim();
		// Line by line with hard breaks, as jj shows it.
		md.appendMarkdown(description ? description.split('\n').map(escape).join('  \n') : `*${escape(l10n.t('(no description set)'))}*`);
		md.appendMarkdown('\n\n---\n\n');
		const links = [
			link('diff', l10n.t('Open Changes'), 'jj.blame.openFileDiff'),
			link('diff-multiple', l10n.t('All Files of the Change'), 'jj.blame.showChange'),
			link('copy', l10n.t('Copy Change ID'), 'jj.blame.copyChangeId'),
			...(!commit.immutable && !this.isWorkingCopy(commit, repository) ? [link('edit', l10n.t('Edit (jj edit)'), 'jj.blame.editChange')] : []),
		];
		md.appendMarkdown(links.join(' &nbsp;·&nbsp; '));
		return md;
	}

	private async resolve(args: LinkArgs): Promise<{ repository: Repository; commit: JjCommit } | undefined> {
		const repository = this.model.repositories.find(r => r.root === args.root);
		const commit = repository && await this.commit(repository, args.commitId);
		return repository && commit ? { repository, commit } : undefined;
	}

	/** Run a jj.change.* command on the change behind a hover link. */
	private async onChange(args: LinkArgs, command: string): Promise<void> {
		const resolved = await this.resolve(args);
		if (resolved) {
			await commands.executeCommand(command, new ChangeNode(resolved.repository, resolved.commit));
		}
	}

	/**
	 * This file's diff in the change that last touched the line, scrolled to that line. Its left
	 * side is a jj: document too, so the blame there goes one step further back.
	 */
	async openFileDiff(args: LinkArgs): Promise<void> {
		const resolved = await this.resolve(args);
		if (!resolved) {
			return;
		}
		const { repository, commit } = resolved;
		const relPath = path.relative(repository.root, args.file);
		const change = (await repository.jj.getChanges(commit.commitId)).find(c => c.path === relPath);
		if (!change) {
			return this.onChange(args, 'jj.change.showDiff');
		}
		const { left, right } = diffSides(repository.root, change, commit.root ? undefined : baseRev(commit),
			this.isWorkingCopy(commit, repository) ? undefined : commit.commitId);
		const selection = new Range(args.line, 0, args.line, 0);
		const title = `${path.basename(relPath)} (${shortId(commit.changeId)}: ${changeTitle(commit)})`;
		if (left && right) {
			await commands.executeCommand('vscode.diff', left, right, title, { selection });
		} else if (right) {
			await commands.executeCommand('vscode.open', right, { selection });
		}
	}

	dispose(): void {
		clearTimeout(this.timer);
		this.disposables = dispose(this.disposables);
	}
}

/** `text` as literal Markdown text (no formatting, links or theme icons). */
function escape(text: string): string {
	return text.replace(/[\\`*_{}[\]()#+\-.!<>|~$&]/g, '\\$&');
}
