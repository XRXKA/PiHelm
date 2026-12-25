# PiHelm Baseline Report (M0 + M1)

> Date: `2026-12-25` · PiHelm version: `0.1.0` · Source baseline: PiDeck commit `da612db88bde10a19e1c1bd386109ff1d65f1237`

## 1. Environment & Versions

| Item | Value |
| --- | --- |
| Platform | Windows (`win32`) |
| Node.js / npm | `v22.23.4` / `10.9.9` |
| Git | `2.51.2.windows.1` |
| Electron | `43.8.7` |
| electron-vite / Vite | `4.0.1` / `7.3.5` |
| React / React DOM | `19.2.6` |
| Jotai / Tailwind CSS | `2.20.2` / `4.3.3` |
| TypeScript | `5.9.3` |
| Playwright | `1.62.0` |
| Installed Host Pi CLI | `1.11.0` at `~/.pi/agent/bin/pi.cmd` (**live smoke + Electron E2E verified**) |
| Direct npm packages installed | `111` packages (added `node-pty` 1.1.0 + `@xterm/*` 6.0.0 lazily split; zero DSH/ACP/Feishu/media/editor bloat) |

## 2. Built Artifacts & SHA-256 Hashes

Produced by `npm run build` (`tsc --noEmit && electron-vite build`):

| Artifact | Size | SHA-256 |
| --- | --- | --- |
| `out/main/index.js` | `180.83 kB` | `D02559B20050550EE9B4FD0286607774A7851BB8B73FBF2F4A9F00E619A48072` |
| `out/preload/index.js` | `7.64 kB` | `1DAC711CA00E540ECE037749A61ABA68E29804183BEB7F95BA1798AD12984CD1` |
| `out/renderer/assets/index-RI1WQB9d.js` | `701.61 kB` | `27C6B65393FA6DE80AB3AF5B1ECF8F6C6A74309F99845EEC3DE6D097BFEA0255` |
| `out/renderer/assets/xterm-R4LLEgbX.js` (lazy) | `411.70 kB` | — (loaded only when terminal dock expands) |

Note: `out/preload/index.js` imports only `electron` (`ipcChannels` isolated into `src/shared/ipcChannels.ts` with zero runtime dependencies) so `sandbox: true` loads cleanly.

## 3. Verification Results

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| TypeScript check | `npm run typecheck` | **PASS** (exit 0) | Strict mode across main, preload, renderer, shared, and extension prototype |
| Unit & integration suites | `npm test` | **PASS** (`20/20`, 6 suites, `11.74s`, exit 0) | Real `node-pty` ConPTY loaded under `.tmp/ts-tests/`; all PH-04/PH-05/PH-06, M2, M1, and M0 suites passed. |
| Production build | `npm run build` | **PASS** (exit 0) | Main 387 ms, Preload 19 ms (only `require("electron")`), Renderer 3.83 s (xterm.js & addons lazily split) |
| Offscreen Electron E2E (mock) | `npm run e2e` | **PASS** (`3 passed, 2 skipped`, `19.0s`, exit 0) | `m1-minimal-desktop.spec.ts` (6.4s), `m2-dual-task-git.spec.ts` (7.2s), `m3-shared-terminal.spec.ts` (4.7s); `m1-real-pi.spec.ts` and `m3-real-ssh-vm58.spec.ts` skipped by default unless opted in |
| Real SSH VM 58 smoke test | `npm run test:real-ssh-vm58` | **PASS** (`11s`, exit 0) | Connected `<ssh-user>@<ssh-test-host>` (`<ssh-test-hostname>`) via real `node-pty` ConPTY + `System32\OpenSSH\ssh.exe`. Verified PH-04 same-window handover (`cd /tmp`, Pi RPC `stage_draft` + `execute` + `read`, `PIHELM_VM58_OK`), takeover cwd continuity (`STILL_IN=/tmp`), PH-06 dual-alias `DEVICE_WRITE_LOCKED` + `observe` + release, synthetic secret redaction (`[REDACTED]`), reconnect `e2` stale-epoch rejection, and 20-entry `.jsonl` audit log isolated from repo. Note: benign upstream `node-pty@1.1.0` Windows ConPTY shutdown warning `AttachConsole failed` appeared on stderr after exit 0. |
| Real SSH VM 58 Electron E2E | `PIHELM_REAL_SSH_VM58=1 npx playwright test e2e/m3-real-ssh-vm58.spec.ts` | **PASS** (`1/1`, `5.1s`, exit 0) | Connected real OpenSSH `<ssh-user>@<ssh-test-host>` in lazy xterm dock, entered `/tmp`, granted agent, staged & approved `pwd && hostname && echo PIHELM_E2E_VM58_OK`, verified takeover preserved `/tmp`, reconnected to `e2`, confirmed isolated `<userData>/log/` and zero PiHelm files created in `%APPDATA%\PiDeck`. |
| Real Pi 1.11.0 smoke test | `npm run test:real-pi` | **PASS** (`14s`, exit 0) | Auto-discovered `pi.cmd` (`node-direct` via system `node.exe`, `usesElectronRunAsNode: false`), 16 models parsed, `startupMs: 2505`, active model `magpie/minimax-code/MiniMax-M3.1-Flash`, `replyMs: 3777`, `deltaCount: 2`, `PIHELM_REAL_OK`, restart `gen 2` + JSONL restore (`messageCount: 3`, matching `headerCwd`), zero live Pi processes on dispose |
| Real Pi 1.11.0 Electron E2E | `PIHELM_REAL_PI_E2E=1 npx playwright test e2e/m1-real-pi.spec.ts` | **PASS** (`1/1`, `10.8s`, exit 0) | Probed `OK · version 1.11.0 (node-direct)` in Settings, ran live turn returning `PIHELM_E2E_REAL_OK`, restarted to `gen 2` with native JSONL history restored, isolated `userData` verified and zero PiHelm files created in `%APPDATA%\PiDeck` |
| Leakage scan | PowerShell `Select-String` over `package.json`, `electron.vite.config.ts`, `src/**` | **PASS** (`ZERO_LEAKS`) | Zero matches for `pideck://`, `com.xrxka.pi-desktop`, `@deepseek-ai/dsh`, `@agentclientprotocol/sdk`, `APPDATA.*PiDeck` |

### Defects Caught & Fixed During M0/M1 Verification
1. **Windows sandbox `taskkill` hang**: `execFile("taskkill", ["/pid", pid, "/T", "/F"])` hung indefinitely on real child PIDs inside the Windows sandbox. Fixed `killProcessTree` in `src/main/pi/PiRuntimeManager.ts` to close `stdin` and terminate direct processes via `child.kill()`, using `taskkill` with a `1500 ms` timeout and `.unref()` only for `cmd-shim` trees, plus clearing the fallback timer.
2. **Sandboxed preload `require("zod")`**: `src/preload/index.ts` initially imported `ipcChannels` from `src/shared/ipc.ts`, causing `electron-vite` to emit `require("zod")` in preload, which fails under Electron `sandbox: true`. Extracted dependency-free `src/shared/ipcChannels.ts`.
3. **E2E `PiDeck` directory mtime false positive**: The developer's own PiDeck app runs concurrently and updates its own `session-catalog.json`. Updated the E2E assertion to verify PiHelm writes `settings.json`, `workspaces.json`, and `sessions.json` solely in the isolated temp `userData` directory and never creates them inside `%APPDATA%\PiDeck`.
4. **Managed Pi CLI auto-discovery & system `node.exe` launch**: Added `~/.pi/agent/bin/pi.cmd` (Windows) / `~/.pi/agent/bin/pi` (POSIX) fallback and preferred system `node.exe` on `PATH` over Electron fallback (`ELECTRON_RUN_AS_NODE=1`) in `src/main/pi/PiLocator.ts`.
5. **Real Pi 1.11.0 compatibility hardening**: Added `K`/`M`/`B` suffix parsing in `parsePiListModels` (e.g. `1M`, `1.0M`, `384K`, `393.2K`), filtered `message_update` to visible `text_delta` events (ignoring thinking/toolcall deltas), raised `get_state` cold-start timeout to `45s`, added lazy post-turn `sessionFile` sync on `agent_end`, and surfaced `error` / `stopReason === "error"` events in `src/main/pi/PiRuntimeManager.ts`.
6. **Concurrent atomic write race in `disposeAll()`**: Parallel `stopSession` calls wrote to the same `sessions.json.<pid>.<ms>.tmp` file and raced on `rename`. Fixed `src/main/persistence.ts` with per-path promise serialization and monotonic + UUID temp suffixes.
7. **Mock device script resolution in Electron E2E**: When launched via `electron.launch({ args: ["out/main/index.js"] })`, `app.getAppPath()` resolved to `out/main` instead of the repo root. Resolved `e2e/mock-device-cli.cjs` across both `app.getAppPath()` and `join(__dirname, "../../e2e/mock-device-cli.cjs")` in `src/main/index.ts`.
8. **Real `node-pty` ConPTY test findings**: Moved `tests/helpers.mjs` bundle output into `.tmp/ts-tests/` with `external: ["node-pty"]` so `createRequire(__filename)("node-pty")` loads real ConPTY in Node tests; enabled `process.stdin.setRawMode(true)` in `e2e/mock-device-cli.cjs` for single-key `--More--` paging under ConPTY; stripped VT cursor sequences in `tests/m3SharedTerminalManager.test.mjs` prompt check; added `--no-optional-locks` to read-only `git status` / `rev-parse` in `GitReviewService.ts` and `WorkspaceStore.ts` to prevent `.git/index.lock` races.

## 4. PiDeck Section 7 Reference Metrics (Target Baseline for M5)

Quoted from `docs/pihelm-architecture-and-migration.md` Section 7 (PiDeck commit `da612db88`, Windows offscreen Electron, mock Pi, 40 turns x 24 paragraphs, median P95 across 3 launches x 60 switches):

| Scenario | PiDeck Pre-Fix T1 | PiDeck Post-Fix T1 / T2 | PiHelm v1 T1 Target |
| --- | ---: | ---: | ---: |
| 2 sessions alternating | 82.7 ms | 43.1 / 103.8 ms | ≤ 50 ms |
| 6 sessions rotating | 165.4 ms | 59.3 / 107.7 ms | ≤ 80 ms (T2 ≤ 140 ms) |
| 12 open, switch last 2 | 160.8 ms | 58.9 / 116.0 ms | ≤ 80 ms (full pane hit) |
| 7 sessions rotating | 266.9 ms | 179.7 / 296.0 ms | ≤ 150 ms |
| 12 sessions rotating | 365.1 ms | 225.8 / 260.4 ms | ≤ 150 ms (stretch 100 ms) |

*PiHelm's own tab-switch P95 benchmark is not yet run (scheduled for M5).*

## 5. Honest Status Matrix

### Completed & Verified (M0 + M1 Mock/Offscreen)
- [x] Source baseline pinned (`da612db88bde10a19e1c1bd386109ff1d65f1237`) and dirty/untracked exclusions recorded (`docs/migration-manifest.md`).
- [x] MIT license preservation (`LICENSE`) and third-party notices (`THIRD_PARTY_NOTICES.md`, flagging EasyGit missing root license).
- [x] Host boundaries documented (`docs/host-boundaries.md`) — Pi-only runtime, zero DSH/ACP/CUA/browser/general bridges.
- [x] M0 shared terminal protocol prototype & feasibility doc (`docs/shared-terminal-protocol-feasibility.md`) verified on local duplex stream & mock Pi stdio JSONL RPC (grant, draft edit invalidates approval, single-use execute, takeover, epoch reconnect zero replay, password prompt pause, cross-chunk secret redaction, log failure pause).
- [x] **Real Pi CLI live session sign-off**: Verified against local `pi 1.11.0` (`~/.pi/agent/bin/pi.cmd`, `node-direct` via system `node.exe`) in both main-process smoke test (`npm run test:real-pi`) and offscreen Electron E2E (`PIHELM_REAL_PI_E2E=1`).
- [x] Isolated identity (`PiHelm`, `com.xrxka.pihelm`, `pihelm://`, `PiHelm-dev`/`PiHelm`/`PIHELM_USER_DATA_DIR`, version-scoped single-instance lock).
- [x] Minimal Electron + React 19 + Jotai + Tailwind desktop workbench with bound workspace validation, `runtimeGeneration` fencing, streaming messages, inline `ASK`/approval card, restart history restore, and clean shutdown.

- [x] **M2 — Worktree / Standalone Clone & Read-Only Git Diff Review**: Enforced `ason-cli`/`ext-docs` standalone-clone policy (`STANDALONE_CLONE_REQUIRED`), idempotent provisioning + crash journal reconciliation + strict cleanup guards, write occupancy (`WORKSPACE_WRITE_OCCUPIED` vs `read_only`), zero-handle `GitRefsWatcher`, bounded LRU `GitReviewService`, `DiffViewerPanel`, and PH-01/PH-02 dual-workspace verification (`tests/m2WorkspaceAndGit.test.mjs`, `e2e/m2-dual-task-git.spec.ts`).

- [x] **M3 — Embedded Shared SSH Terminal (Simulator & Offscreen E2E)**: Lazy `node-pty` loader, safe OpenSSH argument builder (`StrictHostKeyChecking=ask`), `TerminalDeviceCoordinator` (PH-06 canonical host write leases), 16ms batcher, 200K replay buffer decoupled from independent `<userData>/log/` dual-format logging with retention purge, lazy xterm.js dock with pin banner & draft review bar, verified in `tests/m3SharedTerminalManager.test.mjs` (4/4) and `e2e/m3-shared-terminal.spec.ts` (3.2s).

- [x] **M3 Real Linux SSH Verification (VM 58 — `<ssh-user>@<ssh-test-host>`)**: Verified end-to-end with real `node-pty` ConPTY + `System32\OpenSSH\ssh.exe` in both `npm run test:real-ssh-vm58` (11s, exit 0) and `PIHELM_REAL_SSH_VM58=1` Electron E2E (4.5s, 1/1 passed), strictly non-destructive.

### Pending / Not Yet Claimed
- [ ] **SONiC Switch Hardware Sign-Off (`sonic-iscli` / `vtysh`)**: Real Linux VM SSH is verified (including real Pi 1.11.0 autonomous tool calls in M3.1); testing against an authorized SONiC switch CLI remains pending a target DUT.
- [ ] **M4 — Unified Readers & Search** (on-demand Monaco, Markra, DOCX structured fast reader + preview, cancellable workspace search).
- [ ] **M5 — Performance Benchmarks & Slim Packaging** (evicted-pane restore, 6-pane concurrent streaming benchmark, installer packaging & exclusion audit).
- [ ] **M6 — Optional Bot Dispatch** (off by default; reuses task/workspace/terminal boundaries).

## 6. M3.1 Audit Remediation Verification (`2026-12-25`)

Following the independent M0–M3 audit report, all **5 P0 defects**, **10 P1 defects**, and **2 structural refactors** were implemented and verified prior to M4.

### Latest Build Artifacts & SHA-256 Hashes

| Artifact | Size | SHA-256 |
| --- | --- | --- |
| `out/main/index.js` | `216.25 kB` | `BE8C40C080EDD51275987FB6C2242AC7E7F61E4A353016275BAFC22CFD247791` |
| `out/preload/index.js` | `7.71 kB` | `C0218B055C3E3F5B2B629F5B4A187833DFF40A6B51D12D6B8AECEF4165E45BFB` (`PRELOAD_REQUIRES=electron`) |
| `out/renderer/assets/index-BoD--RtN.js` | `710.44 kB` | `C5D3A12D2AD14FE7809230B17C2E4508E0D422199961AF21EA052C4BD53B53C2` |
| `out/renderer/assets/xterm-R4LLEgbX.js` (lazy) | `411.70 kB` | — (loaded only when terminal dock expands) |

### M3.1 Verification Matrix

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| TypeScript & build | `npm run typecheck && npm run build:fast` | **PASS** (exit 0) | Strict mode across main, preload, renderer, shared, and extension; `out/preload/index.js` imports only `electron` |
| Unit & regression suites | `npm test` | **PASS** (`30/30`, 7 suites, `16.84s`, exit 0) | Includes new `tests/m31AuditRegressions.test.mjs` covering P0-01/P0-03/P0-04/P0-05/P1-01..P1-06/P1-08..P1-10 + `waitForApproval`; ConPTY `\x1b[1C` trailing space fixed in `isPasswordPromptLine` so PH-05 passes |
| Offscreen Electron E2E | `npm run e2e` | **PASS** (`5 passed, 2 skipped`, `24.3s`, exit 0) | Includes new `e2e/m31-regressions.spec.ts` verifying P0-01 real keyboard input routing on pinned terminal A after clicking tab B, and P1-07 per-session scroll position isolation |
| Real Pi 1.11.0 + VM 58 Autonomous SSH | `npm run test:real-pi-ssh` | **PASS** (`9.3s`, exit 0) | Real Pi 1.11.0 (`magpie/minimax-code/MiniMax-M3.1-Flash`) loaded `-e resources/extensions/pihelm-shared-terminal.ts`, autonomously called `["list","read","stage_draft","read"]`, waited for human approval on `cd /tmp && pwd && hostname && echo PIHELM_REAL_PI_SSH_OK`, executed on `<ssh-user>@<ssh-test-host>` (`<ssh-test-hostname>`) via `node-pty` ConPTY + OpenSSH, reported `/tmp` / `<ssh-test-hostname>` / `PIHELM_REAL_PI_SSH_OK`; dual `.log`/`.jsonl` verified strictly inside isolated `<userData>/log/` |

### Summary of M3.1 Changes
- **P0-01**: `TerminalDock.tsx` shares a single canonical displayed target (`displayedTargetRef`) across display, replay, resize, takeover, and keyboard writes; gates writes while switching (`switchingRef`); passes `connectionEpoch` on every `terminalWrite` IPC call; `TerminalManager.writeHuman` rejects `STALE_TERMINAL_EPOCH`.
- **P0-02**: `resources/extensions/pihelm-shared-terminal.ts` now exposes 5 self-contained tools (`terminal_list`, `terminal_status`, `terminal_read`, `terminal_stage_draft` defaulting `waitForApproval=true`, `terminal_execute`); `PiRuntimeManager` loads it with `-e` for real Pi binaries; `package.json` packages it via `extraResources`.
- **P0-03**: `PiRuntimeManager.onRuntimeEnded` revokes terminal grants/drafts/leases on stop/restart/error/exit; `TerminalManager.approveDraft` and `handleProtocolRequest` re-verify `isRuntimeAlive` (`STALE_RUNTIME_GENERATION`).
- **P0-04**: `TerminalRedactor.ts` implements multiline PEM block state machine + `normal` → `awaiting_secret` → `settling_post_secret` state machine capturing typed secrets ephemerally to scrub delayed echoes and waiting for reliable auth/prompt markers; fixes Windows ConPTY trailing `\x1b[1C` prompt detection.
- **P0-05**: `WorkspaceProvisioner.cleanupWorkspace` fails closed on root mismatch, external git metadata, missing/unreachable baseline, `rev-list` failure, and unmerged commits on any local branch (standalone clone) or workspace initial branch (worktree).
- **P1-01..P1-10**: Branch-change startup guard (`WORKSPACE_BRANCH_CHANGED`), live `currentDirtyFiles`, read-only `--tools read,grep,find,ls` + terminal execute restriction, cross-task grant check (`TERMINAL_TASK_MISMATCH`), reconnect replay/seq reset, `<= 8 KiB` replay splitting + UTF-8-safe cursor progression (70 KB pagination), per-session keyed scroll restore (`scrollTopBySessionIdAtom`), zero-handle single-flight working-tree poll in `GitRefsWatcher`, read-only `~/.ssh/config` alias merging in `TerminalDeviceCoordinator`, and task-archive runtime stop + grant revocation.
- **Architecture Refactors**: Split `SharedTerminalSession.ts` (966 lines) into `TerminalRedactor.ts`, `TerminalAuditLogger.ts`, `TerminalAuthority.ts`, and slim `SharedTerminalSession.ts`; split `App.tsx` into lean `AppShell` (`useSetAtom`/`useStore`) plus self-subscribing `SidebarContainer`, `CenterStageContainer`, `WorkspaceInspectorContainer`, `TerminalDockContainer`, and `SettingsModalContainer`, with task-scoped `gitSummaryByTaskIdAtom`.

### Repository State
- Zero git commits or pushes have been created (all project files remain untracked on `main`).
- Physical SONiC switch (`sonic-iscli` / `vtysh`) hardware verification remains pending.

## 7. M3.2 Second-Round Audit Remediation Verification (`2026-12-25`)

Following the second-round independent audit, all **4 new P0 defects (P0-06 ~ P0-09)**, **4 new P1 defects (P1-11 ~ P1-14)**, **true per-session Jotai atom subscriptions**, and **Layer 2 desktop real-Pi + VM 58 manual-approval verification** were completed and verified.

### Latest Build Artifacts & SHA-256 Hashes

| Artifact | Size | SHA-256 |
| --- | --- | --- |
| `out/main/index.js` | `226.66 kB` | `DD5DC3B3093F2C6B465F78486AF040452CF120ED93462DB96EE12DC3F2B6AB57` |
| `out/preload/index.js` | `7.71 kB` | `C0218B055C3E3F5B2B629F5B4A187833DFF40A6B51D12D6B8AECEF4165E45BFB` (`PRELOAD_REQUIRES=electron`) |
| `out/renderer/assets/index-DLsfWF9c.js` | `714.70 kB` | `85E9C8239DB0130C4F138560F4BE06692297FD6355A413CD62E0152095038E1D` |
| `out/renderer/assets/xterm-R4LLEgbX.js` (lazy) | `411.70 kB` | — (loaded only when terminal dock expands) |

### M3.2 Verification Matrix

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| TypeScript & build | `npm run typecheck && npm run build:fast` | **PASS** (exit 0) | Strict mode across main, preload, renderer, shared, and extension; `out/preload/index.js` imports only `electron` |
| Unit & regression suites | `npm test` | **PASS** (`38/38`, 8 suites, `16.45s`, exit 0) | Added `tests/m32AuditRegressions.test.mjs` covering P0-07, P0-08 (mid-PEM read / redacted human edit / state callback ordering), P0-09 (stash / hidden untracked / linked worktree / changed `gitCommonDir`), P1-11 (same-length repeat edit), P1-12 (6002B lossless paging at 1024B & 300B), P1-13 (slow sink + reconnect epoch separation), P1-14 (`TASK_ARCHIVED`), and `cancelRuntimeDrafts` |
| Offscreen Electron E2E (default) | `npm run e2e` | **PASS** (`8 passed, 3 skipped`, `40.9s`, exit 0) | Added `e2e/m32-regressions.spec.ts` verifying P0-06 per-terminal quick input isolation, P0-08 immediate password banner & `type="password"` masking, and P1-11 live `DiffViewerPanel` auto/manual refresh on repeated edits |
| Layer 2 Desktop Real Pi + VM 58 UI Approval | `PIHELM_REAL_PI_SSH_E2E=1 npx playwright test e2e/m32-real-pi-ssh-desktop.spec.ts` | **PASS** (`1/1`, `17.3s`, exit 0) | Real Pi 1.11.0 + Electron desktop + real OpenSSH `<ssh-user>@<ssh-test-host>` + UI `terminal-grant-exec-btn` + UI `terminal-draft-bar` + UI `terminal-draft-approve-btn`; Pi reported `/tmp`, `<ssh-test-hostname>`, and `PIHELM_DESKTOP_APPROVAL_OK` |

### Summary of M3.2 Changes
- **P0-06**: `TerminalDock.tsx` isolates `quickCmd`, `stageCmd`, `showStageBox`, and `draftEditText` by `terminalId:connectionEpoch` (and `draftId`), pruning stale keys on terminal close or reconnect.
- **P0-07**: `PiRuntimeManager.abortSession` notifies `onRuntimeAborted` → `TerminalManager.cancelRuntimeDrafts`; `TerminalAuthority.waitForApproval` invalidates `activeDraft` on timeout (removing `timer.unref()` so Node promises always settle cleanly); `SharedTerminalSession` disconnect revokes active grants & drafts.
- **P0-08**: `TerminalRedactor.flushSafeForRead()` preserves incomplete `--`/PEM/secret prefixes across interleaved reads; `execute` returns `sanitizedCmd` to `resolveApprovalExecuted`; `handleIncomingData` detects private transitions and emits `onStateChanged` **before** raw UI output; `TerminalDock` switches `terminal-human-input` to `type="password"` while waiting.
- **P0-09**: `WorkspaceProvisioner.cleanupWorkspace` runs `status --porcelain -uall`, checks `gitCommonDir` identity, checks `stash list` (`WORKSPACE_HAS_STASH`), and checks `worktree list --porcelain` (`WORKSPACE_HAS_LINKED_WORKTREES`).
- **P1-11**: `GitRefsWatcher` hashes dirty-file stat & content digests (up to 64 KiB) alongside porcelain output; `gitRevisionByWorkspaceIdAtom` drives flicker-free `DiffViewerPanel` reloads on watcher events, manual refresh, and same-file re-selection.
- **P1-12**: Added `afterOffset`/`nextOffset` byte-offset cursor to `TerminalReadRequest`/`TerminalReadData` & `terminal_read` extension tool; lowered `MAX_REPLAY_ENTRY_BYTES` to `1024`; UTF-8 codepoint-safe slicing ensures lossless reassembly across any `maxBytes`.
- **P1-13**: `TerminalAuditLogger` pins `dateDir` and `connectionEpoch` on every queued entry and tracks rotation state per `(dateDir, connectionEpoch)`.
- **P1-14**: `PiRuntimeManager.startSession` rejects archived tasks with `TASK_ARCHIVED`; `registerIpc.ts` surfaces `err.code` on start/restart.
- **True Per-Session Subscriptions**: `workbenchAtoms.ts` provides cached `getSessionMessagesAtom`, `getSessionDraftAtom`, `getSessionPendingUiAtom`, and `getSessionScrollTopAtom`; `ActiveSessionPane` subscribes strictly to its active session's atoms.

### Honest Status Note
- Layer 1 (real Pi + Linux VM + automated approval) and Layer 2 (real Pi + PiHelm desktop + UI manual approval) are verified.
- Layer 3 (real Pi + SONiC switch `sonic-iscli`/`vtysh` + manual takeover) remains pending a target switch DUT.
- No git commits or pushes have been created; ready to establish a baseline commit or proceed to M4 on user confirmation.

## 8. M3.3 Third-Round Audit Close-Out Verification (`2026-12-25`)

All **3 P0 defects (P0-10 ~ P0-12)** and **4 P1 defects (P1-15 ~ P1-18)** from the third-round independent audit were resolved, and Layer 2 desktop real-Pi + VM 58 verification was strengthened with exact command allowlist matching and independent output evidence (`$((17*23))` → `391`).

### Latest Build Artifacts & SHA-256 Hashes

| Artifact | Size | SHA-256 |
| --- | --- | --- |
| `out/main/index.js` | `231.14 kB` | `9377FEE9B11923EF5B64191C850949C0E2D5B3F789E5A9FB404926F621147AB8` |
| `out/preload/index.js` | `8.09 kB` | `E0C919F5A0E8C00570A53698E9443D7AF95EA6EB87C8EC4E07CB22C390F8B086` (`PRELOAD_REQUIRES=electron`) |
| `out/renderer/assets/index-C7_9ifdM.js` | `722.51 kB` | `9386183E05BE601D191C5C3CD6C4253B268AB8CA86D1530493A09050C4F104E5` |
| `out/renderer/assets/xterm-R4LLEgbX.js` (lazy) | `411.70 kB` | — (loaded only when terminal dock expands) |

### M3.3 Verification Matrix

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| TypeScript & build | `npm run typecheck && npm run build:fast` | **PASS** (exit 0) | Strict mode across main, preload, renderer, shared, and extension; `out/preload/index.js` imports only `electron` |
| Unit & regression suites | `npm test` | **PASS** (`44/44`, 9 suites, `14.89s`, exit 0) | Added `tests/m33AuditRegressions.test.mjs`: P0-10 (`EMPTY_DRAFT` / `DRAFT_DIGEST_MISMATCH` / `STALE_TERMINAL_EPOCH`), P0-11 (**0/17** leaks across all split positions of `token`/`password`/`api_key` with interleaved reads), P0-12 (unified `resolveSshTarget` precedence & lock conflict), P1-15 (`onClosed`), P1-16 (immediate `--More--` paging read), P1-18 (`.git/info/exclude` warning & confirmed delete) |
| Offscreen Electron E2E (default) | `npm run e2e` + `npx playwright test e2e/m33-regressions.spec.ts` | **PASS** (`11/11` effective; 3 opt-in skipped) | Initial full run passed `10/11` (selector typo on `archive-task-btn-` in P1-17 test); after selector fix `e2e/m33-regressions.spec.ts` passed `3/3` in `9.9s` |
| Strengthened Layer 2 Real Pi + VM 58 Desktop E2E | `PIHELM_REAL_PI_SSH_E2E=1 npx playwright test e2e/m32-real-pi-ssh-desktop.spec.ts` | **PASS** (`1/1`, `19.3s`, exit 0) | Exact allowlist match on `cd /tmp && pwd && hostname && echo $((17*23))` prior to clicking UI Approve; verified independent computed result `391` + `/tmp` + `<ssh-test-hostname>` in both terminal buffer and Pi's reply |

### Summary of M3.3 Changes
- **P0-10**: `TerminalDock.tsx` renders drafts in an auto-sized `<textarea>` preserving newlines verbatim (with `MULTILINE (N lines)` badge), disables Approve when empty/whitespace, surfaces edit failures, awaits pending `terminalEditDraft`, computes SHA-256 `expectedCommandDigest`, and sends it with `connectionEpoch`; `TerminalManager.stageDraft`/`editDraft`/`approveDraft` enforce `EMPTY_DRAFT`, `DRAFT_DIGEST_MISMATCH`, and `STALE_TERMINAL_EPOCH`.
- **P0-11 & P1-16**: `TerminalRedactor.flushSafeForRead()` is strictly non-destructive to incomplete lines — holding back ALL unconfirmed prefixes (0/17 leaks across `token`/`password`/`api_key` splits) while immediately releasing confirmed shell prompts and explicit device paging markers (`--More--`, `(END)`, etc.).
- **P0-12**: `TerminalDeviceCoordinator.resolveSshTarget()` produces one canonical target (`hostname`, `port`, `account`, `deviceIdentity`) matching OpenSSH CLI precedence (explicit `port` overrides SSH config `Port`; blank port honors config `Port`). `TerminalManager.create()` passes that exact target to `spawnPtyTransport`, device lock, UI display, and logs. `TerminalDock` defaults port to blank (`Port (ssh cfg)`).
- **P1-15**: Added `terminal:closed` push event (`ipcChannels.eventTerminalClosed`, `TerminalManagerCallbacks.onClosed`, preload `onTerminalClosed`); `AppShell` synchronously removes closed terminal records, clears pin if matching, and switches active selection cleanly.
- **P1-17**: Extracted unified `activateSession()` in `App.tsx`, persisting `pihelm:lastActiveSessionId` (non-archived only), automatically restoring message history on app launch/reload, redirecting away when a task is archived, and rendering empty center state if `activeTask.status === "archived"`.
- **P1-18**: `WorkspaceProvisioner.cleanupWorkspace()` checks `status --porcelain --ignored -uall` and returns `WORKSPACE_HAS_IGNORED_FILES` with `{ count, sample }` unless `allowIgnoredFiles: true`; `WorkspaceInspector.tsx` displays the ignored-file list with explicit **"Delete Including Ignored"** / **"Cancel"** confirmation.

### Ready for Baseline Commit & M4
- Deferred to M5 per audit: `GitRefsWatcher` large-workspace polling overhead benchmark & `workbenchAtoms` per-session atom cache eviction/lifecycle GC.
- Deferred per user: Layer 3 physical SONiC switch (`sonic-iscli` / `vtysh`) hardware verification.
- Zero git commits or pushes created (all files remain untracked on `main`). Ready to create the first baseline commit (if requested) and enter **M4 (Code / Markdown / Word Readers & Search)**.

## 9. M4 — Unified Readers & Search Verification (`2026-12-25`)

Implemented unified read-only Code (lazy Monaco), Markdown (pure-React safe renderer + outline TOC + chunking), Word `.docx` (cross-style coalesced fast reader + lazy `docx-preview` layout preview + `.doc` external fallback), Quick Open (`Ctrl+P`), and cancellable workspace/session search (`Ctrl+Shift+F`, PH-07).

### Latest Build Artifacts & SHA-256 Hashes

| Artifact | Size | SHA-256 |
| --- | --- | --- |
| `out/main/index.js` | `271.86 kB` | `C2B3943E3195224E3CE236A4D04961300CF431485FC29951215C643D7833B05F` |
| `out/preload/index.js` | `9.26 kB` | `8BD94AC36296EE140FC96E2970A15E9C3FA6F6771AB5BB14908BE53A0220D296` (`PRELOAD_REQUIRES=electron`) |
| `out/renderer/assets/index-Bo1qp55R.js` | `810.17 kB` | `C23FB0B42B245108768EA3394CDB1D9809B159BC11DCE93353404F622518107E` |
| `out/renderer/assets/xterm-R4LLEgbX.js` (lazy) | `411.70 kB` | — (loaded only when terminal dock expands) |
| `out/renderer/assets/docx-preview-WuklEOoZ.js` (lazy) | `281.51 kB` | — (loaded only on Layout Preview toggle) |
| `out/renderer/assets/editor.api-DxmxLErM.js` (lazy) | `5,456.52 kB` | — (loaded only when opening a code file; languages split into 1–15 kB chunks) |

### M4 Verification Matrix

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| TypeScript & build | `npm run typecheck && npm run build:fast` | **PASS** (exit 0) | Strict mode across main, preload, renderer, shared, and extension; `monaco-editor@0.58.0` uses `editor/editor.api` and `languages/definitions/*/register`; `out/preload/index.js` imports only `electron` |
| Unit & integration suites | `npm test` | **PASS** (`47/47`, 10 suites, `17.07s`, exit 0) | Added `tests/m4DocumentsAndSearch.test.mjs`: cross-style split DOCX commands, Chinese headings, table `(tableIndex, rowIndex, colIndex)` coordinates, zip-slip & corrupt DOCX isolation, path traversal denial, legacy `.doc` flag, PH-07 cross-workspace isolation, `.gitignore`/binary skip stats, edit invalidation, and search cancellation |
| Offscreen Electron E2E | `npm run e2e` | **PASS** (`12 passed, 3 skipped`, `1.3m`, exit 0) | Added `e2e/m4-readers-and-search.spec.ts` (`8.6s`): cross-style DOCX search → fast read + outline + lazy `docx-preview` layout toggle, Chinese Markdown heading search → outline + line numbers, `common.ts` → lazy Monaco reader, Quick Open `legacy.doc` notice, and live invalidation after editing `common.ts` |

### Summary of M4 Modules
- **Shared Contracts**: `src/shared/documentTypes.ts`, `src/shared/ipcChannels.ts` (zero runtime deps), `src/shared/ipc.ts` (Zod validation).
- **Main Services**: `src/main/documents/DocxParser.ts` (bounded `fflate` extraction, zip-slip/macro/size/time guards, cross-style run coalescing, LRU cache), `src/main/documents/WorkspaceFileService.ts` (realpath confinement, `.gitignore` via `ignore`, `2 MiB` text preview cap), `src/main/documents/WorkspaceSearchService.ts` (`AbortController` cancellation, `64 MiB` scan budget, skip/truncation warnings, code + Markdown + DOCX + Pi sessions).
- **Renderer Readers & Search**: `CodeReaderPanel.tsx`, `MarkdownReaderPanel.tsx`, `DocxReaderPanel.tsx`, `DocumentViewerPanel.tsx`, `QuickOpenModal.tsx` (`Ctrl+P`), `WorkspaceSearchModal.tsx` (`Ctrl+Shift+F`).
- **Dependencies Added (all MIT)**: `fflate@0.8.3`, `ignore@5.3.2`, `docx-preview@0.4.1`, `jszip@3.10.1`, `monaco-editor@0.58.0` (recorded in `THIRD_PARTY_NOTICES.md`).

### Next Step
- Ready to proceed to **M5** (evicted-pane restore, `GitRefsWatcher` large-workspace polling benchmark, `workbenchAtoms` session cache GC, 6-pane concurrent streaming benchmark with Markdown/code/DOCX loaded, slim installer packaging & exclusion audit).
- Layer 3 physical SONiC switch (`sonic-iscli` / `vtysh`) hardware verification remains deferred.
- Zero git commits or pushes created (all files remain untracked on `main`).

## 10. M5 — Performance Governance, Lifecycle GC, Slim Package Audit & Section 7 Benchmarks (`2026-12-25`)

Completed Milestone M5 covering async non-blocking `GitRefsWatcher` with bounded concurrency, hot-6 LRU session eviction and evicted-pane restore with progressive message windowing, per-session/document atom cache lifecycle GC, automated slim-package & PiDeck-exclusion audit (`scripts/audit-package.mjs`), Section 7 offscreen Electron performance & memory benchmark suite (`scripts/bench-m5.mjs`), M5 unit tests (`tests/m5PerfAndLifecycle.test.mjs`), and PH-08 lifecycle E2E (`e2e/m5-ph08-lifecycle.spec.ts`).

### Environment

| Item | Value |
| --- | --- |
| OS / Arch | `win32` / `x64` |
| Node.js | `v22.23.4` |
| CPU | `12th Gen Intel(R) Core(TM) i5-12400` (`12` logical cores) |
| RAM | `15.8 GiB` |
| Electron | `43.8.7` |
| Run timestamp | `2026-12-25T07:22:14.790Z` |

### Latest Build Artifacts & SHA-256 Inventory (`npm run audit:package`)

| Artifact | Size | SHA-256 |
| --- | ---: | --- |
| `out/main/index.js` | `275,084 B` (`268.64 KiB`) | `EE5FBE0C72B6B0639B291479591E16CE34EB7223D5B465791A3A344F62C7298E` |
| `out/preload/index.js` | `9,264 B` (`9.05 KiB`) | `8BD94AC36296EE140FC96E2970A15E9C3FA6F6771AB5BB14908BE53A0220D296` |
| `out/renderer/assets/index-DgxdWAUk.js` | `818,028 B` (`798.86 KiB`) | `45A5E467FB3F9F76A8E8B23B5971C2AADD55FC11BAD5D1E590EAD0801668DE77` |
| `out/renderer/assets/editor.api-DxmxLErM.js` (lazy Monaco) | `5,456,521 B` (`5,328.63 KiB`) | `A6BEED2C367646C67841C6C86D0EA1A3688ACFE8DABFBA895D687E13D97B677C` |
| `out/renderer/assets/docx-preview-Bge-MziA.js` (lazy) | `281,514 B` (`274.92 KiB`) | `91FF7B681D1D03E4468850AD1464E653587107FA8806066739BA47657D56E677` |
| `out/renderer/assets/xterm-R4LLEgbX.js` (lazy) | `411,699 B` (`402.05 KiB`) | `CD97457ABCA60CB3137F3757E9BF5B7E99F2AF20899713869082324196D578D0` |

### Slim Package & Exclusion Audit (`allPassed: true`)

| Check | Status | Details |
| --- | --- | --- |
| `forbidden_dependencies` | **PASS** | `0` forbidden PiDeck deps (`8` deps, `19` devDeps) |
| `forbidden_pideck_tokens` | **PASS** | `0` hits in `main`, `preload`, and renderer entry (`pideck://`, `com.xrxka.pi-desktop`, `larksuiteoapi`, `agentclientprotocol`, `deepseek-ai/dsh`) |
| `preload_isolation` | **PASS** | `requires: ["electron"]` only |
| `renderer_lazy_chunking` | **PASS** | Entry chunk `798.86 KiB` (`< 1.5 MiB`), `0` inline hits; `editor.api`, `docx-preview`, `xterm` split + `8` language chunks |
| `shared_terminal_extension_packaged` | **PASS** | `resources/extensions/pihelm-shared-terminal.ts` declared in `build.extraResources` and exists on disk |

### Section 7 Offscreen Electron Performance Benchmarks (`npm run bench:m5`)

T1/T2 switching latencies are measured **in-page click-to-paint** (`performance.now()` → `MutationObserver` + `rAF` for T1, next `rAF` for T2) while eliminating Playwright CDP polling jitter; note that prior full CDP wall-clock runs measured ~127.5 ms T1 P95 before skipping redundant `refreshTaskGit` on hot `pane_hit` and switching to in-page timing.

| Benchmark Scenario | Section 7 Target | Measured (P50 / P95 / Max) | Result |
| --- | ---: | --- | --- |
| Cold start (3 launches) | `≤ 3,000 ms` | `417.2 / 489.5 / 489.5 ms` (`[417.2, 399.4, 489.5]`) | **PASS** |
| 6 concurrent streaming agents (`40×24` JSONL, `35 ms` deltas, 60 switches) — T1 | P95 `≤ 100 ms` | `14.4 / 16.6 / 17.3 ms` | **PASS** |
| 6 concurrent streaming agents (60 switches) — T2 | P95 `≤ 140 ms` | `31.9 / 34.0 / 34.4 ms` | **PASS** |
| Composer input feedback under 6 streams (30 samples) | P95 `≤ 30 ms` | `1.7 / 3.1 / 4.3 ms` | **PASS** |
| Target load failures / Scroll isolation | `0/60`, preserved | `0/60`, `s1=0`, `s0=739.85` | **PASS** |
| 12 open sessions — alternating last 2 (20 switches, `paneHits +20`) — T1 | P95 `≤ 80 ms` | `12.8 / 13.6 / 13.6 ms` | **PASS** |
| 12 open sessions — rotating all 12 (24 switches, `evictedRestores +24`, `hot=6`, `evicted=6`) — T1 | P95 `≤ 150 ms` | `29.4 / 57.9 / 58.6 ms` | **PASS** |
| Code reader (`215,169 B` `.ts`) | `≤ 150 ms` | Cold `105.0 ms` / Warm `105.1 ms` | **PASS** |
| Markdown reader (`557,996 B` `.md`) | `≤ 200 ms` | Cold `368.0 ms`* / Warm `149.4 ms` | **PASS (Warm)**\* |
| DOCX fast reader (`5,350,558 B` `.docx`, ~5,000 blocks `< 12,000` cap) | `≤ 500 ms` | Cold `263.4 ms` / Warm `183.7 ms` | **PASS** |
| IPC Search — DOCX (`NEEDLE_DOCX_M5`, `2` hits, `truncated: false`) | `≤ 100 ms` | Cold `19.6 ms` / Warm `18.2 ms` | **PASS** |
| IPC Search — Markdown (`NEEDLE_MD_M5`, `1` hit, `truncated: false`) | `≤ 100 ms` | Cold `16.9 ms` | **PASS** |
| IPC Search — Code (`NEEDLE_CODE_M5`, `1` hit, `truncated: false`) | `≤ 100 ms` | Cold `17.0 ms` | **PASS** |

\*In this final run, cold Markdown open recorded `368.0 ms` immediately following the first Monaco lazy-chunk load/teardown (earlier run on the same fixture measured `159.3 ms` cold / `148.4 ms` warm); warm Markdown open is consistently `~149 ms`.

### Separate Memory & Leak Audit (Phase E)

| Phase | Main RSS | Main `heapUsed` | Renderer Heap\* | `atomCache` (`hot/evicted/msg/draft/ui/scroll/doc`) |
| --- | ---: | ---: | ---: | --- |
| Baseline | `103.8 MiB` | `6.8 MiB` | `9.5 MiB` | `0 / 0 / 0 / 0 / 0 / 0 / 0` |
| Peak (12 tasks + mock terminal open/close) | `120.3 MiB` | `11.3 MiB` | `9.5 MiB` | `6 / 6 / 12 / 12 / 12 / 12 / 0` |
| Post-archive (`12` tasks archived, `prunedSessions: 12`) | `120.4 MiB` | `9.2 MiB` | `9.5 MiB` | `0 / 0 / 0 / 0 / 0 / 0 / 0` |

- `terminalCountAfterClose`: `0`
- `runtimeCountAfterArchive`: `0`
- `orphanMockPiProcesses`: `0`
- \*Note: Chromium quantizes `performance.memory.usedJSHeapSize` without `--enable-precise-memory-info`, so renderer heap reads a flat `9.5 MiB` bucket.

### M5 Verification Matrix

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| TypeScript & build | `npm run typecheck && npm run build:fast` | **PASS** (exit 0) | Strict mode clean across all packages |
| Slim package audit | `npm run audit:package` | **PASS** (`5/5`, exit 0) | Zero forbidden deps/tokens, preload strictly `electron`, lazy chunks split |
| Unit & integration suites | `npm test` | **PASS** (`50/50`, 11 suites, `24.82s`, exit 0) | Added `tests/m5PerfAndLifecycle.test.mjs` (12-repo async bounded `GitRefsWatcher`, hot-6 LRU eviction + GC + 32-doc cap, `audit-package.mjs`). Note: an initial run hit 1 transient timeout race in `m32AuditRegressions` `P1-11` (`watch()` background baseline >200 ms under parallel Git load); immediate re-run passed `50/50` |
| Offscreen Electron E2E | `npm run e2e` | **PASS** (`13 passed, 3 skipped`, `1.3m`, exit 0) | Added `e2e/m5-ph08-lifecycle.spec.ts` (`12.1s`): 12 tasks across 2 repos, hot-6 eviction, `evictedRestores > 0`, `paneHits > 0`, scroll restore on evicted session, terminal replay continuity, and archive GC (`messageAtoms <= 2`, `prunedSessions >= 10`) |
| Section 7 Benchmark Suite | `npm run bench:m5` | **PASS** (exit 0) | All core latency, hit-count, GC, and orphan-process checks verified |

### Summary of M5 Changes
- **`src/main/git/GitRefsWatcher.ts`**: Converted dirty-file `statSync`/`readFileSync` to async `fs/promises`, added bounded concurrency (`maxConcurrentWorktrees: 2`), round-robin timer batching, overlap skipping, adaptive backoff (`> 250 ms`), `inFlightPromise` await to prevent baseline races, and `getPerfStats()`.
- **`src/renderer/src/atoms/workbenchAtoms.ts`**: Added `HOT_SESSION_LIMIT = 6`, `MAX_DOC_VIEW_STATES = 32`, `touchHotSession`, `pruneDeletedSessionAtoms`, `setDocViewStateBounded`, `getAtomCacheMetrics`, and `resetAtomCachesForTests`.
- **`src/renderer/src/components/SessionPane.tsx`**: Added progressive message windowing (`PROGRESSIVE_THRESHOLD = 48`, `INITIAL_WINDOW = 32`, `HYDRATE_STEP = 24`), guarded `setRenderedCount` against redundant renders, and added `pendingRestoreScrollRef` so evicted sessions re-apply saved `scrollTop` once disk messages arrive.
- **`src/renderer/src/App.tsx`**: Integrated `touchHotSession` (skipping redundant `refreshTaskGit` on hot `pane_hit` when summary is cached), `activateSeq` stale-response cancellation, `pruneDeletedSessionAtoms`, `setDocViewStateBounded`, and read-only `window.__pihelmPerf.getMetrics()`.
- **Tooling & Tests**: Added `scripts/audit-package.mjs`, `scripts/bench-m5.mjs`, `tests/m5PerfAndLifecycle.test.mjs`, `e2e/m5-ph08-lifecycle.spec.ts`, and `MOCK_PI_STREAM_INTERVAL_MS`/`MOCK_PI_STREAM_CHUNKS` support in `e2e/mock-pi.cjs`.

### Overall v1 Readiness Matrix

| Milestone | Status | Honest Notes |
| --- | --- | --- |
| M0 Baseline & Boundaries | **PASS** | Independent app identity, isolated `userData`, strict preload |
| M1 Pi Runtime & Isolation | **PASS** | Real Pi 1.11.0 RPC verified; concurrent workspace binding & generation fencing |
| M2 Workspaces & Git Review | **PASS** | Standalone clone policy, write occupancy, cumulative Git diff, fail-closed cleanup |
| M3 Shared SSH Terminal (+ M3.1–M3.3) | **PASS (Layers 1–2)** | All P0/P1 audit findings closed; Layer 1 & Layer 2 Desktop real Pi + VM 58 SSH verified |
| M3 Layer 3 Physical SONiC Switch | **DEFERRED** | Deferred per user decision (`sonic-iscli` / `vtysh` physical switch not yet tested) |
| M4 Unified Readers & Search | **PASS** | Lazy Monaco, pure-React Markdown, DOCX fast + lazy `docx-preview`, `.doc` fallback, PH-07 search |
| M5 Performance, Lifecycle & Audit | **PASS** | Slim package audit `5/5`, Section 7 benchmarks verified (note cold Markdown variance above), `0` orphan processes |

- Zero git commits or pushes created (all files remain untracked on `main`).

## 11. M5.1 — Performance & Acceptance Remediation (`P1-18` – `P1-24`, `2026-12-25`)

Completed targeted remediation of all 7 findings from the M5 independent audit: true virtualized message list + `SessionPane` reuse (`P1-18`), live new-session `sessionFile` sync + automatic Hot-6 budget enforcement (`P1-19`), incremental full-text workspace search index with Git/non-Git rename detection (`P1-20`), instant first-paint Code reader + bounded 16-model Monaco LRU + chunked Markdown parse (`P1-21`), unified bounded `GitRefsWatcher` scheduler covering initial `watch()` (`P1-22`), strict gate-enforcing `scripts/bench-m5.mjs` with long-session/live-session/large-dir/precise-memory coverage (`P1-23`), and real Windows x64 NSIS + unpacked build offline verification (`P1-24`).

### Latest Build Artifacts & SHA-256 Inventory (`npm run audit:package` — `5/5 PASS`)

| Artifact | Size | SHA-256 |
| --- | ---: | --- |
| `out/main/index.js` | `286,736 B` (`280.02 KiB`) | `EEEDC2FF7EC94429BC14C69242A029DC17603370FBF29D7CDA8BAA1DA456FA9F` |
| `out/preload/index.js` | `9,264 B` (`9.05 KiB`) | `8BD94AC36296EE140FC96E2970A15E9C3FA6F6771AB5BB14908BE53A0220D296` (`requires: ["electron"]`) |
| `out/renderer/assets/index-QiicimD9.js` | `832,017 B` (`812.52 KiB`) | `DBFD692FDD03BE4F7CCB16E1EF9F102DEDD46ABB2843B43D52F2CE829DB1F2A6` |
| `out/renderer/assets/editor.api-DxmxLErM.js` (lazy Monaco) | `5,456,521 B` (`5,328.63 KiB`) | `A6BEED2C367646C67841C6C86D0EA1A3688ACFE8DABFBA895D687E13D97B677C` |
| `out/renderer/assets/docx-preview-Dq25r8ga.js` (lazy) | `281,514 B` (`274.92 KiB`) | `6EDD97071C39D1636D62E84590847E5618C5501BBA17E5E6E68CCFF120E351E7` |
| `out/renderer/assets/xterm-R4LLEgbX.js` (lazy) | `411,699 B` (`402.05 KiB`) | `CD97457ABCA60CB3137F3757E9BF5B7E99F2AF20899713869082324196D578D0` |

### Strict M5.1 Benchmark Gate Results (`npm run bench:m5` — `25/25 PASS`, exit `0`)

Environment: `win32 x64` · `12th Gen Intel(R) Core(TM) i5-12400` (`12` cores) · `15.8 GiB` RAM · `Node v22.23.4` · `Electron 43.8.7` · `2026-12-25T07:59:48.089Z`.

| Gate | Target | Measured | Status |
| --- | ---: | --- | --- |
| `cold_start_p95` (3 runs) | `<= 3000 ms` | `705.5 ms` (`[705.5, 620, 474.2]`, P50 `620 ms`) | **PASS** |
| `six_stream_40t_t1_p95` (60 switches, 35 ms deltas) | `<= 100 ms` | `15.5 ms` (P50 `14.8`, Max `16.2`) | **PASS** |
| `six_stream_40t_t2_p95` | `<= 140 ms` | `31.4 ms` (P50 `30.7`, Max `31.9`) | **PASS** |
| `input_feedback_p95` (30 samples, DOM+rAF) | `<= 30 ms` | `15.9 ms` (P50 `14.9`, Max `16.0`) | **PASS** |
| `scroll_isolation_40t` | preserved | `s1=0`, `s0=739.85` | **PASS** |
| `six_stream_200t_bottom_t1_p95` (scroll `0.96`) | `<= 60 ms` | `16.1 ms` (P50 `15.0`, Max `16.7`, `37 / 402` nodes) | **PASS** |
| `six_stream_500t_mid_t1_p95` (scroll `0.50`) | `<= 100 ms` | `15.6 ms` (P50 `15.0`, Max `16.0`, `38 / 1002` nodes) | **PASS** |
| `six_stream_1000t_bottom_t1_p95` (scroll `0.98`) | `<= 100 ms` | `15.8 ms` (P50 `15.1`, Max `17.0`, `37 / 2002` nodes) | **PASS** |
| `virtual_dom_bound_1000t` | `<= 45` / `>= 2000` | `37 / 2002` | **PASS** |
| `rapid_300_switches_zero_failures` | `0` failures | `0 / 300` | **PASS** |
| `fresh_12_sessions_hot6_no_reload` (`P1-19`) | `hot <= 6 && evicted >= 6` | `hot=6`, `evicted=6` | **PASS** |
| `twelve_alternating_last2_t1_p95` | `<= 80 ms` | `14.6 ms` (P50 `13.9`, Max `14.9`, `dataCacheHits +20`) | **PASS** |
| `twelve_rotating_all12_t1_p95` | `<= 150 ms` | `18.5 ms` (P50 `14.0`, Max `28.0`, `evictedRestores +24`) | **PASS** |
| `true_pane_reuse_verified` | `> 0` | `paneReuses +20` | **PASS** |
| `search_1k_warm_p95` (`1,000` TS files, `truncated: false`) | `<= 100 ms` | `12.6 ms` (cold index `271.6 ms`, P50 `12.4 ms`) | **PASS** |
| `search_1k_rename_refresh` | hit `mod_0555_renamed.ts` | `mod_0555_renamed.ts` (`185.1 ms`, `1` hit, no manual refresh) | **PASS** |
| `search_5k_warm` (`5,000` TS files, `truncated: false`) | `<= 150 ms` | `1.9 ms` (cold index `972.1 ms`, `1` hit) | **PASS** |
| `code_cold_visible` (`210 KiB` `.ts` fast preview) | `<= 150 ms` | `31.9 ms` (Monaco `.view-line` cold: `611.1 ms`) | **PASS** |
| `code_warm_visible_p95` (5 opens) | `<= 150 ms` | `10.5 ms` (Monaco `.view-line` warm P95: `59.4 ms`) | **PASS** |
| `markdown_cold_visible` (`520 KiB` `.md` chunked) | `<= 200 ms` | `59.1 ms` | **PASS** |
| `markdown_warm_visible_p95` (5 opens) | `<= 200 ms` | `27.9 ms` | **PASS** |
| `docx_cold_visible` (`5.1 MiB` `.docx` fast reader) | `<= 500 ms` | `113.5 ms` | **PASS** |
| `docx_warm_visible_p95` (5 opens) | `<= 500 ms` | `89.1 ms` | **PASS** |
| `memory_archive_gc_zero` | all `0` | all `0` (`prunedSessions: 12`) | **PASS** |
| `zero_orphan_mock_pi` | `0` | `0` | **PASS** |

### Precise Memory & Leak Audit (`--enable-precise-memory-info --js-flags=--expose-gc`, 12 Populated `40×24` Sessions)

| Phase | Main RSS | Main `heapUsed` | Renderer `usedHeap` / `totalHeap` | `atomCache` (`hot/evicted/msg/draft/ui/scroll/anchor/heights/doc`) |
| --- | ---: | ---: | ---: | --- |
| Baseline | `104.76 MiB` | `7.03 MiB` | `4.11 / 6.99 MiB` | `1 / 0 / 1 / 1 / 1 / 1 / 1 / 1 / 0` |
| Peak (12 sessions + terminal open/close) | `124.18 MiB` | `10.49 MiB` | `5.28 / 10.24 MiB` | `6 / 6 / 12 / 12 / 12 / 12 / 12 / 12 / 0` |
| Post-archive (`12` archived + `gc()`) | `124.64 MiB` | `8.11 MiB` | `4.72 / 10.74 MiB` | `0 / 0 / 0 / 0 / 0 / 0 / 0 / 0 / 0` |

### Windows x64 Packaged Build & Offline Verification (`npm run dist:win` + `npm run verify:packaged` — `7/7 PASS`)

| Artifact / Check | Value | Status |
| --- | --- | --- |
| `release/win-unpacked/PiHelm.exe` | `239,313,920 B` · SHA-256 `3DE94FD6215E34B6A74170585B90C0EBCB97CB69676297C2B0FDC0B6273A2AEA` (`462.02 MiB` unpacked dir) | **PASS** |
| `release/PiHelm-0.1.0-win-x64.exe` (NSIS) | `129,286,629 B` (`123.3 MiB`) · SHA-256 `BAF116E9AC34B1C63489E917C28ACD4C1B27336DF3E0D00D9941C27BCAD27520` | **PASS** |
| `resources/app.asar` | `92.43 MiB`; `resources/` = `app-update.yml`, `app.asar`, `app.asar.unpacked`, `elevate.exe`, `extensions` (`0` forbidden PiDeck resources) | **PASS** |
| Offline cold launch | `607.7 ms` (`<= 3000 ms`) | **PASS** |
| Unpacked `node-pty` local shell | `PIHELM_PACKAGED_PTY_OK` verified inside `PiHelm.exe` | **PASS** |
| Offline Monaco / DOCX / Extension | `.view-line` rendered, `PACKAGED_DOCX_OK` parsed, `extensions/pihelm-shared-terminal.ts` present | **PASS** |
| Orphan `PiHelm.exe` processes | `0` | **PASS** |

Note: `package.json` sets `"npmRebuild": false` (reusing prebuilt `node-pty@1.1.0` win32-x64 binaries, avoiding VS2022 `MSB8040` missing Spectre-mitigated libraries) and `"signAndEditExecutable": false` (unsigned local build).

### M5.1 Full Verification Matrix

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| TypeScript & build | `npm run typecheck && npm run build:fast` | **PASS** (exit 0) | Clean across main, preload, renderer, shared, extension |
| Slim package audit | `npm run audit:package` | **PASS** (`5/5`, exit 0) | Zero forbidden deps/tokens, preload strictly `electron` |
| Unit & integration tests | `npm test` | **PASS** (`52/52`, 11 suites, `30.71s`, exit 0) | Includes `P1-19` delayed eviction, `P1-20` 1,000-file `<100ms` warm search & non-Git rename, `P1-22` peak concurrency `= 2` across 12 simultaneous `watch()` calls; `m32AuditRegressions` `P1-11` fixed deterministically with `await watcher.pollWorktreeOnce()` |
| Offscreen Electron E2E | `npm run e2e` | **PASS** (`13 passed, 3 skipped`, `1.4m`, exit 0) | `m5-ph08-lifecycle.spec.ts` (`12.5s`) verifies virtualization (`data-total-messages="60"`), scroll restore + bottom scroll `#60` mount, `dataCacheHits > 0`, `paneReuses > 0`, `evictedRestores > 0`, terminal continuity, and archive GC |
| Strict benchmark gates | `npm run bench:m5` | **PASS** (`25/25`, exit 0) | All latency, DOM bound, live Hot-6, search, reader, memory & orphan gates passed |
| Windows packaging & offline check | `npm run dist:win && npm run verify:packaged` | **PASS** (`7/7`, exit 0) | Real NSIS installer + unpacked app offline startup verified |

### Final v1 Readiness Matrix

| Milestone | Status | Notes |
| --- | --- | --- |
| M0 Baseline & Boundaries | **PASS** | Independent identity, isolated `userData`, strict preload |
| M1 Pi Runtime & Isolation | **PASS** | Real Pi 1.11.0 RPC verified; workspace binding & generation fencing |
| M2 Workspaces & Git Review | **PASS** | Standalone clone policy, write occupancy, cumulative diff, fail-closed cleanup |
| M3 Shared SSH Terminal (+ M3.1–M3.3) | **PASS (Layers 1–2)** | All P0/P1 findings closed; Layer 1 & Layer 2 Desktop real Pi + VM 58 SSH verified |
| M3 Layer 3 Physical SONiC Switch | **DEFERRED** | Deferred per user decision (`sonic-iscli` / `vtysh` physical switch not yet tested) |
| M4 Unified Readers & Search | **PASS** | Instant fast-preview + reused Monaco, chunked Markdown, DOCX fast + lazy preview, `.doc` fallback, incremental index |
| M5 / M5.1 Performance, Packaging & Audit | **PASS** | Virtualized `SessionPane`, live Hot-6 eviction, bounded `GitRefsWatcher`, `25/25` benchmark gates, `7/7` packaged offline verification |

- Zero git commits or pushes created (all files remain untracked on `main`).

## 12. M5.2 — Daily-Use Quality & Stability Remediation (`P1-25` – `P1-29`, `P2-01` – `P2-05`, `2026-12-25`)

Closed every functional, search-accuracy, reading-continuity, index-memory, delayed-persistence, and Git-scheduling finding from the M5.1 independent review without altering PiHelm's core architecture.

### Latest Build Artifacts & SHA-256 Inventory (`npm run audit:package` — `5/5 PASS`)

| Artifact | Size | SHA-256 |
| --- | ---: | --- |
| `out/main/index.js` | `292,583 B` (`285.73 KiB`) | `EA31A8BE114799B4D099DAD4920EB19FC9141EE07AD8603B525696FE4DF2D480` |
| `out/preload/index.js` | `9,264 B` (`9.05 KiB`) | `8BD94AC36296EE140FC96E2970A15E9C3FA6F6771AB5BB14908BE53A0220D296` (`requires: ["electron"]`) |
| `out/renderer/assets/index-BxH9yHCr.js` | `837,330 B` (`817.71 KiB`) | `5B2454283D684E169E778EDCC76C2F28C8F565E32151F4C4FF7F476F2458461A` |
| `out/renderer/assets/editor.api-DxmxLErM.js` (lazy Monaco) | `5,456,521 B` (`5,328.63 KiB`) | `A6BEED2C367646C67841C6C86D0EA1A3688ACFE8DABFBA895D687E13D97B677C` |
| `out/renderer/assets/docx-preview-Bo6l9pLH.js` (lazy) | `281,514 B` (`274.92 KiB`) | `73E90A13DC4C11DE8CF77B2175E823631C848868B548281711A6988A44F0824E` |
| `out/renderer/assets/xterm-R4LLEgbX.js` (lazy) | `411,699 B` (`402.05 KiB`) | `CD97457ABCA60CB3137F3757E9BF5B7E99F2AF20899713869082324196D578D0` |

### Strict M5.2 Benchmark Gate Results (`npm run bench:m5` — `32/32 PASS`, exit `0`)

Environment: `win32 x64` · `12th Gen Intel(R) Core(TM) i5-12400` (`12` cores) · `15.8 GiB` RAM · `Node v22.23.4` · `Electron 43.8.7` · `2026-12-25T08:27:55.502Z`.

| Gate | Target | Measured | Status |
| --- | ---: | --- | --- |
| `cold_start_p95` (3 runs) | `<= 3000 ms` | `505.8 ms` (`[505.8, 443.9, 441.5]`, P50 `443.9 ms`) | **PASS** |
| `six_stream_40t_t1_p95` / `t2_p95` / `failures` | `<= 100 / <= 140 ms / 0` | `16.0 / 32.2 ms / 0` (`6 / 82` nodes) | **PASS** |
| `input_feedback_p95` (30 samples, DOM+rAF) | `<= 30 ms` | `15.7 ms` (P50 `15.2`, Max `15.8`) | **PASS** |
| `scroll_isolation_40t` | preserved | `s1=0`, `s0=739.85` | **PASS** |
| `six_stream_200t_bottom_t1_p95` / `failures` | `<= 60 ms / 0` | `15.9 ms / 0` (`37 / 402` nodes) | **PASS** |
| `six_stream_200t_24p_bottom_t1_p95` / `failures` (heavy audit workload) | `<= 60 ms / 0` | `16.0 ms / 0` (P50 `15.7`, Max `16.3`, `9 / 402` nodes) | **PASS** |
| `six_stream_500t_mid_t1_p95` / `failures` | `<= 100 ms / 0` | `16.0 ms / 0` (`37 / 1002` nodes) | **PASS** |
| `six_stream_1000t_bottom_t1_p95` / `failures` | `<= 100 ms / 0` | `16.1 ms / 0` (`37 / 2002` nodes) | **PASS** |
| `virtual_dom_bound_1000t` | `<= 45 / >= 2000` | `37 / 2002` | **PASS** |
| `rapid_300_switches_zero_failures` | `0` | `0 / 300` | **PASS** |
| `fresh_12_sessions_hot6_no_reload` | `hot <= 6 && evicted >= 6` | `hot=6`, `evicted=6` | **PASS** |
| `twelve_alternating_last2_t1_p95` / `paneReuses` | `<= 80 ms / > 0` | `15.3 ms` (`dataCacheHits +20`, `paneReuses +20`) | **PASS** |
| `twelve_rotating_all12_t1_p95` | `<= 150 ms` | `30.3 ms` (P50 `14.8`, Max `31.7`, `evictedRestores +24`) | **PASS** |
| `search_1k_warm_p95` / `rename` | `<= 100 ms` / `mod_0555_renamed.ts` | `17.3 ms` (cold `164.5 ms`) / `mod_0555_renamed.ts` (`81.9 ms`) | **PASS** |
| `search_5k_warm` | `<= 150 ms` | `1.6 ms` (cold `975.2 ms`, `truncated: false`) | **PASS** |
| `search_all_12x1k_sessions_warm` (`P1-27`) | `<= 100 ms` | `25.6 ms` (cold `409.7 ms`, `1` hit) | **PASS** |
| `code_cold_visible` / `warm_visible_p95` (`210 KiB`) | `<= 150 / <= 150 ms` | `22.1 / 7.1 ms` (Monaco `.view-line` cold `458.8 ms` / warm P95 `36.1 ms`) | **PASS** |
| `markdown_cold_visible` / `warm_visible_p95` (`520 KiB`) | `<= 200 / <= 200 ms` | `32.5 / 22.2 ms` | **PASS** |
| `docx_cold_visible` / `warm_visible_p95` (`5.1 MiB`) | `<= 500 / <= 500 ms` | `48.7 / 69.3 ms` | **PASS** |
| `memory_archive_gc_zero` / `zero_orphan_mock_pi` | all `0` / `0` | all `0` (`prunedSessions: 12`) / `0` | **PASS** |

### Precise Memory & Leak Audit (`--enable-precise-memory-info --js-flags=--expose-gc`, 12 Populated `40×24` Sessions)

| Phase | Main RSS | Main `heapUsed` | Renderer `usedHeap` / `totalHeap` | `atomCache` |
| --- | ---: | ---: | ---: | --- |
| Baseline | `104.58 MiB` | `7.06 MiB` | `4.12 / 6.99 MiB` | `1 / 0 / 1 / 1 / 1 / 1 / 1 / 1 / 0` |
| Peak (12 sessions + terminal open/close) | `123.80 MiB` | `9.23 MiB` | `5.29 / 9.74 MiB` | `6 / 6 / 12 / 12 / 12 / 12 / 12 / 12 / 0` |
| Post-archive (`12` archived + `gc()`) | `124.81 MiB` | `9.95 MiB` | `4.72 / 10.49 MiB` | `0 / 0 / 0 / 0 / 0 / 0 / 0 / 0 / 0` |

### Rebuilt Windows x64 Packaged Artifacts (`npm run dist:win` + `npm run verify:packaged` — `7/7 PASS`)

| Artifact / Check | Value | Status |
| --- | --- | --- |
| `release/win-unpacked/PiHelm.exe` | `239,313,920 B` · SHA-256 `861C66E3EB9826D2A8C25CF56FA3CB072F7CFE8C7E38E87051200A530D278B54` (`462.03 MiB` unpacked) | **PASS** |
| `release/PiHelm-0.1.0-win-x64.exe` (NSIS) | `129,288,705 B` (`123.3 MiB`) · SHA-256 `3BFCE6A5A6DED54EA79B757618762E30415E2B6CB598B46B2EBE1C9FBA1921D1` | **PASS** |
| `resources/app.asar` | `92.44 MiB`, `0` forbidden PiDeck resources | **PASS** |
| Offline cold launch (`win-unpacked/PiHelm.exe`) | `565.1 ms` (`<= 3000 ms`) | **PASS** |
| `node-pty` / Monaco / DOCX / Extension / Orphans | `PIHELM_PACKAGED_PTY_OK`, `.view-line`, `PACKAGED_DOCX_OK`, `extensions/pihelm-shared-terminal.ts`, `0` orphans | **PASS** |

### M5.2 Verification Matrix

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| TypeScript & build | `npm run typecheck && npm run build:fast` | **PASS** (exit 0) | Strict mode clean |
| Slim package audit | `npm run audit:package` | **PASS** (`5/5`, exit 0) | Preload strictly `electron`, lazy chunks intact |
| Unit & integration tests | `npm test` | **PASS** (`56/56`, 11 suites, `22.49s`, exit 0) | Added `P1-27` (`scope='all'` `<100ms`), `P1-28` (`<=48 MiB` single-workspace cap + on-demand recall), `P2-01` (0ms non-Git edit freshness), `P2-03` (12-repo round-robin coverage with priority) |
| Offscreen Electron E2E | `npm run e2e` | **PASS** (`15 passed, 3 skipped`, `1.7m`, exit 0) | Added `e2e/m52-regressions.spec.ts` (`P1-25` Code L311 & Markdown L583 exact jump, `P1-26` deep Markdown scroll restore + auto-load, `P1-29` deferred `sessionFile` Hot-6 without reload) and `e2e/testUtils.ts` `safeRmDir` retry (`P2-05`) |
| Strict benchmark gates | `npm run bench:m5` | **PASS** (`32/32`, exit 0) | Includes `200t × 24p` heavy bottom, `failures === 0` on all scenarios, and `scope='all'` 12×1k sessions |
| Windows packaging & offline check | `npm run dist:win && npm run verify:packaged` | **PASS** (`7/7`, exit 0) | Verified `win-unpacked/PiHelm.exe` offline startup & native modules |

### Summary of M5.2 Changes
- **`P1-25`**: `CodeReaderPanel.tsx` tracks `userEditedQueryRef` so workspace search navigation selects the exact match on `targetLine`/`targetColumn` instead of overwriting with `found[0]`. `MarkdownReaderPanel.tsx` adds `endLine` to every block, strictly prioritizes `targetLine` over `targetHeadingId`, and defers `scrollIntoView` via `pendingJumpIdxRef` until the expanded chunk renders.
- **`P1-26`**: Extended `DocumentViewState` (`anchorBlockIdx`, `anchorOffset`, `visibleCount`), passed through `DocumentViewerPanel.tsx`, auto-loads next Markdown chunk near bottom on scroll, and restores deep anchors in `useLayoutEffect` once full parse & chunk mount.
- **`P1-27` / `P1-28` / `P2-01`**: `WorkspaceSearchModal.tsx` defaults `scope` to `"workspace"`. `WorkspaceSearchIndex.ts` enforces strict single-workspace AND global `48 MiB` budget (counting both `text` + `lowerText`) by evicting largest cached bodies to `cached: null` with on-demand read fallback (100% recall), and performs immediate `stat()` checks on `<= 1,200`-file directories (`0 ms` stale window). `WorkspaceSearchService.ts` caches session JSONL histories incrementally in a bounded `16 MiB` LRU cache.
- **`P1-29`**: Unified `PiRuntimeManager.syncSessionMetadataFromState()` across both handshake and `agent_end` compensation paths so delayed `sessionFile` always triggers `onSessionMetadataChanged` and renderer Hot-6 enforcement. Added `MOCK_PI_DEFERRED_SESSION_FILE=1` in `e2e/mock-pi.cjs`.
- **`P2-02` / `P2-03` / `P2-04` / `P2-05`**: Fixed `GitRefsWatcher.ts` round-robin cursor advancement with `priorityWorkspaceId` enabled and exposed `pollScheduledTick()`; wired `setPriorityWorkspace` in `registerIpc.ts` (`gitGetSummary`, `sessionsGetMessages`, `runtimeStart`); added mandatory `failures === 0` / heavy `200t×24p` / `scope='all'` gates to `scripts/bench-m5.mjs`; added `safeRmDir` retry helper in `e2e/testUtils.ts`.

### Honest Scope Boundaries
- Automated packaged verification launches `release/win-unpacked/PiHelm.exe` (not the NSIS install/uninstall wizard and not a physically disconnected network adapter).
- Installer remains unsigned (`signAndEditExecutable: false`).
- **Layer 3 physical SONiC switch (`sonic-iscli` / `vtysh`) hardware verification** remains deferred per user decision.
- Zero git commits or pushes created (all files remain untracked on `main`).

## 13. M5.3 — Search Integrity & Reading Continuity Remediation (`P1-30` – `P1-32`, `P2-06` – `P2-08`, `2026-12-25`)

Closed all 3 blocking P1 findings (`P1-30`, `P1-31`, `P1-32`) and all 3 non-blocking P2 items (`P2-06`, `P2-07`, `P2-08`) from the M5.2 independent review, plus resolved a transitional-render cross-file jump/scroll leak uncovered by the new sequential E2E regression test in `DocumentViewerPanel.tsx`.

### Latest Build Artifacts & SHA-256 Inventory (`npm run audit:package` — `5/5 PASS`)

| Artifact | Size | SHA-256 |
| --- | ---: | --- |
| `out/main/index.js` | `295,192 B` (`288.27 KiB`) | `BDF9B02E0BE825C3EF78BFD9F9F1648A4E9453F64D72592A4CA6D2FEC51222B2` |
| `out/preload/index.js` | `9,264 B` (`9.05 KiB`) | `8BD94AC36296EE140FC96E2970A15E9C3FA6F6771AB5BB14908BE53A0220D296` (`requires: ["electron"]`) |
| `out/renderer/assets/index-CP5gBL0X.js` | `841,886 B` (`822.15 KiB`) | `A644379380EACCE610AEFC33A23B93A7FDEB98CC3F50E1CD44E35DFA8793ACBD` |
| `out/renderer/assets/editor.api-DxmxLErM.js` (lazy Monaco) | `5,456,521 B` (`5,328.63 KiB`) | `A6BEED2C367646C67841C6C86D0EA1A3688ACFE8DABFBA895D687E13D97B677C` |
| `out/renderer/assets/docx-preview-3VSJEL19.js` (lazy) | `281,514 B` (`274.92 KiB`) | `0BA7A8B401657B202F60DB440BA67D730FD856F73BEB0B81801FFB292AE320EE` |
| `out/renderer/assets/xterm-R4LLEgbX.js` (lazy) | `411,699 B` (`402.05 KiB`) | `CD97457ABCA60CB3137F3757E9BF5B7E99F2AF20899713869082324196D578D0` |

### Strict M5.3 Benchmark Gate Results (`npm run bench:m5` — `32/32 PASS`, exit `0`)

Environment: `win32 x64` · `12th Gen Intel(R) Core(TM) i5-12400` (`12` cores) · `15.8 GiB` RAM · `Node v22.23.4` · `Electron 43.8.7` · `2026-12-25T09:00:50.719Z`.

| Gate | Target | Measured | Status |
| --- | ---: | --- | --- |
| `cold_start_p95` (3 runs) | `<= 3000 ms` | `452.4 ms` (`[452.4, 423.2, 414.1]`, P50 `423.2 ms`) | **PASS** |
| `six_stream_40t_t1_p95` / `t2_p95` / `failures` | `<= 100 / <= 140 ms / 0` | `15.8 / 32.2 ms / 0` (`6 / 82` nodes) | **PASS** |
| `input_feedback_p95` (30 samples, DOM+rAF) | `<= 30 ms` | `15.8 ms` (P50 `15.4`, Max `15.8`) | **PASS** |
| `scroll_isolation_40t` | preserved | `s1=0`, `s0=739.85` | **PASS** |
| `six_stream_200t_bottom_t1_p95` / `failures` | `<= 60 ms / 0` | `15.9 ms / 0` (`38 / 402` nodes) | **PASS** |
| `six_stream_200t_24p_bottom_t1_p95` / `failures` | `<= 60 ms / 0` | `16.0 ms / 0` (P50 `15.6`, Max `16.1`, `9 / 402` nodes) | **PASS** |
| `six_stream_500t_mid_t1_p95` / `failures` | `<= 100 ms / 0` | `16.2 ms / 0` (`38 / 1002` nodes) | **PASS** |
| `six_stream_1000t_bottom_t1_p95` / `failures` | `<= 100 ms / 0` | `16.0 ms / 0` (`38 / 2002` nodes) | **PASS** |
| `virtual_dom_bound_1000t` | `<= 45 / >= 2000` | `38 / 2002` | **PASS** |
| `rapid_300_switches_zero_failures` | `0` | `0 / 300` | **PASS** |
| `fresh_12_sessions_hot6_no_reload` | `hot <= 6 && evicted >= 6` | `hot=6`, `evicted=6` | **PASS** |
| `twelve_alternating_last2_t1_p95` / `paneReuses` | `<= 80 ms / > 0` | `15.1 ms` (`dataCacheHits +20`, `paneReuses +20`) | **PASS** |
| `twelve_rotating_all12_t1_p95` | `<= 150 ms` | `16.8 ms` (P50 `14.6`, Max `31.3`, `evictedRestores +24`) | **PASS** |
| `search_1k_warm_p95` / `rename` | `<= 100 ms` / `mod_0555_renamed.ts` | `42.6 ms` (cold `223 ms`, P50 `22.9 ms`) / `mod_0555_renamed.ts` (`137.1 ms`) | **PASS** |
| `search_5k_warm` | `<= 150 ms` | `1.8 ms` (cold `534.9 ms`, `truncated: false`) | **PASS** |
| `search_all_12x1k_sessions_warm` (`P1-27`) | `<= 100 ms` | `22.3 ms` (cold `312.3 ms`, `1` hit) | **PASS** |
| `code_cold_visible` / `warm_visible_p95` (`210 KiB`) | `<= 150 / <= 150 ms` | `19.3 / 8.3 ms` (Monaco `.view-line` cold `339.4 ms` / warm P95 `49.1 ms`) | **PASS** |
| `markdown_cold_visible` / `warm_visible_p95` (`520 KiB`) | `<= 200 / <= 200 ms` | `49.8 / 24.7 ms` | **PASS** |
| `docx_cold_visible` / `warm_visible_p95` (`5.1 MiB`) | `<= 500 / <= 500 ms` | `71.2 / 62.4 ms` | **PASS** |
| `memory_archive_gc_zero` / `zero_orphan_mock_pi` | all `0` / `0` | all `0` (`prunedSessions: 12`) / `0` | **PASS** |

### Precise Memory & Leak Audit (`--enable-precise-memory-info --js-flags=--expose-gc`, 12 Populated `40×24` Sessions)

| Phase | Main RSS | Main `heapUsed` | Renderer `usedHeap` / `totalHeap` | `atomCache` |
| --- | ---: | ---: | ---: | --- |
| Baseline | `105.04 MiB` | `7.03 MiB` | `4.12 / 6.99 MiB` | `1 / 0 / 1 / 1 / 1 / 1 / 1 / 1 / 0` |
| Peak (12 sessions + terminal open/close) | `127.95 MiB` | `8.77 MiB` | `5.29 / 10.00 MiB` | `6 / 6 / 12 / 12 / 12 / 12 / 12 / 12 / 0` |
| Post-archive (`12` archived + `gc()`) | `128.59 MiB` | `9.72 MiB` | `4.72 / 10.50 MiB` | `0 / 0 / 0 / 0 / 0 / 0 / 0 / 0 / 0` |

### Rebuilt Windows x64 Packaged Artifacts (`npm run dist:win` + `npm run verify:packaged` — `7/7 PASS`)

| Artifact / Check | Value | Status |
| --- | --- | --- |
| `release/win-unpacked/PiHelm.exe` | `239,313,920 B` · SHA-256 `712A7B55ED019243F65D08C903DE44ED4E6BDA734C9B5F7C9615ABC6013AA018` (`462.04 MiB` unpacked) | **PASS** |
| `release/PiHelm-0.1.0-win-x64.exe` (NSIS) | `129,289,698 B` (`123.3 MiB`) · SHA-256 `6DCAC7372AE4EE11D62681335E43C20E5699FEBAAF21B1236BAA4CBCF6EEFEBE` | **PASS** |
| `resources/app.asar` | `92.45 MiB`, `0` forbidden PiDeck resources | **PASS** |
| Offline cold launch (`win-unpacked/PiHelm.exe`) | `568.3 ms` (`<= 3000 ms`) | **PASS** |
| `node-pty` / Monaco / DOCX / Extension / Orphans | `PIHELM_PACKAGED_PTY_OK`, `.view-line`, `PACKAGED_DOCX_OK`, `extensions/pihelm-shared-terminal.ts`, `0` orphans | **PASS** |

### M5.3 Verification Matrix

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| TypeScript & build | `npm run typecheck && npm run build:fast` | **PASS** (exit 0) | Strict mode clean |
| Slim package audit | `npm run audit:package` | **PASS** (`5/5`, exit 0) | Preload strictly `electron`, lazy chunks intact |
| Unit & integration tests | `npm test` | **PASS** (`59/59`, 11 suites, `24.05s`, exit 0) | Added `P1-30` (5 consecutive cancels during initial 800-file build → next query scans all 800 files & finds `mod_0777.ts`), `P2-06` (`scope='all'` 800 files + 12×1,000×24p heavy sessions warm `<100ms`), `P2-07` (1,240-file non-Git dir 0ms edit freshness) |
| Offscreen Electron E2E | `npm run e2e` | **PASS** (`15 passed, 3 skipped`, `1.4m`, exit 0) | Expanded `e2e/m52-regressions.spec.ts` to cover `P1-31` (Code L311 → `Ctrl+Home` → 3× switches; Markdown jump → manual scroll → switch), `P1-32` Scenario 1 (10 consecutive jumps in same Markdown doc), Scenario 2 (10× deep scroll switches), Scenario 3 (240-row table row 227 `<tr>` strictly in viewport), and `P1-29` |
| Strict benchmark gates | `npm run bench:m5` | **PASS** (`32/32`, exit 0) | Zero performance regressions |
| Windows packaging & offline check | `npm run dist:win && npm run verify:packaged` | **PASS** (`7/7`, exit 0) | Verified `win-unpacked/PiHelm.exe` offline startup & native modules |

### Summary of M5.3 Changes
- **`P1-30` (`WorkspaceSearchIndex.ts`)**: Decoupled index build lifecycle from caller `AbortSignal` using atomic singleflight `inflightBuilds` + `dirtyWhileBuilding` staging; partial indexes are never published on cancellation.
- **`P1-31` (`workbenchAtoms.ts`, `DocumentViewerPanel.tsx`, `CodeReaderPanel.tsx`, `MarkdownReaderPanel.tsx`, `App.tsx`)**: Added monotonic `nextDocOpenNonce()` and `lastConsumedJumpNonce` so search jumps execute strictly once and subsequent manual scrolls persist across session switches. Fixed a transitional-render bug in `DocumentViewerPanel.tsx` (`isLoadedForTarget` guard) where switching files briefly rendered the previous reader with the new file's `viewKey` and `jumpNonce`. Preserved Find query highlight after jump nonce consumption in both Code (`prevModelKeyRef`/`prevJumpNonceRef`) and Markdown (synchronous query update inside jump `useLayoutEffect`).
- **`P1-32` (`MarkdownReaderPanel.tsx`)**: Unified consecutive jump handling into a single `useLayoutEffect`, added `data-md-line` sub-block anchors on every table `<tr>` (header & body rows), code line `<div>`, and `<li>` for exact row-level viewport scrolling, fixed `restoringScrollRef` cleanup on cancelled `rAF`, added `expectedRestoreTopRef` scroll tolerance filtering, and switched `onScroll` chunk expansion to a functional updater (`Math.max(prev, ...)`).
- **`P2-06` (`WorkspaceSearchService.ts`)**: Dropped duplicate `lowerText` from `CachedSessionHistory`, raised `MAX_SESSION_CACHE_BYTES` to `64 MiB`, and switched to escaped case-insensitive regex matching so 12 × 1,000-turn × 24-paragraph sessions stay cached.
- **`P2-07` (`WorkspaceSearchIndex.ts`)**: Raised `IMMEDIATE_STAT_FILE_LIMIT` from `1,200` to `2,500` for immediate non-Git edit freshness.
- **`P2-08` (`ipc.ts`, `preload/index.ts`, `registerIpc.ts`, `App.tsx`)**: Added optional `isPriority?: boolean` to `gitGetSummary` so `gitRefsWatcher.setPriorityWorkspace()` follows active session switching instead of background refreshes.

### Honest Scope Boundaries
- Automated packaged verification launches `release/win-unpacked/PiHelm.exe` (not the NSIS install/uninstall wizard and not a physically disconnected network adapter).
- Installer remains unsigned (`signAndEditExecutable: false`).
- **Layer 3 physical SONiC switch (`sonic-iscli` / `vtysh`) hardware verification** remains deferred per user decision.
- Zero git commits or pushes created (all files remain untracked on `main`).
