/**
 * Pure IPC channel names shared between main and sandboxed preload.
 * Zero runtime dependencies so sandboxed preload only requires `electron`.
 */
export const ipcChannels = {
	appInfo: "app:info",
	appSelectDirectory: "app:select-directory",

	settingsGet: "settings:get",
	settingsUpdate: "settings:update",

	piProbe: "pi:probe",

	workspacesList: "workspaces:list",
	workspacesRegister: "workspaces:register",
	workspacesValidate: "workspaces:validate",
	workspacesRemove: "workspaces:remove",
	workspacesProvision: "workspaces:provision",
	workspacesCancelProvision: "workspaces:cancel-provision",
	workspacesCleanup: "workspaces:cleanup",
	workspacesListProvisioning: "workspaces:list-provisioning",

	gitGetSummary: "git:get-summary",
	gitGetFileDiff: "git:get-file-diff",
	gitListBranches: "git:list-branches",

	sessionsList: "sessions:list",
	sessionsCreateTask: "sessions:create-task",
	sessionsGetMessages: "sessions:get-messages",
	sessionsArchiveTask: "sessions:archive-task",

	runtimeList: "runtime:list",
	runtimeStart: "runtime:start",
	runtimeSendPrompt: "runtime:send-prompt",
	runtimeAbort: "runtime:abort",
	runtimeStop: "runtime:stop",
	runtimeRestart: "runtime:restart",
	runtimeRespondUi: "runtime:respond-ui",

	terminalList: "terminal:list",
	terminalCreate: "terminal:create",
	terminalWrite: "terminal:write",
	terminalResize: "terminal:resize",
	terminalInterrupt: "terminal:interrupt",
	terminalGrantAgent: "terminal:grant-agent",
	terminalStageDraft: "terminal:stage-draft",
	terminalEditDraft: "terminal:edit-draft",
	terminalApproveDraft: "terminal:approve-draft",
	terminalDenyDraft: "terminal:deny-draft",
	terminalTakeover: "terminal:takeover",
	terminalReconnect: "terminal:reconnect",
	terminalClose: "terminal:close",
	terminalGetReplay: "terminal:get-replay",
	terminalOpenLogDir: "terminal:open-log-dir",

	// M4: Unified document readers & cancellable search
	docsListFiles: "docs:list-files",
	docsReadFile: "docs:read-file",
	docsReadDocx: "docs:read-docx",
	docsReadDocxBinary: "docs:read-docx-binary",
	docsOpenExternal: "docs:open-external",
	searchRun: "search:run",
	searchCancel: "search:cancel",

	// Main -> Renderer push events
	eventRuntime: "runtime:event",
	eventRuntimeState: "runtime:state",
	eventUiRequest: "runtime:ui-request",
	eventWorkspacesChanged: "workspaces:changed",
	eventSessionsChanged: "sessions:changed",
	eventGitChanged: "git:changed",
	eventTerminalOutput: "terminal:output",
	eventTerminalState: "terminal:state",
	eventTerminalExit: "terminal:exit",
	eventTerminalClosed: "terminal:closed",
} as const;
