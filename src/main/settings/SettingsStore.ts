import { join } from "node:path";
import { DEFAULT_APP_SETTINGS, type AppSettings } from "../../shared/identity";
import { readJsonFile, writeJsonFileAtomic } from "../persistence";

export class SettingsStore {
	private readonly filePath: string;
	private settings: AppSettings = { ...DEFAULT_APP_SETTINGS };

	constructor(userDataDir: string) {
		this.filePath = join(userDataDir, "settings.json");
	}

	async load(): Promise<AppSettings> {
		const stored = await readJsonFile<Partial<AppSettings>>(this.filePath, {});
		this.settings = {
			customPiPath: typeof stored.customPiPath === "string" ? stored.customPiPath : DEFAULT_APP_SETTINGS.customPiPath,
			defaultModel: typeof stored.defaultModel === "string" ? stored.defaultModel : DEFAULT_APP_SETTINGS.defaultModel,
			logRetentionDays:
				typeof stored.logRetentionDays === "number" && Number.isFinite(stored.logRetentionDays)
					? Math.min(365, Math.max(1, Math.floor(stored.logRetentionDays)))
					: DEFAULT_APP_SETTINGS.logRetentionDays,
			theme: stored.theme === "light" ? "light" : "dark",
		};
		return this.get();
	}

	get(): AppSettings {
		return { ...this.settings };
	}

	async update(patch: Partial<AppSettings>): Promise<AppSettings> {
		this.settings = {
			...this.settings,
			...(patch.customPiPath !== undefined ? { customPiPath: patch.customPiPath.trim() } : {}),
			...(patch.defaultModel !== undefined ? { defaultModel: patch.defaultModel.trim() } : {}),
			...(patch.logRetentionDays !== undefined ? { logRetentionDays: patch.logRetentionDays } : {}),
			...(patch.theme !== undefined ? { theme: patch.theme } : {}),
		};
		await writeJsonFileAtomic(this.filePath, this.settings);
		return this.get();
	}
}
