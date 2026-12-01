import assert from "node:assert/strict";
import test from "node:test";
import type { KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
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

function renderText(viewer: FileViewer, width = 70): string[] {
	return [...viewer.render(width)].map((line) => line.trimEnd());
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
