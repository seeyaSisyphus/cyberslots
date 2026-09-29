# 4.282 子代理卡 TaskCard 展开内容底部留白与双端内边距规范对齐

> 对应源码：`mobile/src/components/TurnParts.tsx`、`src/renderer/src/components/MessageItem.tsx`、`mobile/src/components/TurnParts.taskCard.test.tsx`、`src/renderer/src/components/MessageItem.taskSummary.test.tsx`、`AGENTS.md`（契约 266）

---

### 一、 用户诉求与设计根因分析

用户在移动端使用多引擎子代理协同过程中，遇到子代理任务卡展开内容贴死底边的问题，附手机端实拍截图反馈：
- **用户实拍反馈**：“subagent卡底部没有padding吗？内容都紧挨着底边了，两端检查”（截图显示：移动端会话流中展开的子代理任务卡内部，顶部为卡头与正在执行的 grep 进度行，下方紧接着任务书正文气泡与「∨ 展开」按钮，气泡灰色圆角底边与外层卡片白色底边框完全重合紧贴，底留白为 0px，视觉极度逼仄与粗糙）。

**判据：功能设计遗漏与双端布局规范收口（展开容器底衬内边距缺失与状态分支留白收口）**。

#### 1. 移动端为什么会出现「内容紧挨底边、0 padding」？
1. **历史重构遗落内边距**：此前在对子代理任务卡进行分隔线收敛重构时，为避免内部 `stats` 与转录容器各自重复画顶部分割线（`border-t`），将公共入口线提升至父容器 `<div className="border-t border-line/60 bg-bg-canvas/30">`，但**完全遗漏了底部内边距 `pb` 的声明**；
2. **滚动视口与卡片底边物理重合**：当卡片内无独立结果摘要段（`SubagentResultSummary`，如进行态 active、无 summary 或结论冗余等绝大多数场景）时，最末尾子元素即为 `<SubagentTranscript />`（内嵌限高 260px 的 `StreamPane` 滚动容器）；因为外层容器 `pb: 0`，滚动盒底边与卡片最外层底边物理重合；
3. **滚动截断吃掉视口内边距**：滚动容器内部虽声明了 `py-3`，但在 CSS 规范下，滚动盒未滚到底时（如任务书置顶 `scrollTop = 0`），视口在 260px 处被 `overflow-y: auto` 强制截断，滚动容器内部末尾的 `padding-bottom` 仅存在于可滚动区域最底端；因此视口当前可见区域底部有效 padding 为 0，导致内部气泡与底边框完全贴死；
4. **单行说明状态分支漏 pb**：`detached`（后台不跟踪）、`bgFallbackSettled`（兜底收敛）、`statsMissing`（用量缺失）及 `taskPromptMissing`（未下发任务书）四处 `<p>` 标签仅声明了 `px-3 pt-2`，完全缺失 `pb`，当卡片仅有这些说明时同样贴死底边。

#### 2. 桌面端排查发现了什么？
桌面端 `SubagentTranscript` 自身容器由于原本声明了 `border-t border-line bg-bg-panel px-3 py-2`，故转录区拥有 8px 外层底衬留白；但在 `MessageItem.tsx` 中：
1. 4 处单行说明 `<p>` 标签同样写成了 `px-3 pt-2`，缺少 `pb`；
2. 任务简要段（`briefOnly && !briefInBubble`）外层容器同样仅为 `px-3 pt-2`，缺乏 `pb`；当卡片进入这些分支时，在桌面端同样会发生内容紧挨底边的问题。

---

### 二、 核心落地细节

#### 1. 移动端过程区容器动态补齐 `pb-2.5`（`TurnParts.tsx`）
在 `TurnParts.tsx` 的 `TaskCard` 展开过程区中，当未渲染自带 `px-3 py-2.5` 的 `SubagentResultSummary` 时，外层容器自动挂载 `pb-2.5`（10px，对齐移动端卡片标准的 10px 底部留白）：
```tsx
{transcript.length > 0 || taskView?.taskPrompt ? (
  <div
    className={`border-t border-line/60 bg-bg-canvas/30 ${
      transcript.length > 0 && summary && !briefOnly && !summaryRedundant ? '' : 'pb-2.5'
    }`}
  >
    {stats && (
      <div className="px-3 pt-2.5">
        <SubagentStats stats={stats} />
      </div>
    )}
    <SubagentTranscript entries={transcript} closed={!active} taskId={msg.id} taskPrompt={taskView?.taskPrompt} taskPromptTruncated={taskView?.taskPromptTruncated} />
    {transcript.length > 0 && summary && !briefOnly && !summaryRedundant && (
      <SubagentResultSummary
        text={summary}
        label={taskView?.receipt ? t('subagentReceipt') : active ? t('subagentBrief') : t('subagentResult')}
      />
    )}
  </div>
) : null}
```
- **有摘要段时**：`SubagentResultSummary` 自身自带 `border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5`，自身提供 10px 底部 padding，外层不重复叠加 `pb-2.5`；
- **无摘要段时（绝大多数场景）**：外层容器提供 `pb-2.5`，使滚动容器下方始终拥有 10px 底衬安全区，彻底根除内容贴死底边缺陷。

#### 2. 移动端单行说明状态分支补齐 `pb-2.5`（`TurnParts.tsx`）
4 处状态提示行统一由 `px-3 pt-2` 升级为 `px-3 pt-2 pb-2.5`：
- `detached` 说明（`subagentDetachedNote`）
- `bgFallbackSettled` 兜底说明（`subagentFallbackSettled`）
- `statsMissing` 用量缺失说明（`subagentStatsUnavailable`）
- `taskPromptMissing` 任务书缺失说明（`subagentTaskPromptMissing`）

#### 3. 桌面端单行说明与任务简要补齐 `py-2`（`MessageItem.tsx`）
桌面端 `MessageItem.tsx` 的 4 处单行说明 `<p>` 与 `briefOnly` 容器由 `pt-2` 统一升级为 `py-2`（上下各 8px 对称，完全对齐桌面卡片 `px-3 py-2` 规范）。

---

### 三、 研发与设计规范沉淀

在根目录 `AGENTS.md` 沉淀第 266 条契约：
- **子代理任务卡展开内容区底部留白（移动端 `pb-2.5` / 桌面端 `py-2`）契约（强制）**：子代理卡（`TaskCard`）展开内容区在任何内容分支下底端必须严格保证拥有规范的底部内边距（移动端 `pb-2.5` 10px，桌面端 `py-2` 8px）；无结果摘要段时过程区容器必须自动补齐底衬留白，严禁滚动视口直切卡片底边框；单行状态提示语必须声明完整上下内边距，严禁仅设 `pt-2` 遗漏底部 padding。

---

### 四、 验证与证据

1. **双端单元测试（`TurnParts.taskCard.test.tsx` & `MessageItem.taskSummary.test.tsx`）**：
   - 移动端增补 3 项测试（无摘要挂载 `pb-2.5`、有摘要不重复叠加、单行提示挂载 `pb-2.5`）；
   - 桌面端增补 2 项测试（单行提示带有 `py-2`、任务简要带有 `py-2`）；
   - 运行 `npx vitest run mobile/src/components/TurnParts.taskCard.test.tsx src/renderer/src/components/MessageItem.taskSummary.test.tsx`：**2 套测试文件 / 68 项用例全部 PASS**。
2. **契约 203 能红反例自检**：
   - 移动端故意移除 `pb-2.5`，单测精准转红（`expected ... to contain 'pb-2.5'`），还原即绿；
   - 桌面端故意将 `py-2` 改回 `pt-2`，单测精准转红（`expected ... to contain 'py-2'`），还原即绿。
3. **门禁校验**：
   - `npm run scope:check`：改动严格收敛在声明范围；
   - `npm run typecheck:mobile`、`npm run typecheck:node`、`npm run typecheck:web`（含 hooks-guard、check-reuse、ui-guard）：全部零错误通过。
