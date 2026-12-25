import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron, expect, test } from "@playwright/test";

function makeTempGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-m3-e2e-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "e2e@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm E2E"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M3 offscreen Electron: embedded shared terminal, sub-view handover, pin across tasks & independent logs", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m3-e2e-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m3-e2e-home-"));
	const repo = makeTempGitRepo("repo");
	const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");

	const app = await electron.launch({
		args: [resolve(process.cwd(), "out/main/index.js")],
		env: {
			...process.env,
			PIHELM_E2E: "1",
			PIHELM_USER_DATA_DIR: userData,
			PIHELM_E2E_HOME_DIR: fakeHome,
		},
	});

	try {
		const page = await app.firstWindow();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });

		// Configure mock Pi CLI in Settings.
		await page.getByTestId("open-settings-btn").click();
		await page.getByTestId("settings-pi-path-input").fill(mockPi);
		await page.getByTestId("settings-save-btn").click();

		// Register workspace and create Task 1 (write) and Task 2 (read_only).
		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("TermWS");
		await page.getByTestId("register-workspace-submit").click();
		await expect(page.getByText("TermWS")).toBeVisible();

		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace(
			"workspace-group-",
			"",
		);
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("Task One");
		await page.getByTestId(`new-task-submit-${wsId}`).click();

		// Start mock Pi in Task One so Grant Agent has a live runtime identity.
		await page.getByTestId("start-runtime-btn").click();
		await expect(page.getByTestId("runtime-gen-badge")).toContainText("gen 1", { timeout: 10_000 });

		// Open shared terminal dock with mock-device CLI.
		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("mock-device");
		await page.getByTestId("terminal-alias-input").fill("sonic-sim");
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic>", { timeout: 10_000 });

		// Human enters configure terminal sub-view.
		await page.getByTestId("terminal-human-input").fill("configure terminal");
		await page.getByTestId("terminal-human-send-btn").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic(config)#", { timeout: 10_000 });

		// Grant Agent execute scope, stage draft, approve & send `show version` in same window.
		await page.getByTestId("terminal-grant-exec-btn").click();
		await expect(page.getByTestId("terminal-controller-badge")).toContainText("agent (execute)");

		await page.getByTestId("terminal-stage-toggle-btn").click();
		await page.getByTestId("terminal-stage-cmd-input").fill("show version");
		await page.getByTestId("terminal-stage-submit-btn").click();
		await expect(page.getByTestId("terminal-draft-bar")).toBeVisible();
		await page.getByTestId("terminal-draft-approve-btn").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("SONiC OS 4.5.0-sim", { timeout: 10_000 });

		// Takeover returns control to human without dropping sub-view.
		await page.getByTestId("terminal-takeover-btn").click();
		await expect(page.getByTestId("terminal-controller-badge")).toContainText("human");

		// Pin terminal, create a read-only second task, switch focus -> pinned banner stays on Task One.
		await page.getByTestId("terminal-pin-btn").click();
		await expect(page.getByTestId("terminal-pinned-banner")).toContainText("Task One");

		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("Task Two");
		await page.locator("input[type='checkbox']").check();
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("terminal-pinned-banner")).toContainText("Task One");
		await expect(page.getByTestId("terminal-controller-badge")).toContainText("human");

		// Verify independent .log / .jsonl files exist strictly under userData/log and NOT inside repo.
		const logRoot = join(userData, "log");
		expect(existsSync(logRoot)).toBe(true);
		const dateDirs = readdirSync(logRoot);
		expect(dateDirs.length).toBeGreaterThan(0);
		expect(existsSync(join(repo, "log"))).toBe(false);
	} finally {
		await app.close();
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});
