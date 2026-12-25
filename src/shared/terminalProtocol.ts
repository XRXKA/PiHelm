/**
 * Bounded Shared Terminal protocol shared between PiHelm main process and Pi extension.
 *
 * Transport: rides over Pi's existing `ctx.ui.input` stdio JSONL RPC dialog mechanism
 * (`extension_ui_request` / `extension_ui_response`) with no secondary control bridge.
 */

export const PIHELM_TERMINAL_ENVELOPE_KEY = "__piHelmTerminalRequest" as const;

export const DEFAULT_TERMINAL_PAGE_BYTES = 16 * 1024;
export const MAX_TERMINAL_PAGE_BYTES = 64 * 1024;
export const DEFAULT_TERMINAL_LOG_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_TERMINAL_LOG_RETENTION_DAYS = 14;

export interface TerminalIdentity {
	terminalId: string;
	connectionEpoch: number;
}

export interface RuntimeIdentity {
	sessionId: string;
	agentId: string;
	runtimeGeneration: number;
}

export type TerminalController = "human" | "agent";

export type TerminalGrantScope = "observe" | "stage_draft" | "execute";

export type TerminalKind = "ssh" | "local" | "mock-device";

export type TerminalLeaseMode = "config" | "build";

export interface TerminalDraftSnapshot {
	draftId: string;
	command: string;
	commandDigest: string;
	editedByHuman: boolean;
	approved: boolean;
	createdAt: string;
}

export interface TerminalSessionSnapshot {
	terminalId: string;
	taskId: string;
	sessionId: string;
	kind: TerminalKind;
	hostAlias: string;
	host: string;
	port: number;
	canonicalHostKey: string;
	account: string;
	controller: TerminalController;
	grantScope: TerminalGrantScope | null;
	grantedRuntime: RuntimeIdentity | null;
	connectionEpoch: number;
	connected: boolean;
	waitingHumanInput: boolean;
	logHealthy: boolean;
	logGapCount: number;
	logDir: string;
	humanLogPath: string;
	jsonlLogPath: string;
	activeDraft: TerminalDraftSnapshot | null;
	latestSeq: number;
	createdAt: string;
}

export interface TerminalCreateInput {
	taskId: string;
	sessionId: string;
	kind: TerminalKind;
	hostAlias: string;
	host?: string;
	port?: number;
	canonicalHost?: string;
	account?: string;
	cwd?: string;
	cols?: number;
	rows?: number;
}

export interface TerminalOutputEvent {
	terminalId: string;
	connectionEpoch: number;
	data: string;
}

export interface TerminalExitEvent {
	terminalId: string;
	connectionEpoch: number;
	exitCode: number | null;
}

export type TerminalOperation =
	| "list"
	| "status"
	| "read"
	| "stage_draft"
	| "execute"
	| "request_input";

export type TerminalOutcomeStatus =
	| "sent"
	| "verified"
	| "failed"
	| "unknown"
	| "denied"
	| "cancelled"
	| "stale_epoch"
	| "waiting_human_input";

export interface TerminalListRequest {
	op: "list";
	terminalId: string;
	connectionEpoch: number;
}

export interface TerminalStatusRequest {
	op: "status";
	terminalId: string;
	connectionEpoch: number;
}

export interface TerminalReadRequest {
	op: "read";
	terminalId: string;
	connectionEpoch: number;
	afterSeq: number;
	/** Byte offset within `afterSeq` for lossless pagination when a chunk exceeds maxBytes. */
	afterOffset?: number;
	maxBytes?: number;
}

export interface TerminalStageDraftRequest {
	op: "stage_draft";
	terminalId: string;
	connectionEpoch: number;
	command: string;
	reason?: string;
	/** When true, wait for human approve/deny/edit/takeover before returning. */
	waitForApproval?: boolean;
}

export interface TerminalExecuteRequest {
	op: "execute";
	terminalId: string;
	connectionEpoch: number;
	draftId: string;
	approvalToken: string;
	commandDigest: string;
}

export interface TerminalRequestInputRequest {
	op: "request_input";
	terminalId: string;
	connectionEpoch: number;
	prompt: string;
}

export type TerminalProtocolRequest =
	| TerminalListRequest
	| TerminalStatusRequest
	| TerminalReadRequest
	| TerminalStageDraftRequest
	| TerminalExecuteRequest
	| TerminalRequestInputRequest;

export interface TerminalProtocolEnvelope {
	[PIHELM_TERMINAL_ENVELOPE_KEY]: TerminalProtocolRequest;
}

export interface AuthorizedTerminalInfo {
	terminalId: string;
	connectionEpoch: number;
	taskId: string;
	hostAlias: string;
	account: string;
	kind: TerminalKind;
	controller: TerminalController;
	grantScope: TerminalGrantScope | null;
	waitingHumanInput: boolean;
	connected: boolean;
	latestSeq: number;
}

export interface TerminalListData {
	terminals: AuthorizedTerminalInfo[];
}

export interface TerminalStatusData {
	terminalId: string;
	connectionEpoch: number;
	hostAlias: string;
	account: string;
	controller: TerminalController;
	grantScope: TerminalGrantScope | null;
	waitingHumanInput: boolean;
	connected: boolean;
	latestSeq: number;
	logHealthy: boolean;
	logGapCount: number;
	activeDraftId: string | null;
}

export interface TerminalReadData {
	terminalId: string;
	connectionEpoch: number;
	fromSeq: number;
	nextSeq: number;
	/** Byte offset within `nextSeq` to resume from when `truncated` stopped mid-entry (0 otherwise). */
	nextOffset?: number;
	truncated: boolean;
	text: string;
	waitingHumanInput: boolean;
	gapDetected: boolean;
}

export interface TerminalStageDraftData {
	draftId: string;
	commandDigest: string;
	terminalId: string;
	connectionEpoch: number;
	requiresApproval: true;
	executed?: boolean;
	executedCommand?: string;
	commandId?: string;
	draftStatus?: TerminalOutcomeStatus;
}

export interface TerminalExecuteData {
	commandId: string;
	draftId: string;
	terminalId: string;
	connectionEpoch: number;
	sentAt: string;
	seqBeforeSend: number;
	exitCode: number | null;
}

export interface TerminalProtocolResponse<T = unknown> {
	ok: boolean;
	status: TerminalOutcomeStatus;
	terminalId: string;
	connectionEpoch: number;
	message?: string;
	data?: T;
}

export type TerminalLogEventType =
	| "session_start"
	| "session_reconnect"
	| "grant_changed"
	| "draft_staged"
	| "draft_edited"
	| "approval_issued"
	| "command_sent"
	| "output"
	| "human_takeover"
	| "password_prompt_start"
	| "password_prompt_end"
	| "log_gap"
	| "log_error"
	| "disconnect";

export interface TerminalJsonlLogEntry {
	timestamp: string;
	taskId: string;
	sessionId: string | null;
	terminalId: string;
	connectionEpoch: number;
	commandId: string | null;
	seq: number;
	source: TerminalController | "device" | "host";
	eventType: TerminalLogEventType;
	status: TerminalOutcomeStatus | "ok";
	durationMs: number | null;
	/** Always null when the exit code cannot be reliably observed; never fabricate 0. */
	exitCode: number | null;
	gapReason: string | null;
	text?: string;
}

/** Parse a `ctx.ui.input` request payload to check if it carries a typed terminal request envelope. */
export function parseTerminalEnvelope(raw: unknown): TerminalProtocolRequest | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{") || !trimmed.includes(PIHELM_TERMINAL_ENVELOPE_KEY)) {
		return null;
	}
	try {
		const parsed = JSON.parse(trimmed) as Record<string, unknown>;
		const inner = parsed[PIHELM_TERMINAL_ENVELOPE_KEY];
		if (!inner || typeof inner !== "object") return null;
		const req = inner as Record<string, unknown>;
		if (req.op === "list") {
			return {
				op: "list",
				terminalId: typeof req.terminalId === "string" && req.terminalId ? req.terminalId : "*",
				connectionEpoch: typeof req.connectionEpoch === "number" && Number.isInteger(req.connectionEpoch) && req.connectionEpoch >= 1 ? req.connectionEpoch : 1,
			};
		}
		if (typeof req.terminalId !== "string" || !req.terminalId) return null;
		if (typeof req.connectionEpoch !== "number" || !Number.isInteger(req.connectionEpoch) || req.connectionEpoch < 1) {
			return null;
		}
		switch (req.op) {
			case "status":
				return { op: "status", terminalId: req.terminalId, connectionEpoch: req.connectionEpoch };
			case "read":
				if (typeof req.afterSeq !== "number" || !Number.isInteger(req.afterSeq) || req.afterSeq < 0) return null;
				return {
					op: "read",
					terminalId: req.terminalId,
					connectionEpoch: req.connectionEpoch,
					afterSeq: req.afterSeq,
					afterOffset: typeof req.afterOffset === "number" && Number.isInteger(req.afterOffset) && req.afterOffset >= 0 ? req.afterOffset : undefined,
					maxBytes: typeof req.maxBytes === "number" ? Math.min(Math.max(1, Math.floor(req.maxBytes)), MAX_TERMINAL_PAGE_BYTES) : DEFAULT_TERMINAL_PAGE_BYTES,
				};
			case "stage_draft":
				if (typeof req.command !== "string" || req.command.length === 0) return null;
				return {
					op: "stage_draft",
					terminalId: req.terminalId,
					connectionEpoch: req.connectionEpoch,
					command: req.command,
					reason: typeof req.reason === "string" ? req.reason : undefined,
					waitForApproval: typeof req.waitForApproval === "boolean" ? req.waitForApproval : undefined,
				};
			case "execute":
				if (
					typeof req.draftId !== "string" || !req.draftId ||
					typeof req.approvalToken !== "string" || !req.approvalToken ||
					typeof req.commandDigest !== "string" || !req.commandDigest
				) {
					return null;
				}
				return {
					op: "execute",
					terminalId: req.terminalId,
					connectionEpoch: req.connectionEpoch,
					draftId: req.draftId,
					approvalToken: req.approvalToken,
					commandDigest: req.commandDigest,
				};
			case "request_input":
				if (typeof req.prompt !== "string" || !req.prompt) return null;
				return {
					op: "request_input",
					terminalId: req.terminalId,
					connectionEpoch: req.connectionEpoch,
					prompt: req.prompt,
				};
			default:
				return null;
		}
	} catch {
		return null;
	}
}
