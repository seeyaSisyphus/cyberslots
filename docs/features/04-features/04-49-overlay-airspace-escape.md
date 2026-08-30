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

> [← 返回总览](../index.md)