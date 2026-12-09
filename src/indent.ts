/**
 * Indentation drift: a replacement that keeps the text but loses the leading
 * whitespace. `text` is written verbatim, so nothing about the tool stops it —
 * the file just ends up unindented, and the model has no reason to look.
 *
 * This only reports. Rewriting the model's text would be the kind of magic that
 * makes the next edit unpredictable, so the note goes into the reply and the
 * bytes stay exactly as sent.
 */

import type { EditRange } from "./apply.ts";
import type { Line } from "./bytes.ts";

export interface Drift {
	line: number;
	before: string;
	after: string;
}

const INDENT = /^[ \t]*/;

function indentOf(text: string): string {
	return INDENT.exec(text)?.[0] ?? "";
}

/**
 * Only 1:1 replacements are compared. A range whose line count changed is a
 * reshape — moving a block into an `if`, splitting a statement — and its
 * indentation is supposed to move with it.
 */
export function indentDrift(before: Line[], ranges: EditRange[]): Drift[] {
	const notes: Drift[] = [];
	for (const range of ranges) {
		if (range.at) continue;
		// `end` is inclusive, the way apply.ts reads it.
		const span = range.end - range.start + 1;
		if (range.newLines.length !== span) continue;
		for (let i = 0; i < span; i++) {
			const old = before[range.start + i];
			const fresh = range.newLines[i];
			if (!old || old.text === "" || fresh.trim() === "") continue;
			const from = indentOf(old.text);
			const to = indentOf(fresh);
			if (from !== to) notes.push({ line: range.start + i + 1, before: from, after: to });
		}
	}
	return notes;
}

const MAX_NOTES = 3;

export function renderDrift(notes: Drift[]): string {
	if (notes.length === 0) return "";
	const lines = notes
		.slice(0, MAX_NOTES)
		.map((note) => `! indentation changed on line ${note.line}: ${JSON.stringify(note.before)} \u2192 ${JSON.stringify(note.after)}`);
	if (notes.length > MAX_NOTES) lines.push(`! ${notes.length - MAX_NOTES} more line(s) changed indentation`);
	return lines.join("\n");
}
