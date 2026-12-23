# 各引擎录制与协议特性速查（Engine Quirks）

本参考按引擎/场景归档长期有效的机制差异与排障要点（不含历史版本号与临时数据快照）。

## 1. 两段式场景差异

### `resume`（断点续接入口）
- 会话 id 的权威来源是 `adapter.start()` 返回（事件流不一定携带）。
- 各引擎重开传参不同，传错会静默退化为新建会话（须校验第二段出站续接帧 + `resumeSessionId` 一致性）：
  - `claude` / `kimi` / `dsh` / `antigravity` / `opencode` / `omp` / `pi`: `resumeSessionId`（其中 `omp` / `pi` 的值是会话文件绝对路径；`antigravity` 已开启会话二次恢复优先走 ACP `session/resume` 不回放历史，仅非 auth/restricted 的 `unavailable` 错误回退 `session/load` 并经静默抑制窗收敛，见契约 587；`dsh` 先发 `session/projections` 探针命中后直接 follow）。
  - `codex`: `resumeThreadId`（出站 JSON-RPC `thread/resume`）。
- 帧边界写进 `snapshot.json.phases`，回放按 `phases` 切片。

### `compact`（上下文压缩形态）
- `claude`: 发起真实回合（`/compact`，第二段多一次 `turn.ended`，终态 `background`）。
- `codex` / `kimi`: 触发后台压缩回合或 KAP `/compact` 接口（录制须等待后台压缩收尾，防止截断触发 `turn.open-at-finalize`）。
- `opencode`: 异步 Inbox 项（HTTP 立即受理，收尾走 `session.compaction.*`）。
- `omp` / `pi`: 阈值取决于多轮累计上下文占满，单轮短文本返回 noop（`pi` 目前 `compact` 登记 `unrecordable`；`omp` 单轮短上下文同样返回 noop）。
- `antigravity`: 适配器未提供 `compact` 通道。

## 2. 工具与交互场景差异

- **`shell-error` 状态机分两档**：
  - `claude` / `codex` / `kimi` / `omp`: 非零退出映射到 `tool.upsert.status === 'failed' | 'canceled'`（强判据）。
  - `antigravity` / `dsh` / `opencode` / `pi`: 协议层终态仍报 `completed`（失败文本在正文脱敏后不可判），登记在 `STATUSLESS_FAILURE_ENGINES`，断言仅验证不中断回合且终态收口。
  - 终态补丁（如 `claude`）不重复携带 `toolName`/`toolKind`，须先按开卡帧收集 `toolCallId`，再取该 id 末帧判终态。
- **`background` 触发与观测（声明式 `BackgroundScenarioLifecycle`）**：
  - 分类由各引擎 `<id>.plugin.ts` 的 `protocolProfile.background.scenarioLifecycle` 与 `scripts/engine-recorders/constants.mjs`（`ENGINE_DEFAULTS[engine].backgroundScenarioLifecycle`）1:1 绑定校验：
    - `spontaneous-two-turn`（`kimi` / `opencode` / `omp`）：录制器必须等待 Turn 2 自发续跑收口才落盘，不可被短时静默窗提前截断。
    - `intra-or-spontaneous`（`dsh`）、`held-single-turn`（`claude`）、`dispatch-pending`（`antigravity`）、`subagent-intra-turn`（`codex`）、`unsupported`（`pi`）。
  - 直连适配器录制看不到宿主合成的 `background.tasks`，断言认 `background.status` / `background.task.upsert|settled`（`status: 'lost'` 不计入有效后台完成终态）。
  - Prompt 必须点名真实工具：`claude` / `dsh` 用 Bash `run_in_background: true`；`kimi` 须点名 `task` + `run_in_background: true`；`opencode` 用 `task` + `background: true`。
- **`plan` 场景**：
  - 须在 `prompt` 前调用 `adapter.setPlanMode(true)`，并断言协议确认与计划产出（`omp` 19.8.3+ 已接原生 `/plan` 与 `planFilePath` 计划审批；`dsh` 已接入并录制；`pi` 机制不支持）。
- **`steer` 场景与拓扑差异（K8 `SteerKernelProfile` + `@shared/steerPolicy`）**：
  - `steer` 已退出共享基础矩阵并由 `engine-scenario-extras.json` 按支持引擎要求（`antigravity` 为 `unsupported`）；各引擎画像为：`confirmable` + `in-turn`（`codex`/`dsh`）、`confirmable` + `turn-splitting`（`opencode`）、`confirmable` + `hybrid`（`claude`/`kimi`）、`boundary-emulated` + `in-turn`（`omp`/`pi`，严禁伪造 `steer.confirmed`，回合末无新输出落 `turn_end` 后）。
  - 录制器额外提供双轨探针 `steer-during-tool`（要求前台工具在跑证据）与 `steer-with-background`（要求后台任务在跑证据），登记在 `engine-scenario-extras.json#probes`。
- **后台非阻塞提问（`question-background`）**：
  - 遵循 `@shared/interactionPolicy` 二维存活模型（`background`/`blocking`/`persistence: 'turn' | 'session'`）；跨 `turn.ended` 存活的会话卡不得被正常收尾裸取消，取消哨兵统一用 `CANCELLED_INTERACTION_OPTION_ID`。
- **回合内热切模型真机探针（`model-hot-switch`）**：
  - 登记于 `engine-scenario-extras.json#probes`（`coverage: 'extra'`，不进正式认证集）。通过两步工具回合在第一步 shell 执行窗内调用 `adapter.setModel(--switch-model-id)`，随后由 `analyzeModelHotSwitchWire` 结合出站切模 RPC（区分在途热切与仅作用于下一回合的 `thread/settings/update`，并核查 `turn/settings/update` 等带 id 请求的 JSON-RPC 错误/`targetUnavailable` 回执与 `setModelReturnedEffect`）以及切换后新步骤入站帧（自动跳过 Step 1 滞后 `toolUse`/`tool_use` 结束帧）给出四态结论并持久化至 `snapshot.json.modelSwitchProbe`：`hot-observed`（后续步骤无歧义切至目标模型且切前并非已在目标模型上）、`next-turn-only`（适配器自报 `next-turn`、仅发 `thread/settings/update` 或在途 RPC 被拒/`targetUnavailable`、或后续步骤仍沿用初始模型）、`rpc-sent-unconfirmed`（已发在途 RPC 且未被拒但入站步骤帧不带模型标识，或脱敏缺 provider 下首尾模型同裸名存在歧义）与 `switch-failed`（`setModel` 抛错/超时）。运行须传与初始模型不同的 `--switch-model-id <alt-model>`（须为本机凭据可用模型；Claude 等带别名映射的引擎建议传底层完整模型名，否则别名与入站 canonical 模型名无法直接对齐）。
- **脱敏结构键保真**：
  - 结构枚举键按引擎登记于 `ENGINE_DEFAULTS[engine].preserveKeys`；`jsonrpc`、`sessionUpdate` 等协议常量若误脱敏会导致 ACP SDK 拒收整条流；审批枚举按帧类型（如 `isOmpApprovalSelectFrame`）显式保真。
- **回放断言只钉语义不变量（契约 598）**：
  - 期望值必须源自录制本身或认证清单（如取 `tokenUsage.total.totalTokens`，版本一致性由 `engineCertification.snapshots` 负责）；**严禁**把某次录制的字面 token 数、具体版本号或受 I/O 时序决定的事件位置（如 `codex` 的 `system.notice`）钉死进断言；非不变量时序须在比对前双侧同构归一。

## 3. 各引擎专用排障点

- **`kimi`**：`detectKap()` + `KapServerHost({ adoptExternal: false })` 确保录制不接管用户正在运行的外部实例；协议以 `kimi-code >= 2.5.0` 为最低基准（契约 505/525），2.5 任务态只走顶层 `task` / `task.list` 扁平帧并以 `detached` 判后台（不得以 `kind === 'subagent'` 替代）；原生 `steerAck` 走主 agent transcript `item.ended(user_message)` 的 `prompt_ids` + `placement`（`hybrid` 拓扑：`steer` 同回合 / `opener` 切回合）；后台提问（`background: true`）跨 `turn.ended` 存活；版本区间差异走 `<id>.plugin.ts` 的 `protocolProfile.versionOverrides`。
- **`opencode`**：本机配置通常在 provider 下（未传可用 `--model-id <provider>/<model>` 时默认档可能 401）；`approval` 场景须用 `--config-profile permission-ask` 在隔离环境注入 agent 级权限询问；结束/超时须通过 `killPortListeners`（限定 `lsof -ti tcp:<port> -sTCP:LISTEN`）清理 double-fork 守护进程；`idle-timeout` 看门狗对持续发 SSE 心跳的挂起无效。
- **`omp`**：异步后台子代理呈两回合自发续跑（`spontaneous-two-turn`），录制须等到 Turn 2 续跑收口；`compact` 阈值依赖多轮累计上下文，单轮短文本返回 noop。`19.8.3+` 已支持原生 RPC plan 模式：`/plan on|off`（回执 `agentInvoked:false`）+ `get_state.planModeEnabled` 核验，`propose` 计划审批为 `extension_ui_request(select, approval:true, planFilePath, options:['Approve and execute','Refine plan'])`（双枚举经 `taps.mjs` 保真，`title` 与 `planFilePath` 保持脱敏）。
- **`pi`**：要求高版本 Node，可用 `PI_NODE` 指向当前兼容运行时；`input`/`editor` 类 `extension_ui_request` 不可合成提交按钮；无 `plan`/`subagent` 通道；升级对齐须同步覆盖 `pi.manifest.ts` 与扩展录制场景。
- **`claude` / `codex`**：
  - `claude` 的 `steer` 属 `confirmable` + `hybrid`（常规注入会另起一回合 `waitForEndTurns(2)`，回合间连续多条按 `user_message_uuids` 集合精确扣减），`result.modelUsage` 为会话累计，多回合/压缩场景按差分核算。
  - `codex` 在 `thread/resume` 后可能补发上一回合累计 `thread/tokenUsage/updated`，须按 `turnId` 过滤归属；`subagent` 先开 `toolName:'subagent'` 壳，任务书来自异步 `thread/list`。
  - `codex`（Linux 沙箱硬依赖）：`workspace-write` 档的文件写入（含模型把 `apply_patch` 写进 shell、被引擎拦成 `item/fileChange` 的那条路径）**一律经 bubblewrap + 非特权 user namespace 执行**。宿主禁 userns 时（如 Ubuntu 默认 `kernel.apparmor_restrict_unprivileged_userns=1`，症状 `bwrap: setting up uid map: Permission denied`）`edit` 场景必然录不出来，且**与 codex 版本无关**（同机换任何版本都失败，`--keep-wire` 可观到「Failed to write file」）；先跑 `unshare -Ur true` 判定「宿主限制 vs 适配器问题」，修复属宿主/运维动作（放行 userns，或给 bwrap 的 AppArmor profile 加 `userns,`），**严禁**改 yolo/无沙箱档或换 prompt 造弱证据来伪造 `edit` 覆盖（会让基线永久丢掉文件变更审批帧）。同机 `shell` / 审批类场景仍可录（命令走审批升级在沙箱外执行），故「其余场景全绿、只有 `edit` 红」是宿主沙箱故障的典型指纹。
- **`antigravity`**：账号额度池已收敛为 Gemini 双通道（不再单列 Argon）并按模型配额隔离（`restrictedAt` 永久粘性熔断，仅手动重登/退出/删槽清除），默认模型无额度时 `agy acp` 可能将配额提示当文本返回；目录探针直接由 `availableModels` variant 矩阵提取 efforts（零切模/零 `loadSession`、按 `cliVersion` 缓存），且目录/探针等非方言辅助文件同样受 `raw-wire-outside-dialect` 守卫约束；已开启会话二次恢复优先走 `session/resume` 避开历史重放；`spontaneousShowStats: false` 基线下仅当自起接续/错误回合有用户可见输出时通过 `prepareAntigravityTurnEndMeta` 显式置 `showStats: true`（契约 575），且转录旁路与 ACP 静默收尾共用 `SelfResumedQuietMonitor` + `skipTranscriptSync`；`PromptResponse.usage` 按单回合整份取用不做累计差分；`steer` 保持 `unsupported`。
