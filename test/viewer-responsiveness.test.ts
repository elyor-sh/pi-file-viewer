import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { loadDocument } from "../src/document.ts";
import type { FileEntry } from "../src/files.ts";
import { FileViewer, type FileViewerOptions } from "../src/viewer.ts";
import type { GitWorktree } from "../src/worktrees.ts";

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	getBgAnsi: () => "",
} as unknown as Theme;

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

const never = <T>() => new Promise<T>(() => {});
const tick = () => new Promise((r) => setTimeout(r, 10));

function stripAnsi(text: string): string {
	return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function screen(viewer: FileViewer, width = 80): string[] {
	return [...viewer.render(width)].map((line) => stripAnsi(line).trimEnd());
}

function makeViewer(options: Partial<FileViewerOptions> & { root: string }): FileViewer {
	return new FileViewer({
		tui: { terminal: { rows: 16, columns: 80 }, requestRender() {} } as unknown as TUI,
		getTheme: () => theme,
		keybindings: { matches: () => false } as unknown as KeybindingsManager,
		done: () => {},
		layout: "fullscreen",
		loadFiles: () => never(),
		loadWorktrees: () => never(),
		countWorktreeChanges: () => never(),
		...options,
	});
}

// Fixed paths: switcher filtering also matches folder names, so random tmp names would leak in.
const worktrees = (root = "/wt/repo"): GitWorktree[] => [
	{ path: root, head: "1111111", branch: "main", isMain: true, isCurrent: true },
	{ path: `${root}-a`, head: "2222222", branch: "task/a", isMain: false },
	{ path: `${root}-b`, head: "3333333", branch: "task/b", isMain: false },
];

async function withDocument(fn: (root: string, doc: Awaited<ReturnType<typeof loadDocument>>) => Promise<void>) {
	initTheme();
	const dir = await mkdtemp(join(tmpdir(), "pi-fv-resp-"));
	try {
		const file = join(dir, "a.txt");
		await writeFile(file, "hello\n");
		const doc = await loadDocument(file, { tabWidth: 4 });
		await fn(dir, doc);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("worktree switcher opens synchronously and keeps keystrokes while git is still loading", async () => {
	await withDocument(async (root, doc) => {
		const viewer = makeViewer({ root, worktrees: worktrees(), tabs: [{ doc, relPath: "a.txt" }] });
		try {
			viewer.handleInput("W");
			assert.match(screen(viewer)[0] ?? "", /Worktrees/);
			viewer.handleInput("task/b");
			const body = screen(viewer).slice(2, -1).join("\n");
			assert.match(body, /task\/b/);
			assert.doesNotMatch(body, /task\/a/);
		} finally {
			viewer.dispose();
		}
	});
});

test("file picker opens immediately and typed keys go to the query while files load", async () => {
	await withDocument(async (root, doc) => {
		const files = deferred<FileEntry[]>();
		const viewer = makeViewer({ root, tabs: [{ doc, relPath: "a.txt" }], loadFiles: () => files.promise });
		try {
			viewer.handleInput("o");
			viewer.handleInput("v");
			viewer.handleInput("w");
			const loading = screen(viewer);
			assert.match(loading[0] ?? "", /Open file/);
			assert.match(loading[1] ?? "", /> vw/);
			// No "Loading…" flash for fast listings; it only appears once loading is slow.
			assert.doesNotMatch(loading.join("\n"), /Loading files/);
			await new Promise((r) => setTimeout(r, 200));
			assert.match(screen(viewer).join("\n"), /Loading files/);

			files.resolve([
				{ absPath: join(root, "src/view.ts"), relPath: "src/view.ts" },
				{ absPath: join(root, "README.md"), relPath: "README.md" },
			]);
			await tick();
			const body = screen(viewer).slice(2, -1).join("\n");
			assert.match(body, /src\/view\.ts/);
			assert.doesNotMatch(body, /README/);

			// The typed "v"/"w" went to the query, so they did not toggle wrap/select in the file.
			const tab = (viewer as unknown as { tabs: Array<{ wrapped: boolean }> }).tabs[0];
			assert.equal(tab?.wrapped, true);
		} finally {
			viewer.dispose();
		}
	});
});

test("a slow worktree load cannot override a newer worktree switch", async () => {
	await withDocument(async () => {
		const root = "/wt/repo";
		const slowA = deferred<FileEntry[]>();
		const wts = worktrees(root);
		const viewer = makeViewer({
			root,
			worktrees: wts,
			picker: { root, entries: [{ absPath: join(root, "main.ts"), relPath: "main.ts" }] },
			loadFiles: (path) =>
				path.endsWith("-a")
					? slowA.promise
					: Promise.resolve([{ absPath: join(path, "b.ts"), relPath: "b.ts" }]),
		});
		try {
			viewer.handleInput("\u0017"); // ctrl+w
			viewer.handleInput("task/a");
			viewer.handleInput("\r");
			assert.match(screen(viewer)[0] ?? "", /task\/a/);

			viewer.handleInput("\u0017");
			viewer.handleInput("task/b");
			viewer.handleInput("\r");
			await tick();
			assert.match(screen(viewer)[0] ?? "", /task\/b/);

			slowA.resolve([{ absPath: join(`${root}-a`, "a.ts"), relPath: "a.ts" }]);
			await tick();
			const after = screen(viewer);
			assert.match(after[0] ?? "", /task\/b/);
			assert.match(after.join("\n"), /b\.ts/);
			assert.doesNotMatch(after.join("\n"), /a\.ts/);
		} finally {
			viewer.dispose();
		}
	});
});

test("worktree change counts fill in progressively without blocking the switcher", async () => {
	await withDocument(async (root, doc) => {
		const counts = new Map<string, ReturnType<typeof deferred<number | undefined>>>();
		const wts = worktrees();
		for (const wt of wts) counts.set(wt.path, deferred<number | undefined>());
		const viewer = makeViewer({
			root,
			worktrees: wts,
			tabs: [{ doc, relPath: "a.txt" }],
			loadWorktrees: async () => worktrees(),
			countWorktreeChanges: (path) => counts.get(path)!.promise,
		});
		try {
			viewer.handleInput("W");
			await tick();
			assert.doesNotMatch(screen(viewer).join("\n"), /● 4/);
			counts.get("/wt/repo-a")!.resolve(4);
			await tick();
			assert.match(screen(viewer).join("\n"), /task\/a.*● 4/);
			counts.get("/wt/repo")!.resolve(0);
			await tick();
			assert.match(screen(viewer).join("\n"), /main.*clean/);
		} finally {
			viewer.dispose();
		}
	});
});
