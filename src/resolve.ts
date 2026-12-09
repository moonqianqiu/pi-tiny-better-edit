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
import { type AnchorRow, buildAnchorRows, renderRow } from "./protocol.ts";
import type { FileSnapshot, SnapshotStore } from "./snapshot.ts";

export interface ResolvedAnchor {
	index: number;
	shifted: boolean;
	row: AnchorRow;
}

/** Rows around a line index, for an error that has to show the current state. */
export function windowRows(lines: Line[], index: number, radius = 2): string[] {
	if (lines.length === 0) return [];
	const rows = buildAnchorRows(lines);
	const start = Math.max(0, Math.min(index, lines.length - 1) - radius);
	const end = Math.min(lines.length, start + radius * 2 + 1);
	const out: string[] = [];
	for (let i = start; i < end; i++) out.push(` ${renderRow(rows[i], lines[i].text)}`);
	return out;
}

export function resolveAnchor(
	snapshot: FileSnapshot,
	current: Line[],
	tag: string,
	store: SnapshotStore,
): ResolvedAnchor {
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
		throw new ToolError("E_STALE", `the line at ${tag} changed since you read it.`, {
			detail: windowRows(current, row.index),
		});
	}
	if (matches.length === 1) {
		return { index: matches[0], shifted: true, row };
	}

	// Identical lines exist; the occurrence index disambiguates while the group
	// keeps its size.
	if (matches.length === row.groupCount && row.k < matches.length) {
		return { index: matches[row.k], shifted: matches[row.k] !== row.index, row };
	}

	const candidates = buildAnchorRows(current);
	const detail = matches.slice(0, 5).map((i) => ` ${renderRow(candidates[i], current[i].text)}`);
	if (matches.length > 5) detail.push(` … ${matches.length - 5} more`);
	throw new ToolError("E_AMBIG", `${tag} now matches ${matches.length} identical lines.`, { detail });
}
