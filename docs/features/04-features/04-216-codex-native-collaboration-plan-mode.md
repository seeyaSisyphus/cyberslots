# 4.216 Codex 原生协作 Plan 模式接入与正文启发式门禁收口（collaborationMode 协议下发 · 原生 Plan item 权威全文提取 · 彻底根除普通长回复误判 PlanDoc · 契约 146）

## 1. 概述与设计背景

在 CyberSlots 桌面与移动端架构中，Plan 模式（计划模式）旨在让 AI 智能体在执行复杂写操作之前，先以只读或对话协作方式产出高详尽度实施计划，经用户确认或点击「按此计划实施」后再行进入工程修改。

在既有 Codex 适配实现中，Codex 的 Plan 模式一直被粗暴简化为「只读沙盒合成（read-only sandbox synthesis）」：
1. `CodexAdapter.resolvePolicies` 仅将 sandbox 锁定为 `read-only`，从未向 Codex app-server 下发任何原生 `collaborationMode` 协作配置；
2. 由于原生通道未激活，Codex 产生的文本全数混在通用 `agentMessage` 消息流中；
3. 渲染层为展示计划卡片，退而求其次在 `planDoc.ts` 中维护了 `looksLikePlanDoc` 启发式规则（如文本长度超过 300 字符即提升为 PlanDoc 卡片）。

这导致了一个严重的体验缺陷：**用户在 Codex Plan 模式下进行普通的架构咨询或代码诊断时，正常的长回复（例如一段 388 字符的诊断解释）会被前端暴力提升并包装为 Plan 实施方案卡片**，不仅卡片右侧出现突兀的「按此计划实施」操作引导，更与用户实际对话意图产生严重脱节与误导。

本项收口基于对 Codex 官方底层协议（codex-rs 0.152.1 / app-server v2）的深入审计，全面接入 Codex 原生 `collaborationMode` 协作通道及专属 Plan 数据流，彻底废除对 Codex 正文的前端启发式猜测，实现计划生成的纯净性与权威性。

---

## 2. 根因分析与黄金判据

### 2.1 根因剖析

1. **缺失原生协作协议下发**：
   - Codex app-server 在 `turn/start` 请求中原生支持 `collaborationMode` 实验参数（自 ≤0.144 版本起稳定存在）；
   - 参数结构形如 `{ mode: "plan" | "default", settings: { model, reasoningEffort, developerInstructions } }`；
   - 当 `developerInstructions` 传 `null` 时，app-server 自动加载官方内置预设 `plan.md`（严格约束模型在 3 个阶段协作工作，仅产出 `<proposed_plan>...</proposed_plan>` 标签块并声明只读探索规则），或 `default.md`（显式宣告退出 Plan 模式）；
   - 协作模式在 Codex 线程中属于 **Sticky（持久粘性）设置**，必须在退出 Plan 时显式下发 `mode: "default"` 才能复位。历史代码从未传递此结构，导致 Codex 始终工作在默认非协作状态。

2. **数据流未接入专用 Plan item**：
   - 当模型处于原生协作 Plan 模式时，Codex 底层核心流解析器（`AssistantTextStreamParser`）会自动拦截 `<proposed_plan>` 块，将其路由为 `item/plan/delta` 与专属的 `ThreadItem::Plan { id: "<turnId>-plan", text }`；
   - 只有普通说明性文字会走 `item/agentMessage/delta`，两套通道天然物理隔离；
   - 既有 `CodexAdapter.ts` 未声明并处理 `case 'plan'`，导致即使 Codex 吐出方案也无法被系统捕获。

3. **前端启发式规则误伤普通正文**：
   - `src/renderer/src/planDoc.ts` 中 `planStreamsAsText` 将除 kimi / claude / opencode / omp 外的引擎（即 codex 与 antigravity）视为「计划即正文流」；
   - `looksLikePlanDoc` 启发式检测到 `text.length > 300` 即强制将文本消息标记为 `planDoc: true`，直接导致普通诊断分析被伪造成计划。

### 2.2 判据结论：功能设计遗漏与原生协议通道补齐

本项变更属于**功能设计遗漏与原生协议通道补齐**：
- 系统设计规划了 Codex Plan 模式，但漏掉了“Codex 具备官方原生协作模式协议（`collaborationMode`）与专用 Plan item 输出管道，不应降级为沙盒只读加文本字数启发式猜测”的架构实现；
- 补齐该原生协议下发并关闭前端启发式门禁后，普通长文本不再被误识为计划，真方案则由 Codex 原生 Plan 权威节点精准沉淀为 PlanDoc 卡片，双端交互体验彻底收口。

---

## 3. 关键实现细节

### 3.1 协作模式参数构造与回合下发（`src/main/engine/codex/CodexAdapter.ts`）

新增导出纯函数 `collaborationModeParam`，负责按会话配置精准构造协议负载：

```ts
/** planMode × 当前模型/effort → turn/start 的 collaborationMode（codex 原生协作模式，
 *  app-server 协议 ≤0.144 起稳定支持；Plan item/delta 自 ≤0.93 起支持）。
 *  developer_instructions: null = codex 自动填内置预设：
 *  - plan.md（指导模型只输出 <proposed_plan> 块、update_plan 报报错阻断、只读规则）；
 *  - default.md（19 行，显式声明 Plan 指令失效）。
 *  协作模式是线程 sticky 设置：plan→default 退出必须显式下发 mode: 'default'，
 *  故非 plan 也照常发送以显式复位；reasoning_effort 优先于 turn/start 的 effort 参数，
 *  plan 下必须随 settings 下发。modelId 为空时返回 undefined 回退旧行为。
 *  注意（2026-09-17 修正）：settings 是 codex_protocol::config_types 结构体，
 *  Rust serde 反序列化严格要求 snake_case（reasoning_effort、developer_instructions），
 *  此前误传 camelCase 会被 serde 静默忽略置为 null 导致思考档失效。 */
export function collaborationModeParam(modelId: string, plan: boolean, effort?: string): Json | undefined {
  if (!modelId) return undefined;
  return {
    mode: plan ? 'plan' : 'default',
    settings: {
      model: modelId,
      reasoning_effort: effort ?? null,
      developer_instructions: null,
    },
  };
}

在回合启动 `runTurn` 与模式热同步 `syncThreadPolicies` 中接入下发：
- `runTurn` 中注入 `params.collaborationMode = collaborationModeParam(this.modelId, this.plan, effort)`；
- `syncThreadPolicies`（用户在会话运行间隙切换 Plan 开关时触发）同步携带 `collaborationMode` 字典至 `thread/settings/update` 请求，确保引擎自发回合（如 continuation）亦能精准遵循当前协作模式。

### 3.2 原生 Plan 数据流分流与权威节点提取（`CodexAdapter.ts`）

1. **增量 delta 拦截**：在 `onNotification` 中显式添加 `case 'item/plan/delta': return;`。由于 Codex 官方协议指明增量 delta 拼接不一定与完成态等价，且中间态易触发未知事件审计，因此 delta 阶段静默拦截、不直接渲染；
2. **权威 Plan item 落地**：在 `onItem` 中新增 `case 'plan'` 分支：
   - `item/started` 时文本通常为空，予以放行；
   - `item/completed` 时提取其权威最终全文 `text = String(item.text ?? '')`；
   - 当 `text.trim()` 存在有效方案时，向会话流派发 `{ type: 'plan.document', turnId, text }` 事件，驱动系统挂载标准 Plan 文档卡片（并自动唤起右侧 Plan 预览抽屉）。

### 3.3 跨引擎共享契约调整（`src/shared/types.ts`）

由于 opencode 的方案退出携带原生提问（`questionRequestId`，需应答 Yes 实施），而 Codex 等原生引擎无需挂起提问卡：
- 将 `EngineEvent` 中 `plan.document` 的 `questionRequestId: string` 升级为可选 `questionRequestId?: string`；
- 明确标注：缺失该 ID 时，「按此计划实施」将走通用实施路径（退出 Plan 模式 + 自动投递实施指令），与桌面端既有处理逻辑完全契约对齐。

### 3.4 彻底关闭 Codex 正文流启发式提升（`src/renderer/src/planDoc.ts` / `chatStore.ts`）

- 将 `planStreamsAsText` 函数中的判定修改为将 `'codex'` 纳入已接入原生计划通道的排除名单（与 kimi、claude、opencode、omp 齐平），返回值恒为 `false`；
- 更新 `chatStore.ts` 归约器中的注解：Codex 已接入原生 Plan 通道，不再触发 `looksLikePlanDoc` 的 300 字符长文本暴力提升；普通诊断与分析回复恒定以实色 Markdown 对话气泡呈现。

### 3.5 移动端待办审批卡挂载守卫（`src/main/remote/remoteService.ts`）

手机端通过 `RemoteService` 监听主进程 `plan.document` 事件并同步待办审批：
- 补充门禁：`if (ev.questionRequestId) { this.tracker.addPlanDocument(...); }`；
- 仅当真正存在底层引擎挂起的 plan_exit 审批提问时（如 opencode）才向手机端派发待办审批卡；Codex 计划则通过消息流内部的 `planDoc` 气泡自然透出，根除了手机端浮现无法交互的幽灵待办审批卡隐患。

### 3.6 研发与设计契约沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 沉淀第 146 条强制契约：
> **146. Codex 原生协作 Plan 模式与正文启发式门禁契约（强制）**：Codex 计划模式必须通过 turn/start 原生 `collaborationMode`（mode: plan/default，effort 随 settings 下发）开启通道，并由原生 Plan item（`item/completed`）权威全文触发 `plan.document`；严禁依赖文本长度等前端启发式（`looksLikePlanDoc` 对 codex 必须保持关闭）把普通长回复误提升为 PlanDoc 卡片；协作模式属线程 sticky 状态，退出 Plan 模式必须显式下发 `mode: default` 复位线程。

---

## 4. 边界与防御设计

1. **极端空模型兜底**：当会话与用户全局配置均未指定 `modelId` 时，`collaborationModeParam` 返回 `undefined` 且不下发参数（协议层 `settings.model` 为强制必填），平滑退回历史沙盒模式，不阻断正常会话启动；
2. **Sticky 状态线程复位**：用户关闭 Plan 开关后，系统紧跟在下回合下发 `mode: "default"`（携带 19 行官方 `default.md` 指令说明），确保引擎线程内部的协作状态被干净利落复位，杜绝后续回合产生逻辑黏连；
3. **安全沙箱双重加固**：`resolvePolicies` 维持不变，在 Plan 开启期间 Codex 沙盒依旧强制锁定为 `read-only`，结合底层指令与沙盒策略形成双重只读安全防线。

---

## 5. 验证记录与回归结果

1. **静态类型与代码架构门禁**：
   - 运行 `npm run typecheck`（涵盖 node + web 双配置，包含 hooks-guard 静态守卫与 check-reuse 纯净性校验），全量 855 个文件 100% 零错误通过。
2. **单元测试与逻辑覆盖**：
   - 运行 `npx vitest run src/main/engine/codex/CodexAdapter.test.ts src/renderer/src/planDoc.test.ts`：
     - `collaborationModeParam` 测试：验证 plan 开启（mode: plan）、plan 关闭（mode: default）、effort 随 settings 传递及空模型优雅降级（3/3 PASS）；
     - 原生 Plan item 测试：验证 `item/started` 空内容拦截、`item/completed` 权威方案触发单次 `plan.document` 派发及空方案丢弃（3/3 PASS）；
     - `item/plan/delta` 拦截测试：验证增量 delta 不产生任何多余流式事件（1/1 PASS）；
     - `planStreamsAsText` 判定测试：验证 codex 正式返回 false。
   - 运行全量 `npx vitest run`：全仓 352 个测试套件、2929 项用例全量通过（0 失败）。
3. **真实 CLI 探针实测（`probes/_codex-plan-collab.cjs`）**：
   - 挂载本机真实安装的 `@openai/codex` 0.152.1 引擎；
   - 验证 turn/start 成功接纳 `collaborationMode: { mode: "plan", ... }`；
   - 规划类回合成功观测到 `item/started(plan)` → `item/plan/delta` → `item/completed(plan)` 完整生命周期，正文前缀说明与 Plan 块严格分流；
   - **普通长文本诊断提问未吐出任何 plan item**，验证启发式彻底消除后的真伪分流效果。
4. **编译构建验证**：
   - 运行 `npm run build`，electron-vite 主进程与渲染层打包构建全流程通过。

---

> [← 返回总览](../index.md)
