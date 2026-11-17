# 4.356 browser use DevTools / Playwright 对齐三批次、P0–P2 可靠性与安全加固及 computer use 主屏侧车兜底

> 2026-11-17 落地：面向内置浏览器与受管/日常浏览器（browser use）补齐 Chrome DevTools MCP / Playwright 常用诊断与操控原语（工具全集扩展至 **48 个原语**，按 `read` / `navigate` / `inspect` / `write` 严格分级）、修复多会话与零视口可靠性问题、完成对抗审核 Track A/B 安全与生命周期加固；同时为电脑控制（computer use）补齐 Windows GDI / Linux X11 主屏截图侧车兜底。判据：能力对齐属**新功能建设**，inspect 跨源 TOCTOU / 导出路径沙箱 / 主屏空源兜底属**功能设计遗漏补齐**，`URLSearchParams` 破坏截断 JSON 脱敏与残尾漏遮蔽属**纯代码 bug**（已登记 [BP-BROWSER-006](../../bug-patterns/index.md)）。

- **关联文档**：[04-330-browser-control-reliability-refactor.md](04-330-browser-control-reliability-refactor.md)（可靠性与生命周期底座）、[04-32-computer-use.md](04-32-computer-use.md)（电脑控制与契约 411 侧车）、[04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md)（内置浏览器面板）、[04-260-builtin-browser-network-capture-parity.md](04-260-builtin-browser-network-capture-parity.md)（网络采集对齐）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **核心文件**：
  - Batch 1–3 新增原语与辅助：`src/main/browser/{cssStylesTool,emulateTool,screenshotTool,inputTools,frameTools,screencastTool,performanceTool,perfInsights,auditTool,diagnosticsTool,coverageTool,pwDebugCollector,storageArgs,budget}.ts`
  - 策略、审批、执行与脱敏：`src/main/browser/{policy,browserExecuteGate,browserToolRunner,probePage,snapshotWire,actionPreview,actionScope,sessionGate,browserDomTools,pageTools,pageRef,pageRuntime,consoleTool,networkTool,storageTool,dataTools,mockRouteSpec,mockTools,payloadSpill,screenshot,approvalText,toolResult,BrowserService,BuiltinBrowserHost,builtinCdpBridge,browserCdpApp,browserScreencast,actionOverlay,hostTypes}.ts`、`src/main/util/urlRedact.ts`、`src/shared/{sensitiveText,types}.ts`
  - 内置浏览器采集：`src/main/webbrowser/{WebBrowserService,webAgentBridgeHost,webSessionPartition,netCapture,netBuffer,webBrowserTypes}.ts`
  - 跨端审批感知与双语文案：`mobile/src/rpc/protocol.ts`、`src/renderer/src/components/PermissionSheet.tsx`、`src/renderer/src/i18n/domains/panels.ts`
  - 电脑控制兜底：`resources/computer-sidecar/{DesktopSidecar.cs,DesktopSidecar.py}`、`src/main/computer/ComputerService.ts`

---

## 一、browser use DevTools / Playwright 对齐三批次（48 原语）

| 批次 | 新增/增强原语 | 权限分级 | 核心能力 |
|---|---|---|---|
| **Batch 1：样式 · 仿真 · 截图 · 输入与 frame 穿透** | `get_css_styles` | `read` | 经 CDP `DOM.pushNodesByBackendIdsToFrontend` / `CSS.getMatchedStylesForNode` / `getComputedStyleForNode` 输出规则匹配链、`@media`/`@layer`/`@container`/`@supports`/`@scope`、`[overloaded]`/`[invalid]`/`[disabled]` 状态、继承链、伪元素与 keyframes（分页 `pageSize` 1–500，默认 150） |
| | `emulate` | `write` | 支持 `colorScheme`/`forcedColors`/`prefersContrast`/`prefersReducedMotion`、网络节流预设（`No emulation` / `Offline` / `Slow 3G` / `Fast 3G` / `Slow 4G` / `Fast 4G`）、CPU 降速、地理定位、`userAgent`、`extraHttpHeaders`、`viewport`（含后台 builtin 0×0 页保护）、`hasTouch`、`isLandscape` |
| | `take_screenshot` 增强 | `read` | 扩展支持 `png`/`jpeg`/`webp`、`fullPage`、`clip{x,y,width,height,scale}`、`uid` 元素裁剪、`captureBeyondViewport`、`fromSurface`、`filePath` 安全落盘，以及结构化错误分类（`ScreenshotErrorCode` 含 `NO_SURFACE` / `ZERO_VIEWPORT` / `CAPTURE_TIMEOUT` / `CAPTURE_EMPTY` / `INVALID_CLIP` / `SCREENSHOT_TOO_LARGE` / `SCREENSHOT_FAILED`） |
| | `drag` / `handle_dialog` / `upload_file` / `evaluate_script` / 导航增强 | `write`/`navigate` | `frameTools.ts` 支持 Playwright 风格 `>>`/`>>>` iframe 穿透与多帧兜底（单帧保留快速路径）；`drag` 支持 `from_uid`/`from_selector` → `to_uid`/`to_selector` 或坐标（含 `shot`/`css` 空间换算）；`handle_dialog` 支持保留模态弹窗并按需 `accept(promptText)` / `dismiss`；`evaluate_script` 支持 `args:[{uid}]` DOM 句柄绑定（用完 `finally` `Runtime.releaseObject`）；`navigate_page`/`reload` 支持 `ignoreCache`/`initScript` 与内联 `dialogAction` |
| **Batch 2：多存储 · Playwright 调试对齐 · 网络时序与流控** | `get_storage` 扩展 | `inspect` | `storageType` 从 `local` 扩展为 `local` / `session` / `cookies` / `indexeddb`，支持 `prefix` 前缀匹配与 `dbName`/`storeName` 显式作用域；值读取恒需逐次审批且 `values=true` 必须指定 `keys` 或 `prefix`；内置 `MAX_IDB_DBS=20`、`MAX_IDB_ENTRIES=200`、`STORAGE_VALUE_MAX_CHARS=8192` 与 CDP 远端对象释放清理 |
| | `PwDebugCollector` 对齐 | `read`/`inspect` | `pwDebugCollector.ts` 为受管/日常/CDP 应用模式补齐 `console`（300 条）/ `consoleErrorEntries`（100 条）/ `network`（1000 条）/ `netErrorEntries`（100 条）/ WS 帧滑窗 / `NetworkRequestTiming` 耗时拆解与 `Response.body()` 惰性按需取体，与 builtin `WebBrowserService` 共享 `dataTools.ts` / `payloadSpill.ts` 脱敏过滤管线 |
| | 内置网络时序与 WS/SSE 预算 | `inspect` | `netCapture.ts` 记录 DNS/TCP/TLS/TTFB/Download 耗时，WS/SSE 维护单流预算与累计帧数 `wsCapturedFrameCount`；流预算淘汰时标记 `body-dropped` 并保持 `wsTruncated` 与计数不回退；支持条目淘汰墓碑提示 |
| **Batch 3：录像 · 性能追踪 · 审计 · 进阶诊断 · 覆盖率** | `screencast_start` / `screencast_stop` | `write` | 复用 `BrowserScreencast`（独立于手机端观测流的 `ref.recording`，上限 600 帧 / 64MiB），导出 `html`（离线自包含交互回放器）、`mjpeg`、`frames` 目录（`manifest.json` + 帧图），`mp4`/`webm` 优先探测系统 `ffmpeg` 编码，未安装自动降级 `.html` 并标注 `fallbackReason` |
| | `performance_start_trace` / `stop_trace` / `analyze_insight` | `write` / `read` | 经 CDP `Tracing` 与页面内 `VITALS_INIT_SCRIPT` 采集 Core Web Vitals（TTFB / FCP / LCP / CLS / INP / TBT）、长任务、Layout Shift、主线程耗时拆解、`perfInsights`（LCP 阶段拆解 / 关键依赖链 / 渲染阻塞资源），支持原始 trace JSON 可控落盘与分段 Insight 查询 |
| | `audit_page` | `read` | 按 `accessibility` / `contrast`（真实 RGBA 前背景合成比对 WCAG 4.5:1 / 3:1）/ `best-practices` / `seo` / `performance` 五维打分（0–100）并按 `maxNodes`（1–20）返回可执行违规样本 |
| | `get_issues` / `memory_snapshot` + SourceMap v3 | `read` / `inspect` | `get_issues` 收集 CDP `Audits` 域 Cookie/MixedContent/CORS/CSP/Deprecation 问题并脱敏 URL；`memory_snapshot` 支持 `metrics` / `gc` / `sampling` / `heap`（导出 `.heapsnapshot`，恒需逐次审批，流写盘上限 512MiB）；零依赖 Base64-VLQ `SourceMap` v3 解析供 `get_console`/`get_console_errors` 按 `resolveSourceMaps` 还原混淆栈帧 |
| | `code_coverage` | `inspect` | 支持 `snapshot` / `start` / `stop`，采集 JS（V8 `Profiler`）与 CSS 规则字节级覆盖率；边界扫描合并嵌套/重叠区间不重计，`reload=true` 加锁执行并按未用字节降序输出 |

---

## 二、P0–P2 可靠性与多会话隔离增强

1. **零视口可观测降级（`wait_for` P1-3）**：builtin 后台标签页在面板收起时可能处于 `0×0` 视口；`waitForSelectorInFrames` 在选择器等待前先探测/触发 `applyBuiltinBackgroundViewport`，若 `innerWidth === 0` 则返回结构化 `zero-viewport` 降级错误与明确指引（先调 `set_viewport`/`show_page` 或传 `state: 'attached'`），避免无声超时。
2. **选择器坐标锚定（`click_at` P1-4）**：支持传入 `selector` 及 `offsetX`/`offsetY`，通过 `resolveSelectorPointInFrames` 跨 iframe 坐标映射计算顶层视口点后点击/双击（`dblClick`）。
3. **脚本导航销毁上下文辨识（`evaluate_script` P2-9）**：`evaluate_script` 执行页面跳转脚本引发 `Execution context was destroyed` / `Cannot find context with specified id` 时，结合 `scope.outcome.navigated` 与 `page.url()` 变化辨别：真导航触发返回结构化导航结果（`{ navigated: true, url, title }`），真关页/崩溃返回错误，非导航异常原样抛出。
4. **错误查询与网络过滤增强（P1-5 / P2-6）**：`get_console_errors` 与 `get_network_errors` 支持 `since`（epoch ms）、`clear`、以及网络专属 `urlPattern`/`methodExclude`；`get_network` 条数上限对齐缓冲容量（最高 1000），支持 `resourceTypes`/`method`/`urlPattern`/`since`。
5. **隔离浏览器上下文（`new_page({ isolatedContext })`）**：`isolatedContext: true`（匿名一次性上下文）或非空字符串（同会话共享命名隔离上下文）在 Playwright 宿主创建独立 `BrowserContext`、在 builtin 宿主分配临时 `ephemeralPartition`（标签全部关闭即清理分区数据），避免串用登录态。
6. **`mock_route` 作用域与命中等待**：新增 `scope`（`'session'` / `'page'`，关页自动失效）、`waitForHit` / `timeoutMs`，返回含 `ruleId` / `hitCount` / `matched` / `timedOut` / `cancelledReason` 的结构化 JSON；`clear_mocks`/`set_mock_enabled` 同步唤醒在途命中等待。
7. **常量下沉消环（`budget.ts`）**：将 `BUDGET` 从 `policy.ts` 抽至零依赖叶子 `budget.ts`，避免工具模块反向值导入 `policy.ts` 触发循环依赖（`check-deps` 零环）。

---

## 三、对抗审核安全性与生命周期加固（Track A & B）

1. **inspect/read 跨源 TOCTOU 防护（`snapshotWire.ts` / `probePage.ts` / `browserExecuteGate.ts` / `consoleTool.ts` / `networkTool.ts` / `coverageTool.ts`）**：
   - `probeInspectContext` 在审批前只读捕获目标页、规范化 `origin`（`originKeyOfUrl`）及 `builtinTargetId`；审批后入锁复核页面未关闭、绑定页未切换、`origin` 未漂移、`devtoolsWhitelist` 未撤销，否则以 `approvalPageChangedText` 拒执行。
   - `consoleTool`（含 `resolveConsoleSourceMaps` 前后）、`networkTool`（快照后与取正文后 `clear` 前）及 `coverageTool` 在每个异步边界均过 `inspectOriginChanged`（由 `safePageUrl` 兼容极简页替身），任一时刻页面切源或快照源失配立即 fail-closed 拒出数据、且不误清缓冲。
   - `get_network` 在按站点记忆或 `devtoolsWhitelist` 放行时自动附加 `networkOriginFilter`，过滤缓冲中的跨域响应正文。
2. **统一文件落盘沙箱（`admitSavePath`）**：`browserExecuteGate.ts` 通过 `SAVE_PATH_TOOLS` 集合统一拦截 `take_screenshot`、`screencast_start`、`screencast_stop`、`performance_stop_trace`、`memory_snapshot` 的 `filePath`，在入审批/执行前校验证实根目录（工作区 / 下载 / 会话 `browser-payloads`）、拒绝符号链接与目录混淆（`frames` 模式严格 `requireDirectory`）并叠加 `fsGuard` 规则。
3. **数据出口与 URL 脱敏补强（`sensitiveText.ts` / `urlRedact.ts` / `policy.ts`）**：
   - `maskSensitiveInlineText` 新增规则 **④b**，对上游截断导致缺少右引号的尾部 JSON/键值串（`"token":"sk-…`）同样按 `maskValue` 打码。
   - `redactStructuredPostData` 修复截断 JSON 误落入 `new URLSearchParams()` 被百分号编码（`%7B%22token…`）从而绕过行内脱敏正则的纯 bug（以 `{`/`[` 开头、不含 `=` 或键含 JSON 标点直接交 `maskSensitiveInlineText`），并将 `pwDebugCollector` / `netBuffer` / `webSessionPartition` 对齐「先全量脱敏后裁尾」顺序（已登记 [BP-BROWSER-006](../../bug-patterns/index.md)）。
   - `urlRedact.ts` 的 `stripUrlSensitive` / `redactUrlForTool` 剥除 ASCII 控制字符、`javascript:`/`vbscript:` 返回 `<redacted-script-url>`、`data:`/`blob:`/`about:` 保留非敏感载体、解析失败分支统一兜底走 `maskSensitiveInlineText`。
4. **跨域风险审批可见性（`actionPreview.ts` / `PermissionSheet.tsx` / `panels.ts` / `types.ts` / `protocol.ts`）**：`dataAccess` 扩展 `category` 覆盖 `localStorage` / `sessionStorage` / `cookies` / `indexeddb`，网络工具探测缓冲内的第三方主机并上送 `crossOriginHosts` 在桌面审批卡红黄警示栏明示；存储警告文案泛化为「浏览器存储或 Cookie」。
5. **生命周期、CDP 分离与远端对象回收**：
   - `BrowserService.dropPageCdp` / `pageRuntime.ts` 仅当 `ref.recording`/`ref.perfTrace`/`ref.coverage` 存在在途句柄时才走有界异步销毁，空闲页保持同步 `oldCdp.detach()`，消除 CDP 连接切换瞬间旧会话未及时分离竞态。
   - `storageTool.ts` 移除 `remoteObjToIdbKey` / `remoteObjToText` 的静默 swallow `catch`，使 CDP `Runtime.callFunctionOn` 异常真实中断并经 `releaseBatchTail` 释放后续批次全部 `objectId`。
   - `SessionGate` 在 `dialogOpen` 阻塞模态框期间配合 `awaitSessionSettled` 短等底层动作收口，并在 `handle_dialog` 安全工具白名单外阻断后续普通交互防挂死。

---

## 四、computer use 主屏截图侧车兜底（Windows GDI / Linux X11）

- **问题**：Electron `desktopCapturer.getSources` 在部分显卡驱动、远程桌面或会话切换瞬态下即使重试一次仍可能返回空列表、空缩略图或抛错，直接阻断截图工具与写动作前审批回放图。
- **实现（沿用契约 411 同协议设计）**：
  - **Windows 侧车（`DesktopSidecar.cs`）**：新增 `capture_screen`，抽出共享 `EncodeScaledJpeg`，经 GDI `Graphics.CopyFromScreen` 对 `Screen.PrimaryScreen.Bounds`（兜底 `GetSystemMetrics`）抓取主屏并等比缩放到 `maxDim`（默认 1568px），沿用 `IsNearlySolid` 16×16 网格采样标记 `blank`。
  - **Linux 侧车（`DesktopSidecar.py`）**：新增 `capture_screen`，经 `_primary_screen_geometry`（`xrandr` 主屏偏移/尺寸或 `xdotool getdisplaygeometry`）+ ImageMagick `import -window root -crop ... -resize ... jpeg:-` 抓取主屏并经 `identify` 标准差检测 `blank`。
  - **主进程兜底链（`ComputerService.ts` `capturePrimaryThumbnail`）**：优先 `desktopCapturer`（含 `EMPTY_FRAME_RETRY_DELAY_MS` 一次重试）；两次仍无有效非空源或抛错时记 `warn` 日志并经运行中的 `this.host.call('capture_screen', …)` 兜底；若侧车回传 `blank: true` 记 `warn` 并拒绝当作有效画面返回，有效非空图记录 `info` 并返回 `NativeImage`。

---

## 五、验证结果与待用户实测

1. **定向 Vitest 回归**（终态代码改完后执行）：
   `npx vitest run src/main/browser/ src/main/webbrowser/ src/main/computer/ src/shared/sensitiveText.test.ts src/main/util/urlRedact.test.ts test/i18nParity.test.ts src/renderer/src/components/PermissionSheet.layout.test.tsx src/renderer/src/components/PermissionSheet.askFreeText.test.tsx src/renderer/src/components/PermissionSheet.planAnnotate.test.tsx` → **89 文件 / 1500 用例全部通过（exit 0）**。
2. **类型检查与门禁**（终态代码改完后执行）：
   - `npm run typecheck:node`、`npm run typecheck:web`（含 `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `agents-md check` / `notes-guard` / `check-deps` / `check-engine-literals` / `contract-verify` / `test-policy-guard` / `xagent-boundary-guard` / `rpc-wire-parity-guard` / `ipc-surface-parity-guard` / `pricing-check`）、`npm run typecheck:mobile` **全部 exit 0**。
   - `npx tsc --noEmit -p test/tsconfig.json --composite false`：涉改测试文件 **0 错误**（仅并行会话 `test/snapshot/kimi.replay.test.ts:703` 有 1 处 `clientHelloCount` 报错）。
   - `./node_modules/.bin/oxlint --type-aware` 扫涉改目录 195 文件：**0 error**，仅 2 条既有基线 warning（`PermissionSheet.tsx`、`ComputerService.ts`，已登记 `oxlint-baseline.json`），0 新增。
   - `npm run verify:artifacts`：通过（0 基线外新增散落物）。
3. **未跑全量声明（契约 417）**：按规范仅执行上述定向回归与全量类型检查，**未运行 `npm run test:full`**。
4. **待用户实测**：本环境无真实 Electron 显示屏 / Windows GDI /受管 Chrome 窗口，以下项需真机点检：
   - **DevTools 能力**：受管页及内置浏览器后台页分别实测 `get_css_styles(uid)`、`emulate({ colorScheme: 'dark', networkConditions: 'Fast 3G' })`、`take_screenshot({ format: 'png', fullPage: true })`、`drag` + `handle_dialog`、`screencast_start`→操作→`screencast_stop` 回放 HTML/MP4、`performance_start_trace(reload=true, autoStop=true)` CWV 报告、`audit_page`、`get_issues`、`memory_snapshot`、`code_coverage`。
   - **P0–P2 & 安全性**：builtin 面板折叠时对未展开页调用 `wait_for({ selector })` 应见 `zero-viewport` 结构化指引；`new_page({ isolatedContext: 'test' })` 应隔离 Cookie；`get_network` 含第三方请求时审批卡应提示 `browserDataAccessCrossOrigin`；审批后切页重放 `get_console`/`get_storage` 应被 `approvalPageChangedText` 拦截；超 `uploadRoots`/`payloadDir` 或 symlink `filePath` 应被拒绝。
   - **computer use 兜底**：在 `desktopCapturer` 失效/空源环境下开启侧车调 `screenshot`，日志应见 `screen capture recovered via sidecar capture_screen fallback` 并返回清晰主屏图像（黑屏则仅告警不伪成功）。
