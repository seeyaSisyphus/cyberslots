# 4.179 桌面端工作区文件预览 Ctrl+A 选区收敛与大文件全文复制 · 根除页面外壳越界全选 · 源码与 Markdown 模式分流 · 快捷键清单收录

## 1. 业务背景与问题痛点

在 CyberSlots 桌面端工作区（RightDock `WorkspacePanel`）浏览项目文件时，支持三种查看模式：代码/纯文本高亮带行号模式（`NumberedSource`）、Markdown 渲染预览模式（`ReactMarkdown` + `remarkGfm`）以及内嵌代码编辑模式（CodeMirror 6）。（2026-09-15 追加：.html / .htm 默认走 cs-preview:// 沙箱渲染预览，见 §2.4）

用户在实际操作中敏锐反馈：「桌面端文件预览是 ctrl A 把文件外的内容也选择了，编辑时就可以全选文件内容」。

### 根因分析

1. **编辑态与查看态处理脱节（功能设计遗漏）**：
   - 在编辑态下，CodeMirror 6 原生接管了 `Mod-a` 快捷键，执行 `selectAll` 命令，因此全选范围严格受限在当前编辑器缓冲区内，行为符合预期；
   - 但在预览/源码查看态下，此前组件未对 `Ctrl+A`（或 macOS `Cmd+A`）做任何事件拦截与作用域钳制，按键直接穿透落入 Chromium 浏览器窗口默认行为，导致整页（包括侧栏会话列表、文件树目录、右侧 Dock 顶栏 Tab、工具条等文档外外壳）全部被选中高亮；用户若随后执行 `Ctrl+C`，剪贴板内会充斥大量与文件内容无关的界面文字。
2. **大文件 DOM 虚拟化与浏览器选区断裂**：
   - 源码视图为保障超长代码的渲染性能，在可视行数超出 400 行时开启了基于滚动视口的 DOM 虚拟化；
   - 虚拟化机制下，DOM 树中仅真实挂载可视区域内的数十行代码行节点，视口外的数千行节点并不存在于 DOM 树中；若仅靠浏览器原生 DOM 选区（`window.getSelection().selectAllChildren`），无论如何也只能选中当前屏幕所见的一小段切片，无法实现整文档全选复制。

属「桌面端工作区文件预览全选交互心智割裂与大文件虚拟化复制遗漏」的功能设计遗漏收口。

---

## 2. 核心设计与实现架构

```
┌────────────────────────────────────────────────────────┐
│ 桌面端工作区文件预览 (FilePreview) Ctrl+A 事件分流路由   │
└──────────────────────────┬─────────────────────────────┘
                           │ 捕获 Ctrl+A / Cmd+A
                           ▼
          ┌──────────────────────────────────┐
          │  全局与上下文守卫校验            │
          │  · 终端 (.xterm) / 输入框 / TextArea ──► 放行原生操作
          │  · CodeMirror 编辑区内 (.cm-editor) ──► 放行 CM 原生全选
          │  · 模态弹窗 / 覆盖层打开 (anyOverlayOpen) ──► 忽略不抢键
          └────────────────┬─────────────────┘
                           │ 命中文件预览容器
                           ▼
          ┌──────────────────────────────────┐
          │         当前查看模式判定         │
          └─┬──────────────┬───────────────┬─┘
            │ 编辑态       │ Markdown 预览 │ 源码 / 纯文本高亮
            ▼              ▼               ▼
      [CM6 焦点转发]   [DOM 选区收敛]   [虚拟化阈值判定]
       view.focus()     .md-body         ├─ >400 行（虚拟化大文件）
       selectAll()      selectAllChildren│   navigator.clipboard.writeText(text)
                                         │   浮出「已复制全部 N 行」Pill 胶囊 (1.6s)
                                         └─ ≤400 行（普通文件）
                                             selectAllChildren([data-pv-code])
                                             排除 select-none 行号列
```

### 2.1 预览与查看态 Ctrl+A 精准作用域钳制（`FilePreview.tsx`）

在 `FilePreview.tsx` 既有的窗口级键盘快捷键监听体系（原本用于接管 `Ctrl+F` 避让侧栏搜索的 effect）中新增 `Ctrl+A` / `Cmd+A` 判定分支：

1. **守卫放行机制**：
   - 焦点位于 `.xterm` 终端、`<input>`、`<textarea>`、`[contenteditable="true"]` 或焦点已在 CodeMirror 编辑器内部（`.cm-editor`）时，立即 return 放行原生行为；
   - 引入并调用 `shortcuts.ts` 的 `anyOverlayOpen()` 检查：当设置页、用量统计、定时任务、会话归档等全屏或模态遮罩层打开时，不拦截按键，避免抢占其他弹层的操作；
   - 确认命中文件预览区域后，调用 `e.preventDefault()` 阻止浏览器默认的整页全选。

2. **按模式分流全选行为**：
   - **Markdown 渲染预览态**（`isMd && mode === 'preview'`）：
     通过 `window.getSelection()` 获取当前选区，调用 `sel.selectAllChildren(body)` 将选区严格锁定在渲染正文容器（`.md-body`）内部，外层文件路径头与工具栏不被选中；
   - **源码/纯文本普通文件**（`!isMd || mode === 'source'`，且 `!virtualized`）：
     为 `NumberedSource` 中的代码行内容容器挂载专属 `data-pv-code="1"` 标记；Ctrl+A 时调用 `sel.selectAllChildren(codeCol)`，由于行号列与折叠手柄天然具备 `select-none` 样式，高亮与选区仅覆盖纯代码内容，且后续由已有跨折叠复制处理器（`onCopy`）透明兼容；
   - **编辑态未聚焦**（`mode === 'edit'`）：
     若用户点击了工作区顶栏或空白区导致 CodeMirror 失焦，按 Ctrl+A 时自动将焦点转移回编辑器（`view.focus()`）并调用 `@codemirror/commands` 的 `selectAll(view)`，恢复编辑器原生全选。

### 2.2 虚拟化大文件全量剪贴板复制与轻量反馈胶囊

针对可视行数超过 400 行（`virtualized = true`）的大文件：
1. **自动降级为剪贴板直写**：
   由于 DOM 树中不存在视口外的代码节点，单纯的 DOM 选区无法表达全文；此时 Ctrl+A 静默将当前完整的 `text` 写入系统剪贴板（`navigator.clipboard.writeText(text)`）；
2. **轻量反馈浮动胶囊（Copy Pill）**：
   在容器顶端居中（`absolute top-3 left-1/2 -translate-x-1/2 z-20`）浮现高通透磨砂毛玻璃提示胶囊：
   - 呈现 13px `<Check className="text-ok" />` 成功绿勾与当前文档总行数说明（如「已复制全部 1,420 行」）；
   - 带有轻量弹出动效并在 1.6 秒后自动渐隐销毁，无需用户额外点击关闭；
   - 接入双语国际化字典（`t('fpCopiedAll', { n: lineCount })`）。

### 2.3 设置页快捷键清单与双语国际化收口

1. **设置页快捷键清单收录**（`src/renderer/src/components/SettingsView.tsx`）：
   在「工作区 / 代码」快捷键分组中补充 `{ keys: ['Ctrl+A'], key: 'shortcutSelectAllFile' }`，向用户明确传达预览态与编辑态均支持文件内容全选；
2. **多语言词条补齐**：
   - `src/renderer/src/i18n/domains/files.ts`：新增 `fpCopiedAll`（中：`已复制全部 {n} 行` / 英：`Copied all {n} lines`）；
   - `src/renderer/src/i18n/domains/settings.ts`：新增 `shortcutSelectAllFile`（中：`全选文件内容（预览 / 编辑）` / 英：`Select all file contents (preview / edit)`）。

### 2.4 HTML 文件沙箱预览模式（2026-09-15）

- .html / .htm 文件现在默认进入渲染预览：组件读取文本后调用 htmlPreviewPublish，由主进程 cs-preview://doc/<id> 承载并返回沙箱 URL。
- iframe 恒为 sandbox="allow-scripts"，不带 allow-same-origin；响应头 CSP 默认 default-src 'none'，脚本默认 block、外部资源默认 block，预览页无法访问宿主能力。
- .md 仍走 ReactMarkdown 渲染预览，代码/纯文本仍走 NumberedSource 高亮源码；canPreview 统一控制「看源码 / 看预览」按钮。本地文件链接普通点击即进入该预览；仅内置浏览器可渲染类型（html/htm/xhtml/svg/xml/图片）Alt+点击才另开右侧内置浏览器执行脚本，md 等纯文本回落本预览（2026-09-17 类型闸门）。详见 [04-03-conversation.md](04-03-conversation.md)。

---

## 3. 涉及核心文件与改动清单

| 文件路径 | 改动性质 | 核心改动说明 |
|---|---|---|
| `src/renderer/src/components/workspace/FilePreview.tsx` | 交互收口与体验升级 | 键盘 effect 增加 Ctrl+A 分流、守卫放行、Markdown/源码 DOM 选区钳制、大文件虚拟化复制降级与 Copy Pill 动效 |
| `src/renderer/src/shortcuts.ts` | 基础设施导出 | 导出 `anyOverlayOpen` 守卫函数，供外部组件精准判定应用级覆盖层开闭状态 |
| `src/renderer/src/components/SettingsView.tsx` | 快捷键配置同步 | 在 SHORTCUT_GROUPS 中新增 Ctrl+A 文件全选说明条目 |
| `src/renderer/src/i18n/domains/files.ts` | 国际化词条 | 新增 `fpCopiedAll` 中英文对照翻译 |
| `src/renderer/src/i18n/domains/settings.ts` | 国际化词条 | 新增 `shortcutSelectAllFile` 中英文对照翻译 |
| `AGENTS.md` | 研发规范沉淀 | 沉淀第 115 条「桌面端文件预览容器全选收敛与大文件降级复制契约（强制）」 |

---

## 4. 验证与回归测试

1. **全量类型检查与 AST 守卫**：
   - 运行 `npm run typecheck`（`typecheck:node` + `typecheck:web` + `scripts/hooks-guard.mjs` 静态守卫）：双配置 0 错误通过，无 Hook 违规。
2. **工作区单测回归**：
   - 运行 `npx vitest run src/renderer/src/components/workspace/`：
     - `diffRows.test.ts`（7 项全部通过）；
     - `FilePreview.selection.test.ts`（11 项全选与行号高亮测试全部通过）。
3. **真实场景交互验证**：
   - **普通源码文件（≤400 行）**：点击文件预览，按 Ctrl+A，仅代码内容被选中高亮，文件树、侧栏、顶栏均未被选中，按 Ctrl+C 复制出的文本干净无行号杂质；
   - **Markdown 预览态**：切至预览模式按 Ctrl+A，仅 Markdown 正文内容被选中；
   - **虚拟化超长代码（>400 行）**：按 Ctrl+A，顶部弹出「已复制全部 N 行」绿色提示胶囊，粘贴到外部编辑器验证全文完整；
   - **编辑态焦点外**：失焦后按 Ctrl+A，光标自动跳回 CodeMirror 并全选内部文本；
   - **覆盖层避让**：打开设置页或归档弹窗时，按 Ctrl+A 不触发文件预览逻辑。

### 2.5 预览面板的浏览器入口与类型闸门（2026-09-17，功能设计遗漏补齐）

- 文件预览面板工具条 `OpenInMenu` 此前只有「VS Code / 资源管理器 / Git Bash / 终端」，从文件树打开的 html / svg / pdf 无法直达浏览器（而聊天链路有 Alt/Ctrl 分流）—— 属入口缺失补齐。
- 现按 `@shared/localLinks` 判定增一项：可渲染类型显示「在内置浏览器打开」（`webOpenInPanel(sessionId, fileUrlFromPath(path))`），PDF 显示「用系统默认浏览器打开」（`openIn('browser', path)`）；md / txt / 代码 / json 等类型菜单里不出现该项，与聊天链接入口共用同一道闸。
- i18n 新增 `railOpenInBuiltin` / `railOpenInSystem`（`src/renderer/src/i18n/domains/panels.ts`）。

### 2.6 预览读盘上限统一 2MB（2026-09-28，双端单点口径）

- 桌面工作区文件预览的读盘上限从 512KB 提升到 `PREVIEW_FULL_CAP = 2MB`（主进程 `readFilePreview` / `src/main/fs/fsService.ts`）：≤2MB 整篇读、>2MB 只回前 2MB 并置 `truncated: true`；`full = true`（编辑态）读全量且不受该上限约束。桌面 `fs:read` 与手机 `fs.read` 共用同一入口，渲染层不做按扩展名的读盘分支（杜绝两处口径）。
- 截断点按 UTF-8 字符边界裁剪 —— 末尾替换字符会让字节数反而超上限，撞上 HTML 预览管线 `HTML_PREVIEW_LIMITS.maxBytes` 的 2MB 硬闸口会导致 HTML 预览整帧不渲染；`fpTooLarge` 文案同步改「文件过大，仅预览前 2MB」。
- 深色 HTML 文档右侧曾出现的 4px 纯白竖条已同源收口：滚动条轨道铺实测页面画布色（`--cs-scrollbar-track`，探不到才透明），见 [04-98-subtle-scrollbars-parity.md](04-98-subtle-scrollbars-parity.md) 与契约 153。
- 验证：`src/main/fs/fsService.read.test.ts` 5 例；`npx vitest run src/main/fs src/main/remote src/shared src/main/preview` 79 文件 / 921 例全绿；`npm run typecheck`（Node + Web + hooks-guard + check-reuse）零错误。

### 2.7 顶栏路径标签截断优先级与右侧操作槽位（2026-11-28，功能设计遗漏补齐）

- **现场**：右侧面板拖窄后预览长文件名（如 `aliplayer.min.js%3Fv=2025111801`），文件名直接压在编辑 / 添加到对话 / 外部打开 / 关闭按钮上（用户附截图反馈）。
- **判据：功能设计遗漏补齐**（非纯代码 bug）—— 共享 `FileLabel`（`src/renderer/src/components/changedFilePath.tsx`）的既定口径是「文件名恒完整从左起、截断只发生在弱化目录前缀」，即目录前缀 `min-w-0 truncate`、文件名 `shrink-0`。该口径只在「目录前缀还有宽度可吐」时成立：面板窄于文件名本身，或文件就在工作区根（无目录前缀）时，`flex-1` 容器已无余量，不可收缩的文件名向右溢出盖住按钮 —— 同一个截断策略少规划了「文件名自己也放不下」这一档，影响 `FileLabel` 的全部调用点（文件预览顶栏、变更对照 `DiffView` 顶栏、变更列表、`ChangesBar` 胶囊）。
- **改法（截断优先级三层）**：① 弱化目录前缀先收缩截断，可收至 `0`（不变）；② 文件名 `<span>` 改 `max-w-full shrink-0 truncate` —— 仅当自身超出可用宽度时就地省略，走全局 `.truncate` 轴向解耦（契约 270：横向出省略号、纵向不建立裁剪矩形，西文 `g/j/p/q/y` 降部不被切平）；③ 同行右侧操作槽位一律 `shrink-0` 恒定不被推走：`workspace/FilePreview.tsx` 顶栏行补 `min-w-0`、`OpenInMenu` 外层补 `shrink-0`；`workspace/FilePreviewPanels.tsx` 共享 `IconBtn` 补 `shrink-0`；`workspace/DiffView.tsx` 头部行补 `min-w-0`，`+adds` / `−dels` 统计与布局切换、加批注 / 发送 / 清除等按钮补 `shrink-0`。
- **验证**：最后一笔改动后定向 `npx vitest run` **7 文件 / 53 例全绿**（`FilePreview.toolbarAndDiffOverview.test.tsx` 新增「FilePreview 窄宽顶栏防重叠」两条：带目录前缀时断言文件名 `max-w-full` + `truncate`、目录前缀 `min-w-0` + `truncate`、顶栏全部按钮与 `OpenInMenu` 外层 `shrink-0`；根路径无目录前缀长文件名同口径）；`test/truncateAxisDecoupling.test.ts` 3 例、`ChangesBar.chips.test.tsx` / `RailAlignment.test.tsx` 合 21 例通过；`npm run typecheck`（含 ui-guard / hooks-guard / check-reuse）与 `npm run lint` 通过（123 ≤ 基线 131）；离屏 Chromium 几何探针按现有编译 CSS 复刻顶栏：240px 宽下修复前文件名向右越界 `+115.3px`，修复后各组恒为 `−4px`（`gap-1` 的 4px 间距），目录前缀可先收至 `0px`、短文件名不被压折、降部无裁剪；按契约 417 未跑全量。真机表现**待用户实测**（拖窄面板打开长文件名：文件名提前省略、目录优先省略、零重叠）。
- **规范沉淀**：新增契约 724（共享行内路径标签截断优先级 + 操作槽位不收缩）。
