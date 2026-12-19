/**
 * Pure line surgery. No IO, so every rule here is directly testable.
 *
 * All ranges are expressed against the same pre-edit snapshot and applied
 * bottom-up, so an earlier edit never shifts a later one.
 */

import { type Eol, type Line, eolAt, isPlaceholderLine } from "./bytes.ts";
import { ToolError } from "./errors.ts";

export interface EditRange {
	/** 0-based inclusive line index in the pre-edit document. */
	start: number;
	/** 0-based inclusive line index. Ignored for insertions. */
	end: number;
	newLines: string[];
	at?: "before" | "after";
}

/** A line that survived the edit with a different terminator than it had. */
export interface EolShift {
	from: Eol;
	to: Eol;
}

export interface ApplyOutcome {
	lines: Line[];
	/** Only surviving lines. Replaced and inserted lines are new, not conversions. */
	eolShifts: EolShift[];
}

interface Placement {
	start: number;
	/** Exclusive end. */
	end: number;
	newLines: string[];
	label: string;
	/** Which side of the anchor an insertion sits on; new lines copy its terminator. */
	at?: "before" | "after";
}

function toPlacement(range: EditRange, index: number): Placement {
	const label = `edit ${index + 1}`;
	if (range.at === "before") return { start: range.start, end: range.start, newLines: range.newLines, label, at: "before" };
	if (range.at === "after") return { start: range.end + 1, end: range.end + 1, newLines: range.newLines, label, at: "after" };
	return { start: range.start, end: range.end + 1, newLines: range.newLines, label };
}

export function applyEdits(lines: Line[], ranges: EditRange[]): Line[] {
	return applyEditsTracked(lines, ranges).lines;
}

/**
 * Same surgery, plus which surviving lines changed their terminator.
 *
 * A terminator can only change in place on a line that survives: closing an
 * unterminated last line when a line is inserted after it. Asking the splice
 * itself avoids guessing from before/after indexes, which misalign as soon as a
 * batch inserts and deletes at once.
 */
export function applyEditsTracked(lines: Line[], ranges: EditRange[]): ApplyOutcome {
	if (ranges.length === 0) return { lines: lines.map((line) => ({ ...line })), eolShifts: [] };

	const document = lines.map((line) => ({ ...line }));
	// Each copy's original terminator, so a copy that survives every splice can
	// still be compared with how it started even after an in-place rewrite.
	const originEols = new Map<Line, Eol>();
	for (let i = 0; i < lines.length; i++) originEols.set(document[i], lines[i].eol);
	// A file with no lines is addressed through a placeholder row, and there is
	// no line for an insertion to sit beside: `at` there can only mean "this is
	// the first line". Pointing both kinds of placement at that row makes the
	// result identical to replacing it — one line, terminated the way the file
	// was — instead of splicing around a row that stands for nothing. Two edits
	// that both target it then collide, which is what they do.
	const placeholderOnly = document.length === 1 && isPlaceholderLine(document[0]);
	const placements = ranges.map(toPlacement).map((placement) => {
		if (!placeholderOnly || placement.start !== placement.end) return placement;
		return { ...placement, start: 0, end: 1 };
	});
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

	// Apply in coordinate order, deepest first — never in the order the model
	// submitted. Submission order is arbitrary; a batch sent bottom-up would
	// otherwise apply top-down against coordinates that no longer mean anything,
	// and edit a line the model never named.
	for (let i = sorted.length - 1; i >= 0; i--) replaceRange(document, sorted[i]);
	const eolShifts: EolShift[] = [];
	for (const line of document) {
		const from = originEols.get(line);
		if (from !== undefined && from !== line.eol) eolShifts.push({ from, to: line.eol });
	}
	return { lines: document, eolShifts };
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
	// New lines inherit the terminator of the line they are attached to: the first
	// replaced line, or the anchor line of an insertion (`before` sits at `start`,
	// `after` just past it).
	const anchorIndex = placement.at === "after" ? start - 1 : start;
	const baseEol: Eol = document[anchorIndex]?.eol || eolAt(document, start);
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

	if (replacing && newLines.length === end - start) {
		// A 1:1 replacement rewrites the text of each slot, not the file's
		// line-ending style: every new line takes the terminator of the line it
		// replaces. Using one terminator for the whole span would silently turn
		// an LF line into CRLF in a mixed file, which no edit asked for.
		document.splice(
			start,
			end - start,
			...newLines.map((text, i) => ({ text, eol: document[start + i].eol })),
		);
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
