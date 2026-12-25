import { useState } from "react";
import { X, RefreshCw } from "lucide-react";
import type { AppInfo, AppSettings, PiProbeResult } from "@shared/identity";

interface SettingsModalProps {
	appInfo: AppInfo | null;
	settings: AppSettings;
	onClose: () => void;
	onSave: (patch: Partial<AppSettings>) => Promise<void>;
	onProbe: (customPiPath?: string) => Promise<PiProbeResult | null>;
}

export function SettingsModal({ appInfo, settings, onClose, onSave, onProbe }: SettingsModalProps) {
	const [customPiPath, setCustomPiPath] = useState(settings.customPiPath);
	const [probeResult, setProbeResult] = useState<PiProbeResult | null>(null);
	const [probing, setProbing] = useState(false);

	const handleProbe = async () => {
		setProbing(true);
		try {
			setProbeResult(await onProbe(customPiPath));
		} finally {
			setProbing(false);
		}
	};

	const handleSave = async () => {
		await onSave({ customPiPath });
		onClose();
	};

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" data-testid="settings-modal">
			<div className="w-full max-w-lg rounded-lg border border-[#283042] bg-[#151922] shadow-2xl">
				<div className="flex items-center justify-between border-b border-[#283042] px-4 py-3">
					<h2 className="text-sm font-semibold text-[#e6e9ef]">PiHelm Settings</h2>
					<button
						type="button"
						onClick={onClose}
						className="rounded p-1 text-[#8b95a7] hover:bg-[#1c2230] hover:text-[#e6e9ef]"
					>
						<X size={15} />
					</button>
				</div>
				<div className="space-y-4 p-4 text-xs">
					<div>
						<label className="mb-1 block font-medium text-[#c3cad6]">Custom Pi CLI path (optional)</label>
						<div className="flex gap-2">
							<input
								data-testid="settings-pi-path-input"
								type="text"
								value={customPiPath}
								onChange={(e) => setCustomPiPath(e.target.value)}
								placeholder="Leave blank to search PATH for pi"
								className="flex-1 rounded border border-[#283042] bg-[#0f1115] px-2.5 py-1.5 text-xs text-[#e6e9ef] outline-none focus:border-sky-500"
							/>
							<button
								type="button"
								data-testid="settings-probe-btn"
								onClick={handleProbe}
								disabled={probing}
								className="flex items-center gap-1 rounded border border-[#283042] bg-[#1c2230] px-2.5 py-1.5 text-xs text-[#e6e9ef] hover:bg-[#252d40] disabled:opacity-50"
							>
								<RefreshCw size={12} className={probing ? "animate-spin" : ""} />
								Probe
							</button>
						</div>
					</div>

					{probeResult && (
						<div
							className={`rounded border p-2.5 text-[11px] ${
								probeResult.ok
									? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
									: "border-rose-500/40 bg-rose-500/10 text-rose-200"
							}`}
						>
							{probeResult.ok ? (
								<>
									<div>OK · version {probeResult.version} ({probeResult.launchKind})</div>
									<div className="mt-1 text-[#8b95a7]">
										Models: {probeResult.models.length > 0 ? probeResult.models.map((m) => `${m.provider}/${m.model}`).join(", ") : "none reported"}
									</div>
								</>
							) : (
								<div>{probeResult.error}</div>
							)}
						</div>
					)}

					{appInfo && (
						<div className="rounded border border-[#283042] bg-[#0f1115] p-2.5 text-[11px] text-[#8b95a7]">
							<div>App: {appInfo.name} v{appInfo.version} ({appInfo.appId})</div>
							<div className="mt-1 break-all">Isolated userData: {appInfo.userDataDir}</div>
							<div className="mt-1">Scheme: {appInfo.scheme}://</div>
						</div>
					)}
				</div>
				<div className="flex justify-end gap-2 border-t border-[#283042] px-4 py-3">
					<button
						type="button"
						onClick={onClose}
						className="rounded border border-[#283042] px-3 py-1.5 text-xs text-[#8b95a7] hover:bg-[#1c2230]"
					>
						Cancel
					</button>
					<button
						type="button"
						data-testid="settings-save-btn"
						onClick={handleSave}
						className="rounded bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500"
					>
						Save
					</button>
				</div>
			</div>
		</div>
	);
}
