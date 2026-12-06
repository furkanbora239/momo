import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const sources = {
	"open-design": "nexu-io/open-design",
	"taste-skill": "Leonxlnx/taste-skill",
	"ui-ux-pro-max": "nextlevelbuilder/ui-ux-pro-max-skill",
	designpowers: "Owl-Listener/designpowers",
};
export const attributionFile = "packages/shared-skills/skills/frontend/ATTRIBUTION.md";
export const upstreamPath = (name) => `packages/shared-skills/upstreams/${name}`;
export function stagedPins(root) {
	return Object.fromEntries(Object.keys(sources).map((name) => {
		const entry = execFileSync("git", ["ls-files", "--stage", "--", upstreamPath(name)], { cwd: root, encoding: "utf8" });
		const pin = entry.match(/^160000 ([0-9a-f]{40}) 0\t/)?.[1];
		if (!pin) throw new Error(`Missing staged gitlink: ${name}`);
		return [name, pin];
	}));
}

export function synchronizedNotice(content, pins, digest) {
	const sections = content.split(/(?=^## )/m);
	for (const [name, source] of Object.entries(sources)) {
		const matches = sections.filter(section => section.split(/\r?\n/).includes(`- Source: https://github.com/${source}`));
		const pattern = /^- Pinned upstream commit: [0-9a-f]{40}$/gm;
		if (matches.length !== 1 || matches[0].match(pattern)?.length !== 1) throw new Error(`Missing or ambiguous attribution: ${name}`);
		let section = matches[0];
		if (name === "open-design") {
			const hashLine = /^- Mapped document SHA-256: [0-9a-f]{64}$/gm;
			if (!/^[0-9a-f]{64}$/.test(digest) || section.match(hashLine)?.length !== 1) throw new Error("Invalid mapped digest or attribution");
			section = section.replace(hashLine, `- Mapped document SHA-256: ${digest}`);
		}
		sections[sections.indexOf(matches[0])] = section.replace(pattern, `- Pinned upstream commit: ${pins[name]}`);
	}
	return sections.join("");
}

export function checkedPins(root, cacheCommit, digest) {
	const pins = stagedPins(root);
	const notice = readFileSync(join(root, attributionFile), "utf8");
	if (pins["open-design"] !== cacheCommit || notice !== synchronizedNotice(notice, pins, digest)) {
		throw new Error("Frontend gitlinks, cache pin and attribution must match");
	}
	return pins;
}
