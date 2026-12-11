// The post-edit view. These pin the exact shape of what the model sees: which
// rows are printed, which of them carry an anchor, and where the output stops.

import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { renderDiff } = await jiti.import("../src/diff.ts");
const { buildAnchorRows } = await jiti.import("../src/protocol.ts");

/** `diff.ts` stops after this many rows; it is not exported, so it is pinned here. */
const MAX_ROWS = 200;

const lines = (texts) => texts.map((text) => ({ text, eol: "\n" }));

/** A diff row is `<mark> <tag>│content`; this keeps the mark and the content. */
function shaped(row) {
	const match = /^([ +-]) [0-9a-z]{3}\u2502(.*)$/.exec(row);
	return match ? `${match[1]} ${match[2]}` : `? ${row}`;
}

test("one changed line is shown with one row of context on each side", () => {
	const before = lines(["a", "b", "c", "d", "e"]);
	const after = lines(["a", "B", "c", "d", "e"]);
	const diff = renderDiff(before, after, buildAnchorRows(after));

	assert.deepEqual(diff.text.split("\n").map(shaped), ["  a", "- b", "+ B", "  c"]);
	assert.deepEqual(diff.visible, [0, 1, 2]);
	assert.equal(diff.added, 1);
	assert.equal(diff.removed, 1);
	assert.equal(diff.firstChanged, 2);
	assert.equal(diff.truncated, false);
});

test("a deletion shows no added row and anchors nothing it removed", () => {
	const before = lines(["a", "b", "c"]);
	const after = lines(["a", "c"]);
	const diff = renderDiff(before, after, buildAnchorRows(after));
	const marks = diff.text.split("\n").map((row) => shaped(row)[0]);

	assert.equal(diff.removed, 1);
	assert.equal(diff.added, 0);
	assert.ok(marks.includes("-"));
	assert.ok(!marks.includes("+"));
	assert.deepEqual(diff.visible, [0, 1]);
});

test("an edit larger than the cap stops at the cap and says so", () => {
	const before = lines(Array.from({ length: 300 }, (_, i) => `old ${i}`));
	const after = lines(Array.from({ length: 300 }, (_, i) => `new ${i}`));
	const diff = renderDiff(before, after, buildAnchorRows(after));
	const rows = diff.text.split("\n");

	assert.equal(diff.truncated, true);
	// The cap counts removed and added rows together: the removed band fills it,
	// so nothing was added and nothing is past it.
	assert.equal(rows.length, MAX_ROWS + 1);
	assert.equal(rows.at(-1), "… diff truncated");
	assert.ok(rows.slice(0, -1).every((row) => row.startsWith("- ")));
	assert.deepEqual(diff.visible, []);
	// The counts describe the whole change, not the part that fit.
	assert.equal(diff.removed, 300);
	assert.equal(diff.added, 300);
});

test("a row of context survives a diff that is already over the cap", () => {
	// Leading context is what tells the model where the change sits; dropping it
	// would leave a list of anonymous lines.
	const before = lines(["keep", ...Array.from({ length: 300 }, (_, i) => `old ${i}`)]);
	const after = lines(["keep", ...Array.from({ length: 300 }, (_, i) => `new ${i}`)]);
	const diff = renderDiff(before, after, buildAnchorRows(after));
	const rows = diff.text.split("\n");

	assert.equal(shaped(rows[0]), "  keep");
	assert.equal(diff.visible[0], 0);
	assert.equal(rows.at(-1), "… diff truncated");
	// 200 rows of body, plus the truncation line. Not 201: the cap is the cap.
	assert.equal(rows.length, MAX_ROWS + 1);
});

test("a line too long to show is not handed back by the diff either", () => {
	// `read` replaces a 60KB line with a placeholder. Printing it in full here
	// would spend more tokens on the receipt than on the whole edit.
	const long = "x".repeat(60 * 1024);
	const before = lines(["a", long, "c"]);
	const after = lines(["a", "Y", "c"]);
	const diff = renderDiff(before, after, buildAnchorRows(after));

	assert.match(diff.text, /- [0-9a-z]{3}\u2502\[line is 60KB, too long to show\]/);
	assert.ok(!diff.text.includes(long));
});

test("a file that did not change still shows the row beside the edit point", () => {
	// Nothing is added or removed, but the single context row is kept so the reply
	// is never an empty string. Pinned as it behaves today.
	const same = lines(["a", "b"]);
	const diff = renderDiff(same, same, buildAnchorRows(same));

	assert.deepEqual(diff.text.split("\n").map(shaped), ["  b"]);
	assert.deepEqual(diff.visible, [1]);
	assert.equal(diff.added, 0);
	assert.equal(diff.removed, 0);
	assert.equal(diff.truncated, false);
});

test("beforeRows must cover the whole file to be used", () => {
	// A snapshot can hold fewer rows than the file has lines (a file that outgrew
	// the anchor space). Its rows are not rows for this `before`, and indexing them
	// by a late dead line would read past the end.
	const before = lines(["a", "b", "c"]);
	const after = lines(["a", "b", "C"]);
	const short = buildAnchorRows(before).slice(0, 2);
	const diff = renderDiff(before, after, buildAnchorRows(after), 1, short);

	assert.deepEqual(diff.text.split("\n").map(shaped), ["  b", "- c", "+ C"]);
});
