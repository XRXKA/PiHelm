import { stat } from "node:fs/promises";
import { join } from "node:path";
import type {
	SearchMatchHit,
	WorkspaceSearchRequest,
	WorkspaceSearchResult,
	WorkspaceSearchStats,
} from "../../shared/documentTypes";
import { readPiSessionHistory } from "../sessions/SessionHistoryReader";
import type { SessionStore } from "../sessions/SessionStore";
import type { WorkspaceFileService } from "./WorkspaceFileService";
import { WorkspaceSearchIndex, type SearchIndexStats } from "./WorkspaceSearchIndex";

const DEFAULT_MAX_HITS = 200;
const DEFAULT_MAX_HITS_PER_FILE = 5;
const MAX_SESSION_CACHE_BYTES = 64 * 1024 * 1024;

function escapeRegExp(raw: string): string {
	return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CachedSessionHistory {
	sessionFile: string;
	size: number;
	mtimeMs: number;
	/** Lean single-copy text storage (no duplicate lowerText) doubles effective cache capacity. */
	entries: Array<{ idx: number; text: string }>;
	byteLength: number;
}

function buildLineSnippet(line: string, matchIdx: number, matchLen: number): { snippet: string; matchStart: number } {
	const radius = 64;
	const start = Math.max(0, matchIdx - radius);
	const end = Math.min(line.length, matchIdx + matchLen + radius);
	const prefix = start > 0 ? "…" : "";
	const suffix = end < line.length ? "…" : "";
	return {
		snippet: `${prefix}${line.slice(start, end)}${suffix}`,
		matchStart: prefix.length + (matchIdx - start),
	};
}

/**
 * Cancellable workspace search unifying code, Markdown (with heading anchors),
 * Word `.docx` (cross-style coalesced text + table coordinates), and Pi sessions.
 * Uses `WorkspaceSearchIndex` for incremental full-text search with automatic
 * rename/create/delete detection in both Git and non-Git workspaces (PH-07 / P1-20).
 */
export class WorkspaceSearchService {
	private readonly inflight = new Map<string, AbortController>();
	private readonly index: WorkspaceSearchIndex;
	private readonly sessionCache = new Map<string, CachedSessionHistory>();
	private sessionCacheBytes = 0;

	constructor(
		private readonly fileService: WorkspaceFileService,
		private readonly sessionStore: SessionStore,
	) {
		this.index = new WorkspaceSearchIndex(fileService);
	}

	getIndexStats(): SearchIndexStats {
		return this.index.getStats();
	}

	private async loadSessionEntries(
		sessionId: string,
		sessionFile: string,
		cwd: string,
	): Promise<Array<{ idx: number; text: string }> | null> {
		let st;
		try {
			st = await stat(sessionFile);
		} catch {
			return null;
		}
		const mtimeMs = Math.trunc(st.mtimeMs);
		const cached = this.sessionCache.get(sessionId);
		if (cached && cached.sessionFile === sessionFile && cached.size === st.size && cached.mtimeMs === mtimeMs) {
			// Touch LRU
			this.sessionCache.delete(sessionId);
			this.sessionCache.set(sessionId, cached);
			return cached.entries;
		}
		if (cached) {
			this.sessionCacheBytes = Math.max(0, this.sessionCacheBytes - cached.byteLength);
			this.sessionCache.delete(sessionId);
		}
		const hist = await readPiSessionHistory(sessionFile, cwd);
		if (!hist.ok) return null;
		let byteLength = 0;
		const entries = hist.messages.map((m, idx) => {
			const clean = m.text.replace(/\r?\n/g, " ");
			byteLength += clean.length * 2;
			return { idx, text: clean };
		});
		if (byteLength <= MAX_SESSION_CACHE_BYTES) {
			while (this.sessionCache.size > 0 && this.sessionCacheBytes + byteLength > MAX_SESSION_CACHE_BYTES) {
				const oldestKey = this.sessionCache.keys().next().value as string | undefined;
				if (!oldestKey) break;
				const old = this.sessionCache.get(oldestKey);
				this.sessionCache.delete(oldestKey);
				if (old) this.sessionCacheBytes = Math.max(0, this.sessionCacheBytes - old.byteLength);
			}
			this.sessionCache.set(sessionId, { sessionFile, size: st.size, mtimeMs, entries, byteLength });
			this.sessionCacheBytes += byteLength;
		}
		return entries;
	}

	cancel(searchId: string): boolean {
		const controller = this.inflight.get(searchId);
		if (!controller) return false;
		controller.abort();
		this.inflight.delete(searchId);
		return true;
	}

	invalidateWorkspace(workspaceId: string): void {
		this.fileService.invalidateWorkspace(workspaceId);
		this.index.markDirty(workspaceId);
	}

	async search(req: WorkspaceSearchRequest): Promise<WorkspaceSearchResult> {
		const startedAt = Date.now();
		const query = req.query;
		const scope = req.scope ?? "workspace";
		const caseSensitive = Boolean(req.caseSensitive);
		const maxHits = req.maxHits ?? DEFAULT_MAX_HITS;
		const maxHitsPerFile = req.maxHitsPerFile ?? DEFAULT_MAX_HITS_PER_FILE;
		const needle = caseSensitive ? query : query.toLowerCase();

		// Abort any previous search reusing the same searchId.
		this.cancel(req.searchId);
		const controller = new AbortController();
		this.inflight.set(req.searchId, controller);
		const { signal } = controller;

		const stats: WorkspaceSearchStats = {
			scannedFiles: 0,
			scannedBytes: 0,
			skippedBinary: 0,
			skippedOversized: 0,
			skippedIgnored: 0,
			docxErrors: 0,
			truncated: false,
			durationMs: 0,
		};
		const hits: SearchMatchHit[] = [];
		const warnings: string[] = [];

		try {
			if (scope === "workspace" || scope === "all") {
				const indexedHits = await this.index.search(req.workspaceId, query, {
					caseSensitive,
					maxHits,
					maxHitsPerFile,
					signal,
					stats,
					warnings,
				});
				if (signal.aborted) {
					return this.buildResult(req, true, [], stats, warnings, startedAt);
				}
				hits.push(...indexedHits);
			}

			if ((scope === "sessions" || scope === "all") && !signal.aborted && hits.length < maxHits) {
				const allSessions = this.sessionStore
					.listAll()
					.sessions.filter((s) => s.workspaceId === req.workspaceId);
				for (const sess of allSessions) {
					if (signal.aborted || hits.length >= maxHits) break;
					let sessHits = 0;
					const titleHay = caseSensitive ? sess.title : sess.title.toLowerCase();
					const titleIdx = titleHay.indexOf(needle);
					if (titleIdx >= 0) {
						hits.push({
							hitId: `session:${sess.id}:title`,
							workspaceId: req.workspaceId,
							relativePath: sess.title,
							fileVersion: sess.updatedAt,
							kind: "session",
							snippet: sess.title,
							matchStart: titleIdx,
							matchLength: needle.length,
							sessionId: sess.id,
							sessionTitle: sess.title,
						});
						sessHits += 1;
					}
					if (sess.sessionFile && sessHits < maxHitsPerFile && hits.length < maxHits) {
						const entries = await this.loadSessionEntries(sess.id, sess.sessionFile, sess.cwd);
						if (entries) {
							const ciRegex = caseSensitive ? null : new RegExp(escapeRegExp(query), "i");
							for (let eIdx = 0; eIdx < entries.length; eIdx += 1) {
								if (sessHits >= maxHitsPerFile || hits.length >= maxHits) break;
								const entry = entries[eIdx];
								const idx = ciRegex ? entry.text.search(ciRegex) : entry.text.indexOf(needle);
								if (idx >= 0) {
									const { snippet, matchStart } = buildLineSnippet(entry.text, idx, needle.length);
									hits.push({
										hitId: `session:${sess.id}:m:${entry.idx}`,
										workspaceId: req.workspaceId,
										relativePath: sess.title,
										fileVersion: sess.updatedAt,
										kind: "session",
										snippet,
										matchStart,
										matchLength: needle.length,
										sessionId: sess.id,
										sessionTitle: sess.title,
									});
									sessHits += 1;
								}
							}
						}
					}
				}
			}

			if (stats.skippedOversized > 0) {
				warnings.push(`Skipped ${stats.skippedOversized} oversized file(s).`);
			}
			if (stats.skippedBinary > 0) {
				warnings.push(`Skipped ${stats.skippedBinary} binary or legacy .doc file(s).`);
			}
			if (stats.skippedIgnored > 0) {
				warnings.push(`Excluded ${stats.skippedIgnored} ignored file(s)/folder(s).`);
			}
			if (hits.length >= maxHits) {
				stats.truncated = true;
				warnings.push(`Results truncated at ${maxHits} hits.`);
			}

			return this.buildResult(req, signal.aborted, signal.aborted ? [] : hits, stats, warnings, startedAt);
		} catch (error) {
			return {
				searchId: req.searchId,
				workspaceId: req.workspaceId,
				query: req.query,
				cancelled: signal.aborted,
				hits: [],
				stats: { ...stats, durationMs: Date.now() - startedAt },
				warnings,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			if (this.inflight.get(req.searchId) === controller) {
				this.inflight.delete(req.searchId);
			}
		}
	}

	private buildResult(
		req: WorkspaceSearchRequest,
		cancelled: boolean,
		hits: SearchMatchHit[],
		stats: WorkspaceSearchStats,
		warnings: string[],
		startedAt: number,
	): WorkspaceSearchResult {
		return {
			searchId: req.searchId,
			workspaceId: req.workspaceId,
			query: req.query,
			cancelled,
			hits,
			stats: { ...stats, durationMs: Date.now() - startedAt },
			warnings,
		};
	}
}

export function resolveJoinForTest(a: string, b: string): string {
	return join(a, b);
}
