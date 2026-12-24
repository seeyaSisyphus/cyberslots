# 4.413 停靠内置浏览器即隐统一路由与单一 IPC 写者
> 2026-12-24：用户反馈「对话右侧打开内置浏览器网页，切对话或切到用量统计里，右侧网页总是慢半拍，画面都进入新页面了右侧网页才消失」。根因不是帧率，而是**功能设计遗漏**：原生 `WebContentsView`（WCV）的显隐没有单一路由真源与唯一写者，靠 passive effect 与「目标窗口黑名单枚举」事后收尾。本模块记录双正交轴路由真源、唯一槽位控制器与主进程不变量收口；属**功能设计遗漏补齐 + 架构根治**（非单纯时序 bug）。

## 一、问题与判据

- **旧架构（黑名单枚举 + 多写者）**：`WebBrowserPanel` 在 `useEffect`（绘制之后）调用 `hideBounds`，整页视图（`view.usage` / `view.settings` / `view.scheduled` / `view.archived` / `view.race`）虽覆盖全屏、冻帧根本不可见，仍经 `useWebFreezeFrame` 先排微任务再等 `capturePage()`（最长 120ms）才 `setBounds(OFF)`；切会话则等新对话完成 React 渲染与绘制后才在卸载 cleanup 发 `webSetBounds(sessionId, null)`。同时 `chatStore.subscribe` 里的 `hideDockedWebViewOnStoreChange`、`airspaceStore.register(kind:'view')` 各自枚举 `settingsOpen || usageOpen || cronOpen || archivedOpen` / `dashboardOpen`，且 `dashboardOpen` 在 `selectSession()` 后从不清零，导致从总控台进对话的正常启动路径下判据静默早退。
- **主进程单可见不变量漏洞**：`setBounds(sid, null)` 也先遍历归零其他会话，旧会话迟到的 `null` 会误关新会话已显示的网页；`hideAll()` 与单可见循环只置 `OFF` / `visible=false` 而不清 `g.dockRect` / `g.dockCssRect`，后台 `activateTab()` / `recreateTab()` 走 `mountTabImpl` 时按残留矩形把已隐藏网页重弹到新页面上；`hideAll()` 未跳过 `g.popped`；渲染层重载 `dom-ready` 未清理孤儿视图。
- **判据结论**：应改问「**当前唯一允许占用右侧原生槽位的是谁**」，而非枚举「切到了哪些目标页面」；由单一路由白名单 + 单一 IPC 写者统一控制。

## 二、双正交轴路由真源（`src/renderer/src/store/shellRoute.ts`）

彻底删除 `settingsOpen` / `settingsFocusEngine` / `settingsFocusCategory` / `usageOpen` / `cronOpen` / `cronAttachSessionId` / `cronListSessionId` / `cronEditTask` / `archivedOpen` / `dashboardOpen` 共 10 个分散字段（零半迁移），收敛为：

- **`shellView: ShellView | null`**：覆盖在 `<main>` 之上的互斥壳层视图（`settings` 带 `focusEngine`/`focusCategory`、`usage`、`archived`、`cron` 带判别式 `scope: all | list | attach | edit`），关闭时无损显露底层 `<main>`（保留滚动/草稿/dock 状态）。`closeShellView(expectedKind?)` 原子清空整个变体与附属载荷，避免旧关闭误关新开的兄弟视图。
- **`homeView: 'dashboard' | 'new-session'`**：仅在 `activeSessionId === null && activeRaceId === null` 时生效，消灭 `dashboardOpen` 优先级倒挂；归档/删除当前会话时显式置 `homeView: 'new-session'`。
- **保持独立**：`activeRaceId`（留 `raceStore`，保留 `raceViews` 回忆与 DAG 零环）、`sidebarSearchOpen`、`onboardingOpen`、`worktreeDeleteConfirm`、`worktreeMergeSessionId`、`missionZoomSessionId`（契约 159 豁免项与弹窗/子模态各归其位）。
- **纯函数派生**：`resolveMainSurface` 按 `race > chat > homeView` 计算 `<main>` 主视图；`resolveEffectiveRoute` 叠加 `shellView`；唯一白名单出口 `resolveActiveChatSessionId(chat, activeRaceId)` **仅当顶层路由恰为 `chat(sessionId)` 时返回该会话，否则 `null`**；共享选择器 `selectIsShellViewOpen` / `selectWindowOverlayOpen` / `selectIsDashboardActive` / `selectShellViewKind` 供 `App.tsx`、`shortcuts.ts`、`desktopEventProjector.ts`、`UsageQuota.tsx`、`SessionUsageChip.tsx`、`BrowserActivityPanel.tsx` 等消费。`SettingsView` / `UsageView` 切 `useLayerTransition(open)`，关闭 280ms 离场期不闪断 `view.*` reason；`ScheduledView` 跳转走 `closeShellView('cron')` 原子清 `cronListSessionId`/`cronEditTask`。

## 三、唯一 IPC 写者（`src/renderer/src/web/dockedWebViewController.ts`）

全渲染层仅 `DockedWebViewController` 调用 `webSetBounds`，并经 `useWebFreezeFrame.ts` 的 `startWebFreezeCapture` 调用 `webFreezeFrame`（`useWebFreezeFrame` Hook 退化为仅单测使用的薄适配层；契约 843 冻帧规则保持有效）。`WebBrowserPanel` 只经 `useDockedWebView` 登记占位 div（或 `blocking` 时的 `null` 宿主）并消费冻帧快照，移除直接 `sidebarCollapsed`/`sidebarWidth` 订阅与 bounds effect/cleanup（零 React 重渲染）。

期望模式按固定优先级（顺序不可颠倒）：

1. `detached`：无宿主、无视图 / `status === 'off'` / `popped` → 零无效 IPC、不碰独立弹出窗（契约 771 / 794）。
2. `hidden-immediate`：`resolveActiveChatSessionId !== host.sessionId`（切会话、设置/用量/定时/归档/赛马/总控台/新建页）、`activeTab !== 'web'`、故障态（`crashed`/`unresponsive`/`error`）、任一 `airspace.reason.kind === 'view'`（覆盖壳层视图 280ms 离场期）→ **store 变化瞬间同步**取消在途冻帧并 `webSetBounds(sid, null)`（t=0ms，不等 React 绘制）。
3. `hidden-freeze`：仅 `overlay` / `popover` reason → 经 120ms 预算 `webFreezeFrame` 抓变暗冻帧后归零；仅当上次已上屏才抓图（避开启动 `boot-overlay` 误抓），在途升级为 `hidden-immediate` 用 `opSeq` 丢弃迟到回包，在途恢复经 rAF。
4. `visible`：rAF 逐帧按祖先 overflow 裁剪后的 `visibleRectOf(el)` 报 CSS px 矩形（保留左缘 4px `col-resize` 把手），收敛窗口按时间 ≥380ms（兼顾 144Hz 屏、24 帧下限）；**恢复显示一律经 rAF**，同步期只做隐藏不做显示；不判 `panel.open`，让 `DockReveal` 280ms 滑出时持续跟手裁剪，中途切路由/会话/tab 则立即归零。

## 四、主进程不变量（`src/main/webbrowser/WebBrowserService.ts`）

- `setBounds` 的「单可见归零其余会话」循环移到 `!rect` 早退之后，旧会话迟到 `null` 不再误关当前会话；归零与 `hideAll()` 统一走 `clearAndHideDocked(g)`，同步清 `dockRect` / `dockCssRect`（保留后台 agent 视口模拟用的 `lastKnownDockCssRect`）、跳过 `g.popped` 并 `bumpFreezeSeq`；`attach()` 的 `dom-ready` 调 `hideAll()` 清理渲染层重载后孤儿视图。隐藏仍只 `setBounds(OFF)` 保持挂载（契约 814）。

## 五、关键文件与验证

- 路由：`src/renderer/src/store/shellRoute.ts`、`chatStoreTypes.ts`、`chatStore.ts`、`chatStoreSessionActions.ts`、`chatStoreManageActions.ts`、`desktopEventProjector.ts`、`sessionMemoryLifecycle.ts`、`airspaceStore.ts`、`App.tsx`、`shortcuts.ts`、`SettingsView.tsx`、`UsageView.tsx`、`ScheduledView.tsx`、`ArchivedView.tsx`。
- 控制器：`src/renderer/src/web/dockedWebViewController.ts`、`useDockedWebView.ts`、`useWebFreezeFrame.ts`、`src/renderer/src/components/WebBrowserPanel.tsx`、`src/main/webbrowser/WebBrowserService.ts`。
- 回归锚点：`src/renderer/src/web/dockedWebViewController.test.tsx`（9 例：切会话/路由 t=0ms、离场动画持续隐藏、`DockReveal` 跟手与中途切走、冻帧升级/取消、blocking/popped/boot-overlay/StrictMode/144Hz 收敛窗）、`src/renderer/src/store/shellRoute.test.ts`、`src/renderer/src/store/airspaceStore.test.tsx`、`src/renderer/src/components/WebBrowserPanel.airspace.test.tsx`、`src/main/webbrowser/webBounds.test.ts`。
- 验证（合并提交 `a0e6265c4`，按契约 417 **未跑全量单测**）：独立 worktree 内 `npm run typecheck`（4 套 tsc + 全部治理守卫与 selftest）退出码 0，`run-seam-tests.mjs` 命中 4 接缝包 73 文件 860 例 + 5 项脚本全绿；主仓合并态 `typecheck:quick` 退出码 0、7 个核心测试文件 61 例全绿。
- **待用户实测**（真实 Electron 窗口）：总控台→对话 A 开网页→切对话 B 立即消失；进用量/设置/定时/归档及 280ms 退场无残影；收起右侧面板中途切路由/切会话立即消失；弹窗冻帧中 `Ctrl+,` 立即升级为即隐；切「文件」tab、拖侧栏、缩放时矩形紧跟；独立弹出窗隔离不受主窗切页影响。

## 六、行为口诀

**「停靠原生网页只认一条白名单路由：当前顶层恰为 `chat(sessionId)` 才允许上屏；隐藏同步即发、恢复交给 rAF、冻帧只给局部浮层；全渲染层只有一个 IPC 写者，主进程隐藏必清 `dockRect`」**。
