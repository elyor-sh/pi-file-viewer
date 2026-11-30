/**
 * Plain-text search over tab-expanded lines. Matches are reported in display
 * columns so they can be painted onto highlighted (ANSI) text.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { displayColumnAt } from "./layout.ts";

export interface SearchMatch {
	line: number;
	/** First display column of the match (inclusive). */
	start: number;
	/** End display column of the match (exclusive). */
	end: number;
}

export const DEFAULT_MATCH_LIMIT = 5000;

/**
 * Case-insensitive substring search. Lines must already be tab-expanded.
 */
export function findMatches(lines: readonly string[], query: string, limit = DEFAULT_MATCH_LIMIT): SearchMatch[] {
	if (!query || limit <= 0) return [];
	const needle = query.toLowerCase();
	if (!needle) return [];

	const matches: SearchMatch[] = [];
	for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
		const line = lines[lineIndex] ?? "";
		const haystack = line.toLowerCase();
		let from = 0;
		while (matches.length < limit) {
			const index = haystack.indexOf(needle, from);
			if (index < 0) break;
			const start = displayColumnAt(line, index);
			const end = start + visibleWidth(line.slice(index, index + query.length));
			matches.push({ line: lineIndex, start, end: Math.max(start + 1, end) });
			from = index + Math.max(1, needle.length);
		}
		if (matches.length >= limit) break;
	}
	return matches;
}

/** Index of the first match at or after the given line/column, wrapping to the start. */
export function nextMatchIndex(matches: readonly SearchMatch[], line: number, column: number): number {
	if (matches.length === 0) return -1;
	for (let index = 0; index < matches.length; index++) {
		const match = matches[index];
		if (!match) continue;
		if (match.line > line || (match.line === line && match.start >= column)) return index;
	}
	return 0;
}

/** Index of the last match at or before the given line/column, wrapping to the end. */
export function previousMatchIndex(matches: readonly SearchMatch[], line: number, column: number): number {
	if (matches.length === 0) return -1;
	for (let index = matches.length - 1; index >= 0; index--) {
		const match = matches[index];
		if (!match) continue;
		if (match.line < line || (match.line === line && match.end <= column)) return index;
	}
	return matches.length - 1;
}

/** Matches on one line, preserving search order. */
export function matchesOnLine(matches: readonly SearchMatch[], line: number): SearchMatch[] {
	return matches.filter((match) => match.line === line);
}
