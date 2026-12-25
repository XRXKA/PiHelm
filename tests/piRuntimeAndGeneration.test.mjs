import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { createTempGitRepo, isProcessAlive, loadTsModule } from "./helpers.mjs";

const wsLoaded = loadTsModule("src/main/workspaces/WorkspaceStore.ts");
const sessLoaded = loadTsModule("src/main/sessions/SessionStore.ts");
const histLoaded = loadTsModule("src/main/sessions/SessionHistoryReader.ts");
const locLoaded = loadTsModule("src/main/pi/PiLocator.ts");
const rtLoaded = loadTsModule("src/main/pi/PiRuntimeManager.ts");

const { WorkspaceStore } = wsLoaded.mod;
const { SessionStore } = sessLoaded.mod;
const { readPiSessionHistory } = histLoaded.mod;
const { PiLocator } = locLoaded.mod;
const { PiRuntimeManager } = rtLoaded.mod;

async function waitFor(pred, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 30));
	}
	throw new Error("Timed out waiting for condition");
}

describe("M1 Pi runtime, workspace binding & generation fencing", () => {
	it("runs two concurrent mock Pi agents in distinct Git repos with identical filenames", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-rt-ud-"));
		const repoA = createTempGitRepo("repo-a", "same.txt", "alpha\n");
		const repoB = createTempGitRepo("repo-b", "same.txt", "beta\n");
		const mockPi = resolve(process.cwd(), "e2e/mock-pi.cjs");

		try {
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const wsA = await wsStore.registerWorkspace({ path: repoA, name: "Alpha" });
			const wsB = await wsStore.registerWorkspace({ path: repoB, name: "Beta" });
			const taskA = await sessStore.createTask({ workspaceId: wsA.workspaceId, cwd: wsA.rootPath, title: "Task A", initialDirtyCount: 0 });
			const taskB = await sessStore.createTask({ workspaceId: wsB.workspaceId, cwd: wsB.rootPath, title: "Task B", initialDirtyCount: 0 });

			const eventsBySession = new Map();
			const uiRequests = [];
			const manager = new PiRuntimeManager(wsStore, sessStore, new PiLocator(), () => mockPi, {
				onEvent: (env) => {
					const sid = env.identity.sessionId;
					const arr = eventsBySession.get(sid) ?? [];
					arr.push(env);
					eventsBySession.set(sid, arr);
				},
				onUiRequest: (req) => uiRequests.push(req),
			});

			const rtA = await manager.startSession(taskA.session.id);
			const rtB = await manager.startSession(taskB.session.id);
			assert.equal(rtA.runtimeGeneration, 1);
			assert.equal(rtB.runtimeGeneration, 1);
			assert.notEqual(rtA.agentId, rtB.agentId);

			// Verify strict cwd binding in parallel.
			await Promise.all([
				manager.sendPrompt({ sessionId: rtA.sessionId, agentId: rtA.agentId, runtimeGeneration: rtA.runtimeGeneration }, "PWD"),
				manager.sendPrompt({ sessionId: rtB.sessionId, agentId: rtB.agentId, runtimeGeneration: rtB.runtimeGeneration }, "PWD"),
			]);

			await waitFor(
				() =>
					(eventsBySession.get(taskA.session.id) ?? []).some((e) => e.eventType === "agent_settled") &&
					(eventsBySession.get(taskB.session.id) ?? []).some((e) => e.eventType === "agent_settled"),
			);

			const replyA = (eventsBySession.get(taskA.session.id) ?? []).find((e) => e.eventType === "message_end" && e.role === "assistant")?.text;
			const replyB = (eventsBySession.get(taskB.session.id) ?? []).find((e) => e.eventType === "message_end" && e.role === "assistant")?.text;
			assert.equal(replyA, `CWD=${wsA.rootPath}`);
			assert.equal(replyB, `CWD=${wsB.rootPath}`);

			// ASK roundtrip on session A.
			eventsBySession.set(taskA.session.id, []);
			await manager.sendPrompt({ sessionId: rtA.sessionId, agentId: rtA.agentId, runtimeGeneration: rtA.runtimeGeneration }, "ASK");
			await waitFor(() => uiRequests.length === 1);
			const ask = uiRequests[0];
			const uiOk = manager.respondUiRequest(
				{ sessionId: ask.sessionId, agentId: ask.agentId, runtimeGeneration: ask.runtimeGeneration },
				ask.requestId,
				{ confirmed: true },
			);
			assert.equal(uiOk.ok, true);
			await waitFor(() => (eventsBySession.get(taskA.session.id) ?? []).some((e) => e.eventType === "agent_settled"));
			const askReply = (eventsBySession.get(taskA.session.id) ?? []).find((e) => e.eventType === "message_end" && e.role === "assistant")?.text;
			assert.equal(askReply, "ASK_RESULT=APPROVED");

			// Restart increments generation, restores history, and rejects stale generation.
			const rtA2 = await manager.restartSession(taskA.session.id);
			assert.equal(rtA2.runtimeGeneration, 2);
			assert.notEqual(rtA2.agentId, rtA.agentId);

			const staleIdentity = { sessionId: rtA.sessionId, agentId: rtA.agentId, runtimeGeneration: 1 };
			const staleAccepted = manager.ingestEventForTest(staleIdentity, {
				type: "message_end",
				message: { id: "stale", role: "assistant", content: [{ type: "text", text: "STALE" }] },
			});
			assert.equal(staleAccepted, false);

			const stalePrompt = await manager.sendPrompt(staleIdentity, "should fail");
			assert.equal(stalePrompt.ok, false);
			assert.equal(stalePrompt.error, "STALE_RUNTIME_GENERATION");

			const savedSessionA = sessStore.getSession(taskA.session.id);
			const history = await readPiSessionHistory(savedSessionA.sessionFile, wsA.rootPath);
			assert.equal(history.ok, true);
			assert.ok(history.messages.some((m) => m.text.includes(`CWD=${wsA.rootPath}`)));

			// Mismatched cwd check in history reader.
			const mismatch = await readPiSessionHistory(savedSessionA.sessionFile, wsB.rootPath);
			assert.equal(mismatch.ok, false);

			// Dispose leaves zero live mock-pi processes.
			const pidA = rtA2.pid;
			const pidB = rtB.pid;
			await manager.disposeAll();
			await new Promise((r) => setTimeout(r, 150));
			assert.equal(isProcessAlive(pidA), false);
			assert.equal(isProcessAlive(pidB), false);

			// Removing workspace directory must reject restart instead of falling back.
			rmSync(repoB, { recursive: true, force: true });
			await assert.rejects(() => manager.startSession(taskB.session.id));
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repoA, { recursive: true, force: true });
			rmSync(repoB, { recursive: true, force: true });
		}
	});
});
