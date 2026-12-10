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
 * behind, so a lock older than `staleMs` is stolen.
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
		try {
			const handle = await open(path, "wx");
			// The token is what makes release safe: a holder whose lock was stolen
			// as stale must not delete the lock the new holder now owns.
			const token = randomBytes(12).toString("hex");
			try {
				await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now(), token }));
			} finally {
				await handle.close();
			}
			let released = false;
			return async () => {
				if (released) return;
				released = true;
				const held = await readFile(path, "utf8").catch(() => undefined);
				if (held === undefined) return;
				let owner: unknown;
				try {
					owner = (JSON.parse(held) as { token?: unknown }).token;
				} catch {
					return; // not ours to interpret, and not ours to delete
				}
				if (owner !== token) return;
				await unlink(path).catch(() => {});
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw new ToolError("E_IO", `could not take the edit lock for ${abs}: ${(error as Error).message}`, {
					next: "Nothing was written. Check that the temp directory is writable, then retry.",
					detail: ["lock: UNAVAILABLE"],
				});
			}
			const info = await stat(path).catch(() => undefined);
			if (info && Date.now() - info.mtimeMs > staleMs) {
				// The holder died. Steal by renaming the lock we just looked at to a
				// name only we can produce: rename is atomic and succeeds for exactly
				// one of two processes that both decided the lock was stale, so there
				// is no window in which both of them think they own it.
				const buried = `${path}.${randomBytes(6).toString("hex")}.stale`;
				try {
					await rename(path, buried);
				} catch {
					continue; // someone else got there first; go round and try to create
				}
				await unlink(buried).catch(() => {});
				continue;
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
