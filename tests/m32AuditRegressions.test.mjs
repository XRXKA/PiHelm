import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createTempGitRepo, loadTsModule } from "./helpers.mjs";

const sharedLoaded = loadTsModule("src/main/terminal/SharedTerminalSession.ts");
const tmLoaded = loadTsModule("src/main/terminal/TerminalManager.ts");
const wsStoreLoaded = loadTsModule("src/main/workspaces/WorkspaceStore.ts");
const provLoaded = loadTsModule("src/main/workspaces/WorkspaceProvisioner.ts");
const sessStoreLoaded = loadTsModule("src/main/sessions/SessionStore.ts");
const rtLoaded = loadTsModule("src/main/pi/PiRuntimeManager.ts");
const watcherLoaded = loadTsModule("src/main/git/GitRefsWatcher.ts");

const { SharedTerminalSession } = sharedLoaded.mod;
const { TerminalManager } = tmLoaded.mod;
const { WorkspaceStore } = wsStoreLoaded.mod;
const { WorkspaceProvisioner } = provLoaded.mod;
const { SessionStore } = sessStoreLoaded.mod;
const { PiRuntimeManager } = rtLoaded.mod;
const { GitRefsWatcher } = watcherLoaded.mod;

const rtGen1 = { sessionId: "sess-a", agentId: "agent-1", runtimeGeneration: 1 };

describe("M3.2 second-round audit regressions", () => {
	it("P0-07: agent abort cancels pending draft and approval timeout invalidates draft", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m32-p007-"));
		const stream = new PassThrough();
		const session = new SharedTerminalSession({
			terminalId: "term-p007",
			taskId: "task-p007",
			hostAlias: "dut-p007",
			account: "admin",
			logRoot,
			approvalTimeoutMs: 120,
		});
		try {
			session.attachStream(stream);
			session.grantAgentControl(rtGen1, "execute");

			// 1. Agent abort cancels pending draft so subsequent approve fails.
			const waitPromise1 = session.handleProtocolRequest(rtGen1, {
				op: "stage_draft",
				terminalId: "term-p007",
				connectionEpoch: 1,
				command: "show version",
				waitForApproval: true,
			});
			const draft1 = session.getActiveDraftSnapshot();
			assert.ok(draft1);
			assert.equal(session.cancelPendingDraftsForRuntime(rtGen1, "agent_aborted"), true);
			const res1 = await waitPromise1;
			assert.equal(res1.ok, false);
			assert.equal(res1.status, "cancelled");
			assert.equal(session.getActiveDraftSnapshot(), null);
			assert.equal(session.approveDraft(draft1.draftId), null);

			// 2. Approval timeout invalidates draft so subsequent approve fails.
			const waitPromise2 = session.handleProtocolRequest(rtGen1, {
				op: "stage_draft",
				terminalId: "term-p007",
				connectionEpoch: 1,
				command: "show clock",
				waitForApproval: true,
			});
			const draft2 = session.getActiveDraftSnapshot();
			assert.ok(draft2);
			const res2 = await waitPromise2;
			assert.equal(res2.ok, false);
			assert.equal(res2.status, "unknown");
			assert.equal(session.getActiveDraftSnapshot(), null);
			assert.equal(session.approveDraft(draft2.draftId), null);
		} finally {
			session.dispose();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P0-08: mid-PEM read leaks nothing, edited draft secret is redacted to Pi, and state callback fires before raw output", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m32-p008-"));
		const stream = new PassThrough();
		const callOrder = [];
		const session = new SharedTerminalSession({
			terminalId: "term-p008",
			taskId: "task-p008",
			hostAlias: "dut-p008",
			account: "admin",
			logRoot,
			approvalTimeoutMs: 5_000,
			onStateChanged: () => {
				callOrder.push(`state:${session.isWaitingHumanInput}`);
			},
		});
		try {
			session.attachStream(stream, (raw) => {
				callOrder.push(`raw:${JSON.stringify(raw)}`);
			});
			session.grantAgentControl(rtGen1, "execute");

			// 1. Interleaved agent read mid-PEM-header MUST NOT leak header or body into model or logs.
			stream.emit("data", "before-pem\n-----BEGIN RSA PR");
			const midRead = await session.handleProtocolRequest(rtGen1, {
				op: "read",
				terminalId: "term-p008",
				connectionEpoch: 1,
				afterSeq: 0,
			});
			assert.equal(midRead.ok, true);
			assert.equal(midRead.data.text.includes("BEGIN RSA"), false);
			stream.emit("data", "IVATE KEY-----\nMIIE_SECRET_BODY_ABC\n-----END RSA PRIVATE KEY-----\nafter-pem\n");
			const afterPem = await session.handleProtocolRequest(rtGen1, {
				op: "read",
				terminalId: "term-p008",
				connectionEpoch: 1,
				afterSeq: 0,
			});
			assert.equal(afterPem.ok, true);
			assert.equal(afterPem.data.text.includes("MIIE_SECRET_BODY_ABC"), false);
			assert.match(afterPem.data.text, /before-pem/);
			assert.match(afterPem.data.text, /after-pem/);

			// 2. Human-edited command containing synthetic secret MUST return redacted executedCommand to Pi.
			const secretToken = "sk-EditedSecretValue9876543210";
			const waitPromise = session.handleProtocolRequest(rtGen1, {
				op: "stage_draft",
				terminalId: "term-p008",
				connectionEpoch: 1,
				command: "echo safe",
				waitForApproval: true,
			});
			const draft = session.getActiveDraftSnapshot();
			assert.ok(draft);
			assert.equal(session.editDraftByHuman(draft.draftId, `echo token=${secretToken}`), true);
			const approval = session.approveDraft(draft.draftId);
			assert.ok(approval);
			const execRes = await session.handleProtocolRequest(rtGen1, {
				op: "execute",
				terminalId: "term-p008",
				connectionEpoch: 1,
				draftId: draft.draftId,
				approvalToken: approval.approvalToken,
				commandDigest: approval.commandDigest,
			});
			assert.equal(execRes.ok, true);
			const waiterRes = await waitPromise;
			assert.equal(waiterRes.ok, true);
			assert.equal(waiterRes.data.executedCommand.includes(secretToken), false);
			assert.match(waiterRes.data.executedCommand, /\[REDACTED\]/);

			// 3. onStateChanged fires BEFORE onRawOutput when password prompt appears.
			callOrder.length = 0;
			stream.emit("data", "\r\nPassword: ");
			assert.equal(session.isWaitingHumanInput, true);
			assert.equal(callOrder[0], "state:true");
			assert.equal(callOrder[1], 'raw:"\\r\\nPassword: "');

			// Exiting settling emits state:false BEFORE raw output too.
			session.sendHumanInput("MyPass!123\r");
			callOrder.length = 0;
			stream.emit("data", "Auth OK\nadmin@dut# ");
			assert.equal(session.isWaitingHumanInput, false);
			assert.equal(callOrder[0], "state:false");

			await session.flushLogs();
			const paths = session.getCurrentLogPaths();
			const humanLog = readFileSync(paths.humanLogPath, "utf8");
			const jsonlLog = readFileSync(paths.jsonlLogPath, "utf8");
			assert.equal(humanLog.includes("MIIE_SECRET_BODY_ABC"), false);
			assert.equal(jsonlLog.includes("MIIE_SECRET_BODY_ABC"), false);
			assert.equal(humanLog.includes(secretToken), false);
			assert.equal(jsonlLog.includes(secretToken), false);
		} finally {
			session.dispose();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P0-09: standalone-clone cleanup refuses stash, hidden untracked files, linked worktrees, and changed gitCommonDir", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m32-p009-ud-"));
		const cloneDir = createTempGitRepo("p009-clone", "a.txt", "v1\n");
		const linkedWtDir = join(tmpdir(), `pihelm-m32-linked-${Date.now()}`);
		const wsStore = new WorkspaceStore(userData);
		const prov = new WorkspaceProvisioner(userData, wsStore);
		try {
			await wsStore.load();
			await prov.load();
			const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: cloneDir, encoding: "utf8" }).trim();
			const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: cloneDir, encoding: "utf8" }).trim();
			const absCommonDir = join(cloneDir, commonDir);

			const ws = await wsStore.registerManagedWorkspace({
				name: "CloneP009",
				rootPath: cloneDir,
				mode: "standalone-clone",
				parentRepoPath: userData,
				baseRef: head,
				gitCommonDir: absCommonDir,
				initialBranch: "main",
				initialHead: head,
				operationId: "op-p009-1",
			});

			// 1. Git config hides untracked files (`status.showUntrackedFiles=no`), actual untracked file exists.
			execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: cloneDir, stdio: "ignore" });
			writeFileSync(join(cloneDir, "hidden-new.txt"), "unsaved\n", "utf8");
			const hiddenRes = await prov.cleanupWorkspace(ws.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(hiddenRes.ok, false);
			assert.equal(hiddenRes.errorCode, "WORKSPACE_DIRTY");
			rmSync(join(cloneDir, "hidden-new.txt"));
			execFileSync("git", ["config", "--unset", "status.showUntrackedFiles"], { cwd: cloneDir, stdio: "ignore" });

			// 2. Local Git stash entry exists.
			writeFileSync(join(cloneDir, "a.txt"), "stashed-change\n", "utf8");
			execFileSync("git", ["stash", "push", "-m", "my-wip"], { cwd: cloneDir, stdio: "ignore" });
			const stashRes = await prov.cleanupWorkspace(ws.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(stashRes.ok, false);
			assert.equal(stashRes.errorCode, "WORKSPACE_HAS_STASH");
			execFileSync("git", ["stash", "drop"], { cwd: cloneDir, stdio: "ignore" });

			// 3. Linked worktree exists on the standalone clone.
			execFileSync("git", ["worktree", "add", "-b", "wt-linked", linkedWtDir, head], { cwd: cloneDir, stdio: "ignore" });
			const wtRes = await prov.cleanupWorkspace(ws.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(wtRes.ok, false);
			assert.equal(wtRes.errorCode, "WORKSPACE_HAS_LINKED_WORKTREES");
			execFileSync("git", ["worktree", "remove", "--force", linkedWtDir], { cwd: cloneDir, stdio: "ignore" });

			// 4. Recorded gitCommonDir mismatch.
			await wsStore.removeRegistration(ws.workspaceId);
			const wsBadMeta = await wsStore.registerManagedWorkspace({
				name: "CloneP009BadMeta",
				rootPath: cloneDir,
				mode: "standalone-clone",
				parentRepoPath: userData,
				baseRef: head,
				gitCommonDir: join(cloneDir, ".git-wrong-dir"),
				initialBranch: "main",
				initialHead: head,
				operationId: "op-p009-2",
			});
			const metaRes = await prov.cleanupWorkspace(wsBadMeta.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(metaRes.ok, false);
			assert.equal(metaRes.errorCode, "GIT_METADATA_MISMATCH");
			assert.equal(existsSync(cloneDir), true);
		} finally {
			if (existsSync(linkedWtDir)) rmSync(linkedWtDir, { recursive: true, force: true });
			rmSync(userData, { recursive: true, force: true });
			rmSync(cloneDir, { recursive: true, force: true });
		}
	});

	it("P1-11: GitRefsWatcher detects repeated edits to an already-modified file with identical byte length", async () => {
		const repo = createTempGitRepo("p111-repo", "common.txt", "base-000\n");
		const hits = [];
		const watcher = new GitRefsWatcher((wsId) => hits.push(wsId), { intervalMs: 60_000, worktreeIntervalMs: 60_000 });
		try {
			watcher.watch("ws-1", repo);
			await watcher.pollWorktreeOnce();

			writeFileSync(join(repo, "common.txt"), "edit-111\n", "utf8");
			const first = await watcher.pollWorktreeOnce();
			assert.deepEqual(first, ["ws-1"]);

			// Same status `M`, exact same byte length (9 bytes), different content!
			writeFileSync(join(repo, "common.txt"), "edit-222\n", "utf8");
			const second = await watcher.pollWorktreeOnce();
			assert.deepEqual(second, ["ws-1"]);
			assert.equal(hits.length, 2);
		} finally {
			watcher.dispose();
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("P1-12: lossless pagination with afterSeq + afterOffset across small maxBytes (1024 and 300)", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m32-p112-"));
		const stream = new PassThrough();
		const session = new SharedTerminalSession({
			terminalId: "term-p112",
			taskId: "task-p112",
			hostAlias: "dut-p112",
			account: "admin",
			logRoot,
		});
		try {
			session.attachStream(stream);
			session.grantAgentControl(rtGen1, "observe");

			const payload =
				Array.from({ length: 100 }, (_, i) => `${String(i).padStart(3, "0")}:${"X".repeat(55)}`).join("\n") + "\n";
			const payloadBytes = Buffer.byteLength(payload, "utf8");
			assert.ok(payloadBytes > 5900);
			stream.emit("data", payload);

			for (const pageSize of [1024, 300]) {
				let afterSeq = 0;
				let afterOffset = 0;
				let rebuilt = "";
				let pages = 0;
				while (pages < 100) {
					pages += 1;
					const res = await session.handleProtocolRequest(rtGen1, {
						op: "read",
						terminalId: "term-p112",
						connectionEpoch: 1,
						afterSeq,
						afterOffset,
						maxBytes: pageSize,
					});
					assert.equal(res.ok, true);
					rebuilt += res.data.text;
					afterSeq = res.data.nextSeq;
					afterOffset = res.data.nextOffset ?? 0;
					if (!res.data.truncated) break;
				}
				assert.equal(rebuilt, payload, `Lossless rebuild mismatch for maxBytes=${pageSize}`);
			}
		} finally {
			session.dispose();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P1-13: slow log sink + immediate reconnect keeps epoch 1 and epoch 2 logs strictly separated", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m32-p113-"));
		const writtenByFile = new Map();
		const slowSink = {
			async append(filePath, data) {
				await new Promise((r) => setTimeout(r, 15));
				writtenByFile.set(filePath, (writtenByFile.get(filePath) ?? "") + data);
			},
			async size(filePath) {
				return Buffer.byteLength(writtenByFile.get(filePath) ?? "", "utf8");
			},
		};
		const s1 = new PassThrough();
		const s2 = new PassThrough();
		const session = new SharedTerminalSession({
			terminalId: "term-p113",
			taskId: "task-p113",
			hostAlias: "dut-p113",
			account: "admin",
			logRoot,
			logSink: slowSink,
		});
		try {
			session.attachStream(s1);
			s1.emit("data", "epoch-one-line-1\n");
			s1.emit("data", "epoch-one-line-2\n");
			// Reconnect immediately BEFORE slowSink finishes flushing epoch 1 writes!
			const epoch2 = session.reconnect(s2);
			assert.equal(epoch2, 2);
			s2.emit("data", "epoch-two-line-1\n");
			await session.flushLogs();

			const entries = Array.from(writtenByFile.entries()).filter(([p]) => p.endsWith(".jsonl"));
			assert.equal(entries.length, 2, `Expected 2 distinct epoch JSONL files, got ${entries.length}`);
			for (const [filePath, body] of entries) {
				const lines = body.trim().split("\n").map((l) => JSON.parse(l));
				if (filePath.includes("_1.jsonl")) {
					assert.ok(lines.every((l) => l.connectionEpoch === 1), `Non-epoch-1 line leaked into ${filePath}`);
				} else if (filePath.includes("_2.jsonl")) {
					assert.ok(lines.every((l) => l.connectionEpoch === 2), `Non-epoch-2 line leaked into ${filePath}`);
				} else {
					assert.fail(`Unexpected log file path: ${filePath}`);
				}
			}
			// Ensure no stray dirs left behind
			assert.ok(readdirSync(logRoot).length >= 1);
		} finally {
			session.dispose();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P1-14: startSession refuses archived tasks with TASK_ARCHIVED", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m32-p114-ud-"));
		const repo = createTempGitRepo("p114-repo", "a.txt", "hello\n");
		const wsStore = new WorkspaceStore(userData);
		const sessStore = new SessionStore(userData);
		const mockPi = join(process.cwd(), "e2e/mock-pi.cjs");
		const rtMgr = new PiRuntimeManager(
			wsStore,
			sessStore,
			{ resolvePath: () => mockPi, createInvocation: (p, a) => ({ command: process.execPath, args: [p, ...a], launchKind: "node-direct" }) },
			() => "",
		);
		try {
			const ws = await wsStore.registerWorkspace({ path: repo, name: "ArchiveGuard" });
			const { task, session } = await sessStore.createTask({
				workspaceId: ws.workspaceId,
				cwd: ws.rootPath,
				title: "Archived Task",
				initialDirtyCount: 0,
			});
			await sessStore.archiveTask(task.taskId);
			await assert.rejects(
				() => rtMgr.startSession(session.id),
				(err) => err && (err.code === "TASK_ARCHIVED" || String(err.message).includes("TASK_ARCHIVED")),
			);
		} finally {
			await rtMgr.disposeAll();
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("TerminalManager.cancelRuntimeDrafts clears pending drafts on abort", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m32-abort-tm-"));
		const tm = new TerminalManager({
			logRoot,
			mockDeviceScriptPath: join(process.cwd(), "e2e/mock-device-cli.cjs"),
		});
		try {
			const snap = tm.create({
				taskId: "task-ab",
				sessionId: "sess-a",
				kind: "mock-device",
				hostAlias: "sim-ab",
			});
			assert.equal(tm.grantAgent({ terminalId: snap.terminalId, runtime: rtGen1, scope: "execute" }).ok, true);
			const staged = tm.stageDraft(snap.terminalId, "show version");
			assert.equal(staged.ok, true);
			assert.equal(tm.cancelRuntimeDrafts(rtGen1, "agent_aborted"), 1);
			assert.equal(tm.getSnapshot(snap.terminalId).activeDraft, null);
			const appRes = await tm.approveDraft(snap.terminalId, staged.data.draftId, true);
			assert.equal(appRes.ok, false);
		} finally {
			await tm.disposeAll();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});
});
