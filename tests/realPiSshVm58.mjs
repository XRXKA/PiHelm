import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createTempGitRepo, loadTsModule } from "./helpers.mjs";

const wsLoaded = loadTsModule("src/main/workspaces/WorkspaceStore.ts");
const sessLoaded = loadTsModule("src/main/sessions/SessionStore.ts");
const locLoaded = loadTsModule("src/main/pi/PiLocator.ts");
const rtLoaded = loadTsModule("src/main/pi/PiRuntimeManager.ts");
const tmLoaded = loadTsModule("src/main/terminal/TerminalManager.ts");

const { WorkspaceStore } = wsLoaded.mod;
const { SessionStore } = sessLoaded.mod;
const { PiLocator } = locLoaded.mod;
const { PiRuntimeManager } = rtLoaded.mod;
const { TerminalManager } = tmLoaded.mod;

async function waitFor(pred, label, timeoutMs = 90_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 120));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function main() {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-real-pi-ssh-ud-"));
	const logRoot = join(userData, "log");
	const repo = createTempGitRepo("real-pi-ssh", "README.md", "# Real Pi + VM58 SSH\n");
	const locator = new PiLocator();
	const extPath = resolve(process.cwd(), "resources/extensions/pihelm-shared-terminal.ts");
	assert.ok(existsSync(extPath), `Extension missing: ${extPath}`);

	const host = process.env.PIHELM_SSH_HOST || process.env.PIHELM_VM58_HOST || "";
	const account = process.env.PIHELM_SSH_USER || process.env.PIHELM_VM58_USER || "ubuntu";
	const expectedHostname = process.env.PIHELM_SSH_HOSTNAME || process.env.PIHELM_VM58_HOSTNAME || "";
	assert.ok(host, "Set PIHELM_SSH_HOST (or PIHELM_VM58_HOST) before running realPiSshVm58.mjs");

	let tm = null;
	let rtMgr = null;

	try {
		const probe = await locator.probe("");
		assert.equal(probe.ok, true, probe.error || "Pi probe failed");
		console.log("PI_PROBE:", JSON.stringify({ version: probe.version, launchKind: probe.launchKind, resolvedPath: probe.resolvedPath }));

		const wsStore = new WorkspaceStore(userData);
		const sessStore = new SessionStore(userData);
		const ws = await wsStore.registerWorkspace({ path: repo, name: "RealPiSshWS" });
		const { task, session } = await sessStore.createTask({
			workspaceId: ws.workspaceId,
			cwd: ws.rootPath,
			title: "Real Pi VM58 SSH Autonomous",
			accessMode: "write",
			initialDirtyCount: 0,
		});

		const events = [];
		const protocolCalls = [];
		const approvedDrafts = [];
		let outputBuffer = "";

		tm = new TerminalManager({
			logRoot,
			isRuntimeAlive: (id) => rtMgr?.isCurrentIdentity(id) ?? false,
			getTaskForSession: (sid) => {
				const t = sessStore.getTaskBySessionId(sid);
				return t ? { taskId: t.taskId, accessMode: t.accessMode } : undefined;
			},
			callbacks: {
				onOutput: (evt) => {
					outputBuffer += evt.data;
				},
				onState: (snap) => {
					if (snap.activeDraft && !snap.activeDraft.approved && !approvedDrafts.includes(snap.activeDraft.draftId)) {
						const draftId = snap.activeDraft.draftId;
						const cmd = snap.activeDraft.command;
						// Safety gate: only auto-approve strictly read-only inspection commands on VM 58.
						const isSafe =
							!/\b(rm|sudo|mv|cp|chmod|chown|kill|reboot|shutdown|apt|pip|npm|git\s+(push|reset|clean))\b/i.test(cmd) &&
							!cmd.includes(">");
						console.log("HUMAN_APPROVAL_PROMPT:", JSON.stringify({ draftId, cmd, isSafe }));
						if (isSafe) {
							approvedDrafts.push(draftId);
							setTimeout(() => {
								void tm.approveDraft(snap.terminalId, draftId, true).then((res) => {
									console.log("HUMAN_APPROVED:", JSON.stringify({ draftId, ok: res.ok, error: res.error ?? null }));
								});
							}, 150);
						}
					}
				},
			},
		});

		rtMgr = new PiRuntimeManager(
			wsStore,
			sessStore,
			locator,
			() => "",
			{
				onEvent: (env) => {
					events.push(env);
					if (env.eventType === "error" || env.eventType === "protocol_error") {
						console.error("EVENT_ERROR:", env.eventType, env.error);
					}
				},
				onTerminalRequest: async (identity, req) => {
					protocolCalls.push({ op: req.op, terminalId: req.terminalId, connectionEpoch: req.connectionEpoch, command: req.command ?? null });
					console.log("TERMINAL_RPC:", JSON.stringify({ op: req.op, terminalId: req.terminalId, epoch: req.connectionEpoch, command: req.command ?? null }));
					return tm.handleProtocolRequest(identity, req);
				},
				onRuntimeEnded: (identity, reason) => {
					tm?.revokeRuntimeGrants(identity, reason);
				},
			},
			extPath,
		);

		// 1. Connect real OpenSSH via node-pty ConPTY to VM 58.
		const termSnap = tm.create({
			taskId: task.taskId,
			sessionId: session.id,
			kind: "ssh",
			hostAlias: "vm58",
			host,
			port: 22,
			account,
		});
		console.log("SSH_CREATED:", JSON.stringify({ terminalId: termSnap.terminalId, backend: tm.getBackend(termSnap.terminalId), canonicalHostKey: termSnap.canonicalHostKey }));

		await waitFor(
			() =>
				outputBuffer.includes("$") ||
				outputBuffer.includes("#") ||
				(Boolean(expectedHostname) && outputBuffer.includes(expectedHostname)),
			"SSH shell prompt",
			25_000,
		);

		// 2. Start real Pi 1.11.0 with `-e resources/extensions/pihelm-shared-terminal.ts`.
		const rt = await rtMgr.startSession(session.id);
		console.log("PI_STARTED:", JSON.stringify({ agentId: rt.agentId, gen: rt.runtimeGeneration, model: rt.model ?? null }));

		// 3. Grant execute scope on the SSH terminal to the live real Pi runtime.
		const grantRes = tm.grantAgent({
			terminalId: termSnap.terminalId,
			runtime: { sessionId: rt.sessionId, agentId: rt.agentId, runtimeGeneration: rt.runtimeGeneration },
			scope: "execute",
		});
		assert.equal(grantRes.ok, true, grantRes.error || "grantAgent failed");

		// 4. Ask real Pi in natural language to inspect VM 58 via the shared terminal tools!
		const prompt = [
			"Use the shared terminal tools (NOT bash) to inspect the authorized SSH terminal:",
			"1. Call terminal_list to find the authorized terminalId and connectionEpoch.",
			"2. Call terminal_read (with afterSeq: 0) to see the current shell prompt/context.",
			"3. Call terminal_stage_draft (with waitForApproval: true) to run this exact read-only command: cd /tmp && pwd && hostname && echo PIHELM_REAL_PI_SSH_OK",
			"4. After approval executes it, wait ~1 second if needed and call terminal_read starting after your previous nextSeq until you see PIHELM_REAL_PI_SSH_OK in the output.",
			"5. Reply concisely with the exact pwd, hostname, and marker you observed.",
		].join("\n");

		const t0 = Date.now();
		const sendRes = await rtMgr.sendPrompt(
			{ sessionId: rt.sessionId, agentId: rt.agentId, runtimeGeneration: rt.runtimeGeneration },
			prompt,
		);
		assert.equal(sendRes.ok, true, sendRes.error || "sendPrompt failed");

		await waitFor(
			() =>
				events.some((e) => e.eventType === "agent_end" || e.eventType === "agent_settled") ||
				events.some((e) => e.eventType === "error"),
			"Real Pi autonomous SSH turn completion",
			120_000,
		);
		const elapsedMs = Date.now() - t0;

		const errEvt = events.find((e) => e.eventType === "error");
		assert.equal(errEvt, undefined, `Real Pi error: ${errEvt?.error}`);

		const assistantText = events
			.filter((e) => e.eventType === "message_end" && e.role === "assistant")
			.map((e) => e.text ?? "")
			.join("\n");
		console.log("PI_REPLY:", JSON.stringify({ elapsedMs, opsCalled: protocolCalls.map((c) => c.op), approvedDraftsCount: approvedDrafts.length, assistantText }));

		// Verify autonomous tool usage chain.
		assert.ok(protocolCalls.some((c) => c.op === "list"), "Expected real Pi to call terminal_list");
		assert.ok(protocolCalls.some((c) => c.op === "stage_draft"), "Expected real Pi to call terminal_stage_draft");
		assert.ok(protocolCalls.some((c) => c.op === "read"), "Expected real Pi to call terminal_read");
		assert.ok(approvedDrafts.length >= 1, "Expected human approval of staged draft");
		assert.match(assistantText, /\/tmp/);
		if (expectedHostname) {
			assert.ok(assistantText.includes(expectedHostname), `Expected hostname ${expectedHostname} in reply`);
		}
		assert.match(assistantText, /PIHELM_REAL_PI_SSH_OK/);

		// Verify dual-format logs strictly inside isolated userData/log and NOT inside repo.
		await tm.close(termSnap.terminalId);
		const dateDirs = readdirSync(logRoot);
		assert.ok(dateDirs.length > 0, "Expected date dir in userData/log");
		const taskLogDir = join(logRoot, dateDirs[0], task.taskId);
		const logFiles = readdirSync(taskLogDir);
		const jsonlName = logFiles.find((f) => f.endsWith(".jsonl"));
		const humanName = logFiles.find((f) => f.endsWith(".log"));
		assert.ok(jsonlName && humanName, "Expected both .log and .jsonl files");
		const jsonlContent = readFileSync(join(taskLogDir, jsonlName), "utf8");
		assert.match(jsonlContent, /PIHELM_REAL_PI_SSH_OK/);
		assert.match(jsonlContent, /draft_staged/);
		assert.match(jsonlContent, /approval_issued/);
		assert.match(jsonlContent, /command_sent/);
		assert.equal(existsSync(join(repo, "log")), false);

		console.log("REAL_PI_SSH_VM58_OK:", JSON.stringify({ elapsedMs, logFiles, opsCalled: protocolCalls.map((c) => c.op) }));
	} finally {
		if (rtMgr) await rtMgr.disposeAll().catch(() => {});
		if (tm) await tm.disposeAll().catch(() => {});
		rmSync(userData, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error("REAL_PI_SSH_VM58_FAILED:", err);
	process.exit(1);
});
