# 4.31 AI 回答代码块一键复制（语言标签 + 复制按钮，2026-08-12）

- **定位**：AI 回答正文里的 markdown 围栏代码块（bash / sh / powershell / json / diff 等语言）顶部新增**语言标签 + 一键复制按钮**——此前回答里的命令/配置只能手动框选复制，多行命令易漏行，属「回答可操作性」功能设计遗漏收口（用户反馈：AI 回答的 bash 命令内容需要复制按钮一键复制）
- **行为**：
  - 所有经 ReactMarkdown 渲染的围栏代码块统一带头部：左侧 mono 语言名（从 `language-*` className 提取，无语言标记时显示「代码」），右上角复制图标
  - 点击复制按钮 = `navigator.clipboard.writeText(pre.textContent)` 复制**代码纯文本**（不带走头部/标签；对语法高亮后的 DOM 同样成立），成功 1.5s 内图标变对勾（已复制）后复位
  - 行内代码不受影响：仍走既有路径 chip（FileChip）/ 默认胶囊渲染
- **覆盖面（2026-08-12 最新代码核对）**：`MessageItem.tsx` 三处 ReactMarkdown（主聊天 text 消息、Plan 卡片内预览、Plan 卡片弹窗预览）+ `PlanDocPanel.tsx`（右侧 Plan 文档预览）+ `race/RaceView.tsx`（赛马审计失败报告正文）——侧边聊天复用 MessageItem 渲染链同步生效；其余 md 渲染面（ArtifactsPreview / ArtifactZoom / JudgePanel / FilePreview）未接入 `pre` 覆写，代码块仍为默认样式
- **实现**：新增 `src/renderer/src/components/MdCodeBlock.tsx`（导出 `MdPre` = ReactMarkdown v9 的 `pre` 覆写；语言提取兼容 code 被业务组件覆写的情况——不按元素类型找子节点，统一从子元素 `language-` className 取）；样式 `index.css` 的 `.md-code-block`（头部边框与 pre 底部圆角无缝衔接，覆盖默认 `.md-body pre` 的外边距/圆角）；i18n 新增 `copyCode`（复制代码 / Copy code）与 `codeBlock`（代码 / Code）
- **验证**：`npm run typecheck` + `npm run build` 通过

> [← 返回总览](../index.md)
