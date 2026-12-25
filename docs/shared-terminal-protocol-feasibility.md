# Shared Terminal Protocol Feasibility (M0)

> Status: M0 prototype verified on local mock stream & mock Pi stdio RPC · **Real SSH / `node-pty` device control is NOT claimed yet (planned for M3).**

## 1. Upstream Pi RPC Inspection (`a6f957f279`)

Inspected upstream Pi `packages/coding-agent/src/modes/rpc/rpc-mode.ts` and `rpc-types.ts`:

- Upstream Pi's RPC mode communicates strictly over JSONL on `stdin`/`stdout`.
- `extension_ui_request` supports `input(title, placeholder, opts)` with:
  - unique request `id` (`crypto.randomUUID()`)
  - `opts.signal` (`AbortSignal`) cancellation hook that clears pending state cleanly
  - `opts.timeout` timer cleanup
- The host replies on the **same** stdio stream with `{ type: "extension_ui_response", id, value }` or `{ type: "extension_ui_response", id, cancelled: true }`.
- This is the exact same upstream mechanism already proven by PiDeck's `pi-deck-ask-question.ts` extension.

## 2. Chosen M0 Protocol Envelope

- Constant: `PIHELM_TERMINAL_ENVELOPE_KEY = "__piHelmTerminalRequest"` (`src/shared/terminalProtocol.ts`).
- No upstream Pi fork is required and no secondary HTTP/WS/IPC control bridge is introduced.
- Operations are strictly enumerated: `status`, `read`, `stage_draft`, `execute`, `request_input`.
- Every request carries `{ terminalId, connectionEpoch }` and is verified by the host against:
  1. caller `{ sessionId, agentId, runtimeGeneration }`
  2. active single-writer controller (`"agent"` vs `"human"`)
  3. grant scope (`observe` / `stage_draft` / `execute`)
  4. single-use approval token bound to `draftId + commandDigest` (invalidated on human edit or takeover)
  5. `waitingHumanInput` (password/private input pause) and `logHealthy` (disk/queue status)

## 3. Dual-Format Logging & Safety Properties Prototyped

`src/main/terminal/SharedTerminalSession.ts` implements:

- Single-writer control lock with instant `takeoverByHuman()` clearing unsent drafts/approvals while preserving the live stream.
- `reconnect()` incrementing `connectionEpoch`, revoking all prior grants/tokens, and never auto-replaying commands.
- SGR-stripped password/passphrase prompt detection that pauses model output forwarding and suppresses secret echo logging.
- Cross-chunk secret redaction before output enters model reads or logs (raw stream remains untouched for UI).
- Dual-format logs (`.log` human-readable + `.jsonl` structured) under `<logRoot>/<YYYY-MM-DD>/<taskId>/<hostAlias>_<terminalId>_<epoch>.{log,jsonl}` with timezone ISO timestamps, `exitCode: null` when unknown (never fabricated `0`), size rotation (default 20 MiB), and gap recording + write pause on sink errors.

## 4. Known Limitations & Remaining Work for M3

- **Not yet wired to real `node-pty` + OpenSSH or SONiC devices.**
- M0 uses Node's `child_process` duplex stdio stream against a local mock interactive CLI to verify protocol semantics, takeover, redaction, and logging.
- M3 must validate:
  - Lazy `node-pty` ConPTY behavior on Windows with OpenSSH (`ssh`).
  - Real `sonic-iscli` / `vtysh` prompts, terminal resize/control sequences, pagination keys, and host-key verification.
  - Multi-connection write coordination by canonical host identity (alias deduplication).
  - Full xterm.js rendering in the bottom dock with visual controller indicator.
  - Verification with a real Pi CLI process loading `resources/extensions/pihelm-shared-terminal.ts` (if `pi` CLI is installed and authorized).
- Also note: `ctx.ui.input` handles one dialog at a time in upstream Pi RPC. If an agent concurrently invokes `ask_question` and a terminal tool, Pi serializes them or the host queues/aborts cleanly — M3 should test concurrent prompt/terminal calls under real Pi.
