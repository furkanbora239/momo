import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { thirdPartyMaterializeMap } from "./scripts/frontend-refs-manifest.mjs";
import { attributionFile, sources, synchronizedNotice, upstreamPath } from "./scripts/frontend-pins.mjs";
import { openDesignCommit } from "./scripts/open-design-cache.mjs";

// Real stage-0 gitlinks and nested repositories, no clones or external network.
export function packagingFixture(root: string) {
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
	put(join(root, attributionFile), synchronizedNotice(readFileSync(join(repo, attributionFile), "utf8"), pins));
	return { git, put, pins };
}

test("strict packaging overrides update=none and does not package modified mapped files", async () => {
	const root = mkdtempSync(join(tmpdir(), "pinned-packaging-"));
	try {
		const { git, put, pins } = packagingFixture(root);
		const sub = join(root, upstreamPath("taste-skill"));
		const input = join(sub, "skills/taste-skill/SKILL.md");
		put(input, "different revision"); git(sub, "commit", "-qam", "second");
		const wrapper = await import(join(root, "packages/omo-codex/plugin/scripts/materialize-shared-upstreams.mjs"));
		const { materializeFrontendRefs } = await import(join(root, "packages/shared-skills/scripts/materialize-frontend-refs.mjs"));
		const openDesign = new Map(Object.values(thirdPartyMaterializeMap()).filter(e => e.upstream === "open-design").map(e => [e.source, Buffer.from(e.source)]));
		wrapper.initSubmodules({strict:true, root});
		expect(git(sub, "rev-parse", "HEAD")).toBe(pins["taste-skill"]);
		put(input, "modified in index"); git(sub, "add", "."); put(input, "modified in worktree");
		expect(materializeFrontendRefs({strict:true, pins, openDesign}).materialized).toBe(148);
		expect(readFileSync(join(root, "packages/shared-skills/skills/frontend/references/design/taste-skill.md"), "utf8")).toBe("pinned\n");
	} finally { rmSync(root, {recursive:true, force:true}); }
});
