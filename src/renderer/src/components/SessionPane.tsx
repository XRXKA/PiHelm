import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Play, RotateCw, Square, Send, StopCircle } from "lucide-react";
import type {
	ChatMessage,
	PendingUiRequest,
	RuntimeStateSnapshot,
	SessionRecord,
	WorkspaceRecord,
} from "@shared/identity";
import { getSessionMessageHeightMap, type SessionScrollAnchor } from "../atoms/workbenchAtoms";

export const VIRTUAL_THRESHOLD = 24;
export const VIRTUAL_OVERSCAN_PX = 900;
const ROW_GAP_PX = 12;

interface SessionPaneProps {
	session: SessionRecord | null;
	workspace: WorkspaceRecord | null;
	runtime: RuntimeStateSnapshot | null;
	messages: ChatMessage[];
	pendingUi: PendingUiRequest[];
	draft: string;
	scrollTop?: number;
	scrollAnchor?: SessionScrollAnchor;
	onScrollChange?: (scrollTop: number) => void;
	onScrollAnchorChange?: (anchor: SessionScrollAnchor) => void;
	onDraftChange: (value: string) => void;
	onStart: () => Promise<void>;
	onRestart: () => Promise<void>;
	onStop: () => Promise<void>;
	onSend: (text: string, streamingBehavior?: "steer" | "followUp") => Promise<void>;
	onAbort: () => Promise<void>;
	onRespondUi: (req: PendingUiRequest, response: { confirmed?: boolean; value?: string; cancelled?: boolean }) => Promise<void>;
}

function estimateMessageHeight(msg: ChatMessage): number {
	const text = msg.text || "";
	let newlines = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (text.charCodeAt(i) === 10) newlines += 1;
	}
	const wrappedLines = Math.ceil(text.length / 78);
	const lines = Math.max(1, wrappedLines + newlines);
	return Math.min(2400, Math.max(60, 44 + lines * 21));
}

function findIndexForOffset(offsets: number[], targetOffset: number): number {
	let lo = 0;
	let hi = offsets.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (offsets[mid] <= targetOffset) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

interface MessageRowProps {
	msg: ChatMessage;
	index: number;
	onMeasure: (id: string, height: number) => void;
}

const MessageRow = memo(function MessageRow({ msg, index, onMeasure }: MessageRowProps) {
	const ref = useRef<HTMLDivElement | null>(null);

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const h = Math.round(el.offsetHeight);
		if (h > 0) onMeasure(msg.id, h);
	}, [msg.id, msg.text, msg.streaming, onMeasure]);

	return (
		<div
			ref={ref}
			data-msg-id={msg.id}
			data-msg-index={index}
			data-testid={`message-${msg.role}`}
			className={`rounded-lg border px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap ${
				msg.role === "user"
					? "ml-10 border-sky-500/30 bg-sky-500/10 text-[#e6e9ef]"
					: msg.role === "system"
						? "border-amber-500/30 bg-amber-500/10 text-xs text-amber-200"
						: "mr-6 border-[#283042] bg-[#151922] text-[#e6e9ef]"
			}`}
		>
			<div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-[#8b95a7]">
				{msg.role}
				{msg.streaming ? " · streaming..." : ""}
			</div>
			{msg.text || (msg.streaming ? "…" : "")}
		</div>
	);
});

export function SessionPane({
	session,
	workspace,
	runtime,
	messages,
	pendingUi,
	draft,
	scrollTop = 0,
	scrollAnchor,
	onScrollChange,
	onScrollAnchorChange,
	onDraftChange,
	onStart,
	onRestart,
	onStop,
	onSend,
	onAbort,
	onRespondUi,
}: SessionPaneProps) {
	const sessionId = session?.id ?? null;
	const [inputAnswers, setInputAnswers] = useState<Record<string, string>>({});
	const [viewScrollTop, setViewScrollTop] = useState<number>(() => scrollAnchor?.scrollTop ?? scrollTop);
	const [viewportHeight, setViewportHeight] = useState<number>(600);
	const [heightVersion, setHeightVersion] = useState<number>(0);

	const timelineRef = useRef<HTMLDivElement | null>(null);
	const restoringScrollRef = useRef(false);
	const expectedRestoreTopRef = useRef<number | null>(null);
	const pendingRestoreAnchorRef = useRef<SessionScrollAnchor | null>(null);
	const measureRafRef = useRef<number | null>(null);
	const sessionIdRef = useRef<string | null>(sessionId);
	sessionIdRef.current = sessionId;

	// Track actual viewport height via ResizeObserver for accurate virtualization.
	useEffect(() => {
		const el = timelineRef.current;
		if (!el) return;
		const update = () => {
			if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
		};
		update();
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(update);
		ro.observe(el);
		return () => ro.disconnect();
	}, [Boolean(session && workspace)]);

	// Cleanup pending measurement rAF on unmount.
	useEffect(() => {
		return () => {
			if (measureRafRef.current !== null) {
				cancelAnimationFrame(measureRafRef.current);
				measureRafRef.current = null;
			}
		};
	}, []);

	const heightMap = useMemo(
		() => (sessionId ? getSessionMessageHeightMap(sessionId) : new Map<string, number>()),
		[sessionId],
	);

	const handleMeasure = useCallback(
		(msgId: string, height: number) => {
			if (!sessionIdRef.current) return;
			const map = getSessionMessageHeightMap(sessionIdRef.current);
			const prev = map.get(msgId);
			if (prev !== undefined && Math.abs(prev - height) <= 2) return;
			map.set(msgId, height);
			if (measureRafRef.current === null) {
				measureRafRef.current = requestAnimationFrame(() => {
					measureRafRef.current = null;
					setHeightVersion((v) => v + 1);
				});
			}
		},
		[],
	);

	// Compute cumulative offsets and total height for all messages.
	const layout = useMemo(() => {
		const n = messages.length;
		const offsets = new Array<number>(n);
		const heights = new Array<number>(n);
		let y = 0;
		for (let i = 0; i < n; i += 1) {
			const msg = messages[i];
			const h = heightMap.get(msg.id) ?? estimateMessageHeight(msg);
			offsets[i] = y;
			heights[i] = h;
			y += h + ROW_GAP_PX;
		}
		const totalHeight = n > 0 ? y - ROW_GAP_PX : 0;
		return { offsets, heights, totalHeight };
	}, [messages, heightMap, heightVersion]);

	const resolveAnchorScrollTop = useCallback(
		(anchor: SessionScrollAnchor | undefined, fallbackTop: number): number => {
			const { offsets, totalHeight } = layout;
			const maxScroll = Math.max(0, totalHeight - viewportHeight);
			if (anchor?.atBottom && maxScroll > 0) return maxScroll;
			if (anchor?.anchorMessageId && messages.length > 0) {
				const idx = messages.findIndex((m) => m.id === anchor.anchorMessageId);
				if (idx >= 0) {
					return Math.max(0, Math.min(maxScroll > 0 ? maxScroll : Infinity, offsets[idx] + (anchor.anchorOffset ?? 0)));
				}
			}
			const raw = anchor?.scrollTop ?? fallbackTop;
			return maxScroll > 0 ? Math.max(0, Math.min(raw, maxScroll)) : Math.max(0, raw);
		},
		[layout, messages, viewportHeight],
	);

	// P1-18: Restore reading anchor synchronously before paint when switching sessions on the reused pane.
	useLayoutEffect(() => {
		setInputAnswers({});
		const el = timelineRef.current;
		const desiredAnchor = scrollAnchor ?? (scrollTop > 0 ? { scrollTop, atBottom: false } : { scrollTop: 0, atBottom: false });
		const targetTop = resolveAnchorScrollTop(desiredAnchor, scrollTop);
		const hasAnchor = Boolean(desiredAnchor.atBottom || desiredAnchor.anchorMessageId || desiredAnchor.scrollTop > 0);
		pendingRestoreAnchorRef.current = messages.length === 0 && hasAnchor ? desiredAnchor : null;

		setViewScrollTop((prev) => (prev === targetTop ? prev : targetTop));
		if (!el || !sessionId) return;
		restoringScrollRef.current = true;
		expectedRestoreTopRef.current = targetTop;
		el.scrollTop = targetTop;
		if (messages.length > 0 && el.scrollHeight > el.clientHeight) {
			pendingRestoreAnchorRef.current = null;
		}
		const raf = requestAnimationFrame(() => {
			restoringScrollRef.current = false;
			expectedRestoreTopRef.current = null;
		});
		return () => cancelAnimationFrame(raf);
	}, [sessionId]);

	// Finish restoring anchor once an evicted session's messages arrive from disk.
	useLayoutEffect(() => {
		const pending = pendingRestoreAnchorRef.current;
		const el = timelineRef.current;
		if (!pending || !el || messages.length === 0) return;
		const targetTop = resolveAnchorScrollTop(pending, pending.scrollTop);
		restoringScrollRef.current = true;
		expectedRestoreTopRef.current = targetTop;
		setViewScrollTop((prev) => (prev === targetTop ? prev : targetTop));
		el.scrollTop = targetTop;
		pendingRestoreAnchorRef.current = null;
		const raf = requestAnimationFrame(() => {
			restoringScrollRef.current = false;
			expectedRestoreTopRef.current = null;
		});
		return () => cancelAnimationFrame(raf);
	}, [messages.length, resolveAnchorScrollTop]);

	// Compute visible virtual window (always bounded regardless of top, middle, or bottom scroll).
	const isVirtualized = messages.length > VIRTUAL_THRESHOLD;
	let startIdx = 0;
	let endIdx = messages.length;
	let topSpacerPx = 0;
	let bottomSpacerPx = 0;

	if (isVirtualized && messages.length > 0) {
		const minY = Math.max(0, viewScrollTop - VIRTUAL_OVERSCAN_PX);
		const maxY = viewScrollTop + Math.max(viewportHeight, 400) + VIRTUAL_OVERSCAN_PX;
		startIdx = Math.max(0, findIndexForOffset(layout.offsets, minY) - 2);
		endIdx = Math.min(messages.length, findIndexForOffset(layout.offsets, maxY) + 3);
		topSpacerPx = layout.offsets[startIdx] ?? 0;
		const lastIdx = endIdx - 1;
		const renderedBottom = lastIdx >= 0 ? (layout.offsets[lastIdx] ?? 0) + (layout.heights[lastIdx] ?? 0) : 0;
		bottomSpacerPx = Math.max(0, layout.totalHeight - renderedBottom);
	}

	const visibleMessages = isVirtualized ? messages.slice(startIdx, endIdx) : messages;

	if (!session || !workspace) {
		return (
			<main className="flex flex-1 flex-col items-center justify-center bg-[#0f1115] px-6 text-center text-[#8b95a7]">
				<div className="mb-2 text-base font-medium text-[#e6e9ef]">Select or create a task</div>
				<div className="max-w-md text-xs leading-relaxed">
					Each PiHelm task binds strictly to its own workspace directory before spawning Pi. Add a workspace in the sidebar to begin.
				</div>
			</main>
		);
	}

	const isRunning = Boolean(runtime);
	const isStreaming = Boolean(runtime?.isStreaming);

	const handleSubmit = async (behavior?: "steer" | "followUp") => {
		const text = draft.trim();
		if (!text) return;
		onDraftChange("");
		await onSend(text, behavior);
	};

	const handleTimelineScroll = (el: HTMLDivElement) => {
		const nextTop = el.scrollTop;
		if (
			restoringScrollRef.current &&
			expectedRestoreTopRef.current !== null &&
			Math.abs(nextTop - expectedRestoreTopRef.current) <= 4
		) {
			return;
		}
		restoringScrollRef.current = false;
		expectedRestoreTopRef.current = null;
		pendingRestoreAnchorRef.current = null;
		setViewScrollTop(nextTop);
		onScrollChange?.(nextTop);
		if (onScrollAnchorChange) {
			const atBottom = el.scrollHeight - el.clientHeight - nextTop <= 48;
			let anchorMessageId: string | undefined;
			let anchorOffset: number | undefined;
			if (messages.length > 0) {
				const idx = findIndexForOffset(layout.offsets, nextTop);
				const msg = messages[idx];
				if (msg) {
					anchorMessageId = msg.id;
					anchorOffset = Math.max(0, nextTop - (layout.offsets[idx] ?? 0));
				}
			}
			onScrollAnchorChange({
				scrollTop: nextTop,
				anchorMessageId,
				anchorOffset,
				atBottom,
			});
		}
	};

	return (
		<main className="flex min-w-0 flex-1 flex-col bg-[#0f1115]" data-testid="session-pane" data-session-id={session.id}>
			<header className="flex items-center justify-between border-b border-[#283042] bg-[#151922] px-4 py-2.5">
				<div className="min-w-0">
					<div className="flex items-center gap-2">
						<h1 className="truncate text-sm font-semibold text-[#e6e9ef]">{session.title}</h1>
						{runtime && (
							<span
								data-testid="runtime-gen-badge"
								className="rounded bg-[#1c2230] px-1.5 py-0.5 text-[10px] text-sky-300"
							>
								gen {runtime.runtimeGeneration}
							</span>
						)}
					</div>
					<div className="truncate text-[11px] text-[#8b95a7]" data-testid="session-bound-cwd">
						{workspace.rootPath}
						{workspace.initialBranch ? ` · ${workspace.initialBranch}` : ""}
					</div>
				</div>
				<div className="flex items-center gap-1.5">
					{!isRunning ? (
						<button
							type="button"
							data-testid="start-runtime-btn"
							onClick={onStart}
							className="flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500"
						>
							<Play size={12} />
							Start Pi
						</button>
					) : (
						<>
							<button
								type="button"
								data-testid="restart-runtime-btn"
								onClick={onRestart}
								className="flex items-center gap-1 rounded border border-[#283042] bg-[#1c2230] px-2.5 py-1 text-xs text-[#e6e9ef] hover:bg-[#252d40]"
							>
								<RotateCw size={12} />
								Restart
							</button>
							<button
								type="button"
								data-testid="stop-runtime-btn"
								onClick={onStop}
								className="flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-300 hover:bg-rose-500/20"
							>
								<Square size={12} />
								Stop
							</button>
						</>
					)}
				</div>
			</header>

			<div
				ref={timelineRef}
				className="flex-1 overflow-y-auto px-4 py-4"
				data-testid="message-timeline"
				data-total-messages={messages.length}
				data-rendered-messages={visibleMessages.length}
				onScroll={(e) => handleTimelineScroll(e.currentTarget)}
			>
				{messages.length === 0 && (
					<div className="rounded border border-dashed border-[#283042] p-4 text-xs text-[#8b95a7]">
						No messages yet. {isRunning ? "Send a prompt below." : "Click Start Pi or send a prompt to launch Pi in this workspace."}
					</div>
				)}
				{topSpacerPx > 0 && <div style={{ height: topSpacerPx }} aria-hidden="true" />}
				<div className="space-y-3">
					{visibleMessages.map((msg, localIdx) => (
						<MessageRow
							key={`${session.id}:${msg.id}`}
							msg={msg}
							index={startIdx + localIdx}
							onMeasure={handleMeasure}
						/>
					))}
				</div>
				{bottomSpacerPx > 0 && <div style={{ height: bottomSpacerPx }} aria-hidden="true" />}

				{pendingUi.map((req) => (
					<div
						key={req.requestId}
						data-testid="ask-approval-card"
						className="mt-3 rounded-lg border border-amber-500/50 bg-amber-500/10 p-3.5"
					>
						<div className="mb-1 text-xs font-semibold text-amber-300">
							{req.method.toUpperCase()} · {req.title || "Agent Request"}
						</div>
						{req.message && <div className="mb-2 text-xs text-[#e6e9ef]">{req.message}</div>}
						{req.method === "confirm" && (
							<div className="flex gap-2">
								<button
									type="button"
									data-testid="ask-confirm-yes"
									onClick={() => onRespondUi(req, { confirmed: true })}
									className="rounded bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500"
								>
									Approve
								</button>
								<button
									type="button"
									data-testid="ask-confirm-no"
									onClick={() => onRespondUi(req, { confirmed: false })}
									className="rounded border border-[#283042] bg-[#1c2230] px-3 py-1 text-xs text-[#e6e9ef] hover:bg-[#252d40]"
								>
									Deny
								</button>
							</div>
						)}
						{req.method === "select" && (
							<div className="flex flex-wrap gap-2">
								{(req.options ?? []).map((opt) => (
									<button
										key={opt}
										type="button"
										onClick={() => onRespondUi(req, { value: opt })}
										className="rounded border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-xs text-sky-200 hover:bg-sky-500/25"
									>
										{opt}
									</button>
								))}
								<button
									type="button"
									onClick={() => onRespondUi(req, { cancelled: true })}
									className="rounded border border-[#283042] px-2.5 py-1 text-xs text-[#8b95a7] hover:bg-[#1c2230]"
								>
									Cancel
								</button>
							</div>
						)}
						{(req.method === "input" || req.method === "editor") && (
							<div className="flex gap-2">
								<input
									data-testid="ask-input-field"
									type="text"
									placeholder={req.placeholder ?? "Enter response..."}
									value={inputAnswers[req.requestId] ?? ""}
									onChange={(e) => setInputAnswers((prev) => ({ ...prev, [req.requestId]: e.target.value }))}
									className="flex-1 rounded border border-[#283042] bg-[#0f1115] px-2 py-1 text-xs text-[#e6e9ef] outline-none focus:border-amber-400"
								/>
								<button
									type="button"
									data-testid="ask-input-submit"
									onClick={() => onRespondUi(req, { value: inputAnswers[req.requestId] ?? "" })}
									className="rounded bg-amber-600 px-3 py-1 text-xs font-medium text-white hover:bg-amber-500"
								>
									Submit
								</button>
								<button
									type="button"
									onClick={() => onRespondUi(req, { cancelled: true })}
									className="rounded border border-[#283042] px-2.5 py-1 text-xs text-[#8b95a7]"
								>
									Cancel
								</button>
							</div>
						)}
					</div>
				))}
			</div>

			<footer className="border-t border-[#283042] bg-[#151922] p-3">
				<div className="flex items-end gap-2">
					<textarea
						data-testid="composer-input"
						rows={2}
						placeholder="Message Pi in this bound workspace..."
						value={draft}
						onChange={(e) => onDraftChange(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.shiftKey) {
								e.preventDefault();
								void handleSubmit(isStreaming ? "followUp" : undefined);
							}
						}}
						className="flex-1 resize-none rounded border border-[#283042] bg-[#0f1115] px-3 py-2 text-xs text-[#e6e9ef] outline-none focus:border-sky-500"
					/>
					{isStreaming ? (
						<div className="flex gap-1.5">
							<button
								type="button"
								data-testid="queue-followup-btn"
								onClick={() => handleSubmit("followUp")}
								className="rounded border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs text-sky-200 hover:bg-sky-500/25"
							>
								Queue
							</button>
							<button
								type="button"
								data-testid="abort-runtime-btn"
								onClick={onAbort}
								className="flex items-center gap-1 rounded bg-rose-600 px-3 py-2 text-xs font-medium text-white hover:bg-rose-500"
							>
								<StopCircle size={13} />
								Abort
							</button>
						</div>
					) : (
						<button
							type="button"
							data-testid="send-prompt-btn"
							onClick={() => handleSubmit()}
							className="flex items-center gap-1 rounded bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500"
						>
							<Send size={13} />
							Send
						</button>
					)}
				</div>
			</footer>
		</main>
	);
}
