# 4.214 移动端与桌面端已归档会话批量多选与按项目一键全选管理体系 · Radio-Checkbox 视觉心智 · 项目三态联动全选 · 移动端多选吸底操作栏与返回键拦截 · 左右滑动手势互斥 · 批量还原与删除二次确认

## 1. 业务背景与用户痛点

随着用户日常频繁使用 CyberSlots 进行对话分发、多角色赛马与工作区任务演进，归档列表中的会话数量持续累积。在此前的归档管理体系中，系统虽然已支持按天批量清理（`ArchiveCleanupSheet`）以及单条卡片左右滑动/按钮进行还原或删除，但在日常精细化管理会话时，仍存在明显的功能设计遗漏与交互痛点：
1. **多选与批量管理能力缺失**：当用户需要挑选一部分特定会话批量还原，或者针对某个测试项目下的多个归档会话进行集中删除时，只能依赖单条卡片逐一左滑或点击删除，操作链条极其冗长繁琐；
2. **缺乏项目/工作区维度的一键全选**：在「文件夹」视图模式下，会话已按项目聚合展示，但项目组头仅提供折叠/展开与清空整组操作，无法灵活地“勾选该项目下的全部会话”并与其它会话自由组合批量操作；
3. **移动端手势与点击冲突风险**：移动端会话卡片原先承载了左滑露出删除、右滑露出还原的滑动手势。若直接在卡片上引入多选框，在单手操作与上下滑动长列表时，极易误触横向滑动手势，与点按勾选产生严重冲突；
4. **批量高危删除的安全防线要求**：批量删除涉及不可逆的数据销毁，必须具备严格的二次确认保护，防止手滑误操作导致多个重要会话被误删。

---

## 2. 根因分析与判据结论

- **黄金判据归类**：
  - **功能设计遗漏与补齐**：原归档管理规划了按天清理与单条操作，遗漏了灵活的“自由多选 + 按项目一键全选”批量管理能力；
  - **交互体验重构与手势互斥收口**：移动端多选模式下卡片左右滑动手势的互斥阻断，以及系统物理返回键拦截退出多选模式的闭环收口。

---

## 3. 全链路落地细节与架构设计

### 3.1 模式开关与入口交互设计

1. **桌面端（`ArchivedView.tsx`）**：
   - 在归档弹窗顶部操作区（搜索栏同排操作按钮组）新增多选模式切换按钮（`CheckSquare size={15}`）；
   - 接入统一 `<Tip>` 悬浮提示（`archivedBatchSelect` / `archivedBatchExit`）；
   - 点击后在常规浏览模式与批量选择模式之间平滑切换，退出多选模式时自动清空 `selectedIds`；
   - 激活时呈现品牌金柔和底衬（`bg-accent/15 text-accent`）。
2. **移动端（`ArchivePage.tsx`）**：
   - 在二级工具栏右侧操作区（日历清理按钮左邻）新增 $34\text{px}$ 独立触控圆钮；
   - 开启时按钮呈现金色高光底衬（`var(--accent-soft)` + `var(--accent)`），并伴随微触觉震动反馈（`haptics.impact('light')`）；
   - 具备完整双语国际化 `aria-label` 与 `title`。

### 3.2 Radio-Checkbox 视觉心智与项目三态联动全选

1. **圆形复选指示器（`SelectionCircle` / `SelectionRadiobox`）**：
   - 采用精致的圆形 Radio-Checkbox 视觉语言，消除直角方框的生硬感：
     - **未选中（`unchecked`）**：$16\text{px}$ 极细浅圆环（`border-line/90`）；
     - **全选中（`checked`）**：品牌金实色圆底（`bg-accent`），居中内嵌白色精准对勾（`<Check size={11} strokeWidth={3} />`）；
     - **半选中（`indeterminate`）**：品牌金实色圆底，居中内嵌白色微细横线（`<Minus size={11} strokeWidth={3} />`）；
2. **项目组头（Folder Header）三态联动与一键全选**：
   - 项目分组头部文件夹图标左侧展示组级复选框；
   - **动态三态推导**：实时计算当前组内包含的有效会话 ID 集合：
     - 全部未选 $\to$ `unchecked`；
     - 部分选中 $\to$ `indeterminate`；
     - 全部选中 $\to$ `checked`；
   - **点击独立响应**：点击组级复选框时通过 `e.stopPropagation()` 阻止触发项目折叠展开动画，直接在“一键全选该组会话”与“取消全选该组”之间切换。

### 3.3 卡片触控优化与手势严格互斥

1. **整卡点击大触控热区与列表选择态单一真源（Selection SSOT）**：
   - 开启批量选择模式后，桌面端与移动端卡片左侧平滑滑入复选框；
   - 点击整张卡片任意非按钮区域均直接触发选中切换（`onToggleSelect`）；
   - 严格遵照 `AGENTS.md` 第 149 条规范，**彻底移除卡片选中态的金色外框（`border-accent/35`）与高亮底色（`bg-accent/10` / `color-mix`）**，卡片本体恒定保持中性底板与 `border-transparent`；
   - 彻底根除相邻两行同时选中时 1px 边框叠加变成 2px 粗边及圆角拼接凹痕缺陷，彻底杜绝多选或全选时整屏刺眼金黄的视觉过载；
   - 选中状态完全且唯一由左侧专属的圆形复选框（`SelectionCircle` / `SelectionRadiobox`：未选为纤细圆环、全选为金色实底白色对号）作为单一权威真源（SSOT）清晰表达；
2. **移动端滑动手势硬拦截（Gesture Guard）**：
   - `ArchivePage.tsx` 的 `ArchivedCard` 在 `onTouchStart` 中前置守卫：
     ```ts
     const onTouchStart = (e: React.TouchEvent): void => {
       if (selectionMode) return;
       // ...手势滑动追踪逻辑
     };
     ```
   - 彻底阻断多选模式下的左右滑动手势（Swipe-to-reveal），消除单手滚动或点按时误触发横向滑动的冲突。

### 3.4 吸底/悬浮批量操作栏与系统返回键拦截

1. **移动端吸底毛玻璃操作栏**：
   - 采用贴底悬浮通栏设计，外层去除生硬实线边框，采用极淡微细线（`border-t border-line/40`）与毛玻璃底衬（`color-mix` + `backdrop-filter: blur(20px)`），适配 `env(safe-area-inset-bottom)` 安全区；
   - **左侧**：展示已选计数（如 `已选 2 项`）与「全选 / 取消全选」快速切换按钮；
   - **右侧**：配备「还原 (N)」浅金按钮、「删除 (N)」实色红底危险大钮与「完成」退出按钮；
2. **移动端物理返回键拦截（`useBackIntercept`）**：
   - 挂载 `useBackIntercept(selectionMode, () => { setSelectionMode(false); setSelectedIds(new Set()); })`；
   - 用户在手机端开启批量模式后，按下系统返回键（或全面屏手势边缘侧滑返回）优先退出多选模式，绝不意外跳出归档页面。
3. **桌面端批量操作条**：
   - 搜索框下方以圆角卡片浮现（`rounded-xl border border-accent/30 bg-accent/5 px-3 py-1.5`），包含全选/反选、已选计数、批量还原与批量删除入口。

### 3.5 批量高危删除二次确认与执行反馈

1. **二次确认弹窗防误触**：
   - 选中 $N$ 项并点击「删除」后，严禁静默直接执行，统一弹出应用内二次确认弹窗（桌面端 `ConfirmDialog` / 移动端 `ConfirmDialog`，文案形如 `永久删除选中的 N 个归档会话？此操作不可逆`）；
2. **原子执行与防重入**：
   - 确认后进入批量执行，设置 `batchDeleting` / `cleaningBatch` 忙碌状态，按钮挂载 `BrandSpinner` 并禁用重复点击；
   - 逐条调用底层接口删除并在完成后弹出结果 Toast 提示（如 `已清理 N 个归档会话`）；
   - 执行完成后自动清空选区并退出多选模式。

---

## 4. 涉及文件清单

| 文件路径 | 变更性质 | 变更内容概要 |
|---|---|---|
| `src/renderer/src/components/ArchivedView.tsx` | 桌面端视图 | 增加 `batchMode` 批量多选模式、`SelectionCircle` 圆形三态多选框、项目级全选、批量还原与删除二次确认；收口移除选中行金色外框与金底（契约 149） |
| `src/renderer/src/components/ArchivedView.test.tsx` | 桌面测试 | 补充桌面端批量多选模式、项目组全选与批量删除二次确认的单元测试 |
| `src/renderer/src/i18n/domains/shell.ts` | 桌面国际化 | 增加批量选择、全选、批量还原、批量删除等中英文词条 |
| `mobile/src/pages/ArchivePage.tsx` | 移动端页面 | 增加 `selectionMode` 批量多选模式、`SelectionRadiobox` 组件、项目组头联动勾选、手势拦截、吸底操作栏与返回键拦截；收口移除选中卡片金色外框与金底（契约 149） |
| `mobile/src/pages/ArchivePage.test.tsx` | 移动端测试 | 补充移动端批量多选模式、项目组全选与批量删除二次确认的单元测试 |
| `mobile/src/i18n/types.ts` | 移动国际化 | 增加移动端批量管理中英文词条类型定义 |
| `mobile/src/i18n/zh.ts` | 移动中文 | 补充移动端批量管理中文翻译 |
| `mobile/src/i18n/en.ts` | 移动英文 | 补充移动端批量管理英文翻译 |
| `AGENTS.md` | 规范沉淀 | 沉淀第 142 条「双端已归档会话批量多选与按项目全选交互契约」与第 149 条「列表选择态指示单一真源与去彩色行底契约（强制）」 |

---

## 5. 验证与自动化测试结果

1. **双端自动化单元测试（Vitest）**：
   - `src/renderer/src/components/ArchivedView.test.tsx`：3 项测试全量通过，覆盖常规渲染、文件夹折叠排序，以及新增的批量多选/项目全选/批量删除；
   - `mobile/src/pages/ArchivePage.test.tsx`：7 项测试全量通过，覆盖移动端渲染、双向手势、天数清理抽屉，以及新增的批量多选/项目全选/批量删除二次确认；
   - `mobile/src/components/ArchiveCleanupSheet.test.tsx`：按天批量清理抽屉保持 100% 绿灯；
2. **静态类型检查与架构守卫**：
   - `npm run typecheck:node`：通过；
   - `npm run typecheck:web` + `scripts/hooks-guard.mjs`（462+ 文件 React Hook AST 守卫）：100% 零错误通过；
   - `npx tsc --noEmit -p mobile/tsconfig.json`：通过。

---

> **后续演进**：已归档会话批量删除与清理流程，已进一步升级为全局单飞互斥闸、实时对账防误杀、实时进度可视化与随时停止中止体系，详见 [4.241 双端归档会话批量删除全局互斥闸与实时进度及随时中止体系](04-241-archived-sessions-batch-delete-mutex-progress-and-abort.md)。
