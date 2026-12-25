import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { createTempGitRepo, loadTsModule } from "./helpers.mjs";

const policyLoaded = loadTsModule("src/shared/workspacePolicy.ts");
const wsLoaded = loadTsModule("src/main/workspaces/WorkspaceStore.ts");
const provLoaded = loadTsModule("src/main/workspaces/WorkspaceProvisioner.ts");
const sessLoaded = loadTsModule("src/main/sessions/SessionStore.ts");
const gitRevLoaded = loadTsModule("src/main/git/GitReviewService.ts");
const gitWatchLoaded = loadTsModule("src/main/git/GitRefsWatcher.ts");

const { usesStandaloneClonePolicy, worktreeSlugify, sanitizeBranchInput } = policyLoaded.mod;
const { WorkspaceStore } = wsLoaded.mod;
const { WorkspaceProvisioner } = provLoaded.mod;
const { SessionStore } = sessLoaded.mod;
const { GitReviewService } = gitRevLoaded.mod;
const { GitRefsWatcher } = gitWatchLoaded.mod;

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("M2 workspace policy, provisioning & cleanup guards", () => {
	it("enforces standalone clone policy for ason-cli / ext-docs and slugifies safely", () => {
		assert.equal(usesStandaloneClonePolicy({ name: "ason-cli" }), true);
		assert.equal(usesStandaloneClonePolicy({ path: "D:\\repos\\ext-docs" }), true);
		assert.equal(usesStandaloneClonePolicy({ path: "D:\\repos\\ason-cli-ASON-1008-fix" }), true);
		assert.equal(usesStandaloneClonePolicy({ name: "PiHelm" }), false);

		assert.equal(worktreeSlugify("dev/ASON-1008 fix..lock"), "dev-ASON-1008-fix.lock".replace(/\.lock$/, "-lock"));
		assert.equal(sanitizeBranchInput("bugfix/ASON-750"), "bugfix/ASON-750");
		assert.equal(sanitizeBranchInput("bad..branch"), "");
		assert.equal(sanitizeBranchInput("HEAD"), "");
	});

	it("refuses worktree on ason-cli and creates independent standalone clone", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m2-policy-ud-"));
		const parent = mkdtempSync(join(tmpdir(), "pihelm-m2-ason-"));
		const sourceRepo = join(parent, "ason-cli");
		const cloneTarget = join(parent, "ason-cli-ASON-1008-test");
		try {
			execFileSync("git", ["init", "-b", "main", sourceRepo], { stdio: "ignore" });
			git(sourceRepo, "config", "user.email", "t@pihelm.local");
			git(sourceRepo, "config", "user.name", "PiHelm Test");
			writeFileSync(join(sourceRepo, "f.txt"), "v1\n", "utf8");
			git(sourceRepo, "add", "f.txt");
			git(sourceRepo, "commit", "-m", "v1");

			const wsStore = new WorkspaceStore(userData);
			const provisioner = new WorkspaceProvisioner(userData, wsStore);

			await assert.rejects(
				() =>
					provisioner.provision({
						operationId: "op-refused-wt",
						mode: "worktree",
						sourceRepoPath: sourceRepo,
						branch: "bugfix/ASON-1008",
					}),
				(err) => err && err.code === "STANDALONE_CLONE_REQUIRED",
			);

			const cloned = await provisioner.provision({
				operationId: "op-clone-ok",
				mode: "standalone-clone",
				sourceRepoPath: sourceRepo,
				branch: "bugfix/ASON-1008",
				targetDir: cloneTarget,
			});
			assert.equal(cloned.mode, "standalone-clone");
			assert.equal(cloned.createdByPiHelm, true);
			assert.equal(cloned.initialBranch, "bugfix/ASON-1008");
			assert.ok(cloned.gitCommonDir.toLowerCase().startsWith(cloned.rootPath.toLowerCase()));

			// Idempotent replay with same operationId returns the same workspace.
			const replay = await provisioner.provision({
				operationId: "op-clone-ok",
				mode: "standalone-clone",
				sourceRepoPath: sourceRepo,
				branch: "bugfix/ASON-1008",
				targetDir: cloneTarget,
			});
			assert.equal(replay.workspaceId, cloned.workspaceId);

			// Cleanup refuses dirty clone, succeeds when clean.
			writeFileSync(join(cloneTarget, "dirty.txt"), "temp\n", "utf8");
			const dirtyCleanup = await provisioner.cleanupWorkspace(cloned.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(dirtyCleanup.ok, false);
			assert.equal(dirtyCleanup.errorCode, "WORKSPACE_DIRTY");

			rmSync(join(cloneTarget, "dirty.txt"), { force: true });
			const okCleanup = await provisioner.cleanupWorkspace(cloned.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(okCleanup.ok, true);
			assert.equal(existsSync(cloneTarget), false);
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(parent, { recursive: true, force: true });
		}
	});

	it("creates worktree from explicit older baseRef, enforces cleanup guards, and reconciles crash journal", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m2-wt-ud-"));
		const sourceRepo = createTempGitRepo("wt-src", "app.txt", "base-v1\n");
		const baseCommit = git(sourceRepo, "rev-parse", "HEAD");
		writeFileSync(join(sourceRepo, "app.txt"), "head-v2\n", "utf8");
		git(sourceRepo, "add", "app.txt");
		git(sourceRepo, "commit", "-m", "v2");

		const wtTarget = join(tmpdir(), `pihelm-wt-target-${Date.now()}`);
		try {
			const wsStore = new WorkspaceStore(userData);
			const existingWs = await wsStore.registerWorkspace({ path: sourceRepo, name: "MainRepo" });
			const provisioner = new WorkspaceProvisioner(userData, wsStore);

			// Never auto-delete existing user-registered directories.
			const refuseExisting = await provisioner.cleanupWorkspace(existingWs.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(refuseExisting.ok, false);
			assert.equal(refuseExisting.errorCode, "EXISTING_WORKSPACE_PROTECTED");

			// Create worktree anchored at older commit baseCommit (NOT HEAD v2).
			const wt = await provisioner.provision({
				operationId: "op-wt-old-base",
				mode: "worktree",
				sourceRepoPath: sourceRepo,
				branch: "dev/old-base",
				baseRef: baseCommit,
				targetDir: wtTarget,
			});
			assert.equal(readFileSync(join(wt.rootPath, "app.txt"), "utf8").replace(/\r\n/g, "\n"), "base-v1\n");
			assert.equal(wt.initialHead, baseCommit);

			// Commit inside worktree -> cleanup refuses due to unmerged commits.
			writeFileSync(join(wt.rootPath, "app.txt"), "wt-commit\n", "utf8");
			git(wt.rootPath, "add", "app.txt");
			git(wt.rootPath, "commit", "-m", "wt change");
			const refuseUnmerged = await provisioner.cleanupWorkspace(wt.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(refuseUnmerged.ok, false);
			assert.equal(refuseUnmerged.errorCode, "WORKSPACE_UNMERGED_COMMITS");

			// Reset worktree back to baseCommit cleanly and verify cleanup succeeds.
			git(wt.rootPath, "reset", "--hard", baseCommit);
			const cleaned = await provisioner.cleanupWorkspace(wt.workspaceId, {
				confirmed: true,
				hasActiveRuntime: false,
				hasActiveTasks: false,
			});
			assert.equal(cleaned.ok, true);
			assert.equal(existsSync(wtTarget), false);

			// Simulate leftover pending journal entry pointing at an existing valid repo.
			const journalPath = join(userData, "workspace-provisioning.json");
			writeFileSync(
				journalPath,
				JSON.stringify([
					{
						operationId: "op-crash",
						mode: "worktree",
						sourceRepoPath: sourceRepo,
						targetPath: sourceRepo,
						branch: "main",
						baseRef: baseCommit,
						status: "pending",
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
					},
				]),
				"utf8",
			);
			const prov2 = new WorkspaceProvisioner(userData, wsStore);
			await prov2.load();
			const reconciled = await prov2.reconcileJournalOnStartup();
			assert.equal(reconciled, 1);
			assert.equal(prov2.listJournal()[0].status, "ready");
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(sourceRepo, { recursive: true, force: true });
			if (existsSync(wtTarget)) rmSync(wtTarget, { recursive: true, force: true });
		}
	});
});

describe("M2 write occupancy, PH-01 isolation & PH-02 cumulative Git review", () => {
	it("enforces single write task per workspace while allowing read_only tasks", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m2-occ-"));
		const repo = createTempGitRepo("occ");
		try {
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const ws = await wsStore.registerWorkspace({ path: repo, name: "OccRepo" });
			const first = await sessStore.createTask({
				workspaceId: ws.workspaceId,
				cwd: ws.rootPath,
				title: "Writer 1",
				accessMode: "write",
				initialDirtyCount: 0,
			});
			await assert.rejects(
				() =>
					sessStore.createTask({
						workspaceId: ws.workspaceId,
						cwd: ws.rootPath,
						title: "Writer 2",
						accessMode: "write",
						initialDirtyCount: 0,
					}),
				(err) => err && err.code === "WORKSPACE_WRITE_OCCUPIED",
			);

			const ro = await sessStore.createTask({
				workspaceId: ws.workspaceId,
				cwd: ws.rootPath,
				title: "Reviewer",
				accessMode: "read_only",
				initialDirtyCount: 0,
			});
			assert.equal(ro.task.accessMode, "read_only");

			await sessStore.archiveTask(first.task.taskId);
			const second = await sessStore.createTask({
				workspaceId: ws.workspaceId,
				cwd: ws.rootPath,
				title: "Writer 2 after archive",
				accessMode: "write",
				initialDirtyCount: 0,
			});
			assert.equal(second.task.accessMode, "write");
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("PH-01/PH-02: isolates identical filenames across dirs, tags pre-existing edits, keeps committed diffs, handles truncation & unreachable baseline", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m2-git-"));
		const repoA = createTempGitRepo("git-a", "shared.txt", "base-a\n");
		const repoB = createTempGitRepo("git-b", "shared.txt", "base-b\n");
		try {
			// Pre-existing dirty file in repoA BEFORE registering/starting task.
			writeFileSync(join(repoA, "pre.txt"), "dirty-before-task\n", "utf8");

			const wsStore = new WorkspaceStore(userData);
			const wsA = await wsStore.registerWorkspace({ path: repoA, name: "RepoA" });
			const wsB = await wsStore.registerWorkspace({ path: repoB, name: "RepoB" });
			const gitService = new GitReviewService(wsStore);

			// Modify identical `shared.txt` differently in A and B, commit A, stage nothing in B.
			writeFileSync(join(repoA, "shared.txt"), "alpha-committed-change\n", "utf8");
			git(repoA, "add", "shared.txt");
			git(repoA, "commit", "-m", "commit alpha shared");
			// Keep an additional WIP change on shared.txt in A + untracked file.
			writeFileSync(join(repoA, "shared.txt"), "alpha-committed-change\nalpha-wip\n", "utf8");
			writeFileSync(join(repoA, "new-a.txt"), "hello-a\n", "utf8");

			writeFileSync(join(repoB, "shared.txt"), "beta-unstaged-change\n", "utf8");

			const [sumA, sumB] = await Promise.all([
				gitService.getSummary({ workspaceId: wsA.workspaceId }),
				gitService.getSummary({ workspaceId: wsB.workspaceId }),
			]);

			assert.equal(sumA.state, "dirty");
			assert.equal(sumA.counts.committed, 1);
			assert.equal(sumA.commits.length, 1);
			assert.equal(sumA.commits[0].subject, "commit alpha shared");
			const allSharedA = sumA.files.all.find((f) => f.path === "shared.txt");
			assert.ok(allSharedA);
			assert.equal(allSharedA.committedStatus, "modified");
			assert.equal(allSharedA.unstagedStatus, "modified");
			assert.equal(sumA.files.all.filter((f) => f.path === "shared.txt").length, 1);
			const preEntry = sumA.files.all.find((f) => f.path === "pre.txt");
			assert.equal(preEntry?.preExisting, true);

			assert.equal(sumB.counts.committed, 0);
			assert.equal(sumB.counts.unstaged, 1);

			// PH-01 diff isolation on identical filename.
			const [diffA, diffB, diffACommitted] = await Promise.all([
				gitService.getFileDiff({ workspaceId: wsA.workspaceId, scope: "all", path: "shared.txt" }),
				gitService.getFileDiff({ workspaceId: wsB.workspaceId, scope: "unstaged", path: "shared.txt" }),
				gitService.getFileDiff({ workspaceId: wsA.workspaceId, scope: "committed", path: "shared.txt" }),
			]);
			assert.match(diffA.patch, /alpha-wip/);
			assert.doesNotMatch(diffA.patch, /beta-unstaged-change/);
			assert.match(diffB.patch, /beta-unstaged-change/);
			assert.doesNotMatch(diffB.patch, /alpha-/);
			assert.match(diffACommitted.patch, /alpha-committed-change/);
			assert.doesNotMatch(diffACommitted.patch, /alpha-wip/);

			// Untracked diff works.
			const untrackedDiff = await gitService.getFileDiff({
				workspaceId: wsA.workspaceId,
				scope: "unstaged",
				path: "new-a.txt",
			});
			assert.equal(untrackedDiff.state, "ok");
			assert.match(untrackedDiff.patch, /\+hello-a/);

			// Oversized diff returns explicit truncated state.
			const bigText = `${"x".repeat(300 * 1024)}\n`;
			writeFileSync(join(repoB, "big.txt"), bigText, "utf8");
			const bigDiff = await gitService.getFileDiff({ workspaceId: wsB.workspaceId, scope: "all", path: "big.txt" });
			assert.equal(bigDiff.state, "truncated");
			assert.equal(bigDiff.truncated, true);

			// Unreachable baseline commit surfaces explicitly.
			const badBase = await gitService.getSummary({
				workspaceId: wsA.workspaceId,
				baselineHead: "000000000000000000000000000000000000dead",
			});
			assert.equal(badBase.baselineUnreachable, true);

			// GitRefsWatcher detects commit change without fs.watch handles.
			const seen = [];
			const watcher = new GitRefsWatcher((id) => seen.push(id), { intervalMs: 5_000 });
			watcher.watch(wsB.workspaceId, wsB.rootPath);
			git(repoB, "add", "shared.txt");
			git(repoB, "commit", "-m", "beta commit");
			const changed = watcher.pollOnce();
			assert.deepEqual(changed, [wsB.workspaceId]);
			assert.deepEqual(seen, [wsB.workspaceId]);
			watcher.dispose();
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repoA, { recursive: true, force: true });
			rmSync(repoB, { recursive: true, force: true });
		}
	});
});
