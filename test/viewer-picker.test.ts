import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { GitWorktree } from "../src/worktrees.ts";
import type { KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import type { FileEntry } from "../src/files.ts";
import { FileViewer } from "../src/viewer.ts";

function createTestViewer(entries: FileEntry[]) {
	const tui = {
		terminal: { rows: 16, columns: 80 },
		requestRender() {},
	} as unknown as TUI;

	const theme = {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		getBgAnsi: () => "",
	} as unknown as Theme;

	const keybindings = {
		matches: () => false,
	} as unknown as KeybindingsManager;

	const viewer = new FileViewer({
		tui,
		getTheme: () => theme,
		keybindings,
		done: () => {},
		root: "/repo",
		layout: "fullscreen",
		picker: { root: "/repo", entries },
	});

	return viewer;
}

function stripAnsi(text: string): string {
	return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function renderText(viewer: FileViewer, width = 70): string[] {
	return [...viewer.render(width)].map((line) => stripAnsi(line).trimEnd());
}

test("picker starts in Changed mode with changed folders expanded, and Tab switches to All", () => {
	const entries: FileEntry[] = [
		{ absPath: "/repo/README.md", relPath: "README.md" },
		{ absPath: "/repo/docs/guide.md", relPath: "docs/guide.md" },
		{ absPath: "/repo/src/clean.ts", relPath: "src/clean.ts" },
		{ absPath: "/repo/src/viewer.ts", relPath: "src/viewer.ts", gitStatus: "M" },
		{ absPath: "/repo/src/tree.ts", relPath: "src/tree.ts", gitStatus: "?" },
	];

	const viewer = createTestViewer(entries);
	try {
		const initial = renderText(viewer);
		assert.match(initial[0] ?? "", /Changed:2 All:5/);
		const body = initial.slice(2, -1).join("\n");
		assert.match(body, /▾ src\/.*●/);
		assert.match(body, /tree\.ts\s+\?/);
		assert.match(body, /viewer\.ts\s+M/);
		assert.doesNotMatch(body, /docs\//);
		assert.doesNotMatch(body, /clean\.ts/);

		// Toggle to All with Tab
		viewer.handleInput("\t");
		const allLines = renderText(viewer);
		const allBody = allLines.slice(2, -1).join("\n");
		assert.match(allBody, /▸ docs\//);
		assert.match(allBody, /▸ src\/.*●/);
		assert.match(allBody, /README\.md/);
		// In All mode, top-level folders start collapsed
		assert.doesNotMatch(allBody, /guide\.md/);

		// Tab keeps focus on src/; expand it directly with Right arrow
		viewer.handleInput("\u001b[C"); // right
		const expandedBody = renderText(viewer).slice(2, -1).join("\n");
		assert.match(expandedBody, /▾ src\/.*●/);
		assert.match(expandedBody, /clean\.ts/);

		// Collapse with Left arrow
		viewer.handleInput("\u001b[D"); // left
		const collapsedBody = renderText(viewer).slice(2, -1).join("\n");
		assert.match(collapsedBody, /▸ src\/.*●/);
		assert.doesNotMatch(collapsedBody, /clean\.ts/);
	} finally {
		viewer.dispose();
	}
});

test("picker switches to flat fuzzy search when typing and restores tree when cleared", () => {
	const entries: FileEntry[] = [
		{ absPath: "/repo/README.md", relPath: "README.md" },
		{ absPath: "/repo/src/viewer.ts", relPath: "src/viewer.ts", gitStatus: "M" },
		{ absPath: "/repo/src/tree.ts", relPath: "src/tree.ts", gitStatus: "?" },
	];

	const viewer = createTestViewer(entries);
	try {
		// Starts in Changed mode; type "view"
		viewer.handleInput("view");
		const searchBody = renderText(viewer).slice(2, -1).join("\n");
		assert.match(searchBody, /src\/viewer\.ts\s+M/);
		assert.doesNotMatch(searchBody, /tree\.ts/);
		assert.doesNotMatch(searchBody, /▾ src\//);

		// Clear query with Ctrl+U -> returns to tree
		viewer.handleInput("\u0015");
		const treeBody = renderText(viewer).slice(2, -1).join("\n");
		assert.match(treeBody, /▾ src\/.*●/);
		assert.match(treeBody, /tree\.ts\s+\?/);
	} finally {
		viewer.dispose();
	}
});

test("picker starts in All mode when there are no git changes", () => {
	const entries: FileEntry[] = [
		{ absPath: "/repo/README.md", relPath: "README.md" },
		{ absPath: "/repo/src/app.ts", relPath: "src/app.ts" },
	];

	const viewer = createTestViewer(entries);
	try {
		const initial = renderText(viewer);
		assert.match(initial[0] ?? "", /Changed:0 All:2/);
		const body = initial.slice(2, -1).join("\n");
		assert.match(body, /▸ src\//);
		assert.match(body, /README\.md/);

		// Toggling to Changed shows empty-state prompt
		viewer.handleInput("\t");
		const emptyBody = renderText(viewer).slice(2, -1).join("\n");
		assert.match(emptyBody, /No changed or new files/);
	} finally {
		viewer.dispose();
	}
});

test("picker switches worktrees via Ctrl+W / Shift+Tab and preserves open tabs across worktrees", async () => {
	initTheme();
	const dir = await mkdtemp(join(tmpdir(), "pi-fv-wt-ui-"));
	const wtMain = join(dir, "repo");
	const wtAuth = join(dir, "repo-auth");
	try {
		await mkdir(join(wtMain, "src"), { recursive: true });
		await mkdir(join(wtAuth, "src"), { recursive: true });
		await writeFile(join(wtMain, "src/app.ts"), "export const env = \"main\";\n");
		await writeFile(join(wtAuth, "src/app.ts"), "export const env = \"auth\";\n");
		await writeFile(join(wtAuth, "src/login.ts"), "export const login = true;\n");

		const worktrees: GitWorktree[] = [
			{ path: wtMain, head: "1111111", branch: "main", isMain: true, isCurrent: true, changedCount: 0 },
			{ path: wtAuth, head: "2222222", branch: "feat/auth", isMain: false, isCurrent: false, changedCount: 2 },
		];
		const filesByRoot = new Map<string, FileEntry[]>([
			[wtMain, [{ absPath: join(wtMain, "src/app.ts"), relPath: "src/app.ts" }]],
			[
				wtAuth,
				[
					{ absPath: join(wtAuth, "src/app.ts"), relPath: "src/app.ts", gitStatus: "M" },
					{ absPath: join(wtAuth, "src/login.ts"), relPath: "src/login.ts", gitStatus: "?" },
				],
			],
		]);

		const tui = {
			terminal: { rows: 16, columns: 90 },
			requestRender() {},
		} as unknown as TUI;
		const theme = {
			fg: (_c: string, text: string) => text,
			bg: (_c: string, text: string) => text,
			bold: (text: string) => text,
			getBgAnsi: () => "",
		} as unknown as Theme;
		const keybindings = { matches: () => false } as unknown as KeybindingsManager;

		const viewer = new FileViewer({
			tui,
			getTheme: () => theme,
			keybindings,
			done: () => {},
			root: wtMain,
			worktrees,
			layout: "fullscreen",
			loadFiles: async (root) => filesByRoot.get(root) ?? [],
			loadWorktrees: async (root) =>
				worktrees.map((wt) => ({ ...wt, isCurrent: wt.path === root })),
			picker: {
				root: wtMain,
				entries: filesByRoot.get(wtMain) ?? [],
				worktrees,
			},
		});

		try {
			// File picker header shows active worktree branch and footer shows ^w wt
			const initial = renderText(viewer, 80);
			assert.match(initial[0] ?? "", /⎇ main/);
			assert.match(initial.join("\n"), /\^w wt/);

			// Open src/app.ts from main worktree (navigate into src/ -> app.ts)
			viewer.handleInput("\u001b[C"); // right: expand src/
			viewer.handleInput("\u001b[B"); // down: src/app.ts
			viewer.handleInput("\r"); // enter: open file
			await new Promise((r) => setTimeout(r, 25));

			const docMain = renderText(viewer, 80).join("\n");
			assert.match(docMain, /export const env = "main"/);
			assert.match(docMain, /\[main\] src\/app\.ts/);

			// Press W in document mode to open Worktrees switcher
			viewer.handleInput("W");
			await new Promise((r) => setTimeout(r, 25));
			const wtScreen = renderText(viewer, 80);
			assert.match(wtScreen[0] ?? "", /Worktrees\s+2 total/);
			const wtBody = wtScreen.slice(2, -1).join("\n");
			assert.match(wtBody, /\* main \[main\].*clean/);
			assert.match(wtBody, /feat\/auth.*● 2/);

			// Filter worktrees by typing "auth", then press Enter to switch
			viewer.handleInput("auth");
			viewer.handleInput("\r");
			await new Promise((r) => setTimeout(r, 25));

			const switchedPicker = renderText(viewer, 80);
			assert.match(switchedPicker[0] ?? "", /⎇ feat\/auth/);
			assert.match(switchedPicker[0] ?? "", /Changed:2 All:2/);
			const switchedBody = switchedPicker.slice(2, -1).join("\n");
			assert.match(switchedBody, /app\.ts\s+M/);
			assert.match(switchedBody, /login\.ts\s+\?/);

			// Open src/app.ts from feat/auth worktree
			viewer.handleInput("\u001b[B"); // down: app.ts
			viewer.handleInput("\r");
			await new Promise((r) => setTimeout(r, 25));

			const docAuth = renderText(viewer, 80);
			// Both tabs are open and disambiguated by worktree label
			assert.match(docAuth[0] ?? "", /main:app\.ts/);
			assert.match(docAuth[0] ?? "", /feat\/auth:app\.ts/);
			assert.match(docAuth.join("\n"), /export const env = "auth"/);

			// Press o to open picker (now rooted in feat/auth), then Shift+Tab opens worktree switcher and Esc goes back to picker
			viewer.handleInput("o");
			await new Promise((r) => setTimeout(r, 25));
			viewer.handleInput("\u001b[Z"); // shift+tab
			await new Promise((r) => setTimeout(r, 25));
			assert.match(renderText(viewer, 80)[0] ?? "", /Worktrees/);

			viewer.handleInput("\u001b"); // esc returns to file picker
			assert.match(renderText(viewer, 80)[0] ?? "", /Open file/);
		} finally {
			viewer.dispose();
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
