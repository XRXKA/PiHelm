import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron, expect, test } from "@playwright/test";

function makeTempGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-e2e-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "e2e@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm E2E"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M1 offscreen Electron: dual workspaces, concurrent PWD, draft isolation, ASK & restart history", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-e2e-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-e2e-home-"));
	const repoAlpha = makeTempGitRepo("alpha");
	const repoBeta = makeTempGitRepo("beta");
	const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");

	const pideckDir = process.env.APPDATA ? join(process.env.APPDATA, "PiDeck") : null;
	const hadWorkspacesInPideck = pideckDir ? existsSync(join(pideckDir, "workspaces.json")) : false;
	const hadSessionsInPideck = pideckDir ? existsSync(join(pideckDir, "sessions.json")) : false;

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

		// Configure mock Pi path in Settings.
		await page.getByTestId("open-settings-btn").click();
		await page.getByTestId("settings-pi-path-input").fill(mockPi);
		await page.getByTestId("settings-save-btn").click();
		await expect(page.getByTestId("settings-modal")).toBeHidden();

		// Register two distinct workspaces.
		for (const ws of [
			{ name: "AlphaWS", path: repoAlpha },
			{ name: "BetaWS", path: repoBeta },
		]) {
			await page.getByTestId("toggle-add-workspace-btn").click();
			await page.getByTestId("workspace-path-input").fill(ws.path);
			await page.getByTestId("workspace-name-input").fill(ws.name);
			await page.getByTestId("register-workspace-submit").click();
			await expect(page.getByText(ws.name)).toBeVisible();
		}

		// Create a task in each workspace.
		const wsIds = await page.locator("[data-testid^='workspace-group-']").evaluateAll((els) =>
			els.map((el) => el.getAttribute("data-testid")!.replace("workspace-group-", "")),
		);
		expect(wsIds.length).toBe(2);

		await page.getByTestId(`new-task-btn-${wsIds[0]}`).click();
		await page.getByTestId(`new-task-title-${wsIds[0]}`).fill("Alpha Task");
		await page.getByTestId(`new-task-submit-${wsIds[0]}`).click();
		await expect(page.getByTestId("session-bound-cwd")).toContainText("alpha");

		await page.getByTestId(`new-task-btn-${wsIds[1]}`).click();
		await page.getByTestId(`new-task-title-${wsIds[1]}`).fill("Beta Task");
		await page.getByTestId(`new-task-submit-${wsIds[1]}`).click();
		await expect(page.getByTestId("session-bound-cwd")).toContainText("beta");

		// Send PWD in Beta Task.
		await page.getByTestId("composer-input").fill("PWD");
		await page.getByTestId("send-prompt-btn").click();
		await expect(page.getByTestId("message-timeline")).toContainText("beta", { timeout: 10_000 });

		// Switch to Alpha Task, verify isolated draft & PWD.
		await page.getByText("Alpha Task").click();
		await page.getByTestId("composer-input").fill("draft-alpha");
		await page.getByText("Beta Task").click();
		await expect(page.getByTestId("composer-input")).toHaveValue("");
		await page.getByText("Alpha Task").click();
		await expect(page.getByTestId("composer-input")).toHaveValue("draft-alpha");

		await page.getByTestId("composer-input").fill("PWD");
		await page.getByTestId("send-prompt-btn").click();
		await expect(page.getByTestId("message-timeline")).toContainText("alpha", { timeout: 10_000 });

		// Trigger ASK card and approve.
		await page.getByTestId("composer-input").fill("ASK");
		await page.getByTestId("send-prompt-btn").click();
		await expect(page.getByTestId("ask-approval-card")).toBeVisible({ timeout: 10_000 });
		await page.getByTestId("ask-confirm-yes").click();
		await expect(page.getByTestId("message-timeline")).toContainText("ASK_RESULT=APPROVED", { timeout: 10_000 });

		// Restart increments generation to 2 and preserves history.
		await page.getByTestId("restart-runtime-btn").click();
		await expect(page.getByTestId("runtime-gen-badge")).toContainText("gen 2", { timeout: 10_000 });
		await expect(page.getByTestId("message-timeline")).toContainText("ASK_RESULT=APPROVED", { timeout: 10_000 });
		// Confirm PiHelm persisted state inside the isolated temp userData directory.
		expect(existsSync(join(userData, "settings.json"))).toBe(true);
		expect(existsSync(join(userData, "workspaces.json"))).toBe(true);
		expect(existsSync(join(userData, "sessions.json"))).toBe(true);
	} finally {
		await app.close();
		// PiDeck may be actively running on the developer's machine (updating its own files),
		// so assert PiHelm never created any of its store files inside %APPDATA%/PiDeck.
		if (pideckDir && existsSync(pideckDir)) {
			expect(existsSync(join(pideckDir, "workspaces.json"))).toBe(hadWorkspacesInPideck);
			expect(existsSync(join(pideckDir, "sessions.json"))).toBe(hadSessionsInPideck);
		}
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repoAlpha, { recursive: true, force: true });
		rmSync(repoBeta, { recursive: true, force: true });
	}
});
