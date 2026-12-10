// The image half of `read`: a picture has to arrive at the size the model can
// use, and the model has to be told what was done to it. The fixtures are built
// by hand so the suite needs no image library and no binary in the repo.

import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import test from "node:test";
import { plain, workspace } from "./helpers.mjs";

/** A 2x2 PNG: four pixels, one deflate block. */
const PNG_2X2 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4z8DAAMcAG/ID/SpEOUgAAAAASUVORK5CYII=";

/** A 2x2 24-bit BMP, which no provider takes inline. */
function bmp2x2() {
	const pixels = Buffer.from([0, 0, 255, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0]);
	const header = Buffer.alloc(54);
	header.write("BM", 0, "ascii");
	header.writeUInt32LE(54 + pixels.length, 2);
	header.writeUInt32LE(54, 10);
	header.writeUInt32LE(40, 14);
	header.writeInt32LE(2, 18);
	header.writeInt32LE(2, 22);
	header.writeUInt16LE(1, 26);
	header.writeUInt16LE(24, 28);
	header.writeUInt32LE(pixels.length, 34);
	return Buffer.concat([header, pixels]);
}

const seesImages = { id: "probe/vision", input: ["text", "image"] };
const textOnly = { id: "probe/text-only", input: ["text"] };

test("an image within the model's limits is attached, with nothing to explain", async () => {
	const ws = await workspace(Buffer.from(PNG_2X2, "base64"), "tiny-img-", "two.png", seesImages);
	try {
		const result = await ws.read({ path: "two.png" });
		assert.equal(result.content.length, 2);
		assert.equal(result.content[0].type, "text");
		assert.match(plain(result).trim(), /^Read image file \[two\.png\] \[image\/png\]$/);
		assert.equal(result.content[1].type, "image");
		assert.ok(result.content[1].data.length > 0);
		assert.equal(result.details.lines, 0);
		assert.equal(result.details.imageUnsupportedByModel, undefined);
	} finally {
		await ws.cleanup();
	}
});

test("an image over the model's limit is resized and says by how much", async () => {
	const tiny = { id: "probe/small", input: ["text", "image"], inputLimits: { images: { resize: { maxWidth: 1, maxHeight: 1 } } } };
	const ws = await workspace(Buffer.from(PNG_2X2, "base64"), "tiny-img-", "two.png", tiny);
	try {
		const result = await ws.read({ path: "two.png" });
		assert.match(plain(result), /original 2x2, displayed at 1x1/);
		assert.match(plain(result), /Multiply coordinates by 2\.00/);
		assert.equal(result.content[1].type, "image");
	} finally {
		await ws.cleanup();
	}
});

test("a format no provider takes inline is converted first, and the note says so", async () => {
	const ws = await workspace(bmp2x2(), "tiny-img-", "two.bmp", seesImages);
	try {
		const result = await ws.read({ path: "two.bmp" });
		assert.match(plain(result), /Read image file \[two\.bmp\] \[image\/(png|jpeg)\]/);
		assert.match(plain(result), /Image converted from image\/bmp to image\/(png|jpeg)/);
		assert.equal(result.content[1].type, "image");
	} finally {
		await ws.cleanup();
	}
});

test("a model that cannot see images still gets the file, plus the reason it is blind", async () => {
	const ws = await workspace(Buffer.from(PNG_2X2, "base64"), "tiny-img-", "two.png", textOnly);
	try {
		const result = await ws.read({ path: "two.png" });
		assert.equal(result.content[1].type, "image");
		assert.equal(result.details.imageUnsupportedByModel, "probe/text-only");
	} finally {
		await ws.cleanup();
	}
});

test("an image has no lines to anchor, so edit keeps refusing it", async () => {
	const ws = await workspace(Buffer.from(PNG_2X2, "base64"), "tiny-img-", "two.png", seesImages);
	try {
		await ws.read({ path: "two.png" });
		const result = await ws.edit({ path: "two.png", edits: [{ from: "abc", text: "x" }] }).catch((error) => error);
		assert.equal(result.code, "E_UNKNOWN");
	} finally {
		await ws.cleanup();
	}
});

