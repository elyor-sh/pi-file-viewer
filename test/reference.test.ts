import assert from "node:assert/strict";
import test from "node:test";
import { formatLineReference } from "../src/reference.ts";

test("formatLineReference uses cwd-relative paths and GitHub-style line anchors", () => {
	assert.equal(formatLineReference("/repo/src/main.tsx", "/repo", 42, 42), "src/main.tsx#L42");
	assert.equal(formatLineReference("/repo/src/main.tsx", "/repo", 42, 65), "src/main.tsx#L42-L65");
	assert.equal(formatLineReference("/repo/src/main.tsx", "/repo", 65, 42), "src/main.tsx#L42-L65");
	// worktrees under the project stay relative; anything outside cwd is absolute
	assert.equal(
		formatLineReference("/repo/.worktrees/fix-1/src/a.ts", "/repo", 3, 4),
		".worktrees/fix-1/src/a.ts#L3-L4",
	);
	assert.equal(formatLineReference("/elsewhere/a.ts", "/repo", 1, 1), "/elsewhere/a.ts#L1");
});
