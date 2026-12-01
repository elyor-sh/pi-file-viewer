/**
 * Candidate file discovery for the /view picker.
 *
 * Prefers git (cached + untracked, .gitignore aware) and attaches current
 * working-tree / index git statuses. Falls back to a bounded directory walk
 * for projects that are not git repositories.
 */
import { execFile } from "node:child_process";
import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type GitFileStatus = "M" | "A" | "?" | "R" | "U";

export interface FileEntry {
	absPath: string;
	/** Path relative to the listing root, using forward slashes. */
	relPath: string;
	gitStatus?: GitFileStatus;
}

export interface ParsedGitStatus {
	statuses: Map<string, GitFileStatus>;
	deleted: Set<string>;
}

const IGNORED_DIRECTORIES = new Set([
	".git",
	".hg",
	".svn",
	"node_modules",
	"bower_components",
	"dist",
	"build",
	"out",
	"coverage",
	"target",
	"vendor",
	".venv",
	"venv",
	"__pycache__",
	".next",
	".nuxt",
	".turbo",
	".cache",
	".idea",
	".vscode",
	".DS_Store",
]);

const DEFAULT_LIMIT = 20000;

function toEntries(root: string, paths: readonly string[], limit: number): FileEntry[] {
	const seen = new Set<string>();
	const entries: FileEntry[] = [];
	for (const path of paths) {
		const relPath = path.replaceAll("\\", "/").replace(/^\.\//, "");
		if (!relPath || relPath.endsWith("/") || seen.has(relPath)) continue;
		seen.add(relPath);
		entries.push({ absPath: resolve(root, relPath), relPath });
		if (entries.length >= limit) break;
	}
	return entries;
}

function classifyGitXY(x: string, y: string): GitFileStatus | undefined {
	if (x === "?" && y === "?") return "?";
	if (x === "U" || y === "U" || (x === "A" && y === "A")) return "U";
	if (x === "R") return "R";
	if (x === "A" || x === "C" || y === "A") return "A";
	if (x === "M" || y === "M" || x === "T" || y === "T") return "M";
	return undefined;
}

/**
 * Parse `git status --porcelain=v1 -z -uall` output into paths relative to
 * `listingRoot` (resolved against `gitTopLevel`).
 */
export function parseGitStatusPorcelain(stdout: string, gitTopLevel: string, listingRoot: string): ParsedGitStatus {
	const statuses = new Map<string, GitFileStatus>();
	const deleted = new Set<string>();
	if (!stdout) return { statuses, deleted };

	const records = stdout.split("\0");
	const normalizedTop = resolve(gitTopLevel);
	const normalizedRoot = resolve(listingRoot);

	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (!record || record.length < 4) continue;
		const x = record[0] ?? " ";
		const y = record[1] ?? " ";
		const repoRelPath = record.slice(3);

		// Renames and copies in -z format emit two NUL-delimited paths: newPath\0oldPath\0.
		if (x === "R" || x === "C") {
			i++;
		}

		if (x === "!" && y === "!") continue;

		const abs = resolve(normalizedTop, repoRelPath);
		const rel = relative(normalizedRoot, abs).replaceAll("\\", "/");
		if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;

		if (y === "D" || (x === "D" && y === " ")) {
			deleted.add(rel);
			statuses.delete(rel);
			continue;
		}
		if (x === "D") continue;

		const status = classifyGitXY(x, y);
		if (status) {
			deleted.delete(rel);
			statuses.set(rel, status);
		}
	}

	return { statuses, deleted };
}

async function getGitStatus(root: string): Promise<ParsedGitStatus | undefined> {
	try {
		const [topResult, statusResult] = await Promise.all([
			execFileAsync("git", ["rev-parse", "--show-toplevel"], {
				cwd: root,
				timeout: 5000,
				encoding: "utf8",
			}),
			// --no-optional-locks: never take index.lock, so agents committing in this
			// worktree cannot collide with the viewer's read-only status call.
			execFileAsync("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall"], {
				cwd: root,
				timeout: 8000,
				maxBuffer: 16 * 1024 * 1024,
				encoding: "utf8",
			}),
		]);
		const gitTopLevel = topResult.stdout.trim();
		if (!gitTopLevel) return undefined;
		const [realTop, realRoot] = await Promise.all([
			realpath(gitTopLevel).catch(() => resolve(gitTopLevel)),
			realpath(root).catch(() => resolve(root)),
		]);
		return parseGitStatusPorcelain(statusResult.stdout, realTop, realRoot);
	} catch {
		return undefined;
	}
}

async function listWithGit(root: string, limit: number): Promise<FileEntry[] | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
			cwd: root,
			timeout: 8000,
			maxBuffer: 64 * 1024 * 1024,
			encoding: "utf8",
		});
		const paths = stdout.split("\0").filter(Boolean);
		if (paths.length === 0) return undefined;
		return toEntries(root, paths, limit);
	} catch {
		return undefined;
	}
}

async function listWithWalk(root: string, limit: number): Promise<FileEntry[]> {
	const entries: FileEntry[] = [];
	const stack: Array<{ dir: string; rel: string }> = [{ dir: root, rel: "" }];

	while (stack.length > 0 && entries.length < limit) {
		const current = stack.pop();
		if (!current) break;
		let dirents;
		try {
			dirents = await readdir(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const dirent of dirents) {
			if (entries.length >= limit) break;
			const relPath = current.rel ? `${current.rel}/${dirent.name}` : dirent.name;
			if (dirent.isSymbolicLink()) continue;
			if (dirent.isDirectory()) {
				if (IGNORED_DIRECTORIES.has(dirent.name)) continue;
				stack.push({ dir: join(current.dir, dirent.name), rel: relPath });
				continue;
			}
			if (!dirent.isFile()) continue;
			entries.push({ absPath: join(current.dir, dirent.name), relPath });
		}
	}

	return entries;
}

/** List project files for the picker, sorted by path for stable display. */
export async function listProjectFiles(root: string, limit = DEFAULT_LIMIT): Promise<FileEntry[]> {
	const absoluteRoot = resolve(root);
	const [gitEntries, gitStatus] = await Promise.all([listWithGit(absoluteRoot, limit), getGitStatus(absoluteRoot)]);

	let entries = gitEntries ?? (await listWithWalk(absoluteRoot, limit));
	if (gitStatus) {
		if (gitStatus.deleted.size > 0) {
			entries = entries.filter((entry) => !gitStatus.deleted.has(entry.relPath));
		}
		for (const entry of entries) {
			const status = gitStatus.statuses.get(entry.relPath);
			if (status) entry.gitStatus = status;
		}
	}

	entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
	return entries;
}
