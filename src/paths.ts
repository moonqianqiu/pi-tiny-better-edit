/**
 * Path handling. The built-in tools normalise a leading "@", "~" and the
 * Unicode spaces models sometimes emit; a tool that skips this looks broken to
 * the model, so it is replicated here instead of imported from a private module.
 */

import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function normalizeInputPath(input: string): string {
	// Unicode spaces become plain spaces before trimming, then the `@` prefix is
	// stripped and whatever whitespace it was hiding is trimmed too.
	let path = input.replace(UNICODE_SPACES, " ").trim();
	if (path.startsWith("@")) path = path.slice(1).trim();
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
 * Like the built-in tools' display path: an absolute path under the home
 * directory gets `~`, relative paths and paths elsewhere are left as typed.
 * This is for the TUI title only; the model-visible receipt keeps `displayPath`.
 */
export function shortenHomePath(input: string): string {
	if (!isAbsolute(input)) return input;
	const home = homedir();
	const rel = relative(home, input);
	if (rel === "") return "~";
	const insideHome = rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
	return insideHome ? `~${sep}${rel}` : input;
}

/**
 * The path an edit must actually touch. A symlink is a directory entry pointing
 * elsewhere: renaming a temp file over it replaces the link and leaves the file
 * it pointed at untouched, which is exactly the wrong file to change. Resolving
 * first also means a link and its target share one lock key and one snapshot
 * key, so anchors read through either path stay valid.
 *
 * A missing target cannot be realpath'd. Resolve its parent instead and keep the
 * basename, so the fallback key still matches the key a read stored while the
 * file existed. Without this, deleting a file behind a short-name or junction
 * path changes the key and turns the edit into E_UNKNOWN instead of E_NOT_FOUND.
 * If the parent is missing too, keep the given absolute path.
 */
export async function realPath(abs: string): Promise<string> {
	try {
		return await realpath(abs);
	} catch {
		try {
			return join(await realpath(dirname(abs)), basename(abs));
		} catch {
			return abs;
		}
	}
}

/** Compact display path: relative to cwd when possible. */
export function displayPath(abs: string, cwd: string): string {
	if (abs === cwd) return ".";
	if (abs.startsWith(cwd + "\\") || abs.startsWith(cwd + "/")) return abs.slice(cwd.length + 1).replace(/\\/g, "/");
	return abs.replace(/\\/g, "/");
}
