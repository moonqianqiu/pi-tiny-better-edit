/**
 * Anchor protocol.
 *
 * An anchor is 3 lowercase base32 characters derived from a line's content and
 * its occurrence index among identical lines. That makes duplicates addressable
 * without a persisted allocation table, keeps anchors stable when unrelated
 * lines move, and makes a typo land on "no such anchor" instead of a neighbour.
 *
 * Why this alphabet: measured with a real tokenizer (o200k), a 3-character
 * base32 anchor costs 1.15 tokens and usually merges into one, while base62
 * costs 2.21 - mixed case defeats the merges. The alphabet also drops the
 * glyphs models misread: i, l, o, u.
 */

import type { Line } from "./bytes.ts";
import { ToolError } from "./errors.ts";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
export const ANCHOR_SPACE = ALPHABET.length ** 3; // 32,768
export const ANCHOR_LENGTH = 3;
const ANCHOR_PATTERN = new RegExp(`^[${ALPHABET}]{${ANCHOR_LENGTH}}$`);
export const SEP = "\u2502"; // │

export interface AnchorRow {
	/** 0-based line index in the served snapshot. */
	index: number;
	text: string;
	/** occurrence index among identical lines */
	k: number;
	/** How many identical lines the snapshot that served this row held. */
	dupes: number;
	tag: string;
	/**
	 * The lines on either side when this row was built, or null at a file edge.
	 * They cost the model nothing — they never reach a prompt — and they are how
	 * a candidate is told apart from a different line that happens to hold the
	 * same text.
	 */
	before: string | null;
	after: string | null;
}

/** FNV-1a, then a final avalanche so short inputs spread well. */
function hash32(input: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	hash ^= hash >>> 16;
	hash = Math.imul(hash, 0x85ebca6b);
	hash ^= hash >>> 13;
	hash = Math.imul(hash, 0xc2b2ae35);
	hash ^= hash >>> 16;
	return hash >>> 0;
}

export function encodeAnchor(value: number): string {
	let rest = value % ANCHOR_SPACE;
	const out: string[] = [];
	for (let i = 0; i < ANCHOR_LENGTH; i++) {
		out.push(ALPHABET[rest % ALPHABET.length]);
		rest = Math.floor(rest / ALPHABET.length);
	}
	return out.join("");
}

export function isAnchor(value: unknown): value is string {
	return typeof value === "string" && ANCHOR_PATTERN.test(value);
}

/** Anchors are lowercase on the way out; a shouted one still resolves. */
export function normalizeAnchor(value: string): string {
	return value.trim().toLowerCase();
}

/** A pasted row is `HASH│content`; a diff's `+ ` marker is not part of the hash. */
export function normalizeRowAnchor(value: string): string {
	return normalizeAnchor(value.split(SEP)[0].replace(/^\+\s+/, ""));
}

/**
 * What a tag names: which file served it, the content, and which copy of that
 * content (`k`). `scope` keeps two files from issuing the same tag for the same
 * text, which is what makes `E_FOREIGN` ("this anchor belongs to another file")
 * reliable instead of true only when the other file never had the text.
 *
 * An empty scope is the caller building rows outside a session (the tests); it
 * keeps the original content-only identity byte for byte, so a pinned tag in a
 * unit test still names the same line.
 */
function identityOf(scope: string, k: number, text: string): string {
	return scope ? `${scope}\u0000${k}\u0000${text}` : `${k}\u0000${text}`;
}

/**
 * A reserved tag whose line could not be followed. It keeps the tag out of the
 * free pool, but no identity can ever claim it again: that is what makes a tag
 * for a line that moved out of a duplicate group fail closed instead of being
 * reissued to a different physical line with the same content.
 */
function deadOwner(tag: string): string {
	return `\u0000dead\u0000${tag}`;
}

function neighboursAt(lines: Line[], index: number): { before: string | null; after: string | null } {
	return {
		before: index === 0 ? null : lines[index - 1].text,
		after: index === lines.length - 1 ? null : lines[index + 1].text,
	};
}

function neighbourKey(before: string | null, after: string | null): string {
	return JSON.stringify([before, after]);
}

export function neighbourKeyAt(lines: Line[], index: number): string {
	const { before, after } = neighboursAt(lines, index);
	return neighbourKey(before, after);
}

/** The tag this identity already owns, or the first free one it salts into. */
function claimTag(identity: string, taken: Map<string, string>): string {
	for (let salt = 0; ; salt++) {
		const candidate = encodeAnchor(hash32(`${identity}\u0000${salt}`));
		const owner = taken.get(candidate);
		if (owner === identity) return candidate;
		if (owner === undefined) {
			taken.set(candidate, identity);
			return candidate;
		}
		// The space is finite, so a full one can never be searched successfully —
		// and this loop is synchronous, so abort never gets a turn either.
		if (taken.size === ANCHOR_SPACE) {
			throw new ToolError(
				"E_TOO_LARGE",
				`all ${ANCHOR_SPACE} anchors are taken, so this file cannot be re-anchored.`,
				{ next: "At the full 32,768-tag space only a unique-line deletion can be re-anchored; additions, replacements and duplicate-group changes need a free tag. Use another tool." },
			);
		}
	}
}

/**
 * Build anchors for a whole file. Deterministic for the same line array and the
 * same previous state, so a snapshot can be rebuilt and compared without storing
 * tags; a different previous generation can pin a different set of old tags.
 *
 * Collisions (same tag for different content) are resolved by salting, which
 * only shifts the later of the two colliding lines.
 *
 * Salting needs a free tag, so the space is also the line limit: past it the
 * search could never succeed, and an unbounded loop there would hang the agent
 * with no error and no way for the abort signal to fire.
 *
 * `previous` keeps a tag naming the same physical line it named for the model.
 * The identity of a duplicate is not `(k, content)`: `k` shifts when a copy is
 * inserted or removed, and a surviving copy can inherit the old `k`. A tag is
 * pinned only when the old row and the new row agree on content *and* on the
 * neighbours that were recorded when the tag was served; otherwise it is
 * reserved as dead. A new line may get a fresh tag, never a dead one.
 *
 * `reserved` contains tags that were already declared dead. They stay reserved
 * so a salted newcomer cannot take them, and they can never be pinned again.
 *
 * The pin is a lookup by physical index, not a search and not a `(k, content)`
 * table: at the full space every tag is taken, so re-deriving a salted tag by
 * probing would hit the "space is full" guard before finding the tag this line
 * already owns; and `k` can shift even when the physical match succeeded (a
 * group reordered, a copy inserted above), so looking the pin up by the new
 * `(k, content)` would hand the tag to a different physical line.
 *
 * `scope` is the file this build belongs to (the snapshot key). It only feeds
 * the identity hash: tags stay 3 characters, but a tag issued for one file can
 * no longer name a line in another. Every caller that serves rows in a session
 * must pass the same scope for the same file, or the model would be handed a tag
 * the snapshot never authorized.
 */
export function buildAnchorRows(
	lines: Line[],
	previous: readonly AnchorRow[] = [],
	reserved: Iterable<string> = [],
	scope = "",
): AnchorRow[] {
	if (lines.length > ANCHOR_SPACE) {
		throw new ToolError(
			"E_TOO_LARGE",
			`the file has ${lines.length} lines, but a 3-character anchor only addresses ${ANCHOR_SPACE}.`,
			{ next: "Anchors are unavailable for a file this size; use another tool for it." },
		);
	}
	const counts = new Map<string, number>();
	for (const line of lines) counts.set(line.text, (counts.get(line.text) ?? 0) + 1);

	const currentByText = new Map<string, number[]>();
	for (let i = 0; i < lines.length; i++) {
		const list = currentByText.get(lines[i].text);
		if (list) list.push(i);
		else currentByText.set(lines[i].text, [i]);
	}

	// One row per tag. `previous` can contain the same tag twice because
	// SnapshotStore passes both its rows and its authorized tags; the first row
	// is the one the model was served.
	const previousByTag = new Map<string, AnchorRow>();
	for (const row of previous) {
		if (!previousByTag.has(row.tag)) previousByTag.set(row.tag, row);
	}
	const previousByText = new Map<string, AnchorRow[]>();
	for (const row of previousByTag.values()) {
		const list = previousByText.get(row.text);
		if (list) list.push(row);
		else previousByText.set(row.text, [row]);
	}
	// Tag order is not line order: a snapshot that only kept tags across a plain
	// read hands them over in the order they were served. Duplicate rows are
	// matched against the current group in ascending index order, so the old
	// group has to be in that same order or two copies trade tags.
	for (const list of previousByText.values()) {
		list.sort((a, b) => {
			if (a.index !== b.index) return a.index - b.index;
			if (a.tag === b.tag) return 0;
			return a.tag < b.tag ? -1 : 1;
		});
	}
	const deadReserved = new Set(reserved);
	const taken = new Map<string, string>();
	for (const tag of previousByTag.keys()) taken.set(tag, deadOwner(tag));
	for (const tag of deadReserved) taken.set(tag, deadOwner(tag));

	// Tags that still name the same physical line, keyed by the index they were
	// matched to. An old tag is never allowed to fall back to its old `k`: a
	// deleted copy and an inserted copy can leave the same `k` in the new file
	// while the physical line the model saw is gone — and a successful match can
	// itself land on a new `k` when the group's order changed. Pinned tags stay
	// reserved as dead in `taken`, so `claimTag` cannot hand one to an unpinned
	// line whose new `(k, content)` happens to equal the old row's.
	const pinnedIdentities = new Set<string>();
	const pinnedAt = new Map<number, string>();
	const tryPin = (row: AnchorRow, index: number): boolean => {
		if (pinnedAt.has(index) || deadReserved.has(row.tag)) return false;
		const identity = identityOf(scope, row.k, row.text);
		if (pinnedIdentities.has(identity)) return false;
		pinnedIdentities.add(identity);
		pinnedAt.set(index, row.tag);
		return true;
	};
	const currentByNeighbour = (current: number[]): Map<string, number[]> => {
		const buckets = new Map<string, number[]>();
		for (const index of current) {
			const key = neighbourKeyAt(lines, index);
			const bucket = buckets.get(key);
			if (bucket) bucket.push(index);
			else buckets.set(key, [index]);
		}
		return buckets;
	};

	for (const [text, oldRows] of previousByText) {
		const current = currentByText.get(text) ?? [];
		// A plain read past the anchor space keeps the old tags but not the old
		// rows. An incomplete duplicate group cannot prove which physical line a
		// tag names, so it must not fall through the unique-line shortcut below.
		// `dupes` is the group size recorded when the row was served; comparing it
		// with the number of old rows catches that loss of context.
		const recordedDupes = oldRows[0]?.dupes ?? oldRows.length;
		if (oldRows.some((row) => (row.dupes ?? recordedDupes) !== oldRows.length)) continue;
		// A group with even one dead tag has already lost a physical-identity
		// argument; do not let its surviving tags pin while the dead one is
		// skipped. Re-read the window instead.
		if (oldRows.some((row) => deadReserved.has(row.tag))) continue;
		const buckets = currentByNeighbour(current);
		if (oldRows.length === 1) {
			const row = oldRows[0];
			if (current.length === 1) {
				// A unique line can be followed by its content alone; this is the
				// silent rebase the tool promises when unrelated lines move.
				tryPin(row, current[0]);
			} else {
				// Once the same text appears more than once, a new copy at the old
				// slot can wear the old neighbours. Keep the tag only if the line
				// is still the only candidate at its old slot.
				const bucket = buckets.get(neighbourKey(row.before, row.after)) ?? [];
				if (bucket.length === 1 && bucket[0] === row.index) tryPin(row, bucket[0]);
			}
			continue;
		}

		if (current.length === oldRows.length) {
			// The group kept its size. Every old row is matched through the
			// neighbour signature it had when served. Buckets are disjoint, so
			// consuming each bucket in order is a perfect matching when enough
			// candidates exist; a short bucket means a copy was replaced and no
			// old tag can be trusted, including the ones that still fit.
			const oldByNeighbour = new Map<string, AnchorRow[]>();
			for (const row of oldRows) {
				const key = neighbourKey(row.before, row.after);
				const bucket = oldByNeighbour.get(key);
				if (bucket) bucket.push(row);
				else oldByNeighbour.set(key, [row]);
			}
			const staged: { row: AnchorRow; index: number }[] = [];
			let matched = true;
			for (const [key, rows] of oldByNeighbour) {
				const bucket = buckets.get(key) ?? [];
				if (bucket.length < rows.length) {
					matched = false;
					break;
				}
				for (let i = 0; i < rows.length; i++) staged.push({ row: rows[i], index: bucket[i] });
			}
			if (matched) {
				for (const pair of staged) tryPin(pair.row, pair.index);
			}
			continue;
		}

		// The group changed size. No old tag can be proven to name the same
		// physical line: an insertion at the boundary can give the newcomer the
		// old row's neighbours, and a neighbour fingerprint cannot tell the two
		// apart. Retire the whole group; the model re-reads that window instead
		// of editing a guess. Every old tag is already reserved as dead above.
	}

	const seen = new Map<string, number>();
	const rows: AnchorRow[] = new Array(lines.length);
	for (let i = 0; i < lines.length; i++) {
		const text = lines[i].text;
		const k = seen.get(text) ?? 0;
		seen.set(text, k + 1);
		const identity = identityOf(scope, k, text);
		const { before, after } = neighboursAt(lines, i);
		rows[i] = {
			index: i,
			text,
			k,
			dupes: counts.get(text) ?? 1,
			tag: pinnedAt.get(i) ?? claimTag(identity, taken),
			before,
			after,
		};
	}
	return rows;
}

/**
 * Whether the line at `index` still sits where its row saw it: same text was
 * already checked by the caller, the neighbours are the tie-breaker.
 */
export function hasSameNeighbours(row: AnchorRow, lines: Line[], index: number): boolean {
	const { before, after } = neighboursAt(lines, index);
	return before === row.before && after === row.after;
}

/** A line that still carries a `tag│` prefix, i.e. a row copied instead of its content. */
export const COPIED_ROW_PATTERN = new RegExp(`^[${ALPHABET}]{${ANCHOR_LENGTH}}\u2502`, "i");

/** A served row, as the model sees it. */
export function renderRow(row: AnchorRow, text: string): string {
	return `${row.tag}${SEP}${text}`;
}

/** The longest line worth printing. Beyond this the line is replaced, not clipped. */
const MAX_LINE_BYTES = 50 * 1024;

/**
 * The one placeholder for a line too long to show. `read`, the diff and a
 * rejection all print this: a line hidden on the way in must stay hidden on the
 * way out, or a 60KB line costs 60KB the moment an edit touches it.
 */
export function clipLine(text: string): string {
	const size = Buffer.byteLength(text, "utf-8");
	return size > MAX_LINE_BYTES ? `[line is ${Math.round(size / 1024)}KB, too long to show]` : text;
}
