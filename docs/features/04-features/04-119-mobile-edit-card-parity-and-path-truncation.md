# 4.119 手机端文件编辑卡片 EditCard 桌面同构 · 官方品牌 Logo 识别体系 · Diff/Patch 折叠展开 · 长路径截断与折叠箭头防漂移收口

> 对应源码：`mobile/src/components/fileBrandLogos.tsx`、`mobile/src/components/TurnParts.tsx`、`mobile/src/components/turnFold.ts`、`src/renderer/src/components/MessageItem.tsx`、`src/main/remote/settingsProjection.ts`、`src/shared/remote.ts`、`mobile/src/rpc/protocol.ts`、`mobile/src/components/TurnParts.edit.test.tsx`、`src/main/remote/settingsProjection.test.ts`

---

## 1. 概述与背景

用户在手机端（`mobile/`）远程会话流中观察到工具调用渲染问题并提供实机对比反馈：
「手机端edit文件太长时，你看箭头都跑到手机右边缘了，而且和桌面端edit的样式不一样呢」。

### 根因分析

1. **移动端遗漏 `EditCard` 分派（样式不一致）**：
   - 桌面端对于 `toolKind === 'edit'` 的文件编辑工具调用，专门渲染为矩形边框圆角卡片 `EditCard`（左侧展示对应语言的官方品牌/文件类型彩色图标 `FileTypeIcon`、中间仅展示纯文件名、右侧展示 `+N −N` 行数增减统计与 `A / M / D` 变更徽章或 `Generating…` 流光动词，点击展开卡内 diff/patch）；
   - 移动端此前在 `ToolStandalone` 中仅分派了 `task`（`TaskCard`）与 `execute`（`ShellCard`），漏掉了 `edit` 的卡片分派，导致 `edit` 工具调用全部回退到了 `ToolLine`（无框单行明细），视觉上退化为带竖线的普通文字行。
2. **长物理路径导致单行撑爆与箭头右边缘漂移**：
   - 引擎下发的文件编辑工具标题通常形如 `edit D:/ai-agent/cyberslots/src/main/remote/remoteService.ts`（包含完整绝对物理路径）；
   - 当 `edit` 回退到 `ToolLine` 时，`toolLabel` 未对 `edit` 建立动词与文件名提取映射，直接将整个长路径作为 `verb` 返回；
   - `ToolLine` 中 `verb` 元素带有 `shrink-0` 且未作截断，超长文本撑宽整行按钮，将折叠箭头（`Ic chevR`）强制推到手机视口最右边缘，破坏了移动端紧凑排版契约。
3. **RPC 投影缺少编辑元数据透传**：
   - 主进程 `toRemoteMessages`（`settingsProjection.ts`）在投影 `tool_call` 时未下发 `changeKind`、`additions`、`deletions`、`patch` 与 `diff` 等结构化字段，导致移动端缺乏计算增减行数和渲染 diff 的数据支撑。

综上，本特性属**功能设计遗漏补齐与跨端组件像素级同构收口**。

---

## 2. 核心改动与落地架构

### ① 移动端引入官方品牌文件图标体系（`mobile/src/components/fileBrandLogos.tsx`）

- 100% 移植桌面端品牌图形识别体系（`fileBrandLogos.tsx`），内联 Simple Icons 官方单 path SVG 图形（TypeScript、JavaScript、Vue、React、Python、Rust、Go、Java/OpenJDK、HTML/CSS、SASS、JSON、Docker、Git、Vite、Markdown 等）；
- 封装 `FileTypeIcon` 组件：优先匹配官方彩色品牌 Logo，未命中回退 Lucide 语言图标（`Atom`, `Braces`, `FileCode2`, `FileText`, `Palette` 等）与主题语义配色（13px 定高与文本自然平齐）。

### ② 移动端文件编辑卡片 `EditCard`（`mobile/src/components/TurnParts.tsx`）

- **独立分派**：在 `ToolStandalone` 中补齐 `if (msg.toolKind === 'edit') return <EditCard msg={msg} />;` 分支；
- **自适应紧凑卡片**：
  - 边框圆角矩形卡（`overflow-hidden rounded-lg border bg-bg-panel/60`）；
  - 左侧展示 `FileTypeIcon`，中间以 `min-w-0 flex-1 truncate font-mono text-ink` 展示提取后的纯文件名（如 `remoteService.ts`），杜绝长路径撑爆卡面；
- **状态流光与行数变更徽章**：
  - 执行态展示柔焦微金描边与底衬（`border-accent/25 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]`）、右侧 12px `BrandSpinner` 品牌星芒脉冲与中性墨流光 `Generating…`（`activity-text`）（已在 4.130 消除底边 `card-sweep` 重影线）；
  - 预览态展示琥珀色 `Preview` 标签；
  - 完成态通过 `changeCounts`（优先使用引擎 additions/deletions，缺省从 patch 或 diff 行级 LCS 推算）呈现 `+N`（绿色 `text-ok`）与 `−N`（红色 `text-err`），右侧紧跟 `A / M / D` 变更性质徽章；
- **卡内 Diff/Patch 手风琴展开**：
  - 点击卡片平滑展开卡内 `PatchView`（逐行 `+` 绿色 / `-` 红色 / `@@` 浅色高亮）或 `DiffView`（旧文本 `-` / 新文本 `+` 预览），无 diff 时回退 `msg.detail`。

### ③ 主进程 RPC 投影与协议扩充（`settingsProjection.ts` / `remote.ts` / `protocol.ts`）

- 主进程 `toRemoteMessages` 为 `tool_call` 补充投影 `changeKind`、`additions`、`deletions`、`diff` 与 `patch`（超长 8KB 自动截断保护）；
- `src/shared/remote.ts` 与 `mobile/src/rpc/protocol.ts` 中同步扩充 `RemoteMessage` 的 `tool_call` 类型定义。

### ④ `toolLabel` 与 `ToolLine` 安全路径截断与动词映射（`turnFold.ts` / `TurnParts.tsx` / `MessageItem.tsx`）

- **动词表扩充**：`TOOL_VERBS` 增加 `[/edit|patch/, 'Edited']` 与 `[/write/, 'Wrote']`；
- **对象位路径清洗**：`toolLabel` 自动从 `locations`、`diff.path` 或 `title` 中剔除 `edit/write/patch/read` 前缀与目录路径，提取纯文件名作为 `object`；
- **ToolLine 动词与对象截断分工收口（2026-09-12 纠偏演进）**：此前曾将 `ToolLine` 中 `verb` span 替换为 `min-w-0 max-w-[240px] truncate`，导致当对象位非常长时，Flexbox 等比收缩无 `shrink-0` 的动词，把谓词硬生生压缩打上省略号（如 `Searc...`）；2026-09-12 精准收口分流：`hasObject = !!object && object !== verb`，存在独立对象时动词恒定 `shrink-0`（绝不压缩、绝不省略），对象位独占 `min-w-0 truncate` 吸收变长内容；仅无独立对象时动词才作为长文本挂载 `min-w-0 truncate` 防撑宽单行。
---

## 3. 研发规范沉淀（`AGENTS.md`）

在 `AGENTS.md` 移动端无硬线/无生硬嵌套框一体化规范中巩固以下约束：
- 文件编辑工具（`toolKind === 'edit'`）必须采用独立 `EditCard` 矩形卡片渲染，展示 `FileTypeIcon` 品牌图标与纯文件名截断，禁止退化为普通文本行；
- 工具单行文本必须带有最大宽度与截断保护，禁止因长路径无界撑宽将右侧折叠箭头推挤至视口边缘。

---

## 4. 验证与回归

1. **专属单元测试**：
   - `mobile/src/components/TurnParts.edit.test.tsx`：完整覆盖 `toolLabel` 长路径提取纯文件名与动词、`ToolStandalone` 在 `edit` 下渲染 `EditCard` 并展示纯文件名与 `+12 / −3 / M` 徽标、进行态 `Generating…` 流光动词、`ToolLine` 长路径截断保护，4/4 PASS；
   - `src/main/remote/settingsProjection.test.ts`：增加 `toRemoteMessages` 对 `edit` 工具增删行与 patch/diff 结构化字段投影测试，5/5 PASS。
2. **全量测试与类型检查**：
   - 桌面端与主进程 `npm run typecheck`（Node + Web 双配置 + hooks-guard 静态守卫）100% 通过；
   - 移动端生产打包 `npm run build:mobile` 100% 编译通过；
   - 移动端全量测试全绿通过。
