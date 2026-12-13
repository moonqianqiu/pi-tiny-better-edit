import assert from "node:assert/strict";
import test from "node:test";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { renderEditCall, renderEditResult } = await jiti.import("../src/render.ts");
const { renderHelp } = await jiti.import("../src/help.ts");

/** Identity colors, plus the tokens each call asked for. */
function fakeTheme(tokens = []) {
	return {
		tokens,
		fg(token, text) {
			tokens.push(token);
			return text;
		},
		bold(text) {
			return text;
		},
	};
}

const cwd = process.cwd();
const context = (overrides = {}) => ({ cwd, argsComplete: true, isError: false, ...overrides });
const text = (value) => [{ type: "text", text: value }];
const lines = (component) =>
	component.render(200).map((line) => line.replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "").trimEnd());
const body = (value) => `edited a.ts (-1 +1)\n${value}`;

test("renderCall draws the native title, never a half-streamed path", () => {
	const theme = fakeTheme();
	const complete = lines(renderEditCall({ path: "a.ts" }, theme, context()));
	assert.deepEqual(complete, ["edit a.ts"]);

	const streamingTheme = fakeTheme();
	const streaming = lines(renderEditCall({ path: "a" }, streamingTheme, context({ argsComplete: false })));
	assert.deepEqual(streaming, ["edit ..."]);
	assert.ok(streamingTheme.tokens.includes("toolOutput"));
	assert.ok(theme.tokens.includes("toolTitle"));
	assert.ok(theme.tokens.includes("accent"));
});

test("renderCall shortens the home directory the way the built-in title does", () => {
	const homeFile = join(homedir(), "AppData", "Local", "x", "test.md");
	const rendered = lines(renderEditCall({ path: homeFile }, fakeTheme(), context()));
	assert.deepEqual(rendered, [`edit ~${sep}AppData${sep}Local${sep}x${sep}test.md`]);
});

test("the result body is the receipt diff, and expanded does not change it", () => {
	const receipt = body("- 0hr│alpha-1b\n+ p0x│alpha-1");
	for (const expanded of [false, true]) {
		const component = renderEditResult({ content: text(receipt) }, { expanded, isPartial: false }, fakeTheme(), context());
		const rendered = lines(component);
		assert.equal(rendered.length, 3, "one spacer plus both changed rows");
		assert.equal(rendered[0], "", "native edit separates the title from the diff");
		assert.match(rendered[1], /^- 0hr│alpha-1b$/);
		assert.match(rendered[2], /^\+ p0x│alpha-1$/);
	}
});

test("removed, added and context rows use the diff colors, and tags are dim", () => {
	const theme = fakeTheme();
	const receipt = body("- 0hr│alpha-1b\n+ p0x│alpha-1\n  z9k│kept");
	lines(renderEditResult({ content: text(receipt) }, { expanded: false, isPartial: false }, theme, context()));
	for (const token of ["toolDiffRemoved", "toolDiffAdded", "toolDiffContext", "dim"]) {
		assert.ok(theme.tokens.includes(token), `expected ${token} to be used`);
	}
});

test("a receipt without a changed row keeps its summary", () => {
	const theme = fakeTheme();
	const receipt = "edited a.ts (-0 +0)\n  0hr│same";
	const rendered = lines(renderEditResult({ content: text(receipt) }, { expanded: false, isPartial: false }, theme, context()));
	assert.deepEqual(rendered, ["", "edited a.ts (-0 +0)", "  0hr│same"]);
	assert.ok(theme.tokens.includes("toolOutput"));
	for (const token of ["toolDiffRemoved", "toolDiffAdded", "toolDiffContext"]) {
		assert.equal(theme.tokens.includes(token), false, `${token} must not color a summary-only receipt`);
	}
});

test("help and undo keep their only line and use no diff colors", () => {
	const words = "undone a.ts";
	const theme = fakeTheme();
	const rendered = lines(renderEditResult({ content: text(words) }, { expanded: false, isPartial: false }, theme, context()));
	assert.deepEqual(rendered, ["", words]);
	for (const token of ["toolDiffRemoved", "toolDiffAdded", "toolDiffContext"]) {
		assert.equal(theme.tokens.includes(token), false, `${token} must not color a non-diff result`);
	}
	assert.ok(theme.tokens.includes("toolOutput"));
});

test("the real help manual stays plain, not a diff", () => {
	const theme = fakeTheme();
	const rendered = lines(renderEditResult({ content: text(renderHelp()) }, { expanded: false, isPartial: false }, theme, context()));
	assert.ok(rendered.length > 10, "the manual should keep its body");
	assert.ok(theme.tokens.includes("toolOutput"), "help must use the plain output color");
	for (const token of ["toolDiffRemoved", "toolDiffAdded", "toolDiffContext"]) {
		assert.equal(theme.tokens.includes(token), false, `${token} must not color the help manual`);
	}
});

test("errors use the error color only and keep the message", () => {
	const theme = fakeTheme();
	const message = "E_STALE: a.ts changed since you read it";
	const rendered = lines(
		renderEditResult({ content: text(message) }, { expanded: true, isPartial: false }, theme, context({ isError: true })),
	);
	assert.deepEqual(rendered, ["", message]);
	assert.ok(theme.tokens.includes("error"));
	for (const token of ["toolDiffRemoved", "toolDiffAdded", "toolDiffContext"]) {
		assert.equal(theme.tokens.includes(token), false, `${token} must not color an error`);
	}
});

test("a partial result draws no rows, so only the title is visible", () => {
	const theme = fakeTheme();
	const rendered = lines(renderEditResult({ content: text("edited a.ts (-1 +1)") }, { expanded: true, isPartial: true }, theme, context()));
	assert.deepEqual(rendered, []);
	assert.equal(theme.tokens.length, 0);
});
