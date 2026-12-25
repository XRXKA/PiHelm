import type { GitFileStatusKind } from "../../shared/gitTypes";

/**
 * NUL-delimited `git status --porcelain -z` parser adapted from PiDeck (`da612db88`, `src/main/git/gitStatusParser.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 */

export interface ParsedPorcelainEntry {
	path: string;
	oldPath?: string;
	stagedStatus?: GitFileStatusKind;
	unstagedStatus?: GitFileStatusKind;
	isUntracked: boolean;
	isConflict: boolean;
}

function mapCode(code: string): GitFileStatusKind | undefined {
	switch (code) {
		case "A":
			return "added";
		case "M":
			return "modified";
		case "D":
			return "deleted";
		case "R":
			return "renamed";
		case "C":
			return "copied";
		case "T":
			return "type_changed";
		default:
			return undefined;
	}
}

export function parsePorcelainStatusZ(raw: string): ParsedPorcelainEntry[] {
	const entries: ParsedPorcelainEntry[] = [];
	const fields = raw.split("\0").filter(Boolean);

	for (let i = 0; i < fields.length; ) {
		const record = fields[i++];
		if (!record || record.length < 4) continue;
		const x = record[0];
		const y = record[1];
		const path = record.slice(3);
		const needsOldPath = x === "R" || x === "C" || y === "R" || y === "C";
		// In `-z` format rename/copy emits `XY <newPath>\0<oldPath>\0`.
		const oldPath = needsOldPath ? fields[i++] : undefined;

		if (x === "!" && y === "!") continue;

		if (x === "?" && y === "?") {
			entries.push({
				path,
				unstagedStatus: "untracked",
				isUntracked: true,
				isConflict: false,
			});
			continue;
		}

		const isConflict =
			(x === "U" && y === "U") ||
			(x === "A" && y === "A") ||
			(x === "D" && y === "D") ||
			(x === "A" && y === "U") ||
			(x === "U" && y === "A") ||
			(x === "D" && y === "U") ||
			(x === "U" && y === "D");

		if (isConflict) {
			entries.push({
				path,
				stagedStatus: "conflict",
				unstagedStatus: "conflict",
				isUntracked: false,
				isConflict: true,
			});
			continue;
		}

		const stagedStatus = mapCode(x);
		const unstagedStatus = mapCode(y);
		if (!stagedStatus && !unstagedStatus) continue;

		entries.push({
			path,
			...(oldPath ? { oldPath } : {}),
			...(stagedStatus ? { stagedStatus } : {}),
			...(unstagedStatus ? { unstagedStatus } : {}),
			isUntracked: false,
			isConflict: false,
		});
	}

	return entries;
}
