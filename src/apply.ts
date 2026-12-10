/**
 * Pure line surgery. No IO, so every rule here is directly testable.
 *
 * All ranges are expressed against the same pre-edit snapshot and applied
 * bottom-up, so an earlier edit never shifts a later one.
 */

import { type Eol, type Line, eolAt } from "./bytes.ts";
import { ToolError } from "./errors.ts";

export interface EditRange {
	/** 0-based inclusive line index in the pre-edit document. */
	start: number;
	/** 0-based inclusive line index. Ignored for insertions. */
	end: number;
	newLines: string[];
	at?: "before" | "after";
}

interface Placement {
	start: number;
	/** Exclusive end. */
	end: number;
	newLines: string[];
	label: string;
}

function toPlacement(range: EditRange, index: number): Placement {
	const label = `edit ${index + 1}`;
	if (range.at === "before") return { start: range.start, end: range.start, newLines: range.newLines, label };
	if (range.at === "after") return { start: range.end + 1, end: range.end + 1, newLines: range.newLines, label };
	return { start: range.start, end: range.end + 1, newLines: range.newLines, label };
}

export function applyEdits(lines: Line[], ranges: EditRange[]): Line[] {
	if (ranges.length === 0) return lines.map((line) => ({ ...line }));

	const placements = ranges.map(toPlacement);
	const sorted = [...placements].sort((a, b) => a.start - b.start || a.end - b.end);
	for (let i = 1; i < sorted.length; i++) {
		const previous = sorted[i - 1];
		const current = sorted[i];
		// The second clause catches two insertions at one point: their order would
		// be an accident of sorting, and the model cannot predict it.
		if (current.start < previous.end || (current.start === previous.start && current.end === previous.end)) {
			throw new ToolError("E_OVERLAP", `${previous.label} and ${current.label} overlap.`, {
				next: "Merge them into one edit, or target disjoint lines.",
			});
		}
	}

	const document = lines.map((line) => ({ ...line }));
	// Apply in coordinate order, deepest first — never in the order the model
	// submitted. Submission order is arbitrary; a batch sent bottom-up would
	// otherwise apply top-down against coordinates that no longer mean anything,
	// and edit a line the model never named.
	for (let i = sorted.length - 1; i >= 0; i--) replaceRange(document, sorted[i]);
	return document;
}

/**
 * Terminators are copied from the file, never invented:
 *   - surviving lines keep their own bytes (only spliced lines are rebuilt)
 *   - new lines take the terminator of the first line they replace
 *   - a file that ends without a newline still ends without one
 */
function replaceRange(document: Line[], placement: Placement): void {
	const { start, end, newLines } = placement;
	const replacing = end > start;
	const baseEol: Eol = replacing ? document[start]?.eol || eolAt(document, start) : eolAt(document, start);
	// Read the tail state before any mutation below.
	const previousTail: Eol | undefined = replacing ? document[end - 1]?.eol : document[start - 1]?.eol;

	if (!replacing && start > 0 && document[start - 1]?.eol === "" && newLines.length > 0) {
		// Inserting after an unterminated last line: close it first, or the two fuse.
		document[start - 1].eol = baseEol;
	}

	if (newLines.length === 0) {
		document.splice(start, end - start);
		return;
	}

	const keepUnterminated = previousTail === "";
	// A single unterminated line has no terminator to copy; several new lines
	// still need one between them, so fall back to the file's own style.
	const fill: Eol = baseEol === "" && newLines.length > 1 ? eolAt(document, start) : baseEol;

	const replacement: Line[] = newLines.map((text, i) => ({
		text,
		eol: i === newLines.length - 1 && keepUnterminated ? "" : fill,
	}));

	document.splice(start, end - start, ...replacement);
}
