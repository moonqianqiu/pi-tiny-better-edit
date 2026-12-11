/**
 * In-memory session snapshots. A snapshot is the authorization source: an
 * anchor exists only because a read served it, and it dies with the snapshot.
 *
 * No disk, no SQLite, no cross-process state — a restart simply means the model
 * has to read again, which it must anyway because its context is gone too.
 */

import type { Line } from "./bytes.ts";
import { type AnchorRow, buildAnchorRows } from "./protocol.ts";

/** Upper bound on remembered rows/lines; least-recently-read files are dropped. */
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
	at: number;
}

/**
 * What a snapshot costs against `MAX_ROWS`. A plain read past the anchor space
 * stores no rows, but its lines still occupy memory.
 */
function weightOf(file: FileSnapshot): number {
	return Math.max(file.rows.length, file.lines.length);
}

export class SnapshotStore {
	private readonly files = new Map<string, FileSnapshot>();
	private tick = 0;

	put(input: {
		abs: string;
		display: string;
		lines: Line[];
		/** Anchors already built for `lines`; built here when the caller has none. */
		rows?: AnchorRow[];
		/** Line indexes the model has just been shown; those rows become anchorable. */
		served: readonly number[];
	}): FileSnapshot {
		const rows = input.rows ?? this.rowsFor(input.abs, input.lines);
		const tags = new Map<string, AnchorRow>();
		for (const index of input.served) {
			const row = rows[index];
			if (row) tags.set(row.tag, row);
		}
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

	/**
	 * Anchors for this content, keeping a previous generation's tag only where it
	 * still names the same line. Build once and hand the rows to `put`: building
	 * a whole file's anchors twice for one read is work nobody asked for.
	 */
	rowsFor(abs: string, lines: Line[]): AnchorRow[] {
		const previous = this.files.get(abs);
		if (!previous) return buildAnchorRows(lines);
		// Reserve the previous generation's rows *and* every tag still authorized
		// for this file. A deleted line no longer has a row, but the model may
		// still hold its tag; reissuing it to new content would let that tag edit
		// a line the model never saw. At the full space this means a session can
		// delete but cannot add/replace until the snapshot is rebuilt.
		return buildAnchorRows(lines, [...previous.rows, ...previous.tags.values()]);
	}

	/**
	 * Rebuild a file's snapshot from what is on disk now, authorizing the given
	 * rows. Used when a refusal prints rows: the anchors it shows must be usable,
	 * or the model has to re-read to fix an error the error itself caused.
	 *
	 * Returns the rows, because the caller is about to print them: building the
	 * same file's anchors twice to say one sentence is not worth the milliseconds.
	 */
	adopt(abs: string, lines: Line[], indexes: readonly number[]): AnchorRow[] {
		const rows = this.rowsFor(abs, lines);
		const previous = this.files.get(abs);
		if (!previous) return rows;
		// One path for "this generation's served rows, plus whatever the last one
		// still owes the model", so a tag cannot be merged two slightly different ways.
		this.put({ abs, display: previous.display, lines, rows, served: indexes });
		return rows;
	}

	/** Total weight remembered, for the cap. */
	get rowCount(): number {
		let total = 0;
		for (const file of this.files.values()) total += weightOf(file);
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
		let count = this.rowCount;
		while (this.files.size > MAX_FILES || count > MAX_ROWS) {
			let oldest: FileSnapshot | undefined;
			for (const file of this.files.values()) {
				if (!oldest || file.at < oldest.at) oldest = file;
			}
			if (!oldest || this.files.size === 1) return;
			this.files.delete(oldest.abs);
			count -= weightOf(oldest);
		}
	}
}
