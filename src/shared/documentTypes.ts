/**
 * Typed domain contracts for M4 unified readers (code, Markdown, Word `.docx`)
 * and cancellable workspace/session search (PH-07).
 */

export type DocumentKind = "code" | "markdown" | "docx" | "legacy-doc" | "binary";

export interface WorkspaceFileEntry {
	relativePath: string;
	name: string;
	ext: string;
	size: number;
	mtimeMs: number;
	kind: DocumentKind;
}

export interface WorkspaceFileListResult {
	workspaceId: string;
	files: WorkspaceFileEntry[];
	totalFiles: number;
	truncated: boolean;
	skippedIgnored: number;
	version: string;
}

export interface DocumentReadResult {
	workspaceId: string;
	relativePath: string;
	fileVersion: string;
	kind: DocumentKind;
	size: number;
	truncated: boolean;
	totalBytes: number;
	content?: string;
	encoding?: "utf8";
	isLegacyDoc?: boolean;
	error?: string;
}

export interface DocxOutlineItem {
	id: string;
	level: number;
	text: string;
	paragraphIndex: number;
}

export interface DocxHeadingBlock {
	type: "heading";
	id: string;
	level: number;
	text: string;
	paragraphIndex: number;
	numbering?: string;
}

export interface DocxParagraphBlock {
	type: "paragraph";
	id: string;
	text: string;
	paragraphIndex: number;
	numbering?: string;
	isCodeLike?: boolean;
}

export interface DocxTableCell {
	colIndex: number;
	text: string;
}

export interface DocxTableRow {
	rowIndex: number;
	cells: DocxTableCell[];
}

export interface DocxTableBlock {
	type: "table";
	id: string;
	tableIndex: number;
	rows: DocxTableRow[];
}

export type DocxBlock = DocxHeadingBlock | DocxParagraphBlock | DocxTableBlock;

export interface DocxParseStats {
	paragraphCount: number;
	tableCount: number;
	entryCount: number;
	uncompressedBytes: number;
	parseMs: number;
}

export interface ParsedDocxDocument {
	workspaceId: string;
	relativePath: string;
	fileVersion: string;
	size: number;
	blocks: DocxBlock[];
	outline: DocxOutlineItem[];
	stats: DocxParseStats;
	truncated: boolean;
	error?: string;
}

export interface DocxBinaryResult {
	workspaceId: string;
	relativePath: string;
	fileVersion: string;
	size: number;
	base64?: string;
	error?: string;
}

export type SearchScope = "workspace" | "sessions" | "all";

export interface SearchMatchHit {
	hitId: string;
	workspaceId: string;
	relativePath: string;
	fileVersion: string;
	kind: "code" | "markdown" | "docx" | "session";
	snippet: string;
	matchStart: number;
	matchLength: number;
	line?: number;
	column?: number;
	headingId?: string;
	headingText?: string;
	paragraphIndex?: number;
	tableIndex?: number;
	rowIndex?: number;
	colIndex?: number;
	sessionId?: string;
	sessionTitle?: string;
}

export interface WorkspaceSearchStats {
	scannedFiles: number;
	scannedBytes: number;
	skippedBinary: number;
	skippedOversized: number;
	skippedIgnored: number;
	docxErrors: number;
	truncated: boolean;
	durationMs: number;
}

export interface WorkspaceSearchRequest {
	searchId: string;
	workspaceId: string;
	query: string;
	scope?: SearchScope;
	caseSensitive?: boolean;
	maxHits?: number;
	maxHitsPerFile?: number;
}

export interface WorkspaceSearchResult {
	searchId: string;
	workspaceId: string;
	query: string;
	cancelled: boolean;
	hits: SearchMatchHit[];
	stats: WorkspaceSearchStats;
	warnings: string[];
	error?: string;
}
