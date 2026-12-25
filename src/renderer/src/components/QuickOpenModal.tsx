import { useEffect, useMemo, useRef, useState } from "react";
import { FileCode2, FileText, Search, X } from "lucide-react";
import type { WorkspaceFileEntry } from "@shared/documentTypes";
import type { WorkspaceRecord } from "@shared/identity";

interface QuickOpenModalProps {
	workspace: WorkspaceRecord | null;
	onClose: () => void;
	onOpenFile: (entry: WorkspaceFileEntry) => void;
}

export function QuickOpenModal({ workspace, onClose, onOpenFile }: QuickOpenModalProps) {
	const [files, setFiles] = useState<WorkspaceFileEntry[]>([]);
	const [query, setQuery] = useState("");
	const [selectedIdx, setSelectedIdx] = useState(0);
	const [loading, setLoading] = useState(true);
	const [truncated, setTruncated] = useState(false);
	const inputRef = useRef<HTMLInputElement | null>(null);

	useEffect(() => {
		inputRef.current?.focus();
		if (!workspace) {
			setLoading(false);
			return;
		}
		let cancelled = false;
		setLoading(true);
		void window.pihelm.docsListFiles(workspace.workspaceId, true).then((res) => {
			if (cancelled) return;
			if (res.ok && res.data) {
				setFiles(res.data.files);
				setTruncated(res.data.truncated);
			}
			setLoading(false);
		});
		return () => {
			cancelled = true;
		};
	}, [workspace?.workspaceId]);

	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return files.slice(0, 80);
		const matches: Array<{ entry: WorkspaceFileEntry; score: number }> = [];
		for (const f of files) {
			const relLower = f.relativePath.toLowerCase();
			const nameLower = f.name.toLowerCase();
			if (nameLower === q) matches.push({ entry: f, score: 0 });
			else if (nameLower.startsWith(q)) matches.push({ entry: f, score: 1 });
			else if (nameLower.includes(q)) matches.push({ entry: f, score: 2 });
			else if (relLower.includes(q)) matches.push({ entry: f, score: 3 });
		}
		matches.sort((a, b) => a.score - b.score || a.entry.relativePath.localeCompare(b.entry.relativePath));
		return matches.slice(0, 80).map((m) => m.entry);
	}, [files, query]);

	useEffect(() => {
		setSelectedIdx(0);
	}, [query]);

	const pick = (idx: number) => {
		const entry = filtered[idx];
		if (!entry) return;
		onOpenFile(entry);
		onClose();
	};

	return (
		<div
			className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-20"
			onClick={onClose}
			data-testid="quick-open-modal"
		>
			<div
				className="w-full max-w-xl overflow-hidden rounded-lg border border-[#283042] bg-[#151922] shadow-2xl"
				onClick={(e) => e.stopPropagation()}
			>
				<div className="flex items-center gap-2 border-b border-[#283042] px-3 py-2.5">
					<Search size={14} className="text-[#8b95a7]" />
					<input
						ref={inputRef}
						data-testid="quick-open-input"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape") onClose();
							else if (e.key === "ArrowDown") {
								e.preventDefault();
								setSelectedIdx((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)));
							} else if (e.key === "ArrowUp") {
								e.preventDefault();
								setSelectedIdx((i) => Math.max(0, i - 1));
							} else if (e.key === "Enter") {
								e.preventDefault();
								pick(selectedIdx);
							}
						}}
						placeholder={workspace ? `Open file in ${workspace.name}...` : "No active workspace"}
						className="flex-1 bg-transparent text-xs text-[#e6e9ef] outline-none placeholder:text-[#647084]"
					/>
					<button type="button" onClick={onClose} className="rounded p-1 text-[#8b95a7] hover:bg-[#1c2230]">
						<X size={13} />
					</button>
				</div>

				<div className="max-h-80 overflow-y-auto p-1.5 text-xs">
					{loading && <div className="p-3 text-center text-[#8b95a7]">Indexing workspace files...</div>}
					{!loading && !workspace && <div className="p-3 text-center text-[#8b95a7]">Select a task first.</div>}
					{!loading && workspace && filtered.length === 0 && (
						<div className="p-3 text-center text-[#8b95a7]">No matching files.</div>
					)}
					{!loading &&
						filtered.map((entry, idx) => (
							<button
								key={entry.relativePath}
								type="button"
								data-testid={`quick-open-item-${entry.name}`}
								onClick={() => pick(idx)}
								className={`flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left ${
									idx === selectedIdx ? "bg-sky-500/20 text-[#f3f6fb]" : "text-[#c3cad6] hover:bg-[#1c2230]"
								}`}
							>
								{entry.kind === "code" ? (
									<FileCode2 size={13} className="shrink-0 text-sky-400" />
								) : (
									<FileText size={13} className="shrink-0 text-emerald-400" />
								)}
								<span className="min-w-0 flex-1 truncate font-mono text-[11px]">{entry.relativePath}</span>
								<span className="shrink-0 rounded bg-[#0f1115] px-1.5 py-0.5 text-[9px] text-[#8b95a7]">
									{entry.kind}
								</span>
							</button>
						))}
				</div>

				{truncated && (
					<div className="border-t border-[#283042] px-3 py-1 text-[10px] text-amber-300">
						Listing capped at 20,000 files; narrow your query.
					</div>
				)}
			</div>
		</div>
	);
}
