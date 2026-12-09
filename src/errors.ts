/**
 * Every model-facing failure string is built here.
 * Rule: first line says what failed, second line says what to do. Rows (if any) follow.
 */

export type ErrorCode =
	| "E_STALE"
	| "E_UNKNOWN"
	| "E_FOREIGN"
	| "E_AMBIG"
	| "E_OVERLAP"
	| "E_BAD_SHAPE"
	| "E_ENCODING"
	| "E_LOOP"
	| "E_NOT_FOUND"
	| "E_NOOP"
	| "E_TOO_LARGE"
	| "E_IO";

export interface ToolErrorInit {
	/** Extra lines shown after the first two (rows, candidates). */
	detail?: string[];
	/** Overrides the default "what to do" line. */
	next?: string;
}

const DEFAULT_NEXT: Record<ErrorCode, string> = {
	E_STALE: "Retry with the fresh anchor printed below; no re-read is needed.",
	E_UNKNOWN: "Read the file first; anchors only exist for rows you were served.",
	E_FOREIGN: "Use anchors from this file's own read output.",
	E_AMBIG: "Retry with one of the candidates listed above.",
	E_OVERLAP: "Merge overlapping edits into one, or target disjoint lines.",
	E_BAD_SHAPE: "Fix the arguments and retry.",
	E_ENCODING: "Edit the file with another tool; its bytes were not touched.",
	E_LOOP: "Read the file before retrying; the same call will not apply.",
	E_NOT_FOUND: "Check the path and retry.",
	E_NOOP: "The file already contains this content.",
	E_TOO_LARGE: "Use a narrower read, or another tool for this file.",
	E_IO: "Inspect the file, then retry.",
};

export class ToolError extends Error {
	readonly code: ErrorCode;
	readonly detail: string[];
	readonly next: string;

	constructor(code: ErrorCode, message: string, init: ToolErrorInit = {}) {
		// The message the host prints is the message the model reads, so the code
		// and the next step are part of it.
		const next = init.next ?? DEFAULT_NEXT[code];
		const detail = init.detail ?? [];
		super([`${code}: ${message}`, next, ...detail].join("\n"));
		this.name = "ToolError";
		this.code = code;
		this.detail = detail;
		this.next = next;
	}

	/** Two-line rendering plus detail rows. */
	render(): string {
		return this.message;
	}
}

export function isToolError(error: unknown): error is ToolError {
	return error instanceof ToolError;
}

/** Anything unexpected still has to reach the model as a readable line. */
export function renderUnknown(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return `E_IO: ${message}\nFix the cause and retry.`;
}
