# 04-299 浅色模式侧栏选中会话高亮对比度与全应用模态毛玻璃遮罩规范

## 1. 概述与用户诉求

在桌面客户端浅色模式（米色与纯白主题）下，用户反馈两大视觉辨识度与美观度问题：
1. **侧栏选中态不可见**：用户附截图反馈「浅色模式看不出来哪个对话是高亮的」，侧栏会话列表中当前选中的会话与未选中的普通会话几乎完全无法从视觉上区分。
2. **对话区模态遮罩污浊割裂**：用户打开「确认回退」（`UndoConfirmDialog`）弹窗时附截图反馈「浅色这对话区蒙层也太丑了」，会话列浮层背景呈现为一块突兀、生硬的泥浆水泥灰（`#b2b0a8`），底层文字锐利显露且严重污染浅色底色氛围。

经排查，上述两处均属于**浅色模式视觉阶梯对比度塌缩与遮罩缺乏景深模糊的系统性设计遗漏**，本功能点完成全链路修复与统一规范收口。

---

## 2. 根因分析

### ① 侧栏选中态对比度塌缩（1.040:1）
- **画布与高亮色阶重叠**：桌面侧栏直接绘制于窗口画布 `--bg-canvas` 之上（`:root` 米色肤下为 `#f0ecdf`，RGB 240, 236, 223）。此前 `:root` 将 `--bg-active` 定义为 `#ece8d7`（RGB 236, 232, 215），两者仅相差 4 个 RGB 阶度，对比度低至 **1.040:1**（肉眼分辨阈值之外）；纯白模式（`[data-mode='white']`）下画布 `#ececec` 与旧激活态 `#e4e4e4` 仅差 8 阶度（对比度 **1.076:1**）。
- **缺乏排版与立体层次**：`SessionRow` 选中态仅切换 `bg-bg-active`，标题字重仍为平铺的 `font-normal`，且无任何阴影或边框层叠，在浅色环境下彻底隐形。

### ② 纯黑 30% 遮罩摧毁浅色底感（水泥灰污浊感）
- **色调污染**：会话列弹窗（`UndoConfirmDialog`、`Composer` 计划/目标弹窗等）通过 `ColumnOverlay` 挂载在会话列宿主（`columnHostRef`）。此前遮罩硬编码为 `bg-black/30`（`rgba(0, 0, 0, 0.3)`），叠加在暖奶油底色（`#fffcf0`）上时，纯黑强行压暗暖相，调和产出灰黑混浊的冷灰泥浆色（`#b2b0a8`）。
- **缺乏毛玻璃景深模糊（0 blur）**：无 `backdrop-filter` 介入，底层代码与正文 100% 锐利透出却被暗色污染，导致弹窗背后像蒙了一层脏抹布水，既干扰前景阅读，又破坏了界面的现代通透感。
- **缺乏微动画**：部分弹窗缺少 `overlay-fade-in` 与 `modal-scale-in`，硬切出现破坏平滑度。

---

## 3. 设计方案与落地实现

### ① 修正浅色主题 `--bg-active` 色阶（`src/renderer/src/styles/index.css`）
- **米色浅色（`:root`）**：`--bg-active` 由 `#ece8d7` 调优为 `#dad2c0`（RGB 218, 210, 192）：
  - 相对画布 `#f0ecdf` 对比度升至 **1.273:1**（亮度差 27%），高亮轮廓分明。
  - 相对主墨色文字 `#37352f` 保持 **8.15:1**，远超 WCAG AAA 级（$\ge 7:1$）文本可读性标准。
- **纯白肤（`[data-mode='white']`）**：`--bg-active` 由 `#e4e4e4` 调优为 `#d6d6d6`（RGB 214, 214, 214），相对画布 `#ececec` 对比度升至 **1.233:1**。
- **全局受益面**：侧栏选中卡片、侧栏 `archivedCount` 徽标、设置页 `navPill` 高亮胶囊、搜索模式切换胶囊、`BackToBottom` 回底胶囊及代码编辑器当前行号高亮等全链路同步获得清晰层次。

### ② 会话行选中态字重微投影聚焦（`src/renderer/src/components/Sidebar.tsx`）
- 会话交互卡片（`SessionRow`）选中态挂载 `bg-bg-active font-medium shadow-sm`：
  - `font-medium`：赋予当前激活会话标题明确的字重视觉焦点。
  - `shadow-sm`：注入 $1\text{px}$ 细腻微投影（`rgba(0,0,0,0.05)`），在浅色画布上浮现微卡片悬浮层次，且 0 布局位移。
- `RowIndicator` 时间文本显式补充 `font-normal`，避免元信息字重被父级误加粗。

### ③ 全应用通用模态弹窗遮罩规范（`src/renderer/src/styles/index.css`）
在 `index.css` 建立 `.modal-backdrop` 基础类：
```css
/* ============ 全应用通用模态弹窗遮罩（双肤自适应 + 柔和毛玻璃）============
   浅色/白色模式：10% 纯黑微遮罩 + 4px 柔和模糊，保留底色暖相光感，消除水泥灰污浊感；
   暗色模式：45% 纯黑遮罩 + 4px 柔和模糊，压暗正文文字，突出前景卡片。 */
.modal-backdrop {
  background-color: rgba(0, 0, 0, 0.10);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
}

[data-mode='dark'] .modal-backdrop {
  background-color: rgba(0, 0, 0, 0.45);
}
```

### ④ 会话内局部弹窗零蒙层纯悬浮规范（用户裁决方案 B）
- **对齐桌面 IDE 纯悬浮心智**：在现代桌面工具（VS Code / Linear / macOS 轻量确认框）中，会话内局部操作（如「确认回退」等）从不把编辑器单独染黑或蒙上一块毛玻璃补丁（三栏式布局下，左右两侧和顶栏都是亮的，中间单独蒙上一块长条无论如何调色都像补丁）。
- **遮罩层设为纯透明（`bg-transparent`）**：
  - **100% 保持底色通透**：会话区的消息文本、代码块与暖奶油底色（`#fffcf0`）完全不发生任何变色、变暗或模糊，消灭一切污浊感；
  - **安全网完备**：遮罩层依然占据 `absolute inset-0`，点击外部空白处依然正常触发 `onClick={close}` 取消关闭，且天然阻断用户误点击底层消息中的可交互项；
  - **卡片自立浮起**：弹窗卡片依靠自身的纯净底色（`bg-bg`）、细腻边框（`border border-line`）与深层立体投影（`shadow-2xl`）自然脱离底面浮起；
  - **已适配组件**：`UndoConfirmDialog.tsx`、`Composer.tsx`（`CtxFullDialog`、`GoalDeleteDialog`、`ExpandDialog`）、`SessionWorkspaceDialog.tsx`、`MessageItem.tsx` 预览浮层；`DialogFrame.tsx` 在检测到 `host` 存在时亦自动将默认 `modal-backdrop` 降解为 `bg-transparent`，杜绝任何会话列内的局部补丁。
  - **2026-10-22 遗漏补齐（同源三处）**：上一轮收口只覆盖了上述组件，另有三个同样挂载在会话列宿主的浮层仍硬编码 `bg-black/*`，浅色模式下表现为「中间列整块发黑、左右仍亮」的割裂补丁，本次一并收口为 `bg-transparent`：
    - `SubagentTranscriptModal`（`SubagentTranscript.tsx`，`ColumnOverlay`，`bg-black/40`）—— 子代理执行过程大窗，用户截图报障点；
    - `WorkspaceDialog.tsx`（`OverlaySurface mode="column"`，`bg-black/30`）—— 新建 / 编辑工作区；
    - `HtmlPreviewZoom.tsx`（`createPortal` 进会话列宿主，`bg-black/40`）—— HTML 代码块放大预览。
  - **排查口径（为何其余 `bg-black/*` 不动）**：全屏模态（裸 `fixed inset-0` / `OverlaySurface mode="window"`，如定时任务、归档、设置页、赛马泳道放大、文件夹选择器）遮罩覆盖整窗，不存在三栏切片割裂；移动端贴底抽屉按契约 91/92 保持 `bg-black/45 ~ /50` 深色遮罩防底层透出。只有「挂载在会话列宿主内」的浮层才必须零蒙层。

### ⑤ 会话列宿主下移与顶栏失活防护
- **宿主下移（`ChatView.tsx`）**：`columnHostRef` 浮层宿主位于 Header 标题栏下方的消息内容容器（`<div ref={columnHostRef} className="relative flex min-h-0 flex-1 flex-col">`），对话标题、工作区 CWD 路径及用量状态 100% 锐利常驻，保留操作期间的上下文安全感。
- **浮层生命周期计数与顶栏失活防护（`overlayHostStore.ts` & `ColumnOverlay.tsx`）**：
  - `overlayHostStore` 扩展 `activeCount` 计数器与 `incrementOverlay / decrementOverlay` 方法；
  - `ColumnOverlay` 在挂载与卸载时自动维护计数，并在卸载时保证归零安全；
  - `ChatView` 监听 `overlayActive = activeCount > 0`，在浮层在途期间为 `<header>` 自动挂载 `pointer-events-none select-none`，保持视觉 100% 锐利清晰但物理阻断改名、菜单、用量小窗等误触与竞态冲突。

### ⑥ 会话列内容型弹窗宽度 ≥ 正文列宽（2026-10-22 追加）
- **病灶**：会话列正文排版宽度是 `ChatView` 的 `max-w-3xl`（768px，`px-6` 后正文 720px）。零蒙层范式下遮罩纯透明，若弹窗窄于正文列（如技能提案详情原为 620px），底层正文会从弹窗左右两侧各漏出约 74px，弹窗内读 Markdown / 代码时视线被两侧切断的文字持续干扰。
- **判据**：承载「读」的内容型弹窗（Markdown、SKILL.md 源码、搜索结果、文件清单、多行表单）宽度必须 ≥ 正文列宽，统一使用 `DialogFrame` 导出的 `COLUMN_DIALOG_WIDTH = 'w-[780px] max-w-full'`（780px 比 768px 多 6px 安全边，窄窗口由 `max-w-full` 收敛到会话列宽）；仅「一两句短确认」类微弹窗（420–520px）保持紧凑。
- **在册收口（9 处）**：`SkillProposalCard`（620 → 780）、`TowerRail` 收件箱（560 → 780）、`GlobalSearchDialog`（768 → 780）、`Composer` 长文编辑（760 → 780）、`UndoConfirmDialog`（440 → 780）、`SessionWorkspaceDialog`（480 → 780）、`WorkspaceDialog`（520 → 780）、`WorktreeMergePanel`（520 → 780）、`MessageItem` 赛马预览（780 保持）；另 `SubagentTranscript` 遮罩内边距 `p-8` → `p-4`、`HtmlPreviewZoom` 宽度 `92%` → `calc(100%-24px)`，保证窄会话列下仍覆盖正文。
- **防回归**：`ColumnDialogWidth.test.ts` 静态扫描在册清单，断言共享令牌含 `w-[780px]` / `max-w-full`、九个内容型弹窗宽度均 ≥ 780px（令牌或字面量）、且不得回退到历史窄宽度。


### ⑦ 全屏模态弹窗遮罩原语收口与 AST 静态门禁（2026-10-24 根治收口）
- **病灶与复发根因**：用户附截图报障工作流全景大窗（`WorkflowRail.tsx`）背景蒙层「太丑了」。排查发现历史提交曾多次修改该问题，但因缺少底层默认值和静态门禁而屡次回归：
  1. `WorkflowRail.tsx`（`bg-black/50 backdrop-blur-sm`）、`FolderBrowserModal.tsx`（`bg-black/40`）、`SelectionViewerModal.tsx`（`bg-black/45`）、`ArchivedView.tsx` 三处确认弹窗（`bg-black/40`）、`ArtifactZoom.tsx`（`bg-black/40`）、`RaceView.tsx` 泳道放大（`bg-black/40`）等 6 处全屏弹窗硬编码深色遮罩，浅色模式下叠加 40%~50% 纯黑呈现出严重泥浆灰/水泥灰污浊；
  2. `LayerSurface` / `OverlaySurface` / `ColumnOverlay` 底座自身过去未设置默认遮罩，迫使每个调用点手写 `className`，开发本能极易写出 `bg-black/*`；
  3. 契约 289 长期仅作为文字规范，缺乏自动化门禁。
- **架构级根治措施**：
  1. **原语层单一真源（`src/renderer/src/layers/LayerSurface.tsx`）**：调用方未显式传入背景类时，由 `LayerSurface` 根据生效作用域 `placement.scope` 自动注入默认遮罩——`window` 自动注入 `modal-backdrop`（浅色 10% 微黑 + 4px 模糊，暗色 45% 压暗），`column` 自动注入 `bg-transparent`（零蒙层）。
  2. **存量收口**：将 6 处遗留的 `bg-black/40~50` 统一改为 `modal-backdrop`；`attachments.tsx`（`Lightbox`）移除 `bg-black/60` 交由底层按作用域自适应；`ColumnOverlay.test.tsx` / `OverlaySurface.test.tsx` 示范用例同步清退 `bg-black/*`。
  3. **静态门禁硬守卫（`scripts/ui-guard.mjs` 规则 `U8`）**：在 `typecheck:web` 链路上增加零容忍 AST 扫描与 CSS 真源守卫：
     - `U8a`：全屏/全容器遮罩与浮层原语严禁硬编码 `bg-black/*`（冻结的 AntigravityAccountDialog 除外）；
     - `U8b`：会话列局部浮层（`ColumnOverlay` 或 `mode="column"`）严禁挂载 `modal-backdrop`；
     - `U8c`：`styles/index.css` 的 `.modal-backdrop` 浅色 alpha 严格限制 $\le 0.15$ 且必须带模糊滤镜。
     - 附带 `--selftest` 覆盖 7 种 JSX 违规 + 4 种 CSS 破坏形态反例与正例测试。
### ⑧ 硬编码 `bg-black/30` 同色值全量清零与报错复核弹窗形态收口（2026-10-29 追加）
- **病灶与归类**：用户附内置浏览器「反馈报错给 Agent」弹窗截图报障「这个背景蒙层太丑了，全面排查同色值出现的位置，全面整改。并且该弹窗不要上下两条分隔线」。经排查属**功能设计遗漏**：契约 289 只规定了「会话列局部弹窗零蒙层（`bg-transparent`）」与「全屏模态用 `.modal-backdrop`」两类口径，但仓库仍有 20 处弹窗各自手写 `bg-black/30`（30% 纯黑、**零模糊**），叠加米白画布即调和成水泥灰泥浆色；报错复核弹窗顶栏 `border-b` 与操作栏 `border-t` 两条实体硬线则不在任何设计规约内。
- **同色值全量排查结论（本次清零 12 处 / 11 文件）**：全仓 `bg-black/30` 逐处排查，本次清零如下 12 处，全部改用 `.modal-backdrop`：
  - **浏览器侧（6 文件 / 7 处）**：`WebErrorReportReview`（报错复核层）、`WebDebugDrawer`（DOM 拾取确认卡 + 发送前提示词输入框 2 处）、`WebAcceptCompareDialog`、`WebPermissionDialog`、`WebSendConfirmDialog`、`WebExternalAnnotateDialog`。
  - **调度与设置（3 文件 / 3 处）**：`cron/RunDetailModal`（运行详情）、`cron/SessionPickerModal`（会话选择）、`SettingsExtensions`（技能冲突重命名）。
  - **工作区（2 文件 / 2 处）**：`workspace/FilePreview`（未保存关闭确认）、`workspace/FileTree`（删除确认）。
  - **同批并行落地（不在本次范围）**：`ArchivedView` / `ScheduledView` / `SettingsView` / `SettingsSubagents` / `mission/MissionControl` / `race/RaceSetup` / `race/RoleTuneDialog` 的遮罩由 `ae899120` 等并行会话先行收口为 `modal-backdrop`，本节不重复记述。
  - **唯一保留项**：`AntigravityAccountDialog.tsx` 仍为 `bg-black/30` —— 该文件属**引擎冻结范围**（禁止改动），`ui-guard` 规则 `U8` 已将其列入 `FROZEN_U8_FILES` 冻结白名单，属既定例外而非遗漏。
- **报错复核弹窗形态收口（`WebErrorReportReview.tsx`）**：
  - 遮罩 `bg-black/30` → `modal-backdrop`；
  - 顶栏移除 `border-b border-line`、操作栏移除 `border-t border-line` —— **两条实体硬线彻底消失**，边界改由卡片自身 `border border-line` + `shadow-2xl` 承担；
  - 卡片圆角 `rounded-xl` → `rounded-2xl`；
  - 右上角关闭钮由 `rounded p-1`（悬浮呈方块）改为契约 234 规定的 1:1 正圆圆钮 `h-7 w-7 rounded-full` + `active:scale-95`；
  - 留白重排：顶栏 `px-4 pt-3.5 pb-2`、正文 `px-4 py-2`、操作栏 `px-4 pb-3.5 pt-2`。
- **回归锚点**：`WebErrorReportReview.test.tsx` 新增契约用例，断言遮罩含 `modal-backdrop` 且不含 `bg-black/`、顶栏无 `border-b`、操作栏无 `border-t`、关闭钮含 `rounded-full`；`ui-guard` 规则 `U8` 以 AST 零容忍扫描焊死全部清零点（`U8a` 禁任何浮层原语与 `inset-0` 遮罩元素使用 `bg-black/*`；`U8c` 守卫 `.modal-backdrop` 浅色 alpha $\le 0.15$ 且必须带模糊滤镜）。
- **验证**：定向 `WebErrorReportReview.test.tsx` 3 例、`AirspaceMigration.test.tsx` / `HtmlPreviewZoom.test.tsx` / `ArchivedView.test.tsx` / `ScheduledView.test.tsx` / `airspace-guard.test.ts` 同轮全绿；`node scripts/ui-guard.mjs` U8 全绿（桌面模态遮罩 `bg-black/*` 0 处）；`tsc -p tsconfig.web.json` 与 hooks / airspace / check-reuse 守卫通过；按契约 417 **未跑全量**。**待用户实测**：内置浏览器点报错按钮唤出复核层，背景呈清透柔和微毛玻璃而非水泥灰、顶栏与操作栏无横向硬线、关闭钮为正圆钮。

---

## 4. 研发规范沉淀

在根目录 `AGENTS.md` 沉淀第 289 条契约：
**浅色模式侧栏选中高亮与会话内局部弹窗零蒙层悬浮规范（强制）**：桌面侧栏会话卡片（`SessionRow`）选中态必须保持显著可见对比度（`--bg-active` 在米色 `:root` 与纯白 `[data-mode='white']` 下相对 `--bg-canvas` 对比度必须 $\ge 1.2:1$，且选中卡片挂载 `bg-bg-active font-medium shadow-sm`，相对时间保持 `font-normal`，严禁仅依靠 1.04:1 微弱色阶导致高亮隐形）；全屏模态弹窗（定时任务/归档会话等）采用自适应毛玻璃类名 `.modal-backdrop`；会话内局部弹窗（回退确认 `UndoConfirmDialog`、上下文已满、目标删除、长文编辑、会话工作区管理等挂载在 `ColumnOverlay` 会话宿主内的浮层）一律遵循桌面 IDE 纯悬浮规范 —— **遮罩层采用纯透明（`bg-transparent`）零蒙层设计**，严禁在局部会话列中单独铺设黑灰色块或局部毛玻璃补丁导致工作区视觉割裂，依靠卡片自身饱满圆角与深层立体投影（`border-line` + `bg-bg` + `shadow-2xl`）自然悬浮脱离底面；遮罩层保持物理点击阻断与点击空白处取消/关闭响应，浮层激活期间 Header 自动挂载 `pointer-events-none select-none` 阻断误触与并发冲突。
---

## 5. 效果对比与验证

| 模块 | 改动前 | 改动后 |
|---|---|---|
| **侧栏选中会话背景** | `#ece8d7`（对比度 1.04:1），几乎与底色同色 | `#dad2c0`（对比度 1.27:1），轮廓清晰醒目 |
| **侧栏选中文字** | `font-normal`，与普通行无异 | `font-medium` + `shadow-sm`，焦点突出立体 |
| **会话区局部弹窗** | `bg-black/30` 局部黑灰色块，生硬像长条脏补丁 | `bg-transparent` 零蒙层纯悬浮，100% 保持底色通透 |
| **对话顶栏与路径** | 被整列遮罩模糊，丢失当前会话安全感 | 顶栏 100% 锐利常驻，在途期间挂载防误触保护 |
| **弹窗入场效果** | 硬切突现 | `modal-scale-in` 中心微弹优雅浮现 |

### 自动化测试保障
1. `src/renderer/src/styles/themeTokens.test.ts`：新增浅色（米色与白色）下 `--bg-active` 相对 `--bg-canvas` 对比度 $\ge 1.2:1$ 的硬性断言（7/7 PASS）。
2. `src/renderer/src/components/Sidebar.arrange.test.tsx`：断言选中态卡片挂载 `bg-bg-active`、`font-medium` 与 `shadow-sm`，非选中态无此类名（27/27 PASS）。
3. `src/renderer/src/components/UndoConfirmDialog.test.tsx`：新增确认弹窗遮罩为纯透明（`bg-transparent`）且不含 `modal-backdrop` 混浊色块的回归断言（4/4 PASS）。
4. `src/renderer/src/components/ColumnOverlay.test.tsx`：新增浮层生命周期计数 `activeCount` 挂载与卸载归零断言（4/4 PASS）。
5. 全工程 `npm run typecheck`（Node + Web + Mobile + 4 道 AST 静态守卫）：0 错误。
6. `npm run scope:check`：改动面全部通过。

### 2026-10-22 遗漏补齐的回归保障
1. `src/renderer/src/components/SubagentTranscript.airspace.test.tsx`：在有会话列宿主的 portal 路径下断言遮罩 `className` 含 `bg-transparent` 且**不含** `bg-black/`（防再次滑回局部黑块）。
2. `src/renderer/src/components/HtmlPreviewZoom.test.tsx`：新增「遮罩纯透明（契约 289）」用例，断言 `.md-html-preview-zoom` 根节点 `bg-transparent` 且无 `bg-black/`。
3. `src/renderer/src/components/AirspaceMigration.test.tsx`：`WorkspaceDialog` 源码锚点从「只用 column 模式」扩为「column 模式 + `bg-transparent` + 禁 `bg-black/`」。
4. 定向 `npx vitest run` 上述三个测试文件：**4 文件 / 54 例全绿**；`tsc -p tsconfig.web.json --composite false --incremental`（含 hooks-guard / airspace-guard / check-reuse / ui-guard 等守卫链）0 错误。按契约 417 **未跑全量**。
5. **待用户实测**：浅色模式下展开子代理执行过程（⤢）、新建 / 编辑工作区、放大 HTML 代码块预览 —— 会话列不再出现黑灰方块，仅卡片自身投影悬浮；遮罩仍能点空白关闭并阻断底层误触。

### 2026-10-24 模态遮罩原语与静态门禁根治保障
1. `src/renderer/src/layers/LayerSurface.test.tsx`：断言未传背景类时 `window` 自动注入 `modal-backdrop`，`column` 自动注入 `bg-transparent`。
2. `src/renderer/src/components/WorkflowRail.test.tsx`：断言大窗遮罩含 `modal-backdrop` 且不含 `bg-black/`。
3. `src/renderer/src/components/FolderBrowserModal.test.tsx`：断言选择器遮罩含 `modal-backdrop` 且不含 `bg-black/`。
4. `src/renderer/src/components/AirspaceMigration.test.tsx`：断言 `SelectionViewerModal` 遮罩含 `modal-backdrop` 且不含 `bg-black/`。
5. `scripts/ui-guard.mjs --selftest`：U8 规则 7 种 JSX 违规与 4 种 CSS 破坏形态反例自检全部通过。
6. `npx vitest run` 覆盖上述 7 个测试文件 **56 例全绿**；`npm run typecheck` 静态门禁链通过。
