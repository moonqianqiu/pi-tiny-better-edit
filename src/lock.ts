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
 * a live lock would let its release race with the new holder's write.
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

/** Take the lock, or wait for it; returns the release function. */
export async function acquireFileLock(abs: string, options: LockOptions = {}): Promise<() => Promise<void>> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
	const path = lockPathFor(abs);
	await mkdir(LOCK_DIR, { recursive: true });
	const deadline = Date.now() + timeoutMs;

	for (;;) {
		let opened = false;
		let token: string | undefined;
		try {
			const handle = await open(path, "wx");
			opened = true;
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
				const held = await readFile(path, "utf8").catch(() => undefined);
				if (held === undefined) return;
				// Not ours to interpret, and not ours to delete.
				if (readLockFields(held)?.token !== owner) return;
				// Windows can report EPERM/EBUSY for a file an indexer or virus
				// scanner still has open. Retry briefly; a lock left behind has a
				// live PID and would block every later edit until this process exits.
				for (let attempt = 0; attempt < 3; attempt++) {
					try {
						await unlink(path);
						return;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
						if (attempt === 2) return;
						await sleep(20);
					}
				}
			};
		} catch (error) {
			// `open` succeeded but writing the lock failed: do not leave an empty
			// lock that blocks the next caller until it goes stale. If a different
			// token has appeared in the meantime, that is another holder's lock;
			// leave it alone.
			if (opened) {
				const held = await readFile(path, "utf8").catch(() => undefined);
				const fields = held === undefined ? undefined : readLockFields(held);
				if (fields === undefined || fields.token === token) await unlink(path).catch(() => {});
			}
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw new ToolError("E_IO", `could not take the edit lock for ${abs}: ${(error as Error).message}`, {
					next: "Nothing was written. Check that the temp directory is writable, then retry.",
					detail: ["lock: UNAVAILABLE"],
				});
			}
			const info = await stat(path).catch(() => undefined);
			if (info && Date.now() - info.mtimeMs > staleMs) {
				const held = await readFile(path, "utf8").catch(() => undefined);
				if (held !== undefined) {
					// A malformed lock has no pid, so it counts as abandoned.
					if (!isProcessAlive(readLockFields(held)?.pid)) {
						// The holder died. Steal by renaming the lock we just looked at to a
						// name only we can produce: rename is atomic and succeeds for exactly
						// one of two processes that both decided the lock was stale, so there
						// is no window in which both of them think they own it.
						const buried = `${path}.${randomBytes(6).toString("hex")}.stale`;
						let moved = false;
						try {
							await rename(path, buried);
							moved = true;
						} catch {
							// someone else got there first; fall through to the normal wait
						}
						if (moved) {
							await unlink(buried).catch(() => {});
							continue;
						}
					}
				}
				// Unreadable/vanished lock, a live owner, or a lost rename race:
				// wait and go round; do not steal without a positive dead-PID signal.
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
