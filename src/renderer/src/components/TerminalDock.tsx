import { useEffect, useRef, useState } from "react";
import {
	ChevronDown,
	ChevronUp,
	FolderOpen,
	Hand,
	Pin,
	Plus,
	RefreshCw,
	ShieldCheck,
	Square,
	Terminal,
	X,
	Zap,
	AlertTriangle,
} from "lucide-react";
import type { RuntimeStateSnapshot, SessionRecord, TaskRecord } from "@shared/identity";
import type { TerminalKind, TerminalSessionSnapshot } from "@shared/terminalProtocol";
import { stripAnsiText } from "@shared/ansiText";

interface TerminalDockProps {
	terminals: TerminalSessionSnapshot[];
	activeTerminalId: string | null;
	pinnedTerminalId: string | null;
	activeTask: TaskRecord | null;
	activeSession: SessionRecord | null;
	activeRuntime: RuntimeStateSnapshot | null;
	tasks: TaskRecord[];
	onSelectTerminal: (terminalId: string) => void;
	onTogglePin: (terminalId: string) => void;
	onError: (msg: string) => void;
}

const TAIL_TEXT_LIMIT = 16_000;

export function TerminalDock({
	terminals,
	activeTerminalId,
	pinnedTerminalId,
	activeTask,
	activeSession,
	activeRuntime,
	tasks,
	onSelectTerminal,
	onTogglePin,
	onError,
}: TerminalDockProps) {
	const [expanded, setExpanded] = useState(false);
	const [showNewForm, setShowNewForm] = useState(false);
	const [newKind, setNewKind] = useState<TerminalKind>("mock-device");
	const [newAlias, setNewAlias] = useState("sonic-sim");
	const [newHost, setNewHost] = useState("192.0.2.10");
	const [newPort, setNewPort] = useState("");
	const [newCanonicalHost, setNewCanonicalHost] = useState("");
	const [newAccount, setNewAccount] = useState("admin");
	const [draftEditByKey, setDraftEditByKey] = useState<Record<string, string>>({});
	const [quickCmdByKey, setQuickCmdByKey] = useState<Record<string, string>>({});
	const [stageCmdByKey, setStageCmdByKey] = useState<Record<string, string>>({});
	const [showStageBoxByKey, setShowStageBoxByKey] = useState<Record<string, boolean>>({});
	const [bufferText, setBufferText] = useState("");

	const xtermHostRef = useRef<HTMLDivElement | null>(null);
	const xtermRef = useRef<{
		write: (data: string) => void;
		clear: () => void;
		reset: () => void;
		dispose: () => void;
		cols: number;
		rows: number;
	} | null>(null);
	const fitRef = useRef<{ fit: () => void } | null>(null);
	// P0-01: single canonical target shared by display, replay, resize, takeover, and keyboard input.
	const activeTerminal = pinnedTerminalId
		? terminals.find((t) => t.terminalId === pinnedTerminalId) ?? null
		: terminals.find((t) => t.terminalId === activeTerminalId) ?? terminals[0] ?? null;
	const displayedTargetRef = useRef<{ terminalId: string; connectionEpoch: number } | null>(null);
	const switchingRef = useRef(false);
	const ownerTask = activeTerminal ? tasks.find((t) => t.taskId === activeTerminal.taskId) ?? null : null;

	const prevKeyRef = useRef<string | null>(null);
	const currentKey = activeTerminal ? `${activeTerminal.terminalId}:${activeTerminal.connectionEpoch}` : "";
	if ((currentKey || null) !== prevKeyRef.current) {
		prevKeyRef.current = currentKey || null;
		displayedTargetRef.current = activeTerminal
			? { terminalId: activeTerminal.terminalId, connectionEpoch: activeTerminal.connectionEpoch }
			: null;
		// Gate keyboard writes until replay finishes for the new target identity.
		switchingRef.current = Boolean(activeTerminal && expanded && xtermRef.current);
	}

	const quickCmd = currentKey ? quickCmdByKey[currentKey] ?? "" : "";
	const stageCmd = currentKey ? stageCmdByKey[currentKey] ?? "" : "";
	const showStageBox = currentKey ? Boolean(showStageBoxByKey[currentKey]) : false;
	const activeDraftKey = activeTerminal?.activeDraft ? `${currentKey}:${activeTerminal.activeDraft.draftId}` : "";
	const draftEditText = activeDraftKey
		? draftEditByKey[activeDraftKey] ?? activeTerminal?.activeDraft?.command ?? ""
		: "";

	// P0-06: prune per-terminal / per-epoch input state when a terminal closes or reconnects.
	useEffect(() => {
		const validKeys = new Set(terminals.map((t) => `${t.terminalId}:${t.connectionEpoch}`));
		const validDraftKeys = new Set(
			terminals
				.filter((t) => t.activeDraft)
				.map((t) => `${t.terminalId}:${t.connectionEpoch}:${t.activeDraft!.draftId}`),
		);
		const pruneRecord = <T,>(prev: Record<string, T>, allowed: Set<string>): Record<string, T> => {
			let changed = false;
			for (const k of Object.keys(prev)) {
				if (!allowed.has(k)) {
					changed = true;
					break;
				}
			}
			if (!changed) return prev;
			const next: Record<string, T> = {};
			for (const [k, v] of Object.entries(prev)) {
				if (allowed.has(k)) next[k] = v;
			}
			return next;
		};
		setQuickCmdByKey((prev) => pruneRecord(prev, validKeys));
		setStageCmdByKey((prev) => pruneRecord(prev, validKeys));
		setShowStageBoxByKey((prev) => pruneRecord(prev, validKeys));
		setDraftEditByKey((prev) => pruneRecord(prev, validDraftKeys));
	}, [terminals]);

	const writeToDisplayedTarget = (data: string) => {
		if (switchingRef.current) return;
		const target = displayedTargetRef.current;
		if (!target) return;
		void window.pihelm.terminalWrite(target.terminalId, data, target.connectionEpoch);
	};

	// Keep editable draft input initialized when a new draft arrives for this terminal+epoch.
	useEffect(() => {
		if (!activeDraftKey || !activeTerminal?.activeDraft) return;
		const incomingCmd = activeTerminal.activeDraft.command;
		setDraftEditByKey((prev) => (activeDraftKey in prev ? prev : { ...prev, [activeDraftKey]: incomingCmd }));
	}, [activeDraftKey, activeTerminal?.activeDraft?.command]);

	// Lazily initialize xterm.js ONLY when the dock is expanded and mounted.
	useEffect(() => {
		if (!expanded || !activeTerminal || !xtermHostRef.current) return;
		if (xtermRef.current) return;
		let cancelled = false;
		const initTarget = { terminalId: activeTerminal.terminalId, connectionEpoch: activeTerminal.connectionEpoch };
		switchingRef.current = true;

		const init = async () => {
			const [{ Terminal: XTerm }, { FitAddon }, { SearchAddon }, { WebLinksAddon }] = await Promise.all([
				import("@xterm/xterm"),
				import("@xterm/addon-fit"),
				import("@xterm/addon-search"),
				import("@xterm/addon-web-links"),
				import("@xterm/xterm/css/xterm.css"),
			]);
			if (cancelled || !xtermHostRef.current) return;
			const term = new XTerm({
				fontSize: 12,
				fontFamily: "Consolas, 'Cascadia Mono', monospace",
				cursorBlink: true,
				scrollback: 5000,
				theme: {
					background: "#0b0d12",
					foreground: "#e6e9ef",
					cursor: "#60a5fa",
				},
			});
			const fitAddon = new FitAddon();
			term.loadAddon(fitAddon);
			term.loadAddon(new SearchAddon());
			term.loadAddon(new WebLinksAddon());
			term.open(xtermHostRef.current);
			fitAddon.fit();

			term.onData((data) => {
				writeToDisplayedTarget(data);
			});

			xtermRef.current = term;
			fitRef.current = fitAddon;

			// Replay current displayed terminal buffer.
			const replayRes = await window.pihelm.terminalGetReplay(initTarget.terminalId);
			if (!cancelled && replayRes.ok && replayRes.data) {
				if (displayedTargetRef.current?.terminalId === initTarget.terminalId) {
					term.write(replayRes.data);
					setBufferText(stripAnsiText(replayRes.data).slice(-TAIL_TEXT_LIMIT));
				}
			}
			if (!cancelled && displayedTargetRef.current?.terminalId === initTarget.terminalId) {
				switchingRef.current = false;
			}
			void window.pihelm.terminalResize(initTarget.terminalId, term.cols, term.rows);
		};
		void init();

		return () => {
			cancelled = true;
		};
	}, [expanded, activeTerminal?.terminalId]);

	// Dispose xterm when dock collapses so it consumes zero DOM/GPU resources.
	useEffect(() => {
		if (!expanded && xtermRef.current) {
			xtermRef.current.dispose();
			xtermRef.current = null;
			fitRef.current = null;
			switchingRef.current = false;
		}
	}, [expanded]);

	// Subscribe to live batched terminal output for the displayed terminal + epoch only.
	useEffect(() => {
		const offOut = window.pihelm.onTerminalOutput((evt) => {
			const target = displayedTargetRef.current;
			if (!target) return;
			if (evt.terminalId !== target.terminalId || evt.connectionEpoch !== target.connectionEpoch) return;
			xtermRef.current?.write(evt.data);
			const clean = stripAnsiText(evt.data);
			setBufferText((prev) => (prev + clean).slice(-TAIL_TEXT_LIMIT));
		});
		return () => offOut();
	}, []);

	// Replay buffer when switching tabs or reconnecting (connectionEpoch change).
	useEffect(() => {
		if (!expanded || !activeTerminal || !xtermRef.current) return;
		let cancelled = false;
		const target = { terminalId: activeTerminal.terminalId, connectionEpoch: activeTerminal.connectionEpoch };
		switchingRef.current = true;
		xtermRef.current.reset();
		setBufferText("");
		void window.pihelm.terminalGetReplay(target.terminalId).then((res) => {
			if (cancelled || !xtermRef.current) return;
			if (
				displayedTargetRef.current?.terminalId !== target.terminalId ||
				displayedTargetRef.current?.connectionEpoch !== target.connectionEpoch
			) {
				return;
			}
			if (res.ok && res.data) {
				xtermRef.current.write(res.data);
				setBufferText(stripAnsiText(res.data).slice(-TAIL_TEXT_LIMIT));
			}
			switchingRef.current = false;
		});
		return () => {
			cancelled = true;
		};
	}, [activeTerminal?.terminalId, activeTerminal?.connectionEpoch, expanded]);

	// ResizeObserver to keep xterm fitted.
	useEffect(() => {
		if (!expanded || !xtermHostRef.current) return;
		const observer = new ResizeObserver(() => {
			if (fitRef.current && xtermRef.current && activeTerminal) {
				try {
					fitRef.current.fit();
					void window.pihelm.terminalResize(activeTerminal.terminalId, xtermRef.current.cols, xtermRef.current.rows);
				} catch {
					// Ignore transient layout race
				}
			}
		});
		observer.observe(xtermHostRef.current);
		return () => observer.disconnect();
	}, [expanded, activeTerminal?.terminalId]);

	const handleCreate = async () => {
		if (!activeTask || !activeSession) {
			onError("Create or select a task before opening a terminal");
			return;
		}
		const parsedPort = newPort.trim() ? Number.parseInt(newPort.trim(), 10) : undefined;
		const res = await window.pihelm.terminalCreate({
			taskId: activeTask.taskId,
			sessionId: activeSession.id,
			kind: newKind,
			hostAlias: newAlias.trim() || newHost.trim() || newKind,
			host: newHost.trim() || undefined,
			port: parsedPort && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : undefined,
			canonicalHost: newCanonicalHost.trim() || undefined,
			account: newAccount.trim() || undefined,
			cwd: activeSession.cwd,
		});
		if (!res.ok || !res.data) {
			onError(res.error || "Failed to open terminal");
			return;
		}
		onSelectTerminal(res.data.terminalId);
		setShowNewForm(false);
		setExpanded(true);
	};

	const handleGrant = async (scope: "observe" | "execute") => {
		if (!activeTerminal) return;
		if (!activeRuntime) {
			onError("Start Pi in the active task before granting agent terminal control");
			return;
		}
		const res = await window.pihelm.terminalGrantAgent({
			terminalId: activeTerminal.terminalId,
			sessionId: activeRuntime.sessionId,
			agentId: activeRuntime.agentId,
			runtimeGeneration: activeRuntime.runtimeGeneration,
			scope,
		});
		if (!res.ok) onError(res.error || "Grant denied");
	};

	const isPinned = Boolean(activeTerminal && pinnedTerminalId === activeTerminal.terminalId);

	return (
		<section className="flex flex-col border-t border-[#283042] bg-[#151922] text-xs" data-testid="terminal-dock">
			<div className="flex items-center justify-between gap-2 px-3 py-1.5">
				<div className="flex min-w-0 items-center gap-2">
					<button
						type="button"
						data-testid="terminal-dock-toggle"
						onClick={() => setExpanded((v) => !v)}
						className="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-[#c3cad6] hover:bg-[#1c2230]"
					>
						<Terminal size={13} />
						<span className="font-medium">SSH</span>
						{expanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
					</button>

					<div className="flex min-w-0 items-center gap-1 overflow-x-auto">
						{terminals.map((t) => {
							const selected = activeTerminal?.terminalId === t.terminalId;
							const pinned = pinnedTerminalId === t.terminalId;
							return (
								<button
									key={t.terminalId}
									type="button"
									data-testid={`terminal-tab-${t.hostAlias}`}
									onClick={() => {
										onSelectTerminal(t.terminalId);
										setExpanded(true);
									}}
									className={`flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] transition ${
										selected ? "bg-[#1c2230] text-[#e6e9ef] ring-1 ring-sky-500/40" : "text-[#8b95a7] hover:bg-[#1c2230]/60"
									}`}
								>
									{pinned && <Pin size={10} className="text-amber-400" />}
									<span>{t.hostAlias}</span>
									<span className={`h-1.5 w-1.5 rounded-full ${t.connected ? "bg-emerald-400" : "bg-slate-500"}`} />
								</button>
							);
						})}
					</div>

					<button
						type="button"
						data-testid="terminal-new-btn"
						onClick={() => {
							setShowNewForm((v) => !v);
							setExpanded(true);
						}}
						className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-sky-400 hover:bg-[#1c2230]"
					>
						<Plus size={12} />
						New
					</button>
				</div>

				{activeTerminal && (
					<div className="flex shrink-0 items-center gap-2 text-[10px] text-[#8b95a7]" data-testid="terminal-status-strip">
						{isPinned && (
							<span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300" data-testid="terminal-pinned-banner">
								PINNED · {ownerTask?.title ?? activeTerminal.taskId}
							</span>
						)}
						<span>{activeTerminal.account}@{activeTerminal.hostAlias}</span>
						<span>e{activeTerminal.connectionEpoch}</span>
						<span
							data-testid="terminal-controller-badge"
							className={`rounded px-1.5 py-0.5 font-medium ${
								activeTerminal.controller === "agent"
									? "bg-sky-500/20 text-sky-300"
									: "bg-[#1c2230] text-slate-300"
							}`}
						>
							{activeTerminal.controller === "agent"
								? `agent (${activeTerminal.grantScope})`
								: "human"}
						</span>
						<span className={activeTerminal.logHealthy ? "text-emerald-400" : "text-rose-400"}>
							{activeTerminal.logHealthy ? "log:OK" : `log:GAP(${activeTerminal.logGapCount})`}
						</span>
					</div>
				)}
			</div>

			{expanded && (
				<div className="border-t border-[#283042] bg-[#0b0d12]">
					{showNewForm && (
						<div className="flex flex-wrap items-center gap-1.5 border-b border-[#283042] bg-[#151922] px-3 py-2 text-[11px]">
							<select
								data-testid="terminal-kind-select"
								value={newKind}
								onChange={(e) => setNewKind(e.target.value as TerminalKind)}
								className="rounded border border-[#283042] bg-[#0f1115] px-2 py-1 text-[#e6e9ef]"
							>
								<option value="ssh">SSH (OpenSSH)</option>
								<option value="mock-device">Mock Device (Lab)</option>
								<option value="local">Local Shell</option>
							</select>
							<input
								data-testid="terminal-alias-input"
								value={newAlias}
								onChange={(e) => setNewAlias(e.target.value)}
								placeholder="Alias"
								className="w-28 rounded border border-[#283042] bg-[#0f1115] px-2 py-1 text-[#e6e9ef]"
							/>
							{newKind !== "local" && (
								<>
									<input
										data-testid="terminal-host-input"
										value={newHost}
										onChange={(e) => setNewHost(e.target.value)}
										placeholder="Host / IP"
										className="w-32 rounded border border-[#283042] bg-[#0f1115] px-2 py-1 text-[#e6e9ef]"
									/>
									<input
										value={newPort}
										onChange={(e) => setNewPort(e.target.value)}
										placeholder="Port (ssh cfg)"
										className="w-24 rounded border border-[#283042] bg-[#0f1115] px-2 py-1 text-[#e6e9ef]"
									/>
									<input
										data-testid="terminal-account-input"
										value={newAccount}
										onChange={(e) => setNewAccount(e.target.value)}
										placeholder="Account"
										className="w-24 rounded border border-[#283042] bg-[#0f1115] px-2 py-1 text-[#e6e9ef]"
									/>
									<input
										value={newCanonicalHost}
										onChange={(e) => setNewCanonicalHost(e.target.value)}
										placeholder="Canonical host (optional)"
										className="w-36 rounded border border-[#283042] bg-[#0f1115] px-2 py-1 text-[#e6e9ef]"
									/>
								</>
							)}
							<button
								type="button"
								data-testid="terminal-create-submit"
								onClick={handleCreate}
								className="rounded bg-sky-600 px-3 py-1 font-medium text-white hover:bg-sky-500"
							>
								Connect
							</button>
							<button
								type="button"
								onClick={() => setShowNewForm(false)}
								className="rounded px-2 py-1 text-[#8b95a7] hover:bg-[#1c2230]"
							>
								Cancel
							</button>
						</div>
					)}

					{activeTerminal ? (
						<>
							<div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#283042] bg-[#151922] px-3 py-1 text-[10px]">
								<div className="flex items-center gap-1.5 text-[#8b95a7]">
									<span>Target: <strong className="text-[#e6e9ef]">{activeTerminal.canonicalHostKey}</strong></span>
									<span>·</span>
									<span>Task: <strong className="text-[#e6e9ef]">{ownerTask?.title ?? activeTerminal.taskId}</strong></span>
								</div>
								<div className="flex items-center gap-1">
									<button
										type="button"
										data-testid="terminal-pin-btn"
										onClick={() => onTogglePin(activeTerminal.terminalId)}
										className={`flex items-center gap-1 rounded border px-1.5 py-0.5 ${
											isPinned
												? "border-amber-500/50 bg-amber-500/15 text-amber-300"
												: "border-[#283042] text-[#8b95a7] hover:bg-[#1c2230]"
										}`}
									>
										<Pin size={10} />
										{isPinned ? "Unpin" : "Pin"}
									</button>
									<button
										type="button"
										data-testid="terminal-grant-exec-btn"
										onClick={() => handleGrant("execute")}
										className="flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/10 px-1.5 py-0.5 text-sky-300 hover:bg-sky-500/20"
									>
										<ShieldCheck size={10} />
										Grant Agent
									</button>
									{activeTerminal.controller === "agent" && (
										<button
											type="button"
											data-testid="terminal-stage-toggle-btn"
											onClick={() => {
												if (!currentKey) return;
												setShowStageBoxByKey((prev) => ({ ...prev, [currentKey]: !prev[currentKey] }));
											}}
											className="rounded border border-[#283042] px-1.5 py-0.5 text-[#c3cad6] hover:bg-[#1c2230]"
										>
											Stage Draft
										</button>
									)}
									<button
										type="button"
										data-testid="terminal-takeover-btn"
										onClick={() => window.pihelm.terminalTakeover(activeTerminal.terminalId)}
										className="flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-amber-300 hover:bg-amber-500/20"
									>
										<Hand size={10} />
										Takeover
									</button>
									<button
										type="button"
										data-testid="terminal-interrupt-btn"
										onClick={() => window.pihelm.terminalInterrupt(activeTerminal.terminalId)}
										className="flex items-center gap-1 rounded border border-[#283042] px-1.5 py-0.5 text-[#c3cad6] hover:bg-[#1c2230]"
										title="Send Ctrl+C (does not release control)"
									>
										<Zap size={10} />
										Ctrl+C
									</button>
									<button
										type="button"
										data-testid="terminal-reconnect-btn"
										onClick={() => window.pihelm.terminalReconnect(activeTerminal.terminalId)}
										className="flex items-center gap-1 rounded border border-[#283042] px-1.5 py-0.5 text-[#c3cad6] hover:bg-[#1c2230]"
									>
										<RefreshCw size={10} />
										Reconnect
									</button>
									<button
										type="button"
										data-testid="terminal-logs-btn"
										onClick={() => window.pihelm.terminalOpenLogDir(activeTerminal.terminalId)}
										className="flex items-center gap-1 rounded border border-[#283042] px-1.5 py-0.5 text-[#c3cad6] hover:bg-[#1c2230]"
									>
										<FolderOpen size={10} />
										Logs
									</button>
									<button
										type="button"
										data-testid="terminal-close-btn"
										onClick={() => window.pihelm.terminalClose(activeTerminal.terminalId)}
										className="flex items-center gap-1 rounded border border-rose-500/40 px-1.5 py-0.5 text-rose-300 hover:bg-rose-500/15"
									>
										<X size={10} />
										Close
									</button>
								</div>
							</div>

							{activeTerminal.waitingHumanInput && (
								<div
									data-testid="terminal-password-banner"
									className="flex items-center gap-1.5 border-b border-amber-500/40 bg-amber-500/15 px-3 py-1 text-[11px] text-amber-200"
								>
									<AlertTriangle size={12} />
									Private / password input detected. Agent forwarding and content logging are paused — type directly below.
								</div>
							)}

							{showStageBox && activeTerminal.controller === "agent" && (
								<div className="flex items-center gap-1.5 border-b border-[#283042] bg-[#12151d] px-3 py-1.5 text-[11px]">
									<input
										data-testid="terminal-stage-cmd-input"
										value={stageCmd}
										onChange={(e) => {
											if (!currentKey) return;
											const val = e.target.value;
											setStageCmdByKey((prev) => ({ ...prev, [currentKey]: val }));
										}}
										placeholder="Command to stage for review..."
										className="flex-1 rounded border border-[#283042] bg-[#0b0d12] px-2 py-1 font-mono text-[#e6e9ef]"
									/>
									<button
										type="button"
										data-testid="terminal-stage-submit-btn"
										onClick={async () => {
											if (!stageCmd.trim() || !currentKey) return;
											const submittedKey = currentKey;
											const res = await window.pihelm.terminalStageDraft(activeTerminal.terminalId, stageCmd.trim());
											if (!res.ok) onError(res.error || "Stage failed");
											else {
												setStageCmdByKey((prev) => ({ ...prev, [submittedKey]: "" }));
												setShowStageBoxByKey((prev) => ({ ...prev, [submittedKey]: false }));
											}
										}}
										className="rounded bg-sky-600 px-2.5 py-1 font-medium text-white hover:bg-sky-500"
									>
										Stage
									</button>
								</div>
							)}

							{activeTerminal.activeDraft && (() => {
								const isDraftEmpty = draftEditText.trim().length === 0;
								const draftLines = draftEditText.split(/\r?\n/);
								const isMultiline = draftLines.length > 1;
								const draftRows = Math.min(Math.max(draftLines.length, 1), 6);
								const sha256Hex = async (text: string): Promise<string> => {
									const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
									return Array.from(new Uint8Array(buf))
										.map((b) => b.toString(16).padStart(2, "0"))
										.join("");
								};
								return (
									<div
										data-testid="terminal-draft-bar"
										className="flex flex-col gap-1 border-b border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-[11px]"
									>
										<div className="flex items-start gap-2">
											<span className="shrink-0 pt-1 font-medium text-sky-300">
												Draft ({activeTerminal.account}@{activeTerminal.hostAlias}):
											</span>
											<textarea
												data-testid="terminal-draft-edit-input"
												rows={draftRows}
												value={draftEditText}
												onChange={(e) => {
													const val = e.target.value;
													if (activeDraftKey) {
														setDraftEditByKey((prev) => ({ ...prev, [activeDraftKey]: val }));
													}
													if (val.trim().length > 0) {
														void window.pihelm
															.terminalEditDraft(
																activeTerminal.terminalId,
																activeTerminal.activeDraft!.draftId,
																val,
															)
															.then((res) => {
																if (!res.ok) onError(res.error || "Failed to update command draft");
															});
													}
												}}
												className="flex-1 resize-y rounded border border-[#283042] bg-[#0b0d12] px-2 py-1 font-mono leading-snug text-[#e6e9ef]"
											/>
											<div className="flex shrink-0 items-center gap-1.5 pt-0.5">
												<button
													type="button"
													data-testid="terminal-draft-approve-btn"
													disabled={isDraftEmpty}
													onClick={async () => {
														if (isDraftEmpty) {
															onError("Command draft is empty — edit it or click Deny");
															return;
														}
														const terminalId = activeTerminal.terminalId;
														const draftId = activeTerminal.activeDraft!.draftId;
														const expectedEpoch = activeTerminal.connectionEpoch;
														const confirmedCommand = draftEditText;
														// P0-10: wait for any pending edit to commit before approving.
														if (confirmedCommand !== activeTerminal.activeDraft!.command) {
															const editRes = await window.pihelm.terminalEditDraft(
																terminalId,
																draftId,
																confirmedCommand,
															);
															if (!editRes.ok) {
																onError(editRes.error || "Failed to sync edited command before approval");
																return;
															}
														}
														const digest = await sha256Hex(confirmedCommand);
														const res = await window.pihelm.terminalApproveDraft(
															terminalId,
															draftId,
															true,
															digest,
															expectedEpoch,
														);
														if (!res.ok) onError(res.error || "Approve/execute failed");
													}}
													className={`rounded px-2.5 py-1 font-medium text-white ${
														isDraftEmpty
															? "cursor-not-allowed bg-emerald-800/50 opacity-60"
															: "bg-emerald-600 hover:bg-emerald-500"
													}`}
												>
													Approve & Send
												</button>
												<button
													type="button"
													data-testid="terminal-draft-deny-btn"
													onClick={() =>
														window.pihelm.terminalDenyDraft(
															activeTerminal.terminalId,
															activeTerminal.activeDraft!.draftId,
														)
													}
													className="rounded border border-[#283042] px-2 py-1 text-[#c3cad6] hover:bg-[#1c2230]"
												>
													Deny
												</button>
											</div>
										</div>
										{(isMultiline || isDraftEmpty) && (
											<div className="flex items-center gap-2 text-[10px]">
												{isMultiline && (
													<span
														data-testid="terminal-draft-multiline-badge"
														className="rounded bg-amber-500/20 px-1.5 py-0.5 font-medium text-amber-300"
													>
														MULTILINE ({draftLines.length} lines)
													</span>
												)}
												{isDraftEmpty && (
													<span data-testid="terminal-draft-empty-hint" className="text-rose-300">
														Draft is empty — type a command or Deny.
													</span>
												)}
											</div>
										)}
									</div>
								);
							})()}

							<div className="relative h-48 w-full overflow-hidden">
								<div ref={xtermHostRef} className="h-full w-full" data-testid="xterm-host" />
								<pre className="sr-only" data-testid="terminal-text-buffer">
									{bufferText}
								</pre>
							</div>

							<div className="flex items-center gap-1.5 border-t border-[#283042] bg-[#151922] px-3 py-1">
								<input
									data-testid="terminal-human-input"
									type={activeTerminal.waitingHumanInput ? "password" : "text"}
									autoComplete="off"
									value={quickCmd}
									onChange={(e) => {
										if (!currentKey) return;
										const val = e.target.value;
										setQuickCmdByKey((prev) => ({ ...prev, [currentKey]: val }));
									}}
									onKeyDown={(e) => {
										if (e.key === "Enter" && currentKey) {
											e.preventDefault();
											writeToDisplayedTarget(`${quickCmd}\r`);
											const submittedKey = currentKey;
											setQuickCmdByKey((prev) => ({ ...prev, [submittedKey]: "" }));
										}
									}}
									placeholder={
										activeTerminal.waitingHumanInput
											? "Private input (masked, excluded from model & logs)..."
											: "Send line to displayed terminal (Enter)..."
									}
									className="flex-1 rounded border border-[#283042] bg-[#0b0d12] px-2 py-1 font-mono text-[11px] text-[#e6e9ef]"
								/>
								<button
									type="button"
									data-testid="terminal-human-send-btn"
									onClick={() => {
										if (!currentKey) return;
										writeToDisplayedTarget(`${quickCmd}\r`);
										const submittedKey = currentKey;
										setQuickCmdByKey((prev) => ({ ...prev, [submittedKey]: "" }));
									}}
									className="flex items-center gap-1 rounded bg-[#1c2230] px-2.5 py-1 text-[11px] text-[#e6e9ef] hover:bg-[#252d40]"
								>
									<Square size={10} className="hidden" />
									Send
								</button>
							</div>
						</>
					) : (
						<div className="p-4 text-center text-[11px] text-[#8b95a7]">
							No shared terminal open. Click <strong>New</strong> to connect via OpenSSH, Local Shell, or Mock Device CLI.
						</div>
					)}
				</div>
			)}
		</section>
	);
}
