import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron, expect, test } from "@playwright/test";

const REAL_PI_ENABLED = process.env.PIHELM_REAL_PI_E2E === "1";

function makeTempGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-real-e2e-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "e2e@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm E2E"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M1 real Pi 1.11.0 offscreen Electron: probe, live turn, restart gen 2 & history restore", async () => {
	test.skip(!REAL_PI_ENABLED, "Set PIHELM_REAL_PI_E2E=1 to run against local real Pi CLI");
	test.setTimeout(120_000);

	const userData = mkdtempSync(join(tmpdir(), "pihelm-real-e2e-ud-"));
	const repo = makeTempGitRepo("repo");

	const pideckDir = process.env.APPDATA ? join(process.env.APPDATA, "PiDeck") : null;
	const hadWorkspacesInPideck = pideckDir ? existsSync(join(pideckDir, "workspaces.json")) : false;
	const hadSessionsInPideck = pideckDir ? existsSync(join(pideckDir, "sessions.json")) : false;

	// Do NOT set PIHELM_E2E_HOME_DIR so real Pi reads ~/.pi/agent/auth.json natively.
	const app = await electron.launch({
		args: [resolve(process.cwd(), "out/main/index.js")],
		env: {
			...process.env,
			PIHELM_E2E: "1",
			PIHELM_USER_DATA_DIR: userData,
		},
	});

	try {
		const page = await app.firstWindow();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });

		// Probe real Pi 1.11.0 with blank customPiPath (auto-discovery).
		await page.getByTestId("open-settings-btn").click();
		await page.getByTestId("settings-probe-btn").click();
		await expect(page.getByTestId("settings-modal")).toContainText("OK · version 1.11.0 (node-direct)", {
			timeout: 20_000,
		});
		await expect(page.getByTestId("settings-modal")).toContainText("Models:");
		await page.getByTestId("settings-save-btn").click();
		await expect(page.getByTestId("settings-modal")).toBeHidden();

		// Register temp Git workspace and create a task.
		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("RealPiWS");
		await page.getByTestId("register-workspace-submit").click();
		await expect(page.getByText("RealPiWS")).toBeVisible();

		const wsId = await page
			.locator("[data-testid^='workspace-group-']")
			.first()
			.getAttribute("data-testid");
		expect(wsId).toBeTruthy();
		const id = wsId!.replace("workspace-group-", "");

		await page.getByTestId(`new-task-btn-${id}`).click();
		await page.getByTestId(`new-task-title-${id}`).fill("Real Pi Task");
		await page.getByTestId(`new-task-submit-${id}`).click();
		await expect(page.getByTestId("session-bound-cwd")).toContainText("pihelm-real-e2e-repo");

		// Live turn against real Pi 1.11.0.
		await page
			.getByTestId("composer-input")
			.fill("Reply with exactly PIHELM_E2E_REAL_OK and nothing else. Do not call any tools.");
		await page.getByTestId("send-prompt-btn").click();
		await expect(page.getByTestId("message-timeline")).toContainText("PIHELM_E2E_REAL_OK", {
			timeout: 75_000,
		});
		await expect(page.getByTestId("runtime-gen-badge")).toContainText("gen 1");

		// Restart increments generation to 2 and preserves native JSONL history.
		await page.getByTestId("restart-runtime-btn").click();
		await expect(page.getByTestId("runtime-gen-badge")).toContainText("gen 2", { timeout: 45_000 });
		await expect(page.getByTestId("message-timeline")).toContainText("PIHELM_E2E_REAL_OK", {
			timeout: 15_000,
		});

		expect(existsSync(join(userData, "settings.json"))).toBe(true);
		expect(existsSync(join(userData, "workspaces.json"))).toBe(true);
		expect(existsSync(join(userData, "sessions.json"))).toBe(true);
	} finally {
		await app.close();
		if (pideckDir && existsSync(pideckDir)) {
			expect(existsSync(join(pideckDir, "workspaces.json"))).toBe(hadWorkspacesInPideck);
			expect(existsSync(join(pideckDir, "sessions.json"))).toBe(hadSessionsInPideck);
		}
		rmSync(userData, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});
