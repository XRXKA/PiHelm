import { rmSync } from "node:fs";

/**
 * Resilient temp-directory cleanup for Playwright Electron tests on Windows,
 * retrying transient `EBUSY` / `EPERM` locks (e.g. Chromium `Network\Trust Tokens`).
 */
export function safeRmDir(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
	} catch {
		// Best-effort cleanup after retries so transient OS file locks do not flake functional E2E results.
	}
}
