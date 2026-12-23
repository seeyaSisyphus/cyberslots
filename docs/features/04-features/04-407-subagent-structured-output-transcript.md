# 4.407 子代理结构化终稿（structured_output）与 DSH 任务书转录补齐（契约 870）

> 关联契约：[`docs/agents/session.md`](../../agents/session.md) 870（子代理结构化终稿与工具入参保留及兜底门禁）、854（工具入参持久化与终态合并保留同源原则）；[`docs/agents/engine.md`](../../agents/engine.md) 150（子代理转录共享管线）、189（`taskPrompt` 捕获与流首气泡保真）、225（数据层零截断）；[`docs/agents/ui.md`](../../agents/ui.md) 305（三线同轴 0 起排）、343（大窗生命周期）、670 / 746（转录固定标准折叠档）。相关模块：[04-218 子代理执行过程转录与放大](04-218-subagent-execution-process-transcript-and-zoom.md)、[04-242 任务书捕获与 StreamPane 对齐](04-242-subagent-task-prompt-capture-and-stream-pane-parity.md)、[04-291 DSH 子代理任务卡](04-291-dsh-subagent-task-cards.md)；代码提交 `c6ba1864`；周变更 [2026-W52](../changelog/2026-W52.md)。

## 1. 背景与判据

用户在 Windows 桌面版（CyberSlots 1.3.1，DSH 0.3.0-rc.4）从 workflow 聚合卡成员行点开「查看过程」大窗，子代理已 `Done`，窗口里只有顶部一句开场白与一行 `Worked for …`，既看不到派发任务书，也看不到最终审阅结论。经该电脑子会话落盘日志核查，数据并未丢失，而是三处呈现/归因缺口叠加：

1. **DSH 子会话任务书归因漏形态**：子会话首条 `user/message` 的 `source` 为 `{ kind: 'agent-message', form: 'relay', senderSessionId: <parentSessionId> }`。`src/main/engine/dsh/dshTranscript.ts` 原先只放行 `sourceKind` 缺省或 `'user'`，把 `agent-message` 直接过滤，导致 `buildDshTranscript` 不返回 `taskPrompt`。普通 DSH `TaskCard` 尚可从父流 `tool/call` 的 `prompt` 入参捕获任务书，workflow 成员没有独立 task 卡，唯一来源就是转录快照，于是大窗顶部气泡整体缺失。仓库实录快照 `test/snapshots/dsh/subagent/wire.jsonl`（0.3.0-rc.4）与归档 `_archive/dsh/0.2.2-rc.1/subagent/wire.jsonl` 的子会话首条派发消息均为 `source.kind === 'agent-message'`。
2. **schema 模式终稿走 `structured_output` 工具而非收尾正文**：workflow 脚本给 `agent(prompt, { schema })` 传了结构化 schema 时，DSH 要求子代理只以 `structured_output` 工具提交结果（提示词明确普通正文不算结果）。实测 6 个成员子会话多数只有 1–2 条短开场正文（如「我先读取需要的上下文与 patch 文件。」），最终 `verdict` / `summary` / `findings` 等全在最后一次成功的 `structured_output` 调用入参 JSON 里。转录链路有两个问题叠加：
   - `buildTranscriptMessages` 未回结果前把 `e.input` 暂存到 `content.text`，`tool_result` 到达后 `mergeToolContent` 用结果文本（`"Structured output recorded."`）覆盖 `content.text`，且 `TranscriptMessage.content` 没有独立 `input` 字段，入参 JSON 在工具行展开区也被盖掉；
   - workflow / swarm 成员在 `ExecTranscriptModalHost` 中 `summary` 恒为 `undefined`、`showSummary` 恒为 `false`，底部「结果」段（`SubagentSection` / `SubagentResultSummary`）从不渲染；终态 `closed=true` 又把 `tool_call` 全部折进默认收起的 `Worked for`，于是大窗只剩开场句与折叠行、下方空白。
3. **折叠入口可发现性差 + 内核未读折叠上下文**：`stream/WorkedRow.tsx` 收起态 `›` 箭头为 `opacity-0` 仅 hover 显形，看起来像不可点击的普通文字；`TranscriptPane.tsx` 的 `WorkedRow` 与 `TranscriptItem.tsx` 的工具组摘要均写死本地 `useState(false)`，未消费 `useFoldDefaults()`，不满足契约 746「每层 `open = userOpen ?? defaults.x`」的统一写法。

**归类判据**：属**功能设计遗漏 / 功能补齐与跨入口收口**（漏协议 `source.kind` 归因形态、漏 `schema` → `structured_output` 结构化终稿的结果段承载设计、折叠默认值通道接线不全），并含 UI 可发现性收口。用户在对话中明确拍板边界：**不做 2**（不改 `dshWorkflowRun.ts` 把 workflow 脚本总返回值存进聚合卡 `summary`），**3 维持 `Worked for` 默认折叠**（不动契约 746，`SubagentTranscriptBody` 仍固定重置标准档）。

## 2. 关键实现与行为口径

### 2.1 DSH 任务书归因与跨回合波次边界（`dshTranscript.ts` / `dsh.plugin.ts`）

- `buildDshTranscript(events, opts?: { parentSessionId?: string; truncated?: boolean })`（向后兼容无 `opts` 调用）：
  - `sourceKind === 'agent-message'` 时，若传入 `opts.parentSessionId`，必须满足 `evt.senderSessionId === opts.parentSessionId`；非父会话发送者或缺失 `senderSessionId` 一律拒绝，防止把 peer 消息当任务书。未传 `opts` 时保留宽松降级（认 `agent-message`）。
  - `opts.truncated === true`（由 `dsh.plugin.ts` 的 `readHostSubagentTranscript` 传 `snap.hasMore`）时不推断 `taskPrompt`：快照为滑动尾部窗口，头部截断后窗口内首条同父会话消息可能是后续追问/steer，不得冒充初始派发任务书（契约 189）。
  - 未截断时首条合法非空消息作 `taskPrompt` 且不产条目；仍严格排除 `goal` / `plugin` / `agent-instructions` / `runtime-context` / `skill-catalog` / `time-context` / `subagent-settled` 等归因。
  - **跨回合续跑切波**：新增 `sawTurnEnd` 跟踪 `turnEnd` 事件；只在已见 `turnEnd` 后到达的后续合法用户消息产出 `kind: 'user'` 条目（随后复位 `sawTurnEnd`），回合内 steer 不拆回合。这样 `buildTranscriptMessages` 能按契约 150 切 `turnId` 并封闭上一波 `turn_end`，`extractStructuredOutputResult` 也能在 `kind: 'user'` 边界停住，避免第 2 波把第 1 波的旧 `structured_output` 当成本波结论。
- 插件侧 `readHostSubagentTranscript` 以 `buildDshTranscript(snap.events, { parentSessionId: parentEngineId, truncated: snap.hasMore })` 调用；`tooLarge` 提示与尾部 `DSH_TRANSCRIPT_TAIL_ENTRIES` 裁剪逻辑保持不变。

### 2.2 工具入参保留与 `ToolLine` 入参/结果双区展示

- `src/shared/subagentTranscript.ts`：`TranscriptMessage.content` 增加可选 `input?: string`；内部 `mergeToolContent` 增加第 5 参 `input?: string`：
  - `nextInput = input !== undefined ? input : prevContent?.input`；调用点统一传 `e.input?.trim() ? e.input : undefined`，因此重复 `tool_call` 或 `tool_result` 携带空串/纯空白 `input` 时不会擦除开卡时的 `input`。
  - `tool_result` 配对回填时 `content.text` 照常更新为结果输出，`content.input` 独立保留开卡入参；孤儿 `tool_result` 自带非空 `input` 时也予以保留（`keepTextBox=false` 的早退判据同步纳入 `nextInput === undefined`）。
- `src/renderer/src/components/stream/leaves/ToolLine.tsx`（主对话与转录共用桌面叶子）：
  - `hasToolInputPreview(raw)` 轻量判断非空且非空对象（`/^\{\s*\}$/` 同时屏蔽 `{}` 与 `{ }`），`expandable` 改用它，不再为算一个布尔值在折叠态同步 `JSON.parse` / `JSON.stringify`。
  - `textIsInputEcho`：`rawInput && rawText && rawText.trim() === rawInput.trim()` 时认定 `content.text` 只是未回结果前的入参回填，`detail` 置 `undefined` —— 既不重复渲染两遍，也避免把入参 JSON 误喂给 `agentMessageDetail` 解析成「结果明细」。
  - `inputPreview` 用 `everOpened` + `useMemo` 只在**首次展开后**懒计算并缓存：折叠态零解析开销，点击收起后的 `Collapsible` 离场过渡期间 `<pre>` 仍保留在 DOM 中，不产生高度跳变；回结果且结果文本不同于入参时，展开区依次渲染入参 `<pre>` 与结果 `<pre>`。

### 2.3 `structured_output` 结果段唯一真源与 `allowStructuredOutputFallback` 门禁

- `src/shared/subagentTranscript.ts` 新增两个纯函数导出（双端唯一真源，R2 纯净、零平台依赖）：
  - `extractStructuredOutputResult(entries)`：先 `entries.some(...)` 做 `hasCandidate` 快速短路（无候选时零 `buildTranscriptMessages` 开销），再倒序扫描 `buildTranscriptMessages(entries, { closed: false })`：
    - 遇 `m.kind === 'user'` **立即 `break`** —— 只搜当前（最后）波次；
    - 只认工具名 trim + 小写后字面等于 `structured_output`（`toolName` 优先，`toolName` 缺省回退 `text`；不做子串或 MCP 前缀模糊匹配），且 `m.status === 'completed'`（跳过 schema 校验失败的 `failed`、未完成 `in_progress` / `canceled` 草稿），`content.input` trim 非空；从后往前取**最后一次成功**调用的入参。
    - `formatStructuredOutputMarkdown`：`JSON.parse` 成功则 `JSON.stringify(parsed, null, 2)` 并标 `json` info，非 JSON 保留 trim 后原文且无语言标；反引号围栏用 `for (const m of body.matchAll(/`+/g))` **迭代**求 `maxTicks`（初值 2，围栏恒 `maxTicks + 1` ≥ 3 且严格长于体内任一反引号串），严禁 `Math.max(2, ...spread)` 展开传参导致超大文本栈溢出，全文输出零截断（契约 225）。
  - `resolveSubagentResultSummary(summary, entries)`：`summary?.trim()` 非空时原样返回显式 `summary`（空白串视为缺失才回落），否则回落 `extractStructuredOutputResult(entries)`。返回正文继续交给既有 `shouldRenderSubagentResult` 判重（与任务书同文、`receipt` 回执冗余、`isSummaryRedundantByTranscript` 正文已覆盖均照旧抑制）—— 因此「已有正文结论且无 `structured_output`」不多出结果段，「显式 `summary` 存在」恒优先于 JSON 兜底。
- 承载层 `allowStructuredOutputFallback` 防双份与防穿透（本轮多路审核 P1 收口）：
  - 桌面 `SubagentTranscript`（卡内内嵌）与移动端 `SubagentTranscriptBody` / `SubagentTranscript`（内嵌）**默认 `false`**：因为 `TaskCard.tsx` 与 `TurnParts.tsx` 在 `<SubagentTranscript>` 兄弟位置已渲染自己的结果摘要段，内嵌默认 `true` 会在「显式非冗余 `summary` + 成功 `structured_output`」卡上连出两段「结果」。内嵌组件自身 `useMemo` 也在 early return 之前调用。
  - 桌面 `SubagentTranscriptModal` 与移动 `SubagentTranscriptSheet`（大窗 / 大抽屉）**默认 `true`**（移动 `SubagentTranscriptSheet` 以 `props.allowStructuredOutputFallback ?? true` 显式传给 `SubagentTranscriptBody`）。两处桌面 `SubagentTranscript` / `SubagentTranscriptModal` 的 `effectiveSummary` 均用 `useMemo` 缓存且位于 early return 之前。
  - `ExecTranscriptModalHost.tsx`：`task` 分支计算 `allowStructuredOutputFallback: !deferredWaiting && !awaitingPrimary && !effectiveSummary?.trim()` —— 显式 `summary` 即使因与正文重复/同任务书/回执规则被抑制（传给 Modal 的 `summary` 因此变成 `undefined`），也**不会穿透**补出旧的 `structured_output`；`deferredWaiting` / `awaitingPrimary` 等待期同样不绕过门禁提前亮结果。legacy 批量成员选择器与 loading 占位视图传 `false`；`workflow` 与 `swarm` 分支传 `true`（`dataFor` 未回时 `entries` 为空数组，天然无兜底内容）。

### 2.4 `WorkedRow` 箭头常显与转录 `useFoldDefaults` 接线（契约 746 默认值不变）

- `src/renderer/src/components/stream/WorkedRow.tsx`：收起态 `ChevronRight` 由 `opacity-0 transition group-hover:opacity-100` 改为常显浅色 `text-ink-faint/60 transition group-hover:text-ink-soft`（展开态 `ChevronDown` 不变），`<button>` 补 `type="button"` 与 `aria-expanded={open}`。该组件被主对话 `MessageList.WorkedFor` 与子代理 `TranscriptPane` 共用，主对话 `Worked for` 行收起态箭头同步常显（DOM 中原本就有该图标，几何与契约 305 左缘 0 起排不变）。其他折叠行（`ActivityGroupSummary` 等）本轮未扩面，仍保持 hover 显箭头。
- `src/renderer/src/components/stream/TranscriptPane.tsx` 与 `TranscriptItem.tsx`：`WorkedRow` 读 `useFoldDefaults().workedOpen`、组摘要读 `useFoldDefaults().toolSummaryOpen`，均改为 `const [userOpen, setUserOpen] = useState<boolean | null>(null); const open = userOpen ?? defaults.x;`（符合契约 746「默认值 + 用户覆盖」统一形态，顶层无条件 Hook）。
- 策略不变：`SubagentTranscriptBody` 仍显式包裹 `<StreamFoldContext.Provider value={STANDARD_FOLD_DEFAULTS_DESKTOP}>`，契约 670 / 746 锁死的「卡内 / 大窗 / 手机抽屉固定标准档、不跟随主对话详细过程档、`Worked for` 默认折叠」完全未动。

## 3. 影响面、端差与已知边界

- **共享链路（跨引擎）**：`mergeToolContent` 保留 `content.input`、`extractStructuredOutputResult` / `resolveSubagentResultSummary`、`allowStructuredOutputFallback` 门禁、`ToolLine` 入参展示与 `WorkedRow` 箭头常显均位于共享/双端转录链路，对 Claude / Codex / OMP / OpenCode / Kimi / DSH / Antigravity 的子代理转录同构生效（Pi 不支持子代理，不涉及）。
- **DSH 专属部分**：`agent-message` 任务书认领、`parentSessionId` / `hasMore` 守卫与 `sawTurnEnd` 波次边界只作用于 `src/main/engine/dsh/dshTranscript.ts`，其他引擎适配器不走此函数。
- **未改动项（按用户拍板与并发纪律）**：
  - 未改 `src/main/engine/dsh/dshWorkflowRun.ts`（「2 不要」：聚合卡不存 workflow 脚本总返回值）。
  - 未改契约 746 / `STANDARD_FOLD_DEFAULTS_DESKTOP` 注入（`Worked for` 与工具组摘要在子代理转录里默认仍折叠）。
  - 移动端 `toRemote` 暂未把 `content.input` 透传到 `RemoteMessage` 供移动工具行渲染（修改需碰 `src/shared/remote.ts`，执行期间该文件有并发会话未提交改动，按契约 359 不触碰）。因此**移动端工具行展开暂只显示结果文本**，但**移动端大抽屉底部「结果」段直接读取 `entries` 计算，已双端同构展示 `structured_output` JSON**。
  - 主进程不单独持久化每个 workflow 成员的 `structured` 结果（DSH `tool-workflow/agent-end` 只带 `outcome`），成员结论来自按需 `sessionWorkflowTranscript` 读子会话快照里的成功 `structured_output` 入参。

## 4. 关键文件与回归锚点

- 生产代码（10 个文件）：
  - `src/main/engine/dsh/dshTranscript.ts`、`src/main/engine/plugins/dsh.plugin.ts`
  - `src/shared/subagentTranscript.ts`
  - `src/renderer/src/components/SubagentTranscript.tsx`、`src/renderer/src/components/ExecTranscriptModalHost.tsx`
  - `src/renderer/src/components/stream/WorkedRow.tsx`、`src/renderer/src/components/stream/TranscriptPane.tsx`、`src/renderer/src/components/stream/TranscriptItem.tsx`
  - `src/renderer/src/components/stream/leaves/ToolLine.tsx`
  - `mobile/src/components/SubagentTranscript.tsx`
- 测试文件（9 个文件，其中 `ToolLine.test.tsx` 为本轮新建）：
  - `src/shared/subagentTranscript.test.ts`：`tool_result` 覆盖 `text` 后保留 `input`、空/空白 `input` 不擦除、多条成功取最后一次（能红正序退化）、跳过失败与空白入参继续前找、`kind: 'user'` 跨波次截断、缺 `toolName` 与非 JSON 原文回落、围栏加长后 JSON 无损还原、1.5 万个反引号片段不栈溢出、空白 `summary` 回落与结果段判重。
  - `src/main/engine/dsh/dshTranscript.test.ts`：`agent-message` 认领、`parentSessionId` 过滤 peer 与缺 `senderSessionId`、未传 `opts` 降级、`truncated: true` 不冒充 `taskPrompt`、先到 `user` 不被覆盖与空正文跳过、`time-context` 排除、跨 `turnEnd` 续跑产 `kind: 'user'` 并经 `extractStructuredOutputResult` 跨模块验证不串旧波次。
  - `src/main/engine/SessionManager.workflowTranscript.test.ts`：`hasMore=true` 时 `tooLarge: true` 且 `taskPrompt` 为 `undefined`；插件链路 `parentSessionId` 透传拦截 peer `agent-message`。
  - `src/renderer/src/components/stream/leaves/ToolLine.test.tsx`（新建 6 例）：同文入参回显只出 1 个 `<pre>`、回结果出 2 个 `<pre>`、`{}` / `{ }` 无展开入口、非 JSON 同文去重、折叠态无 `<pre>` 且收起过渡期 `<pre>` 保留（DOM 断言，不用全局 `JSON.parse` spy）、`SendMessage` 入参不误经 `agentMessageDetail`。
  - `src/renderer/src/components/SubagentTranscript.editCard.test.tsx`：大窗不展开 `Worked for` 即在底部结果段看到成功 `structured_output`（失败草稿不上屏）；展开 `Worked for` → 工具组 → `structured_output` 行，严格限定在该行容器内断言 2 个 `<pre>`（入参 JSON + `Structured output recorded.`）；内嵌默认不回落与显式 `summary` 优先。
  - `src/renderer/src/components/WorkflowCard.execModal.test.tsx`：经完整 `MessageList` + `ExecTranscriptModalHost` 验证「显式 `summary` 被正文去重抑制时大窗不穿透 `structured_output`；无 `summary` 时正常兜底」。
  - `src/renderer/src/components/SubagentTranscript.workedRow.test.tsx`：verbose Provider 下 `TranscriptPane` / `TranscriptItem` 按 `workedOpen` / `toolSummaryOpen` 展开且用户点击可覆盖（限定组自身 `Collapsible` 的 `gridTemplateRows`，防外层 `WorkedRow` 假绿）；`SubagentTranscriptBody` 在外层 verbose Provider 下仍保持标准档折叠（契约 670/746）。
  - `src/renderer/src/components/stream/WorkedRow.test.tsx`：静态标记断言 `type="button"`、`aria-expanded` 双态、`lucide-chevron-right` 存在且带 `text-ink-faint/60`、不含 `opacity-0`。
  - `mobile/src/components/SubagentTranscript.test.tsx`：内嵌 `SubagentTranscript` 默认不回落；`SubagentTranscriptSheet` 底部 `<pre>` 代码块含成功 `structured_output` 且不含失败入参，显式 `summary` 优先。

## 5. 验证记录（契约 417 未跑全量）

- **定向 Vitest（实跑）**：波次边界与 `'completed'` 字面量修正前一轮 15 文件 **269/269** 通过；加入 DSH `turnEnd` 波次边界与 `everOpened` 等终态改动后实跑 10 个核心测试文件（`dshTranscript.test.ts` / `SessionManager.workflowTranscript.test.ts` / `subagentTranscript.test.ts` / `ToolLine.test.tsx` / `SubagentTranscript.editCard.test.tsx` / `SubagentTranscript.workedRow.test.tsx` / `WorkflowCard.execModal.test.tsx` / 移动 `SubagentTranscript.test.tsx` / `streamKernel.imports.test.ts` / `transcriptCrossEnd.parity.test.tsx`）**195/195 通过**；随后仅将 `dshTranscript.test.ts` 两处 `turnEnd.reason` 测试字面量由 `'stop'` 改为合法枚举 `'completed'`，单跑该文件 **27/27 通过**。全程按契约 417 **未跑全量**。
- **类型检查与静态守卫（代码阶段实跑）**：`tsconfig.web.json`（`NODE_OPTIONS=--max-old-space-size=4096`，规避默认 2GB 堆 OOM）exit 0；`typecheck:mobile`、`typecheck:tests` exit 0；`typecheck:node` 本任务文件 0 错误（报错仅在并发/基线测试文件 `codexProviders.test.ts`、`modelContextWindow.test.ts` 等，未触碰）。`hooks-guard`（1742 文件）、`check-reuse`（4150 文件）、`ui-guard`（U1–U13'）均 exit 0。
- **提交门禁（`c6ba1864`）**：精确暂存本对话 19 个代码/测试文件（0 个 `docs/**`、0 个他人文件），pre-commit `repo-pii`（19/19 扫描 0 敏感信息）、`lint`（0 新增违规）、`commit-msg`（含 `Defect-Class: wire-shape` 与 `Found-By: user` trailers）全部通过。未 push、未 amend。
- **审核**：代码阶段经 3 路只读子代理审核 + Kimi（`k3.1-pro`）/ Codex 跨引擎只读审核，P1（双「结果」段、穿透/等待门禁绕过、`Math.max` 栈溢出、测试假绿）与可落地 P2/P3 均已修复并补测试；`remote.ts` 相关移动端工具行入参透传因并发占用留作明确边界。
- **文档门禁与契约绑定（落盘后实跑）**：`node scripts/doc-budget-guard.mjs` 通过（exit 0）；`node scripts/agents-md.mjs sync && node scripts/agents-md.mjs check` 通过（823 条契约，根 `AGENTS.md` 字节未变）；契约 870 在 `scripts/contract-verify.json` 登记强绑定（8 个 `verify` 测试文件 + 9 个 `owner` 源码文件），经 `analyze` 校验属于 `strongSet` 且 `manifestErrs` / 重复 JSON 键均为 0。`node scripts/contract-verify.mjs` 整链 exit 1 仅因并发会话在 `docs/agents/browser-computer.md` 新增但未登记强绑定的契约 197（进入 `newWeakOnly: [197]`），按范围红线未改动他人条目；`doc-budget-baseline.json` 与 `agents-md-doc-budget.json` 均未修改。
- **实测状态：待用户实测**（本开发机无 Windows DSH 0.3.0-rc.4 运行态）。最小验收步骤：
  1. 在带 `schema` 的已完成 DSH workflow 成员行点「查看过程」：顶部应出现完整派发任务书气泡（快照未截断时）；`Worked for …` 默认仍收起，文案后的 `›` 箭头不 hover 也可见。
  2. 不展开 `Worked for`，底部「结果」段应直接展示当前波次最后一次成功的 `structured_output` 格式化 JSON（schema 校验失败那次不应出现）。
  3. 展开 `Worked for` → 工具组 → `structured_output` 行：桌面应同时看到入参 JSON 与 `Structured output recorded.` 两个块，收起时高度平滑无跳变。
  4. 移动端打开同一子代理抽屉：底部「结果」段同样展示该 JSON（工具行展开暂不含入参为已知边界）；若子代理后续有正文结论且无 `structured_output`，不应多出重复结果段。
