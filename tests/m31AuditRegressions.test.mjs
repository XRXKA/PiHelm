import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createTempGitRepo, loadTsModule } from "./helpers.mjs";

const sharedLoaded = loadTsModule("src/main/terminal/SharedTerminalSession.ts");
const coordLoaded = loadTsModule("src/main/terminal/TerminalDeviceCoordinator.ts");
const tmLoaded = loadTsModule("src/main/terminal/TerminalManager.ts");
const wsStoreLoaded = loadTsModule("src/main/workspaces/WorkspaceStore.ts");
const provLoaded = loadTsModule("src/main/workspaces/WorkspaceProvisioner.ts");
const sessStoreLoaded = loadTsModule("src/main/sessions/SessionStore.ts");
const rtLoaded = loadTsModule("src/main/pi/PiRuntimeManager.ts");
const watcherLoaded = loadTsModule("src/main/git/GitRefsWatcher.ts");

const { SharedTerminalSession } = sharedLoaded.mod;
const { canonicalizeHostKey, resolveSshConfigHost } = coordLoaded.mod;
const { TerminalManager } = tmLoaded.mod;
const { WorkspaceStore } = wsStoreLoaded.mod;
const { WorkspaceProvisioner } = provLoaded.mod;
const { SessionStore } = sessStoreLoaded.mod;
const { PiRuntimeManager } = rtLoaded.mod;
const { GitRefsWatcher } = watcherLoaded.mod;

const rtGen1 = { sessionId: "sess-a", agentId: "agent-1", runtimeGeneration: 1 };
const rtGen2 = { sessionId: "sess-a", agentId: "agent-2", runtimeGeneration: 2 };

describe("M3.1 audit regressions", () => {
	it("P0-01: writeHuman rejects stale connectionEpoch", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m31-p001-"));
		const tm = new TerminalManager({
			logRoot,
			mockDeviceScriptPath: join(process.cwd(), "e2e/mock-device-cli.cjs"),
		});
		try {
			const snap = tm.create({
				taskId: "task-1",
				sessionId: "sess-1",
				kind: "mock-device",
				hostAlias: "sim-a",
			});
			const okRes = tm.writeHuman(snap.terminalId, "\r", snap.connectionEpoch);
			assert.equal(okRes.ok, true);

			const staleRes = tm.writeHuman(snap.terminalId, "show version\r", snap.connectionEpoch + 99);
			assert.equal(staleRes.ok, false);
			assert.equal(staleRes.errorCode, "STALE_TERMINAL_EPOCH");
		} finally {
			await tm.disposeAll();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P0-03 & P1-10: runtime restart/stop and task archive revoke terminal grants & block old drafts", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m31-p003-"));
		let liveGen = 1;
		const tm = new TerminalManager({
			logRoot,
			mockDeviceScriptPath: join(process.cwd(), "e2e/mock-device-cli.cjs"),
			isRuntimeAlive: (id) => id.sessionId === "sess-a" && id.runtimeGeneration === liveGen,
			getTaskForSession: (sid) =>
				sid === "sess-a" ? { taskId: "task-a", accessMode: "write" } : { taskId: "task-b", accessMode: "write" },
		});
		try {
			const snap = tm.create({
				taskId: "task-a",
				sessionId: "sess-a",
				kind: "mock-device",
				hostAlias: "sim-gen",
			});
			const g1 = tm.grantAgent({ terminalId: snap.terminalId, runtime: rtGen1, scope: "execute" });
			assert.equal(g1.ok, true);

			const staged = tm.stageDraft(snap.terminalId, "show version");
			assert.equal(staged.ok, true);
			const draftId = staged.data.draftId;

			// Simulate Pi restart to gen 2: gen 1 draft MUST be refused and auto-revoked.
			liveGen = 2;
			const approveRes = await tm.approveDraft(snap.terminalId, draftId, true);
			assert.equal(approveRes.ok, false);
			assert.equal(approveRes.errorCode, "STALE_RUNTIME_GENERATION");
			assert.equal(tm.getSnapshot(snap.terminalId).controller, "human");
			assert.equal(tm.getSnapshot(snap.terminalId).activeDraft, null);

			// Re-grant gen 2, then archive task -> revokeTaskGrants clears grant & draft.
			const g2 = tm.grantAgent({ terminalId: snap.terminalId, runtime: rtGen2, scope: "execute" });
			assert.equal(g2.ok, true);
			assert.equal(tm.stageDraft(snap.terminalId, "show clock").ok, true);
			const revokedCount = tm.revokeTaskGrants("task-a", "task_archived");
			assert.equal(revokedCount, 1);
			assert.equal(tm.getSnapshot(snap.terminalId).controller, "human");
			assert.equal(tm.getSnapshot(snap.terminalId).activeDraft, null);
		} finally {
			await tm.disposeAll();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P0-04: delayed password echo after Enter and 4-chunk multiline PEM never leak", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m31-p004-"));
		const stream = new PassThrough();
		const session = new SharedTerminalSession({
			terminalId: "term-sec",
			taskId: "task-sec",
			hostAlias: "dut-sec",
			account: "admin",
			logRoot,
			postSecretSettleMs: 5000,
		});
		try {
			session.attachStream(stream);
			session.grantAgentControl(rtGen1, "execute");

			// 1. Delayed password echo after Enter
			const secretPass = "SuperSecretLabPass!99";
			stream.emit("data", "Password: ");
			assert.equal(session.privateInputState, "awaiting_secret");
			session.sendHumanInput(`${secretPass}\r`);
			assert.equal(session.privateInputState, "settling_post_secret");

			// Device echoes the password back before emitting auth result/prompt.
			// Note: human typing triggered takeover; even if agent is re-granted during settling, read MUST pause.
			stream.emit("data", `${secretPass}\r\n`);
			const midReadHuman = await session.handleProtocolRequest(rtGen1, {
				op: "read",
				terminalId: "term-sec",
				connectionEpoch: 1,
				afterSeq: 0,
			});
			assert.equal(midReadHuman.ok, false);
			assert.equal(midReadHuman.status, "denied");

			session.grantAgentControl(rtGen1, "observe");
			const midReadSettling = await session.handleProtocolRequest(rtGen1, {
				op: "read",
				terminalId: "term-sec",
				connectionEpoch: 1,
				afterSeq: 0,
			});
			assert.equal(midReadSettling.ok, false);
			assert.equal(midReadSettling.status, "waiting_human_input");

			// Auth result exits settling mode; controller stays human? Wait — if agent was explicitly re-granted above,
			// test a fresh password cycle to prove settling exit never auto-re-grants agent.
			stream.emit("data", "Auth OK\nadmin@dut# ");
			assert.equal(session.privateInputState, "normal");

			// Fresh password cycle without manual re-grant: controller remains human after exiting settling.
			stream.emit("data", "\r\nPassword: ");
			assert.equal(session.privateInputState, "awaiting_secret");
			session.sendHumanInput(`${secretPass}\r`);
			assert.equal(session.privateInputState, "settling_post_secret");
			stream.emit("data", `${secretPass}\r\nAuth OK\nadmin@dut# `);
			assert.equal(session.privateInputState, "normal");
			assert.equal(session.currentController, "human");

			// Re-grant agent and read buffered output — secret MUST NOT appear.
			session.grantAgentControl(rtGen1, "observe");
			const postRead = await session.handleProtocolRequest(rtGen1, {
				op: "read",
				terminalId: "term-sec",
				connectionEpoch: 1,
				afterSeq: 0,
			});
			assert.equal(postRead.ok, true);
			assert.equal(postRead.data.text.includes(secretPass), false);
			assert.match(postRead.data.text, /Auth OK/);

			// 2. Even if device repeats the exact password later, recent-secret scrub masks it.
			stream.emit("data", `echoed again: ${secretPass}\n`);

			// 3. Multiline PEM private key split across 4 arbitrary chunks.
			const pemPart1 = "before-key\n-----BEGIN RSA PR";
			const pemPart2 = "IVATE KEY-----\nMIIEowIBAAKCAQEA_LINE_ONE\n";
			const pemPart3 = "MIIEowIBAAKCAQEA_LINE_TWO\n-----END RSA ";
			const pemPart4 = "PRIVATE KEY-----\nafter-key\n";
			stream.emit("data", pemPart1);
			stream.emit("data", pemPart2);
			stream.emit("data", pemPart3);
			stream.emit("data", pemPart4);

			const pemRead = await session.handleProtocolRequest(rtGen1, {
				op: "read",
				terminalId: "term-sec",
				connectionEpoch: 1,
				afterSeq: 0,
			});
			assert.equal(pemRead.ok, true);
			assert.equal(pemRead.data.text.includes(secretPass), false);
			assert.equal(pemRead.data.text.includes("LINE_ONE"), false);
			assert.equal(pemRead.data.text.includes("LINE_TWO"), false);
			assert.match(pemRead.data.text, /before-key/);
			assert.match(pemRead.data.text, /after-key/);
			assert.match(pemRead.data.text, /\[REDACTED_PRIVATE_KEY\]/);

			await session.flushLogs();
			const paths = session.getCurrentLogPaths();
			const humanLog = readFileSync(paths.humanLogPath, "utf8");
			const jsonlLog = readFileSync(paths.jsonlLogPath, "utf8");
			for (const forbidden of [secretPass, "LINE_ONE", "LINE_TWO"]) {
				assert.equal(humanLog.includes(forbidden), false, `Human log leaked ${forbidden}`);
				assert.equal(jsonlLog.includes(forbidden), false, `JSONL log leaked ${forbidden}`);
			}
		} finally {
			session.dispose();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P0-05: standalone-clone cleanup fails closed on unreachable baseline, extra unmerged branch & bad metadata", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m31-p005-ud-"));
		const cloneDir = createTempGitRepo("p005-clone", "a.txt", "v1\n");
		const wsStore = new WorkspaceStore(userData);
		const prov = new WorkspaceProvisioner(userData, wsStore);
		try {
			await wsStore.load();
			await prov.load();
			const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: cloneDir, encoding: "utf8" }).trim();
			const ws = await wsStore.registerManagedWorkspace({
				name: "CloneCheck",
				rootPath: cloneDir,
				mode: "standalone-clone",
				parentRepoPath: userData,
				baseRef: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
				initialBranch: "main",
				initialHead: head,
				operationId: "op-p005-1",
			});

			// Unreachable baseline MUST refuse cleanup and preserve the directory.
			const badBase = await prov.cleanupWorkspace(ws.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(badBase.ok, false);
			assert.equal(badBase.errorCode, "BASELINE_UNREACHABLE");

			// Valid baseline, but create an extra local branch with an unmerged commit.
			execFileSync("git", ["checkout", "-b", "feature/wip"], { cwd: cloneDir, stdio: "ignore" });
			writeFileSync(join(cloneDir, "wip.txt"), "wip\n", "utf8");
			execFileSync("git", ["add", "wip.txt"], { cwd: cloneDir, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "wip commit"], { cwd: cloneDir, stdio: "ignore" });
			execFileSync("git", ["checkout", "main"], { cwd: cloneDir, stdio: "ignore" });

			await wsStore.removeRegistration(ws.workspaceId);
			const ws2 = await wsStore.registerManagedWorkspace({
				name: "CloneCheck2",
				rootPath: cloneDir,
				mode: "standalone-clone",
				parentRepoPath: userData,
				baseRef: head,
				initialBranch: "main",
				initialHead: head,
				operationId: "op-p005-2",
			});
			const extraBranch = await prov.cleanupWorkspace(ws2.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(extraBranch.ok, false);
			assert.equal(extraBranch.errorCode, "WORKSPACE_UNMERGED_BRANCH");

			// Missing baseline MUST fail closed.
			await wsStore.removeRegistration(ws2.workspaceId);
			const ws3 = await wsStore.registerManagedWorkspace({
				name: "CloneCheck3",
				rootPath: cloneDir,
				mode: "standalone-clone",
				parentRepoPath: userData,
				baseRef: "",
				initialBranch: "main",
				initialHead: "",
				operationId: "op-p005-3",
			});
			const noBase = await prov.cleanupWorkspace(ws3.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(noBase.ok, false);
			assert.equal(noBase.errorCode, "BASELINE_MISSING");
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(cloneDir, { recursive: true, force: true });
		}
	});

	it("P1-01 & P1-02: branch change blocks startSession; validateWorkspace reports live currentDirtyFiles", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m31-p101-ud-"));
		const repo = createTempGitRepo("p101-repo", "base.txt", "hello\n");
		const wsStore = new WorkspaceStore(userData);
		const sessStore = new SessionStore(userData);
		const mockPi = join(process.cwd(), "e2e/mock-pi.cjs");
		const rtMgr = new PiRuntimeManager(wsStore, sessStore, { resolvePath: () => mockPi, createInvocation: (p, a) => ({ command: process.execPath, args: [p, ...a], launchKind: "node-direct" }) }, () => "");
		try {
			const ws = await wsStore.registerWorkspace({ path: repo, name: "BranchGuard" });
			const { session } = await sessStore.createTask({
				workspaceId: ws.workspaceId,
				cwd: ws.rootPath,
				title: "Task Branch",
				initialDirtyCount: 0,
			});

			// P1-02: modify a plain file AFTER registration -> currentDirtyFiles includes it.
			writeFileSync(join(repo, "late-edit.txt"), "dirty\n", "utf8");
			const vDirty = await wsStore.validateWorkspace(ws.workspaceId);
			assert.equal(vDirty.ok, true);
			assert.equal(vDirty.currentDirtyCount, 1);
			assert.deepEqual(vDirty.currentDirtyFiles, ["late-edit.txt"]);

			// P1-01: switch branch -> startSession refuses with WORKSPACE_BRANCH_CHANGED.
			execFileSync("git", ["checkout", "-b", "other-branch"], { cwd: repo, stdio: "ignore" });
			await assert.rejects(
				() => rtMgr.startSession(session.id),
				(err) => err && (err.code === "WORKSPACE_BRANCH_CHANGED" || String(err.message).includes("WORKSPACE_BRANCH_CHANGED")),
			);
		} finally {
			await rtMgr.disposeAll();
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("P1-03 & P1-04: read_only blocks execute/stage_draft and cross-task grant is denied", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m31-p103-"));
		const tm = new TerminalManager({
			logRoot,
			mockDeviceScriptPath: join(process.cwd(), "e2e/mock-device-cli.cjs"),
			getTaskForSession: (sid) => {
				if (sid === "sess-ro") return { taskId: "task-ro", accessMode: "read_only" };
				if (sid === "sess-other") return { taskId: "task-other", accessMode: "write" };
				return undefined;
			},
		});
		try {
			const snap = tm.create({
				taskId: "task-ro",
				sessionId: "sess-ro",
				kind: "mock-device",
				hostAlias: "sim-ro",
			});

			// P1-04: cross-task grant denied
			const cross = tm.grantAgent({
				terminalId: snap.terminalId,
				runtime: { sessionId: "sess-other", agentId: "ag-o", runtimeGeneration: 1 },
				scope: "observe",
			});
			assert.equal(cross.ok, false);
			assert.equal(cross.errorCode, "TERMINAL_TASK_MISMATCH");

			// P1-03: read_only task cannot get execute or stage_draft
			const roExec = tm.grantAgent({
				terminalId: snap.terminalId,
				runtime: { sessionId: "sess-ro", agentId: "ag-r", runtimeGeneration: 1 },
				scope: "execute",
			});
			assert.equal(roExec.ok, false);
			assert.equal(roExec.errorCode, "READ_ONLY_TASK_CANNOT_EXECUTE");

			// read_only task CAN get observe
			const roObs = tm.grantAgent({
				terminalId: snap.terminalId,
				runtime: { sessionId: "sess-ro", agentId: "ag-r", runtimeGeneration: 1 },
				scope: "observe",
			});
			assert.equal(roObs.ok, true);
		} finally {
			await tm.disposeAll();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P1-05 & P1-06: reconnect clears prior epoch replay; 70KB chunk paginates without stall", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m31-p105-"));
		const s1 = new PassThrough();
		const s2 = new PassThrough();
		const session = new SharedTerminalSession({
			terminalId: "term-page",
			taskId: "task-page",
			hostAlias: "dut-page",
			account: "admin",
			logRoot,
		});
		try {
			session.attachStream(s1);
			session.grantAgentControl(rtGen1, "observe");

			// Emit 70KB single chunk
			const bigText = "A".repeat(70 * 1024) + "\n";
			s1.emit("data", bigText);

			let afterSeq = 0;
			let collected = "";
			let pages = 0;
			while (pages < 10) {
				pages += 1;
				const page = await session.handleProtocolRequest(rtGen1, {
					op: "read",
					terminalId: "term-page",
					connectionEpoch: 1,
					afterSeq,
					maxBytes: 64 * 1024,
				});
				assert.equal(page.ok, true);
				assert.ok(page.data.nextSeq > afterSeq, `Cursor stalled at seq=${afterSeq}`);
				collected += page.data.text;
				afterSeq = page.data.nextSeq;
				if (!page.data.truncated) break;
			}
			assert.equal(collected.length, bigText.length);
			assert.equal(pages, 2);

			// P1-05: reconnect resets replay buffer & seq — epoch 2 must NOT see epoch 1's 70KB data.
			const newEpoch = session.reconnect(s2);
			assert.equal(newEpoch, 2);
			session.grantAgentControl(rtGen1, "observe");
			const ep2Read = await session.handleProtocolRequest(rtGen1, {
				op: "read",
				terminalId: "term-page",
				connectionEpoch: 2,
				afterSeq: 0,
			});
			assert.equal(ep2Read.ok, true);
			assert.equal(ep2Read.data.text, "");
			assert.equal(ep2Read.data.nextSeq, 0);
		} finally {
			session.dispose();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P1-08: GitRefsWatcher detects plain working-tree file edit", async () => {
		const repo = createTempGitRepo("p108-repo", "main.txt", "v1\n");
		const hits = [];
		const watcher = new GitRefsWatcher((wsId) => hits.push(wsId), { intervalMs: 60_000, worktreeIntervalMs: 60_000 });
		try {
			watcher.watch("ws-1", repo);
			// Wait for initial async baseline poll to settle.
			await new Promise((r) => setTimeout(r, 200));
			writeFileSync(join(repo, "main.txt"), "v2-modified\n", "utf8");
			const changed = await watcher.pollWorktreeOnce();
			assert.deepEqual(changed, ["ws-1"]);
			assert.deepEqual(hits, ["ws-1"]);
		} finally {
			watcher.dispose();
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("P1-09: SSH config alias resolution merges aliases pointing to the same HostName:Port", () => {
		const cfg = `
Host vm58-primary vm58-alt
  HostName 192.0.2.58
  Port 2222
  User ubuntu
  IdentityFile ~/.ssh/never_read_this

Host vm58-other
  HostName 192.0.2.58
  Port 2222
`;
		const r1 = resolveSshConfigHost("vm58-primary", undefined, cfg);
		const r2 = resolveSshConfigHost("vm58-other", undefined, cfg);
		assert.deepEqual(r1, { canonicalHost: "192.0.2.58", port: 2222 });
		assert.deepEqual(r2, { canonicalHost: "192.0.2.58", port: 2222 });
		assert.equal(canonicalizeHostKey("vm58-primary", undefined, undefined, cfg), "192.0.2.58:2222");
		assert.equal(canonicalizeHostKey("vm58-alt", undefined, undefined, cfg), "192.0.2.58:2222");
		assert.equal(canonicalizeHostKey("vm58-other", undefined, undefined, cfg), "192.0.2.58:2222");
	});

	it("waitForApproval resolves immediately when human approves staged draft", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m31-wait-"));
		const stream = new PassThrough();
		const writes = [];
		const origWrite = stream.write.bind(stream);
		stream.write = (chunk, ...args) => {
			writes.push(String(chunk));
			return origWrite(chunk, ...args);
		};
		const session = new SharedTerminalSession({
			terminalId: "term-wait",
			taskId: "task-wait",
			hostAlias: "dut-wait",
			account: "admin",
			logRoot,
			approvalTimeoutMs: 5_000,
			onDraftStaged: () => {
				setTimeout(() => {
					const draft = session.getActiveDraftSnapshot();
					if (!draft) return;
					const app = session.approveDraft(draft.draftId);
					if (!app) return;
					void session.handleProtocolRequest(rtGen1, {
						op: "execute",
						terminalId: "term-wait",
						connectionEpoch: 1,
						draftId: draft.draftId,
						approvalToken: app.approvalToken,
						commandDigest: app.commandDigest,
					});
				}, 30);
			},
		});
		try {
			session.attachStream(stream);
			session.grantAgentControl(rtGen1, "execute");
			const res = await session.handleProtocolRequest(rtGen1, {
				op: "stage_draft",
				terminalId: "term-wait",
				connectionEpoch: 1,
				command: "echo APPROVED_WAIT_OK",
				waitForApproval: true,
			});
			assert.equal(res.ok, true);
			assert.equal(res.status, "sent");
			assert.equal(res.data.executed, true);
			assert.equal(res.data.executedCommand, "echo APPROVED_WAIT_OK");
			assert.ok(writes.some((w) => w.includes("echo APPROVED_WAIT_OK")));
		} finally {
			session.dispose();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});
});

// Make sure unused import lint isn't triggered; keep mkdirSync clean.
void mkdirSync;
