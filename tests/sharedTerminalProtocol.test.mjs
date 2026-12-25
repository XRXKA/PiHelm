import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createTempGitRepo, loadTsModule } from "./helpers.mjs";

const termLoaded = loadTsModule("src/main/terminal/SharedTerminalSession.ts");
const protoLoaded = loadTsModule("src/shared/terminalProtocol.ts");
const wsLoaded = loadTsModule("src/main/workspaces/WorkspaceStore.ts");
const sessLoaded = loadTsModule("src/main/sessions/SessionStore.ts");
const locLoaded = loadTsModule("src/main/pi/PiLocator.ts");
const rtLoaded = loadTsModule("src/main/pi/PiRuntimeManager.ts");

const { SharedTerminalSession, isPasswordPromptLine } = termLoaded.mod;
const { parseTerminalEnvelope } = protoLoaded.mod;
const { WorkspaceStore } = wsLoaded.mod;
const { SessionStore } = sessLoaded.mod;
const { PiLocator } = locLoaded.mod;
const { PiRuntimeManager } = rtLoaded.mod;

function createMockDuplex() {
	const stream = new PassThrough();
	const received = [];
	const origWrite = stream.write.bind(stream);
	stream.write = (chunk, encoding, cb) => {
		const text = chunk.toString();
		received.push(text);
		// Simulate interactive device echoing output back.
		if (text.includes("show version")) {
			setImmediate(() => stream.push("\x1b[32mSONiC OS 4.5.0\x1b[0m\nswitch# "));
		}
		return true;
	};
	stream.pushDevice = (data) => origWrite(data);
	stream.written = received;
	return stream;
}

const RUNTIME_A = { sessionId: "sess-1", agentId: "agent-a", runtimeGeneration: 1 };

describe("M0 Shared Terminal protocol feasibility", () => {
	it("completes grant -> stage -> edit invalidates approval -> approve -> execute -> takeover", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-term-log-"));
		try {
			const term = new SharedTerminalSession({
				terminalId: "term-1",
				taskId: "task-1",
				hostAlias: "dut-a",
				account: "admin",
				logRoot,
			});
			const duplex = createMockDuplex();
			const rawSeen = [];
			term.attachStream(duplex, (chunk) => rawSeen.push(chunk));
			duplex.pushDevice("switch# ");

			term.grantAgentControl(RUNTIME_A, "execute");
			const staged = await term.handleProtocolRequest(RUNTIME_A, {
				op: "stage_draft",
				terminalId: "term-1",
				connectionEpoch: 1,
				command: "show version",
			});
			assert.equal(staged.ok, true);
			const { draftId, commandDigest } = staged.data;

			const approval1 = term.approveDraft(draftId);
			assert.ok(approval1);

			// Human edits draft -> old approval must be rejected.
			assert.equal(term.editDraftByHuman(draftId, "show version"), true);
			const staleExec = await term.handleProtocolRequest(RUNTIME_A, {
				op: "execute",
				terminalId: "term-1",
				connectionEpoch: 1,
				draftId,
				approvalToken: approval1.approvalToken,
				commandDigest,
			});
			assert.equal(staleExec.ok, false);
			assert.equal(staleExec.status, "denied");
			assert.equal(duplex.written.length, 0);

			// Re-approve and execute once.
			const approval2 = term.approveDraft(draftId);
			const execRes = await term.handleProtocolRequest(RUNTIME_A, {
				op: "execute",
				terminalId: "term-1",
				connectionEpoch: 1,
				draftId,
				approvalToken: approval2.approvalToken,
				commandDigest: approval2.commandDigest,
			});
			assert.equal(execRes.ok, true);
			assert.equal(execRes.status, "sent");
			assert.equal(execRes.data.exitCode, null);
			assert.equal(duplex.written.length, 1);

			// Duplicate execution with consumed token must fail.
			const replayExec = await term.handleProtocolRequest(RUNTIME_A, {
				op: "execute",
				terminalId: "term-1",
				connectionEpoch: 1,
				draftId,
				approvalToken: approval2.approvalToken,
				commandDigest: approval2.commandDigest,
			});
			assert.equal(replayExec.ok, false);
			assert.equal(duplex.written.length, 1);

			await new Promise((r) => setTimeout(r, 25));
			const readRes = await term.handleProtocolRequest(RUNTIME_A, {
				op: "read",
				terminalId: "term-1",
				connectionEpoch: 1,
				afterSeq: 0,
			});
			assert.equal(readRes.ok, true);
			assert.match(readRes.data.text, /SONiC OS 4\.5\.0/);
			assert.doesNotMatch(readRes.data.text, /\x1b\[/);
			assert.ok(rawSeen.some((c) => c.includes("\x1b[32m")));

			// Human takeover revokes agent control while keeping session connected.
			term.takeoverByHuman();
			assert.equal(term.currentController, "human");
			const afterTakeover = await term.handleProtocolRequest(RUNTIME_A, {
				op: "status",
				terminalId: "term-1",
				connectionEpoch: 1,
			});
			assert.equal(afterTakeover.ok, false);
			assert.equal(afterTakeover.status, "denied");

			await term.flushLogs();
			const paths = term.getCurrentLogPaths();
			const humanLog = readFileSync(paths.humanLogPath, "utf8");
			const jsonlLines = readFileSync(paths.jsonlLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
			assert.match(humanLog, /\[SENT\] show version/);
			assert.ok(jsonlLines.every((e) => /[+-]\d{2}:\d{2}$/.test(e.timestamp)));
			assert.ok(jsonlLines.every((e) => e.exitCode === null));
			term.dispose();
		} finally {
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("invalidates grants on reconnect with zero auto-replay", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-term-reconn-"));
		try {
			const term = new SharedTerminalSession({
				terminalId: "term-r",
				taskId: "task-r",
				hostAlias: "dut-r",
				account: "admin",
				logRoot,
			});
			const d1 = createMockDuplex();
			term.attachStream(d1);
			term.grantAgentControl(RUNTIME_A, "execute");
			const d2 = createMockDuplex();
			const newEpoch = term.reconnect(d2);
			assert.equal(newEpoch, 2);
			assert.equal(term.currentController, "human");
			const stale = await term.handleProtocolRequest(RUNTIME_A, {
				op: "status",
				terminalId: "term-r",
				connectionEpoch: 1,
			});
			assert.equal(stale.ok, false);
			assert.equal(stale.status, "stale_epoch");
			assert.equal(d2.written.length, 0);
			await term.flushLogs();
			term.dispose();
		} finally {
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("pauses forwarding on password prompts and redacts cross-chunk secrets", async () => {
		assert.equal(isPasswordPromptLine("\x1b[33m[sudo] password for admin: \x1b[0m"), true);
		assert.equal(isPasswordPromptLine("Password:"), true);
		assert.equal(isPasswordPromptLine("switch# "), false);

		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-term-sec-"));
		try {
			const term = new SharedTerminalSession({
				terminalId: "term-s",
				taskId: "task-s",
				hostAlias: "dut-s",
				account: "admin",
				logRoot,
			});
			const duplex = createMockDuplex();
			term.attachStream(duplex);
			term.grantAgentControl(RUNTIME_A, "observe");

			// Split a secret across two consecutive chunks.
			duplex.pushDevice("Authorization: Bea");
			duplex.pushDevice("rer sk-SuperSecretToken1234567890\n");
			// Trigger password prompt.
			duplex.pushDevice("[sudo] password for admin: ");
			duplex.pushDevice("MY_SECRET_ECHO");

			assert.equal(term.isWaitingHumanInput, true);
			const pausedRead = await term.handleProtocolRequest(RUNTIME_A, {
				op: "read",
				terminalId: "term-s",
				connectionEpoch: 1,
				afterSeq: 0,
			});
			assert.equal(pausedRead.ok, false);
			assert.equal(pausedRead.status, "waiting_human_input");

			await term.flushLogs();
			const paths = term.getCurrentLogPaths();
			const logContent = readFileSync(paths.jsonlLogPath, "utf8");
			assert.doesNotMatch(logContent, /SuperSecretToken1234567890/);
			assert.doesNotMatch(logContent, /MY_SECRET_ECHO/);
			assert.match(logContent, /\[REDACTED\]/);
			assert.match(logContent, /password_prompt_start/);
			term.dispose();
		} finally {
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("marks log gap and pauses execute commands when log sink fails", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-term-fail-"));
		try {
			const term = new SharedTerminalSession({
				terminalId: "term-f",
				taskId: "task-f",
				hostAlias: "dut-f",
				account: "admin",
				logRoot,
				logSink: {
					async append() {
						throw new Error("ENOSPC: simulated disk full");
					},
					async size() {
						return 0;
					},
				},
			});
			const duplex = createMockDuplex();
			term.attachStream(duplex);
			term.grantAgentControl(RUNTIME_A, "execute");
			await term.flushLogs();
			assert.equal(term.isLogHealthy, false);
			assert.ok(term.gapCount >= 1);

			const staged = await term.handleProtocolRequest(RUNTIME_A, {
				op: "stage_draft",
				terminalId: "term-f",
				connectionEpoch: 1,
				command: "show version",
			});
			assert.equal(staged.ok, true);
			assert.equal(term.approveDraft(staged.data.draftId), null);
			term.dispose();
		} finally {
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("round-trips typed terminal envelope over real mock-pi stdio JSONL RPC", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-term-rpc-ud-"));
		const repo = createTempGitRepo("term-rpc");
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-term-rpc-log-"));
		try {
			const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const ws = await wsStore.registerWorkspace({ path: repo, name: "TermRepo" });
			const { session } = await sessStore.createTask({
				workspaceId: ws.workspaceId,
				cwd: ws.rootPath,
				title: "Term Proto Task",
				initialDirtyCount: 0,
			});

			const term = new SharedTerminalSession({
				terminalId: "term-proto-1",
				taskId: session.taskId,
				hostAlias: "mock-dut",
				account: "admin",
				logRoot,
			});
			term.attachStream(createMockDuplex());

			const events = [];
			const manager = new PiRuntimeManager(wsStore, sessStore, new PiLocator(), () => mockPi, {
				onEvent: (e) => events.push(e),
				onTerminalRequest: async (identity, req) => {
					term.grantAgentControl(identity, "observe");
					return term.handleProtocolRequest(identity, req);
				},
			});

			const rt = await manager.startSession(session.id);
			const sendRes = await manager.sendPrompt(
				{ sessionId: rt.sessionId, agentId: rt.agentId, runtimeGeneration: rt.runtimeGeneration },
				"TERMINAL_PROTO",
			);
			assert.equal(sendRes.ok, true);

			const deadline = Date.now() + 5000;
			while (Date.now() < deadline && !events.some((e) => e.eventType === "agent_settled")) {
				await new Promise((r) => setTimeout(r, 40));
			}
			const finalMsg = events.find((e) => e.eventType === "message_end" && e.role === "assistant");
			assert.ok(finalMsg, "Expected assistant message_end after TERMINAL_PROTO");
			assert.match(finalMsg.text, /TERM_PROTO_RESULT=.*"ok":true/);
			assert.match(finalMsg.text, /"terminalId":"term-proto-1"/);

			// Direct parser smoke check
			assert.equal(parseTerminalEnvelope("plain placeholder"), null);

			await manager.disposeAll();
			await term.flushLogs();
			term.dispose();
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
			rmSync(logRoot, { recursive: true, force: true });
		}
	});
});
