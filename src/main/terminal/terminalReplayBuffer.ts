/**
 * Bounded block-chunked terminal replay buffer adapted from PiDeck
 * (`da612db88`, `src/main/terminal/terminalReplayBuffer.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 *
 * Note: this buffer is ONLY for UI tab-switch replay. Complete audit logs
 * are written separately by `SharedTerminalSession` BEFORE replay eviction.
 */

export const MAX_TERMINAL_REPLAY_BUFFER = 200_000;
const REPLAY_BLOCK_CHARS = 4096;

export type TerminalReplayBuffer = {
	chunks: string[];
	length: number;
};

export function createTerminalReplayBuffer(): TerminalReplayBuffer {
	return { chunks: [], length: 0 };
}

export function appendTerminalReplay(buffer: TerminalReplayBuffer, data: string): void {
	if (!data.length) return;
	let offset = 0;
	if (data.length >= MAX_TERMINAL_REPLAY_BUFFER) {
		buffer.chunks.length = 0;
		buffer.length = 0;
		offset = data.length - MAX_TERMINAL_REPLAY_BUFFER;
	}
	buffer.length += data.length - offset;

	const last = buffer.chunks.length - 1;
	if (last >= 0 && buffer.chunks[last].length < REPLAY_BLOCK_CHARS) {
		const count = Math.min(REPLAY_BLOCK_CHARS - buffer.chunks[last].length, data.length - offset);
		buffer.chunks[last] += data.slice(offset, offset + count);
		offset += count;
	}
	for (; offset < data.length; offset += REPLAY_BLOCK_CHARS) {
		buffer.chunks.push(data.slice(offset, offset + REPLAY_BLOCK_CHARS));
	}

	const discardBlocks = Math.floor((buffer.length - MAX_TERMINAL_REPLAY_BUFFER) / REPLAY_BLOCK_CHARS);
	if (discardBlocks > 0) {
		buffer.chunks.splice(0, discardBlocks);
		buffer.length -= discardBlocks * REPLAY_BLOCK_CHARS;
	}
}

export function terminalReplayText(buffer: TerminalReplayBuffer): string {
	return buffer.chunks.join("");
}
