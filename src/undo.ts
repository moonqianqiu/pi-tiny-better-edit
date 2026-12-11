/**
 * Session-local undo records, bounded in both files and bytes.
 *
 * A record holds the file's bytes from before one edit. A single 100MB file is
 * allowed by the tools, so an unbounded map could retain gigabytes after a
 * handful of distinct files. The newest record is always kept: evicting the
 * edit that just succeeded would make `undo` fail exactly when the model is
 * most likely to ask for it. Older files are the ones that lose their undo.
 */

export interface UndoRecord {
	/** The bytes exactly as they were before the edit. Undo puts these back
	 *  verbatim: re-encoding remembered text would make undo depend on the
	 *  encoding being read the same way a second time, and on a wrong guess that
	 *  would write the corruption back instead of removing it. */
	beforeBytes: Buffer;
	/** Digest of the file right after that edit. */
	afterDigest: string;
}

const MAX_UNDO_FILES = 64;
const MAX_UNDO_BYTES = 64 * 1024 * 1024;

export class UndoStore {
	private readonly records = new Map<string, UndoRecord>();
	private bytes = 0;

	constructor(
		private readonly maxFiles = MAX_UNDO_FILES,
		private readonly maxBytes = MAX_UNDO_BYTES,
	) {}

	get(abs: string): UndoRecord | undefined {
		return this.records.get(abs);
	}

	set(abs: string, record: UndoRecord): void {
		const previous = this.records.get(abs);
		if (previous) this.bytes -= previous.beforeBytes.byteLength;
		// Delete first so insertion order tracks recency: an overwritten file is
		// now the newest record, not the oldest one.
		this.records.delete(abs);
		this.records.set(abs, record);
		this.bytes += record.beforeBytes.byteLength;

		while (this.records.size > 1 && (this.records.size > this.maxFiles || this.bytes > this.maxBytes)) {
			const oldest = this.records.keys().next().value;
			if (oldest === undefined) break;
			const evicted = this.records.get(oldest);
			if (!evicted) break;
			this.records.delete(oldest);
			this.bytes -= evicted.beforeBytes.byteLength;
		}
	}

	delete(abs: string): boolean {
		const previous = this.records.get(abs);
		if (!previous) return false;
		this.bytes -= previous.beforeBytes.byteLength;
		return this.records.delete(abs);
	}
}
