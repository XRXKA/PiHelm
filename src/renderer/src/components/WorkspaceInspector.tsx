import { useState } from "react";
import { GitBranch, FolderCheck, FolderOpen, RefreshCw, Search, AlertTriangle, Trash2, GitCommit } from "lucide-react";
import type { GitChangedFile, GitDiffScope, GitWorkspaceSummary } from "@shared/gitTypes";
import type { RuntimeStateSnapshot, TaskRecord, WorkspaceRecord } from "@shared/identity";
import type { SelectedDiffTarget } from "../atoms/workbenchAtoms";

interface WorkspaceInspectorProps {
	workspace: WorkspaceRecord | null;
	task: TaskRecord | null;
	runtime: RuntimeStateSnapshot | null;
	gitSummary: GitWorkspaceSummary | null;
	selectedDiff: SelectedDiffTarget | null;
	onRefreshGit: () => Promise<void>;
	onSelectDiff: (target: SelectedDiffTarget) => void;
	onOpenQuickOpen?: () => void;
	onOpenSearch?: () => void;
	onCleanupWorkspace: (workspaceId: string, allowIgnoredFiles?: boolean) => Promise<{
		ok: boolean;
		errorCode?: string;
		ignoredFiles?: { count: number; sample: string[] };
	}>;
}

const TABS: Array<{ id: GitDiffScope; label: string }> = [
	{ id: "all", label: "All" },
	{ id: "unstaged", label: "Unstaged" },
	{ id: "staged", label: "Staged" },
	{ id: "committed", label: "Committed" },
];

function statusBadges(file: GitChangedFile): Array<{ label: string; cls: string }> {
	const badges: Array<{ label: string; cls: string }> = [];
	if (file.isConflict) badges.push({ label: "!", cls: "bg-rose-500/20 text-rose-300" });
	if (file.stagedStatus && !file.isConflict) badges.push({ label: `S:${file.stagedStatus[0].toUpperCase()}`, cls: "bg-emerald-500/20 text-emerald-300" });
	if (file.unstagedStatus && !file.isConflict) badges.push({ label: `U:${file.unstagedStatus[0].toUpperCase()}`, cls: "bg-amber-500/20 text-amber-300" });
	if (file.committedStatus) badges.push({ label: `C:${file.committedStatus[0].toUpperCase()}`, cls: "bg-sky-500/20 text-sky-300" });
	return badges;
}

export function WorkspaceInspector({
	workspace,
	task,
	runtime,
	gitSummary,
	selectedDiff,
	onRefreshGit,
	onSelectDiff,
	onOpenQuickOpen,
	onOpenSearch,
	onCleanupWorkspace,
}: WorkspaceInspectorProps) {
	const [scope, setScope] = useState<GitDiffScope>("all");
	const [confirmCleanup, setConfirmCleanup] = useState(false);
	const [pendingIgnored, setPendingIgnored] = useState<{ count: number; sample: string[] } | null>(null);

	const activeFiles = gitSummary ? gitSummary.files[scope] ?? [] : [];

	return (
		<aside className="flex h-full w-72 shrink-0 flex-col border-l border-[#283042] bg-[#151922] text-xs">
			<div className="flex items-center justify-between border-b border-[#283042] px-3 py-2.5">
				<span className="text-[11px] font-medium uppercase tracking-wider text-[#8b95a7]">
					Workspace & Git
				</span>
				<div className="flex items-center gap-1">
					{workspace && onOpenQuickOpen && (
						<button
							type="button"
							data-testid="open-quick-open-btn"
							onClick={onOpenQuickOpen}
							className="rounded p-1 text-[#8b95a7] hover:bg-[#1c2230] hover:text-[#e6e9ef]"
							title="Quick Open (Ctrl+P)"
						>
							<FolderOpen size={12} />
						</button>
					)}
					{workspace && onOpenSearch && (
						<button
							type="button"
							data-testid="open-workspace-search-btn"
							onClick={onOpenSearch}
							className="rounded p-1 text-[#8b95a7] hover:bg-[#1c2230] hover:text-[#e6e9ef]"
							title="Search Workspace (Ctrl+Shift+F)"
						>
							<Search size={12} />
						</button>
					)}
					{workspace?.isGitRepo && (
						<button
							type="button"
							data-testid="git-refresh-btn"
							onClick={onRefreshGit}
							className="rounded p-1 text-[#8b95a7] hover:bg-[#1c2230] hover:text-[#e6e9ef]"
							title="Refresh Git status"
						>
							<RefreshCw size={12} />
						</button>
					)}
				</div>
			</div>

			{!workspace ? (
				<div className="p-3 text-[#8b95a7]">Select a task to inspect its bound workspace and Git changes.</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
					<div className="rounded border border-[#283042] bg-[#0f1115] p-2.5">
						<div className="mb-1 flex items-center gap-1.5 font-medium text-[#e6e9ef]">
							<FolderCheck size={13} className="shrink-0 text-emerald-400" />
							<span className="truncate">{workspace.name}</span>
						</div>
						<div className="break-all text-[10px] text-[#8b95a7]">{workspace.rootPath}</div>
						<div className="mt-2 flex flex-wrap gap-1 text-[10px]">
							<span className="rounded bg-[#1c2230] px-1.5 py-0.5 text-slate-300">{workspace.mode}</span>
							<span className="rounded bg-[#1c2230] px-1.5 py-0.5 text-slate-300">
								{workspace.createdByPiHelm ? "managed" : "existing"}
							</span>
							{task && (
								<span className={`rounded px-1.5 py-0.5 ${task.accessMode === "read_only" ? "bg-sky-500/20 text-sky-300" : "bg-emerald-500/15 text-emerald-300"}`}>
									{task.accessMode}
								</span>
							)}
						</div>
					</div>

					{workspace.isGitRepo ? (
						<div className="flex min-h-0 flex-1 flex-col rounded border border-[#283042] bg-[#0f1115]">
							<div className="border-b border-[#283042] p-2.5">
								<div className="mb-1 flex items-center justify-between gap-2">
									<span className="flex items-center gap-1 font-medium text-[#e6e9ef]">
										<GitBranch size={12} className="text-sky-400" />
										<span className="truncate">{gitSummary?.branch ?? workspace.initialBranch ?? "HEAD"}</span>
									</span>
									<span className="font-mono text-[10px] text-[#8b95a7]">
										{(task?.initialHead ?? workspace.initialHead)?.slice(0, 7) ?? "—"} → {gitSummary?.head?.slice(0, 7) ?? "—"}
									</span>
								</div>

								{(task?.initialDirtyCount ?? 0) > 0 && (
									<div className="mt-1 flex items-center gap-1 rounded bg-amber-500/10 px-1.5 py-1 text-[10px] text-amber-300">
										<AlertTriangle size={10} />
										Started with {task?.initialDirtyCount} pre-existing change(s)
									</div>
								)}
								{gitSummary?.baselineUnreachable && (
									<div className="mt-1 flex items-center gap-1 rounded bg-rose-500/10 px-1.5 py-1 text-[10px] text-rose-300">
										<AlertTriangle size={10} />
										Baseline commit unreachable; review manually
									</div>
								)}
								{gitSummary?.state === "error" && (
									<div className="mt-1 rounded bg-rose-500/10 px-1.5 py-1 text-[10px] text-rose-300">
										{gitSummary.error || "Failed to read Git status"}
									</div>
								)}
							</div>

							<div className="grid grid-cols-4 border-b border-[#283042] text-[10px]">
								{TABS.map((t) => {
									const count = gitSummary?.counts[t.id] ?? 0;
									const active = scope === t.id;
									return (
										<button
											key={t.id}
											type="button"
											data-testid={`git-tab-${t.id}`}
											onClick={() => setScope(t.id)}
											className={`py-1.5 text-center transition ${
												active
													? "border-b-2 border-sky-400 bg-[#1c2230] font-medium text-[#e6e9ef]"
													: "text-[#8b95a7] hover:bg-[#151922]"
											}`}
										>
											{t.label}
											<span className="ml-0.5 text-[9px] opacity-80">({count})</span>
										</button>
									);
								})}
							</div>

							<div className="min-h-[120px] flex-1 overflow-y-auto p-1.5" data-testid="git-file-list">
								{gitSummary?.state === "clean" && scope === "all" && (
									<div className="p-2 text-[11px] text-[#8b95a7]">Working tree clean relative to task baseline.</div>
								)}
								{gitSummary && activeFiles.length === 0 && !(gitSummary.state === "clean" && scope === "all") && (
									<div className="p-2 text-[11px] text-[#8b95a7]">No files in {scope}.</div>
								)}
								{activeFiles.map((file) => {
									const isSelected = selectedDiff?.scope === scope && selectedDiff?.path === file.path;
									return (
										<button
											key={`${scope}:${file.path}`}
											type="button"
											data-testid={`git-file-${file.path}`}
											onClick={() => onSelectDiff({ scope, path: file.path, oldPath: file.oldPath })}
											className={`mb-0.5 flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-[11px] transition ${
												isSelected ? "bg-[#1c2230] text-[#e6e9ef] ring-1 ring-sky-500/40" : "text-[#c3cad6] hover:bg-[#1c2230]/60"
											}`}
										>
											<span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
											{file.preExisting && (
												<span className="shrink-0 rounded bg-amber-500/15 px-1 text-[9px] text-amber-300" title="Modified before task started">
													pre
												</span>
											)}
											{statusBadges(file).map((b) => (
												<span key={b.label} className={`shrink-0 rounded px-1 font-mono text-[9px] ${b.cls}`}>
													{b.label}
												</span>
											))}
										</button>
									);
								})}

								{scope === "committed" && gitSummary && gitSummary.commits.length > 0 && (
									<div className="mt-2 border-t border-[#283042] pt-2" data-testid="git-commit-list">
										<div className="mb-1 flex items-center gap-1 px-1 text-[10px] font-medium text-[#8b95a7]">
											<GitCommit size={11} />
											Commits since baseline
										</div>
										{gitSummary.commits.map((c) => (
											<div key={c.hash} className="rounded px-1.5 py-1 text-[10px] text-[#c3cad6]">
												<span className="mr-1.5 font-mono text-sky-400">{c.shortHash}</span>
												<span className="truncate">{c.subject}</span>
											</div>
										))}
									</div>
								)}
							</div>
						</div>
					) : (
						<div className="rounded border border-[#283042] bg-[#0f1115] p-2.5 text-[11px] text-[#8b95a7]">
							Non-Git directory. Git review is unavailable for this workspace.
						</div>
					)}

					{runtime && (
						<div className="rounded border border-[#283042] bg-[#0f1115] p-2.5">
							<div className="mb-1 font-medium text-[#e6e9ef]">Runtime</div>
							<dl className="space-y-0.5 text-[10px] text-[#8b95a7]">
								<div className="flex justify-between gap-2">
									<dt>Agent / Gen</dt>
									<dd className="font-mono text-sky-300">{runtime.agentId} · g{runtime.runtimeGeneration}</dd>
								</div>
								<div className="flex justify-between gap-2">
									<dt>PID / Status</dt>
									<dd className="font-mono text-[#e6e9ef]">{runtime.pid ?? "—"} · {runtime.status}</dd>
								</div>
							</dl>
						</div>
					)}

					{workspace.createdByPiHelm && (
						<div className="rounded border border-[#283042] bg-[#0f1115] p-2">
							{pendingIgnored ? (
								<div className="space-y-1.5 text-[10px]" data-testid="cleanup-ignored-warning">
									<div className="font-medium text-amber-300">
										{pendingIgnored.count} ignored file(s) will be deleted:
									</div>
									<div className="max-h-20 overflow-y-auto rounded bg-[#0b0d12] p-1 font-mono text-[10px] text-[#c3cad6]">
										{pendingIgnored.sample.join("\n")}
									</div>
									<div className="flex gap-1.5">
										<button
											type="button"
											onClick={() => setPendingIgnored(null)}
											className="flex-1 rounded border border-[#283042] py-1 text-[#8b95a7]"
										>
											Cancel
										</button>
										<button
											type="button"
											data-testid="confirm-cleanup-ignored-btn"
											onClick={async () => {
												setPendingIgnored(null);
												await onCleanupWorkspace(workspace.workspaceId, true);
											}}
											className="flex-1 rounded bg-rose-600 py-1 font-medium text-white hover:bg-rose-500"
										>
											Delete Including Ignored
										</button>
									</div>
								</div>
							) : !confirmCleanup ? (
								<button
									type="button"
									data-testid="cleanup-workspace-btn"
									onClick={() => setConfirmCleanup(true)}
									className="flex w-full items-center justify-center gap-1.5 rounded border border-rose-500/30 py-1 text-[11px] text-rose-300 hover:bg-rose-500/10"
								>
									<Trash2 size={11} />
									Clean up managed workspace
								</button>
							) : (
								<div className="space-y-1.5 text-[10px]">
									<div className="text-amber-200">Only clean, unmerged-free managed directories can be removed.</div>
									<div className="flex gap-1.5">
										<button
											type="button"
											onClick={() => setConfirmCleanup(false)}
											className="flex-1 rounded border border-[#283042] py-1 text-[#8b95a7]"
										>
											Cancel
										</button>
										<button
											type="button"
											data-testid="confirm-cleanup-workspace-btn"
											onClick={async () => {
												setConfirmCleanup(false);
												const res = await onCleanupWorkspace(workspace.workspaceId, false);
												if (!res.ok && res.errorCode === "WORKSPACE_HAS_IGNORED_FILES" && res.ignoredFiles) {
													setPendingIgnored(res.ignoredFiles);
												}
											}}
											className="flex-1 rounded bg-rose-600 py-1 font-medium text-white hover:bg-rose-500"
										>
											Confirm
										</button>
									</div>
								</div>
							)}
						</div>
					)}
				</div>
			)}
		</aside>
	);
}
