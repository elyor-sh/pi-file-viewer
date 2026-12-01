/**
 * pi-file-viewer: a terminal file viewer for Pi, modeled on the Codex sidebar
 * document reader.
 *
 * Usage:
 *   /view                 fuzzy file picker (right-hand sidebar)
 *   /view path/to/file.ts open a file (supports :line and #Lline)
 *   /view some/directory  picker rooted at a directory
 *   /view --full [path]   open the full-screen layout instead of the sidebar
 */
import { stat } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import { fuzzyFilter, type AutocompleteItem, type OverlayOptions } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, loadDocument } from "./src/document.ts";
import { listProjectFiles, type FileEntry } from "./src/files.ts";
import { listGitWorktrees, resolveWorktreeMatch, worktreeLabel, type GitWorktree } from "./src/worktrees.ts";
import {
	parseViewerArgs,
	parseWidthOption,
	resolveViewerLayout,
	sidebarColumns,
	viewerLayoutFromEnv,
	type ViewerLayout,
} from "./src/layout-mode.ts";
import { parseLocation, resolvePathToken } from "./src/links.ts";
import { FileViewer, type ViewerPickerInit, type ViewerResult, type ViewerTabInit } from "./src/viewer.ts";

const COMPLETION_CACHE_MS = 15000;

let cachedCompletionRoot: string | undefined;
let cachedCompletionAt = 0;
let cachedCompletionEntries: FileEntry[] = [];

async function completionEntries(root: string): Promise<FileEntry[]> {
	if (cachedCompletionRoot === root && Date.now() - cachedCompletionAt < COMPLETION_CACHE_MS) {
		return cachedCompletionEntries;
	}
	cachedCompletionEntries = await listProjectFiles(root);
	cachedCompletionRoot = root;
	cachedCompletionAt = Date.now();
	return cachedCompletionEntries;
}

function parseCommandArgs(raw: string): { layout?: ViewerLayout; worktree?: string; path: string } {
	let value = raw.trim();
	let layout: ViewerLayout | undefined;
	let worktree: string | undefined;
	for (;;) {
		const layoutMatch = /^(--full|--fullscreen|--side|--sidebar)(?:\s+|$)/.exec(value);
		if (layoutMatch) {
			const parsed = parseViewerArgs(layoutMatch[1] ?? "");
			layout = parsed.layout ?? layout;
			value = value.slice(layoutMatch[0].length).trim();
			continue;
		}
		const wtMatch = /^(--wt|--worktree)(?:=(\S+)|\s+("[^"]*"|'[^']*'|\S+))(?:\s+|$)/.exec(value);
		if (wtMatch) {
			worktree = unquote(wtMatch[2] ?? wtMatch[3] ?? "");
			value = value.slice(wtMatch[0].length).trim();
			continue;
		}
		break;
	}
	return { layout, worktree, path: value };
}

function unquote(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length >= 2) {
		const first = trimmed[0];
		const last = trimmed[trimmed.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1);
	}
	return trimmed;
}

function displayPath(root: string, absPath: string): string {
	const rel = relative(root, absPath);
	if (!rel || rel.startsWith("..")) return absPath;
	return rel.split("\\").join("/");
}

/** Append a `path#L1-L9` reference to Pi's chat input, keeping what the user already typed. */
function appendToChatInput(ctx: ExtensionContext, reference: string): void {
	const current = ctx.ui.getEditorText();
	const separator = current && !/\s$/.test(current) ? " " : "";
	ctx.ui.setEditorText(`${current}${separator}${reference} `);
}

function viewerLimits(): { maxBytes: number; maxLines: number } {
	const maxBytes = Number(process.env.PI_FILE_VIEWER_MAX_BYTES);
	const maxLines = Number(process.env.PI_FILE_VIEWER_MAX_LINES);
	return {
		maxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES,
		maxLines: Number.isFinite(maxLines) && maxLines > 0 ? maxLines : DEFAULT_MAX_LINES,
	};
}

function overlayOptions(layout: ViewerLayout, columns: number): OverlayOptions {
	if (layout === "fullscreen") {
		return { anchor: "top-left", width: "100%", maxHeight: "100%" };
	}
	const width = parseWidthOption(process.env.PI_FILE_VIEWER_WIDTH) ?? sidebarColumns(columns);
	return { anchor: "top-right", width, maxHeight: "100%", margin: 0 };
}

const WORKTREE_COMPLETION_CACHE_MS = 5000;
let cachedWorktreeRoot: string | undefined;
let cachedWorktreeAt = 0;
let cachedWorktreeList: Promise<GitWorktree[]> | undefined;

/** `/view --wt` completion runs per keystroke: share one git call for a few seconds. */
function completionWorktrees(root: string): Promise<GitWorktree[]> {
	if (cachedWorktreeList && cachedWorktreeRoot === root && Date.now() - cachedWorktreeAt < WORKTREE_COMPLETION_CACHE_MS) {
		return cachedWorktreeList;
	}
	cachedWorktreeRoot = root;
	cachedWorktreeAt = Date.now();
	cachedWorktreeList = listGitWorktrees(root);
	return cachedWorktreeList;
}

/**
 * The picker lists files and worktrees itself, in the background, so the overlay
 * opens instantly instead of waiting for git.
 */
function pickerFor(directory: string, worktrees?: GitWorktree[]): ViewerPickerInit {
	return { root: directory, worktrees };
}

async function resolveInitialView(
	ctx: ExtensionContext,
	root: string,
	args: string,
	limits: { maxBytes: number; maxLines: number },
	worktrees?: GitWorktree[],
): Promise<{ tabs: ViewerTabInit[]; picker?: ViewerPickerInit } | undefined> {
	if (!args) return { tabs: [], picker: pickerFor(root, worktrees) };

	const parsed = parseLocation(args);
	if (!parsed) {
		ctx.ui.notify("Empty path", "warning");
		return undefined;
	}

	const direct = parsed.path.startsWith("~") ? undefined : resolve(root, parsed.path);
	const info = direct ? await stat(direct).catch(() => undefined) : undefined;
	if (direct && info?.isDirectory()) return { tabs: [], picker: pickerFor(direct, worktrees) };

	const resolved = await resolvePathToken(args, { baseDir: root, root });
	if (!resolved) {
		ctx.ui.notify(`File not found: ${parsed.path}`, "error");
		return undefined;
	}
	const doc = await loadDocument(resolved.path, { ...limits, tabWidth: 4 });
	if (doc.error || doc.binary) {
		ctx.ui.notify(
			doc.binary ? `Binary file: ${basename(resolved.path)}` : (doc.error ?? "Could not open file"),
			"error",
		);
		return undefined;
	}
	const currentWt = worktrees?.find((wt) => wt.isCurrent);
	return {
		tabs: [
			{
				doc,
				relPath: displayPath(root, resolved.path),
				worktreeLabel: worktrees && worktrees.length > 1 && currentWt ? worktreeLabel(currentWt) : undefined,
				worktreeRoot: currentWt?.path ?? root,
				line: resolved.line,
				column: resolved.column,
			},
		],
	};
}

async function openViewer(ctx: ExtensionContext, rawArgs: string): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		ctx.ui.notify("The file viewer requires interactive TUI mode", "warning");
		return;
	}

	let root = ctx.cwd;
	const limits = viewerLimits();
	const parsedArgs = parseCommandArgs(rawArgs);
	let worktrees: GitWorktree[] | undefined;
	if (parsedArgs.worktree) {
		const discovered = await listGitWorktrees(ctx.cwd);
		const match = resolveWorktreeMatch(discovered, parsedArgs.worktree);
		if (!match) {
			ctx.ui.notify(`Worktree not found: ${parsedArgs.worktree}`, "error");
			return;
		}
		root = match.path;
		worktrees = discovered.map((wt) => ({
			...wt,
			isCurrent: wt.path === match.path,
		}));
	}
	const initial = await resolveInitialView(ctx, root, unquote(parsedArgs.path), limits, worktrees);
	if (!initial) return;
	worktrees = initial.picker?.worktrees ?? worktrees;

	let requested: ViewerLayout = parsedArgs.layout ?? viewerLayoutFromEnv(process.env.PI_FILE_VIEWER_LAYOUT) ?? "sidebar";
	let tabs = initial.tabs;
	let picker = initial.picker;
	let active: number | undefined;
	let columns = process.stdout.columns ?? 120;

	for (;;) {
		const result = await ctx.ui.custom<ViewerResult>(
			(tui, _theme, keybindings, done) => {
				columns = tui.terminal.columns;
				return new FileViewer({
					tui,
					getTheme: () => ctx.ui.theme,
					keybindings,
					done,
					root,
					worktrees,
					layout: resolveViewerLayout(requested, columns),
					active,
					tabs,
					picker,
					referenceRoot: ctx.cwd,
					onReference: (reference) => appendToChatInput(ctx, reference),
					...limits,
				});
			},
			{
				overlay: true,
				overlayOptions: () => overlayOptions(resolveViewerLayout(requested, columns), columns),
			},
		);

		if (!result?.toggleLayout) break;
		root = result.root;
		worktrees = result.worktrees;
		tabs = result.tabs;
		active = result.active;
		picker = undefined;
		requested = result.layout === "sidebar" ? "fullscreen" : "sidebar";
	}
}

export default function fileViewerExtension(pi: ExtensionAPI): void {
	pi.registerCommand("view", {
		description: "Open the terminal file viewer (right sidebar; --full for fullscreen; --wt <worktree>)",
		getArgumentCompletions: async (prefix: string): Promise<AutocompleteItem[] | null> => {
			const root = process.cwd();
			const wtPrefix = /^((?:--wt|--worktree)\s+)(.*)$/.exec(prefix.trimStart());
			if (wtPrefix) {
				const flag = wtPrefix[1] ?? "--wt ";
				const wtQuery = (wtPrefix[2] ?? "").trim();
				const worktrees = await completionWorktrees(root);
				if (worktrees.length === 0) return null;
				const filteredWt = wtQuery
					? fuzzyFilter(worktrees, wtQuery, (wt) => `${worktreeLabel(wt)} ${wt.path}`)
					: worktrees;
				const items = filteredWt.slice(0, 50).map((wt) => {
					const label = worktreeLabel(wt);
					const arg = label.includes(" ") ? `"${label}"` : label;
					return {
						value: `${flag}${arg}`,
						label,
						description: wt.path,
						justification: "left" as const,
					};
				});
				return items.length > 0 ? items : null;
			}
			let entries: FileEntry[];
			try {
				entries = await completionEntries(root);
			} catch {
				return null;
			}
			const query = prefix.trim();
			const filtered = query ? fuzzyFilter(entries, query, (entry) => entry.relPath) : entries;
			const items = filtered.slice(0, 50).map((entry) => ({
				value: entry.relPath.includes(" ") ? `"${entry.relPath}"` : entry.relPath,
				label: entry.relPath,
				justification: "left" as const,
			}));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			await openViewer(ctx, args);
		},
	});

	pi.registerShortcut("ctrl+shift+o", {
		description: "Open the terminal file viewer",
		handler: async (ctx) => {
			await openViewer(ctx, "");
		},
	});
}
