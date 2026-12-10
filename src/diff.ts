/**
 * The post-edit view: a small window around the change, with fresh anchors on
 * every row that is still live. This is what makes a second read unnecessary.
 */

import type { Line } from "./bytes.ts";
import { type AnchorRow, buildAnchorRows, renderRow } from "./protocol.ts";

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

	let shown = 0;
	for (let i = afterStart; i < prefix; i++) {
		lines.push(`  ${renderRow(afterRows[i], after[i].text)}`);
		visible.push(i);
		shown++;
	}
	for (let i = prefix; i < before.length - suffix; i++) {
		if (shown++ > MAX_ROWS) break;
		lines.push(`- ${renderRow(beforeRows[i], before[i].text)}`);
	}
	for (let i = prefix; i < after.length - suffix; i++) {
		if (shown++ > MAX_ROWS) break;
		lines.push(`+ ${renderRow(afterRows[i], after[i].text)}`);
		visible.push(i);
	}
	for (let i = after.length - suffix; i < afterEnd; i++) {
		if (shown++ > MAX_ROWS) break;
		lines.push(`  ${renderRow(afterRows[i], after[i].text)}`);
		visible.push(i);
	}

	const truncated = shown > MAX_ROWS;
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
