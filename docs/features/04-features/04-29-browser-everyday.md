# 4.29 browser use 日常浏览器模式（复用登录态与现有标签页）

> 2026-08-12 落地：browser use 由「只开受管 Chrome（独立 profile）」扩展出「日常浏览器」宿主：附加正在运行的 Chrome/Edge 或以真实 profile 启动，agent 直接复用用户登录态、扩展与已开标签页——不再重复输入账号密码，用户操作一半的任务可由 agent 接续。

- **设置字段（`settings.browserUseMode`，默认 `managed`）**：`managed` = 受管浏览器（独立 profile 隔离，原行为）；`everyday` = 日常浏览器（复用登录态与标签页）。设置页「工具 → 浏览器 / 桌面控制」子页以「浏览器实例」下拉承载（i18n `browserUseMode*` 键）；选中 everyday 时下方小字提示操作步骤：浏览器已在运行 → 先到 `chrome://inspect/#remote-debugging` 打开「允许远程调试」（Chrome 144+）；或先关闭浏览器，由本程序以日常 profile 启动；停止服务不会关闭你的浏览器；接续现有标签页让 agent 先 `list_pages` 再 `select_page`。旧配置无此字段自动回填 `managed`（settings migrate）。
- **宿主抽象（高内聚低耦合）**：`BrowserHostLike`（`src/main/browser/hostTypes.ts`）是唯一契约——`mode / running / setExitHook / ensure / stop`；`hostFactory.ts` 按设置选宿主；`BrowserService` 只依赖接口，设置切换时 `syncHost()` 停旧宿主、换新实现并清空旧连接会话桶，下次工具调用自动按新模式重启。两种实现：
  - **`BrowserHost`（受管）**：独立 `userData/browser-profile` + 自由调试端口，`stop()` 树杀 Chrome（原行为不变）。
  - **`EverydayBrowserHost`（日常）**：`stop()` 只断开、绝不 kill 用户浏览器（即使浏览器由本类拉起也留给用户继续用）；每次 `ensure()` 先对已记录端口探活，用户手关 Chrome 后自动清态重连/重启。
- **日常宿主启动顺序（先附加、后拉起）**：
  1. **附加运行中的浏览器**：逐候选（Chrome/Edge 双装都探测）读 profile 根目录 `DevToolsActivePort`（Chrome 144+ `chrome://inspect` 远程调试开关的产物，首行端口）→ 端口存活即 `connectOverCDP` 附加；探测走 IPv4/IPv6 双栈（`browserHostUtils.isCdpReady`，防止其他进程占用 127.0.0.1 时浏览器只绑 `[::1]`）。
  2. **以真实 profile 拉起**：没有可附加实例时，挑「最可能是日常浏览器」的目标（Chrome/Edge 双装按 profile 根目录最近修改时间 `profileMtimeMs` 择优）启动：`--remote-debugging-port=<自由端口> --remote-allow-origins=* --user-data-dir=<真实 profile>` + 不首跑引导/崩溃气泡等参数 + 与受管一致的自动化可靠性参数（禁用遮挡/后台节流，保证最小化/后台时 CDP 动作与定时器照常；**最小化窗口的截图挂起由 `captureJpeg` 离屏兜底覆盖**，见下条）；**不强制窗口尺寸、不导航 about:blank**（尊重用户窗口与恢复会话）。
- **截图离屏兜底（2026-08-13，两宿主共用 `BrowserService.captureJpeg`）**：线上实证——headed Chrome **窗口被最小化**后 compositor 停止产帧，playwright `page.screenshot`（CDP `Page.captureScreenshot` 默认 `fromSurface:true`）每次等到 8s 超时（字体已加载、navigate/evaluate/snapshot 全部正常，唯独截图挂起；LLM 误判「浏览器实例问题」）。探针 `scripts/probe-screenshot-minimized.mjs` 复现（最小化后主路径必超时）并验证兜底：超时后降级直连 CDP `Page.captureScreenshot { fromSurface:false }`（离屏渲染出帧，不依赖窗口可见状态，自带 6s 超时），实测 240ms 出图；`--disable-features=CalculateNativeWinOcclusion` 启动参数对最小化场景**实测无效**（不采纳）。路径自适应：兜底成功一次后转「离屏优先」（最小化阶段不再每次白等 8s），正常路径成功即切回（恢复等字体/关动画的高质量截图）。回归测试 `BrowserServiceSessions.test.ts` 两例（主路径超时兜底成功 + 离屏优先不再调主路径；双路皆失败原始错误如实上报）。
  3. **单实例锁引导**：启动即退（最常见 = 同一 profile 已有 Chrome 在跑，Chromium 单实例行为）时抛可操作提示——① 关闭该浏览器所有窗口（含托盘/后台进程）后重试；② 浏览器保持运行，在 `chrome://inspect/#remote-debugging` 打开「允许远程调试」（Chrome 144+）后重试。绝不盲目杀用户进程。
- **路径单一真源**：`chromePaths.ts` 重构为「可执行文件 + profile 目录」配对清单（`BrowserSpec`），受管模式取 exe、日常模式取整对；`CS_CHROME_PATH` 自定义路径无法推断 profile，不参与日常模式候选。
- **共用原语**：`browserHostUtils.ts`（无 playwright/electron 依赖，vitest 直测）——`findFreePort` / `isCdpReady`（双栈 `/json/version` 探活）/ `waitForDevtools` / `parseDevToolsActivePort`。
- **会话语义（防误伤设计）**：
  - 日常模式下 `sessionPage` **只认领空白/新标签页**（`about:blank` / `chrome://newtab` / `edge://newtab`），绝不抢用户正在用的标签；受管模式保持原「认领任意未占用页」。
  - 日常模式**不 setViewportSize**（尊重用户窗口/页面尺寸）；受管模式保持固定视口 1280×800。
  - `PageRef` 新增 `ownsPage` / `offPage`：本会话新建页 `ownsPage=true`（会话回收时关闭）；用户原有/接管页 `ownsPage=false`（回收只摘 close/crash 监听、绝不关闭）。
- **新增 MCP 工具 `select_page`（read 级）**：按 `list_pages` 的 index 把该会话活动页切换到既有标签（接续半截任务）；执行前分流（不先创建/认领页面再切换）；切换时摘旧页监听，本会话自建标签先关闭（用户原有标签一律不碰）；切换后清 uid 注册表与快照底稿（uid 回指只对活动页有效）；非法/越界 index 给引导文案。`list_pages` 输出同步增加 `owned` 标记（当前活动页是否为本会话新建）。`validateArgs` 参数预校验纳入 select_page（非法参数不拉起 Chrome）。
- **面板提示（2026-11-28 改由标题栏控制卡承接）**：`BrowserPanelState` 携带 `mode`；浏览器控制在运行中且为 everyday 时，模式与提示落在标题栏「浏览器控制」胶囊的控制卡里 —— 模式徽标 `controlModeEveryday`（「日常浏览器」）+ 小字 `browserPanelEveryday`（「复用你的登录态与标签页；停止服务不会关闭它」）。原右侧 dock 的 `browser` 面板与 rail 入口已下线，详见 [04-07-dock-panels.md](04-07-dock-panels.md) 同日条目与契约 721。
- **测试**：`BrowserServiceEveryday.test.ts`（模式携带、空白页认领不抢用户标签、回收语义、select_page 切换/越界/回收不关用户页）+ `browserHostUtils.test.ts`（DevToolsActivePort 解析）；工具清单单测更新为 11 个原语。
- **设计动机与见**：避免重复登录 + 接续半截任务；机制对齐 chrome-devtools-mcp `--autoConnect`（Chrome 144+ `DevToolsActivePort`）与 browser-harness「附加运行中 Chrome」路线。已知限制：同一 Chrome profile 同一时间只能一个进程（单实例锁），命令行 `--remote-debugging-port` 的官方限制（非默认 user-data-dir）由「显式 `--user-data-dir=<真实路径>` 启动」或 `chrome://inspect` 开关绕开；日常模式下 agent 可访问用户全部登录会话，写动作审批、敏感字段检测、navigate 白名单等安全闸口保持不变。
- **免审批档与 plan 轴（2026-08-12 两轴正交收口）**：`isAutoApproveMode` 现按「权限档 × plan 轴」双判——仅 auto/yolo 且**不在 plan 期间**才通透；plan（只读意图）期间即使 auto/yolo 也照旧走审批（`src/main/browser/BrowserService.ts` 直通判定 `sessInfo?.planMode`），与 computer use 同口径；default/plan 保守档一律审批。


## 2026-08-17 提速 / 可靠性 / 成功率补齐（本对话落地）

### 执行提速
- **写动作快速返回**：`waitAfterAction` 拆双路径——默认只做 80ms 导航监听窗口（动作若触发导航仍等 domcontentloaded，封顶 10s），**不再默认跑 DOM 静默轮询**；仅 `includeSnapshot:true` 时执行 DOM 静默（静默 80ms、上限 1.2s，旧值 100ms/3s）。页面标题改为异步刷新（`refreshPageInfoAsync`），动作回执不等 `page.title()` CDP 往返。
- **页面级 CDP 会话缓存**：`PageRef` 缓存 `newCDPSession(page)`，snapshot / uid 点击 / uid 填写 / 离屏截图共用；换页（`bindRefPage`/`repointAppPage`/`runSelectPage`）、清桶（`resetRef`/`releaseSession`/`stop`/`clearManagedBuckets`）统一 detach。
- **DOM 信息缓存**：`buildSnapshot` 先取 AX + FrameTree，按 frame 树 loader 签名复用上一轮 `DOM.getDocument{depth:-1,pierce:true}` 产出的 backendNodeId→loaderId/password 映射；仅当 loader 集变化、换页或 AX 出现新 backendNodeId 时补采。重复 snapshot 大页面不再每轮全树遍历。
- **会话创建预热 Chrome**：新增 `settings.browserUseWarmStart`（默认 `true`，设置 → 工具 → 浏览器/桌面控制有开关；settings migrate 旧配置回填 true）。`SessionManager.buildAdapter` 在 kimi ACP / codex / omp / claude 四个真正注入 browser MCP 的分支调用 `BrowserService.prewarm()`——引擎 spawn/握手同时后台拉起受管 Chrome；`BrowserService.prewarm()` 仅 managed 模式 + flag 开 + 未 running/starting 时生效。
- **审批卡截图复用**：同一页面 2.5s 内已有截图（`PageRef.screenshotAt`）直接复用；不再每次写动作审批都现截。`take_screenshot` 同时更新截图缓存与时间戳。

### 可靠性
- **MCP 转发超时**：stdio 脚本 `fetch` 加 `AbortSignal.timeout(180_000)`（审批 120s + 工具 30s 再留余量），主进程卡死/审批挂起时引擎侧不再无限等待。
- **evaluate_script 硬预算（2026-08-21，写工具执行收口）**：`page.evaluate` 既无协议层超时也不吃 default timeout——页内脚本 `await` 一个永不 settle 的 promise（轮询条件永不成立等）让本次执行永不返回；而会话串行锁是纯 promise 链（`withLock` 无放弃机制），后续全部工具跟着排队挂死（实测 2026-08-21 jira 会话：evaluate 未回 → navigate 排队 126s 被用户打断）。现 `case 'evaluate_script'` 用 `withTimeout(page.evaluate(script), TOOL_TIMEOUT_MS)`（`TOOL_TIMEOUT_MS=30s`）包一层——超时按失败收口、锁链放行，被放弃的求值留在页面侧自生自灭（CDP 并发，不阻塞后续命令）。回归测试 `BrowserService.test.ts`（fake timers + 永不 settle 脚本 + 锁链放行断言）。
- **会话临时文件清理**：`BrowserService.releaseSession` 删除 `browser-mcp/claude-mcp-<sessionId>.json`；`SessionManager.close` 删除合并后的 `claude-mcp/claude-mcp-<sessionId>.json`。
- **敏感 uid 补齐**：snapshot 全量遍历时把 password/受保护输入（AX protected 或 DOM type=password）写入 `PageRef.sensitiveUids`（每轮重建）；`fill/fill_form` 的 `uid` 路径与 selector 路径一样进入 `probeActionSensitive`，敏感目标不吃 auto/yolo 与「本会话允许」记忆。
- **截图预算失败后清理**：`PageRef.screenshot`/`screenshotAt`/`shotScale` 在 resetRef / bindRefPage / repointAppPage / runSelectPage 时统一清空，不再把旧页截图挂到新页面板。

### 成功率 / 效率（工具面 22 个）
- 新增 read 级：`wait_for`（等文本/selector 可见，超时 500ms–30s）、`extract_content`（页面/子树可见文本抽取，20K 字符预算，不必再为读正文走 write 审批的 evaluate_script）。
- 新增 write 级：`go_back` / `go_forward` / `reload` / `new_page` / `close_page` / `click_at` / `press_key` / `scroll_to_text` / `upload_file`；read 级 `hover`（uid/selector/x,y）。
- `new_page`/`close_page` 在 builtin 模式显式拒绝（标签页是用户资产）；`new_page` 新建页在 managed 模式下 `ownsPage=true`（会话回收关闭），everyday 下不关闭用户浏览器页。
- **新标签自动跟随**：click/click_at 前记录页面集合，动作后检测新 page 并自动切换为活动页（managed 下归会话、everyday 下只接管），省去 `list_pages → select_page → snapshot` 三个回合。
- `fill/fill_form` 增强：uid 与 selector 路径都支持 `input/textarea/contenteditable`、`select`、`checkbox/radio`（checkbox 接受 `true/checked/1`），file input 返回明确「需 upload_file」错误。
- `take_screenshot` 现在返回图片 + 尺寸说明文本（截图像素 vs CSS 视口），为视觉模型点击坐标提供显式坐标空间。

### 视觉 grounding 坐标闭环
- `captureJpeg` 用 `nativeImage.createFromBuffer(buf).getSize()` 得到实际截图像素，与 `page.viewportSize()`（或 `window.innerWidth/Height` 兜底）一起写入 `PageRef.shotScale`。
- `click_at`/`hover` 坐标默认按「最近截图坐标」自动换算为 CSS 视口坐标；传 `space:"css"` 表示已是 CSS 视口坐标。
- 高 DPI / 离屏截图路径下不再出现「模型按图像素点击、页面按 CSS 像素执行」的偏移。

> [← 返回总览](../index.md)
