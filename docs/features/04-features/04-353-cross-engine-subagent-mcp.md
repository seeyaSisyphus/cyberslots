# 4.353 跨引擎子代理（`cyberslots-agents` MCP）—— 一个对话里的 agent 可派单给另一引擎 · 统一实现而非逐引擎对接

> 状态：🟡 待用户实测 · 2026-11-16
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

## 3. 五个 MCP 工具

| 工具 | 语义 | 关键行为 |
| --- | --- | --- |
| `agent_spawn` | 异步派单，立即返回 `taskId` | `prompt` 必填；可指定 `engine` / `model` / `effort` / `agent`(preset) / `role`(展示标签) / `access`(`shared`\|`worktree`) / `attachments` |
| `agent_wait` | 阻塞等待终态 | 默认等全部在途任务，`mode:'any'` 等任一；`timeout_sec:0` 退化为纯轮询；单次上限取设置 `waitTimeoutSec`；等待被满足的终态任务标记 `returnedToParent` |
| `agent_send` | 向运行中的子代理追加/纠偏指令 | 终态、`spawning`、`awaiting_approval` 三态被前置校验拒绝（`checkCanSendToXAgentTask`），走子会话 `steer` 或后续 `prompt` |
| `agent_cancel` | 取消并释放运行环境 | 终态任务幂等返回 `alreadyTerminal` |
| `agent_status` | 查单任务 / 不带 `task_id` 列本会话全部任务 + 当前可用引擎与模型 | 清单里嵌「当前可用引擎」摘要，降低模型幻觉 |

`tools/list` 的 description 会带上**实时可用引擎摘要**（`refreshCatalogSummary`，如 `codex(default:gpt-5.1), claude(...)`），避免模型凭空编造引擎名。

工具名归一化统一收在 `@shared/mcpToolName`：剥离 `"Run "` 前缀（如 Antigravity ACP `Run mcp_cyberslots-agents_agent_wait`）、兼容单下划线 `mcp_cyberslots-agents_*`、双下划线 `mcp__*`、点号 `cyberslots-agents.*` 与直连下划线 `cyberslots-agents_*`，新增 `isBuiltinMcpTool` 判定；工具卡呈现（`@shared/toolPresentation`）把 `agent_wait` 归入等待型工具（不挂「执行结果」标签），`@shared/xagentMessageView` 给出 `Delegated / Waited / Messaged / Cancelled / Checked` 统一动词。`agent_wait` 输入 Schema 与 `mcpToolHints` 增加 `timeout_sec <= 120` 推荐，防宿主客户端 MCP 调用超时（~180s）。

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
- **合并防抖**：同一父会话并发完成的多个子任务合并成**一次**回传回合（`formatMergedReturnPrompt`，正文预算 `XAGENT_RESULT_MAX_CHARS = 12000`）。
- **防死循环**：每轮用户交互至多自动唤醒父会话 1 次（`notifyParentUserTurn` 复位），自动派发失败最多重试 3 次（`MAX_AUTO_RETURN_RETRIES`）。
- **不谎报**：`parent_closed` / 已回传过的任务不重复回灌；`ask` 模式下按钮只在真有 `askReturn` 待办时出现。

---

## 6. 宿主可见性（内联任务卡 TaskCard / rail / 排序 / 用量，契约 580）

- **内联任务卡（`TaskCard` 契约 580）**：
  - **开卡与目标提取**：`buildXAgentToolOpenEvent`（`toolName: 'xagent'`, `toolKind: 'task'`, `toolCallId: 'xagent:<taskId>'`），标题由 `summarizeXAgentObjective` 提取任务 Prompt 首行目标，带入完整 `taskPrompt`、引擎短名、角色、模型与活动标识 `ids: ['xagent:<taskId>']`，初始状态为 `in_progress` + `background: true`。
  - **动态流式转录**：通过 `ports.ts` / `sessionPortImpl.ts` 接入 `SubagentStream`，子会话流式 thinking/tool/text 经增量节流推送至 `progress.transcript` 与进度行。
  - **审批与模型漂移**：子会话 `session.meta` 模型修正时动态发射模型漂移补丁；子会话挂起权限时同步将卡片行置为 `Awaiting approval: ...`，批准后自动恢复 `Running…`。
  - **终态与跨回合折算**：`buildXAgentToolTerminalEvent` 冲洗转录并转换为终态卡（`status: 'completed'|'failed'|'canceled'`），清空 `background: false` 与 `subagent.ids: []`，附带完整 `stats`（tokens、耗时、工具调用次数）；父会话回合先行收尾时卡片在后台保持运行态，不被过早折叠，待终态到达时就地更新同卡 ID。
  - **宿主独立取消通道**：`SessionManager` 与 `sessionPromptCoordinator` 开放 `registerSubagentCancelHandler('xagent:', ...)`，点击内联卡或后台 rail 的停止按钮时，由宿主直接拦截取消对应子代理，即使父引擎没有原生适配器或不支持 `cancelSubagent` 也可正常终止。
  - **重启中断收敛**：`historyRecovery.ts` 在 `restart` 模式下识别 `toolCallId.startsWith('xagent:')` 的非终态卡，即使所在父回合已有 `end_turn` 也强行收敛为 `canceled` 并清空后台与活动 ID，杜绝重启后卡片永久转圈。
- **多引擎 MCP 解码与分类防碰撞**：
  - **Codex**：`codexWireDecoder.ts` 补齐 MCP 工具返回的 `content` / `structuredContent` / `error.message` 文本抽取与耗时映射。
  - **Antigravity**：`antigravityAcp.ts` 补齐 CallToolResult 多格式结果抽取，防止 exit_code 泄漏到卡片正文。
  - **Qoder**：`qoderProtocol.ts` 拦截 `"Run mcp_*"` 避免被前缀规则误判为命令行。
  - **Claude / OpenCode / DSH**：`claudeWire` / `workflowTranscript` / `opencodeFrames` / `dshWireDecoder` / `dshTranscript` 引入 `isBuiltinMcpTool` 白名单短路，防止内置工具名（如 find、screenshot）落入子串规则被错分类。
- **宿主后台任务（`owner: 'host'`）**：`projections.toHostBackgroundTask` 把子任务投影成父会话的后台任务视图（标题 = 引擎短名 + 角色 + 模型），经 `injectHostEvent` 注入父会话 rail；`BackgroundTaskView.owner` 新增该字段，**引擎进程重启/断连的 `reset` / `markLost` 不得抹掉宿主任务**（它们不归引擎管）。
- **rail 行（`BackgroundRail.tsx`）**：宿主任务可展开看进度/耗时/令牌/费用，可单条取消（`xagent:cancel`）；`ask` 模式待回传时行条即便没有在跑任务也**仍可见**（不挡输入），行内直接给「回传结果 (n)」按钮。
- **排序冒泡（`XAgentParentSignal`）**：`listParentSignals` / `getDerivedFamilyNodes` 由账本派生 `activeAt`（活跃时刻）与 `active`（是否仍有在途任务），以虚拟家族节点 `__xagent__<parentId>` 参与 `derivedFamilyTimestamps` —— 宿主会话因此按「子代理刚有进展」浮到最近更新前列，但**绝不改写宿主自身 `meta.updatedAt`**；子会话被释放删除后，账本仍保留到终态 14 天，排序位次不回落。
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

## 相关

- §4.156 跨引擎子代理/后台派发回执正名与后台活跃生命周期契约（任务卡语义、后台活跃态）
- §4.339 双端「后台运行中」统一归入进行中（宿主 rail 与排序同源）
- §4.344 运行时生命周期不变量与事件世代闸门（`turnSettled` 复用基础）
- §4.347 桌面 TopRails 五槽同轴网格与行壳插槽原语（rail 行原语）
- `docs/agents/engine.md` 契约 570（XAgent 边界与日志收敛）
- `docs/agents/engine.md` 契约 580（跨引擎子代理内联任务卡全生命周期与宿主独立取消）

> [← 返回总览](../index.md)
