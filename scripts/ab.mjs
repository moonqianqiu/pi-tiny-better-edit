// Real-model A/B: the same tasks, run by pi with the built-in read/edit and with
// this extension, measuring what the provider actually billed.
//
//   node scripts/ab.mjs            # 5 runs per task per mode
//   node scripts/ab.mjs --runs 3   # override
//
// Credentials come from .testkey (LLM_BASE_URL / LLM_API_KEY / LLM_MODEL), which
// is gitignored. The key is never printed.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");

// The same pi the e2e run uses: the dev dependency, resolved through its own
// manifest. A local `./pi` checkout is gone, and a hard-coded path to it made
// `npm run ab` fail before it took a single measurement.
function piCommand() {
	if (process.env.PI_BIN) return { command: process.env.PI_BIN, prefix: [] };
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	let dir = dirname(entry);
	while (!existsSync(join(dir, "package.json"))) {
		const parent = dirname(dir);
		if (parent === dir) throw new Error("pi-coding-agent: no package.json found");
		dir = parent;
	}
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
	const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
	if (!bin) throw new Error("pi-coding-agent: no `pi` bin in its manifest");
	return { command: process.execPath, prefix: [join(dir, bin)] };
}

const PI = piCommand();
const EXT = join(ROOT, "index.ts");
// Plays "the file changed between your read and your edit"; see scripts/stale.ts.
const STALE = join(ROOT, "scripts", "stale.ts");

const args = process.argv.slice(2);
const RUNS = Number(args[args.indexOf("--runs") + 1]) || 5;
const ONLY = args.includes("--task") ? args[args.indexOf("--task") + 1] : "";
const MODE = args.includes("--mode") ? args[args.indexOf("--mode") + 1] : "";
const TIMEOUT_MS = 180_000;

const env = Object.fromEntries(
	(await readFile(join(ROOT, ".testkey"), "utf-8"))
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => {
			const at = line.indexOf("=");
			return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
		}),
);

// ---------------------------------------------------------------------- tasks
const CODE = [
	'import { price } from "./price";',
	"",
	"export function total(items: Item[]): number {",
	"  let sum = 0;",
	"  for (const item of items) {",
	"    sum += item.price * item.count;",
	"  }",
	"  return sum;",
	"}",
	"",
	"export function cheapest(items: Item[]): Item | undefined {",
	"  let best: Item | undefined;",
	"  for (const item of items) {",
	"    if (!best || item.price < best.price) best = item;",
	"  }",
	"  return best;",
	"}",
	"",
	"export interface Item {",
	"  price: number;",
	"  count: number;",
	"}",
	"",
].join("\n");

const BIG = Array.from({ length: 12 }, (_, index) =>
	[
		`export function stage${index}(value: number): number {`,
		`  const scaled = value * ${index + 1};`,
		"  if (scaled > 100) {",
		"    return 100;",
		"  }",
		"  return scaled;",
		"}",
		"",
	].join("\n"),
).join("\n");

// A 96-line file plus one unique line near the end: far enough down that a
// re-read is expensive, unique enough that an exact-text edit has one target.
const MID = `${BIG}
export function settle(value: number): number {
  const fee = 3;
  return value - fee;
}
`;

const tasks = [
	{
		name: "one line, 22-line file",
		files: { "cart.ts": CODE },
		prompt: "In cart.ts, make total() start its sum at 0.01 instead of 0.",
		expect: (text) => /let sum = 0\.01;/.test(text) && text.replace("let sum = 0.01;", "let sum = 0;") === CODE,
	},
	{
		name: "one line, 96-line file",
		files: { "cart.ts": BIG },
		prompt:
			"In cart.ts, in stage5 only, change the comparison `if (scaled > 100) {` to `if (scaled > 200) {`. Leave `return 100;` and every other stage untouched.",
		expect: (text) =>
			(text.match(/  if \(scaled > 200\) \{/g) ?? []).length === 1 &&
			(text.match(/scaled > 100/g) ?? []).length === 11 &&
			(text.match(/return 100;/g) ?? []).length === 12,
	},
	{
		name: "rename across the file",
		files: { "cart.ts": CODE },
		prompt: "In cart.ts rename the identifier `items` to `lines` everywhere in the file.",
		expect: (text) => !/\bitems\b/.test(text) && (text.match(/\blines\b/g) ?? []).length >= 4,
	},
	{
		name: "delete a line",
		files: { "cart.ts": CODE },
		prompt: "In cart.ts remove the line `  let sum = 0;` and nothing else.",
		expect: (text) => !/let sum = 0;/.test(text) && text.includes("let best"),
	},
	{
		name: "target changed after read",
		files: { "cart.ts": MID },
		prompt: "In cart.ts change `const fee = 3;` to `const fee = 5;`.",
		// Fires before the first edit executes: by then the model has already read
		// the old text, so both modes have to recover from a file they cannot trust.
		inject: { find: "const fee = 3;", replace: "const fee = 4;" },
		expect: (text) => (text.match(/const fee = 5;/g) ?? []).length === 1 && !/const fee = [34];/.test(text),
	},
];
// ------------------------------------------------------------------- plumbing
const root = await mkdtemp(join(tmpdir(), "pi-ab-"));
const agentDir = join(root, "agent");
await mkdir(agentDir, { recursive: true });
await writeFile(
	join(agentDir, "models.json"),
	JSON.stringify({
		providers: {
			ab: {
				baseUrl: env.LLM_BASE_URL,
				api: "openai-completions",
				apiKey: "$LLM_API_KEY",
				models: [{ id: env.LLM_MODEL }],
			},
		},
	}),
	"utf-8",
);

function run(file, { plugin, prompt, inject, expect }) {
	const dir = join(root, `run-${Math.random().toString(36).slice(2)}`);
	return (async () => {
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "cart.ts"), file, "utf-8");
		const cli = [
			"--agent-dir",
			agentDir,
			"--model",
			`ab/${env.LLM_MODEL}`,
			"--no-session",
			"--mode",
			"json",
			"--tools",
			"read,edit",
			...(plugin ? ["-e", EXT] : []),
			...(inject ? ["-e", STALE] : []),
			"--print",
			prompt,
		];
		const child = spawn(PI.command, [...PI.prefix, ...cli], {
			cwd: dir,
			env: {
				...process.env,
				LLM_API_KEY: env.LLM_API_KEY,
				...(inject ? { STALE_FIND: inject.find, STALE_REPLACE: inject.replace } : {}),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (piece) => (out += piece));
		child.stderr.on("data", (piece) => (err += piece));
		const code = await new Promise((done) => {
			const timer = setTimeout(() => {
				child.kill();
				done("timeout");
			}, TIMEOUT_MS);
			child.on("close", (value) => {
				clearTimeout(timer);
				done(value);
			});
		});

		let input = 0;
		let cached = 0;
		let output = 0;
		let calls = 0;
		let errors = 0;
		for (const line of out.split("\n")) {
			if (!line.startsWith("{")) continue;
			let event;
			try {
				event = JSON.parse(line);
			} catch {
				continue;
			}
			if (event.type === "message_end" && event.message?.role === "assistant") {
				// Prompt-cache hits are reported separately and arrive erratically on
				// this gateway, so count everything the provider had to read.
				input += (event.message.usage?.input ?? 0) + (event.message.usage?.cacheRead ?? 0);
				cached += event.message.usage?.cacheRead ?? 0;
				output += event.message.usage?.output ?? 0;
			}
			if (event.type === "tool_execution_start") calls++;
			if (event.type === "tool_execution_end" && event.isError) errors++;
		}

		const text = await readFile(join(dir, "cart.ts"), "utf-8").catch(() => "");
		const passed = text !== "" && Boolean(expect?.(text));
		// AB_DEBUG=1 dumps every run; AB_DEBUG=outliers only the ones that failed
		// or took more calls than they should. Kept dirs are named in the log.
		const debug = process.env.AB_DEBUG;
		const dump = debug === "outliers" ? calls > 2 || !passed : Boolean(debug);
		if (dump) {
			console.log(`--- ${dir}`);
			for (const line of out.split("\n")) {
				if (!line.startsWith("{")) continue;
				try {
					const event = JSON.parse(line);
					if (event.type === "message_end" && event.message?.role === "assistant") {
						const content = event.message.content ?? [];
						for (const part of content) {
							if (part.type === "text") console.log("TEXT:", part.text);
							if (part.type === "toolCall") console.log("CALL:", JSON.stringify(part.arguments).slice(0, 400));
						}
					}
					if (event.type === "message_end" && event.message?.role === "toolResult") {
						console.log("RESULT:", JSON.stringify(event.message.content).slice(0, 500));
					}
				} catch {}
			}
			console.log("FINAL:", JSON.stringify(text.slice(-200)));
		} else {
			await rm(dir, { recursive: true, force: true });
		}
		return { code, input, cached, output, calls, errors, ok: text !== "", passed, text, stderr: err };
	})();
}

// What a failed run actually changed, so the next failure explains itself
// instead of inviting a guess: the first differing line of before/after.
function firstMismatch(before, after) {
	const left = before.split("\n");
	const right = after.split("\n");
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		if (left[i] !== right[i]) {
			return `line ${i + 1}\n    before: ${JSON.stringify(left[i] ?? "<eof>")}\n    after:  ${JSON.stringify(right[i] ?? "<eof>")}`;
		}
	}
	return "contents identical";
}

const results = [];
for (const task of tasks) {
	if (ONLY && !task.name.includes(ONLY)) continue;
	for (const mode of ["builtin", "plugin"]) {
		if (MODE && mode !== MODE) continue;
		const runs = [];
		for (let i = 0; i < RUNS; i++) {
			const result = await run(task.files["cart.ts"], { plugin: mode === "plugin", prompt: task.prompt, inject: task.inject, expect: task.expect });
			const passed = result.passed;
			runs.push({ ...result, passed });
			process.stdout.write(`${task.name} / ${mode} / run ${i + 1}: ${passed ? "ok" : "FAIL"} ${result.input}/${result.output} tok, ${result.calls} calls\n`);
			if (!passed) process.stdout.write(`  ${firstMismatch(task.files["cart.ts"], result.text)}\n`);
		}
		results.push({ task: task.name, mode, runs });
	}
}

// -------------------------------------------------------------------- summary
const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
const fmt = (value) => Math.round(value).toLocaleString("en-US");

console.log(`\n## per task (mean of ${RUNS} runs)\n`);
console.log("task                      mode     input   output   calls   pass");
let totals = { builtin: { input: 0, output: 0, pass: 0 }, plugin: { input: 0, output: 0, pass: 0 } };
for (const row of results) {
	const input = mean(row.runs.map((run) => run.input));
	const output = mean(row.runs.map((run) => run.output));
	const calls = mean(row.runs.map((run) => run.calls));
	const pass = row.runs.filter((run) => run.passed).length;
	totals[row.mode].input += input;
	totals[row.mode].output += output;
	totals[row.mode].pass += pass;
	console.log(`${row.task.padEnd(25)} ${row.mode.padEnd(8)} ${fmt(input).padStart(6)}  ${fmt(output).padStart(7)}  ${calls.toFixed(1).padStart(6)}   ${pass}/${row.runs.length}`);
}

console.log(`\n## totals over ${results.length / 2} tasks\n`);
for (const mode of ["builtin", "plugin"]) {
	const total = totals[mode].input + totals[mode].output;
	const rows = results.filter((row) => row.mode === mode);
	const attempted = rows.reduce((sum, row) => sum + row.runs.length, 0);
	console.log(`${mode.padEnd(8)} ${fmt(total).padStart(7)} tok   (input ${fmt(totals[mode].input)}, output ${fmt(totals[mode].output)})   ${totals[mode].pass}/${attempted} passed`);
}
const delta = totals.plugin.input + totals.plugin.output - (totals.builtin.input + totals.builtin.output);
console.log(`\nplugin − built-in: ${delta >= 0 ? "+" : ""}${fmt(delta)} tok`);

await rm(root, { recursive: true, force: true });
