import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Windows `.cmd` shim unwrapper adapted from PiDeck (`da612db88`, `src/main/pi/piLocator/piWindowsShim.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 */

export type CmdShimResolution =
	| { kind: "entry"; entry: string; matchedBy: "prefix-relative" | "shim-relative" }
	| { kind: "not-cmd" }
	| { kind: "missing" }
	| { kind: "unreadable" }
	| { kind: "unrecognized" }
	| { kind: "entry-missing"; candidate: string };

function isRunnableNodeEntry(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
	} catch {
		return false;
	}
	if (/\.(?:m?js|cjs)$/i.test(path)) return true;
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buffer = Buffer.alloc(256);
		const read = readSync(fd, buffer, 0, buffer.length, 0);
		return /^#![^\n]*\bnode\b/m.test(buffer.subarray(0, read).toString("utf8"));
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close error
			}
		}
	}
}

export function resolveWindowsCmdShimDetailed(shimPath: string): CmdShimResolution {
	if (!/\.cmd$/i.test(shimPath)) return { kind: "not-cmd" };
	if (!existsSync(shimPath)) return { kind: "missing" };
	let content: string;
	try {
		content = readFileSync(shimPath, "utf8");
	} catch {
		return { kind: "unreadable" };
	}
	const baseDir = dirname(shimPath);
	const execLines = content.split(/\r?\n/).filter((line) => line.includes("%*"));

	for (const line of execLines) {
		const match = /%~?dp0%?\\(node_modules[\\/][^"%\r\n]+\.(?:m?js|cjs))/i.exec(line);
		if (!match) continue;
		const entry = resolve(baseDir, match[1].replace(/\\/g, "/"));
		const rel = relative(baseDir, entry);
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { kind: "entry-missing", candidate: entry };
		return existsSync(entry) ? { kind: "entry", entry, matchedBy: "prefix-relative" } : { kind: "entry-missing", candidate: entry };
	}

	for (const line of execLines) {
		const launcher = /%~?dp0%?\\?(pi-launcher\.(?:m?js|cjs))(?=["\s]|$)/i.exec(line);
		if (!launcher) continue;
		const entry = resolve(baseDir, launcher[1]);
		const rel = relative(baseDir, entry);
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { kind: "entry-missing", candidate: entry };
		return existsSync(entry) ? { kind: "entry", entry, matchedBy: "prefix-relative" } : { kind: "entry-missing", candidate: entry };
	}

	for (const line of execLines) {
		const shimRelative = /%~?dp0%?\\\.\.\\([^"%\r\n]+)/i.exec(line);
		if (!shimRelative) continue;
		const candidate = resolve(baseDir, `../${shimRelative[1].replace(/\\/g, "/")}`);
		if (/[\\/]node_modules[\\/]/i.test(candidate) && isRunnableNodeEntry(candidate)) {
			return { kind: "entry", entry: candidate, matchedBy: "shim-relative" };
		}
		return { kind: "entry-missing", candidate };
	}

	return { kind: "unrecognized" };
}

export function resolveCmdExe(): string {
	const fromEnv = process.env.ComSpec?.trim();
	if (fromEnv && existsSync(fromEnv)) return fromEnv;
	const systemRoot = process.env.SystemRoot?.trim() || process.env.windir?.trim();
	if (systemRoot) {
		const candidate = join(systemRoot, "System32", "cmd.exe");
		if (existsSync(candidate)) return candidate;
	}
	return fromEnv || "cmd.exe";
}

export function needsCmdQuote(value: string): boolean {
	return /[\s&()\[\]{}^=;!'+,`|<>"]/.test(value);
}

export function quoteCmdArgument(value: string): string {
	if (!needsCmdQuote(value)) return value;
	return `"${value.replace(/"/g, '""')}"`;
}
