import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type {
	GitBranchListResult,
	GitChangedFile,
	GitCommitSummary,
	GitDiffScope,
	GitFileDiffResult,
	GitFileStatusKind,
	GitWorkspaceSummary,
} from "../../shared/gitTypes";
import { usesStandaloneClonePolicy } from "../../shared/workspacePolicy";
import type { WorkspaceStore } from "../workspaces/WorkspaceStore";
import { execGit } from "./gitExec";
import { parsePorcelainStatusZ } from "./gitStatusParser";

const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_ENTRY_BYTES = 512 * 1024;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_UNTRACKED_BYTES = 256 * 1024;

interface CacheEntry<T> {
	value: T;
	bytes: number;
	stamp: string;
	generation: number;
}

class BoundedDiffCache<T> {
	private readonly map = new Map<string, CacheEntry<T>>();
	private totalBytes = 0;

	get(key: string, stamp: string, generation: number): T | undefined {
		const entry = this.map.get(key);
		if (!entry) return undefined;
		if (entry.stamp !== stamp || entry.generation !== generation) {
			this.delete(key);
			return undefined;
		}
		// Refresh LRU order.
		this.map.delete(key);
		this.map.set(key, entry);
		return entry.value;
	}

	set(key: string, value: T, bytes: number, stamp: string, generation: number): void {
		if (bytes > MAX_CACHE_ENTRY_BYTES) return;
		this.delete(key);
		while (
			this.map.size >= MAX_CACHE_ENTRIES ||
			(this.totalBytes + bytes > MAX_CACHE_TOTAL_BYTES && this.map.size > 0)
		) {
			const oldestKey = this.map.keys().next().value;
			if (!oldestKey) break;
			this.delete(oldestKey);
		}
		this.map.set(key, { value, bytes, stamp, generation });
		this.totalBytes += bytes;
	}

	deleteByPrefix(prefix: string): void {
		for (const key of Array.from(this.map.keys())) {
			if (key.startsWith(prefix)) this.delete(key);
		}
	}

	private delete(key: string): void {
		const existing = this.map.get(key);
		if (!existing) return;
		this.map.delete(key);
		this.totalBytes -= existing.bytes;
	}
}

function mapNameStatusCode(code: string): GitFileStatusKind {
	const c = code[0];
	switch (c) {
		case "A":
			return "added";
		case "D":
			return "deleted";
		case "R":
			return "renamed";
		case "C":
			return "copied";
		case "T":
			return "type_changed";
		default:
			return "modified";
	}
}

function parseNameStatusZ(raw: string): Array<{ path: string; oldPath?: string; status: GitFileStatusKind }> {
	const out: Array<{ path: string; oldPath?: string; status: GitFileStatusKind }> = [];
	const parts = raw.split("\0").filter(Boolean);
	for (let i = 0; i < parts.length; ) {
		const code = parts[i++];
		if (!code) break;
		const status = mapNameStatusCode(code);
		if (status === "renamed" || status === "copied") {
			const oldPath = parts[i++];
			const newPath = parts[i++];
			if (newPath) out.push({ path: newPath, oldPath, status });
		} else {
			const path = parts[i++];
			if (path) out.push({ path, status });
		}
	}
	return out;
}

function countDiffLines(patch: string): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;
	for (const line of patch.split(/\r?\n/)) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) additions += 1;
		else if (line.startsWith("-")) deletions += 1;
	}
	return { additions, deletions };
}

function isBinaryBuffer(buf: Buffer): boolean {
	const sample = buf.subarray(0, Math.min(buf.length, 8192));
	return sample.includes(0);
}

function isSafeRelativePath(relPath: string): boolean {
	if (!relPath || isAbsolute(relPath)) return false;
	const norm = relPath.replace(/\\/g, "/");
	if (norm.startsWith("/") || norm.includes("\0")) return false;
	const segments = norm.split("/");
	return !segments.some((s) => s === ".." || s === "");
}

function emptySummary(workspaceId: string, state: GitWorkspaceSummary["state"], error?: string): GitWorkspaceSummary {
	return {
		workspaceId,
		isGitRepo: state !== "non_git",
		state,
		baselineUnreachable: false,
		counts: { all: 0, unstaged: 0, staged: 0, committed: 0, untracked: 0, conflicts: 0, preExisting: 0 },
		files: { all: [], unstaged: [], staged: [], committed: [] },
		commits: [],
		...(error ? { error } : {}),
		computedAt: new Date().toISOString(),
	};
}

/**
 * Read-only per-workspace Git review service with bounded LRU diff cache,
 * per-workspace generation invalidation, and single-flight coalescing.
 */
export class GitReviewService {
	private readonly diffCache = new BoundedDiffCache<GitFileDiffResult>();
	private readonly generations = new Map<string, number>();
	private readonly inflight = new Map<string, Promise<unknown>>();

	constructor(private readonly workspaceStore: WorkspaceStore) {}

	invalidateWorkspace(workspaceId: string): void {
		this.generations.set(workspaceId, (this.generations.get(workspaceId) ?? 0) + 1);
		this.diffCache.deleteByPrefix(`${workspaceId}\0`);
	}

	private getGeneration(workspaceId: string): number {
		return this.generations.get(workspaceId) ?? 0;
	}

	private async coalesce<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const existing = this.inflight.get(key);
		if (existing) return existing as Promise<T>;
		const promise = fn().finally(() => {
			this.inflight.delete(key);
		});
		this.inflight.set(key, promise);
		return promise;
	}

	async listBranches(repoPath: string): Promise<GitBranchListResult> {
		const dir = repoPath.trim();
		const standaloneCloneRequired = usesStandaloneClonePolicy({ path: dir });
		if (!dir || !existsSync(dir)) {
			return { ok: false, branches: [], standaloneCloneRequired, error: `Directory does not exist: ${dir}` };
		}
		const inside = await execGit(["rev-parse", "--is-inside-work-tree"], { cwd: dir, timeoutMs: 5_000 });
		if (!inside.ok || inside.stdout.trim() !== "true") {
			return { ok: false, branches: [], standaloneCloneRequired, error: "Directory is not a Git repository" };
		}
		const [branchRes, headRes, listRes] = await Promise.all([
			execGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, timeoutMs: 5_000 }),
			execGit(["rev-parse", "HEAD"], { cwd: dir, timeoutMs: 5_000 }),
			execGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], { cwd: dir, timeoutMs: 5_000 }),
		]);
		const branches = listRes.ok
			? listRes.stdout.split(/\r?\n/).map((b) => b.trim()).filter(Boolean)
			: [];
		return {
			ok: true,
			currentBranch: branchRes.ok ? branchRes.stdout.trim() || undefined : undefined,
			head: headRes.ok ? headRes.stdout.trim() || undefined : undefined,
			branches,
			standaloneCloneRequired,
		};
	}

	async getSummary(input: {
		workspaceId: string;
		baselineHead?: string;
		preExistingFiles?: string[];
	}): Promise<GitWorkspaceSummary> {
		const baseline = input.baselineHead?.trim();
		const key = `summary\0${input.workspaceId}\0${baseline ?? ""}\0${(input.preExistingFiles ?? []).join(",")}`;
		return this.coalesce(key, () => this.computeSummary(input));
	}

	private async computeSummary(input: {
		workspaceId: string;
		baselineHead?: string;
		preExistingFiles?: string[];
	}): Promise<GitWorkspaceSummary> {
		const validation = await this.workspaceStore.validateWorkspace(input.workspaceId);
		if (!validation.ok || !validation.workspace) {
			return emptySummary(input.workspaceId, "error", validation.message || validation.errorCode);
		}
		const ws = validation.workspace;
		if (!ws.isGitRepo) {
			return emptySummary(input.workspaceId, "non_git");
		}

		const cwd = ws.rootPath;
		const effectiveBaseline = input.baselineHead?.trim() || ws.initialHead;
		const preExistingSet = new Set(
			(input.preExistingFiles ?? ws.initialDirtyFiles ?? []).map((p) => p.replace(/\\/g, "/")),
		);

		const [statusRes, branchRes, headRes] = await Promise.all([
			execGit(["--no-optional-locks", "status", "--porcelain", "-z", "-uall"], { cwd, timeoutMs: 8_000 }),
			execGit(["--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 5_000 }),
			execGit(["--no-optional-locks", "rev-parse", "HEAD"], { cwd, timeoutMs: 5_000 }),
		]);

		if (!statusRes.ok) {
			return emptySummary(input.workspaceId, "error", statusRes.error || "Failed to read git status");
		}

		const branch = branchRes.ok ? branchRes.stdout.trim() || undefined : undefined;
		const head = headRes.ok ? headRes.stdout.trim() || undefined : undefined;
		const porcelainEntries = parsePorcelainStatusZ(statusRes.stdout);

		let baselineUnreachable = false;
		let committedEntries: Array<{ path: string; oldPath?: string; status: GitFileStatusKind }> = [];
		let commits: GitCommitSummary[] = [];

		if (effectiveBaseline) {
			const verify = await execGit(["cat-file", "-e", `${effectiveBaseline}^{commit}`], { cwd, timeoutMs: 5_000 });
			if (!verify.ok) {
				baselineUnreachable = true;
			} else if (head && head !== effectiveBaseline) {
				const [diffNames, logRes] = await Promise.all([
					execGit(["diff", "--name-status", "-z", `${effectiveBaseline}..HEAD`], { cwd, timeoutMs: 8_000 }),
					execGit(
						["log", "--max-count=100", "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1e", `${effectiveBaseline}..HEAD`],
						{ cwd, timeoutMs: 8_000 },
					),
				]);
				if (diffNames.ok) {
					committedEntries = parseNameStatusZ(diffNames.stdout);
				}
				if (logRes.ok && logRes.stdout.trim()) {
					commits = logRes.stdout
						.split("\x1e")
						.map((chunk) => chunk.trim())
						.filter(Boolean)
						.map((chunk) => {
							const [hash = "", shortHash = "", subject = "", author = "", date = ""] = chunk.split("\x1f");
							return { hash, shortHash, subject, author, date };
						});
				}
			}
		}

		const unstagedFiles: GitChangedFile[] = [];
		const stagedFiles: GitChangedFile[] = [];
		const committedFiles: GitChangedFile[] = [];
		const allMap = new Map<string, GitChangedFile>();
		let untrackedCount = 0;
		let conflictsCount = 0;

		const upsertAll = (path: string, patch: Partial<GitChangedFile>) => {
			const norm = path.replace(/\\/g, "/");
			const existing = allMap.get(norm) ?? { path: norm };
			const merged: GitChangedFile = {
				...existing,
				...patch,
				path: norm,
				...(preExistingSet.has(norm) ? { preExisting: true } : {}),
			};
			allMap.set(norm, merged);
		};

		for (const item of committedEntries) {
			const norm = item.path.replace(/\\/g, "/");
			const file: GitChangedFile = {
				path: norm,
				...(item.oldPath ? { oldPath: item.oldPath.replace(/\\/g, "/") } : {}),
				committedStatus: item.status,
				...(preExistingSet.has(norm) ? { preExisting: true } : {}),
			};
			committedFiles.push(file);
			upsertAll(norm, {
				...(item.oldPath ? { oldPath: item.oldPath.replace(/\\/g, "/") } : {}),
				committedStatus: item.status,
			});
		}

		for (const entry of porcelainEntries) {
			const norm = entry.path.replace(/\\/g, "/");
			const oldNorm = entry.oldPath ? entry.oldPath.replace(/\\/g, "/") : undefined;
			const preExisting = preExistingSet.has(norm) || undefined;
			if (entry.isUntracked) untrackedCount += 1;
			if (entry.isConflict) conflictsCount += 1;

			if (entry.stagedStatus) {
				stagedFiles.push({
					path: norm,
					...(oldNorm ? { oldPath: oldNorm } : {}),
					stagedStatus: entry.stagedStatus,
					...(entry.isConflict ? { isConflict: true } : {}),
					...(preExisting ? { preExisting } : {}),
				});
			}
			if (entry.unstagedStatus) {
				unstagedFiles.push({
					path: norm,
					...(oldNorm ? { oldPath: oldNorm } : {}),
					unstagedStatus: entry.unstagedStatus,
					...(entry.isConflict ? { isConflict: true } : {}),
					...(preExisting ? { preExisting } : {}),
				});
			}
			upsertAll(norm, {
				...(oldNorm ? { oldPath: oldNorm } : {}),
				...(entry.stagedStatus ? { stagedStatus: entry.stagedStatus } : {}),
				...(entry.unstagedStatus ? { unstagedStatus: entry.unstagedStatus } : {}),
				...(entry.isConflict ? { isConflict: true } : {}),
			});
		}

		const allFiles = Array.from(allMap.values()).sort((a, b) => a.path.localeCompare(b.path));
		const preExistingCount = allFiles.filter((f) => f.preExisting).length;
		const isDirty = allFiles.length > 0;

		return {
			workspaceId: input.workspaceId,
			isGitRepo: true,
			state: isDirty ? "dirty" : "clean",
			branch,
			head,
			initialHead: effectiveBaseline,
			baselineUnreachable,
			counts: {
				all: allFiles.length,
				unstaged: unstagedFiles.length,
				staged: stagedFiles.length,
				committed: committedFiles.length,
				untracked: untrackedCount,
				conflicts: conflictsCount,
				preExisting: preExistingCount,
			},
			files: {
				all: allFiles,
				unstaged: unstagedFiles.sort((a, b) => a.path.localeCompare(b.path)),
				staged: stagedFiles.sort((a, b) => a.path.localeCompare(b.path)),
				committed: committedFiles.sort((a, b) => a.path.localeCompare(b.path)),
			},
			commits,
			computedAt: new Date().toISOString(),
		};
	}

	async getFileDiff(input: {
		workspaceId: string;
		scope: GitDiffScope;
		path: string;
		oldPath?: string;
		baselineHead?: string;
	}): Promise<GitFileDiffResult> {
		const relPath = input.path.replace(/\\/g, "/");
		if (!isSafeRelativePath(relPath)) {
			return {
				workspaceId: input.workspaceId,
				scope: input.scope,
				path: relPath,
				state: "error",
				patch: "",
				truncated: false,
				byteLength: 0,
				additions: 0,
				deletions: 0,
				error: `Invalid relative path: ${input.path}`,
			};
		}

		const validation = await this.workspaceStore.validateWorkspace(input.workspaceId);
		if (!validation.ok || !validation.workspace) {
			return {
				workspaceId: input.workspaceId,
				scope: input.scope,
				path: relPath,
				state: "error",
				patch: "",
				truncated: false,
				byteLength: 0,
				additions: 0,
				deletions: 0,
				error: validation.message || validation.errorCode,
			};
		}
		const ws = validation.workspace;
		if (!ws.isGitRepo) {
			return {
				workspaceId: input.workspaceId,
				scope: input.scope,
				path: relPath,
				state: "error",
				patch: "",
				truncated: false,
				byteLength: 0,
				additions: 0,
				deletions: 0,
				error: "Workspace is not a Git repository",
			};
		}

		const baseline = input.baselineHead?.trim() || ws.initialHead || "HEAD";
		const absTarget = resolve(ws.rootPath, relPath);
		let fileStamp = "missing";
		try {
			const st = statSync(absTarget);
			fileStamp = `${st.size}:${Math.trunc(st.mtimeMs)}`;
		} catch {
			// Deleted or missing file is valid in diff
		}
		const stamp = `${validation.currentHead ?? ""}|${baseline}|${fileStamp}`;
		const gen = this.getGeneration(input.workspaceId);
		const cacheKey = `${input.workspaceId}\0${input.scope}\0${relPath}\0${baseline}`;
		const cached = this.diffCache.get(cacheKey, stamp, gen);
		if (cached) return cached;

		return this.coalesce(`diff\0${cacheKey}`, async () => {
			const result = await this.computeFileDiff(ws.rootPath, input.workspaceId, input.scope, relPath, input.oldPath, baseline);
			if (result.state !== "error" && gen === this.getGeneration(input.workspaceId)) {
				this.diffCache.set(cacheKey, result, Buffer.byteLength(result.patch, "utf8"), stamp, gen);
			}
			return result;
		});
	}

	private async computeFileDiff(
		cwd: string,
		workspaceId: string,
		scope: GitDiffScope,
		relPath: string,
		oldPath: string | undefined,
		baseline: string,
	): Promise<GitFileDiffResult> {
		const pathArgs = oldPath && isSafeRelativePath(oldPath) ? [oldPath, relPath] : [relPath];
		let args: string[];
		switch (scope) {
			case "staged":
				args = ["diff", "--cached", "--no-color", "--unified=3", "--", ...pathArgs];
				break;
			case "unstaged":
				args = ["diff", "--no-color", "--unified=3", "--", ...pathArgs];
				break;
			case "committed":
				args = ["diff", "--no-color", "--unified=3", `${baseline}..HEAD`, "--", ...pathArgs];
				break;
			case "all":
				args = ["diff", "--no-color", "--unified=3", baseline, "--", ...pathArgs];
				break;
		}

		const diffRes = await execGit(args, { cwd, timeoutMs: 10_000, maxBuffer: 16 * 1024 * 1024 });
		if (!diffRes.ok) {
			return {
				workspaceId,
				scope,
				path: relPath,
				oldPath,
				state: "error",
				patch: "",
				truncated: false,
				byteLength: 0,
				additions: 0,
				deletions: 0,
				error: diffRes.error || "git diff failed",
			};
		}

		let patch = diffRes.stdout;

		// Synthesize a read-only unified diff for untracked files in `unstaged` / `all`.
		if (!patch && (scope === "unstaged" || scope === "all")) {
			const statusRes = await execGit(["status", "--porcelain", "-z", "--", relPath], { cwd, timeoutMs: 5_000 });
			const isUntracked = statusRes.ok && statusRes.stdout.startsWith("?? ");
			if (isUntracked) {
				const absFile = join(cwd, relPath);
				try {
					const st = statSync(absFile);
					if (st.size > MAX_UNTRACKED_BYTES) {
						return {
							workspaceId,
							scope,
							path: relPath,
							state: "truncated",
							patch: `Untracked file exceeds ${MAX_UNTRACKED_BYTES} bytes (${st.size} bytes). Preview truncated.`,
							truncated: true,
							byteLength: st.size,
							additions: 0,
							deletions: 0,
						};
					}
					const buf = readFileSync(absFile);
					if (isBinaryBuffer(buf)) {
						return {
							workspaceId,
							scope,
							path: relPath,
							state: "binary",
							patch: "Binary file (untracked).",
							truncated: false,
							byteLength: buf.byteLength,
							additions: 0,
							deletions: 0,
						};
					}
					const lines = buf.toString("utf8").split(/\r?\n/);
					const body = lines.map((l) => `+${l}`).join("\n");
					patch = `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
				} catch (err) {
					return {
						workspaceId,
						scope,
						path: relPath,
						state: "error",
						patch: "",
						truncated: false,
						byteLength: 0,
						additions: 0,
						deletions: 0,
						error: err instanceof Error ? err.message : String(err),
					};
				}
			}
		}

		if (!patch.trim()) {
			return {
				workspaceId,
				scope,
				path: relPath,
				oldPath,
				state: "clean",
				patch: "",
				truncated: false,
				byteLength: 0,
				additions: 0,
				deletions: 0,
			};
		}

		if (/^Binary files .* differ$/m.test(patch) || /^GIT binary patch$/m.test(patch)) {
			return {
				workspaceId,
				scope,
				path: relPath,
				oldPath,
				state: "binary",
				patch: patch.slice(0, 512),
				truncated: false,
				byteLength: Buffer.byteLength(patch, "utf8"),
				additions: 0,
				deletions: 0,
			};
		}

		const byteLength = Buffer.byteLength(patch, "utf8");
		const counts = countDiffLines(patch);
		if (byteLength > MAX_DIFF_BYTES) {
			const truncatedPatch = Buffer.from(patch, "utf8").subarray(0, MAX_DIFF_BYTES).toString("utf8");
			return {
				workspaceId,
				scope,
				path: relPath,
				oldPath,
				state: "truncated",
				patch: `${truncatedPatch}\n... [truncated at ${MAX_DIFF_BYTES} bytes of ${byteLength} total]`,
				truncated: true,
				byteLength,
				additions: counts.additions,
				deletions: counts.deletions,
			};
		}

		return {
			workspaceId,
			scope,
			path: relPath,
			oldPath,
			state: "ok",
			patch,
			truncated: false,
			byteLength,
			additions: counts.additions,
			deletions: counts.deletions,
		};
	}
}
