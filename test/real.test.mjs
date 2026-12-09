// Real bytes on a real disk: every test here writes a file, drives the tools,
// and reads the bytes back, so line terminators, BOMs and the 2000-line cap are
// checked against what a user's editor would actually leave behind.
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
	const dir = await mkdtemp(join(tmpdir(), "tiny-real-"));
	const file = join(dir, "a.ts");
	await writeFile(file, bytes);
	const snapshots = new SnapshotStore();
	const read = createReadTool(snapshots);
	const edit = createEditTool(snapshots, new Map());
	const ctx = { cwd: dir };
	const call = (tool, params) => tool.execute("id", params, undefined, undefined, ctx);
	return {
		dir,
		read: (params) => call(read, params),
		edit: (params) => call(edit, params),
		text: () => readFile(file, "utf-8"),
		bytes: () => readFile(file),
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

function rowsOf(result) {
	return result.content
		.map((block) => block.text ?? "")
		.join("\n")
		.split("\n")
		.map((row) => row.replace(/^[+-] /, "").trimStart())
		.filter((row) => /^[0-9a-hjkmnp-tv-z]{3}\u2502/.test(row));
}

function plain(result) {
	return result.content.map((block) => block.text ?? "").join("\n");
}

test("a mixed CRLF/LF file keeps each line's own terminator through an edit", async () => {
	const ws = await workspace("one\r\ntwo\nthree\r\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		assert.equal(rows.length, 3);
		await ws.edit({ path: "a.ts", edits: [{ from: rows[1].slice(0, 3), text: "TWO" }] });
		assert.equal(await ws.text(), "one\r\nTWO\nthree\r\n");
	} finally {
		await ws.cleanup();
	}
});

test("inserting into a CRLF file adds a CRLF line, not an LF one", async () => {
	const ws = await workspace("a\r\nb\r\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: rows[0].slice(0, 3), text: "x", at: "after" }] });
		assert.equal(await ws.text(), "a\r\nx\r\nb\r\n");
	} finally {
		await ws.cleanup();
	}
});

test("expanding the unterminated last line of a CRLF file joins it with CRLF", async () => {
	const ws = await workspace("a\r\nb");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: rows[1].slice(0, 3), text: "x\ny" }] });
		assert.equal(await ws.text(), "a\r\nx\r\ny");
	} finally {
		await ws.cleanup();
	}
});

test("a BOM and CRLF survive the same edit", async () => {
	const ws = await workspace("\uFEFFa\r\nb\r\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		assert.match(plain(await ws.read({ path: "a.ts" })), /· BOM/);
		await ws.edit({ path: "a.ts", edits: [{ from: rows[1].slice(0, 3), text: "B" }] });
		const bytes = await ws.bytes();
		assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
		assert.equal(bytes.toString("utf-8").slice(1), "a\r\nB\r\n");
	} finally {
		await ws.cleanup();
	}
});

test("a 2500-line file serves 2000 and continues where it left off", async () => {
	const source = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
	const ws = await workspace(source);
	try {
		const first = plain(await ws.read({ path: "a.ts" }));
		assert.match(first, /lines 1-2000 of 2500/);
		assert.match(first, /Use offset=2001 to continue/);
		const firstRows = rowsOf(await ws.read({ path: "a.ts" }));

		const second = await ws.read({ path: "a.ts", offset: 2001 });
		assert.match(plain(second), /lines 2001-2500 of 2500/);

		// The anchor came from the first window; reading the second must not revoke it.
		await ws.edit({ path: "a.ts", edits: [{ from: firstRows[9].slice(0, 3), text: "changed" }] });
		const after = await ws.bytes();
		assert.match(after.toString("utf-8"), /^line 1\n[\s\S]*\nchanged\nline 11\n/);
	} finally {
		await ws.cleanup();
	}
});

test("a line over 50KB is replaced by a placeholder and can still be edited", async () => {
	const long = "x".repeat(60 * 1024);
	const ws = await workspace(`head\n${long}\ntail\n`);
	try {
		const shown = plain(await ws.read({ path: "a.ts" }));
		assert.match(shown, /\[line is 60KB, too long to show\]/);
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: rows[1].slice(0, 3), text: "short" }] });
		assert.equal(await ws.text(), "head\nshort\ntail\n");
	} finally {
		await ws.cleanup();
	}
});

test("an image comes back as an attachment, not as text rows", async () => {
	// 1x1 transparent PNG.
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);
	const ws = await mkdtemp(join(tmpdir(), "tiny-img-"));
	try {
		await writeFile(join(ws, "pixel.png"), png);
		const snapshots = new SnapshotStore();
		const read = createReadTool(snapshots);
		const result = await read.execute("id", { path: "pixel.png" }, undefined, undefined, { cwd: ws });
		assert.equal(result.content.length, 2);
		assert.equal(result.content[0].type, "text");
		assert.match(result.content[0].text, /Read image file/);
		assert.equal(result.content[1].type, "image");
		assert.equal(result.content[1].mimeType, "image/png");
	} finally {
		await rm(ws, { recursive: true, force: true });
	}
});

test("a binary file with a NUL byte is refused, not printed", async () => {
	const ws = await workspace(Buffer.from([0x00, 0x01, 0x02, 0x03]));
	try {
		await assert.rejects(() => ws.read({ path: "a.ts" }), /is a binary file/);
	} finally {
		await ws.cleanup();
	}
});

test("a replacement that loses its indentation is reported, and written as sent", async () => {
	const ws = await workspace("function a() {\n    if (x) {\n        return 1;\n    }\n}\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const result = await ws.edit({ path: "a.ts", edits: [{ from: rows[2].slice(0, 3), text: "return 2;" }] });
		assert.match(plain(result), /! indentation changed on line 3: "        " → ""/);
		// Reported, not corrected: the bytes are exactly what was sent.
		assert.equal(await ws.text(), "function a() {\n    if (x) {\nreturn 2;\n    }\n}\n");
	} finally {
		await ws.cleanup();
	}
});

test("keeping the indentation is silent, and a reshape is not compared", async () => {
	const ws = await workspace("function a() {\n    if (x) {\n        return 1;\n    }\n}\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));

		const kept = await ws.edit({ path: "a.ts", edits: [{ from: rows[2].slice(0, 3), text: "        return 2;" }] });
		assert.doesNotMatch(plain(kept), /indentation changed/);

		// Two lines in, one line out: a reshape, whose indentation is expected to move.
		const again = rowsOf(await ws.read({ path: "a.ts" }));
		const reshaped = await ws.edit({
			path: "a.ts",
			edits: [{ from: again[1].slice(0, 3), to: again[2].slice(0, 3), text: "    return 3;" }],
		});
		assert.doesNotMatch(plain(reshaped), /indentation changed/);
		assert.equal(await ws.text(), "function a() {\n    return 3;\n    }\n}\n");
	} finally {
		await ws.cleanup();
	}
});

test("a GBK file is readable, refused for edit, and told how to fix it", async () => {
	// "你好\n" in GB18030: valid bytes, invalid UTF-8.
	const ws = await workspace(Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
	try {
		const read = plain(await ws.read({ path: "a.ts" }));
		assert.match(read, /not UTF-8/);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: "abc", text: "x" }] }),
			(error) => /E_ENCODING/.test(error.message) && /UTF-8/.test(error.message) && /iconv/.test(error.message),
		);
	} finally {
		await ws.cleanup();
	}
});
