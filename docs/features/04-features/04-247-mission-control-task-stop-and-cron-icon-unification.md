# 4.247 总控台任务终止图标与自动任务暂停图标收归 OctagonX 统一体系（2026-09-18）

## 1. 背景与用户反馈

用户在总控台（Mission Control）使用过程中，对比执行中会话卡片与上方自动任务（CronStrip）的操作按钮时提出明确收口要求：
> 「这总控台的任务终止图标和定时任务的终止图标不一样，以哪个为准，统一起来。」

经排查确认，总控台内部在任务停止与自动任务暂停的交互表达上存在历史遗留的分裂：
* **会话卡片终止按钮**：总控台「⚡ 执行中」列中的会话卡片（`SessionCard.tsx`）在右上角悬浮操作胶囊中提供会话中止按钮，严格采用八角停标 `<OctagonX size={13} />`，鼠标悬浮提示「停止」，悬浮时即时呈现警示红底与红字（`hover:bg-err/15 hover:text-err`），且列头「全部停止」按钮同构采用 `<OctagonX size={11} />`；
* **自动任务暂停按钮**：总控台顶部的自动任务临近执行行（`CronStrip` 的 `CronRow`）在此前孤立使用了硬件电源开关键 `<Power size={11} className="-translate-y-[1px]" />`，鼠标悬浮提示「暂停任务」，且常态呈现为常亮绿色（`text-ok hover:text-warn`），在视觉上极易被用户误读为通电状态指示灯，且与同行的 Search、Play 等弱灰图标及下方的任务停止按钮产生严重视觉与心智割裂。

本项变更属于**操作隐喻割裂与交互规范未对齐引发的功能设计遗漏与视觉同构收口**。

---

## 2. 核心改进

### 2.1 以 OctagonX 为权威规范全链路收敛
* **权威契约继承**：遵循 `AGENTS.md` 第 135 条强制契约（「中止按钮必须采用八角停标（`OctagonX`，与顶部全部停止同构，严禁无语义方框）」），全面废除孤立的 `Power` 关机符号，确立 `OctagonX`（八角停标）为总控台全场景通用的任务停止/暂停权威图标；
* **语义高度契合**：`OctagonX` 源自国际通用交通 STOP 标志，停止、终止与阻断调度语义明确清晰，杜绝电源键带来的硬件关机或重启歧义。

### 2.2 自动任务行 CronRow 按钮重构
* **图标替换**：将 `CronRow` 暂停/停用任务按钮图标由 `<Power size={11} className="-translate-y-[1px]" />` 替换为标准 `<OctagonX size={11} />`，彻底消除全应用中唯一的 `Power` 图标孤立引用；
* **样式与反馈同构**：静息态由原先突兀的绿色（`text-ok`）收拢为中性弱墨色 `text-ink-faint`，与同行的 `Search`、`Play` 按钮保持低调一致；鼠标悬停时即时点亮警示红 `hover:bg-err/15 hover:text-err`，与 `SessionCard` 的停止按钮及顶栏全部停止按钮达成 100% 视觉与交互同构；
* **消除偏心补丁**：`OctagonX` 本身在 24×24 视口内上下左右完全对称，在容器 `self-center` 下天然对齐，彻底清除了旧版 `Power` 图标因底部弧线偏重而追加的 `-translate-y-[1px]` 偏心补偿。

---

## 3. 涉及文件清单

* `src/renderer/src/components/mission/MissionControl.tsx`：移除 `Power` 导入，`CronRow` 操作按钮重构为 `<OctagonX size={11} />`，样式统一为 `text-ink-faint transition hover:bg-err/15 hover:text-err`，更新行内混排对齐注释；
* `AGENTS.md`：更新第 9 条与第 135 条，固化总控台自动任务与会话卡片统一收归 `OctagonX` 的设计契约。

---

## 4. 验证与质量保证

1. **自动化单元测试**：
   * `npx vitest run src/renderer/src/components/mission` 9 个测试文件、69 项单元测试全量通过（9/9 PASS）。
2. **静态类型与代码架构守卫**：
   * `npm run typecheck`（Node + Web 双配置 + hooks-guard 静态守卫 + check-reuse 纯净性检查）零错误通过。

---

> [← 返回总览](../index.md)
