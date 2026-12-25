import { app, dialog, ipcMain, shell, type BrowserWindow } from "electron";
import { mkdirSync } from "node:fs";
import {
	cancelProvisionSchema,
	cleanupWorkspaceSchema,
	createTaskSchema,
	docsListFilesSchema,
	docsReadFileSchema,
	fencedRuntimeSchema,
	gitFileDiffSchema,
	gitListBranchesSchema,
	gitSummarySchema,
	ipcChannels,
	piProbeSchema,
	provisionWorkspaceSchema,
	registerWorkspaceSchema,
	respondUiSchema,
	searchCancelSchema,
	searchRunSchema,
	sendPromptSchema,
	sessionIdSchema,
	taskIdSchema,
	terminalCreateSchema,
	terminalDraftActionSchema,
	terminalEditDraftSchema,
	terminalGrantAgentSchema,
	terminalIdSchema,
	terminalResizeSchema,
	terminalStageDraftSchema,
	terminalWriteSchema,
	updateSettingsSchema,
	workspaceIdSchema,
	type IpcResult,
} from "../../shared/ipc";
import type { AppInfo } from "../../shared/identity";
import { APP_ID, APP_NAME, APP_SCHEME } from "../appIdentity";
import type { SettingsStore } from "../settings/SettingsStore";
import type { WorkspaceStore } from "../workspaces/WorkspaceStore";
import { WorkspacePolicyError, type WorkspaceProvisioner } from "../workspaces/WorkspaceProvisioner";
import type { GitReviewService } from "../git/GitReviewService";
import type { GitRefsWatcher } from "../git/GitRefsWatcher";
import type { WorkspaceFileService } from "../documents/WorkspaceFileService";
import type { WorkspaceSearchService } from "../documents/WorkspaceSearchService";
import type { TerminalManager } from "../terminal/TerminalManager";
import type { SessionStore } from "../sessions/SessionStore";
import { readPiSessionHistory } from "../sessions/SessionHistoryReader";
import type { PiLocator } from "../pi/PiLocator";
import type { PiRuntimeManager } from "../pi/PiRuntimeManager";

function ok<T>(data: T): IpcResult<T> {
	return { ok: true, data };
}

function fail(error: unknown, errorCode?: string): IpcResult<never> {
	return {
		ok: false,
		errorCode,
		error: error instanceof Error ? error.message : String(error),
	};
}

export interface RegisterIpcDeps {
	getWindow: () => BrowserWindow | null;
	userDataDir: string;
	settingsStore: SettingsStore;
	workspaceStore: WorkspaceStore;
	workspaceProvisioner: WorkspaceProvisioner;
	gitReviewService: GitReviewService;
	gitRefsWatcher: GitRefsWatcher;
	workspaceFileService: WorkspaceFileService;
	workspaceSearchService: WorkspaceSearchService;
	terminalManager: TerminalManager;
	sessionStore: SessionStore;
	piLocator: PiLocator;
	runtimeManager: PiRuntimeManager;
}

export function registerIpcHandlers(deps: RegisterIpcDeps): void {
	const sendToRenderer = (channel: string, payload: unknown): void => {
		const win = deps.getWindow();
		if (win && !win.isDestroyed()) {
			win.webContents.send(channel, payload);
		}
	};

	ipcMain.handle(ipcChannels.appInfo, (): IpcResult<AppInfo> => {
		return ok({
			name: APP_NAME,
			version: app.getVersion(),
			appId: APP_ID,
			scheme: APP_SCHEME,
			userDataDir: deps.userDataDir,
			isPackaged: app.isPackaged,
		});
	});

	ipcMain.handle(ipcChannels.appSelectDirectory, async (): Promise<IpcResult<string | null>> => {
		const win = deps.getWindow();
		const res = win
			? await dialog.showOpenDialog(win, { properties: ["openDirectory"] })
			: await dialog.showOpenDialog({ properties: ["openDirectory"] });
		if (res.canceled || res.filePaths.length === 0) return ok(null);
		return ok(res.filePaths[0]);
	});

	ipcMain.handle(ipcChannels.settingsGet, () => ok(deps.settingsStore.get()));

	ipcMain.handle(ipcChannels.settingsUpdate, async (_evt, raw: unknown) => {
		const parsed = updateSettingsSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			return ok(await deps.settingsStore.update(parsed.data));
		} catch (err) {
			return fail(err);
		}
	});

	ipcMain.handle(ipcChannels.piProbe, async (_evt, raw: unknown) => {
		const parsed = piProbeSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const customPiPath = parsed.data?.customPiPath ?? deps.settingsStore.get().customPiPath;
		return ok(await deps.piLocator.probe(customPiPath));
	});

	ipcMain.handle(ipcChannels.workspacesList, () => ok(deps.workspaceStore.list()));

	ipcMain.handle(ipcChannels.workspacesRegister, async (_evt, raw: unknown) => {
		const parsed = registerWorkspaceSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			const ws = await deps.workspaceStore.registerWorkspace(parsed.data);
			if (ws.isGitRepo) deps.gitRefsWatcher.watch(ws.workspaceId, ws.rootPath);
			deps.gitReviewService.invalidateWorkspace(ws.workspaceId);
			sendToRenderer(ipcChannels.eventWorkspacesChanged, deps.workspaceStore.list());
			return ok(ws);
		} catch (err) {
			return fail(err, "WORKSPACE_REGISTER_FAILED");
		}
	});

	ipcMain.handle(ipcChannels.workspacesValidate, async (_evt, raw: unknown) => {
		const parsed = workspaceIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		return ok(await deps.workspaceStore.validateWorkspace(parsed.data.workspaceId));
	});

	ipcMain.handle(ipcChannels.workspacesRemove, async (_evt, raw: unknown) => {
		const parsed = workspaceIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const removed = await deps.workspaceStore.removeRegistration(parsed.data.workspaceId);
		if (removed) {
			deps.gitRefsWatcher.unwatch(parsed.data.workspaceId);
			deps.gitReviewService.invalidateWorkspace(parsed.data.workspaceId);
			sendToRenderer(ipcChannels.eventWorkspacesChanged, deps.workspaceStore.list());
		}
		return ok(removed);
	});

	ipcMain.handle(ipcChannels.workspacesProvision, async (_evt, raw: unknown) => {
		const parsed = provisionWorkspaceSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			const ws = await deps.workspaceProvisioner.provision(parsed.data);
			if (ws.isGitRepo) deps.gitRefsWatcher.watch(ws.workspaceId, ws.rootPath);
			deps.gitReviewService.invalidateWorkspace(ws.workspaceId);
			sendToRenderer(ipcChannels.eventWorkspacesChanged, deps.workspaceStore.list());
			return ok(ws);
		} catch (err) {
			const code = err instanceof WorkspacePolicyError ? err.code : "WORKSPACE_PROVISION_FAILED";
			return fail(err, code);
		}
	});

	ipcMain.handle(ipcChannels.workspacesCancelProvision, (_evt, raw: unknown) => {
		const parsed = cancelProvisionSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		return ok(deps.workspaceProvisioner.cancel(parsed.data.operationId));
	});

	ipcMain.handle(ipcChannels.workspacesListProvisioning, () => ok(deps.workspaceProvisioner.listJournal()));

	ipcMain.handle(ipcChannels.workspacesCleanup, async (_evt, raw: unknown) => {
		const parsed = cleanupWorkspaceSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const hasActiveRuntime = deps.runtimeManager
			.listRuntimes()
			.some((r) => r.workspaceId === parsed.data.workspaceId);
		const hasActiveTasks = deps.sessionStore.hasActiveTasksForWorkspace(parsed.data.workspaceId);
		const res = await deps.workspaceProvisioner.cleanupWorkspace(parsed.data.workspaceId, {
			confirmed: parsed.data.confirmed,
			hasActiveRuntime,
			hasActiveTasks,
			allowIgnoredFiles: parsed.data.allowIgnoredFiles,
		});
		if (!res.ok) {
			return {
				ok: false,
				errorCode: res.errorCode,
				error: res.error || "Cleanup refused",
				...(res.ignoredFiles ? { data: { ignoredFiles: res.ignoredFiles } } : {}),
			};
		}
		deps.gitRefsWatcher.unwatch(parsed.data.workspaceId);
		deps.gitReviewService.invalidateWorkspace(parsed.data.workspaceId);
		sendToRenderer(ipcChannels.eventWorkspacesChanged, deps.workspaceStore.list());
		return ok(true);
	});

	ipcMain.handle(ipcChannels.gitGetSummary, async (_evt, raw: unknown) => {
		const parsed = gitSummarySchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		if (parsed.data.isPriority) {
			deps.gitRefsWatcher.setPriorityWorkspace(parsed.data.workspaceId);
		}
		return ok(await deps.gitReviewService.getSummary(parsed.data));
	});

	ipcMain.handle(ipcChannels.gitGetFileDiff, async (_evt, raw: unknown) => {
		const parsed = gitFileDiffSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		return ok(await deps.gitReviewService.getFileDiff(parsed.data));
	});

	ipcMain.handle(ipcChannels.gitListBranches, async (_evt, raw: unknown) => {
		const parsed = gitListBranchesSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		return ok(await deps.gitReviewService.listBranches(parsed.data.repoPath));
	});

	ipcMain.handle(ipcChannels.sessionsList, () => ok(deps.sessionStore.listAll()));

	ipcMain.handle(ipcChannels.sessionsCreateTask, async (_evt, raw: unknown) => {
		const parsed = createTaskSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const validation = await deps.workspaceStore.validateWorkspace(parsed.data.workspaceId);
		if (!validation.ok || !validation.workspace) {
			return fail(validation.message || "Invalid workspace", validation.errorCode);
		}
		try {
			const created = await deps.sessionStore.createTask({
				workspaceId: validation.workspace.workspaceId,
				cwd: validation.workspace.rootPath,
				title: parsed.data.title,
				accessMode: parsed.data.accessMode,
				initialHead: validation.currentHead ?? validation.workspace.initialHead,
				initialBranch: validation.currentBranch ?? validation.workspace.initialBranch,
				initialDirtyCount: validation.currentDirtyCount ?? validation.workspace.initialDirtyCount,
				initialDirtyFiles: validation.currentDirtyFiles ?? [],
			});
			sendToRenderer(ipcChannels.eventSessionsChanged, deps.sessionStore.listAll());
			return ok(created);
		} catch (err) {
			const code = (err as { code?: string })?.code ?? "TASK_CREATE_FAILED";
			return fail(err, code);
		}
	});

	ipcMain.handle(ipcChannels.sessionsGetMessages, async (_evt, raw: unknown) => {
		const parsed = sessionIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const session = deps.sessionStore.getSession(parsed.data.sessionId);
		if (!session) return fail("Session not found", "SESSION_NOT_FOUND");
		deps.gitRefsWatcher.setPriorityWorkspace(session.workspaceId);
		const res = await readPiSessionHistory(session.sessionFile, session.cwd);
		if (!res.ok) return fail(res.error || "Failed to read history", "HISTORY_MISMATCH");
		return ok(res.messages);
	});

	ipcMain.handle(ipcChannels.sessionsArchiveTask, async (_evt, raw: unknown) => {
		const parsed = taskIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		// P1-10: stop active runtime and revoke all terminal grants/leases before archiving.
		const targetTask = deps.sessionStore.listAll().tasks.find((t) => t.taskId === parsed.data.taskId);
		if (targetTask) {
			const rt = deps.runtimeManager.getRuntime(targetTask.sessionId);
			if (rt) {
				await deps.runtimeManager.stopSession({
					sessionId: rt.sessionId,
					agentId: rt.agentId,
					runtimeGeneration: rt.runtimeGeneration,
				});
			}
			deps.terminalManager.revokeTaskGrants(targetTask.taskId, "task_archived");
		}
		const archived = await deps.sessionStore.archiveTask(parsed.data.taskId);
		if (archived) sendToRenderer(ipcChannels.eventSessionsChanged, deps.sessionStore.listAll());
		return ok(archived);
	});

	ipcMain.handle(ipcChannels.runtimeList, () => ok(deps.runtimeManager.listRuntimes()));

	ipcMain.handle(ipcChannels.runtimeStart, async (_evt, raw: unknown) => {
		const parsed = sessionIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const session = deps.sessionStore.getSession(parsed.data.sessionId);
		if (session) deps.gitRefsWatcher.setPriorityWorkspace(session.workspaceId);
		try {
			return ok(await deps.runtimeManager.startSession(parsed.data.sessionId));
		} catch (err) {
			const code = (err as { code?: string })?.code ?? "RUNTIME_START_FAILED";
			return fail(err, code);
		}
	});

	ipcMain.handle(ipcChannels.runtimeRestart, async (_evt, raw: unknown) => {
		const parsed = sessionIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			return ok(await deps.runtimeManager.restartSession(parsed.data.sessionId));
		} catch (err) {
			const code = (err as { code?: string })?.code ?? "RUNTIME_RESTART_FAILED";
			return fail(err, code);
		}
	});

	ipcMain.handle(ipcChannels.runtimeSendPrompt, async (_evt, raw: unknown) => {
		const parsed = sendPromptSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = await deps.runtimeManager.sendPrompt(
			{
				sessionId: parsed.data.sessionId,
				agentId: parsed.data.agentId,
				runtimeGeneration: parsed.data.runtimeGeneration,
			},
			parsed.data.message,
			parsed.data.streamingBehavior,
		);
		if (!res.ok) return fail(res.error || "Send failed", res.error);
		return ok(true);
	});

	ipcMain.handle(ipcChannels.runtimeAbort, async (_evt, raw: unknown) => {
		const parsed = fencedRuntimeSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = await deps.runtimeManager.abortSession(parsed.data);
		if (!res.ok) return fail(res.error || "Abort failed", res.error);
		return ok(true);
	});

	ipcMain.handle(ipcChannels.runtimeStop, async (_evt, raw: unknown) => {
		const parsed = fencedRuntimeSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = await deps.runtimeManager.stopSession(parsed.data);
		if (!res.ok) return fail(res.error || "Stop failed", res.error);
		sendToRenderer(ipcChannels.eventSessionsChanged, deps.sessionStore.listAll());
		return ok(true);
	});

	ipcMain.handle(ipcChannels.runtimeRespondUi, (_evt, raw: unknown) => {
		const parsed = respondUiSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = deps.runtimeManager.respondUiRequest(
			{
				sessionId: parsed.data.sessionId,
				agentId: parsed.data.agentId,
				runtimeGeneration: parsed.data.runtimeGeneration,
			},
			parsed.data.requestId,
			{
				confirmed: parsed.data.confirmed,
				value: parsed.data.value,
				cancelled: parsed.data.cancelled,
			},
		);
		if (!res.ok) return fail(res.error || "UI response rejected", res.error);
		return ok(true);
	});

	// M3: Shared interactive terminals (OpenSSH, local shell, mock device CLI).
	ipcMain.handle(ipcChannels.terminalList, () => ok(deps.terminalManager.list()));

	ipcMain.handle(ipcChannels.terminalCreate, (_evt, raw: unknown) => {
		const parsed = terminalCreateSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			return ok(deps.terminalManager.create(parsed.data));
		} catch (err) {
			return fail(err, "TERMINAL_CREATE_FAILED");
		}
	});

	ipcMain.handle(ipcChannels.terminalWrite, (_evt, raw: unknown) => {
		const parsed = terminalWriteSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = deps.terminalManager.writeHuman(parsed.data.terminalId, parsed.data.data, parsed.data.connectionEpoch);
		if (!res.ok) return fail(res.error || "Write failed", res.errorCode ?? res.error);
		return ok(true);
	});

	ipcMain.handle(ipcChannels.terminalResize, (_evt, raw: unknown) => {
		const parsed = terminalResizeSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		deps.terminalManager.resize(parsed.data.terminalId, parsed.data.cols, parsed.data.rows);
		return ok(true);
	});

	ipcMain.handle(ipcChannels.terminalInterrupt, (_evt, raw: unknown) => {
		const parsed = terminalIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = deps.terminalManager.interrupt(parsed.data.terminalId);
		if (!res.ok) return fail(res.error || "Interrupt failed", res.error);
		return ok(true);
	});

	ipcMain.handle(ipcChannels.terminalGrantAgent, (_evt, raw: unknown) => {
		const parsed = terminalGrantAgentSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const identity = {
			sessionId: parsed.data.sessionId,
			agentId: parsed.data.agentId,
			runtimeGeneration: parsed.data.runtimeGeneration,
		};
		if (!deps.runtimeManager.isCurrentIdentity(identity)) {
			return fail("Runtime identity is stale or not running", "STALE_RUNTIME_GENERATION");
		}
		const res = deps.terminalManager.grantAgent({
			terminalId: parsed.data.terminalId,
			runtime: identity,
			scope: parsed.data.scope,
			leaseMode: parsed.data.leaseMode,
			buildDir: parsed.data.buildDir,
		});
		if (!res.ok) return fail(res.error || "Grant denied", res.errorCode);
		return ok(res.snapshot!);
	});

	ipcMain.handle(ipcChannels.terminalStageDraft, (_evt, raw: unknown) => {
		const parsed = terminalStageDraftSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = deps.terminalManager.stageDraft(parsed.data.terminalId, parsed.data.command);
		if (!res.ok) return fail(res.error || "Stage failed", res.errorCode ?? res.error);
		return ok(res.data!);
	});

	ipcMain.handle(ipcChannels.terminalEditDraft, (_evt, raw: unknown) => {
		const parsed = terminalEditDraftSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = deps.terminalManager.editDraft(parsed.data.terminalId, parsed.data.draftId, parsed.data.command);
		if (!res.ok) return fail(res.error || "Edit failed", res.errorCode ?? res.error);
		return ok(true);
	});

	ipcMain.handle(ipcChannels.terminalApproveDraft, async (_evt, raw: unknown) => {
		const parsed = terminalDraftActionSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = await deps.terminalManager.approveDraft(
			parsed.data.terminalId,
			parsed.data.draftId,
			parsed.data.execute ?? true,
			{
				expectedCommandDigest: parsed.data.expectedCommandDigest,
				connectionEpoch: parsed.data.connectionEpoch,
			},
		);
		if (!res.ok) return fail(res.error || "Approve failed", res.errorCode ?? res.error);
		return ok(res);
	});

	ipcMain.handle(ipcChannels.terminalDenyDraft, (_evt, raw: unknown) => {
		const parsed = terminalDraftActionSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = deps.terminalManager.denyDraft(parsed.data.terminalId, parsed.data.draftId);
		if (!res.ok) return fail(res.error || "Deny failed", res.error);
		return ok(true);
	});

	ipcMain.handle(ipcChannels.terminalTakeover, (_evt, raw: unknown) => {
		const parsed = terminalIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = deps.terminalManager.takeover(parsed.data.terminalId);
		if (!res.ok) return fail(res.error || "Takeover failed", res.error);
		return ok(true);
	});

	ipcMain.handle(ipcChannels.terminalReconnect, (_evt, raw: unknown) => {
		const parsed = terminalIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const res = deps.terminalManager.reconnect(parsed.data.terminalId);
		if (!res.ok) return fail(res.error || "Reconnect failed", res.error);
		return ok(res.snapshot!);
	});

	ipcMain.handle(ipcChannels.terminalClose, async (_evt, raw: unknown) => {
		const parsed = terminalIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		return ok(await deps.terminalManager.close(parsed.data.terminalId));
	});

	ipcMain.handle(ipcChannels.terminalGetReplay, (_evt, raw: unknown) => {
		const parsed = terminalIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		return ok(deps.terminalManager.getReplay(parsed.data.terminalId));
	});

	ipcMain.handle(ipcChannels.terminalOpenLogDir, async (_evt, raw: unknown) => {
		const parsed = terminalIdSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		const dir = deps.terminalManager.getLogDir(parsed.data.terminalId) ?? deps.terminalManager.getLogRoot();
		try {
			mkdirSync(dir, { recursive: true });
			const errMsg = await shell.openPath(dir);
			if (errMsg) return fail(errMsg, "OPEN_LOG_DIR_FAILED");
			return ok(dir);
		} catch (err) {
			return fail(err, "OPEN_LOG_DIR_FAILED");
		}
	});

	// M4: Unified document readers & cancellable workspace/session search.
	ipcMain.handle(ipcChannels.docsListFiles, async (_evt, raw: unknown) => {
		const parsed = docsListFilesSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			return ok(await deps.workspaceFileService.listFiles(parsed.data.workspaceId, parsed.data.forceRefresh));
		} catch (err) {
			return fail(err, "DOCS_LIST_FAILED");
		}
	});

	ipcMain.handle(ipcChannels.docsReadFile, async (_evt, raw: unknown) => {
		const parsed = docsReadFileSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			return ok(await deps.workspaceFileService.readFile(parsed.data.workspaceId, parsed.data.relativePath));
		} catch (err) {
			return fail(err, "DOCS_READ_FAILED");
		}
	});

	ipcMain.handle(ipcChannels.docsReadDocx, async (_evt, raw: unknown) => {
		const parsed = docsReadFileSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			return ok(await deps.workspaceFileService.readDocxParsed(parsed.data.workspaceId, parsed.data.relativePath));
		} catch (err) {
			return fail(err, "DOCX_PARSE_FAILED");
		}
	});

	ipcMain.handle(ipcChannels.docsReadDocxBinary, async (_evt, raw: unknown) => {
		const parsed = docsReadFileSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			return ok(await deps.workspaceFileService.readDocxBinary(parsed.data.workspaceId, parsed.data.relativePath));
		} catch (err) {
			return fail(err, "DOCX_BINARY_FAILED");
		}
	});

	ipcMain.handle(ipcChannels.docsOpenExternal, async (_evt, raw: unknown) => {
		const parsed = docsReadFileSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			const resolved = await deps.workspaceFileService.resolveConfinedPath(
				parsed.data.workspaceId,
				parsed.data.relativePath,
			);
			const errMsg = await shell.openPath(resolved.absPath);
			if (errMsg) return fail(errMsg, "OPEN_EXTERNAL_FAILED");
			return ok(true);
		} catch (err) {
			return fail(err, "OPEN_EXTERNAL_FAILED");
		}
	});

	ipcMain.handle(ipcChannels.searchRun, async (_evt, raw: unknown) => {
		const parsed = searchRunSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		try {
			return ok(await deps.workspaceSearchService.search(parsed.data));
		} catch (err) {
			return fail(err, "SEARCH_FAILED");
		}
	});

	ipcMain.handle(ipcChannels.searchCancel, (_evt, raw: unknown) => {
		const parsed = searchCancelSchema.safeParse(raw);
		if (!parsed.success) return fail(parsed.error.message, "INVALID_INPUT");
		return ok(deps.workspaceSearchService.cancel(parsed.data.searchId));
	});
}
