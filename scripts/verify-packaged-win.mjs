import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { _electron as electron } from "@playwright/test";
import { strToU8, zipSync } from "fflate";

const RELEASE_DIR = resolve(process.cwd(), "release");
const UNPACKED_DIR = join(RELEASE_DIR, "win-unpacked");
const EXE_PATH = join(UNPACKED_DIR, "PiHelm.exe");
const INSTALLER_PATH = join(RELEASE_DIR, "PiHelm-0.1.0-win-x64.exe");

const FORBIDDEN_RESOURCE_TOKENS = ["feishu-sdk", "pets", "remote-sftp", "pi-enhance-host", "dsh"];

function sha256(absPath) {
	return createHash("sha256").update(readFileSync(absPath)).digest("hex").toUpperCase();
}

function getDirSizeBytes(dir) {
	let total = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, entry.name);
		if (entry.isDirectory()) total += getDirSizeBytes(p);
		else if (entry.isFile()) total += statSync(p).size;
	}
	return total;
}

function makeDocx() {
	return zipSync({
		"[Content_Types].xml": strToU8(
			`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
		),
		"word/document.xml": strToU8(
			`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>PACKAGED_DOCX_OK</w:t></w:r></w:p></w:body></w:document>`,
		),
	});
}

async function run() {
	const checks = [];
	const record = (name, ok, details) => checks.push({ name, ok, details });

	const exeExists = existsSync(EXE_PATH);
	const installerExists = existsSync(INSTALLER_PATH);
	const asarPath = join(UNPACKED_DIR, "resources/app.asar");
	const ptyUnpacked = join(UNPACKED_DIR, "resources/app.asar.unpacked/node_modules/node-pty");
	const extPath = join(UNPACKED_DIR, "resources/extensions/pihelm-shared-terminal.ts");

	record("artifacts_present", exeExists && installerExists && existsSync(asarPath) && existsSync(ptyUnpacked) && existsSync(extPath), {
		exeExists,
		installerExists,
		asarExists: existsSync(asarPath),
		ptyUnpackedExists: existsSync(ptyUnpacked),
		extensionExists: existsSync(extPath),
	});
	if (!exeExists) {
		console.log(JSON.stringify({ allPassed: false, checks }, null, 2));
		process.exit(1);
	}

	const resourceNames = readdirSync(join(UNPACKED_DIR, "resources"));
	const forbiddenHits = resourceNames.filter((n) =>
		FORBIDDEN_RESOURCE_TOKENS.some((tok) => n.toLowerCase().includes(tok)),
	);
	record("no_forbidden_resources", forbiddenHits.length === 0, { resourceNames, forbiddenHits });

	const inventory = {
		unpackedDirMiB: Math.round((getDirSizeBytes(UNPACKED_DIR) / 1024 ** 2) * 100) / 100,
		exeBytes: statSync(EXE_PATH).size,
		exeSha256: sha256(EXE_PATH),
		installerBytes: installerExists ? statSync(INSTALLER_PATH).size : 0,
		installerMiB: installerExists ? Math.round((statSync(INSTALLER_PATH).size / 1024 ** 2) * 100) / 100 : 0,
		installerSha256: installerExists ? sha256(INSTALLER_PATH) : null,
		asarMiB: Math.round((statSync(asarPath).size / 1024 ** 2) * 100) / 100,
	};

	const userData = mkdtempSync(join(tmpdir(), "pihelm-pkg-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-pkg-hm-"));
	const repo = mkdtempSync(join(tmpdir(), "pihelm-pkg-repo-"));
	let app;

	try {
		execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "pkg@pihelm.local"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "PiHelm Pkg"], { cwd: repo, stdio: "ignore" });
		writeFileSync(join(repo, "sample.ts"), "export const PACKAGED_CODE_OK = 42;\n", "utf8");
		writeFileSync(join(repo, "manual.docx"), makeDocx());
		execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

		const t0 = performance.now();
		app = await electron.launch({
			executablePath: EXE_PATH,
			env: {
				...process.env,
				PIHELM_E2E: "1",
				PIHELM_USER_DATA_DIR: userData,
				PIHELM_E2E_HOME_DIR: fakeHome,
			},
		});
		const page = await app.firstWindow();
		await page.getByText("PiHelm", { exact: true }).waitFor({ timeout: 15_000 });
		const coldLaunchMs = Math.round((performance.now() - t0) * 10) / 10;
		record("offline_cold_launch", coldLaunchMs <= 3000, { coldLaunchMs, targetMs: 3000 });

		// Register repo & create task
		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("PkgWS");
		await page.getByTestId("register-workspace-submit").click();
		await page.getByText("PkgWS").waitFor({ timeout: 10_000 });
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid")).replace(
			"workspace-group-",
			"",
		);
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("Pkg Task");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await page.getByTestId("session-pane").waitFor({ timeout: 10_000 });

		// 1. Verify unpacked node-pty local shell loads cleanly inside packaged app
		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("local");
		await page.getByTestId("terminal-alias-input").fill("local-pkg");
		await page.getByTestId("terminal-create-submit").click();
		await page.getByTestId("terminal-human-input").waitFor({ timeout: 10_000 });
		await page.getByTestId("terminal-human-input").fill("echo PIHELM_PACKAGED_PTY_OK");
		await page.getByTestId("terminal-human-send-btn").click();
		await page.waitForFunction(
			() => document.querySelector("[data-testid='terminal-text-buffer']")?.textContent?.includes("PIHELM_PACKAGED_PTY_OK"),
			undefined,
			{ timeout: 10_000 },
		);
		record("packaged_node_pty_local_shell", true, { marker: "PIHELM_PACKAGED_PTY_OK" });

		// 2. Verify Monaco loads offline from app.asar
		await page.getByTestId("open-quick-open-btn").click();
		await page.getByTestId("quick-open-input").fill("sample.ts");
		await page.getByTestId("quick-open-item-sample.ts").click();
		await page.getByTestId("code-reader-panel").waitFor({ timeout: 10_000 });
		await page.waitForFunction(
			() => document.querySelectorAll(".monaco-editor .view-line").length > 0,
			undefined,
			{ timeout: 10_000 },
		);
		record("packaged_monaco_offline", true, { file: "sample.ts" });

		// 3. Verify DOCX parser loads offline
		await page.getByTestId("open-quick-open-btn").click();
		await page.getByTestId("quick-open-input").fill("manual.docx");
		await page.getByTestId("quick-open-item-manual.docx").click();
		await page.getByTestId("docx-fast-content").waitFor({ timeout: 10_000 });
		await page.waitForFunction(
			() => document.querySelector("[data-testid='docx-fast-content']")?.textContent?.includes("PACKAGED_DOCX_OK"),
			undefined,
			{ timeout: 10_000 },
		);
		record("packaged_docx_offline", true, { file: "manual.docx" });

		await app.close();
		app = null;

		let orphanPiHelm = 0;
		if (process.platform === "win32") {
			try {
				const out = execFileSync(
					"powershell.exe",
					[
						"-NoProfile",
						"-Command",
						"(Get-CimInstance Win32_Process -Filter \"Name='PiHelm.exe'\" | Measure-Object).Count",
					],
					{ encoding: "utf8", timeout: 10_000 },
				).trim();
				orphanPiHelm = Number.parseInt(out, 10) || 0;
			} catch {
				orphanPiHelm = -1;
			}
		}
		record("zero_orphan_packaged_processes", orphanPiHelm === 0, { orphanPiHelm });
	} finally {
		if (app) {
			try {
				await app.close();
			} catch {
				// ignore
			}
		}
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}

	const allPassed = checks.every((c) => c.ok);
	console.log(JSON.stringify({ allPassed, inventory, checks }, null, 2));
	if (!allPassed) process.exit(1);
}

run().catch((err) => {
	console.error(err);
	process.exit(1);
});
