# 4.255 内置浏览器下载面板（工具条进度徽标 + 底部下载抽屉 + 主进程下载真源）（2026-09-18）

## 业务背景与设计意图

用户在使用桌面端内置浏览器时提出两个问题：

> 「内置浏览器支持下载文件吗？怎么做页面设计」

排查确认这是**功能能力已具备、产品界面完全缺失**的典型形态：主进程 `ses.on('will-download')` 早已把文件静默落到 `系统下载目录/CyberSlots`（同名加时间戳不覆盖），但 `done` 回调只写一行日志 —— 用户点网页上的下载按钮后**界面零反馈**：没有进度、没有完成提示、没有失败提示、不能取消、不能暂停/重试、没有「打开 / 在文件夹中显示」，也无法回到那个文件。文档 [04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md) 当时把它记为一行「下载 / 上传 / 权限 API」能力条目，掩盖了「下载是**用户产出物**，必须有回收路径」这一层。

本轮按「主进程真源 + 双端 chrome 同构」补齐下载面板。**范围刻意不含**保存位置设置、独立下载页与 playwright 侧下载观测（见文末「刻意不做」）。

## 实现前的缺口表

| 缺口 | 证据 |
|---|---|
| 无进度 / 无完成提示 / 无失败提示 | `done` 回调只有 `log.info('web.download', 'download finished', …)` |
| 不能取消 / 暂停 / 重试 | 未用 `item.cancel() / pause() / resume() / canResume()` |
| 无「打开 / 在文件夹中显示」 | 无 IPC，渲染层拿不到落盘路径 |
| 状态不推给两端 | `WebViewState` 无下载字段；`buildState` 不产下载信息；popup 工具条无下载入口 |
| 重名判据有并发窗口 | 旧实现「发起时 `existsSync`」—— 两个同名下载并发时都通过检查、指向同一路径 |

## 核心设计与落地方案

### 1. 主进程真源 `src/main/webbrowser/downloadStore.ts`（纯模块）

`will-download` 只报「有一条下载」，状态机与记录归 `WebDownloadStore`：

- **状态机**：`progressing | paused | completed | cancelled | interrupted`（对齐 Chromium DownloadItem）；
- **未读口径**：完成 / 中断置 `unread`，**用户自己点的「取消」不置** —— 徽标只替用户记「你不在场时发生了什么」；
- **环形回收只吃终态**：封顶 `DOWNLOAD_KEEP = 100`，超限丢最旧的**已结束**条目；在途一律不丢（丢一条在途 = 用户永远看不到它失败）；
- **`uniqueTargetPath`**（原内联在 will-download 里的重名去重抽出为纯函数）：目标已存在则追加 `-<base36 时间戳>`（保留扩展名；`archive` / `.gitignore` 一类整名加戳）；
- **投影 `toView` 剔除 `savePath` 与 `wcId`** —— 见 §7 隐私红线。

### 2. 主进程接线（`WebBrowserService.trackDownload`）

- `will-download` 的第三参 `webContents` → `ownerGroupOfWc`（先查组内 tab 的 view、再查 `popupGuests` 原生客窗）定位归属会话；无归属（罕见）记 `sessionId: ''`，不推渲染层但记录仍在；
- 进度：`item.on('updated')` 触发极频，按 `DOWNLOAD_PUSH_MS = 200` 节流推明细；**状态流转（暂停 / `canResume` 变化）恒推**；
- 终态：`item.once('done')` → `finish(...)` → 推明细 + 计数；
- **计数只在变化时 `pushState`**（`dlCountsCache` 签名比对）：进度事件只走明细通道，避免逐帧全量广播 `WebViewState`（那会连带触发 agent CDP 桥的目标 diff）；
- 载荷：`open` / `reveal` 由主进程按 id 查表执行（`shell.openPath` / `shell.showItemInFolder`），`pause` / `resume` 用 `liveDownloads` 里的活句柄，`cancel` 走 `item.cancel()`（终态由 `done` 收口），`retry` 回到原 webContents（已销毁则退到该组活动 tab）重新 `downloadURL` 并**摘掉旧记录**（Chrome 心智：重试 = 那行重来，不是多出一行）。

### 3. 契约（`src/shared/webBrowser.ts` / `ipc.ts`）

- `WebDownloadItem`：渲染层投影（**无落盘路径、无 webContents id**）；
- `WebViewState` 只加**汇总三字段** `downloadActive / downloadUnread / downloadFailed`（明细走 `webDownloadSnapshot` 拉取 + `webDownloadEvent` 增量 —— 与 `recording` / `consoleErrorCount` 同一套「明细不塞全量状态」口径）；
- IPC：`webDownloadSnapshot` / `webDownloadCmd`（单条动作统一入口，只传 id）/ `webDownloadClear` / `webDownloadMarkRead` / `webDownloadDrawerToggle`（弹出窗转发）+ `webDownloadEvent`（main → renderer）+ `WebShortcutEvent.key` 增 `'downloaddrawer'`。

### 4. 工具条按钮（`WebBrowserPanel.tsx`，位置 = 错误报告与放大之间）

```
 ← → ⟳   [ 地址栏 ]        ✎  ⌷  ⌷  ↓③  ⚠  ⊞  ⧉  ⋯
                                       ↑ 下载（新增）
```

| 形态 | 条件 | 视觉 |
|---|---|---|
| 静息 | 无记录 / 全部已读 | `Download` 13px `text-ink-soft`（与邻居同款 hover） |
| 进行中 | `downloadActive > 0` | 图标下缘 2px 进度条（`bg-accent`，宽度 = 在途条目最大进度）。**不做环形进度**：13px 图标里塞环会糊 |
| 终态未读 | `downloadUnread > 0` | 右上角 `min-w-[14px]` 数字徽标；失败 `err` 变红、否则品牌金 `accent` |

- 总长未知（服务端没给 Content-Length）时进度条给一段定宽 `40%`（不确定态），**不假装百分比**；
- 该按钮**刻意不随 `hasView` 禁用**：下载记录活在主进程，页面关掉后仍要能找回文件；
- 面板挂载晚于 `started` 事件时，若「有在途且本地清单为空」补拉一次快照（否则进度条无数据源）。

### 5. 底部下载抽屉（`src/renderer/src/components/WebDownloadDrawer.tsx`）

**布局行，不是浮层**：页面是原生 `WebContentsView`，恒压 HTML 之上（airspace）—— 浮层气泡要先把网页藏起来（`webSetBounds(null)`）才看得见，而下载恰恰要求「边下边看」。抽屉插在占位 div 之下（同 `WebDebugDrawer`），靠占位收缩 + ResizeObserver 重报 bounds 让位；与调试抽屉叠放时**下载在上**（更轻更常用）。

> **2026-10-05 样式升级与浮窗方案回退（本对话范围）** —— 用户先按 Chrome 截图要求把下载 UI 做成右上角悬浮小卡片，**真机实测确认该方案会隐藏底层网页**（HTML 浮层可见的前提就是把原生网页 `webSetBounds(null)` 藏起来 → 页面看似空白），用户随即裁定「上面浮出还是会遮挡网页」并要求改回底部弹出 + 升级样式。最终形态 = **底部布局行（保网页全程显示）+ 优雅现代样式**：
> - **头部工具条** —— 品牌金 `Download` 图标 + 「近期的下载记录」（`webDownloadRecent`）+ 在途任务计数微胶囊 + 「完整的下载记录」（`webDownloadFullHistory`，点击经 `webDownloadOpenFolder` 打开下载目录）+ 清空已结束记录（垃圾桶 `IconButton`）+ 1:1 圆形关闭钮；`hidden` 门控**不再含下载态**（不再隐藏网页）。
> - **行内信息升级** —— 左侧 `FileIcon`（`workspace/fileIcons`，IDE 文件品牌图标库，按扩展名呈现 `.zip`/`.exe`/`.pdf` 等专属图标）+ 右下角状态微徽章（进行中/暂停/中断/完成）；中间两行 = 文件名 / `3.0 MB · 2 分钟前`（`@shared/format` 的 `timeAgoHuman`）或下载进度条 + 百分比；**已完成行整行可点**直接打开文件，hover 平滑浮现操作药丸（打开/文件夹/暂停/继续/取消/重试/移除，中断态重试常显）。
> - **新增 IPC `webDownloadOpenFolder`** —— `src/shared/ipc.ts`（常量 + 类型）+ `src/preload/index.ts` + `WebBrowserService.downloadOpenFolder`：主进程 `shell.openPath(join(app.getPath('downloads'), 'CyberSlots'))`（目录不存在先 `mkdirSync`），**落盘绝对路径不出主进程**（§7 红线不破）。
> - **i18n** —— `panels.ts` 新增 `webDownloadRecent`（近期的下载记录 / Recent downloads）与 `webDownloadFullHistory`（完整的下载记录 / Show all downloads），中英对齐。

高度：偏好值默认 240 / 最小 180 / 最大 600（可拖顶边调整，`localStorage: cs.webDownloadDrawerHeight`），**渲染高再经 `useDrawerMaxHeight` 夹紧**为「面板高 − 固定兄弟行 − 网页区保底 `DRAWER_MIN_PAGE_H = 120`」的上界，且拖动基准取渲染高（被夹紧时 = 实际高度，手柄不偏）。头部两个图标按钮（清空 / 收起）走 `IconButton`（`bare` 档，与全应用控件收口一致）。

> **2026-09-23 后续演进（本对话范围）**：抽屉高度上界夹紧与 `IconButton` 迁移由后续对话补入。根因是抽屉高是 localStorage 偏好而面板外层有 `overflow-clip`：flex 先压 flex-1 的网页区（可压到 0），仍放不下的部分被**裁掉** —— 抽屉根被切、内部 `overflow-y-auto` 却仍按自身高度滚动，落在可视区外的列表永远滚不出来（真实 Chromium 探针：面板 420 高时被裁 312px、688 高时被裁 44px）。收敛为 `src/renderer/src/hooks/useDrawerMaxHeight.ts`，**与调试抽屉共用同一份数学**（禁止各写一份）。

行状态五态：

```
↓  设计稿-final.zip                        [暂停] [取消]      进度条 accent + 12.4 MB / 38.1 MB
⏸  设计稿-final.zip                        [继续] [取消]      进度条 ink-faint + · 已暂停
✓  invoice-2026-09.pdf                     [打开] [文件夹]    · 248 KB · 已完成
⨯  dataset.csv                             [重试] [移除]      · 已取消
!  dataset.csv                             [重试] [移除]      · 下载中断（整行红字）
```

- 行内按钮**短标签**（打开 / 文件夹 / 取消 / 暂停 / 重试 / 移除），完整语义进 `Tip`（「在文件夹中显示」「从列表移除（不影响已下载的文件）」）；
- 操作按钮 hover 淡入，**唯一例外是中断行的「重试」常显** —— 它是那行唯一的可行动作，藏进 hover 等于让用户自己找；
- 动作返回 `false`（文件已不存在 / 原页面已关闭）时**就地在行内**给红字反馈，2.4s 自动消失：不静默、不擅自删行；
- 打开即 `webDownloadSnapshot` 换源 + `webDownloadMarkRead`（徽标清零靠它）；空态 = `Download` 28px `text-ink-faint` + 「暂无下载记录」。

### 6. 弹出窗（`popup.html` + `popup/main.ts`）

只做**图标 + 徽标 + 进度条 + 轻提示**，抽屉本体住主窗「网页」面板 —— 与「调试数据」同款分工。点击 → `webDownloadDrawerToggle` → 主进程经 `webShortcut('downloaddrawer')` 转发：弹出态由 store 拦截（登记 `webDownloadDrawerRequests` nonce + 展开面板 + 必要时先切会话），面板重挂后消费并开抽屉；弹出窗本地给「下载面板已在主窗「浏览器」面板打开」提示（`showHint` 锚定按钮下方，2.4s）。**不抢主窗焦点**（与调试数据同款；静默后台优先是既定取向）。

### 7. 隐私与安全红线

- **落盘绝对路径不出主进程**：`WebDownloadItem` 投影剔除 `savePath`，渲染层只能凭 `id` 请求「打开 / 在文件夹中显示」—— 消灭「渲染层传任意路径给 `shell.openPath`」的执行面；
- **跨会话越权拒绝**：`downloadCmd` 校验 `rec.sessionId === sessionId`；
- **在途记录不可移除**：`remove` 只允许终态（否则用户会看着一行消失、而文件仍在写盘）；
- 日志只记 `sessionId / host / totalBytes`（沿用原有「下载完成」日志的路径字段，未扩大范围）。

## 设计取舍与刻意不做

1. **不做独立下载页**（`chrome://downloads` 等价物）：内置浏览器没有内部页协议机制，且项目对「浏览器自身资产」已定调 ROI 极低（书签管理器砍过一轮）；
2. **不做浮层气泡**：任何 HTML 浮层都要先隐藏网页 —— 点开网页就消失，边下边看直接废掉；
3. **不加侧栏第四态**：`RailButton` 已有 loading 星轨 / 折叠态图标高亮（2026-09-27 改版，替代原 Mac Dock 存活底点）/ 录制红点，且星轨与红点现与高亮并存叠加，下载态只在工具条徽标 + 抽屉里表达；
4. **不加保存位置设置**（目录固定 `Downloads/CyberSlots`）：本期不做 `downloadBehavior: auto|ask` 与 `downloadDir`，避免 `WebBrowserSettings` 变更连带手机端设置投影（`settingsProjection` / `rpcHandler`）的对称改造 —— 留作后续；
5. **不做 playwright 侧下载观测**：`builtinCdpBridge` 仍把 `Browser.setDownloadBehavior` 当空 ack，也不发 `Browser.downloadWillBegin / downloadProgress`，因此 agent 用 `expect_download()` 观测内置浏览器下载仍会超时（文件照常经 `will-download` 落盘）。属独立一条，留作后续。

## 测试与验证

- `src/main/webbrowser/downloadStore.test.ts` **13 例全绿**：重名去重（含无扩展名 / 点开头文件）、状态机与未读口径（取消不置未读）、`list` 新的在前、计数三态、`markRead` 幂等、未读按会话隔离、在途不可移除、`clearTerminal` 只清本会话终态、环形回收只吃终态（在途保留）、投影剔除 `savePath` / `wcId`；
- `src/renderer/src/components/WebDownloadDrawer.test.tsx` **9 例全绿**：打开即拉快照 + 标已读、空态文案、进行中给取消不给打开、完成给打开 + 文件夹、中断重试常显（断言 `opacity-100`）、操作只传 id、动作未生效行内提示、`canResume` 为假不给暂停按钮、**头部渲染「近期的下载记录」标题 + 底部「完整的下载记录」入口可打开目录（2026-10-05 新增）**；
- **全量 `npx vitest run`**：`422` 个测试文件 / `3564` 项中 `3563` 通过，唯一失败 `src/main/engine/claude/resolveClaude.test.ts` 为本机 `settings.json` 模型映射漂移（既有环境依赖失败，与本轮改动无关）；
- `npm run typecheck`（Node + Web 双配置 + `hooks-guard` 540 文件 + `check-reuse` 951 文件 / R1 47 符号 / R2 shared 纯净性）零错误零警告通过。

**改动** = `src/main/webbrowser/downloadStore.ts`（新）+ `WebBrowserService.ts`（will-download 接线 + 下载段 + buildState + IPC 注册 + destroyGroup 清缓存 + `downloadOpenFolder`）+ `src/shared/webBrowser.ts` + `src/shared/ipc.ts` + `src/preload/index.ts` + `src/renderer/src/store/chatStore.ts` + `src/renderer/src/components/WebDownloadDrawer.tsx`（新）+ `WebBrowserPanel.tsx` + `src/renderer/popup.html` + `src/renderer/src/popup/main.ts` + `src/renderer/src/i18n/domains/panels.ts` + 两个新测试文件 + `docs/agents/browser-computer.md` 契约 197。

**2026-10-05 增量改动（本对话范围）** = `WebDownloadDrawer.tsx`（样式升级）+ `WebDownloadDrawer.test.tsx`（+1 例）+ `WebBrowserPanel.tsx`（浮窗回退为底部布局行）+ `src/shared/ipc.ts` / `src/preload/index.ts` / `WebBrowserService.ts`（`webDownloadOpenFolder`）+ `src/renderer/src/i18n/domains/panels.ts`（`webDownloadRecent` / `webDownloadFullHistory`）+ `docs/agents/browser-computer.md` 契约 197 正文更新（底部布局行口径）。

> [← 返回总览](../index.md)
