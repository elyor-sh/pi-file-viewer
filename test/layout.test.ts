import assert from "node:assert/strict";
import test from "node:test";
import { buildLayout, clampColumn, expandTabs, positionToRow, rowToLine, sliceRawByColumns, wrapLine } from "../src/layout.ts";

test("expandTabs uses terminal columns", () => {
	assert.equal(expandTabs("a\tb"), "a   b");
	assert.equal(expandTabs("\tx"), "    x");
	assert.equal(expandTabs("abcd\tx"), "abcd    x");
	assert.equal(expandTabs("no tabs"), "no tabs");
});

test("wrapLine breaks at spaces and keeps the text", () => {
	assert.deepEqual(wrapLine("hello world", 6), [
		{ start: 0, end: 5 },
		{ start: 6, end: 11 },
	]);
	assert.deepEqual(wrapLine("abcdefgh", 4), [
		{ start: 0, end: 4 },
		{ start: 4, end: 8 },
	]);
});

test("wrapLine measures wide characters in columns", () => {
	assert.deepEqual(wrapLine("日本語", 2), [
		{ start: 0, end: 2 },
		{ start: 2, end: 4 },
		{ start: 4, end: 6 },
	]);
});

test("buildLayout indexes visual rows for wrapped text", () => {
	const layout = buildLayout(["hello world", "bye"], 6, true);
	assert.equal(layout.totalRows, 3);
	assert.deepEqual([...layout.prefix], [0, 2, 3]);
	assert.deepEqual(rowToLine(layout, 0), { line: 0, segment: 0 });
	assert.deepEqual(rowToLine(layout, 1), { line: 0, segment: 1 });
	assert.deepEqual(rowToLine(layout, 2), { line: 1, segment: 0 });
	assert.equal(positionToRow(layout, 0, 6), 1);
	assert.equal(positionToRow(layout, 1, 0), 2);
});

test("buildLayout keeps one row per line when wrapping is off", () => {
	const layout = buildLayout(["a very long line", "short"], 5, false);
	assert.equal(layout.totalRows, 2);
	assert.equal(positionToRow(layout, 1, 99), 1);
});

test("pathological long lines skip wrapping", () => {
	const layout = buildLayout(["x".repeat(120_000)], 40, true);
	assert.equal(layout.totalRows, 1);
});

test("clampColumn snaps to grapheme boundaries", () => {
	const layout = buildLayout(["日本語"], 10, true);
	assert.equal(clampColumn(layout, 0, 1), 0);
	assert.equal(clampColumn(layout, 0, 2), 2);
	assert.equal(clampColumn(layout, 0, 999), 6);
});

test("sliceRawByColumns preserves tabs and partial tab expansion", () => {
	assert.equal(sliceRawByColumns("\tx", 0, 4), "\t");
	assert.equal(sliceRawByColumns("\tx", 2, 5), "  x");
	assert.equal(sliceRawByColumns("abc", 1, 3), "bc");
	assert.equal(sliceRawByColumns("abc", 2, 2), "");
});
