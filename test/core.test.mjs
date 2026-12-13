import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildAnchorRows, isAnchor, renderRow, ANCHOR_LENGTH } = await jiti.import("../src/protocol.ts");
const { SnapshotStore } = await jiti.import("../src/snapshot.ts");
const { splitLines, joinLines, textToLines } = await jiti.import("../src/bytes.ts");
const { applyEdits } = await jiti.import("../src/apply.ts");

const line = (text, eol = "\n") => ({ text, eol });

test("anchors are 3 base32 characters", () => {
	const rows = buildAnchorRows([line("a"), line("b")]);
	for (const row of rows) {
		assert.equal(row.tag.length, ANCHOR_LENGTH);
		assert.ok(isAnchor(row.tag));
	}
});

test("identical lines get distinct anchors and distinct occurrence indexes", () => {
	const rows = buildAnchorRows([line("}"), line("a"), line("}")]);
	assert.notEqual(rows[0].tag, rows[2].tag);
	assert.equal(rows[0].k, 0);
	assert.equal(rows[2].k, 1);
});

test("an anchor survives unrelated lines moving", () => {
	const before = buildAnchorRows([line("first"), line("target")]);
	const after = buildAnchorRows([line("inserted"), line("first"), line("target")]);
	assert.equal(before[1].tag, after[2].tag);
});

test("a tag belongs to one file: the same line issues different tags in two files", () => {
	// The scope is the snapshot key. Without it, two files holding the same text
	// issue the same tag, and a tag remembered from one edits the other silently.
	const one = buildAnchorRows([line("}")], [], [], "/tmp/a.ts")[0].tag;
	const two = buildAnchorRows([line("}")], [], [], "/tmp/b.ts")[0].tag;
	assert.notEqual(one, two, "two files, two tags");
	assert.equal(buildAnchorRows([line("}")], [], [], "/tmp/a.ts")[0].tag, one, "the same file keeps issuing the same tag");
	assert.equal(
		buildAnchorRows([line("}")])[0].tag,
		buildAnchorRows([line("}")])[0].tag,
		"no scope still means content only, so the unit tests' pinned tags hold",
	);
});

test("rows render as tag│content", () => {
	const rows = buildAnchorRows([line("const a = 1;")]);
	assert.equal(renderRow(rows[0], "const a = 1;"), `${rows[0].tag}\u2502const a = 1;`);
});

test("splitLines keeps every terminator and drops no content", () => {
	const cases = ["a\nb\nc", "a\r\nb\r\nc", "a\rb\r", "", "\n\n", "a\n"];
	for (const text of cases) {
		assert.equal(joinLines(splitLines(text)), text, `roundtrip ${JSON.stringify(text)}`);
	}
	assert.deepEqual(splitLines("a\r\nb"), [line("a", "\r\n"), line("b", "")]);
	assert.deepEqual(splitLines("a\rb\r"), [line("a", "\r"), line("b", "\r")]);
	assert.deepEqual(splitLines("a\n"), [line("a", "\n")]);
});

test("textToLines ignores one trailing newline and stray CRs", () => {
	assert.deepEqual(textToLines("a\nb\n"), ["a", "b"]);
	assert.deepEqual(textToLines("a\r\nb"), ["a", "b"]);
	assert.deepEqual(textToLines(""), []);
	assert.deepEqual(textToLines("\n\n"), ["", ""]);
});

test("replace one line keeps the file's CRLF terminators", () => {
	const doc = [line("a", "\r\n"), line("b", "\r\n"), line("c", "\r\n")];
	const out = applyEdits(doc, [{ start: 1, end: 1, newLines: ["B"] }]);
	assert.equal(joinLines(out), "a\r\nB\r\nc\r\n");
});

test("a 1:1 replacement keeps each slot's own terminator", () => {
	// The model replaced the text of two lines, not the file's line-ending
	// style. A mixed file must stay mixed, including an unterminated last line.
	const doc = splitLines("one\r\ntwo\nthree\r\nfour");
	const out = applyEdits(doc, [{ start: 0, end: 3, newLines: ["ONE", "TWO", "THREE", "FOUR"] }]);
	assert.equal(joinLines(out), "ONE\r\nTWO\nTHREE\r\nFOUR");
});

test("an insertion copies the anchor line's terminator, not the next one's", () => {
	// In a mixed file, a line inserted after a CRLF line belongs to that line's
	// style even when the following line happens to be LF.
	assert.equal(
		joinLines(applyEdits(splitLines("a\r\nb\nc\n"), [{ start: 0, end: 0, newLines: ["x"], at: "after" }])),
		"a\r\nx\r\nb\nc\n",
	);
	// ...and the same rule mirrored: inserted before a CRLF line, it is CRLF.
	assert.equal(
		joinLines(applyEdits(splitLines("a\nb\r\nc\n"), [{ start: 1, end: 1, newLines: ["y"], at: "before" }])),
		"a\ny\r\nb\r\nc\n",
	);
});

test("delete removes the lines and their terminators", () => {
	const doc = [line("a"), line("b"), line("c"), line("d")];
	const out = applyEdits(doc, [{ start: 1, end: 2, newLines: [] }]);
	assert.equal(joinLines(out), "a\nd\n");
});

test("insert after the last line of an unterminated file keeps it unterminated", () => {
	const doc = [line("a", "\n"), line("b", "")];
	const out = applyEdits(doc, [{ start: 1, end: 1, newLines: ["c"], at: "after" }]);
	assert.equal(joinLines(out), "a\nb\nc");
});

test("insert before the first line", () => {
	const doc = [line("a")];
	const out = applyEdits(doc, [{ start: 0, end: 0, newLines: ["z"], at: "before" }]);
	assert.equal(joinLines(out), "z\na\n");
});

test("edits apply bottom-up regardless of order", () => {
	const doc = [line("a"), line("b"), line("c"), line("d")];
	const out = applyEdits(doc, [
		{ start: 2, end: 2, newLines: ["C"] },
		{ start: 0, end: 0, newLines: ["A"] },
	]);
	assert.equal(joinLines(out), "A\nb\nC\nd\n");
});

test("a batch sent bottom-up still lands where the model pointed", () => {
	// Submission order must not matter once an earlier edit changes the line
	// count: with the coordinates applied in submission order, the second edit
	// drifts and overwrites a line nobody named.
	const doc = [line("a"), line("b"), line("c"), line("d"), line("e")];
	const out = applyEdits(doc, [
		{ start: 3, end: 3, newLines: ["D1", "D2"] },
		{ start: 0, end: 0, newLines: ["A1", "A2"] },
	]);
	assert.equal(joinLines(out), "A1\nA2\nb\nc\nD1\nD2\ne\n");
});

test("a deletion and an insertion in one batch keep their coordinates", () => {
	const doc = [line("a"), line("b"), line("c"), line("d")];
	const out = applyEdits(doc, [
		{ start: 3, end: 3, newLines: [] },
		{ start: 1, end: 1, newLines: ["b1", "b2", "b3"] },
	]);
	assert.equal(joinLines(out), "a\nb1\nb2\nb3\nc\n");
});

test("overlapping ranges are refused", () => {
	assert.throws(
		() =>
			applyEdits([line("a"), line("b"), line("c")], [
				{ start: 0, end: 1, newLines: ["x"] },
				{ start: 1, end: 2, newLines: ["y"] },
			]),
		/E_OVERLAP/,
	);
});

test("a file with more lines than tags is refused instead of hanging", () => {
	// 32,768 tags exist; the 32,769th line can never find a free one, and an
	// unbounded salt search there spins forever without yielding to an abort.
	const tooMany = Array.from({ length: 32_769 }, (_, i) => line(`line ${i}`));
	assert.throws(() => buildAnchorRows(tooMany), (error) => error.code === "E_TOO_LARGE");
});

test("the last line that still fits gets an anchor", () => {
	const rows = buildAnchorRows(Array.from({ length: 32_768 }, (_, i) => line(`line ${i}`)));
	assert.equal(rows.length, 32_768);
	assert.equal(new Set(rows.map((row) => row.tag)).size, 32_768);
});

test("a full anchor space is rebuilt by lookup, not by searching for a free tag", () => {
	// Re-reading is the common case, and at the limit `taken` starts full: a
	// salted line cannot re-derive its tag by probing, because the first probe
	// that belongs to someone else hits the "space is full" guard. The pin has
	// to answer directly.
	const lines = Array.from({ length: 32_768 }, (_, i) => line(`line ${i}`));
	const first = buildAnchorRows(lines);
	const again = buildAnchorRows(lines, first);
	assert.deepEqual(
		again.map((row) => row.tag),
		first.map((row) => row.tag),
	);
});

test("a deleted tag is not reissued to new content", () => {
	const store = new SnapshotStore();
	const lines = Array.from({ length: 32_768 }, (_, i) => line(`line ${i}`));
	const first = store.rowsFor("a.ts", lines);
	store.put({ abs: "a.ts", display: "a.ts", lines, rows: first, served: [0] });

	const afterDelete = lines.slice(1);
	const afterRows = store.rowsFor("a.ts", afterDelete);
	store.put({ abs: "a.ts", display: "a.ts", lines: afterDelete, rows: afterRows, served: [] });

	// `new 39747` hashes to the deleted first row's tag. Reissuing it would let
	// a model still holding that tag edit a line it never saw.
	assert.throws(
		() => store.rowsFor("a.ts", [...afterDelete, line("new 39747")]),
		(error) => error.code === "E_TOO_LARGE",
	);
});

test("a full anchor space cannot re-anchor a duplicate group after one copy is deleted", () => {
	// The surviving copy needs a tag, but changing a group from two rows to one
	// retires both ancient tags; with every tag reserved there is no safe one.
	const store = new SnapshotStore();
	const lines = [line("x"), line("x"), ...Array.from({ length: 32_766 }, (_, i) => line(`line ${i}`))];
	const first = store.rowsFor("a.ts", lines);
	store.put({ abs: "a.ts", display: "a.ts", lines, rows: first, served: [0, 1] });

	assert.throws(
		() => store.rowsFor("a.ts", lines.slice(1)),
		(error) => error.code === "E_TOO_LARGE",
	);
});

test("a rebuild keeps a tag for the same line and never hands it to other content", () => {
	// Re-reading is the common case: the same content must get the same tags, or
	// every second read would cost the model its anchors.
	const previous = buildAnchorRows([line("}"), line("a"), line("}"), line("b")]);
	const same = buildAnchorRows([line("}"), line("a"), line("}"), line("b")], previous);
	assert.deepEqual(
		same.map((row) => row.tag),
		previous.map((row) => row.tag),
	);

	// Every line replaced: no old tag may come back, because it would mean a line
	// the model never saw.
	const replaced = buildAnchorRows([line("x"), line("y"), line("z"), line("w")], previous);
	const old = new Set(previous.map((row) => row.tag));
	assert.equal(
		replaced.filter((row) => old.has(row.tag)).length,
		0,
	);
});

test("a duplicate inserted ahead does not move an anchor onto different content", () => {
	const previous = buildAnchorRows([line("a"), line("}"), line("b"), line("}")]);
	const inserted = buildAnchorRows([line("}"), line("a"), line("}"), line("b"), line("}")], previous);
	const byTag = new Map(inserted.map((row) => [row.tag, row.text]));
	for (const row of previous) {
		const text = byTag.get(row.tag);
		if (text !== undefined) assert.equal(text, row.text, `${row.tag} changed meaning`);
	}
});

test("a reordered duplicate group keeps each tag on its own physical line", () => {
	// Two identical lines swap order together with their contexts. The neighbour
	// matching proves which physical line is which; a pin looked up by the new
	// (k, content) would hand each tag to the other copy, because the match
	// succeeded but the occurrence order changed.
	const previous = buildAnchorRows([line("fnA() {"), line("  x = 1;"), line("}"), line("fnB() {"), line("  x = 1;"), line("}")]);
	const swapped = buildAnchorRows([line("fnB() {"), line("  x = 1;"), line("}"), line("fnA() {"), line("  x = 1;"), line("}")], previous);
	assert.equal(swapped[4].tag, previous[1].tag, "fnA's copy keeps its tag");
	assert.equal(swapped[1].tag, previous[4].tag, "fnB's copy keeps its tag");
});

test("a pinned line does not hand its tag to a new copy above it", () => {
	// The served x stays at its slot with its neighbours; a new x appears above
	// it. The pin matched the line at index 2, so the tag must land there — not
	// on the newcomer, whose new k happens to equal the old row's.
	const previous = buildAnchorRows([line("a"), line("b"), line("x"), line("c")]);
	const current = buildAnchorRows([line("x"), line("b"), line("x"), line("c")], previous);
	assert.equal(current[2].tag, previous[2].tag);
	assert.notEqual(current[0].tag, previous[2].tag);
});

test("an incomplete duplicate group from a plain read cannot keep an old tag", () => {
	// A plain read past the anchor space keeps old tags but stores no rows. If the
	// file later shrinks, the old tag's `dupes` is the only surviving evidence
	// that it belonged to a duplicate group; it must not be treated as unique.
	const store = new SnapshotStore();
	const abs = "a.ts";
	const initial = [line("x"), line("x"), line("x")];
	const initialRows = store.rowsFor(abs, initial);
	store.put({ abs, display: abs, lines: initial, rows: initialRows, served: [0] });
	const oldTag = initialRows[0].tag;

	const huge = Array.from({ length: 32_769 }, (_, i) => line(`huge ${i}`));
	store.put({ abs, display: abs, lines: huge, rows: [], served: [] });
	const after = [line("x")];
	const afterRows = store.rowsFor(abs, after);
	store.put({ abs, display: abs, lines: after, rows: afterRows, served: [0] });

	assert.notEqual(afterRows[0].tag, oldTag);
	assert.equal(store.get(abs).tags.has(oldTag), false);
});
