import { readdir, readFile, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { extname, join, relative } from "node:path";
import type { SearchMatchHit, WorkspaceSearchStats } from "../../shared/documentTypes";
import { searchParsedDocx } from "./DocxParser";
import { classifyDocumentKind, type WorkspaceFileService } from "./WorkspaceFileService";

const ALWAYS_SKIP_DIRS = new Set([".git", "node_modules", ".tmp", "dist", "out", "release", "playwright-report", "test-results"]);
const MAX_LIST_FILES = 20_000;
const MAX_TEXT_SCAN_BYTES = 1 * 1024 * 1024;
const MAX_DOCX_SCAN_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_INDEX_TOTAL_BYTES = 48 * 1024 * 1024;
const FILE_IO_CONCURRENCY = 16;
const STAT_CONCURRENCY = 32;
const IMMEDIATE_STAT_FILE_LIMIT = 2_500;
const LARGE_REPO_RE_STAT_INTERVAL_MS = 500;

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
	if (signal.aborted) return Promise.resolve(null);
	return new Promise<T | null>((resolve, reject) => {
		const onAbort = () => {
			resolve(null);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(val) => {
				signal.removeEventListener("abort", onAbort);
				resolve(val);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

function toPosix(rel: string): string {
	return rel.replace(/\\/g, "/");
}

function yieldLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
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

function slugifyHeading(text: string): string {
	return (
		text
			.toLowerCase()
			.trim()
			.replace(/[^\p{L}\p{N}\s-]/gu, "")
			.replace(/\s+/g, "-")
			.slice(0, 64) || "section"
	);
}

async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
	if (items.length === 0) return;
	let cursor = 0;
	const n = Math.min(concurrency, items.length);
	await Promise.all(
		Array.from({ length: n }, async () => {
			while (cursor < items.length) {
				const idx = cursor;
				cursor += 1;
				await worker(items[idx]);
			}
		}),
	);
}

interface CachedFileContent {
	text: string;
	lowerText: string;
	/** Exact UTF-16 estimate for BOTH `text` and `lowerText`. */
	byteLength: number;
}

interface IndexedTextFile {
	relativePath: string;
	absPath: string;
	kind: "code" | "markdown";
	size: number;
	mtimeMs: number;
	fileVersion: string;
	cached: CachedFileContent | null;
}

interface IndexedDocxFile {
	relativePath: string;
	size: number;
	mtimeMs: number;
}

interface WorkspaceIndexState {
	workspaceId: string;
	rootReal: string;
	dirMtimes: Map<string, number>;
	files: Map<string, IndexedTextFile>;
	docxFiles: Map<string, IndexedDocxFile>;
	skippedBinary: number;
	skippedOversized: number;
	skippedIgnored: number;
	truncated: boolean;
	totalBytes: number;
	lastReconciledAt: number;
	dirty: boolean;
}

export interface SearchIndexStats {
	totalCachedBytes: number;
	maxTotalBytes: number;
	workspaceCount: number;
	cachedFileCount: number;
	onDemandFileCount: number;
}

/**
 * M5.2 (`P1-20`, `P1-28`, `P2-01`): Incremental workspace full-text index with:
 * - Strict global AND single-workspace memory budget (default 48 MiB counting BOTH `text` + `lowerText`).
 * - Budget-evicted files remain indexed with `cached: null` and are read on demand during search (100% recall).
 * - Immediate `stat()` freshness check for `<= 1,200`-file non-Git directories (`0 ms` stale window).
 * - Directory `mtimeMs` tracking for instant create/delete/rename detection in Git & non-Git directories.
 */
export class WorkspaceSearchIndex {
	private readonly indexes = new Map<string, WorkspaceIndexState>();
	private readonly inflightBuilds = new Map<string, Promise<WorkspaceIndexState | null>>();
	private readonly dirtyWhileBuilding = new Set<string>();
	private readonly maxTotalBytes: number;
	private totalCachedBytes = 0;

	constructor(
		private readonly fileService: WorkspaceFileService,
		options?: { maxTotalBytes?: number },
	) {
		this.maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_INDEX_TOTAL_BYTES;
	}

	getStats(): SearchIndexStats {
		let cachedFileCount = 0;
		let onDemandFileCount = 0;
		for (const state of this.indexes.values()) {
			for (const f of state.files.values()) {
				if (f.cached) cachedFileCount += 1;
				else onDemandFileCount += 1;
			}
		}
		return {
			totalCachedBytes: this.totalCachedBytes,
			maxTotalBytes: this.maxTotalBytes,
			workspaceCount: this.indexes.size,
			cachedFileCount,
			onDemandFileCount,
		};
	}

	markDirty(workspaceId: string): void {
		const idx = this.indexes.get(workspaceId);
		if (idx) idx.dirty = true;
		if (this.inflightBuilds.has(workspaceId)) {
			this.dirtyWhileBuilding.add(workspaceId);
		}
	}

	removeWorkspace(workspaceId: string): void {
		const idx = this.indexes.get(workspaceId);
		if (!idx) return;
		this.totalCachedBytes = Math.max(0, this.totalCachedBytes - idx.totalBytes);
		this.indexes.delete(workspaceId);
	}

	private dropCachedContent(state: WorkspaceIndexState, entry: IndexedTextFile): void {
		if (!entry.cached) return;
		const freed = entry.cached.byteLength;
		entry.cached = null;
		state.totalBytes = Math.max(0, state.totalBytes - freed);
		this.totalCachedBytes = Math.max(0, this.totalCachedBytes - freed);
	}

	/**
	 * Guarantee `this.totalCachedBytes + incomingBytes <= this.maxTotalBytes` even when
	 * only a single workspace is indexed. Evicts oldest other workspaces first, then drops
	 * largest cached file bodies inside `targetState` (preserving on-demand searchability).
	 */
	private makeRoomFor(protectWorkspaceId: string, targetState: WorkspaceIndexState | null, incomingBytes: number): boolean {
		if (incomingBytes > this.maxTotalBytes) return false;
		while (this.indexes.size > 1 && this.totalCachedBytes + incomingBytes > this.maxTotalBytes) {
			const oldestKey = this.indexes.keys().next().value as string | undefined;
			if (!oldestKey || oldestKey === protectWorkspaceId) {
				// Pick first non-protected workspace
				let victim: string | undefined;
				for (const k of this.indexes.keys()) {
					if (k !== protectWorkspaceId) {
						victim = k;
						break;
					}
				}
				if (!victim) break;
				this.removeWorkspace(victim);
			} else {
				this.removeWorkspace(oldestKey);
			}
		}

		if (this.totalCachedBytes + incomingBytes <= this.maxTotalBytes) return true;
		if (!targetState) return false;

		// Single-workspace eviction: drop largest cached entries first to quickly reclaim budget while keeping small files hot.
		const cachedEntries: IndexedTextFile[] = [];
		for (const f of targetState.files.values()) {
			if (f.cached) cachedEntries.push(f);
		}
		cachedEntries.sort((a, b) => (b.cached?.byteLength ?? 0) - (a.cached?.byteLength ?? 0));
		for (const victim of cachedEntries) {
			if (this.totalCachedBytes + incomingBytes <= this.maxTotalBytes) break;
			this.dropCachedContent(targetState, victim);
		}
		return this.totalCachedBytes + incomingBytes <= this.maxTotalBytes;
	}

	private touchLru(workspaceId: string, state: WorkspaceIndexState): void {
		this.indexes.delete(workspaceId);
		this.indexes.set(workspaceId, state);
		this.makeRoomFor(workspaceId, state, 0);
	}

	private async hasDirectoryChanged(state: WorkspaceIndexState): Promise<boolean> {
		const dirs = Array.from(state.dirMtimes.entries());
		let changed = false;
		await runPool(dirs, STAT_CONCURRENCY, async ([absDir, prevMtime]) => {
			if (changed) return;
			try {
				const st = await stat(absDir);
				if (Math.trunc(st.mtimeMs) !== prevMtime) changed = true;
			} catch {
				changed = true;
			}
		});
		return changed;
	}

	private async syncFilesInPlace(state: WorkspaceIndexState, signal: AbortSignal): Promise<void> {
		const entries = Array.from(state.files.values());
		const stale: IndexedTextFile[] = [];
		await runPool(entries, STAT_CONCURRENCY, async (entry) => {
			if (signal.aborted) return;
			try {
				const st = await stat(entry.absPath);
				if (st.size !== entry.size || Math.trunc(st.mtimeMs) !== entry.mtimeMs) {
					stale.push(entry);
				}
			} catch {
				this.dropCachedContent(state, entry);
				state.files.delete(entry.relativePath);
			}
		});
		if (stale.length === 0 || signal.aborted) {
			state.lastReconciledAt = Date.now();
			return;
		}
		await runPool(stale, FILE_IO_CONCURRENCY, async (entry) => {
			if (signal.aborted) return;
			try {
				const st = await stat(entry.absPath);
				if (st.size > MAX_TEXT_SCAN_BYTES) {
					this.dropCachedContent(state, entry);
					state.files.delete(entry.relativePath);
					state.skippedOversized += 1;
					return;
				}
				const buf = await readFile(entry.absPath);
				if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
					this.dropCachedContent(state, entry);
					state.files.delete(entry.relativePath);
					state.skippedBinary += 1;
					return;
				}
				this.dropCachedContent(state, entry);
				const text = buf.toString("utf8");
				const lowerText = text.toLowerCase();
				const byteLength = (text.length + lowerText.length) * 2;
				entry.size = st.size;
				entry.mtimeMs = Math.trunc(st.mtimeMs);
				entry.fileVersion = `${st.size}:${Math.trunc(st.mtimeMs)}`;
				if (this.makeRoomFor(state.workspaceId, state, byteLength)) {
					entry.cached = { text, lowerText, byteLength };
					state.totalBytes += byteLength;
					this.totalCachedBytes += byteLength;
				} else {
					entry.cached = null;
				}
			} catch {
				this.dropCachedContent(state, entry);
				state.files.delete(entry.relativePath);
			}
		});
		state.lastReconciledAt = Date.now();
	}

	/**
	 * M5.3 (`P1-30`): Atomic, singleflight index build completely decoupled from any caller's
	 * `AbortSignal`. Staged state is built in isolation and only published after ALL files finish,
	 * preventing cancelled queries from ever leaving a partial index in cache.
	 */
	private rebuildOrReconcile(workspaceId: string): Promise<WorkspaceIndexState | null> {
		const existingBuild = this.inflightBuilds.get(workspaceId);
		if (existingBuild) return existingBuild;

		const buildPromise = this.runIsolatedBuild(workspaceId).finally(() => {
			if (this.inflightBuilds.get(workspaceId) === buildPromise) {
				this.inflightBuilds.delete(workspaceId);
			}
		});
		this.inflightBuilds.set(workspaceId, buildPromise);
		return buildPromise;
	}

	private async runIsolatedBuild(workspaceId: string): Promise<WorkspaceIndexState | null> {
		const rootPath = this.fileService.getWorkspaceRoot(workspaceId);
		if (!rootPath) return null;
		const rootReal = realpathSync(rootPath);
		const ig = await this.fileService.loadGitIgnore(workspaceId, rootReal);

		const existing = this.indexes.get(workspaceId);
		const prevFiles = existing?.files ?? new Map<string, IndexedTextFile>();
		const stagedFiles = new Map<string, IndexedTextFile>();
		const stagedDocx = new Map<string, IndexedDocxFile>();
		const stagedDirMtimes = new Map<string, number>();

		let skippedBinary = 0;
		let skippedOversized = 0;
		let skippedIgnored = 0;
		let truncated = false;
		let discoveredCount = 0;
		const toRead: Array<{ rel: string; abs: string; kind: "code" | "markdown"; size: number; mtimeMs: number }> = [];

		const walk = async (dir: string): Promise<void> => {
			if (truncated) return;
			try {
				const dst = await stat(dir);
				stagedDirMtimes.set(dir, Math.trunc(dst.mtimeMs));
			} catch {
				return;
			}
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				if (discoveredCount >= MAX_LIST_FILES) {
					truncated = true;
					return;
				}
				const abs = join(dir, entry.name);
				const rel = toPosix(relative(rootReal, abs));
				if (!rel) continue;

				if (entry.isDirectory()) {
					if (ALWAYS_SKIP_DIRS.has(entry.name) || ig.ignores(`${rel}/`)) {
						skippedIgnored += 1;
						continue;
					}
					await walk(abs);
				} else if (entry.isFile()) {
					if (ig.ignores(rel)) {
						skippedIgnored += 1;
						continue;
					}
					discoveredCount += 1;
					const kind = classifyDocumentKind(rel);
					if (kind === "binary" || kind === "legacy-doc") {
						skippedBinary += 1;
						continue;
					}
					let st;
					try {
						st = await stat(abs);
					} catch {
						continue;
					}
					const mtimeMs = Math.trunc(st.mtimeMs);
					if (kind === "docx") {
						if (st.size > MAX_DOCX_SCAN_BYTES) {
							skippedOversized += 1;
							continue;
						}
						stagedDocx.set(rel, { relativePath: rel, size: st.size, mtimeMs });
						continue;
					}
					if (st.size > MAX_TEXT_SCAN_BYTES) {
						skippedOversized += 1;
						continue;
					}
					const prev = prevFiles.get(rel);
					if (prev && prev.size === st.size && prev.mtimeMs === mtimeMs) {
						stagedFiles.set(rel, prev);
					} else {
						toRead.push({
							rel,
							abs,
							kind: extname(rel).toLowerCase() === ".md" || kind === "markdown" ? "markdown" : "code",
							size: st.size,
							mtimeMs,
						});
					}
				}
			}
		};

		await walk(rootReal);

		let stagedBytes = 0;
		for (const f of stagedFiles.values()) {
			if (f.cached) stagedBytes += f.cached.byteLength;
		}
		const stagedState: WorkspaceIndexState = {
			workspaceId,
			rootReal,
			dirMtimes: stagedDirMtimes,
			files: stagedFiles,
			docxFiles: stagedDocx,
			skippedBinary,
			skippedOversized,
			skippedIgnored,
			truncated,
			totalBytes: stagedBytes,
			lastReconciledAt: Date.now(),
			dirty: false,
		};

		// Enforce memory budget locally on stagedState while building without touching the published index.
		const trimStagedFor = (incomingBytes: number): boolean => {
			if (incomingBytes > this.maxTotalBytes) return false;
			if (stagedState.totalBytes + incomingBytes <= this.maxTotalBytes) return true;
			const cachedEntries: IndexedTextFile[] = [];
			for (const f of stagedState.files.values()) {
				if (f.cached) cachedEntries.push(f);
			}
			cachedEntries.sort((a, b) => (b.cached?.byteLength ?? 0) - (a.cached?.byteLength ?? 0));
			for (const victim of cachedEntries) {
				if (stagedState.totalBytes + incomingBytes <= this.maxTotalBytes) break;
				if (victim.cached) {
					stagedState.totalBytes = Math.max(0, stagedState.totalBytes - victim.cached.byteLength);
					victim.cached = null;
				}
			}
			return stagedState.totalBytes + incomingBytes <= this.maxTotalBytes;
		};
		trimStagedFor(0);

		let batchCounter = 0;
		await runPool(toRead, FILE_IO_CONCURRENCY, async (item) => {
			batchCounter += 1;
			if (batchCounter % 64 === 0) await yieldLoop();
			let buf: Buffer;
			try {
				buf = await readFile(item.abs);
			} catch {
				return;
			}
			if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
				stagedState.skippedBinary += 1;
				return;
			}
			const text = buf.toString("utf8");
			const lowerText = text.toLowerCase();
			const byteLength = (text.length + lowerText.length) * 2;
			let cached: CachedFileContent | null = null;
			if (trimStagedFor(byteLength)) {
				cached = { text, lowerText, byteLength };
				stagedState.totalBytes += byteLength;
			}
			stagedState.files.set(item.rel, {
				relativePath: item.rel,
				absPath: item.abs,
				kind: item.kind,
				size: item.size,
				mtimeMs: item.mtimeMs,
				fileVersion: `${item.size}:${item.mtimeMs}`,
				cached,
			});
		});

		// Atomically publish the completed index!
		const latestExisting = this.indexes.get(workspaceId);
		if (latestExisting) {
			this.totalCachedBytes = Math.max(0, this.totalCachedBytes - latestExisting.totalBytes);
			this.indexes.delete(workspaceId);
		}
		if (this.dirtyWhileBuilding.delete(workspaceId)) {
			stagedState.dirty = true;
		}
		stagedState.lastReconciledAt = Date.now();
		this.indexes.set(workspaceId, stagedState);
		this.totalCachedBytes += stagedState.totalBytes;
		this.touchLru(workspaceId, stagedState);
		return stagedState;
	}

	async sync(workspaceId: string, signal: AbortSignal): Promise<WorkspaceIndexState | null> {
		if (this.inflightBuilds.has(workspaceId)) {
			const built = await awaitWithAbort(this.inflightBuilds.get(workspaceId)!, signal);
			if (!built || signal.aborted) return null;
			if (!built.dirty) return built;
		}

		const state = this.indexes.get(workspaceId);
		if (!state || state.dirty) {
			return awaitWithAbort(this.rebuildOrReconcile(workspaceId), signal);
		}
		if (await this.hasDirectoryChanged(state)) {
			// File created, deleted, or renamed (Git or non-Git) — refresh list cache & reconcile atomically.
			this.fileService.invalidateWorkspace(workspaceId);
			return awaitWithAbort(this.rebuildOrReconcile(workspaceId), signal);
		}
		// P2-01 / P2-07: Immediate in-place stat freshness on <=2,500-file repos (0 ms stale window even outside Git).
		if (state.files.size <= IMMEDIATE_STAT_FILE_LIMIT || Date.now() - state.lastReconciledAt > LARGE_REPO_RE_STAT_INTERVAL_MS) {
			await this.syncFilesInPlace(state, signal);
		}
		this.touchLru(workspaceId, state);
		return state;
	}

	async search(
		workspaceId: string,
		query: string,
		options: {
			caseSensitive: boolean;
			maxHits: number;
			maxHitsPerFile: number;
			signal: AbortSignal;
			stats: WorkspaceSearchStats;
			warnings: string[];
		},
	): Promise<SearchMatchHit[]> {
		const { caseSensitive, maxHits, maxHitsPerFile, signal, stats, warnings } = options;
		const state = await this.sync(workspaceId, signal);
		if (!state || signal.aborted) return [];

		stats.skippedBinary = state.skippedBinary;
		stats.skippedOversized = state.skippedOversized;
		stats.skippedIgnored = state.skippedIgnored;
		if (state.truncated) {
			stats.truncated = true;
			warnings.push(`File listing capped at ${MAX_LIST_FILES} entries.`);
		}

		const needle = caseSensitive ? query : query.toLowerCase();
		const hits: SearchMatchHit[] = [];
		let visited = 0;

		for (const entry of state.files.values()) {
			if (signal.aborted) return [];
			if (hits.length >= maxHits) {
				stats.truncated = true;
				break;
			}
			visited += 1;
			if (visited % 200 === 0) await yieldLoop();

			stats.scannedFiles += 1;
			stats.scannedBytes += entry.size;

			let text: string;
			let hay: string;
			if (entry.cached) {
				text = entry.cached.text;
				hay = caseSensitive ? text : entry.cached.lowerText;
			} else {
				// On-demand read for budget-evicted files preserves 100% search completeness under 48 MiB ceiling.
				let buf: Buffer;
				try {
					buf = await readFile(entry.absPath);
				} catch {
					continue;
				}
				if (signal.aborted) return [];
				if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue;
				text = buf.toString("utf8");
				hay = caseSensitive ? text : text.toLowerCase();
			}

			if (!hay.includes(needle)) continue;

			const lines = text.split(/\r?\n/);
			const isMd = entry.kind === "markdown";
			let fileHits = 0;
			let currentHeadingId: string | undefined;
			let currentHeadingText: string | undefined;

			for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
				if (fileHits >= maxHitsPerFile || hits.length >= maxHits) break;
				const line = lines[lineIdx];
				if (isMd) {
					const hm = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
					if (hm) {
						currentHeadingText = hm[2].trim();
						currentHeadingId = `${slugifyHeading(currentHeadingText)}-L${lineIdx + 1}`;
					}
				}
				const lineHay = caseSensitive ? line : line.toLowerCase();
				const matchIdx = lineHay.indexOf(needle);
				if (matchIdx >= 0) {
					const { snippet, matchStart } = buildLineSnippet(line, matchIdx, needle.length);
					hits.push({
						hitId: `${workspaceId}:${entry.relativePath}:L${lineIdx + 1}:C${matchIdx + 1}`,
						workspaceId,
						relativePath: entry.relativePath,
						fileVersion: entry.fileVersion,
						kind: isMd ? "markdown" : "code",
						snippet,
						matchStart,
						matchLength: needle.length,
						line: lineIdx + 1,
						column: matchIdx + 1,
						...(currentHeadingId ? { headingId: currentHeadingId, headingText: currentHeadingText } : {}),
					});
					fileHits += 1;
				}
			}
		}

		for (const docxEntry of state.docxFiles.values()) {
			if (signal.aborted) return [];
			if (hits.length >= maxHits) {
				stats.truncated = true;
				break;
			}
			try {
				const parsed = await this.fileService.readDocxParsed(workspaceId, docxEntry.relativePath);
				if (signal.aborted) return [];
				if (parsed.error) {
					stats.docxErrors += 1;
					warnings.push(`DOCX parse failed (${docxEntry.relativePath}): ${parsed.error}`);
					continue;
				}
				stats.scannedFiles += 1;
				stats.scannedBytes += docxEntry.size;
				const docxHits = searchParsedDocx(parsed, query, {
					caseSensitive,
					maxHits: Math.min(maxHitsPerFile, maxHits - hits.length),
				});
				hits.push(...docxHits);
			} catch (err) {
				stats.docxErrors += 1;
				warnings.push(`DOCX read failed (${docxEntry.relativePath}): ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		return hits;
	}
}
