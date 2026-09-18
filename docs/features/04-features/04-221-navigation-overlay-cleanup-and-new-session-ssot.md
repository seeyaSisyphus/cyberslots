# 4.221 导航期覆盖层清理与新建会话落地页单一真源（openNewSession 统一出口 · closeNavigationOverlays 覆盖层自动退火 · 托盘/Ctrl+N/右键打开/切会话全链路防遮挡 · openSettings 反向盖层清理 · 契约 159）

## 1. 概述与设计背景

在 CyberSlots 桌面客户端中，设置页（SettingsView）、用量看板（UsageView）、已归档会话（ArchivedView）、定时任务管理（ScheduledView）等属于覆盖在工作区主视口之上的全屏或模态覆盖层（z-index 分别为 `z-30` 与 `z-40`）。

在既有设计中，当用户停留在这些覆盖层页面时，若通过外部或全局通道触发导航行为（例如：在 Windows 资源管理器中右键点击某个文件夹选择「通过 CyberSlots 打开」、在系统托盘右键菜单点击「新建会话」、按快捷键 `Ctrl+N`、按侧栏顶部「新建会话」按钮、或按快捷键 `Alt+↑/↓` 切换会话）：
- 各导航入口直接更新了底层的会话指针（如 `activeSessionId = null` 或目标会话 ID）和主视图状态（`dashboardOpen = false`）；
- 但各入口遗漏了关闭当前正在展示的覆盖层；
- 结果导致用户触发导航后，界面依然停留在设置页或归档页，表现为「点击毫无反应，必须用户手动点击左上角返回或按 Esc 退出覆盖层后，才能看到底层的新建会话页或目标会话」。

本项工作通过确立 `closeNavigationOverlays()`（导航期覆盖层退火清理单一真源）与 `openNewSession()`（「新建会话落地页」统一入口），全量改造桌面端所有导航路径，彻底根除了覆盖层遮蔽落地页的设计遗漏，并沉淀为工程架构契约。

---

## 2. 根因分析与黄金判据

### 2.1 根因分析

1. **入口分散且各自定义**：
   - 外部调用 `openExternalFolder(folderPath)` 此前仅执行了 `set({ activeSessionId: null, dashboardOpen: false, externalProjectTarget: ... })`；
   - 托盘「新建会话」此前直接在 `App.tsx` 执行 `useChatStore.setState({ activeSessionId: null, dashboardOpen: false })` 并关闭赛马页；
   - 侧栏「新建会话」此前直接 `selectSession(null)`；
   - 快捷键 `Ctrl+N` 此前直接 `selectSession(null)` 并关赛马；
   没有统一的落地页抽象，各入口各自处理主视图状态，却一致遗漏了覆盖层的退火清理。
2. **覆盖层层级压制**：
   设置页为 `absolute inset-0 z-30`，定时任务与归档为 `fixed inset-0 z-40`，新会话页 `NewSessionView` 与会话主页 `ChatView` 位于 `z-0`（主文档流）。只要覆盖层布尔标记为 `true`，用户视口完全被遮挡。
3. **反向遮蔽盲区**：
   用户按 `Ctrl+,` 尝试打开设置页时，若当前正开着 `z-40` 的定时任务弹窗或归档弹窗，设置页（`z-30`）虽被打开但被盖在下方，同样表现为「快捷键失灵」。

### 2.2 判据结论：功能设计遗漏与全局交互收口

本项修复属于**功能设计遗漏与全局交互收口**：
- 系统最初设计各个导航入口（外部调用、托盘、快捷键、侧栏按钮、切会话、全局搜索）时，未规划「导航动作必须先行退火/关闭无关覆盖层」的全局清理机制，只做了底层状态变更，遗漏了全屏覆盖层的生命周期联动；
- 对齐各入口行为、建立 `closeNavigationOverlays` 与 `openNewSession` 统一机制后，彻底消除了此类交互断层。

---

## 3. 关键架构与实现细节

### 3.1 导航期覆盖层清理单一真源（`closeNavigationOverlays`）

在 `src/renderer/src/store/chatStore.ts` 中新增单一权威真源方法：

```ts
closeNavigationOverlays: () => {
  set({
    settingsOpen: false,
    usageOpen: false,
    archivedOpen: false,
    cronOpen: false,
    cronAttachSessionId: null,
    cronListSessionId: null,
    cronEditTask: null,
    cronPrefill: null,
    sidebarSearchOpen: false,
    sidebarSearchQuery: '',
    sidebarSearchResults: [],
    agySwitchFor: null,
    worktreeMergeSessionId: null,
  });
  useRaceStore.getState().closeSetup();
  useRaceStore.getState().closeTune();
}
```

清理范围全面覆盖：
- 全屏覆盖层：`settingsOpen`（设置页）、`usageOpen`（用量看板）；
- 模态大窗：`archivedOpen`（归档会话）、`cronOpen`（定时任务，连同会话绑定、编辑草稿、预填目标等全套子状态一并复位）；
- 侧栏抽屉与轻量弹层：`sidebarSearchOpen`（侧栏筛选）、`agySwitchFor`（切号对话框）、`worktreeMergeSessionId`（合流面板）；
- 赛马配置：`RaceSetup` 与 `RoleTuneDialog`。

> **注意**：`dashboardOpen`（总控台）不属于临时覆盖层，而是与会话并列的平级主视图模式，因此不纳入通用覆盖层清理，由各主视图切换器按需单独管理。

### 3.2 「新建会话落地页」统一出口（`openNewSession`）

在 `chatStore.ts` 中封装唯一的落地页入口：

```ts
openNewSession: (options?: { project?: { cwd: string; name: string } | null }) => {
  useRaceStore.getState().closeRace();
  get().closeNavigationOverlays();
  set({
    activeSessionId: null,
    dashboardOpen: false,
    ...(options && 'project' in options ? { externalProjectTarget: options.project } : {}),
  });
}
```

将以下所有新建会话入口统一收敛到 `openNewSession`：
1. **外部调用（`openExternalFolder`）**：
   ```ts
   openExternalFolder: (folderPath: string) => {
     // ...
     get().openNewSession({ project: { cwd: folderPath, name: pathBaseName(folderPath) } });
   }
   ```
   顺带将手写的 `split(/[\\/]/).pop()` 路径解析收口为 `@shared/remote` 的权威纯函数 `pathBaseName`，防止盘符根目录（如 `D:\`）解析出空串。
2. **系统托盘「新建会话」（`App.tsx`）**：
   ```ts
   useChatStore.getState().openNewSession();
   ```
3. **全局快捷键 `Ctrl+N`（`App.tsx`）**：
   ```ts
   useChatStore.getState().openNewSession();
   ```
4. **侧栏新建按钮（`Sidebar.tsx`）**：
   ```ts
   useChatStore.getState().openNewSession();
   ```
5. **总控台新建按钮（`MissionControl.tsx`）**：
   ```ts
   useChatStore.getState().openNewSession();
   ```

### 3.3 会话导航全链路防遮挡收口

除了新建会话，切换现有会话同样需要防遮挡：
1. **快捷键会话循环（`shortcuts.ts`）**：
   `Alt+↑` / `Alt+↓` 以及 `Alt+1~9` 切换会话前，统一调用 `closeNavigationOverlays()`；
2. **全局搜索直达跳转（`GlobalSearchDialog.tsx`）**：
   点击命中项跳转会话前，调用 `closeNavigationOverlays()`；
3. **网页调试抽屉跨窗切换（`chatStore.ts`）**：
   独立弹出浏览器触发「查看调试数据」若需先切换宿主会话，切会话前调用 `closeNavigationOverlays()`；
4. **打开设置页防反向遮蔽（`openSettings`）**：
   在打开设置页前调用 `closeNavigationOverlays()`，清退 `z-40` 的定时任务或归档弹窗，确保设置页（`z-30`）能够正常呈现在顶层。`App.tsx`、`Composer.tsx`、`Sidebar.tsx`、`WebBrowserPanel.tsx` 的四处设置入口统一对齐 `openSettings()`。

---

## 4. 豁免清单与防副作用分析

为防止盲目全局清退引发业务状态丢失或操作打断，以下对话框与弹层经严格设计分析，**刻意不纳入自动清理**：

| 弹窗类型 | 豁免原因 |
|---|---|
| **`WorktreeDeleteDialog`（删除隔离检出确认框）** | 涉及高危破坏性文件删除（若导航时静默关闭，等于替用户做出了静默取消操作，破坏了二段武装确认机制）。 |
| **`onboardingOpen`（新用户首启向导）** | 属于强引导状态，必须由用户自主完成或点击跳过，严禁外部导航打断。 |
| **`TrustDialog` / `WebPermissionDialog` / 审批闸口** | 属于异步 Promise 挂起状态（等待用户授权/拒绝），一旦被外部意外清退会导致在途 Promise 永久悬挂失联。 |

---

## 5. 研发与设计契约固化

本项设计规范已严格精简沉淀入根目录 `AGENTS.md`：

> **159. 导航期覆盖层清理与新建会话落地页单一真源契约（强制）**：所有切换主视图或打开落地页的导航动作（资源管理器右键「通过 CyberSlots 打开」`openExternalFolder`、系统托盘与 `Ctrl+N`「新建会话」、侧栏新建按钮、总控台打开、Alt+↑/↓ 与 Alt+数字键切会话、全局搜索直达跳转、网页调试抽屉跨窗切换等）在派发导航前，必须调用单一真源 `closeNavigationOverlays()` 统一退火并关闭设置页、用量页、归档页、定时任务（含会话作用域子状态）及侧栏搜索覆盖层与切号/赛马配置弹窗，严禁只重置 `activeSessionId` 或 `dashboardOpen` 导致底层落地页被高层级覆盖层（z-30 / z-40）遮挡；「新建会话」落地页导航全量收敛至 `openNewSession()` 统一出口（退出赛马全屏 + 清理覆盖层 + 预选项目目标）；打开设置页（`openSettings()`）前置清理 z-40 定时任务与归档弹窗防反向遮蔽；破坏性删除二次确认（如 `WorktreeDeleteDialog`）、首启向导与授权 Promise 闸口弹窗按契约安全豁免保留。

---

## 6. 验证与回归测试

1. **自动化单测保障（`src/renderer/src/store/chatStore.newSessionNavigation.test.ts`）**：
   - `openNewSession clears all navigation overlays and leaves race full view`: 断言设置、用量、归档、定时任务、搜索、赛马等全量覆盖层在开新会话时被置为 false/null；
   - `openExternalFolder resets navigation overlays and preselects project`: 断言右键打开文件夹正常清退覆盖层且目标项目正确聚焦；
   - `openDashboard clears navigation overlays and opens mission control`: 断言总控台导航时覆盖层正确退火；
   - `selectSession clears navigation overlays`: 断言切会话时覆盖层正确关闭；
   - `openSettings clears z-40 modal overlays`: 断言开设置前清退定时任务与归档等高层弹窗；
   - `openNewSession preserves unrelated dangerous confirm dialogs`: 断言 `WorktreeDeleteDialog` 不受误伤；
   - 7 项单测 100% 绿灯通过。
2. **全量回归验证**：
   - 渲染层测试套件 76 个测试文件、478 项单测全绿；
   - `npm run typecheck:web`（含 `hooks-guard` 与 `check-reuse` 静态守卫）零报错通过；
   - 手动端到端路径验证：打开设置页 → 资源管理器右键文件夹选择「通过 CyberSlots 打开」→ 设置页平滑自动退场，主视口直接聚焦显示新建会话页与外部预选卡片。

---

> [← 返回总览](../index.md)
