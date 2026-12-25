import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { stripAnsiText } from "../../shared/ansiText";
import {
	DEFAULT_TERMINAL_LOG_MAX_BYTES,
	DEFAULT_TERMINAL_PAGE_BYTES,
	MAX_TERMINAL_PAGE_BYTES,
	type RuntimeIdentity,
	type TerminalController,
	type TerminalDraftSnapshot,
	type TerminalExecuteData,
	type TerminalGrantScope,
	type TerminalLogEventType,
	type TerminalOutcomeStatus,
	type TerminalProtocolRequest,
	type TerminalProtocolResponse,
	type TerminalReadData,
	type TerminalStageDraftData,
	type TerminalStatusData,
} from "../../shared/terminalProtocol";
import {
	formatIsoWithTimezone,
	purgeExpiredLogs,
	TerminalAuditLogger,
	type LogSink,
} from "./TerminalAuditLogger";
import { hasScope, TerminalAuthority } from "./TerminalAuthority";
import {
	isPasswordPromptLine,
	redactSecrets,
	TerminalRedactor,
} from "./TerminalRedactor";

export { formatIsoWithTimezone, purgeExpiredLogs, isPasswordPromptLine, redactSecrets };
export type { LogSink };

export interface SharedTerminalOptions {
	terminalId: string;
	taskId: string;
	hostAlias: string;
	account: string;
	logRoot: string;
	maxReplayChunks?: number;
	maxReplayBytes?: number;
	maxLogFileBytes?: number;
	maxLogQueueSize?: number;
	secretCarryChars?: number;
	postSecretSettleMs?: number;
	approvalTimeoutMs?: number;
	logSink?: LogSink;
	now?: () => Date;
	onDraftStaged?: () => void;
	onStateChanged?: () => void;
}

interface ReplayChunk {
	seq: number;
	text: string;
	bytes: number;
}

const MAX_REPLAY_ENTRY_BYTES = 1024;

function sliceUtf8ToBytes(text: string, maxBytes: number): { head: string; tail: string } {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) {
		return { head: text, tail: "" };
	}
	let bytes = 0;
	let idx = 0;
	while (idx < text.length) {
		const cp = text.codePointAt(idx)!;
		const charLen = cp > 0xffff ? 2 : 1;
		const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
		if (bytes + charBytes > maxBytes) break;
		bytes += charBytes;
		idx += charLen;
	}
	if (idx === 0) {
		const cp = text.codePointAt(0)!;
		const charLen = cp > 0xffff ? 2 : 1;
		return { head: text.slice(0, charLen), tail: text.slice(charLen) };
	}
	return { head: text.slice(0, idx), tail: text.slice(idx) };
}

function sliceUtf8FromByteOffset(
	text: string,
	startByte: number,
	maxBytes: number,
): { head: string; headBytes: number; hasMore: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (startByte >= buf.length) {
		return { head: "", headBytes: 0, hasMore: false };
	}
	// Advance past `startByte` to a clean UTF-8 character boundary.
	let offset = startByte;
	while (offset < buf.length && (buf[offset] & 0xc0) === 0x80) {
		offset += 1;
	}
	let end = Math.min(buf.length, offset + maxBytes);
	if (end < buf.length) {
		while (end > offset && (buf[end] & 0xc0) === 0x80) {
			end -= 1;
		}
		if (end === offset) {
			// Ensure forward progress on a single multi-byte character.
			end = offset + 1;
			while (end < buf.length && (buf[end] & 0xc0) === 0x80) {
				end += 1;
			}
		}
	}
	const head = buf.subarray(offset, end).toString("utf8");
	return {
		head,
		headBytes: end - startByte,
		hasMore: end < buf.length,
	};
}

/**
 * Single-writer shared interactive terminal session.
 *
 * Composes:
 * - `TerminalRedactor`: streaming secret/PEM redaction + private-input state machine
 * - `TerminalAuditLogger`: dual-format `.log`/`.jsonl` logger with rotation & gap detection
 * - `TerminalAuthority`: runtime-fenced control grants, drafts, approvals, waiters
 */
export class SharedTerminalSession {
	readonly terminalId: string;
	readonly taskId: string;
	readonly hostAlias: string;
	readonly account: string;
	readonly logRoot: string;

	private connectionEpoch = 1;
	private stream: Duplex | null = null;
	private connected = false;
	private seq = 0;
	private replay: ReplayChunk[] = [];
	private replayBytes = 0;
	private readonly maxReplayChunks: number;
	private readonly maxReplayBytes: number;
	private readonly approvalTimeoutMs: number;
	private readonly now: () => Date;
	private readonly onDraftStaged?: () => void;
	private readonly onStateChanged?: () => void;

	private readonly redactor: TerminalRedactor;
	private readonly logger: TerminalAuditLogger;
	private readonly authority: TerminalAuthority;

	private onDataHandler: ((chunk: Buffer | string) => void) | null = null;
	private onCloseHandler: (() => void) | null = null;
	private onRawOutput?: (rawChunk: string) => void;

	constructor(options: SharedTerminalOptions) {
		this.terminalId = options.terminalId;
		this.taskId = options.taskId;
		this.hostAlias = options.hostAlias;
		this.account = options.account;
		this.logRoot = options.logRoot;
		this.maxReplayChunks = options.maxReplayChunks ?? 512;
		this.maxReplayBytes = options.maxReplayBytes ?? 256 * 1024;
		this.approvalTimeoutMs = options.approvalTimeoutMs ?? 120_000;
		this.now = options.now ?? (() => new Date());
		this.onDraftStaged = options.onDraftStaged;
		this.onStateChanged = options.onStateChanged;

		this.redactor = new TerminalRedactor({
			carryChars: options.secretCarryChars ?? 160,
			postSecretSettleMs: options.postSecretSettleMs ?? 2500,
			now: () => this.now().getTime(),
		});
		this.logger = new TerminalAuditLogger({
			logRoot: options.logRoot,
			taskId: options.taskId,
			hostAlias: options.hostAlias,
			terminalId: options.terminalId,
			maxLogFileBytes: options.maxLogFileBytes ?? DEFAULT_TERMINAL_LOG_MAX_BYTES,
			maxLogQueueSize: options.maxLogQueueSize ?? 256,
			logSink: options.logSink,
			now: this.now,
		});
		this.authority = new TerminalAuthority(this.now);
	}

	get epoch(): number {
		return this.connectionEpoch;
	}

	get currentController(): TerminalController {
		return this.authority.currentController;
	}

	get isWaitingHumanInput(): boolean {
		return this.redactor.isPrivateActive;
	}

	get privateInputState() {
		return this.redactor.privateState;
	}

	get isLogHealthy(): boolean {
		return this.logger.isHealthy;
	}

	get gapCount(): number {
		return this.logger.gaps;
	}

	get isConnected(): boolean {
		return this.connected;
	}

	get latestSeq(): number {
		return this.seq;
	}

	get currentGrantScope(): TerminalGrantScope | null {
		return this.authority.grantScope;
	}

	get currentGrantedRuntime(): RuntimeIdentity | null {
		return this.authority.grantedRuntime;
	}

	getActiveDraftSnapshot(): TerminalDraftSnapshot | null {
		return this.authority.getDraftSnapshot();
	}

	getCurrentLogPaths(): { logDir: string; humanLogPath: string; jsonlLogPath: string } {
		return this.logger.getCurrentLogPaths(this.connectionEpoch);
	}

	/** Explicit Ctrl+C interrupt — independent of human takeover. */
	sendInterrupt(): void {
		if (!this.connected || !this.stream) {
			throw new Error("Terminal is not connected");
		}
		this.stream.write("\x03");
		this.enqueueLog("human", null, "command_sent", "sent", null, "[INTERRUPT] ^C");
	}

	/** Discard the currently staged draft without closing the terminal. */
	denyDraft(draftId: string): boolean {
		const res = this.authority.denyDraft(draftId);
		if (!res.ok) return false;
		this.enqueueLog("human", res.sessionId, "draft_edited", "denied", null, `draft=${draftId} denied and discarded`);
		return true;
	}

	/** Stage a draft directly (used by UI tests or delegated host flows). */
	stageDraftDirect(runtime: RuntimeIdentity, command: string): TerminalStageDraftData | null {
		if (this.redactor.isPrivateActive || !command) return null;
		const draft = this.authority.stageDraft(runtime, command, this.connectionEpoch);
		this.enqueueLog("agent", runtime.sessionId, "draft_staged", "ok", null, `draft=${draft.draftId} cmd=${redactSecrets(command)}`);
		this.onDraftStaged?.();
		return {
			draftId: draft.draftId,
			commandDigest: draft.commandDigest,
			terminalId: this.terminalId,
			connectionEpoch: this.connectionEpoch,
			requiresApproval: true,
		};
	}

	attachStream(stream: Duplex, onRawOutput?: (rawChunk: string) => void): void {
		this.detachStreamListeners();
		this.stream = stream;
		this.connected = true;
		this.onRawOutput = onRawOutput;
		this.onDataHandler = (chunk: Buffer | string) => {
			this.handleIncomingData(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
		};
		this.onCloseHandler = () => {
			this.connected = false;
			this.flushRedactorIntoBuffers();
			// P0-07: disconnect revokes control and invalidates any pending draft/approval.
			this.authority.revoke("unknown", "Terminal disconnected");
			this.enqueueLog("host", null, "disconnect", "ok", null, "stream closed");
			this.onStateChanged?.();
		};
		stream.on("data", this.onDataHandler);
		stream.on("close", this.onCloseHandler);
		this.enqueueLog("host", null, "session_start", "ok", null, `attached ${this.account}@${this.hostAlias}`);
	}

	/**
	 * Reconnect replaces the underlying stream with a new connectionEpoch.
	 * Clears replay buffer & seq (P1-05), revokes all prior grants/drafts/approvals,
	 * resolves any pending approval waiter as `stale_epoch`, and never replays commands.
	 */
	reconnect(newStream: Duplex, onRawOutput?: (rawChunk: string) => void): number {
		this.flushRedactorIntoBuffers();
		this.connectionEpoch += 1;
		this.authority.revoke("stale_epoch", `Terminal reconnected (epoch=${this.connectionEpoch})`);
		this.replay = [];
		this.replayBytes = 0;
		this.seq = 0;
		this.redactor.reset();
		this.logger.resetForReconnect();
		this.attachStream(newStream, onRawOutput);
		this.enqueueLog("host", null, "session_reconnect", "ok", null, `reconnected epoch=${this.connectionEpoch}; prior grants revoked`);
		return this.connectionEpoch;
	}

	grantAgentControl(runtime: RuntimeIdentity, scope: TerminalGrantScope): void {
		this.authority.grantAgent(runtime, scope, this.connectionEpoch);
		this.enqueueLog(
			"host",
			runtime.sessionId,
			"grant_changed",
			"ok",
			null,
			`granted scope=${scope} to session=${runtime.sessionId} agent=${runtime.agentId} gen=${runtime.runtimeGeneration}`,
		);
	}

	/** Revoke active agent grant & pending drafts (used on runtime stop/restart/archive). */
	revokeAgentGrant(reason = "runtime_ended"): void {
		const prev = this.authority.revoke("cancelled", `Grant revoked: ${reason}`);
		if (prev) {
			this.enqueueLog("host", prev.sessionId, "grant_changed", "cancelled", null, `grant revoked: ${reason}`);
		}
	}

	/** P0-07: invalidate any pending draft belonging to an aborted runtime without dropping the terminal. */
	cancelPendingDraftsForRuntime(runtime: RuntimeIdentity, reason = "agent_aborted"): boolean {
		const draft = this.authority.draft;
		if (!draft) return false;
		if (
			draft.runtime.sessionId !== runtime.sessionId ||
			draft.runtime.agentId !== runtime.agentId ||
			draft.runtime.runtimeGeneration !== runtime.runtimeGeneration
		) {
			return false;
		}
		const res = this.authority.invalidatePendingDrafts(`Draft cancelled: ${reason}`, "cancelled");
		if (res.invalidated) {
			this.enqueueLog("host", res.sessionId, "draft_edited", "cancelled", null, `draft=${res.draftId} cancelled: ${reason}`);
			this.onStateChanged?.();
		}
		return res.invalidated;
	}

	/** Human edits the staged draft -> immediately invalidates any prior approval token. */
	editDraftByHuman(draftId: string, updatedCommand: string): boolean {
		const res = this.authority.editDraft(draftId, updatedCommand);
		if (!res.ok) return false;
		this.enqueueLog("human", res.sessionId, "draft_edited", "ok", null, `draft=${draftId} modified; approval invalidated`);
		return true;
	}

	/** Issue a single-use approval token bound to terminalId + connectionEpoch + draftId + commandDigest. */
	approveDraft(draftId: string): { approvalToken: string; commandDigest: string } | null {
		if (this.redactor.isPrivateActive || !this.logger.isHealthy) return null;
		const approved = this.authority.approveDraft(draftId, this.connectionEpoch);
		if (!approved) return null;
		this.enqueueLog("human", approved.sessionId, "approval_issued", "ok", null, `draft=${draftId} approved`);
		return { approvalToken: approved.approvalToken, commandDigest: approved.commandDigest };
	}

	/** Immediately revoke agent control, discard unsent drafts and approvals. */
	takeoverByHuman(): void {
		const prev = this.authority.revoke("cancelled", "Human took over the terminal");
		this.enqueueLog("human", prev?.sessionId ?? null, "human_takeover", "ok", null, "human took over; agent grant and pending drafts cleared");
	}

	/** Write manual user input directly (hidden and unlogged in private mode). */
	sendHumanInput(input: string): void {
		if (!this.connected || !this.stream) {
			throw new Error("Terminal is not connected");
		}
		if (this.authority.currentController !== "human") {
			this.takeoverByHuman();
		}
		const transition = this.redactor.recordHumanInput(input);
		this.stream.write(input);
		if (transition.enteredSettling) {
			this.enqueueLog(
				"human",
				null,
				"password_prompt_end",
				"ok",
				null,
				"private input submitted; waiting for auth result/prompt before resuming",
			);
			this.onStateChanged?.();
		}
	}

	/** Handle a bounded typed terminal protocol request coming from a Pi extension. */
	async handleProtocolRequest(
		runtime: RuntimeIdentity,
		req: TerminalProtocolRequest,
	): Promise<TerminalProtocolResponse> {
		if (req.terminalId !== this.terminalId || req.connectionEpoch !== this.connectionEpoch) {
			return {
				ok: false,
				status: "stale_epoch",
				terminalId: this.terminalId,
				connectionEpoch: this.connectionEpoch,
				message: `Stale terminal identity or epoch (expected ${this.terminalId}@${this.connectionEpoch})`,
			};
		}
		if (!this.authority.isAuthorizedRuntime(runtime, this.connectionEpoch)) {
			const msg =
				this.authority.currentController !== "agent"
					? "Human currently controls this terminal"
					: "No active grant for this runtime identity";
			return {
				ok: false,
				status: "denied",
				terminalId: this.terminalId,
				connectionEpoch: this.connectionEpoch,
				message: msg,
			};
		}

		if (req.op === "status") {
			const data: TerminalStatusData = {
				terminalId: this.terminalId,
				connectionEpoch: this.connectionEpoch,
				hostAlias: this.hostAlias,
				account: this.account,
				controller: this.authority.currentController,
				grantScope: this.authority.grantScope,
				waitingHumanInput: this.redactor.isPrivateActive,
				connected: this.connected,
				latestSeq: this.seq,
				logHealthy: this.logger.isHealthy,
				logGapCount: this.logger.gaps,
				activeDraftId: this.authority.draft?.draftId ?? null,
			};
			return { ok: true, status: "verified", terminalId: this.terminalId, connectionEpoch: this.connectionEpoch, data };
		}

		if (req.op === "request_input") {
			this.redactor.enterPrivateMode();
			this.enqueueLog("agent", runtime.sessionId, "password_prompt_start", "waiting_human_input", null, "agent requested human input");
			return {
				ok: true,
				status: "waiting_human_input",
				terminalId: this.terminalId,
				connectionEpoch: this.connectionEpoch,
				message: req.prompt,
			};
		}

		if (req.op === "read") {
			if (this.redactor.checkSettleTimeout()) {
				this.enqueueLog("device", null, "password_prompt_end", "ok", null, "post-secret settle window expired; resumed with secret scrubbing");
			}
			if (this.redactor.isPrivateActive) {
				return {
					ok: false,
					status: "waiting_human_input",
					terminalId: this.terminalId,
					connectionEpoch: this.connectionEpoch,
					message: "Output forwarding paused while waiting for private human input or post-auth settling",
				};
			}
			// P0-08: only flush confirmed non-secret carry data; never disrupt mid-PEM / mid-secret state.
			this.flushSafeForReadIntoBuffers();
			const maxBytes = Math.min(req.maxBytes ?? DEFAULT_TERMINAL_PAGE_BYTES, MAX_TERMINAL_PAGE_BYTES);
			const afterOffset = req.afterOffset ?? 0;
			const firstAvailableSeq = this.replay.length > 0 ? this.replay[0].seq : this.seq + 1;
			let gapDetected = req.afterSeq > 0 && req.afterSeq + 1 < firstAvailableSeq;
			let acc = "";
			let accBytes = 0;
			let nextSeq = req.afterSeq;
			let nextOffset = 0;
			let truncated = false;

			// P1-12: resume cleanly inside `afterSeq` when `afterOffset > 0`.
			if (afterOffset > 0 && req.afterSeq > 0) {
				const partialEntry = this.replay.find((c) => c.seq === req.afterSeq);
				if (!partialEntry) {
					gapDetected = true;
				} else {
					const sliced = sliceUtf8FromByteOffset(partialEntry.text, afterOffset, maxBytes);
					acc += sliced.head;
					accBytes += sliced.headBytes;
					if (sliced.hasMore) {
						nextSeq = partialEntry.seq;
						nextOffset = afterOffset + sliced.headBytes;
						truncated = true;
					} else {
						nextSeq = partialEntry.seq;
						nextOffset = 0;
					}
				}
			}

			if (!truncated) {
				const available = this.replay.filter((c) => c.seq > req.afterSeq);
				for (const chunk of available) {
					const remaining = maxBytes - accBytes;
					if (chunk.bytes > remaining) {
						if (accBytes === 0) {
							const sliced = sliceUtf8FromByteOffset(chunk.text, 0, maxBytes);
							acc += sliced.head;
							accBytes += sliced.headBytes;
							nextSeq = chunk.seq;
							nextOffset = sliced.hasMore ? sliced.headBytes : 0;
							truncated = sliced.hasMore;
						} else {
							nextOffset = 0;
							truncated = true;
						}
						break;
					}
					acc += chunk.text;
					accBytes += chunk.bytes;
					nextSeq = chunk.seq;
					nextOffset = 0;
				}
			}

			const data: TerminalReadData = {
				terminalId: this.terminalId,
				connectionEpoch: this.connectionEpoch,
				fromSeq: req.afterSeq,
				nextSeq,
				nextOffset,
				truncated,
				text: acc,
				waitingHumanInput: this.redactor.isPrivateActive,
				gapDetected,
			};
			return { ok: true, status: "verified", terminalId: this.terminalId, connectionEpoch: this.connectionEpoch, data };
		}

		if (req.op === "stage_draft") {
			if (!hasScope(this.authority.grantScope, "stage_draft")) {
				return {
					ok: false,
					status: "denied",
					terminalId: this.terminalId,
					connectionEpoch: this.connectionEpoch,
					message: "Grant scope does not allow staging commands",
				};
			}
			if (this.redactor.isPrivateActive) {
				return {
					ok: false,
					status: "waiting_human_input",
					terminalId: this.terminalId,
					connectionEpoch: this.connectionEpoch,
					message: "Waiting for human input; cannot stage command",
				};
			}
			const draft = this.authority.stageDraft(runtime, req.command, this.connectionEpoch);
			this.enqueueLog(
				"agent",
				runtime.sessionId,
				"draft_staged",
				"ok",
				null,
				`draft=${draft.draftId} cmd=${redactSecrets(req.command)}`,
			);
			this.onDraftStaged?.();

			if (req.waitForApproval) {
				const outcome = await this.authority.waitForApproval(
					draft.draftId,
					this.approvalTimeoutMs,
					(expiredDraftId, sessionId) => {
						this.enqueueLog(
							"host",
							sessionId,
							"draft_edited",
							"unknown",
							null,
							`draft=${expiredDraftId} expired and invalidated on approval timeout`,
						);
						this.onStateChanged?.();
					},
				);
				const data: TerminalStageDraftData = {
					draftId: draft.draftId,
					commandDigest: draft.commandDigest,
					terminalId: this.terminalId,
					connectionEpoch: this.connectionEpoch,
					requiresApproval: true,
					executed: outcome.executed,
					executedCommand: outcome.executedCommand,
					commandId: outcome.commandId,
					draftStatus: outcome.status,
				};
				return {
					ok: outcome.executed,
					status: outcome.status,
					terminalId: this.terminalId,
					connectionEpoch: this.connectionEpoch,
					message: outcome.message,
					data,
				};
			}

			const data: TerminalStageDraftData = {
				draftId: draft.draftId,
				commandDigest: draft.commandDigest,
				terminalId: this.terminalId,
				connectionEpoch: this.connectionEpoch,
				requiresApproval: true,
			};
			return { ok: true, status: "verified", terminalId: this.terminalId, connectionEpoch: this.connectionEpoch, data };
		}

		if (req.op === "execute") {
			if (!hasScope(this.authority.grantScope, "execute")) {
				return {
					ok: false,
					status: "denied",
					terminalId: this.terminalId,
					connectionEpoch: this.connectionEpoch,
					message: "Grant scope does not allow command execution",
				};
			}
			if (!this.logger.isHealthy) {
				return {
					ok: false,
					status: "failed",
					terminalId: this.terminalId,
					connectionEpoch: this.connectionEpoch,
					message: "Logging degraded; refusing further write commands until log gap is resolved",
				};
			}
			if (this.redactor.isPrivateActive) {
				return {
					ok: false,
					status: "waiting_human_input",
					terminalId: this.terminalId,
					connectionEpoch: this.connectionEpoch,
					message: "Waiting for human private input",
				};
			}
			if (!this.connected || !this.stream) {
				return {
					ok: false,
					status: "unknown",
					terminalId: this.terminalId,
					connectionEpoch: this.connectionEpoch,
					message: "Terminal disconnected; command not sent",
				};
			}
			const consumed = this.authority.consumeApprovedDraft({
				draftId: req.draftId,
				connectionEpoch: this.connectionEpoch,
				runtime,
				approvalToken: req.approvalToken,
				commandDigest: req.commandDigest,
			});
			if (!consumed) {
				return {
					ok: false,
					status: "denied",
					terminalId: this.terminalId,
					connectionEpoch: this.connectionEpoch,
					message: "Approval missing, expired, or invalidated by draft edit",
				};
			}

			const commandId = randomUUID();
			const seqBeforeSend = this.seq;
			const sentAt = formatIsoWithTimezone(this.now());
			const sanitizedCmd = redactSecrets(stripAnsiText(consumed.command));
			this.enqueueLog("agent", runtime.sessionId, "command_sent", "sent", commandId, `[SENT] ${sanitizedCmd}`);
			this.stream.write(
				consumed.command.endsWith("\r") || consumed.command.endsWith("\n")
					? consumed.command
					: `${consumed.command}\r`,
			);
			// P0-08: never return raw edited command secrets back to the model.
			this.authority.resolveApprovalExecuted(req.draftId, commandId, sanitizedCmd);
			const data: TerminalExecuteData = {
				commandId,
				draftId: req.draftId,
				terminalId: this.terminalId,
				connectionEpoch: this.connectionEpoch,
				sentAt,
				seqBeforeSend,
				exitCode: null,
			};
			return { ok: true, status: "sent", terminalId: this.terminalId, connectionEpoch: this.connectionEpoch, data };
		}

		return {
			ok: false,
			status: "denied",
			terminalId: this.terminalId,
			connectionEpoch: this.connectionEpoch,
			message: "Unsupported operation",
		};
	}

	async flushLogs(): Promise<void> {
		this.flushRedactorIntoBuffers();
		await this.logger.flush();
	}

	dispose(): void {
		this.detachStreamListeners();
		this.authority.revoke("cancelled", "Terminal disposed");
		this.flushRedactorIntoBuffers();
		this.connected = false;
	}

	private detachStreamListeners(): void {
		if (!this.stream) return;
		if (this.onDataHandler) this.stream.off("data", this.onDataHandler);
		if (this.onCloseHandler) this.stream.off("close", this.onCloseHandler);
		this.onDataHandler = null;
		this.onCloseHandler = null;
	}

	private handleIncomingData(rawChunk: string): void {
		// P0-08: detect private-input transitions and emit state BEFORE raw UI output
		// so the renderer banner and password input mask update immediately without lag.
		const result = this.redactor.pushRaw(rawChunk);
		if (result.enteredPrivateInput) {
			this.enqueueLog(
				"device",
				null,
				"password_prompt_start",
				"waiting_human_input",
				null,
				"password/private prompt detected; forwarding paused",
			);
			this.onStateChanged?.();
		}
		if (result.exitedPrivateInput) {
			this.enqueueLog(
				"device",
				null,
				"password_prompt_end",
				"ok",
				null,
				"auth result/prompt detected; resuming with secret scrubbing",
			);
			this.onStateChanged?.();
		}

		// Raw device stream always goes to the human UI handler untouched.
		this.onRawOutput?.(rawChunk);

		if (result.output.length > 0) {
			this.recordSanitizedOutput(result.output);
		}
	}

	private flushSafeForReadIntoBuffers(): void {
		const flushed = this.redactor.flushSafeForRead();
		if (flushed.length > 0) {
			this.recordSanitizedOutput(flushed);
		}
	}

	private flushRedactorIntoBuffers(): void {
		const flushed = this.redactor.flush();
		if (flushed.length > 0) {
			this.recordSanitizedOutput(flushed);
		}
	}

	private recordSanitizedOutput(text: string): void {
		// P1-06: split oversized outputs into <= 8 KiB sequential replay entries so pagination never stalls.
		let remaining = text;
		while (remaining.length > 0) {
			const { head, tail } = sliceUtf8ToBytes(remaining, MAX_REPLAY_ENTRY_BYTES);
			remaining = tail;
			if (!head) break;

			this.seq += 1;
			this.enqueueLog("device", null, "output", "ok", null, head);

			const bytes = Buffer.byteLength(head, "utf8");
			this.replay.push({ seq: this.seq, text: head, bytes });
			this.replayBytes += bytes;
			while (this.replay.length > this.maxReplayChunks || this.replayBytes > this.maxReplayBytes) {
				const dropped = this.replay.shift();
				if (!dropped) break;
				this.replayBytes -= dropped.bytes;
			}
		}
	}

	private enqueueLog(
		source: TerminalController | "device" | "host",
		sessionId: string | null,
		eventType: TerminalLogEventType,
		status: TerminalOutcomeStatus | "ok",
		commandId: string | null,
		text: string,
		gapReason: string | null = null,
	): void {
		this.logger.enqueue({
			connectionEpoch: this.connectionEpoch,
			seq: this.seq,
			source,
			sessionId,
			eventType,
			status,
			commandId,
			text,
			gapReason,
		});
	}
}
