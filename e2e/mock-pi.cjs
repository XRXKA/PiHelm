/**
 * Minimal Mock Pi JSONL RPC script for PiHelm M0/M1 unit tests & offscreen Electron E2E.
 * Contains zero DSH/ACP logic.
 *
 * Supports:
 * - `--version` -> "0.99.0-mock-pihelm"
 * - `--list-models` -> tabular model list
 * - `--mode rpc` + optional `--session <path>`
 * - RPC commands: get_state, get_messages, prompt, abort, steer, follow_up
 * - Prompt triggers:
 *   - "PWD" -> responds with exact process.cwd()
 *   - "SLOW" -> streams slowly (15 chunks x 180ms) for abort/switching tests
 *   - "ASK" -> emits extension_ui_request confirm and echoes approval result
 *   - "TERMINAL_PROTO" -> emits __piHelmTerminalRequest input envelope and echoes host reply
 */
"use strict";

if (process.argv.includes("--version")) {
	process.stdout.write("0.99.0-mock-pihelm\n");
	process.exit(0);
}

if (process.argv.includes("--list-models")) {
	process.stdout.write(
		"provider  model          context  max-out  thinking  images\n" +
			"mock      mock-model     128000   8192     yes       no\n" +
			"mock      mock-model-pro 256000   8192     yes       no\n",
	);
	process.exit(0);
}

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const sessionArgIdx = process.argv.indexOf("--session");
const resumePath = sessionArgIdx >= 0 ? process.argv[sessionArgIdx + 1] : null;
const sessionId = `mock-${crypto.createHash("md5").update(`${process.cwd()}|${process.env.PIHELM_SESSION_ID || process.pid}`).digest("hex").slice(0, 10)}`;
const sessionsDir = path.join(process.cwd(), ".pi", "sessions");
const sessionFile = resumePath || path.join(sessionsDir, `${sessionId}.jsonl`);

const messages = [];

function ensureSessionHeader() {
	fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
	if (!fs.existsSync(sessionFile) || fs.statSync(sessionFile).size === 0) {
		const header = {
			type: "session",
			id: sessionId,
			cwd: process.cwd(),
			timestamp: new Date().toISOString(),
		};
		fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
	}
}

function loadExistingHistory() {
	if (!fs.existsSync(sessionFile)) return;
	const raw = fs.readFileSync(sessionFile, "utf8");
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line);
			if (entry.type === "message" && entry.message) {
				messages.push(entry.message);
			}
		} catch {
			// Skip malformed line
		}
	}
}

function appendMessage(role, text) {
	const id = `m-${crypto.randomUUID().slice(0, 8)}`;
	const message = { id, role, content: [{ type: "text", text }] };
	messages.push(message);
	const entry = {
		type: "message",
		id,
		timestamp: new Date().toISOString(),
		message,
	};
	fs.appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`, "utf8");
	return message;
}

function emit(obj) {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function respond(id, command, success, data, error) {
	const payload = { id, type: "response", command, success };
	if (data !== undefined) payload.data = data;
	if (error !== undefined) payload.error = error;
	emit(payload);
}

ensureSessionHeader();
loadExistingHistory();

let activeTimer = null;
let streaming = false;
const pendingUiWaiters = new Map();
const followUpQueue = [];

function cancelStream() {
	if (activeTimer) {
		clearInterval(activeTimer);
		activeTimer = null;
	}
	if (streaming) {
		streaming = false;
		emit({ type: "agent_end" });
		emit({ type: "agent_settled" });
	}
}

function streamReply(replyText, chunkCount = 4, intervalMs = 35) {
	streaming = true;
	emit({ type: "agent_start" });
	const msgId = `a-${crypto.randomUUID().slice(0, 8)}`;
	emit({ type: "message_start", message: { id: msgId, role: "assistant", content: [] } });

	const parts = [];
	const stepSize = Math.max(1, Math.ceil(replyText.length / chunkCount));
	for (let i = 0; i < replyText.length; i += stepSize) {
		parts.push(replyText.slice(i, i + stepSize));
	}
	let idx = 0;
	let acc = "";

	activeTimer = setInterval(() => {
		if (idx >= parts.length) {
			clearInterval(activeTimer);
			activeTimer = null;
			const finalMsg = appendMessage("assistant", replyText);
			emit({ type: "message_end", message: { ...finalMsg, id: msgId } });
			streaming = false;
			emit({ type: "agent_end" });
			emit({ type: "agent_settled" });
			if (followUpQueue.length > 0) {
				const next = followUpQueue.shift();
				handlePrompt(next);
			}
			return;
		}
		const delta = parts[idx];
		idx += 1;
		acc += delta;
		emit({
			type: "message_update",
			message: { id: msgId, role: "assistant", content: [{ type: "text", text: acc }] },
			assistantMessageEvent: { type: "text_delta", delta },
		});
	}, intervalMs);
}

function requestUi(method, fields) {
	const reqId = `ui-${crypto.randomUUID().slice(0, 8)}`;
	return new Promise((resolve) => {
		pendingUiWaiters.set(reqId, resolve);
		emit({ type: "extension_ui_request", id: reqId, method, ...fields });
	});
}

async function handlePrompt(text) {
	const userMsg = appendMessage("user", text);
	emit({ type: "message_start", message: userMsg });
	emit({ type: "message_end", message: userMsg });

	if (text.includes("PWD")) {
		streamReply(`CWD=${process.cwd()}`, 3, 25);
		return;
	}

	if (text.includes("ASK")) {
		streaming = true;
		emit({ type: "agent_start" });
		const uiResp = await requestUi("confirm", {
			title: "Confirm Mock Action",
			message: "Approve mock write check?",
		});
		if (uiResp.cancelled) {
			streaming = false;
			emit({ type: "agent_end" });
			emit({ type: "agent_settled" });
			return;
		}
		const verdict = uiResp.confirmed ? "APPROVED" : "DENIED";
		streamReply(`ASK_RESULT=${verdict}`, 2, 20);
		return;
	}

	if (text.startsWith("TERMINAL_STAGE ")) {
		// Format: TERMINAL_STAGE <terminalId> <epoch> <command...>
		const parts = text.split(" ");
		const terminalId = parts[1];
		const connectionEpoch = Number(parts[2]);
		const command = parts.slice(3).join(" ");
		streaming = true;
		emit({ type: "agent_start" });
		const payload = {
			__piHelmTerminalRequest: { op: "stage_draft", terminalId, connectionEpoch, command },
		};
		const uiResp = await requestUi("input", {
			title: "terminal:stage_draft",
			placeholder: JSON.stringify(payload),
		});
		if (uiResp.cancelled) {
			streaming = false;
			emit({ type: "agent_end" });
			emit({ type: "agent_settled" });
			return;
		}
		streamReply(`TERM_STAGE_RESULT=${uiResp.value || ""}`, 2, 15);
		return;
	}

	if (text.startsWith("TERMINAL_RUN ")) {
		// Format: TERMINAL_RUN <terminalId> <epoch> <draftId> <approvalToken> <commandDigest>
		const [, terminalId, epochStr, draftId, approvalToken, commandDigest] = text.split(" ");
		streaming = true;
		emit({ type: "agent_start" });
		const payload = {
			__piHelmTerminalRequest: {
				op: "execute",
				terminalId,
				connectionEpoch: Number(epochStr),
				draftId,
				approvalToken,
				commandDigest,
			},
		};
		const uiResp = await requestUi("input", {
			title: "terminal:execute",
			placeholder: JSON.stringify(payload),
		});
		if (uiResp.cancelled) {
			streaming = false;
			emit({ type: "agent_end" });
			emit({ type: "agent_settled" });
			return;
		}
		streamReply(`TERM_RUN_RESULT=${uiResp.value || ""}`, 2, 15);
		return;
	}

	if (text.startsWith("TERMINAL_READ ")) {
		const [, terminalId, epochStr, afterSeqStr] = text.split(" ");
		streaming = true;
		emit({ type: "agent_start" });
		const payload = {
			__piHelmTerminalRequest: {
				op: "read",
				terminalId,
				connectionEpoch: Number(epochStr),
				afterSeq: Number(afterSeqStr || 0),
			},
		};
		const uiResp = await requestUi("input", {
			title: "terminal:read",
			placeholder: JSON.stringify(payload),
		});
		if (uiResp.cancelled) {
			streaming = false;
			emit({ type: "agent_end" });
			emit({ type: "agent_settled" });
			return;
		}
		streamReply(`TERM_READ_RESULT=${uiResp.value || ""}`, 2, 15);
		return;
	}

	if (text.includes("TERMINAL_PROTO")) {
		streaming = true;
		emit({ type: "agent_start" });
		const payload = {
			__piHelmTerminalRequest: {
				op: "status",
				terminalId: "term-proto-1",
				connectionEpoch: 1,
			},
		};
		const uiResp = await requestUi("input", {
			title: "terminal:status",
			placeholder: JSON.stringify(payload),
		});
		if (uiResp.cancelled) {
			streaming = false;
			emit({ type: "agent_end" });
			emit({ type: "agent_settled" });
			return;
		}
		streamReply(`TERM_PROTO_RESULT=${uiResp.value || ""}`, 2, 20);
		return;
	}

	if (text.includes("BENCH_STREAM")) {
		const intervalMs = Math.max(10, Number(process.env.MOCK_PI_STREAM_INTERVAL_MS || 35));
		const chunkCount = Math.max(10, Number(process.env.MOCK_PI_STREAM_CHUNKS || 400));
		const body = Array.from({ length: chunkCount }, (_, i) => `bench-delta-${i + 1}`).join(" ");
		streamReply(body, chunkCount, intervalMs);
		return;
	}

	if (text.includes("SLOW")) {
		const longReply = Array.from({ length: 15 }, (_, i) => `chunk-${i + 1}`).join(" ");
		streamReply(longReply, 15, 180);
		return;
	}

	streamReply(`Mock reply: ${text}`, 4, 30);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	if (!line.trim()) return;
	let cmd;
	try {
		cmd = JSON.parse(line);
	} catch {
		return;
	}

	if (cmd.type === "extension_ui_response") {
		const waiter = pendingUiWaiters.get(cmd.id);
		if (waiter) {
			pendingUiWaiters.delete(cmd.id);
			waiter(cmd);
		}
		return;
	}

	switch (cmd.type) {
		case "get_state": {
			const deferSessionFile = process.env.MOCK_PI_DEFERRED_SESSION_FILE === "1";
			const hasAssistantReply = messages.some((m) => m.role === "assistant");
			respond(cmd.id, "get_state", true, {
				sessionId,
				...(!deferSessionFile || hasAssistantReply ? { sessionFile } : {}),
				isStreaming: streaming,
				model: { provider: "mock", id: "mock-model" },
				thinkingLevel: "medium",
				messageCount: messages.length,
				pendingMessageCount: followUpQueue.length,
			});
			break;
		}
		case "get_messages":
			respond(cmd.id, "get_messages", true, { messages });
			break;
		case "prompt":
			respond(cmd.id, "prompt", true, { disposition: streaming ? "queued" : "started" });
			if (streaming && cmd.streamingBehavior === "followUp") {
				followUpQueue.push(String(cmd.message || ""));
			} else {
				void handlePrompt(String(cmd.message || ""));
			}
			break;
		case "abort":
			for (const [reqId, waiter] of pendingUiWaiters.entries()) {
				pendingUiWaiters.delete(reqId);
				waiter({ id: reqId, cancelled: true });
			}
			cancelStream();
			respond(cmd.id, "abort", true);
			break;
		default:
			respond(cmd.id, String(cmd.type || "unknown"), true, {});
			break;
	}
});

rl.on("close", () => {
	cancelStream();
	process.exit(0);
});
