import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron, expect, test } from "@playwright/test";

function makeTempGitRepo(prefix: string, content: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-m2-e2e-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "e2e@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm E2E"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "common.txt"), `${content}\n`, "utf8");
	execFileSync("git", ["add", "common.txt"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", `init ${prefix}`], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M2 offscreen Electron: PH-01/PH-02 dual-workspace Git diff isolation & restart persistence", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m2-e2e-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m2-e2e-home-"));
	const repoAlpha = makeTempGitRepo("alpha", "alpha-initial");
	const repoBeta = makeTempGitRepo("beta", "beta-initial");

	const launchApp = () =>
		electron.launch({
			args: [resolve(process.cwd(), "out/main/index.js")],
			env: {
				...process.env,
				PIHELM_E2E: "1",
				PIHELM_USER_DATA_DIR: userData,
				PIHELM_E2E_HOME_DIR: fakeHome,
			},
		});

	let app = await launchApp();
	try {
		const page = await app.firstWindow();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });

		// Register Alpha & Beta repos.
		for (const ws of [
			{ name: "AlphaGit", path: repoAlpha },
			{ name: "BetaGit", path: repoBeta },
		]) {
			await page.getByTestId("toggle-add-workspace-btn").click();
			await page.getByTestId("workspace-path-input").fill(ws.path);
			await page.getByTestId("workspace-name-input").fill(ws.name);
			await page.getByTestId("register-workspace-submit").click();
			await expect(page.getByText(ws.name)).toBeVisible();
		}

		const wsIds = await page.locator("[data-testid^='workspace-group-']").evaluateAll((els) =>
			els.map((el) => el.getAttribute("data-testid")!.replace("workspace-group-", "")),
		);
		expect(wsIds.length).toBe(2);

		// Create Task A in Alpha and Task B in Beta.
		await page.getByTestId(`new-task-btn-${wsIds[0]}`).click();
		await page.getByTestId(`new-task-title-${wsIds[0]}`).fill("Alpha Review");
		await page.getByTestId(`new-task-submit-${wsIds[0]}`).click();

		await page.getByTestId(`new-task-btn-${wsIds[1]}`).click();
		await page.getByTestId(`new-task-title-${wsIds[1]}`).fill("Beta Review");
		await page.getByTestId(`new-task-submit-${wsIds[1]}`).click();

		// Modify `common.txt` differently in both; commit once in Alpha and add WIP.
		writeFileSync(join(repoAlpha, "common.txt"), "alpha-committed-v2\n", "utf8");
		execFileSync("git", ["add", "common.txt"], { cwd: repoAlpha, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "alpha commit v2"], { cwd: repoAlpha, stdio: "ignore" });
		writeFileSync(join(repoAlpha, "common.txt"), "alpha-committed-v2\nalpha-wip-v3\n", "utf8");

		writeFileSync(join(repoBeta, "common.txt"), "beta-only-unstaged\n", "utf8");

		// Open Beta diff for common.txt.
		await page.getByTestId("git-refresh-btn").click();
		await page.getByTestId("git-file-common.txt").click();
		await expect(page.getByTestId("diff-viewer-content")).toContainText("beta-only-unstaged", {
			timeout: 10_000,
		});
		await expect(page.getByTestId("diff-viewer-content")).not.toContainText("alpha-wip-v3");

		// Switch to Alpha Review -> All & Committed tabs show Alpha's isolated diffs.
		await page.locator("[data-testid^='task-item-']", { hasText: "Alpha Review" }).click();
		await page.getByTestId("git-refresh-btn").click();
		await page.getByTestId("git-file-common.txt").click();
		await expect(page.getByTestId("diff-viewer-content")).toContainText("alpha-wip-v3", {
			timeout: 10_000,
		});
		await expect(page.getByTestId("diff-viewer-content")).not.toContainText("beta-only-unstaged");

		await page.getByTestId("git-tab-committed").click();
		await expect(page.getByTestId("git-commit-list")).toContainText("alpha commit v2");
		await page.getByTestId("git-file-common.txt").click();
		await expect(page.getByTestId("diff-viewer-content")).toContainText("alpha-committed-v2");
		await expect(page.getByTestId("diff-viewer-content")).not.toContainText("alpha-wip-v3");

		// Restart Electron with the same isolated userData and confirm persistence + attribution.
		await app.close();
		app = await launchApp();
		const page2 = await app.firstWindow();
		await expect(page2.locator("[data-testid^='workspace-group-']", { hasText: "AlphaGit" })).toBeVisible({ timeout: 15_000 });
		await expect(page2.locator("[data-testid^='workspace-group-']", { hasText: "BetaGit" })).toBeVisible();
		await page2.locator("[data-testid^='task-item-']", { hasText: "Alpha Review" }).click();
		await page2.getByTestId("git-tab-committed").click();
		await expect(page2.getByTestId("git-commit-list")).toContainText("alpha commit v2", {
			timeout: 10_000,
		});

		expect(existsSync(join(userData, "workspaces.json"))).toBe(true);
		expect(existsSync(join(userData, "sessions.json"))).toBe(true);
	} finally {
		await app.close();
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repoAlpha, { recursive: true, force: true });
		rmSync(repoBeta, { recursive: true, force: true });
	}
});
