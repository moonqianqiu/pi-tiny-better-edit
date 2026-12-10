/**
 * pi-tiny-better-edit
 *
 * Replaces pi's `read` and `edit` with an anchor protocol: the model addresses
 * lines by a 3-character hash instead of reproducing them, and every rejection
 * carries the rows needed to retry.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type UndoRecord, createEditTool } from "./src/edit.ts";
import { createReadTool } from "./src/read.ts";
import { SnapshotStore } from "./src/snapshot.ts";

export default function (pi: ExtensionAPI): void {
	const snapshots = new SnapshotStore();
	const undoRecords = new Map<string, UndoRecord>();

	pi.registerTool(createReadTool(snapshots) as never);
	pi.registerTool(createEditTool(snapshots, undoRecords) as never);
}
