import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const { SharedTerminalSession } = sharedLoaded.mod;
const { resolveSshTarget, TerminalDeviceCoordinator } = coordLoaded.mod;
const { TerminalManager } = tmLoaded.mod;
const { WorkspaceStore } = wsStoreLoaded.mod;
const { WorkspaceProvisioner } = provLoaded.mod;

const rtGen1 = { sessionId: "sess-a", agentId: "agent-1", runtimeGeneration: 1 };
const rtGenB = { sessionId: "sess-b", agentId: "agent-b", runtimeGeneration: 1 };

function sha256(s) {
	return createHash("sha256").update(s, "utf8").digest("hex");
}

describe("M3.3 third-round audit close-out regressions", () => {
	it("P0-10: approveDraft enforces non-empty draft, exact commandDigest, and connectionEpoch", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m33-p010-"));
		const tm = new TerminalManager({
			logRoot,
			mockDeviceScriptPath: join(process.cwd(), "e2e/mock-device-cli.cjs"),
		});
		try {
			const snap = tm.create({
				taskId: "task-10",
				sessionId: "sess-a",
				kind: "mock-device",
				hostAlias: "sim-10",
			});
			assert.equal(tm.grantAgent({ terminalId: snap.terminalId, runtime: rtGen1, scope: "execute" }).ok, true);
			const staged = tm.stageDraft(snap.terminalId, "show version");
			assert.equal(staged.ok, true);

			// Empty edit MUST be rejected.
			const emptyEdit = tm.editDraft(snap.terminalId, staged.data.draftId, "   ");
			assert.equal(emptyEdit.ok, false);
			assert.equal(emptyEdit.errorCode, "EMPTY_DRAFT");

			// Empty stage MUST be rejected.
			const emptyStage = tm.stageDraft(snap.terminalId, "");
			assert.equal(emptyStage.ok, false);
			assert.equal(emptyStage.errorCode, "EMPTY_DRAFT");

			// Wrong digest MUST be rejected.
			const badDigest = await tm.approveDraft(snap.terminalId, staged.data.draftId, true, {
				expectedCommandDigest: sha256("different command"),
				connectionEpoch: snap.connectionEpoch,
			});
			assert.equal(badDigest.ok, false);
			assert.equal(badDigest.errorCode, "DRAFT_DIGEST_MISMATCH");

			// Wrong epoch MUST be rejected.
			const badEpoch = await tm.approveDraft(snap.terminalId, staged.data.draftId, true, {
				expectedCommandDigest: sha256("show version"),
				connectionEpoch: snap.connectionEpoch + 1,
			});
			assert.equal(badEpoch.ok, false);
			assert.equal(badEpoch.errorCode, "STALE_TERMINAL_EPOCH");

			// Exact digest + epoch succeeds.
			const okApp = await tm.approveDraft(snap.terminalId, staged.data.draftId, true, {
				expectedCommandDigest: sha256("show version"),
				connectionEpoch: snap.connectionEpoch,
			});
			assert.equal(okApp.ok, true);
		} finally {
			await tm.disposeAll();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P0-11: all 17 cross-chunk split positions of token/password/api_key with interleaved reads leak 0/17", async () => {
		const samples = [
			{ field: "token", secret: "SyntheticTok9999", line: "token=SyntheticTok9999\n", keyLen: 5 },
			{ field: "password", secret: "SyntheticPwd9999", line: "password=SyntheticPwd9999\n", keyLen: 8 },
			{ field: "api_key", secret: "SyntheticKey9999", line: "api_key=SyntheticKey9999\n", keyLen: 7 },
		];
		let totalSplits = 0;
		for (const sample of samples) {
			// Split across every interior boundary of the field name (`1..keyLen-1`).
			for (let splitAt = 1; splitAt < sample.keyLen; splitAt += 1) {
				totalSplits += 1;
				const logRoot = mkdtempSync(join(tmpdir(), `pihelm-m33-p011-${sample.field}-${splitAt}-`));
				const stream = new PassThrough();
				const session = new SharedTerminalSession({
					terminalId: "term-p011",
					taskId: "task-p011",
					hostAlias: "dut-p011",
					account: "admin",
					logRoot,
				});
				try {
					session.attachStream(stream);
					session.grantAgentControl(rtGen1, "observe");
					const part1 = sample.line.slice(0, splitAt);
					const part2 = sample.line.slice(splitAt);
					stream.emit("data", part1);
					const midRead = await session.handleProtocolRequest(rtGen1, {
						op: "read",
						terminalId: "term-p011",
						connectionEpoch: 1,
						afterSeq: 0,
					});
					assert.equal(midRead.ok, true);
					assert.equal(midRead.data.text.includes(sample.secret), false);
					assert.equal(midRead.data.text.includes(part1), false, `Split prefix leaked for ${sample.field}@${splitAt}`);

					stream.emit("data", part2);
					const finalRead = await session.handleProtocolRequest(rtGen1, {
						op: "read",
						terminalId: "term-p011",
						connectionEpoch: 1,
						afterSeq: 0,
					});
					assert.equal(finalRead.ok, true);
					assert.equal(finalRead.data.text.includes(sample.secret), false, `Model leaked ${sample.field}@${splitAt}`);
					assert.match(finalRead.data.text, /\[REDACTED\]/);

					await session.flushLogs();
					const paths = session.getCurrentLogPaths();
					const humanLog = readFileSync(paths.humanLogPath, "utf8");
					const jsonlLog = readFileSync(paths.jsonlLogPath, "utf8");
					assert.equal(humanLog.includes(sample.secret), false, `Human log leaked ${sample.field}@${splitAt}`);
					assert.equal(jsonlLog.includes(sample.secret), false, `JSONL log leaked ${sample.field}@${splitAt}`);
				} finally {
					session.dispose();
					rmSync(logRoot, { recursive: true, force: true });
				}
			}
		}
		assert.equal(totalSplits, 17);
	});

	it("P0-12: resolveSshTarget matches OpenSSH port precedence so write lock always matches actual connection", () => {
		const cfg = `
Host alpha
  HostName 192.0.2.1
  Port 2222
  User netops

Host beta
  HostName 192.0.2.1
  Port 22
  User admin
`;
		// 1. Explicit port 22 on both overrides config Port 2222 — BOTH hit 192.0.2.1:22 and share ONE lock!
		const alphaExplicit22 = resolveSshTarget({ host: "alpha", port: 22, sshConfigText: cfg });
		const betaExplicit22 = resolveSshTarget({ host: "beta", port: 22, sshConfigText: cfg });
		assert.equal(alphaExplicit22.deviceIdentity, "192.0.2.1:22");
		assert.equal(betaExplicit22.deviceIdentity, "192.0.2.1:22");
		const coord = new TerminalDeviceCoordinator();
		assert.equal(
			coord.acquireWriteLease({
				canonicalHostKey: alphaExplicit22.deviceIdentity,
				terminalId: "t-a",
				taskId: "task-a",
				runtime: rtGen1,
				mode: "config",
			}).ok,
			true,
		);
		const conflict = coord.acquireWriteLease({
			canonicalHostKey: betaExplicit22.deviceIdentity,
			terminalId: "t-b",
			taskId: "task-b",
			runtime: rtGenB,
			mode: "config",
		});
		assert.equal(conflict.ok, false);
		assert.equal(conflict.errorCode, "DEVICE_WRITE_LOCKED");

		// 2. Omitted port honors SSH config Port (2222 for alpha, 22 for beta) and User.
		const alphaCfg = resolveSshTarget({ host: "alpha", sshConfigText: cfg });
		const betaCfg = resolveSshTarget({ host: "beta", sshConfigText: cfg });
		assert.deepEqual(alphaCfg, {
			inputHost: "alpha",
			hostname: "192.0.2.1",
			port: 2222,
			account: "netops",
			deviceIdentity: "192.0.2.1:2222",
		});
		assert.deepEqual(betaCfg, {
			inputHost: "beta",
			hostname: "192.0.2.1",
			port: 22,
			account: "admin",
			deviceIdentity: "192.0.2.1:22",
		});
	});

	it("P1-15: TerminalManager.close emits onClosed and removes terminal from list", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m33-p115-"));
		const closedIds = [];
		const tm = new TerminalManager({
			logRoot,
			mockDeviceScriptPath: join(process.cwd(), "e2e/mock-device-cli.cjs"),
			callbacks: {
				onClosed: ({ terminalId }) => closedIds.push(terminalId),
			},
		});
		try {
			const snap = tm.create({
				taskId: "task-15",
				sessionId: "sess-a",
				kind: "mock-device",
				hostAlias: "sim-15",
			});
			assert.equal(tm.list().length, 1);
			assert.equal(await tm.close(snap.terminalId), true);
			assert.deepEqual(closedIds, [snap.terminalId]);
			assert.equal(tm.list().length, 0);
		} finally {
			await tm.disposeAll();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P1-16: Agent terminal_read immediately receives device paging prompt --More--", async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pihelm-m33-p116-"));
		const stream = new PassThrough();
		const session = new SharedTerminalSession({
			terminalId: "term-p116",
			taskId: "task-p116",
			hostAlias: "sonic-p116",
			account: "admin",
			logRoot,
		});
		try {
			session.attachStream(stream);
			session.grantAgentControl(rtGen1, "observe");
			stream.emit("data", "interface Ethernet0\r\n mtu 9100\r\n--More--");
			const res = await session.handleProtocolRequest(rtGen1, {
				op: "read",
				terminalId: "term-p116",
				connectionEpoch: 1,
				afterSeq: 0,
			});
			assert.equal(res.ok, true);
			assert.match(res.data.text, /interface Ethernet0/);
			assert.match(res.data.text, /mtu 9100/);
			assert.match(res.data.text, /--More--/);
		} finally {
			session.dispose();
			rmSync(logRoot, { recursive: true, force: true });
		}
	});

	it("P1-18: standalone-clone cleanup surfaces .git/info/exclude ignored files and allows confirmed deletion", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m33-p118-ud-"));
		const cloneDir = createTempGitRepo("p118-clone", "a.txt", "v1\n");
		const wsStore = new WorkspaceStore(userData);
		const prov = new WorkspaceProvisioner(userData, wsStore);
		try {
			await wsStore.load();
			await prov.load();
			const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: cloneDir, encoding: "utf8" }).trim();
			const ws = await wsStore.registerManagedWorkspace({
				name: "CloneIgnored",
				rootPath: cloneDir,
				mode: "standalone-clone",
				parentRepoPath: userData,
				baseRef: head,
				initialBranch: "main",
				initialHead: head,
				operationId: "op-p118-1",
			});

			mkdirSync(join(cloneDir, ".git", "info"), { recursive: true });
			writeFileSync(join(cloneDir, ".git", "info", "exclude"), "local-notes.secret\n", "utf8");
			writeFileSync(join(cloneDir, "local-notes.secret"), "keep me\n", "utf8");

			const refused = await prov.cleanupWorkspace(ws.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(refused.ok, false);
			assert.equal(refused.errorCode, "WORKSPACE_HAS_IGNORED_FILES");
			assert.equal(refused.ignoredFiles.count, 1);
			assert.deepEqual(refused.ignoredFiles.sample, ["local-notes.secret"]);
			assert.equal(existsSync(cloneDir), true);

			const allowed = await prov.cleanupWorkspace(ws.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
				allowIgnoredFiles: true,
			});
			assert.equal(allowed.ok, true);
			assert.equal(existsSync(cloneDir), false);
		} finally {
			rmSync(userData, { recursive: true, force: true });
			if (existsSync(cloneDir)) rmSync(cloneDir, { recursive: true, force: true });
		}
	});
});
