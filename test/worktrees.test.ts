import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
	countStatusRecords,
	countWorktreeChanges,
	findCurrentWorktreeIndex,
	formatWorktreePath,
	listGitWorktrees,
	parseGitWorktreePorcelain,
	resolveWorktreeMatch,
	worktreeLabel,
	type GitWorktree,
} from "../src/worktrees.ts";

const execFileAsync = promisify(execFile);

test("parseGitWorktreePorcelain parses main, linked, detached, locked, and skips bare/prunable", () => {
	const stdout = [
		"worktree /repos/app",
		"HEAD 1111111111111111111111111111111111111111",
		"branch refs/heads/main",
		"",
		"worktree /repos/app with spaces",
		"HEAD 2222222222222222222222222222222222222222",
		"branch refs/heads/feat/agent-task",
		"locked reason here",
		"",
		"worktree /repos/app-detached",
		"HEAD 3333333333333333333333333333333333333333",
		"detached",
		"",
		"worktree /repos/app-stale",
		"HEAD 4444444444444444444444444444444444444444",
		"branch refs/heads/old",
		"prunable gitdir file points to non-existent location",
		"",
		"worktree /repos/bare.git",
		"bare",
		"",
	].join("\n");

	const parsed = parseGitWorktreePorcelain(stdout);
	assert.equal(parsed.length, 3);
	assert.deepEqual(parsed[0], {
		path: "/repos/app",
		head: "1111111111111111111111111111111111111111",
		branch: "main",
		detached: undefined,
		isMain: true,
		locked: undefined,
		prunable: undefined,
	});
	assert.deepEqual(parsed[1], {
		path: "/repos/app with spaces",
		head: "2222222222222222222222222222222222222222",
		branch: "feat/agent-task",
		detached: undefined,
		isMain: false,
		locked: true,
		prunable: undefined,
	});
	assert.deepEqual(parsed[2], {
		path: "/repos/app-detached",
		head: "3333333333333333333333333333333333333333",
		branch: undefined,
		detached: true,
		isMain: false,
		locked: undefined,
		prunable: undefined,
	});
});

test("worktreeLabel and formatWorktreePath format branches, detached heads, nested and sibling paths", () => {
	assert.equal(
		worktreeLabel({ path: "/repo", head: "abcdef1234", branch: "feat/x", isMain: false }),
		"feat/x",
	);
	assert.equal(
		worktreeLabel({ path: "/repo", head: "abcdef1234567", detached: true, isMain: false }),
		"detached@abcdef1",
	);

	assert.equal(formatWorktreePath("/home/u/repo", "/home/u/repo", "/home/u"), "repo");
	assert.equal(formatWorktreePath("/home/u/repo/.worktrees/t1", "/home/u/repo", "/home/u"), "./.worktrees/t1");
	assert.equal(formatWorktreePath("/home/u/repo-t2", "/home/u/repo", "/home/u"), "../repo-t2");
	assert.equal(formatWorktreePath("/home/u/other/wt", "/home/u/repo", "/home/u"), "~/other/wt");
});

test("findCurrentWorktreeIndex selects longest matching worktree path for nested worktrees", () => {
	const paths = ["/repo", "/repo/.worktrees/task-1", "/repo-sibling"];
	assert.equal(findCurrentWorktreeIndex(paths, "/repo/src"), 0);
	assert.equal(findCurrentWorktreeIndex(paths, "/repo/.worktrees/task-1"), 1);
	assert.equal(findCurrentWorktreeIndex(paths, "/repo/.worktrees/task-1/src"), 1);
	assert.equal(findCurrentWorktreeIndex(paths, "/repo-sibling/sub"), 2);
});

test("resolveWorktreeMatch matches branch, basename, path, and substring", () => {
	const worktrees: GitWorktree[] = [
		{ path: "/repos/app", head: "111", branch: "main", isMain: true },
		{ path: "/repos/app/.worktrees/agent-auth", head: "222", branch: "feat/auth", isMain: false },
	];
	assert.equal(resolveWorktreeMatch(worktrees, "feat/auth")?.path, "/repos/app/.worktrees/agent-auth");
	assert.equal(resolveWorktreeMatch(worktrees, "agent-auth")?.path, "/repos/app/.worktrees/agent-auth");
	assert.equal(resolveWorktreeMatch(worktrees, "auth")?.path, "/repos/app/.worktrees/agent-auth");
	assert.equal(resolveWorktreeMatch(worktrees, "nonexistent"), undefined);
});

test("listGitWorktrees discovers linked worktrees and counts uncommitted changes", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-fv-worktree-"));
	const mainRepo = join(dir, "repo");
	const nestedWt = join(mainRepo, ".worktrees", "task-1");
	const siblingWt = join(dir, "repo-task-2");
	try {
		await mkdir(join(mainRepo, "src"), { recursive: true });
		await execFileAsync("git", ["init", "-b", "main"], { cwd: mainRepo });
		await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo });
		await execFileAsync("git", ["config", "user.name", "Test"], { cwd: mainRepo });
		await writeFile(join(mainRepo, ".gitignore"), ".worktrees/\n");
		await writeFile(join(mainRepo, "src/index.ts"), "export const x = 1;\n");
		await execFileAsync("git", ["add", "."], { cwd: mainRepo });
		await execFileAsync("git", ["commit", "-m", "init"], { cwd: mainRepo });

		await execFileAsync("git", ["worktree", "add", "-b", "feat/task-1", nestedWt], { cwd: mainRepo });
		await execFileAsync("git", ["worktree", "add", "-b", "fix/task-2", siblingWt], { cwd: mainRepo });

		// Modify files in nestedWt and siblingWt
		await writeFile(join(nestedWt, "src/index.ts"), "export const x = 2;\n");
		await writeFile(join(nestedWt, "src/extra.ts"), "export const extra = 1;\n");
		await writeFile(join(siblingWt, "src/index.ts"), "export const x = 3;\n");

		const fromMain = await listGitWorktrees(mainRepo);
		assert.equal(fromMain.length, 3);
		const byBranch = new Map(fromMain.map((wt) => [wt.branch, wt]));
		assert.equal(byBranch.get("main")?.isMain, true);
		assert.equal(byBranch.get("main")?.isCurrent, true);
		assert.equal(await countWorktreeChanges(mainRepo), 0);

		assert.equal(byBranch.get("feat/task-1")?.isCurrent, false);
		assert.equal(await countWorktreeChanges(nestedWt), 2);

		assert.equal(byBranch.get("fix/task-2")?.isCurrent, false);
		assert.equal(await countWorktreeChanges(siblingWt), 1);

		// Cached briefly; `force` re-runs git and sees new work.
		await writeFile(join(siblingWt, "src/more.ts"), "x");
		assert.equal(await countWorktreeChanges(siblingWt), 1);
		assert.equal(await countWorktreeChanges(siblingWt, { force: true }), 2);
		// Listing worktrees stays cheap: it never runs git status.
		assert.equal(fromMain.every((wt) => wt.changedCount === undefined), true);

		// Running from inside nestedWt subdirectory identifies feat/task-1 as current
		const fromNested = await listGitWorktrees(join(nestedWt, "src"));
		const nestedCurrent = fromNested.find((wt) => wt.isCurrent);
		assert.equal(nestedCurrent?.branch, "feat/task-1");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("countStatusRecords counts entries once, including renames", () => {
	const out = [" M a.ts", "R  new.ts", "old.ts", "?? dir/", "!! ignored", ""].join("\0");
	assert.equal(countStatusRecords(out), 3);
	assert.equal(countStatusRecords(""), 0);
});

test("listGitWorktrees returns empty array outside git repositories", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-fv-nowt-"));
	try {
		const worktrees = await listGitWorktrees(dir);
		assert.deepEqual(worktrees, []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
