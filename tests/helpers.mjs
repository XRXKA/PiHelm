import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");

/** Bundle a TypeScript module into a temporary CommonJS file for clean Node test execution. */
export function loadTsModule(relPath) {
	const baseTmp = resolve(process.cwd(), ".tmp", "ts-tests");
	mkdirSync(baseTmp, { recursive: true });
	const outDir = mkdtempSync(join(baseTmp, "mod-"));
	const outFile = join(outDir, "mod.cjs");
	const entry = resolve(process.cwd(), relPath);
	esbuild.buildSync({
		entryPoints: [entry],
		bundle: true,
		platform: "node",
		format: "cjs",
		outfile: outFile,
		target: "node22",
		external: ["node-pty"],
	});
	const mod = require(outFile);
	return { mod, cleanup: () => rmSync(outDir, { recursive: true, force: true }) };
}

/** Initialize a real temporary Git repository with one commit. */
export function createTempGitRepo(name, fileName = "shared.txt", content = "initial\n") {
	const root = mkdtempSync(join(tmpdir(), `pihelm-${name}-`));
	execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@pihelm.local"], { cwd: root, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "PiHelm Test"], { cwd: root, stdio: "ignore" });
	const fs = require("node:fs");
	fs.writeFileSync(join(root, fileName), content, "utf8");
	execFileSync("git", ["add", fileName], { cwd: root, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "initial commit"], { cwd: root, stdio: "ignore" });
	return root;
}

export function isProcessAlive(pid) {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err && err.code === "EPERM";
	}
}
