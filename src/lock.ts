/**
 * Cross-process exclusion for a file's read-modify-write window.
 *
 * `withFileMutationQueue` only serialises calls inside one pi process. Two
 * agents, or an agent and a formatter, can still both read v1 and then both
 * write: the second write silently drops the first, and neither ever saw a
 * stale anchor because both reads were valid when they happened.
 *
 * A lock file closes that window. Locks live in the OS temp directory keyed by
 * the absolute path, so nothing is left next to the user's files, and every
 * process of this user sees the same lock. A holder that dies leaves its lock
 * behind, so a lock older than `staleMs` is stolen once its recorded PID is
 * gone. A live holder is never displaced, however old its lock looks: replacing
 * a live lock would let its release race with the new holder's write. The one
 * exception is a lock that names this very process: no other owner can carry
 * that PID, so it is a leftover to take back, not a holder to wait for.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolError } from "./errors.ts";

const LOCK_DIR = join(tmpdir(), "pi-tiny-better-edit-locks");
const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_STALE_MS = 15_000;

export function lockPathFor(abs: string): string {
	const key = createHash("sha256").update(abs).digest("hex").slice(0, 32);
	return join(LOCK_DIR, `${key}.lock`);
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));


/**
 * Lock paths this process currently believes it holds. A lock file that records
 * this very PID is not necessarily ours: when `release` cannot unlink it (a
 * Windows indexer or scanner holding the file open), the lock stays behind with
 * a live PID, and `isProcessAlive` would then refuse to steal it forever — every
 * later edit of that file in this session would fail as "another process is
 * editing". Knowing which paths we hold is what separates a leak (take it back)
 * from a genuine in-process holder (wait, as any other caller does).
 *
 * One process is one lock domain: this set only knows the locks this module
 * instance took. Worker threads share a PID but not module state, so they must
 * not call this module expecting exclusion from each other.
 */
const heldHere = new Set<string>();

/**
 * Best-effort liveness probe for a PID recorded in a lock file. `EPERM` means
 * the process exists but belongs to another user, so it is alive; only `ESRCH`
 * (or an invalid PID) is treated as gone. Anything else is treated as alive so
 * an unexpected platform error cannot turn into stealing a live lock.
 */
function isProcessAlive(pid: unknown): boolean {
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/** The fields a lock records, or `undefined` when its content is not a JSON object. */
function readLockFields(held: string): { pid?: unknown; token?: unknown } | undefined {
	try {
		const parsed: unknown = JSON.parse(held);
		return parsed && typeof parsed === "object" ? (parsed as { pid?: unknown; token?: unknown }) : undefined;
	} catch {
		return undefined;
	}
}

export interface LockOptions {
	timeoutMs?: number;
	staleMs?: number;
}

/**
 * `unlink` with the short retry Windows needs (an indexer or a virus scanner can
 * hold the file open for a moment). `true` means the name is gone; `false` means
 * it is still there and the caller has to live with what it left behind.
 */
async function unlinkWithRetry(path: string): Promise<boolean> {
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await unlink(path);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
			if (attempt === 2) return false;
			await sleep(20);
		}
	}
	return false;
}

/** Acquisition attempts for one lock path, run one after another inside this process. */
const localTurns = new Map<string, Promise<void>>();

/**
 * Serialise in-process acquisition attempts for one path. Two callers that both
 * read the same leftover lock would each take it over, and each takeover frees
 * the name for the other: a caller can end up inside while its peer is still
 * inside. One process is one lock domain (see `heldHere`), so the cheap fix is
 * to stop them colliding here rather than to make the file dance atomic.
 * Waiting for this turn is not charged to `timeoutMs`: that budget belongs to a
 * holder in another process.
 */
function takeLocalTurn<T>(path: string, fn: () => Promise<T>): Promise<T> {
	const previous = localTurns.get(path) ?? Promise.resolve();
	const run = previous.then(fn, fn);
	const tail = run.then(
		() => undefined,
		() => undefined,
	);
	localTurns.set(path, tail);
	void tail.then(() => {
		if (localTurns.get(path) === tail) localTurns.delete(path);
	});
	return run;
}

/** Take the lock, or wait for it; returns the release function. */
export async function acquireFileLock(abs: string, options: LockOptions = {}): Promise<() => Promise<void>> {
	const path = lockPathFor(abs);
	return takeLocalTurn(path, () => acquireNow(abs, path, options));
}

async function acquireNow(abs: string, path: string, options: LockOptions): Promise<() => Promise<void>> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
	await mkdir(LOCK_DIR, { recursive: true });
	const deadline = Date.now() + timeoutMs;

	for (;;) {
		let opened = false;
		let token: string | undefined;
		try {
			const handle = await open(path, "wx");
			opened = true;
			// Recorded before a single byte of content is written, with no await in
			// between: a second caller in this process must never see this fresh lock
			// as a "leftover" while the write is still in flight.
			heldHere.add(path);
			// The token is what makes release safe: a lock replaced by a new
			// holder (steal, manual cleanup, or an older version) must not be
			// deleted by the previous owner's release.
			token = randomBytes(12).toString("hex");
			try {
				await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now(), token }));
			} finally {
				await handle.close();
			}
			const owner = token;
			let released = false;
			return async () => {
				if (released) return;
				released = true;
				try {
					const held = await readFile(path, "utf8").catch(() => undefined);
					if (held === undefined) return;
					// Not ours to interpret, and not ours to delete.
					if (readLockFields(held)?.token !== owner) return;
					// Windows can report EPERM/EBUSY for a file an indexer or virus
					// scanner still has open. Retry briefly; if it still fails, the lock
					// stays behind naming our own PID, and the next acquire takes it back
					// instead of waiting for a holder that is `heldHere`-absent (see above).
					await unlinkWithRetry(path);
				} finally {
					// Dropped only once the file is gone (or given up on): a waiter that
					// sees the file while this process still counts as its holder must
					// wait for the unlink, not take it back as a leftover.
					heldHere.delete(path);
				}
			};
		} catch (error) {
			// `open` succeeded but writing the lock failed: do not leave an empty
			// lock that blocks the next caller until it goes stale. If a different
			// token has appeared in the meantime, that is another holder's lock;
			// leave it alone.
			if (opened) {
				heldHere.delete(path);
				const held = await readFile(path, "utf8").catch(() => undefined);
				const fields = held === undefined ? undefined : readLockFields(held);
				if (fields === undefined || fields.token === token) await unlinkWithRetry(path);
			}
			// Windows reports a sharing violation, or a create racing someone's delete,
			// as `EPERM`/`EBUSY` rather than `EEXIST`. The lock directory itself was
			// created above, so these mean contention, not permissions: wait for the
			// other holder instead of failing the edit as `lock: UNAVAILABLE`.
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") {
				throw new ToolError("E_IO", `could not take the edit lock for ${abs}: ${(error as Error).message}`, {
					next: "Nothing was written. Check that the temp directory is writable, then retry.",
					detail: ["lock: UNAVAILABLE"],
				});
			}
			const info = await stat(path).catch(() => undefined);
			if (info) {
				const held = await readFile(path, "utf8").catch(() => undefined);
				const fields = held === undefined ? undefined : readLockFields(held);
				// Our own PID on a lock we are not holding is a leak, not a holder:
				// no other process can carry this PID, and a live holder in this
				// process would be in `heldHere`. Waiting for it to age would keep
				// the file uneditable for the rest of the session, because the
				// liveness probe sees a PID that is very much alive: ours.
				const mine = fields?.pid === process.pid && !heldHere.has(path);
				// A malformed lock has no pid, so it counts as abandoned.
				if (held !== undefined && (mine || (Date.now() - info.mtimeMs > staleMs && !isProcessAlive(fields?.pid)))) {
					// The holder died (or this is our own leftover). Take the name by
					// renaming it aside: rename is atomic, so when two processes both
					// decide to steal, only one moves the file. What actually got moved
					// is read back below — a lock created in between is not ours to drop.
					const buried = `${path}.${randomBytes(6).toString("hex")}.stale`;
					let moved = false;
					try {
						await rename(path, buried);
						moved = true;
					} catch {
						// someone else got there first; fall through to the normal wait
					}
					if (moved) {
						// What did we actually take? A lock created between the read
						// above and this rename belongs to someone who is still alive;
						// unlinking it would put two holders on one file. Only the
						// bytes we verified are ours to drop.
						const got = await readFile(buried, "utf8").catch(() => undefined);
						if (got === held) {
							await unlinkWithRetry(buried);
							continue;
						}
						// Not the abandoned lock: put it back where its owner will look
						// for it on release. If the name has been taken again, moving it
						// back would drop a still newer lock, so leave it buried and wait.
						// Accepted residual, not a claim that this is safe: the owner of
						// the moved lock still believes it is inside while the process
						// that took the name is also inside. That needs three participants
						// inside a two-syscall window; the alternative (unlinking an
						// unverified lock) is worse, because it happens all the time.
						if ((await stat(path).catch(() => undefined)) === undefined) {
							await rename(buried, path).catch(() => {});
						}
					}
				}
				// An unreadable or vanished lock, a live owner, or a lost rename race:
				// wait and go round; do not steal without a positive dead-PID signal
				// (or the proof that the lock records this very process).
			}
			if (Date.now() >= deadline) {
				throw new ToolError("E_IO", `another process is editing ${abs}.`, {
					next: "Retry in a moment; nothing was written.",
					detail: ["lock: TIMEOUT"],
				});
			}
			await sleep(10 + Math.random() * 20);
		}
	}
}

export async function withFileLock<T>(abs: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
	const release = await acquireFileLock(abs, options);
	try {
		return await fn();
	} finally {
		await release();
	}
}