import { stripAnsiText } from "../../shared/ansiText";

const SECRET_PATTERNS: RegExp[] = [
	// Bearer / Authorization headers
	/(authorization\s*:\s*bearer\s+)([^\s\r\n"']+)/gi,
	/(bearer\s+)([A-Za-z0-9\-._~+/]{12,}=*)/gi,
	// Common key=value secret fields
	/((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*["']?)([^\s\r\n"',;]{4,})/gi,
	// OpenAI / Anthropic / GitHub style tokens
	/\b(sk-[A-Za-z0-9\-_]{12,})\b/g,
	/\b(gh[pousr]_[A-Za-z0-9]{12,})\b/g,
	// PEM private key blocks (single-chunk complete blocks)
	/(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----)/g,
	// Incomplete single-line PEM start header
	/(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*)/g,
];

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

const SUSPECT_SECRET_KEYWORD_RE =
	/(?:authorization|bearer|password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|sk-|gh[pousr]_|-----)/i;

const PAGING_PROMPT_RE =
	/^(?:--\s*more\s*--|---+\s*\(?more(?:\s+\d+%)?\)?\s*---+|lines?\s+\d+-\d+(?:\/\d+)?(?:\s+\(end\))?|\(end\)|press any key to continue(?:\.\.\.)?)$/i;

const POST_AUTH_EXIT_RE =
	/\b(permission denied|sorry,\s*try again|authentication failure|access denied|incorrect password|login incorrect|auth failed|auth ok|authentication succeeded|welcome to|last login:)\b/i;

const SHELL_PROMPT_LINE_RE = /^[A-Za-z0-9_.\-@:/~()[\] ]{1,80}[$#>]\s*$/;

/** P1-16: recognize explicit device/CLI paging prompts safe to expose immediately to Agent reads. */
export function isSafePagingPrompt(line: string): boolean {
	const trimmed = line.trim();
	return trimmed.length > 0 && PAGING_PROMPT_RE.test(trimmed);
}

/** Return true only when an incomplete tail line is a known-safe interactive or paging prompt. */
export function isSafeInteractivePrompt(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed) return false;
	if (isSafePagingPrompt(trimmed)) return true;
	if (SUSPECT_SECRET_KEYWORD_RE.test(trimmed)) return false;
	return SHELL_PROMPT_LINE_RE.test(trimmed);
}

/**
 * Strip SGR color escapes only; reject lines with cursor movement or other controls
 * so ambiguous prompts defer safely to manual input (inspired by OriaSSH password_prompt).
 */
export function isPasswordPromptLine(line: string): boolean {
	// Windows ConPTY sometimes renders a trailing space after `:` as `\x1b[1C` (cursor forward).
	const normalizedLine = line.replace(/(?:\x1b\[[0-9]*C)+$/g, " ");
	const parts = normalizedLine.split("\x1b");
	let visible = parts[0] ?? "";
	for (let i = 1; i < parts.length; i += 1) {
		const frag = parts[i];
		if (!frag.startsWith("[")) return false;
		const mIdx = frag.indexOf("m");
		if (mIdx === -1) return false;
		const params = frag.slice(1, mIdx);
		if (!/^[0-9;]*$/.test(params)) return false;
		visible += frag.slice(mIdx + 1);
	}
	const trimmed = visible.replace(/[ \t]+$/, "").toLowerCase();
	if (!trimmed.endsWith(":") && !trimmed.endsWith("：")) return false;
	let body = trimmed.slice(0, -1).trimEnd();
	if (body.startsWith("[sudo] ")) body = body.slice("[sudo] ".length);
	if (["password", "密码", "密碼", "mot de passe", "passwort", "contraseña"].includes(body)) {
		return true;
	}
	if (body.startsWith("password for ")) {
		const user = body.slice("password for ".length);
		return user.length > 0 && !/\s/.test(user);
	}
	if (body.endsWith("'s password")) {
		const login = body.slice(0, -"'s password".length);
		return login.includes("@") && !/\s/.test(login);
	}
	if (body.endsWith(" 的密码") || body.endsWith(" 的密碼")) {
		const user = body.slice(0, -4);
		return user.length > 0 && !/\s/.test(user);
	}
	if (body.startsWith("enter passphrase for key '") && body.endsWith("'")) {
		return true;
	}
	return false;
}

/** Redact sensitive token/key/password patterns in sanitized text. */
export function redactSecrets(input: string): string {
	let output = input;
	for (const pattern of SECRET_PATTERNS) {
		pattern.lastIndex = 0;
		output = output.replace(pattern, (...args: string[]) => {
			if (args.length >= 4 && typeof args[2] === "string" && args[1] !== args[0]) {
				return `${args[1]}[REDACTED]`;
			}
			return "[REDACTED]";
		});
	}
	return output;
}

export type PrivateInputState = "normal" | "awaiting_secret" | "settling_post_secret";

export interface TerminalRedactorOptions {
	carryChars?: number;
	postSecretSettleMs?: number;
	recentSecretTtlMs?: number;
	now?: () => number;
}

export interface RedactorChunkResult {
	/** Safe redacted text ready for model reads and logs. */
	output: string;
	/** True if private-input state entered waiting mode on this chunk. */
	enteredPrivateInput: boolean;
	/** True if private-input state exited settling mode back to normal on this chunk. */
	exitedPrivateInput: boolean;
}

interface RecentSecret {
	value: string;
	expiresAt: number;
}

const MAX_CAPTURED_SECRET_CHARS = 512;
const PEM_MARKER_HOLD_CHARS = 96;

/**
 * Stateful streaming redactor with:
 * 1. Cross-chunk carry window for split inline secrets.
 * 2. Multiline PEM private key block state machine (never leaks key body chunks).
 * 3. Explicit private-input state machine:
 *    `normal` -> `awaiting_secret` -> `settling_post_secret` -> `normal`
 *    capturing typed secrets purely in memory to scrub delayed echoes without logging them.
 */
export class TerminalRedactor {
	private carry = "";
	private insidePemBlock = false;
	private pemTail = "";
	private pendingRawTail = "";
	private state: PrivateInputState = "normal";
	private capturedSecret = "";
	private recentSecrets: RecentSecret[] = [];
	private settleStartedAt = 0;

	private readonly carryChars: number;
	private readonly postSecretSettleMs: number;
	private readonly recentSecretTtlMs: number;
	private readonly now: () => number;

	constructor(options: TerminalRedactorOptions = {}) {
		this.carryChars = options.carryChars ?? 160;
		this.postSecretSettleMs = options.postSecretSettleMs ?? 2500;
		this.recentSecretTtlMs = options.recentSecretTtlMs ?? 15_000;
		this.now = options.now ?? (() => Date.now());
	}

	get privateState(): PrivateInputState {
		return this.state;
	}

	get isPrivateActive(): boolean {
		return this.state !== "normal";
	}

	/** Enter private-input mode explicitly (e.g. agent `request_input`). */
	enterPrivateMode(): void {
		if (this.state === "normal") {
			this.capturedSecret = "";
		}
		this.state = "awaiting_secret";
		this.carry = "";
		this.pemTail = "";
	}

	/**
	 * Track manual user input during private mode purely in memory so any delayed
	 * device echo can be scrubbed. Never persists or logs the secret.
	 * Returns `{ submitted, aborted }` flags for audit event logging.
	 */
	recordHumanInput(input: string): { enteredSettling: boolean; exitedPrivate: boolean } {
		if (this.state === "normal") {
			return { enteredSettling: false, exitedPrivate: false };
		}
		if (this.state === "settling_post_secret") {
			// If user keeps typing in settling state (e.g. new command), still don't leak prior secret.
			return { enteredSettling: false, exitedPrivate: false };
		}

		for (const ch of input) {
			if (ch === "\x03") {
				// Ctrl+C cancels private prompt; remember partial secret briefly in case of delayed echo.
				this.rememberCapturedSecret();
				this.state = "settling_post_secret";
				this.settleStartedAt = this.now();
				this.pendingRawTail = "";
				return { enteredSettling: true, exitedPrivate: false };
			}
			if (ch === "\r" || ch === "\n") {
				this.rememberCapturedSecret();
				this.state = "settling_post_secret";
				this.settleStartedAt = this.now();
				this.pendingRawTail = "";
				return { enteredSettling: true, exitedPrivate: false };
			}
			if (ch === "\x15") {
				// Ctrl+U clears current line
				this.capturedSecret = "";
				continue;
			}
			if (ch === "\x7f" || ch === "\b") {
				this.capturedSecret = this.capturedSecret.slice(0, -1);
				continue;
			}
			if (this.capturedSecret.length < MAX_CAPTURED_SECRET_CHARS && ch >= " ") {
				this.capturedSecret += ch;
			}
		}
		return { enteredSettling: false, exitedPrivate: false };
	}

	/** Check whether the settling window has timed out (safe to call on read/flush). */
	checkSettleTimeout(): boolean {
		if (this.state !== "settling_post_secret") return false;
		if (this.now() - this.settleStartedAt >= this.postSecretSettleMs) {
			this.state = "normal";
			this.settleStartedAt = 0;
			this.carry = "";
			this.pemTail = "";
			return true;
		}
		return false;
	}

	/** Process one raw chunk from the PTY stream. */
	pushRaw(rawChunk: string): RedactorChunkResult {
		// Track unterminated raw line tail for password/passphrase prompt detection.
		const combinedTail = this.pendingRawTail + rawChunk;
		const lastBreak = Math.max(combinedTail.lastIndexOf("\n"), combinedTail.lastIndexOf("\r"));
		this.pendingRawTail = lastBreak >= 0 ? combinedTail.slice(lastBreak + 1) : combinedTail;
		if (this.pendingRawTail.length > 1024) {
			this.pendingRawTail = this.pendingRawTail.slice(-1024);
		}

		// Always detect a new password/passphrase prompt (including retries).
		if (isPasswordPromptLine(this.pendingRawTail)) {
			const wasNormal = this.state === "normal";
			this.enterPrivateMode();
			return { output: "", enteredPrivateInput: wasNormal, exitedPrivateInput: false };
		}

		if (this.state === "awaiting_secret") {
			// Pause forwarding and logging while waiting for user to submit secret.
			return { output: "", enteredPrivateInput: false, exitedPrivateInput: false };
		}

		if (this.state === "settling_post_secret") {
			const stripped = stripAnsiText(rawChunk);
			const matchIdx = this.findPostSecretExitIndex(stripped);
			if (matchIdx === -1) {
				// Still waiting for reliable auth result/prompt — drop delayed echo completely.
				if (this.checkSettleTimeout()) {
					// Even after timeout, scrub any remembered secret if present.
					return { output: "", enteredPrivateInput: false, exitedPrivateInput: true };
				}
				return { output: "", enteredPrivateInput: false, exitedPrivateInput: false };
			}
			// Exit settling mode, discarding everything BEFORE the reliable marker line.
			this.state = "normal";
			this.settleStartedAt = 0;
			this.carry = "";
			this.pemTail = "";
			const safeAfterMarker = stripped.slice(matchIdx);
			const output = this.pushSanitized(safeAfterMarker);
			return { output, enteredPrivateInput: false, exitedPrivateInput: true };
		}

		const stripped = stripAnsiText(rawChunk);
		const output = this.pushSanitized(stripped);
		return { output, enteredPrivateInput: false, exitedPrivateInput: false };
	}

	/** Flush any held-back non-secret lines (returns empty string if private/PEM is active). */
	flush(): string {
		this.checkSettleTimeout();
		if (this.state !== "normal") {
			this.carry = "";
			return "";
		}
		if (this.insidePemBlock) {
			// Never leak unclosed PEM block contents on flush.
			this.pemTail = "";
			this.carry = "";
			return "";
		}
		if (!this.carry) return "";
		const flushed = this.scrubAll(this.carry);
		this.carry = "";
		return flushed;
	}

	/**
	 * P0-11 & P1-16: strictly non-destructive flush for interactive `terminal_read` calls.
	 * Incomplete lines stay in `carry` until terminated by a newline — EXCEPT known-safe
	 * shell/device prompts and explicit paging markers (`--More--`, `(END)`, etc.).
	 * This prevents leaking ANY split secret field prefix (`to` + `ken=`, `pass` + `word=`, etc.).
	 */
	flushSafeForRead(): string {
		this.checkSettleTimeout();
		if (this.state !== "normal" || this.insidePemBlock || !this.carry) {
			return "";
		}
		const lastBreak = Math.max(this.carry.lastIndexOf("\n"), this.carry.lastIndexOf("\r"));
		if (lastBreak >= 0) {
			const safePrefix = this.carry.slice(0, lastBreak + 1);
			const tail = this.carry.slice(lastBreak + 1);
			let emitted = "";
			if (!safePrefix.includes("-----")) {
				emitted += this.scrubAll(safePrefix);
				this.carry = tail;
			} else {
				return "";
			}
			if (tail && isSafeInteractivePrompt(tail)) {
				emitted += this.scrubAll(tail);
				this.carry = "";
			}
			return emitted;
		}
		if (!isSafeInteractivePrompt(this.carry)) {
			return "";
		}
		const flushed = this.scrubAll(this.carry);
		this.carry = "";
		return flushed;
	}

	reset(): void {
		this.carry = "";
		this.insidePemBlock = false;
		this.pemTail = "";
		this.pendingRawTail = "";
		this.state = "normal";
		this.capturedSecret = "";
		this.recentSecrets = [];
		this.settleStartedAt = 0;
	}

	private rememberCapturedSecret(): void {
		const secret = this.capturedSecret;
		this.capturedSecret = "";
		if (!secret || secret.length < 1) return;
		const expiresAt = this.now() + this.recentSecretTtlMs;
		this.recentSecrets.push({ value: secret, expiresAt });
		if (this.recentSecrets.length > 8) {
			this.recentSecrets.shift();
		}
	}

	private scrubRecentSecrets(text: string): string {
		if (this.recentSecrets.length === 0 || !text) return text;
		const currentMs = this.now();
		this.recentSecrets = this.recentSecrets.filter((item) => item.expiresAt > currentMs);
		let output = text;
		for (const item of this.recentSecrets) {
			if (item.value.length > 0 && output.includes(item.value)) {
				output = output.split(item.value).join("[REDACTED]");
			}
		}
		return output;
	}

	private scrubAll(text: string): string {
		return this.scrubRecentSecrets(redactSecrets(text));
	}

	private findPostSecretExitIndex(stripped: string): number {
		// Search line by line so we discard any echoed secret preceding the marker line.
		let offset = 0;
		const parts = stripped.split(/(\r\n|\r|\n)/);
		for (let i = 0; i < parts.length; i += 2) {
			const line = parts[i] ?? "";
			const sep = parts[i + 1] ?? "";
			const trimmed = line.trim();
			if (trimmed.length > 0) {
				if (POST_AUTH_EXIT_RE.test(trimmed)) {
					return offset;
				}
				if (SHELL_PROMPT_LINE_RE.test(trimmed)) {
					// Make sure this isn't simply the user's echoed secret ending in `#` or `$`
					const hasRememberedSecret = this.recentSecrets.some(
						(s) => s.value.length >= 2 && trimmed.includes(s.value),
					);
					if (!hasRememberedSecret) {
						return offset;
					}
				}
			}
			offset += line.length + sep.length;
		}
		return -1;
	}

	private pushSanitized(chunk: string): string {
		if (!chunk) return "";
		let input = chunk;
		let emitted = "";

		while (input.length > 0) {
			if (this.insidePemBlock) {
				const combined = this.pemTail + input;
				const endMatch = PEM_END_RE.exec(combined);
				if (endMatch) {
					this.insidePemBlock = false;
					this.pemTail = "";
					const afterEnd = endMatch.index + endMatch[0].length;
					input = combined.slice(afterEnd);
					// Drop any immediate trailing line break belonging to the END marker
					if (input.startsWith("\r\n")) input = input.slice(2);
					else if (input.startsWith("\n") || input.startsWith("\r")) input = input.slice(1);
					continue;
				}
				// Retain only a small tail to match a split END marker; discard body unconditionally.
				this.pemTail = combined.length > PEM_MARKER_HOLD_CHARS ? combined.slice(-PEM_MARKER_HOLD_CHARS) : combined;
				return emitted;
			}

			const combined = this.carry + input;
			input = "";

			const beginMatch = PEM_BEGIN_RE.exec(combined);
			if (beginMatch) {
				const before = combined.slice(0, beginMatch.index);
				if (before.length > 0) {
					emitted += this.scrubAll(before);
				}
				emitted += "[REDACTED_PRIVATE_KEY]\n";
				this.carry = "";
				this.insidePemBlock = true;
				this.pemTail = "";
				input = combined.slice(beginMatch.index + beginMatch[0].length);
				continue;
			}

			// Guard against `-----BEGIN ` being split across chunk boundaries.
			const partialIdx = combined.lastIndexOf("-----");
			if (partialIdx >= 0 && combined.length - partialIdx < PEM_MARKER_HOLD_CHARS) {
				const safeBefore = combined.slice(0, partialIdx);
				const tail = combined.slice(partialIdx);
				if (safeBefore.length > 0) {
					const lastNewline = Math.max(safeBefore.lastIndexOf("\n"), safeBefore.lastIndexOf("\r"));
					if (lastNewline >= 0) {
						emitted += this.scrubAll(safeBefore.slice(0, lastNewline + 1));
						this.carry = safeBefore.slice(lastNewline + 1) + tail;
					} else {
						this.carry = combined;
					}
				} else {
					this.carry = combined;
				}
				return emitted;
			}

			// Normal cross-chunk inline secret holdback.
			const scrubbed = this.scrubAll(combined);
			const lastNewline = Math.max(scrubbed.lastIndexOf("\n"), scrubbed.lastIndexOf("\r"));
			if (lastNewline >= 0) {
				const safeEnd = lastNewline + 1;
				const tail = scrubbed.slice(safeEnd);
				if (tail.length <= this.carryChars) {
					this.carry = tail;
					emitted += scrubbed.slice(0, safeEnd);
					return emitted;
				}
			}
			if (scrubbed.length <= this.carryChars) {
				this.carry = scrubbed;
				return emitted;
			}
			const splitAt = scrubbed.length - this.carryChars;
			this.carry = scrubbed.slice(splitAt);
			emitted += scrubbed.slice(0, splitAt);
		}

		return emitted;
	}
}
