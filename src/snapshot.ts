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

export interface FileSnapshot {
	abs: string;
	/** Path as the model wrote it, for messages. */
	display: string;
	lines: Line[];
	rows: AnchorRow[];
	tags: Map<string, AnchorRow>;
	/**
	 * Tags whose line could not be followed across a rebuild. They stay out of
	 * `tags`, but remain reserved in the anchor space so a new line cannot take
	 * them, and resolve reports them as stale rather than unknown.
	 */
	dead: Map<string, AnchorRow>;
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
		/**
		 * Set only when the caller deliberately built no rows for lines it did read
		 * (a plain read past the anchor space). Any other empty `rows` is a file with
		 * no lines, and its previous tags are gone like the lines they named.
		 */
		keepPreviousTags?: boolean;
	}): FileSnapshot {
		const rows = input.rows ?? this.rowsFor(input.abs, input.lines);
		const byTag = new Map<string, AnchorRow>();
		for (const row of rows) byTag.set(row.tag, row);
		const previous = this.files.get(input.abs);
		const tags = new Map<string, AnchorRow>();
		const dead = new Map<string, AnchorRow>(previous?.dead ?? []);

		// A live tag can be re-associated with its new row: its recorded index
		// and neighbours are what resolve needs, and `buildAnchorRows` has just
		// established that it still names the same physical line. A tag that no
		// current row carries has lost its line; it must not stay authorized, or
		// resolve could follow a unique survivor onto a different physical line.
		if (previous) {
			for (const [tag, oldRow] of previous.tags) {
				const current = byTag.get(tag);
				if (current && !dead.has(tag)) tags.set(tag, current);
				else if (!current && input.keepPreviousTags && !dead.has(tag)) {
					// A plain read past the anchor space deliberately builds no rows.
					// It cannot prove any old tag dead, and revoking anchors it never
					// replaced would make merely looking at a grown file destructive.
					tags.set(tag, oldRow);
				} else if (!current) dead.set(tag, oldRow);
			}
		}

		for (const index of input.served) {
			const row = rows[index];
			// Never revive a dead tag, even if a caller handed us rows built
			// without the reserved-tag guard. Dead wins over served.
			if (row && !dead.has(row.tag)) tags.set(row.tag, row);
		}

		const entry: FileSnapshot = {
			abs: input.abs,
			display: input.display,
			lines: input.lines,
			rows,
			tags,
			dead,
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
		if (!previous) return buildAnchorRows(lines, [], [], abs);
		// Reserve the previous generation's rows, every tag still authorized for
		// this file, and the tags already declared dead. A deleted line no longer
		// has a row, but the model may still hold its tag; reissuing it to new
		// content would let that tag edit a line the model never saw. At the full
		// space this means additions, replacements, and a deletion that retires a
		// duplicate group may fail; a unique-line deletion remains available until
		// the snapshot is rebuilt (and dead tags stay dead for the session).
		//
		// `abs` is also the tag scope: a tag this file issued can never name a line
		// in another file, so `E_FOREIGN` catches a tag used on the wrong path even
		// when both files hold the same text. Every build for this file has to pass
		// the same scope, which is why it lives here and not at the call sites.
		return buildAnchorRows(
			lines,
			[...previous.rows, ...previous.tags.values()],
			previous.dead.keys(),
			abs,
		);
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
			if (file.abs !== abs && (file.tags.has(tag) || file.dead.has(tag))) return file;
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
