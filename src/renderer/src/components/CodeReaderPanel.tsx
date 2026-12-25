import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";

interface CodeReaderPanelProps {
	workspaceId?: string;
	relativePath: string;
	content: string;
	truncated: boolean;
	totalBytes: number;
	targetLine?: number;
	targetColumn?: number;
	openNonce?: number;
	jumpNonce?: number;
	initialQuery?: string;
	initialScrollTop?: number;
	onQueryChange?: (q: string) => void;
	onScrollChange?: (top: number) => void;
	onJumpConsumed?: (nonce: number) => void;
}

const EXT_TO_LANG: Record<string, string> = {
	ts: "typescript",
	tsx: "typescript",
	mts: "typescript",
	cts: "typescript",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	json: "json",
	py: "python",
	go: "go",
	rs: "rust",
	c: "cpp",
	h: "cpp",
	cc: "cpp",
	cpp: "cpp",
	hpp: "cpp",
	sh: "shell",
	bash: "shell",
	zsh: "shell",
	yaml: "yaml",
	yml: "yaml",
	xml: "xml",
	sql: "sql",
	css: "css",
	html: "html",
	htm: "html",
	md: "markdown",
	toml: "ini",
	ini: "ini",
	conf: "ini",
};

const MAX_MONACO_MODELS = 16;
const FAST_PREVIEW_LINES = 250;

type MonacoApi = typeof import("monaco-editor/editor/editor.api");
type MonacoTextModel = ReturnType<MonacoApi["editor"]["createModel"]>;
type MonacoEditorInstance = ReturnType<MonacoApi["editor"]["create"]>;

let monacoLoadPromise: Promise<MonacoApi> | null = null;
const loadedLanguages = new Set<string>();
const modelCache = new Map<string, { model: MonacoTextModel; lang: string }>();

function detectLanguage(relativePath: string): string {
	const name = relativePath.split("/").pop()?.toLowerCase() ?? "";
	if (name === "dockerfile") return "dockerfile";
	const dot = name.lastIndexOf(".");
	if (dot === -1) return "plaintext";
	return EXT_TO_LANG[name.slice(dot + 1)] ?? "plaintext";
}

function getMonacoApi(): Promise<MonacoApi> {
	if (!monacoLoadPromise) {
		monacoLoadPromise = import("monaco-editor/editor/editor.api");
	}
	return monacoLoadPromise;
}

async function loadMonacoLanguage(lang: string): Promise<void> {
	if (loadedLanguages.has(lang)) return;
	switch (lang) {
		case "typescript":
			await import("monaco-editor/languages/definitions/typescript/register");
			break;
		case "javascript":
			await import("monaco-editor/languages/definitions/javascript/register");
			break;
		case "python":
			await import("monaco-editor/languages/definitions/python/register");
			break;
		case "go":
			await import("monaco-editor/languages/definitions/go/register");
			break;
		case "rust":
			await import("monaco-editor/languages/definitions/rust/register");
			break;
		case "cpp":
			await import("monaco-editor/languages/definitions/cpp/register");
			break;
		case "shell":
			await import("monaco-editor/languages/definitions/shell/register");
			break;
		case "yaml":
			await import("monaco-editor/languages/definitions/yaml/register");
			break;
		case "xml":
			await import("monaco-editor/languages/definitions/xml/register");
			break;
		case "sql":
			await import("monaco-editor/languages/definitions/sql/register");
			break;
		case "css":
			await import("monaco-editor/languages/definitions/css/register");
			break;
		case "html":
			await import("monaco-editor/languages/definitions/html/register");
			break;
		case "dockerfile":
			await import("monaco-editor/languages/definitions/dockerfile/register");
			break;
		case "ini":
			await import("monaco-editor/languages/definitions/ini/register");
			break;
		default:
			break;
	}
	loadedLanguages.add(lang);
}

function getOrCreateModel(
	monaco: MonacoApi,
	modelKey: string,
	content: string,
	lang: string,
	attachedModel: MonacoTextModel | null,
): MonacoTextModel {
	const existing = modelCache.get(modelKey);
	if (existing) {
		modelCache.delete(modelKey);
		modelCache.set(modelKey, existing);
		if (existing.model.getValue() !== content) {
			existing.model.setValue(content);
		}
		return existing.model;
	}

	const model = monaco.editor.createModel(content, lang);
	modelCache.set(modelKey, { model, lang });

	while (modelCache.size > MAX_MONACO_MODELS) {
		const candidateKey = modelCache.keys().next().value as string | undefined;
		if (!candidateKey || candidateKey === modelKey) break;
		const victim = modelCache.get(candidateKey);
		if (!victim) break;
		if (attachedModel && victim.model === attachedModel) {
			// Move attached model to MRU end and skip disposing it.
			modelCache.delete(candidateKey);
			modelCache.set(candidateKey, victim);
			continue;
		}
		modelCache.delete(candidateKey);
		try {
			victim.model.dispose();
		} catch {
			// Already disposed
		}
	}
	return model;
}

function ensureMonacoEnvironment(): void {
	const g = globalThis as { MonacoEnvironment?: { getWorker: () => Worker } };
	if (!g.MonacoEnvironment) {
		// Prevent worker 404 errors inside sandboxed Electron `file://` origin.
		g.MonacoEnvironment = {
			getWorker: () =>
				({
					postMessage() {},
					terminate() {},
					addEventListener() {},
					removeEventListener() {},
					dispatchEvent: () => false,
				}) as unknown as Worker,
		};
	}
}

export function CodeReaderPanel({
	workspaceId = "default",
	relativePath,
	content,
	truncated,
	totalBytes,
	targetLine,
	targetColumn = 1,
	openNonce = 0,
	jumpNonce,
	initialQuery = "",
	initialScrollTop = 0,
	onQueryChange,
	onScrollChange,
	onJumpConsumed,
}: CodeReaderPanelProps) {
	const hostRef = useRef<HTMLDivElement | null>(null);
	const editorRef = useRef<MonacoEditorInstance | null>(null);
	const monacoRef = useRef<MonacoApi | null>(null);
	const searchInputRef = useRef<HTMLInputElement | null>(null);
	const onScrollChangeRef = useRef(onScrollChange);
	onScrollChangeRef.current = onScrollChange;
	const onJumpConsumedRef = useRef(onJumpConsumed);
	onJumpConsumedRef.current = onJumpConsumed;
	const userEditedQueryRef = useRef(false);
	const consumedJumpNonceRef = useRef<number | undefined>(undefined);
	const initialMountReadyRef = useRef(false);
	const prevModelKeyRef = useRef<string | undefined>(undefined);
	const prevJumpNonceRef = useRef<number | undefined>(undefined);

	const [ready, setReady] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [showSearch, setShowSearch] = useState(Boolean(initialQuery));
	const [query, setQuery] = useState(initialQuery);
	const [matchRanges, setMatchRanges] = useState<unknown[]>([]);
	const [activeMatchIdx, setActiveMatchIdx] = useState(0);

	const lang = detectLanguage(relativePath);
	const modelKey = `${workspaceId}::${relativePath}`;

	// Sync query bar only when switching files or receiving a new truthy jumpNonce (keep highlight after nonce consumption).
	useEffect(() => {
		const modelChanged = prevModelKeyRef.current !== modelKey;
		const newJump = Boolean(jumpNonce && prevJumpNonceRef.current !== jumpNonce);
		prevModelKeyRef.current = modelKey;
		if (jumpNonce) prevJumpNonceRef.current = jumpNonce;
		if (modelChanged || newJump) {
			userEditedQueryRef.current = false;
			setQuery(initialQuery);
			setShowSearch(Boolean(initialQuery));
		}
	}, [modelKey, openNonce, jumpNonce, initialQuery]);

	// Frame-1 lightweight visible preview lines centered on targetLine while Monaco initializes.
	const fastPreview = useMemo(() => {
		const lines = content.split(/\r?\n/);
		const center = targetLine && targetLine >= 1 ? targetLine - 1 : 0;
		const start = Math.max(0, center - 40);
		const end = Math.min(lines.length, start + FAST_PREVIEW_LINES);
		return { startLine: start + 1, lines: lines.slice(start, end) };
	}, [content, targetLine]);

	// Initialize shared Monaco editor ONCE and reuse across file switches with bounded LRU models.
	useEffect(() => {
		if (!hostRef.current) return;
		let cancelled = false;
		ensureMonacoEnvironment();

		const init = async () => {
			try {
				const monaco = await getMonacoApi();
				await loadMonacoLanguage(lang);
				if (cancelled || !hostRef.current) return;

				monacoRef.current = monaco;
				const model = getOrCreateModel(monaco, modelKey, content, lang, null);
				const editor = monaco.editor.create(hostRef.current, {
					model,
					readOnly: true,
					domReadOnly: true,
					theme: "vs-dark",
					fontSize: 12,
					fontFamily: "Consolas, 'Cascadia Mono', monospace",
					minimap: { enabled: false },
					automaticLayout: true,
					scrollBeyondLastLine: false,
					renderWhitespace: "selection",
					lineNumbers: "on",
					wordWrap: "off",
					folding: true,
				});

				const scrollSub = editor.onDidScrollChange(() => {
					if (!initialMountReadyRef.current) return;
					onScrollChangeRef.current?.(editor.getScrollTop());
				});

				if (jumpNonce && targetLine && targetLine >= 1) {
					editor.setPosition({ lineNumber: targetLine, column: Math.max(1, targetColumn) });
					editor.revealLineInCenter(targetLine);
				} else if (initialScrollTop > 0) {
					editor.setScrollTop(initialScrollTop);
				}

				editorRef.current = editor;
				// Wait one frame so `.view-line` nodes are painted before dismissing fast preview.
				requestAnimationFrame(() => {
					if (!cancelled) {
						initialMountReadyRef.current = true;
						setReady(true);
					}
				});

				return () => {
					scrollSub.dispose();
					// Detach model cleanly so cached model remains usable across reopen.
					editor.setModel(null);
					editor.dispose();
				};
			} catch (err) {
				if (!cancelled) {
					setLoadError(err instanceof Error ? err.message : String(err));
				}
				return undefined;
			}
		};

		let cleanup: (() => void) | undefined;
		void init().then((fn) => {
			if (cancelled && fn) fn();
			else cleanup = fn;
		});

		return () => {
			cancelled = true;
			cleanup?.();
			editorRef.current = null;
			monacoRef.current = null;
		};
	}, []);

	// Swap or update cached model on file switch / live refresh without tearing down Monaco.
	useEffect(() => {
		const editor = editorRef.current;
		const monaco = monacoRef.current;
		if (!editor || !monaco || !ready) return;
		let cancelled = false;
		void loadMonacoLanguage(lang).then(() => {
			if (cancelled || !editorRef.current) return;
			const attached = editor.getModel();
			const nextModel = getOrCreateModel(monaco, modelKey, content, lang, attached);
			if (attached !== nextModel) {
				editor.setModel(nextModel);
			}
			if (jumpNonce && consumedJumpNonceRef.current !== jumpNonce && targetLine && targetLine >= 1) {
				editor.setPosition({ lineNumber: targetLine, column: Math.max(1, targetColumn) });
				editor.revealLineInCenter(targetLine);
				if (!query.trim()) {
					consumedJumpNonceRef.current = jumpNonce;
					onJumpConsumedRef.current?.(jumpNonce);
				}
			} else if (!jumpNonce && initialScrollTop > 0 && attached !== nextModel) {
				editor.setScrollTop(initialScrollTop);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [ready, modelKey, content, lang, targetLine, targetColumn, openNonce, jumpNonce]);

	// Update in-document search matches; jump ONLY on unconsumed jumpNonce or manual find edit (P1-25 & P1-31).
	useEffect(() => {
		const editor = editorRef.current;
		const model = editor?.getModel();
		if (!ready || !editor || !model || !query.trim()) {
			setMatchRanges([]);
			setActiveMatchIdx(0);
			if (ready && editor && jumpNonce && consumedJumpNonceRef.current !== jumpNonce && targetLine && targetLine >= 1) {
				editor.setPosition({ lineNumber: targetLine, column: Math.max(1, targetColumn) });
				editor.revealLineInCenter(targetLine);
				consumedJumpNonceRef.current = jumpNonce;
				onJumpConsumedRef.current?.(jumpNonce);
			}
			return;
		}
		const found = model.findMatches(query, true, false, false, null, false, 500);
		setMatchRanges(found.map((m) => m.range));

		if (!userEditedQueryRef.current && jumpNonce && consumedJumpNonceRef.current !== jumpNonce && targetLine && targetLine >= 1) {
			let bestIdx = -1;
			let bestColDist = Number.POSITIVE_INFINITY;
			for (let i = 0; i < found.length; i += 1) {
				const r = found[i].range as { startLineNumber?: number; startColumn?: number };
				if (r.startLineNumber === targetLine) {
					const dist = Math.abs((r.startColumn ?? 1) - Math.max(1, targetColumn));
					if (dist < bestColDist) {
						bestColDist = dist;
						bestIdx = i;
					}
				}
			}
			if (bestIdx >= 0) {
				setActiveMatchIdx(bestIdx);
				editor.setSelection(found[bestIdx].range as Parameters<MonacoEditorInstance["setSelection"]>[0]);
				editor.revealRangeInCenter(found[bestIdx].range as Parameters<MonacoEditorInstance["revealRangeInCenter"]>[0]);
			} else {
				setActiveMatchIdx(0);
				editor.setPosition({ lineNumber: targetLine, column: Math.max(1, targetColumn) });
				editor.revealLineInCenter(targetLine);
			}
			consumedJumpNonceRef.current = jumpNonce;
			onJumpConsumedRef.current?.(jumpNonce);
			return;
		}

		// When the user explicitly edits the in-document find input, jump to match #0.
		if (userEditedQueryRef.current) {
			setActiveMatchIdx(0);
			if (found.length > 0) {
				editor.setSelection(found[0].range as Parameters<MonacoEditorInstance["setSelection"]>[0]);
				editor.revealRangeInCenter(found[0].range as Parameters<MonacoEditorInstance["revealRangeInCenter"]>[0]);
			}
		}
	}, [ready, modelKey, content, query, targetLine, targetColumn, jumpNonce]);

	// Bind Ctrl+F to our find toolbar.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !e.shiftKey) {
				e.preventDefault();
				setShowSearch(true);
				requestAnimationFrame(() => searchInputRef.current?.focus());
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	const stepMatch = (delta: number) => {
		if (matchRanges.length === 0 || !editorRef.current) return;
		const next = (activeMatchIdx + delta + matchRanges.length) % matchRanges.length;
		setActiveMatchIdx(next);
		editorRef.current.setSelection(matchRanges[next] as Parameters<MonacoEditorInstance["setSelection"]>[0]);
		editorRef.current.revealRangeInCenter(matchRanges[next] as Parameters<MonacoEditorInstance["revealRangeInCenter"]>[0]);
	};

	return (
		<div
			className="flex min-h-0 flex-1 flex-col overflow-hidden"
			data-testid="code-reader-panel"
			data-active-line={targetLine ?? ""}
		>
			<div className="flex items-center justify-between gap-2 border-b border-[#283042] bg-[#151922] px-3 py-1.5 text-[11px]">
				<div className="flex items-center gap-2 text-[#8b95a7]">
					<span className="rounded bg-[#1c2230] px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
						{lang}
					</span>
					<span>{ready ? "Read-only Monaco" : "Fast preview · loading Monaco..."}</span>
					{targetLine ? <span className="font-mono text-[10px] text-[#c3cad6]">L{targetLine}</span> : null}
				</div>
				<div className="flex items-center gap-1.5">
					{showSearch && (
						<div className="flex items-center gap-1">
							<input
								ref={searchInputRef}
								data-testid="code-search-input"
								value={query}
								onChange={(e) => {
									const val = e.target.value;
									userEditedQueryRef.current = true;
									setQuery(val);
									onQueryChange?.(val);
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") stepMatch(e.shiftKey ? -1 : 1);
									if (e.key === "Escape") setShowSearch(false);
								}}
								placeholder="Find in file..."
								className="w-44 rounded border border-[#283042] bg-[#0b0d12] px-2 py-0.5 text-[#e6e9ef] outline-none focus:border-sky-500"
							/>
							<span className="font-mono text-[10px] text-[#8b95a7]">
								{matchRanges.length > 0 ? `${activeMatchIdx + 1}/${matchRanges.length}` : "0"}
							</span>
							<button type="button" onClick={() => stepMatch(-1)} className="rounded p-0.5 hover:bg-[#1c2230]">
								<ChevronUp size={12} />
							</button>
							<button type="button" onClick={() => stepMatch(1)} className="rounded p-0.5 hover:bg-[#1c2230]">
								<ChevronDown size={12} />
							</button>
							<button type="button" onClick={() => setShowSearch(false)} className="rounded p-0.5 hover:bg-[#1c2230]">
								<X size={12} />
							</button>
						</div>
					)}
					<button
						type="button"
						onClick={() => {
							setShowSearch((v) => !v);
							requestAnimationFrame(() => searchInputRef.current?.focus());
						}}
						className="flex items-center gap-1 rounded border border-[#283042] px-2 py-0.5 text-[#c3cad6] hover:bg-[#1c2230]"
					>
						<Search size={12} />
						Find
					</button>
				</div>
			</div>

			{truncated && (
				<div className="border-b border-amber-500/40 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-200">
					File exceeds 2 MiB inline limit ({totalBytes.toLocaleString()} bytes total). Showing first 256 KiB preview.
				</div>
			)}

			{loadError ? (
				<pre className="flex-1 overflow-auto bg-[#0b0d12] p-4 font-mono text-xs text-[#d7dde8]">
					{content}
				</pre>
			) : (
				<div className="relative min-h-0 flex-1 bg-[#1e1e1e]">
					<div ref={hostRef} className="h-full w-full" data-testid="monaco-host" />
					{!ready && (
						<div
							data-testid="code-fast-preview"
							className="absolute inset-0 overflow-auto bg-[#1e1e1e] py-2 font-mono text-[12px] leading-[18px] text-[#d4d4d4]"
						>
							{fastPreview.lines.map((line, i) => {
								const ln = fastPreview.startLine + i;
								return (
									<div key={ln} className="flex px-3">
										<span className="mr-4 w-10 shrink-0 select-none text-right text-[#6e7681]">
											{ln}
										</span>
										<span className="whitespace-pre">{line || " "}</span>
									</div>
								);
							})}
						</div>
					)}
					<pre className="sr-only" data-testid="code-reader-text">
						{content.slice(0, 32_000)}
					</pre>
				</div>
			)}
		</div>
	);
}
