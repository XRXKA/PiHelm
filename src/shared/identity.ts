/**
 * Core PiHelm domain identities and runtime state contracts.
 *
 * Every mutation targets explicit stable IDs (workspaceId, taskId, sessionId, agentId,
 * runtimeGeneration). UI focus must never substitute for an operation target.
 */

export type WorkspaceMode = "existing" | "worktree" | "standalone-clone";

export interface WorkspaceRecord {
	workspaceId: string;
	name: string;
	/** Canonical resolved directory path (never mutated silently). */
	rootPath: string;
	mode: WorkspaceMode;
	isGitRepo: boolean;
	gitCommonDir?: string;
	/** Source repository path for provisioned worktrees or standalone clones. */
	parentRepoPath?: string;
	/** Explicit baseline ref/commit chosen during provisioning. */
	baseRef?: string;
	initialBranch?: string;
	initialHead?: string;
	initialDirtyCount: number;
	/** Relative paths that were already dirty at registration time. */
	initialDirtyFiles?: string[];
	/** Idempotent provisioning operation ID (for crash reconciliation). */
	operationId?: string;
	/** True only for directories created by PiHelm; existing directories are never auto-deleted. */
	createdByPiHelm: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface WorkspaceValidationResult {
	ok: boolean;
	workspace?: WorkspaceRecord;
	errorCode?: "WORKSPACE_NOT_FOUND" | "DIR_MISSING" | "NOT_DIRECTORY" | "PATH_REPLACED" | "GIT_METADATA_CHANGED";
	message?: string;
	currentBranch?: string;
	currentHead?: string;
	currentDirtyCount?: number;
	currentDirtyFiles?: string[];
	branchChanged?: boolean;
	expectedBranch?: string;
}

export type TaskAccessMode = "write" | "read_only";

export type TaskStatus = "idle" | "starting" | "running" | "waiting_input" | "error" | "stopped" | "archived";

export interface TaskRecord {
	taskId: string;
	workspaceId: string;
	title: string;
	status: TaskStatus;
	sessionId: string;
	/** Write occupancy mode: default "write" (at most one active write task per workspace). */
	accessMode: TaskAccessMode;
	initialHead?: string;
	initialBranch?: string;
	initialDirtyCount: number;
	initialDirtyFiles?: string[];
	createdAt: string;
	updatedAt: string;
}

export interface ProvisioningRecord {
	operationId: string;
	mode: "worktree" | "standalone-clone";
	sourceRepoPath: string;
	targetPath: string;
	branch: string;
	baseRef: string;
	status: "pending" | "ready" | "failed" | "cancelled";
	workspaceId?: string;
	error?: string;
	createdAt: string;
	updatedAt: string;
}

export interface SessionRecord {
	id: string;
	taskId: string;
	workspaceId: string;
	title: string;
	sessionFile?: string;
	cwd: string;
	model?: string;
	createdAt: string;
	updatedAt: string;
}

export interface RuntimeInstanceIdentity {
	sessionId: string;
	agentId: string;
	runtimeGeneration: number;
}

export interface ChatMessage {
	id: string;
	role: "user" | "assistant" | "system";
	text: string;
	timestamp: string;
	streaming?: boolean;
	stopped?: boolean;
}

export interface PendingUiRequest {
	requestId: string;
	sessionId: string;
	agentId: string;
	runtimeGeneration: number;
	method: "confirm" | "select" | "input" | "editor" | "notify";
	title: string;
	message?: string;
	placeholder?: string;
	options?: string[];
	isTerminalProtocol?: boolean;
	raisedAt: string;
}

export interface RuntimeStateSnapshot extends RuntimeInstanceIdentity {
	workspaceId: string;
	cwd: string;
	status: TaskStatus;
	isStreaming: boolean;
	pendingUiCount: number;
	sessionFile?: string;
	model?: string;
	lastError?: string;
	pid?: number;
	updatedAt: string;
}

export interface RuntimeEventEnvelope {
	identity: RuntimeInstanceIdentity;
	eventType:
		| "state"
		| "agent_start"
		| "message_start"
		| "message_delta"
		| "message_end"
		| "agent_end"
		| "agent_settled"
		| "error"
		| "exit"
		| "ui_resolved"
		| "protocol_error";
	messageId?: string;
	role?: "user" | "assistant" | "system";
	delta?: string;
	text?: string;
	error?: string;
	requestId?: string;
	sessionFile?: string;
	timestamp: string;
}

export interface PiModelSummary {
	provider: string;
	model: string;
	context?: number;
	maxOut?: number;
	thinking?: boolean;
	images?: boolean;
}

export interface PiProbeResult {
	ok: boolean;
	resolvedPath?: string;
	launchKind?: "native" | "node-direct" | "cmd-shim" | "missing";
	version?: string;
	models: PiModelSummary[];
	error?: string;
}

export interface AppSettings {
	customPiPath: string;
	defaultModel: string;
	logRetentionDays: number;
	theme: "dark" | "light";
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
	customPiPath: "",
	defaultModel: "",
	logRetentionDays: 14,
	theme: "dark",
};

export interface AppInfo {
	name: string;
	version: string;
	appId: string;
	scheme: string;
	userDataDir: string;
	isPackaged: boolean;
}
