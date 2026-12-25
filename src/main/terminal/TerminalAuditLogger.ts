import { appendFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	DEFAULT_TERMINAL_LOG_MAX_BYTES,
	type TerminalController,
	type TerminalJsonlLogEntry,
	type TerminalLogEventType,
	type TerminalOutcomeStatus,
} from "../../shared/terminalProtocol";

const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Purge expired YYYY-MM-DD log folders strictly inside `logRoot`.
 * Never touches directories outside `logRoot`.
 */
export async function purgeExpiredLogs(logRoot: string, retentionDays: number, now: Date = new Date()): Promise<number> {
	const days = Math.max(1, Math.floor(retentionDays));
	const cutoffMs = now.getTime() - days * 24 * 60 * 60 * 1000;
	let removed = 0;
	let entries: string[];
	try {
		entries = await readdir(logRoot);
	} catch {
		return 0;
	}
	for (const name of entries) {
		if (!DATE_DIR_RE.test(name)) continue;
		const parsedMs = Date.parse(`${name}T23:59:59.999Z`);
		if (!Number.isFinite(parsedMs) || parsedMs >= cutoffMs) continue;
		const target = join(logRoot, name);
		try {
			await rm(target, { recursive: true, force: true });
			removed += 1;
		} catch {
			// Skip locked directory; retry on next startup.
		}
	}
	return removed;
}

export interface LogSink {
	append(filePath: string, data: string): Promise<void>;
	size(filePath: string): Promise<number>;
}

const defaultLogSink: LogSink = {
	async append(filePath: string, data: string): Promise<void> {
		await appendFile(filePath, data, "utf8");
	},
	async size(filePath: string): Promise<number> {
		try {
			const s = await stat(filePath);
			return s.size;
		} catch {
			return 0;
		}
	},
};

/** Format a Date in local timezone ISO-8601 form, e.g. 2026-12-25T10:30:00.123+08:00. */
export function formatIsoWithTimezone(date: Date): string {
	const pad = (n: number, width = 2) => String(Math.floor(Math.abs(n))).padStart(width, "0");
	const offsetMin = -date.getTimezoneOffset();
	const sign = offsetMin >= 0 ? "+" : "-";
	const hh = pad(Math.floor(Math.abs(offsetMin) / 60));
	const mm = pad(Math.abs(offsetMin) % 60);
	return (
		`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
		`T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
		`${sign}${hh}:${mm}`
	);
}

function formatLocalDateDir(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function safeId(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
	return cleaned.slice(0, 48) || "item";
}

interface QueuedLogWrite {
	dateDir: string;
	connectionEpoch: number;
	humanLine: string;
	jsonlLine: string;
}

interface LogStreamState {
	partIndex: number;
	currentBytes: number;
	dirReady: boolean;
}

export interface TerminalAuditLoggerOptions {
	logRoot: string;
	taskId: string;
	hostAlias: string;
	terminalId: string;
	maxLogFileBytes?: number;
	maxLogQueueSize?: number;
	logSink?: LogSink;
	now?: () => Date;
}

/**
 * Dual-format (`.log` + `.jsonl`) append-only terminal audit logger with
 * size rotation, bounded queue overflow protection, and explicit `log_gap` markers.
 */
export class TerminalAuditLogger {
	private readonly logRoot: string;
	private readonly taskId: string;
	private readonly hostAlias: string;
	private readonly terminalId: string;
	private readonly maxLogFileBytes: number;
	private readonly maxLogQueueSize: number;
	private readonly logSink: LogSink;
	private readonly now: () => Date;

	private queue: QueuedLogWrite[] = [];
	private flushPromise: Promise<void> | null = null;
	private healthy = true;
	private gapCount = 0;
	private currentDateDir = "";
	// P1-13: isolate rotation and dir-ready state strictly per (dateDir, connectionEpoch).
	private readonly streamStates = new Map<string, LogStreamState>();

	constructor(options: TerminalAuditLoggerOptions) {
		this.logRoot = options.logRoot;
		this.taskId = options.taskId;
		this.hostAlias = options.hostAlias;
		this.terminalId = options.terminalId;
		this.maxLogFileBytes = options.maxLogFileBytes ?? DEFAULT_TERMINAL_LOG_MAX_BYTES;
		this.maxLogQueueSize = options.maxLogQueueSize ?? 256;
		this.logSink = options.logSink ?? defaultLogSink;
		this.now = options.now ?? (() => new Date());
	}

	get isHealthy(): boolean {
		return this.healthy;
	}

	get gaps(): number {
		return this.gapCount;
	}

	resetForReconnect(): void {
		// P1-13: queued writes from prior epochs carry their own dateDir + connectionEpoch,
		// so reconnect leaves prior streamStates intact and starts the new epoch lazily at part 0.
	}

	private getStreamState(dateDir: string, connectionEpoch: number): LogStreamState {
		const key = `${dateDir}::${connectionEpoch}`;
		let state = this.streamStates.get(key);
		if (!state) {
			state = { partIndex: 0, currentBytes: 0, dirReady: false };
			this.streamStates.set(key, state);
		}
		return state;
	}

	private buildPaths(dateDir: string, connectionEpoch: number, partIndex: number): { logDir: string; humanLogPath: string; jsonlLogPath: string } {
		const logDir = join(this.logRoot, dateDir, safeId(this.taskId));
		const suffix = partIndex > 0 ? `.${partIndex}` : "";
		const base = `${safeId(this.hostAlias)}_${safeId(this.terminalId)}_${connectionEpoch}${suffix}`;
		return {
			logDir,
			humanLogPath: join(logDir, `${base}.log`),
			jsonlLogPath: join(logDir, `${base}.jsonl`),
		};
	}

	getCurrentLogPaths(connectionEpoch: number): { logDir: string; humanLogPath: string; jsonlLogPath: string } {
		const dateDir = this.currentDateDir || formatLocalDateDir(this.now());
		const state = this.streamStates.get(`${dateDir}::${connectionEpoch}`);
		return this.buildPaths(dateDir, connectionEpoch, state?.partIndex ?? 0);
	}

	enqueue(input: {
		connectionEpoch: number;
		seq: number;
		source: TerminalController | "device" | "host";
		sessionId: string | null;
		eventType: TerminalLogEventType;
		status: TerminalOutcomeStatus | "ok";
		commandId: string | null;
		text: string;
		gapReason?: string | null;
	}): void {
		const date = this.now();
		const timestamp = formatIsoWithTimezone(date);
		const dateDir = formatLocalDateDir(date);
		this.currentDateDir = dateDir;

		if (this.queue.length >= this.maxLogQueueSize) {
			this.gapCount += 1;
			this.healthy = false;
			const gapEntry: TerminalJsonlLogEntry = {
				timestamp,
				taskId: this.taskId,
				sessionId: input.sessionId,
				terminalId: this.terminalId,
				connectionEpoch: input.connectionEpoch,
				commandId: input.commandId,
				seq: input.seq,
				source: "host",
				eventType: "log_gap",
				status: "unknown",
				durationMs: null,
				exitCode: null,
				gapReason: "log_queue_overflow",
			};
			this.queue[this.queue.length - 1] = {
				dateDir,
				connectionEpoch: input.connectionEpoch,
				humanLine: `[${timestamp}] [host] [LOG_GAP] log_queue_overflow\n`,
				jsonlLine: `${JSON.stringify(gapEntry)}\n`,
			};
			return;
		}

		const entry: TerminalJsonlLogEntry = {
			timestamp,
			taskId: this.taskId,
			sessionId: input.sessionId,
			terminalId: this.terminalId,
			connectionEpoch: input.connectionEpoch,
			commandId: input.commandId,
			seq: input.seq,
			source: input.source,
			eventType: input.eventType,
			status: input.status,
			durationMs: null,
			exitCode: null,
			gapReason: input.gapReason ?? null,
			text: input.text,
		};
		const safeText = input.text.replace(/\r?\n$/, "");
		const humanLine = `[${timestamp}] [${input.source}] [${input.eventType}] ${safeText}\n`;
		const jsonlLine = `${JSON.stringify(entry)}\n`;
		this.queue.push({ dateDir, connectionEpoch: input.connectionEpoch, humanLine, jsonlLine });

		if (!this.flushPromise) {
			this.flushPromise = this.drain().finally(() => {
				this.flushPromise = null;
				if (this.queue.length > 0 && this.healthy) {
					this.flushPromise = this.drain().finally(() => {
						this.flushPromise = null;
					});
				}
			});
		}
	}

	async flush(): Promise<void> {
		while (this.flushPromise) {
			await this.flushPromise;
		}
	}

	private async drain(): Promise<void> {
		while (this.queue.length > 0) {
			const item = this.queue.shift()!;
			const addedBytes = Buffer.byteLength(item.jsonlLine, "utf8");
			try {
				const state = this.getStreamState(item.dateDir, item.connectionEpoch);
				const paths = this.buildPaths(item.dateDir, item.connectionEpoch, state.partIndex);
				if (!state.dirReady) {
					await mkdir(paths.logDir, { recursive: true });
					state.currentBytes = await this.logSink.size(paths.jsonlLogPath);
					state.dirReady = true;
				}
				if (state.currentBytes > 0 && state.currentBytes + addedBytes > this.maxLogFileBytes) {
					state.partIndex += 1;
					state.currentBytes = 0;
				}
				const target = this.buildPaths(item.dateDir, item.connectionEpoch, state.partIndex);
				await this.logSink.append(target.humanLogPath, item.humanLine);
				await this.logSink.append(target.jsonlLogPath, item.jsonlLine);
				state.currentBytes += addedBytes;
			} catch {
				this.gapCount += 1;
				this.healthy = false;
				this.queue.length = 0;
				return;
			}
		}
	}
}
