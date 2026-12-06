import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brandStems, thirdPartyMaterializeMap } from "./scripts/frontend-refs-manifest.mjs";
import { attributionFile, sources, synchronizedNotice, upstreamPath } from "./scripts/frontend-pins.mjs";
import { openDesignCommit, openDesignDigest } from "./scripts/open-design-cache.mjs";

// Real stage-0 gitlinks and nested repositories, no clones or external network.
function packagingFixture(root: string) {
	const repo = join(import.meta.dir, "../..");
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
	const put = (path: string, value: string) => { mkdirSync(dirname(path), {recursive:true}); writeFileSync(path, value); };
	for (const path of ["packages/shared-skills/scripts", "packages/omo-codex/plugin/scripts/entry-guard.mjs", "packages/omo-codex/plugin/scripts/materialize-shared-upstreams.mjs", "script/update-frontend-upstreams.mjs"]) {
		cpSync(join(repo, path), join(root, path), { recursive: true });
	}
	git(root, "init", "-q");
	const pins: Record<string,string> = {};
	for (const name of Object.keys(sources)) {
		const path = upstreamPath(name);
		const sub = join(root, path);
		git(root, "config", "-f", ".gitmodules", `submodule.${name}.path`, path);
		git(root, "config", "-f", ".gitmodules", `submodule.${name}.url`, "https://example.invalid/unavailable");
		git(root, "config", `submodule.${name}.update`, "none");
		if (name !== "open-design") {
			mkdirSync(sub, {recursive:true});
			git(sub, "init", "-q");
			for (const entry of Object.values(thirdPartyMaterializeMap())) {
				if (entry.upstream === name) put(join(sub, entry.source), "pinned\n");
			}
			git(sub, "add", "."); git(sub, "commit", "-qm", "first");
			pins[name] = git(sub, "rev-parse", "HEAD");
		} else pins[name] = openDesignCommit;
		git(root, "update-index", "--add", "--cacheinfo", `160000,${pins[name]},${path}`);
	}
	git(root, "add", ".gitmodules");
	put(join(root, attributionFile), synchronizedNotice(readFileSync(join(repo, attributionFile), "utf8"), pins, openDesignDigest));
	return { git, put, pins };
}

const updater = "script/update-frontend-upstreams.mjs";
const configFile = "packages/shared-skills/scripts/open-design-pin.json";
const newOpenDesignCommit = "0123456789abcdef0123456789abcdef01234567";
const rawPrefix = `https://raw.githubusercontent.com/nexu-io/open-design/${newOpenDesignCommit}/`;
const mockDownload = `
	if (!url.startsWith(${JSON.stringify(rawPrefix)})) throw Error("wrong pin");
	return new Response(url.slice(${rawPrefix.length}));`;

function runWithPreload(root: string, ...args: string[]) {
	return execFileSync("node", ["--import", join(root, "mock-fetch.mjs"), ...args], {
		cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, XDG_CACHE_HOME: join(root, "cache"), OMO_SKIP_MATERIALIZE: "1" },
	});
}

test.each([
	["gitlink drift during fetch", `
		let drifted = false;
		globalThis.fetch = async url => {
			if (!drifted) { drifted = true; drift(); }
			${mockDownload}
		};
		fs.renameSync = () => { throw Error("published before revalidating gitlinks"); };
		syncBuiltinESMExports();`, /Staged frontend gitlinks changed during refresh/, false],
	["failure on the second publish", `
		globalThis.fetch = async url => { ${mockDownload} };
		fs.renameSync = (from, to) => {
			if (successor(from, to)) throw Error("injected second publish failure");
			return rename(from, to);
		};
		syncBuiltinESMExports();`, /injected second publish failure/, false],
	["gitlink drift during final consistency check", `
		globalThis.fetch = async url => { ${mockDownload} };
		fs.renameSync = (from, to) => {
			const secondPublish = successor(from, to);
			rename(from, to);
			if (secondPublish) drift();
		};
		syncBuiltinESMExports();`, /Staged frontend gitlinks changed during refresh/, false],
	["a concurrent edit blocking rollback", `
		globalThis.fetch = async url => { ${mockDownload} };
		fs.renameSync = (from, to) => {
			if (successor(from, to)) {
				fs.writeFileSync(${JSON.stringify(configFile)}, "concurrent edit");
				throw Error("injected second publish failure");
			}
			return rename(from, to);
		};
		syncBuiltinESMExports();`, /injected second publish failure; Rollback failed.*original retained at/, true],
] as const)("refresh handles %s without overwriting unrelated changes", (_case, injection, error, blockedRollback) => {
	const root = mkdtempSync(join(tmpdir(), "pinned-refresh-"));
	try {
		const { git, put } = packagingFixture(root);
		git(root, "update-index", "--cacheinfo", `160000,${newOpenDesignCommit},${upstreamPath("open-design")}`);
		const paths = [configFile, attributionFile].map(path => join(root, path));
		const before = paths.map(path => readFileSync(path));
		const entries = paths.map(path => readdirSync(dirname(path)).sort());
		// Move only another staged gitlink; the mapped download remains valid.
		const harmlessPin = `160000,${newOpenDesignCommit},${upstreamPath("taste-skill")}`;
		put(join(root, "mock-fetch.mjs"), `
			import fs from "node:fs";
			import { execFileSync } from "node:child_process";
			import { syncBuiltinESMExports } from "node:module";
			import { basename, join } from "node:path";
			const rename = fs.renameSync;
			const drift = () => execFileSync("git", ["update-index", "--cacheinfo", ${JSON.stringify(harmlessPin)}]);
			const successor = (from, to) => {
				if (to !== join(process.cwd(), ${JSON.stringify(attributionFile)}) || basename(from) !== "next") return false;
				const pin = JSON.parse(fs.readFileSync(${JSON.stringify(configFile)}, "utf8"));
				if (pin.commit !== ${JSON.stringify(newOpenDesignCommit)}) throw Error("pin was not published first");
				return true;
			};
			${injection}
		`);
		expect(() => runWithPreload(root, updater, "--refresh")).toThrow(error);
		if (blockedRollback) {
			expect(readFileSync(paths[0], "utf8")).toBe("concurrent edit");
			const [backupDir] = readdirSync(dirname(paths[0])).filter(name => !entries[0].includes(name));
			expect(readdirSync(join(dirname(paths[0]), backupDir))).toEqual(["original"]);
			expect(readFileSync(join(dirname(paths[0]), backupDir, "original"))).toEqual(before[0]);
			expect(readFileSync(paths[1])).toEqual(before[1]);
			expect(readdirSync(dirname(paths[1])).sort()).toEqual(entries[1]);
			return;
		}
		expect(paths.map(path => readFileSync(path))).toEqual(before);
		expect(paths.map(path => readdirSync(dirname(path)).sort())).toEqual(entries);
	} finally {
		rmSync(root, {recursive:true, force:true});
	}
});

test("strict packaging overrides update=none and does not package modified mapped files", async () => {
	const root = mkdtempSync(join(tmpdir(), "pinned-packaging-"));
	try {
		const { git, put, pins } = packagingFixture(root);
		const sub = join(root, upstreamPath("taste-skill"));
		const input = join(sub, "skills/taste-skill/SKILL.md");
		put(input, "different revision"); git(sub, "commit", "-qam", "second");
		git(root, "update-index", "--cacheinfo", `160000,${newOpenDesignCommit},${upstreamPath("open-design")}`);
		expect(existsSync(join(root, upstreamPath("open-design")))).toBe(false);
		const wrapper = "packages/omo-codex/plugin/scripts/materialize-shared-upstreams.mjs";
		const notice = join(root, attributionFile);
		const config = join(root, configFile);
		const before = [notice, config].map(path => readFileSync(path, "utf8"));
		const mock = join(root, "mock-fetch.mjs");
		const run = (...args: string[]) => runWithPreload(root, ...args);
		put(mock, `globalThis.fetch = async () => new Response(null, { status: 503 });`);
		expect(() => run(updater, "--check")).toThrow();
		expect(() => run(updater, "--refresh")).toThrow(/503/);
		expect([notice, config].map(path => readFileSync(path, "utf8"))).toEqual(before);
		put(mock, `globalThis.fetch = async url => { ${mockDownload} };`);
		run(updater, "--refresh"); run(updater, "--check");
		expect(existsSync(join(root, upstreamPath("open-design")))).toBe(false);
		const hash = createHash("sha256");
		const paths = brandStems.map(brand => `design-systems/${brand.replaceAll(".", "-")}/DESIGN.md`).sort();
		for (const path of paths) hash.update(`${path}\0${path.length}\0${path}`);
		expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({commit: newOpenDesignCommit, digest: hash.digest("hex")});
		expect(run(wrapper, "--strict")).toContain("148 pinned frontend");
		expect(git(sub, "rev-parse", "HEAD")).toBe(pins["taste-skill"]);
		put(input, "modified in index"); git(sub, "add", "."); put(input, "modified in worktree");
		put(mock, `globalThis.fetch = async () => { throw Error("offline"); };`);
		expect(run(wrapper, "--strict")).toContain("verified cache hit");
		for (const brand of brandStems) {
			expect(readFileSync(join(root, `packages/shared-skills/skills/frontend/references/design/${brand}.md`)))
				.toEqual(Buffer.from(`design-systems/${brand.replaceAll(".", "-")}/DESIGN.md`));
		}
		expect(readFileSync(join(root, "packages/shared-skills/skills/frontend/references/design/taste-skill.md"), "utf8")).toBe("pinned\n");
		const synced = readFileSync(notice, "utf8");
		put(notice, synced.replace(pins["taste-skill"], pins.designpowers));
		expect(() => run(wrapper, "--strict")).toThrow(/attribution/);
		put(notice, synced);
		put(config, JSON.stringify({commit: newOpenDesignCommit, digest: "a".repeat(64)}));
		expect(() => run(updater, "--check")).toThrow(/attribution/);
	} finally { rmSync(root, {recursive:true, force:true}); }
});
