# 4.427 自定义 ACP 本地 CLI 引擎：本机自动发现、动态控制面与通用 ACP 基座

> 关联变更记录：[2026-W53](../changelog/2026-W53.md) · 返回 [模块目录](README.md) / [功能总指引](../index.md)
> 代码提交（本对话链）：基座 `e94e56d0a`；自动发现与默认模型/思考档 `02ef39275`；Tier1+2 能力与用量 `e6e00c8b2` / `10e3a474a`；防御性修复 `d37b92139`；Node 运行时与退出详情 `3478e4ece`；底座排雷 v2.3 `1c8e20ae8`；设置页错误态与 Harness 隔离 `069b6d890`；Meta Muse Code 预设与官方字形 `064fb0efe`；隔离 Worktree 与 CLI 发现增强 `3555968a1`。

## 1. 定位与产品边界

自定义 ACP（引擎 id `acp`，`kind: 'custom-acp'`，T2 清单 `src/shared/engines/acp.manifest.ts`）用于接入用户本机已安装、遵循 **Agent Client Protocol（ACP）v1** 的外部 CLI（如 Qoder CLI、CodeBuddy、Qwen Code、TRAE CLI、Cursor Agent、Gemini CLI、Cline、GitHub Copilot CLI、goose、Kiro CLI、Kilo 等）。

- **一等公民可见性**：启用后的配置出现在「新建对话」引擎选择器、「切换引擎」菜单、侧栏与消息流引擎徽标、引擎列表与「用量统计」顶栏筛选器中。名称、字母徽章与强调色按 Profile 配置展示（或通用 ACP 图标）。
- **明确的非目标（Phase 1 安全与能力边界，非缺陷）**：
  - 不参与**赛马**、**定时任务（Cron）**、**跨引擎子代理 / XAgent**、**Sidechat**与**手机远程会话**（`sessionCustomAcpGuards.ts` 集中守卫，远端投影仅暴露脱敏只读信息）。
- **隔离 Worktree 已放行（一等公民）**：新建、空闲派生、工作区中期并入、隔离迁移与 Plan 实施均支持应用托管 Worktree；信任授权按托管条目物理配对继承（详见 §13），入口资格由 `isCustomAcpReadyForWorktreeIsolate` 统一判定，不会再被 `WorktreeService` 的引擎硬拒绝拦下。
  - 不注入 `mcpServers`（`mcpToolSupport: 'unsupported'`，`builtinMcpTransport: 'none'`），不声明宿主 `fs` / `terminal` 回调代理（`clientCapabilities.fs = false`、`terminal = false`）。
  - **明确不做** `session/list`（发现/导入 CLI 自身历史会话），由用户在设置页手动管理 Profile，历史会话经 CyberSlots 自身会话记录续接。

## 2. 本机已安装 CLI 自动发现与一键添加（零隐式下载）

实现位置：`src/shared/customAcpCatalog.ts` + `src/main/engine/acp-custom/discoverCustomAcp.ts` + 设置页 `src/renderer/src/components/SettingsCustomAcp.tsx`。

1. **两梯队预设目录（44 项）**：预置命令名、别名（如 `qoderclicn`/`qodercli`、`codebuddy`/`cbc`）、启动参数（`--acp`、`acp`、`acp serve`、`agent stdio` 等）、默认安全环境变量（如 Kiro 的 `KIRO_NO_AUTO_UPDATE=1`）与官网链接。内置 8 引擎（`claude`/`codex`/`kimi`/`opencode`/`omp`/`pi`/`dsh`/`antigravity`）命令全部排除，目录内**零 `npx -y` / `uvx` 隐式联网拉包**。
2. **只读并发扫描（零子进程）**：扫描 `PATH`（含登录 Shell PATH 水合）与跨平台常见安装目录（`~/.local/bin`、`~/.grok/bin`、`~/.minimax-code`、npm/pnpm/yarn/bun/volta/fnm/mise、Homebrew、Windows `%LOCALAPPDATA%` 常见 CLI 目录等），并叠加 `*-acp` / `*-acp-server` 命名启发式（标记「疑似 ACP」，提示添加后验证握手）。
3. **严格可执行入口解析**：统一走 `resolveCliEntry({ strictShimUnwrap: true, unwrappedShimPolicy: 'reject', rejectUnc: true })`。Windows 下复杂 shim 无法安全解包或无法定位真实 `.exe`/`.js` 时，候选如实标 `runnable: false`（显示「选择真实文件」打开预填表单），不拿未解包 `.cmd` 盲启。JS 入口统一按 `isJsOrNodeShebangEntry` 判定：`.js/.mjs/.cjs` 之外，**无扩展名但首行 `#!...node` 的常规文件**同样视为可直跑入口（`cliNodeShebang.ts` 只读探测，剥 BOM/CRLF、排除 `.asar` 与 UNC）；严格解包对无扩展名目标经 realpath 复核 shebang 后才放行。
4. **转发器 shim 识别与预填建议**：预设可声明 `deprioritizedPathSegments`（如 Copilot 的 `copilot-shim`）。命中时优先跳过并继续扫描后续真实 CLI，仅当无替代项才回落展示并标 `deprioritizedForwarder` 提示「本机可能只装了编辑器扩展，需安装真实 CLI」；严格解包被拒时由 `extractShimSuggestedTarget` 只读提取首个存在的真实文件填入表单 `suggestedPath`（仅预填，绝不自动执行）。仅转发器无替代项时候选 `runnable: false`、不计入「已检测」数量且不提供「一键添加」，按钮改「选择真实 CLI」只打开空路径手动表单（不预填 shim 路径、不保存）；说明给 `npm i -g @github/copilot` 与官方安装页；真实 CLI 与转发器并存时仍优先真实 CLI。
5. **包身份核验（防同名误配）**：预设可声明 `expectedNpmPackages` / `rejectedNpmPackages`。例如 `grok`（Grok Build，`grok agent stdio`）仅接受官方 `@xai-official/grok` 包或独立原生二进制；命中社区包 `@vibe-kit/grok-cli`（不支持 `agent stdio`）时自动跳过并继续扫描后续 `PATH` 候选。
6. **手动兜底与浏览**：「添加自定义 ACP 引擎」表单支持裸命令名（自动按 `PATH` 解析）、绝对路径或点「浏览…」调原生 `dialog.showOpenDialog` 选择文件。支持默认环境变量合并、图标（字母徽章或通用 ACP 图标）与强调色自定义。

## 3. Node.js 运行时四级解析（修复原生模块 ABI 失配）

实现位置：`src/main/config/customAcpRuntime.ts` + `src/main/platform/cliExecutable.ts` 的 `extractShimBundledInterpreters` / `extractShimNpmPackageHint`。

- **背景根因**：`mcode.cmd` 等包装脚本解包成 `.js` 入口后，若默认以 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`（Electron 内嵌 Node 24，ABI 149）执行，会无法加载按随附 Node 22（ABI 127）编译的 `better-sqlite3` 原生模块而启动即崩；即使改用系统 PATH Node 24（ABI 137）同样不匹配。
- **严格优先级（全部零子进程探测，最后一步 spawn 除外）**：
  1. **用户显式 `profile.nodeRuntime`**：校验路径存在、非 UNC、非脚本 shim（必须是真实 `node`/`node.exe` 二进制）；无效则 fail-closed 报错，**绝不静默回退 Electron**。修改 `nodeRuntime` 计入 `execConfigChanged`：递增 `configRevision`、吊销该 Profile 旧信任记录、纳入信任披露与 `configFingerprint`。
  2. **随附 / 同目录 Node**：shim 文本锚定的解释器路径（如 `SET "_prog=%dp0%\node.exe"`、`$basedir/node$exe`）→ shim 同目录 `node(.exe)` → 私有安装根（如 `~/.minimax-code` 下的 `runtime/`、`node/`、`node-v22.*` 等，避开全局共享目录且有界扫描）→ 目标 `.js` 同目录直邻 `node(.exe)`。
  3. **系统 PATH 原生 `node(.exe)`**：跳过 `.cmd`/`.ps1` 包装脚本与 Electron 自身可执行文件。
  4. **Electron 内置运行时兜底**：仅此分支注入 `ELECTRON_RUN_AS_NODE=1`（守契约 652）。
- **UI 支持**：编辑表单提供「Node.js 运行时（可选）」输入框与「浏览…」按钮；发现卡片展示检测到的随附运行时路径；`lastError` / `stderrSummary` 命中 `NODE_MODULE_VERSION` 时展示「原生模块 Node ABI 不匹配」提示，引导用户指定随附 Node。

## 4. 探针验证、退出详情持久化与诊断闭环

- **两种探针模式**（`src/main/engine/acp-custom/probeCustomAcp.ts`）：
  - `handshake`：完成 `initialize`（校验 ACP v1 协议版本与认证要求）即返回。
  - `session`：追加 `session/new` 实测会话可用性与 `sessionCapabilities`（`loadSession`/resume、fork、close、图片/内嵌上下文能力），并提取可用模型数、当前模型、思考深度档位列表供设置页卡片展示模型数/档数徽章与默认模型 `<datalist>` 联想。
- **总预算与收尾纪律（排雷加固）**：默认 **25s 单一总截止预算**覆盖 `initialize`、`session/new`、延迟目录等待与 `session/close`（每步显式检查剩余预算，严禁把 `0` 传给禁用超时的 `channel.request`）；`session/update` handler 在 `initialize` 前注册，按与适配器一致的合并语义接收早到配置推送；仅预设声明 `lateCatalogWait: true`（如 Qoder CLI、Kiro）且模型候选列表为空时，在剩余预算内有界（≤3s）等晚到的 `config_option_update`，收到可用模型即提前结束；缺 `sessionId` 禁报 `session-ready`；支持 `closeSession` 时以 ≤1.5s 超时发送 `session/close` 清理空会话；默认叠加 `NO_BROWSER=true`（大小写不敏感去重，不覆盖用户显式配置）防止探测时弹出浏览器 OAuth 窗口。
- **退出码与 stderr 排空落盘**：`src/main/engine/acp/acpProcess.ts` 提供 `waitForExitAndDrain` 等待 `close`/`error` 完成 stderr 排空（可选 `destroyPipesAfterExitGraceMs` 防孙进程持有管道导致流不关闭，仅自定义 ACP 开启，Antigravity 默认关闭）。探针与适配器早退/EOF 时采集脱敏后的 `exitCode`、`exitSignal`、`stderrSummary`（含非 JSON stdout 报错尾）并持久化到 `lastProbe`，**重启后设置页仍完整显示**；只投影到 `AdminCustomAcpProfile`（`lastExitCode`/`lastExitSignal`/`lastStderrSummary`），严格不进 `PublicCustomAcpProfile`。
- **结构化日志**：`custom-acp:probe` IPC 绑定 `summarizeCustomAcpProbeArgs`（慢日志/错误日志记录 `{ profileId, mode }`），`engine.acp-custom` scope 记录带 `profileId`、`runtimeSource`、`pid`、退出码与耗时的 spawn/exit 日志（不落消息正文或密钥）。

## 5. 动态模型、思考深度、权限模式与 Plan 模式

实现位置：`src/main/engine/acp-custom/CustomAcpAdapter.ts`、`customAcpControls.ts`、`src/main/engine/acp-custom/dialect/jsonRpc.ts`、`acpWireDecoder.ts`。

### 5.1 运行时选项解析与回执驱动切换

- **配置源解析**：支持 `session/new`、`session/load`、`session/resume` 回执与运行期 `config_option_update` 通知中的 `configOptions`（兼容平铺 `{ id, options: [...] }`、分组 `{ options: [{ group, options: [...] }] }` 与 `values` 三种形状），以及 `models.availableModels` 和 `modes`。
- **模型与思考深度定位**：
  - 模型项在 `category === 'model'` 候选中优先 `id === 'model'` 避免 `fx` 等多模型类控件误选 `provider`；回退 `models.availableModels`。
  - 思考深度项识别 `category` 为 `thought_level` / `thinking` / `thinking_level` / `reasoning_effort` / `reasoning` 或已知 ID 的项，要求 `type` 为 `select`（或未声明 `type`）且非纯 `true`/`false` 布尔开关（避免误抓 Cursor 的 boolean thinking 开关）；不在 `configOptions` 中存在的 `_meta` 提示档位一律不暴露为可点档位（守契约 334）。
  - `availableModels[].name` / `options[].name` 透传为 `models.update.labels`，模型选择器优先展示友好名称。
- **切换通道与回执真实性**：
  - `setModel()` 优先 `session/set_config_option`，无对应配置项时回退 `session/set_model`；RPC 成功后回读响应/最新 `config_option_update` 派生真实当前值刷新 `models.update` 与联动刷新的 `thinking.update`，**回执统一返回 `'next-turn'`**（ACP v1 未规定该方法是否影响在途回合的后续模型调用，mcode 0.9.4 等在回合开始固化模型快照；回读一致只代表会话级已持久化，故不谎报热切，任务栏提示「下一回合生效」）。`-32601`（不支持该方法）转 unsupported 并抛错；`-32602` 等显式拒绝抛错由 `SessionManager` 回滚。控制 RPC 带有限超时（默认 30s 可注入）防止无限悬挂堵塞串行写链。
  - `setEffort()`（实现 `EffortSyncable`）下发 `session/set_config_option` 并回传 `{ effect: 'next-turn', effective }`（同口径保守：清空/复位在有默认档时真实下发，回读一致仅清除 `nextTurnEffortRequired` 重发标记）；启动应用 Profile 默认模型/档位时改为按 `!nextTurnModelRequired` / `!nextTurnEffortRequired` 判定是否已落会话级，不再要求 `'hot'`。`thinkingTier` 能力面声明为 `native`（有锚点单测），`scripts/engine-setting-switch-audit.json` 中 acp 的 `model` / `effort` 由 `not-applicable` 改登记 `policy-conservative`。
  - **模型友好名保留**：运行期 `models` 补丁不带 `labels` 时沿用上一份 `models.labels`（`desktopEventProjector`），切 Profile / 配置刷新后选择器不回退成裸模型 id。

### 5.2 Profile 自定义默认模型 / 思考深度（替代「新对话记忆上次模型」）

- **存放位置**：每个 Profile 独立持久化 `defaultModel` / `defaultEffort`（设置页手填 + 探针结果 `<datalist>` 联想，清空保存即恢复跟随 CLI 默认）。修改这两项**不失效** `trustedGrants`、**不递增** `configRevision`。
- **生效优先级**：本次显式传入 > Profile `defaultModel` / `defaultEffort` > 留空跟随 CLI 默认。**会话内临时切换只写当前会话 `meta.modelId` / `meta.effort`，绝不回写 Profile**；新建会话不记忆上次选择的模型；**恢复历史会话**仍恢复该会话自身上次使用的模型与思考档。
- **不可用回退**：自定义默认值（或恢复的历史值）不在 CLI 可用列表、无配置通道或被 CLI 拒绝时，不阻断会话启动，自动回退到 CLI 默认并发送 `system.notice` 轻提示，且**不修改** Profile 保存的默认值。

### 5.3 权限模式与动态 Plan 开关

- **权限模式**：宿主对外只承诺 `default` / `yolo` 两档（`permissionSwitchEffect: 'live-allow-once'`），`strictAllowOnceOnly: true`；`setMode` 仅在 Agent **精确同名**暴露 `default` / `yolo` 时同步 `session/set_config_option(mode)` 或 `session/set_mode`，RPC 成功后才提交本地态并广播，异名高权限模式绝不盲发；`readOnly` 锁死与宿主两档审批把关不变。
- **原生 Plan 动态显隐**：`ACP_MANIFEST.planModeSupport` 保持静态声明，但渲染层 Plan 按钮与 `Ctrl+Tab`/`Shift+Tab` 快捷键以会话运行时 `modes.update.planSupported` 为准——仅当 Agent 的 `modes` / `configOptions` 真正暴露 `plan`（含 URI 后缀 `#plan`）时显示并启用。Plan 期间切换权限档只更新宿主目标 `permissionMode` 与 `prePlanModeTarget`（不打断在途 Plan）；退出 Plan（用户主动或 Agent 经 `current_mode_update` 退出）时按命名空间精确恢复到最新 `permissionMode` 并回写 Agent。

## 6. 其他 Tier 1+2 通用 ACP 能力

- **实时用量与回合用量**：`usage_update` → `usage.update`（窗口占用与 USD 成本实时展示；仅 USD 记 `costUsd`）；`PromptResponse.usage` 入账 `turn.ended` 与统一用量台账。
- **计划流**：`plan` / `plan_update` / `plan_removed` → `plan.update` 渲染计划进度卡。
- **斜杠命令目录**：`available_commands_update` → `commands.update`（`commandCatalog` 标为 `emulated` 并带刷新负锚点）。
- **原生分叉与优雅关闭**：实现 `Forkable`（契约 763：广告 `sessionCapabilities.fork` 时在源进程内 `session/fork`，拿到新 `sessionId` 后超时 1s 主动 `session/close` 关闭父侧分支句柄，失败/不支持返回 `null` 回落历史种子）；`dispose()` 时在有界超时内发送 `session/close`。
- **结构化提问表单 `elicitation/create`**：新增纯解析模块 `dialect/elicitation.ts` 将表单逐字段转为 `permission.request(isQuestion: true)` 提问卡，支持单选、多选、布尔与自由文本（`askUserFreeText` 能力为 `native`），严格满足 4 条命名配对条件时折叠单选伴随的 `*_other`/`__other`/`q<N>_custom` 自由文本字段。非法数字/必填留空返回 `{ ok: false, error }` 保留卡片（用户点 ✕ 或取消始终可关闭并回 `decline`），回合取消/销毁回 `cancel` 并清理待答项。
- **非图片附件**：按 `promptCapabilities.audio`（≤10MB）与 `promptCapabilities.embeddedContext`（≤256KB UTF-8 文本）能力声明内联，其余仍退化为 `[Attached file: path]` 路径引用。

## 7. 用量统计口径与如实上报

- **计入「用量总计」**：`usageStats` 不排除 `acp` 引擎。`UsageRow` 携带可选 `customAcpEngineId`（不进 `usageRowKey`/去重指纹），活会话、回退台账、删除台账与检查点台账均按此归属与筛选；「用量统计」窗口顶栏为每个已启用 Profile 显示专属筛选按钮，停用/删除当前选中 Profile 时自动回落「全部」。
- **未上报回合不伪造**：正常完成（排除 `error`/`cancelled`/`interrupted`/`userStopped`）但 `input + output + cached <= 0` 的回合计入 `unreportedTurns` 并在汇总卡显示「另 N 回合未上报 token」，绝不拿上下文水位 `used` 伪造 token；标记跨 undo/delete/checkpoint 生命周期保留。
- **费用统一本地费率估算**：与全部内置引擎一致，只按 `pricingTable()`（官方名义价 + 用户在「设置 → 费率」配的自定义单价）估算，未命中标 `—`/`≥`；**不**单独混入 `usage_update.costUsd` 会话累计差值，避免跨引擎费用口径混算。冷读 `degraded` 时拒绝写入空结果缓存（缓存版本升至 v9），`UsageView` 请求带单调序号防快速切换 Profile 时旧响应覆盖新结果。
- **`PromptResponse.usage` 双口径与四态拆解**：
  - ACP 官方 SDK 对该字段存在「本回合用量」与「会话累计」两种描述，实网 CLI 也分两类：默认按 **`per-turn`**（本回合增量，直接 `add` 并清空旧基线）；已知累计型 CLI 在预设标记 **`cumulative`**（如 GitHub Copilot，兼容存量 `id === 'copilot'` Profile 与无 mode 历史基线），允许 Profile `promptUsageMode` 显式覆盖，走 `addCumulative` 按 `customAcpPromptUsageBaseline` 差分。
  - 空 `usage` 保留原基线不清零；已有基线后任一累计轴下降视为计数器复位，将当前帧作为新周期增量入账；仅原生 fork 且在 `cumulative` 口径时继承父基线；切 Profile 或切离自定义 ACP 时同步清理基线与模式字段。
  - `acpCumulativeBreakdown` 按 6 级优先级做含/不含缓存与 `thoughtTokens` 的四态匹配（`totalTokens` 缺省保持 `I+O+C` 旧口径），保证 Antigravity 内置录制帧零偏移。

## 8. 底座健壮性排雷（v2.3，经多轮 XAgent 对抗审核收敛）

- **Step 0 结构拆分**：拆出 `customAcpControls.ts` 与 `customAcpInteractions.ts`，主文件 `CustomAcpAdapter.ts` 降至 ~289 分支（硬顶 400），三文件均 ≤320 分支，零值循环导入（D7）与零裸事件/裸 wire 旁路（G6）。
- **取消与看门狗生命周期**：`CANCEL_GRACE_MS = 3_000`（早于宿主 `TurnOrdering` 4s 静默窗）。普通用户取消用独立 `cancelGraceTimer` 保活适配器；看门狗 `onFire` 用独立 `watchdogGraceTimer` 并在 3s 超时或 `onKill` 时调用幂等 `retireRuntime` 回收僵死进程（共享 `teardownPromise` 供 `dispose()` 重入复用）。专属错误码 `custom-acp-watchdog-timeout` / `custom-acp-watchdog-kill` 均为 `transient: false` 并登记进 `scripts/engine-retry-codes.json`。`startCompleted` 之前通道断开只交 `start()` catch 报错，不误发 `engine-exited` 触发 `adapterEpoch` 递增吞掉启动失败。非可恢复（`acpResumable: false`）会话退出后进入 `closed`（`engine-exited`）并提示只读。
- **配置合并与模式竞态**：独立 `configOptionUpdateSeq` / `modeUpdateSeq`；`openRaw` 响应缺省/空数组时保留开会话期间已推送的 `configOptions`/`modes`，响应非空但期间有新推送时按 `id` 合并而非整包覆盖；权限模式 RPC 失败上抛不写成功态。
- **权限 Chooser 防误自动放行**：`planAcpPermission` 在 `strictAllowOnceOnly` 下仅当 `allow_once` 选项**恰好 1 个**时自动放行；多个 `allow_once`（如多方案选择器）或 0 个时，交互式 `yolo` 转人工审批卡，`unattended` 一律 fail-closed 取消不挂起。Antigravity 不传 `strictAllowOnceOnly`/`unattended` 保持原行为。
- **传输层超限行隔离与背压**：`NdjsonAcpChannel` 对超 16 MiB 单行采集 `head(2048B) + rolling tail(1024B)` 交 `inspectOversizedRpcFrame` 做顶层词法扫描（同时反扫顶层 `"id"` 与 `"method"`，遇内层 `}`/`]` 停止）：仅对命中 `pending` 的响应合成 `-32603` FIFO 结算，对请求回 `-32603`，其余非 JSON/通知/未知响应只丢弃记 warn 不误杀健康通道。入站队列按条数（128/32）与字节（16 MiB/4 MiB）双高/低水位背压。`msg.error.data` 递归脱敏并做有界深度/宽度/节点预算提取展示详情，不硬编码私有错误码 `-32003`/`-31001`（守契约 496）。
- **稀疏审批与孤儿清理**：`parseCustomAcpPermissionParams` 拆出 `explicitTitle`，审批卡缺标题时从已跟踪工具卡（非占位名）与原始参数摘要回填并全量脱敏，删除两处 4000 字截断守契约 225；工具进入终态时按结构化 `toolCallId` 清理对应挂起审批，终态通知先到再收到审批时直接回 `cancelled` 拒开孤儿卡；非回合所属 `sessionId` 的权限请求直接回 `cancelled`。
- **未请求取消与迟到 RPC**：非主动取消收到 `stopReason: 'cancelled'` 时在进程存活且非看门狗触发下做短窗口崩溃赛跑，进程退出则走 `retireRuntime` 报错而非报普通取消；回合结算与用量严格绑定捕获的 `turnId`，旧回合迟到回包不得结算或串账到新回合。

## 9. 设置页错误态、存储只读保护与 Dev Harness 适配

- **加载/扫描错误可见**：`customAcpStore` 维护 `loadError` / `discoverError` 与请求序号守卫；加载或自动扫描失败时在对应区域渲染 `role="alert"` 错误卡片与「重试」按钮，**不再显示**「尚未配置 / 未在本机检测到」假空态；加载中显示 spinner 加载行。Profile 探针失败持久化与卸载/迟到回包保护已补齐。
- **存储损坏/版本过新只读保护**：`custom-acp-profiles.json` 解析失败、非对象或 `version !== STORE_VERSION` 时 `storeCorrupt = true`，快照投影 `storeCorrupt: true`，设置页顶部显示只读保护横幅、空态区显示只读说明，禁用添加、一键添加、分组锚点、启停、排序、编辑与删除按钮；写操作在存储层统一抛只读保护错误，原文件不被覆盖（损坏 JSON 另存保留副本）。
- **Dev Harness 隔离策略（`src/main/devHarness/isolationPolicy.ts`）**：
  - 放行 `customAcpList` / `customAcpUpsert` / `customAcpDelete` / `customAcpReorder` / `customAcpSetGroupAnchor` / `customAcpDiscover`（读写隔离 profile 的 `userdata`），`customAcpGetTrustSummary` 按非空 `profileId` 与沙盒路径（或 `<chat-only>`）受控放行。
  - `customAcpProbe`（外部子进程）与 `customAcpPickExecutable`（原生文件对话框）保持 `hardDenied` 硬拒；离线 Harness 的会话适配器仍统一走 `scriptedAdapter`。
  - 设置页识别 `CS_HARNESS_DENIED`：一键添加在配置写入成功而探针被禁用时弹 `info` 提示「已添加…（离线隔离测试模式不执行自动握手探测）」、禁用探针按钮并显示旁注，后续一键添加直接跳过探针；手动点握手测试被拒时弹 `info` 中文模式提示并禁用探针按钮，不弹原始英文堆栈错误。

## 10. 关键文件与测试

- **共享与清单**：`src/shared/customAcp.ts`、`src/shared/customAcpCatalog.ts`、`src/shared/engines/acp.manifest.ts`、`src/shared/engineCapabilities.ts`、`src/shared/domain/session.ts`。
- **主进程核心**：`src/main/config/customAcpProfileStore.ts`、`src/main/config/customAcpRuntime.ts`、`src/main/platform/cliExecutable.ts`、`src/main/engine/acp-custom/{CustomAcpAdapter,customAcpControls,customAcpInteractions,ndjsonAcpChannel,probeCustomAcp,discoverCustomAcp,acpWireDecoder}.ts`、`src/main/engine/acp-custom/dialect/{jsonRpc,elicitation}.ts`、`src/main/engine/acp/{acpWire,acpPermission,acpProcess}.ts`、`src/main/engine/plugins/acp.plugin.ts`、`src/main/platform/cliNodeShebang.ts`、`src/main/engine/session/sessionCustomAcpGuards.ts`、`src/main/engine/session/{sessionWorktreeCoordinator,worktreeBranchOut,worktreeIsolatePolicy,sessionSwitchCoordinator,sessionRehome}.ts`、`src/main/engine/session/sessionUsageLedgerCoordinator.ts`、`src/main/trust/trustService.ts`、`src/main/devHarness/isolationPolicy.ts`。
- **渲染层**：`src/renderer/src/components/SettingsCustomAcp.tsx`、`src/renderer/src/store/customAcpStore.ts`、`src/renderer/src/components/UsageView.tsx`、`src/renderer/src/components/Composer.tsx`、`src/renderer/src/components/composer/{useModelPicker,useComposerMenusAndHotkeys}.ts`。
- **测试锚点**：`customAcp.test.ts`、`acpCustomGates.test.ts`、`acpCustomReview.test.ts`、`customAcpDiscovery.test.ts`、`customAcpRuntime.test.ts`、`customAcpProfileStore.test.ts`、`customAcpProfileStoreTransaction.test.ts`、`cliExecutable.test.ts`、`acpPermission.test.ts`、`acpWire.test.ts`、`acpProcess.test.ts`、`isolationPolicy.test.ts`、`SettingsCustomAcp.test.tsx`、`UsageView.chart.test.tsx`、`SessionManager.usageGrouping.test.ts`、`test/conformance/capability.conformance.test.ts`、`test/engineCapabilityEmitParity.test.ts`、`src/main/engine/turnRetry.engineCodes.test.ts`、`sessionWorktreeCoordinator.worktreeIsolate.test.ts`、`worktreeBranchOut.test.ts`、`sessionRuntimeLifecycle.test.ts`、`usePlanWorktreeIsolate.test.tsx`、`chatStore.mainOwnedOutbox.test.ts`、`desktopEventProjector.sessionMeta.test.ts`、`NewSessionView.test.tsx`。

## 11. 实测状态

- **已通过**：合并后隔离树 `tsc`（node/web/tests）零报错、自定义 ACP 定向 16 文件 211 用例全绿；Dev Harness 真实非 headless Electron 下设置页自动扫描、手动添加与重启持久化、用量页筛选与停用回落、损坏配置只读保护、Harness 探针禁用降级提示均实测通过，`layout` 0 违规、日志 ACK 无丢批；既有 E2E 场景（isolation/session/prompts/layout 等）与接缝回归通过。
- **2026-12-30 增量验证（按契约 417 未跑全量）**：`tsc` 三套增量 0 错误；定向 9 套 **134 例** + `worktreeBranchOut` **24 例**全绿；`oxlint --type-aware` 0 警告 0 错误；`hooks-guard` / `check-deps` / `engine-lifecycle-guard` 通过。
- **待用户实测**：Windows 桌面真实外部 CLI（MiniMax Code 随附 Node 22 匹配与 `mcode --acp` 会话、官方 Grok Build `grok agent stdio` 或非官方包识别跳过、CodeBuddy/Qoder 等）的真实握手、多轮问答、模型/思考档/权限/Plan 切换、提问表单与分叉，以及非 Harness 模式下 `CustomAcpAdapter` 真进程会话与用量入账；另需实测隔离 Worktree 全链路（新建即隔离、空闲派生、中期并入、隔离迁移、Plan 实施，首次未授信弹框确认后自动续跑且不重复派生）。

## 12. 共性研发规范沉淀（模块级约束，替代写入满额 `docs/agents/engine.md`）

> 因 `docs/agents/engine.md` 当前已顶在只减不增体积预算上限（169,888 B），且 `commit-then-doc` 禁止放宽基线，本对话的四条共性约束暂沉淀在本节；待后续契约文档治理精简腾出预算后，建议将其迁入 `docs/agents/engine.md` 并配 `scripts/contract-verify.json` 强绑定。

1. **自定义 ACP 控制面回执与 Profile 默认值真实生效约束**：模型与思考深度列表只来自运行期回执/通知（`configOptions` / `availableModels`，跳纯布尔开关），不暴露无写入通道的幽灵档位；`setModel`/`setEffort` 回读一致只算会话级已持久化，生效时机一律按协议保守回执 `next-turn`（禁谎报 `hot`），显式拒绝须抛错回滚，清空有默认档时下发真实复位。`defaultModel`/`defaultEffort` 存于 Profile 自身，新建会话仅取 Profile 默认、会话内切换不回写、历史恢复取原 `meta`，失败回退 CLI 默认并发提示且不覆写 Profile；回退态输入框模型区必须保留「CLI 默认」诚实占位胶囊（不得整块隐藏、不得伪造 modelId），目录补推后自动升级为真实模型名。Plan 按运行时真实 `plan`（含 `#plan`）显隐并在退出后同步最新权限档。
2. **自定义 ACP 取消/看门狗隔离与审批选择器防误放行约束**：普通取消与看门狗超时使用独立宽限定时器（普通取消保活，看门狗超时必须 `retireRuntime` 杀树并以 `closed` 收口，错误码 `transient: false`），启动完成前断连只走启动报错不发 `engine-exited`。`strictAllowOnceOnly` 下仅恰好 1 个 `allow_once` 才自动批准；多选一选择器在 `yolo` 转人工、在 `unattended` 下取消而不挂起。
3. **自定义 ACP 预设必须锚定真实 ACP 适配器约束**：预设 `commands` 只许登记真正实现 ACP v1 的可执行入口；CLI 若走私有协议（如 Meta Muse 的 MSP `muse serve`）**严禁直接登记裸命令**，必须锚定其 ACP 适配器并用 `expectedNpmPackages` 核验包身份（放行原生二进制、拦截同名无关 npm 包）。自动发现的默认安装目录需覆盖非 npm 渠道（`~/.cargo/bin` 等，GUI 启动会裁剪 `PATH`）；裸私有协议命令与同名无关包一律不得产出候选。
4. **托管 Worktree 信任继承与派生事务约束**：自定义 ACP 新建/派生/并入/迁移/切引擎 fork 只有在 `managed` 条目的源路径与目标路径满足 `path + relCwd` 物理配对（拒绝文件系统根与 `..` 越界）、且源路径已对**同一 profile** 显式授信时才可静默继承授权；本次新增授权必须逐条记录并能按 `(profileId, realPath, cwdKey)` 精确撤销，失败回滚只撤销本次新增项（不得误删用户既有授权），并同步回滚 `worktree.entries` / workspace / 会话元数据与新建检出。`UNTRUSTED_WORKSPACE` 重试必须按主进程回报的 `engine/profileId/cwd` 定向授权（禁本地猜测），重放不可幂等操作（Plan 实施派生）须复投既有子会话而非重新派生。

## 2026-12-30 预设增量（Meta Muse Code `muse` —— 只锚定真实 ACP 适配器 · `~/.cargo/bin` 回退发现 · 官方丝带 M 字形覆盖 19/20）

- **判据：新增功能（第一梯队预设扩容）+ 自动发现目录面的功能设计遗漏补齐**。官方 CLI `muse` 只说私有 MSP 协议（`muse serve`），登记裸命令会在 ACP 握手阶段直接失败，因此 Muse Code 只能经其 ACP 适配器接入。
- **预设（`src/shared/customAcpCatalog.ts`）**：`id: 'muse'` / `label: 'Muse Code'` / `tier: 'popular'`，`commands: ['muse-acp', 'muse-code-acp']`、`args: []`、`colorToken: 'blue'`；`expectedNpmPackages: ['@brokkai/muse-acp', '@bex-co/muse-code-acp']` 让 `cargo install` 的原生二进制通过包身份核验，同时拒收同名无关 npm 包；`note` 注明前置 `muse >= 1.4.25` 与 `muse login` 登录态。预设目录 43 → 44 项（popular 20 项）。
- **自动发现（`src/main/engine/acp-custom/discoverCustomAcp.ts`）**：`defaultInstallDirs` 的 POSIX 与 Windows 分支各补 `~/.cargo/bin`（`%USERPROFILE%\.cargo\bin`），解决 GUI 启动裁剪 `PATH` 时漏扫 `cargo install` 产物的问题；发现顺序与去重语义不变。
- **官方单色字形（`src/shared/customAcpGlyphs.ts`，守契约 478）**：原样内联官方单条丝带 `M`（`viewBox: 0 0 100 100`、`scale: 0.96`），popular 字形覆盖 **19/20**，不并入 `ENGINE_GLYPH_PATHS`。`mimo`（Xiaomi MiMo Code）官方 SVG 为两行堆叠文字，14/18px 下拥挤不可读，经 14/18/28px × 暗/亮渲染对比后**不收录**，继续沿用 `MC` 字母徽章；`customAcpGlyphs.test.ts` 同步断言 `hasCustomAcpPresetGlyph('muse') === true` 与 `hasCustomAcpPresetGlyph('mimo') === false`。
- **测试锚点（`src/main/engine/acp-custom/customAcpDiscovery.test.ts`）**：新增用例覆盖 ① 裸 `muse` 不产出候选 ② `~/.cargo/bin` 下原生 `muse-acp` 经回退目录命中 ③ 同名无关 npm 包 `muse-acp` 被跳过 ④ `@brokkai/muse-acp` 与 `@bex-co/muse-code-acp` 均正常命中且 `commandName` 分别为 `muse-acp` / `muse-code-acp`。
- **验证（按契约 417 未跑全量）**：定向 `customAcpDiscovery.test.ts` / `customAcpGlyphs.test.ts` / `engineGlyphs.test.ts` / `SettingsCustomAcp.test.tsx` / `customAcpProfileStore.test.ts` **5 文件 43 例全绿**；3 个改动生产文件 `oxlint --type-aware` 0 警告 0 错误；Node / Web / tests 三套 `tsc` 0 报错；接缝包回归 30 文件 655 例全绿。
- **待用户实测**：本机未安装 `muse` / `muse-acp` / `muse-code-acp`，端到端协议链路需在已安装环境验证 —— 设置 › 自定义 ACP 点「重新扫描」应有 **Muse Code** 候选（丝带 M 图标、启动参数为空）；只装裸 `muse` 时不应出现；一键添加后握手测试通过，新建会话可加载模型与思考档并完成回合与 `per-turn` 用量入账。

## 2026-12-30 增量（隔离 Worktree 放行 · CLI 发现增强 · 信任重试定向 · 模型/思考档回执保守化）

- **判据：功能设计遗漏补齐（Worktree 引擎硬拒绝）+ 实现缺陷修复（信任重试目标错位与不可幂等重放、Node shebang 入口误判、回执谎报热切）**。隔离 Worktree 是用户明确要求放开的 Phase 1 收紧面，业务语义（派生/并入/迁移）全部沿用宿主实现，不新增 ACP 协议能力。
- **① 放开隔离 Worktree**：删除 `WorktreeService.create` / `forkFrom` 的引擎硬拒绝、`resolveCustomAcpProfileForCreate` 的 `worktree.mode === 'new'` 抛错，以及 `ChatView` / `NewSessionView` / 侧栏快速新建 / 引擎子菜单里的 `!isCustomAcp` 条件；资格改由 `isCustomAcpReadyForWorktreeIsolate` 统一判定（配置失活/删除/需重绑/无活进程且不可恢复 → 预检 `not-eligible`），迁移入口补 `assertCustomAcpReadyForRuntime`。
- **② 信任授权继承与事务回滚**：新增 `inheritCustomAcpWorktreeTrust`，只在 `managed && sourceRepo && path` 条目按 `path + relCwd` 物理配对成功（`create` 绑 `sourceRepo ↔ path`，`forkFrom` 绑父条目 `pe.path`，同 `repoRoot` + `relCwd`；拒绝 `/`、`C:\`、UNC 根与 `..` 越界），且源路径已对同一 profile 授信、目标未授信时静默写入精确授权；`CustomAcpProfileStore.removeTrustedGrant` + `TrustService.revoke` + `customAcpTrustBridge.revoke` 支持按 `(profileId, realPath, cwdKey)` 精确撤销。会话新建、派生隔离（`worktreeBranchOut`）、中期并入与隔离迁移（`sessionWorktreeCoordinator`，含先建后落 workspace 与 `entries`/`cwd`/`chatMode`/`engineSessionCwd` 回滚、新建检出 `cleanup`）、切引擎 fork（`sessionSwitchCoordinator`）均在失败时撤销本次新增授权。
- **③ 信任重试定向与 Plan 实施不重复派生**：`parseUntrustedWorkspaceError`（共享解析，兼容 Windows 盘符冒号）从主进程 `UNTRUSTED_WORKSPACE` 文案解析真实 `engine/profileId/cwd`；创建预查、发送投递、outbox 投递、steer 排队、切引擎 fork 与 Plan 实施失败重试统一按回报目标弹信任，不再用本地猜测的 cwd/profile。启动期信任闸改为逐根校验 `cwd + workspaceRoots`，多根工作区预查逐目录。`WorktreeImplementPlanRequest.resumeChildSessionId` 让 Plan 实施在 `prompt-failed`（未授信）恢复时只复投既有子会话（校验 `parentId` / `worktree` / `engine` 一致）并补完源侧收尾，**绝不重新派生**。
- **④ CLI 发现与探针诊断增强**：入口判定统一 `isJsOrNodeShebangEntry`（`cliNodeShebang.ts` 只读探测首行 `#!...node`，剥 BOM/CRLF、排除 `.asar` 与 UNC），Profile 校验与自动发现同口径；严格解包对无扩展名目标经 realpath 复核 shebang 放行；预设可声明 `deprioritizedPathSegments`（Copilot `copilot-shim`）优先跳过并继续扫描真实 CLI，仅无替代项回落并标 `deprioritizedForwarder`；解包被拒时 `extractShimSuggestedTarget` 只读提取真实文件供表单预填（`suggestedPath`，仅提示不自动执行）；探针失败文案追加 stderr 首行（≤240 字）并对 `exit 127 + GitHub Copilot CLI was not found` 给安装指引。设置页补重扫成功态（`已扫描`，卸载后不再回写）、删除改 `useArmedConfirm` 二次确认、安全提示卡改中性盾牌样式。
- **⑤ 生效时机保守化与预热加固**：`setModel` / `setEffort` 回读一致仅确认会话级已持久化，回执统一 `next-turn` 并由 `nextTurnModelRequired` / `nextTurnEffortRequired` 驱动「下一回合生效」提示（见 §5.1）；`scripts/engine-setting-switch-audit.json` 的 acp `model` / `effort` 由 `not-applicable` 改登记 `policy-conservative`；运行期 `models` 补丁缺 `labels` 时保留上一份友好名。新增 `canWarmUpCustomAcp`：active + 已信任 + 可恢复的会话允许后台预热（切引擎后可预拉模型目录），未信任/不可恢复/停用仍跳过，且预热前复核 `runtimeGen` / profile / 会话存活。`sessionRehome` 对 `acpResumable === false` 且有 `engineSessionId` 的会话在换目录时清 `engineSessionId` 并同步 `engineSessionCwd`，避免拿失效会话 id 续接。
- **⑥ 验证（按契约 417 未跑全量）**：`tsc` 三套增量 0 错误；定向回归 9 套 **134 例** + `worktreeBranchOut` **24 例**全绿；`oxlint --type-aware` 0 警告 0 错误；`hooks-guard` / `check-deps` / `engine-lifecycle-guard` 通过。避坑表未新增：活跃表已顶 30 行硬上限，本轮「信任重试重放非幂等派生」类问题沉淀为 §12 第 4 条模块级约束。
- **行为口诀**：**「隔离 Worktree 只按托管条目物理配对继承授权，本次新增授权必须能精确撤销；未授信的失败目标以主进程回报为准，重放只能复投既有子会话；协议没规定的生效时机一律保守回报，绝不谎报热切」**。

## 2026-12-31 增量（平台归一收口：信任键按平台分治 · 包名识别 · 同包并列入口折叠 · copilot-shim 仅转发器不再可加）

- **判据：平台适配的功能设计遗漏补齐 + 实现缺陷修复收口。** 用户追问「平台特异的地方考虑 mac 电脑适配了吗」证实 macOS 信任键只做词法 `pathKeyOf`（不解析软链/NFC）且发现层无 darwin 用例；Windows 真机反馈「仅发现 VS Code copilot-shim 时仍被计入已检测并可一键添加」证实转发器降权未联动计数/资格。两项属功能设计遗漏；3 引擎 XAgent 六轮对抗审核抓出的软链重指向信任转移、同步 FS 违契约 230、非 darwin 误 NFC 折叠、盘符根回环等属纯实现缺陷修复（不重记功能流水）。
- **① 信任键平台分治（`customAcpProfileStore.ts`）**：持久化记录侧纯词法（darwin 仅把 `/var|/tmp|/etc` 固定系统前缀映射到 `/private/$1` 并 NFC，绝不动态 realpath），传入 `cwd` 侧异步物理归一 `physicalPathKeyDarwinAsync`（零同步 FS，守契约 230）；`isTrustedGrant` → 异步 `isTrustedGrantAsync`（await 后同步复读最新 profile 与授权），`addTrustedGrant` / `removeTrustedGrant` 先入事务锁再异步归一；`normalizeDriveRootKey` 修 `pathKeyOf('C:\\') → 'c:'` 回环，裸 `C:` 是盘符相对路径不冒充 `C:\` 根；`rebaseCustomAcpProfilesFile` 补 `~/` 展开、`platform` 透传、跨 flavor 守卫与 `canonicalOldRoot` 懒缓存。
- **② 包名识别与同包并列入口折叠（`customAcpRuntime.ts` / `cliExecutable.ts` / `discoverCustomAcp.ts`）**：`inspectNpmPackageNameAsync` 跳过 `.bin`/`.pnpm` 点目录、优先读 `<pkgRoot>/package.json` 并拒非法包名；`extractShimNpmPackageHint` 只读 shim 有效行并取最后一个合法包名；同包同根（规范包根 + 包名双匹配）的 `*-acp` / `*-acp-server` 启发候选折叠回同包预设（预设不可运行/是转发器时不折；已添加的并列 profile 以 `alreadyAdded`/`existingProfileId` 关联）；Windows 分支补 `VOLTA_HOME` / `CARGO_HOME` / `BUN_INSTALL` / `PNPM_HOME` / `NPM_CONFIG_PREFIX`；`customAcpGetTrustSummary` 先等 `waitForDarwinLoginShellEnv()`。
- **③ copilot-shim 仅转发器收口（`discoverCustomAcp.ts` / `probeCustomAcp.ts` / `SettingsCustomAcp.tsx`）**：转发器识别同时覆盖原始命中路径与解析后的 `resolvedPath`（POSIX 软链入口不漏判）；仅转发器回落时 `runnable: false`、不透出 `suggestedPath` / `detectedNodeRuntime`，`note` 与探针 exit 127 文案给 `npm i -g @github/copilot` + 官方安装页（去掉「终端运行 copilot」误导）；设置页 `isQuickAddableCandidate = runnable && !deprioritizedForwarder` 统一「已检测到」计数与一键添加资格，转发器行按钮改「选择真实 CLI」只打开空路径手动表单（不预填、不保存、不启用、不握手）；真实 CLI 与转发器并存仍优先真实 CLI。
- **④ 验证（按契约 417 未跑全量）**：`customAcpProfileStore.test.ts` 16/16；5 文件 78 passed（3 条 darwin-only skipped）；`customAcpDiscovery` 12/12、`acpCustom` 12/12、`SettingsCustomAcp` 17/17、`i18nEnglishPurity` 12/12；`oxlint --type-aware` 0 警告 0 错误；`tsc` node/web 0 错；六轮 XAgent（antigravity / kimi / codex）终轮 **3/3 PASS（0 P0 / 0 P1 / 0 P2）**。**待用户实测**：macOS（Keychain 惰性解密、`/var ↔ /private/var` 信任键、`~/Library/pnpm` 扫描）与 Windows（`C:\` 根、`.cmd` 折叠、工具链 env 目录、仅 copilot-shim 时重扫后计数不含转发器并显示「选择真实 CLI」）。
- **行为口诀**：**「持久化信任键只做词法冻结（不追软链），传入 cwd 才做异步物理归一；包名只认包根 package.json，同包并列入口只折叠给可运行的主预设；转发器只是线索不是 CLI —— 不计已检测、不给一键添加、不预填」**。

## 2026-12-31 增量（回退 CLI 默认时的模型胶囊占位与诚实口径）

- **判据：功能设计遗漏补齐（回退态无占位显示）。** Windows 实测反馈：删掉 `~/.minimax/config.yaml` 的 `custom_provider` 后重开历史会话，回退提示「上次使用的模型无法验证或应用，已回退到 CLI 默认」出现，但输入框底栏的模型胶囊整块消失（旧模型与 CLI 默认模型都不显示）。根因是 MiniMax Code 0.9.4 在会话旧模型已不在目录时把响应判为 `unadvertised`，既不返回 `models` 也不返回模型 `configOptions`，`deriveCustomAcpModelAndEffort` 派生为空；渲染层把「空模型目录」直接当成「无选择器」`return null`，缺一个回退态形态。
- **① 回退态判定（`src/renderer/src/components/composer/useModelPicker.ts` → `src/renderer/src/components/Composer.tsx`）**：`useModelPickerState` 由引擎清单派生 `cliDefaultFallback`（`engineManifest(meta.engine)?.modelCatalogSource === 'acp-custom'`，不写引擎字面量）；`ModelPicker` 仅在 `!current && !available.length && !modelLoading && cliDefaultFallback` 时渲染占位胶囊，内置 8 引擎（`claude` / `codex` / `kimi` / `opencode` / `omp` / `pi` / `dsh` / `antigravity`）维持原 `return null`。加载态优先级不变：`modelLoading` 仍走 `ModelPickerLoadingTrigger`。
- **② 占位胶囊（`src/renderer/src/components/composer/ModelPickerViews.tsx` + `src/renderer/src/i18n/domains/composer.ts`）**：`ModelPickerCliDefaultTrigger` 用 `h-8` 整数行盒 / `rounded-full` 无边框幽灵态 / `<span role="status" tabIndex={0} data-model-cli-default-trigger>`（非 `disabled`，保证悬停与键盘聚焦都能弹出说明 `<Tip>`），文案 `customAcpCliDefaultModel`（`CLI 默认` / `CLI default`）与 `customAcpCliDefaultModelTip`（说明「当前 CLI 未返回模型目录，正使用 CLI 默认模型；后续下发目录后自动切换显示」）。占位只是视觉态，不写入 `meta.modelId`、不产生可选项目。
- **③ 诚实口径（`src/main/engine/acp-custom/customAcpControls.ts` 保持不变）**：回退分支继续把 `currentModel` 置空并只发一条 `system.notice`——不伪造模型 slug（避免污染 `sessions.json`、费用归因与误发 `session/set_config_option`），也不在通用 ACP 底座硬编码读取任何第三方私有配置文件；CLI 后续补推目录时胶囊自动切回真实模型名。
- **④ 已知边界（刻意未扩大改动面）**：同一应用进程不重启时删配置再唤醒，`desktopEventProjector` 按既有多引擎约定在 `available: []` 时保留上一轮 `ui.models.available`，该场景仍显示上一轮胶囊；因该约定被其他增量上报引擎共用，本轮不改。
- **⑤ 验证（按契约 417 未跑全量）**：`Composer.modelPicker.test.tsx` **32/32**（新增用例断言空目录自定义 ACP 出现 `[data-model-cli-default-trigger]` 且文本含「CLI 默认」、目录补推后占位消失并显示 `M4`、`claude` 空目录 `innerHTML` 仍为空）；`test/i18nEnglishPurity.test.ts` **12/12**；`oxlint --type-aware` 4 个生产文件 **0 警告 0 错误**；`hooks-guard`（1890 files）/ `check-engine-literals`（0 处）/ `arch-budget-guard` 通过；增量 `tsc`（`tsconfig.node.json` / `tsconfig.web.json`）**0 错误**。**待用户实测**（Windows / MiniMax Code 0.9.4）：重开「Minimax配置精简」会话看「CLI 默认」胶囊与悬浮说明。
- **行为口诀**：**「空模型目录 ≠ 没有选择器：自定义 ACP 回退 CLI 默认时给诚实占位胶囊，不伪造 modelId、不读第三方私有配置，目录一到自动换真名；内置引擎照旧隐藏」**。
