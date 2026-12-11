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

/** What a tag names: the content, and which copy of it (`k`). */
function identityOf(k: number, text: string): string {
	return `${k}\u0000${text}`;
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
				{ next: "At the full 32,768-tag space only deletions can be applied; use another tool for additions or replacements." },
			);
		}
	}
}

/**
 * Build anchors for a whole file. Deterministic for the same line array, so a
 * snapshot can be rebuilt and compared without storing tags.
 *
 * Collisions (same tag for different content) are resolved by salting, which
 * only shifts the later of the two colliding lines.
 *
 * Salting needs a free tag, so the space is also the line limit: past it the
 * search could never succeed, and an unbounded loop there would hang the agent
 * with no error and no way for the abort signal to fire.
 *
 * `previous` keeps a tag naming the same line it named for the model: an
 * inserted duplicate shifts `k` of every copy behind it, so a rebuild would
 * otherwise hand the old tag to different content and edit a line the model
 * never saw. Pinning the old identity makes such a tag salt to a fresh one
 * instead; unchanged lines match their identity and keep their tag.
 *
 * The pin is a lookup, not a search: at the full space every tag is taken, so
 * re-deriving a salted tag by probing would hit the "space is full" guard
 * before finding the tag this line already owns.
 */
export function buildAnchorRows(lines: Line[], previous: readonly AnchorRow[] = []): AnchorRow[] {
	if (lines.length > ANCHOR_SPACE) {
		throw new ToolError(
			"E_TOO_LARGE",
			`the file has ${lines.length} lines, but a 3-character anchor only addresses ${ANCHOR_SPACE}.`,
			{ next: "Anchors are unavailable for a file this size; use another tool for it." },
		);
	}
	const seen = new Map<string, number>();
	const taken = new Map<string, string>();
	const pinned = new Map<string, string>();
	for (const row of previous) {
		const identity = identityOf(row.k, row.text);
		taken.set(row.tag, identity);
		pinned.set(identity, row.tag);
	}
	const rows: AnchorRow[] = new Array(lines.length);
	for (let i = 0; i < lines.length; i++) {
		const text = lines[i].text;
		const k = seen.get(text) ?? 0;
		seen.set(text, k + 1);
		const identity = identityOf(k, text);
		rows[i] = {
			index: i,
			text,
			k,
			tag: pinned.get(identity) ?? claimTag(identity, taken),
			before: i === 0 ? null : lines[i - 1].text,
			after: i === lines.length - 1 ? null : lines[i + 1].text,
		};
	}
	return rows;
}

/**
 * Whether the line at `index` still sits where its row saw it: same text was
 * already checked by the caller, the neighbours are the tie-breaker.
 */
export function hasSameNeighbours(row: AnchorRow, lines: Line[], index: number): boolean {
	const before = index === 0 ? null : lines[index - 1].text;
	const after = index === lines.length - 1 ? null : lines[index + 1].text;
	return before === row.before && after === row.after;
}

/** A line that still carries a `tag│` prefix, i.e. a row copied instead of its content. */
export const COPIED_ROW_PATTERN = new RegExp(`^[${ALPHABET}]{${ANCHOR_LENGTH}}\u2502`);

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
