/**
 * In-memory session snapshots. A snapshot is the authorization source: an
 * anchor exists only because a read served it, and it dies with the snapshot.
 *
 * No disk, no SQLite, no cross-process state — a restart simply means the model
 * has to read again, which it must anyway because its context is gone too.
 */

import { createHash } from "node:crypto";
import type { Line } from "./bytes.ts";
import { type AnchorRow, buildAnchorRows, byTag } from "./protocol.ts";

/** Upper bound on remembered rows; least-recently-read files are dropped. */
const MAX_ROWS = 400_000;
const MAX_FILES = 64;
/** Anchors kept per file across re-reads and edits; older ones are dropped first. */
const MAX_TAGS = 200_000;

export interface FileSnapshot {
	abs: string;
	/** Path as the model wrote it, for messages. */
	display: string;
	lines: Line[];
	rows: AnchorRow[];
	tags: Map<string, AnchorRow>;
	digest: string;
	size: number;
	dev: number;
	ino: number;
	at: number;
}

export function digestOf(text: string): string {
	return createHash("sha1").update(text, "utf-8").digest("hex");
}

export class SnapshotStore {
	private readonly files = new Map<string, FileSnapshot>();
	private tick = 0;

	put(input: {
		abs: string;
		display: string;
		lines: Line[];
		/** Line indexes the model has just been shown; those rows become anchorable. */
		served: readonly number[];
		size: number;
		dev: number;
		ino: number;
	}): FileSnapshot {
		const rows = buildAnchorRows(input.lines);
		const tags = new Map<string, AnchorRow>();
		for (const index of input.served) {
			const row = rows[index];
			if (row) tags.set(row.tag, row);
		}
		let text = "";
		for (const line of input.lines) text += line.text + line.eol;
		const digest = digestOf(text);
		// Anchors already served stay valid: a second window of the same content,
		// or an edit that only touched other lines, must not revoke them. Their
		// recorded index may go stale; resolve re-finds the line by its own text.
		const previous = this.files.get(input.abs);
		if (previous) {
			for (const [tag, row] of previous.tags) {
				if (tags.size >= MAX_TAGS) break;
				if (!tags.has(tag)) tags.set(tag, row);
			}
		}
		const entry: FileSnapshot = {
			abs: input.abs,
			display: input.display,
			lines: input.lines,
			rows,
			tags,
			digest,
			size: input.size,
			dev: input.dev,
			ino: input.ino,
			at: ++this.tick,
		};
		this.files.set(entry.abs, entry);
		this.evict();
		return entry;
	}

	get(abs: string): FileSnapshot | undefined {
		const entry = this.files.get(abs);
		if (entry) entry.at = ++this.tick;
		return entry;
	}

	delete(abs: string): void {
		this.files.delete(abs);
	}

	/**
	 * Rebuild a file's snapshot from what is on disk now, authorizing the given
	 * rows. Used when a refusal prints rows: the anchors it shows must be usable,
	 * or the model has to re-read to fix an error the error itself caused.
	 */
	adopt(abs: string, lines: Line[], indexes: readonly number[]): void {
		const entry = this.files.get(abs);
		if (!entry) return;
		const rows = buildAnchorRows(lines);
		const tags = new Map<string, AnchorRow>(entry.tags);
		for (const index of indexes) {
			const row = rows[index];
			if (row) tags.set(row.tag, row);
		}
		let text = "";
		for (const line of lines) text += line.text + line.eol;
		this.files.set(abs, {
			...entry,
			lines,
			rows,
			tags,
			digest: digestOf(text),
			at: ++this.tick,
		});
	}

	/** Total rows remembered, for the cap. */
	get rowCount(): number {
		let total = 0;
		for (const file of this.files.values()) total += file.rows.length;
		return total;
	}

	/** Whether a tag was served for some other file in this session. */
	findForeign(tag: string, abs: string): FileSnapshot | undefined {
		for (const file of this.files.values()) {
			if (file.abs !== abs && file.tags.has(tag)) return file;
		}
		return undefined;
	}

	private evict(): void {
		while (this.files.size > MAX_FILES || this.rowCount > MAX_ROWS) {
			let oldest: FileSnapshot | undefined;
			for (const file of this.files.values()) {
				if (!oldest || file.at < oldest.at) oldest = file;
			}
			if (!oldest || this.files.size === 1) return;
			this.files.delete(oldest.abs);
		}
	}
}
