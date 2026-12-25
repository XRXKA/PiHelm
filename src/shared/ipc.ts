import { z } from "zod";
export { ipcChannels } from "./ipcChannels";

/**
 * Zod request schemas for main-process IPC validation.
 * Pure channel names live in `ipcChannels.ts` so sandboxed preload has zero extra deps.
 */

export const updateSettingsSchema = z.object({
	customPiPath: z.string().max(1024).optional(),
	defaultModel: z.string().max(256).optional(),
	logRetentionDays: z.number().int().min(1).max(365).optional(),
	theme: z.enum(["dark", "light"]).optional(),
});

export const registerWorkspaceSchema = z.object({
	path: z.string().min(1).max(4096),
	name: z.string().min(1).max(120).optional(),
	mode: z.enum(["existing", "worktree", "standalone-clone"]).default("existing"),
});

export const workspaceIdSchema = z.object({
	workspaceId: z.string().min(1).max(128),
});

export const provisionWorkspaceSchema = z.object({
	operationId: z.string().min(1).max(128),
	mode: z.enum(["worktree", "standalone-clone"]),
	sourceRepoPath: z.string().min(1).max(4096),
	branch: z.string().min(1).max(120),
	baseRef: z.string().min(1).max(200).optional(),
	targetDir: z.string().min(1).max(4096).optional(),
	name: z.string().min(1).max(120).optional(),
});

export const cancelProvisionSchema = z.object({
	operationId: z.string().min(1).max(128),
});

export const cleanupWorkspaceSchema = z.object({
	workspaceId: z.string().min(1).max(128),
	confirmed: z.boolean(),
	allowIgnoredFiles: z.boolean().optional(),
});

export const gitSummarySchema = z.object({
	workspaceId: z.string().min(1).max(128),
	baselineHead: z.string().min(1).max(120).optional(),
	preExistingFiles: z.array(z.string().max(1024)).max(2000).optional(),
	isPriority: z.boolean().optional(),
});

export const gitFileDiffSchema = z.object({
	workspaceId: z.string().min(1).max(128),
	scope: z.enum(["all", "unstaged", "staged", "committed"]),
	path: z.string().min(1).max(1024),
	oldPath: z.string().min(1).max(1024).optional(),
	baselineHead: z.string().min(1).max(120).optional(),
});

export const gitListBranchesSchema = z.object({
	repoPath: z.string().min(1).max(4096),
});

export const createTaskSchema = z.object({
	workspaceId: z.string().min(1).max(128),
	title: z.string().min(1).max(200),
	accessMode: z.enum(["write", "read_only"]).default("write"),
});

export const sessionIdSchema = z.object({
	sessionId: z.string().min(1).max(128),
});

export const taskIdSchema = z.object({
	taskId: z.string().min(1).max(128),
});

export const sendPromptSchema = z.object({
	sessionId: z.string().min(1).max(128),
	agentId: z.string().min(1).max(128),
	runtimeGeneration: z.number().int().min(1),
	message: z.string().min(1).max(200_000),
	streamingBehavior: z.enum(["steer", "followUp"]).optional(),
});

export const fencedRuntimeSchema = z.object({
	sessionId: z.string().min(1).max(128),
	agentId: z.string().min(1).max(128),
	runtimeGeneration: z.number().int().min(1),
});

export const respondUiSchema = z.object({
	sessionId: z.string().min(1).max(128),
	agentId: z.string().min(1).max(128),
	runtimeGeneration: z.number().int().min(1),
	requestId: z.string().min(1).max(128),
	confirmed: z.boolean().optional(),
	value: z.string().max(100_000).optional(),
	cancelled: z.boolean().optional(),
});

export const piProbeSchema = z.object({
	customPiPath: z.string().max(1024).optional(),
}).optional();

export const terminalIdSchema = z.object({
	terminalId: z.string().min(1).max(128),
});

export const terminalCreateSchema = z.object({
	taskId: z.string().min(1).max(128),
	sessionId: z.string().min(1).max(128),
	kind: z.enum(["ssh", "local", "mock-device"]),
	hostAlias: z.string().min(1).max(120),
	host: z.string().max(255).optional(),
	port: z.number().int().min(1).max(65535).optional(),
	canonicalHost: z.string().max(255).optional(),
	account: z.string().max(120).optional(),
	cwd: z.string().max(4096).optional(),
	cols: z.number().int().min(20).max(500).optional(),
	rows: z.number().int().min(5).max(200).optional(),
});

export const terminalWriteSchema = z.object({
	terminalId: z.string().min(1).max(128),
	connectionEpoch: z.number().int().min(1).optional(),
	data: z.string().max(64_000),
});

export const terminalResizeSchema = z.object({
	terminalId: z.string().min(1).max(128),
	cols: z.number().int().min(20).max(500),
	rows: z.number().int().min(5).max(200),
});

export const terminalGrantAgentSchema = z.object({
	terminalId: z.string().min(1).max(128),
	sessionId: z.string().min(1).max(128),
	agentId: z.string().min(1).max(128),
	runtimeGeneration: z.number().int().min(1),
	scope: z.enum(["observe", "stage_draft", "execute"]),
	leaseMode: z.enum(["config", "build"]).optional(),
	buildDir: z.string().max(1024).optional(),
});

export const terminalStageDraftSchema = z.object({
	terminalId: z.string().min(1).max(128),
	command: z.string().min(1).max(16_384),
	reason: z.string().max(500).optional(),
});

export const terminalEditDraftSchema = z.object({
	terminalId: z.string().min(1).max(128),
	draftId: z.string().min(1).max(128),
	command: z.string().min(1).max(16_384),
});

export const terminalDraftActionSchema = z.object({
	terminalId: z.string().min(1).max(128),
	draftId: z.string().min(1).max(128),
	execute: z.boolean().optional(),
	expectedCommandDigest: z.string().min(1).max(128).optional(),
	connectionEpoch: z.number().int().min(1).optional(),
});

// M4: Document readers & cancellable workspace/session search
export const docsListFilesSchema = z.object({
	workspaceId: z.string().min(1).max(128),
	forceRefresh: z.boolean().optional(),
});

export const docsReadFileSchema = z.object({
	workspaceId: z.string().min(1).max(128),
	relativePath: z.string().min(1).max(2048),
});

export const searchRunSchema = z.object({
	searchId: z.string().min(1).max(128),
	workspaceId: z.string().min(1).max(128),
	query: z.string().min(1).max(500),
	scope: z.enum(["workspace", "sessions", "all"]).optional(),
	caseSensitive: z.boolean().optional(),
	maxHits: z.number().int().min(1).max(500).optional(),
	maxHitsPerFile: z.number().int().min(1).max(20).optional(),
});

export const searchCancelSchema = z.object({
	searchId: z.string().min(1).max(128),
});

export interface IpcResult<T> {
	ok: boolean;
	data?: T;
	errorCode?: string;
	error?: string;
}
