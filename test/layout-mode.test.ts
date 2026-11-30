import assert from "node:assert/strict";
import test from "node:test";
import {
	parseViewerArgs,
	parseWidthOption,
	resolveViewerLayout,
	sidebarColumns,
	viewerLayoutFromEnv,
} from "../src/layout-mode.ts";

test("parseViewerArgs strips leading layout flags only", () => {
	assert.deepEqual(parseViewerArgs("--full src/a.ts"), { layout: "fullscreen", path: "src/a.ts" });
	assert.deepEqual(parseViewerArgs("--sidebar"), { layout: "sidebar", path: "" });
	assert.deepEqual(parseViewerArgs("src/a.ts"), { layout: undefined, path: "src/a.ts" });
	assert.deepEqual(parseViewerArgs("src/--full.ts"), { layout: undefined, path: "src/--full.ts" });
	assert.deepEqual(parseViewerArgs("--full --side src/a.ts"), { layout: "sidebar", path: "src/a.ts" });
});

test("sidebarColumns keeps room for the conversation", () => {
	assert.equal(sidebarColumns(160), 88);
	assert.equal(sidebarColumns(100), 55);
	assert.equal(sidebarColumns(80), 40);
	assert.equal(sidebarColumns(60), 40);
});

test("resolveViewerLayout falls back to fullscreen on narrow terminals", () => {
	assert.equal(resolveViewerLayout("sidebar", 160), "sidebar");
	assert.equal(resolveViewerLayout("sidebar", 80), "sidebar");
	assert.equal(resolveViewerLayout("sidebar", 70), "fullscreen");
	assert.equal(resolveViewerLayout("fullscreen", 70), "fullscreen");
	assert.equal(resolveViewerLayout("sidebar", 0), "sidebar");
});

test("parseWidthOption accepts percentages and column counts", () => {
	assert.equal(parseWidthOption("60%"), "60%");
	assert.equal(parseWidthOption("80"), 80);
	assert.equal(parseWidthOption("10%"), undefined);
	assert.equal(parseWidthOption("20"), undefined);
	assert.equal(parseWidthOption("wide"), undefined);
	assert.equal(parseWidthOption(undefined), undefined);
});

test("viewerLayoutFromEnv normalizes aliases", () => {
	assert.equal(viewerLayoutFromEnv("FULL"), "fullscreen");
	assert.equal(viewerLayoutFromEnv("side"), "sidebar");
	assert.equal(viewerLayoutFromEnv("nope"), undefined);
});
