import { existsSync, realpathSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import ignore, { type Ignore } from "ignore";
import type {
	DocumentKind,
	DocumentReadResult,
	DocxBinaryResult,
	ParsedDocxDocument,
	WorkspaceFileEntry,
	WorkspaceFileListResult,
} from "../../shared/documentTypes";
import type { WorkspaceStore } from "../workspaces/WorkspaceStore";
import { DocxParserCache } from "./DocxParser";

const ALWAYS_SKIP_DIRS = new Set([".git", "node_modules", ".tmp", "dist", "out", "release", "playwright-report", "test-results"]);
const MAX_LIST_FILES = 20_000;
const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024;
const PREVIEW_TRUNCATED_BYTES = 256 * 1024;
const MAX_DOCX_BINARY_BYTES = 25 * 1024 * 1024;

function isInsideDir(parentDir: string, candidate: string): boolean {
	const rel = relative(parentDir, candidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function toPosix(rel: string): string {
	return rel.replace(/\\/g, "/");
}

export function classifyDocumentKind(filePath: string, sampleBytes?: Buffer): DocumentKind {
	const ext = extname(filePath).toLowerCase();
	if (ext === ".md" || ext === ".markdown" || ext === ".mdx") return "markdown";
	if (ext === ".docx") return "docx";
	if (ext === ".doc") return "legacy-doc";
	if (sampleBytes && sampleBytes.includes(0)) return "binary";
	if (/\.(?:png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tar|7z|rar|exe|dll|so|dylib|node|wasm|ttf|otf|woff2?|mp3|mp4|wav|avi|mov|sqlite|db)$/i.test(ext)) {
		return "binary";
	}
	return "code";
}

export interface ResolvedWorkspaceFile {
	workspaceId: string;
	rootReal: string;
	absPath: string;
	relativePath: string;
	size: number;
	mtimeMs: number;
	fileVersion: string;
}

/**
 * Confinement-enforced workspace file listing, read-only document loading,
 * and cached DOCX parsing with `.gitignore` support.
 */
export class WorkspaceFileService {
	private readonly listCache = new Map<string, WorkspaceFileListResult>();
	private readonly ignoreCache = new Map<string, Ignore>();

	constructor(
		private readonly workspaceStore: WorkspaceStore,
		private readonly docxCache: DocxParserCache = new DocxParserCache(),
	) {}

	getDocxCache(): DocxParserCache {
		return this.docxCache;
	}

	getWorkspaceRoot(workspaceId: string): string | null {
		return this.workspaceStore.get(workspaceId)?.rootPath ?? null;
	}

	invalidateWorkspace(workspaceId: string): void {
		this.listCache.delete(workspaceId);
		this.ignoreCache.delete(workspaceId);
		this.docxCache.invalidateWorkspace(workspaceId);
	}

	/**
	 * Strictly resolve a relative path inside the workspace root, refusing traversal
	 * (`../`) and symlinks that escape `workspace.rootPath`.
	 */
	async resolveConfinedPath(workspaceId: string, relativePath: string): Promise<ResolvedWorkspaceFile> {
		const ws = this.workspaceStore.get(workspaceId);
		if (!ws) throw new Error(`Workspace not found: ${workspaceId}`);
		if (!relativePath || isAbsolute(relativePath) || relativePath.includes("\0")) {
			throw new Error(`Invalid relative path: ${relativePath}`);
		}
		const rootReal = realpathSync(ws.rootPath);
		const candidate = resolve(rootReal, relativePath);
		if (!isInsideDir(rootReal, candidate)) {
			throw new Error(`Path escapes workspace root: ${relativePath}`);
		}
		const st = await stat(candidate);
		if (!st.isFile()) {
			throw new Error(`Not a regular file: ${relativePath}`);
		}
		const realTarget = realpathSync(candidate);
		if (!isInsideDir(rootReal, realTarget)) {
			throw new Error(`Symlink escapes workspace root: ${relativePath}`);
		}
		const normRel = toPosix(relative(rootReal, realTarget));
		return {
			workspaceId,
			rootReal,
			absPath: realTarget,
			relativePath: normRel,
			size: st.size,
			mtimeMs: Math.trunc(st.mtimeMs),
			fileVersion: `${st.size}:${Math.trunc(st.mtimeMs)}`,
		};
	}

	async loadGitIgnore(workspaceId: string, rootReal: string): Promise<Ignore> {
		const cached = this.ignoreCache.get(workspaceId);
		if (cached) return cached;
		const ig = ignore();
		const gitignorePath = join(rootReal, ".gitignore");
		if (existsSync(gitignorePath)) {
			try {
				const raw = await readFile(gitignorePath, "utf8");
				ig.add(raw);
			} catch {
				// Ignore unreadable .gitignore
			}
		}
		this.ignoreCache.set(workspaceId, ig);
		return ig;
	}

	async listFiles(workspaceId: string, forceRefresh = false): Promise<WorkspaceFileListResult> {
		if (!forceRefresh) {
			const cached = this.listCache.get(workspaceId);
			if (cached) return cached;
		}
		const ws = this.workspaceStore.get(workspaceId);
		if (!ws) throw new Error(`Workspace not found: ${workspaceId}`);
		const rootReal = realpathSync(ws.rootPath);
		const ig = await this.loadGitIgnore(workspaceId, rootReal);

		const files: WorkspaceFileEntry[] = [];
		let truncated = false;
		let skippedIgnored = 0;

		const walk = async (dir: string): Promise<void> => {
			if (truncated) return;
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				if (files.length >= MAX_LIST_FILES) {
					truncated = true;
					return;
				}
				const abs = join(dir, entry.name);
				const rel = toPosix(relative(rootReal, abs));
				if (!rel) continue;

				if (entry.isDirectory()) {
					if (ALWAYS_SKIP_DIRS.has(entry.name) || ig.ignores(`${rel}/`)) {
						skippedIgnored += 1;
						continue;
					}
					await walk(abs);
				} else if (entry.isFile()) {
					if (ig.ignores(rel)) {
						skippedIgnored += 1;
						continue;
					}
					try {
						const st = await stat(abs);
						files.push({
							relativePath: rel,
							name: basename(rel),
							ext: extname(rel).toLowerCase(),
							size: st.size,
							mtimeMs: Math.trunc(st.mtimeMs),
							kind: classifyDocumentKind(rel),
						});
					} catch {
						// Skip vanished file
					}
				}
			}
		};

		await walk(rootReal);
		files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

		const result: WorkspaceFileListResult = {
			workspaceId,
			files,
			totalFiles: files.length,
			truncated,
			skippedIgnored,
			version: `${Date.now()}:${files.length}`,
		};
		this.listCache.set(workspaceId, result);
		return result;
	}

	async readFile(workspaceId: string, relativePath: string): Promise<DocumentReadResult> {
		let info: ResolvedWorkspaceFile;
		try {
			info = await this.resolveConfinedPath(workspaceId, relativePath);
		} catch (error) {
			return {
				workspaceId,
				relativePath,
				fileVersion: "error",
				kind: "binary",
				size: 0,
				truncated: false,
				totalBytes: 0,
				error: error instanceof Error ? error.message : String(error),
			};
		}

		const extKind = classifyDocumentKind(info.relativePath);
		if (extKind === "legacy-doc") {
			return {
				workspaceId,
				relativePath: info.relativePath,
				fileVersion: info.fileVersion,
				kind: "legacy-doc",
				size: info.size,
				truncated: false,
				totalBytes: info.size,
				isLegacyDoc: true,
			};
		}
		if (extKind === "docx") {
			return {
				workspaceId,
				relativePath: info.relativePath,
				fileVersion: info.fileVersion,
				kind: "docx",
				size: info.size,
				truncated: false,
				totalBytes: info.size,
			};
		}
		if (extKind === "binary") {
			return {
				workspaceId,
				relativePath: info.relativePath,
				fileVersion: info.fileVersion,
				kind: "binary",
				size: info.size,
				truncated: false,
				totalBytes: info.size,
			};
		}

		const isOversized = info.size > MAX_TEXT_READ_BYTES;
		const readBytes = isOversized ? PREVIEW_TRUNCATED_BYTES : info.size;
		const fh = await open(info.absPath, "r");
		try {
			const buf = Buffer.alloc(readBytes);
			const { bytesRead } = await fh.read(buf, 0, readBytes, 0);
			const slice = buf.subarray(0, bytesRead);
			const sniffKind = classifyDocumentKind(info.relativePath, slice.subarray(0, Math.min(slice.length, 4096)));
			if (sniffKind === "binary") {
				return {
					workspaceId,
					relativePath: info.relativePath,
					fileVersion: info.fileVersion,
					kind: "binary",
					size: info.size,
					truncated: false,
					totalBytes: info.size,
				};
			}
			return {
				workspaceId,
				relativePath: info.relativePath,
				fileVersion: info.fileVersion,
				kind: sniffKind,
				size: info.size,
				truncated: isOversized,
				totalBytes: info.size,
				content: slice.toString("utf8"),
				encoding: "utf8",
			};
		} finally {
			await fh.close();
		}
	}

	async readDocxParsed(workspaceId: string, relativePath: string): Promise<ParsedDocxDocument> {
		const info = await this.resolveConfinedPath(workspaceId, relativePath);
		return this.docxCache.parseFile({
			workspaceId,
			relativePath: info.relativePath,
			absPath: info.absPath,
			fileVersion: info.fileVersion,
		});
	}

	async readDocxBinary(workspaceId: string, relativePath: string): Promise<DocxBinaryResult> {
		const info = await this.resolveConfinedPath(workspaceId, relativePath);
		if (classifyDocumentKind(info.relativePath) !== "docx") {
			return {
				workspaceId,
				relativePath: info.relativePath,
				fileVersion: info.fileVersion,
				size: info.size,
				error: "Only .docx files support layout preview",
			};
		}
		if (info.size > MAX_DOCX_BINARY_BYTES) {
			return {
				workspaceId,
				relativePath: info.relativePath,
				fileVersion: info.fileVersion,
				size: info.size,
				error: `DOCX exceeds ${MAX_DOCX_BINARY_BYTES / (1024 * 1024)} MiB preview limit`,
			};
		}
		const buf = await readFile(info.absPath);
		return {
			workspaceId,
			relativePath: info.relativePath,
			fileVersion: info.fileVersion,
			size: info.size,
			base64: buf.toString("base64"),
		};
	}
}
