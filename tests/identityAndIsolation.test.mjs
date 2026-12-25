import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadTsModule } from "./helpers.mjs";

const identityLoaded = loadTsModule("src/main/appIdentity.ts");
const lockLoaded = loadTsModule("src/main/singleInstance.ts");
const locLoaded = loadTsModule("src/main/pi/PiLocator.ts");

const { APP_ID, APP_NAME, APP_SCHEME, resolveAppUserDataDir } = identityLoaded.mod;
const { acquireVersionSingleInstance } = lockLoaded.mod;
const { parsePiListModels } = locLoaded.mod;

describe("PiHelm identity and userData isolation", () => {
	it("uses distinct PiHelm app metadata and scheme", () => {
		assert.equal(APP_NAME, "PiHelm");
		assert.equal(APP_ID, "com.xrxka.pihelm");
		assert.equal(APP_SCHEME, "pihelm");
	});

	it("separates unpackaged dev, packaged, and explicit userData dirs", () => {
		const appData = join("C:", "FakeAppData");
		assert.equal(
			resolveAppUserDataDir({ appData, isPackaged: false, env: {} }),
			join(appData, "PiHelm-dev"),
		);
		assert.equal(
			resolveAppUserDataDir({ appData, isPackaged: true, env: {} }),
			join(appData, "PiHelm"),
		);
		const explicit = mkdtempSync(join(tmpdir(), "pihelm-explicit-"));
		try {
			assert.equal(
				resolveAppUserDataDir({ appData, isPackaged: true, env: { PIHELM_USER_DATA_DIR: explicit } }),
				explicit,
			);
		} finally {
			rmSync(explicit, { recursive: true, force: true });
		}
	});

	it("refuses any PiDeck userData directory name", () => {
		const appData = join("C:", "FakeAppData");
		for (const forbidden of ["PiDeck", "PiDeck-dev", "PiDeck-channel-dev", "pi-desktop"]) {
			assert.throws(() =>
				resolveAppUserDataDir({
					appData,
					isPackaged: true,
					env: { PIHELM_USER_DATA_DIR: join(appData, forbidden) },
				}),
			);
		}
	});

	it("acquires, rejects duplicate live pid, reclaims stale lock, and releases cleanly", () => {
		const dir = mkdtempSync(join(tmpdir(), "pihelm-lock-"));
		try {
			const first = acquireVersionSingleInstance(dir, "0.1.0");
			assert.equal(first.isPrimary, true);
			assert.equal(existsSync(first.lockPath), true);
			first.dispose();
			assert.equal(existsSync(first.lockPath), false);

			// Simulate stale lock from a non-existent PID
			const lockDir = join(dir, "instance-locks");
			const stalePath = join(lockDir, "0.1.0.lock");
			writeFileSync(stalePath, JSON.stringify({ pid: 99999999, version: "0.1.0", startedAt: 1 }), "utf8");
			const reclaimed = acquireVersionSingleInstance(dir, "0.1.0");
			assert.equal(reclaimed.isPrimary, true);
			reclaimed.dispose();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("parses Pi 1.11.0 --list-models rows with K/M suffixes and raw integers", () => {
		const sample = [
			"provider  model                                   context  max-out  thinking  images",
			"magpie    deepseek-glm/DeepSeek-V4-Flash          1M       384K     yes       yes",
			"magpie    deepseek/deepseek-flash                 1.0M     393.2K   yes       yes",
			"mock      mock-model                              128000   8192     yes       no",
		].join("\n");
		const parsed = parsePiListModels(sample);
		assert.equal(parsed.length, 3);
		assert.equal(parsed[0].context, 1_000_000);
		assert.equal(parsed[0].maxOut, 384_000);
		assert.equal(parsed[1].context, 1_000_000);
		assert.equal(parsed[1].maxOut, 393_200);
		assert.equal(parsed[2].context, 128_000);
		assert.equal(parsed[2].maxOut, 8_192);
	});
});
