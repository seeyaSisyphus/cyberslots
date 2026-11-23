# 4.356 browser use DevTools / Playwright 对齐、长链路可视化证据加固及 computer use 主屏侧车兜底

> 2026-11-18 续（§七）：按外部真实 SPA 项目的 15 项可视化测试问题单收口后台截图与可见性语义、导航 `waitUntil` 粒度、静态 HTML harness、Mock 大响应与作用域提示、内层滚动自探测与脚本/录像取证。
>
> 2026-11-17 落地：面向内置浏览器与受管/日常浏览器（browser use）补齐 Chrome DevTools MCP / Playwright 常用诊断与操控原语（工具全集扩展至 **49 个原语**，按 `read` / `navigate` / `inspect` / `write` 严格分级）、修复多会话与零视口可靠性问题、完成对抗审核 Track A/B 安全与生命周期加固；续修长链路可视化测试的截图 provenance、文档代次、视觉基线、DOM 探针、挂起 Mock 与录像样本；同时为电脑控制（computer use）补齐 Windows GDI / Linux X11 主屏截图侧车兜底。判据：能力对齐属**新功能建设**，inspect 跨源 TOCTOU / 导出路径沙箱 / 截图 provenance / 后台视口前置 / 本地基线审批属**功能设计遗漏补齐**，`URLSearchParams` 破坏截断 JSON 脱敏、文档代次误判、`clip` 被宿主忽略、`hold+times` 回退真网等属**纯代码 bug**（已登记 [BP-BROWSER-006 / BP-BROWSER-007](../../bug-patterns/index.md)）。

- **关联文档**：[04-330-browser-control-reliability-refactor.md](04-330-browser-control-reliability-refactor.md)（可靠性与生命周期底座）、[04-32-computer-use.md](04-32-computer-use.md)（电脑控制与契约 411 侧车）、[04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md)（内置浏览器面板）、[04-260-builtin-browser-network-capture-parity.md](04-260-builtin-browser-network-capture-parity.md)（网络采集对齐）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **核心文件**：
  - Batch 1–3 新增原语与辅助：`src/main/browser/{cssStylesTool,emulateTool,screenshotTool,inputTools,frameTools,screencastTool,performanceTool,perfInsights,auditTool,diagnosticsTool,coverageTool,pwDebugCollector,storageArgs,budget}.ts`
  - 策略、审批、执行与脱敏：`src/main/browser/{policy,browserExecuteGate,browserToolRunner,probePage,snapshotWire,actionPreview,actionScope,sessionGate,browserDomTools,pageTools,pageRef,pageRuntime,consoleTool,networkTool,storageTool,dataTools,mockRouteSpec,mockTools,payloadSpill,screenshot,approvalText,toolResult,BrowserService,BuiltinBrowserHost,builtinCdpBridge,browserCdpApp,browserScreencast,actionOverlay,hostTypes}.ts`、`src/main/util/urlRedact.ts`、`src/shared/{sensitiveText,types}.ts`
  - 内置浏览器采集：`src/main/webbrowser/{WebBrowserService,webAgentBridgeHost,webSessionPartition,netCapture,netBuffer,webBrowserTypes}.ts`
  - 跨端审批感知与双语文案：`mobile/src/rpc/protocol.ts`、`src/renderer/src/components/PermissionSheet.tsx`、`src/renderer/src/i18n/domains/panels.ts`
  - 电脑控制兜底：`resources/computer-sidecar/{DesktopSidecar.cs,DesktopSidecar.py}`、`src/main/computer/ComputerService.ts`

---

## 一、browser use DevTools / Playwright 对齐三批次（49 原语）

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

---

## 六、长链路可视化测试证据加固与视觉比较（2026-11-17 续）

> 背景：用户用外部 Vue3 + Element Plus 项目完成 12 个页面、30+ 场景的可视化走查后反馈：截图可能静默返回宿主桌面/其他窗口，后台 tab 的 `0×0` 视口把点击、可见性、布局问题拆成多种假象，console/network 跨文档污染或丢失跳转前证据；同时缺少像素基线、内层容器滚动、可挂起 Mock 与录像单帧取证。判据：截图 provenance、后台视口前置、DOM 探针预算与本地基线审批属**功能设计遗漏补齐**；文档代次误判、迟到错误归属、`clip` 被宿主忽略、`hold+times` 回退真实网络、样本帧路径剥扩展名属**纯实现缺陷**（登记 `BP-BROWSER-007`）；`visual_compare`、DOM 探针、挂起/批量 Mock 属**新功能建设**。

### 6.1 页面证据与文档代次

- **双阶段文档代次（`src/main/webbrowser/webSessionPartition.ts`、`netCapture.ts`、`src/main/browser/pwDebugCollector.ts`）**：主帧导航开始时只登记“待提交代次”，仅在 `did-navigate` / 跨文档提交时切换当前文档；same-document（`pushState` / `replaceState` / hash / 同页 history）与失败、取消、被后续导航替换的尝试不推进当前文档，也不清空旧证据。
- **请求时归属**：builtin 的 `netRequestDocuments` 与 Playwright 的主文档请求记录请求发起时的代次；迟到的 4xx/失败不得改挂到完成时的当前文档，无法证明归属时记 `0`（未知）而不是冒充当前文档。
- **统一当前文档投影（新增 `src/main/util/documentEvidence.ts`）**：`get_console*` / `get_network*` / `audit_page` / `errorReport` / 错误角标 / 批注证据共用 `currentDocumentErrorTexts` 与 `isPreviousDocument`；网络历史按代次保留，`includePreviousDocument=false` 只过滤展示，不物理删除。
- **过滤告警**：上一文档隐藏数与跨源过滤主机在结果首部 `evidenceWarnings` 中给出；`get_console_errors` / `get_network_errors` 的 `includePreviousDocument` 补齐布尔校验。

### 6.2 截图 provenance 与视口诊断

- **目标页截图（`src/main/browser/screenshot.ts`、`src/main/webbrowser/webAgentBridgeHost.ts`、`builtinCdpBridge.ts`）**：静态截图与录制裁图不再回退 `webContents.capturePage`，统一走目标页 CDP；显式 `fromSurface` 在可见页原样透传，回执标明实际 `page` / `offscreen`，默认 `page.screenshot` 无法确认来源时标 `unknown`。**（2026-11-23 纠偏）** 本节原文「builtin 隐藏/`0×0` 页只允许 `false`、显式 `true` 直接 `NO_SURFACE`」是**反向假设**：真机像素探针证明 Windows 上文 Electron 里 `fromSurface:false` 才是回读宿主窗口、`true` 才是目标页合成面（Linux/静止页 `true` 需配一次 `webContents.invalidate()`），现行为见 §7.1 与契约 605。
- **文档一致性**：截图开始/结束 URL 变化立即抛 `SCREENSHOT_DOCUMENT_CHANGED`，不落盘、不写截图缓存；回执带脱敏 URL、`capturedAt`、`envProbeTiming=after` 与有界 `env`。
- **`clip` 兜底**：真实 Electron 实测 offscreen CDP 会忽略 `clip` 返回整帧；宿主按请求 `clip × scale` 计算期望尺寸，PNG/JPEG 尺寸不符时用 `nativeImage.crop` 本地裁剪，越界或 WebP 无法回退时明确报 `INVALID_CLIP`，绝不把整帧冒充裁剪证据。
- **虚拟视口（`pageEnvironment.ts` / `browserToolRunner.ts` / `webAgentBridgeHost.ts`）**：agent tab 在首个交互与截图前补 1280×800 虚拟视口；普通用户 tab 不被静默仿真；可见 agent tab 不再被每次工具分发的默认视口重置 `set_viewport` preset。工具失败统一附 `pageVisible / innerWidth / innerHeight / zeroViewport / readyState`；`wait_for(visible)` 在 0×0 下返回 `ok:false + degraded:zero-viewport`，不再伪报成功。

### 6.3 视觉基线、DOM 探针与内层滚动

- **第 49 个原语 `visual_compare`（`src/main/browser/visualCompareTool.ts`）**：读取授权基线并截图当前目标页，输出 `match` / `different` / `dimension-mismatch`、`diffPixels` / `diffRatio` 与红色 diff 图；尺寸不同不拉伸。默认/计划模式读取本地基线需审批，auto/yolo 按权限档直通；解码前检查 4,194,304 像素上限，拒绝 `filePath === baselinePath`，容差内 match 不生成 diff，`uid` 等不适用参数直接拒绝。
- **DOM 探针（`src/main/browser/domProbe.ts`）**：`evaluate_script({ mode:"dom-probe" })` 在页面侧按 3000 字符总预算收缩，始终返回合法 JSON；输出 `visibleErrors`、视口、唯一选择器、元素 rect/client/scroll/overflow 矩阵与关键计算样式；`truncated` / `omittedElements` / `omittedErrors` / `outputChars` 如实标记。URL、标题、错误与元素文本统一经 `redactUrlForTool` + 行内敏感掩码；主帧口径、`script`/`args` 与 mode 互斥由 schema 校验。
- **内层滚动（`browserToolRunner.ts`）**：`scroll_page({ selector })` 使用 `behavior:"instant"` 并等待下一帧读回位置，返回 `before/after/moved/atEdge` 与实际容器尺寸（无 `selector` 时自动探测内层容器见 §7.4）；非法 direction/amount 在参数层拒绝。

### 6.4 挂起 Mock、批量规则与录像样本

- **挂起语义（`src/main/browser/mockTools.ts`、`mockRouteSpec.ts`）**：`hold:true` 不再因 `times` 预算耗尽自动禁用而回退真实网络；只有显式禁用、清理、页面关闭或 30 秒超时才取消。正常命中不释放其他 hold；每规则 pending 上限 32，超出以 `failed` 中止而非无界堆积。
- **正文预算与 batch**：`body` 按 UTF-8 字节限 1MiB，二进制同口径；会话级正文总量 8MiB。`batch` 拒绝与顶层规则字段混用，回执给出 `failedIndex` / `registeredRuleIds` / `unattempted`；审批摘要逐条列出 method、pattern、`fetchReal`、Set-Cookie 与 hold。
- **录像样本（`src/main/browser/screencastTool.ts`）**：首末帧路径用 `dirname + basename` 计算，带点父目录不再越目录；已存在样本使用唯一后缀，不静默覆盖；主产物已写成功后的样本帧失败返回 `partialSuccess` 与主文件路径。审批摘要提示 `+首末帧` 伴随产物。

### 6.5 验证与待实测

- **定向回归**：`npx vitest run src/main/browser src/main/webbrowser` → **83 文件 / 1385 例全部通过**；`npm run typecheck`（node/web/mobile/tests + 全链门禁）、`oxlint --type-aware`（187 文件 0 error）、`check-deps` / `arch-budget` / `hooks-guard` / `check-reuse` / `verify:artifacts` 全部通过。按契约 417 **未跑全量**。
- **变异自检**：临时恢复 `hold+times` 回退真网、same-document 推进代次、允许基线覆盖三处旧行为，对应用例均先变红；恢复实现后转绿。
- **真实 Chrome**：DOM 探针输出 2728 字符合法 JSON、省略 27 个元素并保留 5 条可见错误；smooth scroll 实际到 `top=600`；`hold+times=1` 返回 Mock；sequence 第二请求不提前释放 loading；真实 PNG 检出 949 个差异像素；3000×3000 图在分配位图前被拒绝。
- **真实 Electron 内置后台页（2026-11-23 纠偏）**：完整经过 `BuiltinCdpBridge → Playwright → BrowserScreenshot(clip)`；现行口径为 `fromSurface:true`（配 20ms `invalidate`）取目标页、显式 `false` fail-closed，最终 200×150 图像中心 BGRA 为目标页纯色、虚拟视口 1280×800。原文「`fromSurface:true` 明确 `NO_SURFACE`、默认回退 `offscreen`」是反向假设，仅作历史记录保留。
- **待用户实测**：公司 Vue3 + Element Plus 项目 12 页、30+ 场景需重新走查，重点覆盖原始错误截图、SPA 路由切换、跨导航旧报错、视觉基线、挂起 loading 与内层滚动。

---

## 七、外部可视化测试问题单（15 项）收口（2026-11-18 续）

> 背景：外部真实项目（Vue 3 SPA，vue-router + `micro-app`，vite dev server，内置浏览器 builtin 模式）按可视化走查流程产出 15 项问题单（P0 5 / P1 6 / P2 4）。判据：截图 provenance 与可见性语义、导航粒度、静态 harness、内层滚动、Mock 作用域提示、脚本落盘属**功能设计遗漏补齐**（原设计只按「可见前台页 + 等网络静默」规划）；隐藏页回读宿主根合成面、裁剪截图后丢失坐标映射属**纯实现缺陷**（并入 [BP-BROWSER-007](../../bug-patterns/index.md)）；`screencast` png/frames 直出属**取证效率优化**。

### 7.1 截图只认目标页 + 可见性语义

- **`isTabVisible` 单一判据（`src/main/webbrowser/webAgentBridgeHost.ts`）**：只有「活动 tab + 宿主窗未销毁/未最小化/未隐藏 + 无弹窗遮罩 + 物理 bounds 非零」才算可见；`agentListTargets` / `agentListTabs` 直接投影该值，`list_pages` 的 `visible` / `evidenceScope` 与 `show_page` 的 `visible` 同源，不再用 `activeTabId` 冒充可见。
- **zero-mount 保活（`src/main/webbrowser/WebBrowserService.ts`）**：切页时 `owner === 'agent'` 的视图不再 `removeChildView`，而是移到 `OFF` 矩形保持挂载并关闭后台节流；彻底摘除视图会让离屏 CDP 也失去渲染表面（实测 `NO_SURFACE`）。
- **隐藏页只许目标页合成面（`webAgentBridgeHost.ts`，2026-11-23 纠偏）**：`agentCaptureJpeg` 对不可见/`0×0` 页只尝试 `fromSurface:true`（截图发出后 20ms 补一次 `webContents.invalidate()` 触发合成器提交），显式 `fromSurface:false` 直接 fail-closed 报 `NO_SURFACE`；缺失挂载时自动补 zero-mount（含「活动 tab 视图已丢失」）。原文「隐藏页只尝试 `fromSurface:false`、显式 `true` 报 `NO_SURFACE`」已被真机像素探针推翻（Windows 下 `false` 回读的正是宿主聊天窗口），详见 [04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md) 的 2026-11-23 小节。
- **builtin 截图统一 CDP（`src/main/browser/screenshot.ts`）**：`ref.origin === "builtin"` 强制走目标页 CDP 且不回退 `fromSurface:false`，回执 `surface=page|offscreen` 与 `provenance=cdp-surface|cdp-offscreen|playwright-page`（后者与 `requestedFromSurface` 配套，2026-11-23 新增）；`page.screenshot` 退路只保留在非 builtin 且来源不可确认（`unknown`）。`take_screenshot` 回执新增 `targetId=<id>` 供核对归属。
- **元素裁剪鲁棒（`src/main/browser/screenshotTool.ts`）**：`resolveUidElementClip` 支持 `Text` 节点（`Range` 测量）、同源 `iframe` 偏移累加、`display:contents` 与 open `shadowRoot` 子树联合外接矩形；`0×0` 时返回标签名、`display` 与视口尺寸；仍未命中则报 `INVALID_CLIP` 带节点与视口原因，不再只给「无法读取元素矩形」。
- **裁剪图坐标映射（`pageRef.ts` / `screenshot.ts` / `browserDomTools.ts`）**：新增独立 `shotClipMap`（`originX/originY/shotW/shotH/cssW/cssH`，整页时附 `beyondViewport`/`scrollX`/`scrollY`）。整页 `shotScale` 仍按原不变量清空，但裁剪/元素/整页截图后默认 `space:"shot"` 的 `click_at`/`hover` 自动按裁剪原点反算；`take_screenshot` 提示文案随 `shotClipMap` 有无切换。

### 7.2 导航粒度与静态 harness

- **`waitUntil` 四档（新增 `src/main/browser/navArgs.ts`、`navProbe.ts`）**：`navigate_page` / `reload` / `new_page` 接受 `commit` / `domcontentloaded` / `load` / `networkidle`；显式 `commit`/`domcontentloaded` 跳过 `settleDomQuiet`，慢请求在途时即可采样 loading/骨架态（默认仍是 `domcontentloaded` + settle）。
- **静态 harness（`navProbe.ts`）**：`html` 走「先 `about:blank` 再 CDP `Page.setDocumentContent`」，不经过被测应用 history fallback；`navigate_page` / `new_page` 同时放行 `about:blank` 与 `data:text/html`（长度上限），`url` 与 `html` 互斥。
- **审计脱敏（`navArgs.ts`）**：摘要只写「静态 HTML（N 字符）」或 `data:text/html（N 字符）`，正文绝不进审批面/日志。
- **导航期脚本收口（`browserToolRunner.ts`）**：`evaluate_script` 检测到上下文销毁时先确认是否真的发生导航（含迟到导航 200ms 窗口），确认后返回 `{navigated:true,url,title,message}`；`allowNavigation:true` 可显式声明；未导航仍抛原错误。

### 7.3 Mock 与网络证据

- **大响应（`mockRouteSpec.ts` / `mockTools.ts` / `BrowserService.ts`）**：`delayMs` 上限从 5s 提到 `30000`；新增 `bodyPath`，经 `admitPath` 准入（工作区/下载/载荷目录）后读取，拒绝 symlink、非普通文件与超 1MiB；`McpLoopback` 的 `/call` 请求体上限按域放宽到 `4MiB`（兑现单步 `1MiB` + base64/batch 封装）。
- **作用域可见性（`mockTools.ts` / `pageTools.ts` / `networkTool.ts` / `dataTools.ts`）**：`scope:'page'` 注册回执附 `scopeNote`；切页/换页丢弃时记 `droppedPageMockCount`，`new_page`/`select_page` 回执与 `get_network` 的 `evidenceWarnings.inactivePageMockCount` 明确提示「当前页无生效 Mock，跨页请用 `scope:"session"`」。
- **`waitForHit` 语义（`mockTools.ts`）**：只有显式 `waitForHit:true` 才输出 `matched` / `timedOut`，未开启时不再出现自相矛盾的 `matched:false`。
- **单文档默认（`networkTool.ts`）**：`get_network` 默认 `includePreviousDocument:false`（只当前主帧文档，与 `get_console` 对齐），跨导航历史需显式 `true`；隐藏数与跨源过滤仍在 `evidenceWarnings` 说明。

### 7.4 内层滚动、脚本落盘与录像直读

- **内层滚动自探测（新增 `src/main/browser/scrollPageTool.ts`）**：无 `selector` 时先在视口中心派发滚轮；`document` 未位移则用 `elementFromPoint` + 祖先链（穿透 open `shadowRoot`）挑最近可滚动容器再滚；等一帧后读回位置，`0×0` 隐藏页用 34ms 兜底（无 rAF），统一返回 `target: document|inner-container`、`selector`、`before/after`、`moved`、`atEdge`。`selector` 模式同走该模块。
- **超长返回值落盘（`scrollPageTool.ts` 的 `formatEvalResultText`）**：超过 `BUDGET.evalResultMaxChars`（4000）时把完整文本写入载荷目录，返回合法 JSON `{truncated,totalChars,previewChars,filePath,artifactId,preview,outcomeNote?,hint}`；动作附注内嵌 `outcomeNote`，不再让后缀破坏 `JSON.parse`。
- **录像直出（`screencastTool.ts`）**：`RecordingFormat` 新增 `png`（单帧无损）；`frames` 停止时直接返回 `framePaths[]`（超出上限标 `framePathsTruncated`）与 `manifestPath`；静止页 0 帧兜底优先 `host.captureImage`（builtin 下仍走离屏 CDP），不回退 `page.screenshot`。

### 7.5 幂等与验证

- **跨回合 `close_page`（`pageTools.ts`）**：本会话因「回合结束，agent 标签页已回收」失效的 `pageId` 返回 `{closed:true,alreadyClosed:true,reason,message}`；组重建/跨代陈旧 id 仍报 `已失效`。
- **回归锚点**：新增 `src/main/browser/bvtFeedbackRegressions.test.ts` 4 例（#3/#4/#5/#6/#7/#9/#10/#11/#14/#15）；`screenshot.test.ts`（surface/`shotClipMap`）、`screenshotTool.test.ts`（`targetId`/元素诊断）、`screencastTool.test.ts`（frames/png）、`mockTools.test.ts`（`bodyPath`/`scopeNote`/`waitForHit`）、`networkTool.test.ts`（单文档默认 + 失效 Mock 告警）、`webAgentBridgeHost.test.ts`（隐藏页 `fromSurface:true`、显式 `false` 报 `NO_SURFACE`、zero-mount、真实 `visible`）同步扩充。
- **结果**：定向 `npx vitest run src/main/browser src/main/webbrowser` → **84 文件 / 1395 例全绿**（终态复跑 11 文件 / 325 例）；`npm run typecheck`（node/web/mobile/tests + 全链静态门禁）、`oxlint` 定向 0 error、`verify:artifacts`、`scope:check` 均通过；按契约 417 **未跑全量**。
- **真实 Electron 探针（2026-11-23 纠偏）**：纯红宿主窗 + 绿色 zero-mount 目标页（`0×0` 与 `x:-10000,y:-10000` 两种挂载）下，`fromSurface:true`（配 20ms `invalidate`）中心像素为纯目标页色且尺寸等于仿真视口，`fromSurface:false` 在 Windows 上文 Electron 返回宿主窗口；`removeChildView` 后两档均失败 → 对应「隐藏页只认目标页合成面 + zero-mount 保活」。探针脚本：`scripts/verify-wcv-capture.mjs`（共 8 组，含移动视口 / 滚动 / 最小化 / screencast / 摘除）。原文「`fromSurface:false` 取目标页、`true` 超时/回读宿主」的当年结论已标为反向，不复用。
- **规范沉淀**：`docs/agents/browser-computer.md` 新增契约 605（隐藏页截图与真实可见性口径），绑定 `webAgentBridgeHost.test.ts` / `bvtFeedbackRegressions.test.ts` / `screenshot.test.ts`；**2026-11-23 按真实语义重写**该契约并绑定新增的 `src/main/util/captureSurfacePolicy.test.ts`（策略单一真源）。
- **待用户实测**：Windows 10 真机收起内置浏览器面板后 `new_page` 再 `take_screenshot`，应为目标页且回执 `surface=page provenance=cdp-surface targetId=…`（显式 `fromSurface:false` 应报 `NO_SURFACE`）；`mock_route({ delayMs: 8000 })` + `reload({ waitUntil:'commit' })` 应立即采到骨架态；`navigate_page({ html })` 应命中静态 harness 而非 SPA 404；`.app-main` 内层滚动应回 `target:"inner-container", moved:true`。

---

## 八、`emulate({ reset })` 与内置 `pinned` 视口清除（2026-11-18 续）

> 背景：`emulate` 只能「设置」或对四个字段显式传 `null`，缺一个可枚举的重置原语；更关键的是内置浏览器里 `set_viewport` / `emulate({ viewport })` 会把 tab 的 `agentViewport.pinned` 钉住，而 `emulate` 的清除回调从未接到宿主（`BrowserService` 是唯一装配点却没传 `clearViewportOverride`），于是 `reset` 只能在单测 mock 里生效。判据：**功能设计遗漏补齐**（重置语义与 builtin 视口覆写清除链路都没规划）+ **纯 bug 修复**（`isLandscape` 状态残留；后台 `0×0` 页在尺寸未知时静默写假状态）。

### 7.1 `reset` 原语

- **Schema（`src/main/browser/emulateTool.ts`）**：新增 `reset: Array<"geolocation" | "userAgent" | "extraHttpHeaders" | "viewport" | "all">`；非空数组、逐项枚举校验，非法项在参数层拒绝；旧 `geolocation:null` / `viewport:null` / `userAgent:null` / `extraHttpHeaders:null` 继续兼容。
- **语义**：`reset` 与显式设置同调时**显式字段优先**（如 `{ reset:["all"], colorScheme:"dark" }` 只留 dark）；`reset:["all"]` 同时清媒体特性（`colorScheme` / `forcedColors` / `prefersContrast` / `prefersReducedMotion`）、网络预设（回 `No emulation`）、CPU 降速（回 1）、触控（回关）与四项可重置字段；`summarizeEmulateArgs` 回执带 `reset=[…]`，不泄露 header 值 / UA 串。
- **`isLandscape` 收口**：`reset:["viewport"]`、`reset:["all"]` 与 `viewport:{...}` 覆盖分支都先 `delete state.isLandscape`，只有 `Emulation.setDeviceMetricsOverride` 真正 ack 后才回写；后台页可取 `BUDGET.viewport` 兜底，前台页取不到尺寸且无其他设置生效时返回明确错误，不再静默落一个假 `isLandscape`。

### 7.2 内置视口覆写清除全链路

- **接线（`hostTypes.ts` → `BuiltinBrowserHost.ts` → `WebBrowserService.ts` → `webAgentBridgeHost.ts` → `BrowserService.ts` / `browserToolRunner.ts`）**：宿主补 `agentClearViewportOverride(sessionId, tabId)`；`BrowserService.clearViewportOverride` 先清本会话截图缓存（`shotScale` / `shotClipMap` / 截图），后台页再走一次 `Emulation.clearDeviceMetricsOverride`，最后交宿主清 tab 覆写。
- **行为**：后台 agent tab 回归 `DEFAULT_AGENT_VIEWPORT`（1280×800）并取消 `pinned`，后续工具调用不会再被拉回旧尺寸；可见前台 agent tab 取消 `deviceEmulation` 后重放组视口预设；用户 tab 清掉 `agentViewport` 并恢复真实尺寸。`browserToolRunner` 的宿主钩子类型放宽为 `void | Promise<void>` 且 `await`，异步清除不会被当成同步完成。
- **后台 `0×0` 保护**：后台页清完手动视口后立即重新套默认虚拟视口，不会退回 `0×0` 假黑屏。

### 7.3 验证与待实测

- 定向：`npx vitest run src/main/browser/emulateTool.test.ts src/main/browser/BrowserServiceBuiltin.test.ts src/main/webbrowser/webAgentBridgeHost.test.ts` 全绿（含 `reset` 校验 / 摘要 / 执行、后台虚拟视口保护、`isLandscape` 清理、`BrowserService.toolRunHost` 接线与前后台 tab 清除分支）；`src/main/engine/builtinMcpBudget.test.ts` 锁住 `emulate` 的 wire 体积与 Schema 兼容。按契约 417 **未跑全量**。
- **待用户实测**：内置浏览器后台 tab 先 `emulate({ viewport:{ width:390, height:844, mobile:true } })` 再 `emulate({ reset:["viewport"] })`，页面应回到 1280×800 且后续 `snapshot` / `click` 不再被拉回窄视口；前台 tab 重置后应恢复面板真实宽度。
