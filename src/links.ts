/**
 * Path/URL detection and resolution for the viewer s "open link under cursor".
 *
 * The heuristics mirror what the Codex sidebar document reader does with
 * markdown links, generalized for source files: anything that looks like a
 * project path (./relative, absolute, dotted extension, ...) becomes a link.
 */
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { displayColumnAt } from "./layout.ts";
import { visibleWidth } from "@earendil-works/pi-tui";

export type LinkKind = "path" | "url";

export interface LinkToken {
	text: string;
	/** First display column (inclusive). */
	start: number;
	/** End display column (exclusive). */
	end: number;
	kind: LinkKind;
}

export interface ParsedLocation {
	path: string;
	line?: number;
	column?: number;
}

/** Extensions probed when a token has no (or an incomplete) suffix. */
export const PROBE_EXTENSIONS = [
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".json",
	".md",
	".mdx",
	".py",
	".go",
	".rs",
	".java",
	".kt",
	".swift",
	".c",
	".h",
	".cpp",
	".hpp",
	".cs",
	".rb",
	".php",
	".sh",
	".toml",
	".yaml",
	".yml",
	".css",
	".scss",
	".html",
	".vue",
	".svelte",
	".astro",
	".sql",
	".lua",
	".nix",
	".dart",
	".scala",
	".zig",
	".proto",
	".graphql",
];

const URL_RE = /\bhttps?:\/\/[^\s<>\"'`]+/g;
const TOKEN_RE = /[A-Za-z0-9_@~.$/\\:#-]+/g;
const EXTENSION_RE = /\.([A-Za-z0-9]{1,10})(?::\d+(?::\d+)?|#L\d+)?$/;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;
const CLOSING_PUNCTUATION = /[)\]}>]+$/;

function stripToken(raw: string): string {
	let token = raw.replace(TRAILING_PUNCTUATION, "");
	// Drop an unbalanced closing bracket: (./src/x.ts) -> ./src/x.ts
	while (token.length > 1) {
		const last = token[token.length - 1];
		if (!last || !CLOSING_PUNCTUATION.test(last)) break;
		token = token.slice(0, -1);
	}
	return token;
}

/** True when a token is worth asking the filesystem about. */
export function looksLikePath(token: string): boolean {
	if (token.length < 2) return false;
	const parsed = parseLocation(token);
	if (!parsed) return false;
	const path = parsed.path;
	if (!path || path.includes("://")) return false;
	if (path.startsWith("./") || path.startsWith("../") || path.startsWith("~/") || path.startsWith("/")) return true;
	if (path.includes("/")) return true;
	if (EXTENSION_RE.test(path)) return true;
	return false;
}

/** All links on one tab-expanded line. */
export function findLinks(line: string): LinkToken[] {
	const links: LinkToken[] = [];
	const urlRanges: Array<[number, number]> = [];

	URL_RE.lastIndex = 0;
	for (let match = URL_RE.exec(line); match; match = URL_RE.exec(line)) {
		const raw = match[0];
		const startOffset = match.index;
		if (!raw) continue;
		urlRanges.push([startOffset, startOffset + raw.length]);
		const start = displayColumnAt(line, startOffset);
		links.push({ text: raw, start, end: start + visibleWidth(raw), kind: "url" });
	}

	TOKEN_RE.lastIndex = 0;
	for (let match = TOKEN_RE.exec(line); match; match = TOKEN_RE.exec(line)) {
		const raw = match[0];
		const offset = match.index;
		if (!raw) continue;
		if (urlRanges.some(([start, end]) => offset >= start && offset < end)) continue;
		// Tokens preceded by a word character belong to a larger identifier.
		const previous = offset > 0 ? line[offset - 1] : undefined;
		if (previous && /[A-Za-z0-9_]/.test(previous)) continue;
		const token = stripToken(raw);
		if (!looksLikePath(token)) continue;
		const start = displayColumnAt(line, offset);
		const end = start + visibleWidth(token);
		if (links.some((link) => start < link.end && end > link.start)) continue;
		links.push({ text: token, start, end, kind: "path" });
	}

	links.sort((a, b) => a.start - b.start);
	return links;
}

/** Link covering a display column, inclusive on both ends. */
export function linkAt(line: string, column: number): LinkToken | undefined {
	return findLinks(line).find((link) => column >= link.start && column < Math.max(link.start + 1, link.end));
}

/** Parse path:line:column, path#L12 or a Windows path. */
export function parseLocation(text: string): ParsedLocation | undefined {
	let value = text.trim();
	if (!value) return undefined;
	value = value.replace(/^[`'"(<\[]+/, "");
	value = value.replace(/[`'">)\],]+$/, "");
	if (!value) return undefined;

	const hash = /^(.*)#L(\d+)$/.exec(value);
	if (hash?.[1]) {
		return { path: hash[1], line: Number(hash[2]), column: undefined };
	}

	const isWindowsPath = /^[A-Za-z]:[\\/]/.test(value);
	const location = /^(.*?):(\d+)(?::(\d+))?$/.exec(value);
	if (location?.[1] && !(isWindowsPath && location[1].length === 1)) {
		return {
			path: location[1],
			line: Number(location[2]),
			column: location[3] ? Number(location[3]) : undefined,
		};
	}
	return { path: value, line: undefined, column: undefined };
}

export type StatKind = "file" | "dir" | null;
export type StatLike = (absolutePath: string) => Promise<StatKind>;

const defaultStat: StatLike = async (absolutePath) => {
	try {
		const info = await stat(absolutePath);
		if (info.isFile()) return "file";
		if (info.isDirectory()) return "dir";
		return null;
	} catch {
		return null;
	}
};

export interface ResolveOptions {
	/** Directory of the file containing the link. */
	baseDir: string;
	/** Project root used as a second base and for @/ aliases. */
	root: string;
	stat?: StatLike;
}

export interface ResolvedLink {
	path: string;
	line?: number;
	column?: number;
}

function candidatePaths(tokenPath: string, baseDir: string, root: string): string[] {
	if (tokenPath.startsWith("~/")) {
		return [join(homedir(), tokenPath.slice(2))];
	}
	if (isAbsolute(tokenPath)) {
		return [tokenPath];
	}

	const candidates: string[] = [];
	if (tokenPath.startsWith("@/")) {
		const relativePart = tokenPath.slice(2);
		candidates.push(resolve(root, relativePart), resolve(root, "src", relativePart));
	}
	candidates.push(resolve(baseDir, tokenPath), resolve(root, tokenPath));
	return [...new Set(candidates)];
}

async function probe(path: string, statLike: StatLike): Promise<string | undefined> {
	const kind = await statLike(path);
	if (kind === "file") return path;
	if (kind === "dir") {
		for (const extension of PROBE_EXTENSIONS) {
			const indexPath = join(path, `index${extension}`);
			if ((await statLike(indexPath)) === "file") return indexPath;
		}
		return undefined;
	}
	if (EXTENSION_RE.test(path)) return undefined;
	for (const extension of PROBE_EXTENSIONS) {
		const withExtension = `${path}${extension}`;
		if ((await statLike(withExtension)) === "file") return withExtension;
	}
	return undefined;
}

/** Resolve a link token to an existing file, probing extensions and index files. */
export async function resolvePathToken(token: string, options: ResolveOptions): Promise<ResolvedLink | undefined> {
	const parsed = parseLocation(token);
	if (!parsed) return undefined;
	const statLike = options.stat ?? defaultStat;

	for (const candidate of candidatePaths(parsed.path, options.baseDir, options.root)) {
		const found = await probe(candidate, statLike);
		if (found) return { path: found, line: parsed.line, column: parsed.column };
	}
	return undefined;
}
