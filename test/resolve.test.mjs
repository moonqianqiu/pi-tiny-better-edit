import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { SnapshotStore } = await jiti.import("../src/snapshot.ts");
const { resolveAnchor } = await jiti.import("../src/resolve.ts");
const { buildAnchorRows } = await jiti.import("../src/protocol.ts");

const line = (text, eol = "\n") => ({ text, eol });

function snapshotOf(lines, served = lines.map((_, i) => i)) {
	const store = new SnapshotStore();
	return {
		store,
		snapshot: store.put({
			abs: "C:/repo/a.ts",
			display: "a.ts",
			lines,
			served,
		}),
	};
}

test("a line that moved is rebased silently", () => {
	const { store, snapshot } = snapshotOf([line("first"), line("target")]);
	const tag = snapshot.rows[1].tag;
	const current = [line("new1"), line("new2"), line("first"), line("target")];
	const resolved = resolveAnchor(snapshot, current, tag, store);
	assert.equal(resolved.index, 3);
	assert.equal(resolved.shifted, true);
});

test("a rejection never hands back a line too long to show", () => {
	// The recovery path is the plugin's selling point; a 60KB line printed in a
	// rejection fills the context it was meant to save.
	const long = "x".repeat(60 * 1024);
	const { store, snapshot } = snapshotOf([line("a"), line(long)]);
	const tag = snapshot.rows[1].tag;
	const current = [line("a"), line(`${long}!`)];
	assert.throws(
		() => resolveAnchor(snapshot, current, tag, store),
		(error) =>
			error.code === "E_STALE" &&
			error.detail.some((row) => row.includes("[line is 60KB, too long to show]")) &&
			!error.detail.some((row) => row.includes(long)),
	);
});

test("a changed line fails closed with the current rows", () => {
	const { store, snapshot } = snapshotOf([line("a"), line("b"), line("c")]);
	const tag = snapshot.rows[1].tag;
	const current = [line("a"), line("B!"), line("c")];
	assert.throws(
		() => resolveAnchor(snapshot, current, tag, store),
		(error) => error.code === "E_STALE" && error.detail.some((row) => row.includes("B!")),
	);
});

test("an unserved anchor is reported as unknown", () => {
	const { store, snapshot } = snapshotOf([line("a")]);
	assert.throws(() => resolveAnchor(snapshot, [line("a")], "zzz", store), /E_UNKNOWN/);
});

test("an anchor from another file is reported as foreign", () => {
	const store = new SnapshotStore();
	const a = store.put({ abs: "C:/repo/a.ts", display: "a.ts", lines: [line("a")], served: [0], size: 0, dev: 0, ino: 0 });
	const b = store.put({ abs: "C:/repo/b.ts", display: "b.ts", lines: [line("b")], served: [0], size: 0, dev: 0, ino: 0 });
	const foreignTag = b.rows[0].tag;
	assert.throws(
		() => resolveAnchor(a, [line("a")], foreignTag, store),
		(error) => error.code === "E_FOREIGN",
	);
});

test("only served lines carry authorization", () => {
	const store = new SnapshotStore();
	const snapshot = store.put({
		abs: "C:/repo/c.ts",
		display: "c.ts",
		lines: [line("a"), line("b"), line("c")],
		served: [0],
	});
	assert.equal(snapshot.tags.size, 1);
	assert.throws(
		() => resolveAnchor(snapshot, snapshot.lines, snapshot.rows[2].tag, store),
		(error) => error.code === "E_UNKNOWN",
	);
});

test("duplicate lines are disambiguated by occurrence", () => {
	const { store, snapshot } = snapshotOf([line("}"), line("}"), line("}")]);
	const second = snapshot.rows[1].tag;
	const resolved = resolveAnchor(snapshot, snapshot.lines, second, store);
	assert.equal(resolved.index, 1);
});

test("a duplicate line still rebases silently while its neighbours hold", () => {
	const { store, snapshot } = snapshotOf([line("a"), line("}"), line("b"), line("}"), line("c"), line("}")]);
	const tag = snapshot.rows[3].tag;
	// The file grew somewhere else; the served line is untouched.
	const current = [line("z"), ...snapshot.lines.map((row) => line(row.text))];
	const resolved = resolveAnchor(snapshot, current, tag, store);
	assert.equal(resolved.index, 4);
	assert.equal(current[resolved.index].text, "}");
});

test("a duplicate group that swapped a member refuses instead of editing a stranger", () => {
	// The served line is now "B!", and an identical "}" appeared elsewhere, so the
	// group size still happens to be 3. Position alone would edit the wrong line.
	const { store, snapshot } = snapshotOf([line("a"), line("}"), line("b"), line("}"), line("c"), line("}")]);
	const tag = snapshot.rows[3].tag;
	const current = [line("a"), line("}"), line("b"), line("B!"), line("c"), line("}"), line("}")];
	assert.throws(
		() => resolveAnchor(snapshot, current, tag, store),
		(error) => error.code === "E_AMBIG" && error.detail.length > 0,
	);
});

test("a changed duplicate group reports candidates", () => {
	const { store, snapshot } = snapshotOf([line("b"), line("q")]);
	const tag = snapshot.rows[0].tag;
	const current = [line("q"), line("b"), line("b")];
	assert.throws(
		() => resolveAnchor(snapshot, current, tag, store),
		(error) => error.code === "E_AMBIG" && error.detail.length > 0,
	);
});

test("anchors are stable across a rebuild", () => {
	const lines = [line("a"), line("b"), line("a")];
	assert.deepEqual(buildAnchorRows(lines).map((r) => r.tag), buildAnchorRows(lines).map((r) => r.tag));
});
