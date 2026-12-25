import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { WorkspaceMode, WorkspaceRecord, WorkspaceValidationResult } from "../../shared/identity";
import { parsePorcelainStatusZ } from "../git/gitStatusParser";
import { readJsonFile, writeJsonFileAtomic } from "../persistence";

interface GitSnapshot {
	isGitRepo: boolean;
	gitCommonDir?: string;
	branch?: string;
	head?: string;
	dirtyCount: number;
	dirtyFiles: string[];
}

function runGit(args: string[], cwd: string): Promise<{ ok: boolean; stdout: string }> {
	return new Promise((res) => {
		execFile("git", args, { cwd, timeout: 5_000, windowsHide: true }, (err, stdout) => {
			if (err) {
				res({ ok: false, stdout: "" });
				return;
			}
			res({ ok: true, stdout: String(stdout ?? "") });
		});
	});
}

async function inspectGitRepo(dirPath: string): Promise<GitSnapshot> {
	const inside = await runGit(["rev-parse", "--is-inside-work-tree"], dirPath);
	if (!inside.ok || inside.stdout.trim() !== "true") {
		return { isGitRepo: false, dirtyCount: 0, dirtyFiles: [] };
	}
	const [commonDirRes, headRes, branchRes, statusRes] = await Promise.all([
		runGit(["--no-optional-locks", "rev-parse", "--git-common-dir"], dirPath),
		runGit(["--no-optional-locks", "rev-parse", "HEAD"], dirPath),
		runGit(["--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"], dirPath),
		runGit(["--no-optional-locks", "status", "--porcelain", "-z", "-uall"], dirPath),
	]);
	const gitCommonDir = commonDirRes.ok && commonDirRes.stdout.trim()
		? resolve(dirPath, commonDirRes.stdout.trim())
		: undefined;
	const parsed = statusRes.ok ? parsePorcelainStatusZ(statusRes.stdout) : [];
	const dirtyFiles = Array.from(new Set(parsed.map((e) => e.path.replace(/\\/g, "/"))));
	return {
		isGitRepo: true,
		gitCommonDir,
		branch: branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : undefined,
		head: headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : undefined,
		dirtyCount: dirtyFiles.length,
		dirtyFiles,
	};
}

function samePath(a: string, b: string): boolean {
	const na = resolve(a);
	const nb = resolve(b);
	if (process.platform === "win32") return na.toLowerCase() === nb.toLowerCase();
	return na === nb;
}

function canonicalDir(dirPath: string): { ok: true; realPath: string } | { ok: false; code: "DIR_MISSING" | "NOT_DIRECTORY"; message: string } {
	try {
		const st = statSync(dirPath);
		if (!st.isDirectory()) {
			return { ok: false, code: "NOT_DIRECTORY", message: `Path is not a directory: ${dirPath}` };
		}
		return { ok: true, realPath: realpathSync(dirPath) };
	} catch {
		return { ok: false, code: "DIR_MISSING", message: `Directory does not exist: ${dirPath}` };
	}
}

export class WorkspaceStore {
	private readonly filePath: string;
	private workspaces: WorkspaceRecord[] = [];

	constructor(userDataDir: string) {
		this.filePath = join(userDataDir, "workspaces.json");
	}

	async load(): Promise<WorkspaceRecord[]> {
		const loaded = await readJsonFile<WorkspaceRecord[]>(this.filePath, []);
		this.workspaces = Array.isArray(loaded) ? loaded : [];
		return this.list();
	}

	list(): WorkspaceRecord[] {
		return this.workspaces.map((w) => ({ ...w }));
	}

	get(workspaceId: string): WorkspaceRecord | undefined {
		const found = this.workspaces.find((w) => w.workspaceId === workspaceId);
		return found ? { ...found } : undefined;
	}

	async registerWorkspace(input: { path: string; name?: string; mode?: WorkspaceMode }): Promise<WorkspaceRecord> {
		const canon = canonicalDir(input.path.trim());
		if (!canon.ok) {
			throw new Error(canon.message);
		}
		const existing = this.workspaces.find((w) => samePath(w.rootPath, canon.realPath));
		const git = await inspectGitRepo(canon.realPath);
		const now = new Date().toISOString();

		if (existing) {
			existing.initialBranch = git.branch;
			existing.initialHead = git.head;
			existing.initialDirtyCount = git.dirtyCount;
			existing.initialDirtyFiles = git.dirtyFiles;
			existing.isGitRepo = git.isGitRepo;
			existing.gitCommonDir = git.gitCommonDir;
			existing.updatedAt = now;
			await this.save();
			return { ...existing };
		}

		const record: WorkspaceRecord = {
			workspaceId: `ws-${randomUUID().slice(0, 8)}`,
			name: input.name?.trim() || basename(canon.realPath) || canon.realPath,
			rootPath: canon.realPath,
			mode: input.mode ?? "existing",
			isGitRepo: git.isGitRepo,
			gitCommonDir: git.gitCommonDir,
			initialBranch: git.branch,
			initialHead: git.head,
			initialDirtyCount: git.dirtyCount,
			initialDirtyFiles: git.dirtyFiles,
			// Existing directories registered by the user are never marked auto-deletable.
			createdByPiHelm: false,
			createdAt: now,
			updatedAt: now,
		};
		this.workspaces.push(record);
		await this.save();
		return { ...record };
	}

	/**
	 * Register a worktree or standalone clone created by WorkspaceProvisioner.
	 * Idempotent by `operationId` or canonical `rootPath`.
	 */
	async registerManagedWorkspace(input: {
		name: string;
		rootPath: string;
		mode: "worktree" | "standalone-clone";
		parentRepoPath: string;
		baseRef: string;
		gitCommonDir?: string;
		initialBranch?: string;
		initialHead?: string;
		operationId: string;
	}): Promise<WorkspaceRecord> {
		const byOp = this.workspaces.find((w) => w.operationId && w.operationId === input.operationId);
		if (byOp) return { ...byOp };
		const byPath = this.workspaces.find((w) => samePath(w.rootPath, input.rootPath));
		if (byPath) return { ...byPath };
		const git = await inspectGitRepo(input.rootPath);
		const now = new Date().toISOString();
		const record: WorkspaceRecord = {
			workspaceId: `ws-${randomUUID().slice(0, 8)}`,
			name: input.name,
			rootPath: input.rootPath,
			mode: input.mode,
			isGitRepo: true,
			gitCommonDir: input.gitCommonDir ?? git.gitCommonDir,
			parentRepoPath: input.parentRepoPath,
			baseRef: input.baseRef,
			initialBranch: input.initialBranch ?? git.branch,
			initialHead: input.initialHead ?? git.head,
			initialDirtyCount: git.dirtyCount,
			initialDirtyFiles: git.dirtyFiles,
			operationId: input.operationId,
			createdByPiHelm: true,
			createdAt: now,
			updatedAt: now,
		};
		this.workspaces.push(record);
		await this.save();
		return { ...record };
	}

	/**
	 * Re-verify the bound workspace directory before spawning Pi or reading/writing files.
	 * Never falls back to another directory or main repository when missing.
	 */
	async validateWorkspace(workspaceId: string): Promise<WorkspaceValidationResult> {
		const ws = this.workspaces.find((w) => w.workspaceId === workspaceId);
		if (!ws) {
			return {
				ok: false,
				errorCode: "WORKSPACE_NOT_FOUND",
				message: `Workspace not registered: ${workspaceId}`,
			};
		}
		const canon = canonicalDir(ws.rootPath);
		if (!canon.ok) {
			return {
				ok: false,
				errorCode: canon.code,
				message: canon.message,
			};
		}
		if (!samePath(canon.realPath, ws.rootPath)) {
			return {
				ok: false,
				errorCode: "PATH_REPLACED",
				message: `Workspace path changed unexpectedly: expected ${ws.rootPath}, got ${canon.realPath}`,
			};
		}
		const git = await inspectGitRepo(canon.realPath);
		if (ws.isGitRepo && !git.isGitRepo) {
			return {
				ok: false,
				errorCode: "GIT_METADATA_CHANGED",
				message: `Expected a Git repository at ${ws.rootPath}, but Git metadata is missing`,
			};
		}
		const branchChanged = Boolean(ws.isGitRepo && ws.initialBranch && git.branch && ws.initialBranch !== git.branch);
		return {
			ok: true,
			workspace: { ...ws },
			currentBranch: git.branch,
			currentHead: git.head,
			currentDirtyCount: git.dirtyCount,
			currentDirtyFiles: git.dirtyFiles,
			...(branchChanged ? { branchChanged: true, expectedBranch: ws.initialBranch } : {}),
		};
	}

	/** Remove workspace registration only. Never deletes files on disk. */
	async removeRegistration(workspaceId: string): Promise<boolean> {
		const idx = this.workspaces.findIndex((w) => w.workspaceId === workspaceId);
		if (idx === -1) return false;
		this.workspaces.splice(idx, 1);
		await this.save();
		return true;
	}

	private async save(): Promise<void> {
		await writeJsonFileAtomic(this.filePath, this.workspaces);
	}
}
