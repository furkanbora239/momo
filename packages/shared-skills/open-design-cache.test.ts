import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDesignCommit, prepareOpenDesign, readOpenDesignCache } from "./scripts/open-design-cache.mjs";

const path = "design-systems/example/DESIGN.md";
const text = "# Example\n";
const digest = createHash("sha256").update(`${path}\0${Buffer.byteLength(text)}\0${text}`).digest("hex");

test("verified downloads work offline and tampered files are rejected", async () => {
	const dir = mkdtempSync(join(tmpdir(), "momo-open-design-test-"));
	const file = join(dir, "cache.json");
	const options = { file, paths: [path], digest };
	try {
		const fresh = await prepareOpenDesign({
			...options,
			fetchFile: async (url: string) => {
				expect(url).toBe(`https://raw.githubusercontent.com/nexu-io/open-design/${openDesignCommit}/${path}`);
				return new Response(text);
			},
		});
		expect(fresh.get(path)?.toString()).toBe(text);
		const cached = await prepareOpenDesign({
			...options, fetchFile: async () => { throw new Error("offline"); },
		});
		expect(cached.get(path)?.toString()).toBe(text);
		writeFileSync(file, JSON.stringify({ [path]: Buffer.from("wrong but valid base64").toString("base64") }));
		expect(readOpenDesignCache(file, [path], digest)).toBeNull();
		rmSync(file);
		await expect(prepareOpenDesign({
			...options, fetchFile: async () => new Response("wrong"),
		})).rejects.toThrow("digest mismatched");
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
