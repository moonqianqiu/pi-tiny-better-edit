/**
 * Path handling. The built-in tools normalise a leading "@", "~" and the
 * Unicode spaces models sometimes emit; a tool that skips this looks broken to
 * the model, so it is replicated here instead of imported from a private module.
 */

import { homedir } from "node:os";
import { isAbsolute, normalize, resolve } from "node:path";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export function normalizeInputPath(input: string): string {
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

/** Compact display path: relative to cwd when possible. */
export function displayPath(abs: string, cwd: string): string {
	if (abs === cwd) return ".";
	if (abs.startsWith(cwd + "\\") || abs.startsWith(cwd + "/")) return abs.slice(cwd.length + 1).replace(/\\/g, "/");
	return abs.replace(/\\/g, "/");
}
