// Token-level comparison against pi's built-in read/edit, using a real tokenizer
// and real tool executions rather than character estimates.
//
// What this measures: everything that provably crosses the wire for a task -
// the resident tool definitions, the bytes a tool returns, and the arguments a
// model must emit to call it. What it cannot measure: a model's prose, or how
// often it needs a second round. Those are called out per scenario.
//
//   npm i -D tiktoken
//   node scripts/token-audit.mjs
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
const enc = getEncoding("o200k_base");
const count = (text) => enc.encode(String(text)).length;

const ROOT = resolve(import.meta.dirname, "..");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const BUILTIN = (file) =>
	pathToFileURL(resolve(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/core/tools", file)).href;

// ---------------------------------------------------------------- definitions
const tools = [];
const pi = new Proxy(
	{
		registerTool: (tool) => (tools.push(tool), tool),
		on: () => {},
		exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false, truncated: false }),
	},
	{ get: (target, prop) => (prop in target ? target[prop] : () => undefined) },
);
const ext = await jiti.import(pathToFileURL(join(ROOT, "index.ts")).href);
await (ext.default ?? ext)(pi);

const builtin = {};
for (const name of ["read", "edit"]) {
	const mod = await import(BUILTIN(`${name}.js`));
	const factory = mod[`create${name[0].toUpperCase()}${name.slice(1)}ToolDefinition`];
	const contribution = mod[`${name}ToolSystemPromptContribution`];
	builtin[name] = {
		definition: factory(ROOT),
		snippet: String(contribution?.snippet ?? ""),
		guidelines: (contribution?.guidelines ?? contribution?.rules ?? []).join(" "),
	};
}

const defTokens = (def, snippet = String(def.promptSnippet ?? ""), guide = (def.promptGuidelines ?? []).join(" ")) => {
	const parts = {
		name: count(def.name),
		desc: count(def.description ?? ""),
		snippet: count(snippet),
		guide: count(guide),
		schema: count(JSON.stringify(def.parameters ?? {})),
	};
	return { ...parts, total: parts.name + parts.desc + parts.snippet + parts.guide + parts.schema };
};

console.log("## resident prompt\n");
let oursTotal = 0;
let builtinTotal = 0;
for (const name of ["read", "edit"]) {
	const ours = tools.find((tool) => tool.name === name);
	const mine = defTokens(ours);
	const theirs = defTokens(builtin[name].definition, builtin[name].snippet, builtin[name].guidelines);
	oursTotal += mine.total;
	builtinTotal += theirs.total;
	const show = (value) => `${value.total}(n${value.name} d${value.desc} s${value.snippet} g${value.guide} j${value.schema})`;
	console.log(`${name.padEnd(5)} ours ${String(show(mine)).padEnd(28)} built-in ${String(show(theirs)).padEnd(28)} delta ${mine.total - theirs.total}`);
}
console.log(`total ours ${oursTotal}   built-in ${builtinTotal}   delta ${oursTotal - builtinTotal}\n`);

// ------------------------------------------------------------------- fixtures
const root = await mkdtemp(join(tmpdir(), "pi-token-audit-"));
// A frozen file, not this repo's source: measuring against src/read.ts meant the
// baseline moved every time that file was edited, and the numbers quoted in
// bench.md quietly stopped reproducing.
const FIXTURE = join(ROOT, "scripts/fixtures/bench.ts");
const source = (await readFile(FIXTURE, "utf-8")).split("\n");
const original = `${source.join("\n")}\n`;
// A fixed line number used to rot every time read.ts changed, and an empty line
// makes the built-in edit reject `oldText` outright. Pick a line that is unique
// in the fixture instead, so the measurement survives edits to the fixture.
const isComment = (line) => /^\s*(\/\/|\/\*|\*)/.test(line);
const TARGET = source.findIndex(
	(line) => line.trim() !== "" && !isComment(line) && source.filter((other) => other === line).length === 1,
);
if (TARGET < 0) throw new Error("no unique line to target in scripts/fixtures/bench.ts");
const replacement = "const budget = MAX_LINES * 4; // tuned";

async function fresh(name) {
	const file = join(root, name);
	await writeFile(file, original, "utf-8");
	return file;
}
const ctx = { cwd: root };
const call = (tool, params) => tool.execute("id", params, undefined, undefined, ctx);

const { SnapshotStore } = await jiti.import(join(ROOT, "src/snapshot.ts"));
const { createReadTool } = await jiti.import(join(ROOT, "src/read.ts"));
const { createEditTool } = await jiti.import(join(ROOT, "src/edit.ts"));
const { UndoStore } = await jiti.import(join(ROOT, "src/undo.ts"));
const store = new SnapshotStore();
const ourRead = createReadTool(store);
const ourEdit = createEditTool(store, new UndoStore());

const textOf = (result) => (result?.content ?? []).map((block) => block.text ?? "").join("\n");

// ----------------------------------------------------------------- read cost
const fileA = await fresh("a.ts");
const ourRows = await call(ourRead, { path: fileA });
const ourPlain = await call(ourRead, { path: fileA, anchors: false });
const builtinRows = await call(builtin.read.definition, { path: fileA });
const ourReadTokens = count(textOf(ourRows));
const ourPlainTokens = count(textOf(ourPlain));
const builtinReadTokens = count(textOf(builtinRows));
console.log(`## read: ${source.length}-line file\n`);
console.log(`ours ${ourReadTokens} tok, built-in ${builtinReadTokens} tok, delta +${ourReadTokens - builtinReadTokens} (+${((ourReadTokens - builtinReadTokens) / source.length).toFixed(2)}/row)\n`);
console.log(`ours, anchors:false ${ourPlainTokens} tok, delta ${ourPlainTokens - builtinReadTokens}\n`);
console.log("built-in read head:");
console.log(builtinRows.content[0].text.split("\n").slice(0, 3).join("\n"));
console.log("ours head:");
console.log(ourRows.content[0].text.split("\n").slice(0, 3).join("\n"));

// ---------------------------------------------------------------- edit calls
const anchor = ourRows.content[0].text.split("\n")[TARGET + 1].slice(0, 3);
const targetLine = source[TARGET];
const ourArgs = { path: fileA, edits: [{ from: anchor, text: replacement }] };
const builtinArgs = { path: fileA, edits: [{ oldText: targetLine, newText: replacement }] };
console.log(`\n## one-line edit: what the model must emit\n`);
console.log(`ours      ${count(JSON.stringify(ourArgs))} tok  ${JSON.stringify(ourArgs)}`);
console.log(`built-in  ${count(JSON.stringify(builtinArgs))} tok  ${JSON.stringify(builtinArgs)}`);

// -------------------------------------------------------------- edit results
const fileB2 = await fresh("a2.ts");
const ourResult = textOf(await call(ourEdit, ourArgs));
const builtinResult = textOf(await call(builtin.edit.definition, { ...builtinArgs, path: fileB2 }));
console.log(`\n## one-line edit: what comes back\n`);
console.log(`ours      ${count(ourResult)} tok`);
console.log(ourResult.split("\n").slice(0, 4).join("\n"));
console.log(`built-in  ${count(builtinResult)} tok  ${JSON.stringify(builtinResult)}`);

// ------------------------------------------------------------ stale recovery
const fileB = await fresh("b.ts");
await call(ourRead, { path: fileB });
await call(builtin.read.definition, { path: fileB });
// Someone else changes the line before the model edits it.
const moved = original.replace(targetLine, "const shifted = true;");
await writeFile(fileB, moved, "utf-8");

let ourStale = "";
try {
	await call(ourEdit, ourArgs);
} catch (error) {
	ourStale = error.message;
}
let builtinStale = "";
try {
	await call(builtin.edit.definition, builtinArgs);
} catch (error) {
	builtinStale = error.message;
}
const builtinRetry = await call(builtin.read.definition, { path: fileB });
const staleRow = textOf(builtinRetry)
	.split("\n")
	.find((line) => line.includes("shifted"));
const builtinRetryArgs = { path: fileB, edits: [{ oldText: staleRow, newText: replacement }] };

console.log(`\n## stale target: the recovery round\n`);
console.log(`ours      error ${count(ourStale)} tok`);
console.log(ourStale);
console.log(`built-in  error ${count(builtinStale)} tok  ${JSON.stringify(builtinStale)}`);
console.log(`built-in  re-read ${count(textOf(builtinRetry))} tok + retry args ${count(JSON.stringify(builtinRetryArgs))} tok`);

// ------------------------------------------------------------------- summary
const clean = {
	ours: ourReadTokens + count(JSON.stringify(ourArgs)) + count(ourResult),
	builtin: builtinReadTokens + count(JSON.stringify(builtinArgs)) + count(builtinResult),
};
const verified = {
	ours: clean.ours,
	builtin: clean.builtin + builtinReadTokens,
};
const stale = {
	ours: ourReadTokens + count(JSON.stringify(ourArgs)) + count(ourStale) + count(JSON.stringify(ourArgs)),
	builtin: builtinReadTokens + count(JSON.stringify(builtinArgs)) + count(builtinStale) + count(textOf(builtinRetry)) + count(JSON.stringify(builtinRetryArgs)),
};

console.log(`\n## round totals (tool output + tool call args, no model prose)\n`);
console.log(`scenario                        ours  built-in`);
console.log(`edit one line, trusted success  ${String(clean.ours).padStart(4)}  ${String(clean.builtin).padStart(8)}`);
console.log(`edit one line, then verify      ${String(verified.ours).padStart(4)}  ${String(verified.builtin).padStart(8)}`);
console.log(`edit one line, stale target     ${String(stale.ours).padStart(4)}  ${String(stale.builtin).padStart(8)}`);

enc.free();
await rm(root, { recursive: true, force: true });
