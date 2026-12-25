/**
 * Local interactive mock network-device CLI for M3 shared terminal tests & E2E.
 * Zero real network or SSH connections.
 *
 * Supported interactive commands:
 * - `configure terminal` -> enter `sonic(config)# ` sub-view
 * - `exit` -> leave sub-view back to `sonic> `
 * - `show version` -> ANSI-colored `SONiC OS 4.5.0-sim`
 * - `show running` -> multi-page output with `--More--` prompt (space to continue, q to quit)
 * - `sudo reload` -> `[sudo] password for admin: ` prompt, suppresses echo, replies `Auth OK`
 * - `flood <N>` -> prints N lines (exceeds replay buffer cap for audit-log verification)
 * - `secret` -> emits cross-chunk split Bearer token for redaction verification
 */
"use strict";

let inConfigMode = false;
let waitingPassword = false;
let pagingLinesRemaining = 0;
let lineBuffer = "";

function prompt() {
	return inConfigMode ? "sonic(config)# " : "sonic> ";
}

function writePrompt() {
	process.stdout.write(prompt());
}

function handleCommand(raw) {
	const cmd = raw.trim();
	if (!cmd) {
		writePrompt();
		return;
	}
	if (cmd === "configure terminal") {
		inConfigMode = true;
		process.stdout.write("Entering configuration mode.\r\n");
		writePrompt();
		return;
	}
	if (cmd === "exit") {
		if (inConfigMode) {
			inConfigMode = false;
			process.stdout.write("Leaving configuration mode.\r\n");
			writePrompt();
			return;
		}
		process.stdout.write("Bye.\r\n");
		process.exit(0);
	}
	if (cmd === "show version") {
		process.stdout.write("\x1b[32mSONiC OS 4.5.0-sim\x1b[0m (mock-dut)\r\n");
		process.stdout.write(`Mode: ${inConfigMode ? "config" : "exec"}\r\n`);
		writePrompt();
		return;
	}
	if (cmd === "show prompt") {
		process.stdout.write(`CURRENT_PROMPT=${prompt().trim()}\r\n`);
		writePrompt();
		return;
	}
	if (cmd === "show running") {
		process.stdout.write("interface Ethernet0\r\n mtu 9100\r\n");
		pagingLinesRemaining = 2;
		process.stdout.write("--More--");
		return;
	}
	if (cmd === "sudo reload") {
		waitingPassword = true;
		process.stdout.write("[sudo] password for admin: ");
		return;
	}
	if (cmd === "secret") {
		process.stdout.write("Authorization: Bea");
		setTimeout(() => {
			process.stdout.write("rer sk-SimSecretToken9876543210\r\n");
			writePrompt();
		}, 20);
		return;
	}
	if (cmd.startsWith("flood ")) {
		const count = Math.min(Math.max(1, Number.parseInt(cmd.slice(6), 10) || 100), 10_000);
		const lines = [];
		for (let i = 1; i <= count; i += 1) {
			lines.push(`FLOOD_LINE_${String(i).padStart(5, "0")}_PADDING_0123456789ABCDEF`);
		}
		process.stdout.write(`${lines.join("\r\n")}\r\n`);
		writePrompt();
		return;
	}
	process.stdout.write(`echo: ${cmd}\r\n`);
	writePrompt();
}

process.stdout.write("Welcome to SONiC Mock Device CLI\r\n");
writePrompt();

process.stdin.setEncoding("utf8");
if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
	process.stdin.setRawMode(true);
}
process.stdin.on("data", (chunk) => {
	for (const ch of chunk) {
		if (ch === "\x03") {
			// Ctrl+C interrupt
			waitingPassword = false;
			pagingLinesRemaining = 0;
			lineBuffer = "";
			process.stdout.write("^C\r\n");
			writePrompt();
			continue;
		}
		if (pagingLinesRemaining > 0) {
			if (ch === "q" || ch === "Q") {
				pagingLinesRemaining = 0;
				process.stdout.write("\r\n");
				writePrompt();
			} else if (ch === " " || ch === "\r" || ch === "\n") {
				pagingLinesRemaining -= 1;
				process.stdout.write(`\r\npage-item-${2 - pagingLinesRemaining}\r\n`);
				if (pagingLinesRemaining > 0) {
					process.stdout.write("--More--");
				} else {
					writePrompt();
				}
			}
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			const submitted = lineBuffer;
			lineBuffer = "";
			process.stdout.write("\r\n");
			if (waitingPassword) {
				waitingPassword = false;
				process.stdout.write("Auth OK\r\n");
				writePrompt();
			} else {
				handleCommand(submitted);
			}
			continue;
		}
		if (ch === "\x7f" || ch === "\b") {
			if (lineBuffer.length > 0) {
				lineBuffer = lineBuffer.slice(0, -1);
				if (!waitingPassword) process.stdout.write("\b \b");
			}
			continue;
		}
		lineBuffer += ch;
		// Echo typed characters for ConPTY/pipe visibility except during password input.
		if (!waitingPassword && !process.stdin.isTTY) {
			process.stdout.write(ch);
		}
	}
});

process.stdin.on("end", () => process.exit(0));
