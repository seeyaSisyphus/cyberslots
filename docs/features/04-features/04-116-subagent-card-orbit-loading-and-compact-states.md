# 4.116 子代理任务卡星环公转 Loading 与极简紧凑状态重塑

> 状态：✅ 已上线 · 2026-08-29
> 涉及端：移动端（`mobile/`）+ 桌面端渲染层（`src/renderer/src/`）
> 影响范围：子代理任务卡（`TaskCard`）、工具明细渲染、品牌星环动效体系

---

## 1. 背景与用户诉求

在多智能体协同（如 omp 的 `task` 子代理、kimi 的 KAP subagent、claude Code Task 等）场景下，主会话会生成子代理任务卡（`TaskCard`）以追踪各子任务的运行状态与结论。
用户在手机端（`mobile/`）与桌面端实际操作中反馈了以下体验与排版痛点：
1. **横向空间狭窄与标题严重截断**：手机端内容区宽度有限（~300px），卡片右侧此前堆叠了 `Delegating`（~60px）、模型标签 `[k3-256k]`、免审批标签（`⚡ 已自动审批`）与展开箭头，导致任务标题被严重压缩截断为 `...`，无法看清子代理正在做什么；
2. **状态词冗余与中英割裂**：`Delegating` 属于生硬的英文工程词，对普通用户认知负担大；且卡片本身已处于发光扫描态，再加上文字纯属信息冗余；
3. **免审批标签噪音**：子代理卡片常驻「免审批 / 已自动审批」标签，在现代交互中属于多余的信息噪音，用户明确提出双端均无需展示；
4. **完成态生硬**：正常执行完毕后显示生硬的 `Done` 文字，不仅侵占排版，也未将视觉重心导向子代理的核心产出与结论。

---

## 2. 根因分析

- **移动端与桌面端子代理卡片沿用了早期冗余状态标签设计**：未遵循「状态视觉化 + 空间留给核心标题 + 无消息即好消息（正常完成静默收敛）」的现代交互设计原则；
- **品牌动效符号未贯通**：首页 `SessionCard` 已具备高质感的「金色引力星轨 + 3 颗错峰脉冲星芒公转绕转（`engine-orbit-ring` + `brand-sparkle`）」超级符号，但对话流内的子代理卡片仍在左侧裸放单调的静态 Bot 图标。

---

## 3. 架构设计与落地细节

### 3.1 执行态：去 `Delegating`，动效左移赋能（星环公转）
- **彻底移除 `Delegating` 文本**：右侧不再渲染任何进行中文本，为任务标题一次性释放 **50~60px** 宝贵宽度，消除标题截断；
- **左侧微型星环公转 Loading（双端同构）**：
  - 左侧采用 `24px` 紧凑圆底（`bg-accent/10 text-accent`）；
  - `active`（`in_progress` / `pending`）时，挂载 `32px × 32px` SVG 轨道：
    - 半径 `R = 14px` 的金色虚线引力星轨（`stroke="var(--accent)" strokeWidth="0.75" strokeDasharray="1.5 2.5"`）；
    - 3 颗四角星芒（`starPath` 凹菱形算法：12 点 `r=2.6`、4 点 `r=2.0`、8 点 `r=1.6`）以 `16px 16px` 为中心在 `engine-orbit-ring` 下执行 3.2s 顺时针旋转，各星芒错开 0.4s 相位脉冲闪烁（`brand-sparkle`）；
  - 桌面端在 `src/renderer/src/styles/index.css` 补齐 `@keyframes engine-orbit-rotate` 与 `.engine-orbit-ring` 规则，保持全端体验统一。

### 3.2 彻底移除「免审批」标签（双端同步）
- **移动端（`mobile/src/components/TurnParts.tsx`）**：移除 `{taskView?.autoApproved && ...}`；
- **桌面端（`src/renderer/src/components/MessageItem.tsx`）**：移除 `{c?.autoApproved && ...}` 徽标及 Tooltip 提示，彻底消除视觉噪音。

### 3.3 完成态：轻量收敛（去 `Done`）与产出前置
- **去 `Done` 标签**：正常执行完毕后，星环停转、卡片恢复纤细边框与中性浅底 Bot 图标，右侧不展示 `Done`，空间最大化留给标题与模型；
- **异常明确提示**：失败时显式标红 `Failed`、取消时标灰 `Canceled`；
- **展开态结论前置**：点击整卡展开（`Collapsible`），首位呈现「三维性能指标（耗时/token/工具数）」与「结论摘要（Summary）」，下方收纳工具调用流与详细日志。

---

## 4. 改动模块与关键文件清单

| 文件 | 改动说明 |
| :--- | :--- |
| `mobile/src/components/TurnParts.tsx` | 移动端 `TaskCard` 重构：内联 `starPath` + 左侧星环公转 Loading + 彻底移除 `Delegating`/`Done`/`autoApproved` 渲染 |
| `src/renderer/src/components/MessageItem.tsx` | 桌面端 `TaskCard` 重构：内联 `starPath` + 左侧星环公转 Loading + 彻底移除 `Delegating`/`Done`/`autoApproved` 渲染 |
| `src/renderer/src/styles/index.css` | 补齐 `@keyframes engine-orbit-rotate` 与 `.engine-orbit-ring` 轨道旋转关键帧规则 |

---

## 5. 状态对照表

| 状态 | 外框与底衬 | 左侧图标 | 标题行与右侧区 |
| :--- | :--- | :--- | :--- |
| **执行中** *(Active)* | 金色微弱描边 + 扫描线 (`card-sweep`) | **Bot 圆片 + 三星芒金色公转星环** | 宽标题（撑满） + `[模型]` + `>` *(去 Delegating)* |
| **正常完成** *(Done)* | 中性纤细描边 + 浅底 | 静态中性 Bot 圆片（浅灰底） | 宽标题 + `[模型]` + `>` *(去 Done，无消息即好消息)* |
| **执行失败** *(Failed)* | 红色微弱描边 | 静态淡红底 Bot 圆片（`text-err`） | 宽标题 + `[模型]` + **`Failed`（红字）** + `>` |
| **已取消** *(Canceled)* | 极淡中性描边 | 静态淡灰底 Bot 圆片 | 宽标题 + `[模型]` + `Canceled` + `>` |

---

## 6. 验证结果

- **类型检查**：桌面 Node + Web 双配置类型检查通过（`npm run typecheck` 0 错误）；
- **移动端构建**：`mobile/` 生产构建与资产生成通过（`npm --prefix mobile run build`）；
- **单元测试**：全工程 142 个测试套件、1317 项单测全部 100% PASS。
