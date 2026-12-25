import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, List, Search, X } from "lucide-react";

interface MarkdownReaderPanelProps {
	content: string;
	targetLine?: number;
	targetHeadingId?: string;
	openNonce?: number;
	jumpNonce?: number;
	initialQuery?: string;
	initialScrollTop?: number;
	initialAnchorBlockIdx?: number;
	initialAnchorOffset?: number;
	initialVisibleCount?: number;
	onQueryChange?: (q: string) => void;
	onScrollChange?: (top: number) => void;
	onSaveAnchorState?: (patch: { scrollTop: number; anchorBlockIdx?: number; anchorOffset?: number; visibleCount?: number }) => void;
	onJumpConsumed?: (nonce: number) => void;
}

type MdBlock =
	| { type: "heading"; id: string; level: number; text: string; line: number; endLine: number }
	| { type: "code"; lang: string; code: string; line: number; endLine: number }
	| { type: "table"; headers: string[]; rows: string[][]; line: number; endLine: number }
	| { type: "blockquote"; text: string; line: number; endLine: number }
	| { type: "list"; ordered: boolean; items: string[]; line: number; endLine: number }
	| { type: "hr"; line: number; endLine: number }
	| { type: "paragraph"; text: string; line: number; endLine: number };

const INITIAL_PARSE_CHARS = 32_768;
const INITIAL_VISIBLE_BLOCKS = 48;
const INITIAL_OUTLINE_ITEMS = 80;
const CHUNK_SIZE = 200;

function findSafeInitialSliceEnd(raw: string, maxChars: number): number {
	if (raw.length <= maxChars) return raw.length;
	const newlineIdx = raw.lastIndexOf("\n\n", maxChars);
	if (newlineIdx > maxChars * 0.4) return newlineIdx;
	const lineIdx = raw.lastIndexOf("\n", maxChars);
	return lineIdx > 0 ? lineIdx : maxChars;
}

function slugifyHeading(text: string): string {
	return (
		text
			.toLowerCase()
			.trim()
			.replace(/[^\p{L}\p{N}\s-]/gu, "")
			.replace(/\s+/g, "-")
			.slice(0, 64) || "section"
	);
}

function parseMarkdownBlocks(raw: string): {
	blocks: MdBlock[];
	outline: Array<{ id: string; level: number; text: string; line: number }>;
} {
	const lines = raw.split(/\r?\n/);
	const blocks: MdBlock[] = [];
	const outline: Array<{ id: string; level: number; text: string; line: number }> = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i];
		const lineNum = i + 1;

		if (!line.trim()) {
			i += 1;
			continue;
		}

		// Fenced code block
		const fenceMatch = /^(```|~~~)(.*)$/.exec(line.trim());
		if (fenceMatch) {
			const marker = fenceMatch[1];
			const lang = fenceMatch[2].trim();
			const codeLines: string[] = [];
			i += 1;
			while (i < lines.length && !lines[i].trim().startsWith(marker)) {
				codeLines.push(lines[i]);
				i += 1;
			}
			i += 1; // consume closing fence
			blocks.push({ type: "code", lang, code: codeLines.join("\n"), line: lineNum, endLine: Math.max(lineNum, i) });
			continue;
		}

		// Heading
		const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
		if (headingMatch) {
			const level = headingMatch[1].length;
			const text = headingMatch[2].trim();
			const id = `${slugifyHeading(text)}-L${lineNum}`;
			blocks.push({ type: "heading", id, level, text, line: lineNum, endLine: lineNum });
			outline.push({ id, level, text, line: lineNum });
			i += 1;
			continue;
		}

		// Horizontal rule
		if (/^(\*{3,}|-{3,}|_{3,})$/.test(line.trim())) {
			blocks.push({ type: "hr", line: lineNum, endLine: lineNum });
			i += 1;
			continue;
		}

		// GFM table
		if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
			const splitRow = (r: string) =>
				r
					.trim()
					.replace(/^\||\|$/g, "")
					.split("|")
					.map((c) => c.trim());
			const headers = splitRow(line);
			i += 2;
			const rows: string[][] = [];
			while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
				rows.push(splitRow(lines[i]));
				i += 1;
			}
			blocks.push({ type: "table", headers, rows, line: lineNum, endLine: Math.max(lineNum, i) });
			continue;
		}

		// Blockquote
		if (line.trim().startsWith(">")) {
			const quoteLines: string[] = [];
			while (i < lines.length && lines[i].trim().startsWith(">")) {
				quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
				i += 1;
			}
			blocks.push({ type: "blockquote", text: quoteLines.join("\n"), line: lineNum, endLine: Math.max(lineNum, i) });
			continue;
		}

		// List
		const ulMatch = /^\s*[-*+]\s+(.*)$/.exec(line);
		const olMatch = /^\s*\d+\.\s+(.*)$/.exec(line);
		if (ulMatch || olMatch) {
			const ordered = Boolean(olMatch);
			const itemRe = ordered ? /^\s*\d+\.\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
			const items: string[] = [];
			while (i < lines.length) {
				const m = itemRe.exec(lines[i]);
				if (!m) break;
				items.push(m[1]);
				i += 1;
			}
			blocks.push({ type: "list", ordered, items, line: lineNum, endLine: Math.max(lineNum, i) });
			continue;
		}

		// Paragraph
		const paraLines: string[] = [];
		while (
			i < lines.length &&
			lines[i].trim() &&
			!/^(#{1,6}\s|```|~~~|>|\s*[-*+]\s|\s*\d+\.\s)/.test(lines[i])
		) {
			paraLines.push(lines[i]);
			i += 1;
		}
		blocks.push({ type: "paragraph", text: paraLines.join("\n"), line: lineNum, endLine: Math.max(lineNum, i) });
	}

	return { blocks, outline };
}

function renderHighlighted(text: string, query: string): React.ReactNode {
	if (!query) return text;
	const lowerText = text.toLowerCase();
	const lowerQ = query.toLowerCase();
	const parts: React.ReactNode[] = [];
	let pos = 0;
	let idx = lowerText.indexOf(lowerQ, pos);
	let key = 0;
	while (idx >= 0) {
		if (idx > pos) parts.push(text.slice(pos, idx));
		parts.push(
			<mark key={key++} className="rounded bg-amber-400/35 px-0.5 text-amber-100">
				{text.slice(idx, idx + query.length)}
			</mark>,
		);
		pos = idx + query.length;
		idx = lowerText.indexOf(lowerQ, pos);
	}
	if (pos < text.length) parts.push(text.slice(pos));
	return parts;
}

/** Safe pure-React inline Markdown renderer (zero `dangerouslySetInnerHTML`, blocks remote images). */
function renderInline(text: string, query: string): React.ReactNode {
	const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g);
	return tokens.map((tok, idx) => {
		if (tok.startsWith("`") && tok.endsWith("`") && tok.length >= 2) {
			return (
				<code key={idx} className="rounded bg-[#1c2230] px-1 py-0.5 font-mono text-[12px] text-sky-200">
					{renderHighlighted(tok.slice(1, -1), query)}
				</code>
			);
		}
		if (tok.startsWith("**") && tok.endsWith("**") && tok.length >= 4) {
			return (
				<strong key={idx} className="font-semibold text-[#f3f6fb]">
					{renderHighlighted(tok.slice(2, -2), query)}
				</strong>
			);
		}
		const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
		if (linkMatch) {
			const [, label, href] = linkMatch;
			const isSafe = /^https?:\/\//i.test(href) || href.startsWith("#");
			if (isSafe) {
				return (
					<a
						key={idx}
						href={href}
						target={href.startsWith("#") ? undefined : "_blank"}
						rel={href.startsWith("#") ? undefined : "noreferrer"}
						className="text-sky-400 underline decoration-sky-500/40 hover:text-sky-300"
					>
						{renderHighlighted(label, query)}
					</a>
				);
			}
			return <span key={idx}>{renderHighlighted(label, query)}</span>;
		}
		return <span key={idx}>{renderHighlighted(tok, query)}</span>;
	});
}

export function MarkdownReaderPanel({
	content,
	targetLine,
	targetHeadingId,
	openNonce = 0,
	jumpNonce,
	initialQuery = "",
	initialScrollTop = 0,
	initialAnchorBlockIdx,
	initialAnchorOffset = 0,
	initialVisibleCount,
	onQueryChange,
	onScrollChange,
	onSaveAnchorState,
	onJumpConsumed,
}: MarkdownReaderPanelProps) {
	const [showOutline, setShowOutline] = useState(true);
	const [showSearch, setShowSearch] = useState(Boolean(initialQuery));
	const [query, setQuery] = useState(initialQuery);
	const [activeMatchIdx, setActiveMatchIdx] = useState(0);
	const [visibleCount, setVisibleCount] = useState(() =>
		Math.max(
			INITIAL_VISIBLE_BLOCKS,
			initialVisibleCount ?? 0,
			initialAnchorBlockIdx !== undefined ? initialAnchorBlockIdx + 50 : 0,
		),
	);
	const [outlineVisibleCount, setOutlineVisibleCount] = useState(INITIAL_OUTLINE_ITEMS);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const searchInputRef = useRef<HTMLInputElement | null>(null);
	const appliedJumpNonceRef = useRef<number | undefined>(undefined);
	const onJumpConsumedRef = useRef(onJumpConsumed);
	onJumpConsumedRef.current = onJumpConsumed;
	const onSaveAnchorStateRef = useRef(onSaveAnchorState);
	onSaveAnchorStateRef.current = onSaveAnchorState;
	const pendingRestoreRef = useRef<{ scrollTop: number; anchorBlockIdx?: number; anchorOffset: number } | null>(
		!jumpNonce && (initialScrollTop > 0 || (initialAnchorBlockIdx ?? -1) >= 0)
			? { scrollTop: initialScrollTop, anchorBlockIdx: initialAnchorBlockIdx, anchorOffset: initialAnchorOffset }
			: null,
	);
	const restoringScrollRef = useRef(false);
	const expectedRestoreTopRef = useRef<number | null>(null);

	const needsFullImmediate =
		content.length <= INITIAL_PARSE_CHARS ||
		Boolean(
			targetLine ||
				targetHeadingId ||
				initialQuery.trim() ||
				initialScrollTop > 0 ||
				(initialAnchorBlockIdx ?? -1) >= 0 ||
				(initialVisibleCount ?? 0) > INITIAL_VISIBLE_BLOCKS,
		);

	const [parsed, setParsed] = useState<{
		blocks: MdBlock[];
		outline: Array<{ id: string; level: number; text: string; line: number }>;
		isPartial: boolean;
	}>(() => {
		if (needsFullImmediate) {
			return { ...parseMarkdownBlocks(content), isPartial: false };
		}
		const cut = findSafeInitialSliceEnd(content, INITIAL_PARSE_CHARS);
		return { ...parseMarkdownBlocks(content.slice(0, cut)), isPartial: true };
	});

	// M5.1 (P1-21): Parse full Markdown off the frame-1 paint path when large and no deep target jump is requested.
	useEffect(() => {
		if (needsFullImmediate || query.trim()) {
			setParsed({ ...parseMarkdownBlocks(content), isPartial: false });
			return;
		}
		const cut = findSafeInitialSliceEnd(content, INITIAL_PARSE_CHARS);
		setParsed({ ...parseMarkdownBlocks(content.slice(0, cut)), isPartial: true });
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const raf = requestAnimationFrame(() => {
			timer = setTimeout(() => {
				if (cancelled) return;
				setParsed({ ...parseMarkdownBlocks(content), isPartial: false });
			}, 0);
		});
		return () => {
			cancelled = true;
			cancelAnimationFrame(raf);
			if (timer) clearTimeout(timer);
		};
	}, [content, needsFullImmediate, Boolean(query.trim())]);

	const { blocks, outline, isPartial } = parsed;

	const matchedBlockIndices = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return [];
		const out: number[] = [];
		for (let i = 0; i < blocks.length; i += 1) {
			const b = blocks[i];
			const text =
				b.type === "heading" || b.type === "paragraph" || b.type === "blockquote"
					? b.text
					: b.type === "code"
						? b.code
						: b.type === "list"
							? b.items.join(" ")
							: b.type === "table"
								? `${b.headers.join(" ")} ${b.rows.map((r) => r.join(" ")).join(" ")}`
								: "";
			if (text.toLowerCase().includes(q)) out.push(i);
		}
		return out;
	}, [blocks, query]);

	const persistAnchorFromDom = (el: HTMLDivElement, nextVisible: number) => {
		const top = el.scrollTop;
		onScrollChange?.(top);
		if (!onSaveAnchorStateRef.current) return;
		const children = el.querySelectorAll("[data-md-idx]");
		let anchorBlockIdx: number | undefined;
		let anchorOffset: number | undefined;
		for (let i = 0; i < children.length; i += 1) {
			const child = children[i] as HTMLElement;
			if (child.offsetTop + child.offsetHeight >= top) {
				anchorBlockIdx = Number(child.getAttribute("data-md-idx"));
				anchorOffset = top - child.offsetTop;
				break;
			}
		}
		onSaveAnchorStateRef.current({ scrollTop: top, anchorBlockIdx, anchorOffset, visibleCount: nextVisible });
	};

	// M5.2 / M5.3 (`P1-26`, `P1-32`): Restore deep scroll anchor without ever leaving `restoringScrollRef` stuck.
	useLayoutEffect(() => {
		const pending = pendingRestoreRef.current;
		const el = scrollRef.current;
		if (!pending || !el || isPartial) return;
		if (pending.anchorBlockIdx !== undefined && pending.anchorBlockIdx >= visibleCount) {
			setVisibleCount((prev) => Math.max(prev, pending.anchorBlockIdx! + 50));
			return;
		}
		let targetTop = pending.scrollTop;
		if (pending.anchorBlockIdx !== undefined && pending.anchorBlockIdx >= 0) {
			const blockEl = el.querySelector(`[data-md-idx="${pending.anchorBlockIdx}"]`) as HTMLElement | null;
			if (blockEl) {
				targetTop = Math.max(0, blockEl.offsetTop + pending.anchorOffset);
			}
		}
		restoringScrollRef.current = true;
		expectedRestoreTopRef.current = targetTop;
		el.scrollTop = targetTop;
		pendingRestoreRef.current = null;
		const raf = requestAnimationFrame(() => {
			restoringScrollRef.current = false;
			expectedRestoreTopRef.current = null;
		});
		return () => {
			cancelAnimationFrame(raf);
			restoringScrollRef.current = false;
			expectedRestoreTopRef.current = null;
		};
	}, [isPartial, blocks, visibleCount]);

	// M5.3 (`P1-25`, `P1-31`, `P1-32`): Single layout effect handles consecutive jumps, exact table/code line targets, and one-shot consumption.
	useLayoutEffect(() => {
		if (!jumpNonce || appliedJumpNonceRef.current === jumpNonce || isPartial) return;
		if (!targetLine && !targetHeadingId) return;
		const root = scrollRef.current;
		if (!root) return;

		let idx = -1;
		if (targetLine && targetLine >= 1) {
			idx = blocks.findIndex((b) => b.line <= targetLine && targetLine <= b.endLine);
			if (idx < 0) idx = blocks.findIndex((b) => b.line >= targetLine);
			if (idx < 0 && blocks.length > 0) idx = blocks.length - 1;
		} else if (targetHeadingId) {
			idx = blocks.findIndex((b) => b.type === "heading" && b.id === targetHeadingId);
		}
		if (idx < 0) return;

		pendingRestoreRef.current = null;
		if (idx >= visibleCount) {
			setVisibleCount((prev) => Math.max(prev, idx + 50));
			return;
		}

		// Sync find/highlight query synchronously before marking the jump nonce consumed.
		if (initialQuery) {
			setQuery(initialQuery);
			setShowSearch(true);
		}

		// Sub-block precision: exact table `<tr>`, code line `<div>`, `<li>`, or matching `<mark>`, else block container.
		const exactLineEl = targetLine ? root.querySelector(`[data-md-line="${targetLine}"]`) : null;
		const blockEl = root.querySelector(`[data-md-idx="${idx}"]`);
		const markEl = blockEl?.querySelector("mark") ?? null;
		const targetEl = exactLineEl ?? markEl ?? blockEl;
		if (!targetEl) return;

		targetEl.scrollIntoView({ block: "center" });
		appliedJumpNonceRef.current = jumpNonce;
		onJumpConsumedRef.current?.(jumpNonce);
		persistAnchorFromDom(root, visibleCount);
	}, [blocks, isPartial, visibleCount, targetLine, targetHeadingId, jumpNonce, openNonce, initialQuery]);

	// Focus find bar on Ctrl+F.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !e.shiftKey) {
				e.preventDefault();
				setShowSearch(true);
				requestAnimationFrame(() => searchInputRef.current?.focus());
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	const jumpToBlock = (blockIdx: number) => {
		if (blockIdx >= visibleCount) {
			setVisibleCount((prev) => Math.max(prev, blockIdx + 50));
			requestAnimationFrame(() => {
				requestAnimationFrame(() => {
					const el = scrollRef.current?.querySelector(`[data-md-idx="${blockIdx}"]`);
					if (el) el.scrollIntoView({ block: "center" });
				});
			});
		} else {
			requestAnimationFrame(() => {
				const el = scrollRef.current?.querySelector(`[data-md-idx="${blockIdx}"]`);
				if (el) el.scrollIntoView({ block: "center" });
			});
		}
	};

	const stepMatch = (delta: number) => {
		if (matchedBlockIndices.length === 0) return;
		const next = (activeMatchIdx + delta + matchedBlockIndices.length) % matchedBlockIndices.length;
		setActiveMatchIdx(next);
		jumpToBlock(matchedBlockIndices[next]);
	};

	const visibleBlocks = blocks.slice(0, visibleCount);
	const visibleOutline = outline.slice(0, outlineVisibleCount);
	const activeBlockIdx = matchedBlockIndices[activeMatchIdx] ?? -1;

	return (
		<div className="flex min-h-0 flex-1 overflow-hidden" data-testid="markdown-reader-panel">
			{showOutline && outline.length > 0 && (
				<nav
					data-testid="markdown-outline"
					className="w-56 shrink-0 overflow-y-auto border-r border-[#283042] bg-[#12151d] p-2.5 text-xs"
				>
					<div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#8b95a7]">
						Outline ({outline.length}{isPartial ? "+" : ""})
					</div>
					<div className="space-y-0.5">
						{visibleOutline.map((item) => (
							<button
								key={item.id}
								type="button"
								onClick={() => {
									const idx = blocks.findIndex((b) => b.type === "heading" && b.id === item.id);
									if (idx >= 0) jumpToBlock(idx);
								}}
								style={{ paddingLeft: `${(item.level - 1) * 10 + 6}px` }}
								className="flex w-full items-center justify-between gap-1 rounded py-1 pr-1.5 text-left text-[11px] text-[#c3cad6] hover:bg-[#1c2230] hover:text-[#e6e9ef]"
							>
								<span className="truncate">{item.text}</span>
								<span className="shrink-0 font-mono text-[9px] text-[#647084]">L{item.line}</span>
							</button>
						))}
						{outline.length > outlineVisibleCount && (
							<button
								type="button"
								onClick={() => setOutlineVisibleCount((c) => Math.min(outline.length, c + 120))}
								className="mt-1 w-full rounded border border-[#283042] py-1 text-center text-[10px] text-[#8b95a7] hover:bg-[#1c2230]"
							>
								Show more ({outline.length - outlineVisibleCount} left)
							</button>
						)}
					</div>
				</nav>
			)}

			<div className="flex min-w-0 flex-1 flex-col">
				<div className="flex items-center justify-between gap-2 border-b border-[#283042] bg-[#151922] px-3 py-1.5 text-[11px]">
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							onClick={() => setShowOutline((v) => !v)}
							className="flex items-center gap-1 rounded border border-[#283042] px-2 py-0.5 text-[#c3cad6] hover:bg-[#1c2230]"
						>
							<List size={12} />
							Outline
						</button>
						<button
							type="button"
							data-testid="md-search-toggle-btn"
							onClick={() => {
								setShowSearch((v) => !v);
								requestAnimationFrame(() => searchInputRef.current?.focus());
							}}
							className="flex items-center gap-1 rounded border border-[#283042] px-2 py-0.5 text-[#c3cad6] hover:bg-[#1c2230]"
						>
							<Search size={12} />
							Find
						</button>
					</div>

					{showSearch && (
						<div className="flex items-center gap-1">
							<input
								ref={searchInputRef}
								data-testid="md-search-input"
								value={query}
								onChange={(e) => {
									const val = e.target.value;
									setQuery(val);
									setActiveMatchIdx(0);
									onQueryChange?.(val);
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") stepMatch(e.shiftKey ? -1 : 1);
									if (e.key === "Escape") setShowSearch(false);
								}}
								placeholder="Find in Markdown..."
								className="w-44 rounded border border-[#283042] bg-[#0b0d12] px-2 py-0.5 text-[#e6e9ef] outline-none focus:border-sky-500"
							/>
							<span className="font-mono text-[10px] text-[#8b95a7]">
								{matchedBlockIndices.length > 0 ? `${activeMatchIdx + 1}/${matchedBlockIndices.length}` : "0"}
							</span>
							<button type="button" onClick={() => stepMatch(-1)} className="rounded p-0.5 hover:bg-[#1c2230]">
								<ChevronUp size={12} />
							</button>
							<button type="button" onClick={() => stepMatch(1)} className="rounded p-0.5 hover:bg-[#1c2230]">
								<ChevronDown size={12} />
							</button>
							<button type="button" onClick={() => setShowSearch(false)} className="rounded p-0.5 hover:bg-[#1c2230]">
								<X size={12} />
							</button>
						</div>
					)}
				</div>

				<div
					ref={scrollRef}
					data-testid="markdown-reader-content"
					onScroll={(e) => {
						const el = e.currentTarget;
						const top = el.scrollTop;
						if (
							restoringScrollRef.current &&
							expectedRestoreTopRef.current !== null &&
							Math.abs(top - expectedRestoreTopRef.current) <= 4
						) {
							return;
						}
						restoringScrollRef.current = false;
						expectedRestoreTopRef.current = null;
						// M5.2 (P1-26): Auto-load next chunk near bottom and persist block anchor.
						let nextVisible = visibleCount;
						if (el.scrollHeight - top - el.clientHeight < 600 && visibleCount < blocks.length) {
							nextVisible = Math.min(blocks.length, visibleCount + CHUNK_SIZE);
							setVisibleCount((prev) => Math.max(prev, Math.min(blocks.length, prev + CHUNK_SIZE)));
						}
						persistAnchorFromDom(el, nextVisible);
					}}
					className="flex-1 overflow-y-auto px-6 py-4 text-sm leading-relaxed text-[#d7dde8]"
				>
					<div className="mx-auto max-w-3xl space-y-3">
						{visibleBlocks.map((b, idx) => {
							const isActiveHit = idx === activeBlockIdx;
							const hitCls = isActiveHit ? "ring-1 ring-amber-400/70 bg-amber-500/5 rounded" : "";
							if (b.type === "heading") {
								const cls =
									b.level === 1
										? "text-xl font-bold text-[#f3f6fb] border-b border-[#283042] pb-1.5 mt-4"
										: b.level === 2
											? "text-lg font-semibold text-[#f3f6fb] mt-3"
											: "text-base font-semibold text-[#e6e9ef] mt-2";
								return (
									<div key={b.id} data-md-idx={idx} data-md-line={b.line} className={`${cls} ${hitCls} flex items-baseline justify-between gap-2`}>
										<span>{renderInline(b.text, query.trim())}</span>
										<span className="shrink-0 font-mono text-[10px] font-normal text-[#647084]">L{b.line}</span>
									</div>
								);
							}
							if (b.type === "code") {
								const codeLines = b.code.split("\n");
								return (
									<div key={idx} data-md-idx={idx} data-md-line={b.line} className={`rounded border border-[#283042] bg-[#0b0d12] ${hitCls}`}>
										<div className="flex items-center justify-between border-b border-[#283042] px-3 py-1 font-mono text-[10px] text-[#8b95a7]">
											<span>{b.lang || "text"}</span>
											<span>L{b.line}</span>
										</div>
										<pre className="overflow-x-auto p-3 font-mono text-xs leading-5 text-[#e6e9ef]">
											{codeLines.map((cl, li) => (
												<div key={li} data-md-line={b.line + 1 + li}>
													{cl ? renderHighlighted(cl, query.trim()) : " "}
												</div>
											))}
										</pre>
									</div>
								);
							}
							if (b.type === "table") {
								return (
									<div key={idx} data-md-idx={idx} data-md-line={b.line} className={`overflow-x-auto rounded border border-[#283042] ${hitCls}`}>
										<table className="w-full border-collapse text-xs">
											<thead className="bg-[#151922] text-[#e6e9ef]">
												<tr data-md-line={b.line}>
													{b.headers.map((h, ci) => (
														<th key={ci} className="border-b border-[#283042] px-2.5 py-1.5 text-left font-medium">
															{renderInline(h, query.trim())}
														</th>
													))}
												</tr>
											</thead>
											<tbody>
												{b.rows.map((row, ri) => (
													<tr key={ri} data-md-line={b.line + 2 + ri} className="border-b border-[#283042]/60 last:border-0">
														{row.map((cell, ci) => (
															<td key={ci} className="px-2.5 py-1.5 text-[#c3cad6]">
																{renderInline(cell, query.trim())}
															</td>
														))}
													</tr>
												))}
											</tbody>
										</table>
									</div>
								);
							}
							if (b.type === "blockquote") {
								return (
									<blockquote
										key={idx}
										data-md-idx={idx}
										data-md-line={b.line}
										className={`border-l-2 border-sky-500/60 bg-sky-500/5 px-3 py-1.5 text-xs text-[#c3cad6] whitespace-pre-wrap ${hitCls}`}
									>
										{renderInline(b.text, query.trim())}
									</blockquote>
								);
							}
							if (b.type === "list") {
								const Tag = b.ordered ? "ol" : "ul";
								return (
									<Tag
										key={idx}
										data-md-idx={idx}
										data-md-line={b.line}
										className={`space-y-1 pl-5 text-sm ${b.ordered ? "list-decimal" : "list-disc"} ${hitCls}`}
									>
										{b.items.map((item, ii) => (
											<li key={ii} data-md-line={b.line + ii}>
												{renderInline(item, query.trim())}
											</li>
										))}
									</Tag>
								);
							}
							if (b.type === "hr") {
								return <hr key={idx} className="my-3 border-[#283042]" />;
							}
							return (
								<p key={idx} data-md-idx={idx} data-md-line={b.line} className={`whitespace-pre-wrap ${hitCls}`}>
									{renderInline(b.text, query.trim())}
								</p>
							);
						})}

						{visibleCount < blocks.length && (
							<button
								type="button"
								onClick={() => setVisibleCount((c) => c + CHUNK_SIZE)}
								className="w-full rounded border border-[#283042] bg-[#151922] py-2 text-xs text-sky-300 hover:bg-[#1c2230]"
							>
								Load more ({blocks.length - visibleCount} remaining blocks)
							</button>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
