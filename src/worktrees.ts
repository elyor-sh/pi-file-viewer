/**
 * Git worktree discovery, status counting, and display helpers.
 * Kept free of Pi UI imports so parsing and path formatting are unit-testable.
 */
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitWorktree {
	path: string;
	head: string;
	branch?: string;
	detached?: boolean;
	isMain: boolean;
	locked?: boolean;
	prunable?: boolean;
	isCurrent?: boolean;
	changedCount?: number;
}

/**
 * Parse `git worktree list --porcelain` output.
 * Skips bare and prunable worktrees that cannot be browsed on disk.
 */
export function parseGitWorktreePorcelain(stdout: string): GitWorktree[] {
	if (!stdout.trim()) return [];

	const lines = stdout.split(/\r?\n/);
	const worktrees: GitWorktree[] = [];
	let current: {
		path?: string;
		head: string;
		branch?: string;
		detached?: boolean;
		bare?: boolean;
		locked?: boolean;
		prunable?: boolean;
	} | null = null;
	let blockIndex = 0;

	const flush = () => {
		if (!current) return;
		const index = blockIndex++;
		if (current.path && !current.bare && !current.prunable) {
			worktrees.push({
				path: current.path,
				head: current.head,
				branch: current.branch,
				detached: current.detached,
				isMain: index === 0,
				locked: current.locked,
				prunable: current.prunable,
			});
		}
		current = null;
	};

	for (const line of lines) {
		if (line === "") {
			flush();
			continue;
		}
		if (line.startsWith("worktree ")) {
			flush();
			current = { path: line.slice("worktree ".length), head: "" };
			continue;
		}
		if (!current) continue;
		if (line.startsWith("HEAD ")) {
			current.head = line.slice("HEAD ".length).trim();
		} else if (line.startsWith("branch ")) {
			const ref = line.slice("branch ".length).trim();
			current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
		} else if (line === "detached") {
			current.detached = true;
		} else if (line === "bare") {
			current.bare = true;
		} else if (line === "locked" || line.startsWith("locked ")) {
			current.locked = true;
		} else if (line === "prunable" || line.startsWith("prunable ")) {
			current.prunable = true;
		}
	}
	flush();

	return worktrees;
}

/** Human-readable branch/ref label for a worktree. */
export function worktreeLabel(worktree: GitWorktree): string {
	if (worktree.branch) return worktree.branch;
	if (worktree.detached) {
		const shortHead = worktree.head.slice(0, 7);
		return shortHead ? `detached@${shortHead}` : "detached";
	}
	return basename(worktree.path) || worktree.path;
}

/** Compact path label relative to the main worktree or home directory. */
export function formatWorktreePath(worktreePath: string, mainWorktreePath?: string, home = homedir()): string {
	const resolved = resolve(worktreePath);
	if (mainWorktreePath) {
		const resolvedMain = resolve(mainWorktreePath);
		if (resolved === resolvedMain) return basename(resolved) || ".";
		const rel = relative(resolvedMain, resolved).replaceAll("\\", "/");
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return `./${rel}`;
		if (dirname(resolved) === dirname(resolvedMain)) return `../${basename(resolved)}`;
	}
	if (home && (resolved === home || resolved.startsWith(`${home}/`) || resolved.startsWith(`${home}\\`))) {
		return `~${resolved.slice(home.length)}`.replaceAll("\\", "/");
	}
	return worktreePath;
}

/** Match a worktree by longest containing path against normalized paths. */
export function findCurrentWorktreeIndex(
	worktreePaths: readonly string[],
	targetPath: string,
): number {
	const normalizedTarget = resolve(targetPath);
	let bestIndex = -1;
	let bestLength = -1;
	for (let i = 0; i < worktreePaths.length; i++) {
		const candidate = resolve(worktreePaths[i] ?? "");
		if (!candidate) continue;
		const rel = relative(candidate, normalizedTarget);
		if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
			if (candidate.length > bestLength) {
				bestLength = candidate.length;
				bestIndex = i;
			}
		}
	}
	return bestIndex;
}

/** Resolve a CLI query (branch name, folder basename, or path) to a worktree. */
export function resolveWorktreeMatch(worktrees: readonly GitWorktree[], query: string): GitWorktree | undefined {
	const needle = query.trim();
	if (!needle) return undefined;
	const resolvedNeedle = resolve(needle);

	const exact =
		worktrees.find((wt) => wt.branch === needle) ??
		worktrees.find((wt) => basename(wt.path) === needle) ??
		worktrees.find((wt) => resolve(wt.path) === resolvedNeedle);
	if (exact) return exact;

	const lower = needle.toLowerCase();
	return (
		worktrees.find((wt) => wt.branch?.toLowerCase().includes(lower)) ??
		worktrees.find((wt) => basename(wt.path).toLowerCase().includes(lower)) ??
		worktrees.find((wt) => wt.path.toLowerCase().includes(lower))
	);
}

/**
 * Discover git worktrees for the repository containing `root`.
 *
 * Cheap by design (one `git worktree list` plus realpath calls): change counts are
 * fetched separately with `countWorktreeChanges` so the UI never waits for N
 * `git status` runs before it can show the list.
 */
export async function listGitWorktrees(root: string): Promise<GitWorktree[]> {
	const absoluteRoot = resolve(root);
	let porcelain: string;
	let topLevel = "";

	try {
		const [wtResult, topResult] = await Promise.all([
			execFileAsync("git", ["worktree", "list", "--porcelain"], {
				cwd: absoluteRoot,
				timeout: 5000,
				maxBuffer: 4 * 1024 * 1024,
				encoding: "utf8",
			}),
			execFileAsync("git", ["rev-parse", "--show-toplevel"], {
				cwd: absoluteRoot,
				timeout: 5000,
				encoding: "utf8",
			}).catch(() => ({ stdout: "" })),
		]);
		porcelain = wtResult.stdout;
		topLevel = topResult.stdout.trim();
	} catch {
		return [];
	}

	const parsed = parseGitWorktreePorcelain(porcelain);
	if (parsed.length === 0) return [];

	const realTarget = await realpath(topLevel || absoluteRoot).catch(() => resolve(topLevel || absoluteRoot));
	const resolvedPairs = await Promise.all(
		parsed.map(async (wt) => ({
			wt,
			realPath: await realpath(wt.path).catch(() => undefined),
		})),
	);

	const existing = resolvedPairs.filter((pair): pair is { wt: GitWorktree; realPath: string } => pair.realPath !== undefined);
	if (existing.length === 0) return [];

	const currentIdx = findCurrentWorktreeIndex(
		existing.map((item) => item.realPath),
		realTarget,
	);

	return existing.map((item, idx) => ({
		...item.wt,
		isCurrent: idx === currentIdx,
	}));
}

/** Count changed/untracked entries in `git status --porcelain=v1 -z` output. */
export function countStatusRecords(stdout: string): number {
	if (!stdout) return 0;
	const records = stdout.split("\0");
	let count = 0;
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (!record || record.length < 4) continue;
		const x = record[0];
		// Renames/copies carry the original path as an extra NUL-separated record.
		if (x === "R" || x === "C") i++;
		if (x === "!") continue;
		count++;
	}
	return count;
}

const STATUS_TTL_MS = 5000;
const STATUS_CONCURRENCY = 2;

interface StatusCacheEntry {
	at: number;
	count?: number;
	pending?: Promise<number | undefined>;
}

const statusCache = new Map<string, StatusCacheEntry>();
const statusQueue: Array<() => void> = [];
let statusRunning = 0;

function withStatusSlot<T>(task: () => Promise<T>): Promise<T> {
	return new Promise<T>((resolvePromise, reject) => {
		const run = () => {
			statusRunning++;
			task()
				.then(resolvePromise, reject)
				.finally(() => {
					statusRunning--;
					statusQueue.shift()?.();
				});
		};
		if (statusRunning < STATUS_CONCURRENCY) run();
		else statusQueue.push(run);
	});
}

/**
 * Number of uncommitted entries in a worktree, or undefined when git fails.
 *
 * - `--no-optional-locks` keeps us from taking `index.lock`, so agents running git in
 *   the same worktree never fail with "index.lock exists" because the viewer looked.
 * - `--untracked-files=normal` reports an untracked directory once instead of walking it.
 * - Results are cached briefly, concurrent callers share one process, and at most
 *   `STATUS_CONCURRENCY` git processes run at a time so the TUI keeps its CPU.
 */
export function countWorktreeChanges(path: string, options: { force?: boolean } = {}): Promise<number | undefined> {
	const key = resolve(path);
	const cached = statusCache.get(key);
	if (cached?.pending) return cached.pending;
	if (!options.force && cached && cached.count !== undefined && Date.now() - cached.at < STATUS_TTL_MS) {
		return Promise.resolve(cached.count);
	}
	const pending = withStatusSlot(async () => {
		try {
			const { stdout } = await execFileAsync(
				"git",
				["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=dirty"],
				{ cwd: key, timeout: 8000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
			);
			return countStatusRecords(stdout);
		} catch {
			return undefined;
		}
	}).then((count) => {
		statusCache.set(key, { at: Date.now(), count });
		return count;
	});
	statusCache.set(key, { at: cached?.at ?? 0, count: cached?.count, pending });
	return pending;
}

/** Last known change count without starting git (for instant first paint). */
export function cachedWorktreeChanges(path: string): number | undefined {
	return statusCache.get(resolve(path))?.count;
}
