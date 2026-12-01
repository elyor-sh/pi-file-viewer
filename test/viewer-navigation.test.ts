import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { loadDocument } from "../src/document.ts";
import type { FileEntry } from "../src/files.ts";
import { parseZeroContextDiff, type LineChanges } from "../src/line-changes.ts";
import { FileViewer, type FileViewerOptions, type ViewerResult } from "../src/viewer.ts";

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	getBgAnsi: () => "",
} as unknown as Theme;

const never = <T>() => new Promise<T>(() => {});
const tick = () => new Promise((r) => setTimeout(r, 15));
const strip = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");
const screen = (viewer: FileViewer, width = 160) => [...viewer.render(width)].map((line) => strip(line).trimEnd());

interface Setup {
	root: string;
	file: string;
	viewer: FileViewer;
	results: ViewerResult[];
	statusHints: Array<string | undefined>;
}

async function withViewer(
	content: string,
	options: Partial<FileViewerOptions>,
	fn: (setup: Setup) => Promise<void>,
): Promise<void> {
	initTheme();
	const root = await mkdtemp(join(tmpdir(), "pi-fv-nav-"));
	const file = join(root, "app.ts");
	await writeFile(file, content);
	const doc = await loadDocument(file, { tabWidth: 4 });
	const results: ViewerResult[] = [];
	const statusHints: Array<string | undefined> = [];
	const entries: FileEntry[] = [
		{ absPath: file, relPath: "app.ts", gitStatus: "M" },
		{ absPath: join(root, "other.ts"), relPath: "other.ts", gitStatus: "?" },
	];
	const viewer = new FileViewer({
		tui: { terminal: { rows: 14, columns: 160 }, requestRender() {} } as unknown as TUI,
		getTheme: () => theme,
		keybindings: {
			matches: (data: string, id: string) => id === "tui.select.cancel" && (data === "\u001b" || data === "\u0003"),
		} as unknown as KeybindingsManager,
		done: (result) => results.push(result),
		root,
		worktrees: [],
		layout: "fullscreen",
		tabs: [{ doc, relPath: "app.ts" }],
		loadFiles: async () => entries,
		loadWorktrees: () => never(),
		loadLineChanges: async (_path, _count, status) => {
			statusHints.push(status);
			return undefined;
		},
		...options,
	});
	try {
		await fn({ root, file, viewer, results, statusHints });
	} finally {
		viewer.dispose();
		await rm(root, { recursive: true, force: true });
	}
}

test("esc goes up one level: file -> file list -> close; enter reopens the selected file", async () => {
	await withViewer("one\n", {}, async ({ viewer, results }) => {
		viewer.handleInput("\u001b");
		await tick();
		const list = screen(viewer);
		assert.match(list[0] ?? "", /Open file/);
		assert.match(list.join("\n"), /› +app\.ts\s+M/);
		assert.match(list.join("\n"), /esc close/);
		assert.equal(results.length, 0);

		// enter on the preselected file goes back into it
		viewer.handleInput("\r");
		await tick();
		assert.doesNotMatch(screen(viewer)[0] ?? "", /Open file/);

		// esc, esc: back to the list, then the viewer closes (it must not bounce back to the file)
		viewer.handleInput("\u001b");
		await tick();
		viewer.handleInput("\u001b");
		assert.deepEqual(results, [null]);
	});
});

test("q closes the viewer straight from a file", async () => {
	await withViewer("one\n", {}, async ({ viewer, results }) => {
		viewer.handleInput("q");
		assert.deepEqual(results, [null]);
	});
});

test("closing the last tab with x returns to the file list instead of closing the viewer", async () => {
	await withViewer("one\n", {}, async ({ viewer, results }) => {
		viewer.handleInput("x");
		await tick();
		assert.match(screen(viewer)[0] ?? "", /Open file/);
		assert.equal(results.length, 0);
		// with no tabs left, esc in the list closes the viewer
		viewer.handleInput("\u001b");
		assert.deepEqual(results, [null]);
	});
});

test("changed lines get gutter markers, counts in the footer, and c/C jump between changes", async () => {
	const content = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
	const changes: LineChanges = parseZeroContextDiff("@@ -2 +2 @@\n@@ -5,0 +6,2 @@\n@@ -9,2 +9,0 @@\n");
	await withViewer(content, { loadLineChanges: async () => changes }, async ({ viewer }) => {
		await tick();
		const rows = screen(viewer);
		const row = (n: number) => rows.find((r) => r.includes(`line ${n}`) && new RegExp(`^ *${n}\\D`).test(r)) ?? "";
		assert.match(row(1), /^ +1 line 1$/);
		assert.match(row(2), /^ +2▎line 2$/);
		assert.match(row(6), /^ +6▎line 6$/);
		assert.match(row(7), /^ +7▎line 7$/);
		assert.match(row(9), /^ +9▁line 9$/);
		assert.match(rows[rows.length - 2] ?? "", /ln 1, col 1 \+2 ~1 −2 ─/);

		viewer.handleInput("c");
		assert.match(screen(viewer).join("\n"), /ln 2, col 1/);
		viewer.handleInput("c");
		assert.match(screen(viewer).join("\n"), /ln 6, col 1/);
		viewer.handleInput("c");
		assert.match(screen(viewer).join("\n"), /ln 9, col 1/);
		viewer.handleInput("C");
		assert.match(screen(viewer).join("\n"), /ln 6, col 1/);
	});
});

test("files opened from the list pass their git status to the gutter diff", async () => {
	await withViewer("one\n", {}, async ({ viewer, statusHints, root }) => {
		await writeFile(join(root, "other.ts"), "two\n");
		await tick();
		viewer.handleInput("o");
		await tick();
		viewer.handleInput("other");
		viewer.handleInput("\r");
		await tick();
		assert.deepEqual(statusHints, [undefined, "?"]);
	});
});
