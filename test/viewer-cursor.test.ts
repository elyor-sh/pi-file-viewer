import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { KeybindingsManager, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { loadDocument } from "../src/document.ts";
import { FileViewer, type ViewerResult } from "../src/viewer.ts";

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	getBgAnsi: () => "",
} as unknown as Theme;

const never = <T>() => new Promise<T>(() => {});
const tick = () => new Promise((r) => setTimeout(r, 15));
const strip = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");
const screen = (viewer: FileViewer, width = 120) => [...viewer.render(width)].map((line) => strip(line).trimEnd());
const position = (viewer: FileViewer) => /ln (\d+), col (\d+)/.exec(screen(viewer).join("\n"))?.slice(1, 3).join(":");

const KEYS = {
	up: "\u001b[A",
	down: "\u001b[B",
	right: "\u001b[C",
	left: "\u001b[D",
	shiftDown: "\u001b[1;2B",
	shiftRight: "\u001b[1;2C",
};

interface Harness {
	viewer: FileViewer;
	copied: string[];
	references: string[];
	results: ViewerResult[];
	root: string;
}

async function withFile(content: string, fn: (h: Harness) => Promise<void>): Promise<void> {
	initTheme();
	const root = await mkdtemp(join(tmpdir(), "pi-fv-cursor-"));
	const file = join(root, "src", "main.tsx");
	await import("node:fs/promises").then((fs) => fs.mkdir(join(root, "src")));
	await writeFile(file, content);
	const doc = await loadDocument(file, { tabWidth: 4 });
	const copied: string[] = [];
	const references: string[] = [];
	const results: ViewerResult[] = [];
	const viewer = new FileViewer({
		tui: { terminal: { rows: 20, columns: 120 }, requestRender() {} } as unknown as TUI,
		getTheme: () => theme,
		keybindings: { matches: () => false } as unknown as KeybindingsManager,
		done: (result) => results.push(result),
		root,
		worktrees: [],
		layout: "fullscreen",
		tabs: [{ doc, relPath: "src/main.tsx" }],
		loadFiles: () => never(),
		loadWorktrees: () => never(),
		loadLineChanges: async () => undefined,
		copyText: async (text) => {
			copied.push(text);
		},
		referenceRoot: root,
		onReference: (reference) => references.push(reference),
	});
	try {
		await fn({ viewer, copied, references, results, root });
	} finally {
		viewer.dispose();
		await rm(root, { recursive: true, force: true });
	}
}

const SHORT = "alpha one\nbeta two\ngamma three\ndelta four\nepsilon five\n";

test("arrows move the cursor even when the whole file fits on screen", async () => {
	await withFile(SHORT, async ({ viewer }) => {
		assert.equal(position(viewer), "1:1");
		viewer.handleInput(KEYS.down);
		viewer.handleInput("j");
		viewer.handleInput(KEYS.down);
		assert.equal(position(viewer), "4:1");
		viewer.handleInput(KEYS.right);
		viewer.handleInput("l");
		assert.equal(position(viewer), "4:3");
		viewer.handleInput(KEYS.up);
		assert.equal(position(viewer), "3:3");
		viewer.handleInput("G");
		assert.equal(position(viewer)?.split(":")[0], "5");
		viewer.handleInput("g");
		assert.equal(position(viewer), "1:1");
		viewer.handleInput("$");
		assert.equal(position(viewer), "1:10");
		viewer.handleInput("0");
		assert.equal(position(viewer), "1:1");
	});
});

test("select with v (or shift+arrows) and copy with y; y alone copies the line", async () => {
	await withFile(SHORT, async ({ viewer, copied }) => {
		viewer.handleInput(KEYS.down); // beta two
		viewer.handleInput("y");
		await tick();
		assert.deepEqual(copied, ["beta two"]);

		viewer.handleInput("v");
		viewer.handleInput(KEYS.down);
		viewer.handleInput(KEYS.right);
		viewer.handleInput(KEYS.right);
		viewer.handleInput("y");
		await tick();
		assert.equal(copied[1], "beta two\nga");

		viewer.handleInput("g");
		viewer.handleInput(KEYS.shiftRight);
		viewer.handleInput(KEYS.shiftRight);
		viewer.handleInput(KEYS.shiftDown);
		assert.match(screen(viewer).join("\n"), /2 lines/);
		viewer.handleInput("y");
		await tick();
		assert.equal(copied[2], "alpha one\nbe");
	});
});

test("a adds a file#line reference to the chat input; A adds it and closes the viewer", async () => {
	await withFile(SHORT, async ({ viewer, references, results }) => {
		viewer.handleInput(KEYS.down);
		viewer.handleInput(KEYS.down);
		viewer.handleInput("a");
		assert.deepEqual(references, ["src/main.tsx#L3"]);
		assert.match(screen(viewer).join("\n"), /src\/main\.tsx#L3/);

		viewer.handleInput("v");
		viewer.handleInput(KEYS.up);
		viewer.handleInput(KEYS.up);
		viewer.handleInput("a");
		assert.equal(references[1], "src/main.tsx#L1-L3");
		assert.equal(results.length, 0);
		// back to normal mode after adding
		assert.doesNotMatch(screen(viewer).join("\n"), /lines$/m);

		viewer.handleInput("V");
		viewer.handleInput(KEYS.down);
		viewer.handleInput("A");
		assert.equal(references[2], "src/main.tsx#L1-L2");
		assert.deepEqual(results, [null]);
	});
});

test("mouse drag selects a range in the file", async () => {
	await withFile(SHORT, async ({ viewer, references }) => {
		screen(viewer);
		const mouse = (type: string, x: number, y: number): TuiMouseEvent =>
			({ type, button: "left", x, y, screenX: x, screenY: y, width: 120, height: 20, shift: false, alt: false, ctrl: false }) as TuiMouseEvent;
		const press = viewer.handleMouse(mouse("press", 6, 2)); // line 2
		assert.equal(press?.capture, true);
		viewer.handleMouse(mouse("drag", 8, 4)); // line 4
		viewer.handleMouse(mouse("release", 8, 4));
		assert.match(screen(viewer).join("\n"), /3 lines/);
		viewer.handleInput("a");
		assert.deepEqual(references, ["src/main.tsx#L2-L4"]);
	});
});
