# 4.379 桌面工作区文件面板多开编辑（左树 + 右多标签）· 文件树 / 变更列表主动收起（Ctrl+B）· 代码默认直编与 Markdown 预览⇄编辑 · 右栏一键放大上提全 Tab 共享（2026-12-14）

> 对应更新：2026-12-14 追加 · 归属模块：桌面端工作区 / RightDock 面板（文件 · 变更）· 涉及端：桌面客户端 · 模块编号：§4.379

## 一、背景与用户诉求

用户在使用右侧面板管理文件时提出三件诉求：

1. 「现在不能多开文件预览，对吧，就一个槽位抢占式替换」—— 想同时开多个文件互相参照；
2. 「也不能像内置浏览器一样一键放大收起」—— 想给编辑区腾空间；
3. 「文件编辑最好能和文件树一起展示，如果用户主动选择收起文件树，也可以，就像 vscode 里一样」—— 要 VS Code 式「左树 + 右编辑区」，且树可主动收起。

随后拍板四个细节：**① 左树右编**；**② 单击直接常驻多开**（不用斜体临时槽）；**③ 变更 Tab 同步统一**为「左变更列表 + 右 Diff」；**④ 编辑态 `Ctrl+S` 保存后保持编辑态**。并追问「这种 ai agent 客户端里都是默认预览，主动开启编辑吗？不是吧？」—— 确认代码文件应当**打开即直接可编辑**，只有富渲染文档（Markdown / HTML）才以渲染预览为默认态。

## 二、根因分析与判据

判据为**三处功能设计遗漏**（不是纯 bug）：

* **文件槽位只规划了「一个」**：`WorkspacePanelView.file` 自建立起是单个对象，文件树点击 / AI 正文文件 chip / 全局搜索命中 / Diff 页「查看完整文件」都直接覆盖它 —— 同一交互的「多开」从未被规划成会话级数据，旧文件虽有后台草稿却从界面消失。
* **分栏只规划了「被动响应」**：`panelPaneWidths.derivePaneLayout()` 只在面板窄于阈值时切单栏（契约 751），宽屏下没有「用户主动收起列表」这一态；且旧布局是「左预览 + 右文件树」，与 VS Code 肌肉记忆相反，点开文件后整棵树会横跳。
* **放大入口只挂在网页面板**：`chatStore.toggleDockFocus()` 底层早已作用于全部 Tab（收起左侧会话栏 + 突破 1140px 上限），但按钮只写在 `WebBrowserPanel` 工具区，文件 / 变更 / 搜索 / 终端都摸不到。
* **编辑入口只按「先看后改」规划**：早期先做 highlight.js 只读源码预览、后来补 CodeMirror 编辑，于是代码文件也要「点铅笔」才进编辑；而 CodeMirror 已具备高亮 / 行号 / 折叠 / Sticky Scroll / git 色条 / VS Code 风查找替换 / 选区投递，只读壳对代码文件是纯多余层。

## 三、详细设计与技术实现

### 1. 状态层：多开标签的纯逻辑真源（`workspaceTabs.ts`）

新增 `src/renderer/src/components/workspace/workspaceTabs.ts`（零 React / DOM，供 store、面板、标签栏、文件事件计划与单测共享）：

* `WorkspacePanelView` 增 `openFiles[]` / `activeFilePath` / `fileTreeCollapsed` / `changesListCollapsed`，旧 `file` 保留为**兼容字段**并与激活标签严格同步（`chatStoreTypes.ts`）。
* `openFileTab`（已开则复用槽位并更新行号 / 来源，未开则追加）、`activateFileTab`、`closeFileTabs`（关闭激活项落到相邻标签；**关掉最后一个标签自动把 `fileTreeCollapsed` 复位为 false**，避免「刚在树里点开文件树就自己消失」）、`normalizeWorkspaceView`（补丁合并 + 去重 + 兼容旧 `file` 入参）、`collectDirtyPaths` / `isFilePreviewSnapDirty` / `findFilePreviewSnap`。
* `computeDisambiguatedDirs`：同名文件从末尾父目录向上逐层扩展出**最小可区分后缀**（`src/main/index.ts` 与 `src/renderer/index.ts` → `main` / `renderer`；仍碰撞则 `a/components` / `b/components`）。

### 2. 布局层：第三种分栏态（`panelPaneWidths.ts`）

`derivePaneLayout()` 增 `collapsed-list` 模式（宽屏下用户主动收起列表）：`listWidth = 0`、`previewWidth = 面板全宽`；与既有 `single`（窄态单栏，阈值 `files` 384px / `changes` 404px）互不覆盖 —— **窄屏只看 `narrowShowList`，绝不改写用户主动收起偏好**，拖宽或点放大后自动恢复双栏。左树收窄宽度仍取 `settings.treeMiniWidth`（180~320，默认 240），变更列表取 `cs.changesWidthPreview`。

### 3. 组件层：左列表 + 分隔条 + 右详情（`WorkspacePanel.tsx`）

* DOM 顺序改为 **左列表 `<aside>` → 中间拖拽把手 → 右详情 `<aside>`**；无打开文件时列表占满整宽（不出现大片空白编辑区），有详情时收窄。
* 收起态一律 `width: 0 + overflow-clip + pointer-events-none` **保活不卸载**（已展开目录、过滤词、滚动位、草稿零丢失，契约 751），并同步 `el.inert`（收起瞬间把滞留焦点 blur 掉，杜绝 `aria-hidden` 焦点告警与 0px 不可见按钮被 Enter 误触发）。
* 分隔条：只收主键、绑 `pointerId`、3px 位移阈值、`pointercancel` / `lostpointercapture` 回滚不落盘、双击恢复默认宽；向右拖加宽左树（左列表在左）。
* **`Ctrl/Cmd+B` 统一布局命令**：`shortcuts.ts` 在「右侧面板已开 + 当前是 files/changes 且有详情」时派发 `cs:toggle-workspace-list` 自定义事件，由挂载中的 `WorkspacePanel` 执行 —— **窄态单栏翻 `narrowShowList`（立即见效）、宽屏翻 `listCollapsed`**；面板未挂载时回落 store 的 `toggleWorkspaceListCollapsed`。`e.repeat` 直接忽略（长按不抖动），终端与覆盖层让位。
* 标签右键「在文件树中定位」：自动展开祖先目录、清过滤词、`treeScroll.preempt()` 抢占滚动恢复、目标行闪亮（`revealRequest` 按 `nonce` 单调消费，`roots` 引用变化不打断）。

### 4. 标签栏与批量关闭（`EditorTabBar.tsx` / `UnsavedTabsDialog.tsx`）

* `EditorTabBar`（`h-9`）：滚轮横滑 + 两端渐隐 + 同名目录弱化消歧；**定宽 16px 槽位**让「未保存圆点 `•`」与「关闭 `×`」原地互换（hover 不抖宽）；中键关闭（`mousedown` 同时 `preventDefault` 防系统自动滚动图标）；右键菜单「关闭 / 关闭其他 / 关闭右侧 / 关闭已保存 / 关闭全部 / 在文件树中定位 / 复制相对路径」；右侧「全部已开文件」下拉（`PopoverSurface` portal + `fitViewport` + `useEscClose`，`hidden` 变真时自动收起）；`role="tablist"` 补 `←/→/Home/End` 键盘导航与激活标签滚入视野。
* `UnsavedTabsDialog`：单 / 批量共用一个确认弹窗（`DialogFrame` + `LayerScopeProvider scope="window"` + `aria-modal` + 焦点圈定），批量时列出全部脏文件并按父目录消歧，限高滚动；离场动画期间用 `lastDirtyPathsRef` 缓存最后一次非空列表防文案跳变；打开期间捕获阶段吞掉 `Ctrl/Cmd+S`（防穿透 `ChatView` 误建 Sidechat 把弹窗连同面板一起卸掉）。

### 5. 直接可编辑与 Markdown / HTML 双态（`FilePreview.tsx` + 新 `filePreviewHelpers.ts` / `FilePreviewChrome.tsx`）

* **代码 / 配置 / 纯文本**：打开即 `edit`（不抢焦点 —— 只渲染编辑器，不 `focus()`；点进代码区才落光标），取消「只读源码 ⇄ 编辑」两态与铅笔按钮；`Ctrl+S` 保存后**保持编辑态**（`stayMode = 当前 mode`）。
* **Markdown / HTML**：默认渲染预览，顶栏只留 `预览 ⇄ 编辑` 二态；编辑态改了内容直接点「预览」**按当前草稿实时渲染**（不弹丢弃框），顶部出「正在实时预览未保存草稿 + 保存」横幅。
* **只读 / 截断 / 二进制**：工作区外只读文档仍 `source` 只读；`>2MB` 截断文件停在只读源码，点铅笔先 `fsRead(path, true)` 拉全量再进编辑；二进制（首 8KB 含 NUL）只给提示不挂编辑器。
* **`Ctrl/Cmd+S` 捕获阶段仲裁**（`evaluatePreviewSaveShortcut`）：焦点在预览区 / 标签栏 / `document.body` 时由 `FilePreview` 先拦截（`preventDefault + stopImmediatePropagation`），不再被 `ChatView` 的冒泡监听劫持去新建 Sidechat；焦点在主 Composer / 终端 / 覆盖层时照常放行。`FilePreview` 容器 `tabIndex={-1}` 保证点预览正文后焦点落在容器内而非 `document.body`。
* 顶栏 / 横幅 / 更多菜单 / 外部打开菜单 / 未保存确认框抽到 `FilePreviewChrome.tsx`，编辑器状态机留在 `FilePreview.tsx`（架构体量棘轮内）。

### 6. 写盘安全与外部改盘（新 `fileSaveCoordinator.ts` + `fsEventPlan.ts`）

* **跨挂载串行写盘**：`enqueueFileSave` 按 `(sessionId, canonicalPath)` 串行，杜绝「旧写晚到把磁盘退回旧版」；`reconcileSnapshotAfterSave` 在回包时比对 store 最新 `draft` —— 保存期间又改了（D1 → D2）只把 `baseline` 推进到 D1，**绝不清掉 D2**；`subscribeFileSaved` 让存活实例同步推进本地基线（自保存不会被自己判成「AI 冲突」）。
* **关闭前安全写盘**（`safeWriteDraftForClose`）：批量「保存并关闭」不再直接 `fsWrite`，而是先重读磁盘核对 `baseline`、二进制 NUL、`>2MB` 截断、已确认冲突三签名，并区分 orphan（允许重建）与权限 / 占用错误（阻断）；会话已进删除墓碑时中止且禁止回写 store。冲突项保留标签、自动激活并递增 `fsProbeNonce` 拉出冲突横幅。
* **重读裁决统一**（`classifyReloadedDiskContent`）：外部改盘按「二进制（脏→报错保草稿 / 干净→只读）/ 脏草稿冲突 / 脏草稿与磁盘相同→收口 / 截断降级」分流；`readGenRef` 单调读盘代次让滞后的 `reloadFromDisk` / `enterEdit` 全量回包 / 删除探针一律作废，不覆盖更新态；冲突消解后自动清掉过时横幅。
* **多标签文件系统事件**（`fsEventPlan.ts`）：改名 / 移动遍历 `openFiles[]` 原地 rebase 全部标签与快照键；删除时干净标签自动关闭、脏标签保留进 orphan 态。

### 7. 一键放大上提与入口去重（`RightDock.tsx` / `WebBrowserPanel.tsx`）

* `RightDock` 顶栏最右新增 `data-action="dock-focus"` 按钮（`Expand` / `Shrink` + `aria-pressed`），**文件 / 变更 / 搜索 / 终端 / 网页全 Tab 共用同一入口**，复用既有 `toggleDockFocus`（收起左侧会话栏、按 `clampFocusPanelWidth` 突破 1140px 上限，放大态内仍可拖拽微调、双击重置，绝不污染会话持久化宽度，契约 744）。
* `WebBrowserPanel` 工具区重复的放大按钮移除（图标导入一并清掉），Tooltip 文案通用化为「放大右侧面板 / 还原布局」。

### 8. i18n 与设置页

`i18n/domains/files.ts` 补 21 个中英键（标签关闭族 / 全部已开文件 / 复制路径结果 / 未保存徽标 / 草稿预览横幅 / 批量未保存标题与按钮 / 保存成功与失败 / 冲突跳过提示 / 收起展开列表），`panels.ts` 放大文案通用化，`settings.ts` 新增 `shortcutToggleWorkspaceList` 并登记进设置页快捷键清单与分类搜索索引（搜「文件树 / 变更列表」可命中）。

## 四、验证与待实测

* **定向单测（按契约 417 未跑全量）**：15 个相关文件 / **170 例全绿**（`workspaceTabs` / `panelPaneWidths` / `fsEventPlan` / `fileSaveCoordinator` / `WorkspacePanel.multiTab` / `WorkspacePanel.committed` / `FilePreview.switchSave` / `FilePreview.toolbarAndDiffOverview` / `FilePreview.deleted` / `FilePreview.gitBase` / `WebBrowserPanel.popupFocus` / `sessionMemoryLifecycle` / i18n parity & purity / `packGate.smoke` 基建自检），零 unhandled error。
* **类型检查**：`typecheck:node` / `typecheck:tests` / `typecheck:mobile` / `tsc --noEmit -p tsconfig.web.json` 四段 exit 0。
* **静态守卫与 lint**：`arch-budget-guard` / `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `check-deps` / `split-i18n --selftest` 全绿；涉改 20 个源码文件 `oxlint` 0 warning / 0 error。
* **只读交叉审核**：原生子代理 + Kimi XAgent 双路共 4 轮（每轮列出 P0/P1/P2 后修复再复审），最终 **VERDICT: PASS**，无残留缺陷。
* **待用户实测**：① 点开多个文件（含两个同名 `index.ts`）→ 左树右多标签、同名标签显示父目录；切标签草稿与滚动位不丢。② `Ctrl+B` 或点列表收起按钮 → 树原地收起、编辑区铺满；再按恢复；关掉最后一个标签树自动展开。③ 拖分隔条调宽、双击复位。④ 代码文件打开即可改，`Ctrl+S` 保存后仍在编辑态；焦点在标签栏 / Markdown 预览区按 `Ctrl+S` 只保存不建 Sidechat；焦点回聊天框 `Ctrl+S` 仍建 Sidechat。⑤ Markdown 默认预览 → 编辑改内容 → 切回预览看到草稿实时渲染。⑥ 改两个标签后右键「关闭全部」→ 汇总确认；磁盘被外部改过的文件点「保存并关闭」被跳过并自动激活展示冲突。⑦ 顶栏 `⤢` 在文件 / 变更 / 网页 Tab 都可放大还原，网页工具栏不再有第二个放大按钮。

## 五、行为口诀

> **「文件面板是编辑器 —— 单击即常驻多开、已开只聚焦；树可主动收起但绝不卸载；放大按钮归顶栏，全 Tab 共用一个；代码打开就能改，文档先看渲染再改；关闭前必读盘，基线不符绝不写」**

> [← 返回总览](../index.md)
