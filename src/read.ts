/**
 * `read`: serve lines as HASH│content and remember exactly what was served.
 *
 * Behaviour follows the built-in tool where it matters to the model: path
 * normalisation, 1-based offset, the 2000-line / 50KB cap with its continuation
 * hint, image attachments, and the "beyond end of file" message.
 */

import {
	type ExtensionContext,
	convertToPng,
	detectSupportedImageMimeTypeFromFile,
	formatDimensionNote,
	resizeImage,
} from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { asFlag } from "./args.ts";
import { assertEditableEncoding, assertSizeWithinLimit, decodeBytes, statFile, withVirtualEmptyLine } from "./bytes.ts";
import { ToolError, renderUnknown } from "./errors.ts";
import { renderHelp } from "./help.ts";
import { displayPath, realPath, resolvePath } from "./paths.ts";
import { READ_DESCRIPTION, READ_GUIDELINES, READ_SNIPPET, readSchema } from "./prompt.ts";
import { ANCHOR_SPACE, type AnchorRow, clipLine, normalizeRowAnchor, renderRow } from "./protocol.ts";
import type { SnapshotStore } from "./snapshot.ts";

const MAX_LINES = 2000;
const MAX_PAGE_BYTES = 50 * 1024;

export type ReadBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Formats every provider takes inline; anything else is transcoded first. */
const INLINE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** What `read` needs from the tool context: where it is, and what is looking. */
type ReadContext = Pick<ExtensionContext, "cwd" | "model">;
type Model = ReadContext["model"];

export interface ReadOutcome {
	blocks: ReadBlock[];
	lines: number;
	/** Set when an image went to a model that cannot read one. */
	imageUnsupportedByModel?: string;
}

/** What the model gets when there is an image it cannot be shown. */
function notShown(display: string, mimeType: string, why: string): ReadBlock[] {
	return [{ type: "text", text: `Read image file [${display}] [${mimeType}]\n[Not shown: ${why}]` }];
}

/**
 * The image half of `read`. A picture that arrives at 4000px burns tokens on
 * detail the model cannot use, and one the provider rejects costs a whole turn,
 * so this mirrors the built-in path: transcode what has to be transcoded, fit
 * the image to the model's limits, and say what was changed.
 */
async function imageBlocks(buffer: Buffer, mimeType: string, display: string, model: Model): Promise<ReadBlock[]> {
	let bytes: Uint8Array = buffer;
	let mime = mimeType;
	let convertedFrom: string | undefined;
	if (!INLINE_MIME.has(mimeType)) {
		// BMP sniffs as an image but no provider accepts it inline.
		const png = await convertToPng(buffer.toString("base64"), mimeType);
		if (!png) return notShown(display, mimeType, "no inline format for it.");
		bytes = Buffer.from(png.data, "base64");
		mime = png.mimeType;
		convertedFrom = mimeType;
	}

	const resized = await resizeImage(bytes, mime, model?.inputLimits?.images?.resize);
	// Either the image cannot be squeezed under the limit or the resizer is
	// unavailable. Sending the original would exceed the very limit that failed.
	if (!resized) return notShown(display, mime, "it could not be resized under the inline limit.");

	const hints: string[] = [];
	if (convertedFrom) hints.push(`[Image converted from ${convertedFrom} to ${resized.mimeType}.]`);
	const dimension = formatDimensionNote(resized);
	if (dimension) hints.push(dimension);
	return [
		{ type: "text", text: [`Read image file [${display}] [${resized.mimeType}]`, ...hints].join("\n") },
		{ type: "image", data: resized.data, mimeType: resized.mimeType },
	];
}

/** `1 line` / `2 lines`, so counts read as sentences in every message. */
function linesLabel(count: number): string {
	return `${count} ${count === 1 ? "line" : "lines"}`;
}

/**
 * A number sent as a string — the shape a client that serialises numbers sends:
 * `"10"`. Only decimal digits with an optional fraction have one reading; the
 * sign is allowed here because `limit` uses it (that many lines off the end).
 */
function quotedCount(value: string): number | undefined {
	const trimmed = value.trim();
	if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
	const count = Number(trimmed);
	return Number.isFinite(count) ? count : undefined;
}

/**
 * A quoted 1-based line. The schema accepts a number or an anchor string, and a
 * client that treats `number | string` as "string" turns `2` into `"2"`. A 1- or
 * 2-character string can never be an anchor at all; a 3-character one is looked
 * up as an anchor first, so only "no such anchor" (or one retired in this file,
 * which the number fallback must not revive) reaches this fallback. Anything
 * that is not a whole number (`"12x"`, `"2 3"`) stays on the anchor path, and so
 * does a leading minus: a sign is a `limit` reading, never a line.
 */
function quotedLine(offset: string): number | undefined {
	if (offset.trim().startsWith("-")) return undefined;
	return quotedCount(offset);
}

/**
 * A cancelled call stops here instead of reading a page nobody asked for. The
 * built-in read rejects on entry and again after each await; this tool replaces
 * it, so it has to do the same — with the check after the awaits, never from
 * inside an abort listener (nothing here holds a file lock, but the same order
 * keeps both tools honest).
 */
function aborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

/**
 * `offset` as the client sent it: a line number, a quoted number or a tag, or
 * something the schema never allowed (`true`, `[2]`, `{}`, NaN). The last kind
 * is refused here, before any row is built — checked later, a file past the
 * anchor space would report "too large to anchor" about a request whose actual
 * mistake was the field, and pay a whole anchor build to say it. `null` counts
 * as "not sent" (clients use it for an empty field, and 0.5.0 did the same).
 */
function assertAddressShape(offset: unknown): void {
	if (offset === undefined || offset === null) return;
	if (typeof offset === "string") {
		if (offset.trim().length === 0) {
			throw new ToolError("E_BAD_SHAPE", "`offset` is an empty string; give a line number or an anchor.", {
				next: "Pass a JSON number for a line, a 3-character tag from the rows, or omit `offset` to start at line 1.",
			});
		}
		return;
	}
	if (typeof offset === "number" && Number.isFinite(offset)) return;
	throw new ToolError("E_BAD_SHAPE", "`offset` must be a line number or an anchor.", {
		next: "Pass a JSON number for a line, or a 3-character tag from the rows (a pasted row works too).",
	});
}

async function readFileAsRows(
	rawPath: string,
	offset: number | string | undefined,
	limit: number | string | undefined,
	anchors: boolean,
	ctx: ReadContext,
	snapshots: SnapshotStore,
	signal: AbortSignal | undefined,
): Promise<ReadOutcome> {
	const cwd = ctx.cwd;
	const given = resolvePath(rawPath, cwd);
	const display = displayPath(given, cwd);
	const abs = await realPath(given);
	aborted(signal);

	const info = await statFile(abs, display).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") throw new ToolError("E_NOT_FOUND", `${display} does not exist.`);
		throw error;
	});
	aborted(signal);
	assertAddressShape(offset);
	assertSizeWithinLimit(info.size, display);

	const mimeType = await detectSupportedImageMimeTypeFromFile(abs).catch(() => undefined);
	aborted(signal);
	if (mimeType) {
		const imageBytes = await readFile(abs);
		aborted(signal);
		const blocks = await imageBlocks(imageBytes, mimeType, display, ctx.model);
		aborted(signal);
		const unsupported = ctx.model && !ctx.model.input.includes("image") ? ctx.model.id : undefined;
		return { blocks, lines: 0, imageUnsupportedByModel: unsupported };
	}

	const buffer = await readFile(abs);
	aborted(signal);
	assertEditableEncoding(buffer, display);
	if (buffer.includes(0)) {
		throw new ToolError("E_BAD_SHAPE", `${display} is a binary file.`, {
			next: "Use a shell tool (sed/head, or PowerShell Get-Content) if you need bytes from it.",
		});
	}

	const decoded = decodeBytes(buffer);
	const empty = decoded.lines.length === 0;
	const lines = withVirtualEmptyLine(decoded.lines);
	// A plain read with a line offset needs no rows to print, and a file beyond
	// the anchor space cannot build them. Anchored reads, and plain reads that
	// start at an anchor, still need the rows — the first to print tags, the second
	// to find one. A quoted line number is a line, not an anchor attempt, so it
	// does not force the build either. On smaller files the rows are built even
	// when nothing is served: they are the previous generation the next rebuild
	// pins, and dropping them would let a colliding line take a tag the model
	// already holds.
	//
	// A plain read is the escape hatch, including when the file is small but its
	// historical tag pool is full and a changed line cannot get a new tag. In
	// that case, print the page and leave the old snapshot untouched: failing the
	// read would take away the only way to inspect the file.
	let rows: AnchorRow[] = [];
	let refreshSnapshot = true;
	// A quoted number is a line, not an anchor attempt: on a file past the anchor
	// space it must not force the row build that only an anchor lookup needs, or
	// the plain-read escape hatch would stay closed for exactly the clients that
	// serialise numbers as strings.
	const quoted = typeof offset === "string" ? quotedLine(offset) : undefined;
	const needsRows = anchors || (typeof offset === "string" && quoted === undefined) || lines.length <= ANCHOR_SPACE;
	if (needsRows) {
		try {
			rows = snapshots.rowsFor(abs, lines);
		} catch (error) {
			const plainNumeric = !anchors && (typeof offset !== "string" || quoted !== undefined);
			if (!(error instanceof ToolError) || error.code !== "E_TOO_LARGE") throw error;
			if (!plainNumeric) {
				// `read` has an escape hatch `edit` does not: the same page without
				// anchors. Saying "use another tool" would send the model away from
				// the one call that still works. When the flag is already off, the
				// only thing left to fix is the offset; repeating "anchors: false"
				// would tell the model to do what it just did.
				throw new ToolError("E_TOO_LARGE", error.message.split("\n")[0].replace(/^E_TOO_LARGE: /, ""), {
					next: anchors
						? "Read it with `anchors: false` and an integer `offset` (a line number) to see the page; editing by anchor needs a file this tool can anchor."
						: "That offset is not a line number, and this file is too large to anchor. Pass an integer `offset` (a line number) to see the page.",
				});
			}
			// Do not `put` rows: [] below. That would revoke every tag the model
			// already holds for this file, including tags for lines that are still
			// present. The page is still readable; the next anchored read can try
			// again once the file is small enough.
			refreshSnapshot = false;
		}
	}

	let start = 0;
	// The field's shape is settled above, before any row is built; what is left
	// here is what the value means.
	// A retired tag must not fall through to the number fallback: `"059"` was an
	// address whose line changed, and reading it as line 59 would serve a window
	// the model never asked for. Before 0.4.1 every string got E_UNKNOWN here.
	const retired = typeof offset === "string" ? snapshots.get(abs)?.dead.has(normalizeRowAnchor(offset)) : false;
	if (typeof offset === "string") {
		// A pasted row is "tag│content"; only the tag part is the anchor.
		const anchor = normalizeRowAnchor(offset);
		const row = rows.find((candidate) => candidate.tag === anchor);
		if (row) {
			start = row.index;
		} else {
			// A foreign anchor is named before a quoted number is read as a line:
			// `"123"` may be another file's tag, and "wrong file" is the more useful
			// news than silently serving line 123.
			const foreign = snapshots.findForeign(anchor, abs);
			if (foreign) {
				throw new ToolError("E_FOREIGN", `${anchor} belongs to ${foreign.display}, not ${display}.`);
			}
			const line = quotedLine(offset);
			if (line === undefined || retired) {
				throw new ToolError("E_UNKNOWN", `${anchor} is not an anchor of ${display}.`, {
					next: "Read the file again (anchors are on by default) and use a 3-character anchor from its rows; pass a JSON number for a line offset.",
				});
			}
			start = Math.max(0, Math.floor(line) - 1);
		}
	} else if (typeof offset === "number" && Number.isFinite(offset)) {
		start = Math.max(0, Math.floor(offset) - 1);
	}
	if (start >= lines.length) {
		throw new ToolError("E_BAD_SHAPE", `offset ${offset} is beyond end of file (${linesLabel(empty ? 0 : lines.length)} total).`, {
			next: "Read without an offset, or use a line inside the file.",
		});
	}

	// `limit` follows Array.prototype.slice, like the built-in tool: a negative
	// number leaves that many lines off the end. Any result of zero rows is
	// refused rather than served as an empty page — `lines 1-0 of 3`, or
	// `lines 5-4 of 5` with a hint to continue at the line you just asked for,
	// is a round trip that teaches nothing.
	let requested: number;
	if (limit === undefined) {
		requested = lines.length - start;
	} else {
		if (typeof limit === "string" && limit.trim().length === 0) {
			throw new ToolError("E_BAD_SHAPE", "`limit` is an empty string; pass a number of lines, or omit it.", {
				next: "Pass a positive number of lines, or omit `limit` to read to the end.",
			});
		}
		// A number sent as a string has one reading, so it is taken; anything else
		// keeps its own text and is named as it arrived ("limit true is not a
		// number of lines", not "limit 10 is not a number").
		const count = typeof limit === "string" ? quotedCount(limit) : limit;
		if (count === undefined || !Number.isFinite(count)) {
			throw new ToolError("E_BAD_SHAPE", `limit ${limit} is not a number of lines.`, {
				next: "Pass a positive number of lines, or a negative one to leave that many off the end.",
			});
		}
		const remaining = lines.length - start;
		requested = count < 0 ? remaining + Math.floor(count) : Math.floor(count);
	}
	if (requested <= 0) {
		throw new ToolError(
			"E_BAD_SHAPE",
			`limit ${limit} from offset ${offset ?? 1} would serve no lines (${linesLabel(empty ? 0 : lines.length)} total).`,
			{ next: "Pass a limit that leaves at least one line, or read without a limit." },
		);
	}
	const end = Math.min(lines.length, start + requested);

	const served: string[] = [];
	let bytes = 0;
	let shown = 0;
	let cutBy: "lines" | "bytes" | undefined;
	// `anchors: false` is the built-in's shape: content and nothing else. It exists
	// for the read where nothing will be edited — understanding a project, checking
	// what a file does — because a third of an anchored read is an address the model
	// never uses. The rows it prints are not served, so they cannot be edited; the
	// model re-reads the lines it wants with anchors (the default) when it does.
	//
	// An empty file has nothing to print this way: its single row exists to carry an
	// anchor, and there is none.
	const showRows = anchors || !empty;
	for (let i = start; i < end && showRows; i++) {
		const line = lines[i];
		const rendered = anchors ? renderRow(rows[i], clipLine(line.text)) : clipLine(line.text);
		const cost = Buffer.byteLength(rendered, "utf-8") + 1;
		if (shown >= MAX_LINES) {
			cutBy = "lines";
			break;
		}
		// The first row is always shown, even if it alone is bigger than the window.
		if (shown > 0 && bytes + cost > MAX_PAGE_BYTES) {
			cutBy = "bytes";
			break;
		}
		served.push(rendered);
		bytes += cost;
		shown++;
	}

	const total = lines.length;
	const range =
		!empty && start === 0 && shown === total
			? linesLabel(total)
			: `lines ${start + 1}-${start + shown} of ${total}`;
	// The flag is how the model learns the file is not UTF-8: it costs nothing
	// when the file is UTF-8, and it is the only warning before an edit tries to
	// write a character GBK has no bytes for. "no emoji" is 3 more tokens on a
	// GBK read and saves a ~2,000-token turn the first time it is right.
	const flags = `${decoded.bom ? " · BOM" : ""}${
		decoded.invalidUtf8 ? " · not UTF-8" : decoded.encoding === "gbk" ? " · GBK, no emoji" : ""
	}${anchors ? "" : " · no anchors"}`;
	const header = `${display} · ${empty ? "empty" : range}${flags}`;

	const chunks: string[] = [header, ...served];
	// `empty` is excluded because a plain read of an empty file prints no rows at
	// all — there is no page 1-0 to report.
	if (!empty && start + shown < total) {
		const reason = cutBy === "bytes" ? ` (${Math.round(MAX_PAGE_BYTES / 1024)}KB limit)` : "";
		chunks.push(
			"",
			`[Showing lines ${start + 1}-${start + shown} of ${total}${reason}. Use offset=${start + shown + 1} to continue.]`,
		);
	}

	if (refreshSnapshot) {
		snapshots.put({
			abs,
			display,
			lines,
			rows,
			// A plain read serves nothing: printed rows without a tag are not addresses,
			// and authorization has to follow what the model can actually name.
			served: anchors ? Array.from({ length: shown }, (_, i) => start + i) : [],
			// No rows here means the file is past the anchor space, not empty: the
			// tags the model already holds still name their lines.
			keepPreviousTags: rows.length === 0,
		});
	}

	return { blocks: [{ type: "text", text: chunks.join("\n") }], lines: total };
}

export function createReadTool(snapshots: SnapshotStore) {
	return {
		name: "read",
		label: "read",
		description: READ_DESCRIPTION,
		promptSnippet: READ_SNIPPET,
		promptGuidelines: READ_GUIDELINES,
		parameters: readSchema,
		constrainedSampling: { type: "json_schema" as const, strict: "prefer" as const },
		async execute(
			_toolCallId: string,
			params: { path: string; offset?: number | string | null; limit?: number | string | null; anchors?: boolean; help?: boolean },
			signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: ExtensionContext,
		) {
			aborted(signal);
			if (asFlag(params.help) === true) {
				return { content: [{ type: "text" as const, text: renderHelp() }], details: { help: true } };
			}
			if (typeof params.path !== "string" || params.path.length === 0) {
				throw new ToolError("E_BAD_SHAPE", "`path` must be a non-empty string.");
			}
			let outcome: ReadOutcome;
			try {
				outcome = await readFileAsRows(
					params.path,
					params.offset ?? undefined,
					params.limit ?? undefined,
					asFlag(params.anchors) !== false,
					ctx,
					snapshots,
					signal,
				);
			} catch (error) {
				if (error instanceof ToolError || signal?.aborted) throw error;
				throw new Error(renderUnknown(error));
			}
			const unsupported = outcome.imageUnsupportedByModel;
			return {
				content: outcome.blocks,
				details: unsupported ? { lines: outcome.lines, imageUnsupportedByModel: unsupported } : { lines: outcome.lines },
			};
		},
	};
}
