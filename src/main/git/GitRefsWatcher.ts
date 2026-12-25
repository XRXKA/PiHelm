import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execGit } from "./gitExec";
import { parsePorcelainStatusZ } from "./gitStatusParser";

/**
 * Lightweight zero-handle Git refs/index poller inspired by PiDeck (`da612db88`, `src/main/git/GitRefsWatcher.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 *
 * Intentionally avoids `fs.watch` on `.git/` because on Windows directory handles held
 * by `fs.watch` block renaming/moving/removing the repository folder (`EPERM`).
 */

interface ResolvedGitDirs {
	gitDir: string;
	commonDir: string;
}

function resolveGitDirs(repoPath: string): ResolvedGitDirs | null {
	const dotGit = join(repoPath, ".git");
	try {
		const st = statSync(dotGit);
		if (st.isDirectory()) {
			return { gitDir: dotGit, commonDir: dotGit };
		}
		if (st.isFile()) {
			const content = readFileSync(dotGit, "utf8").trim();
			const match = /^gitdir:\s*(.+)$/im.exec(content);
			if (!match) return null;
			const gitDir = resolve(repoPath, match[1].trim());
			const commonFile = join(gitDir, "commondir");
			let commonDir = gitDir;
			if (existsSync(commonFile)) {
				const rel = readFileSync(commonFile, "utf8").trim();
				if (rel) commonDir = resolve(gitDir, rel);
			}
			return { gitDir, commonDir };
		}
		return null;
	} catch {
		return null;
	}
}

function statToken(filePath: string): string {
	try {
		const st = statSync(filePath);
		return `${st.size}:${Math.trunc(st.mtimeMs)}`;
	} catch {
		return "missing";
	}
}

export function readGitSignature(repoPath: string): string | null {
	const dirs = resolveGitDirs(repoPath);
	if (!dirs) return null;
	const headPath = join(dirs.gitDir, "HEAD");
	let headText = "";
	try {
		headText = readFileSync(headPath, "utf8").trim();
	} catch {
		return null;
	}
	let refToken = "";
	if (headText.startsWith("ref:")) {
		const refRel = headText.slice(4).trim();
		refToken = `${refRel}=${statToken(join(dirs.commonDir, refRel))}`;
	} else {
		refToken = `detached=${headText}`;
	}
	return [
		`H:${statToken(headPath)}`,
		`I:${statToken(join(dirs.gitDir, "index"))}`,
		`P:${statToken(join(dirs.commonDir, "packed-refs"))}`,
		refToken,
	].join("|");
}

export interface GitRefsWatcherPerfStats {
	watchedCount: number;
	pollCount: number;
	lastPollDurationMs: number;
	maxPollDurationMs: number;
	skippedOverlaps: number;
	maxConcurrentWorktrees: number;
	activeWorkers: number;
	peakConcurrency: number;
	queuedCount: number;
}

interface WatchEntry {
	workspaceId: string;
	repoPath: string;
	lastSignature: string | null;
	lastWorktreeHash: string | null;
}

interface QueuedTask {
	emitChange: boolean;
	waiters: Array<(changed: boolean) => void>;
}

const ADAPTIVE_BACKOFF_THRESHOLD_MS = 250;

export class GitRefsWatcher {
	private readonly watches = new Map<string, WatchEntry>();
	private readonly queue = new Map<string, QueuedTask>();
	private readonly inFlight = new Map<string, { emitChange: boolean; waiters: Array<(changed: boolean) => void> }>();
	private timer: NodeJS.Timeout | null = null;
	private worktreeTimer: NodeJS.Timeout | null = null;
	private readonly intervalMs: number;
	private readonly worktreeIntervalMs: number;
	private readonly maxConcurrentWorktrees: number;
	private readonly batchLimitPerTick: number | null;
	private readonly execGitFn: typeof execGit;
	private activeWorkers = 0;
	private peakConcurrency = 0;
	private priorityWorkspaceId: string | null = null;
	private skipNextTimerTick = false;
	private roundRobinCursor = 0;
	private pollCount = 0;
	private lastPollDurationMs = 0;
	private maxPollDurationMs = 0;
	private skippedOverlaps = 0;

	constructor(
		private readonly onChanged: (workspaceId: string) => void,
		options?: {
			intervalMs?: number;
			worktreeIntervalMs?: number;
			maxConcurrentWorktrees?: number;
			batchLimitPerTick?: number;
			execGitFn?: typeof execGit;
		},
	) {
		this.intervalMs = options?.intervalMs ?? 1_500;
		this.worktreeIntervalMs = options?.worktreeIntervalMs ?? 3_000;
		this.maxConcurrentWorktrees = Math.max(1, options?.maxConcurrentWorktrees ?? 2);
		this.batchLimitPerTick =
			options?.batchLimitPerTick !== undefined ? Math.max(1, options.batchLimitPerTick) : null;
		this.execGitFn = options?.execGitFn ?? execGit;
	}

	setPriorityWorkspace(workspaceId: string | null): void {
		this.priorityWorkspaceId = workspaceId;
	}

	getPerfStats(): GitRefsWatcherPerfStats {
		return {
			watchedCount: this.watches.size,
			pollCount: this.pollCount,
			lastPollDurationMs: this.lastPollDurationMs,
			maxPollDurationMs: this.maxPollDurationMs,
			skippedOverlaps: this.skippedOverlaps,
			maxConcurrentWorktrees: this.maxConcurrentWorktrees,
			activeWorkers: this.activeWorkers,
			peakConcurrency: this.peakConcurrency,
			queuedCount: this.queue.size,
		};
	}

	watch(workspaceId: string, repoPath: string): void {
		const sig = readGitSignature(repoPath);
		const entry: WatchEntry = {
			workspaceId,
			repoPath,
			lastSignature: sig,
			lastWorktreeHash: null,
		};
		this.watches.set(workspaceId, entry);
		this.ensureTimer();
		// M5.1 (P1-22): route initial baseline capture through the SAME bounded scheduler queue.
		void this.enqueueWorktreeScan(workspaceId, false);
	}

	unwatch(workspaceId: string): void {
		this.watches.delete(workspaceId);
		const queued = this.queue.get(workspaceId);
		if (queued) {
			this.queue.delete(workspaceId);
			for (const resolveWaiter of queued.waiters) resolveWaiter(false);
		}
		if (this.priorityWorkspaceId === workspaceId) {
			this.priorityWorkspaceId = null;
		}
		if (this.watches.size === 0) {
			this.clearTimers();
		}
	}

	pollOnce(): string[] {
		const changed: string[] = [];
		for (const entry of this.watches.values()) {
			const sig = readGitSignature(entry.repoPath);
			if (sig !== entry.lastSignature) {
				entry.lastSignature = sig;
				changed.push(entry.workspaceId);
				this.onChanged(entry.workspaceId);
			}
		}
		return changed;
	}

	/** P1-08 / M5.1: poll ALL watched worktrees via the unified bounded scheduler queue. */
	async pollWorktreeOnce(): Promise<string[]> {
		const startedAt = performance.now();
		const entries = Array.from(this.watches.keys());
		const results = await Promise.all(
			entries.map(async (wsId) => ({
				wsId,
				changed: await this.enqueueWorktreeScan(wsId, true),
			})),
		);
		const elapsed = Math.round((performance.now() - startedAt) * 100) / 100;
		this.pollCount += 1;
		this.lastPollDurationMs = elapsed;
		if (elapsed > this.maxPollDurationMs) {
			this.maxPollDurationMs = elapsed;
		}
		return results.filter((r) => r.changed).map((r) => r.wsId);
	}

	/** M5.2 (P2-03): Execute one scheduled round-robin worktree tick (also callable from tests). */
	async pollScheduledTick(): Promise<string[]> {
		return this.runScheduledWorktreeTick();
	}

	private async runScheduledWorktreeTick(): Promise<string[]> {
		if (this.activeWorkers > 0 || this.queue.size > 0) {
			this.skippedOverlaps += 1;
			return [];
		}
		if (this.skipNextTimerTick) {
			this.skipNextTimerTick = false;
			this.skippedOverlaps += 1;
			return [];
		}
		const allIds = Array.from(this.watches.keys());
		if (allIds.length === 0) return [];

		const effectiveLimit =
			this.batchLimitPerTick ??
			(allIds.length > 4 ? Math.max(4, this.maxConcurrentWorktrees * 2) : allIds.length);
		const targetCount = Math.min(effectiveLimit, allIds.length);
		const batch: string[] = [];
		if (this.priorityWorkspaceId && this.watches.has(this.priorityWorkspaceId)) {
			batch.push(this.priorityWorkspaceId);
		}
		const start = this.roundRobinCursor % allIds.length;
		let advanced = 0;
		while (advanced < allIds.length && batch.length < targetCount) {
			const id = allIds[(start + advanced) % allIds.length];
			advanced += 1;
			if (!batch.includes(id)) batch.push(id);
		}
		this.roundRobinCursor = (start + advanced) % allIds.length;

		const startedAt = performance.now();
		await Promise.all(batch.map((wsId) => this.enqueueWorktreeScan(wsId, true)));
		const elapsed = Math.round((performance.now() - startedAt) * 100) / 100;
		this.pollCount += 1;
		this.lastPollDurationMs = elapsed;
		if (elapsed > this.maxPollDurationMs) {
			this.maxPollDurationMs = elapsed;
		}
		if (elapsed > ADAPTIVE_BACKOFF_THRESHOLD_MS) {
			this.skipNextTimerTick = true;
		}
		return batch;
	}

	private enqueueWorktreeScan(workspaceId: string, emitChange: boolean): Promise<boolean> {
		if (!this.watches.has(workspaceId)) return Promise.resolve(false);
		return new Promise<boolean>((resolveWaiter) => {
			// If already queued, merge waiter & upgrade emitChange if needed.
			const existingQueued = this.queue.get(workspaceId);
			if (existingQueued) {
				existingQueued.emitChange = existingQueued.emitChange || emitChange;
				existingQueued.waiters.push(resolveWaiter);
				this.drainQueue();
				return;
			}

			// If currently running, wait for it to finish, then enqueue a fresh follow-up scan
			// so callers modifying a file during baseline never miss the subsequent change.
			const running = this.inFlight.get(workspaceId);
			if (running) {
				running.waiters.push(() => {
					if (!this.watches.has(workspaceId)) {
						resolveWaiter(false);
						return;
					}
					const next = this.queue.get(workspaceId);
					if (next) {
						next.emitChange = next.emitChange || emitChange;
						next.waiters.push(resolveWaiter);
					} else {
						this.queue.set(workspaceId, { emitChange, waiters: [resolveWaiter] });
					}
					this.drainQueue();
				});
				return;
			}

			this.queue.set(workspaceId, { emitChange, waiters: [resolveWaiter] });
			this.drainQueue();
		});
	}

	private pickNextQueuedId(): string | null {
		if (this.queue.size === 0) return null;
		if (this.priorityWorkspaceId && this.queue.has(this.priorityWorkspaceId)) {
			return this.priorityWorkspaceId;
		}
		const first = this.queue.keys().next();
		return first.done ? null : first.value;
	}

	private drainQueue(): void {
		while (this.activeWorkers < this.maxConcurrentWorktrees) {
			const nextId = this.pickNextQueuedId();
			if (!nextId) break;
			const task = this.queue.get(nextId)!;
			this.queue.delete(nextId);

			const entry = this.watches.get(nextId);
			if (!entry) {
				for (const w of task.waiters) w(false);
				continue;
			}

			this.activeWorkers += 1;
			if (this.activeWorkers > this.peakConcurrency) {
				this.peakConcurrency = this.activeWorkers;
			}
			const inflightRecord = { emitChange: task.emitChange, waiters: task.waiters };
			this.inFlight.set(nextId, inflightRecord);

			void this.pollWorktreeEntry(entry, task.emitChange)
				.then((changed) => {
					this.inFlight.delete(nextId);
					for (const w of inflightRecord.waiters) w(changed);
				})
				.catch(() => {
					this.inFlight.delete(nextId);
					for (const w of inflightRecord.waiters) w(false);
				})
				.finally(() => {
					this.activeWorkers -= 1;
					this.drainQueue();
				});
		}
	}

	dispose(): void {
		this.clearTimers();
		this.watches.clear();
		for (const task of this.queue.values()) {
			for (const w of task.waiters) w(false);
		}
		this.queue.clear();
		this.skipNextTimerTick = false;
		this.roundRobinCursor = 0;
		this.priorityWorkspaceId = null;
	}

	private async pollWorktreeEntry(entry: WatchEntry, emitChange: boolean): Promise<boolean> {
		const res = await this.execGitFn(["--no-optional-locks", "status", "--porcelain", "-z", "-uall"], {
			cwd: entry.repoPath,
			timeoutMs: 5_000,
		});
		if (!res.ok) return false;
		// P1-11: hash porcelain status PLUS async stat/content tokens of dirty files so repeated edits
		// to the same already-modified file (even with identical status `M` and length) trigger refresh.
		const digest = createHash("sha1");
		digest.update(res.stdout, "utf8");
		const dirtyEntries = parsePorcelainStatusZ(res.stdout);
		const MAX_STAT_FILES = 256;
		const MAX_HASH_FILES = 64;
		const MAX_HASH_BYTES = 64 * 1024;
		let hashedCount = 0;
		for (let i = 0; i < Math.min(dirtyEntries.length, MAX_STAT_FILES); i += 1) {
			const relPath = dirtyEntries[i].path;
			const absPath = join(entry.repoPath, relPath);
			digest.update(`\0${relPath}:`);
			try {
				const st = await stat(absPath);
				digest.update(`${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
				if (st.isFile() && st.size <= MAX_HASH_BYTES && hashedCount < MAX_HASH_FILES) {
					hashedCount += 1;
					const content = await readFile(absPath);
					digest.update(":");
					digest.update(createHash("sha1").update(content).digest("hex"));
				}
			} catch {
				digest.update("missing");
			}
		}
		const hash = digest.digest("hex");
		if (entry.lastWorktreeHash === null) {
			entry.lastWorktreeHash = hash;
			return false;
		}
		if (hash !== entry.lastWorktreeHash) {
			entry.lastWorktreeHash = hash;
			if (emitChange && this.watches.get(entry.workspaceId) === entry) {
				this.onChanged(entry.workspaceId);
				return true;
			}
		}
		return false;
	}

	private clearTimers(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		if (this.worktreeTimer) {
			clearInterval(this.worktreeTimer);
			this.worktreeTimer = null;
		}
	}

	private ensureTimer(): void {
		if (!this.timer) {
			this.timer = setInterval(() => this.pollOnce(), this.intervalMs);
			// Never keep Node test runner or Electron shutdown alive.
			this.timer.unref();
		}
		if (!this.worktreeTimer) {
			this.worktreeTimer = setInterval(() => {
				void this.runScheduledWorktreeTick();
			}, this.worktreeIntervalMs);
			this.worktreeTimer.unref();
		}
	}
}
