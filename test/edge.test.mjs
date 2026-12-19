import assert from "node:assert/strict";
import { open, stat } from "node:fs/promises";
import test from "node:test";
import { anchorOf, plain, rowsOf, workspace as makeWorkspace } from "./helpers.mjs";

/** Same harness, with a temp dir that says what it is for. */
const workspace = (bytes) => makeWorkspace(bytes, "tiny-edge-");

const { prepareEditArguments } = await import("../dist/src/edit.js");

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

test("a flat edit with a malformed to, text or at is refused, not guessed", async () => {
	// `prepareEditArguments` accepts `from`/`text`/`to`/`at` at the top level
	// because some clients send that shape. A value it does not understand has to
	// arrive at `assertEditItems` as itself: `text: null` dropped on the floor
	// becomes a delete, `to: 5` becomes a single-line replacement, and
	// `at: "inside"` becomes a rewrite. Each of those writes bytes the model never
	// asked for, and the delete case is the one the protocol reserves for a
	// *missing* field.
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const from = anchorOf(rows[1]);
		const cases = [{ text: null }, { to: 5, text: "two!" }, { at: "inside", text: "two!" }];
		for (const extra of cases) {
			const field = Object.keys(extra)[0];
			await assert.rejects(
				() => ws.edit(prepareEditArguments({ path: "a.ts", from, ...extra })),
				(error) => error.code === "E_BAD_SHAPE" && error.message.includes(field),
				`the flat shape guessed instead of refusing: ${JSON.stringify(extra)}`,
			);
			assert.equal(await ws.text(), "one\ntwo\nthree\n");
		}
		// `null` is the one whose refusal has to say how to delete: a model that
		// retried with `null` again would get the same sentence forever.
		await assert.rejects(
			() => ws.edit(prepareEditArguments({ path: "a.ts", from, text: null })),
			(error) => error.code === "E_BAD_SHAPE" && /omit `text`/.test(error.message),
		);
	} finally {
		await ws.cleanup();
	}
});

test("a flag sent as the string \"false\" is not read as truthy", async () => {
	// Same class as the flat shape: a client that stringifies booleans is
	// pretending to send a boolean. `undo: "false"` read by truthiness reverts
	// the last edit — a write nobody asked for — and `anchors: "false"` would
	// come back with tags it said it did not want.
	const ws = await workspace("one\ntwo\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "ONE" }] });
		await ws.edit({ path: "a.ts", undo: "false", edits: [{ from: anchorOf(rows[1]), text: "TWO" }] });
		assert.equal(await ws.text(), "ONE\nTWO\n", "`undo: \"false\"` reverted the previous edit");

		// A spelling that cannot be read either way is refused, not guessed: `"yes"`
		// used to be truthy and revert the last edit, and reading it as `false` would
		// apply the edits instead — two different writes, neither one asked for. The
		// undo record is still there at this point, so the old code really did revert.
		await assert.rejects(
			() => ws.edit({ path: "a.ts", undo: "yes", edits: [{ from: anchorOf(rows[1]), text: "TWO!" }] }),
			(error) => error.code === "E_BAD_SHAPE" && /undo/.test(error.message),
		);
		assert.equal(await ws.text(), "ONE\nTWO\n", "an unreadable undo flag wrote something");

		await ws.edit({ path: "a.ts", undo: "true" });
		assert.equal(await ws.text(), "ONE\ntwo\n", "`undo: \"true\"` did not revert");

		const page = await ws.read({ path: "a.ts", anchors: "false" });
		assert.match(plain(page), /no anchors/);
		assert.equal(rowsOf(page).length, 0);

		// A client that stringifies numbers sends `"1"` / `"0"`; those have one
		// reading too, so they are taken rather than refused. Fresh tags, because
		// the undo above retired the one that named the line.
		const fresh = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", undo: "0", edits: [{ from: anchorOf(fresh[1]), text: "TWO" }] });
		assert.equal(await ws.text(), "ONE\nTWO\n", "`undo: \"0\"` was not read as false");
		await ws.edit({ path: "a.ts", undo: "1" });
		assert.equal(await ws.text(), "ONE\ntwo\n", "`undo: \"1\"` was not read as true");
	} finally {
		await ws.cleanup();
	}
});

test("a line number where an anchor belongs is named as that mistake", async () => {
	// `from: 2` is the mistake the two tools' difference invites — `offset` takes
	// line numbers, anchors do not. The flat shape used to answer "no edits were
	// given" (the number was filtered out before any check saw it), and the nested
	// one only said "must be a string"; neither told the model what it had done.
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const from = anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", from: 2, text: "TWO" }),
			(error) => error.code === "E_BAD_SHAPE" && /line number/.test(error.message),
		);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: 2, text: "TWO" }] }),
			(error) => error.code === "E_BAD_SHAPE" && /line number/.test(error.message),
		);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from, to: 3, text: "x" }] }),
			(error) => error.code === "E_BAD_SHAPE" && /line number/.test(error.message),
		);
		assert.equal(await ws.text(), "one\ntwo\nthree\n");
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

test("a lone UTF-16 surrogate in `text` is refused before the write", async () => {
	// JSON can carry `"\ud800"`, but no encoding has bytes for it: `Buffer.from`
	// substitutes U+FFFD, so the disk would hold a different character than the
	// one the receipt prints. Refusing is the only answer that keeps "the bytes
	// written are exactly the ones sent".
	const ws = await workspace("a\nb\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "a\uD800b" }] }),
			(error) => error.code === "E_BAD_SHAPE" && /surrogate/.test(error.message),
		);
		assert.equal(await ws.text(), "a\nb\n", "nothing was written");
		// The snapshot still names the file as it is: the refusal wrote nothing, so
		// the anchor it was given still edits the line it was served for.
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "A" }] });
		assert.equal(await ws.text(), "A\nb\n");
	} finally {
		await ws.cleanup();
	}
});

test("a complete surrogate pair is written as itself", async () => {
	// The check must reject lone surrogates, not every non-BMP character: an
	// emoji is one code point held as a pair, and it is ordinary UTF-8 content.
	const ws = await workspace("a\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "a\u{1F600}b" }] });
		assert.equal(await ws.text(), "a\u{1F600}b\n");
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

test("a top-level from beside a non-empty edits array is not dropped", async () => {
	// The flat fields and an `edits` array in one call: the array used to win
	// silently and a numeric `from` vanished, so the one edit applied while the
	// other half of the call was ignored without a word.
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await assert.rejects(
			() =>
				ws.edit(
					prepareEditArguments({
						path: "a.ts",
						edits: [{ from: anchorOf(rows[0]), text: "ONE" }],
						from: 2,
						text: "TWO",
					}),
				),
			(error) => error.code === "E_BAD_SHAPE" && /line number/.test(error.message),
		);
		assert.equal(await ws.text(), "one\ntwo\nthree\n", "the refusal must write nothing");
	} finally {
		await ws.cleanup();
	}
});

test("a blank anchor in from or to is refused as a shape error", async () => {
	const ws = await workspace("one\ntwo\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const from = anchorOf(rows[0]);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: "  ", text: "x" }] }),
			(error) => error.code === "E_BAD_SHAPE" && /from/.test(error.message),
		);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from, to: "", text: "x" }] }),
			(error) => error.code === "E_BAD_SHAPE" && /to/.test(error.message),
		);
		assert.equal(await ws.text(), "one\ntwo\n");
	} finally {
		await ws.cleanup();
	}
});
