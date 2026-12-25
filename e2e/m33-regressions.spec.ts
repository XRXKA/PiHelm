import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron, expect, test } from "@playwright/test";

function makeTempGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-m33-e2e-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "e2e@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm E2E"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "README.md"), "# M3.3 E2E\n", "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M3.3 E2E: P0-10 empty draft disables approve & multiline draft preserves newline verbatim", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m33-p010-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m33-p010-home-"));
	const repo = makeTempGitRepo("p010");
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
		await page.getByTestId("workspace-name-input").fill("WysWS");
		await page.getByTestId("register-workspace-submit").click();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace("workspace-group-", "");
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("WysTask");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await page.getByTestId("start-runtime-btn").click();
		await expect(page.getByTestId("runtime-gen-badge")).toContainText("gen 1", { timeout: 10_000 });

		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("mock-device");
		await page.getByTestId("terminal-alias-input").fill("wys-dut");
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic>", { timeout: 10_000 });

		await page.getByTestId("terminal-grant-exec-btn").click();
		await page.getByTestId("terminal-stage-toggle-btn").click();
		await page.getByTestId("terminal-stage-cmd-input").fill("show version");
		await page.getByTestId("terminal-stage-submit-btn").click();
		await expect(page.getByTestId("terminal-draft-bar")).toBeVisible();

		// 1. Clearing the draft MUST disable Approve & Show empty hint.
		await page.getByTestId("terminal-draft-edit-input").fill("");
		await expect(page.getByTestId("terminal-draft-approve-btn")).toBeDisabled();
		await expect(page.getByTestId("terminal-draft-empty-hint")).toBeVisible();

		// 2. Typing a multiline command MUST preserve the literal newline & show multiline badge.
		await page.getByTestId("terminal-draft-edit-input").fill("show prompt\nshow version");
		await expect(page.getByTestId("terminal-draft-edit-input")).toHaveValue("show prompt\nshow version");
		await expect(page.getByTestId("terminal-draft-multiline-badge")).toContainText("MULTILINE (2 lines)");
		await expect(page.getByTestId("terminal-draft-approve-btn")).toBeEnabled();
	} finally {
		await app.close();
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});

test("M3.3 E2E: P1-15 closing a pinned terminal removes tab, pin banner, and allows switching to B", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m33-p115-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m33-p115-home-"));
	const repo = makeTempGitRepo("p115");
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
		await page.getByTestId("workspace-name-input").fill("CloseWS");
		await page.getByTestId("register-workspace-submit").click();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace("workspace-group-", "");
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("CloseTask");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("session-pane")).toBeVisible();

		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("mock-device");
		await page.getByTestId("terminal-alias-input").fill("close-a");
		await page.getByTestId("terminal-host-input").fill("192.0.2.31");
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic>", { timeout: 10_000 });

		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("mock-device");
		await page.getByTestId("terminal-alias-input").fill("close-b");
		await page.getByTestId("terminal-host-input").fill("192.0.2.32");
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic>", { timeout: 10_000 });

		await page.getByTestId("terminal-tab-close-a").click();
		await page.getByTestId("terminal-pin-btn").click();
		await expect(page.getByTestId("terminal-pinned-banner")).toBeVisible();

		await page.getByTestId("terminal-close-btn").click();
		await expect(page.getByTestId("terminal-tab-close-a")).toBeHidden({ timeout: 5_000 });
		await expect(page.getByTestId("terminal-pinned-banner")).toBeHidden({ timeout: 5_000 });
		await expect(page.getByTestId("terminal-status-strip")).toContainText("close-b", { timeout: 5_000 });
	} finally {
		await app.close();
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});

test("M3.3 E2E: P1-17 startup reload restores default session history and hides archived task", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m33-p117-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m33-p117-home-"));
	const repo = makeTempGitRepo("p117");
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
		await page.getByTestId("workspace-name-input").fill("HistWS");
		await page.getByTestId("register-workspace-submit").click();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace("workspace-group-", "");
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("PersistTask");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await page.getByTestId("composer-input").fill("RELOAD_HISTORY_MARKER");
		await page.getByTestId("send-prompt-btn").click();
		await expect(page.getByTestId("message-assistant").first()).toBeVisible({ timeout: 10_000 });

		// Reload renderer -> default selected session MUST automatically load its JSONL history.
		await page.reload();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });
		await expect(page.getByTestId("message-timeline")).toContainText("RELOAD_HISTORY_MARKER", { timeout: 10_000 });

		// Archive the only task and reload -> center stage must NOT show archived Start Pi button.
		await page.locator("[data-testid^='task-item-']", { hasText: "PersistTask" }).hover();
		await page.locator("[data-testid^='archive-task-btn-']").first().click();
		await expect(page.getByTestId("start-runtime-btn")).toBeHidden({ timeout: 5_000 });
		await page.reload();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });
		await expect(page.getByTestId("start-runtime-btn")).toBeHidden({ timeout: 5_000 });
	} finally {
		await app.close();
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});
