import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronUp, ExternalLink, Eye, FileText, List, Search, X } from "lucide-react";
import type { ParsedDocxDocument } from "@shared/documentTypes";

interface DocxReaderPanelProps {
	workspaceId: string;
	relativePath: string;
	isLegacyDoc?: boolean;
	parsedDoc: ParsedDocxDocument | null;
	targetParagraphIndex?: number;
	targetTableIndex?: number;
	targetRowIndex?: number;
	targetColIndex?: number;
	targetHeadingId?: string;
	initialMode?: "fast" | "preview";
	initialQuery?: string;
	initialScrollTop?: number;
	onModeChange?: (mode: "fast" | "preview") => void;
	onQueryChange?: (q: string) => void;
	onScrollChange?: (top: number) => void;
}

const CHUNK_SIZE = 200;

function renderHighlighted(text: string, query: string): React.ReactNode {
	if (!query) return text;
	const lower = text.toLowerCase();
	const qLower = query.toLowerCase();
	const out: React.ReactNode[] = [];
	let pos = 0;
	let idx = lower.indexOf(qLower, pos);
	let k = 0;
	while (idx >= 0) {
		if (idx > pos) out.push(text.slice(pos, idx));
		out.push(
			<mark key={k++} className="rounded bg-amber-400/35 px-0.5 text-amber-100">
				{text.slice(idx, idx + query.length)}
			</mark>,
		);
		pos = idx + query.length;
		idx = lower.indexOf(qLower, pos);
	}
	if (pos < text.length) out.push(text.slice(pos));
	return out;
}

function base64ToUint8Array(base64: string): Uint8Array {
	const bin = atob(base64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
	return out;
}

export function DocxReaderPanel({
	workspaceId,
	relativePath,
	isLegacyDoc = false,
	parsedDoc,
	targetParagraphIndex,
	targetTableIndex,
	targetRowIndex,
	targetColIndex,
	targetHeadingId,
	initialMode = "fast",
	initialQuery = "",
	initialScrollTop = 0,
	onModeChange,
	onQueryChange,
	onScrollChange,
}: DocxReaderPanelProps) {
	const [mode, setMode] = useState<"fast" | "preview">(initialMode);
	const [showOutline, setShowOutline] = useState(true);
	const [showSearch, setShowSearch] = useState(Boolean(initialQuery));
	const [query, setQuery] = useState(initialQuery);
	const [activeMatchIdx, setActiveMatchIdx] = useState(0);
	const [visibleCount, setVisibleCount] = useState(CHUNK_SIZE);
	const [previewLoading, setPreviewLoading] = useState(false);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const previewHostRef = useRef<HTMLDivElement | null>(null);
	const searchInputRef = useRef<HTMLInputElement | null>(null);

	const blocks = parsedDoc?.blocks ?? [];
	const outline = parsedDoc?.outline ?? [];

	const matchedBlockIndices = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return [];
		const hits: number[] = [];
		for (let i = 0; i < blocks.length; i += 1) {
			const b = blocks[i];
			if (b.type === "heading" || b.type === "paragraph") {
				if (b.text.toLowerCase().includes(q)) hits.push(i);
			} else if (b.type === "table") {
				if (b.rows.some((r) => r.cells.some((c) => c.text.toLowerCase().includes(q)))) {
					hits.push(i);
				}
			}
		}
		return hits;
	}, [blocks, query]);

	// Restore scroll when opening without target jump.
	useEffect(() => {
		if (
			mode === "fast" &&
			targetParagraphIndex === undefined &&
			targetTableIndex === undefined &&
			!targetHeadingId &&
			scrollRef.current &&
			initialScrollTop > 0
		) {
			scrollRef.current.scrollTop = initialScrollTop;
		}
	}, []);

	// Jump to targeted heading, paragraph, or table cell from workspace search.
	useEffect(() => {
		if (mode !== "fast") return;
		if (targetParagraphIndex === undefined && targetTableIndex === undefined && !targetHeadingId) return;
		const idx = blocks.findIndex((b) => {
			if (targetTableIndex !== undefined && b.type === "table" && b.tableIndex === targetTableIndex) return true;
			if (targetParagraphIndex !== undefined && (b.type === "heading" || b.type === "paragraph") && b.paragraphIndex === targetParagraphIndex) {
				return true;
			}
			if (targetHeadingId && b.type === "heading" && b.id === targetHeadingId) return true;
			return false;
		});
		if (idx < 0) return;
		if (idx >= visibleCount) setVisibleCount(idx + 50);
		const raf = requestAnimationFrame(() => {
			const selector =
				targetTableIndex !== undefined && targetRowIndex !== undefined && targetColIndex !== undefined
					? `[data-docx-cell="${targetTableIndex}-${targetRowIndex}-${targetColIndex}"]`
					: `[data-docx-idx="${idx}"]`;
			const el = scrollRef.current?.querySelector(selector) ?? scrollRef.current?.querySelector(`[data-docx-idx="${idx}"]`);
			el?.scrollIntoView({ block: "center" });
		});
		return () => cancelAnimationFrame(raf);
	}, [blocks, mode, targetParagraphIndex, targetTableIndex, targetRowIndex, targetColIndex, targetHeadingId]);

	// Lazy-load `docx-preview` strictly when switching to Layout Preview mode.
	useEffect(() => {
		if (mode !== "preview" || isLegacyDoc || !previewHostRef.current) return;
		let cancelled = false;
		setPreviewLoading(true);
		setPreviewError(null);
		previewHostRef.current.innerHTML = "";

		const renderPreview = async () => {
			try {
				const binRes = await window.pihelm.docsReadDocxBinary(workspaceId, relativePath);
				if (cancelled) return;
				if (!binRes.ok || !binRes.data?.base64) {
					setPreviewError(binRes.data?.error || binRes.error || "Failed to load DOCX binary");
					setPreviewLoading(false);
					return;
				}
				const docxPreview = await import("docx-preview");
				if (cancelled || !previewHostRef.current) return;
				const bytes = base64ToUint8Array(binRes.data.base64);
				await docxPreview.renderAsync(bytes, previewHostRef.current, undefined, {
					className: "pihelm-docx-preview",
					inWrapper: true,
					ignoreWidth: false,
					ignoreHeight: false,
					breakPages: true,
					renderHeaders: true,
					renderFooters: true,
					experimental: false,
					useBase64URL: true,
				});
			} catch (err) {
				if (!cancelled) setPreviewError(err instanceof Error ? err.message : String(err));
			} finally {
				if (!cancelled) setPreviewLoading(false);
			}
		};
		void renderPreview();
		return () => {
			cancelled = true;
		};
	}, [mode, isLegacyDoc, workspaceId, relativePath]);

	if (isLegacyDoc) {
		return (
			<div
				data-testid="legacy-doc-notice"
				className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-[#c3cad6]"
			>
				<AlertTriangle size={28} className="text-amber-400" />
				<div className="text-sm font-medium text-[#e6e9ef]">Legacy Word (.doc) is not supported inline</div>
				<div className="max-w-md text-[#8b95a7]">
					Inline fast reading and search support <code>.docx</code> only. Open this file in an external viewer to inspect it safely.
				</div>
				<button
					type="button"
					data-testid="open-external-doc-btn"
					onClick={() => void window.pihelm.docsOpenExternal(workspaceId, relativePath)}
					className="flex items-center gap-1.5 rounded bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500"
				>
					<ExternalLink size={13} />
					Open Externally
				</button>
			</div>
		);
	}

	if (parsedDoc?.error) {
		return (
			<div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-rose-200">
				<AlertTriangle size={24} className="text-rose-400" />
				<div className="font-medium">Failed to parse DOCX document</div>
				<div className="max-w-lg text-[11px] text-rose-300/90">{parsedDoc.error}</div>
			</div>
		);
	}

	const jumpToBlock = (idx: number) => {
		if (idx >= visibleCount) setVisibleCount(idx + 50);
		requestAnimationFrame(() => {
			const el = scrollRef.current?.querySelector(`[data-docx-idx="${idx}"]`);
			el?.scrollIntoView({ block: "center" });
		});
	};

	const stepMatch = (delta: number) => {
		if (matchedBlockIndices.length === 0) return;
		const next = (activeMatchIdx + delta + matchedBlockIndices.length) % matchedBlockIndices.length;
		setActiveMatchIdx(next);
		jumpToBlock(matchedBlockIndices[next]);
	};

	const visibleBlocks = blocks.slice(0, visibleCount);
	const activeHitIdx = matchedBlockIndices[activeMatchIdx] ?? -1;

	return (
		<div className="flex min-h-0 flex-1 overflow-hidden" data-testid="docx-reader-panel">
			{mode === "fast" && showOutline && outline.length > 0 && (
				<nav
					data-testid="docx-outline"
					className="w-56 shrink-0 overflow-y-auto border-r border-[#283042] bg-[#12151d] p-2.5 text-xs"
				>
					<div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#8b95a7]">
						TOC ({outline.length})
					</div>
					<div className="space-y-0.5">
						{outline.map((item) => (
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
								<span className="shrink-0 font-mono text-[9px] text-[#647084]">P{item.paragraphIndex + 1}</span>
							</button>
						))}
					</div>
				</nav>
			)}

			<div className="flex min-w-0 flex-1 flex-col">
				<div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#283042] bg-[#151922] px-3 py-1.5 text-[11px]">
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							data-testid="docx-mode-fast-btn"
							onClick={() => {
								setMode("fast");
								onModeChange?.("fast");
							}}
							className={`flex items-center gap-1 rounded border px-2 py-0.5 ${
								mode === "fast"
									? "border-sky-500/50 bg-sky-500/15 text-sky-200"
									: "border-[#283042] text-[#c3cad6] hover:bg-[#1c2230]"
							}`}
						>
							<FileText size={12} />
							Fast Read
						</button>
						<button
							type="button"
							data-testid="docx-mode-preview-btn"
							onClick={() => {
								setMode("preview");
								onModeChange?.("preview");
							}}
							className={`flex items-center gap-1 rounded border px-2 py-0.5 ${
								mode === "preview"
									? "border-sky-500/50 bg-sky-500/15 text-sky-200"
									: "border-[#283042] text-[#c3cad6] hover:bg-[#1c2230]"
							}`}
						>
							<Eye size={12} />
							Layout Preview
						</button>
						{mode === "fast" && (
							<>
								<button
									type="button"
									onClick={() => setShowOutline((v) => !v)}
									className="flex items-center gap-1 rounded border border-[#283042] px-2 py-0.5 text-[#c3cad6] hover:bg-[#1c2230]"
								>
									<List size={12} />
									TOC
								</button>
								<button
									type="button"
									data-testid="docx-search-toggle-btn"
									onClick={() => {
										setShowSearch((v) => !v);
										requestAnimationFrame(() => searchInputRef.current?.focus());
									}}
									className="flex items-center gap-1 rounded border border-[#283042] px-2 py-0.5 text-[#c3cad6] hover:bg-[#1c2230]"
								>
									<Search size={12} />
									Find
								</button>
							</>
						)}
					</div>

					{mode === "fast" && showSearch && (
						<div className="flex items-center gap-1">
							<input
								ref={searchInputRef}
								data-testid="docx-search-input"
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
								placeholder="Search coalesced text & tables..."
								className="w-52 rounded border border-[#283042] bg-[#0b0d12] px-2 py-0.5 text-[#e6e9ef] outline-none focus:border-sky-500"
							/>
							<span className="font-mono text-[10px] text-[#8b95a7]" data-testid="docx-search-count">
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

				{mode === "fast" ? (
					<div
						ref={scrollRef}
						data-testid="docx-fast-content"
						onScroll={(e) => onScrollChange?.(e.currentTarget.scrollTop)}
						className="flex-1 overflow-y-auto px-6 py-4 text-sm leading-relaxed text-[#d7dde8]"
					>
						<div className="mx-auto max-w-4xl space-y-3">
							{parsedDoc?.truncated && (
								<div className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200">
									DOCX parsing reached safety limit; showing first {parsedDoc.blocks.length} blocks.
								</div>
							)}
							{visibleBlocks.map((b, idx) => {
								const isActive = idx === activeHitIdx;
								const hitCls = isActive ? "ring-1 ring-amber-400/70 bg-amber-500/5 rounded" : "";
								if (b.type === "heading") {
									return (
										<div
											key={b.id}
											data-docx-idx={idx}
											className={`mt-3 flex items-baseline justify-between gap-2 border-b border-[#283042]/70 pb-1 font-semibold text-[#f3f6fb] ${
												b.level === 1 ? "text-xl" : b.level === 2 ? "text-lg" : "text-base"
											} ${hitCls}`}
										>
											<span>{renderHighlighted(b.text, query.trim())}</span>
											<span className="shrink-0 font-mono text-[10px] font-normal text-[#647084]">
												P{b.paragraphIndex + 1}
											</span>
										</div>
									);
								}
								if (b.type === "paragraph") {
									return (
										<div
											key={b.id}
											data-docx-idx={idx}
											className={`${
												b.isCodeLike
													? "rounded border border-[#283042] bg-[#0b0d12] px-3 py-2 font-mono text-xs text-sky-200"
													: "text-sm text-[#d7dde8]"
											} whitespace-pre-wrap ${hitCls}`}
										>
											{b.numbering && (
												<span className="mr-2 font-mono text-[10px] text-[#647084]">[{b.numbering}]</span>
											)}
											{renderHighlighted(b.text, query.trim())}
										</div>
									);
								}
								return (
									<div key={b.id} data-docx-idx={idx} className={`overflow-x-auto rounded border border-[#283042] ${hitCls}`}>
										<div className="bg-[#151922] px-2.5 py-1 font-mono text-[10px] text-[#8b95a7]">
											Table {b.tableIndex + 1}
										</div>
										<table className="w-full border-collapse text-xs">
											<tbody>
												{b.rows.map((row) => (
													<tr key={row.rowIndex} className="border-t border-[#283042]/70">
														{row.cells.map((cell) => {
															const isCellTarget =
																targetTableIndex === b.tableIndex &&
																targetRowIndex === row.rowIndex &&
																targetColIndex === cell.colIndex;
															return (
																<td
																	key={cell.colIndex}
																	data-docx-cell={`${b.tableIndex}-${row.rowIndex}-${cell.colIndex}`}
																	className={`border-r border-[#283042]/50 px-2.5 py-1.5 align-top last:border-r-0 ${
																		isCellTarget ? "bg-amber-500/20 text-amber-100" : "text-[#c3cad6]"
																	}`}
																>
																	<span className="whitespace-pre-wrap">
																		{renderHighlighted(cell.text, query.trim())}
																	</span>
																</td>
															);
														})}
													</tr>
												))}
											</tbody>
										</table>
									</div>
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
				) : (
					<div className="relative flex-1 overflow-auto bg-[#1b1f29] p-4" data-testid="docx-preview-pane">
						{previewLoading && <div className="text-xs text-[#8b95a7]">Rendering read-only DOCX layout preview...</div>}
						{previewError && (
							<div className="rounded border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
								{previewError}
							</div>
						)}
						<div ref={previewHostRef} className="min-h-[200px]" />
					</div>
				)}
			</div>
		</div>
	);
}
