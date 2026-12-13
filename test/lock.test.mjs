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
