import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { createStore } from "jotai";
import { createTempGitRepo, loadTsModule } from "./helpers.mjs";

const watcherLoaded = loadTsModule("src/main/git/GitRefsWatcher.ts");
const atomsLoaded = loadTsModule("src/renderer/src/atoms/workbenchAtoms.ts");
const wsStoreLoaded = loadTsModule("src/main/workspaces/WorkspaceStore.ts");
const sessStoreLoaded = loadTsModule("src/main/sessions/SessionStore.ts");
const fileSvcLoaded = loadTsModule("src/main/documents/WorkspaceFileService.ts");
const searchSvcLoaded = loadTsModule("src/main/documents/WorkspaceSearchService.ts");

const { GitRefsWatcher } = watcherLoaded.mod;
const {
	HOT_SESSION_LIMIT,
	MAX_DOC_VIEW_STATES,
	enforceHotSessionBudget,
	getAtomCacheMetrics,
	getSessionDraftAtom,
	getSessionMessageHeightMap,
	getSessionMessagesAtom,
	getSessionPendingUiAtom,
	getSessionScrollAnchorAtom,
	getSessionScrollTopAtom,
	pruneDeletedSessionAtoms,
	resetAtomCachesForTests,
	setDocViewStateBounded,
	touchHotSession,
	docViewStateByKeyAtom,
} = atomsLoaded.mod;
const { WorkspaceStore } = wsStoreLoaded.mod;
const { SessionStore } = sessStoreLoaded.mod;
const { WorkspaceFileService } = fileSvcLoaded.mod;
const { WorkspaceSearchService } = searchSvcLoaded.mod;

describe("M5 / M5.1 performance governance, lifecycle GC & package audit", () => {
	it("GitRefsWatcher polls 12 repos asynchronously with bounded concurrency and stays responsive", async () => {
		const repos = [];
		const changed = [];
		const watcher = new GitRefsWatcher((wsId) => changed.push(wsId), {
			intervalMs: 60_000,
			worktreeIntervalMs: 60_000,
			maxConcurrentWorktrees: 2,
		});

		try {
			for (let i = 0; i < 12; i += 1) {
				const dir = createTempGitRepo(`m5-watch-${i}`, "common.txt", `v0-${i}\n`);
				repos.push(dir);
				watcher.watch(`ws-${i}`, dir);
			}
			// Establish initial baseline across all 12 repos via unified scheduler.
			await watcher.pollWorktreeOnce();
			changed.length = 0;

			// Modify repos 0, 5, and 11 (plain worktree edits).
			writeFileSync(join(repos[0], "common.txt"), "v1-0\n", "utf8");
			writeFileSync(join(repos[5], "common.txt"), "v1-5\n", "utf8");
			writeFileSync(join(repos[11], "common.txt"), "v1-11\n", "utf8");

			let maxLagMs = 0;
			let lastTick = performance.now();
			const lagTimer = setInterval(() => {
				const now = performance.now();
				const lag = now - lastTick - 10;
				if (lag > maxLagMs) maxLagMs = lag;
				lastTick = now;
			}, 10);

			const detected = await watcher.pollWorktreeOnce();
			clearInterval(lagTimer);

			const uniqueDetected = new Set(detected);
			assert.equal(uniqueDetected.has("ws-0"), true);
			assert.equal(uniqueDetected.has("ws-5"), true);
			assert.equal(uniqueDetected.has("ws-11"), true);
			assert.equal(uniqueDetected.size, 3);

			const stats = watcher.getPerfStats();
			assert.equal(stats.watchedCount, 12);
			assert.equal(stats.maxConcurrentWorktrees, 2);
			assert.ok(stats.peakConcurrency <= 2, `Expected peakConcurrency <= 2, got ${stats.peakConcurrency}`);
			assert.ok(stats.pollCount >= 1);
			assert.ok(maxLagMs < 250, `Expected low event-loop stall, got ${maxLagMs.toFixed(1)} ms`);
		} finally {
			watcher.dispose();
			for (const dir of repos) {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it("P1-22: GitRefsWatcher enforces maxConcurrentWorktrees=2 even during 12 simultaneous initial watch() calls and prioritizes active workspace", async () => {
		const order = [];
		let active = 0;
		let observedPeak = 0;
		const fakeExecGit = async (_args, opts) => {
			active += 1;
			if (active > observedPeak) observedPeak = active;
			order.push(opts.cwd);
			await new Promise((r) => setTimeout(r, 25));
			active -= 1;
			return { ok: true, stdout: "", stderr: "", code: 0 };
		};

		const watcher = new GitRefsWatcher(() => {}, {
			intervalMs: 60_000,
			worktreeIntervalMs: 60_000,
			maxConcurrentWorktrees: 2,
			execGitFn: fakeExecGit,
		});
		try {
			watcher.setPriorityWorkspace("ws-9");
			for (let i = 0; i < 12; i += 1) {
				watcher.watch(`ws-${i}`, `repo-${i}`);
			}
			await watcher.pollWorktreeOnce();
			const stats = watcher.getPerfStats();
			assert.equal(observedPeak, 2);
			assert.ok(stats.peakConcurrency <= 2, `Expected peakConcurrency <= 2, got ${stats.peakConcurrency}`);
			// Priority ws-9 must be executed ahead of trailing queued repos (not last).
			const idx9 = order.indexOf("repo-9");
			assert.ok(idx9 >= 0 && idx9 < 5, `Expected priority ws-9 near front of queue, got index ${idx9}`);
		} finally {
			watcher.dispose();
		}
	});

	it("workbenchAtoms enforces hot-6 LRU eviction, preserves anchors, supports enforceHotSessionBudget (P1-19), and GCs deleted sessions", () => {
		const store = createStore();
		resetAtomCachesForTests(store);

		const streamingId = "sess-1";
		const protectedIds = new Set([streamingId]);
		const canEvict = () => true;

		// Seed 10 sessions with messages, drafts, scroll anchors, and height cache.
		for (let i = 1; i <= 10; i += 1) {
			const sid = `sess-${i}`;
			store.set(getSessionMessagesAtom(sid), [
				{ id: `m-${i}`, role: "assistant", text: `hello ${i}`, timestamp: Date.now() },
			]);
			store.set(getSessionDraftAtom(sid), `draft-${i}`);
			store.set(getSessionScrollTopAtom(sid), i * 100);
			store.set(getSessionScrollAnchorAtom(sid), { scrollTop: i * 100, anchorMessageId: `m-${i}`, anchorOffset: 12, atBottom: false });
			getSessionMessageHeightMap(sid).set(`m-${i}`, 84);
			store.set(getSessionPendingUiAtom(sid), []);
			touchHotSession(store, sid, new Set([...protectedIds, sid]), canEvict);
		}

		const metrics = getAtomCacheMetrics(store);
		assert.equal(metrics.hotSessions, HOT_SESSION_LIMIT);
		assert.equal(metrics.evictedSessions, 4);

		// Streaming session sess-1 must stay hot and keep its messages.
		assert.equal(store.get(getSessionMessagesAtom(streamingId)).length, 1);

		// Oldest non-protected sessions (sess-2, sess-3, sess-4, sess-5) should be evicted but keep anchors.
		for (const evictedId of ["sess-2", "sess-3", "sess-4", "sess-5"]) {
			assert.equal(store.get(getSessionMessagesAtom(evictedId)).length, 0);
			assert.equal(store.get(getSessionDraftAtom(evictedId)), `draft-${evictedId.split("-")[1]}`);
			assert.equal(store.get(getSessionScrollTopAtom(evictedId)), Number(evictedId.split("-")[1]) * 100);
			assert.equal(store.get(getSessionScrollAnchorAtom(evictedId)).anchorMessageId, `m-${evictedId.split("-")[1]}`);
		}

		// Revisiting an evicted session reports evicted_restore.
		const restore = touchHotSession(store, "sess-2", new Set([streamingId, "sess-2"]), canEvict);
		assert.equal(restore.hitKind, "evicted_restore");

		// Revisiting a hot session reports data_cache_hit.
		const hit = touchHotSession(store, "sess-10", new Set([streamingId, "sess-10"]), canEvict);
		assert.equal(hit.hitKind, "data_cache_hit");

		// P1-19: delayed persistence where newly created sessions become evictable later.
		const persisted = new Set(["sess-1", "sess-10"]);
		resetAtomCachesForTests(store);
		for (let i = 1; i <= 9; i += 1) {
			const sid = `new-${i}`;
			store.set(getSessionMessagesAtom(sid), [{ id: `nm-${i}`, role: "assistant", text: `reply ${i}`, timestamp: Date.now() }]);
			touchHotSession(store, sid, new Set([sid]), (id) => persisted.has(id));
		}
		assert.equal(getAtomCacheMetrics(store).hotSessions, 9);
		for (let i = 1; i <= 9; i += 1) persisted.add(`new-${i}`);
		const evictedLater = enforceHotSessionBudget(store, "new-9", new Set(["new-9"]), (id) => persisted.has(id));
		assert.equal(evictedLater.length, 3);
		assert.equal(getAtomCacheMetrics(store).hotSessions, 6);
		assert.equal(getAtomCacheMetrics(store).evictedSessions, 3);

		// Prune archived/deleted sessions leaving only new-9.
		const pruned = pruneDeletedSessionAtoms(store, new Set(["new-9"]));
		assert.ok(pruned >= 8);
		const afterPrune = getAtomCacheMetrics(store);
		assert.equal(afterPrune.messageAtoms, 1);
		assert.equal(afterPrune.scrollAnchorAtoms, 0);
		assert.equal(afterPrune.heightCacheSessions, 0);

		// Document view state LRU cap (32 max).
		for (let i = 1; i <= MAX_DOC_VIEW_STATES + 10; i += 1) {
			setDocViewStateBounded(store, `doc-${i}`, { scrollTop: i * 10 });
		}
		const docStates = store.get(docViewStateByKeyAtom);
		assert.equal(Object.keys(docStates).length, MAX_DOC_VIEW_STATES);
		assert.equal(docStates["doc-1"], undefined);
		assert.equal(docStates[`doc-${MAX_DOC_VIEW_STATES + 10}`]?.scrollTop, (MAX_DOC_VIEW_STATES + 10) * 10);
	});

	it("P1-20: incremental search index searches 1,000 files <100ms warm and detects renames in non-Git dirs without manual refresh", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m51-srch-ud-"));
		const repo = mkdtempSync(join(tmpdir(), "pihelm-m51-srch-repo-"));
		try {
			for (let i = 0; i < 1000; i += 1) {
				const content =
					i === 420
						? "export const TOKEN = 'UNIQUE_M51_RENAME_NEEDLE';\n"
						: `export const val_${i} = ${i}; // filler line for realistic file scan\n`;
				writeFileSync(join(repo, `file_${String(i).padStart(4, "0")}.ts`), content, "utf8");
			}
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const ws = await wsStore.registerWorkspace({ path: repo, name: "Idx1000" });
			const fileSvc = new WorkspaceFileService(wsStore);
			const searchSvc = new WorkspaceSearchService(fileSvc, sessStore);

			const cold = await searchSvc.search({
				searchId: "s-cold",
				workspaceId: ws.workspaceId,
				query: "UNIQUE_M51_RENAME_NEEDLE",
				scope: "workspace",
			});
			assert.equal(cold.hits.length, 1);
			assert.equal(cold.hits[0].relativePath, "file_0420.ts");
			assert.equal(cold.stats.truncated, false);

			const t0 = performance.now();
			const warm = await searchSvc.search({
				searchId: "s-warm",
				workspaceId: ws.workspaceId,
				query: "UNIQUE_M51_RENAME_NEEDLE",
				scope: "workspace",
			});
			const warmMs = performance.now() - t0;
			assert.equal(warm.hits.length, 1);
			assert.ok(warmMs < 100, `Expected warm 1,000-file search < 100ms, got ${warmMs.toFixed(1)} ms`);

			// Rename matched file directly in a non-Git directory with NO manual refresh.
			renameSync(join(repo, "file_0420.ts"), join(repo, "renamed_0420.ts"));
			const afterRename = await searchSvc.search({
				searchId: "s-rename",
				workspaceId: ws.workspaceId,
				query: "UNIQUE_M51_RENAME_NEEDLE",
				scope: "workspace",
			});
			assert.equal(afterRename.hits.length, 1);
			assert.equal(afterRename.hits[0].relativePath, "renamed_0420.ts");
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("P1-27: scope='all' with 800 files and 12x1000-turn JSONL sessions searches warm <100ms", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m52-p127-ud-"));
		const repo = mkdtempSync(join(tmpdir(), "pihelm-m52-p127-repo-"));
		try {
			for (let i = 0; i < 800; i += 1) {
				writeFileSync(
					join(repo, `src_${String(i).padStart(4, "0")}.ts`),
					i === 300 ? "export const W = 'SHARED_P127_NEEDLE';\n" : `export const v_${i} = ${i};\n`,
					"utf8",
				);
			}
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const ws = await wsStore.registerWorkspace({ path: repo, name: "AllScope800" });
			for (let s = 0; s < 12; s += 1) {
				const created = await sessStore.createTask({
					workspaceId: ws.workspaceId,
					cwd: repo,
					title: `Sess ${s}`,
					accessMode: s === 0 ? "write" : "read_only",
					initialDirtyCount: 0,
				});
				const sf = join(userData, `sess-${s}.jsonl`);
				const lines = [JSON.stringify({ type: "session", id: created.session.id, cwd: repo, timestamp: new Date().toISOString() })];
				for (let t = 1; t <= 1000; t += 1) {
					const marker = s === 7 && t === 500 ? " SHARED_P127_NEEDLE" : "";
					lines.push(
						JSON.stringify({
							type: "message",
							id: `m-${t}`,
							timestamp: new Date().toISOString(),
							message: { id: `m-${t}`, role: "assistant", content: [{ type: "text", text: `turn ${t} output${marker}` }] },
						}),
					);
				}
				writeFileSync(sf, `${lines.join("\n")}\n`, "utf8");
				await sessStore.updateSessionFile(created.session.id, sf);
			}

			const fileSvc = new WorkspaceFileService(wsStore);
			const searchSvc = new WorkspaceSearchService(fileSvc, sessStore);

			const cold = await searchSvc.search({ searchId: "p127-c", workspaceId: ws.workspaceId, query: "SHARED_P127_NEEDLE", scope: "all" });
			assert.equal(cold.hits.length, 2);

			const t0 = performance.now();
			const warm = await searchSvc.search({ searchId: "p127-w", workspaceId: ws.workspaceId, query: "SHARED_P127_NEEDLE", scope: "all" });
			const warmMs = performance.now() - t0;
			assert.equal(warm.hits.length, 2);
			assert.ok(warmMs < 100, `Expected scope='all' warm < 100ms, got ${warmMs.toFixed(1)} ms`);
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("P1-28: single workspace exceeding 48 MiB index budget stays <=48 MiB and retains 100% recall via on-demand read", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m52-p128-ud-"));
		const repo = mkdtempSync(join(tmpdir(), "pihelm-m52-p128-repo-"));
		try {
			const bigChunk = "export const payload = '" + "A".repeat(770 * 1024) + "';\n";
			for (let i = 0; i < 40; i += 1) {
				const tail = i === 0 ? "export const NEEDLE_EVICTED_BIG = 'FIND_ME_P128';\n" : "";
				writeFileSync(join(repo, `big_${String(i).padStart(2, "0")}.ts`), `${bigChunk}${tail}`, "utf8");
			}
			for (let i = 0; i < 100; i += 1) {
				writeFileSync(join(repo, `small_${String(i).padStart(3, "0")}.ts`), `export const s_${i} = ${i};\n`, "utf8");
			}
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const ws = await wsStore.registerWorkspace({ path: repo, name: "BigBudget" });
			const fileSvc = new WorkspaceFileService(wsStore);
			const searchSvc = new WorkspaceSearchService(fileSvc, sessStore);

			const res = await searchSvc.search({
				searchId: "p128-1",
				workspaceId: ws.workspaceId,
				query: "FIND_ME_P128",
				scope: "workspace",
			});
			const stats = searchSvc.getIndexStats();
			assert.equal(res.hits.length, 1);
			assert.equal(res.hits[0].relativePath, "big_00.ts");
			assert.ok(
				stats.totalCachedBytes <= 48 * 1024 * 1024,
				`Expected totalCachedBytes <= 48 MiB, got ${(stats.totalCachedBytes / 1024 ** 2).toFixed(2)} MiB`,
			);
			assert.ok(stats.onDemandFileCount > 0, "Expected large evicted files to switch to on-demand search");
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("P2-01: non-Git in-place file edit is immediately visible on next search (0ms stale window)", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m52-p201-ud-"));
		const repo = mkdtempSync(join(tmpdir(), "pihelm-m52-p201-repo-"));
		try {
			const fp = join(repo, "live.ts");
			writeFileSync(fp, "export const VER = 'OLD_P201_VAL';\n", "utf8");
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const ws = await wsStore.registerWorkspace({ path: repo, name: "LiveNonGit" });
			const fileSvc = new WorkspaceFileService(wsStore);
			const searchSvc = new WorkspaceSearchService(fileSvc, sessStore);

			const r1 = await searchSvc.search({ searchId: "p201-1", workspaceId: ws.workspaceId, query: "OLD_P201_VAL", scope: "workspace" });
			assert.equal(r1.hits.length, 1);

			// Overwrite with slightly different mtime/size and query immediately (no sleep, no invalidation call).
			writeFileSync(fp, "export const VER = 'NEW_P201_VAL_UPDATED';\n", "utf8");
			const rOld = await searchSvc.search({ searchId: "p201-2", workspaceId: ws.workspaceId, query: "OLD_P201_VAL", scope: "workspace" });
			const rNew = await searchSvc.search({ searchId: "p201-3", workspaceId: ws.workspaceId, query: "NEW_P201_VAL_UPDATED", scope: "workspace" });
			assert.equal(rOld.hits.length, 0);
			assert.equal(rNew.hits.length, 1);
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("P2-03: GitRefsWatcher round-robin covers ALL 12 repos even with priority workspace enabled", async () => {
		const scanned = new Set();
		const fakeExecGit = async (_args, opts) => {
			scanned.add(opts.cwd);
			return { ok: true, stdout: "", stderr: "", code: 0 };
		};
		const watcher = new GitRefsWatcher(() => {}, {
			intervalMs: 60_000,
			worktreeIntervalMs: 60_000,
			maxConcurrentWorktrees: 2,
			execGitFn: fakeExecGit,
		});
		try {
			watcher.setPriorityWorkspace("ws-0");
			for (let i = 0; i < 12; i += 1) {
				watcher.watch(`ws-${i}`, `repo-${i}`);
			}
			// Drain initial baselines first.
			await watcher.pollWorktreeOnce();
			scanned.clear();

			// Run 5 scheduled ticks (effectiveLimit=4: 1 priority + 3 non-priority per tick -> covers all 11 others in 4 ticks).
			for (let tick = 0; tick < 5; tick += 1) {
				await watcher.pollScheduledTick();
			}
			assert.equal(scanned.size, 12, `Expected all 12 repos scanned, got ${Array.from(scanned).sort().join(",")}`);
		} finally {
			watcher.dispose();
		}
	});

	it("P1-30: cancelling 5 consecutive searches during initial build never leaves a partial index", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m53-p130-ud-"));
		const repo = mkdtempSync(join(tmpdir(), "pihelm-m53-p130-repo-"));
		try {
			for (let i = 0; i < 800; i += 1) {
				writeFileSync(
					join(repo, `mod_${String(i).padStart(4, "0")}.ts`),
					i === 777 ? "export const TARGET = 'COMPLETE_P130_NEEDLE';\n" : `export const x_${i} = ${i};\n`,
					"utf8",
				);
			}
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const ws = await wsStore.registerWorkspace({ path: repo, name: "CancelIntegrity800" });
			const fileSvc = new WorkspaceFileService(wsStore);
			const searchSvc = new WorkspaceSearchService(fileSvc, sessStore);

			// Fire & cancel 5 consecutive searches right at build start.
			const cancelledRuns = [];
			for (let k = 0; k < 5; k += 1) {
				const sid = `p130-cancel-${k}`;
				const p = searchSvc.search({
					searchId: sid,
					workspaceId: ws.workspaceId,
					query: "COMPLETE_P130_NEEDLE",
					scope: "workspace",
				});
				searchSvc.cancel(sid);
				cancelledRuns.push(p);
			}
			await Promise.all(cancelledRuns);

			// Immediately query again — MUST scan all 800 files and find mod_0777.ts!
			const finalRes = await searchSvc.search({
				searchId: "p130-final",
				workspaceId: ws.workspaceId,
				query: "COMPLETE_P130_NEEDLE",
				scope: "workspace",
			});
			assert.equal(finalRes.stats.scannedFiles, 800);
			assert.equal(finalRes.stats.truncated, false);
			assert.equal(finalRes.hits.length, 1);
			assert.equal(finalRes.hits[0].relativePath, "mod_0777.ts");
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("P2-06: scope='all' with 800 files and 12x1000x24-paragraph heavy JSONL sessions searches warm <100ms", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m53-p206-ud-"));
		const repo = mkdtempSync(join(tmpdir(), "pihelm-m53-p206-repo-"));
		try {
			for (let i = 0; i < 800; i += 1) {
				writeFileSync(
					join(repo, `h_${String(i).padStart(4, "0")}.ts`),
					i === 400 ? "export const HW = 'HEAVY_P206_NEEDLE';\n" : `export const hv_${i} = ${i};\n`,
					"utf8",
				);
			}
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const ws = await wsStore.registerWorkspace({ path: repo, name: "HeavyAll800" });
			const heavyPara = Array.from({ length: 24 }, (_, p) => `Paragraph ${p + 1}: checking route/VLAN state.`).join("\n\n");
			for (let s = 0; s < 12; s += 1) {
				const created = await sessStore.createTask({
					workspaceId: ws.workspaceId,
					cwd: repo,
					title: `HeavySess ${s}`,
					accessMode: s === 0 ? "write" : "read_only",
					initialDirtyCount: 0,
				});
				const sf = join(userData, `hs-${s}.jsonl`);
				const lines = [JSON.stringify({ type: "session", id: created.session.id, cwd: repo, timestamp: new Date().toISOString() })];
				for (let t = 1; t <= 1000; t += 1) {
					const marker = s === 11 && t === 900 ? " HEAVY_P206_NEEDLE" : "";
					lines.push(
						JSON.stringify({
							type: "message",
							id: `hm-${t}`,
							timestamp: new Date().toISOString(),
							message: { id: `hm-${t}`, role: "assistant", content: [{ type: "text", text: `${heavyPara}${marker}` }] },
						}),
					);
				}
				writeFileSync(sf, `${lines.join("\n")}\n`, "utf8");
				await sessStore.updateSessionFile(created.session.id, sf);
			}

			const fileSvc = new WorkspaceFileService(wsStore);
			const searchSvc = new WorkspaceSearchService(fileSvc, sessStore);
			const cold = await searchSvc.search({ searchId: "p206-c", workspaceId: ws.workspaceId, query: "HEAVY_P206_NEEDLE", scope: "all" });
			assert.equal(cold.hits.length, 2);

			const t0 = performance.now();
			const warm = await searchSvc.search({ searchId: "p206-w", workspaceId: ws.workspaceId, query: "HEAVY_P206_NEEDLE", scope: "all" });
			const warmMs = performance.now() - t0;
			assert.equal(warm.hits.length, 2);
			assert.ok(warmMs < 100, `Expected heavy scope='all' warm < 100ms, got ${warmMs.toFixed(1)} ms`);
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("P2-07: 1,240-file non-Git directory detects in-place edit immediately (0ms stale window)", async () => {
		const userData = mkdtempSync(join(tmpdir(), "pihelm-m53-p207-ud-"));
		const repo = mkdtempSync(join(tmpdir(), "pihelm-m53-p207-repo-"));
		try {
			for (let i = 0; i < 1240; i += 1) {
				writeFileSync(
					join(repo, `d_${String(i).padStart(4, "0")}.ts`),
					i === 999 ? "export const V = 'OLD_P207_TOKEN';\n" : `export const d_${i} = ${i};\n`,
					"utf8",
				);
			}
			const wsStore = new WorkspaceStore(userData);
			const sessStore = new SessionStore(userData);
			const ws = await wsStore.registerWorkspace({ path: repo, name: "Fresh1240" });
			const fileSvc = new WorkspaceFileService(wsStore);
			const searchSvc = new WorkspaceSearchService(fileSvc, sessStore);

			const r1 = await searchSvc.search({ searchId: "p207-1", workspaceId: ws.workspaceId, query: "OLD_P207_TOKEN", scope: "workspace" });
			assert.equal(r1.hits.length, 1);

			writeFileSync(join(repo, "d_0999.ts"), "export const V = 'NEW_P207_TOKEN_FRESH';\n", "utf8");
			const r2 = await searchSvc.search({ searchId: "p207-2", workspaceId: ws.workspaceId, query: "NEW_P207_TOKEN_FRESH", scope: "workspace" });
			assert.equal(r2.hits.length, 1);
		} finally {
			rmSync(userData, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("audit-package.mjs passes all slim-package and exclusion checks", () => {
		const scriptPath = resolve(process.cwd(), "scripts/audit-package.mjs");
		const out = execFileSync(process.execPath, [scriptPath], { encoding: "utf8", timeout: 15_000 });
		const parsed = JSON.parse(out);
		assert.equal(parsed.allPassed, true);
		for (const check of parsed.checks) {
			assert.equal(check.ok, true, `Package audit check failed: ${check.name} -> ${JSON.stringify(check.details)}`);
		}
	});
});
