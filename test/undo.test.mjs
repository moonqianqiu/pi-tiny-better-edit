import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { UndoStore } = await jiti.import("../src/undo.ts");

const record = (bytes) => ({ beforeBytes: Buffer.alloc(bytes), afterDigest: "digest" });

test("undo store evicts its oldest file when the count limit is reached", () => {
	const store = new UndoStore(2, 1024);
	store.set("a", record(1));
	store.set("b", record(1));
	store.set("c", record(1));
	assert.equal(store.get("a"), undefined);
	assert.ok(store.get("b"));
	assert.ok(store.get("c"));
});

test("undo store evicts by bytes and keeps the newest record", () => {
	const store = new UndoStore(10, 8);
	store.set("a", record(4));
	store.set("b", record(4));
	store.set("c", record(4));
	assert.equal(store.get("a"), undefined);
	assert.ok(store.get("b"));
	assert.ok(store.get("c"));

	// A single new record may exceed the byte cap: the edit that just succeeded
	// must remain undoable, so it is retained as a soft overage.
	const oversized = new UndoStore(10, 4);
	oversized.set("old", record(4));
	oversized.set("new", record(8));
	assert.equal(oversized.get("old"), undefined);
	assert.ok(oversized.get("new"));
});

test("undo store treats an overwritten file as the newest record", () => {
	const store = new UndoStore(2, 1024);
	store.set("a", record(1));
	store.set("b", record(1));
	store.set("a", record(1));
	store.set("c", record(1));
	assert.equal(store.get("b"), undefined);
	assert.ok(store.get("a"));
	assert.ok(store.get("c"));
});
