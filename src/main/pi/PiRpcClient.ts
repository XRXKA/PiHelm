import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { LARGE_NDJSON_LINE_PARSE_CHARS, MAX_NDJSON_LINE_BYTES } from "../ndjsonLineGuards";
import { createNdjsonLinePump } from "../ndjsonLinePump";

/**
 * Strict JSONL RPC client for Pi stdio mode.
 * Adapted from PiDeck (`da612db88`, `src/main/pi/PiRpcClient.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 */

export type RpcResponse = {
	id?: string;
	type: "response";
	command: string;
	success: boolean;
	data?: unknown;
	error?: string;
};

type PendingRequest = {
	resolve: (response: RpcResponse) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
};

export const LARGE_RPC_LINE_PARSE_CHARS = LARGE_NDJSON_LINE_PARSE_CHARS;
export const MAX_RPC_LINE_BYTES = MAX_NDJSON_LINE_BYTES;

const OVERFLOW_HEAD_BYTES = 4096;
const FRAME_HEAD_FIELDS = /"(type|command|method|id)"\s*:\s*"([^"\\]{1,48})"/g;

function describeFrameHead(head: string): string {
	const seen = new Set<string>();
	const fields: string[] = [];
	for (const match of head.matchAll(FRAME_HEAD_FIELDS)) {
		if (seen.has(match[1])) continue;
		seen.add(match[1]);
		fields.push(`${match[1]}=${match[2]}`);
	}
	return fields.length > 0 ? ` (frame: ${fields.join(" ")})` : "";
}

export class PiRpcClient extends EventEmitter {
	private readonly linePump = createNdjsonLinePump((line) => {
		this.handleLine(line);
		return true;
	});
	private readonly pending = new Map<string, PendingRequest>();
	private parseQueue: Promise<void> = Promise.resolve();
	private queuedLines = 0;
	private closed = false;
	private closeReason: Error | null = null;

	constructor(
		private readonly stdin: NodeJS.WritableStream,
		stdout: NodeJS.ReadableStream,
	) {
		super();
		this.stdin.on("error", () => {});
		stdout.on("data", (chunk) => this.consumeChunk(chunk));
		stdout.on("end", () => this.consumeEnd());
	}

	request(command: Record<string, unknown>, timeoutMs = 30_000): Promise<RpcResponse> {
		const id = String(command.id ?? randomUUID());
		const payload = { ...command, id };

		if (this.closed) {
			return Promise.reject(
				this.closeReason
					? new Error(`${this.closeReason.message} (RPC command not sent: ${String(command.type)})`)
					: new Error(`RPC client closed: ${String(command.type)}`),
			);
		}

		const promise = new Promise<RpcResponse>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`RPC command timed out after ${timeoutMs}ms: ${String(command.type)}`));
			}, timeoutMs);

			this.pending.set(id, { resolve, reject, timer });
		});

		this.write(payload);
		return promise;
	}

	notify(command: Record<string, unknown>): void {
		this.write(command);
	}

	sendRaw(payload: Record<string, unknown>): void {
		if (this.closed) return;
		this.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	close(error?: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.closeReason = error ?? null;
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(error ?? new Error(`RPC client closed before response: ${id}`));
		}
		this.pending.clear();
	}

	private write(payload: Record<string, unknown>): void {
		if (this.closed) return;
		this.emit("log", { direction: "send", data: payload });
		this.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	private consumeChunk(chunk: Buffer | string): void {
		this.linePump.push(chunk);
		if (this.closed || this.linePump.bufferedBytes <= MAX_RPC_LINE_BYTES) return;
		const head = this.linePump.peekHead(OVERFLOW_HEAD_BYTES);
		const droppedBytes = this.linePump.discardUntilNewline();
		this.emit(
			"protocol-error",
			`rpc line buffer overflow: dropped ${droppedBytes} bytes without newline${describeFrameHead(head)}; re-aligning at next line break`,
		);
	}

	private consumeEnd(): void {
		this.linePump.end();
	}

	private handleLine(line: string): void {
		if (!line.trim()) return;
		const large = line.length > LARGE_RPC_LINE_PARSE_CHARS;
		if (!large && this.queuedLines === 0) {
			this.dispatchParsedLine(line);
			return;
		}
		this.queuedLines += 1;
		this.parseQueue = this.parseQueue.then(
			() =>
				new Promise<void>((resolve) => {
					const run = () => {
						try {
							this.dispatchParsedLine(line);
						} finally {
							this.queuedLines -= 1;
							resolve();
						}
					};
					if (large) setImmediate(run);
					else queueMicrotask(run);
				}),
		);
	}

	private dispatchParsedLine(line: string): void {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			this.emit("protocol-error", line);
			return;
		}

		this.emit("log", { direction: "recv", data: message });

		if (this.isResponse(message) && message.id && this.pending.has(message.id)) {
			const pending = this.pending.get(message.id)!;
			this.pending.delete(message.id);
			clearTimeout(pending.timer);
			pending.resolve(message);
			return;
		}

		this.emit("event", message);
	}

	private isResponse(value: unknown): value is RpcResponse {
		return Boolean(value && typeof value === "object" && (value as { type?: unknown }).type === "response");
	}
}
