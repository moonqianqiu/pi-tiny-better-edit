/**
 * Where to find the pi CLI, for both scripts that have to launch it.
 *
 * The dev dependency ships a CLI with a shebang, which Windows cannot execute
 * on its own; running it through the current node sidesteps that. It is also
 * why neither script needs a local `pi/` checkout — the dev dependency is the
 * same pi, and a hard-coded path to a checkout that no longer exists made
 * `npm run ab` fail before it took a single measurement.
 *
 * `import` resolution, not `createRequire`: the export map has no `require`
 * condition, so a require-based resolve is refused with
 * ERR_PACKAGE_PATH_NOT_EXPORTED.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** `{ command, prefix }`, ready for `spawn(command, [...prefix, ...args])`. */
export function piCommand() {
	if (process.env.PI_BIN) return { command: process.env.PI_BIN, prefix: [] };
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	let dir = dirname(entry);
	while (!existsSync(join(dir, "package.json"))) {
		const parent = dirname(dir);
		if (parent === dir) throw new Error("pi-coding-agent: no package.json found");
		dir = parent;
	}
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
	const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
	if (!bin) throw new Error("pi-coding-agent: no `pi` bin in its manifest");
	return { command: process.execPath, prefix: [join(dir, bin)] };
}
