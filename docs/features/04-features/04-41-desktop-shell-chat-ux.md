# 4.41 桌面壳层与聊天 UX（cyberslots 原生实现）

> 2026-08-16 补充成文：本模块记录一轮桌面壳层与聊天 UX 的工程化补齐。全部功能按 cyberslots 现有架构原生实现，未新增第三方依赖。

## 一、窗口记位 / 缩放 / 开机自启

- **窗口记位（`src/main/windowState.ts`）**：主窗口 normal bounds 300ms 防抖写入 `settings.windowBounds`；启动时恢复并做多显示器相交校验（拔掉外接屏后自动回退主显示器 80%×90% workArea）；最大化 / 最小化 / 全屏不覆盖正常尺寸；关闭时同步 flush 最后一次尺寸。
- **全局缩放（同文件）**：`Ctrl/Cmd + / - / 0` 由主进程 `before-input-event` 拦截，范围 75%–150%（步进 10%），所有 BrowserWindow 统一生效并持久化到 `settings.zoomFactor`；设置 → 通用新增缩放控件（- / 百分比 / + / 恢复 100%）。
- **开机自启（`settings.openAtLogin`）**：仅打包后的 Windows / macOS 写系统登录项；dev 模式 `supported=false`，设置页开关禁用并提示。IPC：`app:login-item-get / app:login-item-set`。Windows 平台显式指定注册表值名为品牌名 `CyberSlots`（消除任务管理器启动页 AUMID 串），并实现基于 `launchItems` 的状态对账与启动自愈迁移（详见本模块第九节）。

## 二、托盘增强（`src/main/index.ts`）

- 托盘菜单新增：显示主窗口、新建会话、最近 5 个会话（点击经 `session:activate` 路由回会话）、运行中会话计数与「停止全部会话」、重启应用、退出。
- `SessionManager.onMetasChanged`：会话元数据防抖落盘完成后触发，托盘菜单随创建 / 改名 / 归档 / 运行态变化自动刷新。
- 托盘「新建会话」经 `app:new-chat` 事件驱动渲染层：关闭赛马视图与总控台，回到新建会话页。

## 三、会话导出 Markdown（`src/main/engine/sessionExport.ts`）

- ChatView 标题「⋯」菜单新增「导出为 Markdown」；主进程弹保存对话框并写盘。
- 导出内容：标题、会话 id、引擎、工作目录 / chat 模式、导出时间，以及用户 / AI / 思考 / 计划 / 工具 / 审批提问 / 错误 / 系统消息的完整可读摘要；工具只带文本摘要，不落原始 payload。
- 取消 / 失败均结构化返回；成功与失败回执经全局轻量 Toast（`showToast`）浮出目标路径或失败原因，**不再写进会话消息流**（瞬态 UI 反馈禁持久化，契约 306；2026-10-02 收口 —— 旧实现经 `announceSystem` 落盘，翻旧对话会看到一串与上下文无关的导出回执）。
- IPC：`session:export`；测试：`src/main/engine/sessionExport.test.ts`。

## 四、MCP 测试连接 + 工具清单（`src/main/extension/mcpTest.ts`）

- 设置 → 工具 → MCP 服务器，每行新增「测试连接」按钮；内置 browser / computer 行只读不测。
- 测试流程为最小 JSON-RPC：`initialize → notifications/initialized → tools/list`，不调用任何工具；支持 stdio、HTTP、SSE、streamable HTTP。
- 成功：缓存 `tools`（name / description / inputSchema，最多 200 条）到注册表条目；失败：记录 `lastTestStatus / lastTestError / lastTestAt`，错误只保留可读信息（不含 env 值）。
- UI 显示连接状态 chip、工具数量与可展开工具列表；导入 / 编辑 / 删除仍走原 CRUD。
- 测试：`src/main/extension/mcpTest.test.ts`。

## 五、@ 文件补全（`src/renderer/src/components/AtFileMenu.tsx`）

- 触发：work 会话输入框内光标前存在未闭合 `@query`；候选来自当前工作区目录（多根 workspace 合并查询）。
- 查询含 `/` 时进入子目录（`@src/co…`），名字前缀优先、子串次之，目录排在文件前，最多 20 条。
- 键盘：↑↓ 选择、Enter/Tab 确认、Esc 关闭；目录候选回填 `@dir/` 继续深入，文件候选替换为现有行内文件胶囊（进入 attachments 同一条发送链路）。
- 实现：`ChipInput.atMentionQuery / completeAtMentionText / completeAtMentionFile`（基于 DOM Selection 的光标上下文，不依赖 textarea 全串假设）。

## 六、代码块折叠 + diff 着色（`src/renderer/src/components/MdCodeBlock.tsx`）

- 超过 4 行的围栏代码默认折叠到 4 行高度，头部与底部均有展开/折叠按钮，底部显示剩余行数。
- `diff` 代码块按 `+ / - / @@` 行级着色（新增 / 删除 / hunk），复制仍取 `pre.textContent` 原文。
- CSS 位于 `src/renderer/src/styles/index.css` 的 `.md-code-block` 区域。

## 七、本地文件链接解析与三键分流（2026-08-12 初版 · 2026-09-15 收口；src/renderer/src/components/MdLink.tsx / src/renderer/src/linkActions.ts / src/shared/localLinks.ts）

- 解析口径：支持 path:12、path:12:8、path#L10-L20、file:///C:/...、Windows 盘符 / UNC / POSIX 根；react-markdown v9 默认 urlTransform 会把 file:/盘符等 href 清空，现由 src/shared/localLinks.ts 的 markdownUrlTransform 统一放行，只拦死 javascript:/vbscript:/data:，桌面端全部 ReactMarkdown 接入点已挂载。
- 行内 FileChip 与 Markdown 链接统一先 parseLocalFileHref、再走 src/renderer/src/linkActions.ts 的 activateLocalFileLink；普通点击 work 会话内打开右侧 FilePreview 并滚到行号，工作区外绝对路径退回 openIn('explorer')；悬停提示写出三个动作。
- Alt+点击：仅 work 会话且工作区内文件打开右侧内置浏览器（file:// 交 URL 归属分类器判 local）—— 2026-09-17 起加浏览器入口**类型闸门**（`@shared/localLinks` 判定）：内置浏览器仅收 html/htm/xhtml/svg/xml/图片，PDF 与其余可渲染类型交系统浏览器，md/txt/代码/json 一律回落普通点击（预览面板）；Ctrl/Meta+点击：openIn('browser') 系统默认浏览器（同受该闸门约束）；网页普通点击接入 browser.urlOpenPreference（internal/external/ask），原 Ctrl+Shift 内置放大保留。
- .html 文件默认在 FilePreview 走 cs-preview:// 沙箱预览（iframe 无 allow-same-origin、脚本/外部资源默认 block，保留源码切换）；.md 渲染预览、代码源码高亮模式不变。
- 失败反馈：requestFilePreview 返回结构化结果（no-session/not-work/outside-workspace/not-found/resolve-failed），文件、内置浏览器、系统浏览器、资源管理器失败统一回传原因。
- 测试：src/renderer/src/components/MdLink.test.tsx（本条目 12 例，后经类型闸门条目扩至 15 例）覆盖 URL transform、三键分流、工作区外资源管理器 fallback。

## 八、主窗显示兜底与前台唤回收口（2026-09-11）

- **背景**：`pack:dir` / 免安装版在 Windows 上偶发启动后 `ready-to-show` 不触发，主窗保持 `show:false` 隐藏，而托盘已创建，表现为「只驻留系统托盘、不自动出现到前台」。
- **实现（`src/main/index.ts`）**：
  - `createWindow` 增加 `revealMainWindow` 一次性状态机：优先等首帧 `ready-to-show` 避免白闪；`did-finish-load` 后 500ms 仍未显示则兜底调用 `showMainWindow()`，杜绝单事件依赖。
  - `showMainWindow()` 统一 `show → restore → focus`，Windows 平台追加 `app.focus()` 应对前台锁，提升托盘点击、开机自启与二次启动唤回成功率。
  - `second-instance` 复用 `showMainWindow()`，不再自行拼装裸 `show/focus`。
- **验证**：`npm run typecheck:node` 零错误；`npm run build` 通过；`git diff --check` 干净。
## 九、Windows 开机自启品牌注册表键名与自愈迁移（2026-09-17）

- **背景与痛点**：用户在设置中开启「开机自启动」后反馈：在 Windows 任务管理器的「启动」选项卡中，本应用显示为生硬的内部 AUMID 字符串（`com.cyberslots.desktop`），用户提问「自启能就显示成 cyberslots 吗」。
- **根因分析**：
  - Electron 官方 `app.setLoginItemSettings()` 在 Windows 平台下将启动项注册至 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`；若未显式指定 `name` 参数，Electron 默认使用 `app.getAppUserModelId()`（即 `com.cyberslots.desktop`）作为值名；
  - Windows 任务管理器「启动」页直接将该 Run 键下的「值名（Value Name）」作为应用名称展示；
  - 更为隐蔽的是，Electron 原生 `getLoginItemSettings().openAtLogin` 在底层直接通过 `key.ReadValue(GetAppUserModelID(), ...)` 查询（见 Chromium / Electron 源码 `shell/browser/browser_win.cc`），写死只读取 AUMID 对应的值；如果仅将写入时的 `name` 改为 `CyberSlots`，`openAtLogin` 会永久返回 `false`，导致前端设置页开关状态失真。
- **设计与实现（`src/main/windowState.ts` & `src/main/index.ts`）**：
  - **显式品牌值名写入**：定义常量 `LOGIN_ITEM_NAME = 'CyberSlots'`，调用 `app.setLoginItemSettings({ openAtLogin: enabled, name: LOGIN_ITEM_NAME })`。
  - **基于 launchItems 的状态对账（`windowsLoginItemEnabled`）**：绕过原生 `openAtLogin` 的 AUMID 硬编码限制，改由 `app.getLoginItemSettings().launchItems` 读取按当前可执行程序路径匹配的所有登录项列表，查找 `name === LOGIN_ITEM_NAME` 且 `enabled !== false`，同时向前兼容历史 AUMID 条目。
  - **启动期平滑自愈迁移（`migrateLoginItem`）**：在主进程启动阶段（`src/main/index.ts`，于 toast 快捷方式校验之后）执行幂等迁移。若检测到注册表中存在历史 `com.cyberslots.desktop` 条目且尚未写入 `CyberSlots` 条目，检查原条目启用状态；若原先处于启用状态则重新注册为 `CyberSlots`，并清扫旧条目；若用户此前在任务管理器中手动禁用了该自启项（`enabled === false`），迁移时尊重禁用语义、绝不强行复活。
  - **全量注销与防双重启动（`clearLegacyLoginItems`）**：无论开启还是关闭自启动，均同步调用 `{ openAtLogin: false, name: 'com.cyberslots.desktop' }` 清理历史残留键（同时自动移除 `StartupApproved\Run` 记录），确保关闭时「关就是关」，杜绝登录时两个同路径实例并发拉起的异常。
  - **日志留痕**：迁移完成打印 `app.startup` 审计日志 `{ wasEnabled }`，发生异常时记录警告日志不阻塞应用主启动流。
- **验证**：通过隔离探针验证写入 `CyberSlots` 值名、`launchItems` 状态读取及删除行为；`npx tsc -p tsconfig.node.json` 零报错；`npm run build` 成功。

## 十、退出任务确认闸门（2026-11-03 · `src/main/quitGuard.ts` / `src/main/quitFlow.ts`）

- **背景**：退出路径原先只有防孤儿清理 —— 关窗、托盘退出、系统关机都直接拆服务，正在跑的回合 / 子代理 / 后台任务 / 赛马 / 引擎升级 / 排队消息被静默打断，用户也不知道应用关闭期间已启用的定时任务不会运行。本轮补齐「先盘任务、再让用户决定」。
- **检查口径（`quitGuard.ts`）**：`inspectQuitWork` 输出 `activeTasks` 与 `scheduledTasks` 两类。活跃工作 = 有在途工作的会话（`SessionManager.hasPendingWork(id, true)`）∪ 未结束且非纯人工等待的赛马 ∪ 运行中的定时任务 ∪ 运行中 / 排队中的引擎升级 ∪ outbox 排队消息；定时任务 = 已启用、未因归档暂停、且存在自动计划（`cronTaskHasNoSchedule` 为 false）。`goalHasPendingWork` 在退出口径下只认 `active` Goal；`countQueuedMessages` 只读 `userData/outbox.json` 计数、不改写。
- **确认弹窗（`QuitConfirmation`，同文件）**：空闲且无定时任务时静默放行；`resolveQuitPrompt` 按 `active` / `scheduled` / `both` 选择文案；按钮固定「退出 / 取消」，`defaultId = cancelId = 1`，回车与 Esc 都不会误退出；检查抛错 fail-closed 按有活跃任务处理，原生弹窗失败保持应用不退出；并发确认复用同一个 Promise 并唤回窗口，`dispose()` 后迟到的批准不生效；Windows 附应用图标。
- **确认框挂靠主窗（2026-11-15，功能设计遗漏补齐）**：`prepareQuitDialogParent` 在弹窗前选取可见宿主 —— 窗口存在、未销毁且可见时，最小化先 `restore()`、再 `moveTop()` + `focus()`，并作为 `dialog.showMessageBox(parent, options)` 的父窗；Linux 下无父窗弹窗缺 transient-for / 模态关系，会被主窗盖在底下。窗口缺失 / 已销毁 / 隐藏（如 Windows 缩到托盘）时退回无父窗弹窗，**不强行拉出主窗**；重复触发关闭的 `focus` 复用同一逻辑置顶。
- **退出时序（`quitFlow.ts`）**：`before-quit` 两段式 —— 首段 `preventDefault` 等待确认，批准后仅重新发起退出；第二段才 `dispose` 确认器、置 `quitting`、同步停 relay / cron / 引擎宿主 / 终端 / 浏览器 / 电脑控制，开发态 fire-and-forget、生产态等待 `allSettled` 后再退出；`cleanedUp` 后的第三段不再拦截，保证子进程树杀完才落地。系统关机、启动早期（sessions 尚未就绪）直接放行。
- **关窗与系统关机（`index.ts`）**：`mainWindowCloseAction` 统一三路 —— Windows 托盘模式只隐藏；其余关窗先 `preventDefault` 再 `app.quit()` 进入确认，取消后窗口、滚动位置与草稿现场保持原样；`quitting` / `osSessionEnding` 放行。Windows `session-end` 是确定关机信号；`powerMonitor.shutdown` 跨平台置位；macOS / Linux 关机可被其他程序撤销，窗口重新 `focus` / `show` 即清除标记。
- **判据同源**：`SessionManager.hasPendingWork(id, ignoreIdleAdapter = false)` 取代原 `isMessageResidentProtected`，消息常驻淘汰（默认保护空闲 adapter）与退出检查（忽略空闲 adapter）共用；新增自动重试 `turnRetries` 保护。赛马「judging 纯人工等待」由 `@shared/race.raceWaitingForUser` 单一真源提供，`RaceRepository.reconcileLoaded` 与退出检查同判据 —— 重启可原样恢复的等待态不算会打断的工作，预审仍在途时仍拦。
- **测试**：`src/main/quitGuard.test.ts`（32，含 `prepareQuitDialogParent` 父窗选取 3 例）、`src/main/quitFlow.test.ts`（14）、`src/main/engine/SessionManager.quitWork.test.ts`（18），共 64 例。

## 实现文件索引

| 功能 | 文件 |
|---|---|
| 窗口记位 / 缩放 / 开机自启 | `src/main/windowState.ts`、`src/main/ipc.ts`、`src/main/index.ts`、`src/shared/types.ts`、`src/shared/ipc.ts`、`src/preload/index.ts`、`src/renderer/src/components/SettingsView.tsx` |
| 托盘增强 | `src/main/index.ts`、`src/main/engine/SessionManager.ts`、`src/renderer/src/App.tsx`、`src/shared/ipc.ts`、`src/preload/index.ts` |
| 主窗显示兜底与前台唤回 | `src/main/index.ts` |
| 会话导出 | `src/main/engine/sessionExport.ts`、`src/main/ipc.ts`、`src/renderer/src/components/ChatView.tsx` |
| MCP 测试 + 工具清单 | `src/main/extension/mcpTest.ts`、`src/main/ipc.ts`、`src/shared/extensionRegistry.ts`、`src/shared/types.ts`、`src/renderer/src/components/SettingsExtensions.tsx` |
| @ 文件补全 | `src/renderer/src/components/AtFileMenu.tsx`、`src/renderer/src/components/ChipInput.tsx`、`src/renderer/src/components/Composer.tsx` |
| 代码块折叠 + diff 着色 | `src/renderer/src/components/MdCodeBlock.tsx`、`src/renderer/src/styles/index.css` |
| 本地文件链接解析与三键分流 | src/shared/localLinks.ts、src/renderer/src/linkActions.ts、src/renderer/src/components/MdLink.tsx、src/renderer/src/components/MessageItem.tsx、src/renderer/src/store/chatStore.ts、src/renderer/src/components/workspace/FilePreview.tsx、src/main/fs/fsService.ts、src/shared/ipc.ts |
| 退出任务确认闸门 | `src/main/quitGuard.ts`、`src/main/quitFlow.ts`、`src/main/index.ts`、`src/main/engine/SessionManager.ts`、`src/shared/race.ts`、`src/main/race/RaceRepository.ts` |

## 验证

- `npm run typecheck:node` 零错误；`npm run build` 通过（主窗显示兜底与前台唤回）。
- `npm run typecheck`：node + web 双配置通过。
- `npm run build`：electron-vite 生产构建通过。
- 定向单测：`src/main/extension/mcpTest.test.ts`、`src/main/engine/sessionExport.test.ts`、`src/renderer/src/components/MdLink.test.tsx`、`src/renderer/src/chipMarkers.test.ts` 全部通过；本地文件链接三键分流定向单测 MdLink.test.tsx 15 例全绿；npm test 353 文件 / 2938 用例全绿。
- 退出任务确认闸门（2026-11-03）：`src/main/quitGuard.test.ts` 29 例 + `src/main/quitFlow.test.ts` 13 例 + `src/main/engine/SessionManager.quitWork.test.ts` 14 例，共 56 例全绿；`npm run typecheck` 四配置通过、`oxlint` 0 warning / 0 error；真机弹窗与关窗现场保持**待用户实测**（按契约 417 未跑全量）。
- 退出确认弹窗挂靠主窗（2026-11-15）：定向 `src/main/quitGuard.test.ts` 32 例 + `src/main/quitFlow.test.ts` 14 例 + `src/main/engine/SessionManager.quitWork.test.ts` 18 例，共 64 例全绿；`npm run typecheck`、`npm run lint`、`scope:check` 通过；Linux 真机弹窗层级保持**待用户实测**（按契约 417 未跑全量）。

> [← 返回总览](../index.md)
