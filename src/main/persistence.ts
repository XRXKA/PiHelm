import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const writeQueues = new Map<string, Promise<void>>();
let tmpSeq = 0;

/** Read a JSON file safely, returning fallback if missing or unreadable. */
export async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
	try {
		const raw = await readFile(filePath, "utf8");
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

/**
 * Write JSON atomically with per-path serialization and unique temp filenames
 * so concurrent callers (e.g. parallel runtime shutdown) never collide on rename.
 */
export async function writeJsonFileAtomic(filePath: string, data: unknown): Promise<void> {
	const previous = writeQueues.get(filePath) ?? Promise.resolve();
	const current = previous
		.catch(() => {})
		.then(async () => {
			await mkdir(dirname(filePath), { recursive: true });
			const tmpPath = `${filePath}.${process.pid}.${++tmpSeq}.${randomUUID().slice(0, 8)}.tmp`;
			await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
			await rename(tmpPath, filePath);
		});
	writeQueues.set(filePath, current);
	try {
		await current;
	} finally {
		if (writeQueues.get(filePath) === current) {
			writeQueues.delete(filePath);
		}
	}
}
