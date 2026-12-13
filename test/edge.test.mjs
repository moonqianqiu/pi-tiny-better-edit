import assert from "node:assert/strict";
import { open, stat } from "node:fs/promises";
import test from "node:test";
import { anchorOf, rowsOf, workspace as makeWorkspace } from "./helpers.mjs";

/** Same harness, with a temp dir that says what it is for. */
const workspace = (bytes) => makeWorkspace(bytes, "tiny-edge-");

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

test("a lone CR inside an LF file ends its line too, and stays off the wire", async () => {
	// The built-in `edit` turns `\r\n` and a bare `\r` into `\n` alike before it
	// matches, on the file and on both texts, so a bare CR ends a line there. We
	// agree about where the lines are, and go one step further: the CR never
	// reaches the model. Copying a row back that still carried it would split that
	// row in two and rewrite the bytes.
	const ws = await workspace("a\r\nb\r");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		assert.equal(rows.length, 2);
		assert.ok(rows.every((row) => !row.includes("\r")), "no CR on the wire");
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[1]), text: "B" }] });
		assert.equal(await ws.text(), "a\r\nB\r", "the lone CR is kept as the line's terminator");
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

test("a file that grew past 100MB is refused by both tools", async () => {
	// `edit` needs the whole file, a decode and a rewrite, so the cap `read`
	// applies has to hold here too — otherwise an edit is the one path that loads
	// a file nobody can read. The file is truncated, not written, so this costs a
	// stat rather than 100MB of zeros.
	const ws = await workspace("a\n");
	try {
		const anchor = anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]);
		const handle = await open(ws.file, "r+");
		await handle.truncate(100 * 1024 * 1024 + 1);
		await handle.close();
		await assert.rejects(() => ws.read({ path: "a.ts" }), /E_TOO_LARGE/);
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: anchor, text: "b" }] }), /E_TOO_LARGE/);
		assert.equal((await stat(ws.file)).size, 100 * 1024 * 1024 + 1, "the refusal wrote nothing");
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
		const variants = [
			rows[1],
			rows[1].toUpperCase(),
			`+ ${rows[1]}`,
			`- ${rows[1]}`,
			`prefix\r${rows[1]}`,
		];
		for (const text of variants) {
			await assert.rejects(
				() => ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text }] }),
				(error) => error.code === "E_BAD_SHAPE" && /text/.test(error.message),
				`copied-row variant slipped through: ${JSON.stringify(text)}`,
			);
		}
		assert.equal(await ws.text(), "a\nb\n");
	} finally {
		await ws.cleanup();
	}
});

test("malformed edit items are refused as E_BAD_SHAPE, not E_IO", async () => {
	const ws = await workspace("a\nb\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const from = anchorOf(rows[0]);
		const bad = [
			[null],
			["abc"],
			[{ from: 1, text: "x" }],
			[{ from, text: null }],
			[{ from, at: "inside", text: "x" }],
		];
		for (const edits of bad) {
			await assert.rejects(
				() => ws.edit({ path: "a.ts", edits }),
				(error) => error.code === "E_BAD_SHAPE",
				`malformed edit slipped through: ${JSON.stringify(edits)}`,
			);
		}
		assert.equal(await ws.text(), "a\nb\n");
	} finally {
		await ws.cleanup();
	}
});

test("edits sent as text that is not JSON says so, not 'no edits'", async () => {
	// `prepareEditArguments` accepts a JSON string because some clients send one.
	// Text that is not JSON is a different mistake from sending nothing, and the
	// message has to name the one that happened.
	const ws = await workspace("a\n");
	try {
		await ws.read({ path: "a.ts" });
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: "please change line one" }),
			(error) => error.code === "E_BAD_SHAPE" && /is a string that is not a JSON array or object/.test(error.message),
		);
		assert.equal(await ws.text(), "a\n");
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
