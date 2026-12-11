// What an address on every row costs, and what the cheaper-looking shapes cost.
//
// Reads scripts/fixtures/bench-74.sh — a 74-line shell script, the kind of file
// that makes the per-row prefix visible — and renders it five ways with the same
// tokenizer `npm run audit` uses, so the table in docs/bench.md §1 can be
// reproduced rather than believed.
//
// The last three rows are *simulations* of prefix shapes the other plugins print
// (5-character anchor, `line#hash:`, digits only), on this file. They are not
// those plugins' output, and their anchor strings are made up: the point is the
// shape's cost, not any one run.

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";

let getEncoding;
try {
	({ get_encoding: getEncoding } = await import("tiktoken"));
} catch {
	console.error("tiktoken is required: npm i -D tiktoken");
	process.exit(1);
}

const ROOT = resolve(import.meta.dirname, "..");
const enc = getEncoding("o200k_base");
const count = (text) => enc.encode(text).length;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { buildAnchorRows, renderRow } = await jiti.import(pathToFileURL(join(ROOT, "src/protocol.ts")).href);

const source = await readFile(join(ROOT, "scripts/fixtures/bench-74.sh"), "utf-8");
const lines = source.replace(/\n$/, "").split("\n");
const rows = buildAnchorRows(lines.map((text) => ({ text, eol: "\n" })));
const width = String(lines.length).length;

const five = (i) => {
	// A 5-character lowercase anchor, the shape edit-pro prints.
	const n = i.toString(36).padStart(4, "0").slice(-4);
	return `${"abcdefghjkmnpqrstvwxyz"[i % 23]}${n}`;
};
const two = (i) => `${"abcdefghjkmnpqrstvwxyz"[i % 23]}${"0123456789abcdefghjkmnpqrstuvwxyz"[i % 32]}`;

const styles = [
	["plain (what the built-in `read` serves)", lines],
	["this plugin: 3-char base32 + `│`", rows.map((row) => renderRow(row, row.text))],
	["5-char anchor + `│` (edit-pro's shape)", lines.map((text, i) => `${five(i)}│${text}`)],
	[`line#hash: (pi-hashline-edit's shape)`, lines.map((text, i) => `${String(i + 1).padStart(width)}#${two(i)}:${text}`)],
	["line numbers only", lines.map((text, i) => `${String(i + 1).padStart(width)}│${text}`)],
];

const plain = count(lines.join("\n"));
console.log(`${lines.length} lines from scripts/fixtures/bench-74.sh, tiktoken o200k_base\n`);
console.log("prefix shape                          tokens   over plain   per line");
for (const [name, rendered] of styles) {
	const tokens = count(rendered.join("\n"));
	const over = tokens - plain;
	const per = (over / lines.length).toFixed(2);
	console.log(`${name.padEnd(36)} ${String(tokens).padStart(6)} ${String(over >= 0 ? `+${over}` : over).padStart(11)} ${per.padStart(10)}`);
}
const anchored = count(styles[1][1].join("\n"));
console.log(`\nanchors are ${(((anchored - plain) / anchored) * 100).toFixed(1)}% of this plugin's read output`);
