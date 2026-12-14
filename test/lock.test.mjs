import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { removeDir } from "./helpers.mjs";

const jiti = createJiti(import.meta.url);
const { withFileLock, acquireFileLock, lockPathFor } = await jiti.import("../src/lock.ts");
const lockUrl = new URL("../src/lock.ts", import.meta.url).href;

async function workspace() {
	const dir = await mkdtemp(join(tmpdir(), "tiny-lock-"));
	const file = join(dir, "counter.txt");
	await writeFile(file, "0");
	return { dir, file };
}

test("a held lock keeps a second caller out until it is released", async () => {
	const { dir, file } = await workspace();
	const order = [];
	let releaseFirst;
	const held = new Promise((done) => (releaseFirst = done));
	const waitFor = async (condition) => {
		for (let i = 0; i < 200 && !condition(); i++) await new Promise((done) => setTimeout(done, 5));
		assert.ok(condition(), "timed out waiting for the first holder");
	};

	const first = withFileLock(file, async () => {
		order.push("first in");
		await held;
		order.push("first out");
	});
	await waitFor(() => order.length === 1);

	const second = withFileLock(file, async () => {
		order.push("second in");
	});
	await new Promise((done) => setTimeout(done, 60));
	assert.deepEqual(order, ["first in"], "the second caller must still be waiting");

	releaseFirst();
	await Promise.all([first, second]);
	assert.deepEqual(order, ["first in", "first out", "second in"]);
	await removeDir(dir);
});

test("concurrent callers in one process are still serialised", async () => {
	// The take-back above treats "our PID, not in heldHere" as a leftover. The
	// recording therefore has to happen before the lock's content is written, or a
	// second caller could read a lock whose write is still in flight and take it.
	const { dir, file } = await workspace();
	let inside = 0;
	let peak = 0;
	const work = () =>
		withFileLock(file, async () => {
			inside++;
			peak = Math.max(peak, inside);
			await new Promise((done) => setTimeout(done, 15));
			inside--;
		});
	await Promise.all(Array.from({ length: 8 }, work));
	assert.equal(peak, 1, "two callers were inside the lock at once");
	await removeDir(dir);
});
test("waiting for a busy lock gives up and writes nothing", async () => {
	const { dir, file } = await workspace();
	const release = await acquireFileLock(file);
	try {
		await assert.rejects(
			withFileLock(file, async () => {}, { timeoutMs: 80 }),
			(error) => error.code === "E_IO" && /lock: TIMEOUT/.test(error.message),
		);
	} finally {
		await release();
	}
	assert.equal(await readFile(file, "utf-8"), "0");
	await removeDir(dir);
});

test("concurrent callers recover one leftover lock without overlapping", async () => {
	// The take-back path is a *steal*, and a steal moves whatever sits at the lock
	// name. With several waiters on one leftover, the loser can move the winner's
	// brand-new lock; unlinking it would put two callers inside at once.
	const { dir, file } = await workspace();
	const { dirname } = await import("node:path");
	const { mkdir } = await import("node:fs/promises");
	await mkdir(dirname(lockPathFor(file)), { recursive: true });
	await writeFile(lockPathFor(file), JSON.stringify({ pid: process.pid, at: Date.now() }));
	let inside = 0;
	let peak = 0;
	const work = () =>
		withFileLock(
			file,
			async () => {
				inside++;
				peak = Math.max(peak, inside);
				await new Promise((done) => setTimeout(done, 15));
				inside--;
			},
			{ staleMs: 60_000 },
		);
	await Promise.all(Array.from({ length: 8 }, work));
	assert.equal(peak, 1, "two callers took the leftover lock at once");
	await removeDir(dir);
});
test("a lock left behind by a dead process is stolen", async () => {
	const { dir, file } = await workspace();
	// Simulate a crash: create the lock file by hand, dated in the past.
	const { mkdir, writeFile: write } = await import("node:fs/promises");
	await mkdir(join(lockPathFor(file), ".."), { recursive: true });
	await write(lockPathFor(file), JSON.stringify({ pid: -1, at: 0 }));
	const old = new Date(Date.now() - 60_000);
	await utimes(lockPathFor(file), old, old);

	await withFileLock(file, async () => writeFile(file, "stolen"), { staleMs: 1_000 });
	assert.equal(await readFile(file, "utf-8"), "stolen");
	await removeDir(dir);
});

test("a live holder past stale is not stolen", async () => {
	const { dir, file } = await workspace();
	const release = await acquireFileLock(file, { staleMs: 60_000 });
	// The holder is alive; only the lock's age suggests abandonment.
	const old = new Date(Date.now() - 60_000);
	await utimes(lockPathFor(file), old, old);
	try {
		await assert.rejects(
			withFileLock(file, async () => {}, { timeoutMs: 80, staleMs: 1_000 }),
			(error) => error.code === "E_IO" && /lock: TIMEOUT/.test(error.message),
		);
	} finally {
		await release();
	}
	await removeDir(dir);
});

test("release does not delete a lock whose token changed", async () => {
	const { dir, file } = await workspace();
	const release = await acquireFileLock(file);
	const path = lockPathFor(file);
	const held = JSON.parse(await readFile(path, "utf-8"));
	// Another process replaced the lock contents; our release must leave it alone.
	await writeFile(path, JSON.stringify({ ...held, token: "not-ours" }));
	await release();
	assert.ok((await stat(path)).isFile(), "the replacement lock must still exist");
	await rm(path, { force: true });
	await removeDir(dir);
});

test("two processes counting through the lock lose no update", async () => {
	const { dir, file } = await workspace();
	// The child lives in the repo so it can resolve `jiti`; the counter file is
	// still a temp path. Read, hold, write is the shape that loses an update
	// without a lock. The timeout is raised because three children cold-starting
	// jiti on a loaded machine can starve an event loop past the 3s default; the
	// property under test is the final count, not how fast the lock is taken.
	const child = join(import.meta.dirname, `.lock-child-${process.pid}.mjs`);
	await writeFile(
		child,
		`import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { withFileLock } = await jiti.import(${JSON.stringify(lockUrl)});
const { readFile, writeFile } = await import("node:fs/promises");
const [file, rounds] = process.argv.slice(2);
for (let i = 0; i < Number(rounds); i++) {
	await withFileLock(
		file,
		async () => {
			const value = Number(await readFile(file, "utf-8"));
			await new Promise((done) => setTimeout(done, 5));
			await writeFile(file, String(value + 1), "utf-8");
		},
		{ timeoutMs: 15_000 },
	);
}
`,
	);

	const run = () =>
		new Promise((done, fail) => {
			const proc = spawn(process.execPath, [child, file, "8"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
			let err = "";
			proc.stderr.on("data", (piece) => (err += piece));
			proc.on("close", (code) => (code === 0 ? done() : fail(new Error(`child exited ${code}: ${err}`))));
		});

	try {
		await Promise.all([run(), run(), run()]);
		assert.equal(await readFile(file, "utf-8"), "24");
	} finally {
		await rm(child, { force: true });
		await removeDir(dir);
	}
});

// --- Real two-process lock paths ---------------------------------------------
// The cases below need a *real* second process with a real PID: a hand-written
// `pid: -1` proves the malformed branch, not `ESRCH` for a process that existed
// and died.

const childScript = `import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { acquireFileLock, withFileLock } = await jiti.import(${JSON.stringify(lockUrl)});
const { readFile, writeFile } = await import("node:fs/promises");
const [mode, file, arg] = process.argv.slice(2);
if (mode === "hold-then-die") {
	await acquireFileLock(file);
	console.log("held");
	process.exit(0);
}
if (mode === "hold") {
	await acquireFileLock(file);
	console.log("held");
	await new Promise((done) => setTimeout(done, Number(arg ?? 4000)));
	process.exit(0);
}
if (mode === "bump") {
	await withFileLock(
		file,
		async () => {
			const value = Number(await readFile(file, "utf-8"));
			await new Promise((done) => setTimeout(done, 20));
			await writeFile(file, String(value + 1), "utf-8");
		},
		{ timeoutMs: 15_000, staleMs: 500 },
	);
	console.log("done");
}
`;

let childSeq = 0;

async function startChild(dir, mode, arg) {
	// A unique name per spawn: two children sharing one file would rewrite it while
	// the first is still starting up, and a torn read would fail the child instead
	// of the assertion.
	const script = join(import.meta.dirname, `.lock-child-${process.pid}-${++childSeq}.mjs`);
	await writeFile(script, childScript);
	const proc = spawn(process.execPath, [script, mode, join(dir, "counter.txt"), ...(arg ? [String(arg)] : [])], {
		cwd: dir,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	let err = "";
	proc.stdout.on("data", (piece) => (out += piece));
	proc.stderr.on("data", (piece) => (err += piece));
	const closed = new Promise((done, fail) => {
		proc.on("close", (code) => (code === 0 ? done() : fail(new Error(`child exited ${code}: ${err}`))));
	});
	const held = async () => {
		for (let i = 0; i < 400 && !out.includes("held"); i++) await new Promise((done) => setTimeout(done, 5));
		assert.ok(out.includes("held"), `child never reported holding the lock: ${err}`);
	};
	return { proc, closed, held, cleanup: () => rm(script, { force: true }) };
}

test("a lock left by a process that really died is stolen", async () => {
	// `pid: -1` above is malformed, not dead. A crashed child leaves a real PID
	// behind, and only `ESRCH` for it proves the lock can be taken.
	const { dir, file } = await workspace();
	const child = await startChild(dir, "hold-then-die");
	try {
		await child.held();
		await child.closed;
		const held = JSON.parse(await readFile(lockPathFor(file), "utf-8"));
		assert.equal(typeof held.pid, "number");
		assert.throws(() => process.kill(held.pid, 0), (error) => error.code === "ESRCH", "the recorded pid is not dead");
		const old = new Date(Date.now() - 60_000);
		await utimes(lockPathFor(file), old, old);
		await withFileLock(file, async () => writeFile(file, "stolen"), { staleMs: 1_000, timeoutMs: 8_000 });
		assert.equal(await readFile(file, "utf-8"), "stolen");
		assert.equal(await stat(lockPathFor(file)).catch(() => undefined), undefined, "the lock is released");
	} finally {
		await child.cleanup();
		await removeDir(dir);
	}
});

test("a live holder in another process is never displaced by a stale-looking lock", async () => {
	// The same-process version of this test could pass on `process.kill(self, 0)`
	// alone; a foreign live PID is what the probe really faces.
	const { dir, file } = await workspace();
	const child = await startChild(dir, "hold", 5_000);
	try {
		await child.held();
		const old = new Date(Date.now() - 60_000);
		await utimes(lockPathFor(file), old, old);
		await assert.rejects(
			withFileLock(file, async () => writeFile(file, "stolen"), { staleMs: 1_000, timeoutMs: 400 }),
			(error) => error.code === "E_IO" && /lock: TIMEOUT/.test(error.message),
		);
		assert.equal(await readFile(file, "utf-8"), "0", "a live holder's file stays untouched");

		child.proc.kill("SIGKILL");
		await child.closed.catch(() => {});
		await withFileLock(file, async () => writeFile(file, "after"), { staleMs: 1_000, timeoutMs: 8_000 });
		assert.equal(await readFile(file, "utf-8"), "after");
	} finally {
		child.proc.kill("SIGKILL");
		await child.cleanup();
		await removeDir(dir);
	}
});

test("two processes racing for one stale lock both finish without a lost update", async () => {
	// Both children see the same abandoned lock and both decide to steal it; the
	// rename is what makes exactly one of them win. Repeat, because the interleaving
	// that matters is short and rare.
	const { dir, file } = await workspace();
	const { dirname } = await import("node:path");
	const { mkdir } = await import("node:fs/promises");
	await mkdir(dirname(lockPathFor(file)), { recursive: true });
	try {
		for (let round = 0; round < 6; round++) {
			await writeFile(file, "0");
			await writeFile(lockPathFor(file), JSON.stringify({ pid: -1, at: 0 }));
			const old = new Date(Date.now() - 60_000);
			await utimes(lockPathFor(file), old, old);
			const a = await startChild(dir, "bump");
			const b = await startChild(dir, "bump");
			try {
				await Promise.all([a.closed, b.closed]);
			} finally {
				await a.cleanup();
				await b.cleanup();
			}
			assert.equal(await readFile(file, "utf-8"), "2", `round ${round}: one update was lost`);
		}
	} finally {
		await rm(lockPathFor(file), { force: true });
		await removeDir(dir);
	}
});

test("a lock this process failed to remove is taken back, not waited on", async () => {
	// `release` retries `unlink` three times on Windows, and gives up when a
	// scanner keeps the file open. What it leaves behind records this PID, so the
	// liveness probe calls it alive forever: without the take-back below, every
	// later edit of this file fails as "another process is editing" until exit.
	const { dir, file } = await workspace();
	const { dirname } = await import("node:path");
	const { mkdir } = await import("node:fs/promises");
	await mkdir(dirname(lockPathFor(file)), { recursive: true });
	await writeFile(lockPathFor(file), JSON.stringify({ pid: process.pid, at: Date.now() }));
	const release = await acquireFileLock(file, { timeoutMs: 300, staleMs: 60_000 });
	await release();
	assert.equal(await stat(lockPathFor(file)).catch(() => undefined), undefined, "the leftover lock is gone");
	await removeDir(dir);
});
