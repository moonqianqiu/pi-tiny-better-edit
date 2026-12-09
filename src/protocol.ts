/**
 * Anchor protocol.
 *
 * An anchor is 3 base62 characters derived from a line's content and its
 * occurrence index among identical lines. That makes duplicates addressable
 * without a persisted allocation table, keeps anchors stable when unrelated
 * lines move, and makes a typo land on "no such anchor" instead of a neighbour.
 */

import type { Line } from "./bytes.ts";

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const ANCHOR_SPACE = ALPHABET.length ** 3; // 238,328
export const ANCHOR_LENGTH = 3;
export const SEP = "\u2502"; // │

export interface AnchorRow {
	/** 0-based line index in the served snapshot. */
	index: number;
	text: string;
	/** occurrence index among identical lines */
	k: number;
	groupCount: number;
	tag: string;
}

/** FNV-1a, then a final avalanche so short inputs spread well. */
export function hash32(input: string): number {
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
	return typeof value === "string" && new RegExp(`^[0-9A-Za-z]{${ANCHOR_LENGTH}}$`).test(value);
}

/**
 * Build anchors for a whole file. Deterministic for the same line array, so a
 * snapshot can be rebuilt and compared without storing tags.
 *
 * Collisions (same tag for different content) are resolved by salting, which
 * only shifts the later of the two colliding lines.
 */
export function buildAnchorRows(lines: Line[]): AnchorRow[] {
	const counts = new Map<string, number>();
	for (const line of lines) counts.set(line.text, (counts.get(line.text) ?? 0) + 1);

	const seen = new Map<string, number>();
	const taken = new Map<string, string>();
	const rows: AnchorRow[] = new Array(lines.length);
	for (let i = 0; i < lines.length; i++) {
		const text = lines[i].text;
		const k = seen.get(text) ?? 0;
		seen.set(text, k + 1);
		const identity = `${k}\u0000${text}`;
		let salt = 0;
		let tag = "";
		for (;;) {
			tag = encodeAnchor(hash32(`${identity}\u0000${salt}`));
			const owner = taken.get(tag);
			if (owner === undefined) {
				taken.set(tag, identity);
				break;
			}
			if (owner === identity) break;
			salt++;
		}
		rows[i] = { index: i, text, k, groupCount: counts.get(text)!, tag };
	}
	return rows;
}

export function byTag(rows: AnchorRow[]): Map<string, AnchorRow> {
	const map = new Map<string, AnchorRow>();
	for (const row of rows) map.set(row.tag, row);
	return map;
}

/** A served row, as the model sees it. */
export function renderRow(row: AnchorRow, text: string): string {
	return `${row.tag}${SEP}${text}`;
}
