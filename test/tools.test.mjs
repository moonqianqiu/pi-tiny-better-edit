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

async function workspace(initial) {
	const dir = await mkdtemp(join(tmpdir(), "tiny-edit-"));
	const file = join(dir, "a.ts");
	if (initial !== undefined) await writeFile(file, initial, "utf-8");
	const snapshots = new SnapshotStore();
	const undo = new Map();
	const read = createReadTool(snapshots);
	const edit = createEditTool(snapshots, undo);
	const ctx = { cwd: dir };
	const call = (tool, params) => tool.execute("id", params, undefined, undefined, ctx);
	return {
		dir,
		file,
		call,
		read: (params) => call(read, params),
		edit: (params) => call(edit, params),
		text: async () => readFile(file, "utf-8"),
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

function rowsOf(result) {
	const text = result.content.map((block) => block.text ?? "").join("\n");
	return text
		.split("\n")
		.map((row) => row.replace(/^[+-] /, "").trimStart())
		.filter((row) => /^[0-9a-hjkmnp-tv-z]{3}\u2502/.test(row));
}

function anchorOf(row) {
	return row.slice(0, 3);
}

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
