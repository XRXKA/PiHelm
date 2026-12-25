import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
	AuthorizedTerminalInfo,
	RuntimeIdentity,
	TerminalCreateInput,
	TerminalExitEvent,
	TerminalGrantScope,
	TerminalKind,
	TerminalLeaseMode,
	TerminalListData,
	TerminalOutputEvent,
	TerminalProtocolRequest,
	TerminalProtocolResponse,
	TerminalSessionSnapshot,
	TerminalStageDraftData,
} from "../../shared/terminalProtocol";
import { sameRuntime } from "./TerminalAuthority";
import {
	purgeExpiredLogs,
	SharedTerminalSession,
	type LogSink,
} from "./SharedTerminalSession";
import { canonicalizeHostKey, resolveSshTarget, TerminalDeviceCoordinator } from "./TerminalDeviceCoordinator";
import { spawnPtyTransport, type PtyTransportHandle } from "./ptyTransport";
import { createTerminalDataBatcher, type TerminalDataBatcher } from "./terminalDataBatching";
import {
	appendTerminalReplay,
	createTerminalReplayBuffer,
	terminalReplayText,
	type TerminalReplayBuffer,
} from "./terminalReplayBuffer";

export interface TerminalManagerCallbacks {
	onOutput?: (event: TerminalOutputEvent) => void;
	onState?: (snapshot: TerminalSessionSnapshot) => void;
	onExit?: (event: TerminalExitEvent) => void;
	onClosed?: (event: { terminalId: string }) => void;
}

export interface TerminalManagerOptions {
	logRoot: string;
	mockDeviceScriptPath?: string;
	retentionDays?: number;
	maxLogFileBytes?: number;
	logSink?: LogSink;
	sshConfigText?: string;
	isRuntimeAlive?: (runtime: RuntimeIdentity) => boolean;
	getTaskForSession?: (sessionId: string) => { taskId: string; accessMode: "write" | "read_only" } | undefined;
	callbacks?: TerminalManagerCallbacks;
}

interface ManagedTerminal {
	terminalId: string;
	taskId: string;
	sessionId: string;
	kind: TerminalKind;
	hostAlias: string;
	host: string;
	port: number;
	canonicalHostKey: string;
	account: string;
	cwd?: string;
	cols: number;
	rows: number;
	createdAt: string;
	session: SharedTerminalSession;
	transport: PtyTransportHandle | null;
	replay: TerminalReplayBuffer;
	batcher: TerminalDataBatcher;
}

/**
 * Owns embedded interactive terminals (OpenSSH, local shell, mock device CLI),
 * single-writer control authority, canonical host write coordination (PH-06),
 * replay buffers for tab switching, and independent dual-format logging.
 */
export class TerminalManager {
	private readonly terminals = new Map<string, ManagedTerminal>();
	private readonly coordinator = new TerminalDeviceCoordinator();
	private readonly logRoot: string;
	private readonly mockDeviceScriptPath?: string;
	private readonly maxLogFileBytes?: number;
	private readonly logSink?: LogSink;
	private readonly sshConfigText?: string;
	private readonly isRuntimeAlive?: (runtime: RuntimeIdentity) => boolean;
	private readonly getTaskForSession?: (sessionId: string) => { taskId: string; accessMode: "write" | "read_only" } | undefined;
	private readonly callbacks: TerminalManagerCallbacks;

	constructor(options: TerminalManagerOptions) {
		this.logRoot = options.logRoot;
		this.mockDeviceScriptPath = options.mockDeviceScriptPath;
		this.maxLogFileBytes = options.maxLogFileBytes;
		this.logSink = options.logSink;
		this.sshConfigText = options.sshConfigText;
		this.isRuntimeAlive = options.isRuntimeAlive;
		this.getTaskForSession = options.getTaskForSession;
		this.callbacks = options.callbacks ?? {};
		if (options.retentionDays && options.retentionDays > 0) {
			void purgeExpiredLogs(this.logRoot, options.retentionDays).catch(() => {});
		}
	}

	getLogRoot(): string {
		return this.logRoot;
	}

	list(): TerminalSessionSnapshot[] {
		return Array.from(this.terminals.values()).map((t) => this.snapshotOf(t));
	}

	getSnapshot(terminalId: string): TerminalSessionSnapshot | undefined {
		const t = this.terminals.get(terminalId);
		return t ? this.snapshotOf(t) : undefined;
	}

	getReplay(terminalId: string): string {
		const t = this.terminals.get(terminalId);
		if (!t) return "";
		t.batcher.flush();
		return terminalReplayText(t.replay);
	}

	getBackend(terminalId: string): "node-pty" | "pipe-mock" | null {
		return this.terminals.get(terminalId)?.transport?.backend ?? null;
	}

	create(input: TerminalCreateInput): TerminalSessionSnapshot {
		const terminalId = `term-${randomUUID().slice(0, 8)}`;
		const rawHost = (input.host?.trim() || (input.kind === "local" ? "localhost" : input.kind === "mock-device" ? "192.0.2.10" : "")).trim();
		if (input.kind === "ssh" && !rawHost) {
			throw new Error("SSH terminal requires a host");
		}
		// P0-12: resolve a single canonical SSH target shared by OpenSSH args, write lock, UI, and logs.
		const resolvedSsh =
			input.kind === "ssh"
				? resolveSshTarget({
						host: rawHost,
						port: input.port,
						account: input.account,
						canonicalHost: input.canonicalHost,
						sshConfigText: this.sshConfigText,
					})
				: null;
		const host = resolvedSsh ? resolvedSsh.hostname : rawHost;
		const port = resolvedSsh ? resolvedSsh.port : (input.port ?? 22);
		const account = resolvedSsh
			? resolvedSsh.account
			: (input.account?.trim() || (input.kind === "local" ? "local" : "admin")).trim();
		const cols = input.cols ?? 100;
		const rows = input.rows ?? 24;
		const canonicalHostKey = resolvedSsh
			? resolvedSsh.deviceIdentity
			: canonicalizeHostKey(host || input.hostAlias, port, input.canonicalHost);

		const transport = spawnPtyTransport({
			kind: input.kind,
			host,
			port,
			account,
			cwd: input.cwd,
			cols,
			rows,
			mockScriptPath: this.mockDeviceScriptPath,
		});

		let managedRef: ManagedTerminal | null = null;
		const session = new SharedTerminalSession({
			terminalId,
			taskId: input.taskId,
			hostAlias: input.hostAlias.trim() || host || terminalId,
			account,
			logRoot: this.logRoot,
			maxLogFileBytes: this.maxLogFileBytes,
			logSink: this.logSink,
			onDraftStaged: () => {
				if (managedRef) this.emitState(managedRef);
			},
			onStateChanged: () => {
				if (managedRef) this.emitState(managedRef);
			},
		});

		const replay = createTerminalReplayBuffer();
		const batcher = this.createBatcher(terminalId, session);

		const managed: ManagedTerminal = {
			terminalId,
			taskId: input.taskId,
			sessionId: input.sessionId,
			kind: input.kind,
			hostAlias: input.hostAlias.trim() || host || terminalId,
			host: host || input.hostAlias,
			port,
			canonicalHostKey,
			account,
			cwd: input.cwd,
			cols,
			rows,
			createdAt: new Date().toISOString(),
			session,
			transport,
			replay,
			batcher,
		};
		managedRef = managed;

		this.attachTransport(managed, transport, false);
		this.terminals.set(terminalId, managed);
		const snap = this.snapshotOf(managed);
		this.callbacks.onState?.(snap);
		return snap;
	}

	writeHuman(terminalId: string, data: string, expectedEpoch?: number): { ok: boolean; errorCode?: string; error?: string } {
		const t = this.terminals.get(terminalId);
		if (!t) return { ok: false, errorCode: "TERMINAL_NOT_FOUND", error: "TERMINAL_NOT_FOUND" };
		if (expectedEpoch !== undefined && t.session.epoch !== expectedEpoch) {
			return {
				ok: false,
				errorCode: "STALE_TERMINAL_EPOCH",
				error: `Stale terminal epoch (expected ${t.session.epoch}, got ${expectedEpoch})`,
			};
		}
		try {
			const wasAgent = t.session.currentController === "agent";
			const wasWaiting = t.session.isWaitingHumanInput;
			t.session.sendHumanInput(data);
			if (wasAgent) {
				this.coordinator.releaseLease(terminalId);
			}
			if (wasAgent || (wasWaiting && !t.session.isWaitingHumanInput)) {
				this.emitState(t);
			}
			return { ok: true };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	}

	resize(terminalId: string, cols: number, rows: number): void {
		const t = this.terminals.get(terminalId);
		if (!t) return;
		t.cols = cols;
		t.rows = rows;
		t.transport?.resize(cols, rows);
	}

	interrupt(terminalId: string): { ok: boolean; error?: string } {
		const t = this.terminals.get(terminalId);
		if (!t) return { ok: false, error: "TERMINAL_NOT_FOUND" };
		try {
			t.session.sendInterrupt();
			return { ok: true };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	}

	grantAgent(input: {
		terminalId: string;
		runtime: RuntimeIdentity;
		scope: TerminalGrantScope;
		leaseMode?: TerminalLeaseMode;
		buildDir?: string;
	}): { ok: boolean; errorCode?: string; error?: string; snapshot?: TerminalSessionSnapshot } {
		const t = this.terminals.get(input.terminalId);
		if (!t) return { ok: false, errorCode: "TERMINAL_NOT_FOUND", error: "Terminal not found" };

		if (this.isRuntimeAlive && !this.isRuntimeAlive(input.runtime)) {
			return {
				ok: false,
				errorCode: "STALE_RUNTIME_GENERATION",
				error: "Runtime is no longer active; cannot grant terminal control",
			};
		}

		if (this.getTaskForSession) {
			const runtimeTask = this.getTaskForSession(input.runtime.sessionId);
			if (!runtimeTask || runtimeTask.taskId !== t.taskId) {
				return {
					ok: false,
					errorCode: "TERMINAL_TASK_MISMATCH",
					error: `Session ${input.runtime.sessionId} does not belong to terminal task ${t.taskId}`,
				};
			}
			if (runtimeTask.accessMode === "read_only" && input.scope !== "observe") {
				return {
					ok: false,
					errorCode: "READ_ONLY_TASK_CANNOT_EXECUTE",
					error: "Read-only tasks may only observe terminals",
				};
			}
		}

		if (input.scope === "execute") {
			const lease = this.coordinator.acquireWriteLease({
				canonicalHostKey: t.canonicalHostKey,
				terminalId: t.terminalId,
				taskId: t.taskId,
				runtime: input.runtime,
				mode: input.leaseMode ?? "config",
				buildDir: input.buildDir,
			});
			if (!lease.ok) {
				return { ok: false, errorCode: lease.errorCode, error: lease.message };
			}
		}

		t.session.grantAgentControl(input.runtime, input.scope);
		const snap = this.emitState(t);
		return { ok: true, snapshot: snap };
	}

	/** P0-03: revoke all grants/drafts/leases held by a stopped, restarted, or exited runtime. */
	revokeRuntimeGrants(runtime: RuntimeIdentity, reason = "runtime_ended"): number {
		let revoked = 0;
		for (const t of this.terminals.values()) {
			const granted = t.session.currentGrantedRuntime;
			if (!granted || !sameRuntime(granted, runtime)) continue;
			t.session.revokeAgentGrant(reason);
			this.coordinator.releaseLease(t.terminalId);
			this.emitState(t);
			revoked += 1;
		}
		return revoked;
	}

	/** P0-07: cancel pending drafts belonging to an aborted runtime without dropping the terminal. */
	cancelRuntimeDrafts(runtime: RuntimeIdentity, reason = "agent_aborted"): number {
		let cancelled = 0;
		for (const t of this.terminals.values()) {
			if (t.session.cancelPendingDraftsForRuntime(runtime, reason)) {
				cancelled += 1;
			}
		}
		return cancelled;
	}

	/** P1-10: revoke all grants/drafts/leases on terminals belonging to an archived task. */
	revokeTaskGrants(taskId: string, reason = "task_archived"): number {
		let revoked = 0;
		for (const t of this.terminals.values()) {
			if (t.taskId !== taskId) continue;
			const hadGrant = t.session.currentGrantedRuntime !== null || t.session.getActiveDraftSnapshot() !== null;
			t.session.revokeAgentGrant(reason);
			this.coordinator.releaseLease(t.terminalId);
			if (hadGrant) {
				this.emitState(t);
				revoked += 1;
			}
		}
		return revoked;
	}

	stageDraft(terminalId: string, command: string): { ok: boolean; data?: TerminalStageDraftData; errorCode?: string; error?: string } {
		const t = this.terminals.get(terminalId);
		if (!t) return { ok: false, errorCode: "TERMINAL_NOT_FOUND", error: "TERMINAL_NOT_FOUND" };
		if (!command || !command.trim()) {
			return { ok: false, errorCode: "EMPTY_DRAFT", error: "Command draft cannot be empty" };
		}
		const runtime = t.session.currentGrantedRuntime;
		if (!runtime) return { ok: false, errorCode: "NO_ACTIVE_AGENT_GRANT", error: "NO_ACTIVE_AGENT_GRANT" };
		const staged = t.session.stageDraftDirect(runtime, command);
		if (!staged) return { ok: false, errorCode: "DRAFT_STAGE_BLOCKED", error: "DRAFT_STAGE_BLOCKED" };
		this.emitState(t);
		return { ok: true, data: staged };
	}

	editDraft(terminalId: string, draftId: string, command: string): { ok: boolean; errorCode?: string; error?: string } {
		const t = this.terminals.get(terminalId);
		if (!t) return { ok: false, errorCode: "TERMINAL_NOT_FOUND", error: "TERMINAL_NOT_FOUND" };
		if (!command || !command.trim()) {
			return { ok: false, errorCode: "EMPTY_DRAFT", error: "Command draft cannot be empty" };
		}
		const ok = t.session.editDraftByHuman(draftId, command);
		if (!ok) return { ok: false, errorCode: "DRAFT_NOT_FOUND", error: "DRAFT_NOT_FOUND" };
		this.emitState(t);
		return { ok: true };
	}

	async approveDraft(
		terminalId: string,
		draftId: string,
		execute = true,
		options?: { expectedCommandDigest?: string; connectionEpoch?: number },
	): Promise<{ ok: boolean; errorCode?: string; error?: string; approvalToken?: string; commandDigest?: string; response?: TerminalProtocolResponse }> {
		const t = this.terminals.get(terminalId);
		if (!t) return { ok: false, errorCode: "TERMINAL_NOT_FOUND", error: "TERMINAL_NOT_FOUND" };
		// P0-10: verify connectionEpoch and exact commandDigest shown to the user before approving.
		if (options?.connectionEpoch !== undefined && t.session.epoch !== options.connectionEpoch) {
			return {
				ok: false,
				errorCode: "STALE_TERMINAL_EPOCH",
				error: `Stale terminal epoch (expected ${t.session.epoch}, got ${options.connectionEpoch})`,
			};
		}
		const runtime = t.session.currentGrantedRuntime;
		if (!runtime) return { ok: false, errorCode: "NO_ACTIVE_AGENT_GRANT", error: "NO_ACTIVE_AGENT_GRANT" };
		// P0-03: re-verify runtime liveness before approving or executing any staged draft.
		if (this.isRuntimeAlive && !this.isRuntimeAlive(runtime)) {
			t.session.revokeAgentGrant("stale_runtime_generation");
			this.coordinator.releaseLease(terminalId);
			this.emitState(t);
			return { ok: false, errorCode: "STALE_RUNTIME_GENERATION", error: "Runtime generation is no longer active; draft revoked" };
		}
		const activeDraft = t.session.getActiveDraftSnapshot();
		if (!activeDraft || activeDraft.draftId !== draftId) {
			return { ok: false, errorCode: "APPROVAL_BLOCKED", error: "APPROVAL_BLOCKED" };
		}
		if (!activeDraft.command || !activeDraft.command.trim()) {
			return { ok: false, errorCode: "EMPTY_DRAFT", error: "Cannot approve an empty command draft" };
		}
		if (options?.expectedCommandDigest && activeDraft.commandDigest !== options.expectedCommandDigest) {
			return {
				ok: false,
				errorCode: "DRAFT_DIGEST_MISMATCH",
				error: "Displayed command does not match the host draft; review and try again",
			};
		}
		const approval = t.session.approveDraft(draftId);
		if (!approval) return { ok: false, errorCode: "APPROVAL_BLOCKED", error: "APPROVAL_BLOCKED" };
		this.emitState(t);
		if (!execute) {
			return { ok: true, ...approval };
		}
		const response = await t.session.handleProtocolRequest(runtime, {
			op: "execute",
			terminalId,
			connectionEpoch: t.session.epoch,
			draftId,
			approvalToken: approval.approvalToken,
			commandDigest: approval.commandDigest,
		});
		this.emitState(t);
		if (!response.ok) {
			return { ok: false, error: response.message || response.status, response };
		}
		return { ok: true, ...approval, response };
	}

	denyDraft(terminalId: string, draftId: string): { ok: boolean; error?: string } {
		const t = this.terminals.get(terminalId);
		if (!t) return { ok: false, error: "TERMINAL_NOT_FOUND" };
		const ok = t.session.denyDraft(draftId);
		if (!ok) return { ok: false, error: "DRAFT_NOT_FOUND" };
		this.emitState(t);
		return { ok: true };
	}

	takeover(terminalId: string): { ok: boolean; error?: string } {
		const t = this.terminals.get(terminalId);
		if (!t) return { ok: false, error: "TERMINAL_NOT_FOUND" };
		t.session.takeoverByHuman();
		this.coordinator.releaseLease(terminalId);
		this.emitState(t);
		return { ok: true };
	}

	reconnect(terminalId: string): { ok: boolean; error?: string; snapshot?: TerminalSessionSnapshot } {
		const t = this.terminals.get(terminalId);
		if (!t) return { ok: false, error: "TERMINAL_NOT_FOUND" };
		t.transport?.kill();
		this.coordinator.releaseLease(terminalId);
		// P1-05: drop previous epoch's UI replay buffer and pending batch chunks cleanly.
		t.batcher.dispose();
		t.replay = createTerminalReplayBuffer();
		t.batcher = this.createBatcher(terminalId, t.session);

		const newTransport = spawnPtyTransport({
			kind: t.kind,
			host: t.host,
			port: t.port,
			account: t.account,
			cwd: t.cwd,
			cols: t.cols,
			rows: t.rows,
			mockScriptPath: this.mockDeviceScriptPath,
		});
		t.transport = newTransport;
		this.attachTransport(t, newTransport, true);
		return { ok: true, snapshot: this.emitState(t) };
	}

	async close(terminalId: string): Promise<boolean> {
		const t = this.terminals.get(terminalId);
		if (!t) return false;
		this.coordinator.releaseLease(terminalId);
		t.batcher.flush();
		t.batcher.dispose();
		t.transport?.kill();
		t.session.dispose();
		await t.session.flushLogs();
		this.terminals.delete(terminalId);
		// P1-15: notify renderer immediately so closed tabs/pins/selections are removed.
		this.callbacks.onClosed?.({ terminalId });
		return true;
	}

	async handleProtocolRequest(
		runtime: RuntimeIdentity,
		req: TerminalProtocolRequest,
	): Promise<TerminalProtocolResponse> {
		if (this.isRuntimeAlive && !this.isRuntimeAlive(runtime)) {
			this.revokeRuntimeGrants(runtime, "stale_runtime_generation");
			return {
				ok: false,
				status: "stale_epoch",
				terminalId: req.terminalId,
				connectionEpoch: req.connectionEpoch,
				message: "Runtime generation is no longer active",
			};
		}

		if (req.op === "list") {
			const terminals: AuthorizedTerminalInfo[] = [];
			for (const t of this.terminals.values()) {
				const granted = t.session.currentGrantedRuntime;
				if (!granted || !sameRuntime(granted, runtime)) continue;
				if (t.session.currentController !== "agent") continue;
				terminals.push({
					terminalId: t.terminalId,
					connectionEpoch: t.session.epoch,
					taskId: t.taskId,
					hostAlias: t.hostAlias,
					account: t.account,
					kind: t.kind,
					controller: t.session.currentController,
					grantScope: t.session.currentGrantScope,
					waitingHumanInput: t.session.isWaitingHumanInput,
					connected: t.session.isConnected,
					latestSeq: t.session.latestSeq,
				});
			}
			const data: TerminalListData = { terminals };
			return { ok: true, status: "verified", terminalId: "*", connectionEpoch: 1, data };
		}

		const t = this.terminals.get(req.terminalId);
		if (!t) {
			return {
				ok: false,
				status: "denied",
				terminalId: req.terminalId,
				connectionEpoch: req.connectionEpoch,
				message: `Unknown terminalId: ${req.terminalId}`,
			};
		}
		const res = await t.session.handleProtocolRequest(runtime, req);
		this.emitState(t);
		return res;
	}

	getLogDir(terminalId: string): string | null {
		const t = this.terminals.get(terminalId);
		if (!t) return null;
		return t.session.getCurrentLogPaths().logDir;
	}

	async disposeAll(): Promise<void> {
		const ids = Array.from(this.terminals.keys());
		await Promise.all(ids.map((id) => this.close(id)));
	}

	private createBatcher(terminalId: string, session: SharedTerminalSession): TerminalDataBatcher {
		return createTerminalDataBatcher((data) => {
			this.callbacks.onOutput?.({
				terminalId,
				connectionEpoch: session.epoch,
				data,
			});
		});
	}

	private attachTransport(t: ManagedTerminal, transport: PtyTransportHandle, isReconnect: boolean): void {
		const handleRaw = (chunk: string) => {
			// Replay buffer only serves UI tab switching; SharedTerminalSession logs
			// BEFORE its own replay eviction. Private-input state transitions are emitted
			// synchronously via SharedTerminalSession `onStateChanged` BEFORE raw output.
			appendTerminalReplay(t.replay, chunk);
			t.batcher.push(chunk);
		};

		if (isReconnect) {
			t.session.reconnect(transport.stream, handleRaw);
		} else {
			t.session.attachStream(transport.stream, handleRaw);
		}

		transport.onExit((exitCode) => {
			// Always flush pending output BEFORE sending exit event.
			t.batcher.flush();
			if (t.transport !== transport) return;
			this.coordinator.releaseLease(t.terminalId);
			this.callbacks.onExit?.({
				terminalId: t.terminalId,
				connectionEpoch: t.session.epoch,
				exitCode,
			});
			this.emitState(t);
		});
	}

	private emitState(t: ManagedTerminal): TerminalSessionSnapshot {
		const snap = this.snapshotOf(t);
		this.callbacks.onState?.(snap);
		return snap;
	}

	private snapshotOf(t: ManagedTerminal): TerminalSessionSnapshot {
		const paths = t.session.getCurrentLogPaths();
		return {
			terminalId: t.terminalId,
			taskId: t.taskId,
			sessionId: t.sessionId,
			kind: t.kind,
			hostAlias: t.hostAlias,
			host: t.host,
			port: t.port,
			canonicalHostKey: t.canonicalHostKey,
			account: t.account,
			controller: t.session.currentController,
			grantScope: t.session.currentGrantScope,
			grantedRuntime: t.session.currentGrantedRuntime,
			connectionEpoch: t.session.epoch,
			connected: t.session.isConnected,
			waitingHumanInput: t.session.isWaitingHumanInput,
			logHealthy: t.session.isLogHealthy,
			logGapCount: t.session.gapCount,
			logDir: paths.logDir,
			humanLogPath: paths.humanLogPath,
			jsonlLogPath: paths.jsonlLogPath,
			activeDraft: t.session.getActiveDraftSnapshot(),
			latestSeq: t.session.latestSeq,
			createdAt: t.createdAt,
		};
	}
}

export function resolveDefaultLogRoot(userDataDir: string): string {
	return join(userDataDir, "log");
}
