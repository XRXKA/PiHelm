import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron, expect, test } from "@playwright/test";

function makeTempGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-m31-e2e-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "e2e@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm E2E"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M3.1 E2E: P0-01 pinned terminal routes xterm keyboard input to displayed terminal A, never B", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m31-p001-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m31-p001-home-"));
	const repo = makeTempGitRepo("p001");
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

		await page.getByTestId("open-settings-btn").click();
		await page.getByTestId("settings-pi-path-input").fill(mockPi);
		await page.getByTestId("settings-save-btn").click();

		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("PinWS");
		await page.getByTestId("register-workspace-submit").click();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace(
			"workspace-group-",
			"",
		);
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("PinTask");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("session-pane")).toBeVisible({ timeout: 10_000 });

		// Create terminal A (sonic-a)
		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("mock-device");
		await page.getByTestId("terminal-alias-input").fill("sonic-a");
		await page.getByTestId("terminal-host-input").fill("192.0.2.11");
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic>", { timeout: 10_000 });

		// Create terminal B (sonic-b)
		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("mock-device");
		await page.getByTestId("terminal-alias-input").fill("sonic-b");
		await page.getByTestId("terminal-host-input").fill("192.0.2.12");
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic>", { timeout: 10_000 });

		// Switch to terminal A, pin it, then click tab B.
		await page.getByTestId("terminal-tab-sonic-a").click();
		await expect(page.getByTestId("terminal-status-strip")).toContainText("sonic-a");
		await page.getByTestId("terminal-pin-btn").click();
		await expect(page.getByTestId("terminal-pinned-banner")).toContainText("PinTask");

		await page.getByTestId("terminal-tab-sonic-b").click();
		// Display stays pinned to sonic-a.
		await expect(page.getByTestId("terminal-status-strip")).toContainText("sonic-a");
		await page.waitForTimeout(300);

		// Focus xterm and type real keyboard command `show version`.
		await page.getByTestId("xterm-host").click();
		await page.keyboard.type("show version");
		await page.keyboard.press("Enter");

		// Displayed terminal A MUST receive the output.
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("SONiC OS 4.5.0-sim", { timeout: 10_000 });

		// Unpin and inspect terminal B — B MUST NOT have received `show version`.
		await page.getByTestId("terminal-pin-btn").click();
		await page.getByTestId("terminal-tab-sonic-b").click();
		await page.waitForTimeout(300);
		const bText = await page.getByTestId("terminal-text-buffer").innerText();
		expect(bText).not.toContain("SONiC OS 4.5.0-sim");
	} finally {
		await app.close();
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});

test("M3.1 E2E: P1-07 scroll position is isolated independently per session", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m31-p107-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m31-p107-home-"));
	const repo = makeTempGitRepo("p107");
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

		await page.getByTestId("open-settings-btn").click();
		await page.getByTestId("settings-pi-path-input").fill(mockPi);
		await page.getByTestId("settings-save-btn").click();

		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("ScrollWS");
		await page.getByTestId("register-workspace-submit").click();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace(
			"workspace-group-",
			"",
		);

		// Create Session A (write) and send a long multi-line prompt to make timeline scrollable.
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("Session A");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("session-pane")).toContainText("Session A");
		const longTextA = Array.from({ length: 60 }, (_, i) => `Session A line ${i + 1}`).join("\n");
		await page.getByTestId("composer-input").fill(longTextA);
		await page.getByTestId("send-prompt-btn").click();
		await expect(page.getByTestId("message-assistant").first()).toBeVisible({ timeout: 10_000 });

		const scrollA = await page.getByTestId("message-timeline").evaluate((el) => {
			el.scrollTop = 260;
			el.dispatchEvent(new Event("scroll"));
			return el.scrollTop;
		});
		expect(scrollA).toBeGreaterThanOrEqual(200);
		await page.waitForTimeout(100);

		// Create Session B (read_only) with its own long content and scroll it to a different offset.
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("Session B");
		await page.locator("input[type='checkbox']").check();
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("session-pane")).toContainText("Session B");
		const longTextB = Array.from({ length: 60 }, (_, i) => `Session B line ${i + 1}`).join("\n");
		await page.getByTestId("composer-input").fill(longTextB);
		await page.getByTestId("send-prompt-btn").click();
		await expect(page.getByTestId("message-assistant").first()).toBeVisible({ timeout: 10_000 });

		const scrollB = await page.getByTestId("message-timeline").evaluate((el) => {
			el.scrollTop = 65;
			el.dispatchEvent(new Event("scroll"));
			return el.scrollTop;
		});
		expect(scrollB).toBeGreaterThanOrEqual(40);
		await page.waitForTimeout(100);

		// Switch back to Session A -> must restore scrollA (~260), NOT scrollB (~65).
		await page.locator("[data-testid^='task-item-']", { hasText: "Session A" }).click();
		await page.waitForTimeout(120);
		const restoredA = await page.getByTestId("message-timeline").evaluate((el) => el.scrollTop);
		expect(Math.abs(restoredA - scrollA)).toBeLessThanOrEqual(5);

		// Switch back to Session B -> must restore scrollB (~65).
		await page.locator("[data-testid^='task-item-']", { hasText: "Session B" }).click();
		await page.waitForTimeout(120);
		const restoredB = await page.getByTestId("message-timeline").evaluate((el) => el.scrollTop);
		expect(Math.abs(restoredB - scrollB)).toBeLessThanOrEqual(5);
	} finally {
		await app.close();
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});
