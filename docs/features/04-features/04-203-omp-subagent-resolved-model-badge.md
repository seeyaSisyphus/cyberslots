# 4.203 OMP 引擎子代理实际解析模型（resolvedModel）提取与任务卡徽标回填

> 2026-09-13 补充成文：深度挖掘并贯通 OMP（Oh My Pi）上游 ACP 协议中透传的 `rawOutput.details`（`TaskToolDetails`）执行进度与结果报告，全面补齐子代理（Subagent / Task）实际解析模型（`resolvedModel`）的提取与卡片模型徽标回填；支持单发 task 卡直显与批量 fanout 槽位按 `agentId`/下标双级精准分派，消除无状态增量更新对生命周期的干扰，实现进度与终态徽标全程常驻。

- **模块位置**：
  - OMP 引擎适配器：`src/main/engine/omp/OmpAdapter.ts`
  - 单元测试：`src/main/engine/omp/OmpAdapter.test.ts`
- **关联模块**：[4.17 OMP 引擎（第四引擎，Oh My Pi，ACP）](04-17-omp.md) · [4.190 多引擎子代理角色配置与内置角色模型覆盖体系](04-190-multi-engine-subagent-roles-and-builtin-models.md) · [4.156 跨引擎子代理/后台派发回执正名与后台活跃生命周期契约](04-156-subagent-receipt-and-background-lifecycle-parity.md) · [4.116 子代理任务卡动效赋能与极简紧凑状态机](04-116-subagent-card-orbit-loading-and-compact-states.md)

---

## 1. 业务背景与问题根因

在多引擎协同研发体系中，各引擎针对复杂任务派发子代理（Delegated Subagents / Tasks）时，前端任务卡（`TaskCard`）需要展示该子代理所绑定的具体模型徽标（如 `claude-haiku-4-5`、`deepseek-chat`），使用户能够清晰感知算力分配、审查策略以及分析与执行角色所消耗的模型档次。

### 1.1 此前认知的局限与体验断层

此前，CyberSlots 已在 Claude Code 适配器中通过捕获 `tool_use_result` 结构化报告成功提取了 `resolvedModel` 并呈现在任务卡上（详见 §4.190）；而在 OMP 引擎侧：
1. **旧有认知局限**：此前初步判定 OMP 的 ACP（Agent Client Protocol）stdio 通道不具备专用的子代理进度与模型广播流（`subagent_progress` 事件仅在 rpc-ui 协议暴露），推测 OMP 协议面无法获取子代理运行时模型；
2. **任务卡模型徽标缺失**：导致 OMP 派发的所有单发或批量并行子代理任务卡均无法展示真实模型徽标，只能显示角色名或任务标题；
3. **覆盖与回退不可见**：当用户在设置页或会话级配置了 `task.agentModelOverrides`，或者 OMP 内部因鉴权/限流触发了子代理模型重试回退（`resolvedModelIsFallback`）时，客户端完全无法获知实际生效的模型是什么。

### 1.2 上游 oh-my-pi 源码深度审计与事实还原

经拉取并审计 oh-my-pi 官方最新代码（v18.1.2）及 Git 提交历史（追溯至 commit `8f5da835e7` "feat(coding-agent): surface resolved subagent model badge in task widget"，确认自 **v15.5** 起即已完备支持），确认完整的上游数据链路早已存在：

1. **Task 工具内部状态**：每个子代理的 `AgentProgress` 与 `SingleResult` 均严格维护 `resolvedModel?: string` 字段（`packages/coding-agent/src/task/types.ts`），格式为 `<provider>/<id>`（带思考深度时附加 `:level`），执行器在模型解析就绪时立即写入；
2. **工具执行更新通道**：Task 工具执行期间持续调用 `onUpdate({ content, details: buildAsyncDetails() })`，其中的 `details.progress[]` 携带全部子代理的实时进度快照，终态则记录于 `details.results[]`；
3. **ACP 协议层原生透传**：`agent-loop.ts` 将 partialResult 封装为 `tool_execution_update`，`acp-event-mapper.ts` 原封不动将其放入 `tool_call_update.rawOutput`（ACP SDK zod schema 显式声明 `rawOutput` 透传）；
4. **CyberSlots 侧数据早已可达**：`OmpAdapter.ts` 此前在第 1083 行已通过 `u.rawOutput.details.async` 嗅探后台作业派发——同一份 `details` 中的 `progress[].resolvedModel` 只是此前未被读取和映射。

因此，该问题属于典型的**「上游协议已有透传能力，但适配层漏接模型解析字段」的功能设计遗漏与全链路补齐**。

---

## 2. 核心设计与实现架构

为保证单发子代理与批量并行（fanout）子代理在各种执行时序下均能精准拿到模型并保持徽标常驻，`OmpAdapter.ts` 进行了严密的模型提取与状态机流转设计。

### 2.1 纯函数模型提取管线（`taskModelEntries`）

在 `src/main/engine/omp/OmpAdapter.ts` 中新增纯函数 `taskModelEntries`，负责从 ACP 的 `rawOutput` 载荷中提取结构化模型快照：

```typescript
interface OmpTaskModelEntry {
  agentId?: string;
  index?: number;
  model: string;
}

function taskModelEntries(u: Record<string, unknown>): OmpTaskModelEntry[] {
  const details = (u.rawOutput as { details?: { progress?: unknown; results?: unknown } } | undefined)?.details;
  if (!details) return [];
  const out: OmpTaskModelEntry[] = [];
  const seen = new Set<string>();

  const push = (item: unknown, fallbackIdx: number): void => {
    if (!item || typeof item !== 'object') return;
    const rec = item as Record<string, unknown>;
    const model = typeof rec.resolvedModel === 'string' ? rec.resolvedModel.trim() : '';
    if (!model) return;
    const agentId = typeof rec.id === 'string' ? rec.id : typeof rec.agent === 'string' ? rec.agent : undefined;
    const index = typeof rec.index === 'number' ? rec.index : fallbackIdx;
    const key = agentId ?? String(index);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ agentId, index, model });
  };

  // 1. 进行中进度快照优先
  if (Array.isArray(details.progress)) {
    details.progress.forEach((p, i) => push(p, i));
  }
  // 2. 终态结果快照兜底
  if (Array.isArray(details.results)) {
    details.results.forEach((r, i) => push(r, i));
  }
  return out;
}
```

- **双重来源与优先级**：优先读取 `progress[]` 实时进度快照，缺失时回退读取 `results[]` 终态快照；
- **唯一键去重**：以 `agentId`（或槽位下标 `index`）作为唯一标识去重，避免重复条目干扰匹配。

### 2.2 单发 Task 卡模型直显

针对非批量并行调用的单发 Task（`rawInput` 包含单个 `{ agent, task }`）：
- 在 `tool_call` 或 `tool_call_update` 分支中，当调用被识别为 Task 且通过 `taskModelEntries(u)` 提取到有效模型时：
  ```typescript
  if (isTask) {
    const m = taskModelEntries(u)[0]?.model;
    if (m) outContent = { ...(outContent ?? {}), subagent: { model: m } };
  }
  ```
- 随同 `autoApproved: true`（免审批标记）一并写入 `outContent.subagent.model`，使渲染层 `TaskCard` 在任务启动时即可直接展示模型徽标（如 `kimi/k2.5`、`anthropic/claude-3-7-sonnet`）。

### 2.3 批量 Fanout 槽位双级匹配与无状态增量推送

对于批量并行任务（`rawInput.tasks: [...]`），OMP 适配器会将单个批量调用拆解为多张独立的子卡（`toolCallId::i`），并在内存维护 `TaskFanoutSlot` 槽位台账。

#### 1. 槽位模型记忆扩展
在 `TaskFanoutSlot` 接口中扩充 `model?: string` 字段，用于在子卡生命周期内缓存已解析出的实际模型。

#### 2. 双级槽位匹配与防抖派发（`fanoutUpdate` 步骤 ⑤）
在处理 `tool_call_update` 时，将解析出的 `taskModelEntries(u)` 灌入 `fanoutUpdate`：
- **第一级：`agentId` 精确关联**：若此前在 Spawned 列表回执（如 `- \`BraveFox\` (job \`j1\`)`）中已将引擎侧 `agentId` 与子卡槽位建立了绑定（`slot.agent === m.agentId`），优先按 `agentId` 匹配；
- **第二级：下标兜底对齐**：若尚未绑定 `agentId`，则按条目在数组中的位置下标 `slot = fanout[m.index]` 进行对齐；
- **幂等防抖**：若槽位未记录模型，或模型发生变化（如回退重试换了模型），更新 `slot.model = m.model`；若模型未变则直接跳过，杜绝冗余事件推送；
- **无状态增量更新（核心契约）**：
  ```typescript
  this.emit({
    type: 'tool.upsert',
    turnId,
    toolCallId: slot.toolCallId,
    content: { autoApproved: true, background: true, subagent: { model: m.model } },
  });
  ```
  **严禁携带 `status` 字段**！若带上 `status`，会导致正在执行中的子卡被提前收敛或意外重置状态；仅通过纯 `content` 增量将模型徽标送入渲染层 `chatStore`（其内部 `mergeToolContent` 采用 spread 合并保证模型安全挂载）。

#### 3. 进度推进与终态收账复挂徽标保常驻
- **进度更新复挂**：在 `fanoutUpdate` 步骤 ④ 刷新子卡文本进度行时，检查 `slot.model` 是否存在，若存在一并注入 `subagent: { model: slot.model }`；
- **终态收卡复挂（`settleFanoutSlot`）**：当收到 `<task-result>` 终态回执、`Background task X complete` 或主回合结束时，终态 `tool.upsert` 同样显式附带 `...(slot.model ? { subagent: { model: slot.model } } : {})`；
- **双保险常驻**：彻底根除后续事件覆盖导致已显示的模型徽标闪烁或丢失的问题。

---

## 3. 验证与测试保障

### 3.1 单元测试（`src/main/engine/omp/OmpAdapter.test.ts`）

在 `OmpAdapter.test.ts` 中新增「OMP 子代理实际模型（resolvedModel）提取」专项测试套件，4 项细粒度单测全绿通过：

1. **单发 task 卡从 rawOutput.details 提取 model 并挂到 subagent.model**：
   - 模拟 `tool_call_update` 携带 `rawOutput.details.progress = [{ resolvedModel: 'kimi/k2.5' }]`；
   - 断言派发的 `tool_call` 事件其 `content.subagent.model` 精准为 `'kimi/k2.5'`。
2. **批量 fanout 拆卡按 agent 匹配派发模型且不重复派发**：
   - 模拟两任务并行拆卡后，收到 Spawned 列表回执绑定 `BraveFox` 与 `SwiftLynx`；
   - 紧接着收到携带两子代理 `resolvedModel` 的 update 帧；
   - 断言两张子卡分别收到匹配其自身的 `tool.upsert` 模型更新（且均无 `status`，不干扰 running 态）；
   - 再次发送相同模型 update，断言不发生重复 upsert；终态收卡时断言 `subagent.model` 完整常驻。
3. **批量 fanout 拆卡从 results 终态提取并按下标兜底匹配**：
   - 验证无 `progress` 仅有 `results` 时正确回退提取，且在无 `agentId` 绑定的情况下精准依据下标对齐槽位。
4. **非 task 工具（如 bash）即使携带 details 也绝不挂载子代理模型**：
   - 严防工具类型误判与状态污染。

### 3.2 全局类型与回归检查

- 运行 `npx vitest run src/main/engine/omp/OmpAdapter.test.ts`：**67 项测试全部通过（63 项既有用例 + 4 项新用例，67/67 PASS）**；
- 运行 `npm run typecheck`：Node 与 Web 双配置无任何类型错误，hooks 静态守卫守卫通过。

---

## 4. 研发规范与设计契约

本功能在根目录 `AGENTS.md` 沉淀以下架构与研发契约：

> **子代理真实解析模型上报与卡片模型徽标回填契约（强制）**：
> 对具备原生执行进度与结果报告的引擎（如 omp ≥15.5 rawOutput.details 与 Claude tool_use_result），适配层必须实时提取 progress[].resolvedModel（及终态 results[].resolvedModel）并回填至 ToolCallContent.subagent.model；批量并行（fanout）拆卡分派必须结合 agentId 与槽位下标双级匹配，通过无 status 的 tool.upsert 增量推送模型徽标（杜绝触发虚假状态收敛），并在后续进度与终态收账时复挂徽标保常驻，杜绝仅凭静态配置推测导致重试回退等实际生效模型失真。
