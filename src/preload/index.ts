import { contextBridge, ipcRenderer } from "electron";
import { ipcChannels } from "../shared/ipcChannels";
import type { IpcResult } from "../shared/ipc";
import type {
	AppInfo,
	AppSettings,
	ChatMessage,
	PendingUiRequest,
	PiProbeResult,
	ProvisioningRecord,
	RuntimeEventEnvelope,
	RuntimeInstanceIdentity,
	RuntimeStateSnapshot,
	SessionRecord,
	TaskAccessMode,
	TaskRecord,
	WorkspaceMode,
	WorkspaceRecord,
	WorkspaceValidationResult,
} from "../shared/identity";
import type {
	GitBranchListResult,
	GitDiffScope,
	GitFileDiffResult,
	GitWorkspaceSummary,
} from "../shared/gitTypes";
import type {
	DocumentReadResult,
	DocxBinaryResult,
	ParsedDocxDocument,
	WorkspaceFileListResult,
	WorkspaceSearchRequest,
	WorkspaceSearchResult,
} from "../shared/documentTypes";
import type {
	TerminalCreateInput,
	TerminalExitEvent,
	TerminalGrantScope,
	TerminalLeaseMode,
	TerminalOutputEvent,
	TerminalSessionSnapshot,
	TerminalStageDraftData,
} from "../shared/terminalProtocol";

export interface PiHelmApi {
	appInfo: () => Promise<IpcResult<AppInfo>>;
	selectDirectory: () => Promise<IpcResult<string | null>>;

	getSettings: () => Promise<IpcResult<AppSettings>>;
	updateSettings: (patch: Partial<AppSettings>) => Promise<IpcResult<AppSettings>>;

	probePi: (customPiPath?: string) => Promise<IpcResult<PiProbeResult>>;

	listWorkspaces: () => Promise<IpcResult<WorkspaceRecord[]>>;
	registerWorkspace: (input: { path: string; name?: string; mode?: WorkspaceMode }) => Promise<IpcResult<WorkspaceRecord>>;
	validateWorkspace: (workspaceId: string) => Promise<IpcResult<WorkspaceValidationResult>>;
	removeWorkspace: (workspaceId: string) => Promise<IpcResult<boolean>>;
	provisionWorkspace: (input: {
		operationId: string;
		mode: "worktree" | "standalone-clone";
		sourceRepoPath: string;
		branch: string;
		baseRef?: string;
		targetDir?: string;
		name?: string;
	}) => Promise<IpcResult<WorkspaceRecord>>;
	cancelProvision: (operationId: string) => Promise<IpcResult<boolean>>;
	cleanupWorkspace: (workspaceId: string, confirmed: boolean, allowIgnoredFiles?: boolean) => Promise<IpcResult<boolean>>;
	listProvisioning: () => Promise<IpcResult<ProvisioningRecord[]>>;

	gitGetSummary: (input: {
		workspaceId: string;
		baselineHead?: string;
		preExistingFiles?: string[];
		isPriority?: boolean;
	}) => Promise<IpcResult<GitWorkspaceSummary>>;
	gitGetFileDiff: (input: {
		workspaceId: string;
		scope: GitDiffScope;
		path: string;
		oldPath?: string;
		baselineHead?: string;
	}) => Promise<IpcResult<GitFileDiffResult>>;
	gitListBranches: (repoPath: string) => Promise<IpcResult<GitBranchListResult>>;

	listSessions: () => Promise<IpcResult<{ tasks: TaskRecord[]; sessions: SessionRecord[] }>>;
	createTask: (input: {
		workspaceId: string;
		title: string;
		accessMode?: TaskAccessMode;
	}) => Promise<IpcResult<{ task: TaskRecord; session: SessionRecord }>>;
	getSessionMessages: (sessionId: string) => Promise<IpcResult<ChatMessage[]>>;
	archiveTask: (taskId: string) => Promise<IpcResult<boolean>>;

	listRuntimes: () => Promise<IpcResult<RuntimeStateSnapshot[]>>;
	startSession: (sessionId: string) => Promise<IpcResult<RuntimeStateSnapshot>>;
	restartSession: (sessionId: string) => Promise<IpcResult<RuntimeStateSnapshot>>;
	sendPrompt: (
		identity: RuntimeInstanceIdentity,
		message: string,
		streamingBehavior?: "steer" | "followUp",
	) => Promise<IpcResult<boolean>>;
	abortSession: (identity: RuntimeInstanceIdentity) => Promise<IpcResult<boolean>>;
	stopSession: (identity: RuntimeInstanceIdentity) => Promise<IpcResult<boolean>>;
	respondUi: (
		identity: RuntimeInstanceIdentity,
		requestId: string,
		response: { confirmed?: boolean; value?: string; cancelled?: boolean },
	) => Promise<IpcResult<boolean>>;

	terminalList: () => Promise<IpcResult<TerminalSessionSnapshot[]>>;
	terminalCreate: (input: TerminalCreateInput) => Promise<IpcResult<TerminalSessionSnapshot>>;
	terminalWrite: (terminalId: string, data: string, connectionEpoch?: number) => Promise<IpcResult<boolean>>;
	terminalResize: (terminalId: string, cols: number, rows: number) => Promise<IpcResult<boolean>>;
	terminalInterrupt: (terminalId: string) => Promise<IpcResult<boolean>>;
	terminalGrantAgent: (input: {
		terminalId: string;
		sessionId: string;
		agentId: string;
		runtimeGeneration: number;
		scope: TerminalGrantScope;
		leaseMode?: TerminalLeaseMode;
		buildDir?: string;
	}) => Promise<IpcResult<TerminalSessionSnapshot>>;
	terminalStageDraft: (terminalId: string, command: string) => Promise<IpcResult<TerminalStageDraftData>>;
	terminalEditDraft: (terminalId: string, draftId: string, command: string) => Promise<IpcResult<boolean>>;
	terminalApproveDraft: (
		terminalId: string,
		draftId: string,
		execute?: boolean,
		expectedCommandDigest?: string,
		connectionEpoch?: number,
	) => Promise<IpcResult<unknown>>;
	terminalDenyDraft: (terminalId: string, draftId: string) => Promise<IpcResult<boolean>>;
	terminalTakeover: (terminalId: string) => Promise<IpcResult<boolean>>;
	terminalReconnect: (terminalId: string) => Promise<IpcResult<TerminalSessionSnapshot>>;
	terminalClose: (terminalId: string) => Promise<IpcResult<boolean>>;
	terminalGetReplay: (terminalId: string) => Promise<IpcResult<string>>;
	terminalOpenLogDir: (terminalId: string) => Promise<IpcResult<string>>;

	docsListFiles: (workspaceId: string, forceRefresh?: boolean) => Promise<IpcResult<WorkspaceFileListResult>>;
	docsReadFile: (workspaceId: string, relativePath: string) => Promise<IpcResult<DocumentReadResult>>;
	docsReadDocx: (workspaceId: string, relativePath: string) => Promise<IpcResult<ParsedDocxDocument>>;
	docsReadDocxBinary: (workspaceId: string, relativePath: string) => Promise<IpcResult<DocxBinaryResult>>;
	docsOpenExternal: (workspaceId: string, relativePath: string) => Promise<IpcResult<boolean>>;
	searchRun: (req: WorkspaceSearchRequest) => Promise<IpcResult<WorkspaceSearchResult>>;
	searchCancel: (searchId: string) => Promise<IpcResult<boolean>>;

	onRuntimeEvent: (cb: (envelope: RuntimeEventEnvelope) => void) => () => void;
	onRuntimeState: (cb: (state: RuntimeStateSnapshot) => void) => () => void;
	onUiRequest: (cb: (req: PendingUiRequest) => void) => () => void;
	onWorkspacesChanged: (cb: (workspaces: WorkspaceRecord[]) => void) => () => void;
	onSessionsChanged: (cb: (data: { tasks: TaskRecord[]; sessions: SessionRecord[] }) => void) => () => void;
	onGitChanged: (cb: (payload: { workspaceId: string }) => void) => () => void;
	onTerminalOutput: (cb: (evt: TerminalOutputEvent) => void) => () => void;
	onTerminalState: (cb: (snap: TerminalSessionSnapshot) => void) => () => void;
	onTerminalExit: (cb: (evt: TerminalExitEvent) => void) => () => void;
	onTerminalClosed: (cb: (evt: { terminalId: string }) => void) => () => void;
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
	const listener = (_evt: Electron.IpcRendererEvent, payload: T) => cb(payload);
	ipcRenderer.on(channel, listener);
	return () => {
		ipcRenderer.removeListener(channel, listener);
	};
}

const api: PiHelmApi = {
	appInfo: () => ipcRenderer.invoke(ipcChannels.appInfo),
	selectDirectory: () => ipcRenderer.invoke(ipcChannels.appSelectDirectory),

	getSettings: () => ipcRenderer.invoke(ipcChannels.settingsGet),
	updateSettings: (patch) => ipcRenderer.invoke(ipcChannels.settingsUpdate, patch),

	probePi: (customPiPath) => ipcRenderer.invoke(ipcChannels.piProbe, customPiPath ? { customPiPath } : undefined),

	listWorkspaces: () => ipcRenderer.invoke(ipcChannels.workspacesList),
	registerWorkspace: (input) => ipcRenderer.invoke(ipcChannels.workspacesRegister, input),
	validateWorkspace: (workspaceId) => ipcRenderer.invoke(ipcChannels.workspacesValidate, { workspaceId }),
	removeWorkspace: (workspaceId) => ipcRenderer.invoke(ipcChannels.workspacesRemove, { workspaceId }),
	provisionWorkspace: (input) => ipcRenderer.invoke(ipcChannels.workspacesProvision, input),
	cancelProvision: (operationId) => ipcRenderer.invoke(ipcChannels.workspacesCancelProvision, { operationId }),
	cleanupWorkspace: (workspaceId, confirmed, allowIgnoredFiles) =>
		ipcRenderer.invoke(ipcChannels.workspacesCleanup, { workspaceId, confirmed, ...(allowIgnoredFiles !== undefined ? { allowIgnoredFiles } : {}) }),
	listProvisioning: () => ipcRenderer.invoke(ipcChannels.workspacesListProvisioning),

	gitGetSummary: (input) => ipcRenderer.invoke(ipcChannels.gitGetSummary, input),
	gitGetFileDiff: (input) => ipcRenderer.invoke(ipcChannels.gitGetFileDiff, input),
	gitListBranches: (repoPath) => ipcRenderer.invoke(ipcChannels.gitListBranches, { repoPath }),

	listSessions: () => ipcRenderer.invoke(ipcChannels.sessionsList),
	createTask: (input) => ipcRenderer.invoke(ipcChannels.sessionsCreateTask, input),
	getSessionMessages: (sessionId) => ipcRenderer.invoke(ipcChannels.sessionsGetMessages, { sessionId }),
	archiveTask: (taskId) => ipcRenderer.invoke(ipcChannels.sessionsArchiveTask, { taskId }),

	listRuntimes: () => ipcRenderer.invoke(ipcChannels.runtimeList),
	startSession: (sessionId) => ipcRenderer.invoke(ipcChannels.runtimeStart, { sessionId }),
	restartSession: (sessionId) => ipcRenderer.invoke(ipcChannels.runtimeRestart, { sessionId }),
	sendPrompt: (identity, message, streamingBehavior) =>
		ipcRenderer.invoke(ipcChannels.runtimeSendPrompt, { ...identity, message, streamingBehavior }),
	abortSession: (identity) => ipcRenderer.invoke(ipcChannels.runtimeAbort, identity),
	stopSession: (identity) => ipcRenderer.invoke(ipcChannels.runtimeStop, identity),
	respondUi: (identity, requestId, response) =>
		ipcRenderer.invoke(ipcChannels.runtimeRespondUi, { ...identity, requestId, ...response }),

	terminalList: () => ipcRenderer.invoke(ipcChannels.terminalList),
	terminalCreate: (input) => ipcRenderer.invoke(ipcChannels.terminalCreate, input),
	terminalWrite: (terminalId, data, connectionEpoch) =>
		ipcRenderer.invoke(ipcChannels.terminalWrite, { terminalId, data, ...(connectionEpoch !== undefined ? { connectionEpoch } : {}) }),
	terminalResize: (terminalId, cols, rows) => ipcRenderer.invoke(ipcChannels.terminalResize, { terminalId, cols, rows }),
	terminalInterrupt: (terminalId) => ipcRenderer.invoke(ipcChannels.terminalInterrupt, { terminalId }),
	terminalGrantAgent: (input) => ipcRenderer.invoke(ipcChannels.terminalGrantAgent, input),
	terminalStageDraft: (terminalId, command) => ipcRenderer.invoke(ipcChannels.terminalStageDraft, { terminalId, command }),
	terminalEditDraft: (terminalId, draftId, command) => ipcRenderer.invoke(ipcChannels.terminalEditDraft, { terminalId, draftId, command }),
	terminalApproveDraft: (terminalId, draftId, execute = true, expectedCommandDigest, connectionEpoch) =>
		ipcRenderer.invoke(ipcChannels.terminalApproveDraft, {
			terminalId,
			draftId,
			execute,
			...(expectedCommandDigest ? { expectedCommandDigest } : {}),
			...(connectionEpoch !== undefined ? { connectionEpoch } : {}),
		}),
	terminalDenyDraft: (terminalId, draftId) => ipcRenderer.invoke(ipcChannels.terminalDenyDraft, { terminalId, draftId }),
	terminalTakeover: (terminalId) => ipcRenderer.invoke(ipcChannels.terminalTakeover, { terminalId }),
	terminalReconnect: (terminalId) => ipcRenderer.invoke(ipcChannels.terminalReconnect, { terminalId }),
	terminalClose: (terminalId) => ipcRenderer.invoke(ipcChannels.terminalClose, { terminalId }),
	terminalGetReplay: (terminalId) => ipcRenderer.invoke(ipcChannels.terminalGetReplay, { terminalId }),
	terminalOpenLogDir: (terminalId) => ipcRenderer.invoke(ipcChannels.terminalOpenLogDir, { terminalId }),

	docsListFiles: (workspaceId, forceRefresh) => ipcRenderer.invoke(ipcChannels.docsListFiles, { workspaceId, forceRefresh }),
	docsReadFile: (workspaceId, relativePath) => ipcRenderer.invoke(ipcChannels.docsReadFile, { workspaceId, relativePath }),
	docsReadDocx: (workspaceId, relativePath) => ipcRenderer.invoke(ipcChannels.docsReadDocx, { workspaceId, relativePath }),
	docsReadDocxBinary: (workspaceId, relativePath) => ipcRenderer.invoke(ipcChannels.docsReadDocxBinary, { workspaceId, relativePath }),
	docsOpenExternal: (workspaceId, relativePath) => ipcRenderer.invoke(ipcChannels.docsOpenExternal, { workspaceId, relativePath }),
	searchRun: (req) => ipcRenderer.invoke(ipcChannels.searchRun, req),
	searchCancel: (searchId) => ipcRenderer.invoke(ipcChannels.searchCancel, { searchId }),

	onRuntimeEvent: (cb) => subscribe(ipcChannels.eventRuntime, cb),
	onRuntimeState: (cb) => subscribe(ipcChannels.eventRuntimeState, cb),
	onUiRequest: (cb) => subscribe(ipcChannels.eventUiRequest, cb),
	onWorkspacesChanged: (cb) => subscribe(ipcChannels.eventWorkspacesChanged, cb),
	onSessionsChanged: (cb) => subscribe(ipcChannels.eventSessionsChanged, cb),
	onGitChanged: (cb) => subscribe(ipcChannels.eventGitChanged, cb),
	onTerminalOutput: (cb) => subscribe(ipcChannels.eventTerminalOutput, cb),
	onTerminalState: (cb) => subscribe(ipcChannels.eventTerminalState, cb),
	onTerminalExit: (cb) => subscribe(ipcChannels.eventTerminalExit, cb),
	onTerminalClosed: (cb) => subscribe(ipcChannels.eventTerminalClosed, cb),
};

contextBridge.exposeInMainWorld("pihelm", api);
