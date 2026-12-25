import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron, expect, test } from "@playwright/test";
import { safeRmDir } from "./testUtils";

function makeTempGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-m32-e2e-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "e2e@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm E2E"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "common.txt"), "base-v0\n", "utf8");
	execFileSync("git", ["add", "common.txt"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M3.2 E2E: P0-06 quick input is isolated per terminal and never leaks to B", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m32-p006-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m32-p006-home-"));
	const repo = makeTempGitRepo("p006");
	const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");

	const app = await electron.launch({
		args: [resolve(process.cwd(), "out/main/index.js")],
		env: { ...process.env, PIHELM_E2E: "1", PIHELM_USER_DATA_DIR: userData, PIHELM_E2E_HOME_DIR: fakeHome },
	});

	try {
		const page = await app.firstWindow();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });
		await page.getByTestId("open-settings-btn").click();
		await page.getByTestId("settings-pi-path-input").fill(mockPi);
		await page.getByTestId("settings-save-btn").click();

		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("IsoWS");
		await page.getByTestId("register-workspace-submit").click();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace("workspace-group-", "");
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("IsoTask");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("session-pane")).toBeVisible();

		// Open terminal A and B.
		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("mock-device");
		await page.getByTestId("terminal-alias-input").fill("term-a");
		await page.getByTestId("terminal-host-input").fill("192.0.2.21");
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic>", { timeout: 10_000 });

		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("mock-device");
		await page.getByTestId("terminal-alias-input").fill("term-b");
		await page.getByTestId("terminal-host-input").fill("192.0.2.22");
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic>", { timeout: 10_000 });

		// Type unsent command in term-a, switch to term-b, click Send -> MUST stay empty and NOT send to B.
		await page.getByTestId("terminal-tab-term-a").click();
		await page.getByTestId("terminal-human-input").fill("show version");

		await page.getByTestId("terminal-tab-term-b").click();
		await expect(page.getByTestId("terminal-human-input")).toHaveValue("");
		await page.getByTestId("terminal-human-send-btn").click();
		await page.waitForTimeout(300);
		const bBuf = await page.getByTestId("terminal-text-buffer").innerText();
		expect(bBuf).not.toContain("SONiC OS 4.5.0-sim");

		// Switch back to term-a -> unsent command is preserved!
		await page.getByTestId("terminal-tab-term-a").click();
		await expect(page.getByTestId("terminal-human-input")).toHaveValue("show version");
	} finally {
		await app.close();
		safeRmDir(userData);
		safeRmDir(fakeHome);
		safeRmDir(repo);
	}
});

test("M3.2 E2E: P0-08 password prompt immediately shows banner and masks input", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m32-p008-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m32-p008-home-"));
	const repo = makeTempGitRepo("p008");
	const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");

	const app = await electron.launch({
		args: [resolve(process.cwd(), "out/main/index.js")],
		env: { ...process.env, PIHELM_E2E: "1", PIHELM_USER_DATA_DIR: userData, PIHELM_E2E_HOME_DIR: fakeHome },
	});

	try {
		const page = await app.firstWindow();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });
		await page.getByTestId("open-settings-btn").click();
		await page.getByTestId("settings-pi-path-input").fill(mockPi);
		await page.getByTestId("settings-save-btn").click();

		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("MaskWS");
		await page.getByTestId("register-workspace-submit").click();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace("workspace-group-", "");
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("MaskTask");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("session-pane")).toBeVisible();

		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("mock-device");
		await page.getByTestId("terminal-alias-input").fill("mask-dut");
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic>", { timeout: 10_000 });
		await expect(page.getByTestId("terminal-human-input")).toHaveAttribute("type", "text");

		// Trigger password prompt -> banner visible & input immediately switches to type="password".
		await page.getByTestId("terminal-human-input").fill("sudo reload");
		await page.getByTestId("terminal-human-send-btn").click();
		await expect(page.getByTestId("terminal-password-banner")).toBeVisible({ timeout: 10_000 });
		await expect(page.getByTestId("terminal-human-input")).toHaveAttribute("type", "password");

		// Submit secret -> auth completes -> banner disappears & input returns to type="text".
		await page.getByTestId("terminal-human-input").fill("HiddenSecret99");
		await page.getByTestId("terminal-human-send-btn").click();
		await expect(page.getByTestId("terminal-password-banner")).toBeHidden({ timeout: 10_000 });
		await expect(page.getByTestId("terminal-human-input")).toHaveAttribute("type", "text");
	} finally {
		await app.close();
		safeRmDir(userData);
		safeRmDir(fakeHome);
		safeRmDir(repo);
	}
});

test("M3.2 E2E: P1-11 open DiffViewerPanel refreshes on repeated edits to same file", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m32-p111-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m32-p111-home-"));
	const repo = makeTempGitRepo("p111");
	const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");

	const app = await electron.launch({
		args: [resolve(process.cwd(), "out/main/index.js")],
		env: { ...process.env, PIHELM_E2E: "1", PIHELM_USER_DATA_DIR: userData, PIHELM_E2E_HOME_DIR: fakeHome },
	});

	try {
		const page = await app.firstWindow();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });
		await page.getByTestId("open-settings-btn").click();
		await page.getByTestId("settings-pi-path-input").fill(mockPi);
		await page.getByTestId("settings-save-btn").click();

		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("DiffLiveWS");
		await page.getByTestId("register-workspace-submit").click();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace("workspace-group-", "");
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("DiffLiveTask");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("session-pane")).toBeVisible();

		// First edit to common.txt.
		writeFileSync(join(repo, "common.txt"), "edit-v1\n", "utf8");
		await page.getByTestId("git-refresh-btn").click();
		await expect(page.getByText("common.txt").first()).toBeVisible({ timeout: 10_000 });
		await page.getByText("common.txt").first().click();
		await expect(page.getByTestId("diff-viewer-content")).toContainText("edit-v1", { timeout: 10_000 });

		// Second edit to the EXACT same file (status remains `M`, identical length).
		writeFileSync(join(repo, "common.txt"), "edit-v2\n", "utf8");
		// Automatic watcher poll (3s interval) MUST refresh the open DiffViewerPanel to edit-v2.
		await expect(page.getByTestId("diff-viewer-content")).toContainText("edit-v2", { timeout: 10_000 });

		// Third edit verified via manual Git refresh button.
		writeFileSync(join(repo, "common.txt"), "edit-v3\n", "utf8");
		await page.getByTestId("git-refresh-btn").click();
		await expect(page.getByTestId("diff-viewer-content")).toContainText("edit-v3", { timeout: 10_000 });
	} finally {
		await app.close();
		safeRmDir(userData);
		safeRmDir(fakeHome);
		safeRmDir(repo);
	}
});
