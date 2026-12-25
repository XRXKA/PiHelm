import { useEffect, useRef, useState } from "react";
import { ArrowLeft, AlertTriangle, FileCode2, FileDiff } from "lucide-react";
import type { GitFileDiffResult } from "@shared/gitTypes";
import type { WorkspaceRecord } from "@shared/identity";
import type { SelectedDiffTarget } from "../atoms/workbenchAtoms";

interface DiffViewerPanelProps {
	sessionId: string;
	workspace: WorkspaceRecord;
	baselineHead?: string;
	target: SelectedDiffTarget;
	refreshVersion?: number;
	onBackToSession: () => void;
	onOpenFile?: (relativePath: string) => void;
}

function lineClass(line: string): string {
	if (line.startsWith("@@")) return "bg-sky-500/10 text-sky-300";
	if (line.startsWith("+++") || line.startsWith("---")) return "text-slate-400";
	if (line.startsWith("+")) return "bg-emerald-500/10 text-emerald-200";
	if (line.startsWith("-")) return "bg-rose-500/10 text-rose-200";
	return "text-[#c3cad6]";
}

export function DiffViewerPanel({
	sessionId,
	workspace,
	baselineHead,
	target,
	refreshVersion = 0,
	onBackToSession,
	onOpenFile,
}: DiffViewerPanelProps) {
	const [diff, setDiff] = useState<GitFileDiffResult | null>(null);
	const [loading, setLoading] = useState(true);
	const seqRef = useRef(0);
	const targetKeyRef = useRef("");

	useEffect(() => {
		const requestSeq = ++seqRef.current;
		const targetKey = `${sessionId}|${workspace.workspaceId}|${baselineHead ?? ""}|${target.scope}|${target.path}|${target.oldPath ?? ""}`;
		const sameTarget = targetKeyRef.current === targetKey;
		targetKeyRef.current = targetKey;
		// P1-11: keep existing diff visible while refreshing the same file to avoid flicker.
		if (!sameTarget) {
			setLoading(true);
			setDiff(null);
		}

		const load = async () => {
			const res = await window.pihelm.gitGetFileDiff({
				workspaceId: workspace.workspaceId,
				scope: target.scope,
				path: target.path,
				oldPath: target.oldPath,
				baselineHead,
			});
			// Guard against stale late responses after switching sessions/workspaces/files.
			if (seqRef.current !== requestSeq) return;
			if (res.ok && res.data) {
				setDiff(res.data);
			} else {
				setDiff({
					workspaceId: workspace.workspaceId,
					scope: target.scope,
					path: target.path,
					state: "error",
					patch: "",
					truncated: false,
					byteLength: 0,
					additions: 0,
					deletions: 0,
					error: res.error || "Failed to load diff",
				});
			}
			setLoading(false);
		};
		void load();
	}, [sessionId, workspace.workspaceId, baselineHead, target.scope, target.path, target.oldPath, refreshVersion]);

	return (
		<main
			className="flex min-w-0 flex-1 flex-col bg-[#0f1115]"
			data-testid="diff-viewer-panel"
			data-workspace-id={workspace.workspaceId}
			data-diff-path={target.path}
			data-diff-scope={target.scope}
		>
			<header className="flex items-center justify-between border-b border-[#283042] bg-[#151922] px-4 py-2.5">
				<div className="flex min-w-0 items-center gap-2.5">
					<button
						type="button"
						data-testid="diff-back-to-session-btn"
						onClick={onBackToSession}
						className="flex items-center gap-1 rounded border border-[#283042] bg-[#1c2230] px-2 py-1 text-xs text-[#e6e9ef] hover:bg-[#252d40]"
					>
						<ArrowLeft size={12} />
						Session
					</button>
					<FileDiff size={14} className="shrink-0 text-sky-400" />
					<div className="min-w-0">
						<div className="truncate font-mono text-xs font-medium text-[#e6e9ef]">{target.path}</div>
						<div className="truncate text-[10px] text-[#8b95a7]">
							{workspace.name} · scope: {target.scope}
							{target.oldPath ? ` · from ${target.oldPath}` : ""}
						</div>
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-2">
					{diff && (diff.state === "ok" || diff.state === "truncated") && (
						<div className="flex items-center gap-2 font-mono text-[11px]">
							<span className="text-emerald-400">+{diff.additions}</span>
							<span className="text-rose-400">-{diff.deletions}</span>
						</div>
					)}
					{onOpenFile && (
						<button
							type="button"
							data-testid="diff-open-file-btn"
							onClick={() => onOpenFile(target.path)}
							className="flex items-center gap-1 rounded border border-[#283042] bg-[#1c2230] px-2 py-1 text-[11px] text-[#e6e9ef] hover:bg-[#252d40]"
						>
							<FileCode2 size={12} />
							Open File
						</button>
					)}
				</div>
			</header>

			<div className="flex-1 overflow-auto p-3 font-mono text-xs" data-testid="diff-viewer-content">
				{loading && <div className="p-4 text-[#8b95a7]">Loading read-only diff...</div>}

				{!loading && diff?.state === "error" && (
					<div className="rounded border border-rose-500/40 bg-rose-500/10 p-3 text-rose-200">
						<div className="mb-1 flex items-center gap-1.5 font-semibold">
							<AlertTriangle size={13} />
							Failed to read diff
						</div>
						<div className="text-[11px]">{diff.error}</div>
					</div>
				)}

				{!loading && diff?.state === "clean" && (
					<div className="rounded border border-dashed border-[#283042] p-4 text-[#8b95a7]">
						No differences for <span className="text-[#e6e9ef]">{target.path}</span> in scope <span className="text-[#e6e9ef]">{target.scope}</span>.
					</div>
				)}

				{!loading && diff?.state === "binary" && (
					<div className="rounded border border-[#283042] bg-[#151922] p-4 text-[#8b95a7]">
						Binary file cannot be rendered as text diff ({diff.byteLength} bytes).
					</div>
				)}

				{!loading && diff && (diff.state === "ok" || diff.state === "truncated") && (
					<div className="space-y-2">
						{diff.truncated && (
							<div
								data-testid="diff-truncated-banner"
								className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-200"
							>
								Diff output truncated ({diff.byteLength} bytes total). Showing first 256 KiB.
							</div>
						)}
						<div className="overflow-x-auto rounded border border-[#283042] bg-[#12151d]">
							{diff.patch.split(/\r?\n/).map((line, idx) => (
								<div key={idx} className={`whitespace-pre px-3 py-0.5 leading-5 ${lineClass(line)}`}>
									{line || " "}
								</div>
							))}
						</div>
					</div>
				)}
			</div>
		</main>
	);
}
