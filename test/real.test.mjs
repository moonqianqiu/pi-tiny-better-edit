// Real bytes on a real disk: every test here writes a file, drives the tools,
// and reads the bytes back, so line terminators, BOMs and the 2000-line cap are
// checked against what a user's editor would actually leave behind.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { plain, rowsOf, workspace as makeWorkspace } from "./helpers.mjs";

/** Same harness, with a temp dir that says what it is for. */
const workspace = (bytes, name = "a.ts") => makeWorkspace(bytes, "tiny-real-", name);

test("deleting a CRLF line does not claim a surviving line ending changed", async () => {
	// The whole-file CRLF count falls when a line is deleted, but no surviving
	// line changed its terminator. The receipt must not say "became LF".
	const ws = await workspace("a\r\nb\r\nc\r\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const result = await ws.edit({ path: "a.ts", edits: [{ from: rows[1].slice(0, 3), text: "" }] });
		assert.doesNotMatch(plain(result), /line ending/);
		assert.equal(await ws.text(), "a\r\nc\r\n");
	} finally {
		await ws.cleanup();
	}
});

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

test("a second BOM at the start of the body is content, not framing", async () => {
	// One leading UTF-8 BOM is the file's framing; a second U+FEFF right after
	// it is a character in the first line. A decoder that strips a BOM from any
	// stream it sees would hide that character, and an edit would write the file
	// back one character shorter than it was read.
	const ws = await workspace(Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x61, 0x0a]));
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		assert.deepEqual(
			rows.map((row) => row.slice(4)),
			["\uFEFFa"],
		);
		await ws.edit({ path: "a.ts", edits: [{ from: rows[0].slice(0, 3), text: "\uFEFFA" }] });
		const bytes = await ws.bytes();
		assert.deepEqual([...bytes], [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x41, 0x0a]);
	} finally {
		await ws.cleanup();
	}
});

test("a batch delete plus append does not claim a surviving line ending changed", async () => {
	// The delete and the append together keep the line count, but the lines that
	// survived kept their own terminators: comparing the file index by index
	// lines `c` up with the new `d` and invents a change that never happened.
	const ws = await workspace("a\r\nb\nc\r\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const result = await ws.edit({
			path: "a.ts",
			edits: [
				{ from: rows[1].slice(0, 3), text: "" },
				{ from: rows[2].slice(0, 3), at: "after", text: "d" },
			],
		});
		assert.doesNotMatch(plain(result), /line ending/);
		assert.equal(await ws.text(), "a\r\nc\r\nd\r\n");
	} finally {
		await ws.cleanup();
	}
});

test("appending after an unterminated last line says its ending changed", async () => {
	// Closing the last line with a terminator is the one edit that changes a
	// surviving line's ending from none to the file's style; the model cannot see
	// that from the rows, so the receipt has to mention it.
	const ws = await workspace("a\nb");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const result = await ws.edit({
			path: "a.ts",
			edits: [{ from: rows[1].slice(0, 3), at: "after", text: "c" }],
		});
		assert.equal(await ws.text(), "a\nb\nc");
		assert.match(plain(result), /1 line ending\(s\) became LF/);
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
	const ws = await workspace(png, "pixel.png");
	try {
		const result = await ws.read({ path: "pixel.png" });
		assert.equal(result.content.length, 2);
		assert.equal(result.content[0].type, "text");
		assert.match(result.content[0].text, /Read image file/);
		assert.equal(result.content[1].type, "image");
		assert.equal(result.content[1].mimeType, "image/png");
	} finally {
		await ws.cleanup();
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

// GBK coverage lives in encoding.test.mjs, which owns the byte fixtures.
