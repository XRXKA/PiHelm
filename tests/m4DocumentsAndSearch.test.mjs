import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import { loadTsModule } from "./helpers.mjs";

const docxLoaded = loadTsModule("src/main/documents/DocxParser.ts");
const fileSvcLoaded = loadTsModule("src/main/documents/WorkspaceFileService.ts");
const searchSvcLoaded = loadTsModule("src/main/documents/WorkspaceSearchService.ts");
const wsStoreLoaded = loadTsModule("src/main/workspaces/WorkspaceStore.ts");
const sessStoreLoaded = loadTsModule("src/main/sessions/SessionStore.ts");

const { parseDocxBuffer, searchParsedDocx, DocxParserCache } = docxLoaded.mod;
const { WorkspaceFileService } = fileSvcLoaded.mod;
const { WorkspaceSearchService } = searchSvcLoaded.mod;
const { WorkspaceStore } = wsStoreLoaded.mod;
const { SessionStore } = sessStoreLoaded.mod;

function buildSampleDocx({ heading, splitCmdParts, paramName, paramValue }) {
	const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:outlineLvl w:val="0"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="标题 2"/>
    <w:outlineLvl w:val="1"/>
  </w:style>
</w:styles>`;

	const runs = splitCmdParts
		.map((part, idx) => `<w:r><w:rPr>${idx === 1 ? "<w:b/>" : "<w:rFonts w:ascii=\"Consolas\"/>"}</w:rPr><w:t xml:space="preserve">${part}</w:t></w:r>`)
		.join("");

	const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>${heading}</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>接口配置命令</w:t></w:r>
    </w:p>
    <w:p>${runs}</w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Parameter</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>${paramName}</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>${paramValue}</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`;

	return zipSync({
		"[Content_Types].xml": strToU8(
			`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
		),
		"word/styles.xml": strToU8(stylesXml),
		"word/document.xml": strToU8(documentXml),
	});
}

describe("M4 unified readers, DOCX parser & PH-07 search isolation", () => {
	it("parses cross-style split DOCX commands, Chinese headings, and table coordinates", () => {
		const buf = buildSampleDocx({
			heading: "SONiC 配置手册",
			splitCmdParts: ["interface ", "Ethernet", "0/1"],
			paramName: "mtu_limit",
			paramValue: "9100",
		});
		const parsed = parseDocxBuffer(buf, {
			workspaceId: "ws-1",
			relativePath: "manual.docx",
			fileVersion: "1:1",
		});
		assert.equal(parsed.error, undefined);
		assert.equal(parsed.outline.length, 2);
		assert.equal(parsed.outline[0].text, "SONiC 配置手册");
		assert.equal(parsed.outline[1].text, "接口配置命令");
		assert.equal(parsed.stats.tableCount, 1);

		const cmdHits = searchParsedDocx(parsed, "interface Ethernet0/1");
		assert.equal(cmdHits.length, 1);
		assert.equal(cmdHits[0].headingText, "接口配置命令");

		const tableHits = searchParsedDocx(parsed, "9100");
		assert.equal(tableHits.length, 1);
		assert.equal(tableHits[0].tableIndex, 0);
		assert.equal(tableHits[0].rowIndex, 1);
		assert.equal(tableHits[0].colIndex, 1);
	});

	it("rejects zip-slip and corrupt DOCX archives cleanly without throwing", () => {
		const evilZip = zipSync({
			"../escape.xml": strToU8("<bad/>"),
			"word/document.xml": strToU8("<w:document><w:body/></w:document>"),
		});
		const evilParsed = parseDocxBuffer(evilZip, {
			workspaceId: "ws-1",
			relativePath: "evil.docx",
			fileVersion: "1:1",
		});
		assert.match(evilParsed.error ?? "", /Unsafe zip entry path/);

		const corruptParsed = parseDocxBuffer(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff]), {
			workspaceId: "ws-1",
			relativePath: "corrupt.docx",
			fileVersion: "1:1",
		});
		assert.ok(corruptParsed.error);
	});

	it("PH-07: isolates search across identical filenames, skips ignored/binary, invalidates on edit, and supports cancellation", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m4-ud-"));
		const repoA = mkdtempSync(join(tmpdir(), "pihelm-m4-repoA-"));
		const repoB = mkdtempSync(join(tmpdir(), "pihelm-m4-repoB-"));

		try {
			// Populate Repo A
			writeFileSync(join(repoA, ".gitignore"), "ignored.log\n", "utf8");
			writeFileSync(join(repoA, "ignored.log"), "ALPHA_UNIQUE_TOKEN should_be_ignored\n", "utf8");
			writeFileSync(join(repoA, "bin.dat"), Buffer.from([0x01, 0x00, 0x02, 0x03]));
			writeFileSync(join(repoA, "shared.ts"), "export const marker = 'ALPHA_UNIQUE_TOKEN';\n", "utf8");
			writeFileSync(join(repoA, "guide.md"), "# 端口指南\n\n启用 ALPHA_UNIQUE_TOKEN 调试\n", "utf8");
			writeFileSync(
				join(repoA, "manual.docx"),
				buildSampleDocx({
					heading: "手册 A",
					splitCmdParts: ["show ", "interface ", "ALPHA_CMD_A"],
					paramName: "mtu_alpha",
					paramValue: "9216",
				}),
			);
			writeFileSync(
				join(repoA, "corrupt.docx"),
				new Uint8Array([0x00, 0x01, 0x02, 0x03]),
			);
			writeFileSync(join(repoA, "legacy.doc"), "old binary doc", "utf8");

			// Populate Repo B with identical filenames and distinct markers
			writeFileSync(join(repoB, "shared.ts"), "export const marker = 'BETA_UNIQUE_TOKEN';\n", "utf8");
			writeFileSync(join(repoB, "guide.md"), "# 端口指南 B\n\n启用 BETA_UNIQUE_TOKEN 调试\n", "utf8");
			writeFileSync(
				join(repoB, "manual.docx"),
				buildSampleDocx({
					heading: "手册 B",
					splitCmdParts: ["show ", "interface ", "BETA_CMD_B"],
					paramName: "mtu_beta",
					paramValue: "9000",
				}),
			);

			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const wsA = await wsStore.registerWorkspace({ path: repoA, name: "RepoA" });
			const wsB = await wsStore.registerWorkspace({ path: repoB, name: "RepoB" });
			const fileSvc = new WorkspaceFileService(wsStore, new DocxParserCache());
			const searchSvc = new WorkspaceSearchService(fileSvc, sessStore);

			// Path traversal MUST be rejected.
			const trav = await fileSvc.readFile(wsA.workspaceId, "../outside.txt");
			assert.match(trav.error ?? "", /escapes workspace root/i);

			// Legacy .doc flagged cleanly.
			const docRes = await fileSvc.readFile(wsA.workspaceId, "legacy.doc");
			assert.equal(docRes.kind, "legacy-doc");
			assert.equal(docRes.isLegacyDoc, true);

			// Search Repo A for ALPHA_UNIQUE_TOKEN -> hits shared.ts & guide.md (NOT ignored.log, NOT Repo B!)
			const alphaRes = await searchSvc.search({
				searchId: "s-alpha",
				workspaceId: wsA.workspaceId,
				query: "ALPHA_UNIQUE_TOKEN",
				scope: "workspace",
			});
			assert.equal(alphaRes.cancelled, false);
			assert.equal(alphaRes.hits.length, 2);
			assert.ok(alphaRes.hits.every((h) => h.workspaceId === wsA.workspaceId));
			assert.ok(alphaRes.hits.some((h) => h.relativePath === "shared.ts" && h.line === 1));
			assert.ok(alphaRes.hits.some((h) => h.relativePath === "guide.md" && h.headingText === "端口指南"));
			assert.equal(alphaRes.stats.skippedIgnored >= 1, true);
			assert.equal(alphaRes.stats.skippedBinary >= 2, true); // bin.dat + legacy.doc
			assert.equal(alphaRes.stats.docxErrors, 1); // corrupt.docx isolated without aborting search

			// Search Repo A for BETA_UNIQUE_TOKEN -> 0 hits!
			const crossRes = await searchSvc.search({
				searchId: "s-cross",
				workspaceId: wsA.workspaceId,
				query: "BETA_UNIQUE_TOKEN",
				scope: "workspace",
			});
			assert.equal(crossRes.hits.length, 0);

			// Search Repo A for cross-style DOCX command!
			const docxCmdRes = await searchSvc.search({
				searchId: "s-docx",
				workspaceId: wsA.workspaceId,
				query: "show interface ALPHA_CMD_A",
				scope: "workspace",
			});
			assert.equal(docxCmdRes.hits.length, 1);
			assert.equal(docxCmdRes.hits[0].kind, "docx");

			// Modify shared.ts -> invalidate -> stale hit disappears, new token appears!
			writeFileSync(join(repoA, "shared.ts"), "export const marker = 'ALPHA_UPDATED_V2';\n", "utf8");
			searchSvc.invalidateWorkspace(wsA.workspaceId);
			const afterOld = await searchSvc.search({
				searchId: "s-old",
				workspaceId: wsA.workspaceId,
				query: "ALPHA_UNIQUE_TOKEN",
				scope: "workspace",
			});
			assert.equal(afterOld.hits.length, 1); // only guide.md remains
			assert.equal(afterOld.hits[0].relativePath, "guide.md");

			const afterNew = await searchSvc.search({
				searchId: "s-new",
				workspaceId: wsA.workspaceId,
				query: "ALPHA_UPDATED_V2",
				scope: "workspace",
			});
			assert.equal(afterNew.hits.length, 1);
			assert.equal(afterNew.hits[0].relativePath, "shared.ts");

			// Search Repo B independently -> hits BETA_CMD_B only
			const betaDocx = await searchSvc.search({
				searchId: "s-beta",
				workspaceId: wsB.workspaceId,
				query: "BETA_CMD_B",
				scope: "workspace",
			});
			assert.equal(betaDocx.hits.length, 1);
			assert.equal(betaDocx.hits[0].workspaceId, wsB.workspaceId);

			// Cancellation test on many files.
			for (let i = 0; i < 60; i += 1) {
				writeFileSync(join(repoB, `file-${i}.txt`), `line ${i} CANCEL_PROBE\n`, "utf8");
			}
			searchSvc.invalidateWorkspace(wsB.workspaceId);
			const inflight = searchSvc.search({
				searchId: "s-cancel",
				workspaceId: wsB.workspaceId,
				query: "CANCEL_PROBE",
				scope: "workspace",
			});
			searchSvc.cancel("s-cancel");
			const cancelRes = await inflight;
			assert.equal(cancelRes.cancelled, true);
			assert.equal(cancelRes.hits.length, 0);
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repoA, { recursive: true, force: true });
			rmSync(repoB, { recursive: true, force: true });
		}
	});
});
