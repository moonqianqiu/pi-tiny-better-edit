/**
 * The post-edit view: a small window around the change, with fresh anchors on
 * every row that is still live. This is what makes a second read unnecessary.
 */

import type { Line } from "./bytes.ts";
import { type AnchorRow, buildAnchorRows, clipLine, renderRow } from "./protocol.ts";

const MAX_ROWS = 200;

export interface DiffRender {
	text: string;
	firstChanged: number;
	added: number;
	removed: number;
	/** Post-edit line indexes the diff actually shows; those are the rows the model may anchor on next. */
	visible: number[];
	truncated: boolean;
}

/**
 * `afterRows` is built by the caller and used here as-is: the rows this diff
 * prints are the rows the edit stores, so they must be one build, not two.
 * `beforeRows` is built by the caller too, with the session's tags reserved, so
 * a `-` row shows the tag the model holds and a fresh build cannot print a tag
 * that is still live for another line. A caller that passes nothing (or a short
 * array) gets a build scoped to `scope`: the same file's tags, not another
 * file's, or the `-` row would print an anchor no snapshot ever authorized.
 */
export function renderDiff(
	before: Line[],
	after: Line[],
	afterRows: AnchorRow[],
	context = 1,
	beforeRows?: readonly AnchorRow[],
	scope = "",
): DiffRender {
	let prefix = 0;
	while (prefix < before.length && prefix < after.length && before[prefix].text === after[prefix].text) prefix++;

	let suffix = 0;
	while (
		suffix < before.length - prefix &&
		suffix < after.length - prefix &&
		before[before.length - 1 - suffix].text === after[after.length - 1 - suffix].text
	) {
		suffix++;
	}

	const afterStart = Math.max(0, prefix - context);
	const afterEnd = Math.min(after.length, after.length - suffix + context);

	// `beforeRows` is only usable when it covers the whole file: every printed
	// `-` row indexes it by the line's position in `before`. A snapshot that
	// carries fewer rows than lines (a file that outgrew the anchor space) must
	// fall back to a build, which refuses cleanly if the file is still too large.
	const servedBefore =
		beforeRows && beforeRows.length === before.length ? beforeRows : buildAnchorRows(before, [], [], scope);
	const lines: string[] = [];
	const visible: number[] = [];

	// The cap counts removed and added rows together and is a hard 200. The
	// leading context (at most `context` rows) is exempt: it is what tells the
	// model where the change sits.
	let budget = Math.max(0, MAX_ROWS - (prefix - afterStart));
	let exhausted = false;

	const print = (mark: " " | "-" | "+", index: number, row: AnchorRow, text: string, anchorable: boolean) => {
		lines.push(`${mark} ${renderRow(row, clipLine(text))}`);
		if (anchorable) visible.push(index);
	};
	// Three row printers, one per segment, so a call site never has to pass
	// "which index into which array" alongside two positional booleans.
	const lead = (i: number) => print(" ", i, afterRows[i], after[i].text, true);
	const dead = (i: number) => print("-", i, servedBefore[i], before[i].text, false);
	const live = (i: number) => print("+", i, afterRows[i], after[i].text, true);
	const room = () => {
		if (budget > 0) {
			budget--;
			return true;
		}
		exhausted = true;
		return false;
	};

	for (let i = afterStart; i < prefix; i++) lead(i);
	for (let i = prefix; i < before.length - suffix; i++) {
		if (!room()) break;
		dead(i);
	}
	for (let i = prefix; i < after.length - suffix; i++) {
		if (!room()) break;
		live(i);
	}
	for (let i = after.length - suffix; i < afterEnd; i++) {
		if (!room()) break;
		lead(i);
	}

	if (exhausted) lines.push(`… diff truncated`);

	return {
		text: lines.join("\n"),
		firstChanged: Math.min(prefix + 1, Math.max(1, after.length)),
		added: after.length - prefix - suffix,
		removed: before.length - prefix - suffix,
		visible,
		truncated: exhausted,
	};
}
