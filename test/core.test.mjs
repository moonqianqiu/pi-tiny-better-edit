import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildAnchorRows, isAnchor, renderRow, ANCHOR_LENGTH } = await jiti.import("../src/protocol.ts");
const { splitLines, joinLines, textToLines } = await jiti.import("../src/bytes.ts");
const { applyEdits } = await jiti.import("../src/apply.ts");

const line = (text, eol = "\n") => ({ text, eol });

test("anchors are 3 base62 characters", () => {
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
