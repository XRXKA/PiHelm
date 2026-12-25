import {
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	watch,
	writeFileSync,
	type FSWatcher,
} from "node:fs";
import { join } from "node:path";

/**
 * Version-scoped single-instance lock adapted from PiDeck (`da612db88`, `src/main/singleInstance.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 *
 * Lives strictly under `<userData>/instance-locks/<version>.lock` so PiHelm never
 * collides with PiDeck or isolated test instances.
 */

export interface LockPayload {
	pid: number;
	version: string;
	startedAt: number;
}

export interface SingleInstanceHandle {
	isPrimary: boolean;
	lockPath: string;
	dispose: () => void;
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		return code === "EPERM";
	}
}

function safeVersionKey(version: string): string {
	return version.replace(/[^A-Za-z0-9._-]+/g, "_") || "0.0.0";
}

function readLock(lockPath: string): LockPayload | null {
	try {
		const raw = readFileSync(lockPath, "utf8");
		const parsed = JSON.parse(raw) as Partial<LockPayload>;
		if (typeof parsed.pid === "number" && typeof parsed.version === "string") {
			return {
				pid: parsed.pid,
				version: parsed.version,
				startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
			};
		}
		return null;
	} catch {
		return null;
	}
}

export function acquireVersionSingleInstance(
	userDataDir: string,
	version: string,
	onFocusRequest?: (argv: string[]) => void,
): SingleInstanceHandle {
	const locksDir = join(userDataDir, "instance-locks");
	mkdirSync(locksDir, { recursive: true });
	const key = safeVersionKey(version);
	const lockPath = join(locksDir, `${key}.lock`);
	const focusPath = join(locksDir, `${key}.focus`);

	const writeMyLock = (): void => {
		const payload: LockPayload = { pid: process.pid, version, startedAt: Date.now() };
		writeFileSync(lockPath, JSON.stringify(payload), "utf8");
	};

	if (existsSync(lockPath)) {
		const existing = readLock(lockPath);
		if (existing && existing.pid !== process.pid && isPidAlive(existing.pid)) {
			// Signal the existing primary instance to focus.
			try {
				writeFileSync(
					focusPath,
					JSON.stringify({ at: Date.now(), fromPid: process.pid, argv: process.argv.slice(1) }),
					"utf8",
				);
			} catch {
				// Ignore focus write failure; still report non-primary.
			}
			return { isPrimary: false, lockPath, dispose: () => {} };
		}
		// Stale lock from a dead process: reclaim.
		try {
			unlinkSync(lockPath);
		} catch {
			// Ignore race
		}
	}

	writeMyLock();

	let watcher: FSWatcher | null = null;
	if (onFocusRequest) {
		try {
			watcher = watch(locksDir, (_event, filename) => {
				if (filename !== `${key}.focus`) return;
				if (!existsSync(focusPath)) return;
				try {
					const raw = readFileSync(focusPath, "utf8");
					const parsed = JSON.parse(raw) as { argv?: string[] };
					unlinkSync(focusPath);
					onFocusRequest(Array.isArray(parsed.argv) ? parsed.argv : []);
				} catch {
					// Ignore malformed focus notification
				}
			});
		} catch {
			watcher = null;
		}
	}

	let disposed = false;
	return {
		isPrimary: true,
		lockPath,
		dispose: () => {
			if (disposed) return;
			disposed = true;
			watcher?.close();
			watcher = null;
			const current = readLock(lockPath);
			if (current && current.pid === process.pid) {
				try {
					unlinkSync(lockPath);
				} catch {
					// Already removed
				}
			}
		},
	};
}
