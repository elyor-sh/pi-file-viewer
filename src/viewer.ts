/**
 * Full-screen terminal file viewer, modeled on the Codex sidebar document
 * reader: tab strip, gutter, syntax highlighting, search, range selection and
 * "open path under cursor".
 */
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import {
	fuzzyFilter,
	isKeyRelease,
	matchesKey,
	renderFakeCursor,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	type Component,
	type KeybindingsManager,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { loadDocument, type DocumentData } from "./document.ts";
import { listProjectFiles, type FileEntry, type GitFileStatus } from "./files.ts";
import {
	cachedWorktreeChanges,
	countWorktreeChanges,
	findCurrentWorktreeIndex,
	formatWorktreePath,
	listGitWorktrees,
	worktreeLabel,
	type GitWorktree,
} from "./worktrees.ts";
import {
	buildFileTree,
	collectChangedDirs,
	filterChangedTree,
	flattenTree,
	type TreeDirNode,
	type VisibleTreeRow,
} from "./tree.ts";
import {
	buildLayout,
	clampColumn,
	lineWidth,
	positionToRow,
	rowToLine,
	sliceRawByColumns,
	type Layout,
} from "./layout.ts";
import { loadLineChanges, type LineChangeKind, type LineChanges, type LineChangeStatusHint } from "./line-changes.ts";
import { findLinks, linkAt, resolvePathToken } from "./links.ts";
import { formatLineReference } from "./reference.ts";
import { findMatches, nextMatchIndex, previousMatchIndex, type SearchMatch } from "./search.ts";
import type { ViewerLayout } from "./layout-mode.ts";
import { highlightCode } from "@earendil-works/pi-coding-agent";

const TAB_WIDTH = 4;
const WHEEL_LINES = 3;

const NORMAL_HINTS: ReadonlyArray<[string, string]> = [
	["←↑↓→", "move"],
	["v", "select"],
	["y", "copy"],
	["a", "→chat"],
	["/", "find"],
	["c", "change"],
	["Tab", "open"],
	["[ ]", "tabs"],
	["z", "full"],
	["esc", "files"],
	["?", "keys"],
	["q", "quit"],
];

const SELECT_HINTS: ReadonlyArray<[string, string]> = [
	["←↑↓→", "move"],
	["y", "copy"],
	["a", "→chat"],
	["V", "lines"],
	["esc", "cancel"],
];

const HELP_LINES: ReadonlyArray<[string, string]> = [
	["↑↓←→, hjkl", "move the cursor"],
	["0 / $", "line start / end"],
	["ctrl+d/ctrl+u", "half page down / up"],
	["PgUp/PgDn, b/space", "page up / down"],
	["g / G", "top / bottom"],
	["/ , f3, ctrl+f", "search the file"],
	["n / N", "next / previous match"],
	["c / C", "next / previous git change"],
	["d", "toggle changed-line highlight"],
	["Tab", "open path under cursor"],
	["v / V, shift+arrows", "select characters / whole lines"],
	["mouse drag", "select (fullscreen)"],
	["y", "copy selection (or the current line)"],
	["a", "add file#L42-L65 reference to the chat input"],
	["A", "add the reference and close the viewer"],
	["w", "toggle word wrap"],
	["[ / ]", "previous / next tab"],
	["x", "close tab (last one: back to the list)"],
	["z", "toggle sidebar / fullscreen"],
	["r", "reload from disk"],
	["o", "open another file"],
	["W, ctrl+w", "switch git worktree"],
	["?", "toggle this help"],
	["esc", "back to the file list"],
	["q, ctrl+c", "close the viewer"],
];

interface PaintRange {
	start: number;
	end: number;
	ansi: string;
}

interface TabState {
	doc: DocumentData;
	relPath: string;
	worktreeLabel?: string;
	worktreeRoot?: string;
	highlighted: string[] | null;
	layout: Layout | null;
	layoutWidth: number;
	layoutWrapped: boolean;
	topRow: number;
	topColumn: number;
	cursorLine: number;
	cursorColumn: number;
	wantColumn: number;
	markLine: number | null;
	markColumn: number;
	/** Selection covers whole lines (V). */
	linewise: boolean;
	wrapped: boolean;
	pendingScrollFraction?: number;
	query: string;
	matches: SearchMatch[];
	matchIndex: number;
	watcher?: FSWatcher;
	watchTimer?: NodeJS.Timeout;
	/** Changed on disk while not visible; reloaded the next time it is shown. */
	stale?: boolean;
	reloadSeq?: number;
	/** Git changes vs HEAD for the gutter; filled in asynchronously. */
	changes?: LineChanges;
	changesSeq?: number;
}

type PickerFilter = "changed" | "all";

interface PickerState {
	root: string;
	worktrees: GitWorktree[];
	currentWorktree?: GitWorktree;
	entries: FileEntry[];
	changedEntries: FileEntry[];
	allTree: TreeDirNode;
	changedTree: TreeDirNode;
	filter: PickerFilter;
	expandedAll: Set<string>;
	expandedChanged: Set<string>;
	rows: VisibleTreeRow[];
	query: string;
	index: number;
	top: number;
	/** No entries yet; the listing is still running in the background. */
	loading: boolean;
	loadingSince: number;
	/** The user picked Changed/All explicitly, so a late listing must not override it. */
	filterChosen: boolean;
	/** Absolute path to select once the listing arrives (the file the user came back from). */
	focus?: string;
}

interface WorktreePickerState {
	worktrees: GitWorktree[];
	filtered: GitWorktree[];
	query: string;
	index: number;
	top: number;
	loading: boolean;
	/** The user moved the selection, so a refreshed list keeps it instead of jumping to current. */
	touched: boolean;
}

/** Delay before a "Loading…" placeholder appears, so fast listings never flash it. */
const LOADING_HINT_DELAY_MS = 150;

export type ViewerMode = "normal" | "select" | "find" | "help";

export interface ViewerTabInit {
	doc: DocumentData;
	relPath: string;
	worktreeLabel?: string;
	worktreeRoot?: string;
	line?: number;
	column?: number;
	wrapped?: boolean;
	/** Fraction of the document that was scrolled past; restores position across layout changes. */
	scrollFraction?: number;
	changes?: LineChanges;
}

export interface ViewerSnapshot {
	toggleLayout: true;
	layout: ViewerLayout;
	root: string;
	worktrees?: GitWorktree[];
	tabs: ViewerTabInit[];
	active: number;
}

export type ViewerResult = ViewerSnapshot | null;

export interface ViewerPickerInit {
	root: string;
	/** Omit to list files in the background while the picker is already interactive. */
	entries?: FileEntry[];
	worktrees?: GitWorktree[];
	query?: string;
	/** Absolute path of a file to preselect (and reveal) in the list. */
	focus?: string;
}

export interface FileViewerOptions {
	tui: TUI;
	getTheme: () => Theme;
	keybindings: KeybindingsManager;
	done: (result: ViewerResult) => void;
	root: string;
	worktrees?: GitWorktree[];
	layout?: ViewerLayout;
	active?: number;
	tabs?: ViewerTabInit[];
	picker?: ViewerPickerInit;
	maxBytes?: number;
	maxLines?: number;
	loadFiles?: (root: string) => Promise<FileEntry[]>;
	loadWorktrees?: (root: string) => Promise<GitWorktree[]>;
	countWorktreeChanges?: (path: string, options?: { force?: boolean }) => Promise<number | undefined>;
	loadLineChanges?: (absPath: string, lineCount: number, status?: LineChangeStatusHint) => Promise<LineChanges | undefined>;
	/** Clipboard writer (defaults to Pi's copyToClipboard). */
	copyText?: (text: string) => Promise<void>;
	/** Directory chat references are relative to (Pi's cwd). */
	referenceRoot?: string;
	/** Receives `path#L1-L9` references for the chat input; `a` / `A` are disabled without it. */
	onReference?: (reference: string) => void;
}

function clamp(value: number, min: number, max: number): number {
	if (max < min) return min;
	return Math.max(min, Math.min(max, value));
}

function formatCount(value: number): string {
	if (value >= 1000000) return `${(value / 1000000).toFixed(1)}M`;
	if (value >= 10000) return `${Math.round(value / 1000)}k`;
	if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
	return String(value);
}

function formatBytes(value: number): string {
	if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
	if (value >= 1024) return `${Math.round(value / 1024)} KB`;
	return `${value} B`;
}

function padRight(text: string, width: number): string {
	const missing = width - visibleWidth(text);
	return missing > 0 ? text + " ".repeat(missing) : text;
}

function readAnsi(text: string, index: number): { code: string; length: number } | null {
	if (text.charCodeAt(index) !== 0x1b) return null;
	const next = text[index + 1];
	if (next === "[") {
		let cursor = index + 2;
		while (cursor < text.length) {
			const code = text.charCodeAt(cursor);
			if (code >= 0x40 && code <= 0x7e) {
				return { code: text.slice(index, cursor + 1), length: cursor + 1 - index };
			}
			cursor++;
		}
		return { code: text.slice(index), length: text.length - index };
	}
	if (next === "]") {
		let cursor = index + 2;
		while (cursor < text.length) {
			if (text[cursor] === "\u0007") return { code: text.slice(index, cursor + 1), length: cursor + 1 - index };
			if (text[cursor] === "\u001b" && text[cursor + 1] === "\\") {
				return { code: text.slice(index, cursor + 2), length: cursor + 2 - index };
			}
			cursor++;
		}
		return { code: text.slice(index), length: text.length - index };
	}
	return { code: text.slice(index, index + 2), length: 2 };
}

function paintBackground(text: string, background: string): string {
	let out = background;
	let index = 0;
	while (index < text.length) {
		const ansi = readAnsi(text, index);
		if (ansi) {
			out += ansi.code;
			if (ansi.code.endsWith("m")) out += background;
			index += ansi.length;
			continue;
		}
		out += text[index];
		index++;
	}
	return `${out}\u001b[49m\u001b[27m`;
}

function applyPaint(text: string, width: number, ranges: readonly PaintRange[]): string {
	const clipped = ranges
		.map((range, priority) => ({
			start: clamp(Math.round(range.start), 0, width),
			end: clamp(Math.round(range.end), 0, width),
			ansi: range.ansi,
			priority,
		}))
		.filter((range) => range.end > range.start);
	if (clipped.length === 0) return text;

	const boundaries = new Set<number>([0, width]);
	for (const range of clipped) {
		boundaries.add(range.start);
		boundaries.add(range.end);
	}
	const columns = [...boundaries].sort((a, b) => a - b);
	let out = "";
	for (let index = 0; index < columns.length - 1; index++) {
		const start = columns[index] ?? 0;
		const end = columns[index + 1] ?? width;
		if (end <= start) continue;
		const piece = sliceByColumn(text, start, end - start, true);
		if (!piece) continue;
		let active: (typeof clipped)[number] | undefined;
		for (const range of clipped) {
			if (range.start <= start && range.end >= end) active = range;
		}
		out += active ? paintBackground(piece, active.ansi) : piece;
	}
	return out;
}

type ThemeFg = Parameters<Theme["fg"]>[0];

/** [rows, columns] for shift+arrow keys (start or extend a selection), else undefined. */
function shiftArrowDelta(data: string): [number, number] | undefined {
	if (matchesKey(data, "shift+up")) return [-1, 0];
	if (matchesKey(data, "shift+down")) return [1, 0];
	if (matchesKey(data, "shift+left")) return [0, -1];
	if (matchesKey(data, "shift+right")) return [0, 1];
	return undefined;
}

function changeColor(kind: LineChangeKind | undefined): ThemeFg {
	if (kind === "added") return "toolDiffAdded";
	if (kind === "modified") return "warning";
	return "dim";
}

function sameChanges(a: LineChanges | undefined, b: LineChanges | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (a.wholeFile !== b.wholeFile || a.added !== b.added || a.modified !== b.modified || a.deleted !== b.deleted) {
		return false;
	}
	if (a.lines.size !== b.lines.size || a.deletions.size !== b.deletions.size) return false;
	for (const [line, kind] of a.lines) if (b.lines.get(line) !== kind) return false;
	for (const line of a.deletions) if (!b.deletions.has(line)) return false;
	return true;
}

function tabLabel(tab: TabState, tabs: readonly TabState[]): string {
	const name = basename(tab.doc.absPath) || tab.relPath;
	const duplicates = tabs.filter((other) => (basename(other.doc.absPath) || other.relPath) === name);
	if (duplicates.length <= 1) return name;
	if (tab.worktreeLabel && duplicates.some((other) => other.worktreeLabel && other.worktreeLabel !== tab.worktreeLabel)) {
		return `${tab.worktreeLabel}:${name}`;
	}
	const parent = basename(dirname(tab.doc.absPath));
	return parent ? `${parent}/${name}` : name;
}

export class FileViewer implements Component {
	private readonly tui: TUI;
	private readonly getTheme: () => Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly done: (result: ViewerResult) => void;
	private root: string;
	private worktrees: GitWorktree[];
	private readonly loadFiles: (root: string) => Promise<FileEntry[]>;
	private readonly loadWorktrees: (root: string) => Promise<GitWorktree[]>;
	private readonly countChanges: (path: string, options?: { force?: boolean }) => Promise<number | undefined>;
	private readonly loadChanges: (
		absPath: string,
		lineCount: number,
		status?: LineChangeStatusHint,
	) => Promise<LineChanges | undefined>;
	/** Tint changed lines (gutter markers are always shown). */
	private diffTint = true;
	private readonly copyText: (text: string) => Promise<void>;
	private readonly referenceRoot: string;
	private readonly onReference: ((reference: string) => void) | undefined;
	/** Mouse-drag selection anchor (document coordinates). */
	private dragAnchor: { line: number; column: number } | null = null;
	private dragMoved = false;
	/** Last listing per root: reopening or switching back to a worktree paints instantly. */
	private readonly entriesCache = new Map<string, FileEntry[]>();
	private worktreeSeq = 0;
	private refreshScheduled = false;
	private readonly maxBytes: number | undefined;
	private readonly maxLines: number | undefined;

	private readonly layout: ViewerLayout;
	private tabs: TabState[];
	private active = 0;
	private mode: ViewerMode = "normal";
	private picker: PickerState | null = null;
	private worktreePicker: WorktreePickerState | null = null;
	private helpScroll = 0;

	private version = 0;
	private cachedWidth = 0;
	private cachedHeight = 0;
	private cachedVersion = -1;
	private cachedLines: string[] = [];

	private lastContentWidth = 80;
	private lastContentHeight = 20;
	private lastGutterWidth = 5;
	private lastContentTop = 1;
	private lastTopColumn = 0;
	private tabBoxes: Array<{ start: number; end: number; closeStart?: number; index: number }> = [];

	private message: { text: string; kind: "info" | "error"; until: number } | null = null;
	private messageTimer: NodeJS.Timeout | null = null;
	private disposed = false;

	constructor(options: FileViewerOptions) {
		this.tui = options.tui;
		this.getTheme = options.getTheme;
		this.keybindings = options.keybindings;
		this.done = options.done;
		this.root = options.root;
		this.worktrees = options.worktrees ?? options.picker?.worktrees ?? [];
		this.loadFiles = options.loadFiles ?? listProjectFiles;
		this.loadWorktrees = options.loadWorktrees ?? listGitWorktrees;
		this.countChanges = options.countWorktreeChanges ?? countWorktreeChanges;
		this.loadChanges = options.loadLineChanges ?? loadLineChanges;
		this.copyText = options.copyText ?? copyToClipboard;
		this.referenceRoot = options.referenceRoot ?? options.root;
		this.onReference = options.onReference;
		this.layout = options.layout ?? "fullscreen";
		this.maxBytes = options.maxBytes;
		this.maxLines = options.maxLines;
		this.tabs = (options.tabs ?? []).map((tab) => this.createTab(tab));
		this.active = clamp(options.active ?? 0, 0, Math.max(0, this.tabs.length - 1));
		if (options.picker) this.openPicker(options.picker);
		for (const tab of this.tabs) {
			this.watchTab(tab);
			if (!tab.changes) this.refreshChanges(tab);
		}
		// Worktree discovery is one cheap git call; run it in the background so opening never waits.
		if (!options.worktrees && !options.picker?.worktrees) this.refreshWorktrees({ counts: false });
	}

	private get theme(): Theme {
		return this.getTheme();
	}

	// ---------------------------------------------------------------- tabs

	private createTab(init: ViewerTabInit): TabState {
		const tab: TabState = {
			doc: init.doc,
			relPath: init.relPath,
			worktreeLabel: init.worktreeLabel,
			worktreeRoot: init.worktreeRoot,
			highlighted: null,
			layout: null,
			layoutWidth: 0,
			layoutWrapped: true,
			topRow: 0,
			topColumn: 0,
			cursorLine: clamp((init.line ?? 1) - 1, 0, Math.max(0, init.doc.plainLines.length - 1)),
			cursorColumn: Math.max(0, (init.column ?? 1) - 1),
			wantColumn: Math.max(0, (init.column ?? 1) - 1),
			markLine: null,
			markColumn: 0,
			linewise: false,
			wrapped: init.wrapped ?? true,
			pendingScrollFraction: init.scrollFraction,
			changes: init.changes,
			query: "",
			matches: [],
			matchIndex: -1,
		};
		return tab;
	}

	private activeTab(): TabState | undefined {
		return this.tabs[this.active];
	}

	private ensureLayout(tab: TabState): Layout {
		const textWidth = Math.max(1, this.lastContentWidth - this.gutterWidthFor(tab));
		if (tab.layout && tab.layoutWidth === textWidth && tab.layoutWrapped === tab.wrapped) return tab.layout;
		tab.layout = buildLayout(tab.doc.plainLines, textWidth, tab.wrapped);
		tab.layoutWidth = textWidth;
		tab.layoutWrapped = tab.wrapped;
		return tab.layout;
	}

	private gutterWidthFor(tab: TabState): number {
		const digits = Math.max(3, String(Math.max(1, tab.doc.lines.length)).length);
		return digits + 1;
	}

	private ensureHighlight(tab: TabState): string[] {
		if (tab.highlighted) return tab.highlighted;
		const text = tab.doc.plainLines.join("\n");
		const highlighted = highlightCode(text, tab.doc.language);
		tab.highlighted = highlighted.length === tab.doc.plainLines.length ? highlighted : [...tab.doc.plainLines];
		return tab.highlighted;
	}

	// ------------------------------------------------------------- messages

	private setMessage(text: string, kind: "info" | "error" = "info", durationMs = 2600): void {
		this.message = { text, kind, until: Date.now() + durationMs };
		if (this.messageTimer) clearTimeout(this.messageTimer);
		this.messageTimer = setTimeout(() => {
			this.message = null;
			this.messageTimer = null;
			this.refresh();
		}, durationMs + 30);
		this.refresh();
	}

	private refresh(): void {
		if (this.disposed) return;
		this.version++;
		this.tui.requestRender();
	}

	/** Coalesce bursts of background updates (git results, counts) into one render. */
	private scheduleRefresh(): void {
		if (this.refreshScheduled || this.disposed) return;
		this.refreshScheduled = true;
		setImmediate(() => {
			this.refreshScheduled = false;
			this.refresh();
		});
	}

	// -------------------------------------------------------------- layout

	private currentContentHeight(): number {
		return Math.max(1, this.lastContentHeight);
	}

	private maxTopRow(tab: TabState): number {
		const layout = this.ensureLayout(tab);
		return Math.max(0, layout.totalRows - this.currentContentHeight());
	}

	/**
	 * Wheel scrolling: move the view. In normal mode the cursor is pulled along just enough
	 * to stay visible; in select mode it stays put so the selection is not disturbed.
	 */
	private scrollBy(delta: number): void {
		const tab = this.activeTab();
		if (!tab) return;
		const layout = this.ensureLayout(tab);
		tab.topRow = clamp(tab.topRow + delta, 0, this.maxTopRow(tab));
		if (this.mode === "normal") {
			const height = this.currentContentHeight();
			const row = positionToRow(layout, tab.cursorLine, tab.cursorColumn);
			const wanted = clamp(row, tab.topRow, tab.topRow + height - 1);
			if (wanted !== row) {
				const target = rowToLine(layout, Math.min(wanted, Math.max(0, layout.totalRows - 1)));
				tab.cursorLine = target.line;
				tab.cursorColumn = clampColumn(layout, target.line, tab.wantColumn);
			}
		}
		this.refresh();
	}

	private focusLine(line: number, column = 0): void {
		const tab = this.activeTab();
		if (!tab) return;
		const layout = this.ensureLayout(tab);
		const targetLine = clamp(line, 0, Math.max(0, layout.lines.length - 1));
		const targetColumn = clampColumn(layout, targetLine, Math.max(0, column));
		tab.cursorLine = targetLine;
		tab.cursorColumn = targetColumn;
		tab.wantColumn = targetColumn;
		const row = positionToRow(layout, targetLine, targetColumn);
		if (row < tab.topRow || row >= tab.topRow + this.currentContentHeight()) {
			tab.topRow = clamp(row - Math.floor(this.currentContentHeight() / 3), 0, this.maxTopRow(tab));
		}
		this.refresh();
	}

	private ensureCursorVisible(tab: TabState): void {
		const layout = this.ensureLayout(tab);
		const row = positionToRow(layout, tab.cursorLine, tab.cursorColumn);
		const height = this.currentContentHeight();
		if (row < tab.topRow) tab.topRow = row;
		else if (row >= tab.topRow + height) tab.topRow = row - height + 1;
		tab.topRow = clamp(tab.topRow, 0, this.maxTopRow(tab));
		if (!tab.wrapped) {
			const textWidth = Math.max(1, this.lastContentWidth - this.lastGutterWidth);
			if (tab.cursorColumn < tab.topColumn) tab.topColumn = tab.cursorColumn;
			else if (tab.cursorColumn >= tab.topColumn + textWidth) tab.topColumn = tab.cursorColumn - textWidth + 1;
			tab.topColumn = Math.max(0, tab.topColumn);
		}
	}

	private moveCursor(deltaRows: number, deltaColumns: number, extendColumn = true): void {
		const tab = this.activeTab();
		if (!tab) return;
		const layout = this.ensureLayout(tab);

		if (deltaRows !== 0) {
			const row = clamp(
				positionToRow(layout, tab.cursorLine, tab.cursorColumn) + deltaRows,
				0,
				Math.max(0, layout.totalRows - 1),
			);
			const target = rowToLine(layout, row);
			const segment = layout.segments[target.line]?.[target.segment] ?? { start: 0, end: lineWidth(layout, target.line) };
			tab.cursorLine = target.line;
			tab.cursorColumn = clampColumn(layout, target.line, clamp(tab.wantColumn, segment.start, segment.end));
		} else if (deltaColumns !== 0) {
			tab.cursorColumn = clampColumn(layout, tab.cursorLine, tab.cursorColumn + deltaColumns);
			if (extendColumn) tab.wantColumn = tab.cursorColumn;
		}
		this.ensureCursorVisible(tab);
		this.refresh();
	}

	// ----------------------------------------------------------- operations

	async openPath(pathOrToken: string, line?: number, column?: number, status?: LineChangeStatusHint): Promise<void> {
		const parsed = await resolvePathToken(pathOrToken, { baseDir: this.root, root: this.root });
		const absolutePath = parsed?.path ?? resolve(this.root, pathOrToken);
		const targetLine = line ?? parsed?.line;
		const targetColumn = column ?? parsed?.column;

		const existingIndex = this.tabs.findIndex((tab) => tab.doc.absPath === absolutePath);
		if (existingIndex >= 0) {
			this.active = existingIndex;
			this.mode = "normal";
			this.picker = null;
			this.focusLine((targetLine ?? 1) - 1, (targetColumn ?? 1) - 1);
			return;
		}

		const doc = await loadDocument(absolutePath, { maxBytes: this.maxBytes, maxLines: this.maxLines, tabWidth: TAB_WIDTH });
		if (doc.error || doc.binary) {
			this.setMessage(doc.binary ? `Binary file: ${formatBytes(doc.size)}` : `${doc.error}: ${absolutePath}`, "error");
			return;
		}

		const wt = this.resolveCurrentWorktree();
		const tab = this.createTab({
			doc,
			relPath: this.relativePath(absolutePath),
			worktreeLabel: this.worktrees.length > 1 && wt ? worktreeLabel(wt) : undefined,
			worktreeRoot: wt?.path ?? this.root,
			line: targetLine,
			column: targetColumn,
		});
		this.tabs.push(tab);
		this.active = this.tabs.length - 1;
		this.mode = "normal";
		this.picker = null;
		this.worktreePicker = null;
		this.watchTab(tab);
		this.refreshChanges(tab, status);
		this.focusLine((targetLine ?? 1) - 1, (targetColumn ?? 1) - 1);
		if (doc.truncated) this.setMessage(`Large file: showing a truncated view (${formatBytes(doc.size)})`, "info", 4000);
	}

	private relativePath(absPath: string): string {
		const rel = relative(this.root, absPath);
		if (!rel || rel.startsWith("..")) return absPath;
		return rel.split("\\").join("/");
	}

	private resolveCurrentWorktree(worktrees: readonly GitWorktree[] = this.worktrees, root = this.root): GitWorktree | undefined {
		if (worktrees.length === 0) return undefined;
		const idx = findCurrentWorktreeIndex(
			worktrees.map((wt) => wt.path),
			root,
		);
		if (idx >= 0) return worktrees[idx];
		return worktrees.find((wt) => wt.isCurrent);
	}

	/**
	 * Show the picker synchronously so keystrokes typed right after `o` or a worktree
	 * switch land in its query. Without `init.entries` the last listing for the root (if
	 * any) paints at once and a background listing refreshes it in place.
	 */
	private openPicker(init: ViewerPickerInit): void {
		this.mode = "normal";
		this.message = null;
		this.worktreePicker = null;
		if (init.worktrees) this.worktrees = init.worktrees;
		this.lastContentHeight = Math.max(1, this.tui.terminal.rows - 3);
		const emptyTree = buildFileTree([]);
		const picker: PickerState = {
			root: init.root,
			worktrees: this.worktrees,
			currentWorktree: this.resolveCurrentWorktree(this.worktrees, init.root),
			entries: [],
			changedEntries: [],
			allTree: emptyTree,
			changedTree: emptyTree,
			filter: "all",
			expandedAll: new Set<string>(),
			expandedChanged: new Set<string>(),
			rows: [],
			query: init.query ?? "",
			index: 0,
			top: 0,
			loading: true,
			loadingSince: Date.now(),
			filterChosen: false,
			focus: init.focus,
		};
		this.picker = picker;

		const known = init.entries ?? this.entriesCache.get(init.root);
		if (init.entries) this.entriesCache.set(init.root, init.entries);
		if (known) this.setPickerEntries(picker, known);
		else this.refreshPicker(true);

		if (!init.entries) {
			if (!known) {
				setTimeout(() => {
					if (this.picker === picker && picker.loading) this.refresh();
				}, LOADING_HINT_DELAY_MS + 10);
			}
			const root = init.root;
			this.loadFiles(root).then(
				(entries) => {
					this.entriesCache.set(root, entries);
					// Identity check: a newer picker (another worktree, reopened picker) wins.
					if (this.disposed || this.picker !== picker) return;
					this.setPickerEntries(picker, entries);
					this.scheduleRefresh();
				},
				() => {
					if (this.disposed || this.picker !== picker) return;
					picker.loading = false;
					this.setMessage("Could not list project files", "error");
				},
			);
		}
		this.refresh();
	}

	/** Apply a (re)listing while keeping the query, filter, folds and selected row. */
	private setPickerEntries(picker: PickerState, entries: FileEntry[]): void {
		const selected = picker.rows[picker.index]?.relPath;
		const wasLoading = picker.loading;
		const previousChangedDirs = collectChangedDirs(picker.changedTree);
		picker.entries = entries;
		picker.changedEntries = entries.filter((entry) => entry.gitStatus !== undefined);
		picker.allTree = buildFileTree(entries);
		picker.changedTree = filterChangedTree(picker.allTree);
		const focusEntry = picker.focus ? entries.find((entry) => entry.absPath === picker.focus) : undefined;
		if (wasLoading && !picker.filterChosen) {
			// Coming back from a file: open the filter that contains it.
			const wantsChanged = focusEntry ? focusEntry.gitStatus !== undefined : picker.changedEntries.length > 0;
			picker.filter = wantsChanged ? "changed" : "all";
		}
		if (focusEntry) {
			const parts = focusEntry.relPath.split("/");
			for (let depth = 1; depth < parts.length; depth++) picker.expandedAll.add(parts.slice(0, depth).join("/"));
			picker.focus = undefined;
		}
		// Auto-expand newly changed folders only, so folds the user closed stay closed.
		for (const dir of collectChangedDirs(picker.changedTree)) {
			if (!previousChangedDirs.has(dir)) picker.expandedChanged.add(dir);
		}
		picker.loading = false;
		if (this.picker !== picker) return;
		this.refreshPicker(wasLoading);
		const target = focusEntry?.relPath ?? selected;
		if (target) {
			const index = picker.rows.findIndex((row) => row.relPath === target);
			if (index >= 0) picker.index = index;
		}
	}

	private pickerExpandedSet(picker: PickerState): Set<string> {
		return picker.filter === "changed" ? picker.expandedChanged : picker.expandedAll;
	}

	private refreshPicker(resetTop = true): void {
		const picker = this.picker;
		if (!picker) return;
		const query = picker.query.trim();
		if (query) {
			const pool = picker.filter === "changed" ? picker.changedEntries : picker.entries;
			picker.rows = fuzzyFilter(pool, query, (entry) => entry.relPath)
				.slice(0, 500)
				.map((entry) => ({
					kind: "file" as const,
					depth: 0,
					name: basename(entry.relPath) || entry.relPath,
					relPath: entry.relPath,
					parentRelPath: "",
					entry,
					gitStatus: entry.gitStatus,
				}));
		} else {
			const tree = picker.filter === "changed" ? picker.changedTree : picker.allTree;
			picker.rows = flattenTree(tree, this.pickerExpandedSet(picker));
		}
		picker.index = clamp(picker.index, 0, Math.max(0, picker.rows.length - 1));
		if (resetTop) picker.top = 0;
	}

	private togglePickerFilter(): void {
		const picker = this.picker;
		if (!picker) return;
		const currentRelPath = picker.rows[picker.index]?.relPath;
		picker.filter = picker.filter === "changed" ? "all" : "changed";
		picker.filterChosen = true;
		this.refreshPicker(true);
		if (currentRelPath) {
			const matchIndex = picker.rows.findIndex((row) => row.relPath === currentRelPath);
			if (matchIndex >= 0) picker.index = matchIndex;
		}
		this.refresh();
	}

	private expandOrDescendPicker(): void {
		const picker = this.picker;
		if (!picker || picker.query.trim() !== "") return;
		const row = picker.rows[picker.index];
		if (!row || row.kind !== "dir") return;
		const expanded = this.pickerExpandedSet(picker);
		if (!row.isExpanded) {
			expanded.add(row.relPath);
			this.refreshPicker(false);
			const idx = picker.rows.findIndex((candidate) => candidate.kind === "dir" && candidate.relPath === row.relPath);
			if (idx >= 0) picker.index = idx;
			this.refresh();
			return;
		}
		const next = picker.rows[picker.index + 1];
		if (next && next.parentRelPath === row.relPath) {
			picker.index += 1;
			this.refresh();
		}
	}

	private collapseOrAscendPicker(): void {
		const picker = this.picker;
		if (!picker || picker.query.trim() !== "") return;
		const row = picker.rows[picker.index];
		if (!row) return;
		const expanded = this.pickerExpandedSet(picker);
		if (row.kind === "dir" && row.isExpanded) {
			expanded.delete(row.relPath);
			this.refreshPicker(false);
			const idx = picker.rows.findIndex((candidate) => candidate.kind === "dir" && candidate.relPath === row.relPath);
			if (idx >= 0) picker.index = idx;
			this.refresh();
			return;
		}
		if (row.parentRelPath !== "") {
			const parentIndex = picker.rows.findIndex(
				(candidate) => candidate.kind === "dir" && candidate.relPath === row.parentRelPath,
			);
			if (parentIndex >= 0) {
				picker.index = parentIndex;
				this.refresh();
			}
		}
	}

	private async activateSelectedPickerRow(): Promise<void> {
		const picker = this.picker;
		const row = picker?.rows[picker.index];
		if (!picker || !row) return;
		if (row.kind === "dir") {
			const expanded = this.pickerExpandedSet(picker);
			if (expanded.has(row.relPath)) expanded.delete(row.relPath);
			else expanded.add(row.relPath);
			this.refreshPicker(false);
			const idx = picker.rows.findIndex((candidate) => candidate.kind === "dir" && candidate.relPath === row.relPath);
			if (idx >= 0) picker.index = idx;
			this.refresh();
			return;
		}
		// Changed files carry their status, so the gutter diff skips one git call.
		if (row.entry) await this.openPath(row.entry.absPath, undefined, undefined, row.entry.gitStatus);
	}

	private async closeTab(index: number): Promise<void> {
		const tab = this.tabs[index];
		if (!tab) return;
		this.disposeTab(tab);
		this.tabs.splice(index, 1);
		if (this.tabs.length === 0) {
			// Closing the last file returns to the list; esc there (or q) closes the viewer.
			this.active = 0;
			this.mode = "normal";
			this.showPicker();
			return;
		}
		this.active = clamp(this.active >= index ? this.active - 1 : this.active, 0, this.tabs.length - 1);
		this.mode = "normal";
		this.refresh();
	}

	private watchTab(tab: TabState): void {
		if (tab.watcher) return;
		try {
			// Watch the directory instead of the file: editors that save atomically replace the
			// inode, which silently stops a file watcher.
			const directory = dirname(tab.doc.absPath);
			const fileName = basename(tab.doc.absPath);
			tab.watcher = watch(directory, (_event, changed) => {
				if (changed && changed.toString() !== fileName) return;
				if (this.disposed) return;
				if (tab.watchTimer) clearTimeout(tab.watchTimer);
				tab.watchTimer = setTimeout(() => {
					tab.watchTimer = undefined;
					// Agents rewrite files constantly in their worktrees: only the visible tab reloads
					// (and repaints) right away; hidden tabs reload when they are shown again.
					if (tab !== this.activeTab() || this.picker || this.worktreePicker || this.mode === "help") {
						tab.stale = true;
						return;
					}
					void this.reloadTab(tab, true);
				}, 120);
			});
			tab.watcher.on("error", () => this.disposeTab(tab));
		} catch {
			tab.watcher = undefined;
		}
	}

	private disposeTab(tab: TabState): void {
		tab.watcher?.close();
		tab.watcher = undefined;
		if (tab.watchTimer) clearTimeout(tab.watchTimer);
		tab.watchTimer = undefined;
	}

	private async reloadTab(tab: TabState, automatic = false): Promise<void> {
		const seq = (tab.reloadSeq ?? 0) + 1;
		tab.reloadSeq = seq;
		const doc = await loadDocument(tab.doc.absPath, { maxBytes: this.maxBytes, maxLines: this.maxLines, tabWidth: TAB_WIDTH });
		// A newer reload started meanwhile, or the tab/viewer is gone: drop this result.
		if (this.disposed || seq !== tab.reloadSeq || !this.tabs.includes(tab)) return;
		if (doc.error || doc.binary) {
			if (!automatic) this.setMessage(doc.error ?? "Binary file", "error");
			return;
		}
		const previous = tab.doc.plainLines.join("\n");
		const next = doc.plainLines.join("\n");
		if (previous === next && tab.doc.truncated === doc.truncated) {
			if (!automatic) {
				this.refreshChanges(tab); // content same, but a commit may have changed the diff
				this.setMessage("File unchanged");
			}
			return;
		}
		tab.doc = doc;
		this.refreshChanges(tab);
		tab.highlighted = null;
		tab.layout = null;
		tab.cursorLine = clamp(tab.cursorLine, 0, Math.max(0, doc.plainLines.length - 1));
		tab.matches = tab.query ? findMatches(doc.plainLines, tab.query) : [];
		tab.matchIndex = clamp(tab.matchIndex, -1, Math.max(-1, tab.matches.length - 1));
		tab.topRow = clamp(tab.topRow, 0, this.maxTopRow(tab));
		this.setMessage(automatic ? "File changed on disk" : "Reloaded");
	}

	private async copySelection(): Promise<void> {
		const tab = this.activeTab();
		if (!tab || tab.markLine === null) return;
		const range = this.selectionRange(tab);
		const text = this.selectionText(tab, range);
		if (!text) {
			this.setMessage("Nothing selected");
			return;
		}
		this.endSelection(tab);
		await this.copyWithMessage(text, `Copied ${text.length} characters`);
	}

	private async copyWithMessage(text: string, message: string): Promise<void> {
		try {
			await this.copyText(text);
			this.setMessage(message);
		} catch {
			this.setMessage("Could not access the clipboard", "error", 3500);
		}
	}

	private startSelection(tab: TabState, linewise: boolean): void {
		this.mode = "select";
		this.message = null; // a stale "Copied …" must not hide the selection size
		tab.markLine = tab.cursorLine;
		tab.markColumn = tab.cursorColumn;
		tab.linewise = linewise;
		this.refresh();
	}

	private endSelection(tab: TabState): void {
		this.mode = "normal";
		tab.markLine = null;
		tab.linewise = false;
		this.refresh();
	}

	/** Put `path#L3` (or `path#L3-L9` for a selection) into Pi's chat input. */
	private addReference(tab: TabState, close: boolean): void {
		if (!this.onReference) {
			this.setMessage("Chat input is not available here", "error");
			return;
		}
		let fromLine = tab.cursorLine;
		let toLine = tab.cursorLine;
		if (this.mode === "select" && tab.markLine !== null) {
			const range = this.selectionRange(tab);
			fromLine = range.fromLine;
			toLine = range.toLine;
			this.endSelection(tab);
		}
		const reference = formatLineReference(tab.doc.absPath, this.referenceRoot, fromLine + 1, toLine + 1);
		this.onReference(reference);
		if (close) this.finish();
		else this.setMessage(`Added to chat: ${reference}`, "info", 3000);
	}

	private selectionRange(tab: TabState): { fromLine: number; fromColumn: number; toLine: number; toColumn: number } {
		const anchorLine = tab.markLine ?? tab.cursorLine;
		const anchorColumn = tab.markColumn;
		const startFirst = anchorLine < tab.cursorLine || (anchorLine === tab.cursorLine && anchorColumn <= tab.cursorColumn);
		const range = startFirst
			? { fromLine: anchorLine, fromColumn: anchorColumn, toLine: tab.cursorLine, toColumn: tab.cursorColumn }
			: { fromLine: tab.cursorLine, fromColumn: tab.cursorColumn, toLine: anchorLine, toColumn: anchorColumn };
		if (tab.linewise) {
			range.fromColumn = 0;
			range.toColumn = Number.MAX_SAFE_INTEGER;
		}
		return range;
	}

	private selectionText(
		tab: TabState,
		range: { fromLine: number; fromColumn: number; toLine: number; toColumn: number },
	): string {
		const { fromLine, fromColumn, toLine, toColumn } = range;
		if (fromLine === toLine) {
			return sliceRawByColumns(tab.doc.lines[fromLine] ?? "", fromColumn, toColumn);
		}
		const parts: string[] = [sliceRawByColumns(tab.doc.lines[fromLine] ?? "", fromColumn, Number.MAX_SAFE_INTEGER)];
		for (let line = fromLine + 1; line < toLine; line++) parts.push(tab.doc.lines[line] ?? "");
		parts.push(sliceRawByColumns(tab.doc.lines[toLine] ?? "", 0, toColumn));
		return parts.join("\n");
	}

	private selectionColumnsForLine(tab: TabState, line: number): { start: number; end: number } | undefined {
		if (tab.markLine === null) return undefined;
		const range = this.selectionRange(tab);
		if (line < range.fromLine || line > range.toLine) return undefined;
		const start = line === range.fromLine ? range.fromColumn : 0;
		const end = line === range.toLine ? range.toColumn : Number.MAX_SAFE_INTEGER;
		return { start, end };
	}

	private jumpToMatch(index: number): void {
		const tab = this.activeTab();
		if (!tab) return;
		const match = tab.matches[index];
		if (!match) return;
		tab.matchIndex = index;
		const layout = this.ensureLayout(tab);
		const row = positionToRow(layout, match.line, match.start);
		const height = this.currentContentHeight();
		if (row < tab.topRow || row >= tab.topRow + height) {
			tab.topRow = clamp(row - Math.floor(height / 2), 0, this.maxTopRow(tab));
		}
		tab.cursorLine = match.line;
		tab.cursorColumn = match.start;
		tab.wantColumn = match.start;
		this.refresh();
	}

	private updateMatches(tab: TabState, jump: boolean): void {
		tab.matches = tab.query ? findMatches(tab.doc.plainLines, tab.query) : [];
		if (tab.matches.length === 0) {
			tab.matchIndex = -1;
			this.refresh();
			return;
		}
		const index = nextMatchIndex(tab.matches, tab.cursorLine, tab.cursorColumn);
		if (jump) this.jumpToMatch(index >= 0 ? index : 0);
		else {
			tab.matchIndex = index;
			this.refresh();
		}
	}

	// ---------------------------------------------------------------- input

	handleInput(data: string): void {
		if (!data || isKeyRelease(data) || this.disposed) return;
		if (this.worktreePicker) {
			this.handleWorktreePickerInput(data);
			return;
		}
		if (this.picker) {
			this.handlePickerInput(data);
			return;
		}
		if (this.mode === "help") {
			this.handleHelpInput(data);
			return;
		}
		if (this.mode === "find") {
			this.handleFindInput(data);
			return;
		}
		if (this.mode === "select") {
			this.handleSelectInput(data);
			return;
		}
		this.handleNormalInput(data);
	}

	private handleHelpInput(data: string): void {
		if (matchesKey(data, "escape") || data === "?" || data === "q") {
			this.mode = "normal";
			this.helpScroll = 0;
			this.refresh();
			return;
		}
		if (matchesKey(data, "up") || data === "k") this.helpScroll = Math.max(0, this.helpScroll - 1);
		if (matchesKey(data, "down") || data === "j") this.helpScroll++;
		this.refresh();
	}

	private handleNormalInput(data: string): void {
		const tab = this.activeTab();
		if (!tab) return;
		const page = Math.max(1, this.currentContentHeight());

		if (matchesKey(data, "escape")) {
			// Leave the file, not the viewer: back to the list with this file selected.
			this.showPicker(tab.doc.absPath);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.cancel") || data === "q") {
			this.finish();
			return;
		}
		if (data === "c") return this.jumpToChange(1);
		if (data === "C") return this.jumpToChange(-1);
		if (data === "d") {
			this.diffTint = !this.diffTint;
			this.setMessage(this.diffTint ? "Changed-line highlight on" : "Changed-line highlight off");
			return;
		}
		const shiftMove = shiftArrowDelta(data);
		if (shiftMove) {
			this.startSelection(tab, false);
			return this.moveCursor(shiftMove[0], shiftMove[1]);
		}
		if (this.handleCursorKey(tab, data)) return;
		if (matchesKey(data, "pageUp") || data === "b") return this.pageBy(-page);
		if (matchesKey(data, "pageDown") || data === " ") return this.pageBy(page);
		if (data === "g" || matchesKey(data, "home")) return this.focusLine(0, 0);
		if (data === "G" || matchesKey(data, "end")) return this.focusLine(tab.doc.plainLines.length - 1, 0);
		if (data === "y") {
			const text = tab.doc.lines[tab.cursorLine] ?? "";
			void this.copyWithMessage(text, `Copied line ${tab.cursorLine + 1}`);
			return;
		}
		if (data === "a" || data === "A") return this.addReference(tab, data === "A");
		if (data === "V") return this.startSelection(tab, true);
		if (data === "/" || matchesKey(data, "f3") || matchesKey(data, "ctrl+f")) {
			this.mode = "find";
			tab.query = "";
			tab.matches = [];
			tab.matchIndex = -1;
			return this.refresh();
		}
		if (data === "n") {
			if (tab.matches.length > 0) this.jumpToMatch((tab.matchIndex + 1) % tab.matches.length);
			return;
		}
		if (data === "N") {
			if (tab.matches.length > 0) this.jumpToMatch((tab.matchIndex - 1 + tab.matches.length) % tab.matches.length);
			return;
		}
		if (matchesKey(data, "tab")) {
			void this.openLinkUnderCursor();
			return;
		}
		if (data === "v") return this.startSelection(tab, false);
		if (data === "w") {
			tab.wrapped = !tab.wrapped;
			tab.layout = null;
			tab.topColumn = 0;
			this.ensureCursorVisible(tab);
			return this.refresh();
		}
		if (data === "r") {
			void this.reloadTab(tab);
			return;
		}
		if (data === "o") {
			this.showPicker(tab.doc.absPath);
			return;
		}
		if (data === "W" || matchesKey(data, "ctrl+w")) {
			this.openWorktreePicker();
			return;
		}
		if (data === "z") {
			this.toggleLayout();
			return;
		}
		if (data === "?") {
			this.mode = "help";
			this.helpScroll = 0;
			return this.refresh();
		}
		if (data === "[") return this.cycleTab(-1);
		if (data === "]") return this.cycleTab(1);
		if (data === "x") {
			void this.closeTab(this.active);
			return;
		}
	}

	/** Cursor keys shared by normal and select mode. Returns true when handled. */
	private handleCursorKey(tab: TabState, data: string): boolean {
		const page = Math.max(1, this.currentContentHeight());
		if (matchesKey(data, "up") || data === "k") this.moveCursor(-1, 0);
		else if (matchesKey(data, "down") || data === "j") this.moveCursor(1, 0);
		else if (matchesKey(data, "left") || data === "h") this.moveCursor(0, -1);
		else if (matchesKey(data, "right") || data === "l") this.moveCursor(0, 1);
		else if (matchesKey(data, "ctrl+d")) this.pageBy(Math.floor(page / 2));
		else if (matchesKey(data, "ctrl+u")) this.pageBy(-Math.floor(page / 2));
		else if (data === "0") this.moveToLineEdge(tab, false);
		else if (data === "$") this.moveToLineEdge(tab, true);
		else return false;
		return true;
	}

	private moveToLineEdge(tab: TabState, end: boolean): void {
		const layout = this.ensureLayout(tab);
		tab.cursorColumn = end ? lineWidth(layout, tab.cursorLine) : 0;
		tab.wantColumn = tab.cursorColumn;
		this.ensureCursorVisible(tab);
		this.refresh();
	}

	/** Scroll the view by `delta` rows and move the cursor with it (pager-style paging). */
	private pageBy(delta: number): void {
		const tab = this.activeTab();
		if (!tab) return;
		tab.topRow = clamp(tab.topRow + delta, 0, this.maxTopRow(tab));
		this.moveCursor(delta, 0);
	}

	private handleSelectInput(data: string): void {
		const tab = this.activeTab();
		if (!tab) return;
		const page = Math.max(1, this.currentContentHeight());

		if (matchesKey(data, "escape") || (data === "v" && !tab.linewise) || (data === "V" && tab.linewise)) {
			return this.endSelection(tab);
		}
		if (data === "v" || data === "V") {
			tab.linewise = data === "V";
			return this.refresh();
		}
		if (data === "y") {
			void this.copySelection();
			return;
		}
		if (data === "a" || data === "A") return this.addReference(tab, data === "A");
		const shiftMove = shiftArrowDelta(data);
		if (shiftMove) return this.moveCursor(shiftMove[0], shiftMove[1]);
		if (this.handleCursorKey(tab, data)) return;
		if (matchesKey(data, "pageUp")) return this.pageBy(-page);
		if (matchesKey(data, "pageDown")) return this.pageBy(page);
		if (data === "g") return this.focusLine(0, 0);
		if (data === "G") return this.focusLine(tab.doc.plainLines.length - 1, 0);
		if (matchesKey(data, "home")) return this.moveToLineEdge(tab, false);
		if (matchesKey(data, "end")) return this.moveToLineEdge(tab, true);
		if (data === "w" || data === "b") {
			const layout = this.ensureLayout(tab);
			const line = layout.lines[tab.cursorLine] ?? "";
			const word = /\S+/g;
			let target = tab.cursorColumn;
			if (data === "w") {
				word.lastIndex = Math.min(line.length, tab.cursorColumn);
				const match = word.exec(line);
				target = match ? match.index : line.length;
			} else {
				let previous: RegExpExecArray | null = null;
				while (true) {
					const match = word.exec(line);
					if (!match) break;
					if (match.index >= tab.cursorColumn) break;
					previous = match;
				}
				target = previous ? previous.index : 0;
			}
			tab.cursorColumn = clampColumn(layout, tab.cursorLine, target);
			tab.wantColumn = tab.cursorColumn;
			this.ensureCursorVisible(tab);
			return this.refresh();
		}
	}

	private handleFindInput(data: string): void {
		const tab = this.activeTab();
		if (!tab) return;

		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.mode = "normal";
			return this.refresh();
		}
		if (matchesKey(data, "enter")) {
			if (tab.matches.length > 0) this.jumpToMatch((tab.matchIndex + 1) % tab.matches.length);
			return;
		}
		if (matchesKey(data, "shift+enter")) {
			if (tab.matches.length > 0) this.jumpToMatch((tab.matchIndex - 1 + tab.matches.length) % tab.matches.length);
			return;
		}
		if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
			tab.query = [...tab.query].slice(0, -1).join("");
			this.updateMatches(tab, true);
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			tab.query = "";
			tab.matches = [];
			tab.matchIndex = -1;
			return this.refresh();
		}
		if (matchesKey(data, "up")) {
			if (tab.matches.length > 0) this.jumpToMatch(previousMatchIndex(tab.matches, tab.cursorLine, tab.cursorColumn));
			return;
		}
		if (matchesKey(data, "down")) {
			if (tab.matches.length > 0) this.jumpToMatch(nextMatchIndex(tab.matches, tab.cursorLine, tab.cursorColumn));
			return;
		}
		if (data.startsWith("\u001b")) return;
		const printable = [...data].filter((char) => char >= " " && char !== "\u007f").join("");
		if (!printable) return;
		tab.query += printable;
		this.updateMatches(tab, true);
	}

	private handlePickerInput(data: string): void {
		const picker = this.picker;
		if (!picker) return;

		// esc always goes one level up: file -> list -> close. Bouncing back into the file
		// here was confusing; the file is preselected, so enter reopens it.
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.finish();
			return;
		}
		if (matchesKey(data, "ctrl+w") || matchesKey(data, "shift+tab")) {
			this.openWorktreePicker();
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "ctrl+g")) {
			this.togglePickerFilter();
			return;
		}
		if (matchesKey(data, "enter")) {
			void this.activateSelectedPickerRow();
			return;
		}
		if (matchesKey(data, "right")) {
			this.expandOrDescendPicker();
			return;
		}
		if (matchesKey(data, "left")) {
			this.collapseOrAscendPicker();
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			picker.index = clamp(picker.index - 1, 0, Math.max(0, picker.rows.length - 1));
			return this.refresh();
		}
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			picker.index = clamp(picker.index + 1, 0, Math.max(0, picker.rows.length - 1));
			return this.refresh();
		}
		if (matchesKey(data, "pageUp")) {
			picker.index = clamp(picker.index - 10, 0, Math.max(0, picker.rows.length - 1));
			return this.refresh();
		}
		if (matchesKey(data, "pageDown")) {
			picker.index = clamp(picker.index + 10, 0, Math.max(0, picker.rows.length - 1));
			return this.refresh();
		}
		if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
			picker.query = [...picker.query].slice(0, -1).join("");
			this.refreshPicker();
			return this.refresh();
		}
		if (matchesKey(data, "ctrl+u")) {
			picker.query = "";
			this.refreshPicker();
			return this.refresh();
		}
		if (data.startsWith("\u001b")) return;
		const printable = [...data].filter((char) => char >= " " && char !== "\u007f").join("");
		if (!printable) return;
		picker.query += printable;
		this.refreshPicker();
		this.refresh();
	}

	private cycleTab(delta: number): void {
		if (this.tabs.length <= 1) return;
		this.active = (this.active + delta + this.tabs.length) % this.tabs.length;
		this.mode = "normal";
		this.refresh();
	}

	private async openLinkUnderCursor(): Promise<void> {
		const tab = this.activeTab();
		if (!tab) return;
		const lineText = tab.doc.plainLines[tab.cursorLine] ?? "";
		const link = linkAt(lineText, tab.cursorColumn) ?? findLinks(lineText)[0];
		if (!link) {
			this.setMessage("No path on this line");
			return;
		}
		if (link.kind === "url") {
			this.setMessage(`URL: ${link.text}`, "info", 4000);
			return;
		}
		const resolved = await resolvePathToken(link.text, {
			baseDir: dirname(tab.doc.absPath),
			root: tab.worktreeRoot ?? this.root,
		});
		if (!resolved) {
			this.setMessage(`No file matches ${link.text}`, "error", 3200);
			return;
		}
		const existingIndex = this.tabs.findIndex((candidate) => candidate.doc.absPath === resolved.path);
		if (existingIndex >= 0) {
			this.active = existingIndex;
			this.focusLine((resolved.line ?? 1) - 1, (resolved.column ?? 1) - 1);
			return;
		}
		await this.openPath(resolved.path, resolved.line, resolved.column);
	}

	private showPicker(focus?: string): void {
		if (this.picker) return;
		this.openPicker({ root: this.root, focus });
	}

	/** Recompute gutter markers in the background; stale results are dropped. */
	private refreshChanges(tab: TabState, status?: LineChangeStatusHint): void {
		const seq = (tab.changesSeq ?? 0) + 1;
		tab.changesSeq = seq;
		this.loadChanges(tab.doc.absPath, tab.doc.plainLines.length, status).then(
			(changes) => {
				if (this.disposed || seq !== tab.changesSeq || !this.tabs.includes(tab)) return;
				if (sameChanges(tab.changes, changes)) return;
				tab.changes = changes;
				if (tab === this.activeTab()) this.scheduleRefresh();
			},
			() => {},
		);
	}

	private jumpToChange(direction: 1 | -1): void {
		const tab = this.activeTab();
		const starts = tab?.changes?.starts;
		if (!tab || !starts || starts.length === 0) {
			this.setMessage("No git changes in this file");
			return;
		}
		let target: number | undefined;
		if (direction > 0) target = starts.find((start) => start > tab.cursorLine);
		else for (const start of starts) if (start < tab.cursorLine) target = start;
		if (target === undefined) {
			this.setMessage(direction > 0 ? "No more changes below" : "No more changes above");
			return;
		}
		this.focusLine(target, 0);
	}

	/** Open the switcher at once from the known list; git refreshes it in the background. */
	private openWorktreePicker(): void {
		if (this.worktreePicker || this.disposed) return;
		const current = this.resolveCurrentWorktree();
		this.message = null;
		this.worktreePicker = {
			worktrees: this.worktrees,
			filtered: [...this.worktrees],
			query: "",
			index: current ? Math.max(0, this.worktrees.indexOf(current)) : 0,
			top: 0,
			loading: true,
			touched: false,
		};
		this.refresh();
		this.refreshWorktrees({ counts: true });
	}

	private closeWorktreePicker(): void {
		this.worktreePicker = null;
		if (this.picker || this.tabs.length > 0) this.refresh();
		else this.finish();
	}

	private refreshWorktrees(options: { counts: boolean; force?: boolean }): void {
		const seq = ++this.worktreeSeq;
		this.loadWorktrees(this.root).then(
			(list) => {
				if (this.disposed || seq !== this.worktreeSeq) return;
				this.applyWorktrees(list);
				if (options.counts && this.worktreePicker) this.loadWorktreeCounts(list, options.force ?? false);
			},
			() => {
				if (this.disposed || seq !== this.worktreeSeq || !this.worktreePicker) return;
				this.worktreePicker.loading = false;
				this.setMessage("Could not list git worktrees", "error");
			},
		);
	}

	private applyWorktrees(list: GitWorktree[]): void {
		// Keep the last known counts so badges do not blink while fresh counts load.
		const previous = new Map(this.worktrees.map((wt) => [wt.path, wt.changedCount]));
		for (const wt of list) {
			wt.changedCount ??= previous.get(wt.path) ?? cachedWorktreeChanges(wt.path);
		}
		this.worktrees = list;

		if (this.picker) {
			this.picker.worktrees = list;
			this.picker.currentWorktree = this.resolveCurrentWorktree(list, this.picker.root);
		}

		const wp = this.worktreePicker;
		if (wp) {
			if (list.length === 0) {
				this.closeWorktreePicker();
				this.setMessage("No git worktrees found");
				return;
			}
			const selectedPath = wp.touched ? wp.filtered[wp.index]?.path : this.resolveCurrentWorktree(list)?.path;
			wp.worktrees = list;
			wp.loading = false;
			this.refreshWorktreePicker(false);
			if (selectedPath) {
				const index = wp.filtered.findIndex((wt) => wt.path === selectedPath);
				if (index >= 0) wp.index = index;
			}
		}
		this.scheduleRefresh();
	}

	/** Fill change counts progressively (throttled, cached, lock-free in countWorktreeChanges). */
	private loadWorktreeCounts(list: readonly GitWorktree[], force: boolean): void {
		const current = this.resolveCurrentWorktree(list);
		const ordered = current ? [current, ...list.filter((wt) => wt !== current)] : [...list];
		for (const wt of ordered) {
			this.countChanges(wt.path, { force }).then(
				(count) => {
					if (this.disposed || count === undefined) return;
					const target = this.worktrees.find((candidate) => candidate.path === wt.path);
					if (!target || target.changedCount === count) return;
					target.changedCount = count;
					if (this.worktreePicker) this.scheduleRefresh();
				},
				() => {},
			);
		}
	}

	private refreshWorktreePicker(resetTop = true): void {
		const wp = this.worktreePicker;
		if (!wp) return;
		const query = wp.query.trim();
		wp.filtered = query
			? fuzzyFilter(wp.worktrees, query, (wt) => `${worktreeLabel(wt)} ${basename(wt.path)}`)
			: [...wp.worktrees];
		wp.index = clamp(wp.index, 0, Math.max(0, wp.filtered.length - 1));
		if (resetTop) wp.top = 0;
	}

	/** Switch synchronously: the picker for the target worktree is interactive immediately. */
	private switchToWorktree(worktree: GitWorktree): void {
		if (this.disposed) return;
		this.root = worktree.path;
		this.openPicker({ root: worktree.path });
	}

	private moveWorktreeSelection(wp: WorktreePickerState, delta: number): void {
		wp.touched = true;
		wp.index = clamp(wp.index + delta, 0, Math.max(0, wp.filtered.length - 1));
		this.refresh();
	}

	private handleWorktreePickerInput(data: string): void {
		const wp = this.worktreePicker;
		if (!wp) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+w")) {
			this.closeWorktreePicker();
			return;
		}
		if (matchesKey(data, "enter")) {
			const selected = wp.filtered[wp.index];
			if (selected) this.switchToWorktree(selected);
			return;
		}
		if (matchesKey(data, "ctrl+r")) {
			wp.loading = true;
			this.refreshWorktrees({ counts: true, force: true });
			this.refresh();
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) return this.moveWorktreeSelection(wp, -1);
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) return this.moveWorktreeSelection(wp, 1);
		if (matchesKey(data, "pageUp")) return this.moveWorktreeSelection(wp, -10);
		if (matchesKey(data, "pageDown")) return this.moveWorktreeSelection(wp, 10);
		if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
			wp.query = [...wp.query].slice(0, -1).join("");
			wp.touched = true;
			this.refreshWorktreePicker();
			return this.refresh();
		}
		if (matchesKey(data, "ctrl+u")) {
			wp.query = "";
			this.refreshWorktreePicker();
			return this.refresh();
		}
		if (data.startsWith("\u001b")) return;
		const printable = [...data].filter((char) => char >= " " && char !== "\u007f").join("");
		if (!printable) return;
		wp.query += printable;
		wp.touched = true;
		this.refreshWorktreePicker();
		this.refresh();
	}

	private finish(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.dispose();
		this.done(null);
	}

	private toggleLayout(): void {
		if (this.picker || this.disposed) return;
		const snapshot: ViewerSnapshot = {
			toggleLayout: true,
			layout: this.layout,
			root: this.root,
			worktrees: this.worktrees,
			active: this.active,
			tabs: this.tabs.map((tab) => ({
				doc: tab.doc,
				relPath: tab.relPath,
				worktreeLabel: tab.worktreeLabel,
				worktreeRoot: tab.worktreeRoot,
				line: tab.cursorLine + 1,
				column: tab.cursorColumn + 1,
				wrapped: tab.wrapped,
				changes: tab.changes,
				scrollFraction:
					tab.layout && tab.layout.totalRows > 0
						? clamp(tab.topRow / tab.layout.totalRows, 0, 1)
						: undefined,
			})),
		};
		this.dispose();
		this.done(snapshot);
	}

	// -------------------------------------------------------------- mouse

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.disposed) return undefined;
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta === 0) return undefined;
			if (this.worktreePicker) {
				this.worktreePicker.touched = true;
				this.worktreePicker.index = clamp(
					this.worktreePicker.index + (delta > 0 ? WHEEL_LINES : -WHEEL_LINES),
					0,
					Math.max(0, this.worktreePicker.filtered.length - 1),
				);
				this.refresh();
			} else if (this.picker) {
				this.picker.index = clamp(
					this.picker.index + (delta > 0 ? WHEEL_LINES : -WHEEL_LINES),
					0,
					Math.max(0, this.picker.rows.length - 1),
				);
				this.refresh();
			} else if (this.mode === "help") {
				this.helpScroll = Math.max(0, this.helpScroll + (delta > 0 ? 1 : -1));
				this.refresh();
			} else {
				this.scrollBy(delta > 0 ? WHEEL_LINES : -WHEEL_LINES);
			}
			return { handled: true, focus: true, render: true };
		}

		const localX = event.x - (this.layout === "sidebar" ? 1 : 0);

		if (event.type === "drag" || event.type === "release") return this.handleDrag(event, localX);
		if (event.type !== "press" && event.type !== "click") return undefined;

		if (event.y === 0 && !this.picker && !this.worktreePicker) {
			const box = this.tabBoxes.find((candidate) => localX >= candidate.start && localX < candidate.end);
			if (box) {
				if (box.closeStart !== undefined && localX >= box.closeStart) {
					void this.closeTab(box.index);
				} else {
					this.active = box.index;
					this.mode = "normal";
					this.refresh();
				}
				return { handled: true, focus: true, render: true };
			}
		}

		if (this.worktreePicker) {
			const row = event.y - 2;
			if (row >= 0 && row < this.lastContentHeight) {
				const index = this.worktreePicker.top + row;
				const selected = this.worktreePicker.filtered[index];
				if (selected) {
					this.worktreePicker.index = index;
					this.worktreePicker.touched = true;
					if (event.type === "click") this.switchToWorktree(selected);
					this.refresh();
					return { handled: true, focus: true, render: true };
				}
			}
			return { handled: true, focus: true, render: true };
		}

		if (this.picker) {
			const row = event.y - 2;
			if (row >= 0 && row < this.lastContentHeight) {
				const index = this.picker.top + row;
				if (index < this.picker.rows.length) {
					this.picker.index = index;
					if (event.type === "click") void this.activateSelectedPickerRow();
					this.refresh();
					return { handled: true, focus: true, render: true };
				}
			}
			return { handled: true, focus: true, render: true };
		}

		if (this.mode === "help") return { handled: true, focus: true };
		const tab = this.activeTab();
		const position = tab ? this.documentPosition(tab, localX, event.y, false) : undefined;
		if (!tab || !position) return { handled: true, focus: true };

		if (event.type === "click") {
			// The press already placed the cursor; a click that ends a drag must keep the selection.
			this.dragMoved = false;
			return { handled: true, focus: true };
		}
		if (event.shift) {
			if (this.mode !== "select") this.startSelection(tab, false);
		} else if (this.mode === "select") {
			this.endSelection(tab);
		}
		this.setCursor(tab, position);
		this.dragAnchor = event.shift ? null : position;
		this.dragMoved = false;
		return { capture: true, focus: true, render: true };
	}

	private handleDrag(event: TuiMouseEvent, localX: number): TuiMouseEventResult | undefined {
		const anchor = this.dragAnchor;
		const tab = this.activeTab();
		if (!anchor || !tab || this.picker || this.worktreePicker) return undefined;
		if (event.type === "release") {
			this.dragAnchor = null;
			return { handled: true };
		}
		// Dragging past the top/bottom edge scrolls one row per event.
		const row = event.y - this.lastContentTop;
		if (row < 0) tab.topRow = Math.max(0, tab.topRow - 1);
		else if (row >= this.lastContentHeight) tab.topRow = Math.min(this.maxTopRow(tab), tab.topRow + 1);
		const position = this.documentPosition(tab, localX, event.y, true);
		if (!position) return { handled: true };
		if (!this.dragMoved && (position.line !== anchor.line || position.column !== anchor.column)) {
			this.dragMoved = true;
			this.mode = "select";
			tab.markLine = anchor.line;
			tab.markColumn = anchor.column;
			tab.linewise = false;
		}
		this.setCursor(tab, position);
		return { handled: true, render: true };
	}

	/** Document line/column under a mouse position; `clampRows` snaps rows outside the view to its edge. */
	private documentPosition(
		tab: TabState,
		localX: number,
		y: number,
		clampRows: boolean,
	): { line: number; column: number } | undefined {
		let row = y - this.lastContentTop;
		if (row < 0 || row >= this.lastContentHeight) {
			if (!clampRows) return undefined;
			row = clamp(row, 0, this.lastContentHeight - 1);
		}
		const layout = this.ensureLayout(tab);
		const target = rowToLine(layout, Math.min(tab.topRow + row, Math.max(0, layout.totalRows - 1)));
		const segment = layout.segments[target.line]?.[target.segment] ?? { start: 0, end: 0 };
		const offset = Math.max(0, localX - this.lastGutterWidth);
		const column = tab.wrapped ? segment.start + offset : this.lastTopColumn + offset;
		return { line: target.line, column: clampColumn(layout, target.line, column) };
	}

	private setCursor(tab: TabState, position: { line: number; column: number }): void {
		tab.cursorLine = position.line;
		tab.cursorColumn = position.column;
		tab.wantColumn = position.column;
		this.refresh();
	}

	// ------------------------------------------------------------- render

	invalidate(): void {
		this.cachedVersion = -1;
		for (const tab of this.tabs) {
			tab.highlighted = null;
			tab.layout = null;
		}
		this.refresh();
	}

	render(width: number): readonly string[] {
		const height = Math.max(1, this.tui.terminal.rows);
		if (this.cachedLines.length > 0 && this.cachedWidth === width && this.cachedHeight === height && this.cachedVersion === this.version) {
			return this.cachedLines;
		}

		const inset = this.layout === "sidebar" ? 1 : 0;
		const innerWidth = Math.max(1, width - inset);
		this.cachedWidth = width;
		this.cachedHeight = height;
		this.cachedVersion = this.version;
		this.tabBoxes = [];

		const lines = this.worktreePicker
			? this.renderWorktreePicker(innerWidth, height)
			: this.picker
				? this.renderPicker(innerWidth, height)
				: this.renderDocument(innerWidth, height);
		const padded: string[] = [];
		for (let index = 0; index < height; index++) {
			const text = truncateToWidth(padRight(lines[index] ?? "", innerWidth), innerWidth);
			padded.push(inset > 0 ? truncateToWidth(this.theme.fg("borderMuted", "│") + text, width) : text);
		}
		this.cachedLines = padded;
		return padded;
	}

	private renderDocument(width: number, height: number): string[] {
		const tab = this.activeTab();
		if (!tab) return [this.theme.fg("dim", "No file open")];
		if (tab.doc.error) return [this.renderHeader(width, tab), "", this.theme.fg("error", tab.doc.error)];
		if (this.mode === "help") return this.renderHelp(width, height);
		if (tab.stale) {
			// Changed on disk while hidden: refresh now that it is visible (async, repaints when done).
			tab.stale = false;
			void this.reloadTab(tab, true);
		}

		this.lastContentWidth = width;
		this.lastGutterWidth = this.gutterWidthFor(tab);
		this.ensureLayout(tab);

		const footer = this.renderFooter(width, tab);
		const rule = this.renderRule(width, tab);
		const chrome = 1 + 1 + 1;
		const contentHeight = Math.max(1, height - chrome);
		this.lastContentHeight = contentHeight;

		const header = this.renderHeader(width, tab);
		const content = this.renderContent(width, contentHeight, tab);
		const lines = [header, ...content, rule, footer];
		this.lastContentTop = 1;
		return lines;
	}

	private renderHeader(width: number, active: TabState): string {
		const tabs = this.tabs.length > 0 ? this.tabs : [active];
		const labels = tabs.map((tab) => ({ tab, label: ` ${tabLabel(tab, this.tabs)} ` }));

		const available = Math.max(1, width - 2);
		const boxes: Array<{ start: number; end: number; closeStart?: number; index: number }> = [];
		const parts: string[] = [];
		let used = 0;
		let hiddenLeft = false;
		let hiddenRight = false;

		const activeIndex = Math.max(0, tabs.indexOf(active));
		const order: number[] = [];
		for (let offset = 0; offset < tabs.length; offset++) {
			order.push(activeIndex + offset, activeIndex - offset);
		}
		const visible = new Set<number>([activeIndex]);
		const labelWidth = (index: number) => visibleWidth(labels[index]?.label ?? "") + (index === activeIndex ? 3 : 2);
		used = labelWidth(activeIndex);
		let changed = true;
		while (changed) {
			changed = false;
			for (const index of order) {
				if (index < 0 || index >= tabs.length || visible.has(index)) continue;
				const extra = labelWidth(index);
				if (used + extra + 2 <= available) {
					visible.add(index);
					used += extra;
					changed = true;
				}
			}
		}
		const minVisible = Math.min(...visible);
		const maxVisible = Math.max(...visible);
		hiddenLeft = minVisible > 0;
		hiddenRight = maxVisible < tabs.length - 1;
		if (hiddenLeft) used += 2;
		if (hiddenRight) used += 2;

		if (hiddenLeft) parts.push(this.theme.fg("dim", "‹ "));
		let column = hiddenLeft ? 2 : 0;
		for (let index = 0; index < tabs.length; index++) {
			if (!visible.has(index)) continue;
			const item = labels[index];
			const tab = item?.tab;
			if (!item || !tab) continue;
			const isActive = tab === active;
			const label = isActive ? this.theme.bg("selectedBg", this.theme.bold(item.label)) : this.theme.fg("muted", item.label);
			const close = isActive ? this.theme.fg("dim", " × ") : this.theme.fg("dim", "  ");
			const text = label + close;
			const widthUsed = visibleWidth(text);
			const closeStart = isActive ? column + visibleWidth(label) : undefined;
			boxes.push({ start: column, end: column + widthUsed, closeStart, index });
			parts.push(text);
			column += widthUsed;
		}
		this.tabBoxes = boxes;
		if (hiddenRight) parts.push(this.theme.fg("dim", " ›"));

		const right =
			this.worktrees.length > 1 && active.worktreeLabel
				? `[${active.worktreeLabel}] ${active.relPath}`
				: this.relativePath(active.doc.absPath);
		const rightText = this.theme.fg("dim", ` ${right} `);
		const header = parts.join("");
		const remaining = width - visibleWidth(header) - visibleWidth(rightText);
		return truncateToWidth(header + (remaining >= 2 ? " ".repeat(remaining) : "") + (remaining >= 2 ? rightText : ""), width);
	}

	private renderRule(width: number, tab: TabState): string {
		const layout = this.ensureLayout(tab);
		const cursorRow = positionToRow(layout, tab.cursorLine, tab.cursorColumn);
		const percent = layout.totalRows <= 1 ? 100 : Math.round((cursorRow / Math.max(1, layout.totalRows - 1)) * 100);
		const left = this.theme.fg("dim", ` ln ${tab.cursorLine + 1}, col ${tab.cursorColumn + 1} `) + this.changeSummary(tab);
		const right = ` ${percent}% `;
		const fill = Math.max(0, width - visibleWidth(left) - visibleWidth(right));
		return left + this.theme.fg("borderMuted", "─".repeat(fill)) + this.theme.fg("dim", right);
	}

	/** "+3 ~1 −2 " for the rule line; empty for clean files. */
	private changeSummary(tab: TabState): string {
		const changes = tab.changes;
		if (!changes) return "";
		const parts: string[] = [];
		if (changes.added > 0) parts.push(this.theme.fg("toolDiffAdded", `+${changes.added}`));
		if (changes.modified > 0) parts.push(this.theme.fg("warning", `~${changes.modified}`));
		if (changes.deleted > 0) parts.push(this.theme.fg("toolDiffRemoved", `−${changes.deleted}`));
		return parts.length > 0 ? `${parts.join(" ")} ` : "";
	}

	private changeKindAt(tab: TabState, line: number): LineChangeKind | undefined {
		const changes = tab.changes;
		if (!changes) return undefined;
		return changes.wholeFile ? "added" : changes.lines.get(line);
	}

	/** One gutter cell: a bar for added/modified lines, a tick where lines were deleted. */
	private gutterMarker(tab: TabState, line: number, segment: number, kind: LineChangeKind | undefined): string {
		if (kind) return this.theme.fg(changeColor(kind), "▎");
		const changes = tab.changes;
		if (segment === 0 && changes) {
			if (changes.deletions.has(line)) return this.theme.fg("toolDiffRemoved", "▁");
			if (line === 0 && changes.deletions.has(-1)) return this.theme.fg("toolDiffRemoved", "▔");
		}
		return " ";
	}

	private renderFooter(width: number, tab: TabState): string {
		if (this.message && Date.now() < this.message.until) {
			const color = this.message.kind === "error" ? "error" : "accent";
			return truncateToWidth(` ${this.theme.fg(color, this.message.text)}`, width);
		}
		if (this.mode === "find") {
			const position = tab.matches.length > 0 ? `${tab.matchIndex + 1}/${tab.matches.length}` : "0/0";
			const left = ` ${this.theme.fg("accent", "/")}${tab.query}${renderFakeCursor(" ")}`;
			const right = ` ${this.theme.fg("muted", position)} ${this.theme.fg("dim", "· enter next · esc close")}`;
			const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
			return truncateToWidth(left + " ".repeat(gap) + right, width);
		}
		if (this.mode === "select") {
			const range = this.selectionRange(tab);
			const lines = range.toLine - range.fromLine + 1;
			const lineCount = `${lines} ${lines === 1 ? "line" : "lines"}`;
			const count = lines === 1 && !tab.linewise ? `${Math.max(0, range.toColumn - range.fromColumn)} chars` : lineCount;
			const hints = this.renderHints(width, SELECT_HINTS);
			const right = this.theme.fg("muted", ` ${count} `);
			const gap = Math.max(1, width - visibleWidth(hints) - visibleWidth(right));
			return truncateToWidth(hints + " ".repeat(gap) + right, width);
		}
		const hints = this.renderHints(
			width,
			NORMAL_HINTS.map(([key, label]): [string, string] => {
				if (key !== "z") return [key, label];
				return [key, this.layout === "sidebar" ? "full" : "side"];
			}),
		);
		const meta = `${tab.doc.language ?? "text"} · ${formatCount(tab.doc.lines.length)} lines${tab.wrapped ? " · wrap" : ""}`;
		const right = this.theme.fg("dim", ` ${meta} `);
		const available = width - visibleWidth(hints) - 2;
		if (available < visibleWidth(meta) + 2) return hints;
		const gap = Math.max(1, width - visibleWidth(hints) - visibleWidth(right));
		return truncateToWidth(hints + " ".repeat(gap) + right, width);
	}

	private renderHints(width: number, hints: ReadonlyArray<[string, string]>): string {
		let out = " ";
		hints.forEach(([keys, description], index) => {
			if (index > 0) out += this.theme.fg("dim", " · ");
			out += this.theme.fg("muted", keys);
			out += this.theme.fg("dim", ` ${description}`);
		});
		return truncateToWidth(out, width);
	}

	private renderContent(width: number, height: number, tab: TabState): string[] {
		const layout = this.ensureLayout(tab);
		const gutterWidth = this.gutterWidthFor(tab);
		const textWidth = Math.max(1, width - gutterWidth);
		const highlighted = this.ensureHighlight(tab);
		const digits = Math.max(3, String(Math.max(1, tab.doc.lines.length)).length);

		this.lastContentWidth = width;
		this.lastGutterWidth = gutterWidth;
		tab.topColumn = tab.wrapped ? 0 : clamp(tab.topColumn, 0, Math.max(0, layout.maxWidth - textWidth));
		this.lastTopColumn = tab.topColumn;

		if (tab.pendingScrollFraction !== undefined) {
			tab.topRow = Math.round(tab.pendingScrollFraction * layout.totalRows);
			tab.pendingScrollFraction = undefined;
		}
		const maxTop = Math.max(0, layout.totalRows - height);
		tab.topRow = clamp(tab.topRow, 0, maxTop);

		const matchesByLine = new Map<number, SearchMatch[]>();
		for (const match of tab.matches) {
			const lineMatches = matchesByLine.get(match.line);
			if (lineMatches) lineMatches.push(match);
			else matchesByLine.set(match.line, [match]);
		}

		const rows: string[] = [];
		for (let index = 0; index < height; index++) {
			const rowIndex = tab.topRow + index;
			if (rowIndex >= layout.totalRows || layout.lines.length === 0) {
				rows.push(this.theme.fg("dim", "~") + " ".repeat(Math.max(0, width - 1)));
				continue;
			}

			const { line, segment } = rowToLine(layout, rowIndex);
			const segmentRange = layout.segments[line]?.[segment] ?? { start: 0, end: lineWidth(layout, line) };
			const localStart = tab.wrapped ? segmentRange.start : tab.topColumn;
			const localWidth = tab.wrapped ? segmentRange.end - segmentRange.start : textWidth;
			const styled = highlighted[line] ?? "";
			let text = sliceByColumn(styled, localStart, Math.max(0, localWidth), true);
			text = padRight(text, textWidth);

			const ranges: PaintRange[] = [];
			const currentLine = line === tab.cursorLine;
			const changeKind = this.changeKindAt(tab, line);

			// Tint changed lines; skipped for brand-new files where every line would be tinted.
			if (changeKind && this.diffTint && !tab.changes?.wholeFile) {
				ranges.push({ start: 0, end: textWidth, ansi: this.theme.getBgAnsi("toolSuccessBg") });
			}
			if (currentLine) {
				ranges.push({ start: 0, end: textWidth, ansi: this.theme.getBgAnsi("toolPendingBg") });
			}

			const selection = this.selectionColumnsForLine(tab, line);
			if (selection && this.mode === "select") {
				const start = Math.max(0, selection.start - localStart);
				const end = Math.min(localWidth, selection.end - localStart);
				if (end > start) ranges.push({ start, end, ansi: this.theme.getBgAnsi("selectedBg") });
			}

			const lineMatches = matchesByLine.get(line);
			if (lineMatches) {
				const current = tab.matches[tab.matchIndex];
				for (const match of lineMatches) {
					const start = Math.max(0, match.start - localStart);
					const end = Math.min(localWidth, match.end - localStart);
					if (end <= start) continue;
					const isCurrent = current !== undefined && current.line === match.line && current.start === match.start && current.end === match.end;
					ranges.push({ start, end, ansi: isCurrent ? "\u001b[7m" : this.theme.getBgAnsi("searchMatchBg") });
				}
			}

			if ((this.mode === "select" || this.mode === "normal") && currentLine) {
				const column = tab.cursorColumn - localStart;
				if (column >= 0 && column < textWidth) ranges.push({ start: column, end: column + 1, ansi: "\u001b[7m" });
			}

			text = applyPaint(text, textWidth, ranges);

			const number = segment === 0 ? String(line + 1).padStart(digits, " ") : " ".repeat(digits);
			const gutterStyle = segment === 0 && currentLine ? "accent" : changeColor(changeKind);
			// The marker takes the separator column, so the gutter width (and layout) is unchanged.
			const gutter = this.theme.fg(gutterStyle, number) + this.gutterMarker(tab, line, segment, changeKind);
			rows.push(gutter + text);
		}
		return rows;
	}

	private renderHelp(width: number, height: number): string[] {
		const tab = this.activeTab();
		const header = tab ? this.renderHeader(width, tab) : this.theme.fg("accent", " File viewer ");
		const rows = height - 2;
		const content: string[] = [];
		const maxScroll = Math.max(0, HELP_LINES.length - rows);
		this.helpScroll = clamp(this.helpScroll, 0, maxScroll);
		for (let index = 0; index < rows; index++) {
			const item = HELP_LINES[this.helpScroll + index];
			if (!item) {
				content.push("");
				continue;
			}
			const key = item[0].padEnd(18, " ");
			content.push(` ${this.theme.fg("accent", key)}${this.theme.fg("dim", item[1])}`);
		}
		const footer = this.renderHints(width, [["?", "close"], ["↑/↓", "scroll"]]);
		return [header, ...content, footer];
	}

	private renderGitBadge(status: GitFileStatus | undefined): string {
		if (!status) return "";
		switch (status) {
			case "M":
				return this.theme.fg("warning", "M");
			case "A":
			case "?":
				return this.theme.fg("success", status);
			case "R":
				return this.theme.fg("accent", "R");
			case "U":
				return this.theme.fg("error", "U");
		}
	}

	private renderPicker(width: number, height: number): string[] {
		const picker = this.picker;
		if (!picker) return [];
		const changedLabel = `Changed:${picker.changedEntries.length}`;
		const allLabel = `All:${picker.entries.length}`;
		const filterStatus =
			picker.filter === "changed"
				? `${this.theme.fg("warning", this.theme.bold(changedLabel))} ${this.theme.fg("dim", allLabel)}`
				: `${this.theme.fg("dim", changedLabel)} ${this.theme.fg("accent", this.theme.bold(allLabel))}`;
		const wtBadge =
			picker.worktrees.length > 1 && picker.currentWorktree
				? this.theme.fg("accent", ` ⎇ ${worktreeLabel(picker.currentWorktree)}`)
				: "";
		const headerLeft =
			this.theme.bg("selectedBg", this.theme.bold(" Open file ")) + wtBadge + this.theme.fg("dim", `  ${picker.root}`);
		const headerRight = ` ${filterStatus} `;
		const headerRightWidth = visibleWidth(headerRight);
		const truncatedHeaderLeft = truncateToWidth(headerLeft, Math.max(1, width - headerRightWidth - 1), "…", true);
		const headerGap = Math.max(1, width - visibleWidth(truncatedHeaderLeft) - headerRightWidth);
		const header = truncateToWidth(truncatedHeaderLeft + " ".repeat(headerGap) + headerRight, width);

		const query = ` ${this.theme.fg("accent", ">")} ${picker.query}${renderFakeCursor(" ")}`;
		const position = picker.rows.length > 0 ? `${picker.index + 1}/${picker.rows.length}` : "0/0";
		const right = this.theme.fg("dim", ` ${position} `);
		const gap = Math.max(1, width - visibleWidth(query) - visibleWidth(right));
		const queryLine = truncateToWidth(query + " ".repeat(gap) + right, width);

		const listHeight = Math.max(1, height - 3);
		const rows: string[] = [];
		const isSearching = picker.query.trim() !== "";
		if (picker.rows.length === 0) {
			let emptyText = " No files found";
			if (picker.loading) {
				emptyText = Date.now() - picker.loadingSince >= LOADING_HINT_DELAY_MS ? " Loading files…" : "";
			} else if (isSearching) emptyText = ` No files match "${picker.query}"`;
			else if (picker.filter === "changed") emptyText = " No changed or new files — press Tab for all files";
			rows.push(this.theme.fg("dim", emptyText));
		}
		if (picker.index < picker.top) picker.top = picker.index;
		if (picker.index >= picker.top + listHeight) picker.top = picker.index - listHeight + 1;
		picker.top = clamp(picker.top, 0, Math.max(0, picker.rows.length - listHeight));

		for (let index = 0; index < listHeight; index++) {
			const row = picker.rows[picker.top + index];
			if (!row) continue;
			const selected = picker.top + index === picker.index;
			const cursor = selected ? "›" : " ";
			let left: string;
			let badge = "";

			if (isSearching) {
				const slash = row.relPath.lastIndexOf("/");
				const directory = slash >= 0 ? row.relPath.slice(0, slash + 1) : "";
				const name = slash >= 0 ? row.relPath.slice(slash + 1) : row.relPath;
				left = ` ${cursor} ${this.theme.fg("dim", directory)}${selected ? this.theme.bold(name) : name}`;
				badge = this.renderGitBadge(row.gitStatus);
			} else if (row.kind === "dir") {
				const indent = "  ".repeat(row.depth);
				const arrow = row.isExpanded ? "▾" : "▸";
				const dirLabel = `${row.name}/`;
				const styledLabel = selected ? this.theme.bold(this.theme.fg("accent", dirLabel)) : this.theme.fg("muted", dirLabel);
				left = ` ${cursor} ${indent}${this.theme.fg("dim", arrow)} ${styledLabel}`;
				badge = row.hasChanges ? this.theme.fg("warning", "●") : "";
			} else {
				const indent = "  ".repeat(row.depth);
				left = ` ${cursor} ${indent}  ${selected ? this.theme.bold(row.name) : row.name}`;
				badge = this.renderGitBadge(row.gitStatus);
			}

			const rightBadge = badge ? ` ${badge} ` : "";
			const rightWidth = visibleWidth(rightBadge);
			const leftMax = Math.max(1, width - rightWidth);
			const leftPart = truncateToWidth(left, leftMax, "…", true);
			const fill = Math.max(0, width - visibleWidth(leftPart) - rightWidth);
			const line = leftPart + (rightBadge ? " ".repeat(fill) + rightBadge : "");
			rows.push(selected ? this.theme.bg("selectedBg", line) : line);
		}
		this.lastContentHeight = listHeight;
		const hasWorktrees = picker.worktrees.length > 1;
		const hints: Array<[string, string]> = isSearching
			? [
					["↑/↓", "move"],
					["enter", "open"],
					["tab", picker.filter === "changed" ? "all" : "changed"],
					...(hasWorktrees ? ([["^w", "wt"]] as Array<[string, string]>) : []),
					["esc", "close"],
				]
			: [
					["↑/↓", "move"],
					["←/→", "fold"],
					["enter", "open"],
					["tab", picker.filter === "changed" ? "all" : "changed"],
					...(hasWorktrees ? ([["^w", "wt"]] as Array<[string, string]>) : []),
					["esc", "close"],
				];
		const footer =
			this.message && Date.now() < this.message.until
				? truncateToWidth(
						` ${this.theme.fg(this.message.kind === "error" ? "error" : "accent", this.message.text)}`,
						width,
					)
				: this.renderHints(width, hints);
		return [header, queryLine, ...rows.slice(0, listHeight), footer];
	}

	private renderWorktreePicker(width: number, height: number): string[] {
		const wp = this.worktreePicker;
		if (!wp) return [];
		const headerLeft = this.theme.bg("selectedBg", this.theme.bold(" Worktrees ")) + this.theme.fg("dim", `  ${wp.worktrees.length} total${wp.loading ? " · refreshing…" : ""}`);
		const header = truncateToWidth(headerLeft, width, "…", true);

		const query = ` ${this.theme.fg("accent", ">")} ${wp.query}${renderFakeCursor(" ")}`;
		const position = wp.filtered.length > 0 ? `${wp.index + 1}/${wp.filtered.length}` : "0/0";
		const right = this.theme.fg("dim", ` ${position} `);
		const gap = Math.max(1, width - visibleWidth(query) - visibleWidth(right));
		const queryLine = truncateToWidth(query + " ".repeat(gap) + right, width);

		const listHeight = Math.max(1, height - 3);
		const rows: string[] = [];
		if (wp.filtered.length === 0) {
			const emptyText = wp.query.trim()
				? ` No worktrees match "${wp.query}"`
				: wp.loading
					? " Loading worktrees…"
					: " No git worktrees found";
			rows.push(this.theme.fg("dim", emptyText));
		}
		if (wp.index < wp.top) wp.top = wp.index;
		if (wp.index >= wp.top + listHeight) wp.top = wp.index - listHeight + 1;
		wp.top = clamp(wp.top, 0, Math.max(0, wp.filtered.length - listHeight));

		const mainPath = wp.worktrees.find((wt) => wt.isMain)?.path ?? wp.worktrees[0]?.path;
		const currentPath = this.resolveCurrentWorktree(wp.worktrees, this.root)?.path;

		for (let index = 0; index < listHeight; index++) {
			const wt = wp.filtered[wp.top + index];
			if (!wt) continue;
			const selected = wp.top + index === wp.index;
			const isCurrent = currentPath !== undefined ? wt.path === currentPath : Boolean(wt.isCurrent);
			const cursor = selected ? "›" : " ";
			const marker = isCurrent ? this.theme.fg("accent", "*") : " ";
			const label = worktreeLabel(wt);
			const styledLabel = selected
				? this.theme.bold(label)
				: isCurrent
					? this.theme.fg("accent", label)
					: label;
			const tags = `${wt.isMain ? " [main]" : ""}${wt.locked ? " [locked]" : ""}`;
			const pathText = formatWorktreePath(wt.path, mainPath);
			const left = ` ${cursor} ${marker} ${styledLabel}${tags ? this.theme.fg("dim", tags) : ""}  ${this.theme.fg("dim", pathText)}`;

			let badge = "";
			if (wt.changedCount !== undefined) {
				badge =
					wt.changedCount > 0
						? this.theme.fg("warning", `● ${wt.changedCount}`)
						: this.theme.fg("dim", "clean");
			}
			const rightBadge = badge ? ` ${badge} ` : "";
			const rightWidth = visibleWidth(rightBadge);
			const leftMax = Math.max(1, width - rightWidth);
			const leftPart = truncateToWidth(left, leftMax, "…", true);
			const fill = Math.max(0, width - visibleWidth(leftPart) - rightWidth);
			const line = leftPart + (rightBadge ? " ".repeat(fill) + rightBadge : "");
			rows.push(selected ? this.theme.bg("selectedBg", line) : line);
		}
		this.lastContentHeight = listHeight;
		const footer =
			this.message && Date.now() < this.message.until
				? truncateToWidth(
						` ${this.theme.fg(this.message.kind === "error" ? "error" : "accent", this.message.text)}`,
						width,
					)
				: this.renderHints(width, [
						["↑/↓", "move"],
						["enter", "switch"],
						["^r", "refresh"],
						["esc", "back"],
					]);
		return [header, queryLine, ...rows.slice(0, listHeight), footer];
	}

	// -------------------------------------------------------------- dispose

	dispose(): void {
		this.disposed = true;
		if (this.messageTimer) clearTimeout(this.messageTimer);
		this.messageTimer = null;
		for (const tab of this.tabs) this.disposeTab(tab);
	}
}
