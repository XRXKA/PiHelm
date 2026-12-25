import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, ExternalLink, FileCode2, FileText } from "lucide-react";
import type { DocumentReadResult, ParsedDocxDocument } from "@shared/documentTypes";
import type { WorkspaceRecord } from "@shared/identity";
import type { ActiveDocumentTarget, DocumentViewState } from "../atoms/workbenchAtoms";
import { CodeReaderPanel } from "./CodeReaderPanel";
import { MarkdownReaderPanel } from "./MarkdownReaderPanel";
import { DocxReaderPanel } from "./DocxReaderPanel";

interface DocumentViewerPanelProps {
	sessionId: string;
	workspace: WorkspaceRecord;
	target: ActiveDocumentTarget;
	refreshVersion?: number;
	savedViewState?: DocumentViewState;
	onSaveViewState: (key: string, patch: Partial<DocumentViewState>) => void;
	onBackToSession: () => void;
}

export function DocumentViewerPanel({
	sessionId,
	workspace,
	target,
	refreshVersion = 0,
	savedViewState,
	onSaveViewState,
	onBackToSession,
}: DocumentViewerPanelProps) {
	const [docResult, setDocResult] = useState<DocumentReadResult | null>(null);
	const [parsedDocx, setParsedDocx] = useState<ParsedDocxDocument | null>(null);
	const [loading, setLoading] = useState(true);
	const seqRef = useRef(0);
	const viewKey = `${sessionId}::${workspace.workspaceId}::${target.relativePath}`;

	useEffect(() => {
		const reqSeq = ++seqRef.current;
		const isSameFile = docResult?.relativePath === target.relativePath && docResult?.workspaceId === workspace.workspaceId;
		if (!isSameFile) {
			setLoading(true);
			setDocResult(null);
			setParsedDocx(null);
		}

		const load = async () => {
			const res = await window.pihelm.docsReadFile(workspace.workspaceId, target.relativePath);
			if (seqRef.current !== reqSeq) return;
			if (!res.ok || !res.data) {
				setDocResult({
					workspaceId: workspace.workspaceId,
					relativePath: target.relativePath,
					fileVersion: "error",
					kind: "binary",
					size: 0,
					truncated: false,
					totalBytes: 0,
					error: res.error || "Failed to read document",
				});
				setLoading(false);
				return;
			}
			setDocResult(res.data);
			if (res.data.kind === "docx") {
				const parsedRes = await window.pihelm.docsReadDocx(workspace.workspaceId, target.relativePath);
				if (seqRef.current !== reqSeq) return;
				if (parsedRes.ok && parsedRes.data) {
					setParsedDocx(parsedRes.data);
				}
			}
			setLoading(false);
		};
		void load();
	}, [workspace.workspaceId, target.relativePath, refreshVersion]);

	const isLoadedForTarget =
		!loading &&
		Boolean(docResult) &&
		docResult!.workspaceId === workspace.workspaceId &&
		docResult!.relativePath === target.relativePath;

	const hasJumpTarget = Boolean(
		target.line ||
			target.headingId ||
			target.paragraphIndex !== undefined ||
			target.tableIndex !== undefined,
	);
	const hasUnconsumedJump = Boolean(
		hasJumpTarget && target.openNonce && target.openNonce !== savedViewState?.lastConsumedJumpNonce,
	);
	const effectiveTargetLine = hasUnconsumedJump ? target.line : undefined;
	const effectiveTargetColumn = hasUnconsumedJump ? target.column : undefined;
	const effectiveTargetHeadingId = hasUnconsumedJump ? target.headingId : undefined;
	const effectiveJumpNonce = hasUnconsumedJump ? target.openNonce : undefined;
	const initialQuery = hasUnconsumedJump
		? (target.highlightQuery ?? "")
		: (savedViewState?.inDocQuery ?? "");
	const handleJumpConsumed = (nonce: number) => {
		onSaveViewState(viewKey, { lastConsumedJumpNonce: nonce });
	};

	return (
		<main
			className="flex min-w-0 flex-1 flex-col bg-[#0f1115]"
			data-testid="document-viewer-panel"
			data-doc-path={target.relativePath}
			data-workspace-id={workspace.workspaceId}
		>
			<header className="flex items-center justify-between gap-2 border-b border-[#283042] bg-[#151922] px-4 py-2">
				<div className="flex min-w-0 items-center gap-2.5">
					<button
						type="button"
						data-testid="doc-back-to-session-btn"
						onClick={onBackToSession}
						className="flex shrink-0 items-center gap-1 rounded border border-[#283042] bg-[#1c2230] px-2 py-1 text-xs text-[#e6e9ef] hover:bg-[#252d40]"
					>
						<ArrowLeft size={12} />
						Session
					</button>
					{docResult?.kind === "code" ? (
						<FileCode2 size={14} className="shrink-0 text-sky-400" />
					) : (
						<FileText size={14} className="shrink-0 text-emerald-400" />
					)}
					<div className="min-w-0">
						<div className="truncate font-mono text-xs font-medium text-[#e6e9ef]">
							{target.relativePath}
						</div>
						<div className="truncate text-[10px] text-[#8b95a7]">
							{workspace.name}
							{docResult && docResult.size > 0 ? ` · ${docResult.size.toLocaleString()} B` : ""}
							{docResult && docResult.fileVersion !== "error" ? ` · v${docResult.fileVersion}` : ""}
						</div>
					</div>
				</div>
				<button
					type="button"
					onClick={() => void window.pihelm.docsOpenExternal(workspace.workspaceId, target.relativePath)}
					className="flex shrink-0 items-center gap-1 rounded border border-[#283042] px-2 py-1 text-[11px] text-[#c3cad6] hover:bg-[#1c2230]"
					title="Open file in system default app"
				>
					<ExternalLink size={11} />
					External
				</button>
			</header>

			{!isLoadedForTarget && (
				<div className="flex flex-1 items-center justify-center text-xs text-[#8b95a7]">
					Loading document...
				</div>
			)}

			{isLoadedForTarget && docResult?.error && (
				<div className="m-4 rounded border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
					<div className="mb-1 flex items-center gap-1.5 font-semibold">
						<AlertTriangle size={13} />
						Unable to open file
					</div>
					<div>{docResult.error}</div>
				</div>
			)}

			{isLoadedForTarget && !docResult?.error && docResult?.kind === "code" && (
				<CodeReaderPanel
					key={workspace.workspaceId}
					workspaceId={workspace.workspaceId}
					relativePath={docResult.relativePath}
					content={docResult.content ?? ""}
					truncated={docResult.truncated}
					totalBytes={docResult.totalBytes}
					targetLine={effectiveTargetLine}
					targetColumn={effectiveTargetColumn}
					openNonce={target.openNonce}
					jumpNonce={effectiveJumpNonce}
					initialQuery={initialQuery}
					initialScrollTop={savedViewState?.scrollTop ?? 0}
					onQueryChange={(q) => onSaveViewState(viewKey, { inDocQuery: q })}
					onScrollChange={(scrollTop) => onSaveViewState(viewKey, { scrollTop })}
					onJumpConsumed={handleJumpConsumed}
				/>
			)}

			{isLoadedForTarget && !docResult?.error && docResult?.kind === "markdown" && (
				<MarkdownReaderPanel
					key={viewKey}
					content={docResult.content ?? ""}
					targetLine={effectiveTargetLine}
					targetHeadingId={effectiveTargetHeadingId}
					openNonce={target.openNonce}
					jumpNonce={effectiveJumpNonce}
					initialQuery={initialQuery}
					initialScrollTop={savedViewState?.scrollTop ?? 0}
					initialAnchorBlockIdx={savedViewState?.anchorBlockIdx}
					initialAnchorOffset={savedViewState?.anchorOffset}
					initialVisibleCount={savedViewState?.visibleCount}
					onQueryChange={(q) => onSaveViewState(viewKey, { inDocQuery: q })}
					onScrollChange={(scrollTop) => onSaveViewState(viewKey, { scrollTop })}
					onSaveAnchorState={(patch) => onSaveViewState(viewKey, patch)}
					onJumpConsumed={handleJumpConsumed}
				/>
			)}

			{isLoadedForTarget && !docResult?.error && (docResult?.kind === "docx" || docResult?.kind === "legacy-doc") && (
				<DocxReaderPanel
					key={`${viewKey}:${effectiveJumpNonce ?? 0}`}
					workspaceId={workspace.workspaceId}
					relativePath={docResult.relativePath}
					isLegacyDoc={docResult.kind === "legacy-doc"}
					parsedDoc={parsedDocx}
					targetParagraphIndex={hasUnconsumedJump ? target.paragraphIndex : undefined}
					targetTableIndex={hasUnconsumedJump ? target.tableIndex : undefined}
					targetRowIndex={hasUnconsumedJump ? target.rowIndex : undefined}
					targetColIndex={hasUnconsumedJump ? target.colIndex : undefined}
					targetHeadingId={effectiveTargetHeadingId}
					initialMode={savedViewState?.docxMode ?? "fast"}
					initialQuery={initialQuery}
					initialScrollTop={savedViewState?.scrollTop ?? 0}
					onModeChange={(docxMode) => onSaveViewState(viewKey, { docxMode })}
					onQueryChange={(q) => onSaveViewState(viewKey, { inDocQuery: q })}
					onScrollChange={(scrollTop) => onSaveViewState(viewKey, { scrollTop })}
				/>
			)}

			{isLoadedForTarget && !docResult?.error && docResult?.kind === "binary" && (
				<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-[#8b95a7]">
					<div>Binary file cannot be rendered inline ({docResult.size.toLocaleString()} bytes).</div>
					<button
						type="button"
						onClick={() => void window.pihelm.docsOpenExternal(workspace.workspaceId, docResult.relativePath)}
						className="flex items-center gap-1 rounded border border-[#283042] px-3 py-1.5 text-[#e6e9ef] hover:bg-[#1c2230]"
					>
						<ExternalLink size={12} />
						Open Externally
					</button>
				</div>
			)}
		</main>
	);
}
