/**
 * From an anchor the model was served, to a line index in the file as it is now.
 *
 * Three outcomes:
 *   - the line is where it was            -> use it
 *   - the line moved, content unique      -> silent rebase, zero cost
 *   - the line changed or is now ambiguous -> refuse, and hand back fresh rows
 *
 * The index is the whole answer: `edit` re-reads the line it lands on for the
 * diff, so a match that moved needs no flag of its own — the rebase is silent
 * because nobody downstream would act on knowing it happened.
 */
import type { Line } from "./bytes.ts";
import { ToolError } from "./errors.ts";
import { clipLine, hasSameNeighbours, neighbourKeyAt, normalizeRowAnchor, renderRow } from "./protocol.ts";
import type { AnchorRow } from "./protocol.ts";
import type { FileSnapshot, SnapshotStore } from "./snapshot.ts";


/**
 * Assign every old copy of one text to a distinct current copy, using the
 * neighbours recorded when it was served. A perfect matching is the proof that
 * the group is the same physical group; a partial one is not enough, because
 * the unmatched old copy may have been replaced by a newcomer that now wears
 * its neighbours.
 */
function matchDuplicates(groupRows: AnchorRow[], lines: Line[], indexes: number[]): Map<string, number> | null {
	if (groupRows.length !== indexes.length) return null;
	const currentByNeighbour = new Map<string, number[]>();
	for (const index of indexes) {
		const key = neighbourKeyAt(lines, index);
		const bucket = currentByNeighbour.get(key);
		if (bucket) bucket.push(index);
		else currentByNeighbour.set(key, [index]);
	}
	const oldByNeighbour = new Map<string, AnchorRow[]>();
	for (const row of groupRows) {
		const key = JSON.stringify([row.before, row.after]);
		const bucket = oldByNeighbour.get(key);
		if (bucket) bucket.push(row);
		else oldByNeighbour.set(key, [row]);
	}
	const assigned = new Map<string, number>();
	for (const [key, rows] of oldByNeighbour) {
		const bucket = currentByNeighbour.get(key) ?? [];
		if (bucket.length < rows.length) return null;
		for (let i = 0; i < rows.length; i++) assigned.set(rows[i].tag, bucket[i]);
	}
	return assigned;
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
	const rows = store.adopt(abs, current, indexes);
	const detail = indexes.slice(0, 5).map((i) => ` ${renderRow(rows[i], clipLine(current[i].text))}`);
	if (indexes.length > 5) detail.push(` … ${indexes.length - 5} more`);
	throw new ToolError(code, message, { detail });
}

export function resolveAnchor(snapshot: FileSnapshot, current: Line[], rawTag: string, store: SnapshotStore): number {
	const tag = normalizeRowAnchor(rawTag);
	const dead = snapshot.dead.get(tag);
	if (dead) {
		// The tag was retired when its line could not be followed across a
		// rebuild. Never let a unique survivor or an at-index text match revive
		// it: that is the same-content, different-physical-line edit this tool
		// exists to refuse.
		const { start, end } = windowRange(current.length, dead.index);
		const indexes = Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);
		refuse("E_STALE", `the line at ${tag} changed since you read it.`, current, indexes, store, snapshot.abs);
	}
	const row = snapshot.tags.get(tag);
	if (!row) {
		const foreign = store.findForeign(tag, snapshot.abs);
		if (foreign) {
			throw new ToolError("E_FOREIGN", `${tag} belongs to ${foreign.display}, not ${snapshot.display}.`);
		}
		throw new ToolError("E_UNKNOWN", `${tag} was never served for ${snapshot.display}.`, {
			next: "Read the file again (anchors are on by default) and use a tag from its rows.",
		});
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
	const servedDupes = row.dupes ?? (row.k > 0 ? 2 : 1);
	const wasDuplicate = servedDupes > 1;
	const groupChanged = matches.length !== servedDupes;
	if (wasDuplicate && groupChanged) {
		// A group that changed size cannot be followed by neighbours alone: a
		// copy inserted at the boundary can inherit exactly the old row's
		// neighbours, so any pin would be a guess. Retire the whole group and
		// show the current copies; the model can use the fresh anchors.
		refuse(
			"E_STALE",
			`the duplicate group at ${tag} changed from ${servedDupes} to ${matches.length} lines since you read it.`,
			current,
			matches,
			store,
			snapshot.abs,
		);
	}
	if (!wasDuplicate && matches.length > 1) {
		// A line that was unique when served is easy to follow by content alone,
		// but once the same text appears more than once, a new copy can sit at
		// the old index with the old neighbours. Keep the tag only if the line
		// did not move; otherwise the content no longer identifies it.
		const sameSlot = current[row.index]?.text === row.text && hasSameNeighbours(row, current, row.index);
		if (sameSlot) return row.index;
		refuse(
			"E_AMBIG",
			`${tag} was unique when you read it, but the text now appears ${matches.length} times and the line moved.`,
			current,
			matches,
			store,
			snapshot.abs,
		);
	}
	const atIndex = current[row.index];
	if (atIndex && atIndex.text === row.text && matches.length === 1) {
		// The only copy of this text is still at the same index: at-index and
		// unique-content agree. For duplicates, go through the neighbour check
		// below even when the index happens to hold the same text — a new copy
		// inserted at the old index is not the line the model saw.
		return row.index;
	}
	if (matches.length === 1) {
		// A line that was unique when served may be followed by its content. A
		// duplicate cannot reach this branch: a changed-size group has already
		// refused above. This is the ordinary moved-line rebase.
		return matches[0];
	}

	// Identical lines exist. Match the whole old group to distinct current rows
	// through the neighbours recorded at serve time. A partial match is not
	// enough: if one copy was replaced and a new copy appeared, a single
	// surviving fingerprint could otherwise name the newcomer.
	const groupRows = snapshot.rows.filter((candidate) => candidate.text === row.text);
	const matching = matchDuplicates(groupRows, current, matches);
	if (matching?.has(row.tag)) return matching.get(row.tag)!;
	const why =
		matching === null
			? "Not every copy could be matched to a distinct physical line."
			: "The line you saw was not one of the survivors.";
	refuse("E_AMBIG", `${tag} now matches ${matches.length} identical lines. ${why}`, current, matches, store, snapshot.abs);
}
