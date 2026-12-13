# 4.353 跨引擎子代理（`cyberslots-agents` MCP）—— 一个对话里的 agent 可派单给另一引擎 · 统一实现而非逐引擎对接

> 状态：🟡 待用户实测 · 2026-11-28
> 涉及端：主进程领域层（`src/main/xagent/`）+ 共享契约（`src/shared/`）+ 内置 MCP 基础设施（`src/main/infra/`、`src/main/engine/builtinMcp.ts`）+ 消息与折叠投影（`src/shared/turnFold.ts`、`messageFold.ts`、`mcpToolName.ts`）+ 多引擎解码层（Codex / Antigravity / Qoder / Claude / OpenCode / DSH）+ 桌面设置页 + 移动端设置页
> 影响范围：跨引擎多智能体协同、对话流内联任务卡（TaskCard）、内置 MCP 注入与解码面、子会话派生与审批转发、后台任务 rail、用量/费用归集

---

## 1. 背景与用户诉求

用户提问：「cyberslots 是不是可以做一个 MCP？让一个对话里的一个 agent 可以调用另外一个引擎 agent 做 subagent。这套机制是统一的一套实现还是每个引擎要对接一遍？」

当时的既有事实：

- 引擎侧各自有「子代理」能力（kimi KAP 的 `Task`、codex 的多 agent、omp 的 subagent…），但**只能在自己引擎内部派生**；跨引擎派单（例如 claude 会话把调研任务交给 codex / omp / agy 跑）没有任何入口。
- 内置 MCP 基础设施（`McpLoopback` + `buildMcpServerScript` + `browser` / `computer` 两个 provider）已存在，但注入面是**按域硬编码**的两条独立通道，没有「第 N 个内置 MCP server」的通用抽象。
- 会话派生的审批转发只有 `browser:` / `computer:` 两条内联前缀判断，子会话审批无法路由回父会话。

**定性：属功能设计补齐（新增能力），不是缺陷修复。** 设计结论是**一套统一实现**：所有引擎共用同一个 MCP server（`cyberslots-agents`）与同一份领域服务，引擎差异只体现在既有的 MCP 传输投影上（ACP `mcpServers` / claude `--mcp-config` / codex `-c mcp_servers.*` / omp host tools / pi 目录），不逐引擎写业务代码。

---

## 2. 分层与边界（契约 570）

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 共享领域契约 | `src/shared/xagent.ts` / `xagentStateMachine.ts` / `xagentResolve.ts` / `xagentReturnPolicy.ts` / `xagentLogEvents.ts` / `xagentMessageView.ts` / `mcpToolName.ts` | 纯类型、状态机、目标解析、回传策略、日志事件白名单、工具名归一化。零 Node / Electron / 引擎依赖 |
| 领域核心 | `src/main/xagent/{XAgentService,XAgentTaskStore,ApprovalRelay,ReturnScheduler,ChildRunner,projections,xlog}.ts` | 工具语义、任务账本、审批转发、Auto-Return、子会话运行器、宿主视图投影 |
| 适配接缝（仅两个） | `src/main/xagent/sessionPortImpl.ts`、`src/main/xagent/agentsMcpProvider.ts` | 前者把 `SessionManager` / `SettingsStore` / 目录门面 / 计价适配为窄端口；后者把服务包成通用 `BuiltinMcpProvider` |
| 传输 | `src/main/infra/mcpLoopback.ts` + `mcpServerScript.ts` | loopback HTTP + token + `endpoint.json`，由 `ELECTRON_RUN_AS_NODE` 拉起的 stdio 脚本代理到主进程 |
| 组合根 | `src/main/index.ts` | 唯一 `new XAgentService` 位置，注册 provider、IPC、权限路由器 |

边界由门禁 `scripts/xagent-boundary-guard.mjs` 看守（四条规则 + `--selftest` 反例）：核心只依赖 `node:*` / `@shared/*` / 同目录模块（窄例外仅 `XAgentTaskStore`→`atomicFile`、`ChildRunner`→`infra/turnSettle`、`xlog`→`log/logger`）；`SessionManager.ts` 不得出现任何 XAgent 符号（只允许 `derivedKind` 的 `'xagent'` 字面值）；核心禁止 `console.*` 与散点 `log.*`；`new XAgentService` 只许出现在组合根。

---

## 3. 七个 MCP 工具

| 工具 | 语义 | 关键行为 |
| --- | --- | --- |
| `agent_spawn` | 异步派单，立即返回 `taskId` | `prompt` 必填；可指定 `engine` / `model` / `effort` / `agent`(preset) / `role`(展示标签) / `access`(`shared`\|`worktree`) / `attachments` |
| `agent_wait` | 阻塞等待终态 | 默认等全部在途任务，`mode:'any'` 等任一；`timeout_sec:0` 退化为纯轮询；单次上限取设置 `waitTimeoutSec`；等待被满足的终态任务标记 `returnedToParent` |
| `agent_send` | 向运行中的子代理追加/纠偏指令 | 终态、`spawning`、`awaiting_approval` 三态被前置校验拒绝（`checkCanSendToXAgentTask`），走子会话 `steer` 或后续 `prompt` |
| `agent_resume` | 重启中断任务的断点续跑 | 只接受 `interruptedByRestart` 且未被取代、父会话未关闭的任务；保留原 `taskId`，优先复用原子会话，丢失时显式 `restarted_with_handover`；重复调用幂等返回 `alreadyActive` |
| `agent_retask` | 给终态原 Agent 派发新目标 | 生成新 `taskId` 与新任务卡，旧结果不改写；源任务标记 `supersededByTaskId` 后禁止 resume；复用会话时同一 `childSessionId` 只允许一个活动任务，原会话丢失时显式 `retasked_with_handover` |
| `agent_cancel` | 取消并释放运行环境 | 终态任务幂等返回 `alreadyTerminal`；运行时 close 等待有上限，引擎 dispose 卡住时 MCP 调用仍按上限返回 |
| `agent_status` | 查单任务 / 不带 `task_id` 列本会话全部任务 + 当前可用引擎与模型 | 清单里嵌「当前可用引擎」摘要，降低模型幻觉 |

`tools/list` 的 description 会带上**实时可用引擎摘要**（`refreshCatalogSummary`，如 `codex(default:gpt-5.1), claude(...)`），避免模型凭空编造引擎名。

工具名归一化统一收在 `@shared/mcpToolName`：剥离 `"Run "` 前缀（如 Antigravity ACP `Run mcp_cyberslots-agents_agent_wait`）、兼容单下划线 `mcp_cyberslots-agents_*`、双下划线 `mcp__*`、点号 `cyberslots-agents.*` 与直连下划线 `cyberslots-agents_*`，新增 `isBuiltinMcpTool` 判定；工具卡呈现（`@shared/toolPresentation`）把 `agent_wait` 归入等待型工具（不挂「执行结果」标签），`@shared/xagentMessageView` 给出 `Delegated / Waited / Messaged / Resumed / Retasked / Cancelled / Checked` 统一动词。`agent_wait` 输入 Schema 与 `mcpToolHints` 增加 `timeout_sec <= 120` 推荐，防宿主客户端 MCP 调用超时（~180s）。

---

## 4. 生命周期与安全约束

- **深度硬上限 `XAGENT_MAX_DEPTH = 1`**：任何 `derivedKind` 会话（`xagent` 子代理、`raceRole`）一律**不注入** `cyberslots-agents` MCP（`AgentsMcpProvider.isEnabled` 直接短路），服务侧再校验一次（`nested_spawn_forbidden`）——双保险，杜绝递归派单放大成本。
- **权限不提权**：子会话权限模式由 `inheritPermissionMode` 从父会话推导，模型只能在其下收紧，不能放大。
- **审批转发（`ApprovalRelay`）**：子会话 `permission.request` 映射为复合 ID `xagent:<taskId>:<childReqId>`，经 `PermissionRouter` 前缀路由到父会话 UI；用户在父会话作答后回写子会话；子会话自行 `permission.resolved` 时同步关闭父侧卡片；任务终态/取消/15 分钟超时自动注销，绝不放行。
- **父会话关闭即级联**：`onParentSessionClosed` 取消该父会话全部在途任务（`parent_closed`），并唤醒所有等待者。
- **超时与释放**：单任务绝对超时 `taskTimeoutMin`（默认 120 分钟，夹紧 1–1440）；终态后 5 分钟内必须释放并删除子会话（`XAGENT_RELEASE_SLA_MS`，诊断不变式 I8）。
- **并发不设上限**：状态机里**没有** `queued` 态，`agent_spawn` 直接派生执行；实时记录 `peak.concurrency` 供诊断。
- **账本持久化（`XAgentTaskStore`）**：`userData/xagent-tasks.json`，带 `schemaVersion` 信封 + 原子写；损坏时留证副本并降级为空账本（`store.corrupt`）；在途任务活跃时间戳按 5s 节流落盘（流式高频不刷盘）；最多保留 300 条、终态保留 14 天。
- **子会话隔离**：派生会话 `derivedKind: 'xagent'` + `parentId`，侧栏/看板/会话列表一律过滤（`sessionList` 直接剔除）；`access: 'worktree'` 时在独立 worktree 内执行，终态后变更吸收回父会话（`linkChanges` / `absorbChanges`）。

---

## 5. Auto-Return（结果自动回灌父会话）

`ReturnScheduler` + 纯函数策略 `@shared/xagentReturnPolicy.evaluateReturnPolicy`：

- **三档模式**（`XAgentSettings.defaultReturnMode`）：`always` 自动回灌 / `ask` 只点亮 rail 的「回传结果」按钮等用户点 / `off` 不回传（仍可 `agent_wait` 主动取）。
- **让行条件**：父会话 `running|awaiting|starting` → 延迟 3s 重试；用户在输入框活跃（composer presence，15s 窗口）→ 同样让行，避免把用户正在写的草稿顶掉。
- **合并防抖**：同一父会话并发完成的多个子任务合并成**一次**回传回合（`formatMergedReturnPrompt`）；**自 2026-11-21 起不再有正文预算**，结论全文原样回传（见下方 §14）。
- **防死循环**：每轮用户交互至多自动唤醒父会话 1 次（`notifyParentUserTurn` 复位），自动派发失败最多重试 3 次（`MAX_AUTO_RETURN_RETRIES`）。
- **不谎报**：`parent_closed` / 已回传过的任务不重复回灌；`ask` 模式下按钮只在真有 `askReturn` 待办时出现。`returnedToParent` 只在投递确认成功后置位，投递失败会回滚并补一次 Auto-Return（§14）。

---

## 6. 宿主可见性（内联任务卡 TaskCard / rail / 排序 / 用量，契约 580）

- **内联任务卡（`TaskCard` 契约 580）**：
  - **开卡与目标提取**：`buildXAgentToolOpenEvent`（`toolName: 'xagent'`, `toolKind: 'task'`, `toolCallId: 'xagent:<taskId>'`），标题由 `summarizeXAgentObjective` 提取任务 Prompt 首行目标，带入完整 `taskPrompt`、引擎短名、角色、模型与活动标识 `ids: ['xagent:<taskId>']`，初始状态为 `in_progress` + `background: true`。
  - **动态流式转录**：通过 `ports.ts` / `sessionPortImpl.ts` 接入 `SubagentStream`，子会话流式 thinking/tool/text 经增量节流推送至 `progress.transcript` 与进度行。
  - **审批与模型漂移**：子会话 `session.meta` 模型修正时动态发射模型漂移补丁；子会话挂起权限时同步将卡片行置为 `Awaiting approval: ...`，批准后自动恢复 `Running…`。
  - **终态与跨回合折算**：`buildXAgentToolTerminalEvent` 冲洗转录并转换为终态卡（`status: 'completed'|'failed'|'canceled'`），清空 `background: false` 与 `subagent.ids: []`，附带完整 `stats`（tokens、耗时、工具调用次数）；父会话回合先行收尾时卡片在后台保持运行态，不被过早折叠，待终态到达时就地更新同卡 ID。
  - **宿主独立取消通道**：`SessionManager` 与 `sessionPromptCoordinator` 开放 `registerSubagentCancelHandler('xagent:', ...)`，点击正文内联任务卡的停止按钮时，由宿主直接拦截取消对应子代理，即使父引擎没有原生适配器或不支持 `cancelSubagent` 也可正常终止（后台任务 rail 自 2026-11-23 起不再提供该按钮，见 [04-326](04-326-cross-engine-background-task-rail-and-monitor.md) §十六）。
  - **重启中断收敛**：`historyRecovery.ts` 在 `restart` 模式下识别 `toolCallId.startsWith('xagent:')` 的非终态卡，即使所在父回合已有 `end_turn` 也强行收敛为 `canceled` 并清空后台与活动 ID，杜绝重启后卡片永久转圈。
- **多引擎 MCP 解码与分类防碰撞**：
  - **Codex**：`codexWireDecoder.ts` 补齐 MCP 工具返回的 `content` / `structuredContent` / `error.message` 文本抽取与耗时映射。
  - **Antigravity**：`antigravityAcp.ts` 补齐 CallToolResult 多格式结果抽取，防止 exit_code 泄漏到卡片正文。
  - **Qoder**：`qoderProtocol.ts` 拦截 `"Run mcp_*"` 避免被前缀规则误判为命令行。
  - **Claude / OpenCode / DSH**：`claudeWire` / `workflowTranscript` / `opencodeFrames` / `dshWireDecoder` / `dshTranscript` 引入 `isBuiltinMcpTool` 白名单短路，防止内置工具名（如 find、screenshot）落入子串规则被错分类。
- **宿主后台任务（`owner: 'host'`）**：`projections.toHostBackgroundTask` 把子任务投影成父会话的后台任务视图（标题 = 引擎短名 + 角色 + 模型），经 `injectHostEvent` 注入父会话 rail；`BackgroundTaskView.owner` 新增该字段，**引擎进程重启/断连的 `reset` / `markLost` 不得抹掉宿主任务**（它们不归引擎管）。
- **rail 行（`BackgroundRail.tsx`）**：宿主任务可展开看进度/耗时/令牌/费用，**只报态势、不提供单条中止**（原 `xagent:cancel` 尾部按钮已于 2026-11-23 移除，见 [04-326](04-326-cross-engine-background-task-rail-and-monitor.md) §十六）；`ask` 模式待回传时行条即便没有在跑任务也**仍可见**（不挡输入），行内直接给「回传结果 (n)」按钮。
- **排序冒泡（`XAgentParentSignal`）**：`listParentSignals` / `getDerivedFamilyNodes` 由账本派生 `activeAt`（活跃时刻）与 `active`（是否仍有在途任务），以虚拟家族节点 `__xagent__<parentId>` 参与 `derivedFamilyTimestamps` —— 宿主会话因此按「子代理进入新一段真实活动」浮到最近更新前列，但**绝不改写宿主自身 `meta.updatedAt`**；**流式增量与回合内重复 `running` 不推进 `activeAt`**（只认派单 / `agent_send` / 非 running→running / 收尾等离散边界，见 §21 与契约 733）；子会话被释放删除后，账本仍保留到终态 14 天，排序位次不回落。
- **用量与费用**：`getDerivedUsageSnapshots` 把子任务 tokens / `costUsd` 归集到父会话用量视图（`estimateCostUsd` 走既有计价表）。

---

## 7. 设置（双端）

- `AppSettings.xagent`：`{ enabled, defaultReturnMode, taskTimeoutMin, waitTimeoutSec }`，经 `sanitizeXAgentSettings` 夹紧（超时 1–1440 分钟、等待 5–3600 秒）；桌面 `settingsSet` 与手机 `settings.update` 共用字段级合并。
- 桌面「设置 → 工具 → 跨引擎子代理」（`SettingsXAgent.tsx`）：总开关、Auto-Return 三档分段控件、两个有界整数输入（失焦/Enter 夹紧提交）、以及**按 `MCP_TOOL_SUPPORT` 动态推导**的「可发起引擎 / 仅可被调用引擎」矩阵说明（不硬编码引擎名单）。
- 手机「设置 → 工具」（`XAgentSettings.tsx`）：同一份配置，控件走既有 `SettingRow` / 移动端表单原语。

---

## 8. 诊断与门禁

- **结构化日志（`xlog`）**：统一 `scope='xagent'`，事件名白名单 22 个（`task.spawned` / `child.created` / `approval.relayed` / `wait.settled` / `return.dispatched` / `peak.concurrency` / `store.corrupt` …）；`XAGENT_FORBIDDEN_LOG_KEYS`（prompt / result / text / content / body / args / attachments / transcript / messages / diff / payload）在**编译期类型层**与**运行期**双重拦截并打 `_redacted_*` 标记 —— 正文永不落盘。
- **诊断 skill** `.agents/skills/xagent-diagnostics/`：`scan.mjs` 只读扫 `main-*.jsonl` 中 `scope==='xagent'` 的事件，核验 **I1–I10** 不变式（深度、终态后不得再 prompt、审批配对、等待配对、隐私键、5 分钟释放 SLA、回传闭环、并发峰值），支持 `--dir/--days/--json/--selftest`；`test/xagentLogEvents.skillSync.test.ts` 守住「扫描器事件表 = 共享白名单」不漂移。
- **门禁**：`scripts/xagent-boundary-guard.mjs`（含 `--selftest`）已接 `npm run typecheck:web` 与 `scripts/run-gates.mjs` 的 `ci-static` 聚合；`test/xagentBoundaryGuard.test.ts` 在真实工作区跑一遍全量规则。

---

## 9. 关键文件

- 共享：`src/shared/xagent.ts`、`xagentStateMachine.ts`、`xagentResolve.ts`、`xagentReturnPolicy.ts`、`xagentLogEvents.ts`、`xagentMessageView.ts`、`mcpToolName.ts`、`backgroundTask.ts`（`owner`）、`toolPresentation.ts`、`extensionRegistry.ts`（`BUILTIN_MCP_SERVER_NAMES.agents`）
- 主进程领域层：`src/main/xagent/{XAgentService,XAgentTaskStore,ApprovalRelay,ReturnScheduler,ChildRunner,projections,sessionPortImpl,agentsMcpProvider,ports,xlog}.ts`
- 基础设施与会话层：`src/main/engine/builtinMcp.ts`、`permissionRouter.ts`、`engineCatalogFacade.ts`、`mcpToolHints.ts`、`historyRecovery.ts`、`src/main/engine/SessionManager.ts`、`src/main/engine/session/sessionPromptCoordinator.ts`、`src/main/index.ts`、`src/main/infra/{mcpLoopback,mcpServerScript,turnSettle}.ts`
- 多引擎适配/解码层：`codexWireDecoder.ts`、`antigravityAcp.ts`、`qoderProtocol.ts`、`claudeWire.ts`、`workflowTranscript.ts`、`opencodeFrames.ts`、`dshWireDecoder.ts`、`dshTranscript.ts`
- 界面：`src/renderer/src/components/SettingsXAgent.tsx`、`BackgroundRail.tsx`、`src/renderer/src/store/xagentStore.ts`、`mobile/src/components/settings/XAgentSettings.tsx`
- 门禁/诊断：`scripts/xagent-boundary-guard.mjs`、`.agents/skills/xagent-diagnostics/{SKILL.md,scan.mjs}`

---

## 10. 验证

- 定向 `npx vitest run`：**13 个核心测试文件 / 279 例全绿**（`mcpToolName.test.ts`、`turnFold.test.ts`、`mcpToolHints.test.ts`、`XAgentService.test.ts`（TaskCard 生命周期/流式/折算/审批/取消）、`historyRecovery.test.ts`（XAgent 卡重启收敛）、`SessionManager.cancelSubagents.test.ts`（宿主前缀独立取消）、`codexWireDecoder.test.ts`、`antigravityAcp.test.ts`、`qoderWireDecoder.test.ts`、`claudeWire.test.ts`、`opencodeWireDecoder.test.ts`、`dshWireDecoder.test.ts`、`dshTranscript.test.ts`）。
- 既有 XAgent 领域与会话接缝测试（`backgroundRailState.test.ts` / `messageFold.test.ts` / `BackgroundRail.xagent.test.tsx` / `SessionManager.builtinMcp.test.ts` / `SessionManager.xagentSeams.test.ts` 等）**全部通过**。
- `npm run typecheck` 四配置（node / web / mobile / tests）通过；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `agents-md check` / `notes-guard` / `check-deps` / `check-engine-literals` / `contract-verify` / `test-policy-guard` / `xagent-boundary-guard`（含 `--selftest`）/ `rpc-wire-parity-guard` / `ipc-surface-parity-guard` / `pricing-check --selftest` / `npm run lint` 全部通过。
- 按契约 417 **未跑全量**。

**落地状态**：跨引擎子代理内联 TaskCard 全生命周期、全引擎独立取消通道、重启收敛以及多引擎 MCP 解码与工具名规范化已全量落地。

---

## 11. 待用户实测

1. 桌面开会话（如 claude）→ 让它「把某个独立调研任务交给 codex / omp 跑」→ 应看到 `agent_spawn` 工具卡返回 `taskId`，输入框上方后台 rail 出现宿主任务行（引擎短名 + 角色 + 模型），子会话**不出现在侧栏**。
2. 子代理触发审批 → 父会话弹出审批卡（标题带子任务角色/引擎），作答后子代理继续；取消父会话 → 子代理级联取消、rail 行熄灭。
3. 子代理完成后（`always` 模式）父会话自动收到一条合并结果回合；切到 `ask` 模式则应只在 rail 上出现「回传结果 (n)」按钮，点它才回灌。
4. 子代理在跑时切到别的会话看侧栏 / 总控台 → 宿主会话按「最近更新」浮到前列（`进行中优先` 下置顶），宿主自身展示时间不变。
5. 设置 → 工具 → 跨引擎子代理：关掉总开关后新会话不再出现 `cyberslots-agents` 工具；把等待上限改小后 `agent_wait` 按新上限返回 `timedOut`。
6. **对话流内联 TaskCard 与独立取消（2026-11-16 补齐）**：发起派单后，对话流内立即出现独立的 `TaskCard` 卡片（显示初始 prompt 目标、引擎、角色、模型标签），并随子会话执行实时流式滚动思考与工具流；点击停止按钮可单独取消该子代理且不影响父会话主回合；子代理完成时卡片就地收口并展示统计信息与摘要。

---

## 12. 2026-11-16 收口：派单边界 · 默认模型/思考档 · 终止用量留档

用户诉求：「**我这说的派子代理，如果不说 xagent，就不要走 mcp 的 agent，就走引擎自己的 subagent**」；并追问「**xagent 的用量能正确记录到 cyberslots 里吗**」。附截图显示一次会话里 44 次工具调用中「Queried 8 agents」全部走了 `cyberslots-agents`。

**定性：三处均属功能设计遗漏**（不是纯代码 bug）—— ① 提示词只规划了「需要委派给其他引擎时调 `agent_spawn`」，漏了「未点名 xagent 时必须走引擎自身原生子代理」这条边界；② `agent_spawn` 的 `model` / `effort` 只写了 "optional"，`agent_status` 也不暴露默认思考档与各模型支持档位，模型便自行填了变体模型；③ 取消 / 超时路径只规划了「尽快终止」，先 `finishTerminal` 删子会话再 `cancel`，会话一删用量快照就取不到，子代理已产生的消耗凭空消失。

### ① 派单路由边界（契约 584）

- `mcpInjectedToolHint`（`src/main/engine/mcpToolHints.ts`）在 `cyberslots-agents` 提示首段补**中英双语硬约束**：用户只说「派子代理 / subagent」而未点名 xagent / 跨引擎 / 具体其他引擎时，**必须**用当前引擎自身原生子代理（`invoke_subagent` / `Agent` / `spawn_agent` / `task` 等），严禁擅自走 MCP；只有明确点名才允许调用。五个支持 MCP 的引擎插件（claude / codex / omp / pi / antigravity）共用这一处文案。
- `agent_spawn.description`（`src/main/xagent/XAgentService.ts`）写入同口径约束 —— 只看工具描述、不看系统提示的引擎同样受约束。
- `agent_status` 的清单与 `tools/list` 摘要补 `defaultEffort` 与各模型 `efforts`（`refreshCatalogSummary` 输出 `engine(default:<model>,effort:<effort>)`），`selectCatalogModelsForStatus` 保证默认模型不会被前 20 条截断挤出。

### ② 默认模型 / 思考档保真（契约 584）

- `resolveXAgentTarget`（`src/shared/xagentResolve.ts`）：`requestedModel` 缺省时取 `engineDefaults.modelId`（非空白才算）→ 再退 `entry.defaultModelId`，不再被空串短路；目标条目按 id / alias / label / provider 后缀匹配。
- 思考档阶梯夹紧：目标模型声明了 `efforts` 时，请求档位按 `off → none → minimal → low → medium → high → xhigh → max → ultra` 排序取「不高于请求档的最高支持档」，请求档位不被支持时再退默认档；未声明 `efforts` 的模型保持原样透传。
- `createXAgentCatalogPort`（`src/main/xagent/sessionPortImpl.ts`）补 `defaultEffort`，并把空白 `defaultModelId` 视为缺省（回落到 `models[0]`）。

### ③ 终止用量留档（契约 585）

- 新端口 `XAgentSessionPort.captureUsageSnapshot`（`src/main/xagent/ports.ts`）→ `SessionManager.snapshotSessionUsage`（`src/main/engine/session/sessionUsageRuntimeCoordinator.ts`）：消息行 + 回退 / 检查点台账 + **实时在途快照**（`snapshotInFlightUsage`，按 `turnId` 取大整组替换，绝不与正式行双计）合成未分组 `UsageInfo`，带 `apiCalls`、`costUsd`、`resolvedModel` 与 `byModel`。
- `ChildRunner.terminateWithAbort`（`src/main/xagent/ChildRunner.ts`）统一取消与超时：**先采 `preSnap` → 立 `stopGate` 门闩 → `await sessions.cancel()`（有界窗口 `cancelAbortWaitMs`，默认 2s）→ 采 `postSnap` → 再 `finishTerminal` 删会话**。门闩期间 `handleSettled` 只把结果存进 `pendingSettleResult` 并等待，不会抢跑删会话。
- 防双计：`pickAuthoritativeUsage` **整源择一**（单调增强的 `postSnap` → `preSnap` → settle 结果），严禁逐字段拼装两套口径；`handleSettled` 仅在 settle 用量为空或仅 `approx` 而快照非 `approx` 时才改用快照；`dispose()` 对在途任务兜底落盘。
- `estimateCostUsd` 改走共享 `priceRowSegments` 分段计价（多模型各按自身费率求和，任一段有价即可出账）；`rollupDerivedUsageCost`（`src/main/usage/derivedCostRollup.ts`）透传 `byModel`，子会话删除后归并父会话仍保留分模型分账。

### ④ 跨内部回合折叠守恒（契约 585）

`settleEngineTurn`（`src/main/infra/turnSettle.ts`）：`fold()` 跨内部回合累加 `apiCalls`（混合显式 / 隐式回合置 `apiCallsEstimated: true`）与 `byModel` 分段（隐式回合按末回合 `resolvedModel` 补段，先暂存待显式分段出现后回填）；出账前校验 `Σ(各段 input/output/cached) ≡ 总量`，不匹配则整批放弃 `byModel`（宁少计分段也不违契约 213）。

### ⑤ 计费变体单列（契约 586，详见 [04-16-usage-stats.md](04-16-usage-stats.md)）

`FAMILY_RULES` 在 `k3.1-pro` 之前插入 `k3.1-pro-highspeed` 家族（标签 `k3.1 pro highspeed`），两倍费率不再被基础家族正则的 `\b` 吞并成一行「多种费率」。

### 关键文件

`src/main/engine/mcpToolHints.ts`、`src/main/xagent/{XAgentService,ChildRunner,ports,sessionPortImpl}.ts`、`src/shared/xagentResolve.ts`、`src/main/engine/session/sessionUsageRuntimeCoordinator.ts`、`src/main/engine/SessionManager.ts`、`src/main/infra/turnSettle.ts`、`src/main/usage/{usageGrouping,derivedCostRollup}.ts`。

### 验证

- 定向 `npx vitest run src/main/engine/mcpToolHints.test.ts src/main/xagent/XAgentService.test.ts src/main/engine/builtinMcp.test.ts src/main/infra/turnSettle.test.ts src/main/usage/usageGrouping.test.ts src/main/usage/derivedCostRollup.test.ts src/shared/xagentResolve.test.ts src/main/engine/SessionManager.xagentSeams.test.ts` → **8 文件 / 69 例全绿**；新增锚点覆盖「取消先 abort 后删会话并落盘快照 usage/apiCalls/byModel/costUsd」「effort 阶梯夹紧与默认档继承」「提示词原生子代理优先（中英双语）」「Σ分段 ≡ 总量才输出 byModel」「highspeed 与标准版异桶」。
- `xagent-boundary-guard` / `hooks-guard` / `arch-budget-guard` 通过；`npx oxlint` 改动文件 0 warning / 0 error；`tsc --noEmit`（node / web）本任务涉及文件 0 报错。按契约 417 **未跑全量**。

### 待用户实测

1. 只说「派子代理帮我检查某个文件」（不提 xagent / 其他引擎）→ 主 AI 应调引擎自己的原生子代理，**不出现** `cyberslots-agents` 工具卡。
2. 明确说「派 kimi xagent 审核……」（不指定模型 / 档位）→ `agent_spawn` 不传 `model` / `effort`，实际落在设置里的默认模型与默认档位。
3. 子代理跑到一半点停止（或等到超时）→ 任务卡与 `xagent-tasks.json` 保留取消前的 token / `apiCalls` / `costUsd`，父会话「本对话累计用量」同步包含该消耗。

---

## 13. 2026-11-18 收口：内置 MCP 清单预算 · 派生子会话工作区 / 信任继承

用户先要求「派 kimi 和 pi 的 xagent 独立出方案再红队审核」，结果当前 Antigravity 会话的工具面上只有 `agent_status` / `agent_wait` / `agent_send` / `agent_cancel`，**`agent_spawn` 根本不存在**；内置浏览器同样缺 `emulate` 与 `mock_route`。随后用户要求「你把 xagent 派发修复」，并把双路只读审核提的边界问题一并收口。

**判定：功能设计遗漏补齐 + 纯 bug 修复。**

- **设计遗漏**：三个内置 MCP server 的清单只按「工具齐全」规划，没规划宿主注入预算（Antigravity CLI 对 Skills + MCP Tools 设 20,000 token 上限，超限时按体积降序静默禁用最大工具）；`agent_spawn` 等描述还随引擎默认模型清单无限膨胀。
- **设计遗漏**：XAgent 派生会话只规划了「派生一个子会话」，没规划它与父会话的**工作区/隔离/信任继承边界** —— 隔离 worktree 父会话 `shared` 派发会被 `settings.workspaces` 拉回主仓、纯聊天父会话把自己的 scratch 目录当工作区、嵌套 `access:'worktree'` 从源仓 HEAD 起分支而非父检出、跨引擎派发丢失用户已信任状态、`forkFrom` 降级警告只落进随后销毁的隐藏子会话。
- **纯 bug**：`absorbChanges` 未等待子会话 `scanTurnEnd` 扫描落定就吸纳；`delete` 用字面量路径比较残留会话；Mock Schema 压缩过程丢了 `sequence[].fail` 枚举。

### 13.1 清单预算与 Schema 兼容（契约 621）

- **去重复 + 保约束（`src/main/browser/policy.ts`）**：抽出 `MOCK_SEQUENCE_STEP_PROPERTIES` 供 `sequence.items` 与顶层步骤字段共用，`sequence[].fail` 保留完整 `enum: [...MOCK_ABORT_REASONS]`；header map 收敛为 `HEADER_MAP_SCHEMA = { oneOf: [{ type:'object', additionalProperties: { type:'string' } }] }`，`batch.items` 改 `oneOf` + `urlPattern` 包裹，避免「无 `properties` 的裸 `object` / schema 型 `additionalProperties`」被 Gemini `convertMapToSchema` 判为非法。
- **`emulate` Schema（`src/main/browser/emulateTool.ts`）**：`geolocation` / `userAgent` / `viewport` 从 `["object","null"]` / `["string","null"]` 改单字符串 `type`，`extraHttpHeaders` 用 `oneOf` 包裹；`reset` 用 `enum` 声明可重置项。运行时仍兼容旧的 `null` 写法。
- **全量瘦身**：`computer/policy.ts` 的 `TARGET_PROPS` / `HANDLE_PROP` / 13 个工具与 `bgVariant`、以及 `navArgs` / `screencastTool` / `inputTools` / `auditTool` / `coverageTool` / `cssStylesTool` / `diagnosticsTool` / `performanceTool` 逐条压缩重复语义描述；`XAgentService.manifestJson()` 的 5 个工具同步瘦身。
- **引擎摘要预算（`src/main/xagent/XAgentService.ts`）**：`refreshCatalogSummary()` 整串 ≤260 字符时原样输出；超预算先保留**全部可用引擎 ID**、再逐项尝试升级为 `engine(default:<model>,effort:<effort>)`；仍超则按引擎边界截断并补 `... (+N more)`，**绝不在词中或括号内硬切**。
- **门禁（新增 `src/main/engine/builtinMcpBudget.test.ts`）**：锁 67 个内置工具（browser 49 + computer 13 + agents 5）wire JSON 总量 ≤45,000B、按 Antigravity 前缀 + `toolSummary` 展开后 ≤65,000B、单工具 ≤3,200B（`agent_spawn` ≤1,450B / `mock_route` ≤3,200B / `emulate` ≤1,950B），并递归禁止数组 `type`、无 `properties` 的嵌套 `object` 与 schema 型 `additionalProperties`；两条反例自检证明校验器「真会红」。终态实测：`mock_route` 3,190B、`emulate` 1,817B、browser 49 工具合计 31,313B，前台 / 后台展开总量均低于阈值。

### 13.2 派生子会话的工作区 / worktree / 信任继承

- **纯聊天父会话不继承 scratch（`src/main/xagent/ChildRunner.ts`）**：父 `chatMode !== 'work'` 时 `createDerivedSession` 传空 `cwd`、不传 `workspaceId` 与 `worktree`；子会话由 `makeScratchDir(id)` 另起独立目录并保持 `chat` 模式，删除时不会误删父 scratch，也不把内部目录写进信任列表。
- **工作父会话完整继承（`src/main/engine/session/sessionLifecycleOpsCoordinator.ts` 的 `createInner`）**：`derivedKind === 'xagent'` 且父为 `work` 时，`cwd` 优先取 `req.cwd || parentMeta.cwd`（不再被 `settings.workspaces[0].folders[0]` 覆盖），`workspaceId` 与 `effectiveWorkspaceRoots(parentMeta)` 一并继承 —— 父在隔离 worktree / 多根工作区时子会话留在同一组根，`shared` 收尾的变更吸纳才能命中。
- **嵌套隔离检出从父叉**：`access:'worktree'` 且父已有 `parentMeta.worktree` 时优先 `worktree.forkFrom(parentMeta.worktree, engine)`，用返回的 `pathMap` 换算 `cwd` 与全部根；无父检出才退回 `worktree.create(baseFolders, engine)`。
- **跨引擎信任传播**：对 `[cwd, ...parentRoots]` 逐根 `trust.isTrusted`；未信任按 `workspaceAutoTrust` 自动 `confirm` 或抛 `UntrustedWorkspaceError`（不绕过门禁）。跨引擎且来源为 `store` 的已信任目录改成**延迟 confirm**：非 worktree 路径直接补写目标引擎信任；worktree 路径在建好检出后才对非托管（直通）目录补写，托管检出本身由 `WorktreeService` 的 `inheritTrusted` 负责，避免建 worktree 失败时先把源仓信任写脏；同引擎派发不重复 `confirm`。
- **降级警告回传父会话（契约 369）**：`forkFrom` / `create` 返回的 `worktreeWarnings` 除写入子会话消息流外，经新增宿主端口 `appendSystemNote` 以 `⚠ [<子任务名>] …` 形式投递父会话，XAgent 子会话销毁后提示不丢。
- **变更吸纳时序（`absorbChanges`）**：改为 `async` 并沿 `scanSettle` 链等待子会话扫描落定（最多追平到稳定值），再判断父会话 `effectiveWorkspaceRoots` 中**任一有效根**与子会话 `cwd` 相同时按子会话根吸纳；`SessionManager.absorbChanges` / `XAgentSessionPort.absorbChanges` / `ChildRunner` 全链路改为可等待。删除会话时的残留目录比较改用 `isSameWorkspacePath`，大小写与尾斜杠差异不再误删/漏删。

### 13.3 关键文件

`src/main/browser/policy.ts`、`src/main/browser/emulateTool.ts`、`src/main/browser/{navArgs,screencastTool,inputTools,auditTool,coverageTool,cssStylesTool,diagnosticsTool,performanceTool}.ts`、`src/main/computer/policy.ts`、`src/main/xagent/{XAgentService,ChildRunner,ports,sessionPortImpl}.ts`、`src/main/engine/session/sessionLifecycleOpsCoordinator.ts`、`src/main/engine/SessionManager.ts`、`src/main/engine/builtinMcpBudget.test.ts`。

### 13.4 验证与待实测

- 定向：`builtinMcpBudget` / `emulateTool` / `XAgentService` / `sessionCoordinators.unit` / `BrowserServiceBuiltin` **5 文件 / 73 例**终态复跑全绿；同批次完整定向覆盖 25 文件 / 597 例、浏览器补充 10 文件 / 152 例、session 包 8 文件 / 65 例、`engineParity` 32 例全绿。
- 静态：`npm run typecheck`（node / web / mobile / tests 四段 + 全链守卫）通过；`arch-budget-guard` / `contract-verify` / `xagent-boundary-guard` / `scope:check` / `verify:artifacts` 通过。按契约 417 **未跑全量**。
- **待用户实测**：重载主进程后新开 Antigravity 会话，确认 `agent_spawn` / `emulate` / `mock_route` 均在工具面且可调用；在隔离 worktree 多根父会话分别以 `shared` / `worktree` 派发跨引擎子代理，确认子会话 `cwd` 不逃逸、变更能在父会话清单看到、父分支缺失时父会话收到降级提示。

---

## 14. 2026-11-21 收口：结论回传零截断 · `agent_wait` 投递结算 · 大正文远端按需取回

用户附手机截图报「xagent 结论回传有长度限制？把这些限制统统去除」—— 截图正文即回传结论在末尾被「摘要长度上限」截断。判据：**主体属功能设计遗漏** —— 「子代理结论必须完整交给父会话」这句语义从未被写成不变式，链路上反而叠了三层内容刀口；`agent_wait` 也从未定义「投递成功」判据。经 Kimi 跨引擎只读审核后用户追加裁定：**XAgent 是通用 MCP，不为某一引擎的帧上限（OMP 1 MiB）做特化处理** —— 目标引擎侧的特化拦截链路整体回退，只保留通用投递确认与失败补救（契约 641 / 642）。

### 14.1 内容刀口全清（契约 641）

- `@shared/xagent` 删除 `XAGENT_RESULT_MAX_CHARS`（原 `12_000`）。
- `XAgentTaskStore.upsert` / `update` 不再钳长 `resultSummary`；`ChildRunner` 终态直接取完整转录（原 `cutText` 删）、`dispose` 保留完整 `recoverySnapshot`（原 `cutTail` 删，交接续跑拿到的是全文而不是尾巴）。
- `formatMergedReturnPrompt` 去掉 `maxTotalChars` 总预算与逐条预算，合并回传不再出现 `…[truncated]` 尾标。
- `formatXAgentMessageView` 去掉 200 字 `compactValue` 单行压缩：多行结论按 `resultSummary:` + 缩进续行原样展开，工具卡明细与 `agent_wait` / `agent_status` 返回都吃同一条。
- 通用件不再为单一引擎的帧上限回填截断：外部引擎自身的帧上限属该引擎的传输约束，XAgent 侧只做投递确认与失败补救。

### 14.2 `agent_wait` 投递结算与失败回退 Auto-Return（契约 641）

- 通用 loopback 新增 `McpToolCallMeta.onDeliverySettled`（`src/main/infra/mcpLoopback.ts`）：响应**真正写完**（HTTP 200 的 `end` 回调且 `res.writableFinished`）才回调 `true`；`req aborted` / `res error` / 非正常 `close` 回调 `false`；首个结算态获胜且只触发一次，早于回调注册的断连在注册时**立即重放** `false`。
- `XAgentService.deliverWaitResult` 只在 `true` 时 `markReturned`；`false` 时回滚该批任务的 `returnedToParent` 并立即调度 Auto-Return 补救，日志事件 `wait.delivery_failed`（`@shared/xagentLogEvents` 与 `.agents/skills/xagent-diagnostics` 白名单同步）。三参旧调用保留即时标记的兼容路径。
- 判定客户端断连**只读传输层中止/关闭事件**，不得用 Node `req.destroyed` —— 读完请求体后 `autoDestroy` 恒为 `true`，实测会把成功响应误挂到超时。

### 14.3 流式正文 O(1) 累计

原实现每次 `text.delta` 都整段拼接并对全文 `split` 求尾部摘要（长结论下近似平方级）。改为 `turnTextChunks` 分块累计 + `materializeTurnText` 结算时拼回 + `LIVE_TAIL_WINDOW_CHARS = 4_096` 有界尾窗，实时摘要只读尾窗，150ms 节流不变。

### 14.4 启动错误全文保留

`EngineStartError.fullMessage` 保留脱敏后的多行原文，XAgent `error` 与失败卡优先取它，不再被 `normalizeErrorMessage` 的 1,000 字单行归一提前吃掉（平台原始错误仍由 `raw` 侧上限单独守护）。

### 14.5 远端大正文按需取回（契约 642）

- `stripXAgentTaskPayloadsForRemote` 剥离 `xagent.tasksChanged` / `xagent.askReturnReady` 里的 `resultSummary` 与 `error`。
- `session.runtime` 里 `owner:'host'` 后台任务超 `REMOTE_RUNTIME_ERROR_INLINE_MAX`（4,096）的 `error` 不再随帧下发 —— **两条通道同堵**，只堵一条仍会撞 128KiB 回放窗并让中继断连。
- 手机端 `TaskCard` 接 `detailDeferred`：`detailMatchesTaskPrompt` 保住 `briefOnly` 语义（不重复渲染「结果摘要」段）、`autoFetchKeyRef` 按 key 去重使失败后不自动重试（只留手动重试）、运行中已展开的卡转终态时自动补拉；全文一律经 `session.messageBody` 取回。

### 14.6 账本与通道配套

- 终态不再双存 `resultSummary` + 同文 `recoverySnapshot`（有结论时显式清空快照，无新结论的失败仍保留既有快照）。
- 写盘失败保留 `dirty` 并按 1s→30s 指数退避重试；**退避期间新更新只标脏**，不得把退避打回 200ms 刷盘。
- MCP stdio 输出改串行队列（`writeChain`）+ `drain` 背压等待，多个大结果并发时不持续积压内存。
- `deploy-standalone.sh` 的 `MAX_PAYLOAD` 统一到 32 MiB，与 `relay.js` / `relayLeg.ts` 同源；`relayPayloadLimit.test.ts` 把部署脚本纳入同口径校验（只改一处必红）。

### 14.7 关键文件

`src/shared/xagent.ts`、`src/shared/xagentReturnPolicy.ts`、`src/shared/xagentMessageView.ts`、`src/shared/xagentLogEvents.ts`、`src/shared/errorDetail.ts`、`src/shared/engineEventOwnership.ts`、`src/shared/sessionRuntimeSelect.ts`、`src/shared/taskCardViewModel.ts`、`src/main/xagent/{XAgentService,ChildRunner,XAgentTaskStore,resumePrompt}.ts`、`src/main/infra/{mcpLoopback,mcpServerScript}.ts`、`src/main/engine/{engineError.ts,session/sessionEventHandlers.ts,session/sessionPersistenceHelpers.ts}`、`src/main/remote/{settingsProjection,xagentRpc,RemoteProjectionSubscriber}.ts`、`mobile/src/components/TurnParts.tsx`、`resources/relay-server/deploy-standalone.sh`、`.agents/skills/xagent-diagnostics/scan.mjs`。

### 14.8 验证与待实测

- 定向：**24 文件 / 671 例全绿**（XAgent 服务 49、loopback 21、MCP 脚本 13、settings 投影 71、`xagentRpc` 6、远程后台投影、session 协调器、`TurnParts` defer 12、`xagentMessageView` / `xagentReturnPolicy` / `errorDetail` / `turnFold` 等）；Kimi 审核后追加的退避与宿主任务 `error` 两条用例复跑 **3 文件 / 131 例全绿**。
- 静态：`npm run typecheck` 四段（含 `arch-budget` / `contract-verify` / `hooks-guard` / `ui-guard` / `xagent-boundary` / `verify:artifacts` 守卫链）通过；`agents-md sync` + `check` 通过。按契约 417 **未跑全量**。
- **待用户实测**：① 派一个产出 20 万字符以上结论的子代理，确认父会话收到的回传、`agent_wait` / `agent_status` 返回、任务卡明细、续跑交接现场全部逐字完整；② `agent_wait` 阻塞等待期间主动断网或取消，确认该任务**没有**被标成已回传，且 Auto-Return 随后补回一份完整结论；③ 让子代理以超大错误失败，手机端「后台任务」不爆帧、点开任务卡仍能取到完整错误全文。

---

## 15. 2026-11-21 新增：XAgent 断点续跑与原代理再派发

用户先问「各个 xagent，能在意外中断后提供让 agent 调用使得断点继续的功能吗」，随后追加「再加一个给原有 agent 继续派发新任务的？」。判据：**新增能力 / 功能设计补齐** —— 原工具面只有 `agent_spawn / agent_wait / agent_send / agent_cancel / agent_status`，既没有应用重启后的任务续跑入口，也没有在旧 Agent 上下文中派发新目标的办法；本轮扩为 7 工具，并由 XAgent 协调层统一覆盖全部目标引擎，不为单个引擎另写恢复逻辑。

### 15.1 工具语义（契约 643）

- **`agent_resume(task_id)`**：只接受 `interruptedByRestart` 的任务；父会话已关闭、任务已被 retask 取代、或同一子会话已有其他活动任务时拒绝。保留原 `taskId` 与任务卡，优先复用原子会话，经现有 `SessionManager.prompt` 懒唤醒并沿用引擎原生 `engineSessionId`；原子会话丢失时走 `restarted_with_handover`，使用原任务书与最近恢复快照新开子会话并显式返回 `degraded: true`。重复调用返回 `alreadyActive`，不重复投递。
- **`agent_retask(task_id, prompt)`**：只接受终态源任务，生成新 `taskId`、新目标与新任务卡；旧任务的 `resultSummary`、终态与费用不改写。源任务写入 `supersededByTaskId` 后永久禁止 resume；同一 `childSessionId` 已有活动任务时返回 `agent_busy`，要求改用该活动任务的 `agent_send`。原会话存在时复用上下文，丢失时显式 `retasked_with_handover`。

### 15.2 生命周期、清理与复用边界

- **终态与保留期分层**：正常完成、取消、超时只关闭引擎运行时并保留派生子会话；运行中应用退出时保留现场与完整恢复快照；父会话关闭或终态记录超过 14 天（或账本超过 300 条）才真正删除子会话。父关闭先写 `parentClosedAt` 再取消/清理，堵住并发 resume/retask 复活窗口。
- **复用前等待**：retask 先等待源任务 `releasePromise`（上限 5 秒），再采集当前子会话基线并同步模型、思考档、权限；`close` 本身幂等，MCP handler 不会因引擎 `dispose()` 卡死而无限挂起。取消与保留期清理的 close 等待同样有上限。
- **取代与 prune 账务**：retask 创建时同步写入 `childSessionId` 与 `supersededByTaskId`，避免同 tick prune 看不到引用；后代仍保留时，prune 把祖先的 `usage` / `costUsd` 与既有 `usageCarriedForward` / `costCarriedForward` 折叠进最近后代，并按依赖顺序处理乱序批次，清除指向已删后继的悬空 `supersededByTaskId`。共享子会话只要仍有账本记录引用就不得删除。
- **退出持久化**：应用退出期间迟到的 `createDerivedSession` 绑定仍强制 `flushNow()`，重启后不会留下无人引用的子会话。

### 15.3 多代任务用量守恒

- 用量归并改为**任务快照自洽**：`getDerivedSessionIds` 不再返回会话级 live 来源；每个 `childSessionId` 只允许活动任务或 `startedAt` 最新一代读取实时累计快照，祖先读取自身已冻结的任务快照，避免「旧任务回传刷新 `updatedAt` 后抢走当前会话累计」。
- 任务内拆分为 `usageCarriedForward`、`usageBeforeHandover`、当前段三类独立快照，`snapshotKey` 分别为 `xagent:<id>:carried`、`:before-handover`、`xagent:<id>`，rollup 不会把同一子会话的多代任务误吞。
- 终态任务也允许重读最新快照，补齐 close 时的后台冲账；token 总量或费用下降时拒绝覆盖，保持单调。终态快照加 5 秒缓存，避免用量面板每次查询都从磁盘加载历史子会话消息。
- 终态卡片通知、`onTaskTerminal` 与父会话通知分别隔离；任一投影/通知异常都会记录 `child.projection_failed`，但 waiter 结算、Auto-Return 与运行时释放照常执行。

### 15.4 关键文件

`src/main/xagent/{XAgentService,ChildRunner,XAgentTaskStore,ports,sessionPortImpl,projections,resumePrompt}.ts`、`src/shared/{xagent,xagentStateMachine,xagentLogEvents,xagentMessageView,mcpToolName}.ts`、`src/main/usage/derivedCostRollup.ts`、`src/main/engine/mcpToolHints.ts`、`.agents/skills/xagent-diagnostics/scan.mjs`。

### 15.5 验证与待实测

- 定向：**15 文件 / 120 例全绿**，覆盖 8 引擎 resume、retask 复用、handover、终态保留/父关闭清理、乱序多代 prune 压缩、release 超时、终态投递异常、快照重算与不降级、取消上限；真实 `SessionManager` seam 用例日志确认 `resumed: true` 并沿用原 `engineSessionId`。
- 静态：`typecheck:node`、`typecheck:mobile`、`typecheck:tests`、`arch-budget`、`check-reuse`、`xagent-boundary`、`scope:check` 通过；本批 23 个文件定向 `oxlint` 0 警告 / 0 错误。完整 `typecheck:web` 被并行会话的 `antigravityWorkflowLog.ts` 生命周期守卫阻断，未归因本功能。按契约 417 **未跑全量**。
- **待用户实测**：① 派一个长 XAgent 后运行中重启应用，让父 Agent 调 `agent_resume`，确认原任务卡恢复、最终结果只回传一次；② 对已完成任务调 `agent_retask`，确认新任务卡沿用原上下文且旧结果与用量不变；③ 连续多代 retask 后等 prune 掉中间任务，确认总用量不变、原 Agent 仍可继续派发；④ 引擎进程卡在 dispose 时点击停止或 retask，确认 MCP 调用按上限返回而非无限挂起。

---

## 16. 2026-11-23 新增：双端界面触发（桌面输入框按钮 / 移动端加号菜单）

用户先问「现在 xagent 只能自然语言触发，怎么给桌面和移动端设计一套界面触发的方式呢？交互要自然简单，界面要优雅美观」，随后逐条收敛边界：**不要 `@` 提及**、**不要绕过主代理的直派旁路**（子会话看不到父会话历史、任务卡与回传因果会断链）、**不做 XAgent worktree**（统一 `access: 'shared'`，隔离交给既有 Race / 会话 worktree）、**不要自动选引擎、必须手动指定**、**复用已有引擎选择器**。判据：**功能设计补齐** —— 原设计只规划了 MCP 自然语言触发面（契约 584「明确点名才走 xagent」），缺「发令前」的结构化入口；若只补 UI 不补协议，就会退化成把参数串塞进用户正文，或让模型自行猜引擎与模型。

### 16.1 交互心智

单次生效的「委派模式」，与 `Goal` 同构：选 1~N 个目标引擎（可微调模型 / 思考档 / DSH 模式）→ 照常输入正文（移动端可直接语音）→ 发送。消息仍交给当前主代理，主进程在正文前附加一段**不可见**的版本化调度信封；发完即清空，不污染下一条普通追问。与输入态 `goalMode` 双向互斥，与 `Plan`、运行态 `goalActive` 兼容。

### 16.2 共享契约（`src/shared/xagentDispatch.ts`）

- `XAgentDispatchSpec` v1：`targets` 最多 **6** 个、`engine` **必填**（无「自动」语义）、可选 `modelId` / `effort` / `agentPreset`、可选 `dispatchId`（`[A-Za-z0-9_-]{1,64}`）。
- `sanitizeXAgentDispatch`：拒绝 `access` / `worktree` 注入、未知引擎、重复引擎、非法 `dispatchId`；`agentPreset` 仅在 `engineSupportsAgentPreset(engine)` 时保留（契约 311/450）；可选 `availableEngines` 过滤。
- `canSessionTriggerXAgent`：复用 `sessionPolicyFor`（归档 / sidechat / 旧 `raceId` / 派生会话一律不可用）+ `isCallerEngineSupportedForXAgent(engine, 0)`，`xagentEnabled === false` 关闭，`hostDispatchVersion` 低于 v1 时关闭。
- `formatXAgentDispatchEnvelope`：版本化英文信封，强制调用 `cyberslots-agents`（不得走原生子代理）、`access: "shared"`、未指定的 `model` / `effort` / `agent` 一律 `OMIT`（沿用引擎默认，契约 584）、每个目标带 `target_index`，多目标并行。
- `withoutXAgentDispatchId`：撤回 / 重发 / 队列编辑回填时剥离旧幂等键，避免新发送被旧任务去重吞掉。
- 双端共享文案：`src/shared/i18n/xagentDispatch.ts`（中英 13 键，`{n}` 插值一致）。

### 16.3 主进程唯一拼文点与失败语义

`src/main/engine/session/xagentPromptEnvelope.ts` 提供 `applyXAgentDispatchEnvelope`，由 `sessionPromptCoordinator` 在**直发 / `steer` / 主进程自动出队 / 远程 `session.send`** 四条路径上各调用且只调用一次：

- `displayText`、自动标题、消息落库、`user.echo`、steer 回显、远程消息投影全部保持用户原文，不含信封；`xagentDispatch` 作为结构化字段随消息 / 队列项 / 撤回结果透传。
- 能力复验失败（总开关关闭、切到不支持引擎、归档 / sidechat / 派生会话、旧宿主）抛 `XAgentDispatchUnavailableError`，**绝不静默剥离后按普通消息发出**；空正文且无附件 / 选区同样硬拒（只选引擎不写文字不能发送）。
- Electron IPC 会丢掉自定义 `code`，`isXAgentDispatchUnavailableError` 同时匹配 `instanceof`、`.code`、`message` 哨兵与字符串，保证渲染层 / 远程层都能识别。

### 16.4 派单幂等（`src/main/xagent/dispatchSpawn.ts` + `XAgentService.ts`）

`agent_spawn` 新增可选 `dispatch_id` / `target_index`（`additionalProperties: false` 不变）。`handleSpawn` 在 `await getCatalog()` **之前**同步注册 `(parentSessionId, dispatchId:targetIndex)` 单飞表，`finally` 清理，并在异步窗口后复核账本：活跃与 `completed` 任务直接返回 `deduplicated: true` 的同一 `taskId`；`failed` / `cancelled` / `timed_out` 允许重试。并发重复调用不会双倍派生子会话。

### 16.5 队列、阻断与撤回

- `OutboxStore.enqueue` 拒收 `goal` 与 `xagentDispatch` 并存、以及空正文（无文本 / 附件 / 选区）却带 spec 的入队。
- `SessionQueueCoordinator`：入队前复验能力；阻断队首记入 `blockedHeadBySession`，同一项不重复重试，删除 / 移走 / 手动 `steerQueued` / `settings.xagent.enabled` 重开后清记并唤醒下一条，避免 500ms 空转。
- 阻断反馈改**瞬态**通道 `IPC.outboxDispatchNotice` → 桌面 Toast，不再往消息库写持久化系统公告（契约 306）；手动 steer 失败只由返回值驱动 Toast，不重复落盘。
- 撤回（`undoToMessage`）、`turnOrdering`、`steerEchoTracker`、`messageFold`（按 `xagentDispatchSignature` 深比较）与 `pendingMessages` 中止回填全链路保留 spec 并剥离旧 `dispatchId`。

### 16.6 桌面 UI

- 底栏 `<Bot>`（`src/renderer/src/components/composer/XAgentTriggerSlot.tsx`）纳入 `composerBarLayout` 的 `AnimatedBarItem` 优先级（`plan / permission / swarm / tower / race / xagent / goal`）；窄栏退入 `+` 菜单，激活态优先留存；按钮 `buttonRef` 与浮层锚点 `anchorRef` 分离，避免隐藏按钮覆写 `+` 菜单锚点导致浮层漂移。
- `XAgentPopover`：`PopoverSurface`（`open={menuOpen}` + `leaving`）+ 短名 2 列引擎网格（**无「自动选引擎」**）+ 多目标切换胶囊 + 折叠的「模型与思考深度」（复用 `ModelCatalogView`，思考档走 `EFFORT_LABEL_KEYS` 中性墨色，DSH 模式仅 `engineSupportsAgentPreset` 时展示）+ 达上限禁用未选引擎、已选但不可用引擎仍可取消。
- 卡内 `XAgentDraftRow`（输入卡内部顶端，不破 `TopRails` 咬合，契约 70）；未选目标仅开浮层时 `xagentActive` 保持 false，避免误亮 `+` 金点与闪现快捷钮。
- `UserMessageFlagBadge` / `QueueFlagBadge`（`@shared-ui` 薄包装）同批收编 `sentAsGoal` 与 XAgent（契约 202）：气泡下方「已请求跨引擎委派 · Codex · Claude」、队列行 `Bot` 徽标 + 多目标计数。
- 关闭 XAgent 或切到不支持引擎时，已存在的目标芯片仍**可见可删**（只隐藏 `+` 与配置入口），杜绝「看不见也删不掉」的死锁草稿。

### 16.7 移动端 UI

- `+` 会话选项菜单新增 `XAgentTriggerMenuItem`（等高行 + `h-5 w-5` 图标槽 + 右侧状态微标），动作顺序 `haptics → setShowMore(false) → 开抽屉`；激活态 `+` 变 `--accent` 并在右侧钉出 32px 快捷 `<Bot>` 钮（`onPointerDown` 防软键盘收起）。菜单项不依赖 `runtime.modes`，冷启动 / 离线也能打开。
- `XAgentConfigSheet`：`Sheet dock`（无 grabber、无硬线、`dismissable={false}`、`useBackIntercept`、安全区由 Sheet 自带）+ 暂存 `draft`（点「应用」提交、`X` / 返回丢弃、点「清除」直接清空关闭）。引擎选择**直接复用 `EnginePicker`**（向后兼容扩展 `selectedIds` / `maxSelected` 多选：短名 `DSH` / `Claude Code` 不截断、未安装置灰、选中抬升胶囊）；多目标胶囊位于 Inset Grouped Card 外；模型 / 思考档 / DSH 模式复用 `SelectSheet`（`dismissable={false}`），目录经 `useEngineSettingsCatalog` + `engineTargetModel.ts` 展示人类可读名称（与赛马共用中性目录原语，赛马默认档逻辑零回退）。
- 卡内 `XAgentDraftRow` 芯片行计入 `hasAnyDraftRows`（顶距收紧），但**不计入** `hasSendableContent`（纯选引擎禁发）；`hasComposerActivity` 含 `xagentOpen || xagentController.active`，Auto-Return 让行。
- 队列行 `SessionQueueRows` 切入 `QueueFlagBadge`；气泡 `MessageBubble` 切入 `UserMessageFlagBadge`；移动端未安装 `xagentDispatchVersion` 的旧宿主隐藏全部入口（fail-closed）。

### 16.8 远程与离线

- `PublicSettings.xagentDispatchVersion = 1` 能力投影；`canMobileSessionTriggerXAgent` 在 `session` / `settings` 未就绪或版本不足时一律 false。
- `session.send` / `session.enqueue` / `session.steerQueued` 透传 spec；`ingestXAgentDispatch` 在落盘附件**之前**校验；`4012`（`xagent_dispatch_unavailable`）在 `throwAsRemoteError` 单点映射，`synced: true` 的 steer 不再退化成 `-32000`。
- 移动端 `remotePersist` 持久化队列项 spec，水合时 `sanitizeXAgentDispatch` 清洗；`4012` 暂停本机队首（`nextAt: Infinity`）且 `busy` 翻转不触发重派（防 RPC 风暴），失败项用 `findLocalHeadMove` 归位本机段队首；`4003` / 发送失败还原完整草稿（文本 + 附件 + 选区 + 目标）。

### 16.9 关键文件

`src/shared/xagentDispatch.ts`、`src/shared/i18n/xagentDispatch.ts`、`src/main/engine/session/xagentPromptEnvelope.ts`、`src/main/xagent/dispatchSpawn.ts`、`src/main/xagent/XAgentService.ts`、`src/main/outbox/{OutboxStore,types}.ts`、`src/main/engine/session/{sessionPromptCoordinator,sessionQueueCoordinator,sessionCoordinatorAssembly,sessionRuntimeFacadeHelpers,steerEchoTracker,turnOrdering}.ts`、`src/main/remote/{rpcShared,rpcSessionRoutes,rpcSessionControlHandlers,settingsProjection,RemoteProjectionSubscriber}.ts`、`src/shared-ui/{hooks/useXAgentDraftController.ts,components/{XAgentDraftRowView,UserMessageFlagBadgeView,QueueFlagBadgeView}.tsx}`、`src/renderer/src/components/{XAgentDraftRow,UserMessageFlagBadge,QueueFlagBadge}.tsx`、`src/renderer/src/components/composer/{XAgentTriggerSlot,XAgentPopover}.tsx`、`mobile/src/components/{XAgentConfigSheet,XAgentTriggerMenuItem,XAgentDraftRow,engineTargetModel}.tsx`、`mobile/src/pages/session/xagentMobileCapability.ts`。

### 16.10 验证与待实测

- 定向：**25 文件 / 229 例全绿**（`xagentDispatch` / `xagentPromptEnvelope` / `xagentDispatchFlow` / `xagentDispatchRpc` / `XAgentService.dispatchIdempotency` / `OutboxStore` / `XAgentUi` / `XAgentMobileUi` / `EnginePicker` / `SessionPage.queueAndUndoGuards` / `composerBarLayout` / `chatStore.steerLive` / `outboxBridge.rollback` / i18n 与 parity）。
- 静态：`tsc` web / mobile / tests / node 四段 + 23 项守卫（`hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget` / `check-deps` / `xagent-boundary` / `rpc-wire` / `ipc-surface` / `arch-hub` 等）通过；XAgent 相关文件 `oxlint` 0 告警。按契约 417 **未跑全量**。
- **待用户实测**：① 桌面点底栏 `<Bot>` 选 2 个引擎并各改模型，发送后确认子代理按指定引擎派发、气泡下方与队列行徽标正确；② 窄窗把按钮挤进 `+` 菜单后打开，确认浮层锚定不漂移；③ 排队后关闭 XAgent，确认队首保留并弹提示、无重复系统公告；④ 移动端 `+` → 「跨引擎子代理」确认与「新建对话」同款引擎网格、无「自动选择」、取消全部勾选仍可应用清空；⑤ 撤回该消息，确认目标芯片随正文回到草稿。

---

## 17. 2026-11-25 收口：多选引擎网格去掉行尾对号（选中态只留白底抬升）

用户附手机端「跨引擎子代理」抽屉截图提「**已选中的引擎右侧不要有对号**」，追问范围后裁定「**都去掉**」（移动端与桌面端同步）。判据：**功能设计遗漏 / 选中态视觉通道收口**（非纯代码 bug）—— 引擎网格的选中态自始由抬升白底滑块承载（单选档滑动滑块；网格是等权均分的定宽格，契约 265），§16 加多选档时又在格内尾部追加一枚 12px 对号，同一件事出现两个视觉通道；且这枚对号不参与均分：手机端把「品牌图标 + 名字」整体推离列轴（已选格图标与未选格不同轴），桌面 2 列网格 `flex-1` 文字 + `ml-auto` 对号把短名挤到左侧、右端留一大块空白。属「多选档只按『一眼看出选中』追加标记、未按引擎网格既有选中视觉通道与对齐公理规划」的设计遗漏。

### 17.1 改法

- `mobile/src/components/EnginePicker.tsx`：删 `lucide-react` 的 `Check` 导入与格内尾部 `{multi && active ? <Check size={12} className="shrink-0 text-accent" /> : null}`；多选选中态只剩 `bg-bg shadow-[0_1px_4px_rgba(0,0,0,.18)] text-ink`，命中语义仍由 `aria-pressed` 承载。
- `src/renderer/src/components/composer/XAgentPopover.tsx`：删 `Check` 导入与 `{selected ? <Check size={12} className="ml-auto shrink-0 text-accent" /> : null}`；选中态仍为 `bg-bg font-medium text-ink shadow-sm`。
- **一律不变**：单选档的滑动白底滑块（`!multi && pill`）、未安装隐藏 / 达 `maxSelected` 禁点 / 已选但不可用引擎仍可取消、多选档不展开 DSH 附翼、多目标胶囊与「模型与思考深度」二级视图；模型列表行尾的 Accent 勾号（契约 102）是列表行「当前值」标记，与网格格内选中态不是同一件事，不动。

### 17.2 回归锚点与验证

- `mobile/src/components/EnginePicker.test.tsx`：多选用例补断言 —— 已选格内 `svg` 恰 1 个（只有品牌字形）、`.lucide-check` 为 `null`。
- `src/renderer/src/components/composer/XAgentUi.test.tsx`：桌面浮层用例按 `bg-bg` 筛出已选格，同构断言 1 个 `svg` 且无 `.lucide-check`（夹具为 2 个已选引擎，断言计数兼作选择器有效性的自检）。
- 定向 `npx vitest run mobile/src/components/EnginePicker.test.tsx mobile/src/components/XAgentMobileUi.test.tsx src/renderer/src/components/composer/XAgentUi.test.tsx mobile/src/components/EnginePickerSheet.test.tsx` → **4 文件 / 25 例全绿**；`npm run typecheck` 四段与全链静态守卫通过，改动 4 文件 `oxlint` 0 warning / 0 error，`node scripts/scope-guard.mjs` 通过。按契约 417 **未跑全量**；双端观感**待用户实测**。

---

## 18. 2026-11-26 收口：提问气泡下的跨引擎委派标记单行不折行

用户附手机端会话截图提「**提问气泡下的跨引擎委派不要换行**」—— 单目标（`Antigravity (gemini-4-hydrogen · xhigh)`）的委派标记在手机上折成两行、右对齐参差。判据：**功能设计遗漏**（非纯代码 bug）—— §16.6 / §16.7 把 `sentAsGoal` 与 XAgent 收编进同一枚共享徽标时，只按「两个标记并排成一行」规划，行容器直接沿用 `flex flex-wrap`，且徽标整体挂在气泡的 `max-w-[80%]`（桌面）/ `max-w-[85%]`（手机）宽度包裹层**之内**：`formatXAgentDelegationLabel` 会拼出「已请求跨引擎委派 · 引擎 (模型 · 思考档)」这类长文案，逼近窄屏整行宽度，多目标必折行；反过来短气泡（`hi`）又会被徽标撑宽。

### 18.1 改法

- `src/shared-ui/components/UserMessageFlagBadgeView.tsx`（双端唯一视觉实现）：行容器 `flex flex-wrap items-center justify-end gap-x-2 gap-y-0.5` → `flex max-w-full min-w-0 flex-nowrap items-center justify-end gap-2`；Goal 项补 `shrink-0 whitespace-nowrap`，跨引擎委派文案包进 `min-w-0 truncate whitespace-nowrap`；新增可选 `wrapXAgentLabel(node, label)` 渲染插槽 —— 截断兜底按端内能力注入，`@shared-ui` 仍不依赖端内 `Tip`（R7-P 纯净性不变）。
- `src/renderer/src/components/stream/leaves/UserBubble.tsx`：新增 `flex w-full min-w-0 flex-col items-end` 外壳，气泡本体保留 `min-w-0 max-w-[80%]`，徽标放在该包裹层之后独占一行可用宽度。
- `mobile/src/components/MessageBubble.tsx`：`<UserMessageFlagBadge>` 提到 `max-w-[85%]` 容器之后、`flex flex-col items-end pt-3 pb-1` 之下，与桌面同构。
- `src/renderer/src/components/UserMessageFlagBadge.tsx`：经 `wrapXAgentLabel` 给单行截断文案挂 `<Tip content={label} side="bottom" align="end" onlyOverflow>` —— 只有真被截断时悬停出全文，未截断零打扰；手机包装器保持单行省略（无 Tip，`mobile/src/components/UserMessageFlagBadge.tsx` 未改）。

### 18.2 回归锚点与验证

- `src/shared-ui/components/XAgentViews.test.tsx`：断言行容器含 `flex-nowrap`、不含 `flex-wrap`；委派文案含 `truncate` / `whitespace-nowrap` / `min-w-0`；Goal 项含 `shrink-0` / `whitespace-nowrap`；并断言 `wrapXAgentLabel` 插槽把 `label` 透传给包装器。
- `src/renderer/src/components/composer/XAgentUi.test.tsx`、`mobile/src/components/XAgentMobileUi.test.tsx`：同构断言双端气泡里徽标行 `flex-nowrap` / `max-w-full`、文案 `truncate`，手机端另断言徽标行**不在** `.max-w-[85%]` 容器内。
- 定向 `npx vitest run`（11 文件 / 72 例）全绿：`XAgentViews`、`XAgentUi`、`XAgentMobileUi`、`MessageItem.sentAsGoal`、`MessageBubble.{sentAsGoal,overflow,bubblePadding,fileChip}`、`MessageItem.{bubbleCardPadding,copyQuestion}`、`SessionPage.undo`。
- `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0，改动文件 `oxlint` 0 warning / 0 error；离屏 Chromium 排版探针（390×844 与 360×800，样式取自 `build:mobile` 产物）实测标记行 `getClientRects().length === 1`、行高恒 16px、文档零横向溢出，短气泡宽度不受徽标影响。按契约 417 **未跑全量**；双端观感**待用户实测**。

---

## 19. 2026-11-28 收口：等待期观测 · 取消/超时正文抢救 · 取消投递结算（契约 714）

用户先问「查对话为何子代理都超时了？」，实机日志（`main-*.jsonl` / 子会话消息库 / 引擎 wire）排查后的结论是：**没有任何系统级硬超时**（`xagent.taskTimeoutMin` 为 120 分钟从未触顶），三个子代理卡全被同一条链路掐断 —— `agent_wait` 只返回 `status` / `updatedAt` / `elapsedMs`，父代理看不出子代理是在长思考还是在流式吐终稿，于是每次等待窗超时就 `agent_send` 催一下；而支持 mid-turn steer 的引擎（本次 `kimi/k3.1-pro`）会因此**整轮丢弃已想完的思考**重开回合（三次分别丢弃 149s / 98s 的思考），最终在它已吐出 5,485 字终稿时被 `agent_cancel` 掐断，回执却因未采集已流正文而显示 `(no output text)`，取消回执还因未做投递结算而拖到 41 分钟后才送达（日志里 826 条 `return.scheduled`）。随后用户要求「派子代理和 kimi xagent 审核，有问题修复再派审核 loop」，按此跑完四轮「审核 → 修复 → 回归 → 复核」。

**判据：功能设计遗漏（三处，非纯代码 bug）** —— ⓐ 等待期没有观测面（跨引擎子代理自始只按「状态 + 时间戳」规划，没规划「在思考 / 在写 / 在跑哪个工具、已吐多少字、多久没动」）；ⓑ 取消 / 硬超时不是内容出口（只规划了用量快照抢救，正文只读一次会话转录，遇到引擎 `cancel` 清 `turnText`、或复用子会话里仍有上一代 `turnFallback` / `turnPlanDoc` 时必然空正文或串台）；ⓒ 取消路径没规划投递结算（`agent_wait` 已按契约 641 走「写完才置 `returnedToParent`」，`agent_cancel` 只 return 结果就作数，`onTaskTerminal` 于是把同一份结果又排进 Auto-Return）。

### 19.1 活跃度观测：`liveProgress`（仅内存态、只挂活跃任务）

- `src/shared/xagent.ts`：新增 `XAgentLiveProgress`（`phase` / `toolCallCount` / `outputChars` / `thinkingChars` / `lastActivityAt` / `idleMs`）与 `XAgentTaskPublicView.liveProgress?`。字段**只驻留内存**，`XAgentTaskStore` 落盘结构不变，也**绝不**携带正文、工具入参或工具输出。
- `src/main/xagent/childActivity.ts`（新叶子，下沉以守 `ChildRunner.ts` 400 分支预算）：`recordChildActivityEvent` 在 1.2s `pushProgress` 节流门**之外**按事件 O(1) 更新 —— `thinking.delta` → `thinking`、`text.delta` → `writing`、`tool.upsert` → `tool:<名截 48 字>`（全闭环后回落 `running`），`turn.started` / `session.status: running` / `permission.*` 只刷新 `lastActivityAt`；`buildChildLiveProgress` 在 `settled` 或非活跃状态返回 `undefined`，`awaiting_approval` 强制映射同名 phase。字符数单调累计（跨两次 `agent_wait` 可比对是否推进），不因新回合重置。
- `src/main/xagent/ChildRunner.ts` `getLiveProgress(taskId, taskStatus)`：`!run || settled` 返回 `undefined`，避免终态残影。
- `src/main/xagent/XAgentService.ts` `projectTask()` 成为**唯一投影入口**：`listTasksForParent`、`agent_wait`（含超时回包）、`agent_status`（单任务 / 列表）、`agent_resume`、`agent_retask`、`agent_cancel` 以及注入 `ReturnScheduler` 的 `projectTask` 回调全部走它；`toPublicTaskView(task, now, liveProgress)` 只在 `isXAgentActiveStatus(task.status)` 时附字段，终态自动省略。
- 远端：`liveProgress` 约百字节且只现于活跃任务，保留在 `xagent.tasks` / 推送投影里；大正文仍按原策略剥离（`stripXAgentTaskPayloadsForRemote` 不动）。

### 19.2 取消 / 超时的正文抢救与跨代掩码

- `ChildRunner.terminateWithAbort`（`agent_cancel` / 界面停止 / 硬超时三路共用）：在 `sessions.cancel` **前后双采** `sessions.transcript(childSessionId)` 取更长者；两者皆空时回落到子代理流转录**最后一条**通过 `isEngineBookkeepingText` / `isFenceOnlyText` 过滤的 `kind === 'text'` 正文（禁拼接所有 text —— 会混入工具间碎语与被打断回合的残句；禁截断，守契约 641）。父会话已关闭（`parent_closed`）不抢救。
- 异常隔离：`safeCaptureUsageSnapshot` / `safeEstimateCostUsd` 各自独立 try，用量快照或计价抛错不再连带丢弃 `salvagedSummary`；`handleSettled` 与 `dispose()` 的恢复快照同样走安全包装。
- 跨代掩码（`retask` / `resume` 复用同一个 `childSessionId`）：`start()` 记录 `initialTranscriptBaseline`；`sawTurnTranscriptReset` 由 `updateTurnResetTracking` 维护 —— `turn.started` 置位 `sawTurnOpen`、`turn.ended` **同步复位**（严格对齐 `SessionManager.host.turnOpen` 的删改时序），避免 `turn.started → turn.ended → 晚到裸 text.delta / 隐式工具回合` 绕过掩码；`resolveEffectiveChildTranscript` 在「掩码命中且需要回落」时从流转录取新正文。正常 settle 与 dispose 也走同一过滤，杜绝上一代 `turnFallback` / `turnPlanDoc` 冒充本代结果。

### 19.3 取消投递结算与回传收口（契约 641 / I9 / I10）

- `XAgentService.handleToolCall` 把 `meta`（含 `onDeliverySettled`）透传给 `handleCancel`；正常终态与 `alreadyTerminal` 分支都走 `deliverTerminalResult(..., 'agent_cancel')`：投递确认成功才 `markReturned`，断连复用既有 `wait.delivery_failed` 事件（保 I9 白名单不新增）并回退 Auto-Return。
- 冗余回传抑制：`cancelReturnOwners` 引用计数（`try/catch/finally` 兜底）在 `agent_cancel` 主导取消期间让 `onTaskTerminal` 不再排 Auto-Return；`cancelTaskFromUi` 不占位，界面取消仍通知父会话。
- 迟到确认防串代：投递时快照 `{id, status, endedAt, resumeCount}`，确认回调与 `markReturnedBySnapshots` 逐项核对（`resumeCount` 覆盖同毫秒 `endedAt` 碰撞），旧确认不会把 resume 后的新一代标成已回传。
- `ReturnScheduler.clearPendingIfEmpty`：已无未消隐待回传时清残留定时器并补 `return.skipped/no_pending` 闭合 I10；`hasUndismissedPending` 让 ask 模式被用户消隐的兄弟任务不再在空闲 / 失焦 / 丢焦时复活，`notifyParentUserTurn` 消隐即清开放定时器。
- `ChildRunner.finishTerminal` 同步挂 `terminalPromise`（包住 `absorbChanges → store.update → onTaskTerminal → releaseRun`），`cancel` 与 `terminateWithAbort` 遇 `run.settled` 一律等它，消除 `absorbChanges` 挂起窗口内的状态竞态；`approvals.cancelForTask` 纳入 `projectionStep` 隔离，审批投影抛错不再阻断账本落定、回传与释放（契约 643）。

### 19.4 父忙退避与双端显示

- `ReturnScheduler.deferSchedule`：`parent_busy` 让行改 **3s → 6s → 12s → 24s → 30s 上限**（严格 < 60s 的 I10 闭合窗），`onParentTurnIdle` / 新 `schedule` / `notifyParentUserTurn` 清零退避并立即回常规防抖；`user_typing` 分支维持短窗。
- `src/shared/xagentReturnPolicy.ts`：`formatMergedReturnPrompt` 改为 `error` 与 `resultSummary` **独立判空** —— 两者都有时输出 `Error: …` + `Partial output (<status>): …`，仅 `completed` 且无错误时原样输出正文，零截断。
- `src/shared/xagentMessageView.ts`：列表与单任务视图同样双段显示，并在活跃任务上追加 `liveProgress` 紧凑行（`formatTaskLiveProgress` / `formatTaskListSuffix`），双端折叠视图同源。

### 19.5 提示文案与 MCP 清单预算

- `src/main/engine/mcpToolHints.ts` 中英双语写明：`agent_wait` 的 `timedOut=true` **只代表本次等待窗结束**，先看 `liveProgress`（phase / 字符数 / `idleMs`）再决定继续等；`thinking` / `writing` / `tool` 活跃期调 `agent_send` 会 steer 打断并丢弃当前轮思考与草稿，只用于确有补充或变更指令；严禁仅因等待窗超时而 `agent_cancel`。
- `XAgentService.manifestJson()` 只给 `agent_wait` / `agent_send` / `agent_cancel` 补紧致文案（不动 `agent_spawn` 与契约 584 既有锚点），同时守住 `builtinMcpBudget.test.ts` 的 xagent 3000B 与 Antigravity 展开 65000B 两条上限。

### 19.6 关键文件

- 共享层：`src/shared/xagent.ts`、`src/shared/xagentReturnPolicy.ts`、`src/shared/xagentMessageView.ts`
- 领域层：`src/main/xagent/childActivity.ts`（新）、`ChildRunner.ts`、`XAgentService.ts`、`ReturnScheduler.ts`、`projections.ts`
- 提示与清单：`src/main/engine/mcpToolHints.ts`、`XAgentService.manifestJson()`
- 回归：`src/main/xagent/XAgentService.test.ts`、`src/shared/xagentReturnPolicy.test.ts`、`src/shared/xagentMessageView.test.ts`、`src/main/engine/mcpToolHints.test.ts`、`src/main/engine/builtinMcpBudget.test.ts`、`src/main/remote/xagentRpc.test.ts`、`test/xagentLogEvents.skillSync.test.ts`、`src/main/engine/SessionManager.deferredUnread.test.ts`

### 19.7 验证与待实测

- 定向 `npx vitest run`（9 文件 / 263 例）全绿；`XAgentService.test.ts` 66 例覆盖：`liveProgress` 在 1.2s 节流窗内跨 wait/status/list/notify 可见且终态剥离、取消/超时抢救与 `retask` 复用不串台、`agent_cancel` 的 `alreadyTerminal` + `absorbChanges` 竞态、父忙退避 <60s 且空闲即结、迟到确认不污染新一代、审批投影与用量快照抛错隔离、ask 消隐与重试耗尽清 `hasPendingAutoReturn`、真实 loopback 下 `agent_cancel` 的 200 收口与断连回退。
- `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；`arch-budget-guard`、`xagent-boundary-guard`（含 `--selftest`）、`node .agents/skills/xagent-diagnostics/scan.mjs --selftest`（I2–I10）通过。按契约 417 **未跑全量**。
- **待用户实测**（需重启应用加载本批代码）：① 派长耗时 Kimi 子代理，用 `timeout_sec: 15` 的 `agent_wait` 观察回包 `liveProgress.phase` / `outputChars` / `idleMs` 是否推进，父代理应继续等待而不催；② 子代理已流式吐正文时调 `agent_cancel`，回执应带已流出的 `resultSummary`，且不再出现延迟抵达的自动回传；③ 界面卡片点停止仍应在父回合结束后正常回传并带正文；④ 跑完 `node .agents/skills/xagent-diagnostics/scan.mjs --all` 应 `violations: []` 且无高频 `return.scheduled`。

---

## 20. 2026-11-28 收口：自动回传卡停根治与单轮回传配额（契约 723）

用户先问「查这个对话，子代理完成后为何没继续」（附截图），随后下令「全部修复」，再连派两轮只读审核子代理做对抗性复审（Round 1→5 逐项闭环）。

**判据：三处功能设计遗漏（非纯代码 bug）** —— ① **「用户回合」复位钩子只规划了主入口一条**：`xagent.onParentUserTurn` 只接 `preparePrompt`（桌面直发）、`steer`、`setGoal`，而忙碌态经 outbox 排队、由 `dispatchQueuedItem()` 自动出队的用户消息走的是 `SessionManager.prompt` 直连（绕过 `SessionDispatchAppService`），`outboxSteer` / `steerRemoteQueued` 的成功分支也各自独立 —— 同一份用户回合的多条投放入口只规划了一条复位。② **回传派发没有「送达」这一档**：`XAgentSessionPort.prompt` 只有「整回合跑完才 resolve」一种口径，`ReturnScheduler` 只能把 `returnedToParent = true` 与 `inAutoDispatch` 释放压到回合结束（本次 Turn 4 跑 18 分 8 秒，期间任何新回合复位都被静默吞掉）。③ **单轮上限是布尔锁、触顶无出口**：`evaluateReturnPolicy` 只认 `alreadyAutoReturnedThisRound`，把「防死循环」实现成「一轮只能自动回传一次」，用户要的「审核 → 修复 → 再审核」loop 从第 2 轮起必然被拦且双端无手动出口。

### 20.1 现场时间线（`main-2026-11-27.jsonl`）

| 时刻 | 事件 | 说明 |
|---|---|---|
| `07:18:37` | Turn 4 由 Auto-Return 派发 | `inAutoDispatch` 置位（旧版要到回合结束才释放） |
| `07:35:36` | outbox 排队用户消息 | 用户在 Turn 4 运行中经 `session.enqueue` 排队 |
| `07:36:45` | Turn 4 结束 / 队列项自动出队派发 Turn 5 | 出队走 `SessionManager.prompt` 直连，**不复位配额** |
| `07:37:35` | `task.spawned`（`xa_820a3559bea7`） | 父会话派新子代理复审 |
| `07:50:55` | `child.settled` | 子代理正常终结，结论完整落盘 |
| `07:50:58` / `08:35:25` / `08:36:24` | **`return.skipped`（`already_returned_this_round`）** | 三次都被 Turn 4 遗留的锁拦死 |

### 20.2 用户回合派发点同源复位（契约 723）

- 领域事件链：`src/main/engine/session/domainEventPort.ts` 新增 `onUserTurnDispatched` / `emitUserTurnDispatched` → `src/main/app/domainEventBus.ts` 转 `session.userTurnDispatched` → `src/main/app/DesktopShellSubscriber.ts` 调 `port.onParentUserTurn` → `src/main/index.ts` 接 `xagent.onParentUserTurn`。
- 只在该回合**真实送达引擎**时触发：
  - `sessionPromptCoordinator.markDispatched`（`origin === 'user'`）—— 天然覆盖 outbox 自动出队的用户项与空闲态 `outboxSteer` 回落（它们最终都走 `prompt(..., 'user')`）；
  - `sessionQueueCoordinator.onUserSteerAccepted` —— 忙碌态 `outboxSteer` / `steerRemoteQueued` 被引擎接受，且队列项 `source` 非 `cron` / `auto`；
  - `setGoal` 的 `markDispatched`（`skipAccountRecoveryWait === true` 的账号切号重放不触发）；
  - 原生 `continueTurn` 成功（同时仍保留 `onUserPromptDispatched` 供 queue coordinator 用）。
- `cron` / `auto` 出队项一律**不**复位（避免后台定时任务把用户配额刷回去）。

### 20.3 `ack: 'dispatch'` 派发语义与 post-ack 回滚退避

- `src/main/xagent/ports.ts` / `sessionPortImpl.ts`：`XAgentSessionPort.prompt` 增加 `ack?: 'dispatch'` 与 `onPostAckError?: ({ reason, turnStarted }) => void`，透传到 `SessionManager.prompt`。
- `ReturnScheduler.executeDispatch` 自动与手动回传**一律**传 `'dispatch'`：送达即 `store.update(returnedToParent: true)`、写 `return.dispatched`、清 `autoRetryCounts`（手动成功再清 `autoReturnCounts`）、立刻 `inAutoDispatch.delete`。
- 开回合前失败（`turnStarted === false`）走 `handlePostAckDispatchFailure`：回滚 `returnedToParent`、按派发前快照**对称**恢复 `autoRetryCounts` / `autoReturnCounts`（防 auto 永远 attempt=1 死循环、防 manual 失败意外解开触顶锁），再按 `debounce × 2^(n-1)`（默认 3s→6s→12s、`MAX_AUTO_RETURN_RETRIES = 3`）重试；第 4 次失败记 `return.dispatch_exhausted` 并 `emitAskReturnReady`。
- 竞态守卫：`roundGen` 改全局单调非零 `nextRoundGen`（`clearParent` 后不再有第 0 轮碰撞），迟到回调先判 `isParentAlive` 再比代次；`sessionUsageRuntimeCoordinator.scheduleDeferredRealize` 把 `isDispatching` 纳入「引擎仍忙」，堵住 ack 已返回、`turn.started` 未到的空窗；`sessionPromptCoordinator` 对 pre-turn 合成 `error` / `turn.ended` 用 `turnId: 0` 哨兵（`sessionEventRouter` 侧 `skipTurnInvariants`，已开回合补偿 `turnIdBase`），并识别 `reopenTurnForRetry`（Pi / OMP 先 `turn.ended('error')` 再 `throw`）不重复补发、不提前 `settleCommand`；用户关闭会话（`closingSessions` / `closedByUser` 且非 handover）期间跳过合成报错与 `onPostAckError`。

### 20.4 单轮计数熔断与触顶降级 `ask`

- `src/shared/xagent.ts` 新增 `XAGENT_MAX_AUTO_RETURNS_PER_ROUND = 10`；`evaluateReturnPolicy` 改 `autoReturnCountThisRound >= maxAutoReturnsPerRound` 判定（`alreadyAutoReturnedThisRound` 保留为兼容入参），触顶仍回报 `already_returned_this_round` 以便日志口径不变。
- `ReturnScheduler`：`notifyParentUserTurn` 复位计数并刷新一代 `roundGen`；`evaluateAndDispatch` 触顶与重试耗尽时 `emitAskReturnReady(pending)` 让双端出手动「回传结果」；`dispatchPending` 手动成功清零配额；`countPendingManualReturns` 对 `off` 恒 0、`always` 只在降级态（`askPromptActive`）计数，手动失败 / 重试耗尽分支重查全量 `listPendingTasks` 并守 `mode !== 'off'`。

### 20.5 双端 ask / 降级横幅权威化

- 主进程：`src/main/remote/xagentRpc.ts` 的 `xagent.tasks` 附 `askPendingCount`（`countPendingAskReturns`），旧桌面缺省时移动端回退 `filterPendingAskReturnTasks`。
- 桌面 `src/renderer/src/store/xagentStore.ts`：`parentSignals.askReturnPending` 成为 ask 判定权威（`hydrateXAgentAskReturn` 不再「`mode === 'ask'` 就无条件水合」；模式切回非 `off` 时补一次 `refreshParentSignals()` 对账；水合在途收到含未回传终态的 `onXAgentTasksChanged` 时不许被旧快照抹掉，`hydrateSeq` 仍保证 `clearAskReturn` 之后旧回包失效）。
- 移动端 `mobile/src/store/remoteRuntimePush.ts` + `xagentRemoteActions.ts`：`askCleared` 纪元 + `session.runtime` 拉取必须带 `expectedPushGen >= clearedGen` 且 `cursorAdvanced !== false`（本地乐观克隆 `{ ...cur }` 与同序 Swarm 刷新不再误清消隐态，真实 `1→0→1` 断线重连仍会复位）；`notifyRuntimeSnapshotListeners` 改微任务延后 —— 等调用方写完 `runtimeBySession` 再通知，防跨 store 撕裂读。

### 20.6 关键文件

- 共享层：`src/shared/xagent.ts`、`src/shared/xagentReturnPolicy.ts`
- XAgent 调度：`src/main/xagent/ports.ts`、`sessionPortImpl.ts`、`ReturnScheduler.ts`、`XAgentService.ts`
- 会话派发：`src/main/engine/session/domainEventPort.ts`、`sessionPromptCoordinator.ts`、`sessionQueueCoordinator.ts`、`sessionUsageRuntimeCoordinator.ts`、`sessionCoordinatorAssembly.ts`、`sessionEventRouter.ts`、`sessionLifecycleOpsCoordinator.ts`、`turnOrdering.ts`、`src/main/engine/SessionManager.ts`
- 事件桥：`src/main/app/domainEventBus.ts`、`DesktopShellSubscriber.ts`、`sessionDispatch.ts`、`src/main/index.ts`
- 远程与双端：`src/main/remote/xagentRpc.ts`、`RemoteProjectionSubscriber.ts`、`src/renderer/src/store/xagentStore.ts`、`mobile/src/store/remoteRuntimePush.ts`、`mobile/src/store/xagentRemoteActions.ts`、`mobile/src/hooks/useMobileXAgentComposerPresence.ts`
- 回归：`src/shared/xagentReturnPolicy.test.ts`、`src/main/xagent/XAgentService.test.ts`、`src/main/app/domainEventBus.test.ts`、`src/main/app/appServices.test.ts`、`src/main/engine/SessionManager.deferredUnread.test.ts`、`src/main/remote/xagentRpc.test.ts`、`src/renderer/src/components/BackgroundRail.xagent.test.tsx`、`mobile/src/store/xagentRemoteActions.test.tsx`、`mobile/src/store/remoteRuntimePush.ordering.test.ts`

### 20.7 验证与待实测

- 收尾复核 `npx vitest run` **9 文件 / 139 例全绿**（`xagentReturnPolicy`、`XAgentService`、`domainEventBus`、`SessionManager.deferredUnread`、`xagentRpc`、`appServices`、`BackgroundRail.xagent`、`xagentRemoteActions`、`remoteRuntimePush.ordering`）；开发回合最后一笔改动后另跑过 19 文件 / 236 例、`npm run typecheck` 四段 exit 0、`oxlint` 33 文件 0/0、`node .agents/skills/xagent-diagnostics/scan.mjs --selftest` 通过。按契约 417 **未跑全量**。
- **待用户实测**：① `always` 模式父回合运行时排队发消息并再派子代理，子代理结束后应自动回传唤醒父会话，日志无 `already_returned_this_round`；② 同一回合内连跑 2–3 轮「派审核 → 修复 → 再派」，`return.dispatched` 应在派发瞬间落盘；③ 触顶 / 重试耗尽后双端 Rail 出手动「回传结果」，新用户消息复位配额并消隐；④ 自动回传刚派发、尚未开回合时关闭父会话，不应弹伪错误通知、不留假未读。

---

## 21. 2026-11-30 收口：进行中排序位次稳定（契约 733）

用户附手机首页截图问「这个『进行中优先』排序，就三个进行中的对话，怎么位置还切来切去的呢，跟赛跑似的」。

**判据：功能设计遗漏 + 双端收口（非纯代码 bug）** —— ① XAgent 账本的 `activeAt` 只按「子代理一有进展就上浮」规划：`ChildRunner.pushProgress` 在子代 `text.delta` / `thinking.delta` / `tool.upsert` 每次跨过 1.2s 节流窗时 `touchActivity` 覆写 `task.updatedAt`，并每 3s `onTaskChanged` —— 单个子代理冒泡成立，但多个进行中对话并行时排序键每 1–3s 换人。② 宿主 `applySessionStatusEvent` 与桌面投影 `session.status` 分支对回合内重复广播的 `running` 无条件刷 `meta.updatedAt` / 调 `bumpSessionUpdatedAt`，与契约 24 的「只表达真实离散活动」不符。③ 账本元信息补写（`resolvedModel`）、终态用量回填、`releasedAt` 释放与关停保留也各自推进了时间。

### 21.1 改法：排序键只认离散边界

- `ChildRunner.pushProgress` 只 `injectHostEvent(buildHostBackgroundEvent(cur, { lastEvent: label }))` 刷后台 rail 状态行，不再 `touchActivity`、不再按 3s 发 `onTaskChanged`（删 `ACTIVITY_NOTIFY_THROTTLE_MS` / `lastActivityNotifyAt`）。
- 子会话 `session.status` 记 `lastChildStatus`，仅「非 running → running」跳变才 `touchActivity` + `onTaskChanged`；`agent_send`、终态收尾等既有离散边界不变。
- `session.meta` 的模型漂移、`refreshTerminalUsageAfterClose`、`releaseRun` 的 `releasedAt`、`dispose` 关停保留写回时透传既有 `updatedAt`。
- 主进程 `applySessionStatusEvent`：`running` 且 `prevStatus !== 'running'` 才刷 `meta.updatedAt`；渲染层 `desktopEventProjector` 同判据才调 `bumpSessionUpdatedAt`。

### 21.2 关键文件

- 主进程：`src/main/xagent/ChildRunner.ts`、`src/main/engine/session/sessionEventHandlers.ts`
- 渲染层：`src/renderer/src/store/desktopEventProjector.ts`
- 回归：`src/main/xagent/XAgentService.test.ts`、`src/main/engine/SessionManager.turnClock.test.ts`、`src/renderer/src/store/desktopEventProjector.sessionMeta.test.ts`

### 21.3 验证与待实测

- 定向 `npx vitest run` **8 文件 / 156 例全绿**（另含 `chatStore.sessionUpdatedAt` / `sidebarModel` / `sessionTree` / `HomePage.raceSort` / `xagentRemoteActions`）；`XAgentService` 新增并发双父会话用例：较旧子代持续流式 + 重复 `running` 不得反超较新任务；`SessionManager.turnClock` 与 `desktopEventProjector.sessionMeta` 各补「重复 `running` 不推进 / `awaiting → running` 刷新一次」。
- 末笔 `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0，`npm run lint` 零新增违规（121 / 基线 131）；`scope:check` 越界清单 293 项全部属同工作树他会话在途改动（本任务 12 个文件均在声明面内，未回退他人改动）。按契约 417 **未跑全量**。
- **待用户实测**：桌面与手机同时保持 3 个进行中对话（其中 2 个在跑 XAgent 子代）→ 数十秒内位次按真实离散活动时间稳定、不再每 1–3 秒互换；后台任务行条文字仍随子代输出刷新；新追问 / 审批放行 / 回合收尾时位次正常更新。

---

## 相关

- §4.156 跨引擎子代理/后台派发回执正名与后台活跃生命周期契约（任务卡语义、后台活跃态）
- §4.339 双端「后台运行中」统一归入进行中（宿主 rail 与排序同源）
- §4.344 运行时生命周期不变量与事件世代闸门（`turnSettled` 复用基础）
- §4.347 桌面 TopRails 五槽同轴网格与行壳插槽原语（rail 行原语）
- `docs/agents/engine.md` 契约 570（XAgent 边界与日志收敛）
- `docs/agents/engine.md` 契约 580（跨引擎子代理内联任务卡全生命周期与宿主独立取消）
- `docs/agents/engine.md` 契约 641（结论回传零截断与 `agent_wait` 投递结算）
- `docs/agents/session.md` 契约 714（活跃度观测 / 取消正文抢救 / 取消投递结算）
- `docs/agents/session.md` 契约 723（用户回合派发点同源复位与自动回传配额）
- `docs/agents/session.md` 契约 733（排序时间戳只许在离散活动边界推进）
- `docs/agents/ui.md` 契约 697（用户提问气泡下标记行单行不折行）
- `docs/agents/engine.md` 契约 734（引擎默认模型 / 思考深度 / DSH 模式的解析单一真源与写回三语义）

---

## 引擎默认模型 / 思考深度 / DSH 模式直读（2026-11-30 追加）

用户报「跨引擎子代理，模型和深度那里不要显示跟随引擎设置吧？我不是已经引擎设置里配置了默认值吗？加载那个」。**判据：功能设计遗漏** —— XAgent 配置面规划时只想到了「列目录里的模型 + 一个跟随即弈」的形态，未想到 `settings.engineDefaults` 已经是用户显式表达过的默认值，不该让用户为“使用默认”再多点一次；漏在了自己重写一套“目录首项 → 末档”的默认链。完整设计见 [04-364-engine-target-defaults.md](04-364-engine-target-defaults.md) 与契约 734。

- **桌面 `XAgentPopover.tsx`**：改吃 `useEngineTargetResolver(open)` 的 `resolveTarget(activeEngineId, activeTarget, { fallbackToMaxEffort: false, unknownEffortPolicy: 'clear-when-no-efforts' })`。摘要行直接拼「模型 · 思考深度 · 模式」；展开区模型行、档位按钮（`aria-pressed` 跟有效档位）与模式下拉直接回显有效值，**模型列表与档位列表都不再有「跟随引擎默认」条目**；点回当前默认值时写 `undefined`（`normalizeLinkedOverride(..., 'undefined')`），继续跟随引擎设置。
- **手机 `XAgentConfigSheet.tsx`**：改用 `engineTargetModel.ts` 的 `deriveEngineTargetModel`，模型 / 思考深度 / 模式三个 `SelectSheet` 同口径；打开态外部 `focusEngine` 变更同步切换激活引擎；底部胶囊改用 `xagentOverrideModelLabel` —— **只渲染用户显式覆盖的模型，未覆盖就只显示引擎名**，绝不把引擎默认冒充成用户覆盖（`useXAgentDraftController` 的胶囊语义不变）。
- **运行期与后端同源**：`sessionPortImpl.createXAgentCatalogPort` 与 `xagentResolve.resolveXAgentTarget` 走同一内核（`fallbackToMaxEffort: false` + `'fallback-when-supported'`），模型级 `defaultEffort` 透传；目录内 `efforts: []` 的模型**不再被回灌** `engineDefaults.effort` 或同引擎其它模型的 `defaultEffort`；`SessionCreateRequest.effort = null` 阻断 `sessions.create` 的二次套用。
- **契约 584 不变**：`formatXAgentDispatchEnvelope` 对未指定的 `model` / `effort` / `agent` 仍一律 `OMIT` —— 面板只改「显示什么、什么时候写覆盖」，信封协议零变动。
- **验证与待实测** —— `XAgentUi.test.tsx`（摘要直显 / 档位 `aria-pressed` / 点回默认清覆盖 / 模型目录无哨兵 / 模式下拉无哨兵）与 `XAgentMobileUi.test.tsx`（三个 `SelectSheet` 无哨兵 / 选回默认清覆盖 / 空 `engineDefaults` 回落目录默认）、`xagentResolve.test.ts`、`sessionPortImpl.test.ts` 均在 37 文件 / 446 例终态套件内全绿，`npm run typecheck` 四段 exit 0，按契约 417 未跑全量。**待用户实测**：在设置→引擎给 Codex/DSH 配默认模型与档位 → 桌面、手机 XAgent 面板打开即显示该值且无「跟随引擎默认」；点选非默认值 → 输入框上方胶囊出现模型名；点回默认值 → 胶囊只剩引擎名。

## 22. 2026-12-03 收口：跨引擎子代理卡卡头改画目标引擎字形（引擎名文字徽标不再占第二行 · 契约 770）

用户附手机端会话截图问「xagent子代理卡，引擎名不如只显示个图标？」，随后追问「或者subagent图标换成引擎图标？」。

**判据：功能设计遗漏（收口）** —— 跨引擎子代理卡自建立起整体复用原生子代理卡的形态：卡头固定 Bot 头像，宿主 `buildXAgentSubagentMeta`（`src/main/xagent/projections.ts`）把目标引擎**短名**写进 `subagent.agentType`（契约 580 的「引擎徽标」），卡面按**角色类别徽标**口径（`@shared/subagentPresets.subagentRoleBadge`）把它渲染成 `◇ Claude Code` 挂在第二行。引擎身份是跨引擎卡最强的身份信号，却只规划了「借角色徽标位写文字」一条通道，从未规划「图标槽承载品牌字形」；而第二行是手机端最窄的一条（实例名 / 模型 / 执行态微标同排），引擎名恒占一段宽度，模型名因此被挤成 `≈ f…`（用户截图现场）。属「引擎身份呈现只按文字徽标规划、未按图标槽规划」的功能设计遗漏收口，不是纯代码 bug。

### 22.1 改法（移动端首发；桌面端与终态圆片分层见 §23）

- **引擎身份还原纯函数（新增 `mobile/src/components/xagentCardEngine.ts`）** —— `resolveXAgentCardEngine(toolName, agentType)` 只认 `toolName === 'xagent'`（原生子代理的 `agentType` 是角色 slug，绝不能被当引擎名），按 `ENGINE_SHORT_LABELS`（`@shared/types` ← 引擎 manifest 派生，不手抄清单）反查，**唯一命中**才返回 `EngineId`；命中 0（未知引擎 / 短名改名 / 大小写不同）或多个（两引擎短名撞车）返回 `undefined`。两侧空白按 `trim` 归一。
- **卡头图标槽四态优先级（`mobile/src/components/TurnParts.tsx` 的 `TaskCard`）** —— `bodyLoading` spinner → 等待卡（`bgWait`）沙漏（在途翻转）→ `xagentEngine` 存在则 `<EngineIcon engine={xagentEngine} size={12} />` → 其余 Bot。圆片几何（24px 圆 / `ring` / `subagent-done-avatar` 柔绿 —— 完成态柔绿已于 2026-12-13 收为纯净中性 `bg-bg-hover text-ink`，见 [04-218](04-218-subagent-execution-process-transcript-and-zoom.md) §35）、`AgentOrbitRing` 星环公转与点击取回中的 spinner 替换全部沿用原判据，xagent 卡不特殊化。
- **第二行徽标联动撤除** —— `legacyBadgeVisibility({ role: xagentEngine ? undefined : roleBadge, … })`：只有真正换到引擎字形时才撤掉引擎名文字徽标；认不出引擎时保持原样（Bot + `◇ Claude Code`），不出现「没图标也没文字」的身份真空。实例名 / 模型（含 `≈` 推断与漂移对账）/ 重试 / 执行态微标与 `metadataRow` 判据均不变。
- **范围（已由 §23 扩展）** —— 本次仅动移动端；桌面端 `src/renderer/src/components/TaskCard.tsx` 随后也在 §23 接上同一判据（真源已上收 `src/shared/xagentCardEngine.ts`），终态圆片改方案 A1 分层。输入框上方后台任务行条（`BackgroundRailPill`）的标题文字（「Claude Code · reviewer · model」）属另一条呈现面，未动。

### 22.2 关键文件

- 代码：`mobile/src/components/xagentCardEngine.ts`（新）、`mobile/src/components/TurnParts.tsx`
- 回归：`mobile/src/components/xagentCardEngine.test.ts`（新）、`mobile/src/components/TurnParts.taskCard.test.tsx`
- 规范：`docs/agents/mobile.md` 契约 770（移动端跨引擎子代理卡卡头引擎字形与去文字复读）

### 22.3 验证与待实测

- 定向 `npx vitest run mobile/src/components/xagentCardEngine.test.ts mobile/src/components/TurnParts.taskCard.test.tsx` **2 文件 / 88 例全绿**；另跑 6 个相关文件（`TurnParts.taskProgress` / `TurnParts.taskCancel` / `TurnParts.workflowCard` / `XAgentMobileUi` / `BackgroundRailPill` 等）**169 例全绿**。
- 用例覆盖：目标引擎字形替换 Bot（断言 `path` 的 `d` 即 `@shared/engineGlyphs` 的 `claude` 字形）、第二行无 `◇ Claude Code` 且实例名 / `≈ fable` / 后台微标照旧、终态卡换字形且「已完成」绿标保留、原生子代理卡零变化、短名认不出与无 `agentType` 均回落 Bot、每个在册引擎短名都能唯一还原、短名撞车与大小写不同不还原。
- 可失败性自检（契约 203）：「换图标」「去徽标」「只认 `xagent`」「短名唯一」四处逐项改坏，对应用例转红；复原后全绿。
- 末笔 `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；`node scripts/arch-budget-guard.mjs` 0 违规；改动 4 文件 `oxlint` 0 warning / 0 error。另用 Electron 离屏渲染真实组件 + 真实 Tailwind 产物出图，核对 8 个在册引擎字形在 12px 圆片里的辨识度与第二行留白（浅 / 深两套肤色）。按契约 417 **未跑全量**。
- **待用户实测**：手机端打开含跨引擎子代理卡的会话 → ① 卡头圆片是目标引擎图标（不再是机器人），运行中星环照转；② 第二行没有 `◇ Claude Code`，模型名比改前完整；③ 子代理完成后圆片仍是引擎图标、「✓ 已完成」绿标照旧；④ 原生子代理卡（如 Claude 的 `Explore`）仍为 Bot + `🔍 Explore`。

### 22.4 行为口诀

**「引擎身份归图标槽，同一身份不在窄行复读；短名认不出或撞车就回落 —— 宁可少画一个图标，绝不画错引擎。」**

## 23. 2026-12-05 收口：跨引擎子代理卡「引擎身份 + 终态分层」双端统一（方案 A1 · 契约 774）

用户附桌面会话截图追问「xagent完成后，左侧图标也还是引擎图标？设计下？」—— §22 只把引擎字形接到移动端，桌面卡片仍是 Bot + `◇ Claude Code`；且引擎品牌标是多色的，与原生「完成柔绿底 / 失败红底」圆片正面冲突。给出四种方案（A1 无角标极简 / A2 右下微状态点 / B 完成后切回柔绿 Bot / C 沿用染底）对比取舍后，用户选定 **A1**。

**判据：功能设计遗漏（收口）** —— 不是某处写错，而是「跨引擎卡的引擎身份放在哪、状态又怎么表达」从未被规划：身份只规划了「借角色文字徽标位」一条通道（§22 已换图标槽，但只覆盖移动端），状态呈现则整体复用原生子代理卡的「整片染底」口径（`.subagent-done-avatar` 柔绿底 / `bg-err/10` 红底）—— 那条口径只对单色线性 Bot 成立：`codex` / `kimi` / `dsh` 会被 `currentColor` 染成绿 / 红，而 `claude`（`--claude-brand`）、`omp`（粉紫渐变）、`pi`（三色）、`antigravity`（彩弧）、`opencode`（金属渐变）根本不吃 `currentColor`，直接套进染底圆片就是彩色标压绿底 / 红底的撞色，取消态也退不成中性灰。属「状态呈现只按单色 Bot 规划、未按品牌多色标规划」的功能设计遗漏收口，不是纯代码 bug。

### 23.1 改法

- **双端真源上收（新增 `src/shared/xagentCardEngine.ts`）** —— `resolveXAgentCardEngine(toolName, agentType)` 原样上收（判据不变：只认 `toolName === 'xagent'`，按 `ENGINE_SHORT_LABELS` 反查**唯一命中**，命中 0 / 多个返回 `undefined`）；新增 `resolveTaskCardAvatarPresentation({ active, terminalBadge, wait, xagentEngine })` 一次给出 `slotClass`（24px 圆片底色与描边）与 `iconClass`（字形附加类）。`mobile/src/components/xagentCardEngine.ts` 退化为纯转发、公开面一字不变（`XAGENT_TOOL_NAME` / `resolveXAgentCardEngine` / `resolveTaskCardAvatarPresentation` / `TaskCardAvatarPresentation`）。
- **方案 A1 状态分层（圆片底 = 引擎身份，环 / 去饱和 = 状态）** —— 运行态 `ring-1 ring-accent/35 bg-accent/10 text-ink` + `AgentOrbitRing` 星环（彩色引擎不受 `text-ink` 影响）；`done` → `.xagent-done-avatar`（`var(--bg-hover)` 中性底 + `var(--ink-soft)` 前景 + `inset 0 0 0 1px color-mix(in srgb, var(--subagent-done) 35%, transparent)` 内嵌柔绿细环；**该柔绿内环与 `--ink-soft` 降灰已于 §24 移除**，现为纯净中性底 + `var(--ink)`）；`failed` → `bg-bg-hover text-ink-soft ring-1 ring-inset ring-err/45`；`canceled` → `bg-bg-hover text-ink-faint` + 字形 `opacity-55 grayscale`；`unknown` / `none`（兜底 `bgFallbackSettled`、`detached`、回执、`proposed`）→ 纯中性、绝不亮绿环。右端终态文字（`✓ 已完成` / `Failed` / `Canceled`）与星环收敛判据一字未动。
- **原生子代理 / 等待卡零变化** —— `wait` 为真或未识别引擎时返回原生表（`subagent-done-avatar` / `bg-err/10 text-err` / `bg-bg-hover text-ink-faint`），沙漏、柔绿底完成态与红底失败态全部保持改前行为。（原生完成态的柔绿底已于 2026-12-13 收为纯净中性 `bg-bg-hover text-ink`，见 [04-218](04-218-subagent-execution-process-transcript-and-zoom.md) §35；沙漏与红底失败态不变。）
- **桌面端接线（`src/renderer/src/components/TaskCard.tsx`）** —— 引入 `EngineIcon` 与共享判据，卡头图标槽 `等待卡沙漏 → EngineIcon(12) → Bot`；可唯一识别引擎时类别徽标条件加 `!xagentEngine`，即 `◇ <引擎短名>` 不再占标题宽度。认不出引擎时回落 Bot + 文字徽标，不出现「没图标也没文字」的身份真空。
- **双端样式入口** —— `src/renderer/src/styles/index.css` 与 `mobile/src/styles/index.css` 同步新增 `.xagent-done-avatar`（与 `.subagent-done-avatar` 相邻；后者语义不变，继续服务原生子代理完成态）。
- **范围外未动** —— 输入框上方后台任务行条（`BackgroundRailPill`）的标题文字仍是「引擎短名 · 角色 · 模型」，属另一条呈现面。

### 23.2 关键文件

- 代码：`src/shared/xagentCardEngine.ts`（新）、`src/renderer/src/components/TaskCard.tsx`、`mobile/src/components/xagentCardEngine.ts`（薄转发）、`mobile/src/components/TurnParts.tsx`、`src/renderer/src/styles/index.css`、`mobile/src/styles/index.css`
- 回归：`src/shared/xagentCardEngine.test.ts`（新）、`src/renderer/src/components/MessageItem.subagentBadge.test.tsx`、`mobile/src/components/TurnParts.taskCard.test.tsx`、`mobile/src/components/xagentCardEngine.test.ts`
- 规范：`docs/agents/ui.md` 契约 774（跨引擎子代理卡引擎字形与终态圆片分层）；`docs/agents/mobile.md` 契约 770 同步注明判据真源上收

### 23.3 验证与待实测

- 定向 `npx vitest run` **9 文件 / 162 例全绿**：新增 `src/shared/xagentCardEngine.test.ts` 6 例（识别四出口 + A1 三组状态映射），桌面 `MessageItem.subagentBadge.test.tsx` 3 例（运行 / 完成字形与去徽标、失败红环与取消去饱和、诚实性边界），移动 `TurnParts.taskCard.test.tsx` 1 例 A1 状态用例 + `xagentCardEngine.test.ts` 1 例转发一致性；连同 `MessageItem.taskSummary` / `MessageItem.taskStats` / `TurnParts.taskProgress` / `TurnParts.taskCancel` / `taskCardViewModel` 一起跑。
- 可失败性自检（契约 203）：把 `done` 槽改回 `subagent-done-avatar` → 三端对应用例立即转红；复原后全绿。
- 末笔 `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；改动 8 文件 `oxlint --type-aware` 0 warning / 0 error；按契约 417 **未跑全量**。
- **待用户实测**：桌面与手机各开一条 Claude Code / Codex 的 XAgent 卡 → ① 运行中左圆片是目标引擎图标 + 星环、无 `◇ Claude Code`；② 完成后仍为引擎原色标 + 柔绿细内环（后者已被 §24 的方案一取消），右端「✓ 已完成」；③ 失败态中性底 + 细红环 + 红字 `Failed`，取消态图标灰阶半透 + `Canceled`；④ 原生子代理（如 `Explore`）仍为 Bot + `🔍 Explore`（完成态圆片已于 2026-12-13 收为纯净中性，见 [04-218](04-218-subagent-execution-process-transcript-and-zoom.md) §35）。

### 23.4 行为口诀

**「图标槽只说身份，环与去饱和只说状态 —— 品牌多色标永远压在中性底上。」**

**「身份判据只许一份、双端同源；认得唯一才换图标，认不出就回落 Bot。」**

---

## 24. 2026-12-06 收口：跨引擎子代理卡完成态圆片去绿环（方案一 · 契约 774 修订）

用户先附手机端会话截图报「手机端 xagent 卡完成后引擎图标不能变色啊」，核对后确认截图属**已部署旧 bundle**（旧 `.subagent-done-avatar` 会把吃 `currentColor` 的 `K` 整颗染绿，产物是改版前的）；随后用户追问「完成后引擎图标外那圈绿色图标不好看呢，设计下」，在「纯净中性圆片 / 右下微勾角标 / 裸图标」三案对比后选定**方案一**，并要求**双端一起改**。

**判据：功能设计遗漏（收口）** —— §23 的方案 A1 把「中性底 + 1px 柔绿内环 + `--ink-soft` 前景」当成完成态默认口径，但从未论证：`24px` 小圆片上 1px 内环在浅灰底显脏、与彩色品牌标（`claude` / `omp` / `pi` / `antigravity` / `opencode`）撞色，且右上角已有绿色 `✓ 已完成 / Done`，左侧再画绿环属同一状态在一张卡上重复表达。属「终态呈现只按『完成必须带绿』的旧口径规划、未按『左圆片只说身份、完成只说一次』规划」的收口，不是纯代码 bug。

### 24.1 改法

- **双端 `.xagent-done-avatar` 去绿环 + 图标不变色** —— `src/renderer/src/styles/index.css` 与 `mobile/src/styles/index.css` 删除 `box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--subagent-done) 35%, transparent)`，前景由 `var(--ink-soft)` 改回 `var(--ink)`，只保留 `background-color: var(--bg-hover)`。单色字形（`codex` / `kimi` / `dsh`）运行态 → 完成态**同色不变**，彩色字形维持品牌原色。
- **状态表达单一出口** —— 完成语义只由卡头右端 `.subagent-done-text` 的 `✓ 已完成 / Done` 承载；失败态 `ring-err/45` 细红环、取消态 `opacity-55 grayscale`、兜底 / `detached` / 回执 / `proposed` 的纯中性一律不动。
- **判据与接线零变动** —— `resolveTaskCardAvatarPresentation` 的 `done` → `.xagent-done-avatar` 映射不变，双端卡片（`src/renderer/src/components/TaskCard.tsx` / `mobile/src/components/TurnParts.tsx`）接线一字未改；`src/shared/xagentCardEngine.ts` 只同步文件头口径注释。
- **范围** —— 原生子代理 / 等待卡的 `.subagent-done-avatar` 柔绿底与 `bg-err/10` 红底不受影响。（原生完成态的柔绿底已于 2026-12-13 收为纯净中性 `bg-bg-hover text-ink`，见 [04-218](04-218-subagent-execution-process-transcript-and-zoom.md) §35；`bg-err/10` 红底不变。）

### 24.2 关键文件

- 样式：`src/renderer/src/styles/index.css`、`mobile/src/styles/index.css`（`.xagent-done-avatar`）
- 口径注释：`src/shared/xagentCardEngine.ts`
- 回归：`src/renderer/src/components/MessageItem.subagentBadge.test.tsx`、`mobile/src/components/TurnParts.taskCard.test.tsx` —— 新增「单色字形进行态 → 完成态保持 `var(--ink)`、完成圆片无绿环」，并静态解析双端样式表断言 `.xagent-done-avatar` 位于 `@tailwind utilities` 之后、不在 `@layer` / `@media` 内，只许 `background-color: var(--bg-hover)` + `color: var(--ink)`，禁 `box-shadow` / `border` / `--subagent-done` / `--ink-soft`
- 规范：`docs/agents/ui.md` 契约 774（同步去掉「柔绿内环」表述，改为纯净中性底 + 主墨色、禁加环禁降色）

### 24.3 验证与待实测

- 定向 `npx vitest run` **8 文件 / 150 例全绿**（双端 `xagentCardEngine`、`taskCardViewModel`、桌面 `MessageItem.subagentBadge`、手机 `TurnParts.taskCard`、`themeTokens`、`truncateAxisDecoupling`、`packGate.smoke`）；按契约 417 **未跑全量**。
- 可失败性自检（契约 203）：把双端 `.xagent-done-avatar` 改回 `--ink-soft` + 绿环 → 双端新增用例立即转红（2 failed / 113 passed）；复原后全绿。
- `typecheck:node` / `typecheck:web` 的 tsc 与各静态守卫、`typecheck:mobile`、`typecheck:tests` 均通过（`ipc-surface-parity-guard` 红项来自并行会话未入库的 `appUpdate.ipc.ts`）；改动 3 个 TS/TSX 文件 `oxlint` 0 warning / 0 error；`scope:check` 全部在声明面内。
- 产物侧：`vite build`（mobile）与 `electron-vite build` 成功，`mobile/dist/assets/*.css` 与 `out/renderer/assets/*.css` 中 `.xagent-done-avatar` 均为 `background-color:var(--bg-hover);color:var(--ink)`。
- **待用户实测**：双端各派发一次 `kimi`（单色字形）与 `claude`（彩色字形）的 XAgent 子代理并等完成 → 左圆片为纯净中性灰底、外圈无绿环；`K` 图标与运行态同色不变、Claude 保持珊瑚橙；完成仍由右端绿色 `✓ 已完成 / Done` 标出。（手机端需先部署新产物并强刷 —— 旧 bundle 仍会显示染绿图标。）

### 24.4 行为口诀

**「左圆片只说身份，完成只说一次 —— 状态不再往图标上叠第二层描边。」**

---

## 25. 2026-12-13 补齐：子代理控制桌面浏览器 / 电脑控制（工具层审批回传 · 内置浏览器宿主归属 · 活动中心可见）

用户先问「xagent 的 subagent 可以控制桌面浏览器吗」。逐层核对后的结论是「有条件可以」：能力面本就在 —— `claude` / `codex` / `omp` / `pi` / `antigravity` 五个 `mcpToolSupport: 'supported'` 的引擎能拿到 `cyberslots-browser` / `cyberslots-computer`（`kimi` / `opencode` / `dsh` 声明 `unsupported`，`SessionManager` 注册内置 MCP 时只按开关、不看引擎，拿不到就是引擎侧不注入），`browserUse` 的 `managed` / `everyday` / `builtin` 三档与 `computerUse` 都能真正动手。但三条链路都断在设计未覆盖处：写操作一旦要过服务层审批就永远等不到人，内置浏览器里看不到父会话正在浏览的页，活动中心 / 电脑控制胶囊也显示不出一条可跳转的子代理行。用户随即要求「把问题处理掉」。

**判据：功能设计遗漏（三处入口 / 归属只按「引擎原生审批 + 1:1 会话浏览器组 + 可见会话」规划）** —— ① 审批转发（§4 `ApprovalRelay`）只规划了引擎原生 `permission.request` 这一条入口，订阅的是 `emitLocal`；而 `browser:` / `computer:` 的服务层审批是后来加的 `emitExternalEnvelope` 旁路，只折叠消息、发 IPC，**从不进本地订阅者链路**，于是子代理的审批卡既不会中继到父会话、也不会进手机端审批列表，只能干等 120s 判拒。② 内置浏览器组按「一个会话一个 `WebGroup`」建模，`derivedKind:'xagent'` 子会话被当成独立宿主：自建不可见的后台页、看不到父会话的页签，而 `WebBrowserService.syncSessions` 又会因子会话 `root`（worktree / scratch）与父组 `root` 不一致把整组判为失效销毁。③ 活动中心与电脑控制胶囊都按「`sessionId` 一定在会话列表里」取名与跳转，而派生子会话被 `derivedKind` 过滤在列表之外，桌面通知点下去也找不到会话落点。属三条入口 / 归属维度只规划了一条、一个宿主、一类会话的设计遗漏，不是某处写错。

### 25.1 改法

- **审批回传闭环** —— `SessionEventRouter.emitExternalEnvelope` 在折叠与 IPC 下发**之后**补 `this.emitLocal(raw.sessionId, raw.event)`（放在折叠后是为了让同步监听器不会抢在 `permission.request` 落库前把 `permission.resolved` 提前收口）；`ApprovalRelay` 给注入父会话的中继卡补 `persistence: 'session'`，父会话在子代理后台运行期间正常 `turn.ended` 不再误清挂起卡（`userStopped` / 上下文丢失 / 取消 / 释放 / 服务 120s 超时仍按原口径即时回收）；`sessionNotifier` 把 `meta.sidechat` 判断上收为 `isSilentDerivedSession`（`sidechat || derivedKind === 'xagent'`），四个通知入口一并静默，杜绝「点了没落点」的孤儿桌面通知；手机 RPC `approvalRespond` 的 `toolLayer` 判定从「`requestId` 前缀」扩到「前缀 **或** `card.origin === 'browser' | 'computer'`」，中继后的 `xagent:<taskId>:browser:<uuid>` 与直连工具审批完全同口径。
- **内置浏览器归属宿主组（`src/main/webbrowser/webAgentGroupScope.ts`，新增纯叶子）** —— 组定位、按创建者隔离与关闭授权全部下沉为纯函数：`resolveAgentGroupSessionId` / `resolveAgentGroupTarget`（映射到父组且带 `root` 时用父会话 `root`，否则回退调用方传入值）、`tabOwnerSessionId`（`tab.sessionId || g.sessionId`，兼容旧数据）、`filterAgentLiveTabs` / `buildFrozenAgentTabTargets`（共享 `user` 页、只暴露自己创建的 `agent` 页）、`canCallerCloseAgentTab` / `selectClosableAgentTabs`（只关自己开的页）、`buildAgentTabLogFields`（日志带 `ownerSessionId`）。`WebAgentBridgeHost` 增 `setGroupResolver`，全部 `agent*` 方法（列表 / 建页 / 关页 / 视口 / 激活 / 调试 / 存储 / 抓帧）统一经 `resolveGroupSessionId` 定位父组；`agentNewTab` 懒建组用父 `root`、`newTabSeqBySession` 与失败记录按组登记、`isolatedContext` 的 partition 仍带调用者 `sessionId`（兄弟子代理同名隔离上下文不串）；`WebBrowserService` 暴露 `setAgentGroupResolver`，`agentClearBackgroundViewport` 回放组视口时按组查。
- **共享 `user` 页防抢占（`src/main/browser/builtinTargetPlan.ts` + `browserBuiltinPages.ts` / `probePage.ts` / `pageTools.ts`）** —— 新增 `isBuiltinTabClaimedByOther`（账本 `owner` 或他会话活页 `builtinPageMeta` 命中同 `(epoch, tabId)` 即视为被占）与 `filterUnclaimedBuiltinTargets`（滤掉被占的 `user` 页，回带首个被占活动页供延续 URL）；审批前探测与执行段、`list_pages`、单页列表四处同口径过滤，`legacyUnboundLive` 仍按**未过滤**的原始目标集判定（避免把「被他人占坑」误判成旧单页模式）；非主动导航工具在转建独立后台页时 `carryUrl` 自动延续父会话当前 URL（`prefersAgentTabOnFirstBind` 的工具不续）；共享页的 `close` / `crash` 监听改登记到 `ref.appPageOff`，`releaseSession` → `resetRef` 自动 `page.off` 摘净，不泄漏也不干扰父会话后续绑定。
- **活动中心 / 电脑控制胶囊宿主映射** —— 共享类型加 `BrowserSessionActivity.hostSessionId|hostLabel`、`BrowserRevealResult.hostSessionId`、`ComputerPanelState.ownerHostSessionId|ownerHostLabel`；`browserActivityProjection` 的投影上下文新增 `sessionInfo`，活动行带宿主字段并纳入 `sessionActivitiesSignature`，`revealBuiltinSessionPage` 多收一个 `hostSessionId` 并在 `dock` 回执里原样带回（**仍不碰 `ref.page` / `setBuiltinActionPage`**，契约 747 不变）；`ComputerService.getState` 按占用会话查宿主；主进程 `sessionInfoResolver` 对 `derivedKind === 'xagent'` 解析 `hostSessionId = parentId`、`hostRoot = cwdOf(parentId)` 与「`engineDisplayLabel` · 角色（取自 `Subagent (<role>)` 标题）」标签，并紧接 `browser.bindSessionResolver` 之后注入 `webBrowser.setAgentGroupResolver`；渲染层 `resolveSessionDisplayName` 在直查不到时回退 `宿主标题 · 标签`，`BrowserActivityPanel` 用 `hostSessionId || sessionId` 找会话 meta、算 `isCurrent`、接「去审批 / 前往对话」跳转，「查看页面」仍以**子会话 ID** 调 `browserRevealSessionPage` 再按回执 `hostSessionId` 切回父会话展开 `web` 面板；`ControlStatusBadges` 的电脑控制占用者同样按 `ownerHostSessionId || ownerSessionId` 取名与跳转（未知 / 已关闭会话仍保留按钮并弹「该对话已不可用」提示，沿用既有口径）。

### 25.2 关键文件

- 审批：`src/main/engine/session/sessionEventRouter.ts`、`src/main/engine/session/sessionNotifier.ts`、`src/main/xagent/ApprovalRelay.ts`、`src/main/remote/rpcSessionControlHandlers.ts`
- 内置浏览器：`src/main/webbrowser/webAgentGroupScope.ts`（新）、`src/main/webbrowser/webAgentBridgeHost.ts`、`src/main/webbrowser/WebBrowserService.ts`、`src/main/browser/builtinTargetPlan.ts`、`src/main/browser/browserBuiltinPages.ts`、`src/main/browser/probePage.ts`、`src/main/browser/pageTools.ts`
- 投影与接线：`src/shared/domain/ui.ts`、`src/main/browser/browserActivityProjection.ts`、`src/main/browser/BrowserService.ts`、`src/main/computer/ComputerService.ts`、`src/main/index.ts`
- 渲染层：`src/renderer/src/components/control/browserActivityModel.ts`、`src/renderer/src/components/control/BrowserActivityPanel.tsx`、`src/renderer/src/components/ControlStatusBadges.tsx`
- 回归：`src/main/engine/session/sessionEventRouter.errorIsolation.test.ts`、`src/main/engine/session/sessionNotifier.test.ts`、`src/main/xagent/XAgentService.test.ts`、`src/main/webbrowser/webAgentBridgeHost.test.ts`、`src/main/browser/browserActivityProjection.test.ts`、`src/renderer/src/components/control/browserActivityModel.test.ts`、`src/renderer/src/components/ControlStatusBadges.test.tsx`
- 规范：`docs/agents/browser-computer.md` 契约 806

### 25.3 验证与待实测

- 定向 `npx vitest run` **12 文件 / 276 例全绿**：`sessionEventRouter.errorIsolation`（`emitExternalEnvelope` 在折叠与 IPC 之后同步通知 `subscribe` 订阅者）、`sessionNotifier`（`derivedKind:'xagent'` 在四个通知入口全静默、普通会话照常）、`XAgentService`（`browser:*` / `computer:*` 审批中继保留 `origin` / `browserAction` / `computerAction` 且带 `persistence:'session'`、`allow_session` 回写子会话、子会话 `permission.resolved` 回收父卡并恢复 `running`）、`webAgentBridgeHost`（`setGroupResolver` 下父组懒建用父 `root`、父子与兄弟子代理 `agentListTabs` 共享 `user` 页但互不暴露 `agent` 页、`closeAgentTabs(child1)` / `agentCloseTab(child1, …)` 不伤父会话与 `child2`、`agentViewReady` / `agentActivateTab` 路由父组）、`browserActivityProjection`（宿主字段投影、reveal 回传 `hostSessionId` 且不改 `ref.page`、被父占坑的 `user` 页零等待转独立 `agent` 页并在 `releaseSession` 摘净监听）、`browserActivityModel`（`resolveSessionDisplayName` 回退 `宿主标题 · 标签`）、`ControlStatusBadges`（活动中心行显示宿主标题与角色、去审批跳父会话、查看页面后在父会话展开 `web` 面板、电脑控制胶囊同口径）；连同 `SessionManager.xagentSeams` / `rpcHandler.approvalCancel` / `rpcHandler.approvalNoteLimit` / `BrowserServiceBuiltin` / `ComputerService` 一起跑。
- `npm run typecheck` 四段（node / web 含全链静态与架构守卫 / mobile / tests）exit 0；`tsconfig.node.json` 在默认 2GB 堆下会 OOM，需 `NODE_OPTIONS=--max-old-space-size=4096`。改动 27 文件 `oxlint --deny no-unused-vars --deny no-floating-promises` 0 错；`arch-budget-guard` / `xagent-boundary-guard` / `check-deps` / `contract-verify` 均通过；`scope:check` 通过；按契约 417 **未跑全量**。
- **待用户实测**：① 非 `yolo` 档父会话派 `pi` / `codex` 子代理去点网页或点桌面 → 父会话与手机端直接弹 `[引擎 · 角色] [浏览器] / [桌面]` 审批卡，子会话不弹孤儿通知；父会话正常结束回合时子代理挂起卡仍在，作答后子代理继续或拒绝。② 父会话右侧已开某网页时子代理开始操作 → 子代理另起自己的后台页（不抢占用户页）且不卡 5s 超时；子代理任务结束释放后父会话用户页仍可正常点。③ 顶栏浏览器活动中心与电脑控制胶囊在别的会话里打开 → 行 / 占用者显示「父会话标题 · 引擎 · 角色」，「去审批 / 前往对话 / 切换到该会话」跳回父会话，「查看页面」跳回父会话并展开右侧 `web` 面板显示子代理页。

### 25.4 行为口诀

**「子代理的审批、页签、占用都记在宿主名下，创建者只关自己开的页 —— 审批要能回到人手里，页签要能回到父对话里。」**

---

> [← 返回总览](../index.md)
