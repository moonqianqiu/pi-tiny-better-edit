/**
 * From an anchor the model was served, to a line index in the file as it is now.
 *
 * Three outcomes:
 *   - the line is where it was            -> use it
 *   - the line moved, content unique      -> silent rebase, zero cost
 *   - the line changed or is now ambiguous -> refuse, and hand back fresh rows
 */

import type { Line } from "./bytes.ts";
import { ToolError } from "./errors.ts";
import { type AnchorRow, buildAnchorRows, hasSameNeighbours, normalizeAnchor, renderRow } from "./protocol.ts";
import type { FileSnapshot, SnapshotStore } from "./snapshot.ts";

export interface ResolvedAnchor {
	index: number;
	shifted: boolean;
	row: AnchorRow;
}

/** Rows around a line index, for an error that has to show the current state. */
function windowRange(length: number, index: number, radius = 2): { start: number; end: number } {
	const start = Math.max(0, Math.min(index, Math.max(0, length - 1)) - radius);
	return { start, end: Math.min(length, start + radius * 2 + 1) };
}

/**
 * Refuse, but make the rows printed usable: the anchor in a rejection has to
 * work, or fixing the error costs the re-read the rejection was meant to save.
 */
function refuse(
	code: "E_STALE" | "E_AMBIG",
	message: string,
	current: Line[],
	indexes: number[],
	store: SnapshotStore,
	abs: string,
): never {
	store.adopt(abs, current, indexes);
	const rows = buildAnchorRows(current);
	const detail = indexes.slice(0, 5).map((i) => ` ${renderRow(rows[i], current[i].text)}`);
	if (indexes.length > 5) detail.push(` … ${indexes.length - 5} more`);
	throw new ToolError(code, message, { detail });
}

export function resolveAnchor(
	snapshot: FileSnapshot,
	current: Line[],
	rawTag: string,
	store: SnapshotStore,
): ResolvedAnchor {
	const tag = normalizeAnchor(rawTag);
	const row = snapshot.tags.get(tag);
	if (!row) {
		const foreign = store.findForeign(tag, snapshot.abs);
		if (foreign) {
			throw new ToolError("E_FOREIGN", `${tag} belongs to ${foreign.display}, not ${snapshot.display}.`);
		}
		throw new ToolError("E_UNKNOWN", `${tag} was never served for ${snapshot.display}.`);
	}

	const atIndex = current[row.index];
	if (atIndex && atIndex.text === row.text) {
		return { index: row.index, shifted: false, row };
	}

	const matches: number[] = [];
	for (let i = 0; i < current.length; i++) {
		if (current[i].text === row.text) matches.push(i);
	}

	if (matches.length === 0) {
		const { start, end } = windowRange(current.length, row.index);
		const indexes = Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);
		refuse("E_STALE", `the line at ${tag} changed since you read it.`, current, indexes, store, snapshot.abs);
	}
	if (matches.length === 1) {
		return { index: matches[0], shifted: true, row };
	}

	// Identical lines exist. Their content cannot tell them apart, so the
	// neighbours recorded when the row was served do: a group whose size happens
	// to be unchanged may still have lost the very line the model meant, and
	// picking by position then edits a different line without a word.
	const survivors = matches.filter((index) => hasSameNeighbours(row, current, index));
	if (survivors.length === 1) {
		return { index: survivors[0], shifted: survivors[0] !== row.index, row };
	}
	// A group that is intact — every copy still has the neighbours it had — keeps
	// the old rule: the k-th copy is the k-th copy.
	if (survivors.length === matches.length && row.k < survivors.length) {
		const pick = survivors[row.k];
		return { index: pick, shifted: pick !== row.index, row };
	}

	const why =
		survivors.length === 0
			? "The line you saw is no longer one of them."
			: "The lines around them changed too, so which one you saw is a guess.";
	refuse("E_AMBIG", `${tag} now matches ${matches.length} identical lines. ${why}`, current, matches, store, snapshot.abs);
}
