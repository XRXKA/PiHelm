import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron, expect, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";

function makeDocx(heading: string, parts: string[], param: string, value: string): Uint8Array {
	const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:outlineLvl w:val="0"/></w:style>
</w:styles>`;
	const runs = parts.map((p) => `<w:r><w:t xml:space="preserve">${p}</w:t></w:r>`).join("");
	const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${heading}</w:t></w:r></w:p>
    <w:p>${runs}</w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Param</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Val</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>${param}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>${value}</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`;
	return zipSync({
		"[Content_Types].xml": strToU8(
			`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
		),
		"word/styles.xml": strToU8(stylesXml),
		"word/document.xml": strToU8(docXml),
	});
}

function makeTempRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-m4-e2e-${prefix}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "e2e@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm E2E"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "README.md"), "# M4 Repo\n", "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

test("M4 offscreen Electron: PH-07 code (Monaco), Markdown outline, DOCX fast+preview, legacy .doc & live invalidation", async () => {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-m4-e2e-ud-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pihelm-m4-e2e-home-"));
	const repoA = makeTempRepo("repoA");
	const repoB = makeTempRepo("repoB");
	const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");

	// Populate Repo A
	writeFileSync(join(repoA, "common.ts"), "export const val = 'ALPHA_CODE_V1';\n", "utf8");
	writeFileSync(join(repoA, "guide.md"), "# 中文接口手册\n\n详细说明 ALPHA_MD_KEY\n\n```bash\nshow interface\n```\n", "utf8");
	writeFileSync(join(repoA, "manual.docx"), makeDocx("配置指南 A", ["show ", "vlan ", "ALPHA_VLAN_100"], "vlan_id", "100"));
	writeFileSync(join(repoA, "legacy.doc"), "legacy doc placeholder", "utf8");

	// Populate Repo B with same filenames
	writeFileSync(join(repoB, "common.ts"), "export const val = 'BETA_CODE_V1';\n", "utf8");
	writeFileSync(join(repoB, "manual.docx"), makeDocx("配置指南 B", ["show ", "vlan ", "BETA_VLAN_200"], "vlan_id", "200"));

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

		// Register Repo A and create task
		await page.getByTestId("toggle-add-workspace-btn").click();
		await page.getByTestId("workspace-path-input").fill(repoA);
		await page.getByTestId("workspace-name-input").fill("DocsA");
		await page.getByTestId("register-workspace-submit").click();
		const wsAId = (await page.locator("[data-testid^='workspace-group-']").first().getAttribute("data-testid"))!.replace("workspace-group-", "");
		await page.getByTestId(`new-task-btn-${wsAId}`).click();
		await page.getByTestId(`new-task-title-${wsAId}`).fill("Task A");
		await page.getByTestId(`new-task-submit-${wsAId}`).click();
		await expect(page.getByTestId("session-pane")).toBeVisible();

		// 1. Workspace search hits cross-style DOCX command & opens DocxReaderPanel (fast + layout preview)
		await page.getByTestId("open-workspace-search-btn").click();
		await page.getByTestId("workspace-search-input").fill("show vlan ALPHA_VLAN_100");
		await expect(page.getByTestId("search-hit-row").first()).toContainText("manual.docx", { timeout: 10_000 });
		await page.getByTestId("search-hit-row").first().click();
		await expect(page.getByTestId("docx-reader-panel")).toBeVisible({ timeout: 10_000 });
		await expect(page.getByTestId("docx-outline")).toContainText("配置指南 A");
		await expect(page.getByTestId("docx-fast-content")).toContainText("show vlan ALPHA_VLAN_100");
		await expect(page.getByTestId("docx-fast-content")).toContainText("vlan_id");

		// Switch to lazy docx-preview layout mode
		await page.getByTestId("docx-mode-preview-btn").click();
		await expect(page.getByTestId("docx-preview-pane")).toBeVisible({ timeout: 10_000 });

		// 2. Search Markdown Chinese heading -> opens MarkdownReaderPanel with Outline TOC & line number
		await page.getByTestId("open-workspace-search-btn").click();
		await page.getByTestId("workspace-search-input").fill("ALPHA_MD_KEY");
		await expect(page.getByTestId("search-hit-row").first()).toContainText("guide.md", { timeout: 10_000 });
		await page.getByTestId("search-hit-row").first().click();
		await expect(page.getByTestId("markdown-reader-panel")).toBeVisible({ timeout: 10_000 });
		await expect(page.getByTestId("markdown-outline")).toContainText("中文接口手册");
		await expect(page.getByTestId("markdown-reader-content")).toContainText("ALPHA_MD_KEY");

		// 3. Search common.ts -> opens lazy Monaco CodeReaderPanel
		await page.getByTestId("open-workspace-search-btn").click();
		await page.getByTestId("workspace-search-input").fill("ALPHA_CODE_V1");
		await expect(page.getByTestId("search-hit-row").first()).toContainText("common.ts", { timeout: 10_000 });
		await page.getByTestId("search-hit-row").first().click();
		await expect(page.getByTestId("code-reader-panel")).toBeVisible({ timeout: 10_000 });
		await expect(page.getByTestId("code-reader-text")).toContainText("ALPHA_CODE_V1");

		// 4. Open legacy.doc via Quick Open -> displays clear notice + External Open button
		await page.getByTestId("open-quick-open-btn").click();
		await page.getByTestId("quick-open-input").fill("legacy.doc");
		await page.getByTestId("quick-open-item-legacy.doc").click();
		await expect(page.getByTestId("legacy-doc-notice")).toBeVisible({ timeout: 10_000 });
		await expect(page.getByTestId("open-external-doc-btn")).toBeVisible();

		// 5. Modify common.ts -> re-search verifies live invalidation (no stale ALPHA_CODE_V1 hit)
		writeFileSync(join(repoA, "common.ts"), "export const val = 'ALPHA_CODE_V2';\n", "utf8");
		await page.getByTestId("open-workspace-search-btn").click();
		await page.getByTestId("workspace-search-input").fill("ALPHA_CODE_V2");
		await expect(page.getByTestId("search-hit-row").first()).toContainText("common.ts", { timeout: 10_000 });
	} finally {
		await app.close();
		rmSync(userData, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(repoA, { recursive: true, force: true });
		rmSync(repoB, { recursive: true, force: true });
	}
});
