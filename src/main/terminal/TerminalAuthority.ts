import { createHash, randomUUID } from "node:crypto";
import type {
	RuntimeIdentity,
	TerminalController,
	TerminalDraftSnapshot,
	TerminalGrantScope,
	TerminalOutcomeStatus,
} from "../../shared/terminalProtocol";
import { formatIsoWithTimezone } from "./TerminalAuditLogger";

export interface ActiveGrant {
	runtime: RuntimeIdentity;
	scope: TerminalGrantScope;
	connectionEpoch: number;
	grantedAt: string;
}

export interface StagedDraft {
	draftId: string;
	command: string;
	commandDigest: string;
	connectionEpoch: number;
	runtime: RuntimeIdentity;
	approvalToken: string | null;
	editedByHuman: boolean;
	createdAt: string;
}

export interface ApprovalResolution {
	status: TerminalOutcomeStatus;
	executed: boolean;
	executedCommand?: string;
	commandId?: string;
	message?: string;
}

interface PendingApprovalWaiter {
	draftId: string;
	resolve: (result: ApprovalResolution) => void;
	timer: NodeJS.Timeout | null;
}

const SCOPE_RANK: Record<TerminalGrantScope, number> = {
	observe: 1,
	stage_draft: 2,
	execute: 3,
};

export function sameRuntime(a: RuntimeIdentity, b: RuntimeIdentity): boolean {
	return a.sessionId === b.sessionId && a.agentId === b.agentId && a.runtimeGeneration === b.runtimeGeneration;
}

export function digestCommand(command: string): string {
	return createHash("sha256").update(command, "utf8").digest("hex");
}

export function hasScope(actual: TerminalGrantScope | null, required: TerminalGrantScope): boolean {
	if (!actual) return false;
	return SCOPE_RANK[actual] >= SCOPE_RANK[required];
}

/**
 * Manages single-writer control authority, runtime-fenced grants,
 * staged command drafts, single-use approvals, and approval waiters.
 */
export class TerminalAuthority {
	private controller: TerminalController = "human";
	private activeGrant: ActiveGrant | null = null;
	private activeDraft: StagedDraft | null = null;
	private pendingWaiter: PendingApprovalWaiter | null = null;
	private readonly now: () => Date;

	constructor(now: () => Date = () => new Date()) {
		this.now = now;
	}

	get currentController(): TerminalController {
		return this.controller;
	}

	get grant(): ActiveGrant | null {
		return this.activeGrant ? { ...this.activeGrant, runtime: { ...this.activeGrant.runtime } } : null;
	}

	get grantScope(): TerminalGrantScope | null {
		return this.activeGrant?.scope ?? null;
	}

	get grantedRuntime(): RuntimeIdentity | null {
		return this.activeGrant ? { ...this.activeGrant.runtime } : null;
	}

	get draft(): StagedDraft | null {
		return this.activeDraft ? { ...this.activeDraft, runtime: { ...this.activeDraft.runtime } } : null;
	}

	getDraftSnapshot(): TerminalDraftSnapshot | null {
		if (!this.activeDraft) return null;
		return {
			draftId: this.activeDraft.draftId,
			command: this.activeDraft.command,
			commandDigest: this.activeDraft.commandDigest,
			editedByHuman: this.activeDraft.editedByHuman,
			approved: Boolean(this.activeDraft.approvalToken),
			createdAt: this.activeDraft.createdAt,
		};
	}

	isAuthorizedRuntime(runtime: RuntimeIdentity, connectionEpoch: number): boolean {
		return (
			this.controller === "agent" &&
			this.activeGrant !== null &&
			this.activeGrant.connectionEpoch === connectionEpoch &&
			sameRuntime(this.activeGrant.runtime, runtime)
		);
	}

	grantAgent(runtime: RuntimeIdentity, scope: TerminalGrantScope, connectionEpoch: number): void {
		this.activeGrant = {
			runtime: { ...runtime },
			scope,
			connectionEpoch,
			grantedAt: formatIsoWithTimezone(this.now()),
		};
		this.controller = "agent";
	}

	/** Revoke agent control, clear active draft & approval token, and notify any waiter. */
	revoke(resolutionStatus: TerminalOutcomeStatus = "cancelled", message = "Terminal grant revoked"): RuntimeIdentity | null {
		const prev = this.activeGrant ? { ...this.activeGrant.runtime } : null;
		this.controller = "human";
		this.activeGrant = null;
		this.activeDraft = null;
		this.resolveWaiter({ status: resolutionStatus, executed: false, message });
		return prev;
	}

	stageDraft(runtime: RuntimeIdentity, command: string, connectionEpoch: number): StagedDraft {
		// Supersede any older pending waiter cleanly.
		this.resolveWaiter({ status: "cancelled", executed: false, message: "Superseded by a new draft" });
		const draft: StagedDraft = {
			draftId: randomUUID(),
			command,
			commandDigest: digestCommand(command),
			connectionEpoch,
			runtime: { ...runtime },
			approvalToken: null,
			editedByHuman: false,
			createdAt: formatIsoWithTimezone(this.now()),
		};
		this.activeDraft = draft;
		return { ...draft, runtime: { ...draft.runtime } };
	}

	editDraft(draftId: string, updatedCommand: string): { ok: boolean; sessionId: string | null } {
		if (!this.activeDraft || this.activeDraft.draftId !== draftId) {
			return { ok: false, sessionId: null };
		}
		this.activeDraft.command = updatedCommand;
		this.activeDraft.commandDigest = digestCommand(updatedCommand);
		this.activeDraft.approvalToken = null;
		this.activeDraft.editedByHuman = true;
		return { ok: true, sessionId: this.activeDraft.runtime.sessionId };
	}

	approveDraft(draftId: string, connectionEpoch: number): { approvalToken: string; commandDigest: string; sessionId: string } | null {
		if (!this.activeDraft || this.activeDraft.draftId !== draftId) return null;
		if (this.activeDraft.connectionEpoch !== connectionEpoch) return null;
		const token = randomUUID();
		this.activeDraft.approvalToken = token;
		return {
			approvalToken: token,
			commandDigest: this.activeDraft.commandDigest,
			sessionId: this.activeDraft.runtime.sessionId,
		};
	}

	denyDraft(draftId: string): { ok: boolean; sessionId: string | null } {
		if (!this.activeDraft || this.activeDraft.draftId !== draftId) {
			return { ok: false, sessionId: null };
		}
		const sessionId = this.activeDraft.runtime.sessionId;
		this.activeDraft = null;
		this.resolveWaiter({ status: "denied", executed: false, message: "User denied the staged command" });
		return { ok: true, sessionId };
	}

	consumeApprovedDraft(input: {
		draftId: string;
		connectionEpoch: number;
		runtime: RuntimeIdentity;
		approvalToken: string;
		commandDigest: string;
	}): StagedDraft | null {
		const draft = this.activeDraft;
		if (
			!draft ||
			draft.draftId !== input.draftId ||
			draft.connectionEpoch !== input.connectionEpoch ||
			!sameRuntime(draft.runtime, input.runtime) ||
			!draft.approvalToken ||
			draft.approvalToken !== input.approvalToken ||
			draft.commandDigest !== input.commandDigest
		) {
			return null;
		}
		this.activeDraft = null;
		return { ...draft, runtime: { ...draft.runtime } };
	}

	/** P0-07: discard any active draft and resolve its waiter (e.g. on agent abort or timeout). */
	invalidatePendingDrafts(
		reason: string,
		status: TerminalOutcomeStatus = "cancelled",
	): { invalidated: boolean; draftId: string | null; sessionId: string | null } {
		const draft = this.activeDraft;
		if (!draft) {
			this.resolveWaiter({ status, executed: false, message: reason });
			return { invalidated: false, draftId: null, sessionId: null };
		}
		this.activeDraft = null;
		this.resolveWaiter({ status, executed: false, message: reason });
		return { invalidated: true, draftId: draft.draftId, sessionId: draft.runtime.sessionId };
	}

	waitForApproval(
		draftId: string,
		timeoutMs = 120_000,
		onDraftExpired?: (expiredDraftId: string, sessionId: string) => void,
	): Promise<ApprovalResolution> {
		if (!this.activeDraft || this.activeDraft.draftId !== draftId) {
			return Promise.resolve({ status: "cancelled", executed: false, message: "Draft is no longer active" });
		}
		this.resolveWaiter({ status: "cancelled", executed: false, message: "Replaced by another waiter" });
		return new Promise<ApprovalResolution>((resolve) => {
			const timer = setTimeout(() => {
				if (this.pendingWaiter?.draftId === draftId) {
					this.pendingWaiter = null;
					let expiredSessionId: string | null = null;
					// P0-07: invalidate the draft on timeout so it can never be approved afterwards.
					if (this.activeDraft?.draftId === draftId) {
						expiredSessionId = this.activeDraft.runtime.sessionId;
						this.activeDraft = null;
					}
					resolve({ status: "unknown", executed: false, message: "Timed out waiting for user approval" });
					if (expiredSessionId) {
						onDraftExpired?.(draftId, expiredSessionId);
					}
				}
			}, Math.max(100, timeoutMs));
			this.pendingWaiter = { draftId, resolve, timer };
		});
	}

	resolveApprovalExecuted(draftId: string, commandId: string, executedCommand: string): void {
		if (this.pendingWaiter?.draftId !== draftId) return;
		this.resolveWaiter({
			status: "sent",
			executed: true,
			commandId,
			executedCommand,
			message: "User approved and host executed command on the shared terminal",
		});
	}

	resolveWaiter(result: ApprovalResolution): void {
		const waiter = this.pendingWaiter;
		if (!waiter) return;
		this.pendingWaiter = null;
		if (waiter.timer) clearTimeout(waiter.timer);
		waiter.resolve(result);
	}
}
