import { useState } from "react";
import { FolderPlus, Plus, Settings, GitBranch, CircleAlert, Archive } from "lucide-react";
import type { GitWorkspaceSummary } from "@shared/gitTypes";
import type { PendingUiRequest, RuntimeStateSnapshot, TaskAccessMode, TaskRecord, WorkspaceRecord } from "@shared/identity";
import { usesStandaloneClonePolicy, worktreeSlugify } from "@shared/workspacePolicy";

interface SidebarProps {
	workspaces: WorkspaceRecord[];
	tasks: TaskRecord[];
	runtimes: Record<string, RuntimeStateSnapshot>;
	pendingUi: Record<string, PendingUiRequest[]>;
	gitSummaries: Record<string, GitWorkspaceSummary>;
	activeSessionId: string | null;
	onSelectSession: (sessionId: string) => void;
	onRegisterWorkspace: (path: string, name?: string) => Promise<void>;
	onProvisionWorkspace: (input: {
		mode: "worktree" | "standalone-clone";
		sourceRepoPath: string;
		branch: string;
		baseRef?: string;
		name?: string;
	}) => Promise<void>;
	onBrowseWorkspace: () => Promise<string | null>;
	onCreateTask: (workspaceId: string, title: string, accessMode: TaskAccessMode) => Promise<void>;
	onArchiveTask: (taskId: string) => Promise<void>;
	onOpenSettings: () => void;
}

const STATUS_DOT: Record<string, string> = {
	running: "bg-emerald-400 animate-pulse",
	starting: "bg-amber-400 animate-pulse",
	waiting_input: "bg-amber-400",
	error: "bg-rose-500",
	stopped: "bg-slate-500",
	idle: "bg-sky-400",
	archived: "bg-slate-600",
};

type AddMode = "existing" | "worktree" | "standalone-clone";

export function Sidebar({
	workspaces,
	tasks,
	runtimes,
	pendingUi,
	gitSummaries,
	activeSessionId,
	onSelectSession,
	onRegisterWorkspace,
	onProvisionWorkspace,
	onBrowseWorkspace,
	onCreateTask,
	onArchiveTask,
	onOpenSettings,
}: SidebarProps) {
	const [showAddWs, setShowAddWs] = useState(false);
	const [addMode, setAddMode] = useState<AddMode>("existing");
	const [wsPath, setWsPath] = useState("");
	const [wsName, setWsName] = useState("");
	const [wsBranch, setWsBranch] = useState("");
	const [wsBaseRef, setWsBaseRef] = useState("HEAD");
	const [addingTaskForWs, setAddingTaskForWs] = useState<string | null>(null);
	const [taskTitle, setTaskTitle] = useState("");
	const [taskMode, setTaskMode] = useState<TaskAccessMode>("write");

	const clonePolicyRequired = usesStandaloneClonePolicy({ path: wsPath, name: wsName });

	const handleSubmitWs = async () => {
		if (!wsPath.trim()) return;
		if (addMode === "existing") {
			await onRegisterWorkspace(wsPath.trim(), wsName.trim() || undefined);
		} else {
			if (!wsBranch.trim()) return;
			await onProvisionWorkspace({
				mode: addMode,
				sourceRepoPath: wsPath.trim(),
				branch: wsBranch.trim(),
				baseRef: wsBaseRef.trim() || "HEAD",
				name: wsName.trim() || undefined,
			});
		}
		setWsPath("");
		setWsName("");
		setWsBranch("");
		setWsBaseRef("HEAD");
		setShowAddWs(false);
	};

	const handleSubmitTask = async (workspaceId: string) => {
		const title = taskTitle.trim() || "New Task";
		await onCreateTask(workspaceId, title, taskMode);
		setTaskTitle("");
		setTaskMode("write");
		setAddingTaskForWs(null);
	};

	return (
		<aside className="flex h-full w-64 shrink-0 flex-col border-r border-[#283042] bg-[#151922]">
			<div className="flex items-center justify-between border-b border-[#283042] px-3 py-2.5">
				<div>
					<div className="text-sm font-semibold tracking-wide text-[#e6e9ef]">PiHelm</div>
					<div className="text-[11px] text-[#8b95a7]">Pi-only workbench · M3</div>
				</div>
				<button
					type="button"
					data-testid="open-settings-btn"
					onClick={onOpenSettings}
					className="rounded p-1.5 text-[#8b95a7] hover:bg-[#1c2230] hover:text-[#e6e9ef]"
					title="Settings"
				>
					<Settings size={15} />
				</button>
			</div>

			<div className="flex items-center justify-between px-3 py-2">
				<span className="text-[11px] font-medium uppercase tracking-wider text-[#8b95a7]">
					Workspaces
				</span>
				<button
					type="button"
					data-testid="toggle-add-workspace-btn"
					onClick={() => setShowAddWs((v) => !v)}
					className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-sky-400 hover:bg-[#1c2230]"
				>
					<FolderPlus size={13} />
					Add
				</button>
			</div>

			{showAddWs && (
				<div className="mx-2 mb-2 space-y-1.5 rounded border border-[#283042] bg-[#0f1115] p-2">
					<div className="grid grid-cols-3 gap-1 text-[10px]">
						{(["existing", "worktree", "standalone-clone"] as AddMode[]).map((m) => (
							<button
								key={m}
								type="button"
								data-testid={`ws-mode-${m}`}
								onClick={() => setAddMode(m)}
								className={`rounded py-1 ${addMode === m ? "bg-sky-600 text-white" : "bg-[#151922] text-[#8b95a7] hover:bg-[#1c2230]"}`}
							>
								{m === "standalone-clone" ? "Clone" : m === "worktree" ? "Worktree" : "Existing"}
							</button>
						))}
					</div>
					<input
						data-testid="workspace-path-input"
						type="text"
						placeholder={addMode === "existing" ? "Directory path..." : "Source Git repo path..."}
						value={wsPath}
						onChange={(e) => {
							const next = e.target.value;
							setWsPath(next);
							if (addMode === "worktree" && usesStandaloneClonePolicy({ path: next })) {
								setAddMode("standalone-clone");
							}
						}}
						className="w-full rounded border border-[#283042] bg-[#151922] px-2 py-1 text-xs text-[#e6e9ef] outline-none focus:border-sky-500"
					/>
					<input
						data-testid="workspace-name-input"
						type="text"
						placeholder="Display name (optional)"
						value={wsName}
						onChange={(e) => setWsName(e.target.value)}
						className="w-full rounded border border-[#283042] bg-[#151922] px-2 py-1 text-xs text-[#e6e9ef] outline-none focus:border-sky-500"
					/>
					{addMode !== "existing" && (
						<>
							<input
								data-testid="workspace-branch-input"
								type="text"
								placeholder="New branch (e.g. dev/task-a)"
								value={wsBranch}
								onChange={(e) => setWsBranch(e.target.value)}
								className="w-full rounded border border-[#283042] bg-[#151922] px-2 py-1 text-xs text-[#e6e9ef] outline-none focus:border-sky-500"
							/>
							{wsBranch.trim() && (
								<div className="truncate text-[10px] text-[#8b95a7]">
									slug: <span className="font-mono text-sky-300">{worktreeSlugify(wsBranch)}</span>
								</div>
							)}
							<input
								data-testid="workspace-baseref-input"
								type="text"
								placeholder="Base ref (default HEAD)"
								value={wsBaseRef}
								onChange={(e) => setWsBaseRef(e.target.value)}
								className="w-full rounded border border-[#283042] bg-[#151922] px-2 py-1 text-xs text-[#e6e9ef] outline-none focus:border-sky-500"
							/>
							{clonePolicyRequired && (
								<div className="rounded bg-amber-500/10 px-1.5 py-1 text-[10px] text-amber-300">
									Policy requires standalone clone for ason-cli / ext-docs repositories.
								</div>
							)}
						</>
					)}
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							onClick={async () => {
								const selected = await onBrowseWorkspace();
								if (selected) setWsPath(selected);
							}}
							className="rounded border border-[#283042] px-2 py-1 text-[11px] text-[#8b95a7] hover:bg-[#1c2230]"
						>
							Browse
						</button>
						<button
							type="button"
							data-testid="register-workspace-submit"
							onClick={handleSubmitWs}
							className="ml-auto rounded bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-500"
						>
							{addMode === "existing" ? "Add" : "Create"}
						</button>
					</div>
				</div>
			)}

			<div className="flex-1 overflow-y-auto px-2 pb-3">
				{workspaces.length === 0 && (
					<div className="px-2 py-4 text-xs text-[#8b95a7]">
						No workspaces registered yet. Add an existing folder, Git worktree, or standalone clone to start.
					</div>
				)}
				{workspaces.map((ws) => {
					const wsTasks = tasks.filter((t) => t.workspaceId === ws.workspaceId && t.status !== "archived");
					const summary = gitSummaries[ws.workspaceId];
					const changeCount = summary?.counts.all ?? ws.initialDirtyCount;
					return (
						<div key={ws.workspaceId} className="mb-3" data-testid={`workspace-group-${ws.workspaceId}`}>
							<div className="flex items-center justify-between px-1.5 py-1">
								<div className="min-w-0">
									<div className="flex items-center gap-1.5">
										<span className="truncate text-xs font-medium text-[#e6e9ef]">{ws.name}</span>
										{ws.isGitRepo && changeCount > 0 && (
											<span
												data-testid={`workspace-change-count-${ws.workspaceId}`}
												className="shrink-0 rounded bg-amber-500/20 px-1 text-[9px] font-medium text-amber-300"
											>
												{changeCount}
											</span>
										)}
									</div>
									<div className="flex items-center gap-1.5 text-[10px] text-[#8b95a7]">
										{ws.isGitRepo ? (
											<>
												<GitBranch size={10} />
												<span className="truncate">{summary?.branch ?? ws.initialBranch ?? "HEAD"}</span>
											</>
										) : (
											<span>non-git</span>
										)}
									</div>
								</div>
								<button
									type="button"
									data-testid={`new-task-btn-${ws.workspaceId}`}
									onClick={() => setAddingTaskForWs(addingTaskForWs === ws.workspaceId ? null : ws.workspaceId)}
									className="rounded p-1 text-[#8b95a7] hover:bg-[#1c2230] hover:text-[#e6e9ef]"
									title="New task in this workspace"
								>
									<Plus size={13} />
								</button>
							</div>

							{addingTaskForWs === ws.workspaceId && (
								<div className="mb-1.5 space-y-1 px-1">
									<div className="flex gap-1">
										<input
											data-testid={`new-task-title-${ws.workspaceId}`}
											type="text"
											placeholder="Task title..."
											value={taskTitle}
											onChange={(e) => setTaskTitle(e.target.value)}
											onKeyDown={(e) => {
												if (e.key === "Enter") void handleSubmitTask(ws.workspaceId);
											}}
											className="min-w-0 flex-1 rounded border border-[#283042] bg-[#0f1115] px-2 py-1 text-xs text-[#e6e9ef] outline-none focus:border-sky-500"
										/>
										<button
											type="button"
											data-testid={`new-task-submit-${ws.workspaceId}`}
											onClick={() => handleSubmitTask(ws.workspaceId)}
											className="rounded bg-sky-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-sky-500"
										>
											Go
										</button>
									</div>
									<label className="flex items-center gap-1.5 text-[10px] text-[#8b95a7]">
										<input
											type="checkbox"
											checked={taskMode === "read_only"}
											onChange={(e) => setTaskMode(e.target.checked ? "read_only" : "write")}
										/>
										Read-only task (bypass write occupancy)
									</label>
								</div>
							)}

							<div className="space-y-0.5 pl-1">
								{wsTasks.map((task) => {
									const rt = runtimes[task.sessionId];
									const status = rt?.status ?? task.status;
									const pendingCount = (pendingUi[task.sessionId] ?? []).length;
									const isActive = activeSessionId === task.sessionId;
									return (
										<div
											key={task.taskId}
											className={`group flex items-center gap-1 rounded pr-1 transition ${
												isActive ? "bg-[#1c2230] ring-1 ring-sky-500/40" : "hover:bg-[#1c2230]/60"
											}`}
										>
											<button
												type="button"
												data-testid={`task-item-${task.sessionId}`}
												onClick={() => onSelectSession(task.sessionId)}
												className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-xs text-[#e6e9ef]"
											>
												<span className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[status] ?? "bg-slate-500"}`} />
												<span className="min-w-0 flex-1 truncate">{task.title}</span>
												{task.accessMode === "read_only" && (
													<span className="shrink-0 rounded bg-sky-500/15 px-1 text-[9px] text-sky-300">RO</span>
												)}
												{pendingCount > 0 && (
													<span className="flex items-center gap-0.5 rounded bg-amber-500/20 px-1 py-0.5 text-[10px] font-medium text-amber-300">
														<CircleAlert size={10} />
														{pendingCount}
													</span>
												)}
											</button>
											<button
												type="button"
												data-testid={`archive-task-btn-${task.taskId}`}
												onClick={() => onArchiveTask(task.taskId)}
												title="Archive task (does not delete workspace)"
												className="rounded p-1 text-[#8b95a7] opacity-0 hover:bg-[#252d40] hover:text-[#e6e9ef] group-hover:opacity-100"
											>
												<Archive size={11} />
											</button>
										</div>
									);
								})}
							</div>
						</div>
					);
				})}
			</div>
		</aside>
	);
}
