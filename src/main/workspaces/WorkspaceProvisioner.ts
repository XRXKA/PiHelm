import { existsSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { ProvisioningRecord, WorkspaceRecord } from "../../shared/identity";
import { sanitizeBranchInput, usesStandaloneClonePolicy, worktreeSlugify } from "../../shared/workspacePolicy";
import { readJsonFile, writeJsonFileAtomic } from "../persistence";
import { execGit } from "../git/gitExec";
import type { WorkspaceStore } from "./WorkspaceStore";

export class WorkspacePolicyError extends Error {
	constructor(
		public readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "WorkspacePolicyError";
	}
}

export interface ProvisionWorkspaceInput {
	operationId: string;
	mode: "worktree" | "standalone-clone";
	sourceRepoPath: string;
	branch: string;
	baseRef?: string;
	targetDir?: string;
	name?: string;
}

function samePath(a: string, b: string): boolean {
	const na = resolve(a);
	const nb = resolve(b);
	return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function safeRealpath(target: string): string {
	try {
		return realpathSync(target);
	} catch {
		return resolve(target);
	}
}

function isInsideDir(parent: string, child: string): boolean {
	const p = safeRealpath(parent);
	const c = safeRealpath(child);
	const normP = process.platform === "win32" ? p.toLowerCase() : p;
	const normC = process.platform === "win32" ? c.toLowerCase() : c;
	return normC === normP || normC.startsWith(`${normP}${process.platform === "win32" ? "\\" : "/"}`);
}

async function findMainWorktree(repoPath: string): Promise<string | null> {
	const res = await execGit(["worktree", "list", "--porcelain"], { cwd: repoPath, timeoutMs: 5_000 });
	if (!res.ok) return null;
	const first = res.stdout.split(/\r?\n/).find((l) => l.startsWith("worktree "));
	if (!first) return null;
	return safeRealpath(first.slice("worktree ".length).trim());
}

/**
 * Idempotent workspace provisioner for Git worktrees and standalone clones.
 * Enforces `usesStandaloneClonePolicy` (no silent downgrade for `ason-cli` / `ext-docs`)
 * and strict cleanup guards protecting user repositories, dirty trees, and unmerged commits.
 */
export class WorkspaceProvisioner {
	private readonly journalPath: string;
	private journal: ProvisioningRecord[] = [];
	private readonly inflight = new Map<string, AbortController>();

	constructor(
		userDataDir: string,
		private readonly workspaceStore: WorkspaceStore,
	) {
		this.journalPath = join(userDataDir, "workspace-provisioning.json");
	}

	async load(): Promise<ProvisioningRecord[]> {
		const loaded = await readJsonFile<ProvisioningRecord[]>(this.journalPath, []);
		this.journal = Array.isArray(loaded) ? loaded : [];
		return this.listJournal();
	}

	listJournal(): ProvisioningRecord[] {
		return this.journal.map((r) => ({ ...r }));
	}

	/**
	 * Reconcile leftover `"pending"` journal entries from previous crashes without
	 * deleting any directory on disk.
	 */
	async reconcileJournalOnStartup(): Promise<number> {
		let updated = 0;
		const now = new Date().toISOString();
		for (const rec of this.journal) {
			if (rec.status !== "pending") continue;
			updated += 1;
			if (existsSync(rec.targetPath)) {
				const check = await execGit(["rev-parse", "--is-inside-work-tree"], {
					cwd: rec.targetPath,
					timeoutMs: 5_000,
				});
				if (check.ok && check.stdout.trim() === "true") {
					const headRes = await execGit(["rev-parse", "HEAD"], { cwd: rec.targetPath, timeoutMs: 5_000 });
					const branchRes = await execGit(["rev-parse", "--abbrev-ref", "HEAD"], {
						cwd: rec.targetPath,
						timeoutMs: 5_000,
					});
					const commonRes = await execGit(["rev-parse", "--git-common-dir"], {
						cwd: rec.targetPath,
						timeoutMs: 5_000,
					});
					const ws = await this.workspaceStore.registerManagedWorkspace({
						name: basename(rec.targetPath),
						rootPath: safeRealpath(rec.targetPath),
						mode: rec.mode,
						parentRepoPath: rec.sourceRepoPath,
						baseRef: rec.baseRef,
						gitCommonDir: commonRes.ok && commonRes.stdout.trim() ? resolve(rec.targetPath, commonRes.stdout.trim()) : undefined,
						initialBranch: branchRes.ok ? branchRes.stdout.trim() || rec.branch : rec.branch,
						initialHead: headRes.ok ? headRes.stdout.trim() || undefined : undefined,
						operationId: rec.operationId,
					});
					rec.status = "ready";
					rec.workspaceId = ws.workspaceId;
					rec.updatedAt = now;
					continue;
				}
			}
			rec.status = "failed";
			rec.error = "Interrupted during previous session; directory incomplete";
			rec.updatedAt = now;
		}
		if (updated > 0) await this.saveJournal();
		return updated;
	}

	cancel(operationId: string): boolean {
		const ctrl = this.inflight.get(operationId);
		if (!ctrl) return false;
		ctrl.abort();
		return true;
	}

	async provision(input: ProvisionWorkspaceInput): Promise<WorkspaceRecord> {
		const opId = input.operationId.trim();
		if (!opId) {
			throw new WorkspacePolicyError("INVALID_OPERATION_ID", "operationId is required");
		}

		// Idempotency: return previously verified workspace for the same operationId.
		const prior = this.journal.find((r) => r.operationId === opId);
		if (prior && prior.status === "ready" && prior.workspaceId) {
			const val = await this.workspaceStore.validateWorkspace(prior.workspaceId);
			if (val.ok && val.workspace) return val.workspace;
		}

		const sourceReal = safeRealpath(input.sourceRepoPath.trim());
		if (!existsSync(sourceReal)) {
			throw new WorkspacePolicyError("SOURCE_REPO_MISSING", `Source repository does not exist: ${sourceReal}`);
		}

		const inside = await execGit(["rev-parse", "--is-inside-work-tree"], { cwd: sourceReal, timeoutMs: 5_000 });
		if (!inside.ok || inside.stdout.trim() !== "true") {
			throw new WorkspacePolicyError("NOT_A_GIT_REPO", `Source path is not a Git repository: ${sourceReal}`);
		}

		// Hard policy enforcement: never silently downgrade ason-cli / ext-docs to worktree.
		if (input.mode === "worktree" && usesStandaloneClonePolicy({ path: sourceReal, name: input.name })) {
			throw new WorkspacePolicyError(
				"STANDALONE_CLONE_REQUIRED",
				`Repository "${basename(sourceReal)}" requires standalone-clone policy (worktree is forbidden).`,
			);
		}

		const branch = sanitizeBranchInput(input.branch);
		if (!branch) {
			throw new WorkspacePolicyError("INVALID_BRANCH_NAME", `Invalid Git branch name: ${input.branch}`);
		}

		const requestedBase = input.baseRef?.trim() || "HEAD";
		const baseCommitRes = await execGit(["rev-parse", "--verify", `${requestedBase}^{commit}`], {
			cwd: sourceReal,
			timeoutMs: 5_000,
		});
		if (!baseCommitRes.ok || !baseCommitRes.stdout.trim()) {
			throw new WorkspacePolicyError("INVALID_BASE_REF", `Cannot resolve baseRef "${requestedBase}" to a commit`);
		}
		const baseCommit = baseCommitRes.stdout.trim();

		const slug = worktreeSlugify(branch);
		const targetPath = input.targetDir?.trim()
			? resolve(input.targetDir.trim())
			: join(dirname(sourceReal), `${basename(sourceReal)}-${slug}`);

		if (existsSync(targetPath)) {
			throw new WorkspacePolicyError("TARGET_ALREADY_EXISTS", `Target directory already exists: ${targetPath}`);
		}

		const now = new Date().toISOString();
		const record: ProvisioningRecord = {
			operationId: opId,
			mode: input.mode,
			sourceRepoPath: sourceReal,
			targetPath,
			branch,
			baseRef: baseCommit,
			status: "pending",
			createdAt: now,
			updatedAt: now,
		};
		this.journal = this.journal.filter((r) => r.operationId !== opId);
		this.journal.push(record);
		await this.saveJournal();

		const controller = new AbortController();
		this.inflight.set(opId, controller);

		try {
			if (input.mode === "worktree") {
				const addRes = await execGit(
					["worktree", "add", "-b", branch, "--", targetPath, baseCommit],
					{ cwd: sourceReal, timeoutMs: 30_000, signal: controller.signal },
				);
				if (!addRes.ok) {
					throw new WorkspacePolicyError(
						controller.signal.aborted ? "PROVISION_CANCELLED" : "WORKTREE_CREATE_FAILED",
						addRes.error || "git worktree add failed",
					);
				}
			} else {
				const cloneRes = await execGit(
					["clone", "--no-hardlinks", "--reference-if-able", sourceReal, "--", sourceReal, targetPath],
					{ cwd: dirname(targetPath), timeoutMs: 60_000, signal: controller.signal },
				);
				if (!cloneRes.ok) {
					throw new WorkspacePolicyError(
						controller.signal.aborted ? "PROVISION_CANCELLED" : "CLONE_FAILED",
						cloneRes.error || "git clone failed",
					);
				}
				const checkoutRes = await execGit(["checkout", "-b", branch, baseCommit], {
					cwd: targetPath,
					timeoutMs: 15_000,
					signal: controller.signal,
				});
				if (!checkoutRes.ok) {
					throw new WorkspacePolicyError("CHECKOUT_FAILED", checkoutRes.error || `Failed to create branch ${branch}`);
				}
			}

			// Verify created workspace identity and metadata isolation.
			const targetReal = safeRealpath(targetPath);
			const [headRes, branchRes, commonRes] = await Promise.all([
				execGit(["rev-parse", "HEAD"], { cwd: targetReal, timeoutMs: 5_000 }),
				execGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: targetReal, timeoutMs: 5_000 }),
				execGit(["rev-parse", "--git-common-dir"], { cwd: targetReal, timeoutMs: 5_000 }),
			]);
			const gitCommonDir = commonRes.ok && commonRes.stdout.trim()
				? safeRealpath(resolve(targetReal, commonRes.stdout.trim()))
				: undefined;

			if (input.mode === "standalone-clone" && (!gitCommonDir || !isInsideDir(targetReal, gitCommonDir))) {
				throw new WorkspacePolicyError(
					"CLONE_NOT_INDEPENDENT",
					`Standalone clone git metadata is not isolated inside ${targetReal}`,
				);
			}

			const ws = await this.workspaceStore.registerManagedWorkspace({
				name: input.name?.trim() || `${basename(sourceReal)} (${branch})`,
				rootPath: targetReal,
				mode: input.mode,
				parentRepoPath: sourceReal,
				baseRef: baseCommit,
				gitCommonDir,
				initialBranch: branchRes.ok ? branchRes.stdout.trim() || branch : branch,
				initialHead: headRes.ok ? headRes.stdout.trim() || baseCommit : baseCommit,
				operationId: opId,
			});

			record.status = "ready";
			record.workspaceId = ws.workspaceId;
			record.targetPath = targetReal;
			record.updatedAt = new Date().toISOString();
			await this.saveJournal();
			return ws;
		} catch (error) {
			record.status = controller.signal.aborted ? "cancelled" : "failed";
			record.error = error instanceof Error ? error.message : String(error);
			record.updatedAt = new Date().toISOString();
			await this.saveJournal();
			throw error;
		} finally {
			this.inflight.delete(opId);
		}
	}

	/**
	 * Safely clean up a PiHelm-created workspace after strict checks:
	 * - explicit confirmation (`confirmed === true`)
	 * - createdByPiHelm === true (never deletes user-registered existing folders)
	 * - no active runtimes or non-archived tasks
	 * - not a main repository checkout
	 * - clean working tree (no uncommitted or untracked changes)
	 * - zero unmerged commits relative to `baseRef` / `initialHead`
	 */
	async cleanupWorkspace(
		workspaceId: string,
		guards: { confirmed: boolean; hasActiveRuntime: boolean; hasActiveTasks: boolean; allowIgnoredFiles?: boolean },
	): Promise<{ ok: boolean; errorCode?: string; error?: string; ignoredFiles?: { count: number; sample: string[] } }> {
		if (!guards.confirmed) {
			return { ok: false, errorCode: "CONFIRMATION_REQUIRED", error: "Explicit confirmation is required to delete a workspace" };
		}
		const ws = this.workspaceStore.get(workspaceId);
		if (!ws) {
			return { ok: false, errorCode: "WORKSPACE_NOT_FOUND", error: `Workspace not found: ${workspaceId}` };
		}
		if (!ws.createdByPiHelm || ws.mode === "existing") {
			return {
				ok: false,
				errorCode: "EXISTING_WORKSPACE_PROTECTED",
				error: "Existing user-registered workspaces cannot be deleted automatically",
			};
		}
		if (guards.hasActiveRuntime || guards.hasActiveTasks) {
			return {
				ok: false,
				errorCode: "WORKSPACE_IN_USE",
				error: "Stop active runtimes and archive tasks before cleaning up this workspace",
			};
		}

		const targetReal = safeRealpath(ws.rootPath);
		if (ws.parentRepoPath && existsSync(ws.parentRepoPath)) {
			const mainWt = await findMainWorktree(ws.parentRepoPath);
			if (mainWt && samePath(mainWt, targetReal)) {
				return {
					ok: false,
					errorCode: "MAIN_WORKTREE_PROTECTED",
					error: "Refusing to delete the main repository working tree",
				};
			}
		}

		if (existsSync(targetReal)) {
			if (ws.parentRepoPath && existsSync(ws.parentRepoPath) && samePath(safeRealpath(ws.parentRepoPath), targetReal)) {
				return {
					ok: false,
					errorCode: "MAIN_WORKTREE_PROTECTED",
					error: "Refusing to delete the parent repository directory",
				};
			}

			// P0-05: verify repository root identity and metadata ownership before any destructive check.
			const toplevelRes = await execGit(["--no-optional-locks", "rev-parse", "--show-toplevel"], {
				cwd: targetReal,
				timeoutMs: 5_000,
			});
			if (!toplevelRes.ok || !toplevelRes.stdout.trim()) {
				return {
					ok: false,
					errorCode: "GIT_VERIFY_FAILED",
					error: toplevelRes.error || "Unable to verify repository root path; cleanup refused",
				};
			}
			if (!samePath(safeRealpath(toplevelRes.stdout.trim()), targetReal)) {
				return {
					ok: false,
					errorCode: "ROOT_MISMATCH",
					error: "Git repository root does not match registered workspace directory; cleanup refused",
				};
			}

			if (ws.mode === "standalone-clone") {
				const commonRes = await execGit(["--no-optional-locks", "rev-parse", "--git-common-dir"], {
					cwd: targetReal,
					timeoutMs: 5_000,
				});
				if (!commonRes.ok || !commonRes.stdout.trim()) {
					return {
						ok: false,
						errorCode: "GIT_METADATA_MISMATCH",
						error: "Unable to verify standalone clone git metadata directory; cleanup refused",
					};
				}
				const commonReal = safeRealpath(resolve(targetReal, commonRes.stdout.trim()));
				if (!isInsideDir(targetReal, commonReal)) {
					return {
						ok: false,
						errorCode: "GIT_METADATA_MISMATCH",
						error: "Standalone clone git metadata points outside the workspace directory; cleanup refused",
					};
				}
				// P0-09: verify recorded gitCommonDir matches current repository identity.
				if (ws.gitCommonDir && !samePath(safeRealpath(ws.gitCommonDir), commonReal)) {
					return {
						ok: false,
						errorCode: "GIT_METADATA_MISMATCH",
						error: "Standalone clone git metadata identity changed since creation; cleanup refused",
					};
				}
				// P0-09: refuse if other linked worktrees depend on this clone's metadata.
				const wtListRes = await execGit(["--no-optional-locks", "worktree", "list", "--porcelain"], {
					cwd: targetReal,
					timeoutMs: 5_000,
				});
				if (!wtListRes.ok) {
					return {
						ok: false,
						errorCode: "GIT_VERIFY_FAILED",
						error: wtListRes.error || "Unable to verify linked worktrees; cleanup refused",
					};
				}
				const wtCount = wtListRes.stdout
					.split(/\r?\n/)
					.filter((line) => line.startsWith("worktree ")).length;
				if (wtCount > 1) {
					return {
						ok: false,
						errorCode: "WORKSPACE_HAS_LINKED_WORKTREES",
						error: `Workspace has ${wtCount - 1} linked worktree(s); cleanup refused`,
					};
				}
			} else if (ws.gitCommonDir) {
				const commonRes = await execGit(["--no-optional-locks", "rev-parse", "--git-common-dir"], {
					cwd: targetReal,
					timeoutMs: 5_000,
				});
				if (!commonRes.ok || !commonRes.stdout.trim()) {
					return {
						ok: false,
						errorCode: "GIT_METADATA_MISMATCH",
						error: "Unable to verify worktree git metadata directory; cleanup refused",
					};
				}
				const commonReal = safeRealpath(resolve(targetReal, commonRes.stdout.trim()));
				if (!samePath(safeRealpath(ws.gitCommonDir), commonReal)) {
					return {
						ok: false,
						errorCode: "GIT_METADATA_MISMATCH",
						error: "Worktree git metadata identity changed since creation; cleanup refused",
					};
				}
			}

			// P0-09: explicitly pass `-uall` so git config `status.showUntrackedFiles=no` cannot hide untracked files.
			const statusRes = await execGit(["--no-optional-locks", "status", "--porcelain", "-uall"], {
				cwd: targetReal,
				timeoutMs: 5_000,
			});
			if (!statusRes.ok) {
				return { ok: false, errorCode: "GIT_STATUS_FAILED", error: statusRes.error || "Unable to verify workspace cleanliness" };
			}
			if (statusRes.stdout.trim().length > 0) {
				return {
					ok: false,
					errorCode: "WORKSPACE_DIRTY",
					error: "Workspace has uncommitted or untracked changes; cleanup refused",
				};
			}

			// P0-09: refuse cleanup when local Git stash entries exist (fail closed if check errors).
			if (ws.mode === "standalone-clone") {
				const stashRes = await execGit(["--no-optional-locks", "stash", "list"], {
					cwd: targetReal,
					timeoutMs: 5_000,
				});
				if (!stashRes.ok) {
					return {
						ok: false,
						errorCode: "GIT_VERIFY_FAILED",
						error: stashRes.error || "Unable to verify Git stash list; cleanup refused",
					};
				}
				if (stashRes.stdout.trim().length > 0) {
					return {
						ok: false,
						errorCode: "WORKSPACE_HAS_STASH",
						error: "Workspace has local Git stash entries; cleanup refused",
					};
				}
			}

			// P0-05: fail closed whenever baseline verification or ahead-commit checks cannot succeed.
			const compareBase = ws.baseRef || ws.initialHead;
			if (!compareBase) {
				return {
					ok: false,
					errorCode: "BASELINE_MISSING",
					error: "Workspace has no recorded baseline commit; cleanup refused",
				};
			}
			const verify = await execGit(["--no-optional-locks", "cat-file", "-e", `${compareBase}^{commit}`], {
				cwd: targetReal,
				timeoutMs: 5_000,
			});
			if (!verify.ok) {
				return {
					ok: false,
					errorCode: "BASELINE_UNREACHABLE",
					error: `Baseline commit '${compareBase}' cannot be verified; cleanup refused`,
				};
			}
			const revList = await execGit(["--no-optional-locks", "rev-list", "--count", `${compareBase}..HEAD`], {
				cwd: targetReal,
				timeoutMs: 5_000,
			});
			if (!revList.ok) {
				return {
					ok: false,
					errorCode: "GIT_VERIFY_FAILED",
					error: revList.error || "Unable to verify commits ahead of baseline; cleanup refused",
				};
			}
			const ahead = Number.parseInt(revList.stdout.trim(), 10);
			if (!Number.isFinite(ahead)) {
				return {
					ok: false,
					errorCode: "GIT_VERIFY_FAILED",
					error: "Invalid commit count returned during cleanup verification; cleanup refused",
				};
			}
			if (ahead > 0) {
				return {
					ok: false,
					errorCode: "WORKSPACE_UNMERGED_COMMITS",
					error: `Workspace has ${ahead} commit(s) ahead of baseline; cleanup refused`,
				};
			}

			// For standalone clones, check every local branch; for worktrees, check the workspace's own initial branch.
			if (ws.mode === "standalone-clone") {
				const branchesRes = await execGit(
					["--no-optional-locks", "for-each-ref", "--format=%(refname:short)", "refs/heads"],
					{ cwd: targetReal, timeoutMs: 5_000 },
				);
				if (!branchesRes.ok) {
					return {
						ok: false,
						errorCode: "GIT_VERIFY_FAILED",
						error: branchesRes.error || "Unable to enumerate local branches; cleanup refused",
					};
				}
				const branches = branchesRes.stdout
					.split(/\r?\n/)
					.map((b) => b.trim())
					.filter(Boolean);
				for (const branch of branches) {
					const brCount = await execGit(
						["--no-optional-locks", "rev-list", "--count", `${compareBase}..refs/heads/${branch}`],
						{ cwd: targetReal, timeoutMs: 5_000 },
					);
					if (!brCount.ok) {
						return {
							ok: false,
							errorCode: "GIT_VERIFY_FAILED",
							error: `Unable to verify branch '${branch}'; cleanup refused`,
						};
					}
					const brAhead = Number.parseInt(brCount.stdout.trim(), 10);
					if (!Number.isFinite(brAhead)) {
						return {
							ok: false,
							errorCode: "GIT_VERIFY_FAILED",
							error: `Invalid commit count for branch '${branch}'; cleanup refused`,
						};
					}
					if (brAhead > 0) {
						return {
							ok: false,
							errorCode: "WORKSPACE_UNMERGED_BRANCH",
							error: `Local branch '${branch}' has ${brAhead} unmerged commit(s) ahead of baseline; cleanup refused`,
						};
					}
				}
			} else if (ws.initialBranch && ws.initialBranch !== "HEAD") {
				const existsRef = await execGit(
					["--no-optional-locks", "show-ref", "--verify", "--quiet", `refs/heads/${ws.initialBranch}`],
					{ cwd: targetReal, timeoutMs: 5_000 },
				);
				if (existsRef.ok) {
					const brCount = await execGit(
						["--no-optional-locks", "rev-list", "--count", `${compareBase}..refs/heads/${ws.initialBranch}`],
						{ cwd: targetReal, timeoutMs: 5_000 },
					);
					if (!brCount.ok) {
						return {
							ok: false,
							errorCode: "GIT_VERIFY_FAILED",
							error: `Unable to verify worktree branch '${ws.initialBranch}'; cleanup refused`,
						};
					}
					const brAhead = Number.parseInt(brCount.stdout.trim(), 10);
					if (!Number.isFinite(brAhead) || brAhead > 0) {
						return {
							ok: false,
							errorCode: Number.isFinite(brAhead) ? "WORKSPACE_UNMERGED_BRANCH" : "GIT_VERIFY_FAILED",
							error: `Worktree branch '${ws.initialBranch}' has unmerged commit(s) ahead of baseline; cleanup refused`,
						};
					}
				}
			}

			// P1-18: check ignored files (`.gitignore` / `.git/info/exclude`) and surface them for explicit confirmation.
			const ignoredRes = await execGit(["--no-optional-locks", "status", "--porcelain", "--ignored", "-uall"], {
				cwd: targetReal,
				timeoutMs: 5_000,
			});
			if (!ignoredRes.ok) {
				return {
					ok: false,
					errorCode: "GIT_VERIFY_FAILED",
					error: ignoredRes.error || "Unable to verify ignored files; cleanup refused",
				};
			}
			const ignoredFiles = ignoredRes.stdout
				.split(/\r?\n/)
				.filter((line) => line.startsWith("!! "))
				.map((line) => line.slice(3).trim())
				.filter(Boolean);
			if (ignoredFiles.length > 0 && !guards.allowIgnoredFiles) {
				const sample = ignoredFiles.slice(0, 10);
				return {
					ok: false,
					errorCode: "WORKSPACE_HAS_IGNORED_FILES",
					ignoredFiles: { count: ignoredFiles.length, sample },
					error: `Workspace contains ${ignoredFiles.length} ignored file(s) (e.g. ${sample.slice(0, 3).join(", ")}); confirm again to delete them.`,
				};
			}

			if (ws.mode === "worktree" && ws.parentRepoPath && existsSync(ws.parentRepoPath)) {
				const remRes = await execGit(["worktree", "remove", "--", targetReal], {
					cwd: ws.parentRepoPath,
					timeoutMs: 15_000,
				});
				if (!remRes.ok && existsSync(targetReal)) {
					return {
						ok: false,
						errorCode: "WORKTREE_REMOVE_FAILED",
						error: remRes.error || "git worktree remove failed; directory preserved",
					};
				}
			} else if (ws.mode === "standalone-clone") {
				await rm(targetReal, { recursive: true, force: true });
			}
		}

		await this.workspaceStore.removeRegistration(workspaceId);
		return { ok: true };
	}

	private async saveJournal(): Promise<void> {
		await writeJsonFileAtomic(this.journalPath, this.journal);
	}
}
