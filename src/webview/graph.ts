/*---------------------------------------------------------------------------------------------
 *  The jj Changes graph webview. Plain DOM + SVG; theme colours via VS Code CSS variables.
 *
 *  Drag a change (or several) and drop it:
 *    - on a row        → rebase onto that change (becomes its child)      -o
 *    - above a row     → insert after it (between it and its children)    -A
 *    - below a row     → insert before it (between it and its parent)     -B
 *  Modifiers: none = with descendants (-s), Alt = only this change (-r), Shift = whole branch (-b).
 *  Rows never move during a drag (so the target stays put); the predicted graph is shown in a
 *  preview panel instead, and the exact jj command follows the cursor.
 *--------------------------------------------------------------------------------------------*/

import css from './graph.css';
import { COLORS, GraphLayout, GraphRow, layout } from '../graph/layout';
import { previewRebase, RebaseMode, RebaseOp, RebasePlacement } from '../graph/rebase';
import { fromNow, relativeTime, shortId } from '../format';
import { FromWebview, GraphCommit, GraphFile, rebaseCommand, ToWebview } from '../graph/protocol';
import { statusLetter } from '../status';

declare function acquireVsCodeApi(): { postMessage(msg: FromWebview): void };
const vscode = acquireVsCodeApi();

const ROW_H = 22;
const LANE_W = 14;

const style = document.createElement('style');
style.textContent = css;
document.head.appendChild(style);

interface State {
	repoRoot: string;
	commits: GraphCommit[];
	layout: GraphLayout;
	byId: Map<string, GraphCommit>;
	expanded: Set<string>;
	files: Map<string, GraphFile[]>;
	selected: Set<string>;
	focused?: string;
	anchor?: string;
}

// No persistence needed: the view is kept alive while hidden (retainContextWhenHidden).
let state: State = {
	repoRoot: '', commits: [], layout: { rows: [], width: 0 }, byId: new Map(),
	expanded: new Set(), files: new Map(), selected: new Set(),
};

const rowsEl = el('div', { id: 'rows', tabindex: '0' });
const dropLabel = el('div', { id: 'drop-label' });
const previewEl = el('div', { id: 'preview' });
const hoverEl = el('div', { id: 'hover' });
document.body.append(rowsEl, dropLabel, previewEl, hoverEl);

window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
	const msg = e.data;
	if (msg.type === 'state') {
		// Selection, expansion and focus follow changes (change ids): commit ids change on rewrite.
		const sameRepo = msg.repoRoot === state.repoRoot;
		const byChange = new Map(msg.commits.map(c => [c.changeId, c.id]));
		const shown = new Set(msg.commits.map(c => c.id));
		const follow = (id: string | undefined) => sameRepo && id ? byChange.get(state.byId.get(id)?.changeId ?? '') : undefined;
		const followAll = (ids: Set<string>) => new Set([...ids].map(follow).filter((id): id is string => !!id));
		state = {
			repoRoot: msg.repoRoot,
			commits: msg.commits,
			layout: layout(msg.commits),
			byId: new Map(msg.commits.map(c => [c.id, c])),
			// A commit id's files never change: keep those still shown.
			files: new Map([...state.files].filter(([id]) => sameRepo && shown.has(id))),
			selected: followAll(state.selected),
			expanded: followAll(state.expanded),
			focused: follow(state.focused),
			anchor: follow(state.anchor),
		};
		hideHover();
		render(new Set(msg.highlight));
		for (const id of state.expanded) {
			if (!state.files.has(id)) {
				vscode.postMessage({ type: 'expand', id });
			}
		}
	} else if (msg.type === 'files') {
		state.files.set(msg.id, msg.files);
		render();
	}
});

// --- Rendering ------------------------------------------------------------------------------

function render(highlight = new Set<string>()): void {
	if (state.commits.length === 0) {
		rowsEl.replaceChildren(el('div', { class: 'hint' }, 'No changes to show.'));
		return;
	}
	const width = state.layout.width;
	const children: HTMLElement[] = [];
	state.layout.rows.forEach(row => {
		const commit = state.byId.get(row.id)!;
		children.push(changeRow(commit, row, width, highlight.has(commit.changeId)));
		if (state.expanded.has(commit.id)) {
			const files = state.files.get(commit.id);
			for (const file of files ?? []) {
				children.push(fileRow(commit, file, row, width));
			}
			if (files && files.length === 0) {
				children.push(fileRow(commit, undefined, row, width));
			}
		}
	});
	rowsEl.replaceChildren(...children);
}

function changeRow(commit: GraphCommit, row: GraphRow, width: number, highlight: boolean, preview = false): HTMLElement {
	const classes = ['row', commit.wc ? 'wc' : '', commit.immutable ? 'immutable' : '',
		state.selected.has(commit.id) && !preview ? 'selected' : '', state.focused === commit.id && !preview ? 'focused' : '',
		highlight ? 'highlight' : ''];
	const div = el('div', { class: classes.filter(Boolean).join(' '), 'data-id': commit.id });

	if (!preview) {
		div.dataset.vscodeContext = JSON.stringify({
			webviewSection: 'change',
			preventDefaultContextMenuItems: true,
			repoRoot: state.repoRoot,
			commitId: commit.id,
			mutable: !commit.immutable,
			wc: commit.wc,
			root: commit.root,
			singleParent: commit.parents.length === 1,
			bookmarked: commit.bookmarks.length > 0,
			conflict: commit.conflict,
		});
		div.draggable = !commit.immutable;
	}

	div.append(graphCell(row, width, commit));
	const twisty = el('span', { class: 'twisty' + (commit.root || preview ? ' leaf' : '') }, state.expanded.has(commit.id) ? '▾' : '▸');
	twisty.addEventListener('click', e => { e.stopPropagation(); toggleExpand(commit.id); });
	div.append(twisty);

	const id = el('span', { class: 'id' });
	id.append(el('b', {}, commit.changeIdPrefix), el('span', {}, shortId(commit.changeId).slice(commit.changeIdPrefix.length)));
	div.append(id);
	for (const b of commit.bookmarks) {
		// `name??`: conflicted (jj's marker), shown as a warning.
		div.append(el('span', { class: b.endsWith('??') ? 'pill warn' : 'pill' }, b));
	}
	for (const b of commit.remoteBookmarks) {
		div.append(el('span', { class: 'pill remote' }, b));
	}
	if (commit.conflict) {
		div.append(el('span', { class: 'pill warn' }, 'conflict'));
	}
	if (commit.divergent) {
		div.append(el('span', { class: 'pill warn' }, 'divergent'));
	}
	const text = commit.description || (commit.root ? '(root)' : commit.empty ? '(empty) (no description set)' : '(no description set)');
	div.append(el('span', { class: 'desc' + (commit.description ? '' : ' none') }, text));
	if (!commit.root) {
		div.append(el('span', { class: 'meta' }, fromNow(commit.timestamp)));
	}
	return div;
}

function fileRow(commit: GraphCommit, file: GraphFile | undefined, row: GraphRow, width: number): HTMLElement {
	const div = el('div', { class: 'row file' });
	div.append(continuationCell(row, width), el('span', { class: 'twisty leaf' }));
	if (!file) {
		div.append(el('span', { class: 'desc none' }, 'no changes'));
		return div;
	}
	const letter = statusLetter(file);
	const slash = Math.max(file.path.lastIndexOf('/'), file.path.lastIndexOf('\\'));
	div.append(
		el('span', { class: `status ${file.conflict ? 'conflict' : letter}` }, letter),
		el('span', { class: 'desc' }, file.path.slice(slash + 1)),
		el('span', { class: 'dir' }, slash >= 0 ? file.path.slice(0, slash) : ''),
	);
	div.title = file.path;
	div.addEventListener('click', () => vscode.postMessage({ type: 'openFile', id: commit.id, file }));
	return div;
}

const x = (lane: number) => lane * LANE_W + LANE_W / 2 + 2;
const laneColor = (c: number) => `var(--lane-${c % COLORS})`;

function svg(width: number): SVGSVGElement {
	const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	s.setAttribute('class', 'graph');
	s.setAttribute('width', String(Math.max(width, 1) * LANE_W + 4));
	s.setAttribute('height', String(ROW_H));
	return s;
}

function svgEl(tag: string, attrs: Record<string, string | number>): SVGElement {
	const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
	for (const [k, v] of Object.entries(attrs)) {
		e.setAttribute(k, String(v));
	}
	return e;
}

function graphCell(row: GraphRow, width: number, commit: GraphCommit): SVGSVGElement {
	const s = svg(width);
	const mid = ROW_H / 2;
	for (const line of row.lines) {
		const stroke = laneColor(line.color);
		const x1 = x(line.from), x2 = x(line.to);
		let d: string;
		if (line.kind === 'pass') {
			d = `M ${x1} 0 L ${x1} ${ROW_H}`;
		} else if (line.kind === 'in') {
			// A curve between lanes; with x1 === x2 the same Bézier is simply a straight line.
			d = `M ${x1} 0 C ${x1} ${mid * 0.6}, ${x2} ${mid * 0.4}, ${x2} ${mid}`;
		} else if (line.kind === 'out') {
			d = `M ${x1} ${mid} C ${x1} ${mid * 1.6}, ${x2} ${mid * 1.4}, ${x2} ${ROW_H}`;
		} else {
			d = `M ${x1} ${mid} L ${x1} ${ROW_H - 2}`;
		}
		s.append(svgEl('path', { d, stroke, class: line.kind === 'stub' ? 'stub' : line.elided ? 'elided' : '' }));
	}

	const cx = x(row.lane), stroke = laneColor(row.color);
	if (commit.immutable) {
		s.append(svgEl('path', { d: `M ${cx} ${mid - 5} L ${cx + 5} ${mid} L ${cx} ${mid + 5} L ${cx - 5} ${mid} Z`, stroke, style: `fill: ${stroke}`, class: 'node-immutable' }));
	} else if (commit.wc) {
		s.append(svgEl('circle', { cx, cy: mid, r: 5, stroke, class: 'node-wc' }));
		s.append(svgEl('circle', { cx, cy: mid, r: 1.8, fill: stroke, stroke: 'none' }));
	} else if (commit.empty) {
		s.append(svgEl('circle', { cx, cy: mid, r: 4, stroke, class: 'node-empty' }));
	} else {
		s.append(svgEl('circle', { cx, cy: mid, r: 4, stroke, fill: stroke }));
	}
	if (commit.conflict) {
		s.append(svgEl('path', { d: `M ${cx - 3} ${mid - 3} L ${cx + 3} ${mid + 3} M ${cx + 3} ${mid - 3} L ${cx - 3} ${mid + 3}`, class: 'conflict-mark' }));
	}
	return s;
}

/** Under an expanded change: just the lanes that continue below it. */
function continuationCell(row: GraphRow, width: number): SVGSVGElement {
	const s = svg(width);
	for (const { lane, color, elided } of row.below) {
		s.append(svgEl('path', { d: `M ${x(lane)} 0 L ${x(lane)} ${ROW_H}`, stroke: laneColor(color), class: elided ? 'elided' : '' }));
	}
	return s;
}

function toggleExpand(id: string): void {
	if (state.expanded.has(id)) {
		state.expanded.delete(id);
	} else {
		state.expanded.add(id);
		if (!state.files.has(id)) {
			vscode.postMessage({ type: 'expand', id });
		}
	}
	render();
}

// --- Selection and keyboard -----------------------------------------------------------------

rowsEl.addEventListener('click', e => {
	const row = rowOf(e);
	if (!row) {
		return;
	}
	select(row.dataset.id!, e.ctrlKey || e.metaKey, e.shiftKey);
});

// Double-click: the change's whole diff (`jj diff -r X`). Expanding is the twisty / Enter / →.
rowsEl.addEventListener('dblclick', e => {
	const row = rowOf(e);
	if (row && !(e.target as HTMLElement).classList.contains('twisty')) {
		vscode.postMessage({ type: 'showDiff', id: row.dataset.id! });
	}
});

// Right-click selects the row first (unless it is already part of the selection), like lists do.
rowsEl.addEventListener('contextmenu', e => {
	const row = rowOf(e);
	if (row && !state.selected.has(row.dataset.id!)) {
		select(row.dataset.id!, false, false);
	}
}, true);

/**
 * Update the selection. Only restyles the existing rows: cheaper than a render, and needed in
 * dragstart, where replacing the dragged element would make the browser cancel the drag.
 */
function select(id: string, toggle: boolean, range: boolean): void {
	const order = state.layout.rows.map(r => r.id);
	if (range && state.anchor) {
		const [a, b] = [order.indexOf(state.anchor), order.indexOf(id)].sort((p, q) => p - q);
		state.selected = new Set(order.slice(a, b + 1));
	} else if (toggle) {
		state.selected.has(id) ? state.selected.delete(id) : state.selected.add(id);
		state.anchor = id;
	} else {
		state.selected = new Set([id]);
		state.anchor = id;
	}
	state.focused = id;
	vscode.postMessage({ type: 'select', ids: [...state.selected] });
	rowsEl.querySelectorAll<HTMLElement>('.row[data-id]').forEach(r => {
		r.classList.toggle('selected', state.selected.has(r.dataset.id!));
		r.classList.toggle('focused', r.dataset.id === state.focused);
	});
}

rowsEl.addEventListener('keydown', e => {
	const order = state.layout.rows.map(r => r.id);
	const i = state.focused ? order.indexOf(state.focused) : -1;
	const focusedCommit = state.focused ? state.byId.get(state.focused) : undefined;
	if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && focusedCommit) {
		vscode.postMessage({ type: 'move', id: focusedCommit.id, direction: e.key === 'ArrowUp' ? 'up' : 'down' });
	} else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
		const next = order[Math.min(Math.max(i + (e.key === 'ArrowDown' ? 1 : -1), 0), order.length - 1)];
		if (next) {
			select(next, false, e.shiftKey);
			rowsEl.querySelector(`[data-id="${next}"]`)?.scrollIntoView({ block: 'nearest' });
		}
	} else if ((e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowRight' || e.key === 'ArrowLeft') && focusedCommit) {
		// Enter/Space toggle; → only expands, ← only collapses.
		const open = state.expanded.has(focusedCommit.id);
		if ((e.key !== 'ArrowRight' || !open) && (e.key !== 'ArrowLeft' || open)) {
			toggleExpand(focusedCommit.id);
		}
	} else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
		vscode.postMessage({ type: e.shiftKey ? 'redo' : 'undo' });
	} else {
		return;
	}
	e.preventDefault();
});

// --- Hover ----------------------------------------------------------------------------------

/*
 * A card like VS Code's hover widget, after a short delay over a change row. The pointer can move
 * into it (to select and copy text); it goes away on leaving both, scrolling, typing or dragging.
 */
const HOVER_DELAY = 500;
/** Between rows while a card is up: short, so crossing a row on the way into the card keeps it. */
const HOVER_SWAP = 120;
const HOVER_GRACE = 150;
let showTimer: ReturnType<typeof setTimeout> | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;
/** The row a card is shown or pending for, and the one shown. */
let hoverTarget: string | undefined;
let hoverShown: string | undefined;
let lastPointer = { x: 0, y: 0 };

rowsEl.addEventListener('mouseover', e => {
	const row = rowOf(e);
	if (!row || dragSources.length > 0) {
		scheduleHide();
		return;
	}
	clearTimeout(hideTimer);
	if (row.dataset.id !== hoverTarget) {
		scheduleShow(row);
	}
});
rowsEl.addEventListener('mousemove', e => { lastPointer = { x: e.clientX, y: e.clientY }; });
rowsEl.addEventListener('mouseleave', () => scheduleHide());
rowsEl.addEventListener('mousedown', () => hideHover());
hoverEl.addEventListener('mouseenter', () => {
	clearTimeout(hideTimer);
	clearTimeout(showTimer);
	hoverTarget = hoverShown;
});
hoverEl.addEventListener('mouseleave', () => scheduleHide());
window.addEventListener('scroll', e => { if (!hoverEl.contains(e.target as Node)) { hideHover(); } }, true);
window.addEventListener('keydown', e => { if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'c') { hideHover(); } });
window.addEventListener('blur', () => hideHover());

function scheduleShow(row: HTMLElement): void {
	clearTimeout(showTimer);
	hoverTarget = row.dataset.id;
	showTimer = setTimeout(() => {
		const commit = state.byId.get(row.dataset.id!);
		if (commit && row.isConnected) {
			showHover(commit, row);
		}
	}, hoverShown ? HOVER_SWAP : HOVER_DELAY);
}

function scheduleHide(): void {
	clearTimeout(showTimer);
	hoverTarget = undefined;
	clearTimeout(hideTimer);
	if (hoverShown) {
		hideTimer = setTimeout(hideHover, HOVER_GRACE);
	}
}

function hideHover(): void {
	clearTimeout(showTimer);
	clearTimeout(hideTimer);
	hoverTarget = hoverShown = undefined;
	hoverEl.style.display = 'none';
}

function showHover(commit: GraphCommit, row: HTMLElement): void {
	hoverShown = commit.id;
	hoverEl.replaceChildren(...hoverContent(commit));
	hoverEl.scrollTop = 0;
	hoverEl.style.display = 'block';
	// Below the row, from the pointer; above it when it would not fit.
	const r = row.getBoundingClientRect();
	const card = hoverEl.getBoundingClientRect();
	const left = Math.max(4, Math.min(lastPointer.x - 12, window.innerWidth - card.width - 4));
	const below = r.bottom;
	const top = below + card.height <= window.innerHeight - 4 || r.top < window.innerHeight / 2
		? below : Math.max(4, r.top - card.height);
	hoverEl.style.left = `${left}px`;
	hoverEl.style.top = `${top}px`;
}

function hoverContent(commit: GraphCommit): HTMLElement[] {
	const head = el('div', { class: 'head' });
	const id = el('span', { class: 'id' });
	id.append(el('b', {}, commit.changeIdPrefix), el('span', {}, commit.changeId.slice(commit.changeIdPrefix.length, 12)));
	head.append(id, el('span', { class: 'commit', title: 'Commit id' }, shortId(commit.id)));
	const tags: [string, string, boolean][] = [
		['@ working copy', 'tag wc', commit.wc],
		['immutable', 'tag', commit.immutable],
		['empty', 'tag', commit.empty && !commit.root],
		['conflict', 'tag warn', commit.conflict],
		['divergent', 'tag warn', commit.divergent],
		['merge', 'tag', commit.parents.length + commit.elidedParents.length > 1],
	];
	for (const [label, cls, on] of tags) {
		if (on) {
			head.append(el('span', { class: cls }, label));
		}
	}

	const parts = [head];
	if (commit.root) {
		parts.push(el('div', { class: 'subject none' }, 'The root commit'));
		return parts;
	}
	parts.push(el('div', { class: 'subject' + (commit.description ? '' : ' none') }, commit.description || '(no description set)'));
	if (commit.body) {
		parts.push(el('div', { class: 'body' }, commit.body));
	}

	const refs = [...commit.bookmarks.map(b => el('span', { class: b.endsWith('??') ? 'pill warn' : 'pill' }, b)),
		...commit.remoteBookmarks.map(b => el('span', { class: 'pill remote' }, b))];
	if (refs.length) {
		const line = el('div', { class: 'refs' });
		line.append(...refs);
		parts.push(line);
	}

	const meta = el('div', { class: 'meta' });
	const who = el('span', { class: 'author' }, commit.author || '(no name)');
	if (commit.authorEmail) {
		who.append(el('span', { class: 'email' }, ` <${commit.authorEmail}>`));
	}
	const when = new Date(commit.timestamp);
	meta.append(who, el('span', { class: 'sep' }, ' · '),
		el('span', { title: when.toLocaleString() }, `${relativeTime(commit.timestamp, navigator.language)} (${when.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })})`));
	parts.push(meta);
	// The Change-Id trailer is in the body already when jj wrote one.
	if (commit.gerritChangeId && !commit.body.includes(commit.gerritChangeId)) {
		parts.push(el('div', { class: 'meta mono' }, `Change-Id: ${commit.gerritChangeId}`));
	}
	return parts;
}

// --- Drag and drop --------------------------------------------------------------------------

let dragSources: string[] = [];
let currentOp: RebaseOp | undefined;
let currentKey = '';

rowsEl.addEventListener('dragstart', e => {
	const row = rowOf(e);
	if (!row) {
		return;
	}
	const id = row.dataset.id!;
	dragSources = state.selected.has(id) ? [...state.selected].filter(s => !state.byId.get(s)?.immutable) : [id];
	if (!state.selected.has(id)) {
		select(id, false, false);
	}
	e.dataTransfer!.effectAllowed = 'move';
	e.dataTransfer!.setData('application/vnd.jj.changes', dragSources.join(','));
	hideHover();
	for (const s of dragSources) {
		rowsEl.querySelector(`[data-id="${s}"]`)?.classList.add('dragging');
	}
});

rowsEl.addEventListener('dragover', e => {
	const row = rowOf(e);
	if (!row || dragSources.length === 0) {
		return;
	}
	const target = row.dataset.id!;
	const rect = row.getBoundingClientRect();
	const f = (e.clientY - rect.top) / rect.height;
	const placement: RebasePlacement = f < 0.28 ? 'after' : f > 0.72 ? 'before' : 'onto';
	const mode: RebaseMode = e.altKey ? 'revision' : e.shiftKey ? 'branch' : 'source';
	const valid = !dragSources.includes(target) && !(placement === 'before' && state.byId.get(target)?.immutable);
	if (!valid) {
		clearDropTarget();
		e.dataTransfer!.dropEffect = 'none';
		return;
	}
	e.preventDefault();
	e.dataTransfer!.dropEffect = 'move';
	dropLabel.style.left = `${Math.min(e.clientX + 12, window.innerWidth - 260)}px`;
	dropLabel.style.top = `${e.clientY + 14}px`;

	const key = `${mode}|${placement}|${target}`;
	if (key === currentKey) {
		return;
	}
	currentKey = key;
	currentOp = { mode, sources: dragSources, placement, target };
	clearDropClasses();
	row.classList.add(`drop-${placement}`);
	dropLabel.textContent = rebaseCommand(currentOp, id => state.byId.get(id)?.changeId ?? id);
	dropLabel.style.display = 'block';
	renderPreview(currentOp);
});

rowsEl.addEventListener('dragleave', e => {
	if (!rowsEl.contains(e.relatedTarget as Node)) {
		clearDropTarget();
	}
});

rowsEl.addEventListener('drop', e => {
	e.preventDefault();
	const op = currentOp;
	endDrag();
	if (op) {
		vscode.postMessage({ type: 'rebase', op });
	}
});

rowsEl.addEventListener('dragend', () => endDrag());

function clearDropTarget(): void {
	currentKey = '';
	currentOp = undefined;
	dropLabel.style.display = 'none';
	previewEl.style.display = 'none';
	clearDropClasses();
}

function clearDropClasses(): void {
	rowsEl.querySelectorAll('.drop-onto, .drop-after, .drop-before').forEach(r => r.classList.remove('drop-onto', 'drop-after', 'drop-before'));
}

function endDrag(): void {
	clearDropTarget();
	dragSources = [];
	rowsEl.querySelectorAll('.dragging').forEach(r => r.classList.remove('dragging'));
}

/** The predicted graph, with the moving changes highlighted, scrolled to the first of them. */
function renderPreview(op: RebaseOp): void {
	const predicted = previewRebase(state.commits, op);
	const changedParents = new Set(predicted.filter(p => {
		const before = state.byId.get(p.id);
		return before && before.parents.join() !== p.parents.join();
	}).map(p => p.id));
	const predictedLayout = layout(predicted);
	const predictedById = new Map(predicted.map(c => [c.id, c]));
	const rows = predictedLayout.rows.map(r => {
		const commit = predictedById.get(r.id)!;
		const div = changeRow(commit, r, predictedLayout.width, false, true);
		if (op.sources.includes(commit.id) || changedParents.has(commit.id)) {
			div.classList.add('moved');
		}
		return div;
	});
	previewEl.replaceChildren(el('div', { class: 'title' }, 'Preview: result of dropping here (Alt: only this change · Shift: whole branch · Esc: cancel)'), ...rows);
	previewEl.style.display = 'block';
	previewEl.querySelector('.moved')?.scrollIntoView({ block: 'center' });
}

// --- Helpers --------------------------------------------------------------------------------

/** The change row an event happened in, if any. */
function rowOf(e: Event): HTMLElement | null {
	return (e.target as HTMLElement).closest<HTMLElement>('.row[data-id]');
}

function el(tag: string, attrs: Record<string, string> = {}, text?: string): HTMLElement {
	const e = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		e.setAttribute(k, v);
	}
	if (text !== undefined) {
		e.textContent = text;
	}
	return e;
}

vscode.postMessage({ type: 'ready' });
