import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { createTempGitRepo, loadTsModule } from "./helpers.mjs";

const termMgrLoaded = loadTsModule("src/main/terminal/TerminalManager.ts");
const sharedTermLoaded = loadTsModule("src/main/terminal/SharedTerminalSession.ts");
const coordLoaded = loadTsModule("src/main/terminal/TerminalDeviceCoordinator.ts");
const ptyLoaded = loadTsModule("src/main/terminal/ptyTransport.ts");
const ansiLoaded = loadTsModule("src/shared/ansiText.ts");
const wsLoaded = loadTsModule("src/main/workspaces/WorkspaceStore.ts");
const sessLoaded = loadTsModule("src/main/sessions/SessionStore.ts");
const locLoaded = loadTsModule("src/main/pi/PiLocator.ts");
const rtLoaded = loadTsModule("src/main/pi/PiRuntimeManager.ts");

const { TerminalManager } = termMgrLoaded.mod;
const { purgeExpiredLogs } = sharedTermLoaded.mod;
const { canonicalizeHostKey, TerminalDeviceCoordinator } = coordLoaded.mod;
const { buildSafeSshArgs } = ptyLoaded.mod;
const { stripAnsiText } = ansiLoaded.mod;
const { WorkspaceStore } = wsLoaded.mod;
const { SessionStore } = sessLoaded.mod;
const { PiLocator } = locLoaded.mod;
const { PiRuntimeManager } = rtLoaded.mod;

const MOCK_DEVICE = resolve(process.cwd(), "e2e/mock-device-cli.cjs");
const MOCK_PI = resolve(process.cwd(), "e2e/mock-pi.cjs");

async function waitFor(pred, timeoutMs = 6000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 40));
	}
	throw new Error("Timed out waiting for condition");
}

describe("M3 Shared Terminal Manager, PH-04/PH-05/PH-06 & SSH safety", () => {
	it("rejects SSH option/argument injection and never disables StrictHostKeyChecking", () => {
		const args = buildSafeSshArgs("10.77.30.33", "admin", 2222);
		assert.deepEqual(args, [
			"-tt",
			"-o",
			"StrictHostKeyChecking=ask",
			"-o",
			"ServerAliveInterval=30",
			"-o",
			"ServerAliveCountMax=3",
			"-p",
			"2222",
			"admin@10.77.30.33",
		]);
		assert.throws(() => buildSafeSshArgs("-oProxyCommand=bad", "admin"));
		assert.throws(() => buildSafeSshArgs("10.77.30.33", "-root"));
		assert.throws(() => buildSafeSshArgs("host with space", "admin"));
	});

	it("PH-04: shares one interactive sub-view between human and Pi RPC agent, then hands back on takeover", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m3-ph04-ud-"));
		const logRoot = join(userData, "log");
		const repo = createTempGitRepo("m3-ph04");
		let termManager = null;
		let rtManager = null;
		try {
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const ws = await wsStore.registerWorkspace({ path: repo, name: "PH04Repo" });
			const { task, session } = await sessStore.createTask({
				workspaceId: ws.workspaceId,
				cwd: ws.rootPath,
				title: "PH04 Task",
				initialDirtyCount: 0,
			});

			let rawOutput = "";
			termManager = new TerminalManager({
				logRoot,
				mockDeviceScriptPath: MOCK_DEVICE,
				callbacks: {
					onOutput: (evt) => {
						rawOutput += evt.data;
					},
				},
			});

			const events = [];
			rtManager = new PiRuntimeManager(wsStore, sessStore, new PiLocator(), () => MOCK_PI, {
				onEvent: (env) => events.push(env),
				onTerminalRequest: (identity, req) => termManager.handleProtocolRequest(identity, req),
			});

			const rt = await rtManager.startSession(session.id);
			const identity = { sessionId: rt.sessionId, agentId: rt.agentId, runtimeGeneration: rt.runtimeGeneration };

			const term = termManager.create({
				taskId: task.taskId,
				sessionId: session.id,
				kind: "mock-device",
				hostAlias: "dut-ph04",
				host: "10.77.30.33",
				account: "admin",
			});

			await waitFor(() => termManager.getReplay(term.terminalId).includes("sonic>"));

			// Human enters config sub-view.
			termManager.writeHuman(term.terminalId, "configure terminal\r");
			await waitFor(() => termManager.getReplay(term.terminalId).includes("sonic(config)#"));

			// Grant Agent execute scope on this exact terminal.
			const grant = termManager.grantAgent({
				terminalId: term.terminalId,
				runtime: identity,
				scope: "execute",
			});
			assert.equal(grant.ok, true);

			// Agent stages `show version` via Pi stdio JSONL RPC.
			events.length = 0;
			await rtManager.sendPrompt(identity, `TERMINAL_STAGE ${term.terminalId} ${term.connectionEpoch} show version`);
			await waitFor(() => events.some((e) => e.eventType === "agent_settled"));
			const stageReply = events.find((e) => e.eventType === "message_end" && e.role === "assistant").text;
			const stageJson = JSON.parse(stageReply.replace(/^TERM_STAGE_RESULT=/, ""));
			assert.equal(stageJson.ok, true);
			const { draftId, commandDigest } = stageJson.data;

			// Human approves draft once (without auto-executing) to hand token back to Agent.
			const approval = await termManager.approveDraft(term.terminalId, draftId, false);
			assert.equal(approval.ok, true);

			// Agent executes on the exact same terminalId & connectionEpoch.
			events.length = 0;
			await rtManager.sendPrompt(
				identity,
				`TERMINAL_RUN ${term.terminalId} ${term.connectionEpoch} ${draftId} ${approval.approvalToken} ${commandDigest}`,
			);
			await waitFor(() => events.some((e) => e.eventType === "agent_settled"));
			const runReply = events.find((e) => e.eventType === "message_end" && e.role === "assistant").text;
			const runJson = JSON.parse(runReply.replace(/^TERM_RUN_RESULT=/, ""));
			assert.equal(runJson.ok, true);
			assert.equal(runJson.status, "sent");

			await waitFor(() => termManager.getReplay(term.terminalId).includes("SONiC OS 4.5.0-sim"));
			assert.ok(termManager.getReplay(term.terminalId).includes("Mode: config"));

			// Human takes over -> controller returns to human, sub-view preserved.
			assert.equal(termManager.takeover(term.terminalId).ok, true);
			assert.equal(termManager.getSnapshot(term.terminalId).controller, "human");
			termManager.writeHuman(term.terminalId, "show prompt\r");
			await waitFor(() => termManager.getReplay(term.terminalId).includes("CURRENT_PROMPT=sonic(config)#"));
			assert.ok(rawOutput.includes("SONiC OS 4.5.0-sim"));

			// Verify logs live strictly under userData/log and NOT inside repo.
			const snap = termManager.getSnapshot(term.terminalId);
			assert.ok(snap.jsonlLogPath.startsWith(logRoot));
			assert.equal(existsSync(join(repo, "log")), false);
		} finally {
			if (rtManager) await rtManager.disposeAll();
			if (termManager) await termManager.disposeAll();
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("PH-05: handles paging, password pause/redaction, reconnect epoch bump, >200K replay overflow with complete audit log & retention purge", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m3-ph05-ud-"));
		const logRoot = join(userData, "log");
		let termManager = null;
		try {
			termManager = new TerminalManager({
				logRoot,
				mockDeviceScriptPath: MOCK_DEVICE,
			});
			const rtA = { sessionId: "s-1", agentId: "a-1", runtimeGeneration: 1 };
			const term = termManager.create({
				taskId: "task-ph05",
				sessionId: "s-1",
				kind: "mock-device",
				hostAlias: "dut-ph05",
				host: "192.0.2.20",
			});
			await waitFor(() => termManager.getReplay(term.terminalId).includes("sonic>"));

			// Paging prompt
			termManager.writeHuman(term.terminalId, "show running\r");
			await waitFor(() => termManager.getReplay(term.terminalId).includes("--More--"));
			termManager.writeHuman(term.terminalId, " ");
			await waitFor(() => termManager.getReplay(term.terminalId).includes("page-item-1"));
			termManager.writeHuman(term.terminalId, "q");
			await waitFor(() => stripAnsiText(termManager.getReplay(term.terminalId)).trimEnd().endsWith("sonic>"));

			// Cross-chunk secret redaction
			termManager.writeHuman(term.terminalId, "secret\r");
			await waitFor(() => termManager.getReplay(term.terminalId).includes("sk-SimSecretToken9876543210"));

			// Flood > 220 KiB so replay buffer evicts older lines while log stays complete.
			termManager.writeHuman(term.terminalId, "flood 5000\r");
			await waitFor(() => termManager.getReplay(term.terminalId).includes("FLOOD_LINE_05000"), 10_000);
			const replayAfterFlood = termManager.getReplay(term.terminalId);
			assert.ok(replayAfterFlood.length <= 210_000, `Expected bounded replay, got ${replayAfterFlood.length}`);
			assert.equal(replayAfterFlood.includes("FLOOD_LINE_00001"), false);

			// Password prompt pauses agent forwarding and suppresses secret logging.
			termManager.grantAgent({ terminalId: term.terminalId, runtime: rtA, scope: "execute" });
			termManager.writeHuman(term.terminalId, "sudo reload\r");
			await waitFor(() => termManager.getSnapshot(term.terminalId).waitingHumanInput === true);
			termManager.writeHuman(term.terminalId, "TOP_SECRET_PASSWORD_XYZ\r");
			await waitFor(() => termManager.getReplay(term.terminalId).includes("Auth OK"));

			// Reconnect bumps epoch and revokes prior grants with zero replay.
			const prevPath = termManager.getSnapshot(term.terminalId).jsonlLogPath;
			const reconn = termManager.reconnect(term.terminalId);
			assert.equal(reconn.ok, true);
			assert.equal(reconn.snapshot.connectionEpoch, 2);
			assert.equal(reconn.snapshot.controller, "human");
			const staleReq = await termManager.handleProtocolRequest(rtA, {
				op: "status",
				terminalId: term.terminalId,
				connectionEpoch: 1,
			});
			assert.equal(staleReq.ok, false);
			assert.equal(staleReq.status, "stale_epoch");

			await termManager.disposeAll();
			termManager = null;

			const jsonlContent = readFileSync(prevPath, "utf8");
			assert.ok(jsonlContent.includes("FLOOD_LINE_00001"), "Complete audit log must retain evicted replay lines");
			assert.ok(jsonlContent.includes("FLOOD_LINE_05000"));
			assert.doesNotMatch(jsonlContent, /sk-SimSecretToken9876543210/);
			assert.doesNotMatch(jsonlContent, /TOP_SECRET_PASSWORD_XYZ/);

			// Log retention purge only deletes expired YYYY-MM-DD directories inside logRoot.
			const oldDir = join(logRoot, "2020-01-01", "old-task");
			mkdirSync(oldDir, { recursive: true });
			writeFileSync(join(oldDir, "x.log"), "old", "utf8");
			const nonDateDir = join(logRoot, "keep-me");
			mkdirSync(nonDateDir, { recursive: true });
			const removedCount = await purgeExpiredLogs(logRoot, 14);
			assert.equal(removedCount, 1);
			assert.equal(existsSync(join(logRoot, "2020-01-01")), false);
			assert.equal(existsSync(nonDateDir), true);
		} finally {
			if (termManager) await termManager.disposeAll();
			rmSync(userData, { recursive: true, force: true });
		}
	});

	it("PH-06: blocks concurrent config writes on same canonical host across aliases while allowing observe and distinct buildDirs", () => {
		const coord = new TerminalDeviceCoordinator();
		const hostA = canonicalizeHostKey("dut-alias-a", 22, "10.77.30.33");
		const hostB = canonicalizeHostKey("dut-alias-b", 22, "10.77.30.33");
		assert.equal(hostA, hostB);

		const rt1 = { sessionId: "s1", agentId: "a1", runtimeGeneration: 1 };
		const rt2 = { sessionId: "s2", agentId: "a2", runtimeGeneration: 1 };

		const lock1 = coord.acquireWriteLease({ canonicalHostKey: hostA, terminalId: "t1", taskId: "task1", runtime: rt1, mode: "config" });
		assert.equal(lock1.ok, true);

		const lock2 = coord.acquireWriteLease({ canonicalHostKey: hostB, terminalId: "t2", taskId: "task2", runtime: rt2, mode: "config" });
		assert.equal(lock2.ok, false);
		assert.equal(lock2.errorCode, "DEVICE_WRITE_LOCKED");

		// Release t1 -> parallel builds in distinct dirs are allowed; same dir is rejected.
		coord.releaseLease("t1");
		assert.equal(
			coord.acquireWriteLease({ canonicalHostKey: hostA, terminalId: "t1", taskId: "task1", runtime: rt1, mode: "build", buildDir: "/tmp/build-a" }).ok,
			true,
		);
		assert.equal(
			coord.acquireWriteLease({ canonicalHostKey: hostB, terminalId: "t2", taskId: "task2", runtime: rt2, mode: "build", buildDir: "/tmp/build-b" }).ok,
			true,
		);
		assert.equal(
			coord.acquireWriteLease({ canonicalHostKey: hostB, terminalId: "t3", taskId: "task3", runtime: rt2, mode: "build", buildDir: "/tmp/build-a" }).ok,
			false,
		);
	});
});
