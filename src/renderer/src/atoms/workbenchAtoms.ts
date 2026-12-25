import { atom, type PrimitiveAtom } from "jotai";
import type {
	AppInfo,
	AppSettings,
	ChatMessage,
	PendingUiRequest,
	RuntimeStateSnapshot,
	SessionRecord,
	TaskRecord,
	WorkspaceRecord,
} from "@shared/identity";
import { DEFAULT_APP_SETTINGS } from "@shared/identity";
import type { GitDiffScope, GitWorkspaceSummary } from "@shared/gitTypes";
import type { TerminalSessionSnapshot } from "@shared/terminalProtocol";

export interface SelectedDiffTarget {
	scope: GitDiffScope;
	path: string;
	oldPath?: string;
}

export type CenterViewMode = "session" | "diff" | "document";

export interface ActiveDocumentTarget {
	workspaceId: string;
	relativePath: string;
	line?: number;
	column?: number;
	headingId?: string;
	paragraphIndex?: number;
	tableIndex?: number;
	rowIndex?: number;
	colIndex?: number;
	highlightQuery?: string;
	openNonce?: number;
}

export interface DocumentViewState {
	scrollTop: number;
	inDocQuery: string;
	docxMode: "fast" | "preview";
	anchorBlockIdx?: number;
	anchorOffset?: number;
	visibleCount?: number;
	lastConsumedJumpNonce?: number;
}

export const appInfoAtom = atom<AppInfo | null>(null);
export const settingsAtom = atom<AppSettings>(DEFAULT_APP_SETTINGS);
export const workspacesAtom = atom<WorkspaceRecord[]>([]);
export const tasksAtom = atom<TaskRecord[]>([]);
export const sessionsByIdAtom = atom<Record<string, SessionRecord>>({});
export const runtimeStateBySessionIdAtom = atom<Record<string, RuntimeStateSnapshot>>({});
// Kept updated ONLY when a UI dialog opens/resolves (never on streaming text deltas) for Sidebar badges.
export const pendingUiBySessionIdAtom = atom<Record<string, PendingUiRequest[]>>({});
export const activeSessionIdAtom = atom<string | null>(null);
export const settingsOpenAtom = atom<boolean>(false);
export const statusBannerAtom = atom<string | null>(null);

// M3.2 / M5 / M5.1: Per-session primitive atoms with hot-6 LRU eviction, scroll anchors, height cache & lifecycle GC.
export const HOT_SESSION_LIMIT = 6;
export const MAX_DOC_VIEW_STATES = 32;

export type SessionSwitchHitKind = "data_cache_hit" | "cold_load" | "evicted_restore";

export interface SessionScrollAnchor {
	scrollTop: number;
	anchorMessageId?: string;
	anchorOffset?: number;
	atBottom?: boolean;
}

export interface AtomCacheMetrics {
	hotSessions: number;
	evictedSessions: number;
	messageAtoms: number;
	draftAtoms: number;
	pendingUiAtoms: number;
	scrollAtoms: number;
	scrollAnchorAtoms: number;
	heightCacheSessions: number;
	docViewStates: number;
}

interface AtomStoreLike {
	get: <T>(a: PrimitiveAtom<T>) => T;
	set: <T>(a: PrimitiveAtom<T>, v: T) => void;
}

const sessionMessagesAtoms = new Map<string, PrimitiveAtom<ChatMessage[]>>();
const sessionDraftAtoms = new Map<string, PrimitiveAtom<string>>();
const sessionPendingUiAtoms = new Map<string, PrimitiveAtom<PendingUiRequest[]>>();
const sessionScrollTopAtoms = new Map<string, PrimitiveAtom<number>>();
const sessionScrollAnchorAtoms = new Map<string, PrimitiveAtom<SessionScrollAnchor>>();
const sessionMessageHeights = new Map<string, Map<string, number>>();
const hotSessionOrder: string[] = [];
const evictedSessionIds = new Set<string>();
const docViewStateOrder: string[] = [];

function getOrCreateAtom<T>(map: Map<string, PrimitiveAtom<T>>, sessionId: string, initial: T): PrimitiveAtom<T> {
	let a = map.get(sessionId);
	if (!a) {
		a = atom<T>(initial);
		map.set(sessionId, a);
	}
	return a;
}

export function getSessionMessagesAtom(sessionId: string): PrimitiveAtom<ChatMessage[]> {
	return getOrCreateAtom(sessionMessagesAtoms, sessionId, []);
}

export function getSessionDraftAtom(sessionId: string): PrimitiveAtom<string> {
	return getOrCreateAtom(sessionDraftAtoms, sessionId, "");
}

export function getSessionPendingUiAtom(sessionId: string): PrimitiveAtom<PendingUiRequest[]> {
	return getOrCreateAtom(sessionPendingUiAtoms, sessionId, []);
}

export function getSessionScrollTopAtom(sessionId: string): PrimitiveAtom<number> {
	return getOrCreateAtom(sessionScrollTopAtoms, sessionId, 0);
}

export function getSessionScrollAnchorAtom(sessionId: string): PrimitiveAtom<SessionScrollAnchor> {
	return getOrCreateAtom(sessionScrollAnchorAtoms, sessionId, { scrollTop: 0, atBottom: false });
}

export function getSessionMessageHeightMap(sessionId: string): Map<string, number> {
	let map = sessionMessageHeights.get(sessionId);
	if (!map) {
		map = new Map<string, number>();
		sessionMessageHeights.set(sessionId, map);
	}
	return map;
}

function evictExcessHotSessions(
	store: AtomStoreLike,
	activeSessionId: string | null,
	protectedSessionIds: Set<string>,
	canEvict: (id: string) => boolean,
): string[] {
	const evictedIds: string[] = [];
	while (hotSessionOrder.length > HOT_SESSION_LIMIT) {
		const victimIdx = hotSessionOrder.findIndex(
			(cand) => cand !== activeSessionId && !protectedSessionIds.has(cand) && canEvict(cand),
		);
		if (victimIdx < 0) break;
		const [victimId] = hotSessionOrder.splice(victimIdx, 1);
		evictedSessionIds.add(victimId);
		const msgAtom = sessionMessagesAtoms.get(victimId);
		if (msgAtom && store.get(msgAtom).length > 0) {
			store.set(msgAtom, []);
		}
		evictedIds.push(victimId);
	}
	return evictedIds;
}

/**
 * M5.1 (P1-19): Enforce the hot-6 budget without reordering sessions, e.g., when a
 * newly created session finishes streaming or receives its persisted `sessionFile`.
 */
export function enforceHotSessionBudget(
	store: AtomStoreLike,
	activeSessionId: string | null,
	protectedSessionIds: Set<string>,
	canEvict: (id: string) => boolean,
): string[] {
	return evictExcessHotSessions(store, activeSessionId, protectedSessionIds, canEvict);
}

/**
 * M5 / M5.1: Record access to `sessionId` in the hot-6 LRU pool. When exceeding `HOT_SESSION_LIMIT`,
 * evict the oldest idle, non-protected, disk-backed session by clearing its in-memory message
 * array while keeping lightweight `scrollTop`, `scrollAnchor`, and `draft` anchors intact.
 */
export function touchHotSession(
	store: AtomStoreLike,
	sessionId: string,
	protectedSessionIds: Set<string>,
	canEvict: (id: string) => boolean,
): { hitKind: SessionSwitchHitKind; evictedIds: string[] } {
	const existingIdx = hotSessionOrder.indexOf(sessionId);
	let hitKind: SessionSwitchHitKind;
	if (existingIdx >= 0) {
		hitKind = "data_cache_hit";
		hotSessionOrder.splice(existingIdx, 1);
		hotSessionOrder.push(sessionId);
	} else if (evictedSessionIds.has(sessionId)) {
		hitKind = "evicted_restore";
		evictedSessionIds.delete(sessionId);
		hotSessionOrder.push(sessionId);
	} else {
		hitKind = "cold_load";
		hotSessionOrder.push(sessionId);
	}

	const evictedIds = evictExcessHotSessions(store, sessionId, protectedSessionIds, canEvict);
	return { hitKind, evictedIds };
}

/** M5 / M5.1: Prune all per-session atoms, height caches, and record maps for archived or deleted sessions. */
export function pruneDeletedSessionAtoms(store: AtomStoreLike, liveSessionIds: Set<string>): number {
	const pruned = new Set<string>();
	for (const map of [
		sessionMessagesAtoms,
		sessionDraftAtoms,
		sessionPendingUiAtoms,
		sessionScrollTopAtoms,
		sessionScrollAnchorAtoms,
		sessionMessageHeights,
	] as Array<Map<string, unknown>>) {
		for (const sid of Array.from(map.keys())) {
			if (!liveSessionIds.has(sid)) {
				map.delete(sid);
				pruned.add(sid);
			}
		}
	}
	for (let i = hotSessionOrder.length - 1; i >= 0; i -= 1) {
		const sid = hotSessionOrder[i];
		if (!liveSessionIds.has(sid)) {
			hotSessionOrder.splice(i, 1);
			pruned.add(sid);
		}
	}
	for (const sid of Array.from(evictedSessionIds)) {
		if (!liveSessionIds.has(sid)) {
			evictedSessionIds.delete(sid);
			pruned.add(sid);
		}
	}

	const pruneRecord = <T,>(recAtom: PrimitiveAtom<Record<string, T>>) => {
		const cur = store.get(recAtom);
		let changed = false;
		const next: Record<string, T> = {};
		for (const [k, v] of Object.entries(cur)) {
			if (liveSessionIds.has(k)) {
				next[k] = v;
			} else {
				changed = true;
				pruned.add(k);
			}
		}
		if (changed) store.set(recAtom, next);
	};

	pruneRecord(activeDocumentBySessionIdAtom);
	pruneRecord(selectedDiffBySessionIdAtom);
	pruneRecord(centerViewModeBySessionIdAtom);
	pruneRecord(pendingUiBySessionIdAtom);

	return pruned.size;
}

/** M5: Update per-document view state with strict 32-entry LRU bound. */
export function setDocViewStateBounded(
	store: AtomStoreLike,
	key: string,
	patch: Partial<DocumentViewState>,
): void {
	const prev = store.get(docViewStateByKeyAtom);
	const cur = prev[key] ?? { scrollTop: 0, inDocQuery: "", docxMode: "fast" as const };
	const next: Record<string, DocumentViewState> = { ...prev, [key]: { ...cur, ...patch } };

	const existingIdx = docViewStateOrder.indexOf(key);
	if (existingIdx >= 0) docViewStateOrder.splice(existingIdx, 1);
	docViewStateOrder.push(key);

	while (docViewStateOrder.length > MAX_DOC_VIEW_STATES) {
		const oldest = docViewStateOrder.shift();
		if (oldest) delete next[oldest];
	}
	store.set(docViewStateByKeyAtom, next);
}

export function getAtomCacheMetrics(store?: Pick<AtomStoreLike, "get">): AtomCacheMetrics {
	return {
		hotSessions: hotSessionOrder.length,
		evictedSessions: evictedSessionIds.size,
		messageAtoms: sessionMessagesAtoms.size,
		draftAtoms: sessionDraftAtoms.size,
		pendingUiAtoms: sessionPendingUiAtoms.size,
		scrollAtoms: sessionScrollTopAtoms.size,
		scrollAnchorAtoms: sessionScrollAnchorAtoms.size,
		heightCacheSessions: sessionMessageHeights.size,
		docViewStates: store ? Object.keys(store.get(docViewStateByKeyAtom)).length : docViewStateOrder.length,
	};
}

export function resetAtomCachesForTests(store?: AtomStoreLike): void {
	sessionMessagesAtoms.clear();
	sessionDraftAtoms.clear();
	sessionPendingUiAtoms.clear();
	sessionScrollTopAtoms.clear();
	sessionScrollAnchorAtoms.clear();
	sessionMessageHeights.clear();
	hotSessionOrder.length = 0;
	evictedSessionIds.clear();
	docViewStateOrder.length = 0;
	if (store) {
		store.set(docViewStateByKeyAtom, {});
		store.set(activeDocumentBySessionIdAtom, {});
		store.set(selectedDiffBySessionIdAtom, {});
		store.set(centerViewModeBySessionIdAtom, {});
		store.set(pendingUiBySessionIdAtom, {});
	}
}

// M2 / M3.1 / M3.2: Per-workspace and per-task Git summaries + live revision counter for DiffViewerPanel.
export const gitSummaryByWorkspaceIdAtom = atom<Record<string, GitWorkspaceSummary>>({});
export const gitSummaryByTaskIdAtom = atom<Record<string, GitWorkspaceSummary>>({});
export const gitRevisionByWorkspaceIdAtom = atom<Record<string, number>>({});
export const selectedDiffBySessionIdAtom = atom<Record<string, SelectedDiffTarget | null>>({});
export const centerViewModeBySessionIdAtom = atom<Record<string, CenterViewMode>>({});

// M4: Per-session active document & view state cache, plus Quick Open / Search modal flags.
export const activeDocumentBySessionIdAtom = atom<Record<string, ActiveDocumentTarget | null>>({});
export const docViewStateByKeyAtom = atom<Record<string, DocumentViewState>>({});
export const quickOpenOpenAtom = atom<boolean>(false);
export const workspaceSearchOpenAtom = atom<boolean>(false);

// M3: Embedded shared SSH / local / mock-device terminal state.
export const terminalsByIdAtom = atom<Record<string, TerminalSessionSnapshot>>({});
export const activeTerminalIdAtom = atom<string | null>(null);
export const pinnedTerminalIdAtom = atom<string | null>(null);
