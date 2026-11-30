import assert from "node:assert/strict";
import test from "node:test";
import { findMatches, matchesOnLine, nextMatchIndex, previousMatchIndex } from "../src/search.ts";

test("findMatches is case-insensitive and reports display columns", () => {
	const matches = findMatches(["const a = 1; const b = 2;"], "CONST");
	assert.deepEqual(matches, [
		{ line: 0, start: 0, end: 5 },
		{ line: 0, start: 13, end: 18 },
	]);
});

test("findMatches counts expanded tabs and wide characters", () => {
	const tabbed = findMatches(["a\tb"], "b");
	assert.deepEqual(tabbed, [{ line: 0, start: 4, end: 5 }]);

	const wide = findMatches(["日x字"], "字");
	assert.deepEqual(wide, [{ line: 0, start: 3, end: 5 }]);
});

test("findMatches respects the limit and ignores empty queries", () => {
	assert.deepEqual(findMatches(["aaaa"], ""), []);
	assert.equal(findMatches(["aaaa"], "a", 2).length, 2);
});

test("nextMatchIndex and previousMatchIndex wrap around", () => {
	const matches = findMatches(["one two one", "one"], "one");
	assert.equal(matches.length, 3);
	assert.equal(nextMatchIndex(matches, 0, 1), 1);
	assert.equal(nextMatchIndex(matches, 2, 0), 0);
	assert.equal(previousMatchIndex(matches, 0, 0), 2);
	assert.equal(previousMatchIndex(matches, 1, 0), 1);
	assert.deepEqual(matchesOnLine(matches, 1), [{ line: 1, start: 0, end: 3 }]);
});
