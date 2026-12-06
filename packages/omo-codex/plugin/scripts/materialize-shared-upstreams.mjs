import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isCliEntry } from "./entry-guard.mjs";

const pluginScriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(pluginScriptsDir, "..", "..", "..", "..");
const sharedSkillsScripts = join(repoRoot, "packages", "shared-skills", "scripts");
const materializeScript = join(sharedSkillsScripts, "materialize-frontend-refs.mjs");

const upstreamPaths = [
	"packages/shared-skills/upstreams/taste-skill",
	"packages/shared-skills/upstreams/ui-ux-pro-max",
	"packages/shared-skills/upstreams/designpowers",
];

export function initSubmodules({ strict, root = repoRoot }) {
	try {
		execFileSync("git", ["-c", "submodule.recurse=false", "submodule", "update", "--init", "--checkout", "--depth", "1", "--", ...upstreamPaths], {
			cwd: root,
			stdio: "inherit",
		});
		return true;
	} catch (error) {
		const message = `[materialize-shared-upstreams] git submodule init failed: ${error instanceof Error ? error.message : String(error)}`;
		if (strict) throw new Error(message);
		process.stderr.write(`${message} - continuing without submodule refresh\n`);
		return false;
	}
}

export async function materializeSharedUpstreams({ strict }) {
	const { openDesignCommit, openDesignDigest, prepareOpenDesign, readOpenDesignCache } = await import(pathToFileURL(join(sharedSkillsScripts, "open-design-cache.mjs")).href);
	const { checkedPins } = await import(pathToFileURL(join(sharedSkillsScripts, "frontend-pins.mjs")).href);
	const pins = strict ? checkedPins(repoRoot, openDesignCommit, openDesignDigest) : undefined;
	initSubmodules({ strict });
	if (strict) {
		for (const path of upstreamPaths) {
			const name = path.split("/").at(-1);
			const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: join(repoRoot, path), encoding: "utf8" }).trim();
			if (head !== pins[name]) throw new Error(`Checkout differs from staged gitlink: ${name}`);
		}
	}
	const { materializeFrontendRefs } = await import(pathToFileURL(materializeScript).href);
	const openDesign = strict ? await prepareOpenDesign() : readOpenDesignCache();
	return materializeFrontendRefs({ strict, openDesign, pins });
}

if (isCliEntry(import.meta.url)) {
	const strict = process.env.OMO_MATERIALIZE_STRICT === "1" || process.argv.includes("--strict");
	await materializeSharedUpstreams({ strict });
}
