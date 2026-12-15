/*---------------------------------------------------------------------------------------------
 *  Display formatting shared by the extension and the graph webview. Pure (no Node or
 *  VS Code imports), so the webview can bundle it.
 *--------------------------------------------------------------------------------------------*/

/** Short form of a change or commit id, as shown throughout the UI. */
export function shortId(id: string): string {
	return id.slice(0, 8);
}

/** The first non-blank line: jj keeps a description's leading blank lines. */
export function firstLine(text: string): string {
	return splitDescription(text).subject;
}

/** A description's first non-blank line, and the rest after it, trimmed. */
export function splitDescription(text: string): { subject: string; body: string } {
	const lines = text.split('\n');
	const i = lines.findIndex(l => l.trim());
	return i < 0 ? { subject: '', body: '' } : { subject: lines[i], body: lines.slice(i + 1).join('\n').trim() };
}

/** Fills `{0}`-style placeholders; the extension passes `l10n.t` instead to translate. */
export type Format = (template: string, ...args: (string | number)[]) => string;

const plain: Format = (template, ...args) => template.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));

/** Compact age of an ISO timestamp: now, 5m, 3h, 12d, or the date after 60 days. */
export function fromNow(iso: string, t: Format = plain, now = Date.now()): string {
	const seconds = Math.round((now - new Date(iso).getTime()) / 1000);
	if (seconds < 60) { return t('now'); }
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) { return t('{0}m', minutes); }
	const hours = Math.round(minutes / 60);
	if (hours < 24) { return t('{0}h', hours); }
	const days = Math.round(hours / 24);
	return days < 60 ? t('{0}d', days) : new Date(iso).toLocaleDateString();
}

const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
	['year', 365 * 24 * 3600], ['month', 30 * 24 * 3600], ['week', 7 * 24 * 3600],
	['day', 24 * 3600], ['hour', 3600], ['minute', 60],
];

/** An ISO timestamp as words relative to now ("3 days ago", "yesterday"), in `locale`. */
export function relativeTime(iso: string, locale?: string, now = Date.now()): string {
	const seconds = (new Date(iso).getTime() - now) / 1000;
	const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
	for (const [unit, size] of RELATIVE_UNITS) {
		if (Math.abs(seconds) >= size) {
			return format.format(Math.round(seconds / size), unit);
		}
	}
	return format.format(0, 'second');
}
