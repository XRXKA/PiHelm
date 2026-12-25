import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { PiModelSummary, PiProbeResult } from "../../shared/identity";
import { quoteCmdArgument, resolveCmdExe, resolveWindowsCmdShimDetailed } from "./piWindowsShim";

export interface PiInvocation {
	command: string;
	args: string[];
	shell: boolean;
	windowsVerbatimArguments?: boolean;
	launchKind: "native" | "node-direct" | "cmd-shim";
	resolvedPath: string;
	envPatch?: Record<string, string>;
}

/**
 * Strip Electron-specific env variables when spawning external Node/Pi processes.
 * Only apply `ELECTRON_RUN_AS_NODE=1` explicitly when executing a JS script via Electron binary.
 */
export function buildChildEnv(extra?: Record<string, string>, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(baseEnv)) {
		if (v === undefined) continue;
		if (k.startsWith("ELECTRON_") || k === "NODE_OPTIONS" || k.startsWith("PIHELM_E2E")) continue;
		env[k] = v;
	}
	if (extra) {
		for (const [k, v] of Object.entries(extra)) {
			env[k] = v;
		}
	}
	return env;
}

function parseTokenCount(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const match = /^(\d+(?:\.\d+)?)([KMB])?$/i.exec(raw.trim());
	if (!match) return undefined;
	const value = Number(match[1]);
	if (!Number.isFinite(value)) return undefined;
	const suffix = match[2]?.toUpperCase();
	if (suffix === "K") return Math.round(value * 1_000);
	if (suffix === "M") return Math.round(value * 1_000_000);
	if (suffix === "B") return Math.round(value * 1_000_000_000);
	return Math.round(value);
}

/** Parse `pi --list-models` tabular text output safely (supports raw integers and K/M/B suffixes). */
export function parsePiListModels(output: string): PiModelSummary[] {
	const models: PiModelSummary[] = [];
	const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
	for (const line of lines) {
		if (/^provider\s+model\b/i.test(line)) continue;
		const cols = line.split(/\s+/);
		if (cols.length < 2) continue;
		models.push({
			provider: cols[0],
			model: cols[1],
			context: parseTokenCount(cols[2]),
			maxOut: parseTokenCount(cols[3]),
			thinking: cols[4] ? cols[4].toLowerCase() === "yes" : undefined,
			images: cols[5] ? cols[5].toLowerCase() === "yes" : undefined,
		});
	}
	return models;
}

function findSystemNode(): string | null {
	const pathValue = process.env.PATH ?? process.env.Path ?? "";
	const dirs = pathValue.split(delimiter).filter(Boolean);
	const names = process.platform === "win32" ? ["node.exe", "node"] : ["node"];
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = join(dir, name);
			if (existsSync(candidate)) return candidate;
		}
	}
	return null;
}

function searchPathForPi(): string | null {
	const pathValue = process.env.PATH ?? process.env.Path ?? "";
	const dirs = pathValue.split(delimiter).filter(Boolean);
	const names = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = join(dir, name);
			if (existsSync(candidate)) return candidate;
		}
	}
	if (process.platform === "win32" && process.env.APPDATA) {
		const npmGlobal = join(process.env.APPDATA, "npm", "pi.cmd");
		if (existsSync(npmGlobal)) return npmGlobal;
	}
	const managedCandidate =
		process.platform === "win32"
			? join(homedir(), ".pi", "agent", "bin", "pi.cmd")
			: join(homedir(), ".pi", "agent", "bin", "pi");
	if (existsSync(managedCandidate)) return managedCandidate;
	return null;
}

export class PiLocator {
	resolvePath(customPiPath?: string): string | null {
		const trimmed = customPiPath?.trim();
		if (trimmed) {
			return existsSync(trimmed) ? trimmed : null;
		}
		return searchPathForPi();
	}

	createInvocation(resolvedPath: string, extraArgs: string[]): PiInvocation {
		// Direct JS/CJS/MJS script (used for e2e/mock-pi.cjs and Node entrypoints)
		if (/\.(?:cjs|mjs|js)$/i.test(resolvedPath)) {
			const isElectron = Boolean(process.versions.electron);
			return {
				command: process.execPath,
				args: [resolvedPath, ...extraArgs],
				shell: false,
				launchKind: "node-direct",
				resolvedPath,
				envPatch: isElectron ? { ELECTRON_RUN_AS_NODE: "1" } : undefined,
			};
		}

		// Windows .cmd shim: unwrap to node entry when safe
		if (process.platform === "win32" && /\.cmd$/i.test(resolvedPath)) {
			const shim = resolveWindowsCmdShimDetailed(resolvedPath);
			if (shim.kind === "entry") {
				const siblingNode = join(dirname(resolvedPath), "node.exe");
				const isElectron = Boolean(process.versions.electron);
				const nodeExe = existsSync(siblingNode) ? siblingNode : findSystemNode() ?? process.execPath;
				const needsRunAsNode = nodeExe === process.execPath && isElectron;
				return {
					command: nodeExe,
					args: [shim.entry, ...extraArgs],
					shell: false,
					launchKind: "node-direct",
					resolvedPath,
					envPatch: needsRunAsNode ? { ELECTRON_RUN_AS_NODE: "1" } : undefined,
				};
			}
			const cmdExe = resolveCmdExe();
			const commandLine = [quoteCmdArgument(resolvedPath), ...extraArgs.map(quoteCmdArgument)].join(" ");
			return {
				command: cmdExe,
				args: ["/d", "/s", "/c", `"${commandLine}"`],
				shell: false,
				windowsVerbatimArguments: true,
				launchKind: "cmd-shim",
				resolvedPath,
			};
		}

		return {
			command: resolvedPath,
			args: extraArgs,
			shell: false,
			launchKind: "native",
			resolvedPath,
		};
	}

	async probe(customPiPath?: string): Promise<PiProbeResult> {
		const resolved = this.resolvePath(customPiPath);
		if (!resolved) {
			return {
				ok: false,
				launchKind: "missing",
				models: [],
				error: customPiPath?.trim()
					? `Configured Pi path does not exist: ${customPiPath}`
					: "Pi CLI was not found on PATH. Set customPiPath in Settings.",
			};
		}

		const versionInv = this.createInvocation(resolved, ["--version"]);
		const versionOut = await this.runOnce(versionInv, 8_000);
		if (!versionOut.ok) {
			return {
				ok: false,
				resolvedPath: resolved,
				launchKind: versionInv.launchKind,
				models: [],
				error: versionOut.error || "Failed to execute pi --version",
			};
		}

		const modelsInv = this.createInvocation(resolved, ["--list-models"]);
		const modelsOut = await this.runOnce(modelsInv, 10_000);
		const models = modelsOut.ok ? parsePiListModels(modelsOut.stdout) : [];

		return {
			ok: true,
			resolvedPath: resolved,
			launchKind: versionInv.launchKind,
			version: versionOut.stdout.trim().split(/\r?\n/)[0]?.trim() || "unknown",
			models,
		};
	}

	private runOnce(inv: PiInvocation, timeoutMs: number): Promise<{ ok: boolean; stdout: string; error?: string }> {
		return new Promise((resolve) => {
			execFile(
				inv.command,
				inv.args,
				{
					timeout: timeoutMs,
					windowsHide: true,
					windowsVerbatimArguments: inv.windowsVerbatimArguments,
					env: buildChildEnv(inv.envPatch),
				},
				(err, stdout, stderr) => {
					if (err) {
						resolve({
							ok: false,
							stdout: String(stdout ?? ""),
							error: (String(stderr ?? "").trim() || err.message).slice(0, 500),
						});
						return;
					}
					resolve({ ok: true, stdout: String(stdout ?? "") });
				},
			);
		});
	}
}
