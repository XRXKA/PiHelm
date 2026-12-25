import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = process.cwd();
const FORBIDDEN_DEPS = [
	"@deepseek-ai/dsh",
	"@agentclientprotocol/sdk",
	"@larksuiteoapi/node-sdk",
	"@docx-editor.dev",
	"@e965/xlsx",
	"sql.js",
	"koffi",
	"webdav",
	"@aws-sdk",
	"better-sqlite3",
];

const FORBIDDEN_TOKENS = [
	"pideck://",
	"com.xrxka.pi-desktop",
	"larksuiteoapi",
	"agentclientprotocol",
	"deepseek-ai/dsh",
];

function sha256File(absPath) {
	return createHash("sha256").update(readFileSync(absPath)).digest("hex").toUpperCase();
}

function fileInfo(absPath) {
	const st = statSync(absPath);
	return {
		bytes: st.size,
		kib: Math.round((st.size / 1024) * 100) / 100,
		sha256: sha256File(absPath),
	};
}

function runAudit() {
	const checks = [];
	const record = (name, ok, details) => {
		checks.push({ name, ok, details });
	};

	const pkgPath = join(ROOT, "package.json");
	const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
	const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };

	// 1. Forbidden dependencies
	const foundDeps = Object.keys(allDeps).filter((dep) =>
		FORBIDDEN_DEPS.some((forb) => dep === forb || dep.startsWith(`${forb}/`)),
	);
	record("forbidden_dependencies", foundDeps.length === 0, {
		found: foundDeps,
		totalDependencies: Object.keys(pkg.dependencies ?? {}).length,
		totalDevDependencies: Object.keys(pkg.devDependencies ?? {}).length,
	});

	// 2. Locate build artifacts
	const mainPath = resolve(ROOT, "out/main/index.js");
	const preloadPath = resolve(ROOT, "out/preload/index.js");
	const assetsDir = resolve(ROOT, "out/renderer/assets");

	const assetsExist = existsSync(mainPath) && existsSync(preloadPath) && existsSync(assetsDir);
	if (!assetsExist) {
		record("build_artifacts_exist", false, { mainPath, preloadPath, assetsDir });
		return { allPassed: false, checks, inventory: {} };
	}

	const assetFiles = readdirSync(assetsDir);
	const entryChunkName = assetFiles.find((f) => /^index-.*\.js$/.test(f));
	if (!entryChunkName) {
		record("renderer_entry_exists", false, { assetFiles });
		return { allPassed: false, checks, inventory: {} };
	}
	const entryChunkPath = join(assetsDir, entryChunkName);

	// 3. Forbidden PiDeck tokens in outputs
	const tokenHits = [];
	for (const [label, p] of [
		["main", mainPath],
		["preload", preloadPath],
		["renderer-entry", entryChunkPath],
	]) {
		const text = readFileSync(p, "utf8");
		for (const tok of FORBIDDEN_TOKENS) {
			if (text.toLowerCase().includes(tok.toLowerCase())) {
				tokenHits.push({ label, token: tok });
			}
		}
	}
	record("forbidden_pideck_tokens", tokenHits.length === 0, { hits: tokenHits });

	// 4. Preload strict isolation (only require("electron"))
	const preloadCode = readFileSync(preloadPath, "utf8");
	const requireMatches = new Set();
	const reqRe = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
	let m;
	while ((m = reqRe.exec(preloadCode)) !== null) {
		requireMatches.add(m[1]);
	}
	const requires = Array.from(requireMatches).sort();
	record("preload_isolation", requires.length === 1 && requires[0] === "electron", { requires });

	// 5. Renderer lazy chunking (monaco, docx-preview, xterm NOT inlined in entry chunk)
	const entryText = readFileSync(entryChunkPath, "utf8");
	const entrySize = statSync(entryChunkPath).size;
	const inlineHits = [];
	for (const [label, marker] of [
		["monaco-inline", "vs/editor/editor.api"],
		["docx-preview-inline", "renderAsync("],
		["xterm-inline", "xterm-screen"],
	]) {
		// Allow tiny dynamic-import string references for lazy chunks, reject large implementation markers
		if (label === "monaco-inline" && entryText.includes("createEditorContribution")) inlineHits.push(label);
		if (label === "docx-preview-inline" && entryText.includes("docx-wrapper") && entryText.includes("renderAsync")) {
			inlineHits.push(label);
		}
		if (label === "xterm-inline" && entryText.includes("CharSizeService") && entryText.includes("BufferService")) {
			inlineHits.push(label);
		}
		void marker;
	}
	const monacoChunk = assetFiles.find((f) => /editor\.api.*\.js$/i.test(f));
	const docxChunk = assetFiles.find((f) => /docx-preview.*\.js$/i.test(f));
	const xtermChunk = assetFiles.find((f) => /xterm.*\.js$/i.test(f));
	const langChunks = assetFiles.filter((f) => /(typescript|javascript|python|markdown|json|yaml|shell|css|html|xml)-.*\.js$/i.test(f));
	record(
		"renderer_lazy_chunking",
		entrySize < 1.5 * 1024 * 1024 && inlineHits.length === 0 && Boolean(monacoChunk && docxChunk && xtermChunk),
		{
			entryChunk: entryChunkName,
			entryBytes: entrySize,
			entryKib: Math.round((entrySize / 1024) * 100) / 100,
			inlineHits,
			monacoChunk: monacoChunk ?? null,
			docxPreviewChunk: docxChunk ?? null,
			xtermChunk: xtermChunk ?? null,
			languageChunkCount: langChunks.length,
		},
	);

	// 6. Shared terminal extension packaged in extraResources
	const extraResources = Array.isArray(pkg.build?.extraResources) ? pkg.build.extraResources : [];
	const extDeclared = extraResources.some(
		(entry) =>
			(typeof entry === "string" && entry.includes("pihelm-shared-terminal.ts")) ||
			(entry && typeof entry === "object" && String(entry.from || "").includes("pihelm-shared-terminal.ts")),
	);
	const extPath = resolve(ROOT, "resources/extensions/pihelm-shared-terminal.ts");
	const extExists = existsSync(extPath);
	record("shared_terminal_extension_packaged", extDeclared && extExists, {
		declaredInExtraResources: extDeclared,
		sourceExists: extExists,
		path: "resources/extensions/pihelm-shared-terminal.ts",
	});

	// Inventory
	const inventory = {
		main: { file: "out/main/index.js", ...fileInfo(mainPath) },
		preload: { file: "out/preload/index.js", ...fileInfo(preloadPath) },
		rendererEntry: { file: `out/renderer/assets/${entryChunkName}`, ...fileInfo(entryChunkPath) },
		lazyChunks: {
			monaco: monacoChunk ? { file: `out/renderer/assets/${monacoChunk}`, ...fileInfo(join(assetsDir, monacoChunk)) } : null,
			docxPreview: docxChunk ? { file: `out/renderer/assets/${docxChunk}`, ...fileInfo(join(assetsDir, docxChunk)) } : null,
			xterm: xtermChunk ? { file: `out/renderer/assets/${xtermChunk}`, ...fileInfo(join(assetsDir, xtermChunk)) } : null,
		},
	};

	const allPassed = checks.every((c) => c.ok);
	return { allPassed, checks, inventory };
}

const report = runAudit();
console.log(JSON.stringify(report, null, 2));
if (!report.allPassed) {
	process.exit(1);
}
