/**
 * Candidate file discovery for the /view picker.
 *
 * Prefers git (cached + untracked, .gitignore aware) and falls back to a
 * bounded directory walk for projects that are not git repositories.
 */
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface FileEntry {
	absPath: string;
	/** Path relative to the listing root, using forward slashes. */
	relPath: string;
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
	const entries = (await listWithGit(absoluteRoot, limit)) ?? (await listWithWalk(absoluteRoot, limit));
	entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
	return entries;
}
