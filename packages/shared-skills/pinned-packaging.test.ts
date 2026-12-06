import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
		mkdirSync(sub, {recursive:true});
		if (name !== "open-design") {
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

test("strict packaging overrides update=none and does not package modified mapped files", async () => {
	const root = mkdtempSync(join(tmpdir(), "pinned-packaging-"));
	try {
		const { git, put, pins } = packagingFixture(root);
		const sub = join(root, upstreamPath("taste-skill"));
		const input = join(sub, "skills/taste-skill/SKILL.md");
		put(input, "different revision"); git(sub, "commit", "-qam", "second");
		const commit = "0123456789abcdef0123456789abcdef01234567";
		git(root, "update-index", "--cacheinfo", `160000,${commit},${upstreamPath("open-design")}`);
		const updater = "script/update-frontend-upstreams.mjs";
		const wrapper = "packages/omo-codex/plugin/scripts/materialize-shared-upstreams.mjs";
		const notice = join(root, attributionFile);
		const config = join(root, "packages/shared-skills/scripts/open-design-pin.json");
		const before = [notice, config].map(path => readFileSync(path, "utf8"));
		const mock = join(root, "mock-fetch.mjs");
		const run = (...args: string[]) => execFileSync("node", ["--import", mock, ...args], {
			cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, XDG_CACHE_HOME: join(root, "cache"), OMO_SKIP_MATERIALIZE: "1" },
		});
		put(mock, `globalThis.fetch = async () => new Response(null, { status: 503 });`);
		expect(() => run(updater, "--check")).toThrow();
		expect(() => run(updater, "--refresh")).toThrow(/503/);
		expect([notice, config].map(path => readFileSync(path, "utf8"))).toEqual(before);
		const prefix = `https://raw.githubusercontent.com/nexu-io/open-design/${commit}/`;
		put(mock, `globalThis.fetch = async url => { if (!url.startsWith(${JSON.stringify(prefix)})) throw Error("wrong pin"); return new Response(url.slice(${prefix.length})); };`);
		run(updater, "--refresh"); run(updater, "--check");
		const hash = createHash("sha256");
		const paths = brandStems.map(brand => `design-systems/${brand.replaceAll(".", "-")}/DESIGN.md`).sort();
		for (const path of paths) hash.update(`${path}\0${path.length}\0${path}`);
		expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({commit, digest: hash.digest("hex")});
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
		put(config, JSON.stringify({commit, digest: "a".repeat(64)}));
		expect(() => run(updater, "--check")).toThrow(/attribution/);
	} finally { rmSync(root, {recursive:true, force:true}); }
});
