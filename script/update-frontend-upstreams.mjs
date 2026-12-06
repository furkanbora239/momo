import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { attributionFile, checkedPins, stagedPins, synchronizedNotice } from "../packages/shared-skills/scripts/frontend-pins.mjs";
import { downloadMapped, mappedDigest, openDesignCommit, openDesignDigest, pinFile } from "../packages/shared-skills/scripts/open-design-cache.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--check") {
	checkedPins(root, openDesignCommit, openDesignDigest);
	console.log("Verified staged gitlinks, notice and cache configuration (offline)");
} else if (args.length === 1 && args[0] === "--refresh") {
	const pins = stagedPins(root);
	const commit = pins["open-design"];
	// Never trust the old digest or cached bodies when deriving a new pin.
	const digest = mappedDigest(await downloadMapped(commit));
	const noticePath = join(root, attributionFile);
	const notice = synchronizedNotice(readFileSync(noticePath, "utf8"), pins, digest);
	writeFileSync(pinFile, JSON.stringify({ commit, digest }, null, 2) + "\n");
	writeFileSync(noticePath, notice);
	checkedPins(root, commit, digest);
	console.log("Refreshed cache pin, mapped digest and notice; review and stage together with gitlinks");
} else throw new Error("Stage desired upstream gitlinks first. Specify --check (offline) or --refresh (download mapped documents at staged commit)");
