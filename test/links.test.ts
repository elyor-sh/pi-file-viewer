import assert from "node:assert/strict";
import test from "node:test";
import { findLinks, linkAt, parseLocation, resolvePathToken, type StatLike } from "../src/links.ts";

test("findLinks finds import specifiers and line locations", () => {
	const links = findLinks("import { addDays } from './shared/dates';");
	assert.deepEqual(
		links.map((link) => [link.text, link.kind]),
		[["./shared/dates", "path"]],
	);

	const located = findLinks("see src/lib/file.ts:12:3 for details");
	assert.deepEqual(
		located.map((link) => link.text),
		["src/lib/file.ts:12:3"],
	);
});

test("findLinks ignores bare modules, prose and URLs as paths", () => {
	assert.deepEqual(findLinks("import { Hono } from 'hono';"), []);
	assert.deepEqual(findLinks("const answer = 42;"), []);
	const url = findLinks("docs: https://example.com/a.ts");
	assert.equal(url.length, 1);
	assert.equal(url[0]?.kind, "url");
});

test("linkAt resolves a display column", () => {
	const line = "x ./src/app.ts y";
	assert.equal(linkAt(line, 3)?.text, "./src/app.ts");
	assert.equal(linkAt(line, 0), undefined);
	assert.equal(linkAt(line, 20), undefined);
});

test("parseLocation understands :line, :line:column, #L and Windows paths", () => {
	assert.deepEqual(parseLocation("./a.ts:12"), { path: "./a.ts", line: 12, column: undefined });
	assert.deepEqual(parseLocation("./a.ts:12:3"), { path: "./a.ts", line: 12, column: 3 });
	assert.deepEqual(parseLocation("src/a.ts#L9"), { path: "src/a.ts", line: 9, column: undefined });
	assert.deepEqual(parseLocation("C:\\proj\\a.ts"), { path: "C:\\proj\\a.ts", line: undefined, column: undefined });
	assert.deepEqual(parseLocation("(./a.ts)"), { path: "./a.ts", line: undefined, column: undefined });
});

function fakeStat(files: string[]): StatLike {
	const set = new Set(files);
	return async (path) => {
		if (set.has(path)) return "file";
		if (files.some((file) => file.startsWith(`${path}/`))) return "dir";
		return null;
	};
}

test("resolvePathToken resolves relative paths and probes extensions", async () => {
	const statLike = fakeStat(["/proj/src/shared/dates.ts"]);
	const resolved = await resolvePathToken("./shared/dates", { baseDir: "/proj/src", root: "/proj", stat: statLike });
	assert.deepEqual(resolved, { path: "/proj/src/shared/dates.ts", line: undefined, column: undefined });
});

test("resolvePathToken resolves root-relative, index files and @/ aliases", async () => {
	const rootRelative = await resolvePathToken("src/app.tsx", { baseDir: "/proj/lib", root: "/proj", stat: fakeStat(["/proj/src/app.tsx"]) });
	assert.equal(rootRelative?.path, "/proj/src/app.tsx");

	const indexFile = await resolvePathToken("../lib", { baseDir: "/proj/src", root: "/proj", stat: fakeStat(["/proj/lib/index.ts"]) });
	assert.equal(indexFile?.path, "/proj/lib/index.ts");

	const alias = await resolvePathToken("@/components/button", { baseDir: "/proj/app", root: "/proj", stat: fakeStat(["/proj/src/components/button.tsx"]) });
	assert.equal(alias?.path, "/proj/src/components/button.tsx");
});

test("resolvePathToken keeps :line when opening a path", async () => {
	const resolved = await resolvePathToken("src/a.ts:7", { baseDir: "/proj", root: "/proj", stat: fakeStat(["/proj/src/a.ts"]) });
	assert.deepEqual(resolved, { path: "/proj/src/a.ts", line: 7, column: undefined });
});

test("resolvePathToken returns undefined for unknown targets", async () => {
	const resolved = await resolvePathToken("missing.ts", { baseDir: "/proj", root: "/proj", stat: fakeStat([]) });
	assert.equal(resolved, undefined);
});
