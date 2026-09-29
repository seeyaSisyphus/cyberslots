# 4.267 全工程弹窗与浮层关闭按钮正圆化（rounded-full）重构与自动任务弹窗顶栏去硬线（2026-09-28）

## 1. 背景与用户反馈

用户在桌面端使用自动任务功能时提出两项明确视觉优化诉求：
> 「自动任务弹窗，header下的分隔线就不要了吧，不然分隔线太多了。关闭按钮悬浮后是方块背景呢？需要改成圆角的吗」

**现象分析与排查**：
1. **顶栏多重分割线堆叠**：在自动任务管理弹窗（`ScheduledView`）中，弹窗外壳已有 `border border-line`，顶栏又带有 `border-b border-line` 横贯通栏，而列表态的每个任务卡片均自带 `border border-line` 外框，表单编辑态更包含名称、执行目标、计划、工作区等大量带边框表单项。顶栏实线与下方的卡片边框形成紧凑平行的硬线冲突，产生明显的视觉割裂与线框过载感。
2. **关闭按钮悬浮方块背景缺陷**：`ScheduledView` 及全工程多个历史弹窗组件中，右上角关闭按钮使用了 `rounded-md p-1` 或 `rounded-lg p-1` 等类名。在 24×24px 或 28×28px 的小尺寸图标按钮上，`rounded-md`（6px 圆角）甚至 `rounded`（4px 圆角）使鼠标悬浮时触发的 `hover:bg-bg-hover` 底色呈现为近乎直角的生硬方块；而按照项目全局设计契约（契约 43），1:1 图标按钮必须为正圆（`rounded-full`）。

**判据**：
属于**功能设计遗漏与设计规范收拢（全局一致性收口）** —— 弹窗关闭按钮此前在各模块独立编写时缺乏统一的闭环规范约束，导致部分页面使用了 `rounded-md / rounded-lg / rounded` 产生生硬方块背景；顶栏边框也未按全应用「去硬线、去嵌套框」的一体化设计演进收口。

---

## 2. 核心改进

### 2.1 自动任务弹窗顶栏去硬线与视觉呼吸节奏重整
* **移除顶栏硬分割线**：移除 `ScheduledView.tsx` 顶栏容器的 `border-b border-line`，解除顶栏与下方列表内容之间的硬实线切割。
* **重整上下内边距节奏**：
  - 顶栏微调为 `px-5 pb-2 pt-4`（顶部到标题保持 16px，标题下方留 8px）；
  - 滚动内容区调整为 `px-5 pb-5 pt-2`（顶部与顶栏留白叠加为自然的 16px，底部保持 20px 与卡片外角呼应）；
  - 整体视觉层次由生硬的边框分割演进为温润的留白空间层级，彻底消除多层实线边框堆叠的杂音。

### 2.2 全工程弹窗与浮层关闭按钮 1:1 正圆（rounded-full）重构
对全工程（桌面端与移动端）所有模态弹窗、全屏放大卡片与贴底抽屉的关闭按钮展开地毯式排查与统一收敛：
* **尺寸与圆角标准**：统一采用 `flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95`（移动端适配 `active:scale-90 active:bg-bg-hover`）。
* **交互与无障碍完备**：补齐 `<Tip content={t('close')}>` 悬浮提示与 `aria-label={t('close')}` 屏幕阅读器语义。
* **覆盖范围**：
  1. **桌面端弹窗族（16 处）**：
     - `ScheduledView.tsx`（自动任务主弹窗）；
     - `SessionPickerModal.tsx`（选择关联会话弹窗）；
     - `RunDetailModal.tsx`（运行详情弹窗）；
     - `ArchivedView.tsx`（已归档对话管理弹窗）；
     - `FolderBrowserModal.tsx`（文件夹选择模态窗）；
     - `WorkspaceDialog.tsx`（新建/重命名工作区弹窗）；
     - `SessionWorkspaceDialog.tsx`（工作区目录管理弹窗）；
     - `SubagentTranscript.tsx`（子代理执行转录大窗）；
     - `RaceView.tsx`（赛马泳道放大 `LaneZoom`）；
     - `ArtifactZoom.tsx`（赛马产物 Markdown 放大窗，关闭与下载按钮同构）；
     - `WorktreeMergePanel.tsx`（Worktree 合流面板）；
     - `FileTree.tsx`（文件删除确认 `DeleteConfirmModal`）；
     - `SelectionViewerModal.tsx`（选区与批注快照大窗）；
     - `SettingsView.tsx`（数据目录迁移 `DataDirMigrateDialog`）；
     - `HtmlPreviewZoom.tsx`（HTML 实时预览全屏放大窗）；
     - 内置浏览器小窗族（`WebExternalAnnotateDialog` / `WebPermissionDialog` / `WebPasswordSaveDialog` / `WebAcceptCompareDialog`）。
  2. **移动端抽屉与小窗族（4 处）**：
     - `CronSheet.tsx`（移动端自动任务抽屉）；
     - `ServerSelectSheet.tsx`（网络中继链路切换抽屉）；
     - `DatePickerSheet.tsx`（日期选择贴底抽屉）；
     - `TimePickerSheet.tsx`（时间选择贴底抽屉）。

---

## 3. 涉及文件清单

* `src/renderer/src/components/ScheduledView.tsx`：移除顶栏 `border-b`，更新顶栏与内容区间距，重构关闭按钮为 `rounded-full` 并补充 `<Tip>`。
* `src/renderer/src/components/ArchivedView.tsx`：更新右上角关闭按钮为 `rounded-full` 搭配 `<Tip>`。
* `src/renderer/src/components/FolderBrowserModal.tsx`：更新右上角关闭按钮为 `rounded-full`。
* `src/renderer/src/components/WorkspaceDialog.tsx`：更新右上角关闭按钮为 `rounded-full`。
* `src/renderer/src/components/workspace/SessionWorkspaceDialog.tsx`：更新关闭按钮为 `rounded-full`。
* `src/renderer/src/components/SubagentTranscript.tsx`：更新模态关闭按钮为 `rounded-full`。
* `src/renderer/src/components/race/RaceView.tsx`：更新 `LaneZoom` 关闭按钮为 `rounded-full`。
* `src/renderer/src/components/race/ArtifactZoom.tsx`：更新关闭与下载按钮为 `rounded-full`。
* `src/renderer/src/components/WorktreeMergePanel.tsx`：更新合流面板关闭按钮为 `rounded-full`。
* `src/renderer/src/components/workspace/FileTree.tsx`：更新删除弹窗关闭按钮为 `rounded-full`。
* `src/renderer/src/components/SelectionViewerModal.tsx`：关闭按钮 `rounded-lg` 改为 `rounded-full`。
* `src/renderer/src/components/SettingsView.tsx`：更新数据目录迁移弹窗关闭按钮为 `rounded-full`。
* `src/renderer/src/components/HtmlPreviewZoom.tsx`：更新关闭按钮为独立 `rounded-full`。
* `AGENTS.md`：在根目录沉淀第 234 条契约，建立弹窗关闭按钮 1:1 正圆与顶栏去硬线规范。
* `src/renderer/src/components/WebPermissionDialog.tsx`：更新关闭按钮为 `rounded-full`。
* `src/renderer/src/components/WebPasswordSaveDialog.tsx`：更新关闭按钮为 `rounded-full`。
* `src/renderer/src/components/WebAcceptCompareDialog.tsx`：更新取消按钮为 `rounded-full`。
* `src/renderer/src/components/cron/SessionPickerModal.tsx`：更新关闭按钮为 `rounded-full`。
* `src/renderer/src/components/cron/RunDetailModal.tsx`：更新关闭按钮为 `rounded-full`。
* `mobile/src/components/CronSheet.tsx`：更新移动端关闭按钮为 `rounded-full`。
* `mobile/src/components/ServerSelectSheet.tsx`：更新移动端关闭按钮为 `rounded-full`。
* `mobile/src/components/cron/DatePickerSheet.tsx`：更新移动端关闭按钮为 `rounded-full`。
* `mobile/src/components/cron/TimePickerSheet.tsx`：更新移动端关闭按钮为 `rounded-full`。
* `src/renderer/src/i18n/domains/transcript.ts` & `CompactionCard.tsx`：压缩释放词条由 `saved` 重命名为 `tokensSaved`，消解与 `settings.saved` 跨域命名冲突。
* `AGENTS.md`：在根目录沉淀第 233 条契约，建立弹窗关闭按钮 1:1 正圆与顶栏去硬线规范。
* `docs/features/index.md` & `docs/features/00-changelog.md`：同步新特性条目与最后更新记录。
* `docs/features/04-features/README.md`：注册 4.267 模块索引。

---

## 4. 验证结果

1. **类型检查**：`npm run typecheck`（Node + Web 双编译器、548 个 hooks-guard 文件、966 个 check-reuse 文件全部通过，零错误）。
2. **单元测试回归**：`npx vitest run src/renderer/src/components/ArchivedView.test.tsx src/renderer/src/components/FolderBrowserModal.test.tsx src/renderer/src/components/ScheduledView.lastRun.test.tsx src/renderer/src/components/cron/SessionPickerModal.test.tsx` 4 个测试套件 25 项用例全量通过。
3. **视觉与交互对齐**：全端弹窗关闭按钮在 hover/active 态下均呈现柔和正圆形背景，自动任务弹窗顶栏实线消除，视觉通透统一。

---

> [← 返回总览](../index.md)
