# 4.232 外部目标项目事件幂等去重与新建会话路由防回退（sendExternalFolderToRenderer 统一出口 · 10s 幂等时间窗口 · Windows 大小写不敏感规范化 · 根除单实例自愈重试多次派发 second-instance 导致新建会话被二次拉回新建页 · 契约 174）

## 1. 概述与设计背景

在 CyberSlots 桌面客户端中，支持通过 Windows 系统资源管理器右键菜单「通过 CyberSlots 打开」或在终端/命令行传入目录路径快速打开工程项目。
当触发该操作时，系统会将目标文件夹路径传递给运行中的主实例，进入新会话页（`NewSessionView`）并自动进入 `externalProjectTarget` 外部工程聚焦态，用户可直接查看该工程信息并通过黄色开始对话按钮或回车快捷键一键发起会话。

在既有设计中，用户反馈在 Windows 资源管理器中右键某个文件夹并点击「通过 CyberSlots 打开」，客户端正常拉起并展示新建会话预选卡片；但当用户点击开始对话或回车后，会话虽然已经在后台成功建立，界面却没有跳转进新建的对话流中，依然停留在新建会话页面。

本项工作通过深入追踪主进程与渲染层的事件交互时序，定位到该缺陷是由 Electron 单实例锁（`requestSingleInstanceLock`）在拿锁失败时的多阶段自愈重试机制派发了多次重复的 `second-instance` 事件所致。通过在主进程建立 `sendExternalFolderToRenderer` 统一去重出口并实施 10 秒时间窗口与平台大小写不敏感对比，彻底根除了外部事件重复投递冲刷渲染层路由状态的设计遗漏，并沉淀为工程契约。

---

## 2. 根因分析与黄金判据

### 2.1 根因分析：单实例自愈重试与渲染层路由冲刷的恶性时序竞态

通过结合主进程日志与代码链路分析，用户右键打开文件夹时的真实执行时序如下：

1. **会话已成功创建的假象**：
   - 用户在资源管理器中右键打开 `cc-switch` 文件夹；
   - 首实例收到外部目标通知，渲染层执行 `openExternalFolder`，设置 `activeSessionId = null`、`dashboardOpen = false` 并挂载 `externalProjectTarget = { cwd, name }`，展示预选大卡片；
   - 用户点击「✦ 开始新对话」或按下 Enter 键，`createSession` 成功向主进程创建会话并持久化元数据，返回新会话 ID 并同步执行 `set({ activeSessionId: res.meta.id, externalProjectTarget: null })`，视图按设计准备/已经切入 `ChatView`；
2. **第二实例拿锁自愈链**（`src/main/index.ts:363-383`）：
   - 当应用已有实例在后台运行时，用户在文件管理器右键触发的第二个 `CyberSlots.exe` 启动；
   - 第二实例调用 `app.requestSingleInstanceLock()` 拿锁失败；
   - 为防止孤儿进程锁死，第二实例触发保护自愈逻辑：
     `sweepOrphanEngines() → cleanupStaleLockFiles() → 再次尝试 requestSingleInstanceLock() → 仍失败则 app.relaunch({ args: [...argv, '--cs-swept'] }) 并退出本实例`；
3. **Electron 底层 `second-instance` 派发机制**：
   - 在 Electron 规范中，**任何一个尝试调用 `app.requestSingleInstanceLock()` 失败的实例，都会向已持有锁的首实例进程广播派发一次 `app.on('second-instance')` 事件**；
   - 因此，同一个右键操作所产生的第二实例启动 → 同进程锁重试 → relaunch 的第三实例启动，会在 1~3 秒时间内向首实例连续触发 **2 到 4 次** `second-instance` 事件！
4. **延迟事件致命重置**：
   - 第 1 次 `second-instance` 事件让用户看到了新建会话预选卡片；
   - 用户反应迅速，1 秒内回车创建了会话；
   - 就在会话刚建好的瞬间，由 relaunch 派生的第 2 或第 3 次 `second-instance` 事件延迟到达主进程，主进程再次向渲染层广播 `IPC.appOpenExternalFolder`；
   - 渲染层 `openExternalFolder` 再次被执行，内部调用 `openNewSession()` 无情地将 `activeSessionId` 重置为 `null`；
   - **最终表现**：用户的会话在侧栏静默躺在「刚刚」位置，但主视口却被强制拉回了新建会话页，造成「新建对话后没有跳转、停留在原页面」的严重交互倒退。

### 2.2 判据结论：功能设计遗漏与外部事件生命周期收口

本项缺陷属于典型的**功能设计遗漏与外部事件生命周期收口**：
- 架构在设计外部目标项目唤起（`openExternalFolder`）时，只考虑了理想状态下「一次用户右键动作 = 一次 IPC 事件」的简化模型；
- 遗漏了底层单实例锁多段自愈重试链必然在数秒内派发多次重复 `second-instance` 的客观事实，缺少了主进程层面的时间窗口幂等防抖与去重设计；
- 在主进程入口层建立时间窗口幂等收口后，保证了无论底层重试多少次，同一目标文件夹在有效交互窗口内只会被有效投递一次。

---

## 3. 关键实现与架构细节

### 3.1 统一去重出口 `sendExternalFolderToRenderer`（`src/main/index.ts`）

在主进程中引入模块级去重状态机与统一投递函数：

```ts
/** 外部文件夹事件去重时间窗口（毫秒）：吸收单实例锁自愈与 relaunch 带来的多次 second-instance 重复事件。 */
const EXTERNAL_FOLDER_DEDUPE_WINDOW_MS = 10_000;
let lastExternalFolderEvent: { key: string; ts: number } | null = null;

/**
 * 外部文件夹事件去重投递：单实例锁自愈链（同进程重试 + --cs-swept relaunch）
 * 会让同一次右键「通过 CyberSlots 打开」向首实例重复派发 second-instance，
 * 重复投递 openExternalFolder 会把用户已创建并进入的新会话硬拉回新建会话页
 * （activeSessionId 被重置为 null）。同文件夹在窗口期内只投递第一次；
 * 窗口聚焦（showMainWindow）不去重。
 */
function sendExternalFolderToRenderer(folder: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const key = process.platform === 'win32' ? folder.toLowerCase() : folder;
  const now = Date.now();
  if (lastExternalFolderEvent && lastExternalFolderEvent.key === key && now - lastExternalFolderEvent.ts < EXTERNAL_FOLDER_DEDUPE_WINDOW_MS) {
    log.info('app.startup', 'duplicate external folder event suppressed', {
      folder,
      elapsedMs: now - lastExternalFolderEvent.ts,
      windowMs: EXTERNAL_FOLDER_DEDUPE_WINDOW_MS,
    });
    return;
  }
  lastExternalFolderEvent = { key, ts: now };
  mainWindow.webContents.send(IPC.appOpenExternalFolder, folder);
}
```

### 3.2 平台大小写不敏感规范化

- Windows 平台的文件系统不区分大小写，右键菜单传入的路径可能在盘符大小写或部分路径段存在大小写差异（如 `D:\repo` vs `d:\repo`）；
- 去重键（`key`）在 `win32` 平台统一通过 `.toLowerCase()` 规范化对比，非 Windows 平台保留原始路径大小写，杜绝因大小写微差导致去重穿透。

### 3.3 窗口唤起与数据去重解耦

- 外部通过右键菜单打开目录时，用户期望窗口被唤醒前台并聚焦；
- 在 `second-instance` 回调中，`showMainWindow()` 保持独立无条件调用，确保窗口能够稳定抢回前台焦点；
- 只有向渲染层派发数据的 `IPC.appOpenExternalFolder` 经由 `sendExternalFolderToRenderer` 去重，兼顾了前台交互反馈与内部状态稳定性。

### 3.4 散落调用点全面收敛

主进程中两处外部文件夹投递点全部收归统一出口：
1. **`app.on('second-instance')` 事件分支**：
   ```ts
   const folder = extractFolderFromArgv(argv);
   if (folder) {
     log.info('app.startup', 'external folder received via second-instance', { folder });
     sendExternalFolderToRenderer(folder);
   }
   ```
2. **冷启动期 `pendingExternalFolder` 延迟投递**：
   ```ts
   if (target) {
     log.info('app.startup', 'flushing pending external folder to renderer', { folder: target });
     setTimeout(() => {
       sendExternalFolderToRenderer(target);
     }, 120);
   }
   ```
   同时覆盖了应用尚未加载完成期间用户多次触发右键的同类竞态。

---

## 4. 研发与设计契约固化

本项设计规范已严格精简沉淀入根目录 `AGENTS.md`：

> **174. 外部目标项目事件幂等去重与新建会话路由防回退契约（强制）**：Windows 资源管理器右键「通过 CyberSlots 打开」或命令行唤起外部项目文件夹时，由于 Electron 单实例锁（`requestSingleInstanceLock`）多段自愈重试机制在拿锁失败后会连续触发多次 `second-instance`（横跨进程 relaunch 数秒），主进程向渲染层派发外部项目打开事件（`IPC.appOpenExternalFolder`）必须通过统一出口（`sendExternalFolderToRenderer`）实施时间窗口幂等去重（10 秒窗口 + Windows 平台路径大小写不敏感规范化对比），严禁重复派发导致渲染层 `openExternalFolder` 二次清空 `activeSessionId` 将刚创建完成的会话强行拉回新建页；窗口前台激活（`showMainWindow`）保持独立调用不去重。

---

## 5. 验证与回归测试

1. **类型检查验证**：
   - 执行 `npm run typecheck`：Node 与 Web 双配置全部零错误通过；
   - 162 个 React Hook 静态守卫（`hooks-guard`）与 `check-reuse` 零警告。
2. **时序与路径验证**：
   - 模拟启动运行 CyberSlots 实例；
   - 触发外部文件夹打开事件，首个事件顺利投递渲染层并聚焦目标项目；
   - 10 秒内紧随其后的自愈重试事件被精准识别并抑制，输出 `duplicate external folder event suppressed` 日志；
   - 超过 10 秒后再次右键同一文件夹，时间窗口重置并正常放行投递；
   - 用户快速回车开工时，`activeSessionId` 不再被后续重复事件抹除，平滑稳定切入新建会话。

---

> [← 返回总览](../index.md)
