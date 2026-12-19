/**
 * `edit`: resolve anchors against the file as it is now, apply every edit or
 * none, then answer with a diff that carries fresh anchors.
 */

import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { type EolShift, applyEditsTracked, type EditRange } from "./apply.ts";
import {
	type Encoding,
	type Eol,
	type Line,
	NotInGbk,
	assertEditableEncoding,
	assertSizeWithinLimit,
	decodeBytes,
	encodeGbk,
	joinLines,
	loneSurrogateAt,
	statFile,
	textToLines,
	withVirtualEmptyLine,
	writeFileAtomic,
} from "./bytes.ts";
import { asFlag } from "./args.ts";
import { renderDiff } from "./diff.ts";
import { renderEditCall, renderEditResult } from "./render.ts";
import { ToolError, renderUnknown } from "./errors.ts";
import { displayPath, realPath, resolvePath } from "./paths.ts";
import { EDIT_DESCRIPTION, EDIT_EXAMPLE, EDIT_GUIDELINES, EDIT_SNIPPET, editSchema } from "./prompt.ts";
import { renderHelp } from "./help.ts";
import { indentDrift, renderDrift } from "./indent.ts";
import { withFileLock } from "./lock.ts";
import { COPIED_ROW_PATTERN } from "./protocol.ts";
import { resolveRange } from "./resolve.ts";
import type { FileSnapshot, SnapshotStore } from "./snapshot.ts";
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

	// The flat shape is the *only* shape when no non-empty `edits` array came with
	// it. A `from` of the wrong type still has to reach `assertEditItems`: dropping
	// it here would answer "no edits were given" about a call that gave one. A
	// top-level `from` sent beside a non-empty `edits` array is such a call too: it
	// becomes one more item so the shape check names it instead of letting the
	// array win silently.
	if (args.from !== undefined) {
		const list: unknown[] = Array.isArray(args.edits) ? [...args.edits] : [];
		// Values travel as the client sent them; `assertEditItems` is the one place
		// that decides what each field may be. Filtering by type here would answer
		// the wrong question: `text: null` dropped on the floor reads as a delete,
		// `to: 5` as a single-line replacement, `at: "inside"` as a rewrite — writes
		// the model never asked for, made out of the mistake the check exists to
		// name.
		const item: Record<string, unknown> = { from: args.from };
		if (args.to !== undefined) item.to = args.to;
		if (args.text !== undefined) item.text = args.text;
		if (args.at !== undefined) item.at = args.at;
		list.push(item);
		args.edits = list;
		delete args.from;
		delete args.to;
		delete args.text;
		delete args.at;
	}
	return args;
}

/**
 * Runtime shape check for `edits`. The schema is advisory for some clients and
 * `prepareEditArguments` deliberately accepts a JSON string or a single object;
 * without this, `edits: [null]` becomes a TypeError rendered as E_IO, and
 * `at: "inside"` is silently treated as a replacement by `applyEdits`.
 */
function assertEditItems(items: unknown[]): asserts items is EditItem[] {
	// A number where an anchor belongs is almost always the same mistake — a
	// line number, taken from a plain read or from `offset`'s habit — and the
	// generic "must be a string" leaves the model nowhere to go. Anchors are
	// 3-character tags; the hint says so.
	const lineNumberHint = { next: "Read the file with anchors (on by default) and use a 3-character tag from its rows." };
	for (const [index, item] of items.entries()) {
		const label = `edit ${index + 1}`;
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			throw new ToolError("E_BAD_SHAPE", `${label} is not an object.`, {
				next: 'Pass edits: [{"from": anchor, "text": "..."}].',
			});
		}
		const value = item as Record<string, unknown>;
		if (typeof value.from !== "string" || value.from.trim().length === 0) {
			throw new ToolError(
				"E_BAD_SHAPE",
				typeof value.from === "number"
					? `${label}.from is a line number; anchors are the 3-character tags from the rows.`
					: `${label}.from must be a non-empty anchor string.`,
				typeof value.from === "number" ? lineNumberHint : undefined,
			);
		}
		if (value.to !== undefined && (typeof value.to !== "string" || value.to.trim().length === 0)) {
			throw new ToolError(
				"E_BAD_SHAPE",
				typeof value.to === "number"
					? `${label}.to is a line number; anchors are the 3-character tags from the rows.`
					: `${label}.to must be a non-empty anchor string when present.`,
				typeof value.to === "number" ? lineNumberHint : undefined,
			);
		}
		if (value.text !== undefined && typeof value.text !== "string") {
			// `null` is JSON's "nothing here", and it used to be filtered out of the
			// flat shape and read as an omitted `text` — the one shape that deletes a
			// line. The refusal says how to delete on purpose, so a retry does not
			// carry the same value the check exists to name.
			throw new ToolError("E_BAD_SHAPE", `${label}.text must be a string when present.`, {
				next:
					value.text === null
						? "To delete the line, omit `text` entirely; `null` is not read as a delete."
						: "Send the replacement text as a string, or omit `text` to delete the line.",
			});
		}
		if (value.at !== undefined && value.at !== "before" && value.at !== "after") {
			throw new ToolError("E_BAD_SHAPE", `${label}.at must be "before" or "after" when present.`);
		}
	}
}

function loopKey(edits: EditItem[]): string {
	return JSON.stringify(edits.map((item) => [item.from, item.to ?? null, item.text ?? null, item.at ?? null]));
}

/**
 * Text that cannot be written back, refused before the write rather than after:
 *
 *   - a lone UTF-16 surrogate has no bytes in either encoding: UTF-8 would
 *     store U+FFFD instead of the character the model meant, and GBK has no
 *     mapping at all;
 *   - a copied row starts with `tag│`; writing that back stores the anchor as
 *     content, and the next read then shows an anchor inside the file;
 *   - a NUL byte makes the file binary, which `read` itself refuses — so a
 *     write carrying one locks the model out of the file it just edited.
 */
function assertWritableText(items: EditItem[]): void {
	for (const item of items) {
		if (item.text === undefined) continue;
		const lone = loneSurrogateAt(item.text);
		if (lone !== -1) {
			throw new ToolError("E_BAD_SHAPE", "`text` carries an unpaired UTF-16 surrogate, which no encoding can store.", {
				next: "Send a complete character (a valid pair, or a plain code point) instead; a lone surrogate would be written as U+FFFD.",
				detail: [` U+${item.text.charCodeAt(lone).toString(16).toUpperCase().padStart(4, "0")} at index ${lone}`],
			});
		}
		if (item.text.includes("\u0000")) {
			throw new ToolError("E_BAD_SHAPE", "`text` contains a NUL byte, which would make the file binary.", {
				next: "Remove the NUL; `read` refuses files that contain one.",
			});
		}
		const offender = textToLines(item.text)
			.map((line) => line.trimStart().replace(/^[+-]\s+/, ""))
			.find((line) => COPIED_ROW_PATTERN.test(line));
		if (offender) {
			throw new ToolError("E_BAD_SHAPE", "`text` still carries a `tag\u2502` prefix.", {
				next: "Send only the content after \u2502, without the anchor.",
				detail: [` ${offender.slice(0, 60)}`],
			});
		}
	}
}

/**
 * `undo` is the one flag that decides a write on its own, so an unreadable
 * spelling is refused rather than read as "not undo": `undo: "yes"` used to be
 * truthy in the old code and revert the last edit, and after `asFlag` it would
 * have fallen through and applied the edits instead. Both are writes the caller
 * did not ask for; naming the bad value is the only answer that does neither.
 */
function readUndoFlag(value: unknown): boolean {
	const flag = asFlag(value);
	if (flag === undefined || flag === null) return false;
	if (typeof flag !== "boolean") {
		throw new ToolError("E_BAD_SHAPE", "`undo` must be true or false.", {
			next: "Send `undo: true` to undo the last edit, or omit it; `true`/`false` and `1`/`0` are read as the flag, also as strings.",
		});
	}
	return flag;
}

/**
 * Whether this call carries a non-empty `edits`, in any of the shapes a client
 * can send it: an array, a JSON string, or a single object (`prepareEditArguments`
 * has already unwrapped the last two where it could).
 */
function givenEdits(edits: unknown): boolean {
	if (Array.isArray(edits)) return edits.length > 0;
	if (typeof edits === "string") return edits.trim().length > 0;
	return edits != null;
}

export function createEditTool(snapshots: SnapshotStore, undoRecords: UndoStore) {
	// The snapshot an attempt was made against: a read builds a new snapshot, so
	// checking the line again and retrying starts a fresh count instead of
	// inheriting a loop verdict from the older view.
	const attempts = new Map<string, { key: string; count: number; snapshot: FileSnapshot }>();

	return {
		name: "edit",
		label: "edit",
		description: `${EDIT_DESCRIPTION} Example: ${EDIT_EXAMPLE}`,
		promptSnippet: EDIT_SNIPPET,
		promptGuidelines: EDIT_GUIDELINES,
		parameters: editSchema,
		constrainedSampling: { type: "json_schema" as const, strict: "prefer" as const },
		prepareArguments: prepareEditArguments,
		renderCall: renderEditCall,
		renderResult: renderEditResult,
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
			// The built-in rejects a cancelled call before it reads the file; without
			// this, a cancelled edit still waited for the mutation queue and the file
			// lock before noticing. Checks stay after every await (not in a listener),
			// so the queue is never released while a write is in flight.
			aborted();
			if (asFlag(params.help) === true) {
				return { content: [{ type: "text" as const, text: renderHelp() }], details: { help: true } };
			}
			if (typeof params.path !== "string" || params.path.length === 0) {
				throw new ToolError("E_BAD_SHAPE", "`path` must be a non-empty string.");
			}
			// Read once, strictly: a flag decides a write here, so an unreadable
			// spelling is named instead of being guessed into either branch.
			const undo = readUndoFlag(params.undo);
			// `undo` and `edits` in one call is two requests in one. The tool used to
			// run the undo and drop the edits without a word: a write, made for half
			// the message. One call, one action — and the undo itself is untouched,
			// so the caller loses nothing but a round trip.
			if (undo && givenEdits(params.edits)) {
				throw new ToolError("E_BAD_SHAPE", "`undo` and `edits` arrived in one call; nothing was applied.", {
					next: "Send `undo: true` alone, then the edit you want as the next call.",
				});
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
						if (undo) return await undoLast(abs, display, snapshots, undoRecords);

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
							if (decodedBefore.gbkNote === "mixed-bom") {
								throw new ToolError("E_ENCODING", `${display} has a UTF-8 BOM but a GBK body, so an edit cannot preserve both.`, {
									next: "Convert it to one encoding first (remove the BOM or re-encode the body); nothing was written.",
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
						if (typeof params.edits === "string") {
							// `prepareEditArguments` already tried to parse it, so this is text
							// that is not a JSON array or object. Say that, instead of "no
							// edits were given", which points at the wrong mistake.
							throw new ToolError("E_BAD_SHAPE", "`edits` is a string that is not a JSON array or object.", {
								next: 'Pass edits: [{"from": anchor, "text": "..."}].',
							});
						}
						if (items.length === 0) {
							throw new ToolError("E_BAD_SHAPE", "no `edits` were given.", {
								next: `Pass edits: [{"from": anchor, "text": "..."}] using anchors from ${display}'s rows.`,
							});
						}
						if (items.length > MAX_EDITS) {
							throw new ToolError("E_BAD_SHAPE", `${items.length} edits in one call; the limit is ${MAX_EDITS}.`);
						}
						assertEditItems(items);
						assertWritableText(items);

						const key = loopKey(items);
						const attempt = attempts.get(abs);
						const prior = attempt?.snapshot === snapshot ? attempt : undefined;
						if (prior && prior.key === key && prior.count >= 2) {
							throw new ToolError("E_LOOP", `the same edit was already sent ${prior.count + 1} times and changed nothing.`);
						}

						const ranges: EditRange[] = [];
						let omittedDeletes = 0;
						for (const item of items) {
							// `at` inserts beside the range instead of rewriting it, so only a
							// replacement needs every line of the span served.
							const replacesRange = item.at === undefined;
							const { start, end } = resolveRange(snapshot, current, item.from, item.to, snapshots, replacesRange);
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
						const applied = applyEditsTracked(current, ranges);
						const after = applied.lines;
						const beforeText = joinLines(before);
						const afterBody = joinLines(after);
						const afterText = bom + afterBody;

						if (beforeText === afterBody) {
							// The count belongs to this exact edit. A different no-op is a
							// different mistake, and inheriting the previous count would
							// report "sent 4 times" on its second attempt.
							const sameEdit = prior?.key === key ? prior.count : 0;
							attempts.set(abs, { key, count: sameEdit + 1, snapshot });
							throw new ToolError("E_NOOP", `nothing changed in ${display}.`, {
								next: "The content you sent is already there; read the file if you meant a different line.",
							});
						}
						attempts.delete(abs);

						// Render before writing: a write must never succeed and then fail to
						// render. The rows it prints are the rows the snapshot stores, so
						// the anchors in this reply are the ones `put` authorizes.
						//
						// When the file changed outside the target, the snapshot's rows are
						// for different lines; rebuild `before` with the snapshot's tags
						// reserved, so a `-` row shows the tag the model actually holds and a
						// fresh build can never print a tag that is live for another line.
						// `current` is what renderDiff prints (it carries the empty-file
						// placeholder row); building from the raw `before` would leave the
						// diff to rebuild that row without the session's reservations.
						const beforeRows = sameTextLines(snapshot.lines, current)
							? snapshot.rows
							: snapshots.rowsFor(abs, current);
						const afterRows = snapshots.rowsFor(abs, after);
						const diff = renderDiff(current, after, afterRows, 1, beforeRows, abs);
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

						undoRecords.set(abs, { beforeBytes: buffer, afterDigest: digestOf(bytesToWrite) });

						snapshots.put({
							abs,
							display,
							lines: after,
							rows: afterRows,
							served: diff.visible,
						});

						const eolNote = eolShiftNote(applied.eolShifts);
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
 * Identifies the exact bytes an edit produced, so an undo can refuse when
 * something else has written the file since. Text is not enough: a GBK file
 * converted to UTF-8 without changing characters would have the same decoded
 * text, and undo would silently put the old encoding back over that unrelated
 * conversion.
 */
function digestOf(bytes: Buffer): string {
	return createHash("sha1").update(bytes).digest("hex");
}

/**
 * Terminators are invisible to the model (`\r` is stripped from every row), so
 * an edit that changes a surviving line's ending has to say so. The splice
 * reports those lines itself: deleting a CRLF line lowers the CRLF count without
 * converting anything, and a batch that inserts and deletes at once keeps the
 * line count while moving every row down, so neither counts nor before/after
 * indexes can tell which lines survived unchanged. Closing an unterminated last
 * line is the only in-place change, and it is reported.
 */
function eolShiftNote(shifts: readonly EolShift[]): string {
	if (shifts.length === 0) return "";
	const targets = new Set(shifts.map((shift) => eolLabel(shift.to)));
	return `\n${shifts.length} line ending(s) became ${[...targets].join("/")}`;
}

function eolLabel(eol: Eol): string {
	if (eol === "\r\n") return "CRLF";
	if (eol === "\r") return "CR";
	if (eol === "\n") return "LF";
	return "none";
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
		return await statFile(abs, display);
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
	if (digestOf(buffer) !== record.afterDigest) {
		throw new ToolError("E_STALE", `${display} changed since that edit, so undo would overwrite it.`, {
			next: "Read the file and make the opposite edit instead.",
		});
	}
	const restored: Line[] = decodeBytes(record.beforeBytes).lines;
	const lines = withVirtualEmptyLine(restored);
	// Build the restored snapshot before touching disk. At the full anchor space
	// rebuilding can fail; the edit must then fail with the file untouched,
	// rather than restore bytes and throw while the undo record is already gone.
	const rows = snapshots.rowsFor(abs, lines);
	try {
		await writeFileAtomic(abs, record.beforeBytes, info.mode);
	} catch (error) {
		throw new ToolError("E_IO", `undoing ${display} failed: ${(error as Error).message}`, {
			next: "Check the file on disk before retrying; the undo may have landed.",
			detail: [`publication: UNKNOWN`],
		});
	}
	undoRecords.delete(abs);
	snapshots.put({
		abs,
		display,
		lines,
		rows,
		// Undo restores bytes; it does not show anything. A tag that was retired
		// when the edit changed its line stays dead even though its content is back:
		// the model has not been served that line again, so editing it needs a read
		// (a few rows). Rows the model never saw must not become editable just
		// because they went through a restore.
		served: [],
	});
	return {
		content: [{ type: "text" as const, text: `undone ${display}` }],
		details: { path: display, publication: "PUBLISHED" as const },
	};
}
