# 4.319 Claude Code 动态工作流卡（Workflow）双端接线与字段补齐（桌面分派误删复活 · `WorkflowAgentView` 补 7 字段 · 移动端 WorkflowCard 与跨端投影 · card-sweep 门禁对齐 · 契约 76 / 300）

## 1. 背景与诉求

用户提问：「cyberslots 怎么对接 claude code 的动态 workflow 呢？」「workflow 过程能查看吗？」「怎么设计页面能完整展现 workflow 的执行过程，同时样式优雅呢？」

排查中发现：CyberSlots 的桌面 `WorkflowCard` **已是死代码** —— `ToolCallItem` 的分派行 `if (isWorkflowTool(msg)) return <WorkflowCard msg={msg} />;` 在提交 `b12af9d7`（2026-09-20，同批加 `CompactionCard`）中被误删，导致 `toolKind='workflow'` 落到 `ToolLine`（一行通用明细，且因 workflow 卡只带 `content.workflow`、无 `content.text` 而**不可展开**）。移动端则从未接线，且**数据层也缺**（主进程 `toRemoteMessages` 不投影 `workflow` 字段）。属功能设计遗漏（接线丢失）+ 跨端能力缺口。

---

## 2. 数据边界（Claude Code CLI 2.1.287 二进制实证）

- **触发条件**：`CLAUDE_CODE_WORKFLOWS=true` 强制开；否则看 feature flag + 套餐默认（`defaultOn: 套餐!=='pro'`，**Pro 默认关**、非 Pro 默认开）；**模型自行决定**是否调 `Workflow` 工具（prompt 带 "ultracode" 关键词或判断任务需要编排）。**会员/订阅不是开关**。
- **执行模型**：`Workflow` 工具执行一段**确定性 JS 编排脚本**（`phase()` / `agent()` / `parallel()` / `pipeline()` / `log()`，禁 `Date.now()` / `Math.random()` 以支持 resume），脚本的对外副作用经 `$.agent.spawn` 派发**子代理** —— 即「JS 编排 → 批量派生独立子代理 → 每个子代理在自己会话里独立用工具」，非「单模型逐个调工具」。
- **`workflow_agent` 事件字段**：顶层事件（不带 `parent_tool_use_id`），带 20+ 字段，**camelCase**（`agentType` / `isolation` / `startedAt` / `lastProgressAt` / `cached` / `error` / `blocked` 等；二进制 4 个构造点逐字确认）。
- **转录级数据源（实测）**：子代理完整转录落盘 `~/.claude/projects/<hash>/<sessionId>/subagents/workflows/<runId>/`，含 `journal.jsonl`（逐行 JSON：`launched` / `started` / `result`）与 `agent-<id>.jsonl`（完整逐字转录）。此前挂账为「待实测」，本次经真实 workflow 运行坐实路径与格式。

---

## 3. 落地细节

### 3.1 桌面端接线复活与字段补齐
- **`src/renderer/src/components/MessageItem.tsx`** —— `ToolCallItem` 分派链**最前**恢复 `if (isWorkflowTool(msg)) return <WorkflowCard msg={msg} />;`（置于 `compact` 判断之前），`WorkflowCard` 与 `isWorkflowTool` 不再是死代码。
- **`src/shared/types.ts`** —— `WorkflowAgentView` 新增 7 个可选字段：`agentType?` / `isolation?: 'worktree' | 'remote'` / `startedAt?` / `lastProgressAt?` / `cached?` / `error?` / `blocked?`。
- **`src/main/engine/claude/ClaudeAdapter.ts`** —— `handleWorkflowAgent` 的 `patch` 补这 7 个字段的映射：`isolation` 按白名单两值过滤（其它值归一 `undefined`）、`cached`/`blocked` 严格 `=== true`、时间戳走既有 `num()`（缺字段返回 `undefined` 而非 NaN）。
- **`WorkflowCard` agent 行**消费新字段：`agentType` 微标、`isolation`（worktree/remote）分支微标、`cached` 缓存命中微标、`error` 行尾红字、`startedAt`+`lastProgressAt` 实时计时；全部可选防御写法（缺字段不渲染、不抛错，旧数据兼容）。

### 3.2 card-sweep 门禁对齐（契约 300）
- `WorkflowCard` 底缘扫描线由无条件 `active ? 'card-sweep' : ''` 改为 `showSweep = active && hasBottomContent`（`hasBottomContent = open || (用量行有值)`），与同族 `TaskCard` 的 `showSweep` **同范式**。**关键点**：门禁必须带 `active` —— 漏掉会让**终态卡也挂持续游走的金线**，被误读成「仍在运行」（对抗审核逮出的真缺陷，已修）。

### 3.3 移动端双缺口补齐（契约 76 范式）
- **投影层 `src/main/remote/settingsProjection.ts`** —— 新增 `toRemoteWorkflowView`（判据同桌面 `isWorkflowTool`），接入 `toRemoteMessages` 的 tool_call 分支；视图直接复用 `@shared/types` 的 `WorkflowRunView`（不另立精简类型）。**契约 76**：投影**不得剥离** `workflow` 字段，否则手机端把工作流降级成一行普通工具明细。
- **共享类型 `src/shared/remote.ts`** —— `RemoteMessage` 的 tool_call 联合成员新增 `workflow?: WorkflowRunView`。
- **移动端协议 `mobile/src/rpc/protocol.ts`** —— 手写拷贝补 3 个 `RemoteWorkflow*` 类型（`RemoteWorkflowAgentView` / `RemoteWorkflowPhaseView` / `RemoteWorkflowRunView`）+ 联合字段。
- **移动端卡片 `mobile/src/components/TurnParts.tsx`** —— 新增 `WorkflowCard`（桌面同构：卡头 + 用量行 + 按 phase 分组的 agent 列表 + 展开 prompt/result 预览）+ `isWorkflowTool` + `ToolStandalone` 分派（置于 `compact` 之前）。
- **i18n 四处齐备（契约 206）** —— `mobile/src/i18n/{zh,en,types}.ts` 补 13 个 workflow 键（与桌面 `misc.ts` 占位符集合一致）。

---

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `src/renderer/src/components/MessageItem.tsx` | 分派复活 + card-sweep 门禁 + agent 行字段渲染 |
| `src/shared/types.ts` | `WorkflowAgentView` +7 字段 |
| `src/shared/remote.ts` | `RemoteMessage` 联合 +`workflow?` |
| `src/main/remote/settingsProjection.ts` | `toRemoteWorkflowView` + 接线 |
| `src/main/engine/claude/ClaudeAdapter.ts` | `handleWorkflowAgent` 映射 7 字段 |
| `mobile/src/components/TurnParts.tsx` | 移动端 `WorkflowCard` + 分派 |
| `mobile/src/rpc/protocol.ts` | `RemoteWorkflow*` 类型 |
| `mobile/src/i18n/{zh,en,types}.ts` | 13 个 workflow 键 |

---

## 5. 验证

- **新增 3 个回归锚点**（均通过契约 203 可失败性自检 —— 各自删接线后精确转红）：
  - `src/renderer/src/components/MessageItem.workflowCard.test.tsx` —— 桌面分派（phase/agent 标记可见）。
  - `mobile/src/components/TurnParts.workflowCard.test.tsx` —— 移动端分派。
  - `src/main/remote/settingsProjection.test.ts` —— 投影下发 `workflow` 视图且非 workflow 调用不误带。
- `npm run typecheck`（Node + Web + Mobile + 四道 AST 守卫）零错误；协议 parity 字段级比对 364 → 370（自动纳入新字段）。
- 相关区域测试 **487 例全绿**（`MessageItem.*` / `TurnParts.*` / `src/main/remote/`）。
- 两路 sonnet 对抗审核：桌面审核逮出 card-sweep 漏 `active` 的真缺陷（已修）；移动端锚点核实完成。

---

## 6. 待用户实测

桌面与移动端真机渲染未跑（本项目单测不算验收）。最小复现：对 claude 会话发带 "ultracode" 的 prompt 触发 workflow → 桌面与手机均应显示聚合卡（卡头 + phase 分组 + 子代理行 + 新字段微标），且**终态卡不显示金色扫描线**。
