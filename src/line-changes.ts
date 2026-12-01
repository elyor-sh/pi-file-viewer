/**
 * Per-line git change markers for the reader gutter (like an editor's diff gutter).
 *
 * Everything here is async and cheap: one `git diff -U0` (plus one `git status` when
 * the caller does not already know the file's status). The viewer applies the result
 * whenever it arrives, so opening a file never waits for git.
 */
import { execFile } from "node:child_process";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";
import type { GitFileStatus } from "./files.ts";

const execFileAsync = promisify(execFile);

export type LineChangeKind = "added" | "modified";

export interface LineChanges {
	/** 0-based line index -> change kind. Empty when `wholeFile` is set. */
	lines: Map<number, LineChangeKind>;
	/** 0-based line indexes with deleted lines right after them; -1 means "before the first line". */
	deletions: Set<number>;
	/** 0-based first line of every change block, ascending and unique. */
	starts: number[];
	added: number;
	modified: number;
	deleted: number;
	/** The whole file is new (untracked or added): every line counts as added. */
	wholeFile: boolean;
}

/** Status hint from the picker: a git status, "clean", or undefined when unknown. */
export type LineChangeStatusHint = GitFileStatus | "clean" | undefined;

function emptyChanges(): LineChanges {
	return { lines: new Map(), deletions: new Set(), starts: [], added: 0, modified: 0, deleted: 0, wholeFile: false };
}

function wholeFileChanges(lineCount: number): LineChanges {
	return { ...emptyChanges(), starts: lineCount > 0 ? [0] : [], added: lineCount, wholeFile: true };
}

/** Parse `git diff -U0` hunk headers into per-line markers for the new file. */
export function parseZeroContextDiff(diff: string): LineChanges {
	const changes = emptyChanges();
	const starts = new Set<number>();
	const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
	for (let match = hunk.exec(diff); match; match = hunk.exec(diff)) {
		const oldCount = match[1] === undefined ? 1 : Number(match[1]);
		const newStart = Number(match[2]);
		const newCount = match[3] === undefined ? 1 : Number(match[3]);

		if (newCount === 0) {
			// Pure deletion: `newStart` is the last line before the removed block (0 = top).
			changes.deletions.add(newStart - 1);
			changes.deleted += oldCount;
			starts.add(Math.max(0, newStart - 1));
			continue;
		}

		const first = newStart - 1;
		const modified = Math.min(oldCount, newCount);
		for (let offset = 0; offset < newCount; offset++) {
			changes.lines.set(first + offset, offset < modified ? "modified" : "added");
		}
		changes.modified += modified;
		changes.added += newCount - modified;
		if (oldCount > newCount) {
			changes.deleted += oldCount - newCount;
			changes.deletions.add(first + newCount - 1);
		}
		starts.add(first);
	}
	changes.starts = [...starts].sort((a, b) => a - b);
	return changes;
}

const GIT_OPTIONS = { timeout: 5000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" as const };

async function statusOf(cwd: string, name: string): Promise<LineChangeStatusHint> {
	try {
		const { stdout } = await execFileAsync(
			"git",
			["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", name],
			{ ...GIT_OPTIONS, cwd },
		);
		if (!stdout) return "clean";
		if (stdout.startsWith("??")) return "?";
		if (stdout.startsWith("!!")) return "clean";
		return stdout[0] === "A" ? "A" : "M";
	} catch {
		return "clean"; // not a git repository
	}
}

/**
 * Compute gutter markers for a file against HEAD (working tree + index together).
 * Returns undefined for clean files and files outside git.
 */
export async function loadLineChanges(
	absPath: string,
	lineCount: number,
	status?: LineChangeStatusHint,
): Promise<LineChanges | undefined> {
	const cwd = dirname(absPath);
	const name = basename(absPath);
	const known = status ?? (await statusOf(cwd, name));
	if (known === "clean") return undefined;
	if (known === "?") return wholeFileChanges(lineCount);
	try {
		const { stdout } = await execFileAsync(
			"git",
			["--no-optional-locks", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", "HEAD", "--", name],
			{ ...GIT_OPTIONS, cwd },
		);
		const parsed = parseZeroContextDiff(stdout);
		return parsed.starts.length > 0 ? parsed : undefined;
	} catch {
		// No HEAD yet (fresh repository): a staged new file is entirely added.
		return known === "A" ? wholeFileChanges(lineCount) : undefined;
	}
}
