# PiHelm Migration Manifest

> Baseline: PiDeck (`https://github.com/XRXKA/PiDeck`) commit `da612db88bde10a19e1c1bd386109ff1d65f1237` (`6,569` tracked files at commit).
> Local PiDeck working tree inspected read-only on `2026-12-25`.
> Earlier PiDeck commit `5cefb504f` is **not** a migration source.

## 1. Classification Summary

| Category | Meaning |
| --- | --- |
| **Reuse As-Is** | Copied with minimal/no behavior change (MIT attribution retained) |
| **Adapt** | Ported and narrowed for PiHelm's Pi-only, identity-isolated architecture |
| **Rewrite** | Implemented fresh in PiHelm using PiDeck as behavioral reference |
| **Exclude** | Intentionally omitted from PiHelm (code, IPC, startup, deps, assets, packaging) |

## 2. Module Inventory

### Main Process (`src/main/**`)

| PiDeck Path / Area | Disposition | Target Milestone | Notes |
| --- | --- | --- | --- |
| `src/main/ndjsonLineGuards.ts` | Adapt | M1 | Preserves 32 MiB frame hard cap & 256 KiB deferred parse threshold; comments aligned to PiHelm (no ACP consumer) |
| `src/main/ndjsonLinePump.ts` | Reuse As-Is | M1 | Buffer-segmented NDJSON line pump with CRLF tolerance and overflow discard-until-LF re-alignment |
| `src/main/pi/PiRpcClient.ts` | Adapt | M1 | Preserves strict JSONL RPC, pending timeout, `sendRaw`, stdin error guard, and terminal close semantics |
| `src/main/pi/piLocator/piWindowsShim.ts` | Reuse As-Is | M1 | Safe Windows `.cmd` shim unwrapping to `node <entry>` |
| `src/main/pi/PiLocator.ts`, `piLaunchEnv.ts`, `piCustomPath.ts`, `piSearchDirs.ts`, `piVersionCheck.ts` | Adapt | M1 | Pi-only locator (no WSL/DSH/ACP branches initially); adds safe `.cjs`/`.js` mock script launch for tests |
| `src/main/singleInstance.ts`, `instanceLockFile.ts` | Adapt | M1 | Version-scoped lock under `<userData>/instance-locks/<version>.lock`; `pihelm://` scheme, zero PiDeck lock collision |
| `src/main/portableUserData.ts`, `devIsolation.ts`, `buildIdentity.ts` | Rewrite | M1 | Replaced by `src/main/appIdentity.ts` (`PiHelm`, `PiHelm-dev`, `PIHELM_USER_DATA_DIR`, `com.xrxka.pihelm`) |
| `src/main/index.ts` (4,900 lines) | Rewrite | M1 | Replaced by minimal `src/main/index.ts` + `src/main/ipc/registerIpc.ts` |
| `src/main/pi/PiProcess.ts`, `AgentManager.ts`, `extensionUiGate.ts` | Rewrite / Adapt | M1 | Replaced by focused `src/main/pi/PiRuntimeManager.ts` with `sessionId + agentId + runtimeGeneration` fencing |
| `src/main/projects/ProjectStore.ts` | Adapt | M1 (local) / M2 (worktree/clone) | Replaced in M1 by `src/main/workspaces/WorkspaceStore.ts` with explicit `validateWorkspace()` and no UI-focus fallback |
| `src/main/pi/SessionHistoryReader.ts` | Adapt | M1 | Read-only JSONL loader for Pi native session files (`src/main/sessions/SessionHistoryReader.ts`) |
| `src/main/git/WorktreeService.ts`, `GitService.ts`, `GitRefsWatcher.ts`, `localGitCommit.ts` | Adapt | M2 | Read-only Git review, baseline vs HEAD vs working tree diff, standalone-clone policy for `ason-cli`/`ext-docs` |
| `src/main/terminal/TerminalSessionManager.ts`, `terminalDataBatching.ts`, `terminalReplayBuffer.ts`, `nodePtyRuntime.ts` | Adapt | M3 | Paired with `SharedTerminalSession` (M0 protocol prototype) + OpenSSH + lazy `node-pty` |
| `src/main/terminal/SshTerminalSessionLauncher.ts` | Exclude | — | Depends on remote Node/runner; unsuitable for SONiC / generic SSH devices |
| `src/main/dsh/**` | Exclude | — | DSH backend permanently forbidden |
| `src/main/acp/**`, `src/main/codex/**` | Exclude | — | Pi is the sole runtime backend |
| `src/main/cua/**`, `src/main/browser/**`, `src/main/pet/**`, `src/main/voice/**`, `src/main/floating/**`, `src/main/selection/**`, `src/main/imagegen/**`, `src/main/videogen/**`, `src/main/media/**`, `src/main/announcements/**`, `src/main/cloudSync/**`, `src/main/feishu/**`, `src/main/wechat/**`, `src/main/web/**`, `src/main/remote/**`, `src/main/automation/**`, `src/main/plugins/**`, `src/main/update/**`, `src/main/wallpaperEngine/**`, `src/main/tray/**`, `src/main/telemetry/**` | Exclude | — | Out of scope per architecture Section 2 |
| `src/main/botGroups/**` | Exclude (boundary reserved) | M6 | Not mounted in v1; future dispatch reuses task/workspace/terminal boundaries |

### Preload & Shared (`src/preload/**`, `src/shared/**`)

| PiDeck Path / Area | Disposition | Target Milestone | Notes |
| --- | --- | --- | --- |
| `src/shared/ansiText.ts` | Reuse As-Is | M0/M1 | CSI + OSC + charset escape stripping |
| `src/shared/ipc.ts` | Rewrite | M1 | Minimal typed IPC contract with Zod validation (`app:*`, `settings:*`, `pi:*`, `workspaces:*`, `sessions:*`, `runtime:*`) |
| `src/preload/index.ts` | Rewrite | M1 | Strict `contextBridge` API (`window.pihelm`), `contextIsolation: true`, `sandbox: true` |
| `src/shared/types/*` (DSH, ACP, Feishu, Mobile, ImageGen, VideoGen, Voice, CloudSync, etc.) | Exclude | — | Omitted completely |

### Renderer (`src/renderer/**`)

| PiDeck Path / Area | Disposition | Target Milestone | Notes |
| --- | --- | --- | --- |
| `src/renderer/src/App.tsx` | Rewrite | M1 | Lightweight workbench shell: Sidebar + SessionPane + WorkspaceInspector + TerminalDockStub |
| `src/renderer/src/components/session/SessionRuntimeInjector.tsx`, `SoloSessionPane.tsx`, `MarkdownStream.tsx` | Adapt | M5 | Preserve `openFileRef` + stable `paneFileContext` fix from `da612db88` during M5 perf migration |
| `src/renderer/src/components/app/ProjectGitDrawer.tsx` | Adapt | M2 | Per-workspace read-only diff review |
| `src/renderer/src/components/terminal/TerminalDock*` | Adapt | M3 | xterm.js shared SSH dock |
| `DocxReadonlyPreview.tsx`, Monaco/Markra readers | Adapt | M4 | On-demand code, Markdown, DOCX fast reader + preview |
| `pet.html`, `web.html`, `floater.html`, `selection-tool.html` | Exclude | — | Single renderer entry `index.html` only |

### Resources, Native & Tests (`resources/**`, `native/**`, `e2e/**`)

| PiDeck Path / Area | Disposition | Target Milestone | Notes |
| --- | --- | --- | --- |
| `resources/extensions/pi-deck-ask-question.ts` | Reference / Adapt | M0/M1 | Envelope-over-`ctx.ui.input` pattern used for `pihelm-shared-terminal.ts` |
| `resources/extensions/pihelm-shared-terminal.ts` | New | M0 | Self-contained shared terminal tool extension prototype |
| `resources/dsh-runner-node`, `resources/feishu-sdk`, `resources/remote-sftp`, `resources/xueprompts.db*`, `resources/xue-index`, `build/pets` | Exclude | — | Excluded from repo and packaging |
| `native/file-index` | Evaluate / Adapt | M4 | Compare Go scanner vs cancellable ripgrep streaming search |
| `e2e/mock-pi.cjs` | Rewrite | M1 | Minimal mock Pi JSONL RPC script (no DSH/ACP baggage); adds `PWD`, `ASK`, `SLOW`, `TERMINAL_PROTO` |
| `e2e/session-tab-switch.spec.ts`, `e2e/session-history-fixture.ts` | Adapt | M5 | Port tab-switch P95 benchmark harness with updated selectors |

### `package.json` Dependency Pruning

- **Retained for M1**: `@electron-toolkit/utils`, `zod`, `electron` (`43.8.7`), `electron-vite` (`4.0.1`), `vite` (`7.3.5`), `@vitejs/plugin-react` (`5.2.0`), `react` (`19.2.6`), `react-dom` (`19.2.6`), `jotai` (`2.20.2`), `lucide-react` (`1.17.0`), `tailwindcss` (`4.3.3`), `@tailwindcss/vite` (`4.3.3`), `typescript` (`5.9.3`), `@types/node`, `@types/react`, `@types/react-dom`, `@playwright/test` (`1.62.0`).
- **Deferred to M2–M4**: `node-pty`, `@xterm/*`, `monaco-editor`, `codemirror`, `docx-preview`, `fflate`, `shiki`, `@pierre/diffs`, `@tanstack/react-virtual`.
- **Permanently Excluded**: `@deepseek-ai/*`, `@agentclientprotocol/sdk`, `@larksuiteoapi/node-sdk`, `@aws-sdk/client-s3`, `@docx-editor.dev/*`, `webdav`, `electron-updater` (no PiDeck feed), `@astron-team/skillhub`, `koffi`, `sharp`.

## 3. Excluded Untracked / Dirty Local Differences in PiDeck Working Tree

Observed via read-only `git status --short` in the PiDeck baseline working tree at `da612db88bde10a19e1c1bd386109ff1d65f1237`. **None** of these modified or untracked files are copied into PiHelm:

- Modified (excluded from baseline copy):
  - `docs/README.md`
  - `docs/host-boundaries.md`
  - `src/main/acp/AcpUpdatePipeline.ts`
  - `src/renderer/src/components/app/FileDiffViewer.tsx`
  - `src/renderer/src/components/app/preview/HtmlPreview.tsx`
  - `src/renderer/src/components/session/ComposerPanels.tsx`
  - `src/renderer/src/components/session/trajectory/SessionTrajectoryView.tsx`
  - `src/renderer/src/i18n/rendererCopy.en-US.ts`
  - `src/renderer/src/i18n/rendererCopy.zh-CN.ts`
  - `src/renderer/src/i18n/rendererCopy.zh-TW.ts`
  - `src/renderer/src/utils/botGroupOrchestrator.ts`
  - `src/renderer/src/utils/botGroups.ts`
  - `src/renderer/src/utils/queuedPromptQueue.ts`
  - `src/shared/htmlPreview.ts`
  - `tests/botGroupOrchestration.test.mjs`
  - `tests/botGroups.test.mjs`
  - `tests/htmlPreviewUrl.test.mjs`
- Untracked (excluded from baseline copy):
  - `docs/module-pods-evolution/`
  - `scripts/modulePodExperiment.mjs`
  - `src/renderer/src/components/app/DiffReviewDraftBar.tsx`
  - `src/renderer/src/components/session/trajectory/TrajectoryCacheChart.tsx`
  - `src/renderer/src/utils/diffReviewComments.ts`
  - `src/renderer/src/utils/modulePodDelivery.ts`
  - `src/renderer/src/utils/modulePodRunner.ts`
  - `src/shared/adaptiveProgress.ts`
  - `tests/adaptiveProgress.test.mjs`
  - `tests/diffReviewComments.test.mjs`
  - `tests/modulePodDelivery.test.mjs`
  - `tests/modulePodRunner.test.mjs`

Also excluded by rule: `.git/`, `node_modules/`, `out/`, `release/`, `.cache/`, `.tmp/`, `test-results/`, logs, secrets, and user data.
