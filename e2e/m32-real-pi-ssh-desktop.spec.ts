import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron, expect, test } from "@playwright/test";

function makeTempGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-m32-real-pi-ssh-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "e2e@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm E2E"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "README.md"), "# Layer 2 Desktop Real Pi + VM58\n", "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M3.2 Layer 2 Desktop E2E: real Pi 1.11.0 + real VM 58 SSH + UI manual approval", async () => {
	const host = process.env.PIHELM_SSH_HOST || process.env.PIHELM_VM58_HOST || "";
	const account = process.env.PIHELM_SSH_USER || process.env.PIHELM_VM58_USER || "ubuntu";
	const expectedHostname = process.env.PIHELM_SSH_HOSTNAME || process.env.PIHELM_VM58_HOSTNAME || "";
	test.skip(
		process.env.PIHELM_REAL_PI_SSH_E2E !== "1" || !host,
		"Opt-in via PIHELM_REAL_PI_SSH_E2E=1 and PIHELM_SSH_HOST (or PIHELM_VM58_HOST)",
	);
	test.setTimeout(150_000);
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m32-real-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m32-real-home-"));
	const repo = makeTempGitRepo("repo");

	const app = await electron.launch({
		args: [resolve(process.cwd(), "out/main/index.js")],
		env: { ...process.env, PIHELM_E2E: "1", PIHELM_USER_DATA_DIR: userData },
	});

	try {
		const page = await app.firstWindow();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });

		// Register temp repo & create task.
		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("RealPiSshDesktop");
		await page.getByTestId("register-workspace-submit").click();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace("workspace-group-", "");
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("VM58 Approval");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("session-pane")).toBeVisible();

		// Open real OpenSSH terminal to VM 58 inside TerminalDock.
		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("ssh");
		await page.getByTestId("terminal-alias-input").fill("vm58");
		await page.getByTestId("terminal-host-input").fill(host);
		await page.getByTestId("terminal-account-input").fill(account);
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText(
			expectedHostname ? expectedHostname : /[$#]/,
			{ timeout: 25_000 },
		);

		// Start real Pi 1.11.0 (loads pihelm-shared-terminal.ts automatically via -e).
		await page.getByTestId("start-runtime-btn").click();
		await expect(page.getByTestId("runtime-gen-badge")).toContainText("gen 1", { timeout: 45_000 });

		// Grant execute scope to real Pi via UI button.
		await page.getByTestId("terminal-grant-exec-btn").click();
		await expect(page.getByTestId("terminal-controller-badge")).toContainText("agent (execute)");

		// Send natural-language task to real Pi using an exact read-only command whose output (`391`) is NOT in the command text.
		const expectedCmd = "cd /tmp && pwd && hostname && echo $((17*23))";
		const prompt = [
			"Use the shared terminal tools (NOT bash) to inspect the authorized SSH terminal:",
			"1. Call terminal_list to get terminalId and connectionEpoch.",
			`2. Call terminal_stage_draft (waitForApproval: true) with this exact command: ${expectedCmd}`,
			"3. After approval executes it, call terminal_read starting afterseq 0 to inspect the output.",
			"4. Reply concisely with pwd, hostname, and the computed numeric result.",
		].join("\n");
		await page.getByTestId("composer-input").fill(prompt);
		await page.getByTestId("send-prompt-btn").click();

		// Wait for real Pi's draft bar to appear in the desktop UI, verify exact allowlist match before approving!
		await expect(page.getByTestId("terminal-draft-bar")).toBeVisible({ timeout: 60_000 });
		const draftValue = (await page.getByTestId("terminal-draft-edit-input").inputValue()).trim();
		expect(draftValue).toBe(expectedCmd);

		await page.getByTestId("terminal-draft-approve-btn").click();
		// Assert independent computed evidence (`391`), not just echoed command text.
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("391", { timeout: 15_000 });

		// Confirm real Pi reports observed host values back in the session timeline.
		if (expectedHostname) {
			await expect(page.getByTestId("message-timeline")).toContainText(expectedHostname, { timeout: 60_000 });
		}
		await expect(page.getByTestId("message-timeline")).toContainText("/tmp", { timeout: 60_000 });
		await expect(page.getByTestId("message-timeline")).toContainText("391", { timeout: 15_000 });
	} finally {
		await app.close();
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});
