import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
	PendingUiRequest,
	RuntimeEventEnvelope,
	RuntimeInstanceIdentity,
	RuntimeStateSnapshot,
	TaskStatus,
} from "../../shared/identity";
import { stripAnsiText } from "../../shared/ansiText";
import {
	parseTerminalEnvelope,
	type TerminalProtocolRequest,
	type TerminalProtocolResponse,
} from "../../shared/terminalProtocol";
import { buildChildEnv, PiLocator } from "./PiLocator";
import { PiRpcClient } from "./PiRpcClient";
import type { WorkspaceStore } from "../workspaces/WorkspaceStore";
import type { SessionStore } from "../sessions/SessionStore";

export type TerminalRequestHandler = (
	identity: RuntimeInstanceIdentity,
	request: TerminalProtocolRequest,
) => Promise<TerminalProtocolResponse>;

export interface PiRuntimeCallbacks {
	onEvent?: (envelope: RuntimeEventEnvelope) => void;
	onState?: (snapshot: RuntimeStateSnapshot) => void;
	onUiRequest?: (request: PendingUiRequest) => void;
	onTerminalRequest?: TerminalRequestHandler;
	onRuntimeAborted?: (identity: RuntimeInstanceIdentity) => void;
	onRuntimeEnded?: (identity: RuntimeInstanceIdentity, reason: string) => void;
	/** M5.1 (P1-19): emitted whenever runtime handshake persists sessionFile/model metadata. */
	onSessionMetadataChanged?: () => void;
}

interface PendingUiEntry {
	requestId: string;
	method: string;
}

interface ActiveRuntime {
	identity: RuntimeInstanceIdentity;
	workspaceId: string;
	cwd: string;
	child: ChildProcess;
	rpc: PiRpcClient;
	status: TaskStatus;
	isStreaming: boolean;
	sessionFile?: string;
	model?: string;
	lastError?: string;
	pendingUi: Map<string, PendingUiEntry>;
	stopping: boolean;
	endedNotified: boolean;
	useTreeKill: boolean;
	exitPromise: Promise<void>;
	/** Track active assistant streaming text id for delta emission. */
	currentAssistantMsgId?: string;
	emittedTextLen: number;
}

function killProcessTree(child: ChildProcess, useTreeKill: boolean): void {
	const pid = child.pid;
	if (!pid) return;
	try {
		child.stdin?.end();
	} catch {
		// Ignore closed stdin
	}
	if (process.platform === "win32") {
		if (!useTreeKill) {
			try {
				child.kill("SIGTERM");
			} catch {
				// Already dead
			}
			return;
		}
		const killer = execFile(
			"taskkill",
			["/pid", String(pid), "/T", "/F"],
			{ windowsHide: true, timeout: 1_500 },
			(err) => {
				if (err) {
					try {
						child.kill("SIGKILL");
					} catch {
						// Already dead
					}
				}
			},
		);
		killer.unref();
		return;
	}
	try {
		child.kill("SIGTERM");
	} catch {
		// Already dead
	}
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const part of content) {
		if (part && typeof part === "object" && (part as Record<string, unknown>).type === "text") {
			const t = (part as Record<string, unknown>).text;
			if (typeof t === "string") out += t;
		}
	}
	return out;
}

export class PiRuntimeManager {
	private readonly runtimes = new Map<string, ActiveRuntime>();
	private readonly generations = new Map<string, number>();

	constructor(
		private readonly workspaceStore: WorkspaceStore,
		private readonly sessionStore: SessionStore,
		private readonly locator: PiLocator,
		private readonly getCustomPiPath: () => string,
		private readonly callbacks: PiRuntimeCallbacks = {},
		private readonly terminalExtensionPath?: string,
	) {}

	private resolveTerminalExtensionPath(): string | null {
		const candidates = [
			this.terminalExtensionPath,
			join(process.cwd(), "resources/extensions/pihelm-shared-terminal.ts"),
			join(__dirname, "../../resources/extensions/pihelm-shared-terminal.ts"),
			...(process.resourcesPath ? [join(process.resourcesPath, "extensions/pihelm-shared-terminal.ts")] : []),
		].filter((p): p is string => Boolean(p));
		for (const candidate of candidates) {
			if (existsSync(candidate)) return candidate;
		}
		return null;
	}

	private notifyRuntimeEnded(rt: ActiveRuntime, reason: string): void {
		if (rt.endedNotified) return;
		rt.endedNotified = true;
		this.callbacks.onRuntimeEnded?.({ ...rt.identity }, reason);
	}

	listRuntimes(): RuntimeStateSnapshot[] {
		return Array.from(this.runtimes.values()).map((rt) => this.snapshotOf(rt));
	}

	getRuntime(sessionId: string): RuntimeStateSnapshot | undefined {
		const rt = this.runtimes.get(sessionId);
		return rt ? this.snapshotOf(rt) : undefined;
	}

	/**
	 * Verify if a caller-supplied identity still matches the live runtime instance.
	 * Public so tests and IPC handlers can verify generation fencing directly.
	 */
	isCurrentIdentity(identity: RuntimeInstanceIdentity): boolean {
		const rt = this.runtimes.get(identity.sessionId);
		if (!rt) return false;
		return (
			rt.identity.agentId === identity.agentId &&
			rt.identity.runtimeGeneration === identity.runtimeGeneration
		);
	}

	async startSession(
		sessionId: string,
		options?: { resumeSessionFile?: string; allowBranchChange?: boolean },
	): Promise<RuntimeStateSnapshot> {
		const session = this.sessionStore.getSession(sessionId);
		if (!session) {
			throw new Error(`Session not found: ${sessionId}`);
		}

		// Always validate the bound workspace BEFORE spawning Pi; never fall back to another directory.
		const validation = await this.workspaceStore.validateWorkspace(session.workspaceId);
		if (!validation.ok || !validation.workspace) {
			throw new Error(validation.message || `Workspace validation failed: ${validation.errorCode ?? "UNKNOWN"}`);
		}
		// P1-01: refuse to start when the bound workspace branch changed unexpectedly.
		if (validation.branchChanged && !options?.allowBranchChange) {
			const err = new Error(
				`WORKSPACE_BRANCH_CHANGED: Workspace branch changed from '${validation.workspace.initialBranch ?? "?"}' to '${validation.currentBranch ?? "?"}'`,
			) as Error & { code?: string };
			err.code = "WORKSPACE_BRANCH_CHANGED";
			throw err;
		}
		const workspace = validation.workspace;

		// Enforce single active write runtime per workspace & block archived tasks (P1-14).
		const task = this.sessionStore.getTaskBySessionId(sessionId);
		if (task?.status === "archived") {
			const err = new Error(
				`TASK_ARCHIVED: Task '${task.title}' is archived and cannot be started until restored`,
			) as Error & { code?: string };
			err.code = "TASK_ARCHIVED";
			throw err;
		}
		const isWriteTask = !task || task.accessMode !== "read_only";
		if (isWriteTask) {
			for (const [otherSid, otherRt] of this.runtimes.entries()) {
				if (otherSid === sessionId || otherRt.workspaceId !== workspace.workspaceId) continue;
				const otherTask = this.sessionStore.getTaskBySessionId(otherSid);
				if (!otherTask || otherTask.accessMode !== "read_only") {
					const err = new Error(
						`WORKSPACE_WRITE_OCCUPIED: Workspace is already occupied by running write runtime ${otherSid}`,
					) as Error & { code?: string };
					err.code = "WORKSPACE_WRITE_OCCUPIED";
					throw err;
				}
			}
		}

		// Stop any existing runtime for this session cleanly first.
		if (this.runtimes.has(sessionId)) {
			await this.stopSessionInternal(sessionId);
		}

		const resolvedPi = this.locator.resolvePath(this.getCustomPiPath());
		if (!resolvedPi) {
			throw new Error("Pi CLI not found. Configure customPiPath in Settings.");
		}

		const nextGen = (this.generations.get(sessionId) ?? 0) + 1;
		this.generations.set(sessionId, nextGen);
		const identity: RuntimeInstanceIdentity = {
			sessionId,
			agentId: `agent-${randomUUID().slice(0, 8)}`,
			runtimeGeneration: nextGen,
		};

		const args = ["--mode", "rpc"];
		const resumeFile = options?.resumeSessionFile ?? session.sessionFile;
		if (resumeFile) {
			args.push("--session", resumeFile);
		}
		// P0-02: load the self-contained PiHelm shared terminal extension for real Pi binaries.
		const isMockCjs = resolvedPi.toLowerCase().endsWith(".cjs");
		if (!isMockCjs) {
			const extPath = this.resolveTerminalExtensionPath();
			if (extPath) {
				args.push("-e", extPath);
			}
		}
		// P1-03: restrict read-only tasks to non-mutating built-in tools.
		if (!isWriteTask) {
			args.push("--tools", "read,grep,find,ls");
		}

		const invocation = this.locator.createInvocation(resolvedPi, args);
		const childEnv = buildChildEnv({
			...(invocation.envPatch ?? {}),
			PIHELM_SESSION_ID: sessionId,
			PIHELM_WORKSPACE_ID: workspace.workspaceId,
			PIHELM_AGENT_ID: identity.agentId,
			PIHELM_RUNTIME_GENERATION: String(nextGen),
		});

		const child = spawn(invocation.command, invocation.args, {
			cwd: workspace.rootPath,
			env: childEnv,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			windowsVerbatimArguments: invocation.windowsVerbatimArguments,
		});

		if (!child.stdin || !child.stdout) {
			killProcessTree(child, invocation.launchKind === "cmd-shim");
			throw new Error("Failed to open stdio pipes for Pi process");
		}

		const rpc = new PiRpcClient(child.stdin, child.stdout);

		let resolveExit!: () => void;
		const exitPromise = new Promise<void>((res) => {
			resolveExit = res;
		});

		const rt: ActiveRuntime = {
			identity,
			workspaceId: workspace.workspaceId,
			cwd: workspace.rootPath,
			child,
			rpc,
			status: "starting",
			isStreaming: false,
			sessionFile: resumeFile,
			pendingUi: new Map(),
			stopping: false,
			endedNotified: false,
			useTreeKill: invocation.launchKind === "cmd-shim",
			exitPromise,
			emittedTextLen: 0,
		};
		this.runtimes.set(sessionId, rt);
		this.pushState(rt);

		rpc.on("event", (raw: unknown) => {
			if (!this.isCurrentIdentity(rt.identity)) return;
			this.handleRpcEvent(rt, raw);
		});

		rpc.on("protocol-error", (line: string) => {
			if (!this.isCurrentIdentity(rt.identity)) return;
			this.emitEvent(rt, {
				eventType: "protocol_error",
				error: String(line).slice(0, 500),
			});
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			if (!this.isCurrentIdentity(rt.identity)) return;
			const msg = stripAnsiText(chunk.toString("utf8")).trim();
			if (msg) {
				rt.lastError = msg.slice(0, 500);
			}
		});

		child.once("error", (err) => {
			rpc.close(err);
			if (!this.isCurrentIdentity(rt.identity)) {
				resolveExit();
				return;
			}
			rt.status = "error";
			rt.isStreaming = false;
			rt.lastError = err.message;
			this.cancelAllPendingUi(rt);
			this.pushState(rt);
			this.emitEvent(rt, { eventType: "error", error: err.message });
			this.runtimes.delete(sessionId);
			this.notifyRuntimeEnded(rt, "error");
			resolveExit();
		});

		child.once("close", (code) => {
			rpc.close(new Error(`Pi process exited (code=${code ?? "null"})`));
			if (this.isCurrentIdentity(rt.identity)) {
				this.cancelAllPendingUi(rt);
				rt.isStreaming = false;
				rt.status = rt.stopping ? "stopped" : code === 0 ? "stopped" : "error";
				if (!rt.stopping && code !== 0 && !rt.lastError) {
					rt.lastError = `Pi process exited with code ${code ?? "null"}`;
				}
				this.pushState(rt);
				this.emitEvent(rt, { eventType: "exit", error: rt.lastError });
				this.runtimes.delete(sessionId);
				this.notifyRuntimeEnded(rt, rt.stopping ? "stopped" : code === 0 ? "exited" : "crashed");
			}
			resolveExit();
		});

		// Handshake: fetch initial state to confirm RPC readiness and capture native sessionFile.
		try {
			const stateResp = await rpc.request({ type: "get_state" }, 45_000);
			if (!this.isCurrentIdentity(rt.identity)) {
				throw new Error("Runtime generation replaced during startup");
			}
			if (stateResp.success && stateResp.data && typeof stateResp.data === "object") {
				await this.syncSessionMetadataFromState(rt, stateResp.data as Record<string, unknown>);
			}
			rt.status = "idle";
			await this.sessionStore.updateTaskStatus(sessionId, "idle");
			this.pushState(rt);
			return this.snapshotOf(rt);
		} catch (error) {
			await this.stopSessionInternal(sessionId);
			throw error;
		}
	}

	/** M5.2 (P1-29): Unified metadata persistence & renderer notification for both handshake and agent_end. */
	private async syncSessionMetadataFromState(rt: ActiveRuntime, data: Record<string, unknown>): Promise<boolean> {
		let metaChanged = false;
		if (typeof data.sessionFile === "string" && data.sessionFile && rt.sessionFile !== data.sessionFile) {
			rt.sessionFile = data.sessionFile;
			await this.sessionStore.updateSessionFile(rt.identity.sessionId, data.sessionFile);
			metaChanged = true;
		}
		if (data.model && typeof data.model === "object") {
			const m = data.model as Record<string, unknown>;
			if (typeof m.id === "string") {
				const modelStr = typeof m.provider === "string" ? `${m.provider}/${m.id}` : m.id;
				if (rt.model !== modelStr) {
					rt.model = modelStr;
					await this.sessionStore.updateSessionModel(rt.identity.sessionId, modelStr);
					metaChanged = true;
				}
			}
		}
		if (metaChanged) {
			this.callbacks.onSessionMetadataChanged?.();
		}
		return metaChanged;
	}

	async restartSession(sessionId: string): Promise<RuntimeStateSnapshot> {
		const session = this.sessionStore.getSession(sessionId);
		if (!session) {
			throw new Error(`Session not found: ${sessionId}`);
		}
		const prevRt = this.runtimes.get(sessionId);
		const resumeSessionFile = prevRt?.sessionFile ?? session.sessionFile;
		if (prevRt) {
			await this.stopSessionInternal(sessionId);
		}
		return this.startSession(sessionId, { resumeSessionFile });
	}

	async sendPrompt(
		identity: RuntimeInstanceIdentity,
		message: string,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ ok: boolean; error?: string }> {
		const rt = this.requireCurrent(identity);
		if (!rt) {
			return { ok: false, error: "STALE_RUNTIME_GENERATION" };
		}
		const resp = await rt.rpc.request(
			{
				type: "prompt",
				message,
				...(streamingBehavior ? { streamingBehavior } : {}),
			},
			15_000,
		);
		if (!resp.success) {
			return { ok: false, error: resp.error || "Prompt rejected" };
		}
		return { ok: true };
	}

	async abortSession(identity: RuntimeInstanceIdentity): Promise<{ ok: boolean; error?: string }> {
		const rt = this.requireCurrent(identity);
		if (!rt) {
			return { ok: false, error: "STALE_RUNTIME_GENERATION" };
		}
		this.cancelAllPendingUi(rt);
		this.callbacks.onRuntimeAborted?.({ ...rt.identity });
		const resp = await rt.rpc.request({ type: "abort" }, 10_000);
		if (!resp.success) {
			return { ok: false, error: resp.error || "Abort failed" };
		}
		return { ok: true };
	}

	async stopSession(identity: RuntimeInstanceIdentity): Promise<{ ok: boolean; error?: string }> {
		if (!this.isCurrentIdentity(identity)) {
			return { ok: false, error: "STALE_RUNTIME_GENERATION" };
		}
		await this.stopSessionInternal(identity.sessionId);
		return { ok: true };
	}

	respondUiRequest(
		identity: RuntimeInstanceIdentity,
		requestId: string,
		response: { confirmed?: boolean; value?: string; cancelled?: boolean },
	): { ok: boolean; error?: string } {
		const rt = this.requireCurrent(identity);
		if (!rt) {
			return { ok: false, error: "STALE_RUNTIME_GENERATION" };
		}
		const pending = rt.pendingUi.get(requestId);
		if (!pending) {
			return { ok: false, error: "UI_REQUEST_NOT_FOUND" };
		}
		rt.pendingUi.delete(requestId);
		rt.rpc.sendRaw({
			type: "extension_ui_response",
			id: requestId,
			...(response.cancelled ? { cancelled: true } : {}),
			...(response.confirmed !== undefined ? { confirmed: response.confirmed } : {}),
			...(response.value !== undefined ? { value: response.value } : {}),
		});
		if (rt.pendingUi.size === 0 && rt.status === "waiting_input") {
			rt.status = rt.isStreaming ? "running" : "idle";
			void this.sessionStore.updateTaskStatus(rt.identity.sessionId, rt.status);
		}
		this.pushState(rt);
		this.emitEvent(rt, { eventType: "ui_resolved", requestId });
		return { ok: true };
	}

	async disposeAll(): Promise<void> {
		const ids = Array.from(this.runtimes.keys());
		await Promise.all(ids.map((id) => this.stopSessionInternal(id)));
	}

	/**
	 * Test helper: deliver a simulated event for a specific identity to confirm
	 * stale-generation events are strictly ignored.
	 */
	ingestEventForTest(identity: RuntimeInstanceIdentity, raw: unknown): boolean {
		if (!this.isCurrentIdentity(identity)) return false;
		const rt = this.runtimes.get(identity.sessionId);
		if (!rt) return false;
		this.handleRpcEvent(rt, raw);
		return true;
	}

	private requireCurrent(identity: RuntimeInstanceIdentity): ActiveRuntime | undefined {
		if (!this.isCurrentIdentity(identity)) return undefined;
		return this.runtimes.get(identity.sessionId);
	}

	private async stopSessionInternal(sessionId: string): Promise<void> {
		const rt = this.runtimes.get(sessionId);
		if (!rt) return;
		rt.stopping = true;
		this.cancelAllPendingUi(rt);
		rt.rpc.close(new Error("Runtime stopped"));
		killProcessTree(rt.child, rt.useTreeKill);
		let timeoutHandle: NodeJS.Timeout | undefined;
		await Promise.race([
			rt.exitPromise,
			new Promise<void>((res) => {
				timeoutHandle = setTimeout(res, 2_000);
			}),
		]);
		if (timeoutHandle) clearTimeout(timeoutHandle);
		if (rt.child.exitCode === null && rt.child.signalCode === null) {
			try {
				rt.child.kill("SIGKILL");
			} catch {
				// Already dead
			}
		}
		rt.child.stdin?.destroy();
		rt.child.stdout?.destroy();
		rt.child.stderr?.destroy();
		if (this.isCurrentIdentity(rt.identity)) {
			this.runtimes.delete(sessionId);
		}
		this.notifyRuntimeEnded(rt, "stopped");
		await this.sessionStore.updateTaskStatus(sessionId, "stopped");
	}

	private cancelAllPendingUi(rt: ActiveRuntime): void {
		for (const requestId of rt.pendingUi.keys()) {
			rt.rpc.sendRaw({
				type: "extension_ui_response",
				id: requestId,
				cancelled: true,
			});
			this.emitEvent(rt, { eventType: "ui_resolved", requestId });
		}
		rt.pendingUi.clear();
	}

	private handleRpcEvent(rt: ActiveRuntime, raw: unknown): void {
		if (!raw || typeof raw !== "object") return;
		const evt = raw as Record<string, unknown>;
		const type = String(evt.type ?? "");

		if (type === "extension_ui_request") {
			this.handleUiRequest(rt, evt);
			return;
		}

		if (type === "agent_start") {
			rt.isStreaming = true;
			rt.status = rt.pendingUi.size > 0 ? "waiting_input" : "running";
			void this.sessionStore.updateTaskStatus(rt.identity.sessionId, rt.status);
			this.pushState(rt);
			this.emitEvent(rt, { eventType: "agent_start" });
			return;
		}

		if (type === "message_start") {
			const msg = (evt.message ?? {}) as Record<string, unknown>;
			const role = msg.role === "user" || msg.role === "assistant" || msg.role === "system" ? msg.role : "assistant";
			const msgId = typeof msg.id === "string" ? msg.id : `msg-${randomUUID().slice(0, 8)}`;
			if (role === "assistant") {
				rt.currentAssistantMsgId = msgId;
				rt.emittedTextLen = 0;
			}
			this.emitEvent(rt, {
				eventType: "message_start",
				messageId: msgId,
				role,
				text: extractText(msg.content),
			});
			return;
		}

		if (type === "error") {
			const errMsg = stripAnsiText(String(evt.error ?? evt.message ?? "Unknown Pi runtime error")).slice(0, 500);
			rt.lastError = errMsg;
			this.emitEvent(rt, { eventType: "error", error: errMsg });
			return;
		}

		if (type === "message_update") {
			const msg = (evt.message ?? {}) as Record<string, unknown>;
			const assistantEvt = (evt.assistantMessageEvent ?? {}) as Record<string, unknown>;
			const evtKind = typeof assistantEvt.type === "string" ? assistantEvt.type : undefined;
			// Ignore thinking/toolcall deltas so only visible assistant text streams into the timeline.
			if (evtKind !== undefined && evtKind !== "text_delta") {
				return;
			}
			const msgId =
				typeof msg.id === "string"
					? msg.id
					: rt.currentAssistantMsgId ?? `msg-${randomUUID().slice(0, 8)}`;
			rt.currentAssistantMsgId = msgId;

			let delta = "";
			if (typeof assistantEvt.delta === "string") {
				delta = assistantEvt.delta;
			} else {
				const full = extractText(msg.content);
				if (full.length > rt.emittedTextLen) {
					delta = full.slice(rt.emittedTextLen);
					rt.emittedTextLen = full.length;
				}
			}
			if (delta) {
				this.emitEvent(rt, {
					eventType: "message_delta",
					messageId: msgId,
					role: "assistant",
					delta: stripAnsiText(delta),
				});
			}
			return;
		}

		if (type === "message_end") {
			const msg = (evt.message ?? {}) as Record<string, unknown>;
			const role = msg.role === "user" || msg.role === "assistant" || msg.role === "system" ? msg.role : "assistant";
			const msgId =
				typeof msg.id === "string"
					? msg.id
					: role === "assistant"
						? rt.currentAssistantMsgId ?? `msg-${randomUUID().slice(0, 8)}`
						: `msg-${randomUUID().slice(0, 8)}`;
			const text = stripAnsiText(extractText(msg.content));
			if (role === "assistant") {
				rt.currentAssistantMsgId = undefined;
				rt.emittedTextLen = 0;
				const errMsg = typeof msg.errorMessage === "string" ? stripAnsiText(msg.errorMessage).trim() : "";
				if (msg.stopReason === "error" || errMsg) {
					const surfaced = (errMsg || "Assistant turn ended with error").slice(0, 500);
					rt.lastError = surfaced;
					this.emitEvent(rt, { eventType: "error", error: surfaced });
				}
			}
			this.emitEvent(rt, {
				eventType: "message_end",
				messageId: msgId,
				role,
				text,
			});
			return;
		}

		if (type === "agent_end" || type === "agent_settled") {
			rt.isStreaming = false;
			rt.status = rt.pendingUi.size > 0 ? "waiting_input" : "idle";
			void this.sessionStore.updateTaskStatus(rt.identity.sessionId, rt.status);
			this.pushState(rt);
			this.emitEvent(rt, { eventType: type });
			if (type === "agent_end" && !rt.sessionFile) {
				void rt.rpc
					.request({ type: "get_state" }, 5_000)
					.then(async (resp) => {
						if (!this.isCurrentIdentity(rt.identity)) return;
						if (resp.success && resp.data && typeof resp.data === "object") {
							const changed = await this.syncSessionMetadataFromState(rt, resp.data as Record<string, unknown>);
							if (changed) {
								this.pushState(rt);
							}
						}
					})
					.catch(() => {});
			}
		}
	}

	private handleUiRequest(rt: ActiveRuntime, evt: Record<string, unknown>): void {
		const requestId = String(evt.id ?? randomUUID());
		const method = String(evt.method ?? "");

		// Intercept bounded shared-terminal protocol envelopes on the same stdio link.
		if (method === "input") {
			const termReq = parseTerminalEnvelope(evt.placeholder);
			if (termReq) {
				void this.handleTerminalEnvelope(rt, requestId, termReq);
				return;
			}
		}

		if (method === "notify") {
			this.callbacks.onUiRequest?.({
				requestId,
				sessionId: rt.identity.sessionId,
				agentId: rt.identity.agentId,
				runtimeGeneration: rt.identity.runtimeGeneration,
				method: "notify",
				title: "",
				message: stripAnsiText(String(evt.message ?? "")),
				raisedAt: new Date().toISOString(),
			});
			return;
		}

		if (method !== "confirm" && method !== "select" && method !== "input" && method !== "editor") {
			// Unsupported dialog method: cancel cleanly so Pi never deadlocks.
			rt.rpc.sendRaw({ type: "extension_ui_response", id: requestId, cancelled: true });
			return;
		}

		rt.pendingUi.set(requestId, { requestId, method });
		rt.status = "waiting_input";
		void this.sessionStore.updateTaskStatus(rt.identity.sessionId, "waiting_input");
		this.pushState(rt);

		this.callbacks.onUiRequest?.({
			requestId,
			sessionId: rt.identity.sessionId,
			agentId: rt.identity.agentId,
			runtimeGeneration: rt.identity.runtimeGeneration,
			method,
			title: stripAnsiText(String(evt.title ?? "")),
			message: typeof evt.message === "string" ? stripAnsiText(evt.message) : undefined,
			placeholder: typeof evt.placeholder === "string" ? stripAnsiText(evt.placeholder) : undefined,
			options: Array.isArray(evt.options) ? evt.options.map((o) => stripAnsiText(String(o))) : undefined,
			raisedAt: new Date().toISOString(),
		});
	}

	private async handleTerminalEnvelope(
		rt: ActiveRuntime,
		requestId: string,
		req: TerminalProtocolRequest,
	): Promise<void> {
		let response: TerminalProtocolResponse;
		if (!this.callbacks.onTerminalRequest) {
			response = {
				ok: false,
				status: "denied",
				terminalId: req.terminalId,
				connectionEpoch: req.connectionEpoch,
				message: "No shared terminal session attached (M3 pending)",
			};
		} else {
			try {
				response = await this.callbacks.onTerminalRequest(rt.identity, req);
			} catch (error) {
				response = {
					ok: false,
					status: "unknown",
					terminalId: req.terminalId,
					connectionEpoch: req.connectionEpoch,
					message: error instanceof Error ? error.message : String(error),
				};
			}
		}
		if (!this.isCurrentIdentity(rt.identity)) return;
		rt.rpc.sendRaw({
			type: "extension_ui_response",
			id: requestId,
			value: JSON.stringify(response),
		});
	}

	private snapshotOf(rt: ActiveRuntime): RuntimeStateSnapshot {
		return {
			sessionId: rt.identity.sessionId,
			agentId: rt.identity.agentId,
			runtimeGeneration: rt.identity.runtimeGeneration,
			workspaceId: rt.workspaceId,
			cwd: rt.cwd,
			status: rt.status,
			isStreaming: rt.isStreaming,
			pendingUiCount: rt.pendingUi.size,
			sessionFile: rt.sessionFile,
			model: rt.model,
			lastError: rt.lastError,
			pid: rt.child.pid,
			updatedAt: new Date().toISOString(),
		};
	}

	private pushState(rt: ActiveRuntime): void {
		this.callbacks.onState?.(this.snapshotOf(rt));
	}

	private emitEvent(rt: ActiveRuntime, partial: Omit<RuntimeEventEnvelope, "identity" | "timestamp">): void {
		this.callbacks.onEvent?.({
			identity: { ...rt.identity },
			timestamp: new Date().toISOString(),
			...partial,
		});
	}
}
