# PiHelm Host Boundaries

> Status: Active (M0/M1) · Updated 2026-12-25

## 1. Responsibility Split

| Layer | Owns | Must Never Do |
| --- | --- | --- |
| **Pi runtime (external CLI)** | LLM reasoning, tool execution, native JSONL session files, provider auth credentials (`auth.json`) | Direct access to Electron IPC, host credentials, unapproved terminal writes, or UI rendering |
| **PiHelm main process** | Workspace registration & canonical path verification, `sessionId + agentId + runtimeGeneration` fencing, IPC validation (Zod), read-only Git inspection (M2), document indexing (M4), shared terminal single-writer authority & dual-format logging (M0/M3) | Rewrite/migrate PiDeck data (`%APPDATA%/PiDeck` / `pi-desktop`), silently fall back to another workspace/main repo when a bound root is missing, auto-replay commands across terminal reconnects, or expose raw shell/IPC bridges to models |
| **PiHelm preload** | Narrow typed `window.pihelm` API via `contextBridge` (`contextIsolation: true`, `sandbox: true`) | Expose `ipcRenderer`, Node APIs, filesystem handles, or secret values to renderer |
| **PiHelm renderer** | Task/session presentation, drafts, UI focus, display of terminal output and diffs | Infer operation target workspace/terminal from currently focused UI tab (always pass explicit stable IDs) |

## 2. Hard Exclusions

The following backends and capabilities are prohibited from being mounted, imported, or auto-started in PiHelm:

- DSH backend (`@deepseek-ai/dsh*`)
- ACP / Codex backends (`@agentclientprotocol/sdk`)
- CUA desktop input injection & built-in browser agent
- General-purpose HTTP/WS/IPC control bridges
- Remote Node runner / SFTP dual-pane / VNC / port-forwarding topology
- Pet, voice, selection floater, image/video generation, mobile/web relay, cloud sync, Feishu/WeChat bridges, plugin marketplace, announcement feeds, PiDeck auto-updater

## 3. Data & Identity Isolation

- App name: `PiHelm` · Package: `pihelm` · App ID: `com.xrxka.pihelm` · Protocol scheme: `pihelm`
- User data directory resolution (`src/main/appIdentity.ts`):
  1. `PIHELM_USER_DATA_DIR` (explicit override, used by E2E and isolated runs)
  2. `<appData>/PiHelm-dev` (unpackaged development)
  3. `<appData>/PiHelm` (packaged app)
- Safety assertion: resolved `userData` must never target `PiDeck`, `PiDeck-dev`, `PiDeck-channel-dev`, or `pi-desktop`.
- Version-scoped single-instance lock lives inside `<userData>/instance-locks/<version>.lock`.

## 4. Bounded Pi Extension ↔ Host Protocols

Only two bounded request/response envelopes may cross the existing Pi stdio JSONL RPC link via `extension_ui_request` / `extension_ui_response`. **No secondary sidecar channel or general control bridge is introduced.**

### 4.1 Ask / Approval (`select` / `confirm` / `input`)
- Pi emits standard `extension_ui_request` with `id`, `method`, prompt fields.
- `PiRuntimeManager` tracks pending requests per `(sessionId, agentId, runtimeGeneration)`.
- Responses are rejected if `runtimeGeneration` does not match the live instance.
- `abort` or `stop` immediately cancels all pending UI requests for that instance and sends cancellation replies so Pi never deadlocks.

### 4.2 Shared Terminal Request (`__piHelmTerminalRequest`)
- Constant: `PIHELM_TERMINAL_ENVELOPE_KEY = "__piHelmTerminalRequest"` (`src/shared/terminalProtocol.ts`).
- Transport: `ctx.ui.input(prompt, JSON.stringify({ [PIHELM_TERMINAL_ENVELOPE_KEY]: request }), { signal, timeout })`.
- Allowed operations only: `status`, `read`, `stage_draft`, `execute`, `request_input`.
- Host validates:
  1. Caller identity (`sessionId`, `agentId`, `runtimeGeneration`) matches active runtime and active terminal grant.
  2. `terminalId` and `connectionEpoch` match the live terminal connection (`stale_epoch` otherwise).
  3. Scope permission (`observe` / `stage_draft` / `execute`).
  4. For `execute`: valid human approval token bound to exact `terminalId + connectionEpoch + draftId + commandDigest` (invalidated immediately if human edits draft or takes over).
  5. Terminal is not in `waiting_human_input` (password / private input pause) and logging is healthy (not paused due to disk failure).
- Pi side extension (`resources/extensions/pihelm-shared-terminal.ts`) is self-contained (zero imports from PiHelm bundled output).

## 5. Logging & Secret Redaction Boundary

- Shared terminal logs are stored under `<userData>/log/<YYYY-MM-DD>/<taskId>/<hostAlias>_<terminalId>_<epoch>.{log,jsonl}`.
- Never write terminal logs into project Git directories.
- Dispatch to logger happens before replay buffer eviction.
- Model-facing output and log streams strip ANSI/control sequences and apply cross-chunk secret redaction (passwords, bearer tokens, private keys, API keys).
- During detected password / private input prompts, agent output forwarding pauses and only start/end metadata is logged.
- Missing exit codes are recorded as `exitCode: null` (never fabricated as `0`).
