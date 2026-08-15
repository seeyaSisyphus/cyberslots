# 动态工作流接入设计与交互方案

> 状态：Phase 1 已实现（shared/types + ClaudeAdapter 事件映射 + WorkflowCard）
> 目标：让 CyberSlots 支持 Claude Code 的 `Workflow` / `/deep-research` 这类“一次编排、并行/分阶段派发大量 subagent、后台完成后回投主会话”的动态工作流，并评估 dsh（deepseek-harness）是否可复用同一套接入逻辑。
> 实证：本机 Claude Code 2.1.220 实测 `/deep-research` 的 stream-json 事件流；dsh 以 `packages/workflow/*`、`packages/client/ui-workflow-run` 源码为准���

---

## 1. 结论

1. **Claude Code 的动态工作流是“后台任务”模型**：`Workflow` 工具调用后，主回合立即返回，工作流作为 `local_workflow` 后台任务继续跑；引擎持续推送 `task_progress` / `workflow_agent`，完成后再通过 `task_notification` + 注入回合通知主会话。
2. **dsh 的动态工作流目前不是同一个接入模型**：dsh 也有模型可写的 workflow 脚本（`phase/agent/parallel/pipeline` 等），但官方当前实现是**前台阻塞式**——`dsh-tool-workflow` 会一直 `await run.result`，没有后台 start/poll/通知；源码明确写“background start/poll, spill handles, and detached collection are deferred”。
3. **CyberSlots 的接入重点应该是先做 Claude Code 原生 Workflow 适配**，因为它天然满足“很多 subagent → 全部完成后通知主进程”的交互；dsh 后续接入时再通过统一事件模型做桥接，不要按“两者协议一样”来设计。

---

## 2. Claude Code `/deep-research` 实测（2.1.220）

### 2.1 调用形态

- `/deep-research` 是内置 Skill，实际映射到 `Workflow` 工具：
  ```json
  {
    "name": "Workflow",
    "input": {
      "name": "deep-research",
      "description": "只读列出当前目录内容，给出简短调研计划（不写文件）",
      "args": "只读列出当前目录内容，给出一个简短的调研计划；不要写任何文件。"
    }
  }
  ```
- 非交互打印模式下，默认权限会直接拒绝 Workflow 工具：
  ```
  tool_result: "Review dynamic workflow before running"
  ```
- 使用 `--permission-mode=bypassPermissions` 后，Workflow 成功启动为后台任务。

### 2.2 实测事件序列

简化后的关键顺序：

```text
assistant/tool_use(Workflow)
system/background_tasks_changed        { tasks: [{ task_id, task_type: "local_workflow", description }] }
system/task_started                    { task_id, tool_use_id, task_type, workflow_name, prompt(脚本) }
system/task_progress                   { task_id, usage:{ total_tokens, tool_uses, duration_ms }, last_tool_name }
system/workflow_agent                  { index, label, phaseIndex, phaseTitle, agentId, model,
                                         state, lastToolName, lastToolSummary, tokens,
                                         toolCalls, durationMs, resultPreview }
...（可重复，多个并行子代理）
system/task_updated                    { patch: { status: "killed"|..., end_time } }
system/task_notification               { task_id, tool_use_id, status: "completed"|"failed"|"stopped",
                                         output_file, summary }
result                                 { result: "workflow 正在后台运行,等待完成通知。" }
```

### 2.3 deep-research 脚本形态

`task_started.prompt` 里完整携带了 workflow 脚本，可以看到：

- `meta`：`{ name, description, whenToUse, phases }`
- `phase("Scope")` 等阶段声明
- `agent(prompt, { label, phase, schema })` 派发子代理
- `pipeline(...)` / `parallel(...)` 组合并发
- `log(...)` 叙事
- 返回值为结构化 JSON

实测脚本以 `deep-research` 为例：

```text
Scope（把问题拆成 5 个角度）
→ pipeline(5 路并行 WebSearch)
→ URL 去重 + 最多 15 路并行 Fetch/Extract
→ 最多 25 条 claim 的 3 路对抗验证
→ Synthesize 汇总
```

因此它确实会创建“非常多”子代理，并且每个子代理有独立 model / token / duration / result 快照。

---

## 3. dsh 与 Claude Code 是否一样？

### 3.1 概念层：几乎同构

dsh `workflow` 的脚本 API 与 Claude Code Dynamic Workflows 高度一致：

| 能力 | dsh | Claude Code |
|---|---|---|
| 模型写脚本 | `{ meta, script, args }` | 内置命名 workflow / Skill，调用 `{ name, args }` |
| 阶段 | `phase(title)` | `phase(title)` |
| 派发子代理 | `agent(prompt, { label, phase, schema, model })` | `agent(prompt, { label, phase, schema })` |
| 并发 | `parallel(thunks)` / `pipeline(items, ...stages)` | 同 |
| 结构化输出 | `schema` | `schema` |
| 观察事件 | `workflow/phase`、`workflow/log`、`workflow/agent-start/end` | `task_progress`、`workflow_agent` |

### 3.2 生命周期层：不一样

| 维度 | dsh（当前源码） | Claude Code |
|---|---|---|
| 调用结果 | `workflow` 工具执行完整个脚本才返回 | 工具调用后立即返回“后台运行”，主回合结束 |
| 后台能力 | **无**（官方 README：background start/poll deferred） | 有 `local_workflow` 后台任务 |
| 完成通知 | 无独立后台通知；结果作为工具结果回父模型 | `task_notification` + 引擎自起注入回合 |
| 控制 | `WorkflowRun.cancel/dispose`（持有方在同一个进程内） | `TaskList` / `TaskStop` / `TaskGet` / `TaskOutput` 等模型可见工具 |
| 持久/恢复 | 无 journaling / resume / nested workflow | 后台任务有 output_file，会话可继续注入 |
| 子代理归属 | 每个 `agent()` 是子 Session | 每个 workflow agent 有独立 agentId/模型/用量快照 |

**结论**：dsh 和 CC 的**编排脚本写法**很像，但**接入 CyberSlots 的逻辑不能直接复用**。CC 需要适配“后台任务 + 完成回投”；dsh 当前只能走“前台阻塞 + 事件流实时展示”，或者等 dsh 增加后台 workflow 能力后在 CyberSlots 侧桥接。

---

## 4. CyberSlots 接入设计

### 4.1 目标

把“一个 Workflow 工具调用 + 其下大量子代理”渲染成**一张 WorkflowCard**，而不是把每个子代理变成几十张独立 TaskCard。

### 4.2 推荐数据模型

在 `shared/types.ts` 增加 workflow 视图类型：

```ts
export type WorkflowAgentState =
  | 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface WorkflowAgentView {
  id: string;
  label: string;
  phaseIndex?: number;
  phaseTitle?: string;
  state: WorkflowAgentState;
  model?: string;
  attempt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  promptPreview?: string;
  resultPreview?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
}

export interface WorkflowPhaseView {
  title: string;
  agents: WorkflowAgentView[];
}

export interface WorkflowRunView {
  taskId: string;
  name: string;
  description?: string;
  status: ToolCallStatus;
  phases: WorkflowPhaseView[];
  agentsTotal?: number;
  agentsDone?: number;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
  summary?: string;
  error?: string;
}
```

在 `ToolCallContent` 增加：

```ts
workflow?: WorkflowRunView;
```

`UnifiedMessage.toolKind` 增加 `'workflow'`，渲染层按 `isWorkflowTool` 分流到 `WorkflowCard`。

### 4.3 ClaudeAdapter 事件映射

| Claude Code 事件 | CyberSlots 动作 |
|---|---|
| `tool_use(Workflow)` | 立即 `tool.upsert` 一张 `toolKind:'workflow'` 的 in_progress 卡，记录 `name/description/args` |
| `system/task_started`（`local_workflow`） | 关联 `task_id ↔ tool_use_id`；**不要加入 `asyncTaskIds`**（否则会错误地挂起主回合）；更新 workflow card |
| `system/workflow_agent` | 按 `agentId` upsert 成员：分组到 `phaseTitle`，更新 state/model/usage/resultPreview |
| `system/task_progress` | 聚合 `total_tokens / tool_uses / duration_ms`，更新卡脚统计 |
| `system/task_notification` | 收尾 workflow card：completed/failed/cancelled + summary；随后允许引擎的注入回合把结果播进主会话 |
| `system/background_tasks_changed` | 兜底 reconciliation：任务从列表消失且没收到 notification → 标 cancelled |

关键改动：

1. `handleSystem` 里区分 `task_type === 'local_workflow'` 与普通后台 Agent。
2. 增加 `workflowTaskIds` / `workflowTaskIdToToolUse`，与现有 `asyncTaskIds` 分开。
3. `cancelOpenSubagentCards()` 同步收敛所有未收尾 workflow 卡。
4. `cancel()` 对 workflow 优先尝试 `TaskStop(task_id)`；若协议不支持，退化为 `interrupt` + 卡标 cancelled。
5. 主回合**不要**因 workflow 运行而 `turnHeld`；CC 的 main turn 本来就该先返回“后台运行中”，完成通知由注入回合负责。

### 4.4 dsh 接入建议

不建议在 dsh 侧复刻 CC 后台任务；建议先定义统一事件面：

```text
CyberSlots WorkflowEvent
  ├─ workflow.upsert(WorkflowRunView)
  ├─ workflow.agent(agentId, patch)
  └─ workflow.end(status, summary?)
```

- **Claude Code 引擎**：ClaudeAdapter 把 `task_*` / `workflow_agent` 映射成上述事件。
- **dsh 引擎**：
  - 若未来 dsh 提供后台 workflow，把 `workflow/start|phase|agent-start|agent-end|end` 映射成同样事件。
  - 当前版本只能前台阻塞：v1 可让 workflow 工具所在回合保持 running，实时把 `workflow/phase`、`workflow/agent-*` 刷进 WorkflowCard；优点是能展示完整进度，缺点是交互不是 CC 的“后台完成通知”。
  - 若必须做成 CC 式后台，需要 CyberSlots 主进程自己持有 dsh `WorkflowRun`（等待 `result`）并把完成结果转成注入回合；这要求 dsh 的 workflow 可被外部宿主持有，不能只依赖模型工具自身阻塞。

---

## 5. 用户交互设计

### 5.1 触发入口

- 第一版不需要专门 UI 入口：模型在合适场景直接调用 `Workflow` 工具。
- Claude 引擎已有 `/deep-research` slash command，CyberSlots 的 `slash_commands` 通道应保留它；用户输入 `/deep-research 问题` 即可触发。
- 可选增强：Composer 加一个“研究”/“工作流”按钮，把常用 workflow 列成菜单；非第一版。

### 5.2 启动前审批

实测 CC 在非交互默认权限下会拒绝 Workflow（`Review dynamic workflow before running`），交互场景应把这一步做成审批卡：

- 标题：`运行动态工作流`
- 内容：
  - workflow name / description
  - 用户原始 args
  - 能力提示：“将按脚本并行创建多个子代理，可能产生较高 token/费用”
- 选项沿用现有权限卡：Approve once / Approve for session / Reject。
- 后台运行期间主会话不再阻塞，Composer 恢复正常；WorkflowCard 继续推进。

### 5.3 WorkflowCard

对照 dsh `WorkflowRunPanel` + CyberSlots 现有 TaskCard 的折中方案：

#### 卡头

```text
[Workflow icon] deep-research           ● Running  12 agents · 3/5 phases · 214k tokens
[Stop]
```

- 运行中常驻展开；完成/失败/取消后默认折叠成一行摘要。
- 显示阶段进度、agent 数、聚合 token/耗时。

#### 主体

按 phase 分组：

```text
▶ Scope           1/1 done
  ✓ scope · MiniMax-M3 · 12k tokens · 2 calls · 8s
▶ Search          5/5 done
  ✓ search:官方文档 · MiniMax-M3 · 14k tokens · 3 calls
  ✓ search:实践者    · MiniMax-M3 · 11k tokens · 2 calls
▶ Fetch          7/15 running
  › fetch:anthropic.com · WebFetch …
  ✓ fetch:github.com   · …
```

- 每个 agent 行：状态点、label、model、lastToolSummary、tokens/calls/duration。
- 点击行展开 promptPreview / resultPreview（截断展示）。
- 运行中的 phase 保持展开，已完成 phase 可手动展开。
- 子代理内部工具不再像普通 TaskCard 一样产生几十张卡，全部收进对应成员行。

#### 完成通知

- `task_notification` 到达后，卡头变 Done/Failed。
- 引擎自起注入回合后，主会话会出现正常正文摘要（CC 2.1.220 对异步 Agent 已是这个行为）。
- 若注入回合未出现，保留一个兜底定时器：workflow 已终态且无新 init 时，不再让会话永久 running。
- 通知中心按既有 `maybeNotify` 体系发“工作流完成/失败”，但避免与注入回合正文重复打扰。

### 5.4 停止

- WorkflowCard 提供 Stop 按钮。
- 主进程先尝试 `TaskStop(task_id)`，随后按 `task_notification` 收敛卡状态。
- 若 TaskStop 不可用，回退到 Claude 进程级 interrupt；后台工作流不保证能被 Claude 协议立即停止，UI 应显示“已请求停止”。
- 停止后未完成的 agent 行标 cancelled，已完成的保留。

---

## 6. 分阶段落地

### Phase 1：Claude Code 原生 Workflow（推荐先做）

- `shared/types.ts`：新增 workflow 类型 + `toolKind:'workflow'`。
- `ClaudeAdapter.ts`：识别 `Workflow` 工具，区分 `local_workflow` 与普通后台 Agent，映射 `task_started/task_progress/workflow_agent/task_notification`。
- 渲染层：新增 `WorkflowCard`，`MessageItem` 分流。
- 当前落地：`shared/types.ts`（WorkflowRunView/WorkflowAgentView/WorkflowPhaseView）、`ClaudeAdapter.ts`（workflow 任务与成员聚合）、`MessageItem.tsx`（WorkflowCard）、`i18n.ts`（中英文案）、`ClaudeAdapter.test.ts`（3 例工作流生命周期单测）。
- 单测：构造 2.1.220 stream-json 事件序列，验证：
  - Workflow 卡在 tool_use 时出现；
  - 多个 `workflow_agent` 聚合进同一张卡；
  - 主回合不被 workflow 挂起；
  - `task_notification` 正确收尾。
- 验收：真实跑一次 `/deep-research`（小问题、限制预算），能看到一张 WorkflowCard + 多 agent 进度 + 完成后注入正文。

### Phase 2：权限审批与停止

- Workflow 调用进入现有 permission 卡。
- Stop 接 `TaskStop`。
- 通知中心接入 workflow 终态。

### Phase 3：dsh 桥接（视 dsh 演进决定）

- 如果 dsh 增加后台 workflow：统一到同一事件面。
- 如果仍前台阻塞：先用“前台 WorkflowCard + 实时进度”上线，交互明确标注“等待工作流结束”。

---

## 7. 风险

1. **协议不稳定**：CC 2.1.220 的 `workflow_agent` / `task_*` 事件是本次实测得出的字段，升级可能变化；需要 compatAudit 白名单/漂移记账。
2. **Workflow 脚本是模型生成的代码**：CC 把它当作与 bash 同级信任；CyberSlots 侧不应把它当成沙箱，审批卡必须讲清代价。
3. **成本不可控**：deep-research 实测约 60s 就烧掉 $3+（MiniMax 路由下），WorkflowCard 必须显示 token/耗时，并在启动前提示多子代理成本。
4. **注入回合状态机**：workflow 完成后的注入回合与现有异步 Agent 注入回合共用逻辑，需要避免重复收尾、统计重复、看门狗误杀。
