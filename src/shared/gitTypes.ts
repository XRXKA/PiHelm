/**
 * Read-only Git review contracts shared across main, preload, and renderer.
 */

export type GitDiffScope = "all" | "unstaged" | "staged" | "committed";

export type GitFileStatusKind =
	| "added"
	| "modified"
	| "deleted"
	| "renamed"
	| "copied"
	| "untracked"
	| "conflict"
	| "type_changed";

export interface GitChangedFile {
	path: string;
	oldPath?: string;
	stagedStatus?: GitFileStatusKind;
	unstagedStatus?: GitFileStatusKind;
	committedStatus?: GitFileStatusKind;
	isBinary?: boolean;
	isConflict?: boolean;
	/** True when this file was already dirty before the task started. */
	preExisting?: boolean;
	additions?: number;
	deletions?: number;
}

export interface GitCommitSummary {
	hash: string;
	shortHash: string;
	subject: string;
	author: string;
	date: string;
}

export interface GitWorkspaceSummary {
	workspaceId: string;
	isGitRepo: boolean;
	state: "clean" | "dirty" | "non_git" | "error";
	branch?: string;
	head?: string;
	initialHead?: string;
	baselineUnreachable: boolean;
	counts: {
		all: number;
		unstaged: number;
		staged: number;
		committed: number;
		untracked: number;
		conflicts: number;
		preExisting: number;
	};
	files: Record<GitDiffScope, GitChangedFile[]>;
	commits: GitCommitSummary[];
	error?: string;
	computedAt: string;
}

export interface GitFileDiffResult {
	workspaceId: string;
	scope: GitDiffScope;
	path: string;
	oldPath?: string;
	state: "ok" | "clean" | "binary" | "truncated" | "error";
	patch: string;
	truncated: boolean;
	byteLength: number;
	additions: number;
	deletions: number;
	error?: string;
}

export interface GitBranchListResult {
	ok: boolean;
	currentBranch?: string;
	head?: string;
	branches: string[];
	standaloneCloneRequired: boolean;
	error?: string;
}
