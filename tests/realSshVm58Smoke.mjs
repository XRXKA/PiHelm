import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createTempGitRepo, loadTsModule } from "./helpers.mjs";

const termMgrLoaded = loadTsModule("src/main/terminal/TerminalManager.ts");
const wsLoaded = loadTsModule("src/main/workspaces/WorkspaceStore.ts");
const sessLoaded = loadTsModule("src/main/sessions/SessionStore.ts");
const locLoaded = loadTsModule("src/main/pi/PiLocator.ts");
const rtLoaded = loadTsModule("src/main/pi/PiRuntimeManager.ts");

const { TerminalManager } = termMgrLoaded.mod;
const { WorkspaceStore } = wsLoaded.mod;
const { SessionStore } = sessLoaded.mod;
const { PiLocator } = locLoaded.mod;
const { PiRuntimeManager } = rtLoaded.mod;

const MOCK_PI = resolve(process.cwd(), "e2e/mock-pi.cjs");
const VM58_HOST = process.env.PIHELM_SSH_HOST || process.env.PIHELM_VM58_HOST || "";
const VM58_USER = process.env.PIHELM_SSH_USER || process.env.PIHELM_VM58_USER || "ubuntu";
const VM58_HOSTNAME = process.env.PIHELM_SSH_HOSTNAME || process.env.PIHELM_VM58_HOSTNAME || "";
assert.ok(VM58_HOST, "Set PIHELM_SSH_HOST (or PIHELM_VM58_HOST) before running realSshVm58Smoke.mjs");

async function waitFor(pred, label, timeoutMs = 20_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 80));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function main() {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-vm58-ud-"));
	const logRoot = join(userData, "log");
	const repo = createTempGitRepo("vm58-ws");
	let termManager = null;
	let rtManager = null;

	try {
		const wsStore = new WorkspaceStore(userData);
		const sessStore = new SessionStore(userData);
		const ws = await wsStore.registerWorkspace({ path: repo, name: "VM58TestWS" });
		const { task: task1, session: sess1 } = await sessStore.createTask({
			workspaceId: ws.workspaceId,
			cwd: ws.rootPath,
			title: "VM58 Primary",
			initialDirtyCount: 0,
		});
		const { task: task2, session: sess2 } = await sessStore.createTask({
			workspaceId: ws.workspaceId,
			cwd: ws.rootPath,
			title: "VM58 Observer",
			accessMode: "read_only",
			initialDirtyCount: 0,
		});

		termManager = new TerminalManager({ logRoot });

		const eventsBySession = new Map();
		rtManager = new PiRuntimeManager(wsStore, sessStore, new PiLocator(), () => MOCK_PI, {
			onEvent: (env) => {
				const arr = eventsBySession.get(env.identity.sessionId) ?? [];
				arr.push(env);
				eventsBySession.set(env.identity.sessionId, arr);
			},
			onTerminalRequest: (identity, req) => termManager.handleProtocolRequest(identity, req),
		});

		const rt1 = await rtManager.startSession(sess1.id);
		const rt2 = await rtManager.startSession(sess2.id);
		const id1 = { sessionId: rt1.sessionId, agentId: rt1.agentId, runtimeGeneration: rt1.runtimeGeneration };
		const id2 = { sessionId: rt2.sessionId, agentId: rt2.agentId, runtimeGeneration: rt2.runtimeGeneration };

		// 1) Open real SSH terminal #1 to VM 58 using real node-pty (ConPTY) + OpenSSH.
		const t1 = termManager.create({
			taskId: task1.taskId,
			sessionId: sess1.id,
			kind: "ssh",
			hostAlias: "vm58-primary",
			host: VM58_HOST,
			port: 22,
			account: VM58_USER,
		});
		const backend1 = termManager.getBackend(t1.terminalId);
		console.log("TERMINAL_1:", JSON.stringify({ terminalId: t1.terminalId, backend: backend1, canonicalHostKey: t1.canonicalHostKey }));
		assert.equal(backend1, "node-pty", "Real SSH must use node-pty (never pipe fallback)");

		await waitFor(
			() => {
				const replay = termManager.getReplay(t1.terminalId);
				return (Boolean(VM58_HOSTNAME) && replay.includes(VM58_HOSTNAME)) || replay.includes(`${VM58_USER}@`);
			},
			"initial SSH bash prompt",
		);
		console.log("CONNECTED: received interactive prompt from", VM58_HOSTNAME || VM58_HOST);

		// 2) Human enters /tmp (strictly non-destructive read-only directory).
		termManager.writeHuman(t1.terminalId, "cd /tmp && pwd\r");
		await waitFor(() => termManager.getReplay(t1.terminalId).includes("\n/tmp") || termManager.getReplay(t1.terminalId).includes("\r\n/tmp"), "cd /tmp echo");

		// 3) PH-04: Grant Agent 1 execute scope, stage -> approve -> execute -> read over Pi stdio RPC.
		const grant1 = termManager.grantAgent({ terminalId: t1.terminalId, runtime: id1, scope: "execute" });
		assert.equal(grant1.ok, true, grant1.error);

		const beforeSeq = termManager.getSnapshot(t1.terminalId).latestSeq;
		eventsBySession.set(sess1.id, []);
		await rtManager.sendPrompt(id1, `TERMINAL_STAGE ${t1.terminalId} ${t1.connectionEpoch} pwd && hostname && echo PIHELM_VM58_OK`);
		await waitFor(() => (eventsBySession.get(sess1.id) ?? []).some((e) => e.eventType === "agent_settled"), "stage_draft reply");
		const stageText = (eventsBySession.get(sess1.id) ?? []).find((e) => e.eventType === "message_end" && e.role === "assistant").text;
		const stageJson = JSON.parse(stageText.replace(/^TERM_STAGE_RESULT=/, ""));
		assert.equal(stageJson.ok, true, stageJson.message);
		const { draftId, commandDigest } = stageJson.data;

		const approval = await termManager.approveDraft(t1.terminalId, draftId, false);
		assert.equal(approval.ok, true, approval.error);

		eventsBySession.set(sess1.id, []);
		await rtManager.sendPrompt(
			id1,
			`TERMINAL_RUN ${t1.terminalId} ${t1.connectionEpoch} ${draftId} ${approval.approvalToken} ${commandDigest}`,
		);
		await waitFor(() => (eventsBySession.get(sess1.id) ?? []).some((e) => e.eventType === "agent_settled"), "execute reply");
		const runText = (eventsBySession.get(sess1.id) ?? []).find((e) => e.eventType === "message_end" && e.role === "assistant").text;
		const runJson = JSON.parse(runText.replace(/^TERM_RUN_RESULT=/, ""));
		assert.equal(runJson.ok, true, runJson.message);
		assert.equal(runJson.status, "sent");

		await waitFor(() => termManager.getReplay(t1.terminalId).includes("PIHELM_VM58_OK"), "PIHELM_VM58_OK in live PTY");

		// Agent reads redacted output incrementally via Pi stdio RPC.
		eventsBySession.set(sess1.id, []);
		await rtManager.sendPrompt(id1, `TERMINAL_READ ${t1.terminalId} ${t1.connectionEpoch} ${beforeSeq}`);
		await waitFor(() => (eventsBySession.get(sess1.id) ?? []).some((e) => e.eventType === "agent_settled"), "terminal_read reply");
		const readText = (eventsBySession.get(sess1.id) ?? []).find((e) => e.eventType === "message_end" && e.role === "assistant").text;
		const readJson = JSON.parse(readText.replace(/^TERM_READ_RESULT=/, ""));
		assert.equal(readJson.ok, true, readJson.message);
		assert.ok(readJson.data.text.includes("/tmp"), "Expected /tmp in agent read");
		if (VM58_HOSTNAME) {
			assert.ok(readJson.data.text.includes(VM58_HOSTNAME), "Expected hostname in agent read");
		}
		assert.ok(readJson.data.text.includes("PIHELM_VM58_OK"), "Expected marker in agent read");
		console.log("PH04_OK: same-window handoff verified on real VM58 PTY");

		// Human takeover keeps the exact same shell & /tmp cwd.
		assert.equal(termManager.takeover(t1.terminalId).ok, true);
		assert.equal(termManager.getSnapshot(t1.terminalId).controller, "human");
		termManager.writeHuman(t1.terminalId, "echo STILL_IN=$(pwd)\r");
		await waitFor(() => termManager.getReplay(t1.terminalId).includes("STILL_IN=/tmp"), "takeover cwd continuity");
		console.log("TAKEOVER_OK: shell remained in /tmp after human takeover");

		// 4) PH-06: Dual-connection canonical host write lock on real VM 58.
		const t2 = termManager.create({
			taskId: task2.taskId,
			sessionId: sess2.id,
			kind: "ssh",
			hostAlias: "vm58-second-alias",
			host: VM58_HOST,
			port: 22,
			account: VM58_USER,
		});
		await waitFor(
			() => {
				const replay = termManager.getReplay(t2.terminalId);
				return (Boolean(VM58_HOSTNAME) && replay.includes(VM58_HOSTNAME)) || replay.includes(`${VM58_USER}@`);
			},
			"second SSH prompt",
		);

		assert.equal(termManager.grantAgent({ terminalId: t1.terminalId, runtime: id1, scope: "execute" }).ok, true);
		const conflict = termManager.grantAgent({ terminalId: t2.terminalId, runtime: id2, scope: "execute" });
		assert.equal(conflict.ok, false);
		assert.equal(conflict.errorCode, "DEVICE_WRITE_LOCKED");

		const observeOk = termManager.grantAgent({ terminalId: t2.terminalId, runtime: id2, scope: "observe" });
		assert.equal(observeOk.ok, true);

		termManager.takeover(t1.terminalId);
		const afterRelease = termManager.grantAgent({ terminalId: t2.terminalId, runtime: id2, scope: "execute" });
		assert.equal(afterRelease.ok, true);
		termManager.takeover(t2.terminalId);
		console.log("PH06_OK: dual-alias write lock verified on real VM58");

		// 5) Synthetic secret redaction test + dual-format log verification.
		const syntheticMarker = "sk-SyntheticVm58TestToken999999";
		// Split string in bash command so the command itself doesn't trigger false negative? Actually send output via printf.
		termManager.writeHuman(t1.terminalId, `printf 'Authorization: Bearer %s\\n' 'sk-SyntheticVm58''TestToken999999'\r`);
		await waitFor(() => termManager.getReplay(t1.terminalId).includes(syntheticMarker), "synthetic secret echo in raw UI replay");

		const t1LogPath = termManager.getSnapshot(t1.terminalId).jsonlLogPath;
		const t1HumanLogPath = termManager.getSnapshot(t1.terminalId).humanLogPath;

		// 6) Reconnect bumps epoch, revokes prior grant, zero auto-replay.
		const reconn = termManager.reconnect(t1.terminalId);
		assert.equal(reconn.ok, true);
		assert.equal(reconn.snapshot.connectionEpoch, 2);
		assert.equal(reconn.snapshot.controller, "human");
		const stale = await termManager.handleProtocolRequest(id1, {
			op: "status",
			terminalId: t1.terminalId,
			connectionEpoch: 1,
		});
		assert.equal(stale.ok, false);
		assert.equal(stale.status, "stale_epoch");
		console.log("RECONNECT_OK: epoch bumped to 2, stale epoch rejected");

		await rtManager.disposeAll();
		rtManager = null;
		await termManager.disposeAll();
		termManager = null;

		assert.equal(existsSync(t1LogPath), true);
		assert.equal(existsSync(t1HumanLogPath), true);
		assert.equal(existsSync(join(repo, "log")), false);
		const jsonlRaw = readFileSync(t1LogPath, "utf8");
		const entries = jsonlRaw.trim().split("\n").map((l) => JSON.parse(l));
		assert.ok(entries.every((e) => /[+-]\d{2}:\d{2}$/.test(e.timestamp)));
		assert.ok(entries.every((e) => e.exitCode === null));
		assert.ok(jsonlRaw.includes("PIHELM_VM58_OK"));
		assert.doesNotMatch(jsonlRaw, /sk-SyntheticVm58TestToken999999/);
		assert.match(jsonlRaw, /\[REDACTED\]/);
		console.log("LOGS_OK: entries=" + entries.length + ", secret redacted, exitCode=null, path isolated from repo");
	} finally {
		if (rtManager) await rtManager.disposeAll().catch(() => {});
		if (termManager) await termManager.disposeAll().catch(() => {});
		rmSync(userData, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error("REAL_SSH_VM58_FAILED:", err);
	process.exit(1);
});
