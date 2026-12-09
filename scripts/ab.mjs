// Real-model A/B: the same tasks, run by pi with the built-in read/edit and with
// this extension, measuring what the provider actually billed.
//
//   node scripts/ab.mjs            # 3 runs per task per mode
//   node scripts/ab.mjs --runs 5
//
// Credentials come from .testkey (LLM_BASE_URL / LLM_API_KEY / LLM_MODEL), which
// is gitignored. The key is never printed.
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PI = process.env.PI_BIN ?? join(ROOT, "pi", process.platform === "win32" ? "pi.exe" : "pi");
const EXT = join(ROOT, "index.ts");

const args = process.argv.slice(2);
const RUNS = Number(args[args.indexOf("--runs") + 1]) || 3;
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
		prompt: "In cart.ts, in stage5 only, make the clamp 200 instead of 100.",
		expect: (text) => text.includes("  if (scaled > 200) {") && (text.match(/scaled > 100/g) ?? []).length === 11,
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

function run(file, { plugin, prompt }) {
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
			"--print",
			prompt,
		];
		const child = spawn(PI, cli, {
			cwd: dir,
			env: { ...process.env, LLM_API_KEY: env.LLM_API_KEY },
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
		await rm(dir, { recursive: true, force: true });
		return { code, input, cached, output, calls, errors, ok: text !== "" && text.length > 0, text, stderr: err };
	})();
}

const results = [];
for (const task of tasks) {
	for (const mode of ["builtin", "plugin"]) {
		const runs = [];
		for (let i = 0; i < RUNS; i++) {
			const result = await run(task.files["cart.ts"], { plugin: mode === "plugin", prompt: task.prompt });
			const passed = result.ok && task.expect(result.text);
			runs.push({ ...result, passed });
			process.stdout.write(`${task.name} / ${mode} / run ${i + 1}: ${passed ? "ok" : "FAIL"} ${result.input}/${result.output} tok, ${result.calls} calls\n`);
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
	console.log(`${row.task.padEnd(25)} ${row.mode.padEnd(8)} ${fmt(input).padStart(6)}  ${fmt(output).padStart(7)}  ${calls.toFixed(1).padStart(6)}   ${pass}/${RUNS}`);
}

console.log(`\n## totals over ${tasks.length} tasks\n`);
for (const mode of ["builtin", "plugin"]) {
	const total = totals[mode].input + totals[mode].output;
	console.log(`${mode.padEnd(8)} ${fmt(total).padStart(7)} tok   (input ${fmt(totals[mode].input)}, output ${fmt(totals[mode].output)})   ${totals[mode].pass}/${tasks.length * RUNS} passed`);
}
const delta = totals.plugin.input + totals.plugin.output - (totals.builtin.input + totals.builtin.output);
console.log(`\nplugin − built-in: ${delta >= 0 ? "+" : ""}${fmt(delta)} tok`);

await rm(root, { recursive: true, force: true });
