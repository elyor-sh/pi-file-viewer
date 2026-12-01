/**
 * Folder-tree construction, git-change filtering, and flattening for the file picker.
 * Kept pure and free of Pi UI imports so it is directly unit-testable.
 */
import type { FileEntry, GitFileStatus } from "./files.ts";

export interface TreeFileNode {
	kind: "file";
	name: string;
	relPath: string;
	entry: FileEntry;
}

export interface TreeDirNode {
	kind: "dir";
	name: string;
	/** Directory path relative to listing root without trailing slash; "" for root. */
	relPath: string;
	children: TreeNode[];
	hasChanges: boolean;
	changedCount: number;
}

export type TreeNode = TreeDirNode | TreeFileNode;

export interface VisibleTreeRow {
	kind: "dir" | "file";
	depth: number;
	name: string;
	relPath: string;
	parentRelPath: string;
	isExpanded?: boolean;
	hasChanges?: boolean;
	changedCount?: number;
	entry?: FileEntry;
	gitStatus?: GitFileStatus;
}

function finalizeDir(dir: TreeDirNode): number {
	dir.children.sort((a, b) => {
		if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
		return a.name.localeCompare(b.name);
	});
	let count = 0;
	for (const child of dir.children) {
		if (child.kind === "dir") {
			count += finalizeDir(child);
		} else if (child.entry.gitStatus) {
			count += 1;
		}
	}
	dir.changedCount = count;
	dir.hasChanges = count > 0;
	return count;
}

/** Build a sorted folder tree from flat FileEntry items and propagate change counts. */
export function buildFileTree(entries: readonly FileEntry[]): TreeDirNode {
	const root: TreeDirNode = {
		kind: "dir",
		name: "",
		relPath: "",
		children: [],
		hasChanges: false,
		changedCount: 0,
	};
	const dirs = new Map<string, TreeDirNode>([["", root]]);

	for (const entry of entries) {
		const parts = entry.relPath.split("/").filter(Boolean);
		if (parts.length === 0) continue;

		let parent = root;
		let dirPath = "";
		for (let i = 0; i < parts.length - 1; i++) {
			const segment = parts[i] ?? "";
			dirPath = dirPath ? `${dirPath}/${segment}` : segment;
			let dir = dirs.get(dirPath);
			if (!dir) {
				dir = {
					kind: "dir",
					name: segment,
					relPath: dirPath,
					children: [],
					hasChanges: false,
					changedCount: 0,
				};
				dirs.set(dirPath, dir);
				parent.children.push(dir);
			}
			parent = dir;
		}

		const fileName = parts[parts.length - 1] ?? entry.relPath;
		parent.children.push({
			kind: "file",
			name: fileName,
			relPath: entry.relPath,
			entry,
		});
	}

	finalizeDir(root);
	return root;
}

/** Return a pruned tree containing only directories and files with git changes. */
export function filterChangedTree(root: TreeDirNode): TreeDirNode {
	const children: TreeNode[] = [];
	for (const child of root.children) {
		if (child.kind === "dir") {
			if (!child.hasChanges) continue;
			const filteredDir = filterChangedTree(child);
			if (filteredDir.children.length > 0) children.push(filteredDir);
		} else if (child.entry.gitStatus) {
			children.push(child);
		}
	}
	return {
		kind: "dir",
		name: root.name,
		relPath: root.relPath,
		children,
		hasChanges: root.hasChanges,
		changedCount: root.changedCount,
	};
}

/** Collect all directory relPaths (excluding root) that contain changed files. */
export function collectChangedDirs(root: TreeDirNode): Set<string> {
	const expanded = new Set<string>();
	const visit = (dir: TreeDirNode) => {
		for (const child of dir.children) {
			if (child.kind === "dir" && child.hasChanges) {
				expanded.add(child.relPath);
				visit(child);
			}
		}
	};
	visit(root);
	return expanded;
}

/** Flatten visible tree nodes into display rows given the currently expanded dir relPaths. */
export function flattenTree(root: TreeDirNode, expanded: ReadonlySet<string>): VisibleTreeRow[] {
	const rows: VisibleTreeRow[] = [];
	const visit = (dir: TreeDirNode, depth: number, parentRelPath: string) => {
		for (const child of dir.children) {
			if (child.kind === "dir") {
				const isExpanded = expanded.has(child.relPath);
				rows.push({
					kind: "dir",
					depth,
					name: child.name,
					relPath: child.relPath,
					parentRelPath,
					isExpanded,
					hasChanges: child.hasChanges,
					changedCount: child.changedCount,
				});
				if (isExpanded) {
					visit(child, depth + 1, child.relPath);
				}
			} else {
				rows.push({
					kind: "file",
					depth,
					name: child.name,
					relPath: child.relPath,
					parentRelPath,
					entry: child.entry,
					gitStatus: child.entry.gitStatus,
				});
			}
		}
	};
	visit(root, 0, "");
	return rows;
}
