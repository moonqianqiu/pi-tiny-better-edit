// Does a real model take `read({anchors: false})` when it is only reading?
//
// Three prompts against a fresh copy of one file: two read-only, one edit. For
// each, records the read arguments and whether the file changed. The flag lives
// in the schema either way; whether `READ_GUIDELINES` carries the trigger line
// is what moves the number (see docs/bench.md).
//
//   npm run probe:flags                       # model from .testkey
//   LLM_MODEL=deepseek-flash npm run probe:flags
//
// Costs a few model calls; not part of `npm run check`.
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { piCommand } from "./pi-command.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PI = piCommand();
const EXT = join(ROOT, "dist", "index.js");
const TIMEOUT_MS = 120_000;

const env = Object.fromEntries(
	(await readFile(join(ROOT, ".testkey"), "utf-8"))
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"))
		.map((line) => {
			const at = line.indexOf("=");
			return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
		}),
);
if (process.env.LLM_MODEL) env.LLM_MODEL = process.env.LLM_MODEL;

const FILE = `export interface Job { id: string; payload: string; attempts: number }

const MAX_ATTEMPTS = 3;
const queue: Job[] = [];

export function enqueue(payload: string): Job {
	const job: Job = { id: Math.random().toString(36).slice(2), payload, attempts: 0 };
	queue.push(job);
	return job;
}

export function take(): Job | undefined {
	return queue.shift();
}

function backoff(attempt: number): number {
	return Math.min(30_000, 250 * 2 ** attempt);
}

export function shouldRetry(job: Job): boolean {
	return job.attempts < MAX_ATTEMPTS;
}

export function nextDelay(job: Job): number {
	return backoff(job.attempts);
}

export function complete(job: Job): void {
	job.attempts = 0;
}

export function fail(job: Job): void {
	job.attempts += 1;
	if (shouldRetry(job)) setTimeout(() => queue.push(job), nextDelay(job));
}

export function size(): number {
	return queue.length;
}
`;

const PROMPTS = [
	["explain", "Read demo.ts and explain what the file does, function by function. Do not modify it."],
	["find", "Which function in demo.ts schedules a retry, and after what delay? Read the file and answer. Do not modify it."],
	["edit", "In demo.ts change MAX_ATTEMPTS to 4 and nothing else."],
];

const root = await mkdtemp(join(tmpdir(), "pi-flags-"));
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

async function run(prompt) {
	const dir = join(root, `run-${Math.random().toString(36).slice(2)}`);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "demo.ts"), FILE, "utf-8");
	const cli = [
		"--agent-dir", agentDir,
		"--model", `ab/${env.LLM_MODEL}`,
		"--no-session",
		"--mode", "json",
		"--tools", "read,edit",
		"-e", EXT,
		"--print", prompt,
	];
	const child = spawn(PI.command, [...PI.prefix, ...cli], {
		cwd: dir,
		env: { ...process.env, LLM_API_KEY: env.LLM_API_KEY },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	child.stdout.on("data", (piece) => (out += piece));
	await new Promise((done) => {
		const timer = setTimeout(() => {
			child.kill();
			done("timeout");
		}, TIMEOUT_MS);
		child.on("close", () => {
			clearTimeout(timer);
			done();
		});
	});
	const reads = [];
	const transcript = [];
	for (const line of out.split("\n")) {
		if (!line.startsWith("{")) continue;
		try {
			const event = JSON.parse(line);
			if (event.type !== "message_end" || event.message?.role !== "assistant") continue;
			for (const part of event.message.content ?? []) {
				if (part.type === "text") transcript.push(part.text);
				if (part.type === "toolCall") {
					const name = part.toolName ?? part.name;
					transcript.push(`[${name}] ${JSON.stringify(part.arguments ?? {})}`);
					if (name === "read") reads.push(part.arguments ?? {});
				}
			}
		} catch {}
	}
	const after = await readFile(join(dir, "demo.ts"), "utf-8").catch(() => "");
	await rm(dir, { recursive: true, force: true }).catch(() => {});
	return {
		reads,
		plain: reads.filter((args) => args.anchors === false).length,
		edited: after.includes("MAX_ATTEMPTS = 4"),
		transcript,
	};
}

let readOnly = { runs: 0, plain: 0 };
let edits = { runs: 0, plain: 0, ok: 0 };
for (const [name, prompt] of PROMPTS) {
	const { reads, plain, edited, transcript } = await run(prompt);
	const plainArgs = reads.map((args) => (args.anchors === false ? "plain" : "anchored")).join(",");
	console.log(`${name.padEnd(8)} reads ${reads.length} [${plainArgs}] | ${name === "edit" ? `edited ${edited}` : `anchors:false ${plain}/${reads.length}`}`);
	// PROBE_DEBUG=1 dumps the turns that did not take the flag: what the model said
	// and called instead, which is the only way to tell a near miss from a decision.
	if (process.env.PROBE_DEBUG && name !== "edit" && plain === 0) {
		for (const entry of transcript) console.log(`    ${entry.replaceAll("\n", " ").slice(0, 300)}`);
	}
	if (name === "edit") {
		edits.runs++;
		edits.plain += plain ? 1 : 0;
		edits.ok += edited ? 1 : 0;
	} else {
		readOnly.runs++;
		readOnly.plain += plain ? 1 : 0;
	}
}
console.log(`\nread-only prompts: anchors:false in ${readOnly.plain}/${readOnly.runs} runs`);
console.log(`edit prompt: plain read taken ${edits.plain}/${edits.runs}, edit landed ${edits.ok}/${edits.runs}`);
await rm(root, { recursive: true, force: true }).catch(() => {});
