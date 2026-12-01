import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { listProjectFiles, parseGitStatusPorcelain } from "../src/files.ts";

const execFileAsync = promisify(execFile);

test("parseGitStatusPorcelain handles modified, added, untracked, renamed, conflicted, and deleted entries", () => {
	const porcelain = [
		" M src/modified.ts",
		"A  src/staged-new.ts",
		"?? src/untracked.ts",
		"R  src/renamed-new.ts",
		"src/renamed-old.ts",
		"C  src/copied.ts",
		"src/original.ts",
		"UU src/conflict.ts",
		"!! dist/ignored.js",
		" D src/deleted-worktree.ts",
		"D  src/deleted-staged.ts",
		"D  src/recreated.ts",
		"?? src/recreated.ts",
		"",
	].join("\0");

	const parsed = parseGitStatusPorcelain(porcelain, "/repo", "/repo");

	assert.equal(parsed.statuses.get("src/modified.ts"), "M");
	assert.equal(parsed.statuses.get("src/staged-new.ts"), "A");
	assert.equal(parsed.statuses.get("src/untracked.ts"), "?");
	assert.equal(parsed.statuses.get("src/renamed-new.ts"), "R");
	assert.equal(parsed.statuses.has("src/renamed-old.ts"), false);
	assert.equal(parsed.statuses.get("src/copied.ts"), "A");
	assert.equal(parsed.statuses.has("src/original.ts"), false);
	assert.equal(parsed.statuses.get("src/conflict.ts"), "U");
	assert.equal(parsed.statuses.has("dist/ignored.js"), false);
	assert.equal(parsed.statuses.has("src/deleted-worktree.ts"), false);
	assert.equal(parsed.deleted.has("src/deleted-worktree.ts"), true);
	assert.equal(parsed.deleted.has("src/deleted-staged.ts"), true);
	assert.equal(parsed.statuses.get("src/recreated.ts"), "?");
	assert.equal(parsed.deleted.has("src/recreated.ts"), false);
});

test("parseGitStatusPorcelain maps paths relative to a subdirectory listingRoot", () => {
	const porcelain = [" M README.md", " M src/app.ts", "?? src/sub/new.ts", ""].join("\0");
	const parsed = parseGitStatusPorcelain(porcelain, "/repo", "/repo/src");

	assert.equal(parsed.statuses.has("README.md"), false);
	assert.equal(parsed.statuses.get("app.ts"), "M");
	assert.equal(parsed.statuses.get("sub/new.ts"), "?");
});

test("listProjectFiles attaches current git statuses and supports subdirectory roots", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-fv-git-"));
	try {
		await execFileAsync("git", ["init"], { cwd: dir });
		await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });

		await mkdir(join(dir, "src"), { recursive: true });
		await writeFile(join(dir, "README.md"), "hello\n");
		await writeFile(join(dir, "src/clean.ts"), "export const clean = 1;\n");
		await writeFile(join(dir, "src/mod.ts"), "export const v = 1;\n");
		await writeFile(join(dir, "src/old.ts"), "export const old = 1;\n");
		await writeFile(join(dir, "src/gone.ts"), "export const gone = 1;\n");
		await execFileAsync("git", ["add", "."], { cwd: dir });
		await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });

		await writeFile(join(dir, "src/mod.ts"), "export const v = 2;\n");
		await writeFile(join(dir, "src/added.ts"), "export const added = 1;\n");
		await execFileAsync("git", ["add", "src/added.ts"], { cwd: dir });
		await writeFile(join(dir, "src/untracked.ts"), "export const u = 1;\n");
		await execFileAsync("git", ["mv", "src/old.ts", "src/renamed.ts"], { cwd: dir });
		await rm(join(dir, "src/gone.ts"));

		const all = await listProjectFiles(dir);
		const byRel = new Map(all.map((e) => [e.relPath, e]));

		assert.equal(byRel.get("README.md")?.gitStatus, undefined);
		assert.equal(byRel.get("src/clean.ts")?.gitStatus, undefined);
		assert.equal(byRel.get("src/mod.ts")?.gitStatus, "M");
		assert.equal(byRel.get("src/added.ts")?.gitStatus, "A");
		assert.equal(byRel.get("src/untracked.ts")?.gitStatus, "?");
		assert.equal(byRel.get("src/renamed.ts")?.gitStatus, "R");
		assert.equal(byRel.has("src/old.ts"), false);
		assert.equal(byRel.has("src/gone.ts"), false);

		const sub = await listProjectFiles(join(dir, "src"));
		const subByRel = new Map(sub.map((e) => [e.relPath, e]));
		assert.equal(subByRel.get("mod.ts")?.gitStatus, "M");
		assert.equal(subByRel.get("untracked.ts")?.gitStatus, "?");
		assert.equal(subByRel.has("README.md"), false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("listProjectFiles falls back cleanly outside git repositories", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-fv-nogit-"));
	try {
		await mkdir(join(dir, "nested"), { recursive: true });
		await writeFile(join(dir, "a.txt"), "a");
		await writeFile(join(dir, "nested/b.txt"), "b");

		const entries = await listProjectFiles(dir);
		assert.deepEqual(
			entries.map((e) => ({ relPath: e.relPath, gitStatus: e.gitStatus })),
			[
				{ relPath: "a.txt", gitStatus: undefined },
				{ relPath: "nested/b.txt", gitStatus: undefined },
			],
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
