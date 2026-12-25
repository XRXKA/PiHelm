/**
 * PiHelm Shared Terminal Extension
 *
 * Self-contained Pi extension: must NOT import bundled PiHelm source code.
 * Communicates with the host strictly over Pi's existing `ctx.ui.input` stdio RPC
 * dialog mechanism using the `__piHelmTerminalRequest` envelope.
 */

export const PIHELM_TERMINAL_ENVELOPE_KEY = "__piHelmTerminalRequest";

export interface TerminalExtensionUi {
	hasUI: boolean;
	ui: {
		input: (title: string, placeholder?: string, opts?: { signal?: AbortSignal; timeout?: number }) => Promise<string | undefined>;
	};
}

export type TerminalEnvelopeRequest =
	| { op: "list"; terminalId: string; connectionEpoch: number }
	| { op: "status"; terminalId: string; connectionEpoch: number }
	| { op: "read"; terminalId: string; connectionEpoch: number; afterSeq: number; afterOffset?: number; maxBytes?: number }
	| {
			op: "stage_draft";
			terminalId: string;
			connectionEpoch: number;
			command: string;
			reason?: string;
			waitForApproval?: boolean;
	  }
	| {
			op: "execute";
			terminalId: string;
			connectionEpoch: number;
			draftId: string;
			approvalToken: string;
			commandDigest: string;
	  }
	| { op: "request_input"; terminalId: string; connectionEpoch: number; prompt: string };

export async function sendTerminalRequest(
	ctx: TerminalExtensionUi,
	request: TerminalEnvelopeRequest,
	signal?: AbortSignal,
	timeout = 30_000,
): Promise<Record<string, unknown>> {
	if (!ctx.hasUI) {
		return { ok: false, status: "denied", message: "Interactive host UI is unavailable" };
	}
	const envelope = JSON.stringify({ [PIHELM_TERMINAL_ENVELOPE_KEY]: request });
	const raw = await ctx.ui.input(`terminal:${request.op}`, envelope, { signal, timeout });
	if (raw === undefined || raw === "") {
		return { ok: false, status: signal?.aborted ? "cancelled" : "denied", message: "Request cancelled or empty response" };
	}
	try {
		return JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return { ok: false, status: "unknown", message: "Host returned non-JSON terminal response" };
	}
}

export interface MinimalExtensionApi {
	registerTool: (def: {
		name: string;
		label: string;
		description: string;
		parameters: Record<string, unknown>;
		execute: (
			toolCallId: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: TerminalExtensionUi,
		) => Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>;
	}) => void;
}

function asTextResult(payload: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
		details: payload,
	};
}

export default function registerPiHelmSharedTerminalTools(pi: MinimalExtensionApi): void {
	pi.registerTool({
		name: "terminal_list",
		label: "Terminal List",
		description:
			"List all shared SSH/device terminals currently authorized for this session, including terminalId, connectionEpoch, hostAlias, grantScope, and latestSeq.",
		parameters: {
			type: "object",
			properties: {},
		},
		async execute(_id, _params, signal, _onUpdate, ctx) {
			const res = await sendTerminalRequest(
				ctx,
				{
					op: "list",
					terminalId: "*",
					connectionEpoch: 1,
				},
				signal,
			);
			return asTextResult(res);
		},
	});

	pi.registerTool({
		name: "terminal_status",
		label: "Terminal Status",
		description: "Read the current controller, connection epoch, waiting state, and log health of a bound shared terminal.",
		parameters: {
			type: "object",
			properties: {
				terminalId: { type: "string" },
				connectionEpoch: { type: "number" },
			},
			required: ["terminalId", "connectionEpoch"],
		},
		async execute(_id, params, signal, _onUpdate, ctx) {
			const res = await sendTerminalRequest(
				ctx,
				{
					op: "status",
					terminalId: String(params.terminalId),
					connectionEpoch: Number(params.connectionEpoch),
				},
				signal,
			);
			return asTextResult(res);
		},
	});

	pi.registerTool({
		name: "terminal_read",
		label: "Terminal Read",
		description:
			"Read redacted incremental output from a bound shared terminal starting after afterSeq (and optional afterOffset when previous read returned truncated=true with nextOffset>0).",
		parameters: {
			type: "object",
			properties: {
				terminalId: { type: "string" },
				connectionEpoch: { type: "number" },
				afterSeq: { type: "number" },
				afterOffset: { type: "number" },
				maxBytes: { type: "number" },
			},
			required: ["terminalId", "connectionEpoch", "afterSeq"],
		},
		async execute(_id, params, signal, _onUpdate, ctx) {
			const res = await sendTerminalRequest(
				ctx,
				{
					op: "read",
					terminalId: String(params.terminalId),
					connectionEpoch: Number(params.connectionEpoch),
					afterSeq: Number(params.afterSeq),
					afterOffset: typeof params.afterOffset === "number" ? params.afterOffset : undefined,
					maxBytes: typeof params.maxBytes === "number" ? params.maxBytes : undefined,
				},
				signal,
			);
			return asTextResult(res);
		},
	});

	pi.registerTool({
		name: "terminal_stage_draft",
		label: "Terminal Stage Draft",
		description:
			"Stage a command draft in the shared terminal for explicit human approval. Defaults to waitForApproval=true so the host executes it upon user approval and returns the execution result.",
		parameters: {
			type: "object",
			properties: {
				terminalId: { type: "string" },
				connectionEpoch: { type: "number" },
				command: { type: "string" },
				reason: { type: "string" },
				waitForApproval: { type: "boolean" },
			},
			required: ["terminalId", "connectionEpoch", "command"],
		},
		async execute(_id, params, signal, _onUpdate, ctx) {
			const waitForApproval = typeof params.waitForApproval === "boolean" ? params.waitForApproval : true;
			const res = await sendTerminalRequest(
				ctx,
				{
					op: "stage_draft",
					terminalId: String(params.terminalId),
					connectionEpoch: Number(params.connectionEpoch),
					command: String(params.command),
					reason: typeof params.reason === "string" ? params.reason : undefined,
					waitForApproval,
				},
				signal,
				waitForApproval ? 125_000 : 30_000,
			);
			return asTextResult(res);
		},
	});

	pi.registerTool({
		name: "terminal_execute",
		label: "Terminal Execute",
		description: "Execute a previously approved draft on the exact terminalId and connectionEpoch using the issued approvalToken and commandDigest.",
		parameters: {
			type: "object",
			properties: {
				terminalId: { type: "string" },
				connectionEpoch: { type: "number" },
				draftId: { type: "string" },
				approvalToken: { type: "string" },
				commandDigest: { type: "string" },
			},
			required: ["terminalId", "connectionEpoch", "draftId", "approvalToken", "commandDigest"],
		},
		async execute(_id, params, signal, _onUpdate, ctx) {
			const res = await sendTerminalRequest(
				ctx,
				{
					op: "execute",
					terminalId: String(params.terminalId),
					connectionEpoch: Number(params.connectionEpoch),
					draftId: String(params.draftId),
					approvalToken: String(params.approvalToken),
					commandDigest: String(params.commandDigest),
				},
				signal,
			);
			return asTextResult(res);
		},
	});
}
