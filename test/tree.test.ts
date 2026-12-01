import assert from "node:assert/strict";
import test from "node:test";
import type { FileEntry } from "../src/files.ts";
import { buildFileTree, collectChangedDirs, filterChangedTree, flattenTree } from "../src/tree.ts";

function entry(relPath: string, gitStatus?: FileEntry["gitStatus"]): FileEntry {
	return { absPath: `/repo/${relPath}`, relPath, gitStatus };
}

test("buildFileTree sorts directories before files and propagates change counts", () => {
	const tree = buildFileTree([
		entry("zeta.ts"),
		entry("alpha.ts", "M"),
		entry("src/viewer.ts", "M"),
		entry("src/nested/new.ts", "?"),
		entry("docs/readme.md"),
	]);

	assert.equal(tree.hasChanges, true);
	assert.equal(tree.changedCount, 3);
	assert.deepEqual(
		tree.children.map((c) => c.name),
		["docs", "src", "alpha.ts", "zeta.ts"],
	);

	const docs = tree.children[0];
	assert.equal(docs?.kind, "dir");
	if (docs?.kind === "dir") {
		assert.equal(docs.hasChanges, false);
		assert.equal(docs.changedCount, 0);
	}

	const src = tree.children[1];
	assert.equal(src?.kind, "dir");
	if (src?.kind === "dir") {
		assert.equal(src.hasChanges, true);
		assert.equal(src.changedCount, 2);
	}
});

test("filterChangedTree keeps only changed branches and collectChangedDirs returns them", () => {
	const tree = buildFileTree([
		entry("clean.ts"),
		entry("docs/guide.md"),
		entry("src/clean.ts"),
		entry("src/nested/mod.ts", "M"),
		entry("test/new.test.ts", "A"),
	]);

	const changed = filterChangedTree(tree);
	assert.deepEqual(
		changed.children.map((c) => c.name),
		["src", "test"],
	);

	const expanded = collectChangedDirs(changed);
	assert.deepEqual([...expanded].sort(), ["src", "src/nested", "test"]);

	const rows = flattenTree(changed, expanded);
	assert.deepEqual(
		rows.map((r) => `${"  ".repeat(r.depth)}${r.kind}:${r.name}:${r.gitStatus ?? ""}`),
		[
			"dir:src:",
			"  dir:nested:",
			"    file:mod.ts:M",
			"dir:test:",
			"  file:new.test.ts:A",
		],
	);
});

test("flattenTree starts collapsed when expanded set is empty and reveals children when expanded", () => {
	const tree = buildFileTree([
		entry("README.md"),
		entry("src/a.ts"),
		entry("src/sub/b.ts", "?"),
	]);

	const collapsed = flattenTree(tree, new Set());
	assert.deepEqual(
		collapsed.map((r) => ({ kind: r.kind, relPath: r.relPath, depth: r.depth, parentRelPath: r.parentRelPath })),
		[
			{ kind: "dir", relPath: "src", depth: 0, parentRelPath: "" },
			{ kind: "file", relPath: "README.md", depth: 0, parentRelPath: "" },
		],
	);

	const oneExpanded = flattenTree(tree, new Set(["src"]));
	assert.deepEqual(
		oneExpanded.map((r) => ({ kind: r.kind, relPath: r.relPath, depth: r.depth, parentRelPath: r.parentRelPath })),
		[
			{ kind: "dir", relPath: "src", depth: 0, parentRelPath: "" },
			{ kind: "dir", relPath: "src/sub", depth: 1, parentRelPath: "src" },
			{ kind: "file", relPath: "src/a.ts", depth: 1, parentRelPath: "src" },
			{ kind: "file", relPath: "README.md", depth: 0, parentRelPath: "" },
		],
	);
});
