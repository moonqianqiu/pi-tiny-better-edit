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
	"`offset`: number = line (prefer it; quoted numbers also work); other string = HASH.",
	"Images return as attachments; binary, UTF-16/32 and directories are refused.",
].join(" ");

export const READ_SNIPPET = "Read a file as HASH\u2502content rows that edit can anchor on";

/**
 * The flag lives in the schema; this line is what makes a model take it. Measured
 * with `npm run probe:flags` on two models: schema description alone, 0 of 10
 * read-only prompts used it; with this line, 12 of 22 did, and 1 of 10 edit prompts
 * read plain first — repaired by `E_UNKNOWN`'s next at the cost of one read.
 * The two-sentence guideline is 30 resident tokens; the anchors half is ~15.
 * Without it the escape hatch is dead weight (docs/risks.md).
 */
export const READ_GUIDELINES: string[] = [
	"read: use read instead of cat or sed to inspect a file you may edit; pass anchors: false when you will not edit what you read.",
];

export const EDIT_DESCRIPTION = [
	"Replace lines `from`..`to` with `text` (inclusive; `to` defaults to `from`; empty or omitted `text` deletes).",
	"`at` inserts beside the range instead.",
	"Anchors come from `read`.",
	"All edits are checked against the file as you read it: all apply, or none written.",
	"The reply is a diff whose rows carry fresh anchors, so no re-read is needed.",
	"`undo: true` reverts the last edit of this file.",
].join(" ");

export const EDIT_EXAMPLE = '{"path":"a.ts","edits":[{"from":"k9b","text":"  return 1;"}]}';

export const EDIT_SNIPPET = "Edit a file by anchor, without reproducing the old text";

export const EDIT_GUIDELINES: string[] = [
	"edit: use anchors only from this file's own `read` rows.",
	"edit: batch changes to one file in a single call.",
	"edit: keep replaced lines' indentation.",
	"edit: content that is already there is a no-op, not something to resend.",
];

export const readSchema = Type.Object({
	path: Type.String({ description: "File path" }),
	offset: Type.Optional(
		Type.Union([Type.Number(), Type.String()], {
			description: "1-based line (prefer a number; a quoted number works) or 3-char anchor (string)",
		}),
	),
	limit: Type.Optional(Type.Number({ description: "Max lines to return" })),
	anchors: Type.Optional(
		Type.Boolean({ description: "Plain lines without anchors; not editable" }),
	),
	help: Type.Optional(Type.Boolean({ description: "Return the full manual" })),
});

const editItemSchema = Type.Object({
	from: Type.String({ description: "First anchor of the range" }),
	to: Type.Optional(Type.String({ description: "Last anchor, inclusive (default: from)" })),
	text: Type.Optional(
		Type.String({ description: "Replacement content only, no HASH\u2502 prefix, lines joined by \\n; empty deletes" }),
	),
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
	help: Type.Optional(Type.Boolean({ description: "Full manual" })),
});
