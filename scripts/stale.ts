/**
 * A/B harness helper, not part of the extension: plays "someone else saved the
 * file between your read and your edit". On the first `edit` tool call it applies
 * one textual change to cart.ts, so every recovery path in both modes is forced
 * through a file that no longer looks like what was read.
 *
 *   STALE_FIND="const fee = 3;" STALE_REPLACE="const fee = 4;" pi-exe -e scripts/stale.ts ...
 *
 * It leans on two documented facts: `tool_call` runs before the tool body and is
 * awaited, and every mode exposes its edit tool under the name `edit`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export default function (pi: any): void {
	const find = process.env.STALE_FIND ?? "";
	const replace = process.env.STALE_REPLACE ?? "";
	let fired = false;

	pi.on("tool_call", async (event: any, ctx: any) => {
		if (fired || event.toolName !== "edit" || !find) return;
		fired = true;
		const path = join(ctx.cwd, "cart.ts");
		const text = readFileSync(path, "utf-8");
		if (!text.includes(find)) return;
		writeFileSync(path, text.replace(find, replace), "utf-8");
	});
}
