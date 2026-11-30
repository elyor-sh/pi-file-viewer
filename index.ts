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

async function pickerFor(ctx: ExtensionContext, directory: string): Promise<ViewerPickerInit | undefined> {
	try {
		return { root: directory, entries: await listProjectFiles(directory) };
	} catch {
		ctx.ui.notify(`Could not list ${directory}`, "error");
		return undefined;
	}
}

async function resolveInitialView(
	ctx: ExtensionContext,
	root: string,
	args: string,
	limits: { maxBytes: number; maxLines: number },
): Promise<{ tabs: ViewerTabInit[]; picker?: ViewerPickerInit } | undefined> {
	if (!args) {
		const picker = await pickerFor(ctx, root);
		return picker ? { tabs: [], picker } : undefined;
	}

	const parsed = parseLocation(args);
	if (!parsed) {
		ctx.ui.notify("Empty path", "warning");
		return undefined;
	}

	const direct = parsed.path.startsWith("~") ? undefined : resolve(root, parsed.path);
	const info = direct ? await stat(direct).catch(() => undefined) : undefined;
	if (direct && info?.isDirectory()) {
		const picker = await pickerFor(ctx, direct);
		return picker ? { tabs: [], picker } : undefined;
	}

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
	return {
		tabs: [{ doc, relPath: displayPath(root, resolved.path), line: resolved.line, column: resolved.column }],
	};
}

async function openViewer(ctx: ExtensionContext, rawArgs: string): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		ctx.ui.notify("The file viewer requires interactive TUI mode", "warning");
		return;
	}

	const root = ctx.cwd;
	const limits = viewerLimits();
	const parsedArgs = parseViewerArgs(rawArgs);
	const initial = await resolveInitialView(ctx, root, unquote(parsedArgs.path), limits);
	if (!initial) return;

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
					layout: resolveViewerLayout(requested, columns),
					active,
					tabs,
					picker,
					...limits,
				});
			},
			{
				overlay: true,
				overlayOptions: () => overlayOptions(resolveViewerLayout(requested, columns), columns),
			},
		);

		if (!result?.toggleLayout) break;
		tabs = result.tabs;
		active = result.active;
		picker = undefined;
		requested = result.layout === "sidebar" ? "fullscreen" : "sidebar";
	}
}

export default function fileViewerExtension(pi: ExtensionAPI): void {
	pi.registerCommand("view", {
		description: "Open the terminal file viewer (right sidebar; --full for fullscreen)",
		getArgumentCompletions: async (prefix: string): Promise<AutocompleteItem[] | null> => {
			const root = process.cwd();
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
