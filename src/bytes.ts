/**
 * Byte layer: line splitting that keeps every line's own terminator,
 * UTF-8 validation, BOM handling, and atomic writes.
 *
 * The model never sees "\r": it is stripped from the displayed text and kept
 * here so writes can put the original bytes back.
 */

import { chmod, open, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ToolError } from "./errors.ts";

export type Eol = "\n" | "\r\n" | "\r" | "";

export interface Line {
	text: string;
	eol: Eol;
}

export interface Decoded {
	lines: Line[];
	bom: string;
	/** True when the bytes are neither UTF-8 nor GBK (decoded with U+FFFD). */
	invalidUtf8: boolean;
	/** How the bytes were read, and therefore how an edit has to write them. */
	encoding: Encoding;
	/**
	 * Set when the bytes decode as GBK but do not re-encode to the same bytes.
	 * One character has two legal byte pairs (U+3000), so this names the actual
	 * reason instead of claiming the file is neither UTF-8 nor GBK. `mixed-bom`
	 * is a UTF-8 BOM followed by a valid GBK body: editable-looking, but the BOM
	 * cannot be carried through a GBK write, so edit must refuse rather than
	 * silently drop it.
	 */
	gbkNote?: "round-trip" | "mixed-bom";
}

export type Encoding = "utf-8" | "gbk";

export const BOM = "\uFEFF";

const UTF16_LE = Buffer.from([0xff, 0xfe]);
const UTF16_BE = Buffer.from([0xfe, 0xff]);
const UTF32_LE = Buffer.from([0xff, 0xfe, 0x00, 0x00]);
const UTF32_BE = Buffer.from([0x00, 0x00, 0xfe, 0xff]);
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function startsWith(buffer: Buffer, prefix: Buffer): boolean {
	return buffer.length >= prefix.length && buffer.subarray(0, prefix.length).equals(prefix);
}

/** UTF-16/32 would be corrupted by an edit, so they are refused up front. */
export function assertEditableEncoding(buffer: Buffer, path: string): void {
	// UTF-32 first: its BOMs start with the UTF-16 ones, so the other order
	// would report a UTF-32 file as UTF-16.
	const refused: [name: string, boms: Buffer[]][] = [
		["UTF-32", [UTF32_LE, UTF32_BE]],
		["UTF-16", [UTF16_LE, UTF16_BE]],
	];
	for (const [name, boms] of refused) {
		if (!boms.some((bom) => startsWith(buffer, bom))) continue;
		throw new ToolError("E_ENCODING", `${path} is ${name}; editing would corrupt it.`, {
			next: "Convert it to UTF-8 first, then retry.",
		});
	}
}

export function decodeBytes(buffer: Buffer): Decoded {
	let bom = "";
	let body = buffer;
	if (startsWith(buffer, UTF8_BOM)) {
		bom = BOM;
		body = buffer.subarray(3);
	}
	const text = decodeUtf8(body);
	if (!text.invalid) return { lines: splitLines(text.text), bom, invalidUtf8: false, encoding: "utf-8" };
	const gbk = probeGbk(body);
	if ("text" in gbk) {
		// A UTF-8 BOM followed by a GBK body is a mixed-encoding file. Reading it
		// as GBK and then prepending U+FEFF would make every edit fail at
		// `encodeGbk(U+FEFF)`; refusing up front names the actual problem.
		if (bom) {
			return {
				lines: splitLines(gbk.text),
				bom,
				invalidUtf8: true,
				encoding: "gbk",
				gbkNote: "mixed-bom",
			};
		}
		return { lines: splitLines(gbk.text), bom: "", invalidUtf8: false, encoding: "gbk" };
	}
	return {
		lines: splitLines(text.text),
		bom,
		invalidUtf8: true,
		encoding: "utf-8",
		gbkNote: gbk.failure === "round-trip" ? "round-trip" : undefined,
	};
}

type GbkProbe = { text: string } | { failure: "decode" | "round-trip" };

/**
 * GBK is only accepted when the bytes survive a round trip unchanged: decode,
 * re-encode, compare. A decoder that merely does not throw is not proof — the
 * wrong guess would be written back as corruption, and the file would look
 * fine until someone opened it in another editor.
 */
function probeGbk(body: Buffer): GbkProbe {
	let text: string;
	try {
		text = new TextDecoder("gbk", { fatal: true, ignoreBOM: true }).decode(body);
	} catch {
		return { failure: "decode" };
	}
	try {
		return encodeGbk(text).equals(body) ? { text } : { failure: "round-trip" };
	} catch {
		return { failure: "round-trip" };
	}
}

/** A character GBK has no bytes for. Named, so the message can say which one. */
export class NotInGbk extends Error {
	constructor(readonly char: string) {
		super(`${JSON.stringify(char)} does not exist in GBK`);
		this.name = "NotInGbk";
	}
}

let gbkEncodeTable: Map<string, [number, number]> | undefined;

/**
 * GBK's encoder, derived from Node's own decoder rather than shipped as a
 * table: walk every two-byte sequence, keep the ones that decode to a single
 * character. ~24k entries, built once on first write to a GBK file (~30 ms),
 * and by construction it agrees with the decoder that accepted the file.
 */
function gbkEncoder(): Map<string, [number, number]> {
	if (gbkEncodeTable) return gbkEncodeTable;
	const table = new Map<string, [number, number]>();
	const decoder = new TextDecoder("gbk", { fatal: true, ignoreBOM: true });
	for (let lead = 0x81; lead <= 0xfe; lead++) {
		for (let trail = 0x40; trail <= 0xfe; trail++) {
			if (trail === 0x7f) continue;
			let char: string;
			try {
				char = decoder.decode(Buffer.from([lead, trail]));
			} catch {
				continue;
			}
			// U+3000 and friends map from two different pairs; the first wins,
			// and a file that used the other one fails the round trip above.
			if (char.length === 1 && !table.has(char)) table.set(char, [lead, trail]);
		}
	}
	gbkEncodeTable = table;
	return table;
}

/**
 * The index of the first UTF-16 surrogate that is not part of a pair, or -1.
 *
 * A lone surrogate is a string a JSON argument can still carry (`"\ud800"`),
 * but no encoding has bytes for it: `Buffer.from(text, "utf-8")` silently
 * replaces it with U+FFFD, which would write a different character than the
 * model sent, and GBK has no mapping at all. Checking the text is the only
 * place where "what was sent" and "what would be written" can still be
 * compared.
 */
export function loneSurrogateAt(text: string): number {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				i++;
				continue;
			}
			return i;
		}
		if (code >= 0xdc00 && code <= 0xdfff) return i;
	}
	return -1;
}

export function encodeGbk(text: string): Buffer {
	const table = gbkEncoder();
	const bytes: number[] = [];
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x80) {
			bytes.push(code);
			continue;
		}
		// CP936 maps the euro to the single byte 0x80, which the encoder's
		// two-byte walk never sees. Without this, a legitimate GBK price list
		// fails the round trip and is refused as "neither UTF-8 nor GBK".
		if (char === "\u20AC") {
			bytes.push(0x80);
			continue;
		}
		const pair = table.get(char);
		if (!pair) throw new NotInGbk(char);
		bytes.push(pair[0], pair[1]);
	}
	return Buffer.from(bytes);
}

function decodeUtf8(body: Buffer): { text: string; invalid: boolean } {
	try {
		// `decodeBytes` strips the one framing BOM itself. A decoder left on its
		// default would strip a second leading U+FEFF as well, hiding a real
		// character in the first line and writing it away on the next edit.
		return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body), invalid: false };
	} catch {
		return { text: body.toString("utf-8"), invalid: true };
	}
}

/**
 * Files bigger than this are refused by both tools. `read` cannot serve one, and
 * `edit` needs the same bytes and then a decode and a rewrite, so it can do no
 * better — and it can only edit what `read` handed anchors for anyway.
 */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

/** One refusal for both tools, so a file that is too big reads the same either way. */
export function assertSizeWithinLimit(size: number, display: string): void {
	if (size <= MAX_FILE_BYTES) return;
	throw new ToolError("E_TOO_LARGE", `${display} is ${Math.round(size / 1024 / 1024)}MB.`, {
		next: "Both tools stop at 100MB; use a shell tool (sed/head, or PowerShell Get-Content) on a file this size.",
	});
}

/**
 * Split on LF, treating a preceding CR as part of the terminator, and treat a
 * CR that is not followed by LF as a terminator of its own.
 *
 * The second rule is what the built-in `edit` does: it normalizes `\r\n` and
 * bare `\r` alike to `\n` before matching, on both the file and the text the
 * model sends. Keeping a bare CR inside a line instead would make it visible to
 * the model, and copying that row back would turn one line into two — the
 * `\r` is a terminator, so it is stored as one and written back unchanged.
 * A file with no LF at all is therefore just the common case of this rule.
 *
 * A trailing terminator does not create an extra empty line.
 */
export function splitLines(text: string): Line[] {
	if (text.length === 0) return [];
	const lines: Line[] = [];
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\r") {
			if (text[i + 1] === "\n") continue; // the LF ends the line, and takes its CR with it
			lines.push({ text: text.slice(start, i), eol: "\r" });
			start = i + 1;
			continue;
		}
		if (ch !== "\n") continue;
		const hasCr = i > start && text[i - 1] === "\r";
		lines.push({ text: text.slice(start, hasCr ? i - 1 : i), eol: hasCr ? "\r\n" : "\n" });
		start = i + 1;
	}
	if (start < text.length) lines.push({ text: text.slice(start), eol: "" });
	return lines;
}

export function joinLines(lines: Line[]): string {
	let out = "";
	for (const line of lines) out += line.text + line.eol;
	return out;
}

/**
 * An empty file still needs one addressable row, or the model has nothing to
 * anchor the first write on. Every reader of `lines` uses this, so "empty"
 * means the same thing in read, edit and undo.
 */
export function withVirtualEmptyLine(lines: Line[]): Line[] {
	return lines.length === 0 ? [{ text: "", eol: "" }] : lines;
}

/**
 * That stand-in row, recognised by both halves being empty. No real line can
 * look like this: a line with no terminator has content (a file ending in
 * nothing has no last line to speak of), and a line with empty content has one.
 * Edits use it to tell "the file has no lines" from "the first line is blank".
 */
export function isPlaceholderLine(line: Line): boolean {
	return line.text === "" && line.eol === "";
}

/** The terminator new lines at `index` should use. */
export function eolAt(lines: Line[], index: number): Eol {
	const line = lines[index];
	if (line && line.eol !== "") return line.eol;
	for (let i = index - 1; i >= 0; i--) {
		if (lines[i].eol !== "") return lines[i].eol;
	}
	const fallback = lines.find((candidate) => candidate.eol !== "");
	if (fallback) return fallback.eol;
	return "\n";
}

/**
 * Model text -> lines. Forgiving on purpose: a stray trailing CR is dropped and
 * one trailing newline is ignored, so "a\nb\n" and "a\nb" mean the same thing.
 */
export function textToLines(text: string): string[] {
	if (text === "") return [];
	const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const parts = normalized.split("\n");
	if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
	return parts;
}

interface FileStat {
	size: number;
	mode: number;
}

export async function statFile(abs: string, display = abs): Promise<FileStat> {
	const info = await stat(abs);
	if (info.isDirectory()) {
		throw new ToolError("E_BAD_SHAPE", `${display} is a directory, not a file.`, {
			next: "Use ls or find to list a directory.",
		});
	}
	if (!info.isFile()) {
		throw new ToolError("E_BAD_SHAPE", `${abs} is not a regular file.`);
	}
	return {
		size: info.size,
		mode: info.mode,
	};
}

/** temp file + fsync + rename, so a reader never sees a half-written file.
 *  Metadata contract: only `mode & 0o777` is carried over. owner/group,
 *  setuid/setgid/sticky, ACLs and xattrs are not preserved; on Windows the
 *  temp file's inherited ACL wins. Atomicity is deliberately preferred over
 *  cloning metadata. */
export async function writeFileAtomic(abs: string, content: Buffer, mode: number): Promise<void> {
	const directory = dirname(abs);
	const temp = join(directory, `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(temp, "wx", mode & 0o777);
		await handle.writeFile(content);
		await handle.sync();
		await handle.close();
		handle = undefined;
		await chmod(temp, mode & 0o777).catch(() => {});
		await renameWithRetry(temp, abs);
	} catch (error) {
		if (handle) await handle.close().catch(() => {});
		await unlink(temp).catch(() => {});
		throw error;
	}
}

/**
 * On Windows a rename fails while another process (editor, indexer, antivirus)
 * holds the target open. Those holds are short, so a few retries is the fix.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
	const delays = [0, 20, 60, 150];
	for (let attempt = 0; ; attempt++) {
		try {
			await rename(from, to);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
			if (!retryable || attempt >= delays.length - 1) throw error;
			await new Promise((done) => setTimeout(done, delays[attempt + 1]));
		}
	}
}
