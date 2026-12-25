/**
 * Pure ANSI stripping helpers adapted from PiDeck (`da612db88`, `src/shared/ansiText.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 *
 * Shared by main and renderer processes (no Node/Electron/React dependencies).
 */

const CSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

/** Strip CSI color/style escape sequences with a fast path when no ESC is present. */
export function stripAnsiCsi(text: string): string {
	if (!text.includes("\u001b")) return text;
	return text.replace(CSI_RE, "");
}

const EXTRA_ESCAPE_RE = /\u001b(?:\[[0-9;?<=>!]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[()*+][0-9A-Za-z]|[P^_X][^\u001b]*(?:\u001b\\)?|[@-Z\\-_])/g;

/** Strip all ANSI escapes (CSI, OSC hyperlinks, charset switches, stray ESC). */
export function stripAnsiText(text: string): string {
	return stripAnsiCsi(text)
		.replace(EXTRA_ESCAPE_RE, "")
		.replace(/\u001b/g, "");
}
