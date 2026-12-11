/**
 * `edit`: resolve anchors against the file as it is now, apply every edit or
 * none, then answer with a diff that carries fresh anchors.
 */

import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { applyEdits, type EditRange } from "./apply.ts";
import {
	type Encoding,
	type Line,
	NotInGbk,
	assertEditableEncoding,
	assertSizeWithinLimit,
	decodeBytes,
	encodeGbk,
	joinLines,
	statFile,
	textToLines,
	withVirtualEmptyLine,
	writeFileAtomic,
} from "./bytes.ts";
import { renderDiff } from "./diff.ts";
import { ToolError, renderUnknown } from "./errors.ts";
import { displayPath, realPath, resolvePath } from "./paths.ts";
import { EDIT_DESCRIPTION, EDIT_EXAMPLE, EDIT_GUIDELINES, EDIT_SNIPPET, editSchema } from "./prompt.ts";
import { renderHelp } from "./help.ts";
import { indentDrift, renderDrift } from "./indent.ts";
import { withFileLock } from "./lock.ts";
import { COPIED_ROW_PATTERN } from "./protocol.ts";
import { resolveAnchor } from "./resolve.ts";
import type { SnapshotStore } from "./snapshot.ts";
import type { UndoStore } from "./undo.ts";

interface EditItem {
	from: string;
	to?: string;
	text?: string;
	at?: "before" | "after";
}

interface EditParams {
	path: string;
	edits?: EditItem[] | string | EditItem;
	undo?: boolean;
	help?: boolean;
}

const MAX_EDITS = 64;

/**
 * Some models send `edits` as a JSON string or as a single object; the built-in
 * tool tolerates both and so must this one, or those models simply cannot use it.
 */
export function prepareEditArguments(input: unknown): unknown {
	if (!input || typeof input !== "object") return input;
	const args = { ...(input as Record<string, unknown>) };

	if (typeof args.edits === "string") {
		try {
			const parsed = JSON.parse(args.edits);
			if (Array.isArray(parsed)) args.edits = parsed;
			else if (parsed && typeof parsed === "object") args.edits = [parsed];
		} catch {
			// Leave it for schema validation to report.
		}
	} else if (args.edits && typeof args.edits === "object" && !Array.isArray(args.edits)) {
		args.edits = [args.edits];
	}

	if (typeof args.from === "string") {
		const list = Array.isArray(args.edits) ? [...(args.edits as EditItem[])] : [];
		const item: EditItem = { from: args.from };
		if (typeof args.to === "string") item.to = args.to;
		if (typeof args.text === "string") item.text = args.text;
		if (args.at === "before" || args.at === "after") item.at = args.at;
		list.push(item);
		args.edits = list;
		delete args.from;
		delete args.to;
		delete args.text;
		delete args.at;
	}
	return args;
}

function loopKey(edits: EditItem[]): string {
	return JSON.stringify(edits.map((item) => [item.from, item.to ?? null, item.text ?? null, item.at ?? null]));
}

/**
 * Text that cannot be written back, refused before the write rather than after:
 *
 *   - a copied row starts with `tag│`; writing that back stores the anchor as
 *     content, and the next read then shows an anchor inside the file;
 *   - a NUL byte makes the file binary, which `read` itself refuses — so a
 *     write carrying one locks the model out of the file it just edited.
 */
function assertWritableText(items: EditItem[]): void {
	for (const item of items) {
		if (item.text === undefined) continue;
		if (item.text.includes("\u0000")) {
			throw new ToolError("E_BAD_SHAPE", "`text` contains a NUL byte, which would make the file binary.", {
				next: "Remove the NUL; `read` refuses files that contain one.",
			});
		}
		const offender = item.text.split("\n").find((line) => COPIED_ROW_PATTERN.test(line.trimStart()));
		if (offender) {
			throw new ToolError("E_BAD_SHAPE", "`text` still carries a `tag\u2502` prefix.", {
				next: "Send only the content after \u2502, without the anchor.",
				detail: [` ${offender.slice(0, 60)}`],
			});
		}
	}
}

export function createEditTool(snapshots: SnapshotStore, undoRecords: UndoStore) {
	const attempts = new Map<string, { key: string; count: number }>();

	return {
		name: "edit",
		label: "edit",
		description: `${EDIT_DESCRIPTION} Example: ${EDIT_EXAMPLE}`,
		promptSnippet: EDIT_SNIPPET,
		promptGuidelines: EDIT_GUIDELINES,
		parameters: editSchema,
		constrainedSampling: { type: "json_schema" as const, strict: "prefer" as const },
		prepareArguments: prepareEditArguments,
		async execute(
			_toolCallId: string,
			rawParams: EditParams,
			signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: ExtensionContext,
		) {
			const params = prepareEditArguments(rawParams) as EditParams;
			const aborted = () => {
				if (signal?.aborted) throw new Error("Operation aborted");
			};
			if (params.help) {
				return { content: [{ type: "text" as const, text: renderHelp() }], details: { help: true } };
			}

			const requested = resolvePath(params.path, ctx.cwd);
			const display = displayPath(requested, ctx.cwd);
			const abs = await realPath(requested);

			try {
				// In-process queue first (cheap, ordered), then the file lock, which is
				// the one other processes can see. Both must cover the whole
				// read → resolve → write window, not just the write.
				return await withFileMutationQueue(abs, () =>
					withFileLock(abs, async () => {
						aborted();
						if (params.undo) return await undoLast(abs, display, snapshots, undoRecords);

						const snapshot = snapshots.get(abs);
						if (!snapshot) {
							throw new ToolError("E_UNKNOWN", `${display} has no anchors in this session.`, {
								next: `Read ${display} first, then retry with anchors from its rows.`,
							});
						}

						const info = await statEditTarget(abs, display);
						// Same door as `read`: an edit needs the whole file, a decode and a
						// rewrite, so it cannot serve what a read would have refused.
						assertSizeWithinLimit(info.size, display);
						const buffer = await readFile(abs);
						assertEditableEncoding(buffer, display);
						if (buffer.includes(0)) {
							throw new ToolError("E_BAD_SHAPE", `${display} is a binary file.`, {
								next: "Nothing was written; edit it with a binary-safe tool.",
							});
						}

						const decodedBefore = decodeBytes(buffer);
						if (decodedBefore.invalidUtf8) {
							// Two different failures, two different sentences: "it is GBK but
							// one byte pair is non-canonical" is not the same news as "this is
							// not text we can write".
							if (decodedBefore.gbkNote === "round-trip") {
								throw new ToolError("E_ENCODING", `${display} decodes as GBK but would not encode back to the same bytes, so an edit could alter it.`, {
									next: "It likely holds a non-canonical U+3000; convert it to UTF-8 first, then retry.",
								});
							}
							throw new ToolError("E_ENCODING", `${display} is neither UTF-8 nor GBK; an edit would corrupt it.`, {
								next: "Convert it to UTF-8 first (for example `iconv -f GB18030 -t UTF-8`), then retry.",
							});
						}
						const before = decodedBefore.lines;
						const bom = decodedBefore.bom;
						const current = withVirtualEmptyLine(before);

						const items: EditItem[] = Array.isArray(params.edits) ? params.edits : [];
						if (items.length === 0) {
							throw new ToolError("E_BAD_SHAPE", "no `edits` were given.", {
								next: `Pass edits: [{"from": anchor, "text": "..."}] using anchors from ${display}'s rows.`,
							});
						}
						if (items.length > MAX_EDITS) {
							throw new ToolError("E_BAD_SHAPE", `${items.length} edits in one call; the limit is ${MAX_EDITS}.`);
						}
						assertWritableText(items);

						const key = loopKey(items);
						const attempt = attempts.get(abs);
						if (attempt && attempt.key === key && attempt.count >= 2) {
							throw new ToolError("E_LOOP", `the same edit was already sent ${attempt.count + 1} times and changed nothing.`);
						}

						const ranges: EditRange[] = [];
						let omittedDeletes = 0;
						for (const item of items) {
							const from = resolveAnchor(snapshot, current, item.from, snapshots);
							const toTag = item.to ?? item.from;
							const to = toTag === item.from ? from : resolveAnchor(snapshot, current, toTag, snapshots);
							const start = Math.min(from, to);
							const end = Math.max(from, to);
							// `text` absent is the one way this tool shortens a file without
							// the model having asked for it in words, so count it here, in the
							// coordinates the edit itself chose. An explicit `text: ""` says
							// the same thing out loud and is not the case worth interrupting.
							if (item.text === undefined && !item.at) {
								omittedDeletes += Math.max(0, Math.min(end, before.length - 1) - start + 1);
							}
							ranges.push({
								start,
								end,
								newLines: item.text === undefined ? [] : textToLines(item.text),
								at: item.at,
							});
						}

						aborted();
						const after = applyEdits(current, ranges);
						const beforeText = joinLines(before);
						const afterBody = joinLines(after);
						const afterText = bom + afterBody;

						if (beforeText === afterBody) {
							// The count belongs to this exact edit. A different no-op is a
							// different mistake, and inheriting the previous count would
							// report "sent 4 times" on its second attempt.
							const sameEdit = attempt?.key === key ? attempt.count : 0;
							attempts.set(abs, { key, count: sameEdit + 1 });
							throw new ToolError("E_NOOP", `nothing changed in ${display}.`, {
								next: "The content you sent is already there; read the file if you meant a different line.",
							});
						}
						attempts.delete(abs);

						// Render before writing: a write must never succeed and then fail to
						// render. The rows it prints are the rows the snapshot stores, so
						// the anchors in this reply are the ones `put` authorizes.
						const beforeRows = sameTextLines(snapshot.lines, before) ? snapshot.rows : undefined;
						const afterRows = snapshots.rowsFor(abs, after);
						const diff = renderDiff(current, after, afterRows, 1, beforeRows);
						const drift = renderDrift(indentDrift(current, ranges));

						// Encoding is decided before the write attempt: a character the
						// file's encoding cannot hold must not look like a failed write,
						// because a failed write is reported with publication UNKNOWN.
						const bytesToWrite = encodeFor(afterText, decodedBefore.encoding, display);

						aborted();
						try {
							await writeFileAtomic(abs, bytesToWrite, info.mode);
						} catch (error) {
							throw new ToolError("E_IO", `writing ${display} failed: ${(error as Error).message}`, {
								next: "Check the file on disk before retrying; the edit may have landed.",
								detail: [`publication: UNKNOWN`],
							});
						}

						undoRecords.set(abs, { beforeBytes: buffer, afterDigest: digestOf(afterText) });

						snapshots.put({
							abs,
							display,
							lines: after,
							rows: afterRows,
							served: diff.visible,
						});

						const eolNote = eolShiftNote(beforeText, afterText);
						const omitNote = omittedDeletes > 0 ? omittedDeleteNote(omittedDeletes) : "";

						return {
							content: [
								{
									type: "text" as const,
									text: `edited ${display} (-${diff.removed} +${diff.added})\n${diff.text}${omitNote}${eolNote}${drift ? `\n${drift}` : ""}`,
								},
							],
							details: {
								path: display,
								firstChanged: diff.firstChanged,
								added: diff.added,
								removed: diff.removed,
								truncated: diff.truncated,
								publication: "PUBLISHED" as const,
							},
						};
					}),
				);
			} catch (error) {
				if (error instanceof ToolError) throw error;
				if (signal?.aborted) throw error;
				throw new Error(renderUnknown(error));
			}
		},
	};
}

/**
 * The model writes characters; the file holds bytes in whatever encoding it
 * already had. A character GBK cannot represent is refused, never converted:
 * silently switching the file to another encoding would change what every other
 * tool in the session reads back.
 */
function encodeFor(text: string, encoding: Encoding, display: string): Buffer {
	if (encoding === "utf-8") return Buffer.from(text, "utf-8");
	try {
		return encodeGbk(text);
	} catch (error) {
		if (!(error instanceof NotInGbk)) throw error;
		throw new ToolError("E_ENCODING", `${display} is GBK, and ${error.message}.`, {
			next: "Use Chinese or ASCII text, or convert the file to UTF-8 first; nothing was written.",
		});
	}
}

/**
 * Identifies the file content an edit produced, so an undo can refuse when
 * something else has written the file since.
 */
function digestOf(text: string): string {
	return createHash("sha1").update(text, "utf-8").digest("hex");
}

/**
 * Terminators are invisible to the model (`\r` is stripped from every row), so
 * an edit that moves a line from one ending to another has to say so. Both
 * carriage endings count: a lone CR is a terminator too, and a line that became
 * one changed its bytes just as silently as one that became CRLF.
 */
function eolShiftNote(beforeText: string, afterText: string): string {
	const before = eolCounts(beforeText);
	const after = eolCounts(afterText);
	if (before.crlf === after.crlf && before.cr === after.cr) return "";
	const moved = Math.abs(after.crlf - before.crlf) + Math.abs(after.cr - before.cr);
	// Which ending it moved *to*: whichever carriage form grew. When both grow,
	// the message names the commoner one, which is still the honest answer to
	// "why did my bytes change".
	const to = after.cr > before.cr && after.crlf <= before.crlf ? "CR" : after.crlf > before.crlf ? "CRLF" : "LF";
	return `\n${moved} line ending(s) became ${to}`;
}

function eolCounts(text: string): { crlf: number; cr: number } {
	return {
		crlf: (text.match(/\r\n/g) ?? []).length,
		cr: (text.match(/\r(?!\n)/g) ?? []).length,
	};
}

/**
 * A batch whose placement had no `text` at all removes lines without the model
 * ever writing the word "delete", and nothing upstream distinguishes that from a
 * truncated generation. The receipt is where it finds out: this line is printed
 * only when it happens, so the cost is never paid by an ordinary edit.
 */
function omittedDeleteNote(lines: number): string {
	return `\n\`text\` was omitted, so ${lines} line(s) were deleted. If that was not the intent, send undo: true.`;
}

async function statEditTarget(abs: string, display: string) {
	try {
		return await statFile(abs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new ToolError("E_NOT_FOUND", `${display} no longer exists.`, {
				next: "Read it again if it was recreated; nothing was written.",
			});
		}
		throw error;
	}
}

/** Whether two line arrays carry the same text, so anchors built from one fit the other. */
function sameTextLines(a: readonly Line[], b: readonly Line[]): boolean {
	return a.length === b.length && a.every((line, index) => line.text === b[index].text);
}

async function undoLast(
	abs: string,
	display: string,
	snapshots: SnapshotStore,
	undoRecords: UndoStore,
) {
	const record = undoRecords.get(abs);
	if (!record) {
		throw new ToolError("E_BAD_SHAPE", `no edit of ${display} to undo in this session.`);
	}
	const info = await statEditTarget(abs, display);
	assertSizeWithinLimit(info.size, display);
	const buffer = await readFile(abs);
	const current = decodeBytes(buffer);
	const currentText = joinLines(current.lines);
	if (digestOf(current.bom + currentText) !== record.afterDigest) {
		throw new ToolError("E_STALE", `${display} changed since that edit, so undo would overwrite it.`, {
			next: "Read the file and make the opposite edit instead.",
		});
	}
	await writeFileAtomic(abs, record.beforeBytes, info.mode);
	undoRecords.delete(abs);
	const restored: Line[] = decodeBytes(record.beforeBytes).lines;
	const lines = withVirtualEmptyLine(restored);
	snapshots.put({
		abs,
		display,
		lines,
		// Undo restores bytes; it does not show anything. Anchors served before the
		// edit stay valid (they were served, and their content is back), but rows
		// the model never saw must not become editable just because they went
		// through a restore.
		served: [],
	});
	return {
		content: [{ type: "text" as const, text: `undone ${display}` }],
		details: { path: display, publication: "PUBLISHED" as const },
	};
}
