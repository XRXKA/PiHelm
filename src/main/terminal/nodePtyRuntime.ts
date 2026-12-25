import { createRequire } from "node:module";

/**
 * Lazy loader for `node-pty` adapted from PiDeck (`da612db88`, `src/main/terminal/nodePtyRuntime.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 *
 * Never statically `import` native modules at module top level so a missing or
 * incompatible prebuild degrades terminal creation gracefully instead of crashing startup.
 */

export type NodePtyModule = typeof import("node-pty");

export class NodePtyUnavailableError extends Error {
	readonly detail: string;

	constructor(detail: string) {
		super(`node-pty native module failed to load: ${detail}`);
		this.name = "NodePtyUnavailableError";
		this.detail = detail;
	}
}

let cachedModule: NodePtyModule | null = null;
let cachedFailure: NodePtyUnavailableError | null = null;

export function loadNodePty(): NodePtyModule {
	if (cachedModule) return cachedModule;
	if (cachedFailure) throw cachedFailure;
	try {
		cachedModule = createRequire(__filename)("node-pty") as NodePtyModule;
		return cachedModule;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		cachedFailure = new NodePtyUnavailableError(detail);
		throw cachedFailure;
	}
}
