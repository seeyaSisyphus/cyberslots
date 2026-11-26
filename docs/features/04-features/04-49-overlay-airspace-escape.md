# 4.49 浮层 airspace 避让（ColumnOverlay 会话列底座 + 右下角角标 dock 避让）

> 用户决策 2026-08-23：airspace 遮挡「全部修复 + 优先改位置绕过、不隐藏网页」，回退上一轮「浮层打开 → 隐藏 WebContentsView」+「隐藏时给提示词」的临时方案。本模块为最终方案：把全屏浮层收敛到会话列（避开 dock「网页」tab 的原生 WebContentsView 区域）、右下角 fixed 角标在 dock 网页 tab 在屏时左移一个面板宽。

## 背景：airspace 是什么

右侧 dock「网页」tab 的真实页面由主进程 `WebContentsView` 承载。Electron 的 WebContentsView 是一层原生视图，**恒在所有 HTML 内容之上**——任何 `position: fixed; inset: 0` 的全屏浮层伸进 dock 区都会被它盖住、看不到也点不到；哪怕 `z-index: 50` 也救不回来（不在同一绘制层级）。

实测遮挡面：

- **模态/居中弹窗**（z-40 / z-50）—— 整张卡片在 dock 区被盖、流程卡死（典型：信任目录、定时任务迁移）
- **右下角 fixed 角标**（`fixed bottom-N right-5`，z-50）—— 整个角标落进原生 view 区被盖（典型：通知气泡 / 切引擎/思考/模型提示 / 回退进度角标）
- **灯箱/区域弹窗**（z-50 居中，宽 90vw / 76vw）—— 右半部分被 dock 区盖、用户只能看左半（典型：图片灯箱 ×3）

## 设计决策：改位置绕过，不隐藏网页

候选方案对比（用户拍板「全部修复、优先改位置绕过、不隐藏网页」）：

| 方案 | 体验 | 代价 |
|---|---|---|
| 浮层打开 → 隐藏 WebContentsView（webSetBounds(null)） | 浏览器视野闪一下 → 浮层盖住 → 关闭浮层 → 浏览器回来 | 每开一次浮层都丢网页视野；浏览器仍在背后渲染、耗电 |
| 浮层打开 → 显示「网页已暂停，请先关闭弹窗」提示条 | 同上 + 提示条 | 视觉割裂、用户两次操作 |
| **浮层收敛进会话列（ColumnOverlay）** | 网页始终可见可交互，浮层只覆盖会话列 | 浮层物理变窄、最大宽度受会话列约束（`max-w-full` 兜底） |
| **右下角角标 dock 避让（useDockWebInset）** | 角标左移出 dock 区，dock 仍可见 | 仅占右缘一条侧边，视觉无碍 |

最终采两路并行：

- **遮罩/居中弹窗/灯箱**（10 处）走 ColumnOverlay —— portal 进会话列宿主（ChatView 中间列），用 `absolute inset-0` 而非 `fixed inset-0`，物理上不与原生 view 重叠；遮罩只覆盖会话列、dock 区不遮
- **右下角 3 个 fixed 角标**走 `useDockWebInset` —— dock「网页」tab 在屏时右缘左移 `panelDefaultWidth`，出屏（dock 关 / 其他 tab / 弹出 / 关闭）时 inset=0 原位不动

不动：下拉浮层（点空白遮罩只是防误触，不会被盖住时点不到）、总控台弹窗（dock 未挂载）、赛马产物放大（raceOverlay 在隐藏链）。

> ⚠️ 上行「下拉浮层不会被盖住」的前提只对面板内部浮层成立——会伸进原生 view 区域的下拉菜单见文末「后续补充」节，已于 2026-08-25 接入隐藏链。

## 基建三件套

### `overlayHostStore`（zustand 单例，`src/renderer/src/store/overlayHostStore.ts`）

```ts
interface OverlayHostStore {
  el: HTMLElement | null;   // 当前挂载的会话列宿主
  setHost(el: HTMLElement | null): void;
}
```

- ChatView 挂载时调用 `setHost(columnEl)`，卸载时 ref 回调收到 `null` 自动清空（无需手动 unmount 接线）
- 多个 ChatView 不会同时挂载（activeSessionId 单值）；切会话会 unmount + mount 旧的 ref 回调先 null 再新值，store 始终反映当前会话列

### `ColumnOverlay`（`src/renderer/src/components/ColumnOverlay.tsx`）

```tsx
<ColumnOverlay
  z="z-50"                                  // 可选，默认 z-40
  className="flex items-center justify-center bg-black/30"  // 透传
  onClick={onClose}                         // 透传遮罩关闭
  onMouseDown={...}                         // 透传（如 SessionWorkspaceDialog）
>
  {children}                                // 弹窗本体
</ColumnOverlay>
```

- **有宿主**：`createPortal(node, host)`，`absolute inset-0 z-N ...` —— 物理上不与原生 view 重叠
- **无宿主**（总控台 / 看板视图 / 测试）：原地 `fixed inset-0 z-N ...` 渲染——与改造前同行为，无副作用退化
- 卡片最大宽度由调用方自带 `max-w-full` 兜底（会话列窄于原固定宽时不撑破）

### `useDockWebInset`（`src/renderer/src/hooks/useDockWebInset.ts`）

```ts
export function useDockWebInset(): number
```

返回 dock 网页 tab 在屏时应避让的右缘宽度：

```ts
return useChatStore((s) => {
  const id = s.activeSessionId;
  if (!id) return 0;
  const panel = s.rightPanels[id];
  if (!panel?.open || panel.activeTab !== 'web') return 0;
  const view = s.webViews[id];
  if (!view || view.status === 'off' || view.popped) return 0;
  return s.settings?.panelDefaultWidth ?? 0;
});
```

调用方把 fixed 角标右缘改成 `style={{ right: 20 + dockInset }}`。**关键不变量**：仅 dock 网页 tab 在屏且 view 未关/未弹出时返回面板宽，否则 0。

## 落地清单（10 处模态 + 3 处角标）

### 模态/灯箱迁移到 ColumnOverlay

| 组件 | 位置 | 弹窗类型 |
|---|---|---|
| `UndoConfirmDialog` | `components/UndoConfirmDialog.tsx` | 模态确认（440×70vh max-w-full） |
| `TrustDialog` | `components/TrustDialog.tsx` | 模态确认（520 max-w-full，z-50） |
| `CronMigrateDialog` | `components/CronMigrateDialog.tsx` | 模态选择（420 max-w-full，z-50） |
| `Composer.CtxFullDialog` | `components/Composer.tsx` | 模态确认（420 max-w-full） |
| `Composer.GoalDeleteDialog` | 同上 | 模态确认（420 max-w-full，带过渡动画） |
| `Composer.ExpandDialog` | 同上 | 编辑模态（760 max-w-full、点击空白不关） |
| `MessageItem.UserAttachments` | `components/MessageItem.tsx` | 灯箱（图片附件预览，max-w-full） |
| `MessageItem.PlanDocCard` | 同上 | 赛马角色会话弹窗预览（780 max-w-full，82vh） |
| `MessageItem.ToolImages` | 同上 | 工具输出图灯箱（max-w-full） |
| `attachments.Lightbox` | `components/attachments.tsx` | 缩放/平移灯箱（76vw max-w-full） |
| `workspace.SessionWorkspaceDialog` | `components/workspace/SessionWorkspaceDialog.tsx` | 工作区管理（480 max-w-full） |

每处都做了：

- 把最外层 `<div className="fixed inset-0 z-N ...">` 换成 `<ColumnOverlay>`
- 卡片 div 加 `max-w-full`（防会话列 < 卡片原宽时撑破）
- 移除 `createPortal(..., document.body)`（ColumnOverlay 内部按需 portal）
- `useOverlayTransition` 的开合动画类保留（overlay-fade-in/out / modal-scale-in/out）
- `useEscClose` 沿用
- 文案/确认逻辑零改动

### 右下角 fixed 角标加 dock inset

| 组件 | 原定位 | 新定位 |
|---|---|---|
| `UndoConfirmDialog` 进度/失败角标 | `fixed bottom-20 right-5` | `style={{ right: 20 + dockInset }}` |
| `SettingEffectToast` | `fixed bottom-20 right-5` | 同上 |
| `NotificationBanner` | `fixed bottom-5 right-5` | `style={{ right: 20 + dockInset }}` |

`useDockWebInset` 返回 0 时（即 dock 未挂网页）样式等价于 `right: 20`，与原 `right-5`（1.25rem = 20px）一致——无回归。

## ChatView 中间列登记

`src/renderer/src/components/ChatView.tsx`：

```tsx
const columnHostRef = useCallback((el: HTMLDivElement | null) => {
  useOverlayHostStore.getState().setHost(el);
}, []);

return (
  <div className="view-enter relative flex h-full min-w-0">
    <div ref={columnHostRef} className="relative flex h-full min-w-[340px] flex-1 flex-col">
      ...中间列
    </div>
    ...rail / RightDock
  </div>
);
```

注意：`view-enter` 类带 `view-enter` 进场的 `transform: translateY(-6px)`，会临时让中间列成为 fixed 后代的包含块——已遵守 AGENTS.md「主视图内 position:fixed 浮层一律 createPortal(document.body)」规则（详见 §4.37）；ColumnOverlay 自身就是 portal，祖先 transform 不影响其视口定位。

## 与 WebContentsView 隐藏链的关系

`WebBrowserPanel.tsx` 原有「任何 HTML overlay 打开 → webSetBounds(null) 隐藏 view」链**保留**——它用于覆盖层与 dock「网页」tab 同屏的 dock 内部组件（设置页全屏覆盖层 `settingsOpen` / 用量统计 `usageOpen` / 定时任务全屏 `cronOpen` / 归档 `archivedOpen` / 引擎切换 `agySwitchFor` / 脱敏发送闸 `sendGateOpen` / 外部窗口批注 `extAnnotateOpen` / 密码保存 `passwordAskOpen` / 验收对比 `acceptCompareOpen` / 赛马浮层 `raceOverlay` / 地址栏下拉 `addrFocused` / 「⋯」菜单 `menuOpen` 等）。本模块的 ColumnOverlay 是**不进入隐藏链的弹窗专用收口**——它本身就是修栈（不让弹窗落在 dock 区）。

为什么不动这条链：dock 内部的全屏覆盖层（设置页/用量/归档/赛马）和下拉浮层确实是「打开就要求用户操作整个 app」的语义，隐藏 WebContentsView 是合理的；模态/灯箱是「焦点切到本会话具体事务」的语义，保持网页可见更合理。

## 后续补充：dock 区下拉菜单接隐藏链（useAirspaceMenu，2026-08-25）

用户实测反馈「打开内置浏览器后，点击右侧边栏的 terminal 和外部打开的小弹窗，会被网页挡住」——本文「不动：下拉浮层」的前提对**会伸进原生 view 区域的菜单**不成立：

| 菜单 | 位置 | 展开方向 |
|---|---|---|
| `ChatView.TermRailButton`（多目录选文件夹开终端） | 最右图标 rail | fixed 向左展开，整个菜单落在 dock 区 |
| `OpenInRail`（用外部程序打开） | 最右图标 rail | 同上（单文件夹也弹菜单） |
| `RightDock`「+」新终端菜单 | dock tab 条 | portal 到 body 向下展开，伸进网页视口顶部 |
| `RightDock`「全部标签页」下拉 | dock tab 条 | 同上 |

这些区域正是 dock「网页」tab 的 WebContentsView 视口——重叠部分被原生视图盖住、点击落进网页。按上文「与 WebContentsView 隐藏链的关系」既定口径（下拉浮层走隐藏链），四处菜单统一接链：

- **新增共享 hook `src/renderer/src/hooks/useAirspaceMenu.ts`** —— `const [open, setOpen] = useAirspaceMenu()`；open 为 true 期间给 `chatStore.dockMenuCount` 计数 +1、false/组件卸载经 effect 清理 -1，计数制保证多菜单并存与快速开关不串态
- **四处菜单本地 open state 改由该 hook 托管**（Esc/遮罩关闭等交互零改动）
- **`WebBrowserPanel.tsx` 隐藏链追加 `dockMenuCount > 0` 消费**（与 overlayOpen / addrFocused / menuOpen 同一口径）：菜单打开期间报 null bounds 隐藏网页，关闭后既有逐帧布局同步通道自动恢复 bounds

验证：`npm run typecheck` 双配置通过；chatStore 相关 vitest 25/25 通过。

## Hook 顺序防黑屏修复与静态守卫（2026-08-29）

用户实测反馈在运行中切换模型或思考深度时桌面端窗口瞬时黑屏（底色变黑、React 根树卸载）。排查确认：

- **根因**：`src/renderer/src/components/SettingEffectToast.tsx` 中 `useDockWebInset()` hook 在 `if (!menuOpen) return null` 与 `if (!shown) return null` 两个 early return 之后调用。当切换模型/思考深度调用 `raiseSettingEffectNotice()` 唤出气泡时，Hook 数量增加抛出 `Minified React error #310`；该组件位于 `App.tsx` 顶层且在 ErrorBoundary 外部，导致整棵 React 根树被卸载黑屏。
- **修复**：将 `useDockWebInset()` 移至所有 early return 与条件分支之前，保持无论气泡显隐 Hook 执行链路恒定。
- **静态守卫基建（`scripts/hooks-guard.mjs`）**：
  - 基于 TypeScript Compiler API 精确遍历 `src/renderer/src` 目录下全部组件与 Hook AST，拦截在 return 之后或在 if / switch / for / while / try 等条件/循环块内部调用 Hook 的违规行为；
  - 挂钩至 `package.json` 中的 `typecheck:web`（`npm run typecheck` 全量包含），违规直接阻断编译门禁；
  - 在 `AGENTS.md` 沉淀「React Hook 规则与静态守卫（强制）」规范。

## 验证

- `npm run typecheck` 双配置（`typecheck:node` + `typecheck:web` + hooks-guard 静态扫描）零错误通过；
- hooks-guard 守卫对条件 Hook 两种反模式（return 后 hook、条件块内 hook）正反例验证均生效拦截；
- `npx vitest run ColumnOverlay.test.tsx` 3 条全绿：
  - 无宿主：渲染 `fixed inset-0 z-40` 全屏遮罩（行为退化验证）
  - 有宿主：portal 进会话列、改用 `absolute`、文本移出原容器
  - onClick 透传遮罩层
- `npx vitest run UndoConfirmDialog.test.tsx` 3 条回归全绿（确认前模态、确认后非阻塞进度角标、失败错误展示）
- 实测页面：dock「网页」tab 激活时打开信任目录/定时任务迁移/会话工作区/Undo 确认等模态，浮层在会话列内居中、dock 区 WebContentsView 正常可见可交互；切换引擎/思考/模型时 SettingEffectToast 左移到 dock 左缘、不被盖；新通知 NotificationBanner 同款左移

## 实现

- 基建：`src/renderer/src/store/overlayHostStore.ts`、`src/renderer/src/components/ColumnOverlay.tsx`、`src/renderer/src/hooks/useDockWebInset.ts`、`src/renderer/src/components/ChatView.tsx`（columnHostRef 登记）、`scripts/hooks-guard.mjs`（Hook AST 静态守卫）
- 弹窗迁移：上述 11 处（见落地清单）
- 测试：`src/renderer/src/components/ColumnOverlay.test.tsx`

## 后续补充：搜索面板「关掉又自己弹出来」三处缺陷收口与开启周期宿主摘除契约（2026-09-25）

用户报障「刚才关闭了搜索框，新建了对话，结果搜索框又自己弹出来了」，并追问能否查日志。排查结论分两层：

- **日志层**：主进程与渲染进程日志中 `sidebarSearchOpen` **零埋点** —— 既无写入来源记录、也无开关事件，「谁把它打开的」在日志里不可归因（当时只能靠读代码推断）。
- **代码层**：定位出三处独立缺陷，任一处都能单独造成「刚关掉的搜索框自己又弹出来」。

### 三处缺陷与修复

| # | 缺陷 | 根因 | 修复 |
|---|---|---|---|
| ① | 全局 `Ctrl+F` 缺 `e.repeat` 守卫（`App.tsx`） | 该快捷键是**取反**语义，长按期间 OS 以 ~30 次/秒重复派发 keydown 并逐次翻转，松手落点取决于重复次数的奇偶 —— 用户观感即「我按了一下关掉，它自己又开了」 | 处理器入口丢弃 `e.repeat` 事件 |
| ② | 焦点归还落到「开关本弹窗」的按钮（`DialogFrame.tsx`） | 关闭时把焦点归还给打开前的元素；若该元素是侧栏 SESSIONS 行的搜索按钮（语义同为取反），随后任意 Enter/Space 会原生激活它 → 弹窗重开 | 归还前校验 `isConnected`：目标已随导航卸载时**跳过归还**（对脱离文档的节点 `focus()` 是静默 no-op，会把焦点丢给 body） |
| ③ | 离场动画期间 portal 宿主被摘除导致动画重播（`DialogFrame.tsx` + `ColumnOverlay`） | 浮层 portal 进会话列宿主（`absolute`）；导航切视图时 `ChatView` 卸载 → 宿主置 `null`，浮层改挂 `fixed` 全屏。jsdom 探针实测该切换会**销毁重建整棵子树**（节点非同一实例），CSS 离场动画从 0% 重播 —— 观感正是「又弹了一下」 | 新增 `hostSeenRef` 记录「本次开启周期内宿主是否出现过」；离场期间宿主消失且曾出现过 → 直接收摊，不重挂 |

**开启周期语义（关键）**：`hostSeenRef` 在 `open` 由 false→true 的边沿重新起算（开启瞬间宿主可能尚未挂载），周期内宿主一旦出现即置位；关闭后**刻意不重置** —— 离场那一帧正是靠它区分「宿主被摘除」与「本就无宿主」。该重置逻辑有独立回归锚点：去掉重置会让「宿主摘除式关闭 → 再次开启」的第二轮离场动画被误杀。

**② 的边界（刻意不做）**：侧栏搜索按钮的键盘可达性予以保留 —— 它是「开关本弹窗」的正当语义（键盘用户需要它），未加 `blur` 之类会破坏无障碍的「防重开」硬拦。

### 归因埋点与单一写入者收口

`sidebarSearchOpen` 收敛为**唯一写入者** `chatStore.setSearchPanelOpen(open, cause)`：

- `cause` 取 `'hotkey' | 'sidebar-button' | 'navigate' | 'reveal' | 'dialog'`，**只用于日志归因，不参与任何业务判断**；
- 同值写入直接 return（幂等）—— 键盘 auto-repeat 高频打进来时既不触发渲染、也不重复记日志；
- 每次真实翻转记一条 `scope=ui.search` / `search panel toggled`（`{ open, cause }`），下次再出现「自己弹出来」可直接归因到具体入口；
- 原三处直写（`App.tsx` 快捷键、`Sidebar.tsx` 搜索按钮与侧栏定位、`App.tsx` 弹窗 `onClose`）以及 `closeNavigationOverlays` 内联置位全部改走该出口；侧栏定位路径的 `cause` 为 `'reveal'`。

### 改动文件

- `src/renderer/src/App.tsx`（`e.repeat` 守卫 + 快捷键与弹窗关闭改走单一写入者）
- `src/renderer/src/components/DialogFrame.tsx`（`isConnected` 守卫 + 开启周期宿主摘除收摊）
- `src/renderer/src/store/chatStore.ts`（`SearchPanelCause` 类型 + `setSearchPanelOpen` 唯一写入者 + 归因日志）
- `src/renderer/src/components/Sidebar.tsx`（搜索按钮与侧栏定位改走单一写入者）
- `src/renderer/src/components/SearchPanelReopen.test.tsx`（新增回归锚点）

### 验证

- 新增 `SearchPanelReopen.test.tsx` 7 例全绿：单一写入者幂等（同值 no-op 不产生日志）、导航出口恒关闭、焦点归还在目标仍挂载时恢复、目标已卸载时**不调用 focus**、宿主摘除式离场不重挂、无宿主场景仍正常播离场动画、宿主摘除关闭后再次开启 `hostSeen` 正确重新起算。
- 契约 203 可失败性自检（逐条还原实现即红，均已实测）：① 去掉宿主摘除收摊 → 「不重挂」用例报红；② 去掉 `isConnected` 守卫 → 「不调用 focus」用例报红；③ 去掉 `hostSeenRef` 的开启周期重置 → 「再次开启」用例报红。
- 相关套件 `DialogFrame` / `GlobalSearchDialog` / `ColumnOverlay` / `NewSessionView` / `shortcuts` / `chatStore.newSessionNavigation` 共 45 例全绿；`src/renderer/src/store` 全量 112 例全绿。
- `npx tsc --noEmit -p tsconfig.web.json` 与 `tsconfig.node.json` 零错误；`hooks-guard` / `check-reuse` / `ui-guard` 三道守卫 OK。

## 后续补充：统一浮层 airspace 契约（airspaceStore + OverlaySurface/PopoverSurface + 静态守卫，2026-10-21）

用户报障「展开子代理过程，被内置浏览器挡住」，并指出每新增一个弹窗都要手工处理 airspace，要求根治。根因是 dock「网页」tab 的原生 `WebContentsView` 恒在 HTML 之上；历史实现靠 `WebBrowserPanel` 里 12 项逐信号隐藏链 + `ColumnOverlay` 手工 portal，漏一处就会被网页盖住（本轮实测漏了网页权限确认、选区快照、工作流大窗、工作区、文件夹选择器，以及弹出窗权限层）。

### 统一契约

- **单一真源 `airspaceStore`**（`src/renderer/src/store/airspaceStore.ts`）：overlay / popover / view 三类 reason，引用计数；`useAirspaceHidden()` 任一存在即让原生 view 让位；`useNativeDockPresent()` 只读 `activeSessionId` / `rightPanels` / `activeTab` / `webViews.status` / `popped`。**严禁**用 `WebViewState.visible` 做判据（隐藏会把 visible 置 false，形成「隐藏 → 判无 dock → 改 window → 再隐藏」反馈环）。
- **全屏浮层 `OverlaySurface`**（`src/renderer/src/components/OverlaySurface.tsx`）：显式 `mode="window"` 自动登记 overlay reason，并在右下角渲染「网页已暂时隐藏 · 关闭后恢复」提示（仅 `useNativeDockPresent()` 为真时）；显式 `mode="column"` portal 进会话列、网页保持可见可交互，无宿主时就地 fixed（无 ChatView 即无 dock）。刻意没有 `auto`，避免 dock 开合时重挂子树丢表单状态。
- **锚定菜单 `PopoverSurface`**（`src/renderer/src/components/PopoverSurface.tsx`）：fixed portal + 锚点跟随；只有菜单矩形与 `[data-web-dock-placeholder]` 真实相交才登记 popover reason；250ms 布局轮询 + `transitionend/animationend` 兜住侧栏/dock 的 300ms 纯位移动画。
- **隐藏链收口**（`WebBrowserPanel.tsx`）：12 项 OR → `useAirspaceHidden() || blocking`；`useAirspaceMenu` / `dockMenuCount` 删除；地址栏下拉与「⋯」菜单迁 `PopoverSurface`；新增浮层不再改面板。
- **迁移面**：5 个漏网弹窗（网页权限确认、选区快照、工作流沉浸大窗、工作区、文件夹选择器）、App 级浮层（sendGate / passwordAsk / acceptCompare / extAnnotate）、视图级 reason（设置 / 用量 / 定时 / 归档 / 赛马 / agySwitch）、弹出窗权限层（主进程 `popupOverlayOpen` 隐藏 popup 页面 view，settle 后恢复并重放 viewport）。顶栏通知中心与设备负载面板也迁 `PopoverSurface`。
- **防回归门禁**：`scripts/airspace-guard.mjs` 以 TypeScript AST 拦截裸 `fixed inset-0` 与 `createPortal(..., document.body)`；棘轮基线 `scripts/airspace-baseline.json` + `--selftest`（15 项正反例）+ `--check-allowlist`；挂 `typecheck:web` 与 CI static lane；DEV 端 `useAirspaceAudit` MutationObserver 兜运行期动态浮层。基线从 29 条收紧到 26 条。
- **研发规则**：新增契约 445（`docs/agents/ui.md`），明确一切模态 / 灯箱 / 全屏视图 / 锚定菜单必须复用 `OverlaySurface` / `DialogFrame` / `PopoverSurface`，严禁裸 fixed / body portal；`AGENTS.md` 索引已 sync。

### 验证

- `npm run typecheck` exit 0（node + web + mobile + 门禁链；airspace-guard 扫描 152 个 tsx，基线 26 条 / 当前 30 处，新增 0、失效 0）。
- 定向 **22 文件 / 172 用例全绿**（airspaceStore / useAirspaceIntersection / useAirspaceAudit / useAppAirspaceViewReasons / OverlaySurface / PopoverSurface / ColumnOverlay / DialogFrame / WebBrowserPanel.airspace / AirspaceMigration / DockMenus.airspace / SubagentTranscript.airspace / WorkflowCard.execModal / DeviceOverloadBadge / popupOverlay / airspace-guard 等）。
- `node scripts/airspace-guard.mjs --selftest` 15 项通过；`node scripts/airspace-guard.mjs` OK。
- 按契约 417 **未跑全量**。
- **待用户实测**：网页 dock 在屏时打开权限确认 / 通知中心 / 设备负载 / rail 菜单 / 全屏弹窗均不再被盖；window 弹窗右下角出现隐藏提示；侧栏收展时菜单跟手；弹出窗权限确认时页面隐藏、作答后恢复。

## 后续补充：浮层隐藏网页时占位区中央状态说明（2026-11-10）

**背景与判据（功能设计遗漏补齐）**：用户实测反馈「当内置浏览器因为出现浮层而隐藏浏览器内容时，背景中间居中位置应该有文字说明情况，现在什么都没有」。2026-10-21 统一 airspace 契约已把「让原生 `WebContentsView` 归零」收口为 `useAirspaceHidden() || blocking`，窗口态浮层也提供右下角全局提示；但浏览器面板内部的网页占位区在隐藏期间始终是空的，地址栏下拉等真实相交的 popover 触发隐藏时更没有就地说明，用户只能看到一片无解释的背景。

**落地实现**：

- **占位区居中状态层（`src/renderer/src/components/WebBrowserPanel.tsx`）**：网页占位 div 内新增 `data-airspace-hidden-hint` 状态层，以 `absolute inset-0 flex items-center justify-center` 居中显示 `airspaceHiddenHint`（「网页已暂时隐藏 · 关闭后恢复」），并挂 `role="status"` 与 `pointer-events-none`，只解释状态、不拦截底层操作。提示随浮层 reason 注销同步卸载，网页仍由既有 bounds 同步通道恢复。
- **提示范围收口**：仅 `overlay` 与真实相交的 `popover` 显示；`view` 整页视图与面板自身复核 / 报错复核层（`web.review`）不重复显示，避免已有完整内容的覆盖层再叠一层说明。窗口态浮层原有的右下角全局提示保持不变，本次新增的是网页占位区的就地说明。
- **回归锚点（`src/renderer/src/components/WebBrowserPanel.airspace.test.tsx`）**：覆盖 overlay / popover 登记时状态层出现且含居中、不拦截操作类名，注销后移除；同时钉住 `view` 与 `web.review` 不显示提示。新用例已先在旧实现上验证转红，再于实现后转绿。

**验证**：定向 `npx vitest run src/renderer/src/components/WebBrowserPanel.airspace.test.tsx src/renderer/src/components/AirspaceMigration.test.tsx src/renderer/src/components/OverlaySurface.test.tsx src/renderer/src/components/PopoverSurface.test.tsx` → **4 文件 / 40 例全绿**；`typecheck:node` / `typecheck:web` / `typecheck:tests` 通过；当时完整 `npm run typecheck` 被共享工作树中任务外的 `src/shared/engineCapabilities.ts` `turnEnvelope` 缺项阻断，该缺项已于 2026-11-10 补齐；按契约 417 **未跑全量**。**待用户实测**：打开内置网页 → 触发覆盖网页的浮层或相交下拉 → 背景中央出现说明；关闭浮层后说明消失、网页恢复。

## 后续补充：DotMenu 迁入 PopoverSurface 与菜单项图标防挤压（2026-11-26）

**背景**：用户附桌面截图问「管理工作区的图标怎么没了」—— 会话标题右侧 `⋯` 菜单里「管理本会话工作区…」左侧的三层叠 `Layers` 图标只剩一颗灰白小点（切 English 后 `Manage conversation workspace…` / `Add project to this conversation…` 同样）。

**判据：功能设计遗漏与收口**：

- **菜单项只按中文短文案规划**：图标 13×13 直接放进 `flex items-center gap-2 whitespace-nowrap`，既没给图标 `shrink-0`、也没给文案留收缩位；无 `footer` 时外框上限沿用 `max-w-64`（256px），减边框与 `p-1.5` 后行内可用宽仅约 222px，英文长项单行宽必然超出 —— flex 里唯一可收缩的就是图标，实测 `<svg>` 宽度从 13px 被压到 3.92px，`preserveAspectRatio="xMidYMid meet"` 再把图形等比缩到 2~4px 见方。
- **`DotMenu` 是最后一个没迁的锚定菜单**：契约 445 已要求锚定菜单统一走 `PopoverSurface`，而它仍自写 `createPortal` + `dropStyle`：只夹 `left` 不夹 `right`（右对齐长菜单在窄视口向左越出边界），也没有可用高输出（长菜单只能吃 `70vh` 死值）。

**落地实现**：

- **菜单项布局（`src/renderer/src/components/DotMenu.tsx`）**：图标槽包 `<span className="flex shrink-0 items-center justify-center">`（二次确认态的 `<Check>` 同槽），文案包 `<span className="min-w-0 flex-1 truncate">`；外框宽 `max-w-[min(18rem,calc(100vw-16px))]`、高 `max-h-[min(70vh,var(--popover-avail-h,70vh))]`，补 `overscroll-contain scroll-quiet`。
- **定位底座迁移（`DotMenu.tsx` → `PopoverSurface.tsx`）**：`align` 映射 `bottom-start` / `bottom-end`，`fitViewport` 开启，`z-20` 与 `backdropZ z-10` 原位透传、`source="dotMenu"`，`useMenuAnimation().leaving` 继续驱 pop 动效，Esc 仍由 `DotMenu` 自己的 handler 负责。
- **原语侧补齐（`PopoverSurface.tsx`）**：`fitViewport` 新增 `right` 的对称视口夹紧（与 `left` 同一公式），并下发 `--popover-avail-h`（`vh - 8 - bottom|top`）；`samePosition` 纳入该变量防抖。
- **airspace 债务**：`scripts/airspace-baseline.json` 净移除 `DotMenu.tsx` 两条历史裸 portal 豁免（252 个 tsx 扫描面：基线 9 条 / 当前 10 处、签名新增 0、失效 0）；研发规则新增契约 698（`docs/agents/ui.md`）。

**回归锚点**：`src/renderer/src/components/DotMenu.test.tsx`（新增 2 例：长英文项的 `shrink-0` 图标槽 / `min-w-0 flex-1 truncate` 文案 / 外框上限与 `scroll-quiet`、二次确认 + Esc + footer 回调）、`src/renderer/src/components/PopoverSurface.test.tsx`（「`bottom-end` 超宽出左缘时夹紧 `right` 并写 `--popover-avail-h`」）、`src/renderer/src/styles/titlebarDragRegion.test.ts`（由「DotMenu 含 `document.body`」改为「DotMenu 走 `PopoverSurface` + 原语 portal」）。

**验证**：定向 `npx vitest run` **6 文件 / 34 例全绿**（另含 `ChatView.exportToast` / `Sidebar.workspaceMenu` / `Sidebar.narrow`）；`npm run typecheck` 四段（node / web 含全链静态门禁 / mobile / tests）exit 0，`airspace-guard --selftest` 15 项通过、`airspace-guard` 基线棘轮 OK；离屏 Chromium 按修复后类名实测菜单宽 265.08px，两处长英文项图标均 13×13、文案 `truncated: false`。按契约 417 **未跑全量**；**待用户实测**：重启客户端后点会话标题右侧 `⋯`，`管理本会话工作区…`（或 English 下 `Manage conversation workspace…`）左侧应完整显示三层叠图标且文案单行不截断；窄窗口 / 窄侧栏下侧栏分组 `⋯` 菜单不向左裁出视口。

> [← 返回总览](../index.md)