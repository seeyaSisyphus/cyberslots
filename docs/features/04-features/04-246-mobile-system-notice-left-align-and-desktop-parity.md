# 4.246 移动端系统公告左对齐与桌面端同构收口（2026-09-18）

## 1. 背景与用户反馈

用户在对比桌面端与手机端界面时提出明确收口反馈：
> 「后台任务已完成的文字桌面端是显示在左侧的，手机端也要一样。」

经排查，桌面端（`MessageItem.tsx`）与手机端（`MessageBubble.tsx`）在处理会话消息流中的系统提示（`kind: 'system'`，如后台任务执行完成公告「后台任务已完成，结果将在本轮结束后自动接续。」或 Goal 完成公告）时存在设计分歧：
* **桌面端**：普通系统提示采用安静的左对齐小字提示行（`whitespace-pre-wrap text-[11.5px] leading-5 text-ink-faint`），无额外符号修饰且不居中，仅在遇到以 `⇄` 开头的引擎切换提示时渲染带两侧细线的居中横线分割线；
* **手机端**：早期在 `MessageBubble.tsx` 中将所有系统消息粗暴包裹了前后的中文破折号 `— ... —`，并添加了 `text-center` 居中样式，导致后台任务完成提示突兀地居中悬浮在消息流中间。

本项变更属于**跨端交互与视觉规范未对齐引发的功能设计遗漏与双端同构收口**。

---

## 2. 核心改进

### 2.1 普通系统消息左对齐与去符号修饰
* **移除居中与破折号**：彻底移除 `text-center` 与 `— ... —` 字符包裹，恢复文本原貌；
* **左对齐小字同构**：样式对齐桌面端，声明 `whitespace-pre-wrap text-[11.5px] leading-5 text-ink-faint min-w-0 max-w-full [overflow-wrap:anywhere] break-words`，与上下方的命令卡片/工具行左边缘天然贯通对齐；
* **防溢出与断行保持**：保留 `overflowWrap: 'anywhere'` 与 `wordBreak: 'break-word'` 防撑破样式，兼顾长文本系统通知的优雅换行。

### 2.2 引擎切换 `⇄` 居中横线分割线分流
* **结构分流**：对 `msg.text.startsWith('⇄')` 的消息独立分支，采用 `flex items-center gap-3 py-1 text-[11px] text-ink-faint`；
* **两侧细线对齐**：左右各放置一条 `<span className="h-px flex-1 bg-line" />` 分割线，中间呈现切换文本，与桌面端视觉体验完全一致。

---

## 3. 涉及文件清单

* `mobile/src/components/MessageBubble.tsx`：重构 `kind: 'system'` 渲染分支，普通系统消息左对齐无破折号修饰，`⇄` 引擎切换渲染居中横线分割线。
* `mobile/src/components/MessageBubble.overflow.test.tsx`：更新单测，分别断言普通系统消息（后台任务完成通知）左对齐且无破折号、引擎切换消息渲染居中横线分割线。
* `AGENTS.md`：沉淀契约 193 规范。

---

## 4. 验证与质量保证

1. **自动化单元测试**：
   * `npx vitest run mobile/src/components/MessageBubble.overflow.test.tsx` 3 项用例 100% 通过（3/3 PASS）；
   * `npx vitest run mobile/src/components/MessageBubble` 相关 15 个测试文件 49 项用例全部通过（15/15 PASS）。
2. **静态类型与代码架构守卫**：
   * `npm run typecheck`（Node + Web 双配置 + hooks-guard 静态守卫 + check-reuse 纯净性检查）全绿通过；
   * `npm run build:mobile` 打包构建成功。

---

> [← 返回总览](../index.md)
