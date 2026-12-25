# Third-Party Notices

PiHelm is an independent local-first multi-agent engineering workbench derived in part from PiDeck and informed by several open-source projects. This file tracks source provenance, license status, and reuse boundaries.

## Migrated / Adapted Source Baseline

| Project | Repository / Commit | License | Status in PiHelm |
| --- | --- | --- | --- |
| PiDeck | `https://github.com/XRXKA/PiDeck` · commit `da612db88bde10a19e1c1bd386109ff1d65f1237` | MIT (`Copyright (c) 2026 PiDeck contributors`) | Selected modules adapted cleanly (NDJSON line pump & guards, `PiRpcClient`, Windows `.cmd` shim resolution, ANSI stripping, version-scoped single-instance lock design). Full MIT text preserved in [LICENSE](LICENSE). |

## Design Reference Only (No Source Code Copied in M0/M1)

The projects below were inspected as architecture and behavior references only during M0/M1. No source files were copied from them into PiHelm.

| Project | Reference Commit | Root License Found | Reference Scope | Action Required Before Any Future Reuse |
| --- | --- | --- | --- | --- |
| Orca | `90b33338084` | `LICENSE` | Per-task workspaces, async creation, bounded diff cache | Verify exact file headers & license text |
| Pi | `a6f957f279` | `LICENSE` | `rpc-mode.ts` / `rpc-types.ts` stdio JSONL protocol semantics | Runtime CLI dependency only; do not vendor |
| PiBot | `c178e8f5` | `LICENSE` | Task/member/worktree/branch re-validation concepts | Verify license & attribution before any copy |
| OriaSSH | `6493288` | `LICENSE` | Shared terminal grant, draft staging, execute, takeover, password-prompt pause behavior | M0 prototype implemented independently in TypeScript; verify license before copying any Rust/TS code |
| VS Code | `b9b1acda51a` | `LICENSE.txt`, `cglicenses.json` | Session change sets, cancellable streaming search concepts | Verify license & third-party notices |
| **EasyGit** | `ce1df7c` | **None found at repo root** | Diff block navigation concepts | **Do not copy source code.** Re-implement independently from public behavior unless license is confirmed |
| Markra | `cc5c79c0` | `LICENSE` | Debounced search, per-file hit limits, doc-local vs workspace search separation | Verify license (including any embedded Markra copy in PiDeck) before M4 |
| Winc | `7900805e7` | `LICENSE` | Parked view state, DOCX text/layout separation | Verify license before M4 |
| Reman | `2c17ce5` | `LICENSE` | Future Bot timeline concepts (not in v1) | Verify license before M6 |
| oppi | `94b1db2` | `LICENSE` | Future Pi extension ideas (not in v1) | Verify license before any reuse |

## Installed M4 Runtime Dependencies (All MIT)

| Package | Version | License | Purpose |
| --- | --- | --- | --- |
| `monaco-editor` | `0.58.0` | MIT | Lazy-loaded read-only code reader with on-demand language tokenization |
| `docx-preview` | `0.4.1` | MIT | Lazy-loaded read-only Word `.docx` layout preview |
| `jszip` | `3.10.1` | MIT | Peer dependency of `docx-preview` |
| `fflate` | `0.8.3` | MIT | Bounded, zip-slip-guarded `.docx` XML extraction in main process |
| `ignore` | `5.3.2` | MIT | `.gitignore` matching for workspace file listing and search |

## Installed M5.1 Packaging Dev Dependencies

| Package | Version | License | Purpose |
| --- | --- | --- | --- |
| `electron-builder` | `^26.18.0` | MIT | Windows x64 unpacked directory & NSIS installer packaging |

## Excluded PiDeck Dependencies & Assets

PiHelm explicitly does **not** inherit DSH (`@deepseek-ai/dsh*`), ACP (`@agentclientprotocol/sdk`), Feishu SDK (`@larksuiteoapi/node-sdk`), cloud storage/WebDAV SDKs, DOCX full editor packages (`@docx-editor.dev/*`), desktop pet assets, audio/voice modules, mobile Capacitor app, or bundled prompt databases (`xueprompts.db`).
