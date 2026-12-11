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
	assert.equal(resolved, 3);
	assert.equal(current[resolved].text, "target");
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
	assert.equal(resolved, 1);
});

test("a duplicate line still rebases silently while its neighbours hold", () => {
	const { store, snapshot } = snapshotOf([line("a"), line("}"), line("b"), line("}"), line("c"), line("}")]);
	const tag = snapshot.rows[3].tag;
	// The file grew somewhere else; the served line is untouched.
	const current = [line("z"), ...snapshot.lines.map((row) => line(row.text))];
	const resolved = resolveAnchor(snapshot, current, tag, store);
	assert.equal(resolved, 4);
	assert.equal(current[resolved].text, "}");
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

test("a changed duplicate group fails closed for every old tag", () => {
	// T0 was the first x, with null/a around it. After that line becomes y, the
	// only x left is a different physical line with different neighbours; it
	// must not inherit T0 merely because it is now the sole x. The survivor's
	// own tag is retired too: a changed-size group cannot prove physical identity
	// from neighbours, so both old tags refuse and the fresh rows are printed.
	const { store, snapshot } = snapshotOf([line("x"), line("a"), line("x")]);
	const first = snapshot.rows[0];
	const second = snapshot.rows[2];
	const current = [line("y"), line("a"), line("x")];
	for (const row of [first, second]) {
		assert.throws(
			() => resolveAnchor(snapshot, current, row.tag, store),
			(error) => error.code === "E_STALE" || error.code === "E_AMBIG",
		);
	}
	// A later rebuild has fresh tags for the current file.
	const after = store.rowsFor(snapshot.abs, current);
	assert.equal(after.some((row) => row.tag === first.tag || row.tag === second.tag), false);
});

test("an inserted duplicate at the old index cannot steal the anchor", () => {
	// The served line is the second `}`, at index 3, with b/c around it. A new
	// `}` is inserted immediately before it; index 3 still holds `}` but it is
	// the newcomer. The old line moved to index 4.
	const { store, snapshot } = snapshotOf([line("a"), line("}"), line("b"), line("}"), line("c")]);
	const tag = snapshot.rows[3].tag;
	const current = [line("a"), line("}"), line("b"), line("}"), line("}"), line("c")];
	assert.throws(
		() => resolveAnchor(snapshot, current, tag, store),
		(error) => error.code === "E_STALE" || error.code === "E_AMBIG",
	);
});

test("a unique line that gains duplicates keeps its tag only if it did not move", () => {
	const { store, snapshot } = snapshotOf([line("a"), line("x"), line("b")]);
	const tag = snapshot.rows[1].tag;
	// The duplicate is added after the old line; the old line stays at its slot.
	assert.equal(resolveAnchor(snapshot, [line("a"), line("x"), line("b"), line("x")], tag, store), 1);
	// The old line moved; the content alone no longer identifies it.
	assert.throws(
		() => resolveAnchor(snapshot, [line("x"), line("a"), line("x"), line("b")], tag, store),
		(error) => error.code === "E_AMBIG" || error.code === "E_STALE",
	);
});

test("an inserted duplicate inside an identical run cannot reuse the old index", () => {
	// Interior copies of a run have the same neighbours, so an at-index match is
	// not proof that this is the same physical line. The group grew, and the tag
	// must refuse rather than edit the newcomer.
	const { store, snapshot } = snapshotOf([line("a"), line("x"), line("x"), line("x"), line("b")]);
	const tag = snapshot.rows[2].tag;
	const current = [line("a"), line("x"), line("x"), line("x"), line("x"), line("b")];
	assert.throws(
		() => resolveAnchor(snapshot, current, tag, store),
		(error) => error.code === "E_AMBIG" || error.code === "E_STALE",
	);
});

test("a replaced copy plus a new copy at the boundary retires the group", () => {
	// Group size is still two, but the first x became y and a new x appeared at
	// the end. The second old x's neighbours (x, null) now describe the newcomer,
	// so a one-row fingerprint would edit a line the model never saw. A perfect
	// matching is impossible because the old first x has no candidate; the whole
	// group retires.
	const { store, snapshot } = snapshotOf([line("x"), line("x")]);
	const current = [line("y"), line("x"), line("x")];
	for (const row of snapshot.rows) {
		assert.throws(
			() => resolveAnchor(snapshot, current, row.tag, store),
			(error) => error.code === "E_STALE" || error.code === "E_AMBIG",
		);
	}
	const after = store.rowsFor(snapshot.abs, current);
	for (const row of snapshot.rows) {
		assert.equal(after.some((candidate) => candidate.tag === row.tag), false);
	}
});

test("an inserted duplicate at the front of a run retires the old tags", () => {
	// Both old x rows had only x/null around them. A copy inserted at the front
	// gives the newcomer exactly the old first row's neighbours, so no
	// neighbour fingerprint can tell them apart; the group changed size, so the
	// old tags must refuse instead of guessing.
	const { store, snapshot } = snapshotOf([line("x"), line("x")]);
	const current = [line("x"), line("x"), line("x")];
	for (const row of snapshot.rows) {
		assert.throws(
			() => resolveAnchor(snapshot, current, row.tag, store),
			(error) => error.code === "E_AMBIG" || error.code === "E_STALE",
		);
	}
	const after = store.rowsFor(snapshot.abs, current);
	for (const row of snapshot.rows) {
		assert.equal(after.some((candidate) => candidate.tag === row.tag), false);
	}
});

test("an anchor is not reissued to a different physical duplicate", () => {
	// Replacing the first x leaves the other x at a new k. The old tag for the
	// first x must not be re-pinned there. The survivor may get a fresh tag; the
	// important part is that the dead tag is not authorized again.
	const { store, snapshot } = snapshotOf([line("x"), line("a"), line("x")]);
	const first = snapshot.rows[0];
	const current = [line("y"), line("a"), line("x")];
	const after = store.rowsFor(snapshot.abs, current);
	assert.notEqual(after[2].tag, first.tag);
	assert.equal(store.put({ abs: snapshot.abs, display: snapshot.display, lines: current, rows: after, served: [2] }).tags.has(first.tag), false);
});

test("anchors are stable across a rebuild", () => {
	const lines = [line("a"), line("b"), line("a")];
	assert.deepEqual(buildAnchorRows(lines).map((r) => r.tag), buildAnchorRows(lines).map((r) => r.tag));
});
