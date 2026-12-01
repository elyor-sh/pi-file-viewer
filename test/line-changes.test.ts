import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { loadLineChanges, parseZeroContextDiff } from "../src/line-changes.ts";

const execFileAsync = promisify(execFile);

test("parseZeroContextDiff marks added, modified and deleted lines", () => {
	const diff = [
		"diff --git a/f.ts b/f.ts",
		"@@ -0,0 +1,2 @@", // two lines added at the top
		"+a",
		"+b",
		"@@ -5 +7 @@", // one line modified
		"-x",
		"+y",
		"@@ -9,2 +10,3 @@", // two modified + one added
		"@@ -20,3 +15,0 @@", // three deleted after new line 15
		"@@ -30,3 +20,1 @@", // one modified, two deleted
		"",
	].join("\n");
	const c = parseZeroContextDiff(diff);
	assert.equal(c.lines.get(0), "added");
	assert.equal(c.lines.get(1), "added");
	assert.equal(c.lines.get(6), "modified");
	assert.equal(c.lines.get(9), "modified");
	assert.equal(c.lines.get(10), "modified");
	assert.equal(c.lines.get(11), "added");
	assert.equal(c.lines.has(14), false);
	assert.equal(c.deletions.has(14), true);
	assert.equal(c.lines.get(19), "modified");
	assert.equal(c.deletions.has(19), true);
	assert.deepEqual(c.starts, [0, 6, 9, 14, 19]);
	assert.equal(c.added, 3);
	assert.equal(c.modified, 4);
	assert.equal(c.deleted, 5);
	assert.equal(c.wholeFile, false);

	const top = parseZeroContextDiff("@@ -1,2 +0,0 @@\n");
	assert.equal(top.deletions.has(-1), true);
	assert.deepEqual(top.starts, [0]);
});

test("loadLineChanges diffs against HEAD and treats untracked files as wholly added", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-fv-lines-"));
	try {
		const git = (...args: string[]) => execFileAsync("git", args, { cwd: dir });
		await git("init", "-b", "main");
		await git("config", "user.email", "t@e");
		await git("config", "user.name", "t");
		await writeFile(join(dir, "a.ts"), "one\ntwo\nthree\nfour\n");
		await writeFile(join(dir, "clean.ts"), "same\n");
		await git("add", ".");
		await git("commit", "-qm", "init");

		await writeFile(join(dir, "a.ts"), "one\nTWO\nthree\nnew\n"); // modify line 2, replace line 4
		await writeFile(join(dir, "fresh.ts"), "x\ny\n");

		const a = await loadLineChanges(join(dir, "a.ts"), 4);
		assert.equal(a?.lines.get(1), "modified");
		assert.equal(a?.lines.get(3), "modified");
		assert.equal(a?.lines.has(0), false);

		const fresh = await loadLineChanges(join(dir, "fresh.ts"), 2);
		assert.equal(fresh?.wholeFile, true);
		assert.equal(fresh?.added, 2);

		assert.equal(await loadLineChanges(join(dir, "clean.ts"), 1), undefined);
		// A known-clean hint skips git entirely.
		assert.equal(await loadLineChanges(join(dir, "a.ts"), 4, "clean"), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
