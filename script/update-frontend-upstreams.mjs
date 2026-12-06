import { chmodSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { attributionFile, checkedPins, stagedPins, synchronizedNotice } from "../packages/shared-skills/scripts/frontend-pins.mjs";
import { downloadMapped, mappedDigest, openDesignCommit, openDesignDigest, pinFile } from "../packages/shared-skills/scripts/open-design-cache.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

function sameVersion(a, b, renamed = false) {
	return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size
		&& a.mtimeNs === b.mtimeNs && (renamed || a.ctimeNs === b.ctimeNs);
}

function readVersion(path) {
	const stat = lstatSync(path, { bigint: true });
	if (!stat.isFile()) throw new Error(`Expected a regular file: ${path}`);
	const bytes = readFileSync(path);
	if (!sameVersion(stat, lstatSync(path, { bigint: true }))) throw new Error(`File changed during refresh: ${path}`);
	return { stat, bytes };
}

function assertVersion(path, expected, renamed = false) {
	const current = readVersion(path);
	if (!sameVersion(current.stat, expected.stat, renamed) || !current.bytes.equals(expected.bytes)) {
		throw new Error(`File changed during refresh: ${path}`);
	}
}

function stageFile(path, bytes, mode) {
	writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
	chmodSync(path, Number(mode & 0o777n));
}

function publish(files, pins) {
	const assertPins = () => {
		const current = stagedPins(root);
		if (Object.keys(pins).some(name => pins[name] !== current[name])) {
			throw new Error("Staged frontend gitlinks changed during refresh; retry with the intended gitlinks staged");
		}
	};
	const errors = [];
	try {
		for (const file of files) {
			// Same filesystem as the target; nothing is published until all writes succeed.
			file.temp = mkdtempSync(join(dirname(file.path), ".frontend-refresh-"));
			file.backup = join(file.temp, "original");
			file.next = join(file.temp, "next");
			stageFile(file.backup, file.original.bytes, file.original.stat.mode);
			stageFile(file.next, file.bytes, file.original.stat.mode);
			file.staged = readVersion(file.next);
		}
		for (const file of files) assertVersion(file.path, file.original);
		for (const file of files) {
			assertPins();
			// Best effort: this check and rename are not a filesystem CAS.
			assertVersion(file.path, file.original);
			renameSync(file.next, file.path);
			file.published = true;
		}
		for (const file of files) assertVersion(file.path, file.staged, true);
		assertPins();
	} catch (error) {
		errors.push(error);
		// Compensate for ordinary failures, not process crashes. Never knowingly
		// replace another writer's changes; keep the backup if we cannot restore.
		for (const file of [...files].reverse()) {
			if (!file.published) continue;
			try {
				assertVersion(file.path, file.staged, true);
				renameSync(file.backup, file.path);
			} catch (rollbackError) {
				file.keepBackup = true;
				errors.push(new Error(`Rollback failed for ${file.path}; original retained at ${file.backup}`, { cause: rollbackError }));
			}
		}
	} finally {
		const state = errors.length ? "Refresh did not finish cleanly" : "Pins published";
		for (const file of files) {
			if (!file.temp || file.keepBackup) continue;
			try {
				rmSync(file.temp, { recursive: true });
			} catch (cleanupError) {
				errors.push(new Error(`${state}; could not clean staging directory ${file.temp}`, { cause: cleanupError }));
			}
		}
	}
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, errors.map(error => error.message).join("; "));
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--check") {
	checkedPins(root, openDesignCommit, openDesignDigest);
	console.log("Verified staged gitlinks, notice and cache configuration (offline)");
} else if (args.length === 1 && args[0] === "--refresh") {
	const pins = stagedPins(root);
	const commit = pins["open-design"];
	const pinPath = fileURLToPath(pinFile);
	const noticePath = join(root, attributionFile);
	const originalPin = readVersion(pinPath);
	const originalNotice = readVersion(noticePath);
	// Never trust the old digest or cached bodies when deriving a new pin.
	const digest = mappedDigest(await downloadMapped(commit));
	const notice = synchronizedNotice(originalNotice.bytes.toString("utf8"), pins, digest);
	publish([
		{ path: pinPath, original: originalPin, bytes: JSON.stringify({ commit, digest }, null, 2) + "\n" },
		{ path: noticePath, original: originalNotice, bytes: notice },
	], pins);
	console.log("Refreshed cache pin, mapped digest and notice; review and stage together with gitlinks");
} else throw new Error("Stage desired upstream gitlinks first. Specify --check (offline) or --refresh (download mapped documents at staged commit)");
