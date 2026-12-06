import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { brandStems } from "./frontend-refs-manifest.mjs";

export const pinFile = new URL("./open-design-pin.json", import.meta.url);
export const { commit: openDesignCommit, digest: openDesignDigest } = JSON.parse(readFileSync(pinFile, "utf8"));
export const openDesignPaths = brandStems
	.map((brand) => `design-systems/${brand.replaceAll(".", "-")}/DESIGN.md`).sort();
const maxFile = 128 * 1024;
const maxCache = 3 * 1024 * 1024;


export function mappedDigest(files, paths = openDesignPaths) {
	const hash = createHash("sha256");
	for (const path of paths) {
		const bytes = files.get(path);
		if (!bytes?.length || bytes.length > maxFile) throw new Error(`Invalid Open Design input: ${path}`);
		hash.update(`${path}\0${bytes.length}\0`).update(bytes);
	}
	return hash.digest("hex");
}

function cachePath() {
	return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
		"momo", "open-design", `${openDesignCommit}-${openDesignDigest}.json`);
}

export function readOpenDesignCache(file = cachePath(), paths = openDesignPaths, digest = openDesignDigest) {
	try {
		if (statSync(file).size > maxCache) return null;
		const entries = JSON.parse(readFileSync(file, "utf8"));
		if (Object.keys(entries).length !== paths.length) return null;
		const files = new Map(paths.map((path) => [path, Buffer.from(entries[path], "base64")]));
		return mappedDigest(files, paths) === digest ? files : null;
	} catch {
		return null;
	}
}

async function download(commit, path, fetchFile) {
	const response = await fetchFile(`https://raw.githubusercontent.com/nexu-io/open-design/${commit}/${path}`, {
		redirect: "error", signal: AbortSignal.timeout(15_000),
	});
	if (!response.ok || !response.body) throw new Error(`Open Design ${path}: HTTP ${response.status}`);
	const reader = response.body.getReader();
	let size = 0;
	const chunks = [];
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > maxFile) throw new Error(`Open Design ${path}: response exceeds byte limit`);
			chunks.push(value);
		}
	} finally {
		await reader.cancel();
	}
	return Buffer.concat(chunks, size);
}

export async function downloadMapped(commit, paths = openDesignPaths, fetchFile = fetch) {
	if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("Invalid Open Design gitlink");
	const files = new Map();
	for (let offset = 0; offset < paths.length; offset += 8) {
		const batch = paths.slice(offset, offset + 8);
		const results = await Promise.all(batch.map((path) => download(commit, path, fetchFile)));
		for (const [i, path] of batch.entries()) files.set(path, results[i]);
	}
	return files;
}

export async function prepareOpenDesign({
	file = cachePath(), paths = openDesignPaths, digest = openDesignDigest, fetchFile = fetch,
} = {}) {
	const cached = readOpenDesignCache(file, paths, digest);
	if (cached) {
		process.stdout.write(`[open-design] verified cache hit; no download (${cached.size} documents)\n`);
		return cached;
	}
	const files = await downloadMapped(openDesignCommit, paths, fetchFile);
	if (mappedDigest(files, paths) !== digest) throw new Error("Open Design document digest mismatched");
	const bytes = JSON.stringify(Object.fromEntries([...files].map(([path, data]) => [path, data.toString("base64")])));
	if (Buffer.byteLength(bytes) > maxCache) throw new Error("Open Design cache exceeds byte limit");
	mkdirSync(join(file, ".."), { recursive: true });
	const temp = `${file}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
		renameSync(temp, file);
	} finally {
		rmSync(temp, { force: true });
	}
	process.stdout.write(`[open-design] verified ${files.size} documents; no Git history cloned\n`);
	return files;
}
