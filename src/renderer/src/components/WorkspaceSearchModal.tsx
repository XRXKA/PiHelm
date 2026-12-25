import { useEffect, useRef, useState } from "react";
import { AlertTriangle, FileCode2, FileText, MessageSquare, Search, X } from "lucide-react";
import type { SearchMatchHit, SearchScope, WorkspaceSearchResult } from "@shared/documentTypes";
import type { WorkspaceRecord } from "@shared/identity";

interface WorkspaceSearchModalProps {
	workspace: WorkspaceRecord | null;
	onClose: () => void;
	onOpenHit: (hit: SearchMatchHit, query: string) => void;
}

function renderSnippet(hit: SearchMatchHit) {
	const before = hit.snippet.slice(0, hit.matchStart);
	const match = hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength);
	const after = hit.snippet.slice(hit.matchStart + hit.matchLength);
	return (
		<span className="font-mono text-[11px] text-[#c3cad6]">
			{before}
			<mark className="rounded bg-amber-400/35 px-0.5 text-amber-100">{match}</mark>
			{after}
		</span>
	);
}

function hitLocationLabel(hit: SearchMatchHit): string {
	if (hit.kind === "session") return "session";
	if (hit.kind === "docx") {
		if (hit.tableIndex !== undefined) {
			return `T${hit.tableIndex + 1} R${(hit.rowIndex ?? 0) + 1}:C${(hit.colIndex ?? 0) + 1}`;
		}
		if (hit.paragraphIndex !== undefined) return `P${hit.paragraphIndex + 1}`;
		return "docx";
	}
	return hit.line ? `L${hit.line}:${hit.column ?? 1}` : hit.kind;
}

export function WorkspaceSearchModal({ workspace, onClose, onOpenHit }: WorkspaceSearchModalProps) {
	const [query, setQuery] = useState("");
	const [scope, setScope] = useState<SearchScope>("workspace");
	const [result, setResult] = useState<WorkspaceSearchResult | null>(null);
	const [searching, setSearching] = useState(false);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const activeSearchIdRef = useRef<string | null>(null);

	useEffect(() => {
		inputRef.current?.focus();
		return () => {
			if (activeSearchIdRef.current) {
				void window.pihelm.searchCancel(activeSearchIdRef.current);
				activeSearchIdRef.current = null;
			}
		};
	}, []);

	useEffect(() => {
		if (!workspace) return;
		const trimmed = query.trim();
		if (activeSearchIdRef.current) {
			void window.pihelm.searchCancel(activeSearchIdRef.current);
			activeSearchIdRef.current = null;
		}
		if (!trimmed) {
			setResult(null);
			setSearching(false);
			return;
		}

		const timer = setTimeout(() => {
			const searchId = `srch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			activeSearchIdRef.current = searchId;
			setSearching(true);

			void window.pihelm
				.searchRun({
					searchId,
					workspaceId: workspace.workspaceId,
					query: trimmed,
					scope,
				})
				.then((res) => {
					// Discard cancelled or stale late responses (PH-07).
					if (activeSearchIdRef.current !== searchId) return;
					if (res.ok && res.data && !res.data.cancelled) {
						setResult(res.data);
					}
					setSearching(false);
				});
		}, 180);

		return () => clearTimeout(timer);
	}, [workspace?.workspaceId, query, scope]);

	return (
		<div
			className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-16"
			onClick={onClose}
			data-testid="workspace-search-modal"
		>
			<div
				className="flex max-h-[75vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-[#283042] bg-[#151922] shadow-2xl"
				onClick={(e) => e.stopPropagation()}
			>
				<div className="flex items-center gap-2 border-b border-[#283042] px-3 py-2.5">
					<Search size={14} className="shrink-0 text-sky-400" />
					<input
						ref={inputRef}
						data-testid="workspace-search-input"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape") onClose();
						}}
						placeholder={
							workspace
								? `Search code, Markdown, DOCX & sessions in ${workspace.name}...`
								: "Select a task to search its workspace"
						}
						className="flex-1 bg-transparent text-xs text-[#e6e9ef] outline-none placeholder:text-[#647084]"
					/>
					<div className="flex items-center gap-1 text-[10px]">
						{(["all", "workspace", "sessions"] as SearchScope[]).map((s) => (
							<button
								key={s}
								type="button"
								onClick={() => setScope(s)}
								className={`rounded px-2 py-0.5 capitalize ${
									scope === s ? "bg-sky-600 text-white" : "bg-[#1c2230] text-[#8b95a7] hover:text-[#e6e9ef]"
								}`}
							>
								{s}
							</button>
						))}
					</div>
					<button type="button" onClick={onClose} className="rounded p-1 text-[#8b95a7] hover:bg-[#1c2230]">
						<X size={13} />
					</button>
				</div>

				{result && (result.warnings.length > 0 || result.stats.truncated) && (
					<div
						data-testid="search-warnings-bar"
						className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[10px] text-amber-200"
					>
						<AlertTriangle size={12} className="shrink-0" />
						{result.warnings.map((w, i) => (
							<span key={i}>{w}</span>
						))}
					</div>
				)}

				<div className="flex-1 overflow-y-auto p-2 text-xs" data-testid="workspace-search-results">
					{searching && <div className="p-4 text-center text-[#8b95a7]">Searching workspace...</div>}
					{!searching && !query.trim() && (
						<div className="p-4 text-center text-[#8b95a7]">
							Search across code, Markdown headings, cross-style Word (.docx) commands/tables, and Pi sessions.
						</div>
					)}
					{!searching && query.trim() && result && result.hits.length === 0 && (
						<div className="p-4 text-center text-[#8b95a7]">
							No matches found across {result.stats.scannedFiles} scanned file(s).
						</div>
					)}
					{!searching &&
						result &&
						result.hits.map((hit) => (
							<button
								key={hit.hitId}
								type="button"
								data-testid="search-hit-row"
								onClick={() => {
									onOpenHit(hit, query.trim());
									onClose();
								}}
								className="mb-1 flex w-full flex-col gap-0.5 rounded border border-transparent px-2.5 py-2 text-left hover:border-[#283042] hover:bg-[#1c2230]"
							>
								<div className="flex items-center justify-between gap-2">
									<div className="flex min-w-0 items-center gap-1.5">
										{hit.kind === "session" ? (
											<MessageSquare size={12} className="shrink-0 text-amber-300" />
										) : hit.kind === "code" ? (
											<FileCode2 size={12} className="shrink-0 text-sky-400" />
										) : (
											<FileText size={12} className="shrink-0 text-emerald-400" />
										)}
										<span className="truncate font-mono text-[11px] font-medium text-[#e6e9ef]">
											{hit.relativePath}
										</span>
										{hit.headingText && (
											<span className="truncate text-[10px] text-sky-300">§ {hit.headingText}</span>
										)}
									</div>
									<span className="shrink-0 rounded bg-[#0f1115] px-1.5 py-0.5 font-mono text-[9px] text-[#8b95a7]">
										{hit.kind} · {hitLocationLabel(hit)}
									</span>
								</div>
								<div className="truncate pl-4">{renderSnippet(hit)}</div>
							</button>
						))}
				</div>

				{result && (
					<div className="flex items-center justify-between border-t border-[#283042] bg-[#12151d] px-3 py-1 text-[10px] text-[#8b95a7]">
						<span>
							{result.hits.length} hit(s) · {result.stats.scannedFiles} file(s) ·{" "}
							{(result.stats.scannedBytes / 1024).toFixed(1)} KiB · {result.stats.durationMs} ms
						</span>
						<span>Workspace: {workspace?.name ?? "—"}</span>
					</div>
				)}
			</div>
		</div>
	);
}
