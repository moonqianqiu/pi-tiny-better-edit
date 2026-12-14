/**
 * TUI renderers for `read`'s sibling, `edit`.
 *
 * The model-visible content is the receipt in `result.content`: an `edited
 * <path> (-N +M)` summary followed by `-`/`+`/context rows carrying anchors.
 * Pi's built-in edit renderer only understands `details.diff` and exact-text
 * arguments, so without these two functions it draws a title and no body. These
 * renderers only draw that existing receipt; they add no protocol and never
 * change what the model sees.
 *
 * They deliberately have no expanded/collapsed policy: Pi's native edit shows
 * its full diff in both states, and compact-tools owns row density when
 * installed. The default shell supplies the background and horizontal padding.
 */

import { pathToFileURL } from "node:url";
import type { AgentToolResult, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { getCapabilities, hyperlink, Text, type Component } from "@earendil-works/pi-tui";
import { resolvePath, shortenHomePath } from "./paths.ts";
import { ANCHOR_LENGTH, SEP } from "./protocol.ts";

type EditArgs = { path?: unknown };
/** The part of `ToolRenderContext` these two pure renderers read. */
type RenderContext = { cwd: string; argsComplete: boolean; isError: boolean };

/** Nothing to draw. `Text("")` can still occupy a row; this occupies none. */
const ZERO: Component = {
	render: () => [],
	invalidate: () => {},
};

const SUMMARY = /^edited .+ \(-\d+ \+\d+\)$/;
const TAG_PREFIX_LENGTH = ANCHOR_LENGTH + 1;

function receiptText(result: AgentToolResult<unknown>): string {
	return result.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** The row part after the mark: `tag│content`, or something the diff appends. */
function paintRow(mark: string, rest: string, token: "toolDiffRemoved" | "toolDiffAdded" | "toolDiffContext", theme: Theme): string {
	const tag = rest.slice(0, TAG_PREFIX_LENGTH);
	if (tag.length === TAG_PREFIX_LENGTH && tag.endsWith(SEP)) {
		return theme.fg(token, mark) + theme.fg("dim", tag) + theme.fg(token, rest.slice(TAG_PREFIX_LENGTH));
	}
	return theme.fg(token, mark + rest);
}

function paintLine(line: string, theme: Theme): string {
	const mark = line.slice(0, 1);
	if (mark === "-" || mark === "+") {
		return paintRow(line.slice(0, 2), line.slice(2), mark === "-" ? "toolDiffRemoved" : "toolDiffAdded", theme);
	}
	if (line.startsWith("  ")) return paintRow("  ", line.slice(2), "toolDiffContext", theme);
	return theme.fg("toolDiffContext", line);
}

export function renderEditCall(args: EditArgs, theme: Theme, context: RenderContext): Component {
	// Argument deltas can arrive in fragments; native edit shows plain "..." until
	// the path settles, never a half-streamed path.
	const settledPath =
		typeof args?.path === "string" && args.path.length > 0 && context.argsComplete ? args.path : undefined;
	const styled =
		settledPath === undefined ? theme.fg("toolOutput", "...") : theme.fg("accent", shortenHomePath(settledPath));
	const linked =
		settledPath !== undefined && getCapabilities().hyperlinks
			? hyperlink(styled, pathToFileURL(resolvePath(settledPath, context.cwd)).href)
			: styled;
	return new Text(`${theme.fg("toolTitle", theme.bold("edit"))} ${linked}`, 0, 0);
}

export function renderEditResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: RenderContext,
): Component {
	if (options.isPartial) return ZERO;
	const text = receiptText(result);
	if (text.trim().length === 0) return ZERO;
	if (context.isError) return new Text(`\n${theme.fg("error", text)}`, 0, 0);

	const lines = text.split("\n");
	const body = lines.slice(1);
	// Only a receipt whose first line is the summary and which has a changed row
	// may drop the summary. Help and undo can contain `- ` rows of their own; a
	// context-only receipt has no changed row to carry.
	const isDiffReceipt =
		SUMMARY.test(lines[0]) && body.some((line) => line.startsWith("- ") || line.startsWith("+ "));
	if (!isDiffReceipt) return new Text(`\n${theme.fg("toolOutput", text)}`, 0, 0);

	return new Text(`\n${body.map((line) => paintLine(line, theme)).join("\n")}`, 0, 0);
}
