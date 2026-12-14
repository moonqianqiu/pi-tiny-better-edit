// End-to-end checks in real pi, with a scripted model instead of a real one.
//
// The mock server speaks just enough of the OpenAI chat-completions protocol to
// drive a short conversation, reacting to what the tools actually returned. If
// the extension does not load, the schema is rejected, anchors do not round-trip,
// or a recovery step does not carry what it promises, the run fails.
//
//   node scripts/e2e.mjs
//
// Needs a pi CLI. Defaults to the one npm already installed as a dev dependency;
// set PI_BIN to run a different binary. Set PI_EXT to load a different build:
// unpacking the tarball somewhere and pointing PI_EXT at its dist/index.js runs
// these same five scenarios against exactly what a user would install.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { piCommand } from "./pi-command.mjs";

const PI = piCommand();
const EXT = process.env.PI_EXT ? resolve(process.env.PI_EXT) : resolve(import.meta.dirname, "..", "dist", "index.js");
const TIMEOUT_MS = 90_000;

const sse = (payload) => `data: ${JSON.stringify(payload)}\n\n`;
const chunk = (delta, finish = null) => ({
	id: "chatcmpl-mock",
	object: "chat.completion.chunk",
	created: 1,
	model: "mock-1",
	choices: [{ index: 0, delta, finish_reason: finish }],
});
const toolCall = (name, args) => ({
	index: 0,
	id: `call_${name}`,
	type: "function",
	function: { name, arguments: JSON.stringify(args) },
});

/** `a1b│body`, with an optional diff prefix or leading space, as read and edit print it. */
const ROW = /^\s*(?:[+-] )?([0-9a-hjkmnp-tv-z]{3})\u2502(.*)$/;

function rows(text) {
	return String(text)
		.split("\n")
		.map((line) => ROW.exec(line))
		.filter(Boolean)
		.map((match) => ({ anchor: match[1], body: match[2] }));
}

function anchorFor(text, needle) {
	const row = rows(text).find((candidate) => candidate.body.includes(needle));
	if (!row) throw new Error(`no row containing ${needle} in:\n${text}`);
	return row.anchor;
}

const toolResults = (messages) => messages.filter((message) => message.role === "tool").map((m) => String(m.content));

/**
 * How the run ended, as a sentence — or `undefined` for a clean exit. `code` is
 * the string `"timeout"` when this script killed the child, `null` when a signal
 * did, a number for a normal exit.
 */
function endingOf(code) {
	if (code === "timeout") return "the run timed out";
	if (code === 0) return undefined;
	if (code === null) return "pi was killed by a signal";
	return `pi exited ${code}`;
}

async function run({ name, files, prompt, script, expected }) {
	const root = await mkdtemp(join(tmpdir(), "pi-tiny-e2e-"));
	const agentDir = join(root, "agent");
	const workDir = join(root, "work");
	await mkdir(agentDir, { recursive: true });
	await mkdir(workDir, { recursive: true });
	for (const [file, content] of Object.entries(files)) await writeFile(join(workDir, file), content, "utf-8");

	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (piece) => (body += piece));
		req.on("end", async () => {
			const payload = body ? JSON.parse(body) : {};
			let step;
			try {
				const check = toolResults(payload.messages ?? []);
				if (process.env.E2E_TRACE) {
					console.error(`[${name}] results=${check.length} last=${JSON.stringify(check.at(-1) ?? "").slice(0, 160)}`);
				}
				step = await script(check, workDir);
			} catch (error) {
				res.writeHead(500).end(String(error?.message ?? error));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			if (step.text) {
				res.write(sse(chunk({ role: "assistant", content: step.text }, "stop")));
			} else {
				res.write(sse(chunk({ role: "assistant", tool_calls: [toolCall(step.name, step.args)] })));
				res.write(sse(chunk({}, "tool_calls")));
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));

	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				mock: {
					baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
					api: "openai-completions",
					apiKey: "mock",
					models: [{ id: "mock-1" }],
				},
			},
		}),
		"utf-8",
	);

	const child = spawn(
		PI.command,
		[...PI.prefix, "-e", EXT, "--agent-dir", agentDir, "--model", "mock/mock-1", "--no-session", "--print", prompt],
		{ cwd: workDir, stdio: ["ignore", "pipe", "pipe"] },
	);
	let out = "";
	child.stdout.on("data", (piece) => (out += piece));
	child.stderr.on("data", (piece) => (out += piece));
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
	server.close();

	const actual = await readFile(join(workDir, Object.keys(files)[0]), "utf-8").catch(() => "");
	await rm(root, { recursive: true, force: true });

	// A run that ends in a timeout, a crash, or a non-zero exit is not a pass:
	// pi can exit badly after the writes landed, and comparing the file alone
	// would call that success.
	const ending = endingOf(code);
	if (ending || actual !== expected) {
		console.error(
			`${out.trim()}\n\nFAIL ${name}: ${ending ?? "file content"}\n  got:      ${JSON.stringify(actual)}\n  expected: ${JSON.stringify(expected)}`,
		);
		process.exit(1);
	}
	console.log(`ok  ${name}  (pi exit ${code})`);
}

// 1. read → edit by anchor. The anchor comes from the tool output, not a guess.
await run({
	name: "read then edit rewrites one line",
	files: { "a.ts": "export const alpha = 1;\nexport const beta = 2;\nexport const gamma = 3;\n" },
	prompt: "rename beta",
	expected: "export const alpha = 1;\n# BETA\nexport const gamma = 3;\n",
	async script(results) {
		if (results.length === 0) return { name: "read", args: { path: "a.ts" } };
		if (results.length === 1) {
			return { name: "edit", args: { path: "a.ts", edits: [{ from: anchorFor(results[0], "beta"), text: "# BETA" }] } };
		}
		return { text: "done" };
	},
});

// 2. A rejected anchor hands back a usable one: no second read, one retry.
await run({
	name: "a stale anchor is repaired from the error itself",
	files: { "a.ts": "one\ntwo\nthree\n" },
	prompt: "rename two",
	expected: "one\nTWO\nthree\n",
	async script(results, workDir) {
		if (results.length === 0) return { name: "read", args: { path: "a.ts" } };
		const anchor = anchorFor(results[0], "two");
		if (results.length === 1) {
			// Someone else edits the target line between read and edit.
			await writeFile(join(workDir, "a.ts"), "one\nTWO!\nthree\n", "utf-8");
			return { name: "edit", args: { path: "a.ts", edits: [{ from: anchor, text: "TWO" }] } };
		}
		const stale = results[1];
		if (!/E_STALE/.test(stale)) throw new Error(`expected E_STALE, got:\n${stale}`);
		if (results.length > 2) return { text: "gave up" };
		return { name: "edit", args: { path: "a.ts", edits: [{ from: anchorFor(stale, "TWO!"), text: "TWO" }] } };
	},
});

// 3. The diff carries the new anchor, so a second edit needs no re-read.
await run({
	name: "a chained edit uses the anchor from the diff",
	files: { "a.ts": "alpha\nbeta\n" },
	prompt: "two edits",
	expected: "ALPHA\nBETA\n",
	async script(results) {
		if (results.length === 0) return { name: "read", args: { path: "a.ts" } };
		if (results.length === 1) {
			return { name: "edit", args: { path: "a.ts", edits: [{ from: anchorFor(results[0], "alpha"), text: "ALPHA" }] } };
		}
		if (results.length === 2) {
			// No read in between: the only anchor available is the one in the diff.
			return { name: "edit", args: { path: "a.ts", edits: [{ from: anchorFor(results[1], "beta"), text: "BETA" }] } };
		}
		return { text: "done" };
	},
});

// 4. A quoted line number reaches the page, and its anchors edit that page. Some
// clients serialise a number|string field as a string; `"2"` must not become
// "2 is not an anchor".
await run({
	name: "a quoted line number pages a file",
	files: { "a.ts": "one\ntwo\nthree\nfour\n" },
	prompt: "rename the second line",
	expected: "one\n# TWO\nthree\nfour\n",
	async script(results) {
		if (results.length === 0) return { name: "read", args: { path: "a.ts", offset: "2", limit: 1 } };
		if (results.length > 1) return { text: "done" };
		if (!/a\.ts · lines 2-2 of 4/.test(results[0])) throw new Error(`expected line 2, got:\n${results[0]}`);
		return { name: "edit", args: { path: "a.ts", edits: [{ from: anchorFor(results[0], "two"), text: "# TWO" }] } };
	},
});

// 5. Undo is a tool call too, and it has to put the exact bytes back inside
// real pi — the unit tests drive the store directly, this drives the wiring.
await run({
	name: "undo restores the file through the tool",
	files: { "a.ts": "alpha\nbeta\n" },
	prompt: "edit then undo",
	expected: "alpha\nbeta\n",
	async script(results) {
		if (results.length === 0) return { name: "read", args: { path: "a.ts" } };
		if (results.length === 1) {
			return { name: "edit", args: { path: "a.ts", edits: [{ from: anchorFor(results[0], "alpha"), text: "ALPHA" }] } };
		}
		if (results.length === 2) return { name: "edit", args: { path: "a.ts", undo: true } };
		if (!/undone a\.ts/.test(results[2])) throw new Error(`expected an undo receipt, got:\n${results[2]}`);
		return { text: "done" };
	},
});

console.log("all scenarios passed");
