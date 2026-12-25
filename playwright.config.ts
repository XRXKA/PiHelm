import { defineConfig } from "@playwright/test";

export default defineConfig({
	testDir: "./e2e",
	timeout: 60_000,
	expect: { timeout: 10_000 },
	workers: 1,
	retries: 0,
	reporter: [["list"]],
	use: {
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
	},
});
