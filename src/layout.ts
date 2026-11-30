/**
 * Width-aware layout primitives for the file viewer.
 *
 * Everything here works with *display columns* (terminal cells), because the
 * viewer slices already-highlighted ANSI text with sliceByColumn(). Source tabs
 * are expanded once, so plain text and highlighted text always share columns.
 */
import { visibleWidth } from "@earendil-works/pi-tui";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Split into user-perceived characters (emoji, combining marks, ...). */
export function graphemes(text: string): string[] {
	const out: string[] = [];
	for (const part of graphemeSegmenter.segment(text)) {
		out.push(part.segment);
	}
	return out;
}

/** Expand tabs to spaces using tab stops measured in terminal columns. */
export function expandTabs(line: string, tabWidth = 4): string {
	if (!line.includes("\t")) return line;
	let out = "";
	let column = 0;
	for (const grapheme of graphemes(line)) {
		if (grapheme === "\t") {
			const pad = tabWidth - (column % tabWidth);
			out += " ".repeat(pad);
			column += pad;
			continue;
		}
		out += grapheme;
		column += visibleWidth(grapheme);
	}
	return out;
}

/** Display column at a UTF-16 offset inside an (already tab-expanded) line. */
export function displayColumnAt(line: string, charIndex: number): number {
	if (charIndex <= 0) return 0;
	let consumed = 0;
	let column = 0;
	for (const grapheme of graphemes(line)) {
		if (consumed >= charIndex) break;
		consumed += grapheme.length;
		column += visibleWidth(grapheme);
	}
	return column;
}

/**
 * Slice a raw (tab-preserving) line by display columns. Used for copying a
 * selection so yanked code keeps its original indentation characters.
 */
export function sliceRawByColumns(line: string, startColumn: number, endColumn: number): string {
	if (endColumn <= startColumn) return "";
	let out = "";
	let column = 0;
	for (const grapheme of graphemes(line)) {
		let width: number;
		if (grapheme === "\t") {
			width = 4 - (column % 4);
		} else {
			width = visibleWidth(grapheme);
		}
		const next = column + width;
		if (grapheme === "\t" && next > startColumn && column < endColumn) {
			// Copying a tab preserves the raw character; otherwise expand it.
			out += column >= startColumn && next <= endColumn ? "\t" : " ".repeat(Math.max(0, Math.min(next, endColumn) - Math.max(column, startColumn)));
		} else if (column >= startColumn && next <= endColumn) {
			out += grapheme;
		} else if (next > startColumn && column < endColumn && grapheme !== "\t") {
			// A wide grapheme straddles the boundary: keep it on the side with more overlap.
			if (column >= startColumn || next <= endColumn) out += grapheme;
		}
		column = next;
		if (column >= endColumn) break;
	}
	return out;
}

export interface Segment {
	/** First display column of the row inside the tab-expanded source line. */
	start: number;
	/** Exclusive end display column. */
	end: number;
}

export interface Layout {
	/** Tab-expanded source lines. */
	readonly lines: readonly string[];
	/** One entry per source line with the row segments that line occupies. */
	readonly segments: readonly Segment[][];
	/** prefix[i] = number of visual rows before source line i; length = lines.length + 1. */
	readonly prefix: readonly number[];
	readonly totalRows: number;
	/** Content width used for wrapping. */
	readonly width: number;
	readonly wrap: boolean;
	readonly maxWidth: number;
}

/**
 * Word-wrap one line into display-column segments. Long words are broken
 * without a hyphen; trailing spaces are excluded from the finished row.
 */
export function wrapLine(line: string, width: number): Segment[] {
	const limit = Math.max(1, width);
	const segments: Segment[] = [];
	let segmentStart = 0;
	let column = 0;
	let spaceStart = -1;
	let afterSpace = -1;

	for (const grapheme of graphemes(line)) {
		const graphemeWidth = visibleWidth(grapheme);
		const isSpace = grapheme === " " || grapheme === "\t";

		if (column - segmentStart + graphemeWidth > limit && column > segmentStart) {
			const canBreakAtSpace = spaceStart > segmentStart && afterSpace > segmentStart && afterSpace <= column;
			if (canBreakAtSpace) {
				segments.push({ start: segmentStart, end: spaceStart });
				segmentStart = afterSpace;
			} else {
				segments.push({ start: segmentStart, end: column });
				segmentStart = column;
			}
			spaceStart = -1;
			afterSpace = -1;
		}

		if (isSpace) {
			if (spaceStart < 0) spaceStart = column;
			afterSpace = column + graphemeWidth;
		}
		column += graphemeWidth;
	}

	segments.push({ start: segmentStart, end: column });
	return segments;
}

/**
 * Lines wider than this are not wrapped. A single minified line can otherwise
 * create hundreds of thousands of segments and stall the viewer.
 */
export const MAX_WRAP_COLUMNS = 100_000;

/** Build a row index for a document at a given content width. */
export function buildLayout(lines: readonly string[], contentWidth: number, wrap: boolean): Layout {
	const width = Math.max(1, contentWidth);
	const segments: Segment[][] = [];
	const prefix: number[] = [0];
	let maxWidth = 0;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const lineWidth = visibleWidth(line);
		if (lineWidth > maxWidth) maxWidth = lineWidth;
		const shouldWrap = wrap && lineWidth <= MAX_WRAP_COLUMNS;
		segments.push(shouldWrap ? wrapLine(line, width) : [{ start: 0, end: lineWidth }]);
		prefix.push((prefix[index] ?? 0) + (segments[index]?.length ?? 1));
	}

	return {
		lines,
		segments,
		prefix,
		totalRows: prefix[lines.length] ?? 0,
		width,
		wrap,
		maxWidth,
	};
}

/** Visual row of a position. */
export function positionToRow(layout: Layout, line: number, column = 0): number {
	const clampedLine = Math.max(0, Math.min(line, layout.lines.length - 1));
	const segments = layout.segments[clampedLine] ?? [{ start: 0, end: 0 }];
	let segmentIndex = 0;
	for (let index = 0; index < segments.length; index++) {
		const segment = segments[index];
		if (segment && column >= segment.start && (column < segment.end || index === segments.length - 1)) {
			segmentIndex = index;
			break;
		}
	}
	return (layout.prefix[clampedLine] ?? 0) + segmentIndex;
}

/** Source line and in-line segment for a visual row. */
export function rowToLine(layout: Layout, row: number): { line: number; segment: number } {
	if (layout.lines.length === 0) return { line: 0, segment: 0 };
	const clampedRow = Math.max(0, Math.min(row, Math.max(0, layout.totalRows - 1)));

	let low = 0;
	let high = layout.lines.length - 1;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if ((layout.prefix[mid] ?? 0) <= clampedRow) low = mid;
		else high = mid - 1;
	}

	const line = low;
	const segment = clampedRow - (layout.prefix[line] ?? 0);
	const segmentCount = layout.segments[line]?.length ?? 1;
	return { line, segment: Math.max(0, Math.min(segment, segmentCount - 1)) };
}

/** Column of the first character on the given line, in display columns. */
export function lineWidth(layout: Layout, line: number): number {
	const value = layout.segments[line];
	if (!value || value.length === 0) return 0;
	return value[value.length - 1]?.end ?? 0;
}

/** Clamp a display column to a grapheme boundary inside the line. */
export function clampColumn(layout: Layout, line: number, column: number): number {
	const lineText = layout.lines[line] ?? "";
	const maxColumn = visibleWidth(lineText);
	if (column <= 0) return 0;
	if (column >= maxColumn) return maxColumn;

	let consumed = 0;
	for (const grapheme of graphemes(lineText)) {
		const width = visibleWidth(grapheme);
		if (consumed + width > column) return consumed;
		consumed += width;
		if (consumed >= column) return consumed;
	}
	return maxColumn;
}
