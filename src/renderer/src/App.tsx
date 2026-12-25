import { useCallback, useEffect } from "react";
import { useAtom, useAtomValue, useSetAtom, useStore } from "jotai";
import type {
	ChatMessage,
	PendingUiRequest,
	RuntimeEventEnvelope,
	RuntimeStateSnapshot,
	SessionRecord,
	TaskAccessMode,
	WorkspaceRecord,
} from "@shared/identity";
import {
	activeDocumentBySessionIdAtom,
	activeSessionIdAtom,
	activeTerminalIdAtom,
	appInfoAtom,
	centerViewModeBySessionIdAtom,
	docViewStateByKeyAtom,
	enforceHotSessionBudget,
	getAtomCacheMetrics,
	getSessionDraftAtom,
	getSessionMessagesAtom,
	getSessionPendingUiAtom,
	getSessionScrollAnchorAtom,
	getSessionScrollTopAtom,
	gitRevisionByWorkspaceIdAtom,
	gitSummaryByTaskIdAtom,
	gitSummaryByWorkspaceIdAtom,
	pendingUiBySessionIdAtom,
	pinnedTerminalIdAtom,
	pruneDeletedSessionAtoms,
	quickOpenOpenAtom,
	runtimeStateBySessionIdAtom,
	selectedDiffBySessionIdAtom,
	sessionsByIdAtom,
	setDocViewStateBounded,
	settingsAtom,
	settingsOpenAtom,
	statusBannerAtom,
	tasksAtom,
	terminalsByIdAtom,
	touchHotSession,
	workspacesAtom,
	workspaceSearchOpenAtom,
	type ActiveDocumentTarget,
	type AtomCacheMetrics,
	type DocumentViewState,
	type SessionSwitchHitKind,
} from "./atoms/workbenchAtoms";

export interface PiHelmPerfMetrics {
	dataCacheHits: number;
	paneReuses: number;
	coldLoads: number;
	evictedRestores: number;
	evictions: number;
	prunedSessions: number;
	lastHitKind: SessionSwitchHitKind | null;
	lastSwitchSessionId: string | null;
	atomCache: AtomCacheMetrics;
}

declare global {
	interface Window {
		__pihelmPerf?: {
			getMetrics: () => PiHelmPerfMetrics;
		};
	}
}

const perfCounters = {
	dataCacheHits: 0,
	paneReuses: 0,
	coldLoads: 0,
	evictedRestores: 0,
	evictions: 0,
	prunedSessions: 0,
	lastHitKind: null as SessionSwitchHitKind | null,
	lastSwitchSessionId: null as string | null,
};

let activeSessionPaneMounted = false;
let activateSeq = 0;
let docOpenNonceSeq = 1;
function nextDocOpenNonce(): number {
	docOpenNonceSeq += 1;
	return docOpenNonceSeq;
}

function runHotBudgetEnforcement(store: ReturnType<typeof useStore>): void {
	const activeSid = store.get(activeSessionIdAtom);
	const runtimes = store.get(runtimeStateBySessionIdAtom);
	const protectedIds = new Set<string>();
	if (activeSid) protectedIds.add(activeSid);
	for (const rt of Object.values(runtimes)) {
		if (rt.isStreaming || rt.status === "starting") {
			protectedIds.add(rt.sessionId);
		}
	}
	const evicted = enforceHotSessionBudget(store, activeSid, protectedIds, (id) => {
		const s = store.get(sessionsByIdAtom)[id];
		return Boolean(s?.sessionFile) || store.get(getSessionMessagesAtom(id)).length === 0;
	});
	perfCounters.evictions += evicted.length;
}
import { Sidebar } from "./components/Sidebar";
import { SessionPane } from "./components/SessionPane";
import { DiffViewerPanel } from "./components/DiffViewerPanel";
import { DocumentViewerPanel } from "./components/DocumentViewerPanel";
import { WorkspaceInspector } from "./components/WorkspaceInspector";
import { TerminalDock } from "./components/TerminalDock";
import { SettingsModal } from "./components/SettingsModal";
import { QuickOpenModal } from "./components/QuickOpenModal";
import { WorkspaceSearchModal } from "./components/WorkspaceSearchModal";

function useRefreshGit() {
	const setGitByWorkspace = useSetAtom(gitSummaryByWorkspaceIdAtom);
	const setGitByTask = useSetAtom(gitSummaryByTaskIdAtom);
	const setGitRevision = useSetAtom(gitRevisionByWorkspaceIdAtom);

	const bumpGitRevision = useCallback(
		(workspaceId: string) => {
			setGitRevision((prev) => ({ ...prev, [workspaceId]: (prev[workspaceId] ?? 0) + 1 }));
		},
		[setGitRevision],
	);

	const refreshWorkspaceGit = useCallback(
		async (workspaceId: string, baselineHead?: string, preExistingFiles?: string[]) => {
			const res = await window.pihelm.gitGetSummary({ workspaceId, baselineHead, preExistingFiles });
			if (res.ok && res.data) {
				setGitByWorkspace((prev) => ({ ...prev, [workspaceId]: res.data! }));
			}
		},
		[setGitByWorkspace],
	);

	const refreshTaskGit = useCallback(
		async (taskId: string, workspaceId: string, baselineHead?: string, preExistingFiles?: string[], isPriority = false) => {
			const res = await window.pihelm.gitGetSummary({ workspaceId, baselineHead, preExistingFiles, isPriority });
			if (res.ok && res.data) {
				setGitByTask((prev) => ({ ...prev, [taskId]: res.data! }));
				setGitByWorkspace((prev) => ({ ...prev, [workspaceId]: res.data! }));
			}
		},
		[setGitByTask, setGitByWorkspace],
	);

	return { refreshWorkspaceGit, refreshTaskGit, bumpGitRevision };
}

const LAST_ACTIVE_SESSION_KEY = "pihelm:lastActiveSessionId";

function useActivateSession() {
	const store = useStore();
	const setActiveSessionId = useSetAtom(activeSessionIdAtom);
	const { refreshTaskGit } = useRefreshGit();

	return useCallback(
		async (sessionId: string | null) => {
			const seq = ++activateSeq;
			setActiveSessionId(sessionId);
			try {
				if (sessionId) localStorage.setItem(LAST_ACTIVE_SESSION_KEY, sessionId);
				else localStorage.removeItem(LAST_ACTIVE_SESSION_KEY);
			} catch {
				// Ignore storage quota / privacy failures
			}
			if (!sessionId) return;

			// M5: hot-6 LRU tracking & evicted-pane protection for streaming/starting sessions.
			const runtimes = store.get(runtimeStateBySessionIdAtom);
			const protectedIds = new Set<string>([sessionId]);
			for (const rt of Object.values(runtimes)) {
				if (rt.isStreaming || rt.status === "starting") {
					protectedIds.add(rt.sessionId);
				}
			}
			const { hitKind, evictedIds } = touchHotSession(store, sessionId, protectedIds, (id) => {
				const s = store.get(sessionsByIdAtom)[id];
				return Boolean(s?.sessionFile) || store.get(getSessionMessagesAtom(id)).length === 0;
			});
			if (hitKind === "data_cache_hit") perfCounters.dataCacheHits += 1;
			else if (hitKind === "evicted_restore") perfCounters.evictedRestores += 1;
			else perfCounters.coldLoads += 1;
			if (activeSessionPaneMounted) perfCounters.paneReuses += 1;
			perfCounters.evictions += evictedIds.length;
			perfCounters.lastHitKind = hitKind;
			perfCounters.lastSwitchSessionId = sessionId;

			const sess = store.get(sessionsByIdAtom)[sessionId];
			if (sess) {
				const task = store.get(tasksAtom).find((t) => t.taskId === sess.taskId);
				const hasCachedSummary = task ? Boolean(store.get(gitSummaryByTaskIdAtom)[task.taskId]) : false;
				if (task && task.status !== "archived" && (hitKind !== "data_cache_hit" || !hasCachedSummary)) {
					void refreshTaskGit(task.taskId, sess.workspaceId, task.initialHead, task.initialDirtyFiles, true);
				}
			}
			const msgAtom = getSessionMessagesAtom(sessionId);
			if (hitKind === "evicted_restore" || store.get(msgAtom).length === 0) {
				const res = await window.pihelm.getSessionMessages(sessionId);
				if (seq !== activateSeq) return;
				if (res.ok && res.data && store.get(msgAtom).length <= res.data.length) {
					store.set(msgAtom, res.data);
				}
			}
		},
		[store, setActiveSessionId, refreshTaskGit],
	);
}

function StatusBannerBar() {
	const [banner, setBanner] = useAtom(statusBannerAtom);
	if (!banner) return null;
	return (
		<div
			data-testid="status-banner"
			className="flex items-center justify-between border-b border-rose-500/40 bg-rose-500/15 px-4 py-1.5 text-xs text-rose-200"
		>
			<span className="truncate">{banner}</span>
			<button
				type="button"
				onClick={() => setBanner(null)}
				className="ml-3 rounded px-1.5 py-0.5 text-[10px] hover:bg-rose-500/25"
			>
				Dismiss
			</button>
		</div>
	);
}

function SidebarContainer() {
	const store = useStore();
	const workspaces = useAtomValue(workspacesAtom);
	const tasks = useAtomValue(tasksAtom);
	const runtimes = useAtomValue(runtimeStateBySessionIdAtom);
	const pendingUi = useAtomValue(pendingUiBySessionIdAtom);
	const gitSummaries = useAtomValue(gitSummaryByWorkspaceIdAtom);
	const [activeSessionId, setActiveSessionId] = useAtom(activeSessionIdAtom);
	const setSettingsOpen = useSetAtom(settingsOpenAtom);
	const setBanner = useSetAtom(statusBannerAtom);
	const activateSession = useActivateSession();

	const handleSelectSession = async (sessionId: string) => {
		await activateSession(sessionId);
	};

	const handleRegisterWorkspace = async (path: string, name?: string) => {
		const res = await window.pihelm.registerWorkspace({ path, name, mode: "existing" });
		if (!res.ok) {
			setBanner(res.error || "Failed to register workspace");
			return;
		}
		setBanner(null);
	};

	const handleProvisionWorkspace = async (input: {
		mode: "worktree" | "standalone-clone";
		sourceRepoPath: string;
		branch: string;
		baseRef?: string;
		name?: string;
	}) => {
		const res = await window.pihelm.provisionWorkspace({
			operationId: `op-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
			...input,
		});
		if (!res.ok) {
			setBanner(res.error || "Failed to provision workspace");
			return;
		}
		setBanner(null);
	};

	const handleCreateTask = async (workspaceId: string, title: string, accessMode: TaskAccessMode) => {
		const res = await window.pihelm.createTask({ workspaceId, title, accessMode });
		if (!res.ok || !res.data) {
			setBanner(res.error || "Failed to create task");
			return;
		}
		setBanner(null);
		await activateSession(res.data.session.id);
	};

	const handleArchiveTask = async (taskId: string) => {
		const res = await window.pihelm.archiveTask(taskId);
		if (!res.ok) {
			setBanner(res.error || "Failed to archive task");
			return;
		}
		const currentSid = store.get(activeSessionIdAtom);
		const currentSess = currentSid ? store.get(sessionsByIdAtom)[currentSid] : null;
		if (currentSess?.taskId === taskId) {
			setActiveSessionId(null);
		}
	};

	return (
		<Sidebar
			workspaces={workspaces}
			tasks={tasks}
			runtimes={runtimes}
			pendingUi={pendingUi}
			gitSummaries={gitSummaries}
			activeSessionId={activeSessionId}
			onSelectSession={handleSelectSession}
			onRegisterWorkspace={handleRegisterWorkspace}
			onProvisionWorkspace={handleProvisionWorkspace}
			onBrowseWorkspace={async () => {
				const res = await window.pihelm.selectDirectory();
				return res.ok ? res.data ?? null : null;
			}}
			onCreateTask={handleCreateTask}
			onArchiveTask={handleArchiveTask}
			onOpenSettings={() => setSettingsOpen(true)}
		/>
	);
}

/**
 * M3.2: Subscribes strictly to the active session's primitive atoms so background
 * Agent streaming in any other session causes ZERO re-renders here.
 */
function ActiveSessionPane({
	session,
	workspace,
	runtime,
}: {
	session: SessionRecord;
	workspace: WorkspaceRecord;
	runtime: RuntimeStateSnapshot | null;
}) {
	const store = useStore();
	const msgAtom = getSessionMessagesAtom(session.id);
	const draftAtom = getSessionDraftAtom(session.id);
	const pendingUiAtom = getSessionPendingUiAtom(session.id);
	const scrollTopAtom = getSessionScrollTopAtom(session.id);
	const scrollAnchorAtom = getSessionScrollAnchorAtom(session.id);

	const messages = useAtomValue(msgAtom);
	const [draft, setDraft] = useAtom(draftAtom);
	const pendingUi = useAtomValue(pendingUiAtom);
	const [scrollTop, setScrollTop] = useAtom(scrollTopAtom);
	const [scrollAnchor, setScrollAnchor] = useAtom(scrollAnchorAtom);
	const setRuntimes = useSetAtom(runtimeStateBySessionIdAtom);
	const setBanner = useSetAtom(statusBannerAtom);

	useEffect(() => {
		activeSessionPaneMounted = true;
		return () => {
			activeSessionPaneMounted = false;
		};
	}, []);

	const ensureStarted = async (): Promise<RuntimeStateSnapshot | null> => {
		const existing = store.get(runtimeStateBySessionIdAtom)[session.id];
		if (existing) return existing;
		const res = await window.pihelm.startSession(session.id);
		if (!res.ok || !res.data) {
			setBanner(res.error || "Failed to start Pi");
			return null;
		}
		setRuntimes((prev) => ({ ...prev, [session.id]: res.data! }));
		setBanner(null);
		return res.data;
	};

	const handleSend = async (text: string, streamingBehavior?: "steer" | "followUp") => {
		const rt = await ensureStarted();
		if (!rt) return;

		const localUserMsg: ChatMessage = {
			id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
			role: "user",
			text,
			timestamp: new Date().toISOString(),
		};
		store.set(msgAtom, [...store.get(msgAtom), localUserMsg]);

		const res = await window.pihelm.sendPrompt(
			{ sessionId: rt.sessionId, agentId: rt.agentId, runtimeGeneration: rt.runtimeGeneration },
			text,
			streamingBehavior,
		);
		if (!res.ok) {
			setBanner(res.error || "Failed to send prompt");
		}
	};

	const handleRestart = async () => {
		const res = await window.pihelm.restartSession(session.id);
		if (!res.ok || !res.data) {
			setBanner(res.error || "Failed to restart Pi");
			return;
		}
		setRuntimes((prev) => ({ ...prev, [session.id]: res.data! }));
		const histRes = await window.pihelm.getSessionMessages(session.id);
		if (histRes.ok && histRes.data) {
			store.set(msgAtom, histRes.data);
		}
		setBanner(null);
	};

	const handleStop = async () => {
		if (!runtime) return;
		await window.pihelm.stopSession({
			sessionId: runtime.sessionId,
			agentId: runtime.agentId,
			runtimeGeneration: runtime.runtimeGeneration,
		});
	};

	const handleAbort = async () => {
		if (!runtime) return;
		await window.pihelm.abortSession({
			sessionId: runtime.sessionId,
			agentId: runtime.agentId,
			runtimeGeneration: runtime.runtimeGeneration,
		});
	};

	const handleRespondUi = async (
		req: PendingUiRequest,
		response: { confirmed?: boolean; value?: string; cancelled?: boolean },
	) => {
		const res = await window.pihelm.respondUi(
			{ sessionId: req.sessionId, agentId: req.agentId, runtimeGeneration: req.runtimeGeneration },
			req.requestId,
			response,
		);
		if (!res.ok) {
			setBanner(res.error || "UI response rejected");
		}
	};

	return (
		<SessionPane
			session={session}
			workspace={workspace}
			runtime={runtime}
			messages={messages}
			pendingUi={pendingUi}
			draft={draft}
			scrollTop={scrollTop}
			scrollAnchor={scrollAnchor}
			onScrollChange={(nextTop) => {
				if (scrollTop !== nextTop) setScrollTop(nextTop);
			}}
			onScrollAnchorChange={(nextAnchor) => {
				setScrollAnchor(nextAnchor);
			}}
			onDraftChange={setDraft}
			onStart={async () => {
				await ensureStarted();
			}}
			onRestart={handleRestart}
			onStop={handleStop}
			onSend={handleSend}
			onAbort={handleAbort}
			onRespondUi={handleRespondUi}
		/>
	);
}

function CenterStageContainer() {
	const store = useStore();
	const activeSessionId = useAtomValue(activeSessionIdAtom);
	const sessionsById = useAtomValue(sessionsByIdAtom);
	const tasks = useAtomValue(tasksAtom);
	const workspaces = useAtomValue(workspacesAtom);
	const runtimes = useAtomValue(runtimeStateBySessionIdAtom);
	const selectedDiffBySession = useAtomValue(selectedDiffBySessionIdAtom);
	const activeDocBySession = useAtomValue(activeDocumentBySessionIdAtom);
	const docViewStateByKey = useAtomValue(docViewStateByKeyAtom);
	const centerViewBySession = useAtomValue(centerViewModeBySessionIdAtom);
	const gitRevisions = useAtomValue(gitRevisionByWorkspaceIdAtom);
	const setCenterViewBySession = useSetAtom(centerViewModeBySessionIdAtom);
	const setActiveDocBySession = useSetAtom(activeDocumentBySessionIdAtom);

	const activeSession = activeSessionId ? sessionsById[activeSessionId] ?? null : null;
	const activeTask = activeSession ? tasks.find((t) => t.taskId === activeSession.taskId) ?? null : null;
	const activeWorkspace = activeSession
		? workspaces.find((w) => w.workspaceId === activeSession.workspaceId) ?? null
		: null;
	const activeRuntime = activeSession ? runtimes[activeSession.id] ?? null : null;
	const activeSelectedDiff = activeSession ? selectedDiffBySession[activeSession.id] ?? null : null;
	const activeDocument = activeSession ? activeDocBySession[activeSession.id] ?? null : null;
	const activeCenterView = activeSession ? centerViewBySession[activeSession.id] ?? "session" : "session";

	const handleSaveViewState = useCallback(
		(key: string, patch: Partial<DocumentViewState>) => {
			setDocViewStateBounded(store, key, patch);
		},
		[store],
	);

	if (activeSession && activeWorkspace && activeCenterView === "document" && activeDocument) {
		const viewKey = `${activeSession.id}::${activeWorkspace.workspaceId}::${activeDocument.relativePath}`;
		return (
			<DocumentViewerPanel
				sessionId={activeSession.id}
				workspace={activeWorkspace}
				target={activeDocument}
				refreshVersion={gitRevisions[activeWorkspace.workspaceId] ?? 0}
				savedViewState={docViewStateByKey[viewKey]}
				onSaveViewState={handleSaveViewState}
				onBackToSession={() =>
					setCenterViewBySession((prev) => ({ ...prev, [activeSession.id]: "session" }))
				}
			/>
		);
	}

	if (activeSession && activeWorkspace && activeCenterView === "diff" && activeSelectedDiff) {
		return (
			<DiffViewerPanel
				sessionId={activeSession.id}
				workspace={activeWorkspace}
				baselineHead={activeTask?.initialHead ?? activeWorkspace.initialHead}
				target={activeSelectedDiff}
				refreshVersion={gitRevisions[activeWorkspace.workspaceId] ?? 0}
				onBackToSession={() =>
					setCenterViewBySession((prev) => ({ ...prev, [activeSession.id]: "session" }))
				}
				onOpenFile={(relativePath) => {
					setActiveDocBySession((prev) => ({
						...prev,
						[activeSession.id]: {
							workspaceId: activeWorkspace.workspaceId,
							relativePath,
							openNonce: nextDocOpenNonce(),
						},
					}));
					setCenterViewBySession((prev) => ({ ...prev, [activeSession.id]: "document" }));
				}}
			/>
		);
	}

	if (!activeSession || !activeWorkspace || activeTask?.status === "archived") {
		return (
			<SessionPane
				session={null}
				workspace={null}
				runtime={null}
				messages={[]}
				pendingUi={[]}
				draft=""
				onDraftChange={() => {}}
				onStart={async () => {}}
				onRestart={async () => {}}
				onStop={async () => {}}
				onSend={async () => {}}
				onAbort={async () => {}}
				onRespondUi={async () => {}}
			/>
		);
	}

	return (
		<ActiveSessionPane
			session={activeSession}
			workspace={activeWorkspace}
			runtime={activeRuntime}
		/>
	);
}

function WorkspaceInspectorContainer() {
	const store = useStore();
	const activeSessionId = useAtomValue(activeSessionIdAtom);
	const sessionsById = useAtomValue(sessionsByIdAtom);
	const tasks = useAtomValue(tasksAtom);
	const workspaces = useAtomValue(workspacesAtom);
	const runtimes = useAtomValue(runtimeStateBySessionIdAtom);
	const gitByTask = useAtomValue(gitSummaryByTaskIdAtom);
	const gitByWorkspace = useAtomValue(gitSummaryByWorkspaceIdAtom);
	const selectedDiffBySession = useAtomValue(selectedDiffBySessionIdAtom);
	const setSelectedDiffBySession = useSetAtom(selectedDiffBySessionIdAtom);
	const setCenterViewBySession = useSetAtom(centerViewModeBySessionIdAtom);
	const setActiveSessionId = useSetAtom(activeSessionIdAtom);
	const setQuickOpen = useSetAtom(quickOpenOpenAtom);
	const setSearchOpen = useSetAtom(workspaceSearchOpenAtom);
	const setBanner = useSetAtom(statusBannerAtom);
	const { refreshTaskGit, refreshWorkspaceGit, bumpGitRevision } = useRefreshGit();

	const activeSession = activeSessionId ? sessionsById[activeSessionId] ?? null : null;
	const activeTask = activeSession ? tasks.find((t) => t.taskId === activeSession.taskId) ?? null : null;
	const activeWorkspace = activeSession
		? workspaces.find((w) => w.workspaceId === activeSession.workspaceId) ?? null
		: null;
	const activeRuntime = activeSession ? runtimes[activeSession.id] ?? null : null;
	const activeGitSummary = activeTask
		? gitByTask[activeTask.taskId] ?? (activeWorkspace ? gitByWorkspace[activeWorkspace.workspaceId] ?? null : null)
		: activeWorkspace
			? gitByWorkspace[activeWorkspace.workspaceId] ?? null
			: null;
	const activeSelectedDiff = activeSession ? selectedDiffBySession[activeSession.id] ?? null : null;

	const handleCleanupWorkspace = async (workspaceId: string, allowIgnoredFiles?: boolean) => {
		const res = await window.pihelm.cleanupWorkspace(workspaceId, true, allowIgnoredFiles);
		if (!res.ok) {
			const payload = res.data as { ignoredFiles?: { count: number; sample: string[] } } | undefined;
			if (res.errorCode === "WORKSPACE_HAS_IGNORED_FILES" && payload?.ignoredFiles) {
				setBanner(res.error || "Workspace contains ignored files; review confirmation panel.");
				return { ok: false, errorCode: res.errorCode, ignoredFiles: payload.ignoredFiles };
			}
			setBanner(res.error || "Cleanup refused");
			return { ok: false, errorCode: res.errorCode };
		}
		const currentSid = store.get(activeSessionIdAtom);
		const currentSess = currentSid ? store.get(sessionsByIdAtom)[currentSid] : null;
		if (currentSess?.workspaceId === workspaceId) {
			setActiveSessionId(null);
		}
		setBanner(null);
		return { ok: true };
	};

	return (
		<WorkspaceInspector
			workspace={activeWorkspace}
			task={activeTask}
			runtime={activeRuntime}
			gitSummary={activeGitSummary}
			selectedDiff={activeSelectedDiff}
			onRefreshGit={async () => {
				if (!activeWorkspace) return;
				// P1-11: bump revision so any open DiffViewerPanel reloads immediately.
				bumpGitRevision(activeWorkspace.workspaceId);
				if (activeTask) {
					await refreshTaskGit(
						activeTask.taskId,
						activeWorkspace.workspaceId,
						activeTask.initialHead ?? activeWorkspace.initialHead,
						activeTask.initialDirtyFiles ?? [],
					);
				} else {
					await refreshWorkspaceGit(
						activeWorkspace.workspaceId,
						activeWorkspace.initialHead,
						activeWorkspace.initialDirtyFiles,
					);
				}
			}}
			onSelectDiff={(target) => {
				if (!activeSession || !activeWorkspace) return;
				setSelectedDiffBySession((prev) => ({ ...prev, [activeSession.id]: target }));
				setCenterViewBySession((prev) => ({ ...prev, [activeSession.id]: "diff" }));
				// P1-11: force reload even when re-selecting the exact same file.
				bumpGitRevision(activeWorkspace.workspaceId);
			}}
			onOpenQuickOpen={() => setQuickOpen(true)}
			onOpenSearch={() => setSearchOpen(true)}
			onCleanupWorkspace={handleCleanupWorkspace}
		/>
	);
}

function TerminalDockContainer() {
	const terminalsById = useAtomValue(terminalsByIdAtom);
	const [activeTerminalId, setActiveTerminalId] = useAtom(activeTerminalIdAtom);
	const [pinnedTerminalId, setPinnedTerminalId] = useAtom(pinnedTerminalIdAtom);
	const activeSessionId = useAtomValue(activeSessionIdAtom);
	const sessionsById = useAtomValue(sessionsByIdAtom);
	const tasks = useAtomValue(tasksAtom);
	const runtimes = useAtomValue(runtimeStateBySessionIdAtom);
	const setBanner = useSetAtom(statusBannerAtom);

	const activeSession = activeSessionId ? sessionsById[activeSessionId] ?? null : null;
	const activeTask = activeSession ? tasks.find((t) => t.taskId === activeSession.taskId) ?? null : null;
	const activeRuntime = activeSession ? runtimes[activeSession.id] ?? null : null;

	return (
		<TerminalDock
			terminals={Object.values(terminalsById)}
			activeTerminalId={activeTerminalId}
			pinnedTerminalId={pinnedTerminalId}
			activeTask={activeTask}
			activeSession={activeSession}
			activeRuntime={activeRuntime}
			tasks={tasks}
			onSelectTerminal={(id) => setActiveTerminalId(id)}
			onTogglePin={(id) => setPinnedTerminalId((prev) => (prev === id ? null : id))}
			onError={(msg) => setBanner(msg)}
		/>
	);
}

function SettingsModalContainer() {
	const [settingsOpen, setSettingsOpen] = useAtom(settingsOpenAtom);
	const appInfo = useAtomValue(appInfoAtom);
	const [settings, setSettings] = useAtom(settingsAtom);
	if (!settingsOpen) return null;
	return (
		<SettingsModal
			appInfo={appInfo}
			settings={settings}
			onClose={() => setSettingsOpen(false)}
			onSave={async (patch) => {
				const res = await window.pihelm.updateSettings(patch);
				if (res.ok && res.data) setSettings(res.data);
			}}
			onProbe={async (customPiPath) => {
				const res = await window.pihelm.probePi(customPiPath);
				return res.ok ? res.data ?? null : null;
			}}
		/>
	);
}

function QuickOpenModalContainer() {
	const [open, setOpen] = useAtom(quickOpenOpenAtom);
	const activeSessionId = useAtomValue(activeSessionIdAtom);
	const sessionsById = useAtomValue(sessionsByIdAtom);
	const workspaces = useAtomValue(workspacesAtom);
	const setActiveDoc = useSetAtom(activeDocumentBySessionIdAtom);
	const setCenterView = useSetAtom(centerViewModeBySessionIdAtom);
	if (!open) return null;
	const activeSession = activeSessionId ? sessionsById[activeSessionId] ?? null : null;
	const activeWorkspace = activeSession
		? workspaces.find((w) => w.workspaceId === activeSession.workspaceId) ?? null
		: null;
	return (
		<QuickOpenModal
			workspace={activeWorkspace}
			onClose={() => setOpen(false)}
			onOpenFile={(entry) => {
				if (!activeSession || !activeWorkspace) return;
				const next: ActiveDocumentTarget = {
					workspaceId: activeWorkspace.workspaceId,
					relativePath: entry.relativePath,
					openNonce: nextDocOpenNonce(),
				};
				setActiveDoc((prev) => ({ ...prev, [activeSession.id]: next }));
				setCenterView((prev) => ({ ...prev, [activeSession.id]: "document" }));
			}}
		/>
	);
}

function WorkspaceSearchModalContainer() {
	const [open, setOpen] = useAtom(workspaceSearchOpenAtom);
	const activeSessionId = useAtomValue(activeSessionIdAtom);
	const sessionsById = useAtomValue(sessionsByIdAtom);
	const workspaces = useAtomValue(workspacesAtom);
	const setActiveDoc = useSetAtom(activeDocumentBySessionIdAtom);
	const setCenterView = useSetAtom(centerViewModeBySessionIdAtom);
	const activateSession = useActivateSession();
	if (!open) return null;
	const activeSession = activeSessionId ? sessionsById[activeSessionId] ?? null : null;
	const activeWorkspace = activeSession
		? workspaces.find((w) => w.workspaceId === activeSession.workspaceId) ?? null
		: null;
	return (
		<WorkspaceSearchModal
			workspace={activeWorkspace}
			onClose={() => setOpen(false)}
			onOpenHit={(hit, query) => {
				if (hit.kind === "session" && hit.sessionId) {
					void activateSession(hit.sessionId);
					setCenterView((prev) => ({ ...prev, [hit.sessionId!]: "session" }));
					return;
				}
				if (!activeSession || !activeWorkspace) return;
				const target: ActiveDocumentTarget = {
					workspaceId: hit.workspaceId,
					relativePath: hit.relativePath,
					line: hit.line,
					column: hit.column,
					headingId: hit.headingId,
					paragraphIndex: hit.paragraphIndex,
					tableIndex: hit.tableIndex,
					rowIndex: hit.rowIndex,
					colIndex: hit.colIndex,
					highlightQuery: query,
					openNonce: nextDocOpenNonce(),
				};
				setActiveDoc((prev) => ({ ...prev, [activeSession.id]: target }));
				setCenterView((prev) => ({ ...prev, [activeSession.id]: "document" }));
			}}
		/>
	);
}

/**
 * Lean AppShell: mounts IPC event listeners via `useSetAtom` / `useStore` only.
 * Writes streaming events directly into per-session atoms so background agents
 * never trigger re-renders in unrelated sessions or containers.
 */
export function App() {
	const store = useStore();
	const setAppInfo = useSetAtom(appInfoAtom);
	const setSettings = useSetAtom(settingsAtom);
	const setWorkspaces = useSetAtom(workspacesAtom);
	const setTasks = useSetAtom(tasksAtom);
	const setSessionsById = useSetAtom(sessionsByIdAtom);
	const setRuntimes = useSetAtom(runtimeStateBySessionIdAtom);
	const setPendingUiMap = useSetAtom(pendingUiBySessionIdAtom);
	const setActiveSessionId = useSetAtom(activeSessionIdAtom);
	const setBanner = useSetAtom(statusBannerAtom);
	const setTerminalsById = useSetAtom(terminalsByIdAtom);
	const setActiveTerminalId = useSetAtom(activeTerminalIdAtom);
	const setPinnedTerminalId = useSetAtom(pinnedTerminalIdAtom);
	const setQuickOpen = useSetAtom(quickOpenOpenAtom);
	const setSearchOpen = useSetAtom(workspaceSearchOpenAtom);
	const { refreshWorkspaceGit, refreshTaskGit, bumpGitRevision } = useRefreshGit();
	const activateSession = useActivateSession();

	// M5: expose read-only perf diagnostics for benchmark & lifecycle E2E verification.
	useEffect(() => {
		window.__pihelmPerf = {
			getMetrics: () => ({
				...perfCounters,
				atomCache: getAtomCacheMetrics(store),
			}),
		};
		return () => {
			delete window.__pihelmPerf;
		};
	}, [store]);

	// M4: global Ctrl+P (Quick Open) & Ctrl+Shift+F (Workspace Search), skipping xterm focus.
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			const target = e.target as HTMLElement | null;
			if (target?.closest?.(".xterm")) return;
			if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "p") {
				e.preventDefault();
				setQuickOpen((v) => !v);
			} else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f") {
				e.preventDefault();
				setSearchOpen((v) => !v);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [setQuickOpen, setSearchOpen]);

	useEffect(() => {
		let cancelled = false;
		const loadInitial = async () => {
			const [infoRes, settingsRes, wsRes, sessRes, rtRes, termRes] = await Promise.all([
				window.pihelm.appInfo(),
				window.pihelm.getSettings(),
				window.pihelm.listWorkspaces(),
				window.pihelm.listSessions(),
				window.pihelm.listRuntimes(),
				window.pihelm.terminalList(),
			]);
			if (cancelled) return;
			if (termRes.ok && termRes.data) {
				const tMap: Record<string, (typeof termRes.data)[number]> = {};
				for (const t of termRes.data) tMap[t.terminalId] = t;
				setTerminalsById(tMap);
				if (termRes.data.length > 0) setActiveTerminalId((prev) => prev ?? termRes.data![0].terminalId);
			}
			if (infoRes.ok && infoRes.data) setAppInfo(infoRes.data);
			if (settingsRes.ok && settingsRes.data) setSettings(settingsRes.data);
			if (wsRes.ok && wsRes.data) {
				setWorkspaces(wsRes.data);
				for (const ws of wsRes.data) {
					if (ws.isGitRepo) void refreshWorkspaceGit(ws.workspaceId, ws.initialHead, ws.initialDirtyFiles);
				}
			}
			if (sessRes.ok && sessRes.data) {
				setTasks(sessRes.data.tasks);
				const map: Record<string, (typeof sessRes.data.sessions)[number]> = {};
				for (const s of sessRes.data.sessions) map[s.id] = s;
				setSessionsById(map);
				const activeTasks = sessRes.data.tasks.filter((t) => t.status !== "archived");
				const liveSessionIds = new Set(activeTasks.map((t) => t.sessionId));
				perfCounters.prunedSessions += pruneDeletedSessionAtoms(store, liveSessionIds);
				// P1-17: restore last selected non-archived task and load its message history immediately.
				let lastSid: string | null = null;
				try {
					lastSid = localStorage.getItem(LAST_ACTIVE_SESSION_KEY);
				} catch {
					lastSid = null;
				}
				const initialTask =
					activeTasks.find((t) => t.sessionId === lastSid) ??
					activeTasks[0] ??
					null;
				void activateSession(initialTask?.sessionId ?? null);
			}
			if (rtRes.ok && rtRes.data) {
				const rtMap: Record<string, RuntimeStateSnapshot> = {};
				for (const r of rtRes.data) rtMap[r.sessionId] = r;
				setRuntimes(rtMap);
			}
		};
		void loadInitial();

		const offWs = window.pihelm.onWorkspacesChanged((list) => {
			setWorkspaces(list);
			for (const ws of list) {
				if (ws.isGitRepo) void refreshWorkspaceGit(ws.workspaceId, ws.initialHead, ws.initialDirtyFiles);
			}
		});
		const offSess = window.pihelm.onSessionsChanged((data) => {
			setTasks(data.tasks);
			const map: Record<string, (typeof data.sessions)[number]> = {};
			for (const s of data.sessions) map[s.id] = s;
			setSessionsById(map);
			const liveSessionIds = new Set(data.tasks.filter((t) => t.status !== "archived").map((t) => t.sessionId));
			perfCounters.prunedSessions += pruneDeletedSessionAtoms(store, liveSessionIds);
			runHotBudgetEnforcement(store);
			const currentSid = store.get(activeSessionIdAtom);
			if (currentSid) {
				const curTask = data.tasks.find((t) => t.sessionId === currentSid);
				if (!curTask || curTask.status === "archived") {
					const fallback = data.tasks.find((t) => t.status !== "archived");
					void activateSession(fallback?.sessionId ?? null);
				}
			}
		});
		const offGit = window.pihelm.onGitChanged(({ workspaceId }) => {
			// P1-11: notify open DiffViewerPanel instances immediately via revision bump.
			bumpGitRevision(workspaceId);
			const wsTasks = store.get(tasksAtom).filter((t) => t.workspaceId === workspaceId && t.status !== "archived");
			if (wsTasks.length === 0) {
				const ws = store.get(workspacesAtom).find((w) => w.workspaceId === workspaceId);
				void refreshWorkspaceGit(workspaceId, ws?.initialHead, ws?.initialDirtyFiles);
				return;
			}
			for (const task of wsTasks) {
				void refreshTaskGit(task.taskId, workspaceId, task.initialHead, task.initialDirtyFiles ?? []);
			}
		});
		const offTermState = window.pihelm.onTerminalState((snap) => {
			setTerminalsById((prev) => ({ ...prev, [snap.terminalId]: snap }));
		});
		const offTermExit = window.pihelm.onTerminalExit(({ terminalId }) => {
			setTerminalsById((prev) => {
				const cur = prev[terminalId];
				if (!cur) return prev;
				return { ...prev, [terminalId]: { ...cur, connected: false } };
			});
		});
		// P1-15: remove closed terminal records, pins, and active selection synchronously.
		const offTermClosed = window.pihelm.onTerminalClosed(({ terminalId }) => {
			const nextMap = { ...store.get(terminalsByIdAtom) };
			delete nextMap[terminalId];
			setTerminalsById(nextMap);
			setPinnedTerminalId((prev) => (prev === terminalId ? null : prev));
			setActiveTerminalId((prev) => {
				if (prev !== terminalId) return prev;
				const remaining = Object.keys(nextMap);
				return remaining[0] ?? null;
			});
		});
		const offState = window.pihelm.onRuntimeState((state) => {
			setRuntimes((prev) => {
				if (state.status === "stopped" || state.status === "error") {
					const next = { ...prev };
					delete next[state.sessionId];
					return next;
				}
				return { ...prev, [state.sessionId]: state };
			});
			if (state.status === "error" && state.lastError) {
				setBanner(state.lastError);
			}
			// M5.1 (P1-19): immediately reclaim excess idle sessions when streaming finishes or stops.
			if (!state.isStreaming || state.status === "idle" || state.status === "stopped" || state.status === "error") {
				runHotBudgetEnforcement(store);
			}
		});
		const offUi = window.pihelm.onUiRequest((req) => {
			if (req.method === "notify") {
				setBanner(req.message || "Notification");
				return;
			}
			const uiAtom = getSessionPendingUiAtom(req.sessionId);
			const nextList = [...store.get(uiAtom).filter((x) => x.requestId !== req.requestId), req];
			store.set(uiAtom, nextList);
			setPendingUiMap((prev) => ({ ...prev, [req.sessionId]: nextList }));
		});
		const offEvt = window.pihelm.onRuntimeEvent((env: RuntimeEventEnvelope) => {
			const sid = env.identity.sessionId;
			if (env.eventType === "ui_resolved" && env.requestId) {
				const uiAtom = getSessionPendingUiAtom(sid);
				const nextList = store.get(uiAtom).filter((x) => x.requestId !== env.requestId);
				store.set(uiAtom, nextList);
				setPendingUiMap((prev) => ({ ...prev, [sid]: nextList }));
				return;
			}
			if (env.eventType === "message_start" && env.messageId) {
				const role = env.role ?? "assistant";
				if (role === "user") return;
				const msgAtom = getSessionMessagesAtom(sid);
				const list = store.get(msgAtom);
				if (list.some((m) => m.id === env.messageId)) return;
				const nextMsg: ChatMessage = {
					id: env.messageId!,
					role,
					text: env.text ?? "",
					timestamp: env.timestamp,
					streaming: role === "assistant",
				};
				store.set(msgAtom, [...list, nextMsg]);
				return;
			}
			if (env.eventType === "message_delta" && env.messageId && env.delta) {
				const msgAtom = getSessionMessagesAtom(sid);
				const list = [...store.get(msgAtom)];
				const idx = list.findIndex((m) => m.id === env.messageId);
				if (idx >= 0) {
					list[idx] = { ...list[idx], text: list[idx].text + env.delta!, streaming: true };
				} else {
					list.push({
						id: env.messageId!,
						role: "assistant",
						text: env.delta!,
						timestamp: env.timestamp,
						streaming: true,
					});
				}
				store.set(msgAtom, list);
				return;
			}
			if (env.eventType === "message_end" && env.messageId) {
				const role = env.role ?? "assistant";
				if (role === "user") return;
				const msgAtom = getSessionMessagesAtom(sid);
				const list = [...store.get(msgAtom)];
				const idx = list.findIndex((m) => m.id === env.messageId);
				if (idx >= 0) {
					list[idx] = { ...list[idx], text: env.text ?? list[idx].text, streaming: false };
				} else if (env.text) {
					list.push({
						id: env.messageId!,
						role,
						text: env.text,
						timestamp: env.timestamp,
						streaming: false,
					});
				}
				store.set(msgAtom, list);
				return;
			}
			if (env.eventType === "error" || env.eventType === "protocol_error") {
				if (env.error) setBanner(env.error);
			}
		});

		return () => {
			cancelled = true;
			offWs();
			offSess();
			offGit();
			offTermState();
			offTermExit();
			offTermClosed();
			offState();
			offUi();
			offEvt();
		};
	}, [
		store,
		setAppInfo,
		setSettings,
		setWorkspaces,
		setTasks,
		setSessionsById,
		setRuntimes,
		setPendingUiMap,
		setActiveSessionId,
		setBanner,
		setTerminalsById,
		setActiveTerminalId,
		setPinnedTerminalId,
		refreshWorkspaceGit,
		refreshTaskGit,
		bumpGitRevision,
		activateSession,
	]);

	return (
		<div className="flex h-screen flex-col overflow-hidden bg-[#0f1115] text-[#e6e9ef]">
			<StatusBannerBar />
			<div className="flex min-h-0 flex-1">
				<SidebarContainer />
				<CenterStageContainer />
				<WorkspaceInspectorContainer />
			</div>
			<TerminalDockContainer />
			<SettingsModalContainer />
			<QuickOpenModalContainer />
			<WorkspaceSearchModalContainer />
		</div>
	);
}
