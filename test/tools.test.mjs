import assert from "node:assert/strict";
import { appendFile, chmod, lstat, readFile, realpath, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { anchorOf, plain, rowsOf, workspace } from "./helpers.mjs";

const { buildAnchorRows } = await import("../dist/src/protocol.js");
const { MAX_FILE_BYTES } = await import("../dist/src/bytes.js");

/**
 * Two single-line texts whose first tag collides for this file's scope. Tags are
 * per-file since 0.4.0 — the snapshot key is part of the hash — so the pair this
 * test used to pin (`line 18` / `line 141`) only collides outside a session.
 * Searching at run time keeps the collision real; asserting the pinned pair
 * would pass while no longer exercising a collision at all.
 */
function collisionPair(scope) {
	const seen = new Map();
	for (let n = 0; n < 4096; n++) {
		const text = `line ${n}`;
		const tag = buildAnchorRows([{ text, eol: "\n" }], [], [], scope)[0].tag;
		const earlier = seen.get(tag);
		if (earlier !== undefined) return { held: earlier, newcomer: text, tag };
		seen.set(tag, text);
	}
	throw new Error("no colliding pair among 4096 single-line files");
}

test("an anchor keeps its line when a colliding line is added above it", async () => {
	// Alone in the file, `held` owns `tag`. Re-reading after `newcomer` is
	// inserted above it must not hand `tag` to the newcomer — the model's anchor
	// would keep working and quietly name a different line.
	const ws = await workspace("");
	try {
		const { held: heldText, newcomer, tag } = collisionPair(await realpath(ws.file));
		await writeFile(ws.file, `${heldText}\n`, "utf-8");
		const held = anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]);
		assert.equal(held, tag, "the pair collides in this file's scope, or this test proves nothing");
		await writeFile(ws.file, `${newcomer}\n${heldText}\n`, "utf-8");
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		assert.equal(anchorOf(rows[1]), held, "the line the model holds keeps its tag");
		const result = await ws.edit({ path: "a.ts", edits: [{ from: held, text: "HELD" }] });
		assert.equal(await ws.text(), `${newcomer}\nHELD\n`, "and the tag still edits that line");
		// The removed row must show the tag the model actually holds, not a tag
		// freshly derived from `before` with the collision resolved the other way.
		assert.match(plain(result), new RegExp(`- ${held}\\u2502${heldText}`));
	} finally {
		await ws.cleanup();
	}
});

test("a - row built after an unread change still shows the tag the model holds", async () => {
	// The file grew between the read and the edit, so the diff cannot print the
	// snapshot's rows: its lines are the old file. The rebuild has to reserve the
// session's tags, or the colliding newcomer takes the tag and the removed row
// carries a tag the model never saw.
	const ws = await workspace("");
	try {
		const { held: heldText, newcomer, tag } = collisionPair(await realpath(ws.file));
		await writeFile(ws.file, `${heldText}\n`, "utf-8");
		const held = anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]);
		assert.equal(held, tag, "the pair collides in this file's scope, or this test proves nothing");
		await writeFile(ws.file, `${newcomer}\n${heldText}\n`, "utf-8");
		const result = await ws.edit({ path: "a.ts", edits: [{ from: held, text: "HELD" }] });
		assert.equal(await ws.text(), `${newcomer}\nHELD\n`);
		assert.match(plain(result), new RegExp(`- ${held}\\u2502${heldText}`), "the removed row is the tag the model holds");
	} finally {
		await ws.cleanup();
	}
});

test("a second read window keeps the anchors from the first", async () => {
	const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
	const ws = await workspace(`${lines.join("\n")}\n`);
	try {
		const head = rowsOf(await ws.read({ path: "a.ts", limit: 4 }));
		const tail = rowsOf(await ws.read({ path: "a.ts", offset: 9 }));
		assert.equal(tail.length, 4);

		// The first window was served two reads ago and must still be usable.
		const firstAnchor = anchorOf(head[0]);
		await ws.edit({ path: "a.ts", edits: [{ from: firstAnchor, text: "line one" }] });
		assert.match(await ws.text(), /^line one\n/);

		// The tail anchor is also live, and its index is in the pre-edit coordinates.
		const lastAnchor = anchorOf(tail[3]);
		await ws.edit({ path: "a.ts", edits: [{ from: lastAnchor, text: "line twelve" }] });
		assert.match(await ws.text(), /line twelve\n$/);
	} finally {
		await ws.cleanup();
	}
});

test("a plain read prints no anchors and hands out nothing to edit", async () => {
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const read = await ws.read({ path: "a.ts", anchors: false });
		const text = read.content[0].text;
		assert.match(text, /^a\.ts · 3 lines · no anchors\none\ntwo\nthree$/);
		assert.equal(rowsOf(read).length, 0);

		// Nothing was served, so any tag is unknown — even one the file has never had.
		await assert.rejects(
			ws.edit({ path: "a.ts", edits: [{ from: "zzz", text: "x" }] }),
			(err) => err.code === "E_UNKNOWN" && /anchors are on by default/.test(err.message),
		);
		assert.equal(await ws.text(), "one\ntwo\nthree\n");
	} finally {
		await ws.cleanup();
	}
});

test("a plain read does not revoke anchors it printed earlier", async () => {
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const first = anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]);
		await ws.read({ path: "a.ts", anchors: false });
		await ws.edit({ path: "a.ts", edits: [{ from: first, text: "ONE" }] });
		assert.equal(await ws.text(), "ONE\ntwo\nthree\n");

		// And the plain read still updated the snapshot: the line it printed as
		// `two` is now at row 1, so a windowed anchored read can edit it.
		const again = anchorOf(rowsOf(await ws.read({ path: "a.ts", offset: 2, limit: 1 }))[0]);
		await ws.edit({ path: "a.ts", edits: [{ from: again, text: "TWO" }] });
		assert.equal(await ws.text(), "ONE\nTWO\nthree\n");
	} finally {
		await ws.cleanup();
	}
});

test("a plain read of an empty file prints the header and nothing else", async () => {
	const ws = await workspace("");
	try {
		const read = await ws.read({ path: "a.ts", anchors: false });
		assert.equal(read.content[0].text, "a.ts · empty · no anchors");

		// The anchored read is still the way in: it serves the row to insert at.
		const row = rowsOf(await ws.read({ path: "a.ts" }))[0];
		await ws.edit({ path: "a.ts", edits: [{ from: row.slice(0, 3), text: "hi" }] });
		assert.equal(await ws.text(), "hi");
	} finally {
		await ws.cleanup();
	}
});

test("a plain read pages like an anchored one", async () => {
	const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
	const ws = await workspace(`${lines.join("\n")}\n`);
	try {
		const read = await ws.read({ path: "a.ts", offset: 5, limit: 3, anchors: false });
		assert.equal(
			read.content[0].text,
			"a.ts · lines 5-7 of 12 · no anchors\nline 5\nline 6\nline 7\n\n[Showing lines 5-7 of 12. Use offset=8 to continue.]",
		);
	} finally {
		await ws.cleanup();
	}
});

test("a plain read can read past the anchor space, an anchored one cannot", async () => {
	// `anchors: false` exists for reading code without paying for addresses. The
	// anchor space is a limit on what can be addressed, not on what can be read:
	// building rows here would reject the file before the first page was chosen.
	const lines = Array.from({ length: 33_000 }, (_, i) => `line ${i + 1}`);
	const ws = await workspace(`${lines.join("\n")}\n`);
	try {
		const read = await ws.read({ path: "a.ts", limit: 2, anchors: false });
		assert.match(read.content[0].text, /^a\.ts · lines 1-2 of 33000 · no anchors\nline 1\nline 2\n\n/);
		assert.equal(rowsOf(read).length, 0);

		await assert.rejects(
			() => ws.read({ path: "a.ts" }),
			(err) => err.code === "E_TOO_LARGE" && /32768/.test(err.message) && /anchors: false/.test(err.message),
		);

		// With the flag already off, repeating "anchors: false" is advice to do
		// what the call just did; the offset is the one thing left to fix.
		await assert.rejects(
			() => ws.read({ path: "a.ts", offset: "line 1", anchors: false }),
			(err) =>
				err.code === "E_TOO_LARGE" &&
				/integer `offset`/.test(err.message) &&
				!/anchors: false/.test(err.message),
		);

		// A field whose type is wrong is named before the anchor space is blamed:
		// checked after the row build, `offset: {}` here reported "too large to
		// anchor" (and suggested `anchors: false`) about a request whose only
		// mistake was the field, after paying a whole anchor build to say it.
		await assert.rejects(
			() => ws.read({ path: "a.ts", offset: {} }),
			(err) => err.code === "E_BAD_SHAPE" && /`offset`/.test(err.message) && !/32768/.test(err.message),
		);
		await assert.rejects(
			() => ws.read({ path: "a.ts", offset: true }),
			(err) => err.code === "E_BAD_SHAPE" && /`offset`/.test(err.message) && !/32768/.test(err.message),
		);
	} finally {
		await ws.cleanup();
	}
});

test("a plain read past the anchor space leaves no rows behind", async () => {
	// A snapshot's rows belong to its lines. Inheriting the previous generation's
	// rows would pin tags for lines that are gone (taking space out of a full
	// anchor pool) and hand the diff an array too short for the file it prints.
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		await ws.read({ path: "a.ts" });
		const grown = Array.from({ length: 33_000 }, (_, i) => `line ${i}`);
		await appendFile(ws.file, grown.join("\n") + "\n");

		await ws.read({ path: "a.ts", limit: 1, anchors: false });
		const snapshot = ws.snapshots.get(await realpath(ws.file));
		assert.ok(snapshot, "the plain read still refreshes the snapshot");
		assert.equal(snapshot.lines.length, 33_003);
		assert.equal(snapshot.rows.length, 0, "rows must be rows for the lines stored with them");
	} finally {
		await ws.cleanup();
	}
});

test("a plain read still works when the tag pool is full and a line changed", async () => {
	const ws = await workspace("a\nb\nc\n");
	try {
		const abs = await realpath(ws.file);
		const fullLines = Array.from({ length: 32_768 }, (_, i) => ({ text: `line ${i}`, eol: "\n" }));
		const fullRows = ws.snapshots.rowsFor(abs, fullLines);
		ws.snapshots.put({
			abs,
			display: "a.ts",
			lines: fullLines,
			rows: fullRows,
			served: Array.from({ length: fullRows.length }, (_, i) => i),
		});
		await writeFile(ws.file, "a\nB!\nc\n", "utf-8");
		const read = await ws.read({ path: "a.ts", anchors: false });
		assert.match(plain(read), /^a\.ts · 3 lines · no anchors\na\nB!\nc$/);
		// The failed rebuild must not revoke the old tags.
		assert.equal(ws.snapshots.get(abs)?.tags.size, 32_768);
	} finally {
		await ws.cleanup();
	}
});

test("a file at the anchor-space limit can be read again and lose a line", async () => {
	// Every tag is taken at the limit, so a rebuild must answer from the pin
	// instead of probing for a free tag. This is the difference between a file
	// that can be read once and one that can be worked on.
	const lines = Array.from({ length: 32_768 }, (_, i) => `line ${i}`);
	const ws = await workspace(`${lines.join("\n")}\n`);
	try {
		const first = await ws.read({ path: "a.ts", limit: 1 });
		const again = await ws.read({ path: "a.ts", limit: 1 });
		assert.match(plain(first), /^a\.ts · lines 1-1 of 32768\n/);
		assert.match(plain(again), /^a\.ts · lines 1-1 of 32768\n/, "a rebuild keeps every tag it owns");

		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rowsOf(again)[0]), text: "" }] });
		assert.ok((await ws.text()).startsWith("line 1\nline 2\n"));
	} finally {
		await ws.cleanup();
	}
});

test("an edit that needs rows for a file past the anchor space writes nothing", async () => {
	// The model may still hold anchors from before the file grew. Rendering the
	// `-` rows needs a tag for every dead line, so a file this size cannot be
	// diffed — the refusal has to come before the write, not after it.
	const lines = Array.from({ length: 32_766 }, (_, i) => `line ${i}`);
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await appendFile(ws.file, lines.join("\n") + "\n");
		// A plain read refreshes the snapshot to the grown file and keeps the tags
		// the model already holds; it stores no rows, because none can be built.
		await ws.read({ path: "a.ts", limit: 1, anchors: false });

		const before = await ws.text();
		await assert.rejects(
			() =>
				ws.edit({
					path: "a.ts",
					edits: [{ from: anchorOf(rows[0]), to: anchorOf(rows[2]), text: "" }],
				}),
			(err) => err.code === "E_TOO_LARGE",
		);
		assert.equal(await ws.text(), before, "the refusal wrote nothing");
	} finally {
		await ws.cleanup();
	}
});

/**
 * A one-line text whose tag is three digits, for this file's scope. Such a tag
 * is both a valid anchor and a plausible line number, which is exactly the
 * ambiguity the quoted-number rule has to resolve the same way every run.
 */
function digitTagText(scope) {
	for (let n = 0; n < 4096; n++) {
		const text = `digit ${n}`;
		const tag = buildAnchorRows([{ text, eol: "\n" }], [], [], scope)[0].tag;
		if (/^\d{3}$/.test(tag)) return { text, tag };
	}
	throw new Error("no all-digit tag among 4096 single-line texts");
}

test("a string holding only a number is a line, but a real anchor still wins", async () => {
	const ws = await workspace("one\ntwo\nthree\nfour\nfive\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const quoted = await ws.read({ path: "a.ts", offset: "2", limit: 1 });
		assert.match(plain(quoted), /^a\.ts · lines 2-2 of 5\n/);
		const padded = await ws.read({ path: "a.ts", offset: " 4 ", limit: 1 });
		assert.match(plain(padded), /^a\.ts · lines 4-4 of 5\n/);
		const decimal = await ws.read({ path: "a.ts", offset: "2.0", limit: 1 });
		assert.match(plain(decimal), /^a\.ts · lines 2-2 of 5\n/);
		const byAnchor = await ws.read({ path: "a.ts", offset: anchorOf(rows[1]), limit: 1 });
		assert.match(plain(byAnchor), /^a\.ts · lines 2-2 of 5\n/);

		// A tag that happens to be all digits is still an anchor: the lookup runs
		// before the number fallback, or line 123 would shadow its own row.
		const { text, tag } = digitTagText(await realpath(ws.file));
		await writeFile(ws.file, `${text}\ntail\n`, "utf-8");
		await ws.read({ path: "a.ts" });
		const byTag = await ws.read({ path: "a.ts", offset: tag, limit: 1 });
		assert.match(plain(byTag), new RegExp(`^a\\.ts · lines 1-1 of 2\\n${tag}│`));

		// Anything that is not a whole number stays on the anchor path.
		await assert.rejects(() => ws.read({ path: "a.ts", offset: "12x" }), /E_UNKNOWN/);
	} finally {
		await ws.cleanup();
	}
});

test("a quoted digit tag from another file is E_FOREIGN, not a line number", async () => {
	const ws = await workspace("one\ntwo\n");
	try {
		await ws.read({ path: "a.ts" });
		const other = join(ws.dir, "b.ts");
		await writeFile(other, "x\n", "utf-8");
		const { text, tag } = digitTagText(await realpath(other));
		await writeFile(other, `${text}\n`, "utf-8");
		await ws.read({ path: "b.ts" });
		// "Wrong file" is more useful news than silently serving line 123.
		await assert.rejects(
			() => ws.read({ path: "a.ts", offset: tag }),
			(err) => err.code === "E_FOREIGN" && /b\.ts/.test(err.message),
		);
	} finally {
		await ws.cleanup();
	}
});

test("a retired all-digit tag is not read as a line", async () => {
	const ws = await workspace("placeholder\n");
	try {
		const { text, tag } = digitTagText(await realpath(ws.file));
		await writeFile(ws.file, `${text}\ntail\n`, "utf-8");
		await ws.read({ path: "a.ts" });
		await ws.edit({ path: "a.ts", edits: [{ from: tag, text: "CHANGED" }] });
		// The tag was an address whose line changed; reading it as line 123 would
		// serve a window the model never asked for. Every other string still errors.
		await assert.rejects(() => ws.read({ path: "a.ts", offset: tag }), /E_UNKNOWN/);
	} finally {
		await ws.cleanup();
	}
});

test("a quoted offset on a file past the anchor space still reads plain", async () => {
	const body = Array.from({ length: 40_000 }, (_, i) => `L${i + 1}`);
	const ws = await workspace(`${body.join("\n")}\n`);
	try {
		// anchors: false is the escape hatch for files the anchor space cannot hold;
		// a quoted number must not close it by forcing a row build.
		const page = await ws.read({ path: "a.ts", offset: "20000", limit: 1, anchors: false });
		assert.match(plain(page), /^a\.ts · lines 20000-20000 of 40000 · no anchors\nL20000\n/);
	} finally {
		await ws.cleanup();
	}
});

test("an anchor from another file is E_FOREIGN when used as a read offset", async () => {
	// Re-reading this file cannot produce that tag, so the retry advice has to be
	// the same one `edit` gives: use this file's own rows.
	const ws = await workspace("one\ntwo\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await writeFile(join(ws.dir, "b.ts"), "other\n");
		await ws.read({ path: "b.ts" });
		await assert.rejects(
			() => ws.read({ path: "b.ts", offset: anchorOf(rows[0]) }),
			(err) => err.code === "E_FOREIGN" && /a\.ts/.test(err.message),
		);
	} finally {
		await ws.cleanup();
	}
});

test("a one-line file is counted in the singular", async () => {
	const ws = await workspace("only\n");
	try {
		assert.match(plain(await ws.read({ path: "a.ts" })), /^a\.ts · 1 line\n/);
	} finally {
		await ws.cleanup();
	}
});

test("a changed duplicate is refused instead of editing the other copy", async () => {
	const ws = await workspace("x\na\nx\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const first = anchorOf(rows[0]);
		await writeFile(ws.file, "y\na\nx\n", "utf-8");
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: first, text: "X" }] }),
			(error) => error.code === "E_STALE",
		);
		assert.equal(await ws.text(), "y\na\nx\n", "the other x was not touched");
	} finally {
		await ws.cleanup();
	}
});

test("a duplicate inserted at the old index cannot steal the anchor", async () => {
	const ws = await workspace("a\n}\nb\n}\nc\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const second = anchorOf(rows[3]);
		await writeFile(ws.file, "a\n}\nb\n}\n}\nc\n", "utf-8");
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: second, text: "B" }] }),
			(error) => error.code === "E_STALE" || error.code === "E_AMBIG",
		);
		assert.equal(await ws.text(), "a\n}\nb\n}\n}\nc\n", "the inserted copy was not touched");
	} finally {
		await ws.cleanup();
	}
});

test("a reordered duplicate group still edits the block the model named", async () => {
	const ws = await workspace("fnA() {\n  x = 1;\n}\nfnB() {\n  x = 1;\n}\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const inFnA = anchorOf(rows[1]);
		await writeFile(ws.file, "fnB() {\n  x = 1;\n}\nfnA() {\n  x = 1;\n}\n", "utf-8");
		await ws.read({ path: "a.ts" });
		await ws.edit({ path: "a.ts", edits: [{ from: inFnA, text: "  x = 2;" }] });
		assert.equal(await ws.text(), "fnB() {\n  x = 1;\n}\nfnA() {\n  x = 2;\n}\n", "the edit landed in fnA, not fnB");
	} finally {
		await ws.cleanup();
	}
});

test("read then edit by anchor, then chain without re-reading", async () => {
	const ws = await workspace("const a = 1;\nconst b = 2;\n");
	try {
		const read = await ws.read({ path: "a.ts" });
		const rows = rowsOf(read);
		assert.equal(rows.length, 2);
		assert.match(read.content[0].text, /^a\.ts · 2 lines/);

		const first = anchorOf(rows[0]);
		const result = await ws.edit({ path: "a.ts", edits: [{ from: first, text: "const a = 10;" }] });
		assert.match(result.content[0].text, /^edited a\.ts \(-1 \+1\)/);
		assert.equal(await ws.text(), "const a = 10;\nconst b = 2;\n");

		const added = rowsOf(result).find((row) => row.includes("const a = 10;"));
		assert.ok(added, "diff carries the new row");

		const newAnchor = anchorOf(added);
		const second = await ws.edit({ path: "a.ts", edits: [{ from: newAnchor, text: "const a = 100;" }] });
		assert.match(second.content[0].text, /edited a\.ts/);
		assert.equal(await ws.text(), "const a = 100;\nconst b = 2;\n");
	} finally {
		await ws.cleanup();
	}
});

test("a line that moved is edited in its new position", async () => {
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const target = anchorOf(rows[1]);
		await writeFile(ws.file, "zero\none\ntwo\nthree\n", "utf-8");
		await ws.edit({ path: "a.ts", edits: [{ from: target, text: "TWO" }] });
		assert.equal(await ws.text(), "zero\none\nTWO\nthree\n");
	} finally {
		await ws.cleanup();
	}
});

test("a range whose interior changed on disk writes nothing", async () => {
	// Both endpoints are still there, but a line the model never saw was inserted
	// between them. Applying the range would delete that line silently, so the
	// whole edit has to be refused and the current window handed back.
	const ws = await workspace("A\nB\nC\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await writeFile(ws.file, "A\nB\nZ\nC\n", "utf-8");
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), to: anchorOf(rows[2]), text: "X" }] }),
			(error) => error.code === "E_STALE" && /Z/.test(error.message),
		);
		assert.equal(await ws.text(), "A\nB\nZ\nC\n", "the refusal wrote nothing");
	} finally {
		await ws.cleanup();
	}
});

test("a range that only moved as a block still applies", async () => {
	// Unrelated lines inserted above shift every index; the interior is intact,
	// so the range is the same block of lines the model read.
	const ws = await workspace("A\nB\nC\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await writeFile(ws.file, "zero\nA\nB\nC\n", "utf-8");
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), to: anchorOf(rows[2]), text: "X" }] });
		assert.equal(await ws.text(), "zero\nX\n");
	} finally {
		await ws.cleanup();
	}
});

test("a range over lines that were never served writes nothing", async () => {
	// Two windows of one file: 1–3 and 12. Lines 4–11 are in the snapshot (the
	// read built the whole file) but were never printed, so a range 1..12 would
	// replace eight lines the model never saw. Content equality cannot catch that
	// — nothing changed on disk — so the range has to check the tags themselves.
	const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
	const ws = await workspace(`${lines.join("\n")}\n`);
	try {
		const head = rowsOf(await ws.read({ path: "a.ts", offset: 1, limit: 3 }));
		const tail = rowsOf(await ws.read({ path: "a.ts", offset: 12, limit: 1 }));
		assert.equal(head.length, 3);
		assert.equal(tail.length, 1);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: anchorOf(head[0]), to: anchorOf(tail[0]), text: "X" }] }),
			(error) => error.code === "E_STALE" && /never served/.test(error.message) && /line 4/.test(error.message),
		);
		assert.equal(await ws.text(), `${lines.join("\n")}\n`, "the refusal wrote nothing");
	} finally {
		await ws.cleanup();
	}
});

test("an insertion beside a range only needs its two ends served", async () => {
	// `at` inserts instead of replacing, so the range is a landmark: the gap
	// between two served ends is not rewritten and must not be refused for it.
	const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
	const ws = await workspace(`${lines.join("\n")}\n`);
	try {
		const head = rowsOf(await ws.read({ path: "a.ts", offset: 1, limit: 3 }));
		const tail = rowsOf(await ws.read({ path: "a.ts", offset: 12, limit: 1 }));
		await ws.edit({
			path: "a.ts",
			edits: [{ from: anchorOf(head[0]), to: anchorOf(tail[0]), at: "after", text: "NEW" }],
		});
		assert.equal(await ws.text(), `${lines.join("\n")}\nNEW\n`);
	} finally {
		await ws.cleanup();
	}
});

test("a tag served for one file is refused on another file with the same text", async () => {
	// Tags are scoped to the file that issued them: the same text in two files
	// must not yield the same tag, or a tag remembered from `a.ts` would silently
	// edit a line in `b.ts` and `E_FOREIGN` could never catch it.
	const ws = await workspace("same\n");
	try {
		await writeFile(join(ws.dir, "b.ts"), "same\n", "utf-8");
		const aTag = anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]);
		const bTag = anchorOf(rowsOf(await ws.read({ path: "b.ts" }))[0]);
		assert.notEqual(aTag, bTag, "two files must not issue the same tag for one line");
		await assert.rejects(
			() => ws.edit({ path: "b.ts", edits: [{ from: aTag, text: "X" }] }),
			(error) => error.code === "E_FOREIGN" && /a\.ts/.test(error.message),
		);
		assert.equal(await readFile(join(ws.dir, "b.ts"), "utf-8"), "same\n", "and b.ts was not touched");
	} finally {
		await ws.cleanup();
	}
});

test("an edit that empties a file retires the tags of its lines", async () => {
	// The file now has no lines, so no served tag names anything. Keeping them
	// alive would let a later rebuild pin one onto a new line with the same text.
	const ws = await workspace("only\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const tag = anchorOf(rows[0]);
		await ws.edit({ path: "a.ts", edits: [{ from: tag, text: "" }] });
		const snapshot = ws.snapshots.get(await realpath(ws.file));
		assert.equal(snapshot.lines.length, 0);
		assert.equal(snapshot.tags.size, 0);
		assert.equal(snapshot.dead.has(tag), true);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: tag, text: "again" }] }),
			(error) => error.code === "E_STALE",
		);
	} finally {
		await ws.cleanup();
	}
});

test("a changed line is refused with the current row", async () => {
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const target = anchorOf(rows[1]);
		await writeFile(ws.file, "one\nTWO!\nthree\n", "utf-8");
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: target, text: "two" }] }),
			(error) => {
				assert.match(error.message, /E_STALE/);
				assert.match(error.message, /TWO!/);
				return true;
			},
		);
		assert.equal(await ws.text(), "one\nTWO!\nthree\n");
	} finally {
		await ws.cleanup();
	}
});

test("the anchor printed in a rejection can be used immediately", async () => {
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await writeFile(ws.file, "zero\none\nTWO!\nthree\n", "utf-8");
		const message = await ws
			.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[1]), text: "two" }] })
			.then(() => assert.fail("the edit should have been refused"))
			.catch((error) => error.message);

		const fresh = rowsOf({ content: [{ text: message }] }).find((row) => row.includes("TWO!"));
		assert.ok(fresh, "the refusal carries the current row");

		// No read in between: the rejection's own anchor has to work.
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(fresh), text: "TWO" }] });
		assert.equal(await ws.text(), "zero\none\nTWO\nthree\n");
	} finally {
		await ws.cleanup();
	}
});

test("editing without reading is refused", async () => {
	const ws = await workspace("a\n");
	try {
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: "abc", text: "b" }] }), /E_UNKNOWN/);
	} finally {
		await ws.cleanup();
	}
});

test("an edit accepts a row pasted as its anchor", async () => {
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const row = rowsOf(await ws.read({ path: "a.ts" }))[1];
		await ws.edit({ path: "a.ts", edits: [{ from: row, text: "TWO" }] });
		assert.equal(await ws.text(), "one\nTWO\nthree\n");
	} finally {
		await ws.cleanup();
	}
});

test("a diff's + row is accepted as an anchor by read and edit", async () => {
	const ws = await workspace("one\ntwo\nthree\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const result = await ws.edit({ path: "a.ts", edits: [{ from: rows[1], text: "TWO" }] });
		const plus = plain(result)
			.split("\n")
			.find((line) => line.startsWith("+ "));
		assert.ok(plus, "the diff carries a + row");

		const view = await ws.read({ path: "a.ts", offset: plus, limit: 1 });
		assert.match(plain(view), /^a\.ts · lines 2-2 of 3\n/);
		await ws.edit({ path: "a.ts", edits: [{ from: plus, text: "TWO!" }] });
		assert.equal(await ws.text(), "one\nTWO!\nthree\n");
	} finally {
		await ws.cleanup();
	}
});

test("an edit after the file is deleted is E_NOT_FOUND, not E_IO", async () => {
	const ws = await workspace("one\ntwo\n");
	try {
		const row = rowsOf(await ws.read({ path: "a.ts" }))[0];
		await unlink(ws.file);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: anchorOf(row), text: "ONE" }] }),
			(err) => err.code === "E_NOT_FOUND" && /no longer exists/.test(err.message),
		);
	} finally {
		await ws.cleanup();
	}
});

test("a deleted file behind a path alias is still E_NOT_FOUND", async (t) => {
	const ws = await workspace("one\ntwo\n");
	const aliasDir = `${ws.dir}-alias`;
	let linked = false;
	try {
		await symlink(ws.dir, aliasDir, process.platform === "win32" ? "junction" : "dir");
		linked = true;
	} catch (error) {
		const code = error.code;
		if (code === "EPERM" || code === "EACCES" || code === "ENOSYS" || code === "EBADF") {
			t.skip(`path aliases unavailable here: ${code}`);
			return;
		}
		throw error;
	}
	try {
		const aliasFile = join(aliasDir, "a.ts");
		const row = rowsOf(await ws.read({ path: aliasFile }))[0];
		await unlink(ws.file);
		await assert.rejects(
			() => ws.edit({ path: aliasFile, edits: [{ from: anchorOf(row), text: "ONE" }] }),
			(err) => err.code === "E_NOT_FOUND" && /no longer exists/.test(err.message),
		);
	} finally {
		if (linked) await unlink(aliasDir);
		await ws.cleanup();
	}
});

test("CRLF files keep CRLF and never gain a stray CR", async () => {
	const ws = await workspace("a\r\nb\r\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		assert.ok(rows.every((row) => !row.includes("\r")));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "A" }] });
		assert.equal(await ws.text(), "A\r\nb\r\n");
	} finally {
		await ws.cleanup();
	}
});

test("deleting a range and inserting after the last line", async () => {
	const ws = await workspace("a\nb\nc\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[1]), text: "" }] });
		assert.equal(await ws.text(), "a\nc\n");

		const rows2 = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows2[1]), text: "d", at: "after" }] });
		assert.equal(await ws.text(), "a\nc\nd\n");
	} finally {
		await ws.cleanup();
	}
});

test("an omitted `text` deletes, and the receipt says it out loud", async () => {
	const ws = await workspace("a\nb\nc\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const result = await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[1]) }] });
		assert.equal(await ws.text(), "a\nc\n");
		assert.match(plain(result), /`text` was omitted, so 1 line\(s\) were deleted/);
		assert.match(plain(result), /send undo: true/);

		// The note is actionable, not decorative: the undo it names works.
		await ws.edit({ path: "a.ts", undo: true });
		assert.equal(await ws.text(), "a\nb\nc\n");
	} finally {
		await ws.cleanup();
	}
});

test("a deletion the model spelled out gets no lecture", async () => {
	const ws = await workspace("a\nb\nc\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const result = await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[1]), text: "" }] });
		assert.equal(await ws.text(), "a\nc\n");
		assert.doesNotMatch(plain(result), /omitted/);
	} finally {
		await ws.cleanup();
	}
});

test("an omitted `text` beside real replacements counts only the lines it took", async () => {
	const ws = await workspace("a\nb\nc\nd\ne\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const result = await ws.edit({
			path: "a.ts",
			edits: [
				{ from: anchorOf(rows[0]), text: "A" },
				{ from: anchorOf(rows[2]), to: anchorOf(rows[3]) },
			],
		});
		assert.equal(await ws.text(), "A\nb\ne\n");
		assert.match(plain(result), /so 2 line\(s\) were deleted/);
		assert.doesNotMatch(plain(result), /so 3 line\(s\)/);
	} finally {
		await ws.cleanup();
	}
});

test("a no-op is reported, and three in a row stop", async () => {

	const ws = await workspace("a\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const anchor = anchorOf(rows[0]);
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: anchor, text: "a" }] }), /E_NOOP/);
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: anchor, text: "a" }] }), /E_NOOP/);
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: anchor, text: "a" }] }), /E_LOOP/);
	} finally {
		await ws.cleanup();
	}
});

test("a no-op on a different edit starts its own count", async () => {
	// The count is per edit, not per file: switching to another no-op used to
	// inherit the previous one's tally and report "sent 4 times" on its second.
	const ws = await workspace("a\nb\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const first = anchorOf(rows[0]);
		const second = anchorOf(rows[1]);
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: first, text: "a" }] }), /E_NOOP/);
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: first, text: "a" }] }), /E_NOOP/);
		// A different edit is a different mistake: its first attempt is still E_NOOP.
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: second, text: "b" }] }), /E_NOOP/);
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: second, text: "b" }] }), /E_NOOP/);
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: second, text: "b" }] }), /E_LOOP/);
	} finally {
		await ws.cleanup();
	}
});

test("text with a NUL byte is refused, so the file cannot become binary", async () => {
	const ws = await workspace("a\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "x\u0000y" }] }), /E_BAD_SHAPE/);
		assert.equal(await ws.text(), "a\n");
	} finally {
		await ws.cleanup();
	}
});

test("an edit refuses a file that became binary after it was read", async () => {
	const ws = await workspace("a\nb\nc\n");
	try {
		const first = anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]);
		await writeFile(ws.file, "a\nb\nc\0\n");
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: first, text: "A" }] }),
			(err) => err.code === "E_BAD_SHAPE" && /binary file/.test(err.message),
		);
		assert.equal(await ws.text(), "a\nb\nc\0\n");
	} finally {
		await ws.cleanup();
	}
});

test("limit follows slice semantics, and an empty page is refused", async () => {
	const ws = await workspace("a\nb\nc\n");
	try {
		const asked = (params) => ws.read({ path: "a.ts", ...params });
		assert.match(plain(await asked({ limit: -1 })), /a\.ts · lines 1-2 of 3/);
		assert.match(plain(await asked({ limit: 2 })), /a\.ts · lines 1-2 of 3/);
		await assert.rejects(() => asked({ limit: 0 }), /E_BAD_SHAPE/);
		// A negative limit longer than what is left behind the offset: legal
		// arithmetic, but the page would read "lines 3-2 of 3".
		await assert.rejects(() => asked({ limit: -5 }), /E_BAD_SHAPE/);
		await assert.rejects(() => asked({ offset: 3, limit: -1 }), /E_BAD_SHAPE/);
		await assert.rejects(() => asked({ offset: 4 }), /E_BAD_SHAPE/);
		// A number sent as a string has one reading, so `limit: "2"` is a limit —
		// the same tolerance `offset` has had since 0.4.1 — and text that is not a
		// number is named by the value it arrived as.
		assert.match(plain(await asked({ limit: "2" })), /a\.ts · lines 1-2 of 3/);
		assert.match(plain(await asked({ limit: " -1 " })), /a\.ts · lines 1-2 of 3/);
		await assert.rejects(
			() => asked({ limit: "many" }),
			(error) => error.code === "E_BAD_SHAPE" && /limit many is not a number/.test(error.message),
		);
		// An `offset` that is neither a line nor an anchor used to be dropped and
		// the first page served, as if the field had not been sent at all. A `NaN`
		// is a number and still not an address: same refusal, not the same silence.
		await assert.rejects(
			() => asked({ offset: [2] }),
			(error) => error.code === "E_BAD_SHAPE" && /line number or an anchor/.test(error.message),
		);
		await assert.rejects(
			() => asked({ offset: Number.NaN }),
			(error) => error.code === "E_BAD_SHAPE" && /line number or an anchor/.test(error.message),
		);
	} finally {
		await ws.cleanup();
	}
});

test("a batch sent bottom-up edits the lines it names", async () => {
	const ws = await workspace("a\nb\nc\nd\ne\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({
			path: "a.ts",
			edits: [
				{ from: anchorOf(rows[3]), text: "D1\nD2" },
				{ from: anchorOf(rows[0]), text: "A1\nA2" },
			],
		});
		assert.equal(await ws.text(), "A1\nA2\nb\nc\nD1\nD2\ne\n");
	} finally {
		await ws.cleanup();
	}
});

test("editing through a symlink writes the file it points at", async (t) => {
	const ws = await workspace("a\n");
	try {
		const link = join(ws.dir, "link.ts");
		try {
			await symlink(ws.file, link, "file");
		} catch (error) {
			// Creating a symlink needs a privilege Windows does not grant by default.
			t.skip(`symlinks unavailable here: ${error.code}`);
			return;
		}
		const rows = rowsOf(await ws.read({ path: "link.ts" }));
		await ws.edit({ path: "link.ts", edits: [{ from: anchorOf(rows[0]), text: "b" }] });
		assert.equal(await ws.text(), "b\n", "the target must hold the new content");
		assert.equal((await lstat(link)).isSymbolicLink(), true, "the link must still be a link");
	} finally {
		await ws.cleanup();
	}
});

test("undo does not authorize rows the model never saw", async () => {
	const ws = await workspace("a\nb\nc\nd\ne\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts", limit: 2 }));
		assert.equal(rows.length, 2);
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "A" }] });
		await ws.edit({ path: "a.ts", undo: true });

		// The anchor of a row that was never served: the same file, same content,
		// so the tag is the one a read would produce — but no read showed it.
		const { buildAnchorRows } = await import("../dist/src/protocol.js");
		const unseen = buildAnchorRows("a\nb\nc\nd\ne\n".split("\n").slice(0, 5).map((text) => ({ text, eol: "\n" })))[4];
		await assert.rejects(() => ws.edit({ path: "a.ts", edits: [{ from: unseen.tag, text: "E" }] }), /E_UNKNOWN/);
	} finally {
		await ws.cleanup();
	}
});

test("undo restores the previous bytes", async () => {
	const ws = await workspace("a\r\nb\r\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "A" }] });
		assert.equal(await ws.text(), "A\r\nb\r\n");
		await ws.edit({ path: "a.ts", undo: true });
		assert.equal(await ws.text(), "a\r\nb\r\n");
	} finally {
		await ws.cleanup();
	}
});

test("undo with edits in one call is refused, not answered halfway", async () => {
	// The tool used to run the undo and drop the edits without a word: a write, made
	// for half of what the model asked. One call, one action — and since nothing
	// happened, the undo record is still there for the follow-up.
	const ws = await workspace("one\ntwo\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "ONE" }] });
		await assert.rejects(
			() => ws.edit({ path: "a.ts", undo: true, edits: [{ from: anchorOf(rows[1]), text: "TWO" }] }),
			(error) => error.code === "E_BAD_SHAPE" && /undo/.test(error.message),
		);
		assert.equal(await ws.text(), "ONE\ntwo\n");

		await ws.edit({ path: "a.ts", undo: true });
		assert.equal(await ws.text(), "one\ntwo\n");
	} finally {
		await ws.cleanup();
	}
});

test("undo on a full anchor space never restores bytes then reports failure", async () => {
	// On the exact 32,768-line boundary, undo used to write first and rebuild the
	// snapshot second. The rebuild can fail at full space; the tool then reported
	// E_TOO_LARGE even though the bytes were already restored. Either outcome is
	// acceptable now, but the file must not change when the call fails.
	const original = Array.from({ length: 32_768 }, (_, i) => `line ${i}`).join("\n") + "\n";
	const ws = await workspace(original);
	try {
		const row = rowsOf(await ws.read({ path: "a.ts", limit: 1 }))[0];
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(row), text: "" }] });
		const afterDelete = await ws.text();
		try {
			await ws.edit({ path: "a.ts", undo: true });
			assert.equal(await ws.text(), original);
		} catch (error) {
			assert.equal(error.code, "E_TOO_LARGE");
			assert.equal(await ws.text(), afterDelete);
		}
	} finally {
		await ws.cleanup();
	}
});

test("undo refuses a file that has grown past the read limit instead of loading it", async () => {
	const ws = await workspace("a\nb\nc\n");
	try {
		const first = anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]);
		await ws.edit({ path: "a.ts", edits: [{ from: first, text: "A" }] });

		// Sparse: this costs no disk, but reading it would cost 100MB of memory.
		await truncate(ws.file, MAX_FILE_BYTES + 1);
		await assert.rejects(
			() => ws.edit({ path: "a.ts", undo: true }),
			(err) => err.code === "E_TOO_LARGE",
		);
	} finally {
		await ws.cleanup();
	}
});

test("overlapping edits write nothing", async () => {
	const ws = await workspace("a\nb\nc\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await assert.rejects(
			() =>
				ws.edit({
					path: "a.ts",
					edits: [
						{ from: anchorOf(rows[0]), to: anchorOf(rows[1]), text: "x" },
						{ from: anchorOf(rows[1]), to: anchorOf(rows[2]), text: "y" },
					],
				}),
			/E_OVERLAP/,
		);
		assert.equal(await ws.text(), "a\nb\nc\n");
	} finally {
		await ws.cleanup();
	}
});

test("edits as a JSON string or a single object are accepted", async () => {
	const ws = await workspace("a\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const anchor = anchorOf(rows[0]);
		await ws.edit({ path: "a.ts", edits: JSON.stringify([{ from: anchor, text: "b" }]) });
		assert.equal(await ws.text(), "b\n");
		await ws.edit({ path: "a.ts", edits: { from: anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]), text: "c" } });
		assert.equal(await ws.text(), "c\n");
	} finally {
		await ws.cleanup();
	}
});

test("an empty file serves one row and accepts content", async () => {
	const ws = await workspace("");
	try {
		const read = await ws.read({ path: "a.ts" });
		assert.match(read.content[0].text, /· empty/);
		const rows = rowsOf(read);
		assert.equal(rows.length, 1);
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "hello\nworld" }] });
		assert.equal(await ws.text(), "hello\nworld");
	} finally {
		await ws.cleanup();
	}
});

test("an empty file becomes one line whichever side the insertion names", async () => {
	// One intent, three spellings: neither the bytes nor the receipt may depend on
	// the word `at`. A file with no lines has no line to sit beside, so both sides
	// of its only row mean "this is the first line" — and, since the file ended
	// without a newline, the line it gets ends without one too.
	//
	// Tags are per-file since 0.4.0, so three runs in three temp directories
	// cannot print the same tag; the receipt is compared with the tags masked.
	const masked = (text) => text.replace(/^([ +-] )[0-9a-hjkmnp-tv-z]{3}\u2502/gm, "$1aaa\u2502");
	const receipts = [];
	for (const at of ["after", "before", undefined]) {
		const ws = await workspace("");
		try {
			const anchor = anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]);
			const edits = at === undefined ? [{ from: anchor, text: "first" }] : [{ from: anchor, at, text: "first" }];
			const result = await ws.edit({ path: "a.ts", edits });
			assert.equal(await ws.text(), "first", `at:${at} writes no blank line`);
			// The row it printed is the file's only line, and it is live: a receipt
			// the model cannot act on is the bug this test exists for.
			const added = rowsOf(result).find((row) => row.includes("first"));
			assert.ok(added, `at:${at} receipt has the row it wrote`);
			await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(added), text: "second" }] });
			assert.equal(await ws.text(), "second", `at:${at} printed anchor is usable`);
			receipts.push({ at, text: masked(plain(result)) });
		} finally {
			await ws.cleanup();
		}
	}
	const baseline = receipts.find((r) => r.at === undefined).text;
	for (const { at, text } of receipts) {
		if (at === undefined) continue;
		assert.equal(text, baseline, `at:"${at}" reads like no \`at\` at all`);
	}
});

test("two first lines for an empty file collide instead of one winning", async () => {
	const ws = await workspace("");
	try {
		const anchor = anchorOf(rowsOf(await ws.read({ path: "a.ts" }))[0]);
		await assert.rejects(
			() =>
				ws.edit({
					path: "a.ts",
					edits: [
						{ from: anchor, at: "after", text: "one" },
						{ from: anchor, at: "after", text: "two" },
					],
				}),
			/E_OVERLAP/,
		);
		assert.equal(await ws.text(), "", "a refused batch writes nothing");
	} finally {
		await ws.cleanup();
	}
});

test("a cancelled call stops before it reads or writes", async () => {
	// These tools replace the built-in pair, and the built-in rejects as soon as the
	// host aborts. An abort that was ignored kept reading a page (or waiting out the
	// mutation queue and the lock) for a turn the user had already cancelled.
	const ws = await workspace("one\ntwo\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const cancelled = new AbortController();
		cancelled.abort();
		await assert.rejects(
			() => ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "ONE" }] }, cancelled.signal),
			(error) => error.message === "Operation aborted",
		);
		assert.equal(await ws.text(), "one\ntwo\n");
	} finally {
		await ws.cleanup();
	}

	// A cancelled read took the page and stored a snapshot for it; now it returns
	// nothing at all, exactly like the built-in.
	const fresh = await workspace("alpha\nbeta\n");
	try {
		const cancelled = new AbortController();
		cancelled.abort();
		await assert.rejects(
			() => fresh.read({ path: "a.ts" }, cancelled.signal),
			(error) => error.message === "Operation aborted",
		);
		assert.equal(fresh.snapshots.get(await realpath(fresh.file)), undefined);
	} finally {
		await fresh.cleanup();
	}
});

test("tags kept across a plain read keep their physical lines when duplicate rows are rebuilt", async () => {
	// Reading the tail window before the head puts the snapshot's tags out of
	// line order. A plain read of the same file grown past the anchor space keeps
	// those tags without rows; shrinking the file back then rebuilds every row
	// from the tag map. Matching the old duplicate group by tag order instead of
	// line order swaps two copies, and an edit lands on the wrong line.
	const ws = await workspace("a\nx\nx\nx\nx\nb\n");
	try {
		const tail = rowsOf(await ws.read({ path: "a.ts", offset: 4, limit: 3 }));
		const head = rowsOf(await ws.read({ path: "a.ts", offset: 1, limit: 3 }));
		assert.equal(head[2], `${anchorOf(head[2])}│x`);
		await appendFile(ws.file, Array.from({ length: 33_000 }, (_, i) => `pad ${i}`).join("\n") + "\n");
		await ws.read({ path: "a.ts", limit: 1, anchors: false });
		assert.equal(tail.length, 3);
		await writeFile(ws.file, "a\nx\nx\nx\nx\nb\n", "utf-8");
		// Reading the head again rebuilds the snapshot from the kept tags.
		await ws.read({ path: "a.ts", offset: 1, limit: 3 });
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(head[2]), text: "X" }] });
		assert.equal(await ws.text(), "a\nx\nX\nx\nx\nb\n", "the edit must change the copy the anchor was served for");
	} finally {
		await ws.cleanup();
	}
});

test("a null limit reads like an omitted limit, and blank address fields get a shape error", async () => {
	const ws = await workspace("a\nb\n");
	try {
		const page = await ws.read({ path: "a.ts", limit: null });
		assert.match(plain(page), /^a\.ts · 2 lines\n/);
		// `offset: null` was already read as "not sent"; `limit: null` has to say
		// the same thing instead of "null is not a number of lines".
		assert.doesNotMatch(plain(page), /lines 1-1/);
		for (const offset of ["", "  ", "\u00A0"]) {
			await assert.rejects(
				() => ws.read({ path: "a.ts", offset }),
				(error) => error.code === "E_BAD_SHAPE" && /offset/.test(error.message) && /empty/.test(error.message),
				`offset ${JSON.stringify(offset)} was not refused as empty`,
			);
		}
		for (const limit of ["", "  "]) {
			await assert.rejects(
				() => ws.read({ path: "a.ts", limit }),
				(error) => error.code === "E_BAD_SHAPE" && /limit/.test(error.message) && /empty/.test(error.message),
				`limit ${JSON.stringify(limit)} was not refused as empty`,
			);
		}
	} finally {
		await ws.cleanup();
	}
});

test("a path wrapped in unicode spaces or an @ prefix still names the file", async () => {
	const ws = await workspace("one\ntwo\n");
	try {
		// Unicode spaces become plain spaces first and are trimmed after; an
		// older order stripped `@` after trimming only, leaving `@ a.ts` as
		// " a.ts" with a leading space that no file has.
		for (const path of ["\u00A0a.ts", "a.ts\u3000", " @a.ts\u00A0", "\u3000a.ts ", "@a.ts", "@ a.ts", "@\u00A0a.ts"]) {
			const result = await ws.read({ path });
			assert.equal(rowsOf(result).length, 2, `${JSON.stringify(path)} did not open a.ts`);
		}
		// An interior unicode space is the ordinary space in a file's name.
		await writeFile(join(ws.dir, "a b.ts"), "x\n", "utf-8");
		assert.equal(rowsOf(await ws.read({ path: "a\u00A0b.ts" })).length, 1);
		const rows = rowsOf(await ws.read({ path: "\u00A0a.ts" }));
		await ws.edit({ path: "@\u3000a.ts", edits: [{ from: anchorOf(rows[1]), text: "TWO" }] });
		assert.equal(await ws.text(), "one\nTWO\n");
	} finally {
		await ws.cleanup();
	}
});

test("E_LOOP forgets attempts once the file is read again", async () => {
	const ws = await workspace("a\nb\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		const edit = (from) => ws.edit({ path: "a.ts", edits: [{ from, text: "a" }] });
		await assert.rejects(() => edit(anchorOf(rows[0])), (error) => error.code === "E_NOOP");
		await assert.rejects(() => edit(anchorOf(rows[0])), (error) => error.code === "E_NOOP");
		await assert.rejects(() => edit(anchorOf(rows[0])), (error) => error.code === "E_LOOP");
		// A fresh read is new evidence the model checked the line again; the next
		// identical no-op is answered as a no-op, not as a loop across snapshots.
		const again = rowsOf(await ws.read({ path: "a.ts" }));
		await assert.rejects(() => edit(anchorOf(again[0])), (error) => error.code === "E_NOOP");
	} finally {
		await ws.cleanup();
	}
});

test("a failed undo write is reported as E_IO with an unknown publication", async (t) => {
	const ws = await workspace("alpha\nbeta\n");
	try {
		const rows = rowsOf(await ws.read({ path: "a.ts" }));
		await ws.edit({ path: "a.ts", edits: [{ from: anchorOf(rows[0]), text: "ALPHA" }] });
		// Force the atomic replace to fail while stat and read still succeed: a
		// read-only target blocks the rename on Windows, a read-only directory
		// blocks the temp file on POSIX. Root ignores directory modes.
		if (process.platform === "win32") await chmod(ws.file, 0o444);
		else if (process.getuid?.() !== 0) await chmod(ws.dir, 0o555);
		else {
			t.skip("root bypasses a read-only directory");
			return;
		}
		await assert.rejects(
			() => ws.edit({ path: "a.ts", undo: true }),
			(error) => {
				assert.equal(error.code, "E_IO");
				assert.match(error.message, /undoing a\.ts failed/);
				assert.match(error.message, /undo may have landed/);
				assert.match(error.message, /publication: UNKNOWN/);
				return true;
			},
		);
		assert.equal(await ws.text(), "ALPHA\nbeta\n");
	} finally {
		if (process.platform !== "win32") await chmod(ws.dir, 0o755).catch(() => {});
		await ws.cleanup();
	}
});
