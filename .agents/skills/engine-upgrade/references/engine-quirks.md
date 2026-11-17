# 各引擎录制与协议特性速查（Engine Quirks）

本参考按引擎/场景归档长期有效的机制差异与排障要点（不含历史版本号与临时数据快照）。

## 1. 两段式场景差异

### `resume`（断点续接入口）
- 会话 id 的权威来源是 `adapter.start()` 返回（事件流不一定携带）。
- 各引擎重开传参不同，传错会静默退化为新建会话（须校验第二段出站续接帧 + `resumeSessionId` 一致性）：
  - `claude` / `kimi` / `dsh` / `antigravity` / `qoder` / `opencode` / `pi`: `resumeSessionId`（其中 `omp`/`pi` 的值是会话文件绝对路径；`qoder`/`antigravity` 走 ACP `session/load` 或 `session/resume`；`dsh` 先发 `session/projections` 探针命中后直接 follow）。
  - `codex`: `resumeThreadId`（出站 JSON-RPC `thread/resume`）。
- 帧边界写进 `snapshot.json.phases`，回放按 `phases` 切片。

### `compact`（上下文压缩形态）
- `claude`: 发起真实回合（`/compact`，第二段多一次 `turn.ended`，终态 `background`）。
- `codex` / `kimi`: 触发后台压缩回合或 KAP `/compact` 接口（录制须等待后台压缩收尾，防止截断触发 `turn.open-at-finalize`）。
- `opencode`: 异步 Inbox 项（HTTP 立即受理，收尾走 `session.compaction.*`）。
- `omp` / `pi`: 阈值取决于多轮累计上下文占满，单轮短文本返回 noop（`pi` 目前 `compact` 登记 `unrecordable`）。
- `antigravity` / `qoder`: 适配器未提供 `compact` 通道。

## 2. 工具与交互场景差异

- **`shell-error` 状态机分两档**：
  - `claude` / `codex` / `kimi` / `omp`: 非零退出映射到 `tool.upsert.status === 'failed' | 'canceled'`（强判据）。
  - `antigravity` / `dsh` / `opencode` / `pi` / `qoder`: 协议层终态仍报 `completed`（失败文本在正文脱敏后不可判），登记在 `STATUSLESS_FAILURE_ENGINES`，断言仅验证不中断回合且终态收口。
  - 终态补丁（如 `claude`）不重复携带 `toolName`/`toolKind`，须先按开卡帧收集 `toolCallId`，再取该 id 末帧判终态。
- **`background` 触发与观测**：
  - 直连适配器录制看不到宿主合成的 `background.tasks`，断言认 `background.status` / `background.task.upsert|settled`。
  - Prompt 必须点名真实工具：`claude` / `dsh` 用 Bash `run_in_background: true`；`kimi` 须点名 `task` + `run_in_background: true`；`opencode` 用 `task` + `background: true`。
- **`plan` 场景**：
  - 须在 `prompt` 前调用 `adapter.setPlanMode(true)`，并断言协议确认与计划产出（`omp` 无 plan 轴；`dsh`/`qoder`/`pi` 机制不支持）。
- **脱敏结构键保真**：
  - 结构枚举键按引擎登记于 `ENGINE_DEFAULTS[engine].preserveKeys`；`jsonrpc`、`sessionUpdate` 等协议常量若误脱敏会导致 ACP SDK 拒收整条流；审批枚举按帧类型（如 `isOmpApprovalSelectFrame`）显式保真。

## 3. 各引擎专用排障点

- **`kimi`**：`detectKap()` + `KapServerHost({ adoptExternal: false })` 确保录制不接管用户正在运行的外部实例。
- **`opencode`**：本机配置通常在 provider 下（未传可用 `--model-id <provider>/<model>` 时默认档可能 401）；`approval` 场景须用 `--config-profile permission-ask` 在隔离环境注入 agent 级权限询问；结束/超时须通过 `killPortListeners`（限定 `lsof -ti tcp:<port> -sTCP:LISTEN`）清理 double-fork 守护进程；`idle-timeout` 看门狗对持续发 SSE 心跳的挂起无效。
- **`pi`**：要求高版本 Node，可用 `PI_NODE` 指向当前兼容运行时；`input`/`editor` 类 `extension_ui_request` 不可合成提交按钮；无 `plan`/`subagent` 通道；升级对齐须同步覆盖 `pi.manifest.ts` 与扩展录制场景。
- **`qoder`**：已冻结待后续移除（只保留既有编译与基线回放门禁，不再新增特性投入或录制扩面）；`QoderTransport` 的 request 回执不走 `onMessage`，`createChannel` tap 须在 `channel.request` 边界补记 `{ method, result }`；取消方法为 `cancel()`。
- **`claude` / `codex`**：
  - `claude` 的 `steer` 会另起一回合（`waitForEndTurns(2)`），`result.modelUsage` 为会话累计，多回合/压缩场景按差分核算。
  - `codex` 在 `thread/resume` 后可能补发上一回合累计 `thread/tokenUsage/updated`，须按 `turnId` 过滤归属；`subagent` 先开 `toolName:'subagent'` 壳，任务书来自异步 `thread/list`。
  - `codex`（Linux 沙箱硬依赖）：`workspace-write` 档的文件写入（含模型把 `apply_patch` 写进 shell、被引擎拦成 `item/fileChange` 的那条路径）**一律经 bubblewrap + 非特权 user namespace 执行**。宿主禁 userns 时（如 Ubuntu 默认 `kernel.apparmor_restrict_unprivileged_userns=1`，症状 `bwrap: setting up uid map: Permission denied`）`edit` 场景必然录不出来，且**与 codex 版本无关**（同机换任何版本都失败，`--keep-wire` 可观到「Failed to write file」）；先跑 `unshare -Ur true` 判定「宿主限制 vs 适配器问题」，修复属宿主/运维动作（放行 userns，或给 bwrap 的 AppArmor profile 加 `userns,`），**严禁**改 yolo/无沙箱档或换 prompt 造弱证据来伪造 `edit` 覆盖（会让基线永久丢掉文件变更审批帧）。同机 `shell` / 审批类场景仍可录（命令走审批升级在沙箱外执行），故「其余场景全绿、只有 `edit` 红」是宿主沙箱故障的典型指纹。
- **`antigravity`**：配额按模型隔离，默认模型无额度时 `agy acp` 可能将配额提示当文本返回；`PromptResponse.usage` 按单回合整份取用不做累计差分。
