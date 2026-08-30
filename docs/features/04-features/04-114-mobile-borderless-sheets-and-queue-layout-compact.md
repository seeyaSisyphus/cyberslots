# 4.114 移动端全量抽屉去硬线与去嵌套框重构 · 等待发送队列与输入框间距紧凑化 · doc/doc-and-commit 共性规范收敛

## 1. 概述与背景

本模块聚焦移动端（PWA `mobile/`）在**弹层/抽屉去硬线与去生硬嵌套框一体化**、**等待发送队列（TopRail）与输入框垂直间距紧凑化**，以及开发流程中 **`doc` 与 `doc-and-commit` 共性规范写入准则** 的系统性收口与体验优化：

1. **移动端抽屉硬线割裂与嵌套方盒杂乱（功能设计遗漏收口）**：
   - 移动端「确认回退」抽屉（`UndoSheet`）、工作区文件树抽屉（`WorkspaceFilesSheet`）、文件预览（`FilePreviewView`）、变更 diff 视图（`ChangeDiffView`）、工作区切换/调整（`WorkspaceSheet`）、目录浏览（`FolderBrowser`）沿用了桌面端/传统边框盒分割思维；
   - 界面中存在大量生硬的顶底水平分割线（`border-b`/`border-t`/`border: 1px solid var(--line)`），且在次级容器中层层嵌套带实线边框的小方盒（Box-in-Box），在移动端深色黑金底和浅色底上像铁丝一样将视口碎片化，破坏了通透现代的无边框设计语言。
2. **等待发送队列与输入框/消息文字距离过远（体验优化）**：
   - 会话详情页（`SessionPage.tsx`）输入卡片内部 textarea 上方留白过大（`pt-3`）、初始最小高度过高（`72px`）；
   - 等待发送队列（TopRail）头部内边距与条目行高偏大，且外层容器与消息流滚动底距缺乏精细化压实，导致等待发送条与下方输入文字、上方消息内容之间距离过远，显得空旷疏离。
3. **收尾 Skill 共性 Bug / 全局规范沉淀准则缺失（工程规范收口）**：
   - 开发回合收尾 Skill（`doc` 与 `doc-and-commit`）在修 Bug 判据中，缺少对于「具有全局共性/多模块通用约束的代码缺陷与设计收口」如何精简沉淀到 `AGENTS.md` 的明确规则与篇幅约束。

---

## 2. 详细设计与实现

### ① 移动端全量抽屉去硬线与去嵌套框一体化重构

遵循「去硬线、去嵌套框、操作按钮现代化」原则，对移动端全部抽屉与工作区视图进行一体化重构：

- **确认回退抽屉（`UndoSheet.tsx`）**：
  - 彻底移除顶部标题下方的 `border-b` 和底部行动栏上方的 `border-t`；
  - 提问回顾改为轻柔纯净的无边框浅色底衬（`bg-bg-panel rounded-2xl p-3.5`），文字清晰舒展；
  - 说明文字与无文件提示改为直接排版（`text-ink-soft leading-relaxed`），消除大方框套小方盒；
  - 涉及变更的文件列表改为统一的无框圆角列表容器（`bg-bg-panel rounded-2xl`），无内层横向切割线；
  - 取消按钮改为无边框浅色底钮（`bg-bg-panel text-ink`），确认回退采用实色危险大钮，按压统一挂载 `active:scale-[0.98]`。
- **工作区文件树抽屉（`WorkspaceFilesSheet.tsx`）**：
  - 移除详情页与列表页顶栏下方的 `borderBottom: 1px solid var(--line)`；
  - 返回按钮升级为无框微胶囊（`rounded-xl bg-bg-panel px-3 py-1.5`）；
  - 变更列表容器升级为 `bg-bg-panel rounded-2xl` 整体卡片，消除逐项内层实线边框。
- **文件预览视图（`FilePreviewView.tsx`）**：
  - 移除头部文件信息栏下方的 `border-b`，升级为无硬线的纯净排版（`px-4 py-2.5`）。
- **变更 diff 视图（`ChangeDiffView.tsx`）**：
  - 移除头部 diff 统计行下方的 `border-b`，改为纯净排版（`px-4 py-2.5`）。
- **工作区调整抽屉（`WorkspaceSheet.tsx`）**：
  - 移除工作区选择项的 `border: 1px solid var(--line)` 与 `bg-bg-input`，升级为 `rounded-2xl bg-bg-panel p-3` 无框浅色卡片；
  - 信任确认按钮组移除硬边框，改为无边框浅底取消钮（`bg-bg-panel`）与品牌实色大钮。
- **目录浏览器（`FolderBrowser.tsx`）**：
  - 移除头部「选择电脑上的文件夹」下方的 `border-b`；
  - 导航条中的「此电脑」与「上级」按钮升级为无边框浅底圆角微胶囊（`rounded-xl bg-bg-panel`）；
  - 目录网格与列表条目移除外框，统一采用 `bg-bg-panel` 轻柔底衬。

### ② 等待发送队列与输入框间距压缩与排版紧凑化（`SessionPage.tsx`）

- **输入框尺寸与留白压实**：
  - `textarea` 顶部 padding 由 `pt-3` 收敛至 `pt-1.5`；
  - 初始最小高度从 `72px` 优化为 `56px`（恰好容纳 2 行文字），输入单行/双行文字时不再出现上方大片空白。
- **TopRail 等待发送条紧凑化**：
  - Header 头部行内边距由 `py-1.5` 压至 `py-1`；
  - 队列条目行高与 padding 压至 `py-0.5 text-[11.5px] leading-[18px]`；
  - TopRail 外层容器边距由 `pt-1` 压至 `pt-0.5`。
- **消息流滚动底距调优**：
  - 消息滚动容器（`session-scroll`）底部 padding 由 `py-3` 收紧为 `pt-2.5 pb-1`；
  - 消除消息流尾部与等待队列/输入框之间的断层感，保持舒展呼吸的同时让视野更聚焦。

### ③ doc 与 doc-and-commit 共性规范写入准则沉淀

- **更新 Skill 指引（`.agents/skills/doc/SKILL.md` / `.agents/skills/doc-and-commit/SKILL.md`）**：
  - 在工作流「第一步：修 bug 的黄金判据」中补充「共性规范/通用避坑（写进 `AGENTS.md`）」段落：
    > 若所修 bug 或设计收口具有**全局共性 / 多模块通用约束**（如样式去硬线、对齐公理、状态映射规则、高频避坑约定），用**精简准确的 2-3 句话**总结为强制规则写入根目录 `AGENTS.md` 对应规范节；严禁废话、严控篇幅、杜绝冗长。
  - 在 YAML frontmatter 描述与收尾自检清单中同步补齐。
- **沉淀设计规范（`AGENTS.md`）**：
  - 在 `AGENTS.md` 尾部正式写入「移动端无硬线/无生硬嵌套框一体化规范（强制）」。

---

## 3. 关键改动文件清单

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `mobile/src/components/UndoSheet.tsx` | 重构 | 移除确认回退抽屉顶底 `border-b`/`border-t`，提问回顾/说明/文件列表升级为 `bg-bg-panel rounded-2xl` 无框底衬，操作按钮现代化 |
| `mobile/src/components/workspace/WorkspaceFilesSheet.tsx` | 优化 | 移除工作区文件抽屉顶栏与详情页顶栏分割线，返回按钮升级为无框微胶囊，变更列表去除外层边框 |
| `mobile/src/components/workspace/FilePreviewView.tsx` | 优化 | 移除文件预览头部信息栏下方的 `border-b` 实线 |
| `mobile/src/components/workspace/ChangeDiffView.tsx` | 优化 | 移除变更 diff 视图头部统计行下方的 `border-b` 实线 |
| `mobile/src/components/WorkspaceSheet.tsx` | 优化 | 工作区实体选择项与信任确认弹层去除硬边框，升级为 `bg-bg-panel rounded-2xl` 无框底衬 |
| `mobile/src/components/FolderBrowser.tsx` | 优化 | 目录浏览器去除顶部分割线与硬边框，导航按钮与目录项升级为 `bg-bg-panel` 轻柔底衬 |
| `mobile/src/pages/SessionPage.tsx` | 优化 | 输入框 `textarea` 顶部 padding 由 `pt-3` 压至 `pt-1.5`、初始高度由 `72px` 优化至 `56px`；TopRail 头部与条目行高紧凑化；消息流底部 padding 收紧至 `pt-2.5 pb-1` |
| `.agents/skills/doc/SKILL.md` | 补充 | 在修 bug 判据中新增共性规范/通用避坑写入 `AGENTS.md`（精炼 2-3 句、杜绝冗长）的规则与自检项 |
| `.agents/skills/doc-and-commit/SKILL.md` | 补充 | 同步新增共性规范写入 `AGENTS.md` 准则与自检项 |
| `AGENTS.md` | 规范沉淀 | 写入「移动端无硬线/无生硬嵌套框一体化规范（强制）」强制规则 |

---

## 4. 验证与测试

1. **单元测试**：
   - 运行 `npx vitest run mobile`，移动端 15 个测试套件（64 个测试用例）全部 PASS。
2. **静态类型检查与 AST 守卫**：
   - 运行 `npx tsc --noEmit -p mobile/tsconfig.json` 零错误；
   - 运行 `npm run typecheck`（`typecheck:node` + `typecheck:web` + hooks-guard 守卫）全量零错误通过。

---

> [← 返回功能索引](../index.md)
