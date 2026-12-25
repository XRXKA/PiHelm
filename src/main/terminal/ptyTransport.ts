import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { Duplex } from "node:stream";
import type { TerminalKind } from "../../shared/terminalProtocol";
import { loadNodePty } from "./nodePtyRuntime";

export interface PtyTransportHandle {
	stream: Duplex;
	pid?: number;
	backend: "node-pty" | "pipe-mock";
	resize(cols: number, rows: number): void;
	kill(): void;
	onExit(cb: (exitCode: number | null) => void): void;
}

export interface SpawnTransportInput {
	kind: TerminalKind;
	host?: string;
	port?: number;
	account?: string;
	cwd?: string;
	cols?: number;
	rows?: number;
	mockScriptPath?: string;
}

const UNSAFE_SSH_VALUE_RE = /[\s\x00-\x1f\x7f]/;

/**
 * Validate OpenSSH host/account arguments strictly to prevent option/argument injection.
 */
export function buildSafeSshArgs(host: string, account: string, port = 22): string[] {
	const h = host.trim();
	const a = account.trim();
	if (!h || h.startsWith("-") || UNSAFE_SSH_VALUE_RE.test(h)) {
		throw new Error(`Invalid SSH host: "${host}"`);
	}
	if (!a || a.startsWith("-") || UNSAFE_SSH_VALUE_RE.test(a)) {
		throw new Error(`Invalid SSH account: "${account}"`);
	}
	const p = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 22;
	// Never pass StrictHostKeyChecking=no or embed passwords in CLI arguments.
	return [
		"-tt",
		"-o",
		"StrictHostKeyChecking=ask",
		"-o",
		"ServerAliveInterval=30",
		"-o",
		"ServerAliveCountMax=3",
		"-p",
		String(p),
		`${a}@${h}`,
	];
}

function findSystemNode(): string {
	const pathValue = process.env.PATH ?? process.env.Path ?? "";
	const dirs = pathValue.split(delimiter).filter(Boolean);
	const names = process.platform === "win32" ? ["node.exe", "node"] : ["node"];
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = join(dir, name);
			if (existsSync(candidate)) return candidate;
		}
	}
	return process.execPath;
}

function resolveDefaultShell(): { file: string; args: string[] } {
	if (process.platform === "win32") {
		const comSpec = process.env.ComSpec?.trim();
		return { file: comSpec && existsSync(comSpec) ? comSpec : "powershell.exe", args: [] };
	}
	return { file: process.env.SHELL?.trim() || "/bin/bash", args: ["-l"] };
}

function buildCleanEnv(extra?: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v === undefined) continue;
		if (k.startsWith("ELECTRON_") || k === "NODE_OPTIONS" || k.startsWith("PIHELM_E2E")) continue;
		env[k] = v;
	}
	if (!env.TERM) env.TERM = "xterm-256color";
	if (extra) {
		for (const [k, v] of Object.entries(extra)) env[k] = v;
	}
	return env;
}

export function spawnPtyTransport(input: SpawnTransportInput): PtyTransportHandle {
	const cols = input.cols ?? 100;
	const rows = input.rows ?? 24;
	const cwd = input.cwd && existsSync(input.cwd) ? input.cwd : process.cwd();

	let file: string;
	let args: string[];
	let envPatch: Record<string, string> | undefined;

	if (input.kind === "ssh") {
		if (process.platform === "win32") {
			const winSsh = join(process.env.SystemRoot || "C:\\Windows", "System32", "OpenSSH", "ssh.exe");
			file = existsSync(winSsh) ? winSsh : "ssh.exe";
		} else {
			file = "ssh";
		}
		args = buildSafeSshArgs(input.host ?? "", input.account ?? "", input.port ?? 22);
	} else if (input.kind === "mock-device") {
		const script = input.mockScriptPath;
		if (!script || !existsSync(script)) {
			throw new Error(`Mock device CLI script not found: ${script ?? "(unset)"}`);
		}
		file = findSystemNode();
		args = [script];
		if (file === process.execPath && process.versions.electron) {
			envPatch = { ELECTRON_RUN_AS_NODE: "1" };
		}
	} else {
		const sh = resolveDefaultShell();
		file = sh.file;
		args = sh.args;
	}

	const env = buildCleanEnv(envPatch);

	// Prefer real node-pty (ConPTY on Windows, PTY on POSIX).
	// Only mock-device may fall back to pipe stdio if node-pty is unavailable.
	try {
		const nodePty = loadNodePty();
		const ptyProc = nodePty.spawn(file, args, {
			name: "xterm-256color",
			cols,
			rows,
			cwd,
			env,
		});

		const exitListeners: Array<(exitCode: number | null) => void> = [];
		let closed = false;

		const stream = new Duplex({
			read() {},
			write(chunk, _encoding, callback) {
				if (!closed) {
					ptyProc.write(chunk.toString("utf8"));
				}
				callback();
			},
		});

		const dataSub = ptyProc.onData((data) => {
			if (!closed) stream.push(data);
		});

		ptyProc.onExit(({ exitCode }) => {
			if (closed) return;
			closed = true;
			dataSub.dispose();
			stream.push(null);
			stream.destroy();
			for (const cb of exitListeners) cb(typeof exitCode === "number" ? exitCode : null);
		});

		return {
			stream,
			pid: ptyProc.pid,
			backend: "node-pty",
			resize(nextCols: number, nextRows: number) {
				if (!closed) {
					try {
						ptyProc.resize(Math.max(20, nextCols), Math.max(5, nextRows));
					} catch {
						// Ignore transient ConPTY resize race
					}
				}
			},
			kill() {
				if (closed) return;
				closed = true;
				try {
					ptyProc.kill();
				} catch {
					// Already exited
				}
				dataSub.dispose();
				stream.destroy();
			},
			onExit(cb) {
				exitListeners.push(cb);
			},
		};
	} catch (ptyErr) {
		if (input.kind !== "mock-device") {
			throw ptyErr;
		}
		// Fallback pipe transport strictly for local mock-device tests when ConPTY is blocked.
		const child = spawn(file, args, {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		const exitListeners: Array<(exitCode: number | null) => void> = [];
		let closed = false;

		const stream = new Duplex({
			read() {},
			write(chunk, _encoding, callback) {
				if (!closed && child.stdin && !child.stdin.destroyed) {
					child.stdin.write(chunk);
				}
				callback();
			},
		});

		child.stdout?.on("data", (chunk: Buffer) => {
			if (!closed) stream.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (!closed) stream.push(chunk);
		});
		child.once("close", (code) => {
			if (closed) return;
			closed = true;
			stream.push(null);
			for (const cb of exitListeners) cb(typeof code === "number" ? code : null);
		});

		return {
			stream,
			pid: child.pid,
			backend: "pipe-mock",
			resize() {},
			kill() {
				if (closed) return;
				closed = true;
				try {
					child.stdin?.end();
					child.kill("SIGTERM");
				} catch {
					// Already dead
				}
				child.stdin?.destroy();
				child.stdout?.destroy();
				child.stderr?.destroy();
				stream.destroy();
			},
			onExit(cb) {
				exitListeners.push(cb);
			},
		};
	}
}
