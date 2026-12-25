import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { RuntimeIdentity, TerminalLeaseMode } from "../../shared/terminalProtocol";

export interface DeviceWriteLease {
	canonicalHostKey: string;
	terminalId: string;
	taskId: string;
	runtime: RuntimeIdentity;
	mode: TerminalLeaseMode;
	buildDir?: string;
	acquiredAt: string;
}

export interface AcquireLeaseResult {
	ok: boolean;
	errorCode?: "DEVICE_WRITE_LOCKED" | "BUILD_DIR_REQUIRED";
	message?: string;
	holder?: DeviceWriteLease;
}

interface SshConfigEntry {
	patterns: string[];
	hostName?: string;
	port?: number;
	user?: string;
}

export interface ResolvedSshTarget {
	inputHost: string;
	hostname: string;
	port: number;
	account: string;
	/** Canonical device lock identity matching the exact OpenSSH destination (`hostname:port`). */
	deviceIdentity: string;
}

function matchHostPattern(pattern: string, alias: string): boolean {
	const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`, "i").test(alias);
}

/**
 * Parse read-only Host / HostName / Port mappings from an OpenSSH config string.
 * Never reads or returns IdentityFile / private key contents.
 */
export function parseSshConfigEntries(configText: string): SshConfigEntry[] {
	const entries: SshConfigEntry[] = [];
	let current: SshConfigEntry | null = null;
	for (const rawLine of configText.split(/\r?\n/)) {
		const stripped = rawLine.replace(/#.*$/, "").trim();
		if (!stripped) continue;
		const match = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=|\s+)\s*(.+)$/.exec(stripped);
		if (!match) continue;
		const key = match[1].toLowerCase();
		const value = match[2].trim();
		if (key === "host") {
			current = { patterns: value.split(/\s+/).filter(Boolean) };
			entries.push(current);
		} else if (current && key === "hostname") {
			current.hostName = value.replace(/^["']|["']$/g, "");
		} else if (current && key === "port") {
			const parsed = Number.parseInt(value, 10);
			if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
				current.port = parsed;
			}
		} else if (current && key === "user") {
			current.user = value.replace(/^["']|["']$/g, "");
		}
	}
	return entries;
}

function loadDefaultSshConfigText(): string | undefined {
	try {
		const cfgPath = join(homedir(), ".ssh", "config");
		if (!existsSync(cfgPath)) return undefined;
		return readFileSync(cfgPath, "utf8");
	} catch {
		return undefined;
	}
}

/**
 * P0-12: Resolve a single canonical SSH target shared by OpenSSH launch args,
 * device write coordination lock, UI target display, and audit logs.
 *
 * Precedence matches OpenSSH CLI exactly:
 * - Explicit `input.port` overrides config `Port`; omitted `input.port` uses config `Port` or `22`.
 * - Explicit `input.account` overrides config `User`; omitted uses config `User` or `"admin"`.
 */
export function resolveSshTarget(input: {
	host: string;
	port?: number;
	account?: string;
	canonicalHost?: string;
	sshConfigText?: string;
}): ResolvedSshTarget {
	const rawHost = input.host.trim();
	const explicitPort =
		input.port !== undefined && Number.isInteger(input.port) && input.port > 0 && input.port <= 65535
			? input.port
			: undefined;
	const explicitAccount = input.account?.trim() || undefined;
	const text = input.sshConfigText ?? loadDefaultSshConfigText();

	let cfgHost: string | undefined;
	let cfgPort: number | undefined;
	let cfgUser: string | undefined;
	if (text && rawHost) {
		const entries = parseSshConfigEntries(text);
		for (const entry of entries) {
			let matched = false;
			let negated = false;
			for (const pat of entry.patterns) {
				if (pat.startsWith("!")) {
					if (matchHostPattern(pat.slice(1), rawHost)) {
						negated = true;
						break;
					}
				} else if (matchHostPattern(pat, rawHost)) {
					matched = true;
				}
			}
			if (!matched || negated) continue;
			if (!cfgHost && entry.hostName) cfgHost = entry.hostName;
			if (cfgPort === undefined && entry.port !== undefined) cfgPort = entry.port;
			if (!cfgUser && entry.user) cfgUser = entry.user;
		}
	}

	const hostname = cfgHost || rawHost;
	const port = explicitPort ?? cfgPort ?? 22;
	const account = explicitAccount || cfgUser || "admin";
	const lockHost = (input.canonicalHost?.trim() || hostname).toLowerCase();
	return {
		inputHost: rawHost,
		hostname,
		port,
		account,
		deviceIdentity: `${lockHost}:${port}`,
	};
}

/**
 * Resolve an SSH alias against `~/.ssh/config` (or an injected configText for tests).
 * Explicit `port` always wins to stay identical to OpenSSH `-p` behavior.
 */
export function resolveSshConfigHost(
	host: string,
	port?: number,
	configText?: string,
): { canonicalHost: string; port: number } {
	const resolved = resolveSshTarget({ host, port, sshConfigText: configText });
	return { canonicalHost: resolved.hostname, port: resolved.port };
}

/**
 * Canonicalize a host identity so aliases pointing to the same physical DUT/server
 * share one write-coordination key (PH-06).
 */
export function canonicalizeHostKey(
	host: string,
	port?: number,
	canonicalHost?: string,
	sshConfigText?: string,
): string {
	return resolveSshTarget({ host, port, canonicalHost, sshConfigText }).deviceIdentity;
}

function normalizeBuildDir(dir: string): string {
	const resolved = resolve(dir.trim());
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Coordinates write ownership across multiple terminal connections targeting
 * the same canonical host.
 *
 * - `config` mode (default): strictly one write lease per canonical host.
 * - `build` mode: allows concurrent leases only when every active lease on the
 *   host is also `build` and uses a distinct normalized `buildDir`.
 */
export class TerminalDeviceCoordinator {
	private readonly leasesByHost = new Map<string, DeviceWriteLease[]>();

	acquireWriteLease(input: {
		canonicalHostKey: string;
		terminalId: string;
		taskId: string;
		runtime: RuntimeIdentity;
		mode?: TerminalLeaseMode;
		buildDir?: string;
	}): AcquireLeaseResult {
		const mode: TerminalLeaseMode = input.mode ?? "config";
		if (mode === "build" && !input.buildDir?.trim()) {
			return {
				ok: false,
				errorCode: "BUILD_DIR_REQUIRED",
				message: "Parallel build lease requires an explicit buildDir",
			};
		}

		// Replace any existing lease held by this same terminalId first.
		this.releaseLease(input.terminalId);

		const existing = this.leasesByHost.get(input.canonicalHostKey) ?? [];
		const normalizedDir = input.buildDir ? normalizeBuildDir(input.buildDir) : undefined;

		for (const holder of existing) {
			if (mode === "config" || holder.mode === "config") {
				return {
					ok: false,
					errorCode: "DEVICE_WRITE_LOCKED",
					message: `Device ${input.canonicalHostKey} is already write-locked by terminal ${holder.terminalId} (task ${holder.taskId}, mode ${holder.mode})`,
					holder: { ...holder },
				};
			}
			if (holder.buildDir && normalizedDir && holder.buildDir === normalizedDir) {
				return {
					ok: false,
					errorCode: "DEVICE_WRITE_LOCKED",
					message: `Build directory ${input.buildDir} on ${input.canonicalHostKey} is already occupied by terminal ${holder.terminalId}`,
					holder: { ...holder },
				};
			}
		}

		const lease: DeviceWriteLease = {
			canonicalHostKey: input.canonicalHostKey,
			terminalId: input.terminalId,
			taskId: input.taskId,
			runtime: { ...input.runtime },
			mode,
			...(normalizedDir ? { buildDir: normalizedDir } : {}),
			acquiredAt: new Date().toISOString(),
		};
		existing.push(lease);
		this.leasesByHost.set(input.canonicalHostKey, existing);
		return { ok: true };
	}

	releaseLease(terminalId: string): void {
		for (const [hostKey, list] of this.leasesByHost.entries()) {
			const next = list.filter((l) => l.terminalId !== terminalId);
			if (next.length === 0) {
				this.leasesByHost.delete(hostKey);
			} else if (next.length !== list.length) {
				this.leasesByHost.set(hostKey, next);
			}
		}
	}

	getLeases(canonicalHostKey: string): DeviceWriteLease[] {
		return (this.leasesByHost.get(canonicalHostKey) ?? []).map((l) => ({ ...l }));
	}
}
