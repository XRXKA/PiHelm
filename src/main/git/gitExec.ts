import { execFile } from "node:child_process";

export interface ExecGitOptions {
	cwd: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	maxBuffer?: number;
}

export interface ExecGitResult {
	ok: boolean;
	stdout: string;
	stderr: string;
	exitCode: number | null;
	error?: string;
}

/**
 * Execute a Git subprocess without spawning a visible console window on Windows.
 * Never throws: returns a structured result for explicit error handling.
 */
export function execGit(args: string[], options: ExecGitOptions): Promise<ExecGitResult> {
	return new Promise((resolve) => {
		execFile(
			"git",
			args,
			{
				cwd: options.cwd,
				encoding: "utf8",
				timeout: options.timeoutMs ?? 15_000,
				maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
				windowsHide: true,
				signal: options.signal,
			},
			(err, stdout, stderr) => {
				if (!err) {
					resolve({
						ok: true,
						stdout: String(stdout ?? ""),
						stderr: String(stderr ?? ""),
						exitCode: 0,
					});
					return;
				}
				const e = err as NodeJS.ErrnoException & { code?: number | string };
				resolve({
					ok: false,
					stdout: String(stdout ?? ""),
					stderr: String(stderr ?? ""),
					exitCode: typeof e.code === "number" ? e.code : null,
					error: String(stderr ?? "").trim() || e.message,
				});
			},
		);
	});
}
