/**
 * Every token the model pays on every turn lives in this file, on purpose.
 *
 * Rules:
 *   - description answers "what is this, how do I fill it"
 *   - guidelines only carry discipline the tool cannot enforce afterwards
 *   - motivation, history, error-code tables and configuration belong in README/help
 */

import { Type } from "typebox";

const ANCHOR_HINT = "the 3 characters before \u2502";

export const READ_DESCRIPTION = [
	"Read a text file as `HASH\u2502content` rows.",
	`Keep a row's HASH for \`edit\`; it is ${ANCHOR_HINT}.`,
	"`offset` accepts a line number or a HASH.",
	"Images return as attachments; binary, UTF-16 and directories are refused.",
].join(" ");

export const READ_SNIPPET = "Read a file as HASH\u2502content rows that edit can anchor on";

export const READ_GUIDELINES: string[] = [];

export const EDIT_DESCRIPTION = [
	"Edit a file using anchors served by `read`.",
	"Each edit replaces lines `from`..`to` (inclusive, `to` defaults to `from`) with `text`;",
	"an empty `text` deletes them, and `at` inserts before or after instead.",
	"Every edit is checked against the file as you read it: all apply, or nothing is written.",
	"Success returns a diff whose rows carry fresh anchors, so no re-read is needed.",
].join(" ");

export const EDIT_EXAMPLE = '{"path":"src/a.ts","edits":[{"from":"kQ9m","to":"kQ9m","text":"  return 1;"}]}';

export const EDIT_SNIPPET = "Edit a file by anchor, without reproducing the old text";

export const EDIT_GUIDELINES: string[] = [
	"edit: copy anchors only from `read` rows of the same file; a refused anchor comes back with the current line and a fresh anchor to retry with.",
	"edit: an edit that changes nothing is a no-op, not something to send again.",
];

export const readSchema = Type.Object({
	path: Type.String({ description: "File path" }),
	offset: Type.Optional(
		Type.Union([Type.Number(), Type.String()], { description: "1-based line number or an anchor" }),
	),
	limit: Type.Optional(Type.Number({ description: "Max lines to return" })),
	help: Type.Optional(Type.Boolean({ description: "Return the full manual" })),
});

const editItemSchema = Type.Object({
	from: Type.String({ description: "First anchor of the range" }),
	to: Type.Optional(Type.String({ description: "Last anchor, inclusive (default: from)" })),
	text: Type.Optional(Type.String({ description: "Replacement lines joined by \\n; empty deletes" })),
	at: Type.Optional(
		Type.Union([Type.Literal("before"), Type.Literal("after")], {
			description: "Insert next to the range instead of replacing it",
		}),
	),
});

export const editSchema = Type.Object({
	path: Type.String({ description: "File path" }),
	edits: Type.Optional(Type.Array(editItemSchema, { description: "Edits, all against the state you read" })),
	undo: Type.Optional(Type.Boolean({ description: "Revert the last edit of this file" })),
});
