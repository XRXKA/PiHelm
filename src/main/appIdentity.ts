import { join, resolve } from "node:path";

export const APP_NAME = "PiHelm";
export const APP_PACKAGE_NAME = "pihelm";
export const APP_ID = "com.xrxka.pihelm";
export const APP_SCHEME = "pihelm";
export const PACKAGED_USER_DATA_NAME = "PiHelm";
export const UNPACKAGED_DEV_USER_DATA_NAME = "PiHelm-dev";

/** Forbidden directory names that belong to PiDeck and must never be targeted by PiHelm. */
const FORBIDDEN_USER_DATA_NAMES = new Set([
	"pideck",
	"pideck-dev",
	"pideck-channel-dev",
	"pi-desktop",
]);

export interface ResolveUserDataInput {
	appData: string;
	isPackaged: boolean;
	env?: NodeJS.ProcessEnv;
}

function assertNotPiDeckPath(targetPath: string): string {
	const normalized = resolve(targetPath);
	const leaf = normalized.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? "";
	if (FORBIDDEN_USER_DATA_NAMES.has(leaf)) {
		throw new Error(`Refusing to use PiDeck userData directory for PiHelm: ${normalized}`);
	}
	return normalized;
}

/**
 * Resolve isolated userData directory for PiHelm:
 * 1. Explicit `PIHELM_USER_DATA_DIR` (used by E2E and isolated tests)
 * 2. Unpackaged dev: `<appData>/PiHelm-dev`
 * 3. Packaged app: `<appData>/PiHelm`
 */
export function resolveAppUserDataDir(input: ResolveUserDataInput): string {
	const env = input.env ?? process.env;
	const explicit = env.PIHELM_USER_DATA_DIR?.trim();
	if (explicit) {
		return assertNotPiDeckPath(explicit);
	}
	const dirName = input.isPackaged ? PACKAGED_USER_DATA_NAME : UNPACKAGED_DEV_USER_DATA_NAME;
	return assertNotPiDeckPath(join(input.appData, dirName));
}
