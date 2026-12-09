// Loads this extension the way pi does and counts the resident prompt cost of
// everything it registers: name + description + promptSnippet + promptGuidelines
// + JSON schema. chars/4, the same estimator used for the six plugins compared
// in docs/design.md. Run: node scripts/measure-tokens.mjs
import { createJiti } from "jiti";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const BUILTIN = { read: 170, edit: 364 };

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });

function makeCtx() {
	return {
		cwd: ROOT,
		hasUI: false,
		mode: "text",
		isProjectTrusted: () => false,
		sessionManager: {
			getSessionId: () => "measure",
			getBranch: () => [],
			getEntries: () => [],
			getMessages: () => [],
		},
		model: { id: "measure/none", contextWindow: 200000 },
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => {},
		getFlag: () => undefined,
		getFlags: () => ({}),
		getSetting: () => undefined,
		getSettings: () => ({}),
		logger: { info() {}, warn() {}, error() {}, debug() {} },
	};
}

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const tools = [];
const handlers = new Map();

const pi = new Proxy(
	{
		registerTool(tool) {
			tools.push(tool);
			return tool;
		},
		async exec() {
			return { code: 0, stdout: "", stderr: "", killed: false, truncated: false };
		},
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
		},
	},
	{
		get: (target, prop) => (prop in target ? target[prop] : () => undefined),
	},
);

for (const entry of pkg.pi?.extensions ?? ["./index.ts"]) {
	const mod = await jiti.import(pathToFileURL(resolve(ROOT, entry)).href);
	const fn = mod?.default ?? mod;
	await fn(pi);
}

for (const event of ["session_start", "before_agent_start", "model_select"]) {
	for (const handler of handlers.get(event) ?? []) {
		try {
			await handler(makeCtx());
		} catch {
			/* lazy registrations run on their own hook */
		}
	}
}

let total = 0;
let baseline = 0;
for (const tool of tools) {
	const desc = String(tool.description ?? "");
	const snippet = String(tool.promptSnippet ?? "");
	const guide = (tool.promptGuidelines ?? []).join(" ");
	const schema = JSON.stringify(tool.parameters ?? {});
	const chars = tool.name.length + desc.length + snippet.length + guide.length + schema.length;
	const tokens = Math.ceil(chars / 4);
	total += tokens;
	baseline += BUILTIN[tool.name] ?? 0;
	console.log(
		`${tool.name.padEnd(6)} tok≈${String(tokens).padStart(4)}  ` +
			`name=${tool.name.length} desc=${desc.length} snip=${snippet.length} ` +
			`guide=${guide.length} schema=${schema.length}`,
	);
}
console.log(`total tok≈${total}  (builtin baseline ${baseline}, delta ${total - baseline >= 0 ? "+" : ""}${total - baseline})`);
console.log("chars/4 is an estimate and was wrong for this plugin (it said -20, the tokenizer says +13).");
console.log("Use scripts/token-audit.mjs for the real numbers.");
