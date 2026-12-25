# PiHelm

**PiHelm v0.1.0** 是面向 Windows 桌面的本地优先 Pi 多 Agent 工程工作台。每个任务拥有独立工作目录、累计可审查的 Git 变更、可见且可接管的共享 SSH 终端，以及统一只读的代码 / Markdown / Word 文档阅读与增量全文搜索。

项目源自 PiDeck，独立维护与演进（独立应用标识 `com.xrxka.pihelm`、协议 `pihelm://`、隔离的 `userData` 目录），严格保留 Pi 原生 RPC 与 JSONL 会话语义。

---

## 核心能力（M0–M5.3 已实现）

### 1. 多会话原生 Pi 运行时
- 通过 `PiRuntimeManager` / `PiRpcClient` 直接驱动原生 `pi` CLI 的 JSONL RPC（Windows 兼容 shim），支持多工作区并发运行。
- **代次隔离与生命周期联动**：任务停止、重启、中止、归档会同步吊销旧运行实例与终端授权，归档任务禁止被宿主接口隐式重启。
- **只读任务权限收缩**：`read_only` 任务不仅绕过工作区写入占用检查，还会收缩 Pi 内置工具与终端执行授权。
- **会话持久化与恢复**：自动记录并恢复 JSONL 会话历史，重启或重载后默认恢复上次选中的未归档任务及各自滚动锚点。

### 2. 独立工作区与累计 Git 审查
- **隔离策略**：针对 `ason-cli` / `ext-docs` 等仓库强制执行独立 Clone 策略；其他仓库支持独立 Git worktree。
- **并发写与分支守卫**：每个工作区仅允许一个写入任务（支持多个只读任务并行）；检测到工作区分支变化时阻止启动 Pi。
- **累计 Diff 审查**：记录任务起始 HEAD 与初始脏文件清单（`pre-existing` 标记），统一区分 `Unstaged`、`Staged` 和 `Committed` 变更；已打开的 `DiffViewerPanel` 随文件内容版本变化自动刷新。
- **安全清理（Fail-Closed）**：清理独立 Clone 前强制校验基线提交、未合并本地分支、stash、隐藏未跟踪文件以及仓库身份；任一检查失败即拒绝删除；存在被忽略文件时列出范围供人工确认。
- **有界异步监听**：`GitRefsWatcher` 对初始扫描、轮询与手动刷新统一施加并发上限（默认 2），支持活跃工作区优先调度。

### 3. 可见共享 SSH 终端与真实 Pi 工具接入
- 基于 `node-pty` + OpenSSH + 按需加载 `xterm.js`，界面显示、键盘输入、快捷命令、回放与尺寸调整共用统一的 `terminalId + connectionEpoch` 目标，快捷输入按终端和连接代次独立隔离。
- **真实 Pi 扩展**：内置并随安装包分发的 `resources/extensions/pihelm-shared-terminal.ts`，向 Pi 暴露 `terminal_list` / `terminal_read` / `terminal_stage_draft` / `terminal_execute`，打通「读取上下文 → 生成草稿 → 人工审批 → 同一 PTY 执行 → 读取结果」闭环。
- **审批与撤销**：审批框支持多行命令完整预览与 `commandDigest` 校验，空草稿禁止批准；在 Agent 中止/重启/退出、任务归档、审批超时、SSH 断线/重连、人工接管时统一作废待执行草稿并撤销授权。
- **流式脱敏与私密输入状态机**：`TerminalRedactor` 持续维护流式解析状态（跨块字段、PEM 私钥、密码延迟回显及分页标记 `--More--`），密码提示出现时即时显示并掩码输入，Agent 读取不会破坏脱敏缓冲。
- **统一设备写入锁与审计日志**：`TerminalDeviceCoordinator` 使用统一的 `ResolvedSshTarget`（OpenSSH 解析后的真实主机/端口/账号）对多 Agent 并发写同一设备实施互斥；按连接代次独立记录 `.log` / `.jsonl` 审计日志与回放缓冲。

### 4. 统一只读文档阅读与增量全文搜索
- **代码阅读器（`CodeReaderPanel`）**：首屏先渲染轻量只读预览，再复用单一懒加载 Monaco 实例（16 个 Model LRU 缓存），支持精确行/列跳转与文档内高亮。
- **Markdown 阅读器（`MarkdownReaderPanel`）**：纯 React 安全渲染（无 `dangerouslySetInnerHTML`，阻止远程图片），提供大纲目录、大文档分块与滚动自动加载；支持代码块逐行、表格 `<tr>` 及列表项 `<li>` 的精确行级定位（`data-md-line`），以及跨会话深度阅读锚点恢复。
- **Word 阅读器（`DocxReaderPanel`）**：`.docx` 提供跨样式合并的快速文本阅读与按需 `docx-preview` 版式预览；旧版 `.doc` 提供系统默认程序打开回退。
- **快速打开与取消式全文搜索**：支持 `Ctrl+P`（Quick Open）与 `Ctrl+Shift+F`（默认范围 `workspace`，可选 `sessions` / `all`）。`WorkspaceSearchIndex` 采用原子化 singleflight 构建（取消搜索绝不发布残缺索引），单工作区及全局正文缓存严格限制 `48 MiB`（超限文件按需读取保证 100% 召回），`<= 2,500` 文件的非 Git 目录支持 `0 ms` 即时编辑新鲜度；会话历史采用 `64 MiB` 轻量 LRU 缓存。
- **一次性跳转语义**：搜索跳转通过单调 `openNonce` 与 `lastConsumedJumpNonce` 消费一次，后续手动滚动在会话切换时完整保留，同时防止切换文件首帧时旧阅读器误吞新文件的跳转与滚动状态。

### 5. 性能与生命周期治理
- **长会话虚拟列表**：`SessionPane` 采用动态高度测量、可视窗口渲染与 `pane` 真实复用，200–1,000 轮并发流式会话切换保持约一帧（`~16 ms`），DOM 节点数严格有界。
- **Hot-6 LRU 缓存与归档 GC**：渲染进程基于 Jotai 按会话隔离状态，最多常驻 6 个热会话，超出自动淘汰并可在切回时从磁盘恢复；握手或 `agent_end` 延迟落盘的 `sessionFile` 均会触发预算检查；归档任务同步回收全部 Atom、高度缓存与文档视图状态。

---

## 目录结构

```text
PiHelm/
├── src/
│   ├── main/                 # Electron 主进程
│   │   ├── pi/               # 原生 Pi 查找、RPC 客户端、运行时管理与 Windows shim
│   │   ├── workspaces/       # 工作区策略、独立 Clone/Worktree 准备与安全清理
│   │   ├── git/              # 有界异步监听、状态解析与累计 Diff 审查服务
│   │   ├── terminal/         # PTY 传输、授权、审批、流式脱敏、审计日志、回放与设备互斥锁
│   │   ├── documents/        # 文件服务、DOCX 解析、增量全文索引与搜索服务
│   │   ├── sessions/         # 会话存储与 JSONL 历史读取
│   │   ├── settings/         # 设置持久化
│   │   └── ipc/              # 类型化 IPC 注册与校验
│   ├── preload/              # 严格隔离预加载脚本（仅依赖 electron）
│   ├── renderer/             # React + Jotai + Tailwind UI（懒加载 Monaco / docx-preview / xterm）
│   │   └── src/
│   │       ├── atoms/        # 按会话隔离的状态、Hot-6 淘汰与阅读锚点
│   │       └── components/   # 会话面板、文档阅读器、Git 审查、共享终端与搜索弹窗
│   └── shared/               # 跨进程类型、IPC Schema、工作区策略与终端协议
├── resources/extensions/     # 随应用分发的 Pi 共享终端扩展（pihelm-shared-terminal.ts）
├── scripts/                  # 精简包审计、严格性能门禁与打包态离线验证脚本
├── tests/                    # 单元与集成测试（含真实 Pi / SSH 冒烟脚本）
├── e2e/                      # Playwright 离屏 Electron E2E 与 mock 进程
└── docs/                     # 架构迁移方案、宿主机边界、协议可行性与完整验收基线报告
```

---

## 快速开始

### 环境要求
- **操作系统**：Windows 10 / 11 x64
- **运行时**：Node.js 22+、npm
- **可选依赖**（真实联调使用）：本机 `pi` CLI、OpenSSH 客户端

### 常用命令

```bash
# 安装依赖
npm install

# 开发模式
npm run dev

# 类型检查与构建
npm run typecheck
npm run build        # tsc --noEmit && electron-vite build
npm run build:fast   # 仅构建

# 自动化测试
npm test             # 单元与集成测试
npm run e2e          # Playwright 离屏 Electron E2E
npm run verify       # typecheck + test + test:e2e

# 精简包审计与性能门禁
npm run audit:package
npm run bench:m5

# Windows x64 打包与离线验证
npm run pack:win         # 生成 release/win-unpacked
npm run dist:win         # 生成 NSIS 安装包与 win-unpacked
npm run verify:packaged  # 离线启动、node-pty、Monaco、DOCX 与扩展加载验证
```

真实环境冒烟脚本（需按需配置目标环境）：`npm run test:real-pi`、`npm run test:real-ssh-vm58`、`npm run test:real-pi-ssh`。

---

## v0.1.0（M5.3）验证与性能基线

完整记录见 [docs/baseline-report.md](docs/baseline-report.md) 第 13 节。

| 验证项目 | 结果 | 关键实测 |
| --- | --- | --- |
| 类型检查与精简包审计 | **PASS（5/5）** | `out/preload/index.js` 仅 `require("electron")`，无禁用依赖/标识，Monaco / `docx-preview` / `xterm` 独立懒加载 |
| 单元与集成测试 | **PASS（59/59）** | 11 个套件全通过，覆盖隔离、Git 守卫、终端权限/脱敏、原子索引构建、`48 MiB` 预算与 `0 ms` 非 Git 编辑刷新 |
| 离屏 Electron E2E | **PASS（15 passed, 3 skipped）** | 覆盖双工作区 Git、固定终端防误发、密码提示、一次性跳转、10 次连续 Markdown 跳转、10 次深滚切换与 240 行表格精确入视口 |
| 严格性能门禁（`bench:m5`） | **PASS（32/32）** | 冷启动 P95 `452.4 ms`；6 路并发 `200t×24p` 与 `1,000t` 底部切换 T1 P95 `16.0 ms`（最多挂载 `38 / 2,002`）；输入反馈 P95 `15.8 ms` |
| 搜索与阅读首屏 | **PASS** | `1k` 文件热搜索 P95 `42.6 ms`、`5k` 文件 `1.8 ms`、`scope=all`（`12×1k` 会话）`22.3 ms`；代码冷开首屏 `19.3 ms`、Markdown `49.8 ms`、DOCX `71.2 ms` |
| Windows x64 打包离线验证 | **PASS（7/7）** | 安装包 `123.3 MiB`，`win-unpacked/PiHelm.exe` 离线冷启动 `568.3 ms`，`node-pty` / Monaco / DOCX / 扩展正常，`0` 残留进程 |

---

## 已知边界与后续计划

- **Layer 3 真实 SONiC 交换机验证暂缓**：`sonic-iscli` / `vtysh` 真机接管验收按计划延后，当前真实联调已覆盖 Linux VM58 SSH（Layer 1 与 Layer 2 桌面人工审批）。
- **打包态验证范围**：自动化 `verify:packaged` 验证 `release/win-unpacked/PiHelm.exe`，尚未自动验证 NSIS 安装/卸载向导、物理断网与代码签名（当前为未签名本地构建）。
- **M6 Bot 调度**：后续按独立阶段推进，复用现有会话、工作区隔离、Git 审查与终端控制能力。

---

## 相关文档与许可

- [架构与迁移方案](docs/pihelm-architecture-and-migration.md)
- [验收与性能基线报告](docs/baseline-report.md)
- [宿主机边界说明](docs/host-boundaries.md)
- [源码迁移清单](docs/migration-manifest.md)
- [共享终端协议可行性说明](docs/shared-terminal-protocol-feasibility.md)
- [GitHub 仓库](https://github.com/XRXKA/PiHelm)
- 许可协议：[LICENSE](LICENSE)（MIT） · 第三方声明：[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
