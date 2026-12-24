# 04-412 桌面端内置 CLI 兜底与桌面运行时生命周期（OpenCode / DSH）

> 本文件是 [引擎适配层](04-12-engine-layer.md) 解析与升级子域的独立分篇（04-12 已达体量棘轮上限，禁止继续追加）。
> 相关契约：437（原生形态一律委托厂商更新器）、652（CLI spawn 边界）。

## 1. 背景与目标

既有的引擎 CLI 解析链只认三种来源：npm 全局安装、官方安装脚本的原生落点、PATH（含安全 shim 解包）。两类真实环境会踩空：

- 用户只装了 **OpenCode 桌面端**（或 **DeepSeek Harness 桌面端**），没有独立 CLI。此时解析落到裸命令 `opencode` / `dsh`，在主进程（Electron 未继承登录 shell 的 PATH）下直接表现为「未安装」。
- 这两家的桌面安装目录里还带着**与 CLI 同名**的 GUI 启动器（Windows `opencode.exe` / macOS `OpenCode.app/Contents/MacOS/OpenCode`）。按 PATH 命中它会拉起一个桌面窗口，而不是一个可通信的 CLI 进程。

目标是：**独立 CLI 始终优先，桌面端内置 sidecar 只作最后兜底**；同时保证两件事不被破坏——① 升级链路绝不代管桌面安装包内的二进制；② DSH 的桌面运行时不会因为本程序常驻而阻塞桌面客户端自身的自动更新。

## 2. 统一安装形态：`bundled`

`src/main/engine/cliInstallType.ts` 在 `npm` / `npm-external` / `native` / `path` 之外新增第五形态 `bundled`（由宿主桌面客户端内置管理的 sidecar CLI，本程序只读复用）。

- 各 resolver 只负责把来源标成 `bundled`，编排层按形态分流，不写引擎名 `if`。
- `src/main/engine/cliUpdatePlan.ts`：`bundled` → `state: 'unmanaged'`、`channel: 'unknown'`、`reason` 明确「由桌面客户端内置管理，本程序不代为升级」；不查 registry、不生成升级命令、不给回滚目标。`channel` 刻意不写 `native`，避免与契约 437（原生形态须委托厂商更新器）冲突。
- 因此桌面包内更新、桌面端替换 sidecar 的重装窗口期，本程序的升级面板只会显示「托管中」，不会提供升级按钮。

## 3. OpenCode：`opencode-cli` 兜底

解析顺序（`src/main/engine/opencode/resolveOpencode.ts`）：显式配置 → npm 全局（`@opencode/cli` 优先、回退 `opencode-ai`，多根取版本最高）→ 官方安装脚本原生落点 → PATH 真实入口 / 安全 shim → **桌面端内置 sidecar 兜底**。

桌面落点（`desktopCliCandidates`，仅作兜底，不写入 PATH、不扫描带版本号的更新暂存目录）：

| 平台 | sidecar 路径 |
|---|---|
| macOS | `/Applications/OpenCode.app/Contents/Resources/opencode-cli`、`~/Applications/...` |
| Windows | `%LOCALAPPDATA%\Programs\{OpenCode,ai.opencode.desktop,@opencodedesktop}\opencode-cli.exe` 与 `resources\opencode-cli.exe`，以及 `Program Files` / `Program Files (x86)` 同结构 |
| Linux | `/usr/share/opencode/opencode-cli`、`/opt/OpenCode/resources/opencode-cli` |

关键判定：

- **GUI 启动器识别**（`openCodeDesktopCompanion`）按 **realpath** 判（`companionForCandidate`），避免 `/usr/bin/opencode -> /opt/standalone/opencode` 被原始路径误杀、或指向 `/opt/OpenCode/opencode` 时选错 sidecar。命中 GUI 时**只记录伴生路径、不执行**；Windows 任一已知安装目录命中即视为 GUI（更新途中 sidecar 暂缺也不拉起窗口），其他位置要求伴生 sidecar 存在且可执行（POSIX 需 `X_OK`）。
- **不遮蔽独立 CLI**：PATH 扫描改走 `findCommandOnPath(..., accept)`，命中 GUI 启动器或 `opencode-cli` 时延迟记录并继续向后扫；一旦记录过 GUI，跳过后续相对 PATH 条目（防止从 cwd 误启同名文件）。
- **部分安装 / 更新窗口期绝不回退裸 `opencode`**：返回伴生路径 + `installType: 'bundled'`、label 标注 `(OpenCode Desktop CLI missing)`，快照 `installed: false` 且不写 `cliPath`，避免「设置页说装了、会话却失败」。
- 判定真源是 `isDesktopBundledOpencodeCli`：basename `opencode-cli` / `opencode-cli.exe`，或 `.app/Contents/Resources/opencode-cli`、`/usr/share/opencode/opencode-cli`、`/opt/OpenCode/resources/opencode-cli`（对齐参考项目 TaroBird `cli-updates.ts` 的口径）。
- `src/main/engine/opencode/OpencodeServerHost.ts`：`bundled` 启动 `error` 时给专用文案（提示等待桌面端更新完成或另装独立 CLI），不再误导用户去跑 `npm i -g @opencode/cli`。

## 4. DSH：DeepSeek Harness 桌面端运行时兜底（Windows）

官方布局：`<安装根>\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`，是一个 5 行模板 shim（`@echo off` / `setlocal DisableDelayedExpansion` / `set "ELECTRON_RUN_AS_NODE=1"` / 用 `DeepSeek Harness.exe --expose-internals "<app.asar>\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*` / `exit /b %errorlevel%`）。

`src/main/engine/dsh/resolveDsh.ts` 的处理：

- **不是「执行 shim」而是「跳过 cmd.exe 直启」**：核验官方模板（basename + ≤16 KiB 有界读取 + 正文逐字匹配）与 companion（`DeepSeek Harness.exe`、`app.asar` 均为常规文件）后，直接构造 `exe --expose-internals <entry>`、注入 `ELECTRON_RUN_AS_NODE=1`、`shell: false`，保留原生管道与参数边界（含空格/`&` 参数）。
- **顺序**：显式配置 → 源码树 → PATH（官方模板 shim 先暂存、不遮蔽后序独立 CLI）→ `%APPDATA%\npm\dsh.cmd`（独立 CLI 优先，即使 Electron 未继承 npm 目录的 PATH）→ `%LOCALAPPDATA%\Programs` / `Program Files` / `Program Files (x86)` 桌面候选 → 裸 `dsh`。
- **未来布局**：模板变了但目录布局 + companion 完整时，兜底为执行官方 shim 并同样标 `bundled`；companion 缺失（安装/更新窗口期）直接跳过，**不当成独立 CLI**。
- **显式裸命令同口径**：`cliPath` 写 `dsh` / `dsh.cmd`（含 `%VAR%` 展开后）时同样延迟桌面 shim 到独立 CLI 之后；显式**完整路径**仍完全信任用户。
- **升级链路**：`resolveDshCliForUpdate` 对官方模板（即便 companion 缺失）与桌面形态一律返回 `bundled`，绝不从 shim 行误提取桌面包名去跑 npm 升级；`dsh` 无 selfUpdater，更新解析不产生 `shell: true`。
- **版本闸口来源标注**：`assertDshProtocolVersion` 报错时点名来源为「DeepSeek Harness 桌面端（<shim>）」，而不是含糊的 `PATH`。

## 5. 桌面运行时生命周期：租约 + 空闲释放

桌面端自动更新器要替换 `exe` / `app.asar`，需要目标进程退出（参考项目实测等待窗口约 10s）。DSH 宿主因此在 `src/main/engine/dsh/DshServerHost.ts` 里做了两端约束：

- `DESKTOP_IDLE_RELEASE_MS = 4_000`：**仅当**本次进程是 `bundled` 形态、已就绪、非启动中、无活动租约、无不含订阅者（follow 台账为空）时，才在 4s 后 `stop()` 自身。
- `acquireDesktopHold()`：引用计数租约（幂等释放）。`DshAdapter.createSession()` 与 `ensureLiveInner()`（跨代恢复）全程持租约，`DshCatalogService.get()` 在 `ensure` + 拉目录在途期间持租约，订阅者注册时清计时器——保证「启动/恢复/目录在途」不会被空闲释放打断。
- 释放后不「复活」：`DshCatalogService.scheduleRefresh` 在去抖回调里复核 `host.running === false` 或 `host.gen !== signalGen` 就丢弃滞后信号，避免桌面进程刚被释放又被目录失效信号唤醒。
- `stop()` 先置 `retiring` 再 `reset()`，`finally` 里才 `retire(child)`，防止退出回调与主动停机交错时出现半清理态。

## 6. 探测与指纹：共享件收口

`src/main/platform/cliExecutable.ts` 新增共享能力（两个引擎共用，避免各写一遍）：

- `findCommandOnPath(command, opts, accept)`：PATH 扫描带候选过滤（原 `resolveCommandOnPath` 变成不传 `accept` 的薄封装）。
- `isExecutableFile` / `resolveCliRealpath`：存在性 + 可执行位 + 安全 realpath。
- `readCliFileBounded`：`openSync` + `fstatSync` + 有界 `readSync`（上限 +1 字节判超限），拒绝 0 字节/超限/非法上限，避免 stat 与 read 之间的 TOCTOU 膨胀。
- `withNoAsarForPath`：**仅对 `.asar` 归档本体**临时置 `process.noAsar = true`（`try/finally` 复原），修复 Electron 主进程把归档 stat 成目录、并对 `.asar` 子路径永久缓存归档句柄的问题。

`src/main/engine/cliVersionProbe.ts` 的安全加固：

- `statFileIdentity` / `binaryStatFingerprint`：命中 `.asar/...` 子路径直接返回 `undefined`（归档身份由调用方 stat 外层 `.asar` 文件），避免永久泄漏归档 fd 且拿到假 `mtimeMs`。
- 新增可选 `resolvedCacheKey`：异步探测「入队键」与「实际解析出的 spawn spec」不一致时，结果仍返回给本次调用方，但**不写回旧键缓存**并立即移出 `inFlight`（防 TOCTOU 缓存投毒与同键误汇合）。
- 真实调度器键追加单调 `attemptSeq`：修掉 `A→B→A` 在错配驱逐后误汇合到旧 `B` 任务。
- 各引擎 `cacheKey` 纳入最终解析来源（OpenCode：`installType` + missing 态 + `command` + `args`；DSH：`cliPath|sourceDir|shell|command|args`，并用 `resolvedCacheKey` 复核），独立 CLI ↔ 桌面 sidecar 切换即时失效旧缓存；同路径原地升级仍由 `binaryStatFingerprint` / 桌面 companion 指纹（`exe` + `app.asar`）处理。

## 7. 关键文件

- `src/main/engine/cliInstallType.ts`、`src/main/engine/cliUpdatePlan.ts`
- `src/main/platform/cliExecutable.ts`、`src/main/engine/cliVersionProbe.ts`
- `src/main/engine/opencode/resolveOpencode.ts`、`src/main/engine/opencode/OpencodeServerHost.ts`
- `src/main/engine/dsh/resolveDsh.ts`、`src/main/engine/dsh/DshServerHost.ts`、`src/main/engine/dsh/DshCatalog.ts`、`src/main/engine/dsh/DshAdapter.ts`

## 8. 验证

- 定向单测：`resolveOpencode.test.ts`、`cliExecutable.test.ts`、`cliInstallType.test.ts`、`engineCliUpdate.test.ts`、`OpencodeServerHost.test.ts`；`resolveDsh.node.test.ts`、`DshServerHost.error.test.ts`、`DshCatalog.test.ts`、`DshAdapter.createSession.test.ts`、`cliVersionProbe.test.ts`（合计 170 用例通过）。
- 静态门禁：`oxlint` 0 warning / 0 error、`shell-spawn-guard`、`perf-hygiene-guard`、`typecheck:node` + `typecheck:tests`。
- **Windows 真机待用户实测**：① 仅装 DeepSeek Harness 桌面端（无独立 `dsh`）时设置页显示已安装、路径指向官方 `dsh.cmd`、升级状态为托管；② 新建会话可用且关闭空闲 4s 后桌面运行时自动退出；③ PATH 前序放桌面 `dsh.cmd`、后序放独立 CLI 时优先选独立 CLI；④ 仅装 OpenCode 桌面端时同样显示可用且不弹桌面窗口。
