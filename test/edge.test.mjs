import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { SnapshotStore } = await jiti.import("../src/snapshot.ts");
const { createReadTool } = await jiti.import("../src/read.ts");
const { createEditTool } = await jiti.import("../src/edit.ts");

async function workspace(bytes) {
	const dir = await mkdtemp(join(tmpdir(), "tiny-edge-"));
	const file = join(dir, "a.ts");
	if (bytes !== undefined) await writeFile(file, bytes);
	const snapshots = new SnapshotStore();
	const read = createReadTool(snapshots);
	const edit = createEditTool(snapshots, new Map());
	const ctx = { cwd: dir };
	const call = (tool, params) => tool.execute("id", params, undefined, undefined, ctx);
	return {
		file,
		read: (params) => call(read, params),
		edit: (params) => call(edit, params),
		text: () => readFile(file, "utf-8"),
		bytes: () => readFile(file),
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

const rowsOf = (result) =>
	result.content
		.map((block) => block.text ?? "")
		.join("\n")
		.split("\n")
		.map((row) => row.replace(/^[+-] /, ""))
		.filter((row) => /^[0-9a-hjkmnp-tv-z]{3}\u2502/.test(row));
const anchorOf = (row) => row.slice(0, 3);

test("a classic-Mac file splits on CR and keeps CR", async () => {
	const ws = await workspace("a\rb\r");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		assert.equal(rows.length, 2);
		assert.ok(rows.every((row) => !row.includes("\r")));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "A" }] });
		assert.equal(await ws.text(), "A\rb\r");
	} finally {
		await ws.cleanup();
	}
});

test("a multi-line replacement of an unterminated last line stays unterminated", async () => {
	const ws = await workspace("a\nb");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[1]), text: "x\ny" }] });
		assert.equal(await ws.text(), "a\nx\ny");
	} finally {
		await ws.cleanup();
	}
});

test("a UTF-8 BOM survives an edit and an undo", async () => {
	const ws = await workspace(Buffer.from("\ufeffa\nb\n", "utf-8"));
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "A" }] });
		assert.equal(await ws.text(), "\ufeffA\nb\n");
		await ws.edit({ path: "a.ts", undo: true });
		assert.equal(await ws.text(), "\ufeffa\nb\n");
	} finally {
		await ws.cleanup();
	}
});

test("UTF-16 is refused instead of being corrupted", async () => {
	const ws = await workspace(Buffer.from("\ufeffa\nb\n", "utf16le"));
	try {
		await assert.rejects(() => ws.read({ path: "a.ts" }), (error) => error.code === "E_ENCODING");
	} finally {
		await ws.cleanup();
	}
});

test("inserting before the first line works", async () => {
	const ws = await workspace("a\nb\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "first", at: "before" }] });
		assert.equal(await ws.text(), "first\na\nb\n");
	} finally {
		await ws.cleanup();
	}
});

test("a non-UTF-8 file can be read but not edited", async () => {
	const ws = await workspace(Buffer.from([0x61, 0x0a, 0xff, 0xfe, 0x62, 0x0a]));
	try {
		const read = await ws.read({ path: "a.ts" });
		assert.match(read.content[0].text, /not UTF-8/);
		const rows = rowsOf(read);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "A" }] }),
			(error) => error.code === "E_ENCODING",
		);
	} finally {
		await ws.cleanup();
	}
});

test("a directory is refused, a missing file says so", async () => {
	const ws = await workspace("a\n");
	try {
		await assert.rejects(() => ws.read({ path: "." }), (error) => error.code === "E_BAD_SHAPE");
		await assert.rejects(() => ws.read({ path: "nope.ts" }), (error) => error.code === "E_NOT_FOUND");
	} finally {
		await ws.cleanup();
	}
});

test("a row copied with its anchor into `text` is refused", async () => {
	const ws = await workspace("a\nb\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: rows[1] }] }),
			(error) => error.code === "E_BAD_SHAPE" && /text/.test(error.message),
		);
		assert.equal(await ws.text(), "a\nb\n");
	} finally {
		await ws.cleanup();
	}
});

test("help renders the manual for both tools", async () => {
	const ws = await workspace("a\n");
	try {
		const text = (await ws.read({ path: "ignored", help: true })).content[0].text;
		assert.match(text, /edit/);
		assert.match(text, /anchor/i);
	} finally {
		await ws.cleanup();
	}
});
