// GBK: a file the tool cannot read is a file the tool cannot edit, and GBK is
// still what half of Windows writes by default. These tests pin the two halves
// of the promise: GBK is read correctly, and an edit writes GBK back — never
// silently UTF-8, never a substituted character.
//
// The byte fixtures come from .NET's codepage 936, not from this project's own
// encoder, so a table built the wrong way cannot agree with itself here.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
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

test("undo restores bytes verbatim, not text re-encoded", async () => {
	// CRLF plus GBK: every part of the write path — terminator, encoding, BOM
	// handling — has to be reproduced from the stored bytes rather than inferred
	// a second time.
	const original = Buffer.concat([OLD, Buffer.from([0x0d, 0x0a]), HELLO, Buffer.from([0x0d, 0x0a])]);
	const ws = await workspace(original);
	try {
		const rows = rowsOf(await ws.read({ path: "a.txt" }));
		await ws.edit({ path: "a.txt", edits: [{ from: anchorOf(rows[0]), text: "新值" }] });
		assert.notDeepEqual([...(await ws.bytes())], [...original], "the edit did land");
		await ws.edit({ path: "a.txt", undo: true });
		assert.deepEqual([...(await ws.bytes())], [...original], "undo restored the exact bytes");
	} finally {
		await ws.cleanup();
	}
});

test("undo refuses an encoding-only rewrite instead of undoing it", async () => {
	// The characters did not change, but the bytes did: a GBK file was converted
	// to UTF-8 outside the tool. A text digest would match and undo would put the
	// old GBK bytes back, silently undoing that unrelated conversion.
	const original = Buffer.concat([OLD, Buffer.from([0x0a])]);
	const ws = await workspace(original);
	try {
		const row = rowsOf(await ws.read({ path: "a.txt" }))[0];
		await ws.edit({ path: "a.txt", edits: [{ from: anchorOf(row), text: "新值" }] });
		const converted = Buffer.from("新值\n", "utf-8");
		await writeFile(ws.file, converted);
		await assert.rejects(
			() => ws.edit({ path: "a.txt", undo: true }),
			(error) => error.code === "E_STALE",
		);
		assert.deepEqual([...(await ws.bytes())], [...converted], "the UTF-8 conversion is still there");
	} finally {
		await ws.cleanup();
	}
});

test("a UTF-8 BOM over a GBK body is refused with a specific reason", async () => {
	const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), HELLO, Buffer.from([0x0a])]);
	const ws = await workspace(original);
	try {
		const read = await ws.read({ path: "a.txt" });
		const text = plain(read);
		assert.match(text, /· BOM/);
		assert.match(text, /not UTF-8/);
		const row = rowsOf(read)[0];
		await assert.rejects(
			() => ws.edit({ path: "a.txt", edits: [{ from: anchorOf(row), text: "x" }] }),
			(error) => {
				assert.equal(error.code, "E_ENCODING");
				assert.match(error.message, /UTF-8 BOM.*GBK/);
				return true;
			},
		);
		assert.deepEqual([...(await ws.bytes())], [...original], "nothing was written");
	} finally {
		await ws.cleanup();
	}
});

test("a GBK file with the single-byte euro round-trips and stays editable", async () => {
	// CP936 maps € to the lone byte 0x80, which a two-byte-only encoder never
	// produces: the round trip fails and a legitimate price list is refused as
	// "neither UTF-8 nor GBK". 价格:€100 from codepage 936.
	const label = gbk([0xbc, 0xdb, 0xb8, 0xf1, 0x3a]);
	const original = Buffer.concat([label, Buffer.from([0x80, 0x31, 0x30, 0x30, 0x0a])]);
	const ws = await workspace(original);
	try {
		const result = await ws.read({ path: "a.txt" });
		assert.match(plain(result), /· GBK/);
		assert.ok(plain(result).includes("价格:€100"), `expected the price line, got: ${plain(result)}`);
		const row = rowsOf(result)[0];
		await ws.edit({ path: "a.txt", edits: [{ from: anchorOf(row), text: "价格:€200" }] });
		assert.deepEqual(
			[...(await ws.bytes())],
			[...Buffer.concat([label, Buffer.from([0x80, 0x32, 0x30, 0x30, 0x0a])])],
			"the euro stayed the single GBK byte",
		);
	} finally {
		await ws.cleanup();
	}
});

test("a GBK file with the non-canonical space pair is named as such, not as 'not text'", async () => {
	// A3 A0 is the other byte pair for U+3000; it decodes fine and re-encodes to
	// A1 A1, so it cannot round-trip. The refusal should say that, because a user
	// told "neither UTF-8 nor GBK" would conclude the tool cannot read GBK at all.
	const ws = await workspace(Buffer.from([0xa3, 0xa0, 0x41, 0x0a]));
	try {
		// Read first: an anchor that was never served fails earlier, with E_UNKNOWN,
		// and would hide the encoding check this test is about.
		const row = rowsOf(await ws.read({ path: "a.txt" }))[0];
		await assert.rejects(
			() => ws.edit({ path: "a.txt", edits: [{ from: anchorOf(row), text: "x" }] }),
			(error) => {
				assert.equal(error.code, "E_ENCODING");
				assert.match(error.message, /GBK/);
				assert.doesNotMatch(error.message, /neither UTF-8 nor GBK/);
				return true;
			},
		);
	} finally {
		await ws.cleanup();
	}
});
