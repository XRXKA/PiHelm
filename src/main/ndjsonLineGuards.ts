/**
 * Shared guardrails for stdio NDJSON JSON-RPC transport (Pi RPC).
 * Adapted from PiDeck (`da612db88`, `src/main/ndjsonLineGuards.ts`).
 * MIT License — Copyright (c) 2026 PiDeck contributors.
 */

/** Lines larger than this threshold defer JSON.parse to setImmediate so stdout never stalls the main loop. */
export const LARGE_NDJSON_LINE_PARSE_CHARS = 256 * 1024;

/** Hard cap for a single unterminated NDJSON frame (32 MiB accommodates inline image payloads safely). */
export const MAX_NDJSON_LINE_BYTES = 32 * 1024 * 1024;
