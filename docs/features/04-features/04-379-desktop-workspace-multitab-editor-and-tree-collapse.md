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

* `EditorTabBar`（`h-10`，与右侧 Rail 首个文件图标底边对齐；文件树顶栏同为 `h-10`）：滚轮横滑 + 两端渐隐 + 同名目录弱化消歧；**定宽 16px 槽位**让「未保存圆点 `•`」与「关闭 `×`」原地互换（hover 不抖宽）；中键关闭（`mousedown` 同时 `preventDefault` 防系统自动滚动图标）；右键菜单「关闭 / 关闭其他 / 关闭右侧 / 关闭已保存 / 关闭全部 / 在文件树中定位 / 复制相对路径」；右侧「全部已开文件」下拉（`PopoverSurface` portal + `fitViewport` + `useEscClose`，`hidden` 变真时自动收起）；`role="tablist"` 补 `←/→/Home/End` 键盘导航与激活标签滚入视野。
* `UnsavedTabsDialog`：单 / 批量共用一个确认弹窗（`DialogFrame` + `LayerScopeProvider scope="window"` + `aria-modal` + 焦点圈定），批量时列出全部脏文件并按父目录消歧，限高滚动；离场动画期间用 `lastDirtyPathsRef` 缓存最后一次非空列表防文案跳变；打开期间捕获阶段吞掉 `Ctrl/Cmd+S`（防穿透 `ChatView` 误建 Sidechat 把弹窗连同面板一起卸掉）。

### 5. 直接可编辑与 Markdown / HTML 双态（`FilePreview.tsx` + 新 `filePreviewHelpers.ts` / `FilePreviewChrome.tsx`）

* **代码 / 配置 / 纯文本**：打开即 `edit`（不抢焦点 —— 只渲染编辑器，不 `focus()`；点进代码区才落光标），取消「只读源码 ⇄ 编辑」两态与铅笔按钮；`Ctrl+S` 保存后**保持编辑态**（`stayMode = 当前 mode`）。
* **Markdown / HTML**：Markdown 与可静态渲染的 HTML 默认渲染预览，顶栏只留 `预览 ⇄ 编辑` 二态；编辑态改了内容直接点「预览」**按当前草稿实时渲染**（不弹丢弃框），顶部出「正在实时预览未保存草稿 + 保存」横幅。可编辑未截断且去脚本后无静态主体的 HTML（如 Vite/Vue 入口）首次打开直接进编辑，显式切回 Preview 才停留预览（见第 12 节）。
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
* **2026-12-15 收口：放大态按会话隔离** —— 全局单布尔 `dockFocus` 改为纯内存映射 `dockFocusBySession: Record<sessionId, boolean>`（`chatStoreTypes.ts` / `chatStore.ts` / `chatStoreHelpers.ts`），`toggleDockFocus(sessionId?)` 缺省作用于当前 `activeSessionId`；`resolveDockFocusSidebarPatch()` 在切会话 / 新建 / 切总控台 / 归档 / 删除会话 / 面板收起与重展时原子同步侧栏接管与恢复（两个放大态会话互切保留原 `dockFocusSidebar`，收起面板释放侧栏、重展重新接管）；仅 `fork-to-engine` 继承放大态，`forkSession` / `adoptBranchedSession` 与新建会话不继承；后台 `webOpenInPanel(..., true)` 只写目标会话键、不折叠前景侧栏；`RightDock` / `WebBrowserPanel` / `SessionUsageChip` / `useLayoutWake` 均按 `sessionId` 读取（契约 811 更新）。
* **2026-12-15 收口：全 Tab 宽度过渡** —— 新增 `rightDockWidth.dockWidthTransitionClass()`（`transition-[width] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]`，与左侧栏同频同曲线），覆盖 `WorkspacePanel` / `SearchPanel` / `TerminalPanel` / `SideChatPanel` / `PlanDocPanel` / `WebBrowserPanel` 及占位态；Dock 左缘与内部分隔条拖拽期关闭过渡保持 1:1 跟手；`WorkspacePanel` 结构切换（有无预览 / 切 Tab / 切会话）用双 rAF 落位防首帧撑宽，RightDock 机身锁宽消除分隔条挂载/卸载造成的 ±4px 跳宽。

### 8. i18n 与设置页

`i18n/domains/files.ts` 补 21 个中英键（标签关闭族 / 全部已开文件 / 复制路径结果 / 未保存徽标 / 草稿预览横幅 / 批量未保存标题与按钮 / 保存成功与失败 / 冲突跳过提示 / 收起展开列表），`panels.ts` 放大文案通用化，`settings.ts` 新增 `shortcutToggleWorkspaceList` 并登记进设置页快捷键清单与分类搜索索引（搜「文件树 / 变更列表」可命中）。

### 9. HTML 静态预览依赖分析与空白引导（2026-12-15 追加，`htmlPreview.ts` / `FilePreviewPanels.tsx` / `FilePreviewChrome.tsx`）

* **背景与判据**：用户打开 Vue/Vite 项目的 `index.html` 后 Preview 整片空白（只有 `<div id="app"></div>` + `<script type="module" src="/src/main.js">`），误以为编辑器坏了。属**功能设计遗漏**：静态预览只规划了静态 HTML 渲染，未规划依赖脚本 / 外部资源的 SPA 入口与空白兜底。
* **静态分析**：`analyzeHtmlStaticPreview()` 有界扫描识别可执行 `<script>`、`type=module` / 外链脚本与外部资源（排除 `application/json` / `importmap` 数据脚本与注释）及空挂载容器 / `<noscript>`，输出 `hasExecutableScript` / `hasExternalOrModuleScript` / `hasExternalResource` / `isEmptyStaticBody` / `likelyEmptyWithoutScripts`；量高 runtime 在 `type: 'height'` 消息附带 `empty` 布尔探针兜底捕获静态扫描未命中的空白渲染页。
* **展示**：命中空 SPA 或运行期 `empty=true` 时不渲染白屏 iframe，改为主题适配引导卡片（说明静态预览已禁用脚本、`cs-preview://` 与 `file://` 均无法执行模块脚本、建议启动 dev server 后在内置浏览器打开），并提供「切换到编辑 / 查看源码」入口；含静态内容但依赖脚本 / 外链资源的页面仍严格渲染静态部分并在顶部出提示条；纯静态 HTML 不显示多余警告；`Preview ⇄ 编辑` 切换（及只读源码切换）旁补琥珀色警告图标与 Tooltip，窄栏收纳进 `···` 菜单顶部提示行。
* **安全边界不变**：`SandboxedHtmlPreview` 仍固定 `policy: { scripts: 'block', external: 'block' }`，`cs-preview://` 响应头 CSP `default-src 'none'` 只放行量高 runtime nonce 脚本，**严禁**为渲染 SPA 放开脚本或外部资源（契约 817）。i18n 补 `fpSwitchToEdit` / `fpHtmlScriptHint` / `fpHtmlEmptyScriptsTitle` / `fpHtmlEmptyScriptsDesc` / `fpHtmlEmptyDocTitle` / `fpHtmlEmptyDocDesc` / `fpHtmlPartialScriptsBanner` 7 个中英键。

### 10. 文件预览首帧缓存与延迟 loading（2026-12-15 追加，`rightPanelMemoryStore.ts` / `filePreviewHelpers.ts` / `FilePreview.tsx`）

* **Tier B 文件正文 LRU**：`rightPanelMemoryStore.ts` 新增 `fileContentLru`（48 项 / 24MB / 单条 ≤ 1M 字符防大文件大图挤爆）及 `getCachedFilePreviewData` / `setCachedFilePreviewData` / `patchCachedFilePreviewGitBase` / `deleteCachedFilePreviewData`；接入会话销毁、大小写不敏感根迁移、`listSessionTierBPathsForMove` / `replaceMovedTierBKeys` 与 `sessionMemoryLifecycle.migrateRightPanelMemoryOnFsEvent` 的文件改名/删除联动；`fileSaveCoordinator` 在保存收敛时刷新缓存，防止切回后台已保存标签时闪旧内容。
* **首帧同步水合 + 后台静默对账**：`filePreviewHelpers.ts` 新增 `resolveInitialFileHydration` / `buildDiskCacheEntry` / `isRevalidatedDiskNoop` / `isSameGitBase` / `isSameFilePreviewSnap` 等纯函数；`FilePreview` 挂载首帧即从脏草稿或 Tier B 缓存同步还原 `text` / `draft` / `imageUrl` / `binary` / `gitBase` / `mode` 并复用已加载的 CodeMirror `desc.support` 语法高亮；后台静默 `fsRead` / `gitBaseContent` 一致时零重渲染 no-op，若期间用户已抢先输入则走 `applyReloadedDiskContent` 保留草稿并正确判冲突；确认删除时同步清状态防止残留事件复活记忆桶；等价快照跳过重复写 `chatStore`。
* **120ms 延迟 loading**：`FilePreview` 与 `SandboxedHtmlPreview` 冷启动未命中缓存时延迟 120ms 才展示转圈，本地快读直接出正文，消除切文件时一闪而过的 loading 闪烁。

### 11. 文件树收展滑轨与目录展开动效（2026-12-15 追加，`WorkspacePanel.tsx` / `FileTree.tsx` / `RightDock.tsx`）

* 列表内层 `[data-workspace-list-inner]` 锁定 `expandedListWidth`（`split` / `collapsed-list` 下固定 `splitLayout.listWidth`，`single` 下锁定 `Math.max(0, treeWidth)`）并保留 `border-r border-line` 与收起/展开按钮，收起/展开 `transition-[width]` 过程中文字行与头部不实时挤压换行或首帧跳位；`single` 模式下预览 / Diff 内层同步固定宽度。
* 目录与多根折叠箭头统一用 `ChevronRight`（展开态 `rotate-90`）。2026-12-15 曾为交互展开加 `transition-transform duration-200 ease-spring` 与 `pane-in` / `animatingDirs` 动画，**2026-12-17 已按用户反馈全部移除**（见第 14 节，目录展开/折叠改即时切换、不影响非交互揭示滚动几何）。

### 12. HTML 空脚本 SPA 默认直进编辑与显式预览偏好（2026-12-16 追加，`filePreviewHelpers.ts` / `filePreviewMemory.ts` / `FilePreview.tsx` / `chatStoreTypes.ts` / `rightPanelMemoryStore.ts`）

* **背景与判据**：用户打开 Vite/Vue 入口 `app/index.html` 时 Preview 固定展示静态降级卡，必须再点「Switch to edit」才能看源码，普通可编辑文本却默认直进编辑。属**功能设计遗漏补齐（默认视图收敛 + 显式偏好与默认写入区分）**；静态降级卡是安全沙箱的预期行为，不改 CSP / 沙箱策略。
* **默认态收敛**：`resolveInitialFileMode` / `resolveLoadedFileMode` / `resolveInitialFileHydration` 统一判定 —— 可编辑、未截断且 `analyzeHtmlStaticPreview(text).likelyEmptyWithoutScripts` 为真的 HTML 首次打开直接进 `edit`；只读、`truncated` 与含静态主体的 HTML 保持 `preview`。沿用既有顶栏警告图标 + tooltip，不新增提示横幅，降级卡不新增按钮。
* **显式偏好与默认写入区分**：`FilePreviewViewState.modeExplicit` 与 `FilePreviewHtmlMemory.explicitMode` 标记用户显式选择（`fileSaveCoordinator.ts` 保存快照透传、`sessionMemoryLifecycle.ts` 派生只读继承剥离草稿但保留显式偏好），旧非显式 `{ mode: 'preview' }` 快照不抵消新默认；用户主动切回 Preview 经 `recordEditableHtmlPreference` 记住选择（关闭标签清除 `filePreviewViews` 后重开仍停留 Preview），点「Switch to edit」或顶部 Edit 清除偏好；编辑中不因分析结果自动切态，切回 Preview 时 `SandboxedHtmlPreview` 按最新 `draft` 重新判定（有静态主体则正常渲染并出顶部提示条，仍无主体则显示降级卡）。
* **防闪烁与收口**：Tier B 缓存命中首帧同步水合直进 `edit`；无缓存冷加载在 `fsRead` 落地同拍收敛，避免先闪降级卡再跳转。`filePreviewMemory.ts` 抽 `getPreviewFindBucket` / `recordEditableHtmlPreference` / `resolveBinaryRecoveryMode` 收口分支，`FilePreview.tsx` 保持架构体量预算内。
* **验证与待实测**：定向 Vitest 12 文件 **151 例全绿**（新增/更新 `FilePreview.toolbarAndDiffOverview.test.tsx` / `fileSaveCoordinator.test.ts` / `sessionMemoryLifecycle.test.ts`，含改坏实现 4/4 报红自检）；`tsc --noEmit`（web / test）、`oxlint` 10 文件 0/0 与渲染层静态守卫通过，按契约 417 **未跑全量**。**待用户实测**：① 首次打开 `app/index.html` 直接进入编辑并保留顶栏警告图标，无额外横幅；② 点回 Preview 展示既有降级卡，关闭标签重开仍停留 Preview；③ 点「Switch to edit」补入静态正文后切 Preview 正常渲染静态部分与顶部提示条；④ 只读或 >2MB 截断 HTML 仍默认 Preview。

### 13. 文件编辑器极简去线收口（方案 A，2026-12-16 追加，`WorkspacePanel.tsx` / `FileTree.tsx` / `EditorTabBar.tsx` / `FilePreviewChrome.tsx` / `FilePreview.tsx` / `filePreviewCodeMirror.ts` / `FilePreviewPanels.tsx` / `DiffView.tsx`）

* **背景与判据**：用户截图反馈文件编辑器顶部「三层横线压顶」+ 中缝 4px 沟旁再画竖线，整体显得碎。判据为 **UI 设计收口**：主窗口已遵循「靠色块明度阶梯与圆角分层，不用分隔线」（`App.tsx` 主内容浮层与主侧栏隐形拖拽热区），工作区编辑器沿用了传统 IDE 的 `border` 切格法，导致同一边界「换底色 + 画线 + 留沟」三重叠加。
* **方案 A 极简无缝风**：同一处边界只用一种语言（色阶 / 留白 / 至多 1 条极淡发丝线）。文件树头、标签栏、面包屑（`hideClose` 态）、草稿预览横幅去 `border-b`；搜索框改无边框填充胶囊（`border-transparent bg-bg-hover/70`，悬停 `hover:bg-bg-hover`，聚焦才亮 `border-accent/60` + `bg-bg-input`）；标签栏改 `bg-bg` + `DockTab` 同款 `rounded-md` 胶囊浮片（激活 `bg-bg-active`，移除旧 `rounded-t-md` 与底部金色下划线），两端渐隐同步 `from="main"`。
* **中缝与色阶统一**：左栏内胆 `border-r border-line/45`，拖拽把手 `bg-bg` 与两侧融接并以 `before:-left-0.5` 外扩热区（保持 `PANE_DIVIDER_W = 4` 与 `files` 384px / `changes` 404px 单栏阈值契约 751 不变）；编辑区 CodeMirror 容器与 `.cm-gutters` 统一 `bg-bg` / `var(--bg)`，Sticky Bar 与 `EditorStatusBar`（新增 `data-editor-status-bar` 锚点）统一 `bg-bg` + `border-line/45` / `border-line/40`，消除面包屑到首行代码的隐形色差边缘；`DiffView` 顶栏、两栏中缝、提示条与布局切换钮同步柔化去框。
* **回归与验证**：`WorkspacePanel.multiTab.test.tsx` 新增「方案 A 极简去线收口」用例锁定去 `border-b` / 无边框搜索框 / 胶囊标签 / 统一 `bg-bg` / 状态栏 `border-line/40`（临时恢复 `FileTree` 头 `border-b` 可精确判红）；`WorkspacePanel.committed.test.tsx` 头部定位由 `.border-b.border-line` 改为语义锚点 `[data-changes-header]`。定向 Vitest 18 文件 **174 例全绿**，`npm run typecheck`（node / web 全套守卫 / mobile / tests）与 `npm run lint`（90 / 基线 105）通过，按契约 417 **未跑全量**。**待用户实测**：打开多标签文件面板，确认树头与搜索框无外框线、标签为胶囊浮片无底部金线、中缝仅 1 条极淡竖线且可拖拽、面包屑与代码区同底色无缝、深浅两肤及 Sticky Scroll 下无多层横线堆叠。

### 14. 文件树目录展开/折叠去动画（2026-12-17 追加，`FileTree.tsx` / `WorkspacePanel.multiTab.test.tsx`）

* **背景与判据**：用户反馈「文件树展开文件夹就不要动画了，现在那种果冻动画太难看了」。判据为 **UI 交互收口（用户裁决）**：第 11 节为交互展开引入的 `pane-in`（淡入 + `translateY(6px)` 上浮）与箭头 `ease-spring` 旋转在文件树上呈现果冻拖影，与 VS Code 式列表即时响应预期不符，予以移除。
* **去动画实现**：`FileTree.tsx` 删除 `animatingDirs` 状态机（`markDirAnimating` / `clearDirAnimating` / 切会话清理）与目录 / 多根分组的 `pane-in` 包裹容器及 `onAnimationEnd` 回调，展开直接递归渲染 `renderNodes`；目录行与多根分组行 `ChevronRight` 去掉 `transition-transform duration-200 ease-spring`，仅保留 `rotate-90` 即时换向（不切 `ChevronDown`）。列表内层固定内宽滑轨（第 11 节首条）与 `pane-in` 无关，保持不变。
* **回归与验证**：`WorkspacePanel.multiTab.test.tsx` 更新「FileTree 目录展开/折叠」用例，断言箭头不含 `transition-transform` / `ease-spring`、子树无 `.pane-in` 且点击后即时显隐；定向 Vitest `src/renderer/src/components/workspace` 18 文件 **178 例全绿**（含 `WorkspacePanel.multiTab.test.tsx` 19 例），`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）与 `oxlint`（2 文件 0/0）通过，按契约 417 **未跑全量**。**待用户实测**：点击任意文件夹及多根分组，箭头与子目录列表立即切换，无上浮淡入或旋转拖影。

### 15. 标签关闭按钮热区微微外扩（2026-12-17 追加，`EditorTabBar.tsx` / `EditorTabBar.test.tsx`）

* **背景与判据**：用户要求「关闭按钮热区稍稍扩大一点，就一点」。判据为 **UI 交互微调**：桌面端文件多标签页关闭按钮 `×` 视觉槽位仅 `16×16px`，密集标签下略难点中，只扩热区、不改视觉尺寸与布局。
* **透明热区外扩**：`EditorTabItem` 的 `button[data-close-tab]` 保持 `h-4 w-4`（16×16）视觉槽位与脏点/关闭原地互换的定宽 16px 防抖槽位不变，新增 `relative` + `before:absolute before:-inset-1 before:content-['']` 将点击/悬停命中面积向四周各扩 4px（16×16 → 24×24）；标签 `h-8` 高度与宽度不变，hover 不引发标签抖动。
* **回归与验证**：新增 `EditorTabBar.test.tsx` 锁定关闭按钮保留 `h-4 w-4` 视觉槽位与 `relative` / `before:absolute` / `before:-inset-1` / `before:content-['']` 热区类，并断言点击关闭调用 `onRequestClose([path])` 且不冒泡触发 `onSelectTab`；定向 Vitest 2 文件 **20 例全绿**（`EditorTabBar.test.tsx` 1 + `WorkspacePanel.multiTab.test.tsx` 19），`npm run typecheck` 四段（含 `ui-guard` / `hooks-guard` 等静态守卫链）与 `oxlint` 2 文件 0/0 通过，按契约 417 **未跑全量**。**待用户实测**：鼠标移到标签 `×` 图标外缘约 3–4px 处仍见 hover 高亮并可关闭该标签（未保存圆点标签悬停时同样命中）。

### 16. 工作区外只读文件预览提示（2026-12-23 追加，`FilePreview.tsx` / `FilePreviewChrome.tsx` / `EditorTabBar.tsx` / i18n）

* **背景与判据**：工作区外受管产物文档（如引擎产物目录下的计划/报告）打开后按契约 545 写隔离只能只读，但此前只静默隐藏编辑/保存入口，没有任何「只读」说明或原因提示，用户易误判为功能坏了。判据为**功能设计遗漏补齐**：限制继续保留，补齐可见性、原因说明与外部打开出路。
* **只读判定单点**：`FilePreview.tsx` 派生 `showReadOnlyOutside = readOnly && text !== null && !imageUrl && !binary`（故意不排除 `error`：缓存命中后后台复核瞬时失败时正文仍显示缓存文本，只读提示不闪没；冷加载失败 `text === null` 仍不显示），并透传至顶栏、横幅、`···` 菜单与 `Ctrl+S` 拦截分支。
* **桌面提示与出路**：顶栏加中性轻底衬「只读」徽标（`aria-hidden` + hover `<Tip>` 原因说明，窄宽收进 `···` 菜单），横幅加单行「工作区外文件，仅支持只读预览」与复用 `OpenInMenu` 的「外部打开」入口；`EditorTabBar` 的标签与「全部已开文件」下拉均补弱化锁图标 + `sr-only` 语义，`readOnly && dirty` 并存时 tooltip 同时保留「只读」与「未保存」；焦点在只读预览区按 `Ctrl+S` 拦截并弹轻提示，不误建 Sidechat。
* **移动端提示与首帧守卫**：`FilePreviewView.tsx` 文件信息栏加纯装饰 `Lock`（`aria-hidden`），下方单行中性只读横幅承担读屏文案；`showReadOnlyHint` 要求 `readOnly && !loading && !error && !!data && dataKey === fileKey0 && !data.binary && !data.imageUrl`，新增 `dataKey` 与每次 `setData` 同步更新，避免切文件首帧用旧文本误闪只读提示，并覆盖加载中、错误态、二进制与图片态。
* **验证与待实测（按契约 417 未跑全量）**：定向 Vitest 6 文件 **64/64** 通过（`FilePreview.toolbarAndDiffOverview.test.tsx` 17、`FilePreview.switchSave.test.tsx` 19、`EditorTabBar.test.tsx` 3、`FilePreviewView.deleted.test.tsx` 4、`FilePreviewView.readOnly.test.tsx` 4、`test/i18nParity.test.ts` 17）；`hooks-guard` / `ui-guard` / `oxlint` 通过，`tsconfig.web.json` 与 `typecheck:mobile` 本会话文件零错。Dev Harness 真实 Electron 实测：工作区外 `plan.md` 显示横幅/徽标/外部打开菜单、`Ctrl+S` 轻提示、标签与全部已开文件锁标识、compact 收进 `···` 菜单，`layout` 扫描 575 元素 0 违规，`fs:write` 调用为 0；截图见 `.dev/test-runs/readonly-hint-desktop.png`。**待用户实测**：移动端 PWA 真机核对只读锁图标与横幅、加载/报错/图片/二进制/切文件不闪现。

### 17. 直达详情默认折起文件树 / 变更列表（2026-12-30 追加，`WorkspacePanel.tsx` / `chatStoreManageActions.ts` / `chatStoreTypes.ts`）

* **背景与判据**：从对话侧进入文件或变更（正文文件 chip、全局搜索命中、Diff「查看完整文件」、底部 `ChangesBar`、编辑工具卡、单轮变更浮层）时，右栏先摆出 240px 文件树 —— 默认 800px 面板下预览只剩 556px；而这类入口的用户意图明确是「看这一个文件」，不是在树里漫游。判据为**交互空间分配收口（功能优化）**：多开标签语义、变更分类与工作区边界全部不动。
* **规则 A（零新增持久化状态）**：消费 `pendingFilePreview` / `pendingChangePreview` 时按**实时视图**判定 —— files 侧 `openFiles.length === 0`、changes 侧无已开 `diff`，**且** `treeWidth` 达到分栏下限（`FILES_SPLIT_MIN` 384 / `CHANGES_SPLIT_MIN` 404，`treeWidth <= 0` 视为可判）才写 `fileTreeCollapsed` / `changesListCollapsed`；已有打开标签 / diff 或用户已手动展开时尊重现状；关最后一个标签复用既有「自动复位展开」；窄屏单栏只切 `narrowShowList`，不写折叠态。
* **首帧收口（`pendingHideList` / `deferredHideList`）**：两处 pending 消费由 `useEffect` 改 `useLayoutEffect` 在 paint 前落地，并派生 `pendingHideList`（待消费信号存在时视觉隐藏列表栏：`aria-hidden` + `pointer-events-none` + 与列表宽度同一过渡类），消除窄屏新鲜挂载闪树与多余 `FileTree.refresh()`；`deferredHideList`（`openDiffDeferred` 裁决挂起期且已折叠）保持收起，消除「瞬隐 → 滑入 → 瞬收」跳变。
* **单轮变更 diff 统一通道**：`requestTurnChangePreview` 不再直改 `workspaceViews[sessionId].diff`，改带 `turn: { messageId }` 写 `pendingChangePreview`（`chatStoreTypes` 扩 `turn?`，缺省即累计 diff），由 `WorkspacePanel` 统一执行规则 A；同时补 `activeSessionId` 守卫（切走后不写陈旧 pending，与 `requestChangePreview` 同口径），且 `pendingChange` 未消费时暂缓三个「按旧 `openDiff` 清理」的 effect，避免覆盖刚写入的单轮 diff。
* **验证与待实测（按契约 417 未跑全量）**：`WorkspacePanel.multiTab.test.tsx` 由 19 例扩到 **21 例**（宽屏首开折起、已有标签保持展开态、窄屏只切单栏不写折叠态、关最后标签复位、单轮 diff 不被旧清理覆盖、pending 首帧不闪树），`chatStore.changePreview.test.ts` 覆盖单轮信号与切会话守卫；定向 3 文件 **50 例全绿**（文档回合复跑）。**待用户实测**：① 点对话里的文件 chip / 单轮变更浮层 → 右栏直接满宽预览或 diff、无 240px 列表，从文件树点入则列表保持原展开态；② 关掉最后一个标签后列表自动回到展开；③ 已有标签时再从对话点第二个文件 → 当前展开/折叠态不被改写。
* **行为口诀**：「右栏只给用户要看的那个东西 —— 直达详情就折起列表，用户已展开就别动他；pending 必须在 paint 前落地并遮住列表」。

## 四、验证与待实测

* **定向单测（按契约 417 未跑全量）**：15 个相关文件 / **170 例全绿**（`workspaceTabs` / `panelPaneWidths` / `fsEventPlan` / `fileSaveCoordinator` / `WorkspacePanel.multiTab` / `WorkspacePanel.committed` / `FilePreview.switchSave` / `FilePreview.toolbarAndDiffOverview` / `FilePreview.deleted` / `FilePreview.gitBase` / `WebBrowserPanel.popupFocus` / `sessionMemoryLifecycle` / i18n parity & purity / `packGate.smoke` 基建自检），零 unhandled error。
* **类型检查**：`typecheck:node` / `typecheck:tests` / `typecheck:mobile` / `tsc --noEmit -p tsconfig.web.json` 四段 exit 0。
* **静态守卫与 lint**：`arch-budget-guard` / `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `check-deps` / `split-i18n --selftest` 全绿；涉改 20 个源码文件 `oxlint` 0 warning / 0 error。
* **只读交叉审核**：原生子代理 + Kimi XAgent 双路共 4 轮（每轮列出 P0/P1/P2 后修复再复审），最终 **VERDICT: PASS**，无残留缺陷。
* **2026-12-15 后续收口验证**：HTML 空白引导轮定向 Vitest 26 文件 305 例、首帧缓存轮 17 文件 192 例、放大态会话隔离轮 12 文件 126 例、宽度过渡轮 12 文件 78 例、文件树动效轮 7 文件 72 例、英文弹窗轮 6 文件 73 例全绿；各轮四端 `tsc`、`oxlint` 与 9 项渲染层静态守卫全通过；按契约 417 **未跑全量**。
* **2026-12-16 极简去线轮验证**：定向 Vitest 18 文件 **174 例全绿**；`npm run typecheck`（node / web 全套守卫 / mobile / tests）与 `npm run lint`（90 / 基线 105）通过，按契约 417 **未跑全量**。**待用户实测**：同第 13 节。
* **2026-12-17 文件树去动画轮验证**：定向 Vitest `src/renderer/src/components/workspace` 18 文件 **178 例全绿**（含 `WorkspacePanel.multiTab.test.tsx` 19 例）；`npm run typecheck` 四段与 `oxlint`（2 文件 0/0）通过，按契约 417 **未跑全量**。**待用户实测**：同第 14 节。
* **2026-12-17 关闭热区轮验证**：定向 Vitest 2 文件 **20 例全绿**（`EditorTabBar.test.tsx` 1 + `WorkspacePanel.multiTab.test.tsx` 19）；`npm run typecheck` 四段与 `oxlint`（2 文件 0/0）通过，按契约 417 **未跑全量**。**待用户实测**：同第 15 节。
* **待用户实测**：① 点开多个文件（含两个同名 `index.ts`）→ 左树右多标签、同名标签显示父目录；切标签草稿与滚动位不丢。② `Ctrl+B` 或点列表收起按钮 → 树原地收起、编辑区铺满；再按恢复；关掉最后一个标签树自动展开。③ 拖分隔条调宽、双击复位。④ 代码文件打开即可改，`Ctrl+S` 保存后仍在编辑态；焦点在标签栏 / Markdown 预览区按 `Ctrl+S` 只保存不建 Sidechat；焦点回聊天框 `Ctrl+S` 仍建 Sidechat。⑤ Markdown 默认预览 → 编辑改内容 → 切回预览看到草稿实时渲染。⑥ 改两个标签后右键「关闭全部」→ 汇总确认；磁盘被外部改过的文件点「保存并关闭」被跳过并自动激活展示冲突。⑦ 顶栏 `⤢` 在文件 / 变更 / 网页 Tab 都可放大还原，网页工具栏不再有第二个放大按钮。⑧ 首次打开 Vue/Vite `index.html` 直接进编辑并保留警告图标，主动点回 Preview 展示禁用脚本降级卡且关闭重开仍停留 Preview；纯静态 HTML 默认预览正常渲染；连续切多标签首帧即出内容、无 loading 闪烁。⑨ 会话 A 放大 → 切会话 B / 新建对话 / 切总控台 / 归档删除 A 不串放大态且侧栏自动恢复；点放大/缩小右侧面板与左侧栏同步 300ms 过渡、拖拽仍跟手；文件树收起/展开顺滑；目录展开/折叠即时切换、无动画；标签关闭按钮 `×` 视觉大小不变，外缘 3–4px 内仍可 hover 命中并关闭。

## 五、行为口诀

> **「文件面板是编辑器 —— 单击即常驻多开、已开只聚焦；树可主动收起但绝不卸载；放大按钮归顶栏，全 Tab 共用一个；代码与空脚本 SPA 打开就能改，静态文档先看渲染再改；关闭前必读盘，基线不符绝不写」**

> **「HTML 静态预览脚本永远锁死、空 SPA 给引导不白屏；文件正文进 LRU、首帧水合后台对账；放大态是会话私产，宽度过渡只给点击收展，拖拽 1:1 跟手」**

> **「同一处边界只用一种语言：有底色差就不画线、留了热区就不留沟；编辑器与面包屑同底色，搜索框聚焦才亮框，标签走胶囊不挂下划线」**

> **「关闭热区要扩就透明扩（`::before:-inset-1` 四周各 4px）：视觉槽位与定宽防抖槽位不动，标签宽度与 hover 零抖动」**

> [← 返回总览](../index.md)
