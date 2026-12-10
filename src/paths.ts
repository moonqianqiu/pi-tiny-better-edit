/**
 * Path handling. The built-in tools normalise a leading "@", "~" and the
 * Unicode spaces models sometimes emit; a tool that skips this looks broken to
 * the model, so it is replicated here instead of imported from a private module.
 */

import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, normalize, resolve } from "node:path";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function normalizeInputPath(input: string): string {
	let path = input.trim();
	path = path.replace(UNICODE_SPACES, " ");
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~") path = homedir();
	else if (path.startsWith("~/") || path.startsWith("~\\")) path = homedir() + path.slice(1);
	return path;
}

export function resolvePath(input: string, cwd: string): string {
	const normalized = normalizeInputPath(input);
	const absolute = isAbsolute(normalized) ? normalized : resolve(cwd, normalized);
	return normalize(absolute);
}

/**
 * The path an edit must actually touch. A symlink is a directory entry pointing
 * elsewhere: renaming a temp file over it replaces the link and leaves the file
 * it pointed at untouched, which is exactly the wrong file to change. Resolving
 * first also means a link and its target share one lock key and one snapshot
 * key, so anchors read through either path stay valid.
 *
 * A path that does not exist yet keeps its own name — `read` reports it missing,
 * and a write that would create it should land where the model said.
 */
export async function realPath(abs: string): Promise<string> {
	try {
		return await realpath(abs);
	} catch {
		return abs;
	}
}

/** Compact display path: relative to cwd when possible. */
export function displayPath(abs: string, cwd: string): string {
	if (abs === cwd) return ".";
	if (abs.startsWith(cwd + "\\") || abs.startsWith(cwd + "/")) return abs.slice(cwd.length + 1).replace(/\\/g, "/");
	return abs.replace(/\\/g, "/");
}
