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

/** The line indexes a rejection prints around one line. */
function windowIndexes(current: Line[], index: number): number[] {
	const { start, end } = windowRange(current.length, index);
	return Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);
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
	init: { next?: string } = {},
): never {
	const rows = store.adopt(abs, current, indexes);
	const detail = indexes.slice(0, 5).map((i) => ` ${renderRow(rows[i], clipLine(current[i].text))}`);
	if (indexes.length > 5) detail.push(` … ${indexes.length - 5} more`);
	throw new ToolError(code, message, { detail, next: init.next });
}

/**
 * The row a tag was served as, but only when it still indexes the snapshot's own
 * lines. Tags are re-pointed at the current generation's rows by `put`, so this
 * lookup is what lets a range compare "what the model saw" with "what is there".
 */
function servedRow(snapshot: FileSnapshot, rawTag: string): AnchorRow | undefined {
	const row = snapshot.tags.get(normalizeRowAnchor(rawTag));
	return row && snapshot.rows[row.index] === row ? row : undefined;
}

/**
 * Whether this snapshot index is still the row the model was served. A row with
 * no authorized tag is a line that was built (the snapshot covers the file) but
 * never printed to the model: a paginated read leaves exactly those in the gap
 * between its windows.
 */
function servedAt(snapshot: FileSnapshot, index: number): boolean {
	const row = snapshot.rows[index];
	return row !== undefined && snapshot.tags.get(row.tag) === row;
}

/**
 * Resolve a `from`..`to` range. Both endpoints are resolved independently, but a
 * range is more than its ends: every line between them is replaced (or deleted)
 * too. Two things have to hold, and they are not the same thing:
 *
 *   1. the span still holds the content that was there when the model read it
 *      (an inserted, removed or rewritten interior line means it does not);
 *   2. every line of the span was actually served, i.e. carries a tag the model
 *      holds. Reading 1–100, then 201–300, leaves 101–200 in the snapshot but
 *      never in the model's context: a range 1..300 would replace lines it never
 *      saw, which is the one thing this tool exists to prevent.
 *
 * Either failure refuses and hands back the current window, the same fail-closed
 * answer a single endpoint gets when its own line changed.
 *
 * `rewrites` is false for an `at` insertion: the range is then a landmark the new
 * lines sit beside, not text that disappears, and where they go depends only on
 * the endpoint they name — so neither span check applies. Requiring the interior
 * there would refuse a legitimate insertion after a block the model only saw the
 * start and end of, for a reason ("this would replace lines") that is not what
 * the edit does.
 */
export function resolveRange(
	snapshot: FileSnapshot,
	current: Line[],
	rawFrom: string,
	rawTo: string | undefined,
	store: SnapshotStore,
	rewrites = true,
): { start: number; end: number } {
	const from = resolveAnchor(snapshot, current, rawFrom, store);
	const to = rawTo === undefined || rawTo === rawFrom ? from : resolveAnchor(snapshot, current, rawTo, store);
	const start = Math.min(from, to);
	const end = Math.max(from, to);
	if (start === end) return { start, end };
	// An insertion replaces nothing: the new lines sit beside the anchor the edit
	// names, so where the range's interior went does not move them, and there is
	// nothing of it to lose. Both endpoints were resolved above, which is all this
	// edit needs from the snapshot.
	if (!rewrites) return { start, end };

	const fromTag = normalizeRowAnchor(rawFrom);
	const toTag = normalizeRowAnchor(rawTo ?? rawFrom);
	const fromRow = servedRow(snapshot, rawFrom);
	const toRow = servedRow(snapshot, rawTo ?? rawFrom);
	if (!fromRow || !toRow) {
		// The snapshot cannot say what this span held, so it cannot prove the
		// span is unchanged either.
		refuseSpan("", "", 0, current, start, store, snapshot.abs);
	}

	const servedLo = Math.min(fromRow.index, toRow.index);
	const servedHi = Math.max(fromRow.index, toRow.index);
	const served = snapshot.lines.slice(servedLo, servedHi + 1).map((line) => line.text);
	const now = current.slice(start, end + 1).map((line) => line.text);
	if (!(served.length === now.length && served.every((text, i) => text === now[i]))) {
		refuseSpan(fromTag, toTag, served.length, current, start, store, snapshot.abs, served);
	}

	// The span is positionally identical, so `servedLo + j` is the snapshot line
	// behind current line `start + j`. One unserved line is enough: the range
	// replaces all of them, not just the two ends.
	for (let j = 0; j < served.length; j++) {
		if (servedAt(snapshot, servedLo + j)) continue;
		let run = 1;
		while (j + run < served.length && !servedAt(snapshot, servedLo + j + run)) run++;
		refuseUnserved(fromTag, toTag, current, start + j, run, store, snapshot.abs);
	}
	return { start, end };
}

/**
 * The range is unchanged but runs over lines the model was never shown. Point at
 * the first of them and hand that window back with fresh anchors: reading the
 * gap is the whole fix, and one read of it is one call.
 */
function refuseUnserved(
	fromTag: string,
	toTag: string,
	current: Line[],
	at: number,
	count: number,
	store: SnapshotStore,
	abs: string,
): never {
	const indexes = windowIndexes(current, at);
	const lines = count === 1 ? "line" : "lines";
	refuse(
		"E_STALE",
		`the ${fromTag}..${toTag} range covers ${count} ${lines} you were never served, starting at line ${at + 1}.`,
		current,
		indexes,
		store,
		abs,
		{ next: "Read that window with anchors (`offset` takes its first anchor), then retry the range." },
	);
}

/**
 * The range changed inside. Point at the first line that is no longer the one
 * the model saw (or the extra line, when the span grew) so the printed window is
 * where the re-read has to start.
 */
function refuseSpan(
	fromTag: string,
	toTag: string,
	servedLength: number,
	current: Line[],
	start: number,
	store: SnapshotStore,
	abs: string,
	served: readonly string[] = [],
): never {
	let diverged = 0;
	const shared = Math.min(served.length, current.length - start);
	while (diverged < shared && served[diverged] === current[start + diverged].text) diverged++;
	const focus = Math.min(Math.max(0, current.length - 1), start + diverged);
	const indexes = windowIndexes(current, focus);
	const what = fromTag && toTag
		? `the ${servedLength} lines between ${fromTag} and ${toTag} changed since you read them.`
		: "this range cannot be proven unchanged since you read it.";
	refuse("E_STALE", what, current, indexes, store, abs, {
		next: "Read this range again from the row printed below (`offset` takes its anchor), then retry.",
	});
}

export function resolveAnchor(snapshot: FileSnapshot, current: Line[], rawTag: string, store: SnapshotStore): number {
	const tag = normalizeRowAnchor(rawTag);
	const dead = snapshot.dead.get(tag);
	if (dead) {
		// The tag was retired when its line could not be followed across a
		// rebuild. Never let a unique survivor or an at-index text match revive
		// it: that is the same-content, different-physical-line edit this tool
		// exists to refuse.
		const indexes = windowIndexes(current, dead.index);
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
		const indexes = windowIndexes(current, row.index);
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
