import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";

export default defineConfig({
	main: {
		plugins: [externalizeDepsPlugin()],
		build: {
			lib: {
				entry: {
					index: resolve(__dirname, "src/main/index.ts"),
				},
				formats: ["cjs"],
			},
		},
	},
	preload: {
		plugins: [externalizeDepsPlugin()],
		build: {
			lib: {
				entry: {
					index: resolve(__dirname, "src/preload/index.ts"),
				},
				formats: ["cjs"],
			},
		},
	},
	renderer: {
		server: {
			host: "127.0.0.1",
			port: 5191,
		},
		resolve: {
			alias: [
				{ find: "@", replacement: resolve(__dirname, "src/renderer/src") },
				{ find: "@renderer", replacement: resolve(__dirname, "src/renderer/src") },
				{ find: "@shared", replacement: resolve(__dirname, "src/shared") },
			],
		},
		plugins: [react(), tailwindcss()],
		build: {
			reportCompressedSize: false,
			cssMinify: "esbuild",
			rollupOptions: {
				input: {
					index: resolve(__dirname, "src/renderer/index.html"),
				},
			},
		},
	},
});
