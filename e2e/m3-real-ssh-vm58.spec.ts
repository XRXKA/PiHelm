import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron, expect, test } from "@playwright/test";

const REAL_SSH_VM58 = process.env.PIHELM_REAL_SSH_VM58 === "1";

function makeTempGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-vm58-e2e-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "e2e@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm E2E"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M3 real SSH target: ConPTY, xterm handover, takeover & reconnect", async () => {
	const host = process.env.PIHELM_SSH_HOST || process.env.PIHELM_VM58_HOST || "";
	const account = process.env.PIHELM_SSH_USER || process.env.PIHELM_VM58_USER || "ubuntu";
	const expectedHostname = process.env.PIHELM_SSH_HOSTNAME || process.env.PIHELM_VM58_HOSTNAME || "";
	test.skip(
		!REAL_SSH_VM58 || !host,
		"Set PIHELM_REAL_SSH_VM58=1 and PIHELM_SSH_HOST (or PIHELM_VM58_HOST) to run against a real SSH test host",
	);
	test.setTimeout(90_000);

	const userData = mkdtempSync(join(tmpdir(), "pihelm-vm58-e2e-ud-"));
	const repo = makeTempGitRepo("repo");
	const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");

	const pideckDir = process.env.APPDATA ? join(process.env.APPDATA, "PiDeck") : null;
	const hadWorkspacesInPideck = pideckDir ? existsSync(join(pideckDir, "workspaces.json")) : false;
	const hadSessionsInPideck = pideckDir ? existsSync(join(pideckDir, "sessions.json")) : false;

	// Omit PIHELM_E2E_HOME_DIR so local ssh.exe uses existing ~/.ssh keys & known_hosts natively.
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

		await page.getByTestId("open-settings-btn").click();
		await page.getByTestId("settings-pi-path-input").fill(mockPi);
		await page.getByTestId("settings-save-btn").click();

		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("VM58WS");
		await page.getByTestId("register-workspace-submit").click();
		await expect(page.getByText("VM58WS")).toBeVisible();

		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace(
			"workspace-group-",
			"",
		);
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("VM58 Session");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await page.getByTestId("start-runtime-btn").click();
		await expect(page.getByTestId("runtime-gen-badge")).toContainText("gen 1", { timeout: 10_000 });

		// Connect real OpenSSH terminal to target SSH host.
		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("ssh");
		await page.getByTestId("terminal-alias-input").fill("vm58");
		await page.getByTestId("terminal-host-input").fill(host);
		await page.getByTestId("terminal-account-input").fill(account);
		await page.getByTestId("terminal-create-submit").click();

		await expect(page.getByTestId("terminal-text-buffer")).toContainText(
			expectedHostname ? expectedHostname : /[$#]/,
			{ timeout: 20_000 },
		);

		// Human switches to /tmp.
		await page.getByTestId("terminal-human-input").fill("cd /tmp && pwd");
		await page.getByTestId("terminal-human-send-btn").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("/tmp", { timeout: 10_000 });

		// Grant Agent execute, stage draft, approve & execute in same xterm session.
		await page.getByTestId("terminal-grant-exec-btn").click();
		await expect(page.getByTestId("terminal-controller-badge")).toContainText("agent (execute)");

		await page.getByTestId("terminal-stage-toggle-btn").click();
		await page.getByTestId("terminal-stage-cmd-input").fill("pwd && hostname && echo PIHELM_E2E_VM58_OK");
		await page.getByTestId("terminal-stage-submit-btn").click();
		await expect(page.getByTestId("terminal-draft-bar")).toBeVisible();
		await page.getByTestId("terminal-draft-approve-btn").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("PIHELM_E2E_VM58_OK", {
			timeout: 15_000,
		});

		// Takeover returns control to human and preserves /tmp cwd.
		await page.getByTestId("terminal-takeover-btn").click();
		await expect(page.getByTestId("terminal-controller-badge")).toContainText("human");
		await page.getByTestId("terminal-human-input").fill("echo AFTER_TAKEOVER=$(pwd)");
		await page.getByTestId("terminal-human-send-btn").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("AFTER_TAKEOVER=/tmp", {
			timeout: 10_000,
		});

		// Reconnect bumps epoch to e2 and resets controller to human.
		await page.getByTestId("terminal-reconnect-btn").click();
		await expect(page.getByTestId("terminal-status-strip")).toContainText("e2", { timeout: 15_000 });
		await expect(page.getByTestId("terminal-controller-badge")).toContainText("human");

		// Independent logs exist under userData/log and NOT inside repo.
		const logRoot = join(userData, "log");
		expect(existsSync(logRoot)).toBe(true);
		expect(readdirSync(logRoot).length).toBeGreaterThan(0);
		expect(existsSync(join(repo, "log"))).toBe(false);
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
