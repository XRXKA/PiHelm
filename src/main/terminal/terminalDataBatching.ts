/**
 * PTY output batcher adapted from PiDeck (`da612db88`, `src/main/terminal/terminalDataBatching.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 *
 * Always call `flush()` before emitting exit events or removing a runtime.
 */

export type TerminalDataBatcher = {
	push: (data: string) => void;
	flush: () => void;
	dispose: () => void;
};

export const TERMINAL_BATCH_MS = 16;
export const TERMINAL_BATCH_MAX_CHARS = 64_000;

export function createTerminalDataBatcher(
	emit: (data: string) => void,
	options?: { batchMs?: number; maxChars?: number },
): TerminalDataBatcher {
	const batchMs = options?.batchMs ?? TERMINAL_BATCH_MS;
	const maxChars = options?.maxChars ?? TERMINAL_BATCH_MAX_CHARS;
	let pending = "";
	let timer: NodeJS.Timeout | null = null;

	function flush() {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		if (!pending) return;
		const data = pending;
		pending = "";
		emit(data);
	}

	function push(data: string) {
		if (!data) return;
		pending += data;
		if (pending.length >= maxChars) {
			flush();
			return;
		}
		if (!timer) {
			timer = setTimeout(flush, batchMs);
			timer.unref?.();
		}
	}

	function dispose() {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		pending = "";
	}

	return { push, flush, dispose };
}
