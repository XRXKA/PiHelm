import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";

function makeTempRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-ph08-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "ph08@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm PH08"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "README.md"), `# ${prefix}\n`, "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

function seedSessions(userDataDir: string, messageCount = 60): Array<{ taskId: string; sessionId: string }> {
	const path = join(userDataDir, "sessions.json");
	const data = JSON.parse(readFileSync(path, "utf8"));
	const seededDir = join(userDataDir, "seeded-ph08");
	mkdirSync(seededDir, { recursive: true });
	for (const sess of data.sessions) {
		const file = join(seededDir, `${sess.id}.jsonl`);
		const lines = [JSON.stringify({ type: "session", id: sess.id, cwd: sess.cwd, timestamp: new Date().toISOString() })];
		for (let i = 1; i <= messageCount; i += 1) {
			lines.push(
				JSON.stringify({
					type: "message",
					id: `m-${i}`,
					timestamp: new Date().toISOString(),
					message: {
						id: `m-${i}`,
						role: i % 2 === 1 ? "user" : "assistant",
						content: [{ type: "text", text: `PH08_MSG ${sess.id} #${i}` }],
					},
				}),
			);
		}
		writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
		sess.sessionFile = file;
	}
	writeFileSync(path, JSON.stringify(data, null, 2), "utf8");
	return data.tasks.map((t: { taskId: string; sessionId: string }) => ({ taskId: t.taskId, sessionId: t.sessionId }));
}

test("M5 PH-08: 12-session hot-6 eviction, progressive hydrate, scroll restore, terminal continuity & archive GC", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-ph08-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-ph08-home-"));
	const repoA = makeTempRepo("repoA");
	const repoB = makeTempRepo("repoB");
	const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");

	const launch = () =>
		electron.launch({
			args: [resolve(process.cwd(), "out/main/index.js")],
			env: { ...process.env, PIHELM_E2E: "1", PIHELM_USER_DATA_DIR: userData, PIHELM_E2E_HOME_DIR: fakeHome },
		});

	let app = await launch();
	try {
		let page = await app.firstWindow();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });
		await page.getByTestId("open-settings-btn").click();
		await page.getByTestId("settings-pi-path-input").fill(mockPi);
		await page.getByTestId("settings-save-btn").click();

		// Register 2 repos and create 12 tasks (1 write + 5 read_only per repo)
		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repoA);
		await page.getByTestId("workspace-name-input").fill("RepoA");
		await page.getByTestId("register-workspace-submit").click();
		await expect(page.getByText("RepoA")).toBeVisible();
		const wsA = (await page.locator("[data-testid^='workspace-group-']").filter({ hasText: "RepoA" }).first().getAttribute("data-testid"))!.replace("workspace-group-", "");

		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repoB);
		await page.getByTestId("workspace-name-input").fill("RepoB");
		await page.getByTestId("register-workspace-submit").click();
		await expect(page.getByText("RepoB")).toBeVisible();
		const wsB = (await page.locator("[data-testid^='workspace-group-']").filter({ hasText: "RepoB" }).first().getAttribute("data-testid"))!.replace("workspace-group-", "");

		for (let i = 1; i <= 12; i += 1) {
			const wsId = i <= 6 ? wsA : wsB;
			const isWrite = i === 1 || i === 7;
			await page.getByTestId(`new-task-btn-${wsId}`).click();
			await page.getByTestId(`new-task-title-${wsId}`).fill(`PH08 Task ${i}`);
			if (!isWrite) {
				await page.locator("aside input[type='checkbox']").first().check();
			}
			await page.getByTestId(`new-task-submit-${wsId}`).click();
			await expect(page.getByTestId("session-pane").locator("h1")).toContainText(`PH08 Task ${i}`);
		}
		await app.close();

		const items = seedSessions(userData, 60);
		expect(items.length).toBe(12);

		// Reopen with seeded 60-message JSONL histories
		app = await launch();
		page = await app.firstWindow();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });

		// Open mock-device terminal to verify replay continuity across session cycling
		await page.getByTestId("terminal-new-btn").click();
		await page.getByTestId("terminal-kind-select").selectOption("mock-device");
		await page.getByTestId("terminal-alias-input").fill("ph08-dev");
		await page.getByTestId("terminal-create-submit").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("sonic>", { timeout: 10_000 });
		await page.getByTestId("terminal-human-input").fill("show version");
		await page.getByTestId("terminal-human-send-btn").click();
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("SONiC OS 4.5.0-sim", { timeout: 10_000 });

		// Save distinct scrollTop on task 0
		await page.getByTestId(`task-item-${items[0].sessionId}`).click();
		await expect(page.getByTestId("message-timeline")).toContainText(`PH08_MSG ${items[0].sessionId} #1`);
		await page.evaluate(() => {
			const el = document.querySelector("[data-testid='message-timeline']");
			if (el) {
				el.scrollTop = 520;
				el.dispatchEvent(new Event("scroll", { bubbles: true }));
			}
		});
		await page.waitForTimeout(80);

		// Cycle through all 12 tasks twice to trigger hot-6 eviction + evicted restores
		for (let round = 0; round < 2; round += 1) {
			for (const item of items) {
				await page.getByTestId(`task-item-${item.sessionId}`).click();
				await expect(page.getByTestId("session-pane")).toHaveAttribute("data-session-id", item.sessionId);
				await expect(page.getByTestId("message-timeline")).toContainText(`PH08_MSG ${item.sessionId} #1`);
			}
		}

		// Also verify hot pane hit by toggling between last 2 tasks
		await page.getByTestId(`task-item-${items[10].sessionId}`).click();
		await page.getByTestId(`task-item-${items[11].sessionId}`).click();

		// Verify evicted restore preserved scrollTop on task 0 with virtualized DOM bound
		await page.getByTestId(`task-item-${items[0].sessionId}`).click();
		await expect(page.getByTestId("message-timeline")).toHaveAttribute("data-total-messages", "60", { timeout: 10_000 });
		const restoredScroll = await page.evaluate(() => document.querySelector("[data-testid='message-timeline']")?.scrollTop ?? -1);
		expect(restoredScroll).toBeGreaterThan(200);
		// Scrolling to bottom dynamically mounts message #60
		await page.evaluate(() => {
			const el = document.querySelector("[data-testid='message-timeline']");
			if (el) {
				el.scrollTop = el.scrollHeight;
				el.dispatchEvent(new Event("scroll", { bubbles: true }));
			}
		});
		await expect(page.getByTestId("message-timeline")).toContainText(`PH08_MSG ${items[0].sessionId} #60`, { timeout: 10_000 });

		const metricsMid = await page.evaluate(() => window.__pihelmPerf?.getMetrics());
		expect(metricsMid).toBeTruthy();
		expect(metricsMid!.atomCache.hotSessions).toBeLessThanOrEqual(6);
		expect(metricsMid!.evictedRestores).toBeGreaterThan(0);
		expect(metricsMid!.dataCacheHits).toBeGreaterThan(0);
		expect(metricsMid!.paneReuses).toBeGreaterThan(0);

		// Verify virtualized DOM bound on the 60-message timeline
		const domStats = await page.evaluate(() => {
			const tl = document.querySelector("[data-testid='message-timeline']");
			return {
				total: Number(tl?.getAttribute("data-total-messages") ?? 0),
				rendered: Number(tl?.getAttribute("data-rendered-messages") ?? 0),
			};
		});
		expect(domStats.total).toBe(60);
		expect(domStats.rendered).toBeLessThan(domStats.total);

		// Terminal replay buffer remains intact after 24+ session switches
		await expect(page.getByTestId("terminal-text-buffer")).toContainText("SONiC OS 4.5.0-sim");

		// Archive 10 tasks and verify GC prunes atoms
		for (let i = 2; i < 12; i += 1) {
			const row = page.getByTestId(`task-item-${items[i].sessionId}`);
			await row.hover();
			await page.getByTestId(`archive-task-btn-${items[i].taskId}`).click();
		}
		await page.waitForTimeout(400);

		const metricsAfter = await page.evaluate(() => window.__pihelmPerf?.getMetrics());
		expect(metricsAfter!.atomCache.messageAtoms).toBeLessThanOrEqual(2);
		expect(metricsAfter!.prunedSessions).toBeGreaterThanOrEqual(10);
	} finally {
		await app.close();
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repoA, { recursive: true, force: true });
		rmSync(repoB, { recursive: true, force: true });
	}
});
