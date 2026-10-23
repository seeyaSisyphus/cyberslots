# CyberSlots 架构重构方案（定稿）

> 本文件由五路架构审计 + 实施回填生成，替代早期提案。基线：main @ 9c5a3ed1。
> 实施分支：refactor/stream-kernel（隔离 worktree: ../cyberslots-refactor）。
>
> **文档性质**：可执行设计定稿，本文件是唯一执行依据。
> **范围**：主对话子代理卡 / 赛马执行过程 / workflow 成员过程 / 子代理大窗，桌面 + 移动双端。
> **不在范围**：数据层（`src/main/engine/subagentStream.ts`、`@shared/subagentTranscript` 的转录构建、环形窗口、尾沿节流）、`ExecTranscriptModalHost` 宿主位置、`useStickToBottom` 算法、移动端 `StreamPane` 算法。

---

## 0. 结论摘要

### 0.1 一句话结论

原方案「新建桌面私有 `core/message` 并复制原子组件」的方向**不能开工**：它同时违反契约 455（跨端纯表现件必须下沉 `src/shared-ui` 并登记）、契约 202（禁止半迁移）、契约 277（markdown 唯一壳）、契约 221（贴底唯一实现），且其事实基础（Phase 1 已完成、ThinkingBlock 三处重复、`WorkflowCard.tsx` 存在）经复核**全部不成立**。

本定稿把目标改为三条可落地的主线：

| 主线 | 内容 | 解决什么 |
|---|---|---|
| **A · 共享叶子** | 双端逐字同构的纯表现件下沉 `src/shared-ui/components/` + 登记 registry | 星轨/思考视窗/行图标槽/用量行等「改一处、两端生效」 |
| **B · 桌面流内核** | 桌面专属流渲染件抽到 `src/renderer/src/components/stream/`（无 store、无宿主、插槽化） | 主对话与子代理转录共用 `ToolRow`/`WorkedRow`/`ActivityGroupSummary`/`TailWindowed`，`MessageItem` 体量回落到契约 452 预算内 |
| **C · 共享纯逻辑** | 窗口起点算法、结果段谓词、状态映射、渲染项构建下沉 `src/shared/` | 消除「同值第二份实现」与双端口径分叉 |

### 0.2 与用户问题的对应

| 用户提出的问题 | 本设计的解法 |
|---|---|
| 主对话子代理卡 | `MessageItem.TaskCard` 只保留卡壳与数据准备；过程流走 `stream/TranscriptPane`，与主对话共用 `stream/ToolRow` 等 |
| 赛马执行过程 | 桌面 `RaceLane` **继续复用 `MessageList`**（已是事实，不新增抽象）；移动 `RaceLaneSheet` 继续复用 `StreamItems`/`StreamPane`。共享的是叶子与判据，不是壳 |
| workflow 子代理卡 | `WorkflowCard` 的过程流入口是 `openExecTranscript` → `ExecTranscriptModalHost` → `SubagentTranscriptModal`（**没有**独立转录实现）；本次只做「卡壳搬出 + 叶子共享」，不动宿主 |
| 桌面 + 手机双端 | 共享层三档：`src/shared`（纯逻辑）→ `src/shared-ui`（纯表现）→ 端内壳；端内差异（i18n、滚动、宿主、store）显式保留并登记理由 |
| 共享组件与逻辑 | 见 §3.3 矩阵与 §4 文件级设计 |

### 0.3 明确不做（红线）

1. **不新建 `src/renderer/src/core/`**（目录当前不存在，`ls` 失败；无任何先例）。
2. **不复制 `MdRender` / `Collapsible` / `ThinkingBlock` / `RowIconSlot`**；迁移只能是「搬移 + 旧位置一行 re-export」。
3. **不把移动端 `StreamPane` 移植到桌面**（契约 221：桌面贴底唯一实现是 `useStickToBottom.ts`）。
4. **不新建 `TailWindow` / `StreamPane` / `motionTokens` 第二份**（`src/renderer/src/lib/motionTokens.ts` 已存在且 CSS 为唯一真源）。
5. **不碰数据层**：`seq` 身份、2000 条环形窗口、`createTailCoalescer` 尾沿节流、`tool_execution_update` 增量回填（契约 440/154）。
6. **不改契约 305 行为**（22px）与已提交测试的冲突单列为基线风险（§6 R-01），本次只保证不扩大红名单。
7. **不新建 `scope-guard.json`**（虚构 schema）；只用 `scripts/scope-guard.mjs --init` 生成的 `.dev/scope-session-<id>.json`。

---

## 1. 事实核验（逐条实测，2026-10-23）

### 1.1 原方案的事实错误

| # | 原方案主张 | 实测 | 结论 |
|---|---|---|---|
| F1 | `src/renderer/src/core/message/{ThinkingBlock,Collapsible,RowIconSlot,MdRender,index}.tsx`「✅已完成」（plan:37-52,71-80） | `ls src/renderer/src/core` → 「没有那个文件或目录」 | **虚构**；Phase 1 未开工 |
| F2 | `ThinkingBlock` 分散在 3 处（plan:27-30） | 单实现 `MessageItem.tsx:1489`；`SubagentTranscript.tsx:38`、`MessageList.tsx:26` 是 **import**（消费方） | **前提不成立**；真实问题是体量与双端同构，不是桌面内重复 |
| F3 | `src/renderer/src/components/WorkflowCard.tsx` ~300 行（plan:20,65,340） | 文件不存在；`WorkflowCard` 是 `MessageItem.tsx:2344` 的导出函数 | **虚构**；且它不是转录实现（见 F4） |
| F4 | 工作流有「疑似独立转录实现」（plan:340） | workflow 成员过程经 `openExecTranscript`（`MessageItem.tsx:61`）→ `ExecTranscriptModalHost.tsx` → `SubagentTranscriptModal` | **无独立转录**；只有一条共用 body |
| F5 | `SubagentTranscript.tsx` 772 行（plan:17） | 干净 HEAD `wc -l` = **772**（脏工作树实测 774） | 行号需重核 |
| F6 | 「RaceLane 已复用 MessageList（契约明确声明）」（plan:24） | `race/RaceLane.tsx:20` 确实 `import MessageList`；但**没有任何契约这么写** | 事实成立、依据错误（契约 95 讲的是**移动端** `RaceLaneSheet` 复用 `StreamItems`） |
| F7 | `MdRender` 可搬到 `core/message`（plan:42） | `MdRender.tsx:1-30` 自述「唯一渲染壳」；`check-reuse.mjs` 的 `MD_SHELL_FILES` 是**硬编码路径白名单**（只含 `src/renderer/src/components/MdRender.tsx` 与 `mobile/src/components/MdBody.tsx`） | 搬走即触发 R4 |
| F8 | 移动端 `StreamPane` 可移植桌面（plan:272-308） | `mobile/src/components/StreamPane.tsx:2-4` 依赖 `../pages/messageWindow`、`./BackToBottom`；桌面已有 `useStickToBottom.ts`（508 行；6 个消费组件：ChatView/SideChatPanel/RaceLane/BrowserPanel/ComputerPanel/SubagentTranscript） | 移植 = 第二份贴底实现，违契约 221 |
| F9 | 收益量化表（plan:462-467） | 「ThinkingBlock 3 处」已被证伪；「AI 误改风险 15%→2%」无口径 | 整表删除，改可测指标 |
| F10 | `scope-guard.json` 含 `forbidden_patterns`/`test_coverage`（plan:390-413） | `scope-guard.mjs:97-106` 只认 `.dev/scope-session-<id>.json` 的 `task` + `allowed` | 虚构 schema |
| F11 | 「运行 `npm run scope:check` 记录基线」（plan:477） | 基线由 `--init` 快照；`scope:check` 是**收尾**校验 | 语义反了 |
| F12 | `npm test <filter>` / `npm test -- --changed`（plan:359,371） | 契约 417：默认定向 `npx vitest run <file...>`；全量只在 CI/发布 | 命令违规 |

### 1.2 真实架构现状（本设计的事实底座）

**数据层已经是单一真源**（本次不动）：

| 能力 | 唯一实现 | 双端消费 |
|---|---|---|
| 转录消息构建 | `src/shared/subagentTranscript.ts:578 buildTranscriptMessages` | 桌面 `SubagentTranscript.tsx:378`、移动 `SubagentTranscript.tsx:58` |
| 流分组/回合折叠 | `src/shared/turnFold.ts:157 buildStream`、`:232 foldFinishedTurns` | 桌面 `MessageList.tsx:157`、移动 `StreamItems.tsx:91` |
| 窗口/长文常量 | `subagentTranscript.ts:108 SUBAGENT_TRANSCRIPT_WINDOW`、`:137 SUBAGENT_LONG_BODY_CHARS`、`:143 isLongSubagentBody` | 桌面 `SubagentTranscript.tsx:90/94`、移动 `TailWindow.tsx:28` |
| 结果段去重 | `subagentTranscript.ts:193 isSummaryRedundantByTranscript`、`:268 isReceiptRowRedundant` | 桌面 3 处、移动 2 处 |
| 工具呈现分类 | `src/shared/toolPresentation.ts:94 toolPresentationOf` | 桌面 `MessageList.tsx:457`、移动 `TurnParts.tsx` |

**桌面壳现状**：`MessageList.tsx`（895 行）是「完整会话流壳」（store + 费用 IPC + Working 判据 + 宿主），`SubagentTranscript.tsx`（772 行）是「转录流壳」（closed/prompt/窗口/自滚动），`MessageItem.tsx`（3386 行）是「消息叶子 + 卡片」。三者内部各有一套私有的行映射与折叠行实现（`MessageList.tsx:236-309/431-458/713-770` vs `SubagentTranscript.tsx:231-263/352-370/296-327`）。

**移动壳现状**：`StreamItems.tsx`（211 行）已是可复用管线（`buildRenderItems`/`StreamItemNode`/`RenderItemNode` + 身份 memo），`StreamPane.tsx`（208 行）是阅读区，`TailWindow.tsx`（64 行）是窗口；3 个消费面：`SessionPage`、`RaceLaneSheet`、`SubagentTranscript`。

**契约 305 四方冲突**（实测）：`docs/agents/engine.md:104` 要求 22px；源码 `SubagentTranscript.tsx:198/235` 仍 22px；已提交测试 `SubagentTranscript.layout.test.tsx`（2 条）与 `workedRow.test.tsx`（2 条）要求 0 起排。定向实跑：**4 failed / 3 passed**。`git log` 显示 `c7674c4c`（2026-10-08）**只改了测试、未改源码与 docs**。

### 1.3 当前门禁基线（开工前必须原样留档）

| 项 | 实测结果 | 归属 |
|---|---|---|
| `npx tsc --noEmit -p tsconfig.web.json --composite false` | **通过**（exit 0） | 干净 |
| `npx tsc --noEmit -p tsconfig.node.json` | **红**：`SessionManager.ts:4417` 未闭合模板串（83 条 parseDiagnostics） | **他人在途** |
| `node scripts/arch-budget-guard.mjs` | **红 22 条**（settings/ClaudeAdapter/CodexAdapter/KimiKapAdapter/rpcHandler/MessageItem/SettingsView/types + SessionManager 解析失败） | **他人在途**（MessageItem 当前 687 branches / 736 statements / 180652 bytes，基线 677/720/177785） |
| `node scripts/check-reuse.mjs` | 绿（1790 文件 / R1 103 符号 / R7 5 个在册） | 干净 |
| `node scripts/hooks-guard.mjs` | 绿（893 文件） | 干净 |
| `node scripts/ui-guard.mjs` | 绿 | 干净 |
| `node scripts/airspace-guard.mjs` | 绿 | 干净 |
| `SubagentTranscript.layout + workedRow` | **4 failed / 3 passed** | **仓库既有矛盾**（非本次引入） |
| 其余 8 个相关测试文件 | 185 条全绿 | 干净 |

> **操作含义**：`npm run typecheck` 与 `npm run typecheck:web` 在当前共享脏树上必然红（`typecheck:web` 的 `needs: ['typecheck']` 会在第一步停住）。重构必须在**独立 worktree 从 `9c5a3ed1` 起**，或等并发会话提交后再开工；报告中必须把「他人红」与「本次红」分开记账。

---

## 2. 硬约束映射

| 契约 | 约束点 | 对本设计的约束 |
|---|---|---|
| 150 | 子代理转录复用 `buildStream`/`foldFinishedTurns`，`turnId:0`，终态 `Worked for` | 数据准备不进内核；内核只搬展示 |
| 154 | 转录走 `createTailCoalescer` 尾沿节流、结构事件先 flush | 不碰 `src/main/engine/subagentStream.ts` |
| 189 | `taskPrompt` 作为 `SUBAGENT_PROMPT_ID` 首条 user 气泡、恒定置顶、不参与窗口、`initialPosition:'top'`、桌面 `UserBubble readOnly` | 每个触碰 Body 的步骤都必须断言这 5 条 |
| 202 | 禁止半迁移：同批删除全部旧实现 + 全仓 grep | 每步「搬移 + 旧位置一行 re-export + 删旧定义」 |
| 203 | 测试必须能红；逐出口覆盖 | 每个新共享件带反例自检说明 |
| 204 | 共享测试替身 + parity | 新增纯函数用真实实现，不做 mock |
| 205 | 门禁带 `--selftest`、接进 run-gates、打印覆盖面 | 本次**不新增门禁脚本**；方向守卫用 vitest 用例（见 §3.5） |
| 206 | i18n 新增键四处齐备、占位符双向一致 | 共享件一律 `labels` 注入，不在共享层新增文案键 |
| 221 | 桌面贴底唯一实现 `useStickToBottom.ts`；三道闸 | 内核禁止手写贴底；`resetKey` 取 `entries[0].seq` |
| 225 | 数据层不截断；显示层窗口/长文折叠；常量端内不许写第二遍 | 窗口步长一律 import `SUBAGENT_TRANSCRIPT_WINDOW` |
| 277 | markdown 唯一壳 `MdRender` | 内核与 shared-ui 都不直接 `ReactMarkdown`；共享件只接受 `renderMarkdown` 注入 |
| 305 | 22px 左缘；`Worked for` 通宽分隔线；缩进只挂按钮 | **冻结**：`padStart` 显式参数，不设默认值 |
| 343 | 大窗宿主在折叠之上的消息流层、单槽 store、终态不关窗 | 内核禁止 import `ExecTranscriptModalHost`/`execTranscriptStore`；宿主位置不动 |
| 355 | 终态停表 + 零推进退避 | `ExecTranscriptModalHost` 不动 |
| 363/371 | 回执 ≠ 结果；有任务书时不呈现回执 | 结果段谓词单源化时逐字保留 |
| 417 | 默认只跑定向单测 | 每步命令用 `npx vitest run <file...>`；报告注明「未跑全量」 |
| 440 | 完整历史/实时增量/系统行/前台取消 | 不碰 |
| 452 | 单文件 400 branches / 2000 statements / 200KB；只减不增 | 拆 `MessageItem` 是正当动机；基线更新只许 `lower` |
| 455 | 逐字同构纯表现件 → `src/shared-ui/components` + registry；包装器只 re-export/memo 适配器 | 主线 A |
| 466 | 全部 ⤢ 用 `Maximize2`，禁 `FileSearch` | 搬移时逐字保留 |
| 95 | 移动端赛马抽屉复用 `StreamItems`/`StreamPane` | 移动编排器不动 |
| 359/368 | 并发会话：声明隔离、不得回退他人改动 | 独立 worktree + scope 声明 |

---

## 3. 目标架构

### 3.1 分层与依赖方向

```
┌──────────────────────────────────────────────────────────────────┐
│ 壳层（端内，允许 store / i18n / 宿主 / 滚动 / IPC）                │
│  桌面：MessageList(会话流) ChatView SideChatPanel RaceLane          │
│        MessageItem(TaskCard/WorkflowCard 卡壳) SubagentTranscript   │
│        ExecTranscriptModalHost + execTranscriptStore               │
│  移动：SessionPage RaceLaneSheet StreamPane StreamItems TurnParts   │
└───────────────▲──────────────────────────────▲───────────────────┘
                │                              │
┌───────────────┴──────────────┐  ┌────────────┴───────────────────┐
│ 桌面流内核（端内，无 store）  │  │ 移动流内核（端内，无桌面依赖）  │
│ src/renderer/src/components/ │  │ mobile/src/components/          │
│   stream/                    │  │   StreamItems / StreamPane /    │
│   ToolRow WorkedRow          │  │   TailWindow / TurnParts        │
│   ActivityGroupSummary       │  │                                 │
│   TailWindowed AgentStateBadge│ │                                 │
│   TranscriptItem/TranscriptPane│ │                                │
│   leaves/* WorkflowCard      │  │                                 │
└───────────────▲──────────────┘  └────────────▲───────────────────┘
                │                              │
┌───────────────┴──────────────────────────────┴───────────────────┐
│ 跨端纯表现层  src/shared-ui/components/（+ scripts/shared-ui-     │
│ registry.json；R7-P 纯净性：禁 useT/store/DOM/fixed+inset-0/title=）│
│   RowIconSlot AgentOrbitRing ThinkingRevealWindow                 │
│   SubagentStatsView ThinkingBlockView* SubagentResultSectionView* │
└───────────────▲──────────────────────────────────────────────────┘
                │  只允许 @shared/* 与 react/lucide
┌───────────────┴──────────────────────────────────────────────────┐
│ 纯逻辑层  src/shared/（无 React；只允许相对 import）               │
│   turnFold subagentTranscript toolPresentation ...                │
│   + streamItems（新） + agentState（新） + tailWindowStart（追加）│
└──────────────────────────────────────────────────────────────────┘
                 （* 第三阶段，受风险门控）
```

**依赖方向唯一合法路径**：`renderer/mobile → shared-ui → shared`，以及 `renderer → stream → shared-ui/shared`。反向（`shared`/`main`/`preload` import `@shared-ui`）由 R7-D 拦。

### 3.2 为什么桌面内核放 `src/renderer/src/components/stream/`

| 候选 | 判定 | 理由 |
|---|---|---|
| `src/renderer/src/core/` | ❌ | 目录不存在、无先例；会与 `src/shared`（纯逻辑）和 `src/shared-ui`（纯表现）形成**第三个「可以放实现」的地方**，而 R1/R7/契约 202 的全部判据都建立在「唯一真源」上；原方案的 core 声明本身就是虚构 |
| `src/shared-ui/components/` | ❌ | R7-P 禁 `useT()`、全局 store、DOM 全局、`fixed+inset-0`；这些组件需要 i18n、`MdRender`、`ColumnOverlay`、`useStickToBottom` |
| `src/shared/` | ❌ | R2 禁 React/DOM；`check-reuse` 只允许相对 import |
| `src/renderer/src/components/stream/` | ✅ | 与既有功能目录惯例一致（`layers/`、`race/`、`mission/`、`workspace/`、`cron/`）；语义明确「桌面流渲染」；便于一条依赖守卫把内核钉成无宿主 |

**命名**：组件 PascalCase.tsx；纯模块 camelCase.ts；测试与被测同目录同名（`ToolRow.test.tsx`）。**不叫 `core/`、不叫 `kernel/`**（后者会暗示跨端）。

### 3.3 共享 vs 端内矩阵（必须显式，防止「为了共用而共用」）

| 层 | 共享（唯一真源） | 端内保留（显式分叉） |
|---|---|---|
| 数据构建 | `buildStream` / `foldFinishedTurns` / `buildTranscriptMessages` / `collapseSnapshotRuns` / **`buildRenderItems`（新）** / **`tailWindowStart`（新）** | 桌面 `buildTranscriptItems`（prompt 注入 + `turn_end` 过滤）；移动 `toRemote` 适配 |
| 判据 | `isLongSubagentBody` / `isSummaryRedundantByTranscript` / `isReceiptRowRedundant` / **`shouldRenderSubagentResult`（新）** / `toolPresentationOf` / `summarizeActivity` / `formatActivitySummary` / **`agentStateOfToolStatus`（新）** | — |
| 纯表现（逐字同构） | `RowIconSlot` / `AgentOrbitRing` / `ThinkingRevealWindow` / `SubagentStatsView` / `ThinkingBlockView`* / `SubagentResultSectionView`* | — |
| 流渲染件 | — | 桌面 `stream/*`；移动 `StreamItems`/`StreamPane`/`TailWindow`/`TurnParts` |
| 滚动贴底 | — | 桌面 `useStickToBottom`（唯一）；移动 `StreamPane`（唯一） |
| 生命周期/宿主 | — | `ExecTranscriptModalHost` + `execTranscriptStore`（只在 `MessageList` 渲染） |
| 卡片 | — | `TaskCard`（`MessageItem.tsx:1975`）/ `WorkflowCard`（`:2344`）/ 移动 `TurnParts` 卡片 |
| 文案 | — | 全部走端内 i18n；共享件只收 `labels` |

\* 第三阶段、受风险门控（见 §5 Step 14）。

**场景对照**：

| 场景 | 桌面 | 移动 | 共享部分 |
|---|---|---|---|
| 主对话消息流 | `MessageList` → `stream/*` + `MessageItem` | `SessionPage` → `StreamItems`/`StreamPane` | 数据/判据/叶子 |
| 子代理卡内嵌 | `MessageItem.TaskCard` → `SubagentTranscript` → `stream/TranscriptPane` | `TurnParts.TaskCard` → `SubagentTranscriptBody` | 数据/判据/叶子 |
| 子代理大窗 | `ExecTranscriptModalHost` → `SubagentTranscriptModal` | `Sheet` + `SubagentTranscriptBody` | 数据/判据/叶子/`AgentStateBadge` |
| 赛马执行过程 | `RaceLane` → `MessageList`（复用整条渲染） | `RaceLaneSheet` → `StreamPane`+`StreamItems` | 数据/判据/叶子 |
| workflow 成员过程 | `WorkflowCard` ⤢ → `openExecTranscript` → `ExecTranscriptModalHost`（`kind:'workflow'`） | `WorkflowCard` ⤢ → Sheet | 同上 |

### 3.4 目录与文件命名

```
src/shared/
  streamItems.ts            新（纯逻辑）
  agentState.ts             新（纯逻辑）
  subagentTranscript.ts     追加 tailWindowStart / shouldRenderSubagentResult
src/shared-ui/components/
  RowIconSlot.tsx + .test.tsx
  AgentOrbitRing.tsx + .test.tsx
  ThinkingRevealWindow.tsx + .test.tsx
  SubagentStatsView.tsx + .test.tsx
  ThinkingBlockView.tsx + .test.tsx            （第三阶段）
  SubagentResultSectionView.tsx + .test.tsx    （第三阶段）
src/renderer/src/components/
  RowIconSlot.tsx  AgentOrbitRing.tsx  ThinkingRevealWindow.tsx  SubagentStatsView.tsx
                            ← 薄包装器（纯 re-export 或 memo 适配器）
  stream/
    TailWindowed.tsx
    ToolRow.tsx
    WorkedRow.tsx
    ActivityGroupSummary.tsx
    AgentStateBadge.tsx
    TranscriptItem.tsx
    TranscriptPane.tsx
    TranscriptModalFrame.tsx        （可选）
    WorkflowCard.tsx                （第三阶段）
    leaves/ThinkingBlock.tsx ToolLine.tsx ShellCard.tsx SnapshotRun.tsx UserBubble.tsx （第三阶段）
mobile/src/components/
  RowIconSlot.tsx  AgentOrbitRing.tsx  ThinkingRevealWindow.tsx  SubagentStatsView.tsx
                            ← 薄包装器
```

### 3.5 依赖方向守卫（不新增门禁脚本）

契约 205 要求新门禁带 `--selftest` 并接进 `run-gates`，成本高；而 `check-reuse.mjs` 已 6807 行、注释明写「再加一类判据应拆 `scripts/shared-ui-guard.mjs`」。因此本设计用**一条 vitest 用例**守内核边界：

`test/streamKernel.imports.test.ts`：

- 扫描 `src/renderer/src/components/stream/**/*.{ts,tsx}` 的 import；
- 禁止出现：`./MessageItem`、`../MessageItem`、`./MessageList`、`./SubagentTranscript`、`./ExecTranscriptModalHost`、`../store/execTranscriptStore`、`../store/chatStore`、`react-router` 等；
- 允许：`react`、`lucide-react`、`@shared/*`、`@shared-ui/*`、`../Tip`、`../RowIconSlot`、`../MdRender`、`../brand`、`../i18n`、`../hooks/useStickToBottom`、`./*`；
- 断言方式：读取目录并正则；**能红**：把 `import { openExecTranscript } from '../store/execTranscriptStore'` 加进任一内核文件 → 用例必须红（在提交说明里记录这次自检）。

> 若后续要升级为硬门禁（`typecheck:web` 阶段阻断），必须按契约 205 交付：独立 `scripts/stream-guard.mjs` + `--selftest` 反例 + `run-gates.mjs` 声明 + 覆盖面打印。**本设计不默认走这条**。

---

## 4. 文件级设计

### 4.1 `src/shared` 新增/修改（纯逻辑）

#### 4.1.1 `src/shared/streamItems.ts`（新）

来源：`mobile/src/components/StreamItems.tsx:75-192`（`buildRenderItems` / `streamItemKey` / `streamItemEqual` / `renderItemEqual`），逐字搬移 + 泛型化。

```ts
export function buildRenderItems<T extends StreamMsg>(
  messages: T[],
  opts?: { hideTurnStats?: boolean; taskRunSettled?: boolean; goalActive?: boolean; retryPending?: boolean; allowTaskRunFold?: boolean },
): Array<RenderItemOf<T>>;
export function streamItemKey<T extends StreamMsg>(it: StreamItemOf<T>): string;
export function streamItemEqual<T extends StreamMsg>(a: StreamItemOf<T>, b: StreamItemOf<T>): boolean;
export function renderItemEqual<T extends StreamMsg>(a: RenderItemOf<T>, b: RenderItemOf<T>): boolean;
```

- `hideTurnStats` 的递归剥离（含 `worked.items`）保持逐字一致。
- 比较器保持「按身份、不按内容」「有疑判不等」；**不改** memo 语义（契约 315）。
- `renderItemKey` **不下沉**：桌面前缀 `w-`、移动 `worked:`/`worked-` 两处不同，且改前缀会动 React key。保持端内，并在注释里写明「前缀差异是刻意的，不是漏迁移」。

#### 4.1.2 `src/shared/subagentTranscript.ts` 追加

```ts
/** 尾部窗口起点：anchor=null → total-step；否则 min(anchor, total-step)，且不为负。 */
export function tailWindowStart(total: number, anchor: number | null, step?: number): number;

/** 结果摘要段是否渲染（卡内 / 大窗 / 宿主三处同源）。 */
export function shouldRenderSubagentResult(input: {
  summary: string | undefined;
  taskPrompt: string | undefined;
  entries: readonly TranscriptEntryLike[];
  receipt: boolean | undefined;
}): boolean;
```

`shouldRenderSubagentResult` 的判据顺序（逐字对应 `SubagentTranscript.tsx:762-763`）：

1. `summary?.trim()` 为空 → `false`
2. `summary === taskPrompt` → `false`
3. `isReceiptRowRedundant(receipt, taskPrompt)` → `false`
4. `receipt !== true && isSummaryRedundantByTranscript(summary, entries)` → `false`
5. 否则 `true`

> **行为保持**：卡内调用点（`SubagentTranscript.tsx:618`）当前**没有** 3/4 两步（回执判断在 `TaskCard` 外层）。统一后必须逐条跑 `MessageItem.taskSummary` 全组用例确认无可见变化；若出现差异，**以现状为准**给谓词加显式参数（如 `receiptGate: boolean`），不得改卡面行为。

#### 4.1.3 `src/shared/agentState.ts`（新）

来源：`ExecTranscriptModalHost.tsx:42-58` 的 `cardState`。

```ts
export function agentStateOfToolStatus(status: ToolCallStatus | undefined): WorkflowAgentState | undefined;
// in_progress→running; pending|proposed→queued; completed→done; failed→failed; canceled→cancelled; 其余→undefined
```

删除 `ExecTranscriptModalHost.tsx` 本地 `cardState`，改 import。契约 343 明文要求「卡级 `ToolCallStatus` 必须经显式映射归一」，本函数即该映射的唯一实现。

### 4.2 `src/shared-ui` 新增（主线 A）

> 全部要求：只用 `react` / `lucide-react` / `@shared/*`；禁 `useT`、禁 DOM 全局、禁原生 `title=`、禁 `fixed+inset-0`；colocated 测试覆盖每个分支（`src/shared-ui` 覆盖率基线 **100%（40/40）**，新增语句未被覆盖即红）。

| # | 文件 | 来源 | props（差异参数化） | 包装器 | registry 关键字段 |
|---|---|---|---|---|---|
| A1 | `AgentOrbitRing.tsx` | 桌面 `MessageItem.tsx:2067-2106`、`:2524-2563`；移动 `TurnParts.tsx:860-909`、`:1975-2014`、`WorkflowRailPill.tsx:296-335` | `{ size=32, radius=14, starSizes=[2.6,2,1.6], strokeWidth=0.75, dashArray='1.5 2.5', className, children }`（`children` = 中心图标） | 纯 re-export（两端） | `wrapperBudget {4,1,30}`、`copyRunTokens 40` |
| A2 | `ThinkingRevealWindow.tsx` | 桌面 `MessageItem.tsx:1571-1583`、`MessageList.tsx:690-706`；移动 `TurnParts.tsx:433-447`、`:3008-3025` | `{ text, streaming, tone='ink-soft', className, textClassName }`；内部保留 `BODY_TOP_FADE_MASK`（来自 `@shared/fadeMasks`）、`scrollTop>2` 才挂遮罩、streaming `max-h-[120px]` / 终态 `max-h-72`、`text.trimEnd()` | 纯 re-export | `{4,1,30}` |
| A3 | `RowIconSlot.tsx` | 桌面 `MessageItem.tsx:1470-1484`；移动 `TurnParts.tsx:244-258` | `{ children, className, style }` | 纯 re-export；**并在 MessageItem/TurnParts 保留 `export { RowIconSlot } from './RowIconSlot'`**（60 处调用零 churn） | `{4,1,30}` |
| A4 | `SubagentStatsView.tsx` | 桌面 `SubagentTranscript.tsx:549-565`；移动 `TurnParts.tsx:1687-1703` | `{ stats, labels{usage}, showIcons?, labelClassName?, rowClassName? }` | memo 适配器（`useT` 注入 labels + 图标开关） | `publicExports {"SubagentStats":"SubagentStatsView"}`、`{16,3,120}` |
| A5* | `ThinkingBlockView.tsx` | 桌面 `MessageItem.tsx:1489-1588`；移动 `TurnParts.tsx:360-452` | `{ text, streaming, durationMs?, open, onToggle, labels{thinking, thoughtFor(ms)}, icon?, affordance:'hover'\|'always', openWhileStreaming?, collapsible, haptics? }` | memo 适配器 | `{34,6,280}` |
| A6* | `SubagentResultSectionView.tsx` | 桌面 `SubagentTranscript.tsx:499-537`；移动 `SubagentTranscript.tsx:93-102` + `TurnParts.tsx:293-350` | `{ label, text, renderMarkdown(text), chromeClassName?, labelClassName?, collapsible, labels{collapse, expand(n)} }`；**共享层绝不渲染 markdown**（R4 只扫两端渲染层，shared-ui 会绕过唯一壳） | memo 适配器 | `publicExports` 需先统一公开名 |

\* A5/A6 属第三阶段，见 §5 Step 14。

**registry 条目模板**（以 A1 为例，字段闭集，未知键即红）：

```json
{
  "name": "AgentOrbitRing",
  "shared": "src/shared-ui/components/AgentOrbitRing.tsx",
  "desktop": "src/renderer/src/components/AgentOrbitRing.tsx",
  "mobile": "mobile/src/components/AgentOrbitRing.tsx",
  "exports": ["AgentOrbitRing"],
  "wrapperBudget": { "lines": 4, "statements": 1, "tokens": 30 },
  "copyRunTokens": 40
}
```

**注意**：`desktop` 与 `mobile` 两个包装器**都必须存在**（当前 5 个在册条目全部两端齐备），即使只有一端消费。

### 4.3 桌面 `stream/`（主线 B）

> 统一约束：无 `useChatStore`、无 `execTranscriptStore`、无 `ExecTranscriptModalHost`、无 `MessageItem`/`MessageList`/`SubagentTranscript` import（见 §3.5）；跨层依赖一律 props/插槽。

| # | 文件 | 来源 | 导出与插槽 | 必须逐字保留的 DOM/行为 |
|---|---|---|---|---|
| B1 | `TailWindowed.tsx` | `SubagentTranscript.tsx:160-190` | `TailWindowed<T>({ items, keyOf, render })`；内部用 `tailWindowStart`（C2） | `data-tx-item`、外层 `contents`、按钮 class、`start>0` 才渲染 |
| B2 | `ToolRow.tsx` | `MessageList.tsx:431-458` + `SubagentTranscript.tsx:352-370` | `ToolRow({ row, renderThinking, renderSnapshot, renderTool })` | 分派顺序 thinking → repeat>1 → tool；`renderThinking` 承载受控/非受控差异 |
| B3 | `WorkedRow.tsx` | `MessageList.tsx:236-309` + `SubagentTranscript.tsx:231-263` | `WorkedRow({ durationMs, open, onOpenChange, padStart?, contentClassName, children })` | `mt-2 border-t border-line` 通宽分隔线；`Worked` 文案；chevron hover 行为；`padStart` **无默认值** |
| B4 | `ActivityGroupSummary.tsx` | `MessageList.tsx:713-770` + `SubagentTranscript.tsx:296-327` | `ActivityGroupSummary({ icon, summary, summaryClassName, failed?, groupSummary?, groupSummaryClassName?, railClassName, windowed?, rows, open, onOpenChange, renderRow })` | `ml-[6px] … border-l-2 … pl-3.5` 导轨；`pl-[22px]` 引擎摘要行；`failed N` 计数；窗口开关 |
| B5 | `AgentStateBadge.tsx` | `SubagentTranscript.tsx:637-659` | `AgentStateBadge({ state })`，内部用 `agentStateOfToolStatus`（C3）+ `BrandSpinner` | 五态词表与 i18n 键；running/queued 胶囊；done/failed/cancelled 三色 |
| B6 | `TranscriptItem.tsx` | `SubagentTranscript.tsx:268-370` | `NoticeLine`、`TranscriptItem`、`RowLine`、`EntryLine`；`EntryLine` 复用 B2 | `data-subagent-notice`；`asToolCall` 保真（本次不改字段集）；`turn_end` 渲染空 |
| B7 | `TranscriptPane.tsx` | `SubagentTranscript.tsx:389-490` | `TranscriptPane({ entries, closed, taskPrompt, taskPromptTruncated, sessionId, notice, before, after, className, style })`；`SubagentTranscriptBody` 变为 re-export 别名 | prompt head 摘出窗口、`initialPosition: taskPrompt?'top':'bottom'`、`resetKey = entries[0].seq`、`data-msg-id={SUBAGENT_PROMPT_ID}`、空态守卫 |
| B8 | `TranscriptModalFrame.tsx`（可选） | `SubagentTranscript.tsx:666-774` header/chrome | `TranscriptModalFrame({ open, title, status, headerActions, onClose, children })` | **必须继续用 `ColumnOverlay`**（不是裸 `fixed inset-0`）；`useLayerTransition`；`lastShown` 离场 |
| B9* | `WorkflowCard.tsx` | `MessageItem.tsx:2344-3002` | 原签名 `({ msg, sessionId })`；依赖 `Tip`/`RowIconSlot`/`AgentOrbitRing`/`BrandSpinner`/`openExecTranscript`/`fmt*` | `data-workflow-*`、`svg.lucide-maximize2`、阶段/成员计数、扫描线 |
| B10* | `leaves/*` | `MessageItem.tsx` 的 `ThinkingBlock/ToolLine/ShellCard/SnapshotRun/UserBubble` | 原签名 | 全部 `data-*`、`aria-*`、memo |

\* 第三阶段/门控步骤。

### 4.4 明确不搬（含理由）

| 项 | 理由 |
|---|---|
| `MdRender.tsx` / `mobile MdBody.tsx` | R4 硬编码路径白名单；契约 277 唯一壳 |
| `Collapsible`（桌面 inline grid / 移动 `.collapsible` 220ms） | 两套机制、71 处调用；整体提取即半迁移。只作 `collapsible` prop 注入共享叶子 |
| `StreamPane`（移动） | 端内编排器，依赖 `../pages/messageWindow`、`./BackToBottom`；桌面贴底另有唯一实现 |
| `useStickToBottom` | 契约 221 唯一实现；内核只消费 |
| `ExecTranscriptModalHost` / `execTranscriptStore` | 契约 343 生命周期；内核禁止 import |
| `TaskCard`（桌面） | 依赖 `useChatStore` 10+ slice、`openExecTranscript`、`Tip`、`SubagentTranscript`；需先破环（§5 Step 15） |
| `TurnStats` / `VisionIndicator` / `ActivityWindow` / `ActivityIndicator` | 主对话专属状态机/计时/视窗；第二阶段再议 |
| `BrandSpinner` | 移动端有模块级 `document.addEventListener` + DOM 全局（R7-P 直接红）；维持 spinner 注入 |
| `BackToBottom` | R5 已按端唯一实现，形态刻意不同（30px vs 36px） |
| `buildTranscriptItems` | 桌面数据准备（prompt 注入顺序 + `turn_end` 过滤），不是纯表现 |
| `renderItemKey` | 两端前缀不同（`w-` vs `worked:`/`worked-`），刻意分叉 |
| `motionTokens` | `src/renderer/src/lib/motionTokens.ts` 已存在，CSS 为唯一真源 |

### 4.5 公开 API 稳定表（必须保留的名字）

| 模块 | 必须继续导出 |
|---|---|
| `MessageItem.tsx` | default `MessageItemMemo`、`MdCode`、`canUndoMessage`、`UserBubble`、`Collapsible`、`RowIconSlot`、`ThinkingBlock`、`ToolCallItem`、`ToolLine`、`SnapshotRun`、`WorkflowCard`、`ShellCard`、`FileTypeIcon`、`buildQuestionCopyHtml` |
| `SubagentTranscript.tsx` | `TRANSCRIPT_ITEM_WINDOW`、`TRANSCRIPT_LONG_BODY_CHARS`、`buildTranscriptItems`、`SubagentTranscriptBody`、`SubagentSection`、`SubagentStats`、`SubagentTranscript`、`SubagentTranscriptModal` |
| `MessageList.tsx` | default memo，props `{ sessionId, messages }` 不变 |
| `ExecTranscriptModalHost.tsx` | default 不变 |
| `StreamItems.tsx`（移动） | `buildRenderItems`、`streamItemKey`、`streamItemEqual`、`renderItemEqual`、`StreamItemNode`、`RenderItemNode`、`StreamRenderContext` |
| `TailWindow.tsx`（移动） | `TAIL_WINDOW_STEP`、`useTailWindow`、`ShowEarlierButton` |

**硬约束**：`MessageItem.skillProposalCard.test.tsx:22-27` 用 `vi.mock('./SubagentTranscript')` 只替换 `SubagentSection/SubagentStats/SubagentTranscript`，因此 **MessageItem 必须继续从 `./SubagentTranscript` import 这三个名字**（re-export 可以），不得改成直接从 `stream/` import，否则 mock 失效、测试变绿但覆盖归零。

---

## 5. 分步实施计划

> **通用纪律（每步都适用）**
> 1. 一步一个提交；提交信息写清「搬移/无行为变更」。
> 2. 每步开工前确认 `git status` 中本步文件没有他人未提交改动；有则**停**，等对方收尾（契约 359）。
> 3. 每步结束跑「该步验收命令」；报告写「只跑了 X，未跑全量」（契约 417）。
> 4. 禁止 `cp *.backup`、禁止 `.orig`、禁止 `git stash` 他人改动。
> 5. 搬移一律 cut-paste（不重写）；提交前 `git diff --color-moved=plain` 人工核对。
> 6. 任一验收红 → 回滚本步提交，不带着红进入下一步。
> 7. **类型门禁的两种跑法**：干净 worktree 上跑 `npm run typecheck:web`（tsc + hooks/airspace/check-reuse/ui/arch-budget/agents-md/notes/test-policy 整链）；当前共享脏树因 `typecheck`（node）红而整链不可用，改用 `npx tsc --noEmit -p tsconfig.web.json --composite false` + 逐条门禁脚本（见 §7.6）。**报告里必须写明跑的是哪一种**。

### Step 0 · 基线与改动面声明（前置，非产品代码）

**目的**：把「他人红」与「本次红」分开记账，并锁定改动面。

**动作**：
1. 独立 worktree（推荐）：`git worktree add ../cyberslots-refactor -b refactor/stream-kernel 9c5a3ed1`
   - 若并发会话的 `src/renderer/src/layers/` 迁移要先落地，则等其提交后从新 HEAD 起分支；否则从 `9c5a3ed1` 起（HEAD 的 `SubagentTranscript.tsx` 不 import `layers/`，自洽）。
2. `node scripts/scope-guard.mjs --init` → 编辑 `.dev/scope-session-<session-id>.json`：
   ```json
   {
     "task": "流渲染内核抽取 + shared-ui 叶子下沉（按 .dev/arch-refactor-design.md）",
     "allowed": ["src/shared/", "src/shared-ui/", "src/renderer/src/components/stream/", "src/renderer/src/components/", "mobile/src/components/", "scripts/shared-ui-registry.json", "scripts/check-reuse.mjs", "scripts/arch-budget-baseline.json", "test/"]
   }
   ```
   （按最小必要声明；每步开工前再收窄到本步文件。）
3. 基线快照写入 `.dev/refactor-baseline/`（`.dev/` 已 gitignore）：
   ```bash
   mkdir -p .dev/refactor-baseline
   git rev-parse HEAD > .dev/refactor-baseline/head.txt
   git status --porcelain=v1 > .dev/refactor-baseline/status.txt
   node scripts/arch-budget-guard.mjs --report > .dev/refactor-baseline/arch.txt 2>&1
   node scripts/check-reuse.mjs > .dev/refactor-baseline/reuse.txt 2>&1
   npx tsc --noEmit -p tsconfig.web.json --composite false > .dev/refactor-baseline/tsc-web.txt 2>&1
   npx tsc --noEmit -p mobile/tsconfig.json > .dev/refactor-baseline/tsc-mobile.txt 2>&1
   npx vitest run <14 个锚点文件> > .dev/refactor-baseline/tests.txt 2>&1
   ```

**14 个锚点文件（冻结，不许改断言）**：

```
src/renderer/src/components/SubagentTranscript.layout.test.tsx
src/renderer/src/components/SubagentTranscript.window.test.tsx
src/renderer/src/components/SubagentTranscript.workedRow.test.tsx
src/renderer/src/components/SubagentTranscript.toolSummary.test.tsx
src/renderer/src/components/SubagentTranscript.airspace.test.tsx
src/renderer/src/components/MessageItem.workflowCard.test.tsx
src/renderer/src/components/WorkflowCard.execModal.test.tsx
src/renderer/src/components/race/RaceLane.test.tsx
mobile/src/components/SubagentTranscript.test.tsx
mobile/src/components/StreamItems.memo.test.tsx
mobile/src/components/StreamPane.test.tsx
mobile/src/components/TurnParts.taskCard.test.tsx
mobile/src/components/TurnParts.workflowCard.test.tsx
mobile/src/components/TurnParts.thinkingFold.test.tsx
```

**验收**：
- `.dev/refactor-baseline/` 7 份文件存在；
- `tests.txt` 的失败集合 = 恰好 4 条（`layout#1`、`layout#2`、`workedRow#2`、`workedRow#4`）；
- `tsc-web.txt` 0 错误；`tsc-mobile.txt` 0 错误；
- 若在干净 worktree：`npm run typecheck` 绿、`node scripts/arch-budget-guard.mjs` 绿（否则先解决基线，不开工）。

**风险**：当前共享工作树基线是**移动靶**。实测 `MessageItem.tsx` 当前 687 branches / 736 statements / 180652 bytes（基线 677/720/177785），而 `node scripts/arch-budget-guard.mjs --report` 的 `grandfathered` 列表打印的是**基线值**不是当前值 —— 采样必须用门禁模式输出（`node scripts/arch-budget-guard.mjs`）或 `--json`，不能拿 `--report` 的列表当现状。基线必须**开工那一刻重新采样**，不能复用本文数字。

---

### Step 1 · `src/shared/streamItems.ts`：移动管线纯逻辑下沉

**依赖**：Step 0。

**文件**：
- 新增 `src/shared/streamItems.ts`（`buildRenderItems` / `streamItemKey` / `streamItemEqual` / `renderItemEqual`）
- 新增 `src/shared/streamItems.test.ts`
- 修改 `mobile/src/components/StreamItems.tsx`：删除本地实现，改为
  ```ts
  export { buildRenderItems, streamItemKey, streamItemEqual, renderItemEqual } from '@shared/streamItems';
  ```
  保留 `StreamItemNode` / `RenderItemNode` / `StreamRenderContext`（端内编排）。
- 修改 `src/renderer/src/components/MessageList.tsx`：`foldFinishedTurns(buildStream(messages), …)` 改为 `buildRenderItems(messages, { taskRunSettled, goalActive, retryPending })`（**可选**；若与他人在途冲突则跳过，保持原调用）。

**验收命令**：
```bash
npx vitest run src/shared/streamItems.test.ts mobile/src/components/StreamItems.memo.test.tsx mobile/src/components/StreamPane.test.tsx mobile/src/components/SubagentTranscript.test.tsx mobile/src/pages/messageWindow.test.ts
npx tsc --noEmit -p tsconfig.web.json --composite false
npx tsc --noEmit -p mobile/tsconfig.json
node scripts/check-reuse.mjs
node scripts/arch-budget-guard.mjs   # 干净分支上应无新增违规
```

**能红自检**：把 `stripTurnStats` 的递归改成只过滤顶层 → `mobile/src/components/TurnParts.taskCard.test.tsx` 或新用例必须红（`worked` 内层统计行漏剥）。

**风险**：memo 身份契约（契约 315）。比较器必须逐字保留；`ctx` 引用比较不动。

**回滚**：`git revert <step1>`。

---

### Step 2 · `tailWindowStart`：窗口起点算法单源

**依赖**：Step 0（可与 Step 1 并行，但不要同时改 `SubagentTranscript.tsx` 的同一 hunk）。

**文件**：
- `src/shared/subagentTranscript.ts`：新增 `tailWindowStart(total, anchor, step = SUBAGENT_TRANSCRIPT_WINDOW)`；追加用例到 `src/shared/subagentTranscript.test.ts`（total 0/120/121/2000；anchor null/0/1880；追加后起点不右移）。
- `mobile/src/components/TailWindow.tsx:31-36`：`useTailWindow` 改调 `tailWindowStart`。
- `src/renderer/src/components/SubagentTranscript.tsx:170-172`：`TailWindowed` 的 `start` 改调 `tailWindowStart`。

**验收命令**：
```bash
npx vitest run src/shared/subagentTranscript.test.ts src/renderer/src/components/SubagentTranscript.window.test.tsx mobile/src/components/SubagentTranscript.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
npx tsc --noEmit -p mobile/tsconfig.json
node scripts/check-reuse.mjs
```
并确认 `test/engineParity.test.ts` 的 `parity.render-window-source` 仍绿（两文件仍 import `SUBAGENT_TRANSCRIPT_WINDOW`）。

**风险**：anchor 语义是「窗口起点」不是「已多放条数」；改语义会让流式追加时历史被推走（window 测试 #14 会红）。

---

### Step 3 · `agentStateOfToolStatus` + `shouldRenderSubagentResult`

**依赖**：Step 0。

**文件**：
- 新增 `src/shared/agentState.ts` + `src/shared/agentState.test.ts`。
- `src/renderer/src/components/ExecTranscriptModalHost.tsx:42-58`：删除本地 `cardState`，改 import。
- `src/shared/subagentTranscript.ts`：新增 `shouldRenderSubagentResult` + 用例。
- 替换 4 个调用点：
  - `src/renderer/src/components/SubagentTranscript.tsx:618`
  - `src/renderer/src/components/SubagentTranscript.tsx:762-763`
  - `src/renderer/src/components/ExecTranscriptModalHost.tsx:287-290`
  - `mobile/src/components/SubagentTranscript.tsx:125` 的 `showSummary`
- 把 `agentStateOfToolStatus`、`shouldRenderSubagentResult` 加入 `scripts/check-reuse.mjs` 的 `REPEAT_DENYLIST`（同批，因副本已清零）。

**验收命令**：
```bash
npx vitest run src/shared/agentState.test.ts src/shared/subagentTranscript.test.ts src/renderer/src/components/MessageItem.taskSummary.test.tsx src/renderer/src/components/WorkflowCard.execModal.test.tsx src/renderer/src/components/SubagentTranscript.window.test.tsx mobile/src/components/SubagentTranscript.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
npx tsc --noEmit -p mobile/tsconfig.json
node scripts/check-reuse.mjs
```

**能红自检**：删掉谓词第 3 步（`isReceiptRowRedundant`）→ `mobile/src/components/SubagentTranscript.test.tsx` #16（回执无任务书保留）或 `MessageItem.taskSummary` 回执组必须红。

**风险**：卡内调用点当前少 2 步判断（见 §4.1.2）。若统一后出现可见变化，给谓词加显式 `receiptGate` 参数，保持现状。

---

### Step 4 · shared-ui A3：`RowIconSlot`

**依赖**：Step 0。**最低风险，建议第一个做**。

**文件**：
- 新增 `src/shared-ui/components/RowIconSlot.tsx` + `.test.tsx`
- 新增 `src/renderer/src/components/RowIconSlot.tsx`、`mobile/src/components/RowIconSlot.tsx`（纯 re-export）
- `src/renderer/src/components/MessageItem.tsx:1470-1484` → `export { RowIconSlot } from './RowIconSlot';`
- `mobile/src/components/TurnParts.tsx:244-258` → 同上
- `scripts/shared-ui-registry.json` 追加条目

**验收命令**：
```bash
npx vitest run src/shared-ui src/renderer/src/components/MessageList.thinkingFold.test.tsx src/renderer/src/components/MessageList.toolProgress.test.tsx src/renderer/src/components/SubagentTranscript.window.test.tsx mobile/src/components/TurnParts.thinkingFold.test.tsx mobile/src/components/TurnParts.taskCard.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
npx tsc --noEmit -p mobile/tsconfig.json
node scripts/check-reuse.mjs
node scripts/check-reuse.mjs --selftest
```

**风险**：R7-W 要求导出绑定真的解析到共享值；`export { X } from` 合法，但**不得**在包装器里再写一份实现。

---

### Step 5 · shared-ui A1：`AgentOrbitRing`

**依赖**：Step 4（registry 流程跑通）。

**文件**：
- 新增 `src/shared-ui/components/AgentOrbitRing.tsx` + `.test.tsx`（几何 path 逐字搬移，**不重算**）
- 包装器：`src/renderer/src/components/AgentOrbitRing.tsx`、`mobile/src/components/AgentOrbitRing.tsx`
- 替换 5 处：`MessageItem.tsx:2067-2106`、`:2524-2563`；`TurnParts.tsx:860-909`、`:1975-2014`；`WorkflowRailPill.tsx:296-335`
- 可选变体 2 处：`WorkflowRail.tsx:310-340`（36/r16）、`mobile/src/components/SessionCard.tsx:546-580`（48/r21.5）
- registry 条目

**验收命令**：
```bash
npx vitest run src/shared-ui src/renderer/src/components/MessageItem.workflowCard.test.tsx src/renderer/src/components/MessageItem.subagentBadge.test.tsx mobile/src/components/TurnParts.workflowCard.test.tsx mobile/src/components/TurnParts.taskCard.test.tsx mobile/src/components/WorkflowRailPill.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
npx tsc --noEmit -p mobile/tsconfig.json
node scripts/check-reuse.mjs
```

**风险**：`engine-orbit-ring` / `brand-sparkle` class 是动效钩子；三颗星尺寸与 120° 角必须逐位一致（`28.12/23`、`31.86/26`、`42.62/34.75`）。

---

### Step 6 · shared-ui A2：`ThinkingRevealWindow`

**依赖**：Step 4。

**文件**：
- 新增 `src/shared-ui/components/ThinkingRevealWindow.tsx` + `.test.tsx`
- 包装器两端
- 替换 4 处：`MessageItem.tsx:1571-1583`、`MessageList.tsx:690-706`、`TurnParts.tsx:433-447`、`:3008-3025`
- registry 条目

**验收命令**：
```bash
npx vitest run src/shared-ui src/renderer/src/components/MessageList.thinkingFold.test.tsx src/renderer/src/components/SubagentTranscript.window.test.tsx mobile/src/components/TurnParts.thinkingFold.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
npx tsc --noEmit -p mobile/tsconfig.json
node scripts/check-reuse.mjs
npx vitest run test/fadeMasks.parity.test.ts
```

**风险**：`BODY_TOP_FADE_MASK` 必须从 `@shared/fadeMasks` 取（`test/fadeMasks.parity.test.ts` 扫描根含 `src/shared-ui`，禁再写渐变字面量）。

---

### Step 7 · shared-ui A4：`SubagentStatsView`

**依赖**：Step 4。

**文件**：
- 新增 `src/shared-ui/components/SubagentStatsView.tsx` + `.test.tsx`
- 包装器两端（memo 适配器：`useT` 注入 `subagentUsage`，`showIcons` 移动端 true）
- 替换 4 个渲染点：`SubagentTranscript.tsx:549-565`、`:603`、`MessageItem.tsx:2270`；移动 `TurnParts.tsx:1687-1703`、`:2203`、`:2227`
- 公开名统一：两端都导出 `SubagentStats`（`publicExports: {"SubagentStats":"SubagentStatsView"}`）
- registry 条目

**验收命令**：
```bash
npx vitest run src/shared-ui src/renderer/src/components/MessageItem.taskStats.test.tsx src/renderer/src/components/MessageItem.taskSummary.test.tsx mobile/src/components/TurnParts.taskCard.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
npx tsc --noEmit -p mobile/tsconfig.json
node scripts/check-reuse.mjs
```

**风险**：移动端有 ⚡/⏱️/🔧 前缀（`showIcons`）；标签字号 9.5 vs 10px 必须参数化，不得统一。

---

### Step 8 · 桌面 `stream/TailWindowed.tsx`

**依赖**：Step 2。

**文件**：
- 新增 `src/renderer/src/components/stream/TailWindowed.tsx`（从 `SubagentTranscript.tsx:160-190` 搬出）
- `SubagentTranscript.tsx`：删除本地定义，改 import；`TRANSCRIPT_ITEM_WINDOW` 别名 re-export 保留
- 三处使用点（body / 工具组 / Worked 内层）改引用

**验收命令**：
```bash
npx vitest run src/renderer/src/components/SubagentTranscript.window.test.tsx src/renderer/src/components/SubagentTranscript.toolSummary.test.tsx src/renderer/src/components/SubagentTranscript.workedRow.test.tsx src/renderer/src/components/SubagentTranscript.layout.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
node scripts/check-reuse.mjs
node scripts/arch-budget-guard.mjs
```

**验收判定**：`window` 18 条全绿；`workedRow`/`layout` 仍恰好 4 红且**用例名不变**。

---

### Step 9 · 桌面 `stream/ToolRow.tsx` + 依赖方向守卫

**依赖**：Step 8（可选，无强依赖）。

**文件**：
- 新增 `src/renderer/src/components/stream/ToolRow.tsx`
- 新增 `test/streamKernel.imports.test.ts`（§3.5）
- `MessageList.tsx:431-458` 的 `CollapsedRow` 改为薄壳（传受控 `renderThinking`）
- `SubagentTranscript.tsx:352-370` 的 `RowLine`/`EntryLine` 改为薄壳（传非受控）

**验收命令**：
```bash
npx vitest run test/streamKernel.imports.test.ts src/renderer/src/components/MessageList.thinkingFold.test.tsx src/renderer/src/components/MessageList.toolProgress.test.tsx src/renderer/src/components/SubagentTranscript.toolSummary.test.tsx src/renderer/src/components/SubagentTranscript.window.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
node scripts/check-reuse.mjs
```

**能红自检**：在 `stream/ToolRow.tsx` 加一行 `import { openExecTranscript } from '../../store/execTranscriptStore'` → `test/streamKernel.imports.test.ts` 必须红（记录后删除）。

**风险**：`asToolCall`（`SubagentTranscript.tsx:56-69`）保真差异（丢 `content.diff/patch/…`）是既有缺口，**本次不修**；只搬分派逻辑。

---

### Step 10 · 桌面 `stream/WorkedRow.tsx`（**305 门控**）

**依赖**：Step 9（建议）。

**前置闸口**：契约 305 四方冲突**未裁决前**，本步只做「原样搬移」，`padStart` 显式传值：
- `MessageList.WorkedFor` → `padStart={false}`（现状 0 起排）
- `SubagentTranscript.WorkedRow` → `padStart={true}`（现状 22px）

**文件**：
- 新增 `src/renderer/src/components/stream/WorkedRow.tsx`
- `MessageList.tsx:236-309` 保留高亮自动展开 effect，内部用 `WorkedRow`
- `SubagentTranscript.tsx:231-263` 保留本地 `open` + 内层 `TailWindowed`，内部用 `WorkedRow`

**验收命令**：
```bash
npx vitest run src/renderer/src/components/SubagentTranscript.workedRow.test.tsx src/renderer/src/components/SubagentTranscript.window.test.tsx src/renderer/src/components/MessageList.thinkingFold.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
node scripts/check-reuse.mjs
```

**验收判定**：`workedRow` 仍 2 红（#2/#4，同名）；`window` 全绿；`MessageList.thinkingFold` 全绿。

**禁止**：为了「共享」把两端统一成 0 或 22；为了变绿删源码 `pl-[22px]`；改测试断言。

---

### Step 11 · 桌面 `stream/ActivityGroupSummary.tsx`

**依赖**：Step 8、Step 9。

**文件**：
- 新增 `src/renderer/src/components/stream/ActivityGroupSummary.tsx`
- `MessageList.tsx:713-770` 的 `ToolSummary` 改薄壳
- `SubagentTranscript.tsx:296-327` 的 tools 分支改薄壳

**验收命令**：
```bash
npx vitest run src/renderer/src/components/MessageList.toolProgress.test.tsx src/renderer/src/components/MessageList.thinkingFold.test.tsx src/renderer/src/components/SubagentTranscript.toolSummary.test.tsx src/renderer/src/components/SubagentTranscript.window.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
node scripts/check-reuse.mjs
```

**风险**：类名/间距必须走 props 传原值（`text-ink-faint` vs `text-[12px] text-ink-soft`；`mt-1.5 gap-1.5` vs `mt-1 gap-0.5 pb-0.5`），不得「顺手统一」。

---

### Step 12 · 桌面 `stream/AgentStateBadge.tsx`

**依赖**：Step 3。

**文件**：
- 新增 `src/renderer/src/components/stream/AgentStateBadge.tsx`
- `SubagentTranscript.tsx:637-659` 删除本地，改 import

**验收命令**：
```bash
npx vitest run src/renderer/src/components/WorkflowCard.execModal.test.tsx src/renderer/src/components/SubagentTranscript.airspace.test.tsx src/renderer/src/components/MessageItem.taskSummary.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
node scripts/check-reuse.mjs
```

**风险**：五态词表必须与 `workflowAgent*` i18n 键同源；「状态未知不挂徽标」不得改成猜。

---

### Step 13 · 桌面 `stream/TranscriptItem.tsx` + `TranscriptPane.tsx`

**依赖**：Step 8/9/10/11/12。

**文件**：
- 新增 `src/renderer/src/components/stream/TranscriptItem.tsx`（`NoticeLine`/`TranscriptItem`/`RowLine`/`EntryLine`）
- 新增 `src/renderer/src/components/stream/TranscriptPane.tsx`（`SubagentTranscriptBody` 的本体）
- `SubagentTranscript.tsx`：`SubagentTranscriptBody` 改为 `export { TranscriptPane as SubagentTranscriptBody } from './stream/TranscriptPane';`；保留 `buildTranscriptItems`、`SubagentSection`、`SubagentStats`、Modal

**验收命令**：
```bash
npx vitest run src/renderer/src/components/SubagentTranscript.window.test.tsx src/renderer/src/components/SubagentTranscript.workedRow.test.tsx src/renderer/src/components/SubagentTranscript.layout.test.tsx src/renderer/src/components/SubagentTranscript.toolSummary.test.tsx src/renderer/src/components/SubagentTranscript.airspace.test.tsx src/renderer/src/components/MessageItem.taskSummary.test.tsx src/renderer/src/components/WorkflowCard.execModal.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
node scripts/check-reuse.mjs
node scripts/arch-budget-guard.mjs
```

**必须逐条断言（契约 189/225/343）**：
- `[data-msg-id="st-prompt"]` 是首项且在窗口外；
- 有任务书时 `initialPosition='top'`（滚动位置 0）；
- 窗口条数 = `SUBAGENT_TRANSCRIPT_WINDOW`；
- `resetKey` 取 `entries[0].seq`；
- 终态折叠后 prompt 仍在且先于 Worked；
- `useStickToBottom` 是唯一贴底入口。

**风险**：ESM 环（`stream/TranscriptPane` → `MessageItem`（经 `UserBubble`）→ `SubagentTranscript` → `stream/TranscriptPane`）。若出现循环告警，本步改用「props 注入 `renderUser`」而不是直接 import `UserBubble`；或先做 Step 15。

---

### Step 14 · shared-ui A5/A6：`ThinkingBlockView` / `SubagentResultSectionView`（**门控，可选**）

**依赖**：Step 6（A2）、Step 7。

**前置裁决**：A6 涉及 `SubagentSection` 的 `ml-[6px] border-l-2 pl-3.5`（双端 window 测试都断言）；A5 涉及 5 项行为分叉（默认展开、chevron、时长格式、字号、触觉）。

**若裁决为「暂不共享」**：跳过本步，把两项登记为**刻意分叉**（在 `check-reuse.mjs` 的 `PARITY_ALLOWLIST` 里写理由，契约 202），并在设计文档记录。

**若执行**：文件与验收同 §4.2 A5/A6；测试锚点 `MessageList.thinkingFold`、`TurnParts.thinkingFold`、`SubagentTranscript.window`（#20-#22 段左缘）、`MessageItem.taskSummary`、`TurnParts.taskCard`（#18-#20 摘要段）。

**风险**：高。默认展开策略与 chevron 行为必须参数化，不得统一；`renderMarkdown` 必须注入（共享层不渲染 markdown）。

---

### Step 15 · 桌面 `stream/leaves/*`：破 `MessageItem ↔ SubagentTranscript` 环（**门控**）

**依赖**：并发会话对 `MessageItem.tsx` 的改动落地；Step 13。

**目的**：让 `SubagentTranscript` / `stream/*` 不再 import `MessageItem`，为 `TaskCard` 搬出与内核纯度铺路。

**文件**：
- 新增 `stream/leaves/ThinkingBlock.tsx`、`ToolLine.tsx`、`ShellCard.tsx`、`SnapshotRun.tsx`、`UserBubble.tsx`
- `MessageItem.tsx` 对应位置改为 `export { X } from './stream/leaves/X';`
- `SubagentTranscript.tsx` / `stream/*` 改从 `stream/leaves` import

**验收命令**：
```bash
npx vitest run src/renderer/src/components/MessageItem.shellCard.test.tsx src/renderer/src/components/MessageItem.taskSummary.test.tsx src/renderer/src/components/MessageItem.skillProposalCard.test.tsx src/renderer/src/components/MessageItem.listAgents.test.tsx src/renderer/src/components/ToolLine.agentMessage.test.tsx src/renderer/src/components/MessageList.thinkingFold.test.tsx src/renderer/src/components/SubagentTranscript.window.test.tsx src/renderer/src/components/WorkflowCard.execModal.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
node scripts/check-reuse.mjs
node scripts/arch-budget-guard.mjs
```

**风险**：高（`MessageItem.tsx` 是热点，且 `vi.mock('./SubagentTranscript')` 约束）。若冲突不可解，**跳过本步**——它只是 Step 16 的前置优化，不是主线必需。

---

### Step 16 · 桌面 `stream/WorkflowCard.tsx` 搬出（**门控，体积收益最大**）

**依赖**：Step 15（建议）、Step 5。

**文件**：
- 新增 `src/renderer/src/components/stream/WorkflowCard.tsx`（`MessageItem.tsx:2344-3002` 逐字搬移）
- `MessageItem.tsx`：`export { WorkflowCard } from './stream/WorkflowCard';`
- `WorkflowRail.tsx:32` 的 import 可保持（经 MessageItem re-export）或改直连（二选一，保持单公开面）

**验收命令**：
```bash
npx vitest run src/renderer/src/components/MessageItem.workflowCard.test.tsx src/renderer/src/components/WorkflowCard.execModal.test.tsx src/renderer/src/components/WorkflowRail.test.tsx src/renderer/src/components/MessageList.thinkingFold.test.tsx
npx tsc --noEmit -p tsconfig.web.json --composite false
node scripts/check-reuse.mjs
node scripts/arch-budget-guard.mjs --report   # 先看，不改基线
```

**基线更新**（**只在干净分支**）：
```bash
node scripts/arch-budget-guard.mjs --update-baseline
```
检查输出：`MessageItem.tsx` 必须出现 `lower` 行且 `to` 严格小于 `from`；`stream/WorkflowCard.tsx` 必须 `inPolicy`（≤400/2000/200000）。**禁止** `--accept-regression`。

**风险**：`WorkflowCard` 依赖 `Tip`（`./Tip`）、`openExecTranscript`、`BrandSpinner`、`fmtTokens`、`fmtDurationShort`、`orbitStarPath`、`RowIconSlot`、`AgentOrbitRing`——全部可直接 import，无环。冲突风险来自其他会话对 `MessageItem.tsx` 的在途改动。

---

### Step 17 · 收尾：跨端语义 parity + 全量验收

**依赖**：所有已执行步骤。

**文件**：
- 新增 `test/transcriptCrossEnd.parity.test.tsx`（**可选但强烈建议**）：同一 fixture 分别渲染桌面 `SubagentTranscriptBody` 与移动 `SubagentTranscriptBody`，断言同一语义序列：
  - 任务书首项且 id = `st-prompt`；
  - 窗口条数 = `SUBAGENT_TRANSCRIPT_WINDOW`；
  - 终态折成 `Worked for`；
  - 组摘要文本一致（`Explored N files` 等英文）；
  - 长正文阈值一致（>4000 默认收起）；
  - 回执 + 任务书 → 摘要段不渲染。
  - **能红**：只改一端窗口为 100 → 红。
- 若跨端同文件渲染成本过高（mobile 组件依赖 remoteStore/i18n），降级为两个用例文件 + 共享 fixture 常量，并在注释说明。

**验收命令**：
```bash
# 1) 14 个锚点文件：失败集合必须 ⊆ 基线（4 条同名）
npx vitest run <14 files>
# 2) 共享层
npx vitest run src/shared-ui src/shared/streamItems.test.ts src/shared/agentState.test.ts src/shared/subagentTranscript.test.ts
# 3) 类型
npx tsc --noEmit -p tsconfig.web.json --composite false
npx tsc --noEmit -p mobile/tsconfig.json
# 4) 门禁（在干净分支上可整链跑 npm run typecheck:web）
node scripts/hooks-guard.mjs
node scripts/airspace-guard.mjs
node scripts/check-reuse.mjs
node scripts/ui-guard.mjs
node scripts/arch-budget-guard.mjs
node scripts/agents-md.mjs check
node scripts/notes-guard.mjs
node scripts/test-policy-guard.mjs
# 5) 改动面
npm run scope:check
# 6) 搬移未被改写
git diff --color-moved=plain <base>..HEAD -- src/renderer/src/components/stream src/shared-ui src/shared
```

**报告模板**：
```
基线：<worktree> @ <commit>
本步范围：<文件列表>
已跑：<命令列表>（只跑定向，未跑全量 —— 契约 417）
红名单：4 条 known-red（layout#1/#2、workedRow#2/#4），未新增
arch-budget：无新增违规；MessageItem branches 687 → <N>（lower 行已追加）
check-reuse：绿（R7 N 个在册）
scope:check：绿
待用户实测：<最小复现步骤>
```

---

### 5.1 依赖图与并行建议

```
S0 ──┬─ S1 ─────────────────────────────┐
     ├─ S2 ── S8 ── S11 ── S13 ────────┤
     ├─ S3 ── S12 ─────────────────────┤
     ├─ S4 ── S5 ──────────────────────┤
     │    └─ S6 ── S14* ───────────────┤
     │    └─ S7 ── S14* ───────────────┤
     ├─ S9 ── S10 ── S13 ──────────────┤
     └─ S15* ── S16* ──────────────────┘
                                       └─ S17
```

- **可并行**：S4/S5/S6/S7（shared-ui 线，互不冲突）；S1/S2/S3（shared 线，注意别同时改 `SubagentTranscript.tsx`）。
- **必须串行**：S8 → S11 → S13；S9 → S10。
- **门控**：S10（305）、S14（A5/A6 裁决）、S15/S16（并发会话与冲突）。

---

## 6. 风险登记

### R-01 · 契约 305 四方冲突（**blocker，不修**）

| 方 | 事实 |
|---|---|
| 契约 | `docs/agents/engine.md:104`：正文与 `WorkedRow` 必须 `pl-[22px]`，明文「严禁反向去掉」 |
| 源码 | `SubagentTranscript.tsx:198`（`MarkdownBody`）、`:235`（`WorkedRow` 按钮）仍 22px |
| 测试 | `SubagentTranscript.layout.test.tsx`（2 条）与 `workedRow.test.tsx`（2 条）要求无 `pl-*` |
| 移动 | `TurnParts.tsx:3364` 的 `WorkedForRow` 是 0 起排 |

**实测**：4 failed / 3 passed。**根因**：`c7674c4c`（2026-10-08）只改测试未改源码/docs。

**本次策略**：
1. **不改**源码 `pl-[22px]`、**不改**测试、**不改**契约；
2. 把 4 条登记为 known-red，每步验收只比较「失败集合是否扩大」；
3. `WorkedRow` 共享时用**显式 `padStart`**（无默认值），把分歧留在调用点；
4. 若 owner 裁决为 0 起排：作为**独立变更**同批改 docs（305 正文）+ 源码（`MarkdownBody`/`WorkedRow`）+ 两个测试，附裁决记录；不属于「行为等价重构」。

### R-02 · 当前工作树是并发脏树

- 132 项未提交改动，含 `MessageItem.tsx`、`SubagentTranscript.tsx`、`scripts/arch-budget-baseline.json`、`scripts/airspace-*.json`；`src/renderer/src/layers/` 未跟踪。
- `arch-budget` 22 条违规、`typecheck:node` 红**均属他人**。
- **策略**：独立 worktree 从 `9c5a3ed1` 起；若必须共享工作树，`scope-guard --init --scope .dev/scope-session-<id>.json`，越界清单里他人的改动只点名不回退（契约 359/368）；**禁止**在当前脏树跑 `--update-baseline`（会把他人增长写进基线）。

### R-03 · `typecheck:web` 链被 `typecheck` 阻断

`run-gates.mjs` 的 `typecheck:web` 声明 `needs: ['typecheck']`；当前 node 阶段因 `SessionManager.ts:4417` 解析失败而红。**策略**：日常用拆分命令（§5 通用纪律），收尾在干净分支跑整链。

### R-04 · shared-ui 覆盖率 100% 硬闸

`src/shared-ui` 基线 100%（40/40 statements）。新增组件若有一条语句未覆盖即掉到 97.56% → 红。**策略**：每个共享件 colocated 测试覆盖每个分支与每个参数化差异；本地先跑 `npx vitest run src/shared-ui --coverage` 自查。

### R-05 · R7 反抄只覆盖注册包装器（半迁移的第三文件漏网）

`check-reuse.mjs:459-461` 明写：R7-W 只做「共享组件 ⇄ 两个包装器」成对最长公共 token run，**不做全仓第三文件扫描**。**策略**：每次提取后人工收口：
```bash
node scripts/check-reuse.mjs --dupes
node scripts/check-reuse.mjs --parity
# 再按符号名全仓 grep
grep -rn "function RowIconSlot\|function AgentOrbitRing\|function ThinkingRevealWindow" src mobile
```

### R-06 · ESM 环

现状已有 `MessageItem ↔ SubagentTranscript` 环（`MessageItem.tsx:115` / `SubagentTranscript.tsx:38`）。Step 13/15 会新增 `stream/*` 边。**策略**：Step 13 若出现循环告警，改用 props 注入（`renderUser`/`renderThinking`/`renderTool`），不直接 import；Step 15 是根治路径。

### R-07 · memo 身份（契约 315）

`mobile/src/components/StreamItems.memo.test.tsx` 锁死「同批不重渲染 / 仅尾部重渲染 / ctx 变全渲染」。**策略**：搬移时保留比较器与 `ctx` 引用；不得内联对象/函数作 props；不得把 memo 降级为普通组件。

### R-08 · RaceLane 无契约声明

`race/RaceLane.tsx:20` 复用 `MessageList` 是**代码事实**，不是契约。**策略**：本设计不新增 `RaceTranscript` 抽象（原方案 Phase 4 删除）；只保证 `MessageList` 默认导出与 `{sessionId,messages}` props 不变。

### R-09 · `WorkflowCard` 搬出与并发改动冲突

`MessageItem.tsx` 正被他人在途修改（ErrorCard/PlanDocCard）。**策略**：Step 16 放在最后，且只在他人提交后做；冲突时以「保留他人改动 + 重新搬移」处理，不手工合并 hunk。

### R-10 · 跨端 parity 测试的耦合成本

桌面与移动组件同进程渲染需要 i18n/store 都能初始化。**策略**：优先做「语义序列」断言（窗口条数、首项 id、Worked 折叠、摘要文本），不做像素/DOM 全等；若成本过高降级为两个用例文件 + 共享 fixture。

### R-11 · `MessageItem` 体量（452）

当前 687/736/180652（基线 677/720/177785）。**策略**：Step 16 是主要降额手段；降额后 `--update-baseline` 只允许 `lower`；`stream/*` 新文件必须各自 `inPolicy`（单文件 ≤400 branches / ≤2000 statements / ≤200KB），必要时按职责拆小文件。

### R-12 · 移动端 i18n 债（`TurnParts.tsx:2912/2931/2941` 硬编码中文）

**不在本次范围**（契约 206 违反，但属行为变更）。**策略**：只在报告中登记，另开任务；若做 A6（`QuestionRecordView`）时顺带修，必须四处齐备（桌面 zh/en + 移动 zh/en + types）。

---

## 7. AI 开发工作流设计

> 目标：让「AI 改这块代码」从「凭记忆改一处、漏三处」变成「按契约、按基线、按门禁改」。所有规则都绑定本仓库已有机制，不引入空谈。

### 7.1 会话与改动面（开工第一件事）

```bash
# 1) 独立 worktree（多文件/高风险强制）
git worktree add ../cyberslots-refactor -b refactor/stream-kernel 9c5a3ed1

# 2) 声明允许面（生成 .dev/scope-session-<session-id>.json）
node scripts/scope-guard.mjs --init
# 编辑 task / allowed（最小必要；按步骤收窄）

# 3) 收尾
npm run scope:check
```

规则：
- 声明文件按会话隔离（`CODEX_SESSION_ID` → `CODEX_THREAD_ID` → `CYBERSLOTS_SESSION_ID`）；同一会话派生的子代理**共用**父任务声明，不各自 `--init`。
- 共享工作树时，别人在基线之后改的文件会进本会话越界清单——那是**他人改动**，只点名归属，严禁回退/改写/替提交（契约 359）。
- 任务边界变化 → 先更新声明，再继续。
- 回退用影子 git 快照 / `git revert`，**不写 `.backup` 文件**（`verify:artifacts` 与 `scope:check` 都会抓）。

### 7.2 基线快照（每个里程碑重采样）

见 Step 0 的 7 份文件。核心思想：**红名单是数据，不是记忆**。

- 测试基线用「文件 + 用例名」集合，不用「全绿/全红」布尔；
- 每次改动后只比较集合是否**扩大**；
- 已知红变绿要在同一提交里缩小基线并说明（不能悄悄变绿）。

### 7.3 按域读契约（开工前必读清单）

| 改动面 | 必读 |
|---|---|
| 子代理转录/大窗/任务书 | `docs/agents/engine.md` 契约 150/154/189/212/225/305/343/355/363/371/440/442 |
| 消息流/贴底/折叠 | `docs/agents/ui.md` 契约 221/277/290/445/453/466；`docs/agents/engine.md` 契约 29 |
| 共享层 | `docs/agents/process.md` 契约 202/203/204/205/206/344/417/448/452/455 |
| 赛马 | `docs/agents/race.md` 契约 95 |
| 移动 | `docs/agents/mobile.md` 契约 241/315/375/381 |
| 会话/消息库 | `docs/agents/session.md` 契约 210/432/433/434/451 |

> 代码里引用契约一律写「契约 N + 文件:行」，不写「第 N 条」（`AGENTS.md` 索引区第 12 条与 `docs/agents/architecture.md` 第 12 条不是同一件事）。

### 7.4 单一真源操作手册（提取七步）

1. **先写共享实现 + colocated 测试**（shared 纯函数 / shared-ui 纯表现）。
2. **同批改全部消费点**（`grep -rn` 列出，逐个切）。
3. **同批删除旧实现**（不是注释、不是保留）。
4. **旧导出点改一行 re-export**（保持公开面，避免 import churn）。
5. **登记**（shared-ui → `scripts/shared-ui-registry.json`；纯逻辑 → `REPEAT_DENYLIST`）。
6. **门禁**（`check-reuse` / `arch-budget` / `tsc` / 定向 vitest）。
7. **收口检查**（`--dupes` + `--parity` + 全仓 grep 符号名）。

**禁止的半迁移形态**（契约 202 实证）：
- 同一文件里 `import { X }` 与内联旧写法并存；
- 共享件已建、旧实现留在第三个文件（R7 扫不到）；
- 包装器 `export const 公开名 = 旧实现`（R7-W 的 `publicExports` 会抓）；
- `export *` 兜底（不提供别名/default，不能用来放行）。

### 7.5 公共 API 稳定策略

- 所有搬移采用 **facade 模式**：新文件实现 + 旧文件一行 `export { X } from './新路径'`。
- 测试直接 import 的名字（§4.5）一律保留；`vi.mock('./SubagentTranscript')` 的约束优先于「更干净的依赖」。
- 类型只做**放宽**（如 `ToolLine` 接受结构化 `FlowTool`），不做 `as any` / `@ts-ignore`。
- 默认导出（`MessageItem`、`MessageList`、`ExecTranscriptModalHost`）签名不变。

### 7.6 每步门禁矩阵

| 改动类型 | 必跑 |
|---|---|
| 任意 `src/renderer` / `src/shared` | `npx tsc -p tsconfig.web.json --composite false` + `node scripts/check-reuse.mjs` |
| 任意 `mobile/src` | `npx tsc -p mobile/tsconfig.json` + `node scripts/check-reuse.mjs` |
| 新增/改 shared-ui | `npx vitest run src/shared-ui` + `node scripts/check-reuse.mjs --selftest`（改了 registry/判据时） |
| 新增/改 shared 纯逻辑 | `npx vitest run <该模块>.test.ts` + `npx vitest run src/shared --coverage`（确认 94.16% 不降） |
| 动 `MessageItem` / `MessageList` / `SubagentTranscript` | `node scripts/arch-budget-guard.mjs` + 对应锚点测试 |
| 动样式/DOM | `node scripts/ui-guard.mjs` + `node scripts/airspace-guard.mjs` |
| 动 i18n | `npx vitest run test/i18nParity.test.ts` |
| 动契约 docs | `node scripts/agents-md.mjs sync` + `check` |
| 改门禁脚本本身 | 对应 `--selftest` + `node scripts/run-gates.mjs --selftest` |

### 7.7 多路审核机制

本设计的来源是五路独立审计 + 架构师抽查。落地时每步保留同样的**三视角对抗**：

1. **事实核验视角**：每个断言（文件存在、行号、行数、导出名）必须有一条命令证据；不接受「方案里说已完成」。
2. **契约冲突视角**：任何「统一/简化」先问「哪条契约要求它必须不同」；305/343/221 是历史高发区。
3. **验收缺口视角**：每个改动必须能回答「哪条命令变红说明我改坏了」；不能红的改动视为未验证。

**AI 自审清单（每步提交前）**：
- [ ] 新增文件是否已登记（shared-ui / denylist）？
- [ ] 旧实现是否已删除（`grep -rn` 符号名 = 1 处定义）？
- [ ] 是否有第二份常量（窗口/阈值/状态词）？
- [ ] 是否新增了 store/host/portal 依赖到内核？
- [ ] 测试是否能红（改坏一次验证过）？
- [ ] `data-*` / `aria-*` / i18n 键是否逐字保留？

### 7.8 基线红名单对比（脚本化）

```bash
# 记录当前失败用例名（JSON reporter 更稳）
npx vitest run <14 files> --reporter=json --outputFile=.dev/refactor-baseline/after.json
node -e "
const r=require('./.dev/refactor-baseline/after.json');
const bad=r.testResults.flatMap(f=>f.assertionResults.filter(a=>a.status==='failed').map(a=>f.name+' :: '+a.fullName));
console.log(bad.join('\n')); console.log('FAILED_COUNT='+bad.length);
"
```

判定：`FAILED_COUNT === 4` 且 4 条 `fullName` 与基线完全一致 → 通过；否则停。

### 7.9 回滚策略

| 层级 | 手段 |
|---|---|
| 单步 | `git revert <commit>`（一步一提交） |
| 整条主线 | 删除 worktree：`git worktree remove ../cyberslots-refactor`（分支保留） |
| 共享件已合入但下游未接 | 保留共享件 + 恢复旧实现会造半迁移 → **禁止**；只能整批回滚该步 |
| 数据层误改 | 本次设计不含数据层改动；若发生，立即 revert 并跑 `test/engineParity.test.ts` |

### 7.10 完成定义（AGENTS 原文口径）

- **验收先行**：每步开工前写「点哪里、看到什么、期望什么」（见 §8.1）。
- **实测分级**：本会话无真机/像素对比能力 → 一律标注「待用户实测」，给最小复现；**禁止**以 typecheck/单测自证完成。
- **证据三件套**：①验收证据或「待用户实测」声明；②改动清单 ⊆ 允许面（`scope:check`）；③检查结果绑定**终态变更**（最后一笔改完后再跑）。
- **文档时机**：用户未明确要求 → 不写 `docs/`、不更新 `AGENTS.md`；需要新增契约走 `docs/agents/<域>.md` + `node scripts/agents-md.mjs sync`。

---

## 8. 验收

### 8.1 用户视角验收步骤（点哪里 / 看到什么 / 期望什么）

| # | 操作 | 期望 |
|---|---|---|
| U1 | 打开一个有子代理卡的会话 → 展开卡片 | 任务书气泡在最上（`st-prompt`）、工具行/思考行/正文左缘一致（现状 22px）、`Worked for` 行与分隔线位置不变 |
| U2 | 子代理运行中点卡上 ⤢ | 大窗打开，header 显示「运行中」徽标；内容只读；后台运行时有「停止」 |
| U3 | 等子代理完成 | 大窗**不自动关闭**；徽标变「完成」；卡片折进 `Worked for` 但大窗仍可读 |
| U4 | ✕ / Esc / 点遮罩 | 关窗；再点 ⤢ 能重新打开（终态内容仍在） |
| U5 | 主对话跑一个回合 | 结束后出现 `Worked for` 一行；点开逐层展开；活动组摘要仍是英文（`Ran N commands` / `Explored N files`）；`Working…` 不与进行态重复 |
| U6 | 主对话上翻后继续流式 | 不被拽回底部；回到底部后恢复跟随（契约 221 三道闸） |
| U7 | 赛马泳道查看选手执行过程 | 与主对话同款渲染；底部留白 `pb-6`；不显示回合统计行 |
| U8 | 手机打开子代理抽屉 | 任务书首屏可见且置顶；窗口 120/240/…；「显示更早」按钮；长正文默认收起；回到底部 FAB 存在 |
| U9 | 手机赛马抽屉 | 同一条 `StreamItems` 管线；`Worked for` 折叠；统计行被过滤 |
| U10 | 双端对比星轨/思考窗/用量行 | 视觉一致（星轨 3 颗星、思考窗贴底+羽化、用量行同格式） |

### 8.2 机器验收清单（收尾）

- [ ] 14 个锚点测试：失败集合 = 基线 4 条（同名），无新增
- [ ] `npx tsc -p tsconfig.web.json --composite false` 0 错误
- [ ] `npx tsc -p mobile/tsconfig.json` 0 错误
- [ ] `node scripts/check-reuse.mjs` 绿；新共享件全部在册
- [ ] `node scripts/check-reuse.mjs --selftest` 绿（改过 registry/判据时）
- [ ] `node scripts/arch-budget-guard.mjs` 无新增违规；降额已 `lower`
- [ ] `node scripts/hooks-guard.mjs` / `ui-guard` / `airspace-guard` 绿
- [ ] `npx vitest run src/shared-ui --coverage`：`src/shared-ui` 100%
- [ ] `npm run scope:check` 绿
- [ ] `git diff --color-moved=plain` 确认搬移行未被改写
- [ ] 报告注明「只跑定向，未跑全量」（契约 417）

### 8.3 待用户实测（本会话无法完成）

- 桌面 1280px 下 U1-U7 的像素级对齐（尤其 305 的左缘）；
- 移动 360px 下 U8-U10 的真机手感（贴底打断、抽屉手势）；
- 双端星轨动效与思考窗羽化的视觉一致性。

---

## 9. 附录

### A. 命令速查

```bash
# 类型
npx tsc --noEmit -p tsconfig.web.json --composite false
npx tsc --noEmit -p mobile/tsconfig.json

# 门禁（拆分版；干净分支可直接 npm run typecheck:web）
node scripts/hooks-guard.mjs
node scripts/airspace-guard.mjs
node scripts/check-reuse.mjs
node scripts/check-reuse.mjs --dupes
node scripts/check-reuse.mjs --parity
node scripts/check-reuse.mjs --selftest
node scripts/ui-guard.mjs
node scripts/arch-budget-guard.mjs
node scripts/arch-budget-guard.mjs --report
node scripts/agents-md.mjs check
node scripts/notes-guard.mjs
node scripts/test-policy-guard.mjs

# 改动面
node scripts/scope-guard.mjs --init
npm run scope:check

# 测试（定向）
npx vitest run <file...>
npx vitest run src/shared-ui
npx vitest run src/shared --coverage
```

### B. 证据索引（本设计引用的关键位置）

- `docs/architecture-refactor-plan.md:37-52,71-80`（虚构的 Phase 1）
- `src/renderer/src/components/MessageItem.tsx:115`（import SubagentTranscript）、`:463 MdCode`、`:796 UserBubble`、`:1447 Collapsible`、`:1470 RowIconSlot`、`:1489 ThinkingBlock`、`:1709 ToolCallItem`、`:1745 ToolLine`、`:1817 SnapshotRun`、`:1975 TaskCard`、`:2344 WorkflowCard`、`:3188 ShellCard`
- `src/renderer/src/components/SubagentTranscript.tsx:38`（import MessageItem）、`:56-69 asToolCall`、`:90/94`（常量别名）、`:160-190 TailWindowed`、`:197-199 MarkdownBody`、`:204-217 LongBodyText`、`:231-263 WorkedRow`、`:268-282 NoticeLine`、`:284-349 TranscriptItem`、`:352-370 RowLine/EntryLine`、`:373-386 buildTranscriptItems`、`:389-490 Body`、`:447-450 useStickToBottom`、`:499-537 SubagentSection`、`:549-565 SubagentStats`、`:568-627 SubagentTranscript`、`:637-659 AgentStateBadge`、`:666-774 Modal`
- `src/renderer/src/components/MessageList.tsx:26`（import MessageItem）、`:61-72`（key helpers）、`:157-160`（fold）、`:222`（host）、`:236-309 WorkedFor`、`:322-408 ToolGroup`、`:431-458 CollapsedRow`、`:473-581 ActivityWindow`、`:669-708 ThinkingReveal`、`:713-770 ToolSummary`、`:780-790 ActivityIndicator`
- `src/renderer/src/components/ExecTranscriptModalHost.tsx:42-58 cardState`、`:287-290`（摘要门控）
- `src/renderer/src/components/MdRender.tsx:1-30`（唯一壳自述）
- `src/renderer/src/hooks/useStickToBottom.ts:99-102`（签名）、`:136-`（三道闸）
- `mobile/src/components/StreamItems.tsx:75-211`；`StreamPane.tsx:12-208`；`TailWindow.tsx:28-64`；`TurnParts.tsx:244-275,360-452,1687-1703,3269,3364`；`SubagentTranscript.tsx:58-140`
- `src/shared/subagentTranscript.ts:108/137/143/193/268/578`；`turnFold.ts:157/232`；`toolPresentation.ts:94`
- `scripts/check-reuse.mjs:395-469`（R7 说明）、`:470-522`（registry/预算）、`:351-355`（MD_SHELL_FILES）
- `scripts/shared-ui-registry.json`（5 个在册）
- `scripts/arch-budget-baseline.json`（MessageItem 677/720/177785）
- `scripts/arch-budget-guard.mjs:105-107`（policy）、`:568-606`（history 重放）
- `test/engineParity.guard.ts:718-728`（RENDER_WINDOW_CONSUMERS）
- `scripts/coverage-baseline.json:23-28`（shared-ui 100%）
- `docs/agents/engine.md:104`（305）、`:133`（343）、`:35`（189）
- `docs/agents/ui.md:349`（221）、`:375`（277）、`:447`（466）
- `docs/agents/process.md:23`（202）、`:25`（203）、`:27`（204）、`:29`（205）、`:57`（417）、`:63`（455）

### C. 原方案逐条处置

| 原方案条目 | 处置 |
|---|---|
| 问题意识（三处渲染各自演进） | **保留**（改写为「桌面两套壳 + 双端同构叶子」） |
| 小步可回滚 / 先声明 scope | **保留** |
| `core/message/` 目录与 5 个「已完成」文件 | **删除**（虚构） |
| `MdRender` 搬 core | **删除**（R4/277） |
| `TailWindow` / `StreamPane` / `motionTokens` 新建 | **删除**（已有唯一实现） |
| Phase 2 `TaskTranscript` / `toCoreMessage` | **删除**（丢字段，违 150/189/225/442） |
| Phase 3 统一转录引擎 | **改写**为「桌面 stream 内核 + 共享叶子」 |
| Phase 4 RaceLane 抽象 | **删除**（无收益，RaceLane 已复用） |
| `WorkflowCard.tsx` / `WorkflowAgentTranscript` | **删除**（文件不存在；无独立转录） |
| Phase 5 `npm test <filter>` / 视觉回归表 | **改写**为定向 `npx vitest run` + 用户视角验收 |
| Phase 6 `scope-guard.json` | **删除**（虚构 schema） |
| 「增强 check-reuse 加 checkNoCyclicImport」 | **删除**（R7-D 已覆盖方向倒置；新增判据需按 205 拆模块） |
| 收益量化表 | **删除**，改可测指标（arch-budget 读数 / 失败集合 / `--dupes` 清单） |
| 全部「✅已完成」 | **删除** |
| `AGENTS.md 第 12 条` | **改为**「契约 12（`docs/agents/architecture.md:12`）」 |

### D. 术语

- **壳（shell）**：持有 store / 生命周期 / 滚动 / 宿主的端内组件。
- **内核（kernel）**：`stream/` 下的无状态展示件，只接 props 与插槽。
- **叶子（leaf）**：原子展示件（行图标槽、星轨、思考视窗）。
- **收口（收尾）**：提取后删除全部旧实现并 grep 确认（契约 202）。
- **known-red**：仓库既有失败用例，基线登记、只减不增。

---

## 10. 实施回填（2026-10-23）

### 10.1 实际完成

| 步骤 | 内容 | 提交 |
|---|---|---|
| S1 | `src/shared/streamItems.ts` 移动管线纯逻辑下沉 | `1dea0662` |
| S2 | `tailWindowStart` 窗口起点算法单源 | `cd5787a5` |
| S3 | `agentStateOfToolStatus` + `shouldRenderSubagentResult` 单源 | `b3949235` |
| S4 | shared-ui `RowIconSlot` | `633080ee` |
| S5 | shared-ui `AgentOrbitRing`（含 R19 补接 WorkflowRail / SessionCard 变体） | `a5a6e21f` + `ec79d504` |
| S6 | shared-ui `ThinkingRevealWindow` | `f5715f27` |
| S7 | shared-ui `SubagentStatsView` | `92b755a6` |
| S8 | 桌面 `stream/TailWindowed` | `ea17d3f7` |
| S9 | 桌面 `stream/ToolRow` + 内核依赖守卫 | `0ef97b2d` |
| S10 | 桌面 `stream/WorkedRow`（padStart 显式） | `0a52d9fe` |
| S11 | 桌面 `stream/ActivityGroupSummary` | `2aa71c2a` |
| S12 | 桌面 `stream/AgentStateBadge` | `0f91ba5c` |
| S13 | 桌面 `stream/TranscriptItem` + `TranscriptPane` | `760e57e1` |
| S14(A6) | shared-ui `SubagentResultSectionView` | `3495e71f` |
| S15 | `stream/leaves/*` 六个叶子搬出（环破一半） | `86d004bd` |
| S16 | `WorkflowCard` 搬出 MessageItem（组件层） | `a0ab0a54` |
| S17 | 跨端语义 parity + 全量验收 | `f22f3ab7` |
| 审核修复 | engineParity 接线 + AgentOrbitRing 变体 + 守卫收窄 | `ec79d504` |
| R18 | `UserBubble` / `MdCode` 抽为 `stream/leaves/*`（彻底破环） | `a1108849` |

### 10.2 量化结果

- `MessageItem.tsx`：3386 行 → 1632 行（-51.8%）；`SubagentTranscript.tsx`：772 行 → 321 行（-58.4%）；`mobile/TurnParts.tsx`：3630 行 → 3442 行（-5.2%）。
- 新增 shared-ui 共享件 5 个（RowIconSlot / AgentOrbitRing / ThinkingRevealWindow / SubagentStatsView / SubagentResultSectionView），全部有 colocated 测试，`src/shared-ui` statements 覆盖率 100%。
- 14 个锚点测试：**224 条全绿（0 failed）**；原 4 条契约 305 known-red 已随裁决落地转绿。
- `tsc` 双端 0 错误；`check-reuse` 绿；`engineParity` 23/23 绿；`arch-budget` 23 条 vs 基线 25 条（0 新增，2 条消失）。

### 10.3 已知债 / 未完成

1. ~~契约 305 四方冲突~~ **已解决（2026-10-23）**：按 2026-10-07 用户截图裁决统一为「三线同轴 0 起排」——源码删除 `pl-[22px]`、`WorkedRow.padStart` 移除、`docs/agents/engine.md` 契约 305 改写并 `agents-md sync`；4 条 known-red 全部转绿（33/33）。
2. ~~`MessageItem ↔ SubagentTranscript` ESM 环~~ **已解决（2026-10-23，R18 `a1108849`）**：`UserBubble` / `MdCode` 抽为 `stream/leaves/*`，`SubagentTranscript` 零 `./MessageItem` 依赖；MessageItem 降至 1632 行。
3. `arch-budget` 基线未收紧（工具拒绝整次更新，因仓库既有 25 条他人违规）；MessageItem 已落入政策上限（≤400/2000/200KB），但仍按旧基线 680/776/181746 记账，棘轮留回涨空间。
4. A5 `ThinkingBlockView`：**决定保留端内分叉**（默认展开策略 / chevron 可见性 / 时长格式 / 字号 / 触觉 5 项行为差异），不做共享；按设计 §4.2 的「非逐字同构」登记理由，避免为共用而共用。
5. ~~卡面结果摘要门控内联~~ **已解决（2026-10-23）**：`MessageItem` / `TurnParts` 卡面统一调用 `shouldRenderSubagentResult`，删除 `receiptRowHidden` / `summaryRedundant` 内联组合。
6. `test/` 不在 tsconfig include 面内；新增门禁测试由 vitest 运行，类型检查缺口登记为后续任务。
7. 未跑全量、未做真机/像素验收；U1-U10 待用户实测。
