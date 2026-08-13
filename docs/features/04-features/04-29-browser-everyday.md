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
- **面板提示**：`BrowserPanelState` 携带 `mode`；浏览器面板运行中且为 everyday 时显示小字「日常浏览器（复用你的登录态与标签页；停止服务不会关闭它）」。
- **测试**：`BrowserServiceEveryday.test.ts`（模式携带、空白页认领不抢用户标签、回收语义、select_page 切换/越界/回收不关用户页）+ `browserHostUtils.test.ts`（DevToolsActivePort 解析）；工具清单单测更新为 11 个原语。
- **设计动机与见**：避免重复登录 + 接续半截任务；机制对齐 chrome-devtools-mcp `--autoConnect`（Chrome 144+ `DevToolsActivePort`）与 browser-harness「附加运行中 Chrome」路线。已知限制：同一 Chrome profile 同一时间只能一个进程（单实例锁），命令行 `--remote-debugging-port` 的官方限制（非默认 user-data-dir）由「显式 `--user-data-dir=<真实路径>` 启动」或 `chrome://inspect` 开关绕开；日常模式下 agent 可访问用户全部登录会话，写动作审批、敏感字段检测、navigate 白名单等安全闸口保持不变。
- **免审批档与 plan 轴（2026-08-12 两轴正交收口）**：`isAutoApproveMode` 现按「权限档 × plan 轴」双判——仅 auto/yolo 且**不在 plan 期间**才通透；plan（只读意图）期间即使 auto/yolo 也照旧走审批（`src/main/browser/BrowserService.ts` 直通判定 `sessInfo?.planMode`），与 computer use 同口径；default/plan 保守档一律审批。

> [← 返回总览](../index.md)
