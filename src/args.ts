/**
 * Parameter values as clients actually send them.
 *
 * A tool's JSON schema is advisory for some clients: a boolean can arrive as
 * the string `"false"`, as `"0"`, or as `1` / `0`. Reading anything but `false`
 * as truthy is how `undo: "false"` reverts an edit nobody asked to revert — a
 * flag has to mean what it says. Only spellings with a single meaning are
 * converted (`true`/`false`/`1`/`0`, each also as a string); anything else is
 * handed back untouched for the tool's own checks to name.
 */
export function asFlag(value: unknown): unknown {
	if (typeof value === "string") {
		const text = value.trim().toLowerCase();
		if (text === "true" || text === "1") return true;
		if (text === "false" || text === "0") return false;
		return value;
	}
	if (value === true || value === 1) return true;
	if (value === false || value === 0) return false;
	return value;
}
