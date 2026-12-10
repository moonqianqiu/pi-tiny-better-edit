// GBK: a file the tool cannot read is a file the tool cannot edit, and GBK is
// still what half of Windows writes by default. These tests pin the two halves
// of the promise: GBK is read correctly, and an edit writes GBK back — never
// silently UTF-8, never a substituted character.
//
// The byte fixtures come from .NET's codepage 936, not from this project's own
// encoder, so a table built the wrong way cannot agree with itself here.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { anchorOf, plain, rowsOf, workspace as makeWorkspace } from "./helpers.mjs";

const gbk = (...bytes) => Buffer.from(bytes.flat());
const workspace = (bytes, name = "a.txt") => makeWorkspace(bytes, "tiny-gbk-", name);

const HELLO = gbk([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7]); // 你好，世界
const SECOND = gbk([0xb5, 0xda, 0xb6, 0xfe, 0xd0, 0xd0]); // 第二行
const OLD = gbk([0xbe, 0xc9, 0xd6, 0xb5]); // 旧值
const NEW = gbk([0xd0, 0xc2, 0xd6, 0xb5]); // 新值

test("a GBK file reads as Chinese, and says so in the header", async () => {
	const ws = await workspace(Buffer.concat([HELLO, Buffer.from([0x0a]), SECOND, Buffer.from([0x0a])]));
	try {
		const result = await ws.read({ path: "a.txt" });
		const text = plain(result);
		assert.match(text, /· GBK/, "the header names the encoding");
		assert.ok(text.includes("你好，世界"), `expected Chinese, got: ${text}`);
		assert.ok(text.includes("第二行"));
		assert.deepEqual(
			rowsOf(result).map((row) => row.slice(4)),
			["你好，世界", "第二行"],
		);
	} finally {
		await ws.cleanup();
	}
});

test("editing a GBK file writes GBK back, not UTF-8", async () => {
	const ws = await workspace(Buffer.concat([OLD, Buffer.from([0x0a])]));
	try {
		const row = rowsOf(await ws.read({ path: "a.txt" }))[0];
		await ws.edit({ path: "a.txt", edits: [{ from: anchorOf(row), text: "新值" }] });
		const bytes = await ws.bytes();
		assert.deepEqual([...bytes], [...Buffer.concat([NEW, Buffer.from([0x0a])])], "the replacement stayed GBK");
	} finally {
		await ws.cleanup();
	}
});

test("a character GBK has no bytes for is refused, and nothing is written", async () => {
	const original = Buffer.concat([HELLO, Buffer.from([0x0a])]);
	const ws = await workspace(original);
	try {
		const row = rowsOf(await ws.read({ path: "a.txt" }))[0];
		await assert.rejects(
			() => ws.edit({ path: "a.txt", edits: [{ from: anchorOf(row), text: "你好 😀" }] }),
			(error) => {
				assert.equal(error.code, "E_ENCODING");
				assert.match(error.message, /does not exist in GBK/);
				assert.equal(error.message.split("\n").length, 2, "message plus next step, nothing more");
				return true;
			},
		);
		assert.deepEqual([...(await ws.bytes())], [...original], "the file is untouched");
	} finally {
		await ws.cleanup();
	}
});

test("a plain ASCII file is still UTF-8, with no flag and no encoding change", async () => {
	const ws = await workspace(Buffer.from("alpha\nbeta\n"));
	try {
		const result = await ws.read({ path: "a.txt" });
		assert.doesNotMatch(plain(result), /GBK|not UTF-8/);
		const row = rowsOf(result)[1];
		await ws.edit({ path: "a.txt", edits: [{ from: anchorOf(row), text: "gamma" }] });
		assert.deepEqual([...(await ws.bytes())], [...Buffer.from("alpha\ngamma\n")]);
	} finally {
		await ws.cleanup();
	}
});

test("bytes that are neither UTF-8 nor GBK are still refused by edit", async () => {
	// 0x81 0x20 is not a GBK pair (trail bytes start at 0x40) and not UTF-8.
	const ws = await workspace(Buffer.from([0x81, 0x20, 0xff, 0x0a]));
	try {
		const text = plain(await ws.read({ path: "a.txt" }));
		assert.match(text, /not UTF-8/);
		await assert.rejects(
			() => ws.edit({ path: "a.txt", edits: [{ from: rowsOf({ content: [{ text }] })[0].slice(0, 3), text: "x" }] }),
			(error) => error.code === "E_ENCODING" || error.code === "E_UNKNOWN",
		);
	} finally {
		await ws.cleanup();
	}
});

test("undo puts the original GBK bytes back", async () => {
	const original = Buffer.concat([OLD, Buffer.from([0x0a])]);
	const ws = await workspace(original);
	try {
		const row = rowsOf(await ws.read({ path: "a.txt" }))[0];
		await ws.edit({ path: "a.txt", edits: [{ from: anchorOf(row), text: "新值" }] });
		await ws.edit({ path: "a.txt", undo: true });
		assert.deepEqual([...(await ws.bytes())], [...original]);
		assert.equal((await readFile(ws.file, "utf-8")).includes("旧值"), false, "the bytes are GBK, not UTF-8");
	} finally {
		await ws.cleanup();
	}
});
