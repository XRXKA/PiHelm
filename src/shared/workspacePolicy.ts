/**
 * Workspace naming, branch validation, and standalone-clone policy helpers.
 *
 * `worktreeSlugify` adapted from PiDeck (`da612db88`, `src/shared/worktreeSlug.ts`).
 * `usesStandaloneClonePolicy` / `sanitizeBranchInput` adapted from PiDeck (`da612db88`, `src/renderer/src/utils/botGroups.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 */

const STANDALONE_CLONE_REPO_RE = /^(ext-docs|ason-cli)(-|$)/i;

/**
 * Determine whether a repository must use a standalone local clone
 * (`git clone --reference-if-able`) instead of a Git worktree.
 * Never silently downgrade these repositories to `worktree`.
 */
export function usesStandaloneClonePolicy(target: { name?: string; path?: string } | undefined): boolean {
	if (!target) return false;
	const name = (target.name ?? "").trim();
	if (name && STANDALONE_CLONE_REPO_RE.test(name)) return true;
	const normalizedPath = (target.path ?? "").trim().replace(/[\\/]+$/, "");
	const base = normalizedPath.split(/[\\/]/).pop() ?? "";
	return base.length > 0 && STANDALONE_CLONE_REPO_RE.test(base);
}

/**
 * Convert a branch or workspace label into a safe Git worktree directory/branch slug.
 * Preserves Unicode letters/digits plus `.` `_` `-`; strips git-invalid patterns.
 */
export function worktreeSlugify(input: string): string {
	return (
		input
			.trim()
			.replace(/[^\p{L}\p{N}._-]+/gu, "-")
			.replace(/^-+|-+$/g, "")
			.replace(/^\.+|\.+$/g, "")
			.replace(/\.{2,}/g, ".")
			.replace(/\.lock$/, "-lock")
			.replace(/^-+|-+$/g, "") || "workspace"
	);
}

/**
 * Validate and normalize a user-supplied Git branch name (preserves `/`, e.g. `bugfix/ASON-750`).
 * Returns `fallback` when invalid.
 */
export function sanitizeBranchInput(raw: string, fallback = ""): string {
	const trimmed = raw.trim();
	if (!trimmed) return fallback;
	const isValidBranchName = (value: string): boolean => {
		if (!value || value === "@" || value.startsWith("-") || value.startsWith("/") || value.endsWith("/") || value.endsWith(".")) {
			return false;
		}
		if (/^(?:HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_HEAD)$/.test(value)) {
			return false;
		}
		if (/\s|\.\.|@\{|[\x00-\x1f\x7f~^:?*[\\]/.test(value)) {
			return false;
		}
		return value
			.split("/")
			.every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
	};
	if (!isValidBranchName(trimmed)) return fallback;
	const truncated = trimmed.slice(0, 120);
	return isValidBranchName(truncated) ? truncated : fallback;
}
