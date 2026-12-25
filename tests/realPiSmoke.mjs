import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function waitFor(pred, timeoutMs = 60_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 80));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for real Pi condition`);
}

async function main() {
	const userData = mkdtempSync(join(tmpdir(), "pihelm-real-pi-ud-"));
	const repo = createTempGitRepo("real-pi", "README.md", "# Real Pi Smoke\n");
	const locator = new PiLocator();
	let manager = null;

	try {
		const probe = await locator.probe("");
		console.log("PROBE:", JSON.stringify({
			ok: probe.ok,
			resolvedPath: probe.resolvedPath,
			launchKind: probe.launchKind,
			version: probe.version,
			modelCount: probe.models.length,
			firstModel: probe.models[0] ?? null,
			error: probe.error ?? null,
		}));
		assert.equal(probe.ok, true, probe.error || "pi probe failed");
		assert.match(probe.version ?? "", /^1\.11\./);
		assert.equal(probe.launchKind, "node-direct");
		assert.ok(probe.models.length > 0, "Expected at least one model from pi --list-models");
		assert.equal(typeof probe.models[0].context, "number", "Expected numeric parsed context");

		const invocation = locator.createInvocation(probe.resolvedPath, ["--version"]);
		console.log("INVOCATION:", JSON.stringify({
			command: invocation.command,
			launchKind: invocation.launchKind,
			usesElectronRunAsNode: Boolean(invocation.envPatch?.ELECTRON_RUN_AS_NODE),
		}));

		const wsStore = new WorkspaceStore(userData);
		const sessStore = new SessionStore(userData);
		const ws = await wsStore.registerWorkspace({ path: repo, name: "RealPiRepo" });
		const { session } = await sessStore.createTask({
			workspaceId: ws.workspaceId,
			cwd: ws.rootPath,
			title: "Real Pi 1.11 Smoke",
			initialDirtyCount: 0,
		});

		const events = [];
		manager = new PiRuntimeManager(wsStore, sessStore, locator, () => "", {
			onEvent: (env) => {
				events.push(env);
				if (env.eventType === "error" || env.eventType === "protocol_error") {
					console.error("EVENT_ERROR:", env.eventType, env.error);
				}
			},
		});

		const startT0 = Date.now();
		const rt1 = await manager.startSession(session.id);
		const startupMs = Date.now() - startT0;
		assert.equal(rt1.runtimeGeneration, 1);
		console.log("STARTED:", JSON.stringify({
			startupMs,
			runtimeGeneration: rt1.runtimeGeneration,
			model: rt1.model ?? null,
			sessionFile: rt1.sessionFile ?? null,
			pid: rt1.pid ?? null,
		}));

		const promptT0 = Date.now();
		const sendRes = await manager.sendPrompt(
			{ sessionId: rt1.sessionId, agentId: rt1.agentId, runtimeGeneration: rt1.runtimeGeneration },
			"Reply with exactly PIHELM_REAL_OK and nothing else. Do not call any tools.",
		);
		assert.equal(sendRes.ok, true, sendRes.error || "sendPrompt failed");

		await waitFor(
			() =>
				events.some((e) => e.eventType === "agent_end" || e.eventType === "agent_settled") ||
				events.some((e) => e.eventType === "error"),
			60_000,
		);
		const replyMs = Date.now() - promptT0;

		const errorEvent = events.find((e) => e.eventType === "error");
		if (errorEvent) {
			throw new Error(`Real Pi emitted error event: ${errorEvent.error}`);
		}

		const deltaCount = events.filter((e) => e.eventType === "message_delta").length;
		const assistantEnds = events.filter((e) => e.eventType === "message_end" && e.role === "assistant");
		const combinedText = assistantEnds.map((e) => e.text ?? "").join("\n");
		const eventTypes = Array.from(new Set(events.map((e) => e.eventType)));
		console.log("REPLY:", JSON.stringify({
			replyMs,
			deltaCount,
			eventTypes,
			assistantText: combinedText.slice(0, 200),
		}));
		assert.ok(deltaCount > 0, "Expected at least one message_delta streaming chunk");
		assert.match(combinedText, /PIHELM_REAL_OK/);

		// Allow lazy post-turn sessionFile sync if needed.
		await waitFor(() => Boolean(sessStore.getSession(session.id)?.sessionFile), 5_000);
		const sessionFile = sessStore.getSession(session.id).sessionFile;

		const rt2 = await manager.restartSession(session.id);
		assert.equal(rt2.runtimeGeneration, 2);
		assert.notEqual(rt2.agentId, rt1.agentId);

		const history = await readPiSessionHistory(sessionFile, ws.rootPath);
		assert.equal(history.ok, true, history.error || "history load failed");
		assert.ok(
			history.messages.some((m) => m.role === "assistant" && m.text.includes("PIHELM_REAL_OK")),
			"Expected PIHELM_REAL_OK in restored native JSONL history",
		);
		console.log("RESTART_HISTORY:", JSON.stringify({
			runtimeGeneration: rt2.runtimeGeneration,
			sessionFile,
			headerCwd: history.headerCwd ?? null,
			messageCount: history.messages.length,
		}));

		const pid1 = rt1.pid;
		const pid2 = rt2.pid;
		await manager.disposeAll();
		manager = null;
		await new Promise((r) => setTimeout(r, 250));
		assert.equal(isProcessAlive(pid1), false, `Old Pi process ${pid1} still alive`);
		assert.equal(isProcessAlive(pid2), false, `New Pi process ${pid2} still alive`);
		console.log("DISPOSED: clean exit, zero live Pi processes");
	} finally {
		if (manager) {
			await manager.disposeAll().catch(() => {});
		}
		rmSync(userData, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error("REAL_PI_SMOKE_FAILED:", err);
	process.exit(1);
});
