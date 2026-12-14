// Shared harness for the tests that drive both tools end to end.
//
// `workspace` writes one file into a fresh temp directory, wires `read` and
// `edit` to a single snapshot store (so anchors cross between them the way they
// do in a session), and hands back the file's bytes. `initial` may be a string
// or a Buffer, which is what lets real.test.mjs write CRLF and BOM fixtures.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { SnapshotStore } = await jiti.import("../src/snapshot.ts");
const { createReadTool } = await jiti.import("../src/read.ts");
const { createEditTool } = await jiti.import("../src/edit.ts");
const { UndoStore } = await jiti.import("../src/undo.ts");

export async function workspace(initial, prefix = "tiny-edit-", name = "a.ts", model) {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	const file = join(dir, name);
	if (initial !== undefined) await writeFile(file, initial);
	const snapshots = new SnapshotStore();
	const undo = new UndoStore();
	const read = createReadTool(snapshots);
	const edit = createEditTool(snapshots, undo);
	const ctx = { cwd: dir, model };
	const call = (tool, params, signal) => tool.execute("id", params, signal, undefined, ctx);
	return {
		dir,
		file,
		snapshots,
		undo,
		call,
		readTool: read,
		editTool: edit,
		read: (params, signal) => call(read, params, signal),
		edit: (params, signal) => call(edit, params, signal),
		text: () => readFile(file, "utf-8"),
		bytes: () => readFile(file),
		cleanup: () => removeDir(dir),
	};
}

/** Every model-facing string a tool returned, joined. */
export function plain(result) {
	return result.content.map((block) => block.text ?? "").join("\n");
}

/**
 * Windows can report ENOTEMPTY for a directory it has already emptied: a
 * scanner or an indexer still holds the handle for a moment. Retrying is what
 * `rm` expects here, and it keeps a passing test from going red on timing.
 */
export function removeDir(dir) {
	return rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

/**
 * The rows out of a read, a diff, or a rejection. Two prefixes are removed: the
 * two-character diff marker (`- `, `+ `, `  `) and the single space a rejection
 * puts in front of its rows. Content after the anchor is left alone, so a test
 * that cares about leading spaces still sees them.
 */
export function rowsOf(result) {
	return plain(result)
		.split("\n")
		.map((row) => row.replace(/^[ +-] /, "").replace(/^ (?=[0-9a-hjkmnp-tv-z]{3}\u2502)/, ""))
		.filter((row) => /^[0-9a-hjkmnp-tv-z]{3}\u2502/.test(row));
}

export function anchorOf(row) {
	return row.slice(0, 3);
}
