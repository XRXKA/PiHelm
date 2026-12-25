import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { _electron as electron } from "@playwright/test";
import { strToU8, zipSync } from "fflate";

const MAIN_ENTRY = resolve(process.cwd(), "out/main/index.js");
const MOCK_PI = resolve(process.cwd(), "e2e/mock-pi.cjs");

function percentile(values, p) {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return Math.round(sorted[idx] * 10) / 10;
}

function summarize(values) {
	if (values.length === 0) return { count: 0, p50: 0, p95: 0, max: 0 };
	return {
		count: values.length,
		p50: percentile(values, 50),
		p95: percentile(values, 95),
		max: Math.round(Math.max(...values) * 10) / 10,
	};
}

function makeTempRepo(tempRoots, prefix) {
	const dir = mkdtempSync(join(tmpdir(), `pihelm-m51-${prefix}-`));
	tempRoots.push(dir);
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "bench@pihelm.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm Bench"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "README.md"), `# ${prefix}\n`, "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

function seedSessionJsonl(sessionFile, sessionId, cwd, turns = 40, paragraphsPerTurn = 24) {
	mkdirSync(join(sessionFile, ".."), { recursive: true });
	const lines = [
		JSON.stringify({
			type: "session",
			id: sessionId,
			cwd,
			timestamp: new Date().toISOString(),
		}),
	];
	const paraBlock =
		paragraphsPerTurn > 1
			? (t) =>
					Array.from(
						{ length: paragraphsPerTurn },
						(_, p) => `Turn ${t} paragraph ${p + 1}: checking route entry and VLAN binding for ${sessionId}.`,
					).join("\n\n")
			: (t) => `Turn ${t} assistant response: verified Ethernet${t % 64} MTU 9100 and VLAN status for ${sessionId}.`;
	for (let t = 1; t <= turns; t += 1) {
		lines.push(
			JSON.stringify({
				type: "message",
				id: `u-${t}`,
				timestamp: new Date().toISOString(),
				message: {
					id: `u-${t}`,
					role: "user",
					content: [{ type: "text", text: `Task ${sessionId} turn ${t}: analyze interface Ethernet${t}` }],
				},
			}),
		);
		lines.push(
			JSON.stringify({
				type: "message",
				id: `a-${t}`,
				timestamp: new Date().toISOString(),
				message: {
					id: `a-${t}`,
					role: "assistant",
					content: [{ type: "text", text: paraBlock(t) }],
				},
			}),
		);
	}
	writeFileSync(sessionFile, `${lines.join("\n")}\n`, "utf8");
}

function seedTasksJsonlIntoUserData(userDataDir, turns = 40, paragraphsPerTurn = 24) {
	const sessionsJsonPath = join(userDataDir, "sessions.json");
	const data = JSON.parse(readFileSync(sessionsJsonPath, "utf8"));
	const seededDir = join(userDataDir, "seeded-sessions");
	mkdirSync(seededDir, { recursive: true });
	for (const sess of data.sessions) {
		const sessionFile = join(seededDir, `${sess.id}.jsonl`);
		seedSessionJsonl(sessionFile, sess.id, sess.cwd, turns, paragraphsPerTurn);
		sess.sessionFile = sessionFile;
	}
	writeFileSync(sessionsJsonPath, JSON.stringify(data, null, 2), "utf8");
	return data.sessions;
}

function makeLargeCodeFile(targetBytes = 210 * 1024) {
	const lines = ["// PiHelm M5.1 benchmark TypeScript fixture\n"];
	let size = lines[0].length;
	let i = 0;
	while (size < targetBytes) {
		const block =
			`export function handler_${i}(port: string, mtu: number): { ok: boolean; desc: string } {\n` +
			`  const label = \`Ethernet\${port}-\${mtu}-${i}\`;\n` +
			`  if (mtu < 64 || mtu > 9216) return { ok: false, desc: "invalid:" + label };\n` +
			`  return { ok: true, desc: label + "${i === 1200 ? " NEEDLE_CODE_M5" : ""}" };\n` +
			`}\n\n`;
		lines.push(block);
		size += block.length;
		i += 1;
	}
	lines.push("export const BENCH_NEEDLE_CODE = 'NEEDLE_CODE_M5';\n");
	return lines.join("");
}

function makeLargeMarkdownFile(targetBytes = 520 * 1024) {
	const parts = ["# PiHelm M5.1 Large Markdown Guide\n\n"];
	let size = parts[0].length;
	let sec = 1;
	while (size < targetBytes) {
		const chunk =
			`## Section ${sec} 接口配置与验证\n\n` +
			`This section documents interface configuration steps, VLAN isolation, and verification evidence for block ${sec}.\n\n` +
			"```bash\nshow interface status\nshow vlan brief\n```\n\n" +
			`- Item ${sec}.1: Verify Ethernet${sec % 64} link state and MTU 9100\n` +
			`- Item ${sec}.2: Confirm ACL policy applied safely\n\n`;
		parts.push(chunk);
		size += chunk.length;
		sec += 1;
	}
	parts.push("\nSearch marker: NEEDLE_MD_M5\n");
	return parts.join("");
}

function makeLargeDocx(targetBytes = 5.1 * 1024 * 1024) {
	const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:outlineLvl w:val="0"/></w:style>
</w:styles>`;
	const fillerSentence =
		"Verify interface MTU 9100, VLAN trunk membership, BGP peer state, ACL hit counters, and SONiC Redis config-db synchronization across redundant leaf-spine links before promoting the change window. ";
	const longBody = fillerSentence.repeat(5);
	const xmlParts = [
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`,
		`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>SONiC 大型文档性能基准</w:t></w:r></w:p>`,
	];
	let size = xmlParts.join("").length;
	let i = 1;
	while (size < targetBytes) {
		const p =
			i % 100 === 0
				? `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>章节 ${i} 配置说明</w:t></w:r></w:p>`
				: `<w:p><w:r><w:t xml:space="preserve">Paragraph ${i}: Ethernet${i % 64} VLAN ${(i % 4000) + 1}. ${longBody}</w:t></w:r></w:p>`;
		xmlParts.push(p);
		size += p.length;
		i += 1;
	}
	xmlParts.push(
		`<w:p><w:r><w:t>show </w:t></w:r><w:r><w:t>vlan </w:t></w:r><w:r><w:t>NEEDLE_DOCX_M5</w:t></w:r></w:p>`,
		`<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Param</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>bench_key</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>NEEDLE_DOCX_M5</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`,
		`</w:body></w:document>`,
	);
	return zipSync(
		{
			"[Content_Types].xml": strToU8(
				`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
			),
			"word/styles.xml": strToU8(stylesXml),
			"word/document.xml": strToU8(xmlParts.join("")),
		},
		{ level: 0 },
	);
}

async function launchApp(userData, fakeHome, extraArgs = [], extraEnv = {}) {
	return electron.launch({
		args: [...extraArgs, MAIN_ENTRY],
		env: {
			...process.env,
			PIHELM_E2E: "1",
			PIHELM_USER_DATA_DIR: userData,
			PIHELM_E2E_HOME_DIR: fakeHome,
			MOCK_PI_STREAM_INTERVAL_MS: "35",
			MOCK_PI_STREAM_CHUNKS: "2500",
			...extraEnv,
		},
	});
}

async function configureMockPi(page) {
	await page.getByTestId("open-settings-btn").click();
	await page.getByTestId("settings-pi-path-input").fill(MOCK_PI);
	await page.getByTestId("settings-save-btn").click();
}

async function registerWorkspaceAndTask(page, repoPath, wsName, taskTitle) {
	await page.getByTestId("toggle-add-workspace-btn").click();
	await page.getByTestId("workspace-path-input").fill(repoPath);
	await page.getByTestId("workspace-name-input").fill(wsName);
	await page.getByTestId("register-workspace-submit").click();
	await page.locator("[data-testid^='workspace-group-']").filter({ hasText: wsName }).first().waitFor({ timeout: 10_000 });
	const wsTestId = await page
		.locator("[data-testid^='workspace-group-']")
		.filter({ hasText: wsName })
		.first()
		.getAttribute("data-testid");
	const wsId = wsTestId.replace("workspace-group-", "");
	await page.getByTestId(`new-task-btn-${wsId}`).click();
	await page.getByTestId(`new-task-title-${wsId}`).fill(taskTitle);
	await page.getByTestId(`new-task-submit-${wsId}`).click();
	await page.waitForFunction(
		(title) => document.querySelector("[data-testid='session-pane'] h1")?.textContent?.trim() === title,
		taskTitle,
		{ timeout: 10_000 },
	);
	const sid = await page.getByTestId("session-pane").getAttribute("data-session-id");
	return { wsId, sessionId: sid };
}

async function addTaskInWorkspace(page, wsId, taskTitle, readOnly = false) {
	await page.getByTestId(`new-task-btn-${wsId}`).click();
	await page.getByTestId(`new-task-title-${wsId}`).fill(taskTitle);
	if (readOnly) {
		await page.locator("aside input[type='checkbox']").first().check();
	}
	await page.getByTestId(`new-task-submit-${wsId}`).click();
	await page.waitForFunction(
		(title) => document.querySelector("[data-testid='session-pane'] h1")?.textContent?.trim() === title,
		taskTitle,
		{ timeout: 10_000 },
	);
	return page.getByTestId("session-pane").getAttribute("data-session-id");
}

async function measureSwitch(page, targetSessionId, expectedText) {
	return page.evaluate(
		({ sid, text }) =>
			new Promise((resolve, reject) => {
				const btn = document.querySelector(`[data-testid="task-item-${sid}"]`);
				if (!btn) {
					reject(new Error(`Missing sidebar button for session ${sid}`));
					return;
				}
				const isReady = () => {
					const pane = document.querySelector(`[data-testid="session-pane"][data-session-id="${sid}"]`);
					if (!pane) return false;
					const firstMsg = pane.querySelector("[data-testid='message-user'], [data-testid='message-assistant']");
					return Boolean(firstMsg && (!text || pane.textContent?.includes(text)));
				};

				let done = false;
				const t0 = performance.now();
				const finish = () => {
					if (done) return;
					done = true;
					observer.disconnect();
					clearTimeout(timer);
					const t1 = Math.round((performance.now() - t0) * 100) / 100;
					const tl = document.querySelector("[data-testid='message-timeline']");
					const renderedMessages = Number(tl?.getAttribute("data-rendered-messages") ?? 0);
					const totalMessages = Number(tl?.getAttribute("data-total-messages") ?? 0);
					requestAnimationFrame(() => {
						const t2 = Math.round((performance.now() - t0) * 100) / 100;
						resolve({ t1, t2, renderedMessages, totalMessages });
					});
				};
				const check = () => {
					if (isReady()) {
						requestAnimationFrame(finish);
					}
				};
				const observer = new MutationObserver(check);
				observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
				const timer = setTimeout(() => {
					if (done) return;
					done = true;
					observer.disconnect();
					reject(new Error(`Timed out waiting for session ${sid}`));
				}, 10_000);

				btn.click();
				check();
			}),
		{ sid: targetSessionId, text: expectedText },
	);
}

async function scrollTimelineToFraction(page, fraction) {
	await page.evaluate((f) => {
		const el = document.querySelector("[data-testid='message-timeline']");
		if (!el) return;
		const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
		el.scrollTop = Math.round(maxScroll * f);
		el.dispatchEvent(new Event("scroll", { bubbles: true }));
	}, fraction);
	await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function startAllSixStreaming(page, items) {
	for (const item of items) {
		await page.getByTestId(`task-item-${item.sessionId}`).click();
		await page.waitForFunction(
			(sid) => document.querySelector(`[data-testid="session-pane"][data-session-id="${sid}"]`) !== null,
			item.sessionId,
			{ timeout: 10_000 },
		);
		const composer = page.getByTestId("composer-input");
		await composer.fill(`BENCH_STREAM ${item.sessionId}`);
		await page.getByTestId("send-prompt-btn").click();
		await page.getByTestId("abort-runtime-btn").waitFor({ timeout: 10_000 });
	}
}

async function stopAllRuntimes(page) {
	await page.evaluate(async () => {
		const rts = await window.pihelm.listRuntimes();
		for (const rt of rts.data ?? []) {
			await window.pihelm.stopSession({
				sessionId: rt.sessionId,
				agentId: rt.agentId,
				runtimeGeneration: rt.runtimeGeneration,
			});
		}
	});
	await page.waitForTimeout(250);
}

async function runSixAgentLongScenario(tempRoots, { label, turns, paragraphsPerTurn, scrollFraction, switchCount = 60, rapidCheck = false }) {
	const ud = mkdtempSync(join(tmpdir(), `pihelm-m51-${label}-ud-`));
	const hm = mkdtempSync(join(tmpdir(), `pihelm-m51-${label}-hm-`));
	tempRoots.push(ud, hm);
	const repos = Array.from({ length: 6 }, (_, i) => makeTempRepo(tempRoots, `${label}-r${i + 1}`));

	let app = await launchApp(ud, hm);
	let page = await app.firstWindow();
	await page.getByText("PiHelm", { exact: true }).waitFor({ timeout: 15_000 });
	await configureMockPi(page);
	const items = [];
	for (let i = 0; i < 6; i += 1) {
		items.push(await registerWorkspaceAndTask(page, repos[i], `W${i + 1}`, `A${i + 1}`));
	}
	await app.close();

	seedTasksJsonlIntoUserData(ud, turns, paragraphsPerTurn);

	app = await launchApp(ud, hm);
	page = await app.firstWindow();
	await page.getByText("PiHelm", { exact: true }).waitFor({ timeout: 15_000 });

	await startAllSixStreaming(page, items);

	// Set desired scroll fraction on all 6 sessions (e.g. 0.95 bottom or 0.5 middle).
	for (const item of items) {
		await measureSwitch(page, item.sessionId, null);
		await scrollTimelineToFraction(page, scrollFraction);
	}

	const t1List = [];
	const t2List = [];
	let failures = 0;
	let maxRenderedMessages = 0;
	let sampleTotalMessages = 0;

	for (let i = 0; i < switchCount; i += 1) {
		const target = items[(i + 1) % 6];
		try {
			const res = await measureSwitch(page, target.sessionId, null);
			t1List.push(res.t1);
			t2List.push(res.t2);
			if (res.renderedMessages > maxRenderedMessages) maxRenderedMessages = res.renderedMessages;
			if (res.totalMessages > sampleTotalMessages) sampleTotalMessages = res.totalMessages;
		} catch {
			failures += 1;
		}
	}

	let rapidFailures = 0;
	if (rapidCheck) {
		for (let i = 0; i < 300; i += 1) {
			const target = items[i % 6];
			try {
				await measureSwitch(page, target.sessionId, null);
			} catch {
				rapidFailures += 1;
			}
		}
	}

	let inputFeedback = null;
	let scrollIsolation = null;
	if (label === "40t") {
		// Scroll isolation verification on 40t
		await measureSwitch(page, items[0].sessionId, null);
		await page.evaluate(() => {
			const el = document.querySelector("[data-testid='message-timeline']");
			if (el) {
				el.scrollTop = 740;
				el.dispatchEvent(new Event("scroll", { bubbles: true }));
			}
		});
		await page.waitForTimeout(60);
		await measureSwitch(page, items[1].sessionId, null);
		await page.evaluate(() => {
			const el = document.querySelector("[data-testid='message-timeline']");
			if (el) {
				el.scrollTop = 0;
				el.dispatchEvent(new Event("scroll", { bubbles: true }));
			}
		});
		await page.waitForTimeout(60);
		const s1Scroll = await page.evaluate(() => document.querySelector("[data-testid='message-timeline']")?.scrollTop ?? -1);
		await measureSwitch(page, items[0].sessionId, null);
		await page.waitForTimeout(60);
		const s0ScrollBack = await page.evaluate(() => document.querySelector("[data-testid='message-timeline']")?.scrollTop ?? -1);
		scrollIsolation = { session1Initial: s1Scroll, session0Restored: s0ScrollBack, passed: s1Scroll === 0 && s0ScrollBack > 200 };

		// Composer input feedback: measure in-page input event -> reflected DOM value -> next paint frame (30 samples)
		const samples = [];
		const composer = page.getByTestId("composer-input");
		await composer.click();
		for (let i = 0; i < 30; i += 1) {
			const ms = await page.evaluate(
				(ch) =>
					new Promise((resolve) => {
						const el = document.querySelector("[data-testid='composer-input']");
						const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
						const nextVal = el.value + ch;
						const t0 = performance.now();
						setter.call(el, nextVal);
						el.dispatchEvent(new Event("input", { bubbles: true }));
						requestAnimationFrame(() => resolve(Math.round((performance.now() - t0) * 100) / 100));
					}),
				String.fromCharCode(97 + (i % 26)),
			);
			samples.push(ms);
		}
		await composer.fill("");
		inputFeedback = summarize(samples);
	}

	await stopAllRuntimes(page);
	await app.close();

	return {
		turns,
		scrollFraction,
		t1Ms: summarize(t1List),
		t2Ms: summarize(t2List),
		failures,
		maxRenderedMessages,
		sampleTotalMessages,
		...(rapidCheck ? { rapid300Failures: rapidFailures } : {}),
		...(inputFeedback ? { inputFeedbackMs: inputFeedback } : {}),
		...(scrollIsolation ? { scrollIsolation } : {}),
	};
}

async function runBenchmarks() {
	const tempRoots = [];
	const gates = [];
	const gate = (name, target, measured, passed) => {
		gates.push({ name, target, measured, status: passed ? "PASS" : "FAIL" });
	};

	const results = {
		timestamp: new Date().toISOString(),
		environment: {
			platform: process.platform,
			arch: process.arch,
			nodeVersion: process.version,
			cpuModel: os.cpus()[0]?.model ?? "unknown",
			cpuCount: os.cpus().length,
			totalMemGiB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
		},
	};

	try {
		// === Phase A: Cold Start (3 runs) ===
		const coldStarts = [];
		for (let i = 0; i < 3; i += 1) {
			const ud = mkdtempSync(join(tmpdir(), `pihelm-m51-cold-ud-${i}-`));
			const hm = mkdtempSync(join(tmpdir(), `pihelm-m51-cold-hm-${i}-`));
			tempRoots.push(ud, hm);
			const t0 = performance.now();
			const app = await launchApp(ud, hm);
			const page = await app.firstWindow();
			await page.getByText("PiHelm", { exact: true }).waitFor({ timeout: 15_000 });
			coldStarts.push(Math.round((performance.now() - t0) * 10) / 10);
			await app.close();
		}
		results.coldStart = { samplesMs: coldStarts, ...summarize(coldStarts) };
		gate("cold_start_p95", "<= 3000 ms", `${results.coldStart.p95} ms`, results.coldStart.p95 <= 3000);

		// === Phase B: Long-Session Virtualization (6 concurrent 35ms streaming agents) ===
		const s40 = await runSixAgentLongScenario(tempRoots, { label: "40t", turns: 40, paragraphsPerTurn: 24, scrollFraction: 0 });
		const s200Bottom = await runSixAgentLongScenario(tempRoots, { label: "200t-bot", turns: 200, paragraphsPerTurn: 1, scrollFraction: 0.96 });
		const s200Heavy = await runSixAgentLongScenario(tempRoots, { label: "200t-24p", turns: 200, paragraphsPerTurn: 24, scrollFraction: 0.96 });
		const s500Mid = await runSixAgentLongScenario(tempRoots, { label: "500t-mid", turns: 500, paragraphsPerTurn: 1, scrollFraction: 0.5 });
		const s1000 = await runSixAgentLongScenario(tempRoots, { label: "1000t", turns: 1000, paragraphsPerTurn: 1, scrollFraction: 0.98, rapidCheck: true });

		results.longSessions = { s40, s200Bottom, s200Heavy, s500Mid, s1000 };
		gate("six_stream_40t_t1_p95", "<= 100 ms", `${s40.t1Ms.p95} ms`, s40.t1Ms.p95 <= 100);
		gate("six_stream_40t_t2_p95", "<= 140 ms", `${s40.t2Ms.p95} ms`, s40.t2Ms.p95 <= 140);
		gate("six_stream_40t_zero_failures", "0 failures", `${s40.failures}`, s40.failures === 0);
		gate("input_feedback_p95", "<= 30 ms", `${s40.inputFeedbackMs.p95} ms`, s40.inputFeedbackMs.p95 <= 30);
		gate("scroll_isolation_40t", "preserved", `${s40.scrollIsolation.session0Restored}`, s40.scrollIsolation.passed);
		gate("six_stream_200t_bottom_t1_p95", "<= 60 ms", `${s200Bottom.t1Ms.p95} ms`, s200Bottom.t1Ms.p95 <= 60);
		gate("six_stream_200t_bottom_zero_failures", "0 failures", `${s200Bottom.failures}`, s200Bottom.failures === 0);
		gate("six_stream_200t_24p_bottom_t1_p95", "<= 60 ms", `${s200Heavy.t1Ms.p95} ms`, s200Heavy.t1Ms.p95 <= 60);
		gate("six_stream_200t_24p_bottom_zero_failures", "0 failures", `${s200Heavy.failures}`, s200Heavy.failures === 0);
		gate("six_stream_500t_mid_t1_p95", "<= 100 ms", `${s500Mid.t1Ms.p95} ms`, s500Mid.t1Ms.p95 <= 100);
		gate("six_stream_500t_mid_zero_failures", "0 failures", `${s500Mid.failures}`, s500Mid.failures === 0);
		gate("six_stream_1000t_bottom_t1_p95", "<= 100 ms", `${s1000.t1Ms.p95} ms`, s1000.t1Ms.p95 <= 100);
		gate("six_stream_1000t_bottom_zero_failures", "0 failures", `${s1000.failures}`, s1000.failures === 0);
		gate("virtual_dom_bound_1000t", "<= 45 rendered / >= 2000 total", `${s1000.maxRenderedMessages} / ${s1000.sampleTotalMessages}`, s1000.maxRenderedMessages > 0 && s1000.maxRenderedMessages <= 45 && s1000.sampleTotalMessages >= 2000);
		gate("rapid_300_switches_zero_failures", "0 failures", `${s1000.rapid300Failures}`, s1000.rapid300Failures === 0);

		// === Phase C: 12 Open Sessions + Real Freshly Created New-Session Hot-6 Eviction (P1-19) ===
		const ud12 = mkdtempSync(join(tmpdir(), "pihelm-m51-12-ud-"));
		const hm12 = mkdtempSync(join(tmpdir(), "pihelm-m51-12-hm-"));
		tempRoots.push(ud12, hm12);
		const repo12A = makeTempRepo(tempRoots, "12A");
		const repo12B = makeTempRepo(tempRoots, "12B");

		let app = await launchApp(ud12, hm12);
		let page = await app.firstWindow();
		await page.getByText("PiHelm", { exact: true }).waitFor({ timeout: 15_000 });
		await configureMockPi(page);

		// Part C1: 12 brand-new sessions created live, prompt sent, reply finished, NO reload!
		const freshA = await registerWorkspaceAndTask(page, repo12A, "FreshA", "Fresh 1");
		const freshB = await registerWorkspaceAndTask(page, repo12B, "FreshB", "Fresh 2");
		const freshIds = [freshA.sessionId, freshB.sessionId];
		for (let i = 3; i <= 12; i += 1) {
			freshIds.push(await addTaskInWorkspace(page, i % 2 === 1 ? freshA.wsId : freshB.wsId, `Fresh ${i}`, true));
		}
		for (let i = 0; i < freshIds.length; i += 1) {
			const sid = freshIds[i];
			await page.getByTestId(`task-item-${sid}`).click();
			await page.waitForFunction(
				(s) => document.querySelector(`[data-testid="session-pane"][data-session-id="${s}"]`) !== null,
				sid,
				{ timeout: 10_000 },
			);
			await page.getByTestId("composer-input").fill(`HELLO_FRESH_${i + 1}`);
			await page.getByTestId("send-prompt-btn").click();
			await page.waitForFunction(
				(marker) => document.querySelector("[data-testid='message-timeline']")?.textContent?.includes(marker),
				`Mock reply: HELLO_FRESH_${i + 1}`,
				{ timeout: 10_000 },
			);
		}
		await stopAllRuntimes(page);
		await page.waitForTimeout(250);
		const freshMetrics = await page.evaluate(() => window.__pihelmPerf?.getMetrics());
		await app.close();

		// Part C2: 12 seeded sessions (alternating last 2 + rotating all 12)
		seedTasksJsonlIntoUserData(ud12, 40, 24);
		app = await launchApp(ud12, hm12);
		page = await app.firstWindow();
		await page.getByText("PiHelm", { exact: true }).waitFor({ timeout: 15_000 });
		for (const sid of freshIds) {
			await measureSwitch(page, sid, null);
		}
		const beforeAlt = await page.evaluate(() => window.__pihelmPerf?.getMetrics());
		const last2T1 = [];
		for (let i = 0; i < 20; i += 1) {
			const res = await measureSwitch(page, freshIds[i % 2 === 0 ? 10 : 11], null);
			last2T1.push(res.t1);
		}
		const afterAlt = await page.evaluate(() => window.__pihelmPerf?.getMetrics());
		const rotT1 = [];
		for (let r = 0; r < 2; r += 1) {
			for (const sid of freshIds) {
				const res = await measureSwitch(page, sid, null);
				rotT1.push(res.t1);
			}
		}
		const afterRot = await page.evaluate(() => window.__pihelmPerf?.getMetrics());
		await app.close();

		results.twelveOpenSessions = {
			freshNoReload: freshMetrics?.atomCache ?? null,
			alternatingLast2T1Ms: summarize(last2T1),
			alternatingDataCacheHitsDelta: (afterAlt?.dataCacheHits ?? 0) - (beforeAlt?.dataCacheHits ?? 0),
			alternatingPaneReusesDelta: (afterAlt?.paneReuses ?? 0) - (beforeAlt?.paneReuses ?? 0),
			rotatingAll12T1Ms: summarize(rotT1),
			rotatingEvictedRestoresDelta: (afterRot?.evictedRestores ?? 0) - (afterAlt?.evictedRestores ?? 0),
			atomCacheAfterRotate: afterRot?.atomCache ?? null,
		};
		gate("fresh_12_sessions_hot6_no_reload", "hot <= 6 && evicted >= 6", `hot=${freshMetrics?.atomCache?.hotSessions} evicted=${freshMetrics?.atomCache?.evictedSessions}`, (freshMetrics?.atomCache?.hotSessions ?? 99) <= 6 && (freshMetrics?.atomCache?.evictedSessions ?? 0) >= 6);
		gate("twelve_alternating_last2_t1_p95", "<= 80 ms", `${results.twelveOpenSessions.alternatingLast2T1Ms.p95} ms`, results.twelveOpenSessions.alternatingLast2T1Ms.p95 <= 80);
		gate("twelve_rotating_all12_t1_p95", "<= 150 ms", `${results.twelveOpenSessions.rotatingAll12T1Ms.p95} ms`, results.twelveOpenSessions.rotatingAll12T1Ms.p95 <= 150);
		gate("true_pane_reuse_verified", "> 0", `${results.twelveOpenSessions.alternatingPaneReusesDelta}`, results.twelveOpenSessions.alternatingPaneReusesDelta === 20);

		// === Phase D: Large-Dir Incremental Search (1,000 + 5,000 files) & Multi-Sample Readers ===
		const udDocs = mkdtempSync(join(tmpdir(), "pihelm-m51-docs-ud-"));
		const hmDocs = mkdtempSync(join(tmpdir(), "pihelm-m51-docs-hm-"));
		tempRoots.push(udDocs, hmDocs);
		const docsRepo = makeTempRepo(tempRoots, "docs1000");
		const bigRepo5k = makeTempRepo(tempRoots, "docs5000");

		for (let i = 0; i < 1000; i += 1) {
			const content =
				i === 555
					? "export const NEEDLE_IDX_1K = 'NEEDLE_IDX_1K';\n"
					: `export const mod_${i} = ${i}; // benchmark source module\n`;
			writeFileSync(join(docsRepo, `mod_${String(i).padStart(4, "0")}.ts`), content, "utf8");
		}
		writeFileSync(join(docsRepo, "large-code.ts"), makeLargeCodeFile(210 * 1024), "utf8");
		writeFileSync(join(docsRepo, "large-guide.md"), makeLargeMarkdownFile(520 * 1024), "utf8");
		writeFileSync(join(docsRepo, "large-manual.docx"), makeLargeDocx(5.1 * 1024 * 1024));

		for (let i = 0; i < 5000; i += 1) {
			const content = i === 3333 ? "export const NEEDLE_5K = 'NEEDLE_5K';\n" : `export const x_${i} = ${i};\n`;
			writeFileSync(join(bigRepo5k, `f_${String(i).padStart(4, "0")}.ts`), content, "utf8");
		}

		app = await launchApp(udDocs, hmDocs);
		page = await app.firstWindow();
		await page.getByText("PiHelm", { exact: true }).waitFor({ timeout: 15_000 });
		const { wsId: docsWsId } = await registerWorkspaceAndTask(page, docsRepo, "Docs1K", "Docs Task");
		const { wsId: ws5kId } = await registerWorkspaceAndTask(page, bigRepo5k, "Docs5K", "Docs5K Task");

		const runSearchProbe = async (wsId, query, id, scope = "workspace") =>
			page.evaluate(
				async ({ w, q, sid, sc }) => {
					const t0 = performance.now();
					const res = await window.pihelm.searchRun({ searchId: sid, workspaceId: w, query: q, scope: sc });
					return {
						ms: Math.round((performance.now() - t0) * 10) / 10,
						hitCount: res.data?.hits?.length ?? 0,
						firstPath: res.data?.hits?.[0]?.relativePath ?? null,
						truncated: Boolean(res.data?.stats?.truncated),
					};
				},
				{ w: wsId, q: query, sid: id, sc: scope },
			);

		const s1kCold = await runSearchProbe(docsWsId, "NEEDLE_IDX_1K", "s1k-cold");
		const s1kWarmSamples = [];
		for (let i = 0; i < 5; i += 1) {
			s1kWarmSamples.push((await runSearchProbe(docsWsId, "NEEDLE_IDX_1K", `s1k-w${i}`)).ms);
		}
		renameSync(join(docsRepo, "mod_0555.ts"), join(docsRepo, "mod_0555_renamed.ts"));
		const s1kAfterRename = await runSearchProbe(docsWsId, "NEEDLE_IDX_1K", "s1k-rename");

		const s5kCold = await runSearchProbe(ws5kId, "NEEDLE_5K", "s5k-cold");
		const s5kWarm = await runSearchProbe(ws5kId, "NEEDLE_5K", "s5k-warm");

		// M5.2 (P1-27): Also measure scope="all" with 12 x 1,000-turn JSONL sessions attached to Docs1K.
		await page.evaluate(async () => {
			await window.pihelm.listSessions();
		});
		const seededSessionsFile = join(udDocs, "sessions.json");
		const sessJson = JSON.parse(readFileSync(seededSessionsFile, "utf8"));
		const docsTask0 = sessJson.tasks.find((t) => t.workspaceId === docsWsId);
		const sessJsonDir = join(udDocs, "p127-sessions");
		mkdirSync(sessJsonDir, { recursive: true });
		if (docsTask0) {
			for (let s = 0; s < 12; s += 1) {
				const sid = s === 0 ? docsTask0.sessionId : `p127-s-${s}`;
				const sf = join(sessJsonDir, `${sid}.jsonl`);
				seedSessionJsonl(sf, sid, docsRepo, 1000, 1);
				if (s === 0) {
					const target = sessJson.sessions.find((x) => x.id === sid);
					if (target) target.sessionFile = sf;
				} else {
					sessJson.sessions.push({
						id: sid,
						taskId: `p127-t-${s}`,
						workspaceId: docsWsId,
						title: `P127 Hist ${s}`,
						cwd: docsRepo,
						sessionFile: sf,
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
					});
				}
			}
			writeFileSync(seededSessionsFile, JSON.stringify(sessJson, null, 2), "utf8");
		}
		await app.close();
		app = await launchApp(udDocs, hmDocs);
		page = await app.firstWindow();
		await page.getByText("PiHelm", { exact: true }).waitFor({ timeout: 15_000 });
		const sAllCold = await runSearchProbe(docsWsId, "NEEDLE_IDX_1K", "sall-cold", "all");
		const sAllWarm = await runSearchProbe(docsWsId, "NEEDLE_IDX_1K", "sall-warm", "all");

		// Multi-sample readers (cold + 5 warm opens) measuring REAL visible content
		const measureCodeOpen = async () => {
			await page.getByTestId("open-quick-open-btn").click();
			await page.getByTestId("quick-open-input").fill("large-code.ts");
			const item = page.getByTestId("quick-open-item-large-code.ts");
			await item.waitFor({ timeout: 10_000 });
			return page.evaluate(
				() =>
					new Promise((resolve, reject) => {
						const row = document.querySelector("[data-testid='quick-open-item-large-code.ts']");
						if (!row) return reject(new Error("Missing quick open item"));
						const t0 = performance.now();
						let visibleMs = null;
						let monacoMs = null;
						const check = () => {
							const fast = document.querySelector("[data-testid='code-fast-preview']");
							const monacoLines = document.querySelectorAll(".monaco-editor .view-line").length;
							if (visibleMs === null && ((fast && fast.textContent?.length > 100) || monacoLines > 0)) {
								visibleMs = Math.round((performance.now() - t0) * 10) / 10;
							}
							if (monacoMs === null && monacoLines > 0) {
								monacoMs = Math.round((performance.now() - t0) * 10) / 10;
							}
							if (visibleMs !== null && monacoMs !== null) {
								observer.disconnect();
								clearTimeout(timer);
								resolve({ visibleMs, monacoMs });
							}
						};
						const observer = new MutationObserver(check);
						observer.observe(document.body, { childList: true, subtree: true });
						const timer = setTimeout(() => {
							observer.disconnect();
							reject(new Error(`Code reader timed out (visible=${visibleMs}, monaco=${monacoMs})`));
						}, 15_000);
						row.click();
						check();
					}),
			);
		};

		const measureSimpleOpen = async (filename, contentTestId) => {
			await page.getByTestId("open-quick-open-btn").click();
			await page.getByTestId("quick-open-input").fill(filename);
			const item = page.getByTestId(`quick-open-item-${filename}`);
			await item.waitFor({ timeout: 10_000 });
			return page.evaluate(
				({ fn, tid }) =>
					new Promise((resolve, reject) => {
						const row = document.querySelector(`[data-testid="quick-open-item-${fn}"]`);
						if (!row) return reject(new Error(`Missing item ${fn}`));
						const t0 = performance.now();
						const check = () => {
							const el = document.querySelector(`[data-testid="${tid}"]`);
							if (el && (el.textContent?.length ?? 0) > 100) {
								requestAnimationFrame(() => {
									observer.disconnect();
									clearTimeout(timer);
									resolve(Math.round((performance.now() - t0) * 10) / 10);
								});
							}
						};
						const observer = new MutationObserver(check);
						observer.observe(document.body, { childList: true, subtree: true });
						const timer = setTimeout(() => {
							observer.disconnect();
							reject(new Error(`Reader ${fn} timed out`));
						}, 15_000);
						row.click();
						check();
					}),
				{ fn: filename, tid: contentTestId },
			);
		};

		// Select Docs1K task before opening readers
		await page.getByTestId("task-item-" + (await page.evaluate(async () => (await window.pihelm.listSessions()).data.tasks[0].sessionId))).click();
		await page.waitForTimeout(80);

		const codeCold = await measureCodeOpen();
		const codeWarmList = [];
		const codeMonacoWarmList = [];
		for (let i = 0; i < 5; i += 1) {
			await page.getByTestId("doc-back-to-session-btn").click();
			const w = await measureCodeOpen();
			codeWarmList.push(w.visibleMs);
			codeMonacoWarmList.push(w.monacoMs);
		}
		await page.getByTestId("doc-back-to-session-btn").click();

		const mdCold = await measureSimpleOpen("large-guide.md", "markdown-reader-content");
		const mdWarmList = [];
		for (let i = 0; i < 5; i += 1) {
			await page.getByTestId("doc-back-to-session-btn").click();
			mdWarmList.push(await measureSimpleOpen("large-guide.md", "markdown-reader-content"));
		}
		await page.getByTestId("doc-back-to-session-btn").click();

		const docxCold = await measureSimpleOpen("large-manual.docx", "docx-fast-content");
		const docxWarmList = [];
		for (let i = 0; i < 5; i += 1) {
			await page.getByTestId("doc-back-to-session-btn").click();
			docxWarmList.push(await measureSimpleOpen("large-manual.docx", "docx-fast-content"));
		}

		await app.close();

		results.searchAndReaders = {
			search1k: { cold: s1kCold, warmMs: summarize(s1kWarmSamples), afterRename: s1kAfterRename },
			search5k: { cold: s5kCold, warm: s5kWarm },
			searchAllWith12x1kSessions: { cold: sAllCold, warm: sAllWarm },
			codeOpen: { coldVisibleMs: codeCold.visibleMs, coldMonacoMs: codeCold.monacoMs, warmVisibleMs: summarize(codeWarmList), warmMonacoMs: summarize(codeMonacoWarmList) },
			markdownOpen: { coldMs: mdCold, warmMs: summarize(mdWarmList) },
			docxOpen: { coldMs: docxCold, warmMs: summarize(docxWarmList) },
		};
		gate("search_1k_warm_p95", "<= 100 ms", `${results.searchAndReaders.search1k.warmMs.p95} ms`, results.searchAndReaders.search1k.warmMs.p95 <= 100 && s1kCold.hitCount === 1);
		gate("search_1k_rename_refresh", "hit mod_0555_renamed.ts", `${s1kAfterRename.firstPath}`, s1kAfterRename.hitCount === 1 && s1kAfterRename.firstPath === "mod_0555_renamed.ts");
		gate("search_5k_warm", "<= 150 ms", `${s5kWarm.ms} ms`, s5kWarm.ms <= 150 && s5kWarm.hitCount === 1);
		gate("search_all_12x1k_sessions_warm", "<= 100 ms", `${sAllWarm.ms} ms`, sAllWarm.ms <= 100 && sAllWarm.hitCount >= 1);
		gate("code_cold_visible", "<= 150 ms", `${codeCold.visibleMs} ms`, codeCold.visibleMs <= 150);
		gate("code_warm_visible_p95", "<= 150 ms", `${results.searchAndReaders.codeOpen.warmVisibleMs.p95} ms`, results.searchAndReaders.codeOpen.warmVisibleMs.p95 <= 150);
		gate("markdown_cold_visible", "<= 200 ms", `${mdCold} ms`, mdCold <= 200);
		gate("markdown_warm_visible_p95", "<= 200 ms", `${results.searchAndReaders.markdownOpen.warmMs.p95} ms`, results.searchAndReaders.markdownOpen.warmMs.p95 <= 200);
		gate("docx_cold_visible", "<= 500 ms", `${docxCold} ms`, docxCold <= 500);
		gate("docx_warm_visible_p95", "<= 500 ms", `${results.searchAndReaders.docxOpen.warmMs.p95} ms`, results.searchAndReaders.docxOpen.warmMs.p95 <= 500);

		// === Phase E: Precise Memory & Leak Audit with 12 Populated (40x24) Sessions ===
		const udMem = mkdtempSync(join(tmpdir(), "pihelm-m51-mem-ud-"));
		const hmMem = mkdtempSync(join(tmpdir(), "pihelm-m51-mem-hm-"));
		tempRoots.push(udMem, hmMem);
		const memRepoA = makeTempRepo(tempRoots, "memA");
		const memRepoB = makeTempRepo(tempRoots, "memB");

		app = await launchApp(udMem, hmMem, ["--enable-precise-memory-info", "--js-flags=--expose-gc"]);
		page = await app.firstWindow();
		await page.getByText("PiHelm", { exact: true }).waitFor({ timeout: 15_000 });
		await configureMockPi(page);
		const mA = await registerWorkspaceAndTask(page, memRepoA, "MemA", "Mem 1");
		const mB = await registerWorkspaceAndTask(page, memRepoB, "MemB", "Mem 2");
		const memIds = [mA.sessionId, mB.sessionId];
		for (let i = 3; i <= 12; i += 1) {
			memIds.push(await addTaskInWorkspace(page, i % 2 === 1 ? mA.wsId : mB.wsId, `Mem ${i}`, true));
		}
		await app.close();

		seedTasksJsonlIntoUserData(udMem, 40, 24);

		app = await launchApp(udMem, hmMem, ["--enable-precise-memory-info", "--js-flags=--expose-gc"]);
		page = await app.firstWindow();
		await page.getByText("PiHelm", { exact: true }).waitFor({ timeout: 15_000 });

		const snapMem = async () => {
			await page.evaluate(() => {
				if (typeof globalThis.gc === "function") globalThis.gc();
			});
			const mainMem = await app.evaluate(() => {
				const m = process.memoryUsage();
				return { rssMiB: Math.round((m.rss / 1024 ** 2) * 100) / 100, heapUsedMiB: Math.round((m.heapUsed / 1024 ** 2) * 100) / 100 };
			});
			const rendererMem = await page.evaluate(() => {
				const mem = performance.memory;
				return mem
					? {
							usedHeapMiB: Math.round((mem.usedJSHeapSize / 1024 ** 2) * 100) / 100,
							totalHeapMiB: Math.round((mem.totalJSHeapSize / 1024 ** 2) * 100) / 100,
						}
					: null;
			});
			const perf = await page.evaluate(() => window.__pihelmPerf?.getMetrics() ?? null);
			return { mainMem, rendererMem, perf };
		};

		const baselineMem = await snapMem();
		const termOpen = await page.evaluate(async () => {
			const listed = await window.pihelm.listSessions();
			const first = listed.data?.tasks?.[0];
			if (!first) return null;
			const res = await window.pihelm.terminalCreate({
				taskId: first.taskId,
				sessionId: first.sessionId,
				kind: "mock-device",
				hostAlias: "mem-mock",
				cols: 80,
				rows: 24,
			});
			return res.ok ? res.data?.terminalId : null;
		});
		for (const sid of memIds) {
			await measureSwitch(page, sid, null);
		}
		if (termOpen) {
			await page.evaluate(async (tid) => window.pihelm.terminalClose(tid), termOpen);
		}
		const peakMem = await snapMem();

		await page.evaluate(async () => {
			const res = await window.pihelm.listSessions();
			for (const t of res.data?.tasks ?? []) {
				await window.pihelm.archiveTask(t.taskId);
			}
		});
		await page.waitForTimeout(600);
		const postArchiveMem = await snapMem();
		const terminalCountAfter = await page.evaluate(async () => (await window.pihelm.terminalList()).data?.length ?? -1);
		const runtimeCountAfter = await page.evaluate(async () => (await window.pihelm.listRuntimes()).data?.length ?? -1);
		await app.close();

		let orphanMockPiCount = 0;
		if (process.platform === "win32") {
			try {
				const out = execFileSync(
					"powershell.exe",
					[
						"-NoProfile",
						"-Command",
						"(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*mock-pi.cjs*' } | Measure-Object).Count",
					],
					{ encoding: "utf8", timeout: 10_000 },
				).trim();
				orphanMockPiCount = Number.parseInt(out, 10) || 0;
			} catch {
				orphanMockPiCount = -1;
			}
		}

		results.memoryAudit = {
			baseline: baselineMem,
			peak: peakMem,
			postArchive: postArchiveMem,
			terminalCountAfterClose: terminalCountAfter,
			runtimeCountAfterArchive: runtimeCountAfter,
			orphanMockPiProcesses: orphanMockPiCount,
		};
		const ac = postArchiveMem.perf?.atomCache;
		gate("memory_archive_gc_zero", "all 0", JSON.stringify(ac), Boolean(ac && ac.hotSessions === 0 && ac.messageAtoms === 0 && ac.scrollAnchorAtoms === 0 && ac.heightCacheSessions === 0));
		gate("zero_orphan_mock_pi", "0", `${orphanMockPiCount}`, orphanMockPiCount === 0);

		const allGatesPassed = gates.every((g) => g.status === "PASS");
		results.gates = gates;
		results.allGatesPassed = allGatesPassed;

		console.log(JSON.stringify(results, null, 2));
		if (!allGatesPassed) process.exit(1);
	} finally {
		for (const dir of tempRoots) {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup
			}
		}
	}
}

runBenchmarks().catch((err) => {
	console.error(err);
	process.exit(1);
});
