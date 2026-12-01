/**
 * Chat references for code ranges, e.g. `src/main.tsx#L42-L65`.
 * GitHub-style anchors are what agents (and humans) already recognise.
 */
import { isAbsolute, relative } from "node:path";

/** Path relative to `cwd` when the file is inside it, absolute otherwise; lines are 1-based. */
export function formatLineReference(absPath: string, cwd: string, fromLine: number, toLine: number): string {
	const rel = relative(cwd, absPath);
	const path = !rel || rel.startsWith("..") || isAbsolute(rel) ? absPath : rel.split("\\").join("/");
	const first = Math.min(fromLine, toLine);
	const last = Math.max(fromLine, toLine);
	return first === last ? `${path}#L${first}` : `${path}#L${first}-L${last}`;
}
