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
 */
export function renderDiff(before: Line[], after: Line[], afterRows: AnchorRow[], context = 1): DiffRender {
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

	const beforeRows = buildAnchorRows(before);
	const lines: string[] = [];
	const visible: number[] = [];

	// The cap counts removed and added rows together, and it is a hard 200: the
	// leading context (at most `context` rows) is exempt because it is what tells
	// the model where the change sits, everything else shares what is left.
	const leading = prefix - afterStart;
	const removed = Math.max(0, before.length - suffix - prefix);
	const added = Math.max(0, after.length - suffix - prefix);
	const trailing = Math.max(0, afterEnd - (after.length - suffix));
	let room = Math.max(0, MAX_ROWS - leading);
	let printed = 0;

	const emit = (mark: " " | "-" | "+", index: number, row: AnchorRow, text: string, anchorable: boolean, counts: boolean) => {
		if (counts) {
			if (room <= 0) return false;
			room--;
			printed++;
		}
		lines.push(`${mark} ${renderRow(row, clipLine(text))}`);
		if (anchorable) visible.push(index);
		return true;
	};

	for (let i = afterStart; i < prefix; i++) emit(" ", i, afterRows[i], after[i].text, true, false);
	for (let i = prefix; i < before.length - suffix; i++) if (!emit("-", i, beforeRows[i], before[i].text, false, true)) break;
	for (let i = prefix; i < after.length - suffix; i++) if (!emit("+", i, afterRows[i], after[i].text, true, true)) break;
	for (let i = after.length - suffix; i < afterEnd; i++) if (!emit(" ", i, afterRows[i], after[i].text, true, true)) break;

	const truncated = printed < removed + added + trailing;
	if (truncated) lines.push(`… diff truncated`);

	return {
		text: lines.join("\n"),
		firstChanged: Math.min(prefix + 1, Math.max(1, after.length)),
		added: after.length - prefix - suffix,
		removed: before.length - prefix - suffix,
		visible,
		truncated,
	};
}
