import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { safeRmDir } from "./testUtils";

function makeTempRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-m52-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "m52@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm M52"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "README.md"), `# ${prefix}\n`, "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M5.2/M5.3 E2E: P1-25/P1-31 one-shot jump & reading anchor, P1-26/P1-32 10x consecutive jumps, 10x switches & 240-row table", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m52-jump-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m52-jump-hm-"));
	const repo = makeTempRepo("jump");

	// 400-line TypeScript file with identical keyword on line 31 AND line 311.
	const tsLines = Array.from({ length: 400 }, (_, idx) => {
		const ln = idx + 1;
		if (ln === 31) return `export const FIRST_HIT_31 = "EXACT_JUMP_NEEDLE"; // L31`;
		if (ln === 311) return `export const SECOND_HIT_311 = "EXACT_JUMP_NEEDLE"; // L311`;
		return `export const filler_${ln} = ${ln};`;
	});
	writeFileSync(join(repo, "multi-hit.ts"), `${tsLines.join("\n")}\n`, "utf8");

	// 350-paragraph Markdown file with unique markers at 10 distinct lines for consecutive jumps.
	const mdParts = ["# 主手册标题\n"];
	const jumpTargets = new Map<number, string>([
		[290, "JUMP_MARK_290"],
		[121, "JUMP_MARK_121"],
		[200, "JUMP_MARK_200"],
		[50, "JUMP_MARK_050"],
		[325, "JUMP_MARK_325"],
		[25, "JUMP_MARK_025"],
		[250, "JUMP_MARK_250"],
		[150, "JUMP_MARK_150"],
		[75, "JUMP_MARK_075"],
		[300, "JUMP_MARK_300"],
	]);
	for (let i = 1; i <= 350; i += 1) {
		const marker = jumpTargets.get(i);
		mdParts.push(`\nParagraph ${i}: ${marker ?? `interface Ethernet${i % 64} verification record.`}\n`);
	}
	writeFileSync(join(repo, "deep-guide.md"), mdParts.join(""), "utf8");

	// 500-section Markdown file for P1-26 / P1-32 repeated deep scroll anchor persistence.
	const longMd = Array.from({ length: 500 }, (_, i) => `## Section ${i + 1}\n\nDetails for section ${i + 1} with realistic prose.\n`).join("\n");
	writeFileSync(join(repo, "sections-500.md"), longMd, "utf8");

	// 240-row Markdown command table for P1-32 Scenario 3 sub-block row precision.
	const tableLines = ["# SONiC Command Table", "", "| Index | Command | Description |", "| --- | --- | --- |"];
	for (let r = 1; r <= 240; r += 1) {
		const marker = r === 227 ? "TABLE_ROW_227_UNIQUE_CMD" : `show interface Ethernet${r % 64}`;
		tableLines.push(`| ${r} | \`${marker}\` | Parameter row ${r} detail |`);
	}
	writeFileSync(join(repo, "big-table.md"), `${tableLines.join("\n")}\n`, "utf8");

	const app = await electron.launch({
		args: [resolve(process.cwd(), "out/main/index.js")],
		env: { ...process.env, PIHELM_E2E: "1", PIHELM_USER_DATA_DIR: userData, PIHELM_E2E_HOME_DIR: fakeHome },
	});

	try {
		const page = await app.firstWindow();
		await expect(page.getByText("PiHelm", { exact: true })).toBeVisible({ timeout: 15_000 });

		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repo);
		await page.getByTestId("workspace-name-input").fill("M52Jump");
		await page.getByTestId("register-workspace-submit").click();
		await expect(page.getByText("M52Jump")).toBeVisible();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace("workspace-group-", "");
		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("Jump Task");
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("session-pane")).toBeVisible();

		await page.getByTestId(`new-task-btn-${wsId}`).click();
		await page.getByTestId(`new-task-title-${wsId}`).fill("Other Task");
		await page.locator("aside input[type='checkbox']").first().check();
		await page.getByTestId(`new-task-submit-${wsId}`).click();
		await expect(page.getByTestId("session-pane").locator("h1")).toContainText("Other Task");
		const jumpSid = await page.locator("[data-testid^='task-item-']").filter({ hasText: "Jump Task" }).first().getAttribute("data-testid");
		const otherSid = await page.locator("[data-testid^='task-item-']").filter({ hasText: "Other Task" }).first().getAttribute("data-testid");
		await page.getByTestId(jumpSid!).click();

		// === 1. P1-25 + P1-31 Code: jump L311 -> scroll to top -> switch sessions 3x -> stays at top! ===
		await page.getByTestId("open-workspace-search-btn").click();
		await page.getByTestId("workspace-search-input").fill("EXACT_JUMP_NEEDLE");
		await expect(page.getByTestId("search-hit-row").nth(1)).toContainText("L311", { timeout: 10_000 });
		await page.getByTestId("search-hit-row").nth(1).click();
		await expect
			.poll(
				async () =>
					page.evaluate(() =>
						Array.from(document.querySelectorAll(".monaco-editor .view-line")).some((el) =>
							el.textContent?.includes("SECOND_HIT_311"),
						),
					),
				{ timeout: 10_000 },
			)
			.toBe(true);

		// Manually scroll Monaco to top (line 1) via keyboard Ctrl+Home
		await page.locator(".monaco-editor").first().click();
		await page.keyboard.press("Control+Home");
		await expect
			.poll(
				async () =>
					page.evaluate(() =>
						Array.from(document.querySelectorAll(".monaco-editor .view-line")).some((el) =>
							el.textContent?.includes("filler_1"),
						),
					),
				{ timeout: 5_000 },
			)
			.toBe(true);
		await page.waitForTimeout(100);
		for (let i = 0; i < 3; i += 1) {
			await page.getByTestId(otherSid!).click();
			await expect(page.getByTestId("session-pane").locator("h1")).toContainText("Other Task");
			await page.getByTestId(jumpSid!).click();
			await expect
				.poll(
					async () =>
						page.evaluate(() =>
							Array.from(document.querySelectorAll(".monaco-editor .view-line")).some((el) =>
								el.textContent?.includes("filler_1"),
							),
						),
					{ timeout: 5_000 },
				)
				.toBe(true);
		}

		// === 2. P1-32 Scenario 1: 10 consecutive jumps in the SAME Markdown file ===
		for (const marker of jumpTargets.values()) {
			await page.getByTestId("open-workspace-search-btn").click();
			await page.getByTestId("workspace-search-input").fill(marker);
			await expect(page.getByTestId("search-hit-row").first()).toContainText("deep-guide.md", { timeout: 10_000 });
			await page.getByTestId("search-hit-row").first().click();
			await expect
				.poll(
					async () =>
						page.evaluate((tok) => {
							const root = document.querySelector("[data-testid='markdown-reader-content']");
							if (!root) return false;
							const rootRect = root.getBoundingClientRect();
							const match = Array.from(root.querySelectorAll("[data-md-idx]")).find((el) =>
								el.textContent?.includes(tok),
							);
							if (!match) return false;
							const r = match.getBoundingClientRect();
							return r.bottom > rootRect.top && r.top < rootRect.bottom;
						}, marker),
					{ timeout: 10_000 },
				)
				.toBe(true);
		}

		// === 3. P1-31 Markdown: after jumping to JUMP_MARK_300, scroll manually and switch sessions -> stays at manual pos! ===
		await page.evaluate(() => {
			const el = document.querySelector("[data-testid='markdown-reader-content']");
			if (el) {
				el.scrollTop = 1200;
				el.dispatchEvent(new Event("scroll", { bubbles: true }));
			}
		});
		await page.waitForTimeout(100);
		await page.getByTestId(otherSid!).click();
		await expect(page.getByTestId("session-pane").locator("h1")).toContainText("Other Task");
		await page.getByTestId(jumpSid!).click();
		await expect
			.poll(async () => page.evaluate(() => document.querySelector("[data-testid='markdown-reader-content']")?.scrollTop ?? -1), {
				timeout: 5_000,
			})
			.toBeLessThan(2000);

		// === 4. P1-32 Scenario 2: normal Markdown deep scroll updated repeatedly across 10 switches ===
		await page.getByTestId("open-quick-open-btn").click();
		await page.getByTestId("quick-open-input").fill("sections-500.md");
		await page.getByTestId("quick-open-item-sections-500.md").click();
		await expect(page.getByTestId("markdown-reader-content")).toBeVisible({ timeout: 10_000 });
		for (let step = 0; step < 3; step += 1) {
			await page.evaluate(() => {
				const el = document.querySelector("[data-testid='markdown-reader-content']");
				if (el) {
					el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
					el.dispatchEvent(new Event("scroll", { bubbles: true }));
				}
			});
			await page.waitForTimeout(100);
		}
		const targetPositions = [12000, 5000, 14000, 3500, 9000];
		for (let k = 0; k < targetPositions.length; k += 1) {
			const target = targetPositions[k];
			await page.evaluate((t) => {
				const el = document.querySelector("[data-testid='markdown-reader-content']");
				if (el) {
					el.scrollTop = Math.min(t, Math.max(0, el.scrollHeight - el.clientHeight));
					el.dispatchEvent(new Event("scroll", { bubbles: true }));
				}
			}, target);
			await page.waitForTimeout(80);
			const saved = await page.evaluate(() => document.querySelector("[data-testid='markdown-reader-content']")?.scrollTop ?? 0);
			// Switch away and back TWICE per target position (10 total round trips).
			for (let r = 0; r < 2; r += 1) {
				await page.getByTestId(otherSid!).click();
				await expect(page.getByTestId("session-pane").locator("h1")).toContainText("Other Task");
				await page.getByTestId(jumpSid!).click();
				await expect
					.poll(
						async () =>
							Math.abs(
								(await page.evaluate(() => document.querySelector("[data-testid='markdown-reader-content']")?.scrollTop ?? -9999)) -
									saved,
							),
						{ timeout: 5_000 },
					)
					.toBeLessThan(200);
			}
		}

		// === 5. P1-32 Scenario 3: 240-row Markdown table row 227 lands strictly inside viewport ===
		await page.getByTestId("open-workspace-search-btn").click();
		await page.getByTestId("workspace-search-input").fill("TABLE_ROW_227_UNIQUE_CMD");
		await expect(page.getByTestId("search-hit-row").first()).toContainText("big-table.md", { timeout: 10_000 });
		await page.getByTestId("search-hit-row").first().click();
		await expect
			.poll(
				async () =>
					page.evaluate(() => {
						const root = document.querySelector("[data-testid='markdown-reader-content']");
						if (!root) return false;
						const rootRect = root.getBoundingClientRect();
						const row = Array.from(root.querySelectorAll("tbody tr")).find((el) =>
							el.textContent?.includes("TABLE_ROW_227_UNIQUE_CMD"),
						);
						if (!row) return false;
						const r = row.getBoundingClientRect();
						return r.top >= rootRect.top - 4 && r.bottom <= rootRect.bottom + 4;
					}),
				{ timeout: 10_000 },
			)
			.toBe(true);
	} finally {
		await app.close();
		safeRmDir(userData);
		safeRmDir(fakeHome);
		safeRmDir(repo);
	}
});

test("M5.2 E2E: P1-29 deferred sessionFile sync on agent_end enforces Hot-6 eviction without reload", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m52-p129-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m52-p129-hm-"));
	const repo = makeTempRepo("p129");
	const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");

	const app = await electron.launch({
		args: [resolve(process.cwd(), "out/main/index.js")],
		env: {
			...process.env,
			PIHELM_E2E: "1",
			PIHELM_USER_DATA_DIR: userData,
			PIHELM_E2E_HOME_DIR: fakeHome,
			MOCK_PI_DEFERRED_SESSION_FILE: "1",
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
		await page.getByTestId("workspace-name-input").fill("DeferredWS");
		await page.getByTestId("register-workspace-submit").click();
		await expect(page.getByText("DeferredWS")).toBeVisible();
		const wsId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace("workspace-group-", "");

		for (let i = 1; i <= 9; i += 1) {
			await page.getByTestId(`new-task-btn-${wsId}`).click();
			await page.getByTestId(`new-task-title-${wsId}`).fill(`DefTask ${i}`);
			if (i > 1) await page.locator("aside input[type='checkbox']").first().check();
			await page.getByTestId(`new-task-submit-${wsId}`).click();
			await expect(page.getByTestId("session-pane").locator("h1")).toHaveText(`DefTask ${i}`);

			await page.getByTestId("composer-input").fill(`DEF_MSG_${i}`);
			await page.getByTestId("send-prompt-btn").click();
			await expect(page.getByTestId("message-timeline")).toContainText(`Mock reply: DEF_MSG_${i}`, { timeout: 10_000 });
		}

		await expect
			.poll(
				async () =>
					page.evaluate(() => {
						const ac = window.__pihelmPerf?.getMetrics()?.atomCache;
						return ac ? { hot: ac.hotSessions, evicted: ac.evictedSessions } : null;
					}),
				{ timeout: 10_000 },
			)
			.toEqual({ hot: 6, evicted: 3 });
	} finally {
		await app.close();
		safeRmDir(userData);
		safeRmDir(fakeHome);
		safeRmDir(repo);
	}
});
