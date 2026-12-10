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
	/** True when the bytes are not valid UTF-8 (decoded with U+FFFD). */
	invalidUtf8: boolean;
}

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
	if (startsWith(buffer, UTF32_LE) || startsWith(buffer, UTF32_BE)) {
		throw new ToolError("E_ENCODING", `${path} is UTF-32; editing would corrupt it.`, {
			next: "Convert it to UTF-8 first, then retry.",
		});
	}
	if (startsWith(buffer, UTF16_LE) || startsWith(buffer, UTF16_BE)) {
		throw new ToolError("E_ENCODING", `${path} is UTF-16; editing would corrupt it.`, {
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
	return { lines: splitLines(text.text), bom, invalidUtf8: text.invalid };
}

export function decodeUtf8(body: Buffer): { text: string; invalid: boolean } {
	try {
		return { text: new TextDecoder("utf-8", { fatal: true }).decode(body), invalid: false };
	} catch {
		return { text: body.toString("utf-8"), invalid: true };
	}
}

/**
 * Split on LF, treating a preceding CR as part of the terminator.
 * A file with no LF at all but with CR (classic Mac) splits on CR instead.
 * A trailing terminator does not create an extra empty line.
 */
export function splitLines(text: string): Line[] {
	if (text.length === 0) return [];
	const crOnly = !text.includes("\n") && text.includes("\r");
	const lines: Line[] = [];
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		const isBreak = crOnly ? ch === "\r" : ch === "\n";
		if (!isBreak) continue;
		if (crOnly) {
			lines.push({ text: text.slice(start, i), eol: "\r" });
			start = i + 1;
			continue;
		}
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

export interface FileStat {
	size: number;
	mode: number;
	dev: number;
	ino: number;
	mtimeMs: number;
}

export async function statFile(abs: string): Promise<FileStat> {
	const info = await stat(abs);
	if (info.isDirectory()) {
		throw new ToolError("E_BAD_SHAPE", `${abs} is a directory, not a file.`, {
			next: "Use ls or find to list a directory.",
		});
	}
	if (!info.isFile()) {
		throw new ToolError("E_BAD_SHAPE", `${abs} is not a regular file.`);
	}
	return {
		size: info.size,
		mode: info.mode,
		dev: info.dev,
		ino: info.ino,
		mtimeMs: info.mtimeMs,
	};
}

/** temp file + fsync + rename, so a reader never sees a half-written file. */
export async function writeFileAtomic(abs: string, content: string, mode: number): Promise<void> {
	const directory = dirname(abs);
	const temp = join(directory, `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(temp, "wx", mode & 0o777);
		await handle.writeFile(content, "utf-8");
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
