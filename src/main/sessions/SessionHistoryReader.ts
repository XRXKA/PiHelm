import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ChatMessage } from "../../shared/identity";

/**
 * Read-only loader for Pi native JSONL session files.
 * Never mutates or rewrites PiDeck/Pi session history.
 */

export interface ReadSessionHistoryResult {
	ok: boolean;
	messages: ChatMessage[];
	headerCwd?: string;
	sessionId?: string;
	error?: string;
}

function samePath(a: string, b: string): boolean {
	const na = resolve(a);
	const nb = resolve(b);
	return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") {
			parts.push(b.text);
		}
	}
	return parts.join("");
}

export async function readPiSessionHistory(
	sessionFile: string | undefined,
	expectedCwd: string,
): Promise<ReadSessionHistoryResult> {
	if (!sessionFile || !existsSync(sessionFile)) {
		return { ok: true, messages: [] };
	}

	let raw: string;
	try {
		raw = await readFile(sessionFile, "utf8");
	} catch (error) {
		return {
			ok: false,
			messages: [],
			error: error instanceof Error ? error.message : String(error),
		};
	}

	const messages: ChatMessage[] = [];
	let headerCwd: string | undefined;
	let sessionId: string | undefined;

	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (entry.type === "session") {
			if (typeof entry.id === "string") sessionId = entry.id;
			if (typeof entry.cwd === "string") {
				headerCwd = entry.cwd;
				if (!samePath(entry.cwd, expectedCwd)) {
					return {
						ok: false,
						messages: [],
						headerCwd,
						sessionId,
						error: `Session file cwd mismatch: file=${entry.cwd}, workspace=${expectedCwd}`,
					};
				}
			}
			continue;
		}
		if (entry.type === "message" && entry.message && typeof entry.message === "object") {
			const msg = entry.message as Record<string, unknown>;
			const role = msg.role;
			if (role !== "user" && role !== "assistant" && role !== "system") continue;
			const text = extractTextFromContent(msg.content);
			messages.push({
				id: typeof entry.id === "string" ? entry.id : typeof msg.id === "string" ? msg.id : `msg-${messages.length + 1}`,
				role,
				text,
				timestamp: typeof entry.timestamp === "string" ? entry.timestamp : new Date().toISOString(),
			});
		}
	}

	return { ok: true, messages, headerCwd, sessionId };
}
