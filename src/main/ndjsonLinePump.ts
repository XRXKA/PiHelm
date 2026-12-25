/**
 * Buffer-segmented stdio NDJSON line pump.
 * Adapted from PiDeck (`da612db88`, `src/main/ndjsonLinePump.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 */

export type NdjsonLinePump = {
	push(chunk: Buffer | string): void;
	end(): void;
	reset(): number;
	discardUntilNewline(): number;
	peekHead(maxBytes: number): string;
	readonly bufferedBytes: number;
	readonly discarding: boolean;
};

export function createNdjsonLinePump(onLine: (line: string) => boolean | void): NdjsonLinePump {
	let chunks: Buffer[] = [];
	let totalBytes = 0;
	let headSearched = 0;
	let discarding = false;

	const dispatch = (line: Buffer): boolean => {
		const body = line.length > 0 && line[line.length - 1] === 0x0d ? line.subarray(0, -1) : line;
		return onLine(body.toString("utf8")) !== false;
	};

	const drain = (): void => {
		for (;;) {
			const head = chunks[0];
			const headLf = head ? head.indexOf(0x0a, headSearched) : -1;
			if (headLf !== -1) {
				const line = head.subarray(0, headLf);
				const rest = head.subarray(headLf + 1);
				totalBytes -= headLf + 1;
				if (rest.length > 0) {
					chunks[0] = rest;
					headSearched = 0;
				} else {
					chunks.shift();
					headSearched = 0;
				}
				if (!dispatch(line)) return;
				continue;
			}
			if (chunks.length > 1) {
				const lastIdx = chunks.length - 1;
				const last = chunks[lastIdx];
				const lastLf = last.indexOf(0x0a);
				if (lastLf !== -1) {
					const parts = chunks.slice();
					parts[lastIdx] = last.subarray(0, lastLf);
					const line = parts.length === 1 ? parts[0] : Buffer.concat(parts);
					totalBytes -= line.length + 1;
					const rest = last.subarray(lastLf + 1);
					chunks = rest.length > 0 ? [rest] : [];
					headSearched = 0;
					if (!dispatch(line)) return;
					continue;
				}
			}
			headSearched = head ? head.length : 0;
			return;
		}
	};

	const clear = (): number => {
		const dropped = totalBytes;
		chunks = [];
		totalBytes = 0;
		headSearched = 0;
		return dropped;
	};

	return {
		push(chunk: Buffer | string): void {
			let bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			if (bytes.length === 0) return;
			if (discarding) {
				const lf = bytes.indexOf(0x0a);
				if (lf === -1) return;
				discarding = false;
				bytes = bytes.subarray(lf + 1);
				if (bytes.length === 0) return;
			}
			chunks.push(bytes);
			totalBytes += bytes.length;
			drain();
		},
		end(): void {
			if (discarding) {
				discarding = false;
				clear();
				return;
			}
			if (chunks.length === 0) return;
			const line = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
			chunks = [];
			totalBytes = 0;
			headSearched = 0;
			dispatch(line);
		},
		reset(): number {
			discarding = false;
			return clear();
		},
		discardUntilNewline(): number {
			discarding = true;
			return clear();
		},
		peekHead(maxBytes: number): string {
			const wanted = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
			const parts: Buffer[] = [];
			let taken = 0;
			for (const piece of chunks) {
				if (taken >= wanted) break;
				const slice = piece.subarray(0, wanted - taken);
				parts.push(slice);
				taken += slice.length;
			}
			return Buffer.concat(parts).toString("utf8");
		},
		get bufferedBytes(): number {
			return totalBytes;
		},
		get discarding(): boolean {
			return discarding;
		},
	};
}
