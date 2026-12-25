import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { SessionRecord, TaskAccessMode, TaskRecord, TaskStatus } from "../../shared/identity";
import { readJsonFile, writeJsonFileAtomic } from "../persistence";

interface PersistedSessionData {
	tasks: TaskRecord[];
	sessions: SessionRecord[];
}

export class SessionStore {
	private readonly filePath: string;
	private tasks: TaskRecord[] = [];
	private sessions: SessionRecord[] = [];

	constructor(userDataDir: string) {
		this.filePath = join(userDataDir, "sessions.json");
	}

	async load(): Promise<PersistedSessionData> {
		const data = await readJsonFile<Partial<PersistedSessionData>>(this.filePath, {});
		this.tasks = Array.isArray(data.tasks)
			? data.tasks.map((t) => ({ ...t, accessMode: t.accessMode === "read_only" ? "read_only" : "write" }))
			: [];
		this.sessions = Array.isArray(data.sessions) ? data.sessions : [];
		return this.listAll();
	}

	listAll(): PersistedSessionData {
		return {
			tasks: this.tasks.map((t) => ({ ...t })),
			sessions: this.sessions.map((s) => ({ ...s })),
		};
	}

	getSession(sessionId: string): SessionRecord | undefined {
		const found = this.sessions.find((s) => s.id === sessionId);
		return found ? { ...found } : undefined;
	}

	getTask(taskId: string): TaskRecord | undefined {
		const found = this.tasks.find((t) => t.taskId === taskId);
		return found ? { ...found } : undefined;
	}

	getTaskBySessionId(sessionId: string): TaskRecord | undefined {
		const found = this.tasks.find((t) => t.sessionId === sessionId);
		return found ? { ...found } : undefined;
	}

	/** Find any non-archived write task currently occupying a workspace. */
	findActiveWriteTask(workspaceId: string, excludeTaskId?: string): TaskRecord | undefined {
		const found = this.tasks.find(
			(t) =>
				t.workspaceId === workspaceId &&
				t.status !== "archived" &&
				t.accessMode !== "read_only" &&
				t.taskId !== excludeTaskId,
		);
		return found ? { ...found } : undefined;
	}

	hasActiveTasksForWorkspace(workspaceId: string): boolean {
		return this.tasks.some((t) => t.workspaceId === workspaceId && t.status !== "archived");
	}

	async createTask(input: {
		workspaceId: string;
		cwd: string;
		title: string;
		accessMode?: TaskAccessMode;
		initialHead?: string;
		initialBranch?: string;
		initialDirtyCount: number;
		initialDirtyFiles?: string[];
	}): Promise<{ task: TaskRecord; session: SessionRecord }> {
		const accessMode: TaskAccessMode = input.accessMode === "read_only" ? "read_only" : "write";
		if (accessMode === "write") {
			const occupier = this.findActiveWriteTask(input.workspaceId);
			if (occupier) {
				const err = new Error(
					`WORKSPACE_WRITE_OCCUPIED: Workspace already has active write task "${occupier.title}" (${occupier.taskId}). Archive it first or create a read_only task.`,
				) as Error & { code?: string };
				err.code = "WORKSPACE_WRITE_OCCUPIED";
				throw err;
			}
		}
		const now = new Date().toISOString();
		const taskId = `task-${randomUUID().slice(0, 8)}`;
		const sessionId = `sess-${randomUUID().slice(0, 8)}`;
		const task: TaskRecord = {
			taskId,
			workspaceId: input.workspaceId,
			title: input.title.trim() || "Untitled task",
			status: "idle",
			sessionId,
			accessMode,
			initialHead: input.initialHead,
			initialBranch: input.initialBranch,
			initialDirtyCount: input.initialDirtyCount,
			initialDirtyFiles: input.initialDirtyFiles ? [...input.initialDirtyFiles] : [],
			createdAt: now,
			updatedAt: now,
		};
		const session: SessionRecord = {
			id: sessionId,
			taskId,
			workspaceId: input.workspaceId,
			title: task.title,
			cwd: input.cwd,
			createdAt: now,
			updatedAt: now,
		};
		this.tasks.push(task);
		this.sessions.push(session);
		await this.save();
		return { task: { ...task }, session: { ...session } };
	}

	async updateSessionFile(sessionId: string, sessionFile: string): Promise<void> {
		const found = this.sessions.find((s) => s.id === sessionId);
		if (!found || found.sessionFile === sessionFile) return;
		found.sessionFile = sessionFile;
		found.updatedAt = new Date().toISOString();
		await this.save();
	}

	async updateSessionModel(sessionId: string, model: string): Promise<void> {
		const found = this.sessions.find((s) => s.id === sessionId);
		if (!found || found.model === model) return;
		found.model = model;
		found.updatedAt = new Date().toISOString();
		await this.save();
	}

	async updateTaskStatus(sessionId: string, status: TaskStatus): Promise<void> {
		const found = this.tasks.find((t) => t.sessionId === sessionId);
		if (!found || found.status === status) return;
		found.status = status;
		found.updatedAt = new Date().toISOString();
		await this.save();
	}

	/** Archive a task without touching or deleting its workspace directory or session JSONL file. */
	async archiveTask(taskId: string): Promise<boolean> {
		const found = this.tasks.find((t) => t.taskId === taskId);
		if (!found) return false;
		found.status = "archived";
		found.updatedAt = new Date().toISOString();
		await this.save();
		return true;
	}

	private async save(): Promise<void> {
		await writeJsonFileAtomic(this.filePath, {
			tasks: this.tasks,
			sessions: this.sessions,
		});
	}
}
