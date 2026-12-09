/**
 * pi-tiny-better-edit
 *
 * Replaces pi's `read` and `edit` with an anchor protocol: the model addresses
 * lines by a 3-character hash instead of reproducing them, and every rejection
 * carries the rows needed to retry.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createEditTool } from "./src/edit.ts";
import type { SnapshotStore } from "./src/snapshot.ts";
import { SnapshotStore as Store } from "./src/snapshot.ts";
import { createReadTool } from "./src/read.ts";

export default function (pi: ExtensionAPI): void {
	const snapshots: SnapshotStore = new Store();
	const undoRecords = new Map<string, { before: string; afterDigest: string }>();

	pi.registerTool(createReadTool(snapshots) as never);
	pi.registerTool(createEditTool(snapshots, undoRecords) as never);
}
