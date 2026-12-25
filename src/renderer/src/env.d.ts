import type { PiHelmApi } from "../../preload/index";

declare global {
	interface Window {
		pihelm: PiHelmApi;
	}
}

export {};
