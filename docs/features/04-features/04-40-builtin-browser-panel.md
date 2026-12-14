# 4.40 内置浏览器面板（WebContentsView dock + 页面批注（按需元素 HTML）/ 调试抽屉）

> 2026-08-16 补充成文：内置浏览器是右侧 dock 的 Browser tab，负责「用户验证页面 + 指哪改哪」的反馈闭环；本模块记录调试抽屉与页面批注（含按需元素 HTML 与操作录制）。

- **多 tab 页面视图**：每个会话一组 `WebContentsView`（WebGroup），多 tab、活动 tab 挂载、后台/冻结 tab 保活或惰性重建；支持地址栏、前进/后退/刷新、标签页冻结/恢复、弹出独立窗口（popup）、视口档位（自适应 / 1280 / 1440 / iPhone / iPad）、URL 池与证书信任、密码管理器（V2）。
- **页签跨重启恢复（2026-12-01）**：Chrome 式「继续浏览上次打开的网页」—— `userData/web-tabs.json` 只存用户页签快照（跳过 agent / 空白 / 隔离分区 / 文件闸门拦截项），重启后还原为**零视图休眠占位**（`frozen` + `view:null`），打开面板 / 切页 / 导航 / 刷新 / 弹出时才惰性建视图；`evictLruImpl` 只统计存活组，未唤醒占位组不被误杀；设置项 `restoreTabs` 默认开。详见末节与契约 743。
- **调试抽屉（WebDebugDrawer）**：Console / Network / Storage 三 tab 全量快照 + 增量合并，F12 风格网络详情（Headers / Payload / Response / Stream），勾选 / 全选 / 过滤 / 仅失败，保留日志；所有外发报告过脱敏确认闸（`gateWebSend`）。
- **网络采集与 F12 对齐（2026-09-21）**：首次导航预热闸门、ExtraInfo（Cookie/Sec-Fetch-*）、OOPIF/Worker 子 target 归并、缓冲与预检可读性 —— 详见 [04-260-builtin-browser-network-capture-parity.md](04-260-builtin-browser-network-capture-parity.md)。
- **网络身份 UA 包装标记剥离与内外单一真源对齐（2026-09-22）**：剥离 `<AppName>/<ver>` 与 `Electron/<ver>` 封装标记，页面侧（`sessionFor`）与 agent 桥（`BuiltinBridgeBackend`）单一真源对齐，消除 DeepSeek 等外站反自动化/内嵌壳拦截风险，遵循「只剥不伪造」原则。详见下文 §网络身份 UA 包装标记剥离与内外单一真源对齐。
- **页面批注闭环**：批注模式点选 / 框选页面元素 → 提取 selector、Vue/React 组件路径、样式摘要、元素盒、裁剪截图 → 输入「改成什么」→ 发送或加入清单；支持 iframe / shadow DOM 深度定位、micro-app 上下文、复验重裁、清单逐条发送前探活；元素 `outerHTML` 由输入卡「附带元素 HTML」复选项**按需**携带（默认关，外部站点 / 框选不提供）。
- **独立 DOM 拾取已下线（2026-11-30）**：调试抽屉的「拾取元素（截图 + DOM）」与页面批注共用同一注入层 / `elementInfo()` / 元素裁图，唯一差异只有 `outerHTML` —— 属重复入口且退出路径不完整（拾取中按钮禁用、无取消 IPC、`Esc` 只监听页内），已整体并入页面批注并删除 `webDomPick` 全链，详见末节「元素拾取并入页面批注 + 批注 Esc 跨窗退出」。
- **未输入地址时的空态入口全放开 · builtin 控制态势条下线（2026-12-04）**：面板还没有视图组（空态）时，除前进 / 后退 / 发送报错给 Agent 等依赖页面数据的入口外，刷新 / DevTools / 调试抽屉 / 放大 / 弹出独立窗 / 「···」里的视口档位 / 硬刷新 / 清理数据 / 关闭浏览器一律可点 —— 主进程 `ensureGroup` 按需就地建空白组、`setViewport` 无组时存 `pendingViewports` 并在建组时消费；地址栏下方 `data-builtin-control-strip`「内置浏览器控制运行中」整条下线（全局控制态只留标题栏胶囊）。详见末节与契约 721 / 771。
- **自动操作不抢占窗口与输入焦点（2026-12-04）**：Agent 操作内置浏览器时不再打断用户输入 —— 所有 `WebContentsView` 与原生客窗统一 `focusOnNavigation: false`、桥侧 `Page.bringToFront` 只 ack 不转发、agent 切页 / 解冻不唤起也不聚焦独立窗、`window.open` 客窗按 opener 是否真持焦分流（失焦时 `showInactive()` 无焦显窗），用户主动交互仍照常接力焦点。详见末节与契约 772。
- **弹出窗下载入口与 chrome 悬浮提示（2026-11-30）**：弹出窗点下载先唤回主窗再开抽屉（弹出窗最大化遮住主窗时不再像「没反应」）；下载抽屉清空失败改为错误 Toast + 权威快照对账，不再静默吞错；弹出窗 chrome 全部提示改走内置 `Tip`（新增 `popupTip.ts` 适配层，零包裹节点、动态文案与 `aria-label` 同源），详见末节「弹出窗下载入口唤回主窗 · 下载抽屉清空失败可见化 · chrome 悬浮提示改用内置 Tip」。
- **实现**：`src/main/webbrowser/WebBrowserService.ts`、`annotationLayer.ts`、`src/renderer/src/components/WebBrowserPanel.tsx`、`WebDebugDrawer.tsx`、`src/shared/webBrowser.ts`。
- **页面操作录制（2026-09-16 新增）**：在批注之外补齐「时序流程」表达通道——用户在真实页面里照常操作一遍，系统把演示沉淀为**结构化步骤序列**（动作 + 可重定位选择器 + 组件/源码路径 + 元素截图）交给 AI，解决批注「一条批注 = 一个元素 + 一句指令」表达不了「先点 A、填 B、切到 C 页才复现」的问题。与批注**复用同一注入层**（isolated world + binding + 跨导航存活）但**行为相反**：批注靠拦截页面交互工作，录制必须零干扰；人机区分只能在主进程按**单条 CDP 命令**打标（页面侧 `isTrusted` 实测恒为 `true`）；敏感字段值在**采集时刻**即脱敏（密码/卡号/验证码明文不入产物）。**2026-09-17 加固**（收口时序 · 清单 SSOT · 裁图按 tab 分账 · send/tochat 双入口同闸 · 同组单 tab 在录互斥）。**2026-09-18 加固**（录制载荷瘦身与 selector 定位精度：模型口径 / 回放口径分离 · `Site:` 行折叠 · `Refs:` 压缩 · 深页兜底全链根因修复 · role/可访问名入产物 · 每步补站点 URL，实测外站 2 步消息 1382 → 420 字符）。详见独立模块文档 [04-219-page-action-recording.md](04-219-page-action-recording.md) §8 与 §9。
- **发送入口统一贴图与报错复核层（2026-09-27）**：页面批注卡片 / 外部窗口批注 / 调试抽屉提示词 / 报错复核层全部支持 Ctrl+V 贴图（渲染层统一 `usePasteImages` + `PastedImageTray`；注入层批注卡片走同口径 `onPasteImage`；可见缩略图才发送）；「反馈报错给 Agent」由一键直发升级为复核层（报错摘要 + 补充说明 + 贴图 + 确认发送），弹出窗错误按钮经 `webErrorReportRequests` 回主窗面板复核；录制停录后的步骤清单/意图/贴图统一由 `WebRecordingReview` 复核弹层承载，不再占面板底部高度。详见下文同名小节与 [04-219-page-action-recording.md](04-219-page-action-recording.md) §5.1 / §5.3。
- **聊天正文链接接入与本地文件打开（2026-09-15）**：聊天正文的本地文件 Alt+点击仅工作区内开本面板（2026-09-17 起仅内置浏览器可渲染类型 —— html/htm/xhtml/svg/xml/图片 —— 消耗该修饰键，md 等纯文本回落预览、PDF 交系统浏览器）；网页 Alt+点击开本面板、Ctrl 交系统浏览器、普通点击按 browser.urlOpenPreference（internal/external/ask）。详见 [04-03-conversation.md](04-03-conversation.md) / [04-41-desktop-shell-chat-ux.md](04-41-desktop-shell-chat-ux.md)。
- **全量权限自绘确认闸与本对话记忆（2026-09-17 新增）**：网页权限在 ask 模式下彻底废除系统原生 MessageBox；全面收拢至自绘确认闸（主窗口 React WebPermissionDialog + 弹出窗 popup.html TS 模态），支持 openExternal / 地理位置 / 通知 / 麦克风与摄像头 / 指针锁定 / 全屏 / 未知权限兜底；SSO 客窗权限自动路由所属会话窗口；提供「允许 / 本对话一律允许 / 拒绝 / 本对话一律拒绝」四键交互，纯内存按「本对话 × 权限类型」记忆。详见独立模块文档 [04-224-builtin-browser-unified-permission-dialog.md](04-224-builtin-browser-unified-permission-dialog.md)。
- **侧栏导航折叠态图标高亮与动态感知气泡（2026-09-17 新增，2026-09-27 改版）**：右侧栏 Globe 按钮折叠态指示 —— 加载中挂 PlanetOrbit 天体引力公转星轨动效；**只要组内有任一页签已真正载入网页（`hasLoadedWebPage`，空白新页 `''` / `about:blank` 不算）且面板折叠，图标即高亮为 accent 色（`glow`，无背景色 —— 背景色专属「面板展开且当前 tab 就是它」的 `active`）**；录制中红点高敏脉冲；三者**并存叠加、不再互斥压制**。悬浮 Tip 升级为结构化卡片（展示加载状态/独立窗口/标签页数 + 活动页标题/URL，无已载页面时回退纯名称）。详见 [04-252-builtin-browser-rail-state-orbit-and-dock-dot.md](04-252-builtin-browser-rail-state-orbit-and-dock-dot.md)。

> [← 返回总览](../index.md)

## 本对话新增 / 完善的内置浏览器能力（2026-08-16）

- **调试抽屉**：
  - 清空按钮（Chrome 同款圆圈斜线图标），只清当前 tab 的 console/network；
  - Console/Network/Storage 均可逐条勾选、跨 tab 保留、全选，可合并成一份报告发送；
  - 发送前弹提示词输入框，提示词与调试数据一起发给 agent；
  - Network 支持 Document / CSS / JS / XHR+Fetch / WebSocket / SSE / 其他过滤；
  - WebSocket 帧与 SSE 事件完整保存（总量 2MB，超限丢旧保新）；
  - XHR/Fetch 即使 mime 缺失也尝试读 response body，responseReceived 早到会建 stub；
  - Payload / Response 的 JSON 对象支持展开/折叠树；
  - 面板顶部可拖动调整高度并记忆；preserve log 可跨导航保留；
  - console error/warn 使用低饱和底色 + 左缘色条 + 级别徽标。
- **地址栏 URL 池**：悬浮删除历史项；按「本会话历史 → 同工程其他会话」分组展示。
- **Chrome/Edge 数据导入 + 书签条（2026-08-17 新增）**：内置浏览器补齐「用户浏览器资产」通道——设置页「工具 → 内置浏览器 → Chrome 数据导入」区块枚举本机 Chrome/Edge profiles（Default + Profile N，`listChromeProfiles` 按 `chromePaths` 的 `kind` 归类，`Local State` 读 profile 展示名），历史与书签可分别勾选导入（`importChromeData`：sql.js 只读解析 `History` SQLite（`parseChromeHistoryWith`，512MB 大小护栏 + 上限 500/300）与 `Bookmarks` JSON（`parseChromeBookmarks`，书签栏/其他书签/已同步三区 + 文件夹路径）；单项失败只进 errors 另一项照常；结果反馈导入条数）。
  - **历史 → 地址栏建议第三分组**：导入条目持久化到 `userData/web-chrome-history.json`（`chromeHistoryStore.ts`，上限 300、按 url 去重保留最近 visitTime）；地址栏下拉分组 = 本会话历史 → 同工程其他会话 → **「从 Chrome 导入」**（与本地 URL 去重、最多 8 条），Chrome 导入项可单独删除（`webChromeHistoryRemove`）。**隐私红线同 urlPool**：只存 http(s) 且已剥离 query/hash 的 URL，绝不读密码/Cookie。
  - **书签条（V1 极简）**：工具栏上方书签行——星标当前页（`webBookmarkAdd`/`Remove`，已收藏高亮、点星取消）+ 横向滚动书签条（点击打开、hover × 删除、`source=user/chrome` 徽标、Chrome 书签带文件夹路径悬浮提示）；持久化 `userData/web-bookmarks.json`（上限 1000，导入截断 500，同 URL 刷新标题保留原 source）。实现 = `src/main/webbrowser/chromeImport.ts` / `chromeHistoryStore.ts` / `bookmarks.ts` + IPC `webChromeProfiles/Import/History/HistoryRemove/BookmarkList/Add/Remove` + `WebBrowserPanel.tsx` + `SettingsWebBrowser.tsx`；测试 = `chromeImport.test.ts`。
- **CDP 桥可靠性（2026-08-17）**：`builtinCdpBridge` 两处收口——① 响应（成功/错误）回显请求的 `sessionId`（真实 Chrome 对会话级请求的响应携带 sessionId，playwright 据其定位会话）；② `Target.setAutoAttach` 重放既有目标时并入 `known` 集合，避免下一次 `notifyTargetsChanged` 把它们当「新增」再次 broadcast —— playwright 对同一 targetId 重复 `attachedToTarget` 会断言断连。
- **CDP 桥三层收口（2026-08-21，p21/p22 探针驱动）**：probe 实测（`probes/p21-builtin-bridge-e2e.cjs` + `p22-builtin-agent-flow.cjs`）发现桥还有三层断裂，逐层收口——**① targetId 改用真实主 frame id**（`agentListTargets` / `agentEnsureActiveTab`）：playwright 硬性要求「页面 target 的 targetId == `Page.getFrameTree` 主 frame id」，旧合成 id（`builtin-wc-<wcId>`）会让 CRPage 初始化抛 `Frame has been detached.`、页面带 dummy frame 出现但 evaluate 永不回包；现 mainFrameId 未就绪的 tab 不暴露，`agentEnsureActiveTab` 补挂 debugger + 短轮询等 mainFrameId 落盘。**② mainFrameId 落盘即通知桥**（`ensureDebugger` 设 mainFrameId 后调 `agentTargetsNotify()` + `onDebuggerMessage` 主 frame 变更分支）：mainFrameId null→值 的唯一落点此前没有广播，pushState 通知又全部早于 mainFrameId 落盘、diff 恒为空——「内置浏览器标签页接入超时」连挂 5 次就是这个缺口（p22 阴性对照复现）。**③ Runtime.enable 弹跳**（桥层拦截、先 `disable` 再 `enable`）：共享 debugger 通道上 Runtime 已被批注层 enable 过，Chromium 对同会话重复 enable 幂等、不重报 executionContextCreated → 新挂接的 playwright 会话的 `evaluate` 挂起到下次导航（goto 后正常、goto 前恒超时）；弹跳强制全量重报上下文，副作用可控（executionContextsCleared→Created 对批注层是可恢复重建、命令只在 CRPage 初始化时来一次）。
- **new_page 导航就绪探针收口（2026-08-23，sample-web 会话驱动）**：用户提请「第二个页签已经加载好了该地址，为何还报 new page fail？」——内置浏览器 agent tab 新建 `new_page` 在**跨域重定向链**上报 30s 超时失败，但日志证实页面已加载完成（`web.nav did-finish-load` 已触发）。根因非纯代码 bug：内置 CDP 桥（`BuiltinCdpBridge`）在跨域重定向链上会丢 `Page.lifecycleEvent`，playwright 的 `domcontentloaded` 档位永远不满足、裸 `page.goto(url, { waitUntil: "domcontentloaded" })` 必然等满超时误报失败；同坑此前已按「导航就绪探针」修过 `navigate_page`（`gotoResolvingLostLifecycle`：`page.evaluate` 读 `location.href / document.readyState / navigation startTime`，目标 host 新文档就绪即视为成功），但 **`new_page` 分支漏改**，属「导航就绪探针只按 `navigate_page` 单入口规划、未按 `new_page` 同步收口」的功能设计遗漏。落地：`src/main/browser/BrowserService.ts` `runBuiltinNewPage`（`case "new_page"`）裸 goto 改走与 `navigate_page` 相同的 `gotoResolvingLostLifecycle()` —— 探针三条件（异 host / 未就绪 / 旧文档 / 异形返回值一律不认，靠 `navigation startTime` 年龄挡旧文档）。回归测试 `BrowserServiceBuiltin.test.ts`：`LostLifecyclePage`（goto 永不 settle 模拟丢生命周期事件）+ `new_page` / `navigate_page` 两例探针收口为成功 + 探针三条件锚定；`npx vitest run BrowserServiceBuiltin.test.ts` 12 例全过 + `tsc --noEmit -p tsconfig.node.json` 零错误。
- **密码保存气泡**：锚定在页面视口右上角（Chrome 样式），不再全局居中。
- **放大模式**：展开侧栏后右侧 panel 实际收缩，退出恢复原宽度；panel 宽度变化带 200ms 过渡。
- **弹出/回嵌**：弹出时右侧面板自动收起，回嵌后自动展开；弹出窗按钮顺序与内嵌工具栏对齐；弹出窗新增 DevTools 位置菜单（底部/右侧/独立）。
- **页内查找**：view 聚焦时 `Ctrl+F` 走主进程拦截，显示页内查找条（输入即查、Enter 下一个、Esc 关闭）。
- **对话区布局**：消息滚动容器禁用横向滚动条，内容列 `min-w-0` 防止被 panel 推挤出横滚。
- **下载 / 上传 / 权限 API**：下载默认到 `Downloads/CyberSlots` 并防同名覆盖；上传走 Chromium 原生文件选择器；网页权限在设置中可配置 allow/ask/deny（位置、通知、摄像头/麦克风、指针锁定、全屏、打开外部应用）。**下载 UI（2026-09-18 补齐）**：工具条下载按钮（进行中进度条 / 终态未读徽标）+ 底部下载抽屉（五态行、取消/暂停/重试/打开/在文件夹中显示），主进程 `downloadStore` 为真源、落盘路径不出主进程；详见 [04-255-builtin-browser-download-panel.md](04-255-builtin-browser-download-panel.md)。
- **批注单个和批量时，加一个按钮「发送到对话」**：批注卡侧新增第三按钮「发送到对话」（与「发送」「加入清单」并列）。点它不直接发 agent，而是把批注作为魔法贴打进输入框：
  - 批注截图自动作为附件进输入框；
  - 输入框插入 `🔖 页面批注：<指令>` 引用胶囊；
  - 用户可继续补充文字、粘贴图片、添加文件后统一发送；
  - 发送后对话区渲染为“页面批注”魔法贴卡片（🔖 图标 + 指令 + selector + URL），agent 收到结构化 `<browser-annotation>`（Request / Target / Component / Page / Box）。
  - 实现：`ChatSelection` 新增 `AnnotationSelection`，`ChipInput.insertAnnotationChip`，Composer 发送时自动并入批注截图附件，`onWebAnnotationEvent` 路由 `action='tochat'`；
  - 中英文混排对齐：输入框胶囊沿用 `oc-file-chip` 体系（🔖 前缀 + 指令摘要）；对话区卡片采用中性 `bg-panel + border-line`，文字统一 `leading-5/leading-4` + `items-start`，中文指令与英文 selector/URL 混排不上跳。
- **深度定位**：Open Shadow DOM 生成 shadow host 链；iframe（含跨域）通过 CDP frame owner / box model 计算顶层坐标并生成 frame path；探活和复验按 frame/shadow 路径逐层进入；micro-app 宿主自动附带 `MicroApp: name(url)`。
- **企业与安全**：mTLS 唯一客户端证书自动选择；OAuth 拒绝 Electron UA 时提示用系统浏览器打开；内置浏览器权限默认按 settings.browser.permissions 处理。

## 本对话新增 / 完善的内置浏览器能力（弹出窗工具条六点收口，2026-08-21）

- **DevTools 位置图标 = Chrome「Dock side」同款，跟随当前停靠模式**：`WebViewState` 新增 `devtoolsMode` 字段（`src/shared/webBrowser.ts`），主进程 `buildState` 推送设置快照（`WebBrowserService.ts`，`setDevtoolsMode` 本就 `pushState`、弹出窗实时收到）；`popup/main.ts` 新增 `DEVTOOLS_MODE_SVG` 三态图标——底部停靠 = 方框 + 底部实心块、右侧停靠 = 方框 + 右侧实心块、独立窗口 = 两个交叠窗口（实心块 = DevTools 停靠的一侧，与 Chrome 菜单该排同款语义），`applyDevtoolsMode` 按当前模式换图标 + tooltip 同步显示当前位置（如「DevTools 位置：右侧停靠」）；`popup.html` 初始内联独立窗口图标，等状态推送后由 main.ts 替换。
- **「调试数据」图标纵向对齐**：旧字形内容偏上（rect y4–18，质心约偏高 0.5px 且比邻居图标矮），重绘为 y5–19 居中；实测探针 `scripts/_popup-icon-align.cjs`（真实编译产物离屏截屏 + 墨迹质心分离）修后 dy = **+0.12px**，为整条工具条最居中的图标之一。
- **批注卡片「Esc 取消」可点击**：`annotationLayer.ts` 里原来那只是个纯文本 `<span class="hint">` 提示、点了没反应；改为 `<button type="button" class="hint">`，点击 = 与 Esc 同义（关掉当前批注卡，批注模式保持激活），带 hover 态。
- **点「调试数据」不再强制回嵌**：`chatStore.ts` 的拦截逻辑去掉 `webPopToggle` 回嵌调用——现为「登记抽屉请求（`webDebugDrawerRequests` nonce）+ 展开右侧『网页』面板」，主窗停在别的会话会先 `selectSession(…, { restoreRace: false })` 切过去（不恢复停驻的赛马页），否则面板开了也看不见；`WebBrowserPanel` 重挂后消费请求开抽屉（弹出占位上方、抽屉在下）。抽屉数据走 CDP、与 view 挂在哪个窗口无关，弹出态采集正常。弹出窗侧点击后会在调试按钮下方浮出轻提示「调试数据面板已在主窗『网页』面板打开」（2.4s 自动消失，`showHint` 锚定按钮下方、横向钳制在窗口内）。
- **地址栏限宽 + 拖拽空白**：弹出窗 `titleBarStyle: hidden` 无系统标题栏，拖窗口主要靠工具条空白区；`#addr` 从 `flex: 1` 改为 `flex: 0 1 640px`、右侧新增 `#drag-spacer` 留白区（整条工具条 `-webkit-app-region: drag`，按钮/地址栏 `no-drag`）。实测三种窗宽：700px 窄窗地址栏收缩到 288px、拖拽区保底 48px；1120px → 640+116；1600px → 640+596。
- **窗口置顶 pin**：`webPopupPin` IPC，状态存主进程 `BrowserWindow.isAlwaysOnTop`——默认关、只存在该窗口实例上、关窗即丢、不写设置；再点取消，激活时图标变划掉的图钉 + 高亮底色。作用 = 弹出浏览器**始终浮在所有窗口之上**（包括主窗与其他应用），关闭文件对照浏览器/盯监控大盘/挂相关文档时不切换窗口。

## 本对话新增 / 完善的内置浏览器能力（调试抽屉排版与双态 Chrome 同款体验收口，2026-09-07）

- **网络请求列表状态码对齐与分列排版**：此前请求方法（GET/POST/OPTIONS）宽度不一且状态码（200/ERR/…）紧随其后无定宽，导致状态码 X 轴参差不齐。收口为：Method 徽标设为定宽 `w-14`（56px）居中药丸，Status 状态码设为定宽 `w-7`（28px）与 `leading-4`，后续 URL 左对齐起点绝对统一，形成标准工整的数据列。
- **Payload 与 Response JSON 树紧凑内联预览（对标 Chrome DevTools Preview）**：此前 `JsonNode` 在展开态直接输出 `{}` 导致顶层根节点显示为空对象 `v {}`、折叠态错误拼接为 `{ {…} 2 keys`。重构引入 `formatPreview` 算法，对标 Chrome DevTools Network Preview 呈现风格：展开态顶行完整呈现内联紧凑预览（形如 `▼ {code: 0, msg: "...", …}`），子对象折叠态呈现为 `▶ data: {page: {num: 1, ...}, …}`；叶子属性行前置 10px（`w-2.5`）占位槽，实现普通属性键名与带展开箭头的对象属性键名在同一垂直线绝对左对齐。
- **详情页「返回列表」与后续 URL 绝对水平对齐**：此前详情页顶部栏按钮（含 12px SVG 图标与 padding）与纯 mono 文本在 `items-center` 下因行盒与中英文字体视心差异，墨迹基线错开达 1.5px（按钮偏高、URL 偏低）。收口为统一容器与各子元素行高基准为 `leading-5`（20px），经 Electron 离屏探针测量文字墨迹质心垂直残差收敛至 ≤ 0.02px。
- **调试抽屉顶部清除/图标按钮水平对齐**：此前清空按钮、刷新按钮等因缺少 flex 居中约束，内联 SVG 按基线排版向上漂浮 1.5px。收口为统一补齐 `flex items-center justify-center h-5 w-5 rounded`，将图标几何中心与 Tab 药丸及输入框严格锁定在同一水平线上，实测垂直残差降至 0.0px。
- **Tooltip 智能截断溢出检测（`onlyOverflow`）**：基础组件 `Tip.tsx` 扩展 `onlyOverflow?: boolean` 属性与 `isElementOverflowing`（`scrollWidth > clientWidth + 1`）动态检测机制；Headers 请求头/响应头、URL、Console 日志、Storage 键值等文本行仅在真实产生截断省略号时才触发悬停浮层，未截断短文本静默展示，消除冗余遮挡。
- **双态工具条图标 Chrome 同款化与黄金动线重构**：
  - **图标 100% 同款收口**：DevTools 彻底废弃小虫子（Bug），双端统一为 Chrome 官方代码窗口图标（`<rect>` 窗口 + `< >` 代码）；调试抽屉双端统一为标准 `PanelBottom` 底栏抽屉图标（有网络错误时均亮起右上角红点 `has-dot`）；报错给 Agent 彻底废弃文件感叹号（FileWarning），统一为 Chrome 控制台同款三角警示牌（`TriangleAlert`，有错标红、无错置灰）；批注统一为斜笔 `PenLine`；弹出独立窗使用行业标准 `ExternalLink`（废除容易误解的画中画图标），回嵌主窗使用 `PanelRight`（对应 Chrome DevTools 的 `Undock` ↔ `Dock to right`）。
  - **动线逻辑重组**：从左往右严格遵循【页面内容交互（批注）】→【开发者调试诊断（DevTools / 停靠位置 / 调试抽屉 / 错误报告）】→【窗口与布局控制（置顶 / 放大 / 弹出或回嵌 / 更多）】三大功能区，两端功能相对位置与视觉符号完全同构。
- **弹出窗口品牌图标挂载（消除 Electron 默认蓝色原子图标）**：此前 `WebBrowserService.ts` 创建独立弹出的 `BrowserWindow` 时未声明 `icon`，导致 Windows 任务栏缩略图预览与 Alt+Tab 列表回退为 Electron 官方蓝色原子图标。收口为将 `appIconPath()` 提至 `src/main/windowTheme.ts` 共享单源，弹出窗口创建时显式注入 `icon: appIconPath()` 并在建窗后显式调用 `popup.setIcon(appIconPath())`，彻底对齐 CyberSlots 品牌图标。
- **默认画布底色对齐纯白（消除未显式声明背景色的浅色网页透出黑底问题）**：此前 `WebBrowserService.ts` 创建 `WebContentsView` 时将其背景色设为了 `#00000000`（完全透明）；对于未显式在 `html/body` 声明背景色的普通浅色网站（如同程旅行 `ly.com`，其样式仅声明深灰字 `body { color: #333 }` 而依赖浏览器默认白底），在 CyberSlots 暗色模式下会直接透出主窗或弹窗的 `#0F0E0E` 黑色背景，导致正文大面积发黑、顶部局部导航白底，呈现类似“半成品深色主题”的怪异视觉。收口为将 `view.setBackgroundColor('#ffffff')` 对齐标准桌面浏览器内核行为（默认纯白画布承载），浅色网页正常呈现纯白底色，自带深色样式的网站按自身 CSS 正常覆盖。

## 本对话新增 / 完善的内置浏览器能力（弹出窗页签与URL上下倒错彻底纠偏 · 模仿Chrome经典双层顶栏与内嵌面板书签栏下移，2026-09-12）

- **弹出窗页签与工具栏上下倒错彻底纠正（`src/renderer/popup.html` 与 `out/renderer/popup.html`）**：
  用户使用独立弹出窗口时反馈并附现场实拍照明确裁决：「应该是页签在上边，URL在下边，现在反过来了，你要模仿chrome」（实拍照片中首层赫然为前进/后退/刷新与 URL 地址栏，次层才堆叠多页签，与主流桌面浏览器操作习惯彻底颠倒）。经研判属于**双层顶栏垂直视觉层级倒错与操作动线功能设计遗漏收口**，全面实施 Chrome 经典双层顶栏重塑：
  - **第一层（最顶层：页签栏 `#tabs`，高 36px）**：采用 `align-items: flex-end` 贴底排列，活动页签（`.tab.active`）背景色与下方工具栏同色（`--bar-bg`），底边与工具栏无缝相融，精准呈现 Chrome 标志性的“活动 Tab 从工具栏向上隆起”的一体化卡片视觉；非活动页签背景透明，悬浮微透明高光；右侧通过 `calc(100% - env(titlebar-area-width, 100%) + 8px)` 精准让出系统原生三键安全区（`titleBarOverlay`）；紧随页签末尾配备圆形新建标签按钮（`+`），右侧留白区（`.tabs-spacer`）吃满剩余宽度并挂载 `-webkit-app-region: drag` 支持随手拖拽移动窗口；
  - **第二层（次层：导航工具栏 `#bar`，高 38px）**：位于页签条正下方，整行 100% 宽度展开，左右对称预留 8px 内边距（摆脱原生三键挤压）；左侧为后退、前进、刷新圆形微操按钮；中间搭载 Chrome 经典全圆胶囊 Omnibox 地址栏（`#addr`，`border-radius: 9999px`，高 28px，左右内边距 14px，聚焦激活品牌金色描边），自适应弹性拉伸居中，彻底消除多余的拖拽占位符；右侧整齐排列批注、DevTools、DevTools 模式、Debug 数据、错误上报、置顶 Pin 与回嵌 Dock 按钮；
  - **轻提示锚定（`#hint`）**：轻提示卡片 top 调整为 80px（$36\text{px} + 38\text{px} + 6\text{px}$ 偏移），紧贴工具栏功能按钮下方弹出；
  - **三套主题变量完整适配**：适配 Dark（碳黑/黑金）、Light（暖白）与 White（纯白）在双层顶栏与胶囊地址栏上的 CSS 变量定义，原生三键背景与顶部页签栏完全同色无缝。
- **主进程尺寸与系统三键对齐（`src/main/webbrowser/WebBrowserService.ts`）**：
  顶部页签条常量更新为 `POPUP_TABSTRIP_H = 36`，原生标题栏控制按钮 `titleBarOverlay.height` 严格对齐 36px，使 Windows 原生最小化/最大化/关闭按钮严丝合缝嵌入顶层页签栏的最右侧；工具栏高度设为 `POPUP_TOOLBAR_H = 38`，总 Chrome 高度 `POPUP_CHROME_TOTAL_H = 74`，WebContentsView 网页视图从 y=74px 处向下铺满。
- **内嵌面板书签条位置规范下移（`src/renderer/src/components/WebBrowserPanel.tsx`）**：
  此前内嵌面板中书签条错误插在页签条下方、地址栏上方，破坏了桌面浏览器「页签 → 地址栏 → 书签」的操作心智。本次收口将其下移至工具条与控制行下方，使全应用浏览器在内嵌模式与弹窗模式下均严格契合「顶层页签 → 中层工具与地址栏 → 底层书签栏」的标准视觉认知流。

## 本对话新增 / 完善的内置浏览器能力（内置视图可见性等待事件驱动与 12s 超时熔断，2026-09-12，详见 §4.163）

- **可见性等待改事件驱动（消除 250ms 轮询延迟）**：`WebBrowserService.ts` 引入 `agentViewReadySubs` 一次性订阅体系与 `onAgentViewReady(sessionId, cb)` 接口，在 dock 挂载（`setBounds`）、主窗挂载（`mountTab`）与独立弹出窗（`fitPopup`）三处 bounds 零→非零关键路径统一兑现（兑现前复核 `agentViewReady` 防止假唤醒）；`BrowserService.ts` 的 `builtinSessionPage` 解析等待从 250ms 轮询升级为「挂载事件监听 + `appAttachWaitMs` 总超时」，一旦面板就绪立即唤醒，大幅消除空转延迟；并在挂载后增加兜底复核，堵住初查与订阅间隙的极微小漏接竞态。
- **12s 超时快速熔断（根治重试链雪崩）**：针对面板被覆盖层（设置/审批/赛马等）遮挡导致的超时异常，引入会话级熔断器 `viewWaitCircuit`（`BUILTIN_VIEW_CIRCUIT_MS = 12_000ms`）。超时后 12 秒内该会话后续发起的浏览器工具调用不再强制等待 5 秒，而是以同款文案即刻抛出错误快速失败；熔断期内仍每次调用 `requestAgentPanel` 保证展开自愈通道；一旦覆盖层收起或网页面板重新可见，`onAgentViewReady` 事件触发立即解除熔断，自愈恢复正常执行。

## 本对话新增 / 完善的内置浏览器能力（内置浏览器静默后台优先运行 · 彻底废弃强弹面板通道 · 后台虚拟视口与无 rAF 直投保障 · 截图明确降级引导，2026-09-12，Commit `978eb9d`）

用户在实际使用中反馈：AI 引擎调用内置浏览器（`browserUseMode === 'builtin'`）时，总会强行展开右侧面板抢占焦点打扰正常操作；若面板被覆盖层遮挡或窗口最小化，则会陷入等待超时或熔断报错；同时针对用户关切的「最小化能否截图？不截图 agent 还能正常操作网页吗？」进行了深入技术研判与架构重构。全面实施「**静默后台优先**」机制并解决无 display surface 与无 rAF 驱动的系统级断裂：

- **彻底废弃强弹面板 IPC 通道（`BrowserService.ts` / `WebBrowserService.ts` / `ipc.ts` / `preload/index.ts` / `chatStore.ts`）**：
  全面移除 `IPC.webPanelRequest`（`web:panel-request`）、`BuiltinBrowserHost.requestAgentPanel` 与渲染层 `chatStore.onWebPanelRequest` 链路；浏览器工具层执行时彻底与桌面视图解耦，不再强弹右侧面板、不切会话、不抢焦点，网页面板纯粹作为用户自主观察与人工调试的窗口。
- **面板不可见自动改用 agent 后台标签页（`BrowserService.ts`）**：
  当 `!host.agentViewReady(sessionId)`（右侧面板未展开、窗口最小化、被覆盖层遮挡）时，不等待视图就绪、不弹面板、不熔断报错，自动复用或新建该会话专属的 agent 后台标签页（`mountTab` 0×0 bounds 保活挂载）；彻底废弃旧版的 `viewWaitCircuit` 熔断器，秒级切入后台静默执行。
- **后台虚拟桌面视口注入（`hostTypes.ts` / `BuiltinBrowserHost.ts` / `WebBrowserService.ts` / `BrowserService.ts`）**：
  实测发现 Electron WCV 在 0×0 挂载下，浏览器默认 `window.innerWidth / innerHeight` 均为 0，导致现代网页的响应式媒体查询、骨架屏懒加载、`IntersectionObserver`、无限滚动等全部崩溃失真。系统新增 `agentSetBackgroundViewport` 接口，后台 agent tab 在挂载及每次导航就绪时，通过 CDP `Emulation.setDeviceMetricsOverride` 注入 1280×800 虚拟桌面视口（DPR=1，mobile=false），确保 WCV 在保持 0×0 物理不可见的同时，DOM 具备标准桌面布局几何。
- **后台无 rAF 环境点击与悬停 force 直投（`BrowserService.ts`）**：
  实测探针发现 Electron 0×0 视口下即使开启 `backgroundThrottling: false`，Chromium 也不会触发 `requestAnimationFrame`（rAF），导致 Playwright 在选择器点击（click）与悬停（hover）前默认的 actionability 稳定性检查（等待元素停止位移）挂死超时。引入 `isBackgroundAgentPage` 判定：后台 agent 页的选择器点击与悬停自动开启 `force: true`，绕过无 rAF 下的稳定性检查，按元素中心坐标直接通过 CDP 派发鼠标事件直投；uid 路径走原生 DOM `.click()` 不受影响；动作后等待 `waitAfterAction` 避免在后台页等待页面稳定。
- **回合中途面板收起无缝交接（`BrowserService.ts`）**：
  若 agent 之前正在操作用户可见页，用户在回合中途收起面板，系统检测到可见性丢失后自动转移至 agent 后台页，并通过 `carryBuiltinBackgroundUrl` 将当前 URL 迁移过去继续执行，用户本身的标签页不受任何触碰与干扰。
- **观测旁路防副作用保障（`BrowserService.ts`）**：
  手机端投屏推流（screencast）、单帧获取等观测旁路标记为 `builtinBackground: "reuse"` 模式，只复用已有后台页，绝不因单纯的外部观测而静默新建后台页；若当前无后台页可用则快速返回错误。
- **后台截图走离屏通道（`BrowserService.ts` / `WebBrowserService.ts` / `webAgentBridgeHost.ts`，2026-11-18 / **2026-11-23 纠偏**）**：
  早期实测认定 WCV 在窗口隐藏、最小化或 0×0 挂载时缺乏真实 display surface，`capturePage` 与 CDP 离屏截图均无法出图，因此 `take_screenshot` 以友好降级错误引导改用文本工具。2026-11-18 复核确认 `capturePage` 不可用（Windows 上会回读宿主根合成面，即聊天窗口）并保留 **zero-mount**（`OFF` 矩形 + 关后台节流）；但当时“隐藏页只走 `fromSurface:false`、显式 `true` 报 `NO_SURFACE`”的结论**已于 2026-11-23 被真机像素探针推翻**：Windows 10 + Electron 44.5.1 下挂载 `0×0` WCV 的 `fromSurface:false` 回读的正是宿主窗口，`true` 才是目标页合成面（Linux/静止页上 `true` 需配一次非入侵 `webContents.invalidate()`）。现行为：隐藏/`0×0` 页恒走 `fromSurface:true`，显式 `false` fail-closed 硬拒，回执拆 `surface` / `requestedFromSurface` / `provenance`，详见下文 2026-11-23 小节与契约 605。
- **自动化单测与回归验证**：
  `src/main/browser/BrowserServiceBuiltin.test.ts` 17 项单元测试全量 PASS，覆盖后台建页、复用、中途交接、CDP 虚拟视口、选择器 force 直投、观测旁路不建页与截图离屏/降级提示等全链路分支。
详见独立模块文档 [04-163-browser-and-computer-stability-and-watchdog.md](04-163-browser-and-computer-stability-and-watchdog.md)。

## 本对话新增 / 完善的内置浏览器能力（弹出窗左上角会话微胶囊与点击定位 · 书签栏按需折叠与更多菜单动效 · 批注光标穿透修复，2026-09-12，Commit `688b5be` / `ca010bd`）

用户在多会话并发开发时反馈：「弹出的浏览器，左上角显示对话名称？不然也不知道哪个里的？合理吗？怎么设计」。经技术研判属于**多任务多会话场景下弹出独立窗口缺少会话归属标识与一键回溯定位能力的功能设计遗漏收口**。全面实施弹窗会话微胶囊、主窗一键定位与面板体验打磨：

- **弹出窗左上角所属会话微胶囊（Session Pill，`src/renderer/popup.html` 与 `src/renderer/src/popup/main.ts`）**：
  - **视觉形态与布局**：在 Chrome 经典双层顶栏的最顶层 `#tabs` 最左端首位渲染 `.session-pill` 徽章按钮，内置 11.5px 对话小气泡图标（`MessageSquare` SVG）与会话短标题，右侧通过纤细半透明竖分割线（`.session-divider`）与网页标签页优雅隔离；
  - **自适应截断保护**：微胶囊声明 `max-w-[160px]` 配合 `truncate` 文本截断，无论会话名称多长均保证不挤占右侧标签页与系统控制按钮；底衬采用自适应主题色的柔和微金/微墨色槽（`color-mix(in srgb, var(--accent) 14%, transparent)`），深浅色模式均高级通透；
  - **双语悬浮提示（Tooltip）**：鼠标悬停展示两行清晰提示：「所属对话: <会话名> · <工作区路径>\n点击在主窗口中定位此对话」（英文为 `Chat Session: ...\nClick to locate this session in main window`），完整交代会话名称与工程上下文。
- **主进程 Query 透传与点击穿透主窗定位（`WebBrowserService.ts` / `ipc.ts` / `preload/index.ts`）**：
  - **Query 参数透传**：`WebBrowserService.ts` 的 `popOut` 创建弹出窗时，在加载 `popup.html` 的 Query 参数中注入 `&sessionTitle=${encodeURIComponent(sessionTitle)}`，并在 `WebGroup` 实例中留存 `sessionTitle`；
  - **点击唤起主窗与侧栏定位（`webFocusSession`）**：微胶囊声明 `-webkit-app-region: no-drag` 并绑定点击交互，通过新增 `webFocusSession` IPC 调用主进程 `focusSession(sessionId)`：先执行 `focusMainWindow()` 将主窗口置于前台，再通过 `IPC.sessionActivate` 推送渲染层退出遮罩并在侧栏中精准展开、高亮并滚动到该会话，打通「弹出网页 → 宿主对话」双向闭环；周围留白区依然保持原生窗口拖拽移动能力。
- **内嵌面板书签栏按需折叠与更多菜单动效（`src/renderer/src/components/WebBrowserPanel.tsx`）**：
  - **更多菜单动画与 Esc 关闭**：内嵌面板工具栏更多下拉菜单（`MoreHorizontal`）接入 `useMenuAnimation`（160ms `pop-in`/`pop-out` 与 `leaving` 态指针保护）与 `useEscClose`，消除生硬硬切与失焦悬挂；
  - **书签栏按需折叠与持久化记忆**：内置浏览器定位为开发调试与自动化观测工具而非主力浏览器，重度书签管理器 ROI 极低。在更多菜单中增加「显示书签栏」独立开关项，通过 `localStorage`（`cs.webShowBookmarks`）记忆用户偏好，关闭后彻底隐藏书签栏，将 28px 垂直空间完整释放给网页视图；
  - **Agent 控制页签专属标注**：自动化 Agent 正在控制的后台或可见页签在页签条上显式标注机器人图标与「Agent 正在控制的标签页（禁止冻结）」多语言提示，与人类页签清晰分流。
- **批注模式光标防穿透修复（`src/main/webbrowser/annotationLayer.ts`）**：
  - 此前批注模式下为捕获页面元素在全局注入了 `*{cursor:crosshair!important}`，该规则强行穿透污染了批注卡片内部控件。修复为在批注卡宿主容器 `#__cyber-annotate-host`、卡片本体、文本框（`textarea`）与按钮上显式声明 `cursor: auto!important` / `cursor: text!important` / `cursor: pointer!important`，阻止十字准星穿透，输入框与按钮指针恢复标准交互。
- **自动化测试与验证**：
  - 全量通过 `npm run typecheck`（Node + Web 双配置）与 `scripts/hooks-guard.mjs` 静态守卫扫描；`npx vitest run src/main/webbrowser` 4 个测试套件 45 项单元测试全部 PASS。

## 本对话新增 / 完善的内置浏览器能力（内置浏览器弹出页 popup / window.open / target=_blank 完整支持与纯决策分流，2026-09-13）

用户在实际网页调试与业务使用中反馈：内置浏览器对弹窗页面支持不全，打印预览、报表导出等空白页写入失效，部分带尺寸对话框被压扁成标签页，外链被踢出系统浏览器。全面实施「**弹出页纯函数决策与客窗全生命周期纳管**」机制：

- **纯函数决策解耦（`src/main/webbrowser/windowOpenPolicy.ts`）**：提取独立纯决策模块，输入 URL、features、disposition、postBody 等状态，按序输出 5 种决策（`allow-popup` / `new-tab` / `navigate-current` / `open-external` / `deny`）；
- **原生客窗放行保障窗口句柄有效性**：对 `about:blank`（空 URL）、`blob:`、`data:` 及带 POST 请求体的表单提交放行真实原生客窗（BrowserWindow），确保前端脚本获取到非空的 `window.open` 句柄，彻底解救 `document.write`、`postMessage` 与报表打印；
- **SSO 登录与对话框尺寸保真**：SSO 特征保留 520×720，带 `width/height` 或 `popup` 标记的 `new-window` 对话框严格按页面指定尺寸弹原生小窗，并由主进程自动夹紧至当前显示器工作区；
- **外链弹窗转应用内新标签页**：工程外部 HTTP(S) 外链弹窗默认在内置浏览器内新开标签页打开（标签页达到上限时优雅回退系统默认浏览器），避免强行弹出系统浏览器打断工作流；
- **did-create-window 生命周期全纳管与防孤儿**：接入 Electron 33 `did-create-window` 事件，将原生客窗纳入 `WebGroup.popupGuests` 纳管，每组限制上限 4 个防刷屏，监听 `closed` 自动摘除，会话与组销毁（`destroyGroup`）时统一清理防孤儿，客窗内嵌套弹窗递归同一策略；
- **专项单测全覆盖**：新增 `src/main/webbrowser/windowOpenPolicy.test.ts` 20 项单元测试全绿通过；详见独立模块文档 [04-202-builtin-browser-popup-window-open-policy.md](04-202-builtin-browser-popup-window-open-policy.md)。

## 本对话新增 / 完善的内置浏览器能力（本地文件导航闸门与本地页滚动条同源，2026-09-17）

- **本地文件导航闸门（新增纯函数真源 `src/main/webbrowser/fileNavGuard.ts`）**：内置浏览器（WebContentsView）只能真正渲染网页 / SVG / XML / 图片 —— md / txt / 代码 / json 进去只会显示裸文本，PDF 因未启用 Chromium 阅读器只会触发下载，目录更不是浏览器该干的事。判定复用 `@shared/localLinks.isBuiltinBrowserDocumentPath`（不另抄扩展名表），四路拦截：
  - `loadTabUrl`：地址栏输入 / 新建 tab / 冻结重建统一在导航前判定，命中直接不导航；
  - `will-navigate`：页面内 `<a href="file://…">`、`window.location`、把文件拖到 view 上的顶层导航一律 `preventDefault`（不覆盖页内锚点与程序化 `loadURL`）；
  - `setWindowOpenHandler`：`window.open('file://…')` 在策略判定**之前**拒绝，既不新开内置 tab / 真实 popup，也不会落进 `open-external` 分支甩给系统浏览器（`windowOpenPolicy` 语义保持不变）；
  - SSO 客窗（`popupGuests`）：递归开窗与客窗顶层导航同款闸门。
  - 命中时把 tab 置错误态（`status='error'` + 正数哨兵 `errorCode` + 双语可读原因「内置浏览器仅支持网页 / SVG / XML / 图片，该文件请用系统浏览器或文件预览面板打开」）并经 `pushState` 推渲染层，面板进入错误占位；日志只记 `sessionId/tabId/扩展名`，绝不落完整路径。
  - **测试**：`src/main/webbrowser/fileNavGuard.test.ts` 13 例（放行 html/htm/xhtml/svg/xml/图片；拦 md/txt/代码/json/未知扩展名/无扩展名目录/PDF；带 `?query` / `#fragment` 的 html 放行、带后缀的 md 拦下）。
- **本地文件页应用滚动条同源（`applyLocalFileScrollbar`）**：`file:` 本地页在 `dom-ready` 逐文档注入 `@shared/appScrollbar` 真源样式（含页面明度自适应墨色），`cssOrigin:'user'` 保证作者自写滚动条样式优先；http(s) 站点不注入。详见 [04-98-subtle-scrollbars-parity.md](04-98-subtle-scrollbars-parity.md)。
- **地址栏行为不变**：用户主动输入 `file://` 同样过闸，命中时给同一错误占位文案（不再是静默打开裸文本）。

## 本对话新增 / 完善的内置浏览器能力（弹出窗「激活窗口」唤回前台与落位校验加固 · 顶部自绘手柄可达硬契约，2026-09-17）

> **2026-11-19 演进**：`bringToFront` 时序已由「`show` → `restore` → `focus` 同步三连」改为「`restore` → `show` → `moveTop` → `focus`」并为真实 WM 的异步 restore 补一拍；「激活窗口」按钮与主窗任一程序化打开/导航入口共用同一 `revealPoppedWindow` 收口（详见文末 2026-11-19 小节）。

用户在实际使用内置浏览器弹出窗口时反馈两项核心体验与可用性阻断：① 弹出的独立窗口在开窗过多被掩盖或最小化后，无法在主界面快速找回；② 点击弹出时偶尔顶边弹到视窗外，导致整条自绘拖拽条与系统控制钮悬空，窗口彻底无法移动或关闭。经复现排查，二者分别属于**交互闭环功能设计遗漏**与**无边框窗口几何落位校验缺陷**。全面实施「**弹出窗双向激活与拖拽手柄可达硬契约**」收口并对齐主窗口：

- **弹出占位态「激活窗口」按钮闭环（`src/renderer/src/components/WebBrowserPanel.tsx` / `src/main/webbrowser/WebBrowserService.ts` / `src/shared/ipc.ts` / `src/preload/index.ts`）**：
  - **设计遗漏补齐**：弹出模式下主窗网页面板进入占位态；此前仅提供单一线框「回嵌到面板」按钮（强制关闭独立窗口并拉回主窗），缺少保持弹出态同时唤醒窗口的通路。
  - **三段唤起时序（`bringToFront`）**：主进程 `WebBrowserService.ts` 新增 `popupFocus(sessionId)`：按 `show()`（补隐藏态）→ `restore()`（补最小化态）→ `focus()`（抢焦点）顺序安全执行唤起；顺带将 `focusMainWindow()` 抽取为通用的 `bringToFront(win)` 私有逻辑，主窗与弹出窗同源复用；通过新增 `IPC.webPopupFocus`（`web:popup-focus`）派发，未弹出或窗口已销毁时静默 no-op。
  - **视觉层级与排版**：占位区重塑为双按钮流，左侧呈现金色实色主按钮「激活窗口」（`rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-white`，内置 12px `BringToFront` 语义图标），右侧保留线框次按钮「回嵌到面板」（`border border-line text-ink-soft`），主次分明；中英双语对齐 `webPopFocus`（"激活窗口" / "Activate window"，沿用 computer-use 前台模式既有术语），仅在 `popped` 态呈现。
- **屏幕外落位校验致命漏洞根治（新增纯几何真源 `src/main/windowPlacement.ts` 与 `src/main/webbrowser/popupPlacement.ts`）**：
  - **根因分析**：旧实现 `clampRectToScreen` 仅做「窗口矩形与任一显示器 workArea 有 ≥100×100 交集」的松散可见性校验；弹出窗为 `titleBarStyle: 'hidden'` 无边框窗，**唯一拖拽手柄与原生控制三键都在顶部 36px 自绘页签条内**。当保存的 `y` 为负（外接屏拔除、多屏拓扑重排、拖动越过顶边）时，即便 `y = -400`，由于 800 高的窗口底部仍有 400px 与屏幕重叠，旧校验直接放行并原样复用负坐标，导致顶部整条手柄被丢到屏幕上方，用户再也无法用鼠标拖回。
  - **「顶部条带可抓取」硬契约（`topStripGrabbable`）**：抽离纯几何模块，量**顶部条带（x, y, width, stripHeight）**与工作区的重叠几何：要求横向重叠 ≥ 100px（`TOP_STRIP_GRAB_MIN_WIDTH`）且整条高度完整在工作区内，手柄才算可抓；不满足时通过 `ensureTopStripVisible` 将窗口整体滑回交集最大的工作区（尺寸先封顶到工作区，再将 x/y 夹进可行区间）；
  - **用户意图尊重**：合法摆放（含跨屏与底部出屏）一律原样保留（不无谓搬动用户既有窗口）；完全出屏时回落主显示器；无保存位置时默认在主屏工作区居中，消除小屏幕上 1120×800 默认尺寸被系统居中到负 y 的边界风险。
  - **真源常数去漂移**：页签条高度 `POPUP_TABSTRIP_H = 36` 提至 `popupPlacement.ts` 导出，`WebBrowserService.ts` 顶栏主题与 WCO 高度直接复用该常数，杜绝几何判据与自绘顶栏高度脱节。
- **主窗口同病同治（`src/main/windowState.ts`）**：
  - 排查确认主窗口同为 `titleBarStyle: 'hidden'` + 40px `.drag` 标题条，原 `resolveInitialWindowBounds` 存在一模一样的「任意交集即放行」缺陷；全面接入 `ensureTopStripVisible(..., TITLEBAR_HEIGHT=40)`，实现主窗与弹出窗一套几何公理守护。
- **自动化测试与双重探针验证**：
  - **单测全矩阵（28 项全绿）**：纯几何单测 `src/main/windowPlacement.test.ts`（19 项）覆盖可抓阈值边界、负 y 拉回、下方/侧向出屏、跨屏保留、拔屏回主屏等完整分支；弹出窗适配单测 `src/main/webbrowser/popupPlacement.test.ts`（9 项）锁定 36px 契约与小屏居中封顶；渲染层测试 `src/renderer/src/components/WebBrowserPanel.popupFocus.test.tsx`（4 项）断言双按钮交互与 IPC 派发；
  - **真实窗口探针**：`scripts/probe-window-placement.mjs`（8/8 PASS）实测主窗与弹出窗负 y 真实纠偏；`scripts/probe-popup-focus.mjs`（6/6 PASS）实测最小化与隐藏后真机获得焦点；
  - **像素探针**：`scripts/probe-popup-focus-ui.mjs`（10/10 PASS）在真实编译产物 CSS 下确认暗亮两套主题图标与文字墨迹中心残差 ≤ 0.60px（满足 ≤1px 契约），按钮无换行无溢出。


## 本对话新增 / 完善的内置浏览器能力（侧栏导航折叠态图标高亮与感知气泡 · 网页加载引力星轨 · 折叠态图标高亮（2026-09-27 改版，替代原 Mac Dock 存活底点），2026-09-18 立 / 2026-09-27 改版，详见独立模块文档 [04-252-builtin-browser-rail-state-orbit-and-dock-dot.md](04-252-builtin-browser-rail-state-orbit-and-dock-dot.md)）

用户在使用内置浏览器协同开发时反馈体验痛点：当右侧面板折叠收起时，除了高敏的录制状态在侧栏图标挂红色角标外，用户对内置浏览器的后台运行状态完全处于黑盒盲区 —— 不知道网页是否仍在加载中、后台是否有存活且打开的页面、更不知道当前驻留在哪个网页上。经研判，该问题属于**折叠态下工具运行感知与背景存活指示的功能设计遗漏收口**。全面实施「**侧栏导航按钮折叠态觉醒指示与结构化感知气泡**」：

> **2026-09-27 改版（本对话）**：初版折叠态主信号是 4px 中性「Mac Dock 存活底点」（`bg-ink-faint`），真机使用反馈**太不明显**，且被加载 / 录制信号互斥压制；现已**废除底点**，折叠态改为**图标高亮（无背景色）**并与星轨 / 录制红点**并存叠加**。判定源收口为导出纯函数 `hasLoadedWebPage`（组内任一页签已真正载入网页即为真，含冻结的后台 / agent tab；空白新页不算；与页面进行状态无关）。详见 [04-252](04-252-builtin-browser-rail-state-orbit-and-dock-dot.md)。

- **动态任务态：天体引力公转星轨动效（`PlanetOrbit`）**：
  - 当内置浏览器处于网页加载态（`webView.status === 'loading'`）时，右侧栏的 Globe 地球导航按钮（`RailButton`）挂载天体引力公转星轨组件 `PlanetOrbit`（公转半径 12.5px，携带三颗错峰脉冲星芒公转绕转），与赛马电路星轨同构，赋予后台在途网页加载极富科技感与品牌辨识度的动态视觉反馈。
- **折叠态图标高亮（`glow`，2026-09-27 改版，替代原 Mac Dock 存活底点）**：
  - **判定**：`hasLoadedWebPage(webView)`（`ChatView.tsx` 导出纯函数）为真 —— 组内**任一页签**（含冻结的后台 / agent tab）的 url 是真实页面（空白新页 `''` / `about:blank` 不算），`state.url` 兜底；**不管页面进行状态**（`loading` / `ready` / `error` / `crashed` / `unresponsive` 一律算）。
  - **外观**：面板折叠时（`glow={webLoaded && !panelOpen}`）`RailButton` 只把图标点亮为 accent 色（`text-accent`），**绝不加背景色** —— 背景色（`bg-accent-soft`）保留给「面板已展开且当前 tab 就是内置浏览器」的 `active` 态，点开面板视觉连续（同一颗金色图标只多一块底）。
  - **原底点处置**：Mac Dock 4px 底点（`h-1 w-1 rounded-full bg-ink-faint`）与 `alive` 属性**已整体废除**（对比度太低、且被 orbit / badge 互斥压制），改由图标高亮承担折叠态主信号。
- **录制高敏报警态：红色脉冲角标最高优先级（`badge='record'`）**：
  - 当页面录制处于活跃状态时（`webRecording === true`），右上角红色脉冲圆点（`bg-err animate-pulse`）在 chrome 上权威可见；**2026-09-27 改版后与折叠态图标高亮并存叠加**（不再互斥压制底点），确保敏感审计信号在任何情况下均绝对权威可见。
- **结构化状态感知悬浮气泡（`webRailTip`）**：
  - 侧栏按钮悬停 Tip 彻底脱离单一静态名词「内置浏览器」，重塑为结构化信息卡片：
    - 首行标题栏展示「内置浏览器」，紧随其后依状态动态展示微徽标：加载中展示高亮金色「· 正在加载…」（`railWebLoading`）、独立窗口展示「· 独立窗口运行中」（`railWebPopped`）、多标签页展示小号灰字「({n} 个标签页)」（`railWebTabsCount`）；
    - 次行展示当前活动页面的真实标题（`webView.title`）或 URL，自适应截断省略（`max-w-[240px] truncate text-ink-soft`），使用户在无需展开面板的前提下，仅凭悬停即可秒级洞悉后台网页的完整上下文。
- **双语国际化支持（`src/renderer/src/i18n/domains/panels.ts`）**：
  - 补齐中英文词条字典：`railWebLoading`（中文「正在加载…」/ 英文「Loading…」）、`railWebTabsCount`（中文「{n} 个标签页」/ 英文「{n} tab(s)」）、`railWebPopped`（中文「独立窗口运行中」/ 英文「Running in detached window」）。
- **自动化测试与全量回归验证**：
  - 新增 `src/renderer/src/components/PlanetOrbit.test.tsx`（3/3 PASS）与 `RailButton.test.tsx`（6/6 PASS）；
  - 回归套件 `WebBrowserPanel.popupFocus.test.tsx` 与 `MdLink.test.tsx`（38/38 PASS）全绿；
  - `npm run typecheck`（Node + Web 双配置 + 516 个 hooks-guard 文件 + 906 个 check-reuse 检查）全部零警告零错误通过。
## 本对话新增 / 完善的内置浏览器能力（下载面板：工具条进度徽标 + 底部下载抽屉，2026-09-18，详见独立模块文档 [04-255-builtin-browser-download-panel.md](04-255-builtin-browser-download-panel.md)）

用户提问「内置浏览器支持下载文件吗？怎么做页面设计」暴露的能力形态：**下载能力早已具备、产品界面完全缺失** —— `ses.on('will-download')` 静默落盘 `Downloads/CyberSlots`，`done` 只写一行日志，用户点下载后界面零反馈。本轮补齐：

- **主进程真源（新增 `src/main/webbrowser/downloadStore.ts`）**：状态机（`progressing/paused/completed/cancelled/interrupted`）+ 环形缓冲（封顶 100，**超限只丢最旧终态，在途不丢**）+ `uniqueTargetPath`（重名加 base36 时间戳，不覆盖）；`will-download` 降级为事件接线，进度按 200ms 节流推明细，**计数变化才 `pushState`**；
- **路径不出主进程（安全红线）**：渲染层投影剔除 `savePath` / `wcId`，`open` / `reveal` 只传 id 由主进程查表执行，`downloadCmd` 校验会话归属拒跨会话越权，在途记录不可移除；
- **工具条下载按钮**（错误报告与放大之间）：进行中图标下缘 2px 进度条（总长未知给定宽不确定态，不假装百分比）、终态未读数字徽标（失败转红）；**刻意不随 `hasView` 禁用** —— 页面关掉后仍要能找回文件；
- **底部下载抽屉 `WebDownloadDrawer`**：**布局行而非浮层**（airspace：原生 view 恒在 HTML 之上，浮层要先藏网页）；五态行（进行中=暂停/取消、已完成=打开/文件夹、中断=重试常显 + 整行红字、取消=重试/移除）；动作未生效就地在行内给红字反馈；打开即拉快照换源 + `markRead` 清徽标；拖高记忆 `cs.webDownloadDrawerHeight`；与调试抽屉叠放时下载在上；
- **弹出窗同款分工**：只做图标 + 进度条 + 徽标 + 去向轻提示（「下载面板已在主窗「浏览器」面板打开」），抽屉本体住主窗「网页」面板（`webDownloadDrawerToggle` → `webShortcut('downloaddrawer')` 转发，不抢焦点）；
- **刻意不做**：独立下载页（无内部页协议机制 + ROI 低）、浮层气泡（点开即藏网页）、侧栏第四态（与录制红点互斥契约冲突）、保存位置设置（避免连带手机端设置投影改造）、playwright 侧下载观测（`builtinCdpBridge` 仍未实现 `Browser.setDownloadBehavior` / 下载事件）；
- **验证**：`downloadStore.test.ts` 13 例 + `WebDownloadDrawer.test.tsx` 8 例全绿；全量 `vitest` 除既有的 `resolveClaude.test` 本机 settings 映射漂移外全绿；`npm run typecheck`（含 `hooks-guard` 540 文件 / `check-reuse` 951 文件）零错误。

## 调试抽屉网络列表「接口名」去 host（2026-09-18）

用户对着双屏实拍提出：调试抽屉（「数据板」）网络列表每行都渲染完整 URL，`http://localhost:4511` 这段 origin 在整列里逐行重复、把真正有区别的接口路径挤到截断；右侧 Chrome DevTools Network 的 Name 列只显示接口名而不带 host ——「数据板的接口名，无需显示 host 了吧？右侧 chrome 的逻辑？」。收口为「同源去 host、跨域留前缀」：

- **接口名 = 去掉 origin 的 path + query**（`WebDebugDrawer.tsx` 新增纯函数 `netRowLabel`）：同源请求行直接渲染 `/aiApiPrefix/api/v1/sessions/<uuid>/messages?page=1&size=50`。**刻意不照抄 Chrome 的「只留末段」口径** —— 本工程 REST 路径末尾多是 uuid（`.../messages/9ca3cbf5-…`），只留末段会让整列退化成一堆裸 uuid，反而更不可读；Chrome 那套之所以成立是因为它的 Path 列可另开、且多为静态文件名。
- **跨域请求补暗色 host 前缀**（`text-ink-faint`）：同页混着 CDN / 第三方接口时，去掉 host 会让两个域名下的同名接口（两边都有 `/lib/chunk.js`）在列表里无法分辨；页面 origin 未知（刚打开、主进程还没推状态）时按同源处理，避免整列都挂上前缀。
- **协议口径**：只认 http(s) 与 ws(s)（WebSocket 同样进网络列表，同样去 host —— 它的 `URL.origin` 恒为 `'null'`，跨域只能比 host）；`about:` / `data:` / `blob:` / `file:` 与解析失败原样显示，不误剥；`/` 根路径回落 host（对齐 Chrome 对文档请求的命名）；页面 origin 未知（还没推状态、或 opaque origin 的 about:blank 页）按同源处理，宁可少前缀也不误剥。
- **完整 URL 不丢**：行内悬停 Tip 恒为完整 URL（`onlyOverflow` 口径不变），详情页顶栏与发 agent 的 Network 报告照旧用全量 —— agent 需要绝对地址才能复现请求。搜索框也仍按完整 URL 过滤。
- **验证**：新增 `WebDebugDrawer.test.tsx` 7 例（同源去 host / 跨域挂前缀 / 根路径回落 host / 非 http(s) 原样 / origin 未知按同源 / opaque origin 按同源 / ws 去 host 与跨 host 挂前缀）全绿；`npm run typecheck:web`（含 `hooks-guard` / `check-reuse`）零错误。落地当时工作区有另一会话在并发改 30+ 文件，全量跑会是中途态不具判定力，收尾后复跑：全量 `vitest` 3736 passed，报告失败 6 例均与本改动无关 —— 工作区并发会话的在途改动 5 例（压缩水位线：`ClaudeAdapter` ×4 / `OmpAdapter` ×1）+ 本机 settings 映射漂移 1 例（`resolveClaude`）。

## 调试抽屉网络明细「同 id 增量更新丢失」修复（2026-09-18）

用户提问「network 卡里能正确展示 websocket 和它的明细吗？」引出的实测结论：**采集侧一直是完整的，展示侧把更新丢了**。

- **采集侧（主进程 `WebBrowserService.ts`，无需改动）**：WebSocket 走 `webSocketCreated`（建 `type=WebSocket`、`method=WS` 条目）→ `webSocketWillSendHandshakeRequest`（请求头）→ `webSocketHandshakeResponseReceived`（状态码 101 + 响应头）→ `webSocketFrameSent` / `webSocketFrameReceived`（`[sent|received] opcode=N size=NB` + 完整载荷追加进 `body`，单条目 `STREAM_BODY_MAX` 2MB、超限丢最旧保最新）；SSE 走 `eventSourceMessageReceived`（`SSE <name>` + data）；HTTP 一侧由 `responseReceived` 补状态码/响应头、`loadingFinished` 补 postData/响应体。
- **缺陷（本次修复）**：渲染层 `mergeById` 是「按 id 去重追加」——那是 Console 的语义（一行一个自增 id，只增不改）；而主进程对**同一条请求会多次推同一个 id**（上面每一步都是一次推送）。于是抽屉打开后新产生的请求：行上状态永远停在 `…`、明细永远空白；**WebSocket 最惨** —— 它的状态码、握手头、全部帧只走这条路进场，最终只剩一行 `WS …`，点进去没有任何帧与握手信息。只有重新打开抽屉 / 切 tab 触发全量快照，才看到那一刻的完整数据（这解释了为何长期无人报：抽屉多用于「事后打开看刚才发生了什么」，而快照恰好是全量的）。
- **修复**：网络条目改用新增的 `upsertById`（同 id 覆盖）。覆盖时**保持原插入位置**（行按起始时间排序，更新不跳行，与 Chrome 一致）；封顶仍 100、超限丢最旧，与主进程环形缓冲同序同口径。每次有数据的 flush 都会重建数组 —— 条目经 IPC 结构化克隆进来恒是新引用，不存在「内容没变就不用换」的快速路径（对抗评审指出：初版注释把这条不可达路径说成「避免每拍重渲染」，已按事实改口径）；300ms 节流 + 封顶 100 条，这点拷贝可忽略。Console 继续用 `mergeById`（其 id 天然唯一，只增不改）。
- **验证**：`WebDebugDrawer.test.tsx` 新增 4 例（WS 握手状态 + 帧落到行与详情 / HTTP 同 id 覆盖状态码与响应体 / 覆盖不改变行序 / 封顶 100 时第 101 条顶掉最旧且中间条目覆盖不挪位），与既有 7 例共 11 例全绿；修复前前 3 例的 WS、HTTP 断言实测为红（临时探针复现后再修）。
- **帧格式细节**：见下节（同日已做）。

## WebSocket 帧可读化与关闭 / 错误行（2026-09-18）

承接上一节「明细终于能显示了」，这一步解决「显示得像不像人话」。修好更新链路后，WS 的「流」tab 里是长这样的：

```
[sent]     opcode=1 size=23B
[received] opcode=2 size=1024B
SGVsbG8gd29ybGQ…
```

三个问题：`opcode` 是 CDP 的数字（得背 1=文本 / 2=二进制 / 8=关闭 / 9=ping / 10=pong）；二进制载荷是 CDP 交付的 base64，且 **size 按 base64 文本长度算，比真实载荷虚高 4/3**；连接什么时候断的、关闭码是多少、帧有没有出错，全都没有落点。

- **新增纯模块 `src/main/webbrowser/wsFrameFormat.ts`**：采集侧只负责「拼一行塞进 `body`」，格式规则全在纯函数里（便于单测锁行为，也避免格式逻辑散回服务类）。口径对齐 Chrome DevTools 的 Messages/Frames 面板：
  - 帧类型用 `Text` / `Binary` / `Ping` / `Pong` / `Close` / `Continuation` 标签（未识别回退 `opcode=N`）；二进制载荷（Binary / Ping / Pong）按**解码后**字节数报大小并标注 `(base64)` —— 不假装是原文，也不虚高；空载荷不补空行（Ping 常态）；
  - **Close 帧**载荷是「2 字节大端状态码 + UTF-8 原因」，解码成 `[received] Close code=1000 normal closure`（载荷不足 2 字节只报 `Close`，对应 1005），不再倾倒 base64；
  - 大小与时长复用 `shared/format` 的 `fmtBytes` / `fmtSeconds`（关闭行形如 `[closed] connection closed after 12.3s`）。
- **接上两个此前漏掉的 CDP 事件**：`Network.webSocketFrameError` → `[frame error] <原因>`；`Network.webSocketClosed` → 关闭行。**注意该事件本身只给 requestId/timestamp**，不含关闭码 —— 关闭码在 Close 帧里、已由上一行呈现，两边分工与 Chrome 一致。
- **刻意不动 status/error**：帧错误不把行标红、不进「仅失败」计数 —— `error` 字段是**连接级失败**（`loadingFailed`）的口径；帧错误对齐 Chrome，行仍显示 101，错误只在「流」里呈现。
- **验证**：新增 `wsFrameFormat.test.ts` 8 例（文本帧按 UTF-8 字节数与二进制按解码后字节数并标 base64 / Ping-Pong-Continuation 空载荷单行 / Close 解码含无原因与空载荷 / 未识别 opcode / 关闭行时长 / 错误行）；`npm run typecheck:node` 零错误；`src/main/webbrowser` 全量 101 例绿（连同 `WebDebugDrawer.test.tsx` 12 例共 113 例）。

## 调试抽屉网络类型筛选行（Chrome 同款 chip 行 · 空间账驱动的重排，2026-09-18）

用户问：「network 面板怎么设计一个子类别筛选呢？空间有限，怎么设计」——「子类别」指的是 Chrome Network 顶部那排类型筛选（All / Fetch-XHR / Doc / CSS / JS / Font / Img / Media / WS / Other）。**空间账是这次设计的出发点**：

- **横向是唯一的「宽度」稀缺轴**（抽屉高度可拖 180–600px）：头部行原先除搜索框外**全部 `shrink-0`**（3 个 tab 胶囊 + 清除 + 全选 + 保留日志 + 类型下拉 + 仅失败 + DOM 拾取 + 发送 ≈ **590px**），而右侧面板通常只有 380–560px —— 也就是说**搜索框早就被挤到接近 0**。在这一行里再加一级筛选，只会把搜索彻底挤没。**注：当时的「纵向不稀缺」判断后来被证伪** —— 抽屉高度是固定偏好，见下方「抽屉高度防溢出」条。
- **收口**：低频控件（**仅失败 / 保留日志 / 全选**，后又加入**隐藏 CORS 预检**）收进头部行新增的「⋯」菜单（当时是行内面板，2026-09-23 改为**抽屉内浮层菜单**，见下条）；类型筛选升格为**独占第二行的 chip 行**（Chrome 经典形态）。头部常驻宽度减到 ≈330px，搜索框拿回宽度；窄面板（<460px）下发送按钮自动收成「图标 + 数字」，再让出 ≈50px。
- **类型 chip 行**：`全部` + 10 个类型，与 Chrome 同序（Fetch/XHR、Doc、CSS、JS、Font、Img、Media、WS、Other），外加本工程**自有桶 SSE**；**不做 Wasm**（CDP 的 ResourceType 里没有 Wasm，要靠 mime 嗅探，成本与收益不成比例），Manifest / TextTrack / Ping 等冷门类型统一归 `other`。**多选 = 同维度 OR；空集 = 不筛** —— 选空而非"默认全选"是为了让**新出现的类型自动可见**，不被历史勾选静默挡在门外。每个 chip 右侧灰字是该类型条数，**按未筛选的全量算**（与 tab 上的失败角标同口径，否则一筛数字全变 0，读不出列表构成）。选择落 `cs.webDebugTypes` 记忆。
- **「更多」是抽屉内浮层菜单（2026-09-23 定型，取代此前的行内布局行）**：抽屉总高由偏好固定（180–600px），**行内面板多一行就是从列表可视区里挖走一行**，而这几个开关一开就长期常驻，等于长期占着列表高度。改为浮层后开菜单不引起任何布局位移。**浮层不越抽屉矩形**（菜单紧贴头部行下方、右缘对齐 —— 2026-11-30 起改为**左缘锚定触发钮**且只在窄抽屉出现，见末节「调试抽屉双行工具栏重排」）—— 既不伸进原生 WebContentsView 区（airspace），也就不需要 `useAirspaceMenu` 那套「打开时藏网页」；关掉时间时**不覆盖网页区**（那里的点击归原生 view，菜单在那里本就点不到）。点击抽屉内空白处 / Esc / 再点 ⋯ 关闭。Esc 在**发送提示词弹窗开着时不接管**（否则 Esc 会关掉弹窗底下那一层、而弹窗本身毫无反应；DOM 拾取确认卡已于 2026-11-30 随拾取能力并入页面批注而下线）。菜单内「仅失败 / 隐藏 CORS 预检」生效时在 ⋯ 右上角点一颗黄点，**且只在网络 tab 亮** —— 这些开关只作用于网络列表，在别的 tab 亮着既误导又无处可关（对抗评审指出后收口）；类型 chip 行常驻可见、自带高亮，不用黄点复述。
- **溢出横滚 + 两端渐隐**：复用 `FadeScroll axis="x"`（`useEdgeFade`；非 mask-image —— mask 会丢小字号 ClearType）。顺带把 `useEdgeFade` 的 `ResizeObserver` 缺失守卫补上（`Tip` / `HtmlPreviewZoom` 早有此守卫，这里漏了，jsdom 下会直接崩）。
- **纯模块 `src/renderer/src/components/webDebugNetFilter.ts`**：`NET_BUCKETS` / `netBucketOf` / `matchesNetBuckets` / `netBucketCounts`。顺带修掉旧兜底的一个漏：`(^|\/)css([?]|$)` 只认 `/css?family=` 这类 CSS API 路径，`.css` 文件反而漏成 `other`，现补 `\.css([?#]|$)`，并把 `.js` 那条也补上 `#`（两条口径对齐，避免后人抄错）。
- **抽屉高度防溢出（`useDrawerMaxHeight.ts`，2026-09-23 实测定位「网络数据超出屏幕、滚动也滚不到最底」的根因）**：抽屉高度是 localStorage 偏好（上限 600），而它插在网页面板底部、又在 `DockReveal` 的 `overflow-clip` 内。flex 先压 flex-1 的网页区（**可压到 0**），仍放不下的部分被外层**裁掉** —— 抽屉根被切，内部 `overflow-y-auto` 却仍按抽屉自身高度滚动，落在可视区之外的那段列表**永远滚不出来**（缺陷量 = 面板头部 + 抽屉高 − 面板高，与面板高强相关）。收敛：按「面板高 − 固定兄弟行 − 网页区保底 `DRAWER_MIN_PAGE_H = 120`」夹紧渲染高度。**上界只由不随抽屉高度变化的量推导** —— 若把 flex-1 网页的实际高度当输入，会与抽屉形成自我引用的收缩死循环。与底部下载抽屉**共用同一份数学**（`src/renderer/src/hooks/useDrawerMaxHeight.ts`，禁止各写一份）；拖动基准取渲染高（被夹紧时 = 实际高度，手柄不偏）。
- **验证**：`webDebugNetFilter.test.ts` 12 例 + `WebDebugDrawer.test.tsx` 31 例（含「菜单不占任何列表高度（浮层而非布局行）」「点抽屉空白处关闭」「黄点覆盖菜单内全部生效过滤」等新增用例，并显式清理 `cs.webDebugTypes` / `cs.webDebugHidePreflight` 两个 localStorage 记忆键防用例间污染）+ `useDrawerMaxHeight.test.ts` 5 例；真实 Chromium 探针 `scripts/_dbgdrawer-probe.cjs`（esbuild 打包真实组件 + 真实编译产物 CSS + 400 条真实数据，覆盖最大化 dock / 弹出窗 / 窄到面板下限三档）**42 项断言全通**，且**改坏实现即精准转红**（不夹紧 → 抽屉被裁、最后一行不可达；菜单塞回正常流 → 行数断言失败）；`npm run typecheck:web`（含 `hooks-guard` / `check-reuse` / `ui-guard`）零错误。

## 网络身份 UA 包装标记剥离与内外单一真源对齐（2026-09-22）

用户使用内置浏览器访问 DeepSeek、大模型站点或部分安全要求较高的 Web 应用时，页面直接弹出安全警告或拦截横幅（提示“当前浏览器不受支持”或判定为自动化环境）。

- **业务背景与拦截痛点**：
  经网络抓包分析与真机探针确认，Electron 默认生成的 User-Agent 字符串会随 Chromium 版本暴露 `<AppName>/<ver>`（`CyberSlots/0.1.0`）及 `Electron/<ver>`（`Electron/33.2.1`）等封装标记（Wrapper Tokens）。许多现代 Web 站点内置严格的客户端检测或安全反自动化策略，一旦在 UA 中匹配到 `Electron` 标识便直接实施拦截阻断。
- **设计决策：只剥离封装标记，绝不伪造能力（`stripWrapperTokens`）**：
  - **核心原则**：纯函数模块 `src/main/webbrowser/userAgent.ts` 实现 `stripWrapperTokens(base, appName)`，严格通过正则过滤只移除 `<AppName>/<ver>` 与 `Electron/<ver>`，完整保留底层的 Chromium 内核版本、系统架构（Windows/macOS/Linux）、AppleWebKit、Safari 等真实浏览器身份标识；
  - **红线与防御性设计**：严格坚持“只剥不伪造”底线，绝不伪造不存在的客户端特性（例如不强行伪造 `Google Chrome` 的 Client Hints brands 或伪造 Widevine DRM 支持）。一旦站点依赖这些能力，强行伪造只会引发不可预期的深层白屏或脚本崩溃，更优雅的方案是保持真实特征并在必要时引导系统浏览器。
- **页面出口与 Agent 桥单一真源对齐（消除身份分裂）**：
  - **页面出口统一拦截**：`WebBrowserService.ts` 新增公开方法 `browserUserAgent()`，在 `sessionFor(partition)` 处对 Session 实施全局拦截设置：`ses.setUserAgent(this.browserUserAgent())`。由于所有 WebContentsView 及 SSO 客窗均由该 `sessionFor` 获取 Session，且执行时序严格遵循“先设置 Session UA 再实例化 WebContents”，保证所有新开页面、弹窗客窗 100% 生效；
  - **Agent 桥（CDP Bridge）同源透传**：`BuiltinBridgeBackend` 接口补充 `userAgent(): string` 契约，`WebBridgeBackend` 转发 `webBrowser.browserUserAgent()`；`BuiltinCdpBridge` 彻底废弃原本手写硬编码拼接 Chromium UA 的旧逻辑，其 `versionPayload(ua)` 在响应 `Browser.getVersion` CDP 调用时直接使用与页面一致的同一 UA 字符串，杜绝 Playwright 客户端与页面运行环境因 UA 漂移产生分档不一致。
- **实测与无回归验证（探针 `scripts/_ua-probe.cjs`）**：
  - 实测验证 `session.setUserAgent(ua)`（省略第二参 `acceptLanguages`）**不会清空** `navigator.languages`，中文/英文多语言首选配置（如 `['zh-CN', 'en-US', 'zh-Hans-CN']`）完好无损，零多语言回归；
  - 探针验证新 WebContents 初始化后 UA 即为纯净的 Chromium 身份（无 `Electron`、无 `CyberSlots`）；
  - `userAgent.test.ts` 9 例纯函数单元测试全通；`builtinCdpBridge.test.ts` 握手测试断言验证 `Browser.getVersion` 身份与 backend 完全同构。

## 内置浏览器发送入口统一贴图与报错复核层（2026-09-27）

- **统一粘贴管线**：渲染层共享 `usePasteImages` + `PastedImageTray`（图片识别 → `attachmentSaveTemp` 落 `userData/pasted` → objectURL 预览 → 托盘可见才进附件，卸载/移除回收预览）；各入口不再各写一份粘贴落盘逻辑。
- **入口覆盖**：
  - **页面批注卡片**：注入层 `onPasteImage`（单卡 ≤4 张 / 单张 ≤6MB / base64 总量 ≤12M 字符），提交时图片随批注载荷回主进程二次校验并落盘，挂到 `WebAnnotation.pastedPaths`；
  - **外部窗口批注**：编辑浮层底部托盘，发送时经 `extraAttachmentPaths` 进入附件序（各框裁剪图 → 整窗截图 → 粘贴图）；
  - **调试抽屉**：提示词输入框（console / network / storage）挂独立托盘，随发送管线作为附件发送（DOM 拾取确认卡于 2026-11-30 随拾取能力并入页面批注而下线）；
  - **报错复核层**：见下条；
  - **录制复核层**：见 [04-219](04-219-page-action-recording.md) §5.1，粘贴图与意图文字一起交付或非破坏性追加进 Composer。
- **报错复核层（`WebErrorReportReview.tsx`）**：一键报错不再直发，先经 `webErrorReport` 拉取 console / network 错误快照，展示计数与 URL；textarea 支持补充说明与 Ctrl+V 贴图，确认后调用 `sendWebErrorReport(sessionId, { note, attachments })` 过脱敏闸，闸上取消返回 false 保留弹层与草稿，忙碌时连同附件入队。弹出窗错误按钮经 `webErrorReportRequests` 请求通道回主窗「网页」面板消费（网页保持弹出，不回嵌）；主进程只保留弹出窗到主窗的转发，发送链路唯一收口在渲染层复核层。
- **非破坏性追加去重**：录制复核「放入输入框」的文字与粘贴图经 `composerAppends` 追加到 Composer 现有草稿；粘贴图不写入录制选区的 `attachmentPaths`，避免发送时重复上送。
- **验证**：定向 5 套件 43 例全绿（`WebErrorReportReview.test.tsx` 2 / `WebDebugDrawer.test.tsx` 31 / `WebBrowserPanel.popupFocus.test.tsx` 5 / `usePasteImages.test.tsx` 3 / `chatStore.webRecordingDelivery.test.ts` 2）；`hooks-guard` 642 文件 / `ui-guard`（原生 title 62 ≤ 基线 62；U2 / U3 均 0）/ `check-reuse` 1211 文件通过。

## 报错复核弹窗形态收口（2026-10-29 · 契约 289）

- **用户诉求**：附「反馈报错给 Agent」弹窗截图报障「这个背景蒙层太丑了……并且该弹窗不要上下两条分隔线」。
- **根因（功能设计遗漏）**：复核层遮罩硬编码 `bg-black/30`（30% 纯黑、零模糊），叠加米白画布呈水泥灰泥浆色；顶栏 `border-b` 与操作栏 `border-t` 两条实体硬线不在任何设计规约内。
- **改法**：
  - 遮罩 `bg-black/30` → `.modal-backdrop`（浅色 10% 微黑 + 4px 柔和模糊，暗色 45% + 4px 模糊；保留底色暖相光感，根除水泥灰污浊）；
  - **顶栏与操作栏各移除一条分隔线**（`border-b` / `border-t`），边界改由卡片自身 `border border-line` + `shadow-2xl` 承担；
  - 卡片圆角 `rounded-xl` → `rounded-2xl`；
  - 右上角关闭钮由方块 `rounded p-1` 改为 1:1 正圆圆钮 `h-7 w-7 rounded-full` + `active:scale-95`（契约 234）；
  - 留白重排：顶栏 `px-4 pt-3.5 pb-2`、正文 `px-4 py-2`、操作栏 `px-4 pb-3.5 pt-2`。
- **同源清零**：本次同步排查并清零浏览器侧其余 6 处硬编码 `bg-black/30` 弹窗遮罩（`WebDebugDrawer` 2 处 / `WebAcceptCompareDialog` / `WebPermissionDialog` / `WebSendConfirmDialog` / `WebExternalAnnotateDialog`），以及调度设置与工作区 5 处（`cron/RunDetailModal` / `cron/SessionPickerModal` / `SettingsExtensions` / `workspace/FilePreview` / `workspace/FileTree`），逐处清单见 [04-299](04-299-light-mode-active-session-contrast-and-modal-backdrop.md) §⑧。
- **回归锚点**：`WebErrorReportReview.test.tsx` 新增契约用例，断言遮罩含 `modal-backdrop` 且不含 `bg-black/`、顶栏无 `border-b`、操作栏无 `border-t`、关闭钮含 `rounded-full`；`ui-guard` 规则 `U8` 以 AST 零容忍扫描焊死全部清零点。
- **验证**：定向 `WebErrorReportReview.test.tsx` 3 例全绿；`node scripts/ui-guard.mjs` U8 全绿；`tsc -p tsconfig.web.json` 与 hooks / airspace / check-reuse 守卫通过；按契约 417 **未跑全量**。**待用户实测**：点报错按钮唤出复核层，背景呈清透柔和微毛玻璃、顶栏与操作栏无横向硬线、关闭钮为正圆钮。


## 空状态快捷 URL 列表宽度放宽与截断 Tooltip 契约加固（2026-09-28）

用户附实拍截图反馈「这url放宽点，都显示不全」（空状态下多级子路径、OAuth 认证域、内网端口服务等长 URL 均在路径部分被截断成省略号）。

- **根因分析与设计判据（功能设计遗漏收口）**：原空状态快捷 URL 容器生硬写死 `max-w-[280px]`（约仅可容纳 35 个半角字符），而上方的提示文案在宽屏下展开至 560px 以上；同时未按全应用悬浮提示规范（契约 Tooltip 规范）配置文本截断 Tooltip，导致用户在宽面板下无法完整识别各 URL，且发生截断时无法通过悬停获悉完整目标。
- **宽度上限放宽至 640px（`max-w-[640px]`）**：
  - 容器上限从 280px 提升至 640px（原先 2.3 倍），在 12px 字体下可舒展容纳约 90 个半角字符，企业内网系统常见的多级子路径与参数 URL（如 CI/CD 任务节点、OAuth 认证域、端口集成服务等）均能直接完整展示；
  - 保持 `w-full` 与外层 `px-6` 弹性响应式结构：在窄侧栏或小窗口下自适应贴合视口（不溢出贴边），在宽屏及放大面板下舒展居中，与上方提示文案视觉对称。
- **截断 Tooltip 契约加固（`onlyOverflow`）**：
  - 每个 URL 按钮外层包裹 `<Tip content={p.url} onlyOverflow maxWidth={640} side="bottom">`，按钮配置 `w-full truncate`；
  - 严格恪守 Tooltip 规范：文本未截断时静默不弹窗，仅在极端长 URL 或面板被极度收窄发生截断时，悬停自动浮现完整 URL 且支持多行宽幅展示。
- **自动化测试验证**：
  - 单元测试 `src/renderer/src/components/WebBrowserPanel.popupFocus.test.tsx` 补齐空状态 URL 列表渲染与样式断言（验证 `max-w-[640px]` 容器与 `w-full truncate` 类名）；
  - `WebBrowserPanel.popupFocus.test.tsx` 5/5 全绿，`npm run typecheck`（Node + Web 双配置）零警告零错误通过。


## 调试抽屉提示词弹窗布局防溢出与弹性内滚（2026-09-28）

用户附实拍照片反馈「内置浏览器network数据发送时的输入框，粘贴图片后发送按钮超出下边缘了」（勾选条目点发送打开提示词弹窗，粘贴图片后底部的取消与发送按钮被推出抽屉下边缘截断一半）。

- **根因分析与设计判据（功能设计遗漏收口）**：
  1. 调试抽屉 `WebDebugDrawer` 属于网页面板底部固定高度布局行（高度由 `drawerHeight` 决定，默认 260px，最小 180px）；其内部的发送提示词弹窗 `composeOpen` 遮罩层使用 `absolute inset-0 flex items-center justify-center` 锚定在抽屉内部；
  2. 弹窗卡片未声明 `max-h-full` 与 `overflow-hidden`，输入框写死固定高 `h-24`（96px）；一旦用户粘贴图片，下方插入 40px+ 缩略图托盘，导致弹窗总高膨胀超过 236px；在 `items-center`（垂直居中）作用下两头外挤，底部的「取消」与「发送给 Agent」按钮直接掉出了抽屉下边缘被截断。
- **收口方案**：
  1. **遮罩内缩与卡片最大高度锁定**：遮罩层增加 `p-2` 内边距，弹窗卡片增加 `max-h-full overflow-hidden`，将卡片最大高度严格限制在抽屉可用空间内（最高不超过 `calc(100% - 16px)`），物理阻断上下溢出；
  2. **标题与底栏 `shrink-0` 锁定常驻**：顶部标题与底栏操作区声明 `shrink-0`，确保无论内容或图片多少，取消与发送按钮恒定留在视口内 100% 可见；
  3. **中间编辑区弹性内滚与输入框紧凑自适应**：输入框由写死的 `h-24`（96px）优化为紧凑自适应 `h-16 min-h-[48px] shrink-0`（64px，足够容纳 2~3 行提示词，高度释放 32px）；将 `textarea` 与 `PastedImageTray` 包裹在 `min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pr-0.5` 容器中，多图或长文时在内部平滑滚动，绝不撑大卡片；
  4. **DOM 拾取确认卡（`pickResult`）同构优化**：遮罩层同步补齐 `p-2`，卡片补齐 `max-h-full`，输入框优化为 `h-16 min-h-[44px]`，避免在极矮抽屉下同样发生截断。
- **契约与自动化测试验证**：
  - 在 `AGENTS.md` 沉淀第 233 条契约「内置浏览器调试抽屉模态弹窗视口防溢出契约（强制）」；
  - 单元测试 `src/renderer/src/components/WebDebugDrawer.test.tsx` 新增提示词弹窗 `p-2`、`max-h-full`、`shrink-0` 及内容弹性内滚保护用例，12 项测试全部通过；
  - `npm run typecheck`（Node + Web 双配置）与 hooks-guard / check-reuse 守卫零错误通过。
[→ 返回总览](../index.md)

## 本地文件导航闸门迁移 `will-navigate` 新事件形态（2026-10-02 · Electron 44 升级）

**背景与判据（纯代码 bug 的**预防性**收口，非功能设计遗漏）**：Electron 35 起 `will-navigate` 改推 `Event<WebContentsWillNavigateEventParams>`（`details.url`），旧的位置参数 `(event, url, isInPlace, isMainFrame)` 已标 `@deprecated`。这与同批的 `console-message` 是**同一类**变更 —— 而本轮 Electron 33 → 44 升级只迁移了 `console-message`，漏掉了 `will-navigate`。

**为什么必须提前收敛（而非等它坏）**：旧参数当下仍被填充，故不会抛错、也不会告警刷屏；但一旦上游移除位置参数，`url` 会变 `undefined`，`blockFileNavigation` 将**静默失效** —— 不再拦 `file:` 导航，且**不报任何错**。本地文件闸门是四路拦截中的一路（`loadTabUrl` / `will-navigate` / `setWindowOpenHandler` / SSO 客窗），静默失效意味着页面内 `<a href="file://…">` 与 `window.location` 可绕过闸门。

**落地实现（`src/main/webbrowser/WebBrowserService.ts`，两处）**：

- 内置 tab：`wc.on('will-navigate', (details) => { if (this.blockFileNavigation(g, details.url, tab)) details.preventDefault(); })`
- SSO 客窗：`gwc.on('will-navigate', (details) => { if (this.blockFileNavigation(g, details.url)) details.preventDefault(); })`

两处均加了注释说明「与 `console-message` 同批迁移」及静默失效的机理，防止后续被误改回旧形态。

**验证**：隔离 Electron 44.5.1 探针实测新形态可用 —— `details.url` 有值（`file:///…/b.html`）、`typeof details.preventDefault === 'function'`，且 `preventDefault()` 确实拦住了导航（`finalUrl` 仍停在 `a.html`，`blocked: true`）。

## 内置浏览器页面右键原生菜单（2026-10-18 · 契约 415）

**背景与判据（功能设计遗漏补齐）**：用户反馈内置浏览器里按右键没有任何反应。根因不在实现 bug：内置浏览器页面内容是 Electron `WebContentsView`，Electron **不自带**页面右键菜单（与 Chrome 浏览器不同），宿主必须自行监听 `webContents` 的 `context-menu` 事件并 `Menu.popup()`；此前内置浏览器只规划了工具栏 / 批注 / 调试 / 录制等交互，漏掉了页面右键菜单这一常规浏览器基础能力。

**落地实现**：

- **纯函数分流真源（`src/main/webbrowser/webContextMenu.ts`）**：`buildWebContextMenuEntries(input)` 接收 params 快照（linkURL / mediaType / srcURL / hasImageContents / isEditable / hasSelection / editFlags / canGoBack / canGoForward / canOpenInTab），输出声明式条目数组（`{ action, zh, en, enabled }` 或 `'separator'`），零 Electron 依赖、可单测。五形态分流：
  - 链接组：在新页签打开链接 / 在系统浏览器打开 / 复制链接地址（打开类仅 http(s) 可用，复制不受协议限制）；
  - 媒体组：图片 / 视频 / 音频名词随类型切换（在新页签打开图片 / 图片另存为… / 复制图片 / 复制图片地址），blob: 等非 http(s) 源不出「新页签打开」，另存与复制保留；图链接时链接组与媒体组并存；
  - 可编辑组：撤销 / 重做 | 剪切 / 复制 / 粘贴 | 全选，按 `editFlags` 置灰不隐藏（位置稳定形成肌肉记忆）；
  - 选中文本组：复制 / 全选（仅非可编辑态，可编辑态由编辑组覆盖）；
  - 页面兜底组：后退 / 前进 / 重新加载（仅在什么都没命中时出现，按 `navigationHistory` 置灰），末尾恒定「检查」；导航措辞与渲染层工具栏同源（后退 / 前进 / 重新加载）。
- **原生菜单接线（`src/main/webbrowser/WebBrowserService.ts`）**：`wireWebContents` 单点挂 `context-menu` —— 嵌入视图与弹出窗共用同一 `WebContentsView`，换宿主自动生效；`Menu.popup` 走原生菜单避开 WCV airspace（渲染层 HTML 菜单会被页面画面盖住，与 `devtoolsModeMenu` 同一约束），宿主窗口跟随 view 当前宿主。动作执行映射全部走显式 `wc.*` 方法（`cut/copy/paste/selectAll/undo/redo/copyImageAt/downloadURL/navigationHistory`），**不用 Menu role**（主窗 / 嵌入 view / 弹出窗多 webContents 并存，role 按焦点派发有歧义）；「另存为」自动进既有 `will-download → trackDownload` 下载管道；「检查」在 DevTools 未开时先 `openDevTools` 再等 `devtools-opened` 落点 `inspectElement`。链接 / 媒体地址可能携带 SSO token，菜单日志只记动作摘要；导航链路的 URL 落盘脱敏见下节（2026-10-19 端到端收口）。

**与既有模式的优先级（无需额外判据）**：页面 `preventDefault(contextmenu)` 时 Chromium 不上报 `context-menu` 事件 —— Google Docs 等网页自定义右键菜单天然优先；批注 / 元素拾取模式的注入层 `block`（`preventDefault`）同理压住原生菜单；录制模式按契约 151 不拦 `contextmenu`，原生菜单正常可用且不污染录制流。

**契约与验证**：`docs/agents/browser-computer.md` 沉淀契约 415（`AGENTS.md` 索引经 `agents-md.mjs sync` 同步）；新增 `webContextMenu.test.ts` 12 例全绿（逐形态条目序列、enabled 映射、组间单分隔符、文案 zh/en 完备、图链接并存、blob 降级）；`src/main/webbrowser/` 套件 16 文件 288 例无回归；`npm run typecheck`（node / web / mobile + 全部门禁）通过；`npm run lint` 本文件零违规。**待用户实测**：嵌入视图与弹出窗分别右键链接 / 图片 / 输入框 / 选中文本 / 空白页，确认菜单形态与置灰状态；Google Docs 类网页右键仍出网页自定义菜单；批注模式右键无原生菜单。

## 内置浏览器右键菜单端到端收口（2026-10-19 · 契约 415 修订）

**背景与判据（功能设计遗漏补齐 + 工程质量收口）**：2026-10-18 右键菜单落地后，收尾审核发现两处「承诺只落在局部」的缺口：① 菜单自身只记动作摘要，但「在新页签打开」复用 `newTab → loadTabUrl → did-finish-load` 与 `window.open` 既有导航链，下游 `web.tab` / `web.nav` / `web.pop` 仍原样落完整 URL（可能携带 SSO token），契约 415 的「地址绝不进日志」并未端到端成立；② 动作执行是 17 个 case 的 `switch`，测试只能静态断言 `case 'X':` 存在，把 `paste` 写成 `wc.copy()`、`back` 写成 `goForward()` 时 20 例仍全绿，属「动作映射只规划了能跑通、未规划可失败验证」。

**落地实现**：

- **导航日志端到端脱敏（`src/main/webbrowser/WebBrowserService.ts`）**：9 处 URL 日志统一过数据出口真源 `redactUrlForTool`（`src/main/browser/policy.ts`）：敏感 query（token / auth / secret…）打码为 `***`、hash 剥除、非 http(s) 原样；覆盖 `group created` / `tab created` / `tab recreated after crash` / `loadURL` / `loadURL rejected` / `did-finish-load` / `window.open` 三分支。非敏感 query 保留，不牺牲导航可观测性。
- **动作映射纯函数化与依赖注入（`src/main/webbrowser/webContextMenu.ts` / `WebBrowserService.ts`）**：17 动作收敛为 `Record<WebContextMenuAction, Handler>` 全量动作表 + `executeWebContextMenuAction(action, target, params, effects)`；target 为 webContents 鸭子类型、effects 为宿主副作用（新页签 / 系统浏览器 / 剪贴板 / DevTools 模式 / 状态标记 / 日志），模块保持零 Electron 依赖；service 侧只剩四条存活守卫（销毁 / 组注册表身份 / tab 归属 / view 指针）与 6 个 effects 闭包，旧 `switch` 整块删除，行为、实参、副作用顺序逐项对齐。
- **可失败验证（`src/main/webbrowser/webContextMenu.test.ts`）**：20 → 49 例，覆盖 17 动作「通道 + 方法名 + 实参 + 顺序」完整矩阵、inspect 三专项、AST 正向守卫（listener 唯一调用 / click 5 实参 / params 投影 10 字段 / 执行注入唯一性 / 存活守卫 / effects 闭包 / 零 Electron 依赖）与导航日志脱敏守卫（简写 / 引号 / 计算属性名 / 元素访问归一化）。对抗审核确认并修复 4 条守卫缺口（引号键绕过、投影无守卫、listener 唯一性未断言、effects 文本比对折叠字面量空白）。

**契约与验证**：`docs/agents/browser-computer.md` 契约 415 同步为「条目分流 + 动作执行映射双真源、service 只做快照 / 存活守卫 / effects 接线」并补端到端脱敏判据；`npx vitest run src/main/webbrowser/` 16 文件 325 例全绿；`npm run typecheck`（node / web / mobile + 全部门禁）exit 0；三文件 oxlint 0 违规；变异自检（动作错配 / 引号键裸透传 / 投影字段错接 / listener 多调）均按预期转红后逐字节还原。未跑全量（契约 417）。**待用户实测**：重启后右键各形态菜单行为不变；含 token 的链接经「在新页签打开」后，日志中该参数应为 `***`。

## 地址栏手动输入裸本地路径（2026-10-19 · 契约 435）

**背景与判据（功能设计遗漏补齐）**：用户问「内置浏览器现在不能打开本地 html 吗？直接输入文件路径，html 结尾的，为何 chrome 能开，内置浏览器不能开」。核对代码后确认**不是类型闸门问题**：地址栏导航统一走 `normalizeNavUrl`（`src/main/webbrowser/urlClassify.ts`），它只认 `http(s)://` / `file://` / localhost / 域名四类输入，裸本地绝对路径（POSIX 根 `/home/u/a.html`、Windows 盘符 `C:\work\a.html`、UNC `\\server\share\a.html`）一律返回 `null`，`loadTabUrl` 随即静默 `return` —— 连「仅支持网页 / SVG / XML / 图片」的类型闸门提示都走不到。显式 `file:///…` 本就能正常打开，属「地址栏只规划了 URL 形态、未规划本地路径形态」的功能设计遗漏（Chrome omnibox 的 URL fixup 心智）。

**落地实现**：

- **地址栏专用归一化（`src/main/webbrowser/urlClassify.ts`）**：新增 `normalizeAddressBarInput`，在标准归一化前额外接受三类裸本地绝对路径，转成 `file://` 后交给同一道类型闸门。边界：`//host` 不按 UNC 处理（协议相对写法保持原结果）；`#` / `?` 按 URL 后缀保留（与聊天本地链接一致）；粘贴的 `%20` 先解码再编码，防 `%` 二次转义；`\\?\C:\…` / `\\?\UNC\…` 扩展长度前缀先剥离（其中 `?` 不是 query 分隔符）；编码分隔符（`%2F` / `%5C`）不得把 POSIX 路径升级成 UNC host；`~/` 与相对路径不解析（纯函数拿不到工作区基准，猜错比不动更糟）。
- **只放开地址栏（`src/main/webbrowser/WebBrowserService.ts`）**：`loadTabUrl` 新增 `manualInput` 标志（默认 false），只有地址栏入口 `navigate` 传 true；页面 `will-navigate` / `window.open` / 程序化 `webOpen`（聊天链接、终端、通知）继续走严格 `normalizeNavUrl`。`open()` 的既有组分支改走私有 `navigateExisting`（严格档），防止程序化打开因复用 `navigate` 而静默获得裸路径能力。组不存在时地址栏就地 `createGroup(..., manualInput=true)`（root 由主进程 `cwdOf` 权威派生），不再分流到程序化 `webOpen`。
- **渲染层（`src/renderer/src/components/WebBrowserPanel.tsx`）**：地址栏 `openUrl` 不再按 `hasView` 分流到 `webOpenInPanel`，统一走 `webNavigate`（组由主进程建）；弹出窗地址栏（`src/renderer/src/popup/main.ts`）本就走同一通道，自动生效。
- **类型闸门不变**：`fileNavGuard` 仍是唯一类型判定，`file:` 导航无论来源都先过 `isBlockedFileNavigation` —— md / txt / 代码 / json / pdf / 目录照旧拦截并给出占位提示。

**验证**：新增 `src/main/webbrowser/urlClassify.test.ts` 16 例，锁死「严格档不收裸路径 / 地址栏档收裸路径」分界及 `//host`、编码、后缀、`\\?\`、UNC 升级等边界；`npx vitest run --dir src/main/webbrowser` **17 文件 / 341 例全绿**；`npm run typecheck`（node / web / mobile + hooks-guard / check-reuse / ui-guard / agents-md / notes / test-policy）exit 0；Opus + Sonnet 双路对抗审核 0 阻断 / 0 主要，按审核修复 `\\?\` 前缀误切与 `%2F` 升级两个边界后复审。未跑全量（契约 417）。**待用户实测**：面板 / 弹窗地址栏输入 `/abs/path/a.html`、含空格或中文的绝对路径、`C:\work\a.html`、`\\server\share\a.html` 应直接加载；输入 `.md` 仍出现类型拦截提示；页面内 `window.open` 不因本次放宽获得裸路径解析。

## 调试抽屉两行操作栏与下拉抗无关滚动（2026-10-20 · 契约 444）

**背景与判据（功能优化 + 功能设计遗漏收口）**：用户反馈正文流式输出会让调试数据栏的「全部」筛选下拉自动收起，并要求检查同类竞态；随后给出目标线框，要求调试抽屉操作区改为两行。根因是固定锚点浮层把「任何 scroll」都当成锚点位移，以及调试抽屉单行操作区在窄面板下长期挤压搜索框。

**落地实现**：

- **共享滚动关闭判据（`src/renderer/src/hooks/useDismissOnAncestorScroll.ts`，新增）**：只有滚动目标为触发钮祖先容器 / 文档，或触发钮已卸载时才关闭；弹层内部滚动与无关容器滚动（聊天正文流式自动滚动等）一律忽略。`Select.tsx` 与 `SettingsVision.tsx` 的视觉模型多选弹层接入，所有主题化下拉共享同一判据。
- **两行操作栏（`src/renderer/src/components/WebDebugDrawer.tsx`）**：第一行 `控制台 / 网络 / 存储 → 清空 → 筛选输入框`，第二行 `当前 Tab 筛选 → 保留日志 → 全选 → DOM 拾取 → 发送`；保留日志与全选从「更多」上移为常驻，网络专属「仅失败 / 隐藏预检」继续留在「更多」；「更多」浮层 top 按头部实际高度计算。（2026-10-22 更新：保留日志 / 全选已移到第一行筛选框右侧，见下节）
- **附带纯 bug（不单列功能点）**：`WebBrowserPanel.tsx` 新建空白 tab 时，地址栏按 `activeTabId` 变化强制换源并清空，不再被「+」的聚焦时序卡住。

**验证**：`WebBrowserPanel.popupFocus.test.tsx` + `Select.test.tsx` + `WebDebugDrawer.test.tsx` 定向 **48 例全绿**；新增与改动代码 oxlint 无新增诊断；未跑全量（契约 417）。**待用户实测**：流式输出期间「全部」下拉保持展开；调试抽屉两行顺序与常驻操作符合线框。

## 调试抽屉操作栏复选项收口（2026-10-22）

**背景与判据（功能优化 / 交互设计收口）**：用户附调试抽屉截图，要求把「保留日志 / 全选」那排按钮挪到筛选输入框右侧同一行；保留日志要有复选框，且复选框与「清空」按钮的图标都放到文字左边并保持水平对齐。此前两行操作栏把两个复选项放在第二行，「全选」图标在文字右侧、「保留日志」是纯文字开关（`aria-pressed`），与复选框心智不一致。

**落地实现（`src/renderer/src/components/WebDebugDrawer.tsx`）**：

- **第一行布局**：`控制台 / 网络 / 存储 → ⊘ 清空 → 筛选框 → ☑ 保留日志 → ☑ 全选`；清空 Ban 图标移到文字左侧；头部控件统一 `h-5` + `items-center`，同一水平线。（2026-11-30 更新：方案 B 重排后第一行只留「Tab / 清空 / 过滤框 / 发送」，两个复选项回到第二行右侧，见末节「调试抽屉双行工具栏重排」）
- **自绘复选项（`DbgCheckboxMark`）**：14px 方形勾选框，勾选态 accent 实色 + 白勾；两个开关改为 `role="checkbox"` + `aria-checked`（契约 219：桌面端不用原生 input），勾选框恒在文字左侧。
- **窄态兜底**：沿用 `NARROW_ROW_PX=460`；窄抽屉时两个复选项回落到第二行，避免把筛选框挤成只剩图标；默认 800px 宽抽屉保持一行。

**验证**：`npx vitest run src/renderer/src/components/WebDebugDrawer.test.tsx` 定向 **32 例通过**（同文件另 1 例既有 `modal-backdrop` 遮罩断言受其他会话在途改动影响，与本改动无关）；`npx tsc --noEmit -p tsconfig.web.json` exit 0；`npx oxlint` 0 warning / 0 error；800px / 400px 静态版式核对通过；按契约 417 未跑全量。**待用户实测**：默认宽度下第一行顺序与复选框位置；拖窄至 <460px 时复选项回到第二行。

## 内置浏览器 DevTools 从自身窗口关闭后的状态回写（2026-11-10）

**背景与判据（功能设计遗漏补齐）**：用户附截图反馈「点击内置浏览器的弹出 DevTools，在 DevTools 弹窗里关闭后，浏览器面板没响应关闭事件，DevTools 按钮还高亮着」。根因：`tab.devtoolsOpen` 是工具条按钮高亮与 `webOpenDevtools` 开/关分流的唯一真源，但此前只在应用内三条入口置位（`toggleDevtools` / `setDevtoolsMode` / 右键「检查」）；用户从 DevTools 自己的窗口关闭（停靠面板 ✕ / 独立窗口点标题栏 ✕）不经过这些入口，主进程也没有监听 Electron 的 `devtools-closed` —— 状态永远停在「开着」，按钮持续高亮，再点一下还会先走 `closeDevTools()`（看起来关不掉）。属「同一交互只规划了应用内开关一条入口、漏了 DevTools 自身关闭入口」的功能设计遗漏。

**落地实现**：

- **关闭回写（`src/main/webbrowser/WebBrowserService.ts`）**：`wireWebContents` 单点挂 `devtools-closed`，先以 `wc.isDestroyed() || wc.isDevToolsOpened()` 判活，再把 `tab.devtoolsOpen` 落回 `false` 并 `pushState`（主窗面板与弹出浏览器窗共用同一状态出口）；重复事件幂等。换停靠模式是 `closeDevTools()` → `openDevTools()` 连发，事件若滞后到重开之后不会被误标关闭。打开方向不旁听：三条既有入口都会同步置 true，Electron 没有 F12 之类的隐式开门路径。
- **真机口径（Electron 44.5.1 / Linux）**：detached DevTools 窗口收到真实 `WM_DELETE_WINDOW`（等同点 ✕）后 `devtools-closed` 必发、`isDevToolsOpened()` 立即为 false，关闭后直接 `openDevTools()` 可重新拉起；`xdotool windowclose` 走 XDestroyWindow、会绕过 Chromium 关闭路径（不触发事件），不能用它模拟 ✕。

**验证**：新增 `src/main/webbrowser/devtoolsLifecycle.test.ts` 5 例（真实调用 `wireWebContents` 注册到 webContents 上的监听器：关闭回写 / 幂等 / close→open 连发判活守卫 / 已销毁守卫），不是源码字符串断言；`npx vitest run src/main/webbrowser` → **23 文件 / 479 例全绿**；`oxlint` 改动两文件 0 问题；`typecheck:node` 通过；`typecheck:tests` 被并行会话的 `mobile/src/i18n` 缺 `towerDegrade_unowned-legacy` 键阻断（与本改动无关）；按契约 417 **未跑全量**。**待用户实测**：重启应用 → 打开内置浏览器 → 点 DevTools 打开独立窗口 → 用 DevTools 窗口自己的 ✕ 关闭 → 面板 DevTools 按钮立即取消高亮，再点一次可直接重新打开；`userData/logs/main-YYYY-MM-DD.jsonl` 可见 `web.view devtools closed`。

## 内置浏览器页签视觉重塑与激活态优雅反圆角（2026-11-10）

> **2026-11-13 演进**：本次引入的「顶部 2px 品牌金圆角高光微边框」已废除，激活信号改中性浮起阴影（见下节「页签中性浮起收口」）；8px 底部外反圆角、细分割线、关闭按钮渐进显隐三组形态沿用至今。

**背景与判据（功能设计遗漏补齐 / UI 视觉体验收口）**：用户附对比截图反馈「内置浏览器页签，当前激活的页签太不明显了，可以参考图二chrome的设计，但要做的比chrome更美观优雅」。排查确认属功能设计遗漏与桌面端 UI 规范收口：此前页签在浅色/白模式下，底槽 `--tabstrip-bg` 与激活页签/工具栏 `--bar-bg` 亮度差不足 3%，激活页签缺乏物理实体感与凸起层次；激活页签底部为生硬 90° 直角拼接，缺乏现代顶级浏览器的一体化生长感；未激活页签紧挨排列、缺失垂直分割线，关闭按钮全部常驻显现导致多标签时视觉杂乱。

**落地实现**：

- **Chrome 经典外反圆角与实体卡片形态（`src/renderer/popup.html`）**：
  - 激活页签底部左右两侧采用 8px 平滑外反圆角（Inverted fillet / Concave curves，基于 `radial-gradient` 纯数学羽化切角与下方的工具栏无缝相融）；
  - 活动页签由主题化 `box-shadow: var(--tab-active-shadow)` 承担浮起：轻投影 + 1px 极低透明度中性环 + `inset 0 1px 0` 顶部内高光（`dark` / `light` / `white` 各一组），字重 600；历史实现曾用 2px 品牌金通栏顶边（`border-top: 2px solid var(--tab-active-top)`），已于 2026-11-13 废除（圆角处被削成尖角，且与相邻会话胶囊撞色）；
  - 调优三大主题明度阶梯（当前值）：Light 模式底槽 `#e7e0cf`、激活页签与工具栏象牙白 `#fffdfa`；White 模式纯白卡片 `#ffffff` 配冷灰底槽 `#e4e8ee`；Dark 模式底槽 `#0d0c0b` 配深灰金卡片 `#1c1b18`。底槽与卡片的明度层差是激活态的主动信号。
- **未激活细分割线与悬停圆角胶囊（`src/renderer/popup.html`）**：
  - 未激活页签之间增设 14px 细微竖直分割线（`var(--tab-divider)`）；
  - 纯 CSS `:has()` 响应选择器驱动：当前页签激活、紧邻页签激活、或鼠标悬停时，相邻分割线平滑自动隐退；悬停未激活页签时浮现实体圆角胶囊底色（`var(--tab-hover)`）。
- **关闭按钮与交互精修（`src/renderer/popup.html`）**：
  - 未激活页签关闭按钮默认低调弱化（`opacity: 0.35`），悬停页签时渐显；激活页签关闭按钮常驻清晰（`opacity: 0.7`）；
  - 悬停关闭按钮触发浅红背景与微缩放（`scale(1.08)`）；新建按钮紧随其后且保持合适边距。
- **内嵌面板与弹出窗口双端一致对齐（`src/renderer/src/components/WebBrowserPanel.tsx`）**：
  - 桌面主窗口右侧 Dock 内嵌浏览器页签保持同一套中性浮起语言：活动态为 `rounded-lg` 悬浮胶囊 + 中性三段阴影（含 `dark:` 变体）+ 字重 `font-semibold`，非活动态 `hover:bg-bg/50` 胶囊；2026-11-10 曾用顶部金色微高光（`border-t-2 border-accent`），已于 2026-11-13 废除，关闭按钮激活态常驻清晰（`opacity-50 hover:opacity-100`）不变。

**验证**：Headless Chrome 实测多主题渲染截图生成 `tabs-preview2.png`，核对 Light / Dark / White 三大主题及首个激活、中间激活、单标签多场景反圆角平滑无缝且高光清晰；`npx tsc --noEmit -p tsconfig.web.json --composite false --incremental --tsBuildInfoFile node_modules/.tsout/tc-web.tsbuildinfo` 0 错误；`npx vitest run src/renderer/src/components/WebBrowserPanel.popupFocus.test.tsx src/renderer/src/components/WebBrowserPanel.airspace.test.tsx` 定向 13 例全绿；`node scripts/scope-guard.mjs` 检查通过；按契约 417 **未跑全量**。**待用户实测**：打开内置浏览器（弹出独立窗口或内嵌面板），打开多个标签，核对当前激活页签是否呈现纯白/暗金实体凸起卡片、两端平滑反圆角（顶边金色微光已于 2026-11-13 改为中性浮起，见下节）；未激活标签之间是否呈现细分割线与悬停圆角胶囊。

## 内置浏览器页签中性浮起收口（废除 2px 品牌金顶边，2026-11-13）

**背景与判据（视觉设计收口 / 功能设计遗漏）**：用户附内置浏览器顶栏实拍截图反馈「内置浏览器页签顶部那个黄金色太丑了，怎么设计，能让页签即像chrome一样自然明显，但别现在这样突兀」。给出两条路线（**A** 纯正 Chrome Refresh 中性浮起；**B** 保留居中微短线做品牌点缀）后，用户选定 **A**。判据：2026-11-10 版把激活信号只规划在「2px 品牌金通栏顶边」一条通道上，漏了两条约束 —— ① 页签只有顶部 8px 圆角、无左右边框，单边 `border-top` 在拐角被 CSS 削成两头尖的「弯眉」，边缘生硬；② Light/White 下高饱和深金 `#96721f` 压在白 / 象牙白卡片最顶边，视线被钉在顶边而非卡片本体，并与紧邻 `.session-pill` 会话胶囊的品牌金撞色。属**功能设计遗漏**（激活态只规划了「上色提亮」，未规划圆角几何与品牌色独占面），收口为「物理层差 + 中性轮廓」的中性信号，品牌色退回点缀位。

**落地实现**：
- **弹出窗（`src/renderer/popup.html`）**：`dark` / `light` / `white` 三主题删除 `--tab-active-top`；`.tab` 去掉为对齐预留的 `border-top: 2px solid transparent`；`.tab.active` 去掉金顶边，改 `box-shadow: var(--tab-active-shadow)` —— 三套主题各自给出「轻投影 + 1px 极低透明度中性环 + `inset 0 1px 0` 顶部内高光」（`dark` 用 `rgba(255,255,255,0.08)` 玻璃高光，`light` 用暖棕 `rgba(55,53,47,0.06)` 细环 + `rgba(55,53,47,0.08)` 轻投影，`white` 用冷灰 `rgba(0,0,0,0.06)` 细环）；活动页签字重 550 → 600；`--tabstrip-bg` 压深一档（`light` `#ece6d8` → `#e7e0cf`、`white` `#edf0f4` → `#e4e8ee`，`dark` 保持 `#0d0c0b`），由底槽与卡片明度层差承担「浮起」。
- **内嵌面板（`src/renderer/src/components/WebBrowserPanel.tsx`）**：活动页签去掉 `border-t-2 border-accent`、非活动页签去掉 `border-t-2 border-transparent`；`rounded-t-lg py-1.5` → `rounded-lg py-1`（与工具栏同侧收角的悬浮胶囊），活动态换同款中性三段阴影（含 `dark:` 变体），条带 `pb-0.5` → `pb-1` 补齐悬浮卡与工具条的呼吸；非活动态统一 `hover:bg-bg/50` 胶囊，配色收敛到中性层级。
- **原样保留**：8px 底部外反圆角与工具栏同色一体的物理形态、未激活页签 14px 细分割线及 `:has()` 隐退、关闭按钮渐进显隐、36px 页签条 + 38px 工具栏几何与 WCO 双侧让位公式（`wcoSafeArea.test.ts` 继续钉住）。

**验证**：`npm run typecheck`（node / web / mobile / tests 四配置 + `hooks-guard` / `airspace-guard` / `ui-guard` / `arch-budget` 等静态守卫）全绿；定向 `npx vitest run src/renderer/src/styles/wcoSafeArea.test.ts src/renderer/src/components/WebBrowserPanel.popupFocus.test.tsx src/renderer/src/components/WebBrowserPanel.airspace.test.tsx src/main/webbrowser/popupPlacement.test.ts` → **4 文件 / 152 例全绿**（`#tabs` 双侧让位公式、弹窗聚焦与 airspace 上报均未受影响）；`node scripts/scope-guard.mjs --check --scope .dev/scope-browser-tab.json` 通过（本任务仅两文件）；按契约 417 **未跑全量**。**待用户实测**：弹出窗与内嵌面板各开 ≥2 个页签，切纯白 / 米色 / 暗色三主题 —— 金色顶边应消失，活动页签以中性卡片浮起、底部与工具栏无缝一体，左侧会话胶囊不再被同色金顶边抢视线；未激活页签的细分割线与悬停胶囊照旧。

## 内置浏览器弹出态下主窗任一入口打开/导航自动唤回最前（2026-11-19）

**背景与判据（功能设计遗漏补齐 / 同一交互多入口收口）**：用户反馈「内置浏览器弹出后最小化了，我点击对话里的链接，链接是用内置浏览器打开的，但是内置浏览器没有弹到最前端」。排查确认：弹出态唤回此前只规划了主窗占位面板的「激活窗口」按钮这一条入口；对话链接 / 终端 URL / 网页通知走 `webOpen`、主面板地址栏走 `webNavigate`，两条程序化通道在组已存在时只做导航与 `pushState`，从未把已最小化 / 被遮挡的独立窗唤回；同时 `bringToFront` 以 `show → restore → focus` 同步三连执行，真实 OS 窗口管理器（X11 / Win32）的 restore 异步完成，过早的 focus 会被 WM 吞掉。属**功能设计遗漏**（同一交互的多条入口只规划了一条），按「主窗任一入口打开/导航都要唤回弹出窗」收口。

**落地实现**：

- **程序化入口统一唤回（`src/main/webbrowser/WebBrowserService.ts`）**：`open()` 命中已有组时，导航后调用新增私有 `revealPoppedWindow(g)`；`navigate()` 在 `g.popped` 且弹窗缺失 / 已销毁 / 最小化 / 不可见 / 未聚焦时同样唤回。`revealPoppedWindow` 对存活弹窗执行 `bringToFront`，弹窗已意外销毁则 `popIn(g, true)` 回嵌自愈；「激活窗口」按钮的 `popupFocus()` 改为复用同一入口，不再各写一份。
- **`bringToFront` 时序与异步二拍**：最小化时先 `restore()`、再按需 `show()`、最后 `moveTop()` + `focus()`；同时挂一次性 `restore` 监听，待 WM 真正解除最小化后补一拍置顶聚焦（若 `restore()` 同步已完成则立即执行、不重复），`closed` 事件与 1s 超时负责清理监听，不留悬挂。
- **恢复即重排视图 bounds**：弹窗 `restore` 事件触发 `fit()`，重放 `WebContentsView` bounds —— 隐藏期间 `applyViewport` 因 0×0 早退，不重放会留下错位或空白页面。
- **渲染层弹出态不再展开占位面板（`src/renderer/src/store/chatStoreWebActions.ts`）**：`webOpenInPanel` 先读 `webViews[sessionId]?.popped`：已弹出则保持主窗右侧面板与侧栏不动，只调 `webOpen` 唤起弹窗；若 `webOpen` 期间 `popped` 落回 `false`（主进程异常回嵌），再兜底展开面板承接回嵌视图。
- **覆盖范围**：对话 Markdown 链接（`ask` 选「内置浏览器」/ `internal` 直开）、终端链接、网页通知、主面板地址栏手动导航、「激活窗口」按钮；内嵌态行为不变。

**测试**：`src/main/webbrowser/webPopupBringToFront.test.ts` **8 例**（最小化后 `open()` 恢复并置顶聚焦、隐藏 + 最小化时空 URL 打开、仅被遮挡不误调 `restore`、`navigate()` 唤回且已聚焦不重复、异步 `restore` 补拍、`popupFocus()` 复用、销毁回嵌自愈、主窗唤起）；`src/renderer/src/store/chatStore.webOpenPopped.test.ts` **3 例**（内嵌态展开面板、弹出态不展开、异常回嵌兜底）。复跑 `npx vitest run src/main/webbrowser/webPopupBringToFront.test.ts src/renderer/src/store/chatStore.webOpenPopped.test.ts` → **11 例全绿**；`npx vitest run --dir src/main/webbrowser` → **37 文件 / 588 例全绿**；修复完成时 `npm run typecheck` 四段 + 全链静态门禁 exit 0；`npx oxlint`（本对话 4 文件）0 问题。真机 Electron（Linux X11/xfwm4）探针覆盖最小化 / 被遮挡 / 最大化后最小化三种前置态，打开链接后弹窗均 `isMinimized=false`、`isFocused=true`、栈序位于主窗之上且 URL 正常加载。按契约 417 **未跑全量**。**待用户实测**：弹出独立窗并最小化 → 回主窗点对话网页链接 → 独立窗恢复、置顶聚焦并加载目标页；主窗保持「已弹出」占位；终端链接 / 网页通知 / 地址栏导航同样唤回。


## 内置浏览器 Agent 默认 1920×1080 可视化测试视口与侧栏解耦（2026-11-19 · 契约 633）

**背景与判据（功能设计遗漏补齐）**：用户连问四层 ——「Agent 自动用内置浏览器打开页面做可视化测试，用户没主动开侧栏时看到的是小尺寸页面？」「虚拟视口给 1080p」「展开侧栏时被迫窄视口怎么处理？」「等比缩放不好，再考虑」。排查确认三处设计遗漏：① 后台虚拟视口只按「小笔记本也能用」一种形态规划，默认 `1280×800`，而现代网页多按大屏 / 全屏设计，`1536px`（Tailwind `2xl`）与 1080p 断点上整体失真；② 「侧栏是否展开」被当成硬分叉 —— 侧栏一展开 Agent 就直接接管可见用户 tab（默认 800px，用户拖窄更小），页面整体退化成移动布局，且 `applyViewport` 的 `Math.min(b.width, spec.width)` 会把手动选的 1280 / 1440 档夹回侧栏宽；③ 动作目标选择散在审批前探测、活动目标选择、执行绑页三处各写一份分流，探测与执行不同源。用户明确否决「等比缩成蚂蚁字」与「自建外框裁剪 + 双滚动条」两条展示路线，定调为「后台稳跑真 1080p、前台 1:1 自适应、大屏入口一键放大 / 弹窗」。

**落地实现**：

- **默认 1080p 与受管模式隔离（`src/shared/webBrowser.ts`）**：新增 `WEB_AGENT_DEFAULT_VIEWPORT`（`1920×1080`，DPR 1、非 mobile）与 `WEB_AGENT_WIDE_VIEWPORT_PX`（`1280`）。背景 agent tab 的默认视口（`webAgentBridgeHost` 的 `DEFAULT_AGENT_VIEWPORT`）、`emulate({ reset: ['viewport'] })` 的回退基线、新建 agent tab 的后台视口统一取该常量；受管独立 Chrome 继续用 `BUDGET.viewport`（`1280×800`），不被连带放大。
- **动作目标单一真源（新增 `src/main/browser/builtinTargetPlan.ts`）**：纯叶子状态机 `planBuiltinTarget` 输出无副作用计划（`existing` / `createAgent` / `legacyVisible` / `none`），优先级为「`agentTabs=false` 旧单页语义 → 已有绑定粘滞（面板收起或用户切走活动页时降级后台 agent tab）→ 只读复用旁路（推流 / 抓帧 / 远程触控绝不建页）→ 无绑定首次意图」。首次意图分流：`navigate_page` / `set_viewport` / `emulate` / `mock_route` / `verify_page(matrix)` 与空白用户页走独立 1080p agent tab；非空白用户页上的首次读取 / 交互仍接入该用户页（保留「帮我看看我刚打开的页面」）。`markAgentTabClosed` / `clearAgentTabClosed` 让「agent tab 刚被 `close_page` 或回合回收」后不静默回落旁观 user tab；`sameBuiltinTargetIdentity`（`epoch + tabId + targetId + origin`）作为审批前后 fail-closed 复核的稳定身份（同域不同 tab 亦判失配）。
- **四处同源消费**：`probePage.ts`（审批前只读探测 `resolveProbePage` / `probeInspectContext`，产出 `builtinTarget` / `expectCreateAgent` 快照，绝不建页）、`actionPreview.ts`（审批卡预览）、`browserExecuteGate.ts`（锁内复核，目标或 origin 变化即拒）、`browserBuiltinPages.ts`（`builtinSessionPageImpl` 实际绑页 / 建页）。宿主未暴露目标集且桶内已有活页、无 meta 时，探测段与执行段走同一条兼容判定（此时无 `epoch/tabId/targetId` 可复核）。
- **前后台视口即时切换（`webAgentBridgeHost.ts` / `webTabLifecycle.ts` / `WebBrowserService.ts`）**：新增 `clearForegroundAgentOverride` 清 `deviceEmulation` 与残留 CDP `Emulation.setDeviceMetricsOverride`；`reapplyTabAgentViewport` / `agentClearBackgroundViewport` 改按 `isTabVisible`（含宿主窗最小化 / 隐藏）判定，不再用「activeTabId + bounds 非零」近似；切 tab 时回放离开的 agent tab，agent tab 恒不进后台节流且切走后仍零挂载保活（契约 605）；主窗 `minimize` / `restore` / `hide` / `show` 与弹窗 `minimize` / `restore` 均触发 `applyViewport` + 目标集广播，配合 `setBounds` / `hideAll` / `popIn` / `applyViewport` 五处即时回后台 1080p。
- **1080p 下游预算与证据**：`screenshot.ts` 默认 JPEG 超 600K 内联预算时先按 `[35, 25]` 降质重试（从不缩视口），降质重试前后与跨导航均绑定初始 URL（变化即 `SCREENSHOT_DOCUMENT_CHANGED` 丢帧）；审批预览的目标页不是当前绑定页时改用临时 CDP 会话截图（`page.context().newCDPSession` + `detach`），不污染绑定页的 `ref.cdp` / `shotScale` / `lastScreenshotSurface`。`verifyTool.ts` 单次结果回报真实 `viewport`（`innerWidth` / `innerHeight` / DPR / mobile）证据；builtin `matrix` 的 `finally` 对后台页恢复 1080p、对前台未 pinned 页只清覆写回 1:1，绝不写回窄 `prevPageSize`；`set_viewport` 与带自定义宽高的 `new_page` 同步写 `ref.emulation.viewport`，使后续 `matrix` 之后能精确恢复自定义视口。
- **大屏入口与提示（`rightDockWidth.ts` / `RightDock.tsx` / `WebBrowserPanel.tsx`）**：新增纯函数叶子把「普通宽度」与「放大模式宽度」拆开 —— 普通模式仍受 `PANEL_MAX`（1140）与「窗口宽 − 420」双重上限；放大模式（`dockFocus`）只受「窗口宽 − 420 − 侧栏宽」约束，2K / 4K 下可突破 1140px 覆盖 1280+ 断点；放大期间拖拽只改内存、不写 `settings.panelDefaultWidth`，退出时按普通规则重钳制。`WebBrowserPanel` 在活动页是 agent tab 且面板宽 <1280px 时显示专属提示（`webAgentNarrowHint`）与「放大 / 弹出独立窗口」两个既有动作，普通用户 tab 的 <768 提示语义不变。
- **MCP 提示（`src/main/engine/mcpToolHints.ts`）**：内置浏览器工具注入时补一句——默认 `1920×1080` 后台 agent tab（受管 Chrome 默认 `1280×800`），未绑定时可直接 `snapshot` 读用户侧栏页面，已绑定后各工具粘滞当前目标页、需 `list_pages` + `select_page` 显式切换。只改会话提示文案，不动 MCP 工具 schema 预算（契约 621）。

**审核修复轮**：Kimi XAgent 只读审核提出 1 Blocking + 6 Major + 2 Minor，全部闭环 —— 关闭 / 回合回收 agent tab 后不得回落旁观 user tab；`targets=[]` 瞬态不再视为绑定有效（必须 `boundLive` 存活才粘滞）；`!hasBoundMeta` 兼容分支收敛为同源判定；审批预览换页截图改临时 CDP 会话；主窗 / 弹窗最小化即时切视口；`set_viewport` 写 `ref.emulation.viewport` 供 `matrix` 精确恢复；JPEG 降质重试绑定初始 URL；窄侧栏提示文案改「默认按 1920×1080」。收尾复跑又发现「宿主未暴露目标集 + 桶内已有活页（无 meta）」的兼容路径被新规划吃掉（`BrowserService.test.ts` 5 例红：2 例断言 + 1 例 JSON 解析 + 2 例审批卡挂起 60s 超时），已把 `probePage.ts` 与 `browserBuiltinPages.ts` 两处兼容判定对齐为同一口径并转绿。

**测试**：新增 `src/main/browser/builtinTargetPlan.test.ts`（计划矩阵：legacy / 绑定粘滞 / 首次意图 / `reuse` 旁路 / 身份比对 / agent 关闭后不回落）、`src/main/webbrowser/webTabLifecycle.test.ts`（切走 agent tab 零挂载保活 + 恢复 1080p）、`src/renderer/src/components/rightDockWidth.test.ts`（放大模式突破 1140、侧栏扣除、退出重钳制、拖拽不落库）；补充 `probePage.test.ts` / `actionPreview.test.ts` / `BrowserServiceBuiltin.test.ts` / `screenshot.test.ts` / `screenshotTool.test.ts` / `verifyTool.test.ts` / `webAgentBridgeHost.test.ts` / `WebBrowserPanel.airspace.test.tsx`。定向 `npx vitest run src/main/browser src/main/webbrowser src/renderer/src/components/{WebBrowserPanel.airspace,WebBrowserPanel.popupFocus,rightDockWidth,DockMenus.airspace}.test.* src/main/engine/mcpToolHints.test.ts test/i18n{Parity,EnglishPurity}.test.ts` → **104 文件 / 1512 例全绿**（`BrowserService.test.ts` 94 例含在内）；`tsc --noEmit`（node / web / tests 三配置）对本次改动面零报错；`hooks-guard` / `airspace-guard` / `check-deps` / `arch-budget-guard` / `ui-guard` 全绿、`oxlint` 0 error；`contract-verify` 中契约 633 已登记强绑定。按契约 417 **未跑全量**。**待用户实测**：窄侧栏下让 Agent `navigate_page` + `verify_page` → 不抢用户页且报 `1920×1080`；切到 Agent 页出现窄宽提示、点放大可超 1140px 且不改设置默认宽；切页 / 收起侧栏 / 最小化主窗后 Agent 页自动回 1080p；关闭 Agent 页后下一动作不会误点用户页。

## 内置浏览器后台页截图表面策略纠偏（2026-11-23 · 契约 605）

**背景与判据（功能设计遗漏）**：用户在 Windows 10（`10.0.19045` x64，Electron 44.5.1 / Chromium 152.0.7977.130，内置浏览器 MCP 做 Vue 页面可视化测试）连续五轮反馈同一组病症 —— `take_screenshot` 回执成功、`targetId` / URL / 视口信息全对，但 PNG 内容是**宿主 CyberSlots 聊天窗口**；`set_viewport({ width: 375, height: 812 })` 后直接 `Page.captureScreenshot: NO_SURFACE`；`screencast_start/stop` 抽帧同样录到宿主窗口（元数据里的 URL / 尺寸仍然指向目标页）；`show_page` 与 `new_page({ foreground: true })` 后 `list_pages` 仍是 `visible = false`；回执长期写着 `surface=offscreen`。判据是**功能设计遗漏**：隐藏/`0×0` `WebContentsView` 的截图面语义当年只按一次单平台实测结论（「`fromSurface:false` = 目标页离屏帧」）规划，跨平台 / 跨 Electron 版本从未做真机像素验证，而 `surface` 字段只是**请求参数回声**却被当成像素归属证据；可见性文案、错误收口、录屏 poll 兜底、批注裁图全部照抄同一未验证假设，四处实现相互强化。

**真实像素事实（探针结论，非推断）**：纯红宿主 `BrowserWindow` + 纯绿目标 WCV，读截图中心 BGRA —— 挂载 `0×0`（或 `-10000,-10000`）时 Windows 上文 Electron 的 `Page.captureScreenshot { fromSurface:false }` 返回**宿主窗口**（红），`fromSurface:true` 返回**目标页**（绿）；`removeChildView` 摘除后两档均超时（zero-mount 仍必需）。而在 Linux / 静止页 / 最小化宿主下 `fromSurface:true` 会干等下一帧合成器提交而超时，**在截图发出后 20ms 补一次 `webContents.invalidate()`**（非入侵、不改 DOM、结束即清定时器）即可 50–110ms 出真实目标页，滚动位置、`375×812` 移动视口、`captureBeyondViewport` 与 `clip` 全部保真。

**落地实现**：

- **单一策略真源（新增 `src/main/util/captureSurfacePolicy.ts` + `captureSurfacePolicy.test.ts`）**：零依赖叶子（遵守 `scripts/check-deps.mjs` 规则 D8，`src/main/browser/` 与 `src/main/webbrowser/` 不得互相 import）。`planBuiltinWcvCapture` —— 内置页恒 `[{ fromSurface: true, timeoutMs: 5000 }]`，隐藏/`0×0` 显式传 `false` 直接 fail-closed 返回 `NO_SURFACE`（附「Windows 下会误抓宿主窗口」说明），只有物理可见页显式 `false` 才放行作调试；`planBrowserCdpCapture` —— builtin 恒 `true` 且**不读写** `preferOffscreen`，受管 Chrome / 应用接管保留 `[true,false]` / `[false,true]` 兜底；`pollScreenshotParams` —— builtin → `fromSurface:true`，其它 → `false`；`describeCaptureSurface` —— `surface` / `requestedFromSurface` / `provenance`（`cdp-surface` / `cdp-offscreen` / `playwright-page`）三件分开；`isStructuredCaptureError` 收口 `CAPTURE_TIMEOUT|INVALID_CLIP|ZERO_VIEWPORT|NO_SURFACE|CAPTURE_EMPTY|SCREENSHOT_DOCUMENT_CHANGED`。
- **合成器触发与错误收口（`src/main/webbrowser/webAgentBridgeHost.ts`）**：`agentCaptureJpeg` 先问策略层再执行；隐藏页 `Page.captureScreenshot` 发出后 20ms 调 `view.webContents.invalidate()`；`agentCdpSend` 在隐藏页启动 `Page.startScreencast` 后补同一次触发，避免静止页迟迟不出首帧而跌落 poll。截前虚拟视口仿真从「`reapplyTabAgentViewport` → `applyTabAgentViewport` → 又一次 `setDeviceMetricsOverride`」收敛为**一次** `Emulation.setDeviceMetricsOverride`（`applyTabAgentViewport` / `reapplyTabAgentViewport` 新增 `skipCdp`；agent tab 另补 `setFocusEmulationEnabled`），消除两发 `enableDeviceEmulation` + 三发重叠覆写的竞态。错误不再被遮蔽：结构化错误先原样透传，之后才按「非可见 / 零视口」给 `NO_SURFACE` / `ZERO_VIEWPORT`。`ensureTabMountedForOffscreen` 增加「活动 tab 的视图已不在 `contentView.children`」判定，丢失挂载即补挂并归零 bounds。
- **回执只说证据（`screenshot.ts` / `screenshotTool.ts` / `visualCompareTool.ts` / `pageRef.ts`）**：`CapturedImageResult` 新增 `requestedFromSurface` / `provenance`，`PageRef` 增 `lastScreenshotProvenance`；`take_screenshot` 证据行与 `visual_compare` 回执同步输出；删除基于陈旧 `builtinPageMeta` 的 `builtinHidden` 分支与 builtin / 受管共用 `preferOffscreen` 的串扰；`NO_SURFACE` / `ZERO_VIEWPORT` 提示改为「可先 `set_viewport`、展开面板或 `show_page` 后重试，**勿在后台页强制传 `fromSurface=false`**」，不再引导 `captureBeyondViewport=true`。
- **录屏来源可分辨（`browserScreencast.ts` / `screencastTool.ts` / `BrowserService.ts`）**：poll 兜底帧改由 `pollScreenshotParams` 决定（原先硬编码 `fromSurface:false`，静止页兜底即录到宿主窗口）；`BrowserScreencastDeps` 新增 `origin`，`startScreencast` 与 `runScreencastStart` 均无条件透传（`showOverlay:false` 也生效）；每帧带 `captureSource: cast|poll`，0 帧兜底帧标 `fallback`，`frames/manifest.json` 与 `screencast_stop` 回执新增 `captureModes { cast, poll, fallback }`。
- **可见性与文案（`pageTools.ts` / `browserToolRunner.ts`）**：`list_pages` 的 `interactionNote` 与 `show_page` 的 `note` 改述「后台虚拟视口（`fromSurface=true`，`surface=page`）」；`new_page({ foreground: true })` 在 `agentActivateTab` 返回 `visible=false` 时如实附注「已切为活动标签页，但面板未展开，截图走后台虚拟视口」，不再简报为「已新建前台页」；`set_viewport` 改读宿主实时 `agentListTabs` 的 `visible`，不再用桶内陈旧 meta。
- **注入回放与审批指引（`browserToolRunner.ts` / `navArgs.ts` / `policyCoreSchemas.ts` / `approvalText.ts` / `browserExecuteGate.ts`）**：`reload` 补齐 `initScript`（`validateReloadArgs` 校验非空字符串 + `withNavEnhancements` 透传 + `finally` 卸载，仅本次 reload 生效），`navigate_page.initScript` 描述改为「仅当次导航」；`take_screenshot` / `visual_compare` 的 `fromSurface` 与 `get_network.includeBody` 描述按真实语义重写并整体瘦身（契约 621 的 MCP 体积预算内）；`get_network({ includeBody: true })` 审批被拒时经 `approvalDenial` 的 `hint` 附「改 `includeBody:false` 读元数据，或把域名加入 `devtoolsWhitelist` / 手动批准审批卡」，断连场景仍走重试文案、不误报「用户拒绝」。
- **批注裁图（`src/main/webbrowser/webAnnotationRecorder.ts`）**：元素裁图 `fromSurface:false` → `true`，与截图链路同口径。
- **真机像素回归探针（新增 `scripts/verify-wcv-capture.mjs`）**：纯红宿主 + 纯绿目标 WCV（`sandbox:true` / `contextIsolation:true` / `nodeIntegration:false`），断言中心 BGRA：`0×0`、`-10000,-10000`、移动 `375×812`（含 `beyond` / `clip 200×150`）、滚动 `y=1200` 只取滚动后视口、宿主最小化、可见 `400×300`、`Page.startScreencast`（宿主改蓝不得污染帧、目标改黄必须采到）、`removeChildView` 必失败共 8 组；`fromSurface:false` 只作对照观测、不作为期望值。

**测试与验证**：定向 **15 文件 / 228 例全绿** —— `captureSurfacePolicy`（策略层全分支）、`webAgentBridgeHost`（隐藏页只走 `true`、显式 `false` 报 `NO_SURFACE`、`INVALID_CLIP` / `CAPTURE_TIMEOUT` 不被改写、单次 metrics、活动页失挂补挂、`invalidate` 触发）、`screenshot` / `screenshotTool`（`surface` / `requestedFromSurface` / `provenance`、builtin 不污染 `preferOffscreen`、提示文案）、`visualCompareTool`、`browserScreencast`（builtin poll 发 `true`、`captureSource`）、`screencastTool`（`showOverlay:false` 仍透传 `origin`、`captureModes` 落盘）、`bvtFeedbackRegressions`（`new_page` 面板收起提示、`set_viewport` 实时可见性、`reload({initScript})` 注入并卸载、`get_network` 拒绝可行动提示）、`BrowserServiceBuiltin` / `BrowserServiceConn` / `policy` / `frameTools` / `builtinCdpBridge` / `builtinMcpBudget`。`node scripts/verify-wcv-capture.mjs` 在 Linux Electron 44.5.1 解锁桌面会话下 **8/8 全绿**（`0×0` 1440×900 / 移动 375×812 / 滚动蓝 / 最小化 / 录屏黄帧均为目标页）；本轮复跑时当前桌面已被 `xfce4-screensaver` 锁屏，`visible_400x300_fromSurface_true` 因无提交帧超时（7/8）—— 恰好印证「锁屏下可见路径取不到帧」，也是 Windows 锁屏场景必须真机复测的原因。`check-deps` / `arch-budget-guard` / `contract-verify` / `agents-md check` 全绿，本会话 26 文件 `oxlint` 0 warning / 0 error；全库 `npm run typecheck:web` 与 `npm run lint` 仍被并行会话在途文件阻塞（未触碰）。按契约 417 **未跑全量**。

**待用户实测（Windows 10 真机 6 步）**：① 仓库或重建包内跑 `node scripts/verify-wcv-capture.mjs`，确认为目标页像素且 `failures` 为空；② 收起内置浏览器面板（`visible=false`）后 `take_screenshot` 默认与 `set_viewport(375,812, mobile)` + `fullPage` 均应返回目标网页而非宿主聊天窗口，回执含 `surface=page provenance=cdp-surface`；③ 同状态下显式传 `fromSurface:false` 应 fail-closed 报 `NO_SURFACE`；④ 静止页 `screencast_start` 超过 5 秒再 `screencast_stop({ format:'frames' })`，帧应为目标页且回执 / `manifest.json` 带 `captureModes`；⑤ `reload({ initScript: 'window.__bvtReloadOk = 1;' })` 后用 `evaluate_script` 读到 `window.__bvtReloadOk === 1`；⑥ 非白名单域名 `get_network({ includeBody:true })` 被拒时，错误回执应含 `includeBody:false` 与 `devtoolsWhitelist` 指引。

## 页面批注五问收口（清单 SSOT 与三处入口 · `Esc` 分层 · 进行中入队 · 截图去闪动 · 发出即魔法贴，2026-11-26 · 契约 696）

**背景与判据（四问功能设计遗漏 / 收口 + 一问实现与既有截图契约不符）**：用户连发五问 —— ①「加到 list，我在哪查看 list 内容呢？」②「我按 esc 之后 list 就没了」③「执行中发送批注…应该是加到等待队列，现在直接插入导致报错」（附 `omp-prompt-error` 报错截图）④「发送批注时内置浏览器页面会闪动」⑤「发出去的内容不能做个魔法贴吗？」。判据逐条落到设计层：①待发清单当年只规划了「主窗右侧面板底栏」一个容器、数据只存渲染层 `chatStore.webAnnotations` —— 独立弹出窗（弹出态下主窗面板自动收起）与页面内**没有任何入口**，`annotateDefaultAction === 'collect'` 时主/副按钮与 `Ctrl/Cmd+Enter` 语义写反、序号角标写死 `1`；②`Esc` 只规划了「关当前批注卡」，注入层退出/隐藏时把整个清单入口一并收掉，未区分「收起浮层」与「放弃清单」；③批注三条发送入口（单条直发 / 合并发送 / 外部窗口批注）都直调 `sendPromptTo`，绕过运行态排队判断；⑤发送仍拼装裸 `<browser-annotation>` 长模板，未接入双端既有的 `AnnotationSelection` 魔法贴管线。④则相反：实现与既定截图契约不符 —— 元素裁图沿用 `clip` + `captureBeyondViewport`，Chromium 会为裁剪临时覆写设备视口，可见 `WebContentsView` 因此整页闪动。

**落地实现**：

- **清单单一真源（主进程 SSOT）**：`src/main/webbrowser/webBrowserTypes.ts` 的 `WebGroup` 持有 `annotations`，`WebBrowserService.buildState` 投影 `WebViewState.annotationCount`；新增 IPC `web:annotations-snapshot` / `web:annotation-update` / `web:annotation-remove` / `web:annotation-clear`（可选 `ids` 精确移除）/ `web:annotate-list-toggle` 与推送 `web:annotations-sync`，链路落在 `src/shared/ipc.ts` → `src/preload/index.ts` → `src/main/webbrowser/webBrowserIpc.ts` → `src/main/webbrowser/webAnnotationRecorder.ts`。**`web:annotations-sync` 是清单的唯一写通道** —— `collect` 不再补发 `web:annotation`（该通道只承载「直发对话」与外部窗口批注），消除「清空 / 已发后迟到的 collect 把幽灵批注加回来」的双写竞态；关闭浏览器 / 关最后 tab / LRU 淘汰即广播空清单，渲染层 `status === 'off'` 与 `deleteSession` 同步清缓存。
- **三处入口（页内 / 弹出窗 / 主窗面板）**：①页内 `src/main/webbrowser/annotationLayer.ts` 新增 Shadow DOM `.ann-pill`（右下角常驻「🔖 N 条」胶囊 + 查看 / 主发送）与 `.ann-drawer`（340px 抽屉：缩略图、行内编辑、单条删除、清空、继续批注、合并发送），`window.__cyberAnnotate` 暴露 `setList / toggleList / setTheme / restoreOverlay / flashBadge`，切 tab（`webTabLifecycle`）与导航完成（`did-stop-loading`）后按 SSOT 重建；注入不可用时 `annotateListToggle` 回退主窗 `webShortcut: annotate-list`。②弹出窗 `src/renderer/popup.html` / `src/renderer/src/popup/main.ts` 给 `#btn-annotate` 加计数徽标（>99 显 `99+`）并新增 `#btn-ann-list`（有清单才显形），`applyTabs` 增加签名比对，消除顶栏重建闪烁。③主窗 `WebBrowserPanel.tsx` 的 PenLine 计数徽标、挂载/切会话拉取快照、底栏行内编辑改**本地草稿** `editingAnnDraft`（失焦 / 回车提交、拒绝纯空白，不再每击键发 IPC 回声），加删除 / 清空 / 合并发送；自由框选（`selector === ''`）回落「框选区域」文案（`webAnnRegion`）。`collect` 成功回显真实序号（`flashBadge(count, box)`）。
- **`Esc` 分层收起、任何层级都不清清单（`annotationLayer.ts`）**：顺序为「取消框选拖拽 → 关闭元素输入卡 → 取消抽屉行内编辑 → 折叠清单抽屉 → 退出批注态（`.ann-pill` 与清单数据保留）」；非批注且抽屉收起时卸载键盘监听，不吞页面原生 `Esc`；抽屉内切条编辑前自动提交前一条草稿；四处 `keydown` 与面板行内编辑统一补 `isComposing || keyCode === 229` 组合态守卫（中文选词回车 / 取消候选不再误提交或误退出）。
- **进行中发送走等待队列（`src/renderer/src/store/chatStoreWebActions.ts`）**：抽出统一闸口 `deliverOrQueuePrompt` —— 会话已归档 → 阻止并保留清单（`webAnnArchivedBlocked`）；`status === 'running' | 'awaiting'` 或 `sending` / `dispatching` / 队列非空 → `enqueueTo` 入队并 Toast `webAnnQueued`；空闲才 `sendPromptTo`。三条发送入口同源；`sendWebAnnotations` 另加 per-session 防重入锁（连点不双发）、本地空表兜底 `webAnnotationsSnapshot`（主窗刷新后弹出窗点「发送」不落空）、先判投递非 `blocked` 再按 `sentIds` 精确移除（不整表清空误杀确认弹窗期间新收集的批注）。`QueuePanel.tsx` 的纯批注排队项经 `formatSelectionQueuePreview` 显示 `🔖` 摘要。
- **提交截图去闪动（`webAnnotationRecorder.ts` + `annotationLayer.ts`）**：`Page.captureScreenshot` 改 `{ format: 'png', fromSurface: true }`，不再传 `clip` / `captureBeyondViewport`（不覆写视口即无整页闪动），改由主进程纯函数 `computeLocalCropRect` 按 `zoomFactor` 与 `imageSize / bounds` 做边界裁剪与 HiDPI 回缩；`WebBrowserService.effectiveViewportSize` 让固定视口预设（手机 / 平板模拟）与 Agent 钉死视口（`tab.agentViewport`）下的缩放比例不失真；`submitCard` 先隐卡片 / 高亮 / 与裁剪框相交的 `.ann-pill`、`.ann-drawer` 再派发 submit，恢复由 `cropElement` 的 `finally` 调 `restoreOverlay`（1500ms 兜底防泄漏），不再用固定 180ms 定时器；`recapture` 对已滚出视口的元素（含 iframe / Shadow DOM，`evalDeepRect` 增可选 `scrollIntoView`）先滚入再重读 rect。
- **发出即魔法贴（`AnnotationSelection` 全链路保真）**：`src/shared/domain/session.ts` 扩展 `AnnotationSelection`（`ownership` / `region` / `box` / `screenshotSize` / `attachmentPath(s)` / `windowTitle` / `frameStale` / `stale` 等，`thumbDataUrl` 不入持久化以免膨胀消息库），`src/shared/selectionChips.ts` 的 `isChatSelection` 与 `serializeAnnotationSelection` 保持旧极简结构兼容；`webAnnotationToSelection` / `externalAnnotationToSelections` 以 `text: ''` + `selections` 投递；`UserBubble.tsx` 渲染带 `#N` 序号与状态标签（仅参考 / 工程环境 / 元素已变更）的批注卡（外部窗口靠 `windowTitle` 区分，不再误标「仅参考」），点击定位到对应序号的 `SelectionViewerModal`（支持多图与新增字段标签 i18n）；手机端 `MessageBubble.tsx` 胶囊与 `SelectionViewSheet` 同源展示。
- **`text: ''` 纯引用消息的全消费端回退（否则魔法贴会「发出去就没」）**：`sessionPromptCoordinator` 的 `user.echo` 补传 `selections` / `webDebugCard`（否则渲染层清掉乐观消息后落入空正文气泡，实时流魔法贴闪现即消失），`messagesDigest` 纳入 `selections` 数量与 `webDebugCard`（回合结束对账能发现分叉并重水合）；`src/main/engine/codec/nativeShared.ts` 新增 `userMessageTextWithSelections`（`startsWith` 幂等防重）并接入 claude / codex / omp / opencode / dsh 五个原生 codec，`historySeed` 补 selector 与指令、`sessionExport` 的 Markdown 与纯文本导出同步回退；`useComposerMediaAndDrafts.restoreMessage` 为未内联的 `msgSelections` 显式构造 `ChipSegment` 传 `ChipInput.setSegments` 并剔除批注自带附件路径，`composerSendAction` 按路径去重（队列编辑 / 气泡回退不再静默销毁批注、直接重发不翻倍附图）；`buildQuestionCopyHtml` 为独立批注输出 `[data-annid]` 胶囊且 `data-copy-img` 排除批注自带图；`questionPin` / `turnOutline` 把纯批注提问纳入吸顶与大纲；移动端阻止误删主机选区队列项（新增 `desktopSelectionEditBlocked`）与长按复制兜底。
- **收尾清理**：删掉 `chatStoreHelpers` 已无调用的 `buildWebAnnotationMessage` / `buildExternalAnnotationMessage`；`syncTheme` 联动已挂载页内胶囊色板；`pendingMessages` 取消匹配加 `selections` 签名（避免多条纯批注互相误撞）；新增 i18n 键 `webAnnQueued` / `webAnnArchivedBlocked` / `webAnnExternal` / `webAnnStaleDom` / `webAnnRegion` / `webAnnClear` / `webAnnList*` 与查看器字段标签（`annMeta*`）中英对称。

**验证与待实测**：`npm run typecheck` 四段（node / web 含全链静态门禁 / mobile / tests）exit 0；定向复跑终态 **9 文件 / 90 例全绿**（P2 收尾组：`MessageItem.copyQuestion` / `MessageItem.bubbleCardPadding` / `useComposerMediaAndDrafts` / `webAnnotationRecorder` / `webAnnotationRecorder.recapture` / `annotationLayer` / `i18nParity` / `i18nEnglishPurity` / `packGate.smoke`），此前各轮定向 **36 文件 / 723 例**与 **20 文件 / 243 例**全绿，独立审核员另行复跑 14 文件 / 247 例全绿；改动文件 `oxlint` 0 error；按契约 417 **未跑全量**。两轮独立只读代码审核：首轮查出 4 P0（`user.echo` 漏传 `selections`、队列编辑 / 回退遇空正文销毁批注、`collect` 双写竞态复活幽灵批注、5 个 codec 与种子交接 / 导出不吃 `selections`）+ 7 P1 + 6 P2，全部修复后二轮复审判定「通过（可交付）」，残留 5 条 P2 边角亦已处理。**待用户实测**（桌面内嵌面板 + 独立弹出窗）：① 加 2 条批注后页面右下角出现「🔖 2」胶囊、弹出窗顶栏出现计数与「清单 2」入口，连续 `Esc` 逐层收起后胶囊与条目仍在，切 tab / 切深浅色主题同步；② Agent 输出中发批注弹「已加入发送队列」、队列行带 `🔖` 摘要、回合结束自动发出且实时流直接显示魔法贴卡（不闪现消失）；③ 队列项「编辑」与气泡「回退」后输入框出现批注胶囊，补字重发既不丢批注也不重复附图；④ 提交 / 收集时页面不再整屏闪动，详情弹窗截图无卡片与胶囊残影，手机 / 平板模拟视口与 Agent 钉死视口下裁位准确；⑤ 切引擎后新引擎能读到之前的批注指令，复制批注气泡粘回输入框重发只附一份图。

**行为口诀**：**「清单只有一个真源（主进程），渲染层只做覆盖式同步；`Esc` 只收浮层不收条目；纯引用消息没有正文 —— 谁消费谁回退序列化 `selections`；忙就排队，别拿直插去撞引擎」**。

## 调试数据外发统一入队与 `webDebugCard` 全链排队透传（2026-11-30 · 契约 728）

**背景与判据（功能设计遗漏）**：用户附调试抽屉「网络」截图报障「之前给内置浏览器网页批注加了发送进入等待队列，现在发送 network 数据就直接发出去了还报错了，没进等待队列呢？」，并追问「这里架构，复用，要把各处都接线吧？」。2026-11-26 那轮入队闸口只规划了「页面批注」这一条链路（且实现为 `chatStoreWebActions` 的文件私有函数），调试数据的 Console / Network / Storage / 混合四类外发、DOM 拾取确认、录屏发送、一键报错仍裸调 `sendPromptTo`（或自写残缺忙判据），运行中发送直接撞引擎「已在处理」（历史同类报错：`omp-prompt-error`）；`webDebugCard` 又只规划到「消息渲染」一档 —— 队列项 / 出队 / steer 回显 / 跨端投影都没这个字段，于是调试数据入队后队列行铺整段原始网络报告、出队后折叠卡退化为全文。

**落地实现**：

- **调试抽屉外发路径统一闸口（`src/renderer/src/components/WebDebugDrawer.tsx`）**：`doSend`（Console / Network / Storage / 混合，含勾选与附言）改为 `await useChatStore.getState().deliverOrQueuePrompt(sessionId, { text, webDebugCard })`（原 `onPickSend` 的 DOM 拾取确认路径已于同日随能力并入页面批注而移除，见末节），并按结果决定清理：`sent` / `queued` 才清勾选、贴图与关闭弹窗；`blocked` / `failed` 保留抽屉内容与勾选供重试。发送前统一前置归档拦截（已归档会话直接报错阻止）。普通报告发送另有同步重入锁 + 操作代次：前置闸（`gateWebSend`）未答复前重复点击或 `Ctrl/Cmd+Enter` 不重入，取消 / 切会话后迟到的确认不再误发。
- **录屏 / 报错 / 批注只在权威受理后清理**（`src/renderer/src/store/chatStoreWebActions.ts`）：录屏交付加 per-session 重入锁，`webRecordAttach` / `claimCrops` 与投递全部完成后才清本地 `webRecordings` 并调 `webRecordClear`（清理被拒或超时改为显式 warn + 从 `webRecordSnapshot` 回拉权威状态，不静默清零）；单条批注 / 清单批量 / 外部窗口批注 / 一键报错同样只在 `sent` / `queued` 后移除条目并登记 `useWebAcceptStore` 验收批次。
- **`webDebugCard` 全链路字段**：共享纯函数 `src/shared/webDebugCard.ts`（`sanitizeWebDebugCard` 只认四类形态并限制 `url` / `prompt` / `summary` 条数与长度、`n` 上界，限长走 `@shared/text` 的 `cutText` 码点安全切分，**绝不截断发给 agent 的原始报告正文**）；`QueuedMessage` / `OutboxEnqueueRequest` / 远程队列投影类型全部带该字段，`OutboxStore` 在克隆 / 加载 / 入队三处清洗；主进程出队 `dispatchQueuedItem` 随 `prompt` extras 下发、`steer` 第 9 参与 `user.echo` / `turnOrdering` 同步透传；历史消息与队列经 `settingsProjection` / `RemoteProjectionSubscriber` 投影前同样消毒。
- **队列行摘要与编辑守卫**：桌面 `QueuePanel.tsx` 与手机 `mobile/src/pages/session/SessionQueueRows.tsx` 经 `formatWebDebugCardQueuePreview` 统一显示 `网络 · 22 条`（有附言时追加 `· 附言`），并对带卡片的队列项**隐藏编辑钮**（`Composer` 队列回填与手机 `SessionPage` 双层守卫拦截），避免编辑把卡片元数据静默剥掉、重发后退化成纯文本。
- **手机端同构展示**：新增 `mobile/src/components/WebDebugMagicCard.tsx`（四类图标 / 标题 / URL / 附言 + 最多 3 条摘要，原始报告折进 `<details>`），接入 `MessageBubble.tsx` 的用户气泡与 `useQueueTransitions.ts` 的 `disp-*` / `steer-*` 桥接气泡，历史消息与队列出队后不再铺原始网络报告。

**验证与待实测**：定向 `npx vitest run` **32 文件 / 267 例全绿**（`WebDebugDrawer` 39 例含重入与迟到确认、`webDebugCard` 含代理对切分、`chatStoreWebActions` 含清理失败 / 超时 / 重入、`OutboxStore`、`sessionQueueCoordinator.webDebugCard`、`MessageBubble.webDebugCard`、`SessionQueueRows.webDebugCard`、`QueuePanel`、`mobilePromptDelivery` 等）；末笔改动后 `tsc` 四段 exit 0、11 项静态门禁全绿、本会话文件 `oxlint` 0 新增违规；Kimi XAgent 5 轮只读复审终轮 0 P0 / 0 P1 / 0 P2。按契约 417 **未跑全量**。**待用户实测**：① 会话运行中从调试抽屉发送「网络」→ 弹「已加入等待队列」、队列行显 `网络 · N 条`、不报引擎并发错，回合结束自动出队且消息流内仍是可折叠卡片；② 发送时点取消或连续点发送 → 只投递一次、勾选不被误清；③ 已归档会话发送 → 报错阻止且勾选 / 弹窗保留；④ 手机端同一会话的调试卡折叠渲染、队列行不可编辑。

**行为口诀**：**「调试数据也是一个附件身份 —— 忙就排队，卡要跟着走完队列与双端；清单只在受理后才清」**。

## 调试抽屉双行工具栏重排（方案 B：主控归一行 · 面内筛选与布尔开关归二行 · 控制台级别胶囊带计数，2026-11-30 · 契约 730）

**背景与判据（功能设计遗漏 / 交互设计收口）**：用户附两张截图指出「**内置浏览器打开调试面板，网络 tab，下面三个点，点击后右侧弹出，不妥**」「**全部 tab，下面那个全部 select 我觉得不协调**」，要求重新设计；在两版排布里选定 **方案 B（主控上提、开关归第二行）**，并追加「网络布尔开关**直接平铺**」「控制台胶囊**最好附带条数**」。核对根因两处：① 网络「更多」按钮 2026-10-20 从头部右侧迁到第二行最左端时，浮层容器仍写死 `right-2` —— **方向锚点没跟着触发钮走**，点左边却从最右侧「发送全部」下方弹出；同时宽抽屉第二行左端只有一枚 `···`、右端空出一大段，读不出主次。② 控制台级别筛选是唯一带方框边框的原生 `<Select>`（与 tab 胶囊 / 网络类型 chip 行不是一族，4 个选项还要二次点击），且它是 `document.body` portal，抽屉贴底时向上翻转会与原生 `WebContentsView` 的 airspace 打架。

**落地实现（`src/renderer/src/components/WebDebugDrawer.tsx`）**：

- **两行职责收口（方案 B）**：第一行固定「控制台 / 网络 / 存储 → ⊘ 清空 → 关键词过滤框 → 发送主 CTA（常驻右上角）」；第二行左侧放**当前 tab 专属**筛选/动作，右侧固定放置跨 tab 布尔开关「☑ 保留日志（存储 tab 隐藏）/ ☑ 全选」。窄抽屉（< 460px）里清空按钮收紧为图标、发送按钮只留数字 + 图标，把宽度让给过滤框。
- **控制台去 `<Select>` 改内联条数胶囊**：第二行左侧 `FadeScroll` 横向胶囊 `全部 / 错误 / 警告 / 日志`，选中态 `bg-accent/15 text-accent`；每枚右侧灰色等宽计数按**未筛选全量**算（`错误 > 0` 红字、`警告 > 0` 琥珀字），切换只过滤列表、计数不随之归零（与网络类型 chip 行同口径）。
- **网络布尔开关宽态平铺、窄态左锚定浮层**：`≥ 460px` 直接在第二行左侧平铺自绘 `仅失败` / `隐藏 CORS 预检`（与「保留日志 / 全选」共用同一 `DbgCheckbox`，一次点击即生效，不再多一次展开）；`< 460px` 收进左端 `···`，浮层 `left` 取触发钮实时 `getBoundingClientRect()` 相对抽屉矩形的左缘、`top` 取按钮底边 + 4px，并夹在抽屉矩形内 —— 既不写死方向也不越进原生网页区；过滤生效时按钮右上角亮黄点（仅网络 tab）。
- **存储 tab 补图文刷新**：孤立 20×20 小图标补成 `[↻ 刷新]`，与「清空」同级同高。
- **`DbgCheckbox` 抽成 `forwardRef` 组件**：`<Tip>` 需要给触发器挂 ref，函数组件直挂会告警且提示不生效；对外只透传 `checked / label / onClick` 与 `menuItem` 两档排版，`type` / `role` 由组件内部固定（契约 219 自绘 checkbox）。

**验证与待实测**：`npx vitest run src/renderer/src/components/WebDebugDrawer.test.tsx src/renderer/src/components/WebBrowserPanel*.test.tsx` → **3 文件 / 52 例全绿**（本会话新增：控制台胶囊计数、方案 B 两行顺序与存储 tab 隐藏项、宽态平铺、窄态浮层左缘对齐且不含原生 input）；`webDebugNetFilter.test.ts` 12 例全绿；`hooks-guard` / `airspace-guard` / `ui-guard` / `check-reuse` / `arch-budget-guard` 全绿，改动两文件 `oxlint` 0/0；按契约 417 **未跑全量**（同工作树 `changeTracker*` 与 `CodexAdapter.test.ts` 的在途改动会阻断全仓 `typecheck:web` / `lint`，与本改动无关，未触碰）。**待用户实测**：① 宽抽屉下第一行为「Tab / 清空 / 过滤框 / 发送」、第二行左为面内筛选、右为「保留日志 / 全选」；② 控制台胶囊点击只过滤列表且计数不变；③ 拖窄到 < 460px 后 `···` 浮层贴在按钮左下方（不再从右侧弹出）；④ 存储 tab 只剩「全选」且「刷新」是图文钮。

**行为口诀**：**「一行只放面板级主控，面内筛选与开关归二行；浮层方向跟钮走，别拿写死的 `right-*` 去追一个搬过家的按钮」**。

## 元素拾取并入页面批注 + 批注 Esc 跨窗退出（2026-11-30 · 契约 731）

**背景与判据（功能设计遗漏 / 双入口收口，非纯代码 bug）**：用户附调试抽屉截图报障「**内置浏览器，这里的网页拾取，按 esc 无法退出，再点击图标也无法退出**」，并追问「**这个和内置浏览器的批注功能重复了吧？**」。核对后确认两件事：① 调试抽屉的「拾取元素（截图 + DOM）」与顶栏「页面批注」共用同一注入层、同一 `elementInfo()`（selector / Vue·React 组件路径与源码 / 元素文本 / 关键样式 / 元素盒）与同一元素裁图，唯一差异只有 `outerHTML` 片段 —— 它是 2026-08-16 引入的早期单元素版批注，后来批注本身已长成完整设计反馈，于是成了**重复入口**。② 该拾取只规划了「点元素 → 确认卡 → 发送」这一条正向路径，退出路径三处都漏了：拾取中按钮 `disabled` 且没有取消 IPC（再点图标无反应）；`Esc` 只监听了 `WebContentsView` 顶层页面（点抽屉按钮后键盘焦点仍在主窗，焦点落进 iframe 时顶层 `window` 也收不到）；收起抽屉不通知主进程，还会留下 5 分钟挂起的 promise。

**落地实现**：

- **元素 HTML 并入批注（`src/main/webbrowser/annotationLayer.ts`）**：输入卡新增 `.hi` 复选项「附带元素 HTML / Attach element HTML」，**默认不勾选**（`showCard` 每次重置为 `false`）；自由框选（`info.region`）与外部站点收紧（`regionOnly`）下隐藏。勾选后读取命中元素 `cardTarget.outerHTML`，超过 100,000 码元时按 UTF-16 代理对安全边界回退一位截断并标 `htmlTruncated`，随 `submit` 载荷上报。注入层另删除 `startDomPick` / `stopDomPick` / `.pickhint` / 拾取专用 crosshair 样式与监听。
- **主进程复核（`src/main/webbrowser/webAnnotationRecorder.ts`）**：`submit` 分支经 `sanitizeSubmittedHtml` 用 `@shared/text` 的 `cutText` 复核截断，**外部站点与框选一律剥离 `html`**（与注入层隐藏双保险）；删除 `domPick` / `resolveDomPick`、`dom-pick` / `dom-pick-cancel` 回包处理与 5 分钟定时器。
- **类型与全链清理**：`WebAnnotation` / `AnnotationSelection` 增可选 `html` / `htmlTruncated`（`webBrowser.ts` / `domain/session.ts` / `chatStoreWebActions.webAnnotationToSelection`，`selectionChips.isChatSelection` 校验）；`WebDomPickResult`、`IPC.webDomPick`、`WebTab.domPickPending` / `domPickTimer`、`resolveDomPick` 及 `webBrowserIpc` / `preload` / `WebBrowserService` / `webTabLifecycle` / `webAgentBridgeHost` 的接线全部移除；脱敏闸 `WebSendKind` 去掉 `'dom'`，`WebSendConfirmDialog` 类别表与中英文案同步删除。
- **序列化与查看**：`serializeAnnotationSelection` 在 `sel.html` 存在时输出 `HTML:`（截断时 `HTML (truncated):`）块，围栏长度按片段内最长反引号串动态加一（元素 HTML 自带的反引号不会提前闭合块）；桌面 `SelectionViewerModal` 的批注详情新增「元素 HTML / Element HTML」只读区（`max-h-72` 自身滚动、截断显黄字提示），手机端 `SelectionViewSheet` 直接展示同一序列化结果。
- **调试抽屉删掉独立拾取（`WebDebugDrawer.tsx`）**：Crosshair 按钮、等待提示条、拾取确认卡（`pickResult` / `pickDraft` / `pickSending` / `pickPaste`）、`buildDomPickMessage` 与 `dataUrlToAttachment` 全删；抽屉提示词弹窗保留。
- **批注 `Esc` 三条退出路径**：① 页面已聚焦 —— 仍由注入层自己的 `keydown` 处理（命中即退出批注态）；② 主窗内嵌面板 —— `WebBrowserPanel` 在「`annotating` + `hasView` + `panelOpen` + 非弹出态 + 无 airspace 浮层 + 无菜单 / 报错复核 / 录制复核 / 查找条 / 地址栏聚焦 / 清单行内编辑」时用 `useEscClose` 调 `webAnnotate(sessionId, false)`；③ 弹出窗 chrome —— `popup/main.ts` 的 window `keydown` 顺序固定为「权限确认答复 → 地址栏 `blur()` → 退出批注」，输入法组合态直接放行。

**验证与待实测**：定向 `npx vitest run` **14 文件 / 202 例全绿**（`annotationLayer` 31 例含「HTML 默认关 / 勾选附带 / 框选与外部隐藏 / `startDomPick` 已移除 / 代理对截断」、`webAnnotationRecorder` 7 例含 HTML 复核与外部剥离、`selectionChips`、`chatStoreWebActions`、`WebBrowserPanel.popupFocus` 含主窗 `Esc` 退出且地址栏聚焦 / 折叠态不误退、`WebDebugDrawer` 等）；改动文件 `oxlint` 0 error（`src/preload/index.ts` 4 条存量未用类型导入 warning，未触碰）。按契约 417 **未跑全量**。`tsc` 本会话文件零错误；终态 `typecheck:node` / `typecheck:web` 被并行会话在途的 `src/main/engine/cliUpdateRollback.ts` / `cliUpdateState.ts` 5 处类型错误阻断（未触碰）。**待用户实测**：① 调试抽屉发送按钮左侧不再有十字准星，Console / Network / Storage 外发照常；② 触发批注后**不点网页**直接按 `Esc`（主窗内嵌 / 独立弹出窗各一次）→ 立即退出；地址栏聚焦时第 1 下只失焦、第 2 下退出；③ 批注元素时「附带元素 HTML」默认关，勾选提交后选区详情出现「元素 HTML」、发给 Agent 的消息带 `HTML:` 段（`html` 围栏块）；外部站点框选不出现该选项。

**行为口诀**：**「同一个元素只能有一个拾取入口 —— 截图与定位早就在批注里，`outerHTML` 别再单开一套；能进得去的模式，都必须能按 Esc 出来」**。

## 弹出窗下载入口唤回主窗 · 下载抽屉清空失败可见化 · chrome 悬浮提示改用内置 Tip（2026-11-30 · 契约 732）

**背景与判据（三处都属功能设计遗漏，非纯代码 bug）**：连续三条用户报障 ——「**内置浏览器弹出后，点击下载按钮没反应**」「**下载栏顶部右上角那个垃圾桶图标，点击没反应**」（澄清为「**终态记录仍在**」）「**弹出浏览器的那些按钮没有用程序内置 tip**」。① 下载抽屉只住主窗「网页」面板，弹出窗按钮经 `webShortcut: downloaddrawer` 转发这一跳本来就有，但**没规划「主窗必须被唤到最前」**：弹出窗按契约 711 每次弹出即最大化，抽屉即使在主窗打开了也被整块盖住 —— 用户看到的就是「点了没反应」。② 清空只规划了成功路径：`webDownloadClear` 失败被 `.catch(() => undefined)` 吞掉（与契约 306「一次性反馈必须可见」相悖），失败后也不回拉权威快照，主进程已清而界面仍留旧记录；垃圾桶还被 `Tip` 双层包裹（`IconButton` 内部已自带 `Tip`，外层再包会触发 ref 告警）。③ 弹出窗 chrome 是原生 TS 页（`src/renderer/popup.html` + `src/renderer/src/popup/main.ts`），**不在 React 树里**，所有提示都写成 `.title` 原生提示，与「所有悬浮提示一律用 `Tip.tsx`、禁止原生 `title`」的强制规范分叉。

**落地实现**：

- **主进程先唤回主窗再转发（`src/main/webbrowser/WebBrowserService.ts`）**：`downloadDrawerToggle()` 改为先 `focusMainWindow()`（`bringToFront`：最小化先 `restore`、隐藏先 `show`、再 `moveTop` + `focus`，X11 / Win32 异步 restore 由既有 `restore` 一次性监听补一拍）再委托 `WebDownloadHost`，与「发送报错给 Agent」同款分工。`webPopupBringToFront.test.ts` 新增用例钉住「主窗最小化 → 点下载 → `restore / moveTop / focus` 且 `webShortcut: downloaddrawer` 照常外发」。
- **清空失败不再静默（`src/renderer/src/components/WebDownloadDrawer.tsx`）**：`clearDone` 改 `try / catch` —— 成功写回返回的权威清单；失败记 `rlog.warn('web.download', …)` 并按契约 306 弹 `showToast({ kind: 'error' })`（原因经 `stripIpcError` 剥掉 IPC 包装前缀），随后**重新拉 `webDownloadSnapshot` 对账**，避免「主进程已清、界面仍留旧记录」。同时删掉垃圾桶外层重复的 `Tip`（`IconButton` 的 `label` 已是 tooltip 与 `aria-label` 的唯一真源），`bare` 外观逐字节不变。
- **新增弹出窗 Tip 适配层（`src/renderer/src/popup/popupTip.ts`）**：复用真正的 `Tip.tsx`，以 `forwardRef` 触发器（`useImperativeHandle` 直出既有 DOM 节点、`useLayoutEffect` 把 Tip 注入的 `pointerenter / pointermove / pointerleave / pointercancel / pointerdown / click` 挂到原节点）实现**零包裹节点** —— 按钮留在原 DOM 位置、原点击监听不受影响；`setPopupTip(target, content, { onlyOverflow, preserve, ariaLabel })` 幂等复用同一 React root，并同步 `aria-label`（原生 `title` 兼作无障碍名称，换 Tip 后不能丢）；`unmountPopupTips(parent)` 供整段重建前清理，`preserve` 留给复用节点（Linux 窗口三键）；`popupTipLines(...)` 输出多行结构化文案（不再用 `\n` 字符串，Tip 不折叠换行）。
- **全量接线（`src/renderer/src/popup/main.ts`）**：工具栏 12 个静态钮、动态文案（下载 `进行中 / 未查看` 计数、录制三态、批注计数与清单、DevTools 位置、置顶开关）、会话胶囊（两行文案 + 合并 `aria-label`）、页签（挂到 `.label` 而非整个页签 —— 页签本体与关闭钮是嵌套热区，各挂一棵会同时弹两层）、关闭 / 新建、Linux 窗口三键（`preserve`）以及权限弹层里可能截断的 URL / 未知权限名（`onlyOverflow`）全部改走 `setPopupTip`；`applyTabs` 在 `replaceChildren` 前 `unmountPopupTips(tabStrip)`，避免全量重建留下孤儿 root。页签无冻结 / AI 状态时只 `onlyOverflow`，标题未截断不弹窗。
- **弹出窗样式同源（`src/renderer/popup.html`）**：删掉 6 处静态 `title`，补 `--bg-panel / --ink / --line / --motion-tip` 变量（映射到既有 `--bar-bg / --bar-fg / --bar-border`）与 `.tip-in / .tip-out` 关键帧，使内置 Tip 的面板色、边框与进出场动画与主窗一致。

**验证与待实测**：`npx vitest run src/main/webbrowser/webPopupBringToFront.test.ts` **12 例全绿**（含新增唤回用例）；`WebDownloadDrawer.test.tsx` 11 例 + `downloadStore.test.ts` 13 例 + `chatStoreWebActions.test.ts` 5 例 = **29 例全绿**（含新增「清空保留在途」「失败重拉快照 + Toast」）；Tip 链 `popupTip` / `Tip` / `themeTokens` / `typography` / `wcoSafeArea` / `i18nEnglishPurity` **6 文件 53 例全绿**。末笔 `npm run typecheck`（node / web 含全链静态门禁 / mobile / tests）与 `npm run build` 通过。真实 Chromium 双探针：① 英文界面 420 / 360 / 320 三种宽度下「悬停 → 按下 → 延迟释放」点垃圾桶 → 终态消失、在途保留；② 直接加载构建后的 `out/renderer/popup.html`，**28 项检查全过**（零原生 `title`、13 个工具栏钮 + 会话胶囊 + 页签 / 关闭 / 新建 / Linux 三键各自只弹一棵内置 Tip、主题面板色 `rgb(28,27,24)`、Tip 可见期间改下载计数即时生效、原点击行为保留、顶栏仍 36 + 38px）。契约 203 反证：清空失败用例先红后绿；把 `popupTip` 换成不渲染 Tip 的退化实现 → 3 例按预期报红、恢复后绿；去掉 `aria-label` 同步 → 对应用例报红。按契约 417 **未跑全量**；`npm run scope:check` 被同工作树他会话在途的 6 个文件（`engine/session` / `xagent` / `desktopEventProjector`）阻断，与本次改动无关，未触碰。**待用户实测**（需重启应用让主进程改动生效）：① 弹出内置浏览器 → 最小化主窗 → 点弹出窗下载图标 → 主窗回到前台、右侧「网页」面板展开下载抽屉、网页仍保持弹出；② 抽屉里点垃圾桶 → 终态记录消失、在途下载保留；若清空失败会弹出带原因的红色 Toast 并按权威快照对账；③ 悬停弹出窗任一按钮 / 会话胶囊 / 页签 / 关闭 / 新建（Linux 另有窗口三键）→ 出现程序内置样式 Tip（不是系统白底提示），截断页签才弹、冻结 / AI 页签附状态行。

**行为口诀**：**「抽屉与复核都住主窗 —— 弹出窗只转发不够，得先把主窗拽到最前；清空失败不许静默，先报原因再按权威快照对账；非 React 的 chrome 页也要用同一颗 Tip，别让原生 `title` 在弹出窗里另立一套」**。

## 内置浏览器页签跨重启恢复（Chrome 式惰性唤醒，2026-12-01 · 契约 743）

**背景与判据（功能设计遗漏，非纯代码 bug）**：用户问「如果程序重启，内置浏览器之前打开的页签就都没了？怎么处理好呢」，随后拍板「chrome 的机制挺好，你结合 cyberslots 现状实现一版」。内置浏览器的视图组与页签自始只按**进程内生命周期**规划 —— `WebBrowserService.groups` 是纯内存 Map，退出 `dispose()` 销毁全部 `WebContentsView` 并清表；跨重启持久化只覆盖登录态分区（`persist:browser-*`）、书签与 URL 池，页签集合本身没有任何落点。重启后再打开「网页」面板只剩空态，之前的页面要逐个从书签 / 历史重找。

**落地实现**：

- **持久化真源（新增 `src/main/webbrowser/webTabRestoreStore.ts`）**：`userData/web-tabs.json`（`writeJsonAtomicSync` 原子写 + `readJsonFile` 损坏留证）；`pushState` 驱动 `noteGroup` 防抖 800ms 落盘，`dispose()` **先 `flush` 再销毁视图**（顺序反了会把空表写回）。
  - **收什么**：只存 `owner === 'user'` 且非隔离分区（`!ephemeralPartition && !partitionOverride`）的页签；空白 / `about:blank` / 被 `fileNavGuard` 拦截的本地文件一律跳过，`agent` 页签不落盘。
  - **隐私与体积**：http(s) 保留 query/hash（还原单页路由），只剥 URL 内嵌 `username`/`password`；单组最多 20 条、全库按 `updatedAt` 保留 100 组；**URL 与标题绝不进日志**（只记组数 / 页签数）。
- **零内存恢复（`buildRestoredGroup` / `createRestoredTab`）**：快照还原为 `frozen: true / keepAlive: false / view: null` 的占位组；`syncSessions` 按存活会话对账，只恢复「未归档、`root` 未变、本轮尚未驻留」的会话，删除 / 归档 / 换根条目同步剔除。**启动阶段零 `WebContentsView`**，但页签清单与右侧栏 Globe 高亮照常经 `pushState` 推给渲染层。
- **惰性唤醒（Chrome「继续浏览上次打开的网页」语义）**：
  - 打开面板（`setBounds` 收到非空矩形）→ `activateTab` + `evictLru`；
  - 点页签 → `activateTab` 重建视图并加载该页 URL；
  - 地址栏 / 聊天链接导航 → 新增 `thawTabForNavigationImpl`（`webTabLifecycle.ts`）：只为**即将进行的导航**建视图，不重载旧 URL；
  - `reload` / `popToggle` 先唤醒再动作；`open('')`（通知等空 URL 入口）唤醒活动冻结页签；
  - 主窗 `dom-ready`（HMR / reload）后置 `rendererNeedsSync`，下一次对账补推已有组状态，避免渲染层 `webViews` 停在空态。
- **LRU 口径收口（`webTabLifecycle.ts`）**：`evictLruImpl` 只统计含非冻结页签的「存活组」，全冻结占位组既不计入 `liveCount`、也不会被 `viewLruLimit` 淘汰 —— 否则在别的会话开新页签时，会把尚未唤醒的恢复组整组销毁（表现为「恢复看似成功、一点就没了」）。
- **清理出口**：`close()`、关闭最后一个页签、会话归档 / 删除 / `root` 变更、以及 `settings.browser.restoreTabs` 由开转关（`settings.onChanged` → `clearAll()`）都清除对应快照；由关转开时重新 `flush` 当前存活组。
- **设置项**：`settings.browser.restoreTabs`（默认 `true`，`sanitizeBrowserSettings` 对非法值回落默认）+ 设置页「浏览器 → 通用 → 重启时恢复上次打开的页签」（`SettingsWebBrowser.tsx`，中英双语文案 `webSetRestoreTabs` / `webSetRestoreTabsHint`）。

**验证与待实测**：定向 `npx vitest run` 两批 **12 文件 / 233 例 + 4 文件 / 63 例全绿**（新增 `webTabRestoreStore.test.ts` 9 例、`webTabRestore.integration.test.ts` 2 例，`webTabLifecycle.test.ts` 扩至 4 例，`settings.test.ts` 补 `restoreTabs` 消毒 2 例；其余为 `webContextMenu` / `popupOverlay` / `captureDebugger` / `webPopupBringToFront` / `webAgentBridgeHost` / `webLru` / `BrowserServiceBuiltin` / `WebBrowserPanel.airspace` / `WebBrowserPanel.popupFocus` / `ChatView.webRail` / `i18nParity` / `i18nEnglishPurity`）；收尾复跑 6 文件 / 112 例全绿。`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0，改动文件 `oxlint` 0 warning / 0 error。按契约 417 **未跑全量**。**待用户实测**：① 某个工作区会话开 2 个页签（含带 `?query` 的地址）后退出重启 → 该会话 Globe 高亮，打开面板页签仍在、当前页自动加载、其余带雪花休眠标记，点一下才加载；② 另一会话也开过网页，重启后不点它直接再重启 → 第二次仍在；③ 关闭内置浏览器 / 关掉最后一个页签 / 归档会话 / 关闭设置开关后重启 → 对应会话不再恢复。

**行为口诀**：**「落盘的是页签集合，不是页面内存 —— 重启只还原休眠占位（`frozen` + 零 view），点开面板、切页签或导航时才建视图；LRU 只数活组，退出先 flush 再销毁」**。

## 外发审批卡进桌面消息流 · 引擎侧 MCP 超时不再抢跑（功能设计遗漏补齐，2026-12-01 · 契约 749 / 750）

- **背景**：browser use 的写动作审批与外发链路与 computer use 完全同构（`BrowserService` → `ApprovalBroker` → `SessionEventRouter.emitExternalEnvelope`）。排查「computer use 不可用」时确认：这条外发旁路只盖序戳与 `runtimePatch`，未做 `maybeNotify` 与 `messageStore.fold`，而桌面 `PermissionSheet` 只读 `ui[sessionId].messages` —— 因此 **browser 审批卡同样从未在桌面显示过**，也没有系统通知，用户只能等 120s 超时。
- **改法**：`emitExternalEnvelope` 入口先 `flushBatchNow()` 排空 `'session'` 车道（`'tool-approval'` 的 `ops` 依赖前序锚点 `afterId`），再「先 `maybeNotify`（折叠前，`requestId` 去重只比对历史卡）后 `messageStore.fold` 产出 `ops`」；折叠 / 运行时归约失败按契约 583 置 `resync: true` 并省略 `ops` / `runtimePatch` / `digest`；非活跃回合产出 `ops` 后同步 `flush`。Pi 侧内置 MCP（含 `cyberslots-browser`）显式下发 `timeout` 覆盖 Pi 默认 60s（契约 750），避免引擎先于宿主审批失败。
- **待用户实测**：内置浏览器写动作（`navigate_page` / `click` / `fill` / `screenshot` 之外的敏感项）与 `mock_route` 凭据级规则 → 桌面即时出审批卡并可正常应答；60s 后才应答不再出现 `MCP request timed out`。详见 [04-32-computer-use.md](04-32-computer-use.md) 同日小节与 [index.md](../index.md) 同日条目。

## 对话链接不再抢占既有页签 · 页签上限默认 20 与超限轻提示（功能设计遗漏，2026-12-03 · 契约 765）

**背景与判据（功能设计遗漏，非纯代码 bug）**：用户附截图报「**对话框里给了我三个链接，我打开三个后面就抢占前面的页签，不合理吧？**」，随后问「**为何上限才 8 个？**」并拍板「都处理，默认 20 吧，超出默认给提示」。核对确认：① 内置浏览器从 V1 单页签扩到多页签后，`WebBrowserService.open`（对话链接 / 终端 URL / 文件预览 / 通知唤醒四条入口共用）在组已存在时仍沿用单页签时代的 `navigateExisting(this.activeTab(g))` —— 直接把 URL 灌进**当前活动页签**，于是第 2、3 个链接覆盖前两个；若活动页签是重启恢复的休眠页签或 `owner === 'agent'` 的页签，同样被原地顶掉（对比之下页面内 `target="_blank"` / `window.open` 早在 `windowOpenPolicy` 里就是新开页签，两条通道口径分叉）。② 上限 8 是单页签时代按「每个非冻结页签 ≈ 一个全速常驻 Chromium 渲染进程」定的保守值，从未按「面板里挂几份文档 / 参考页」的日常容量重估，且与「用户页签默认 `keepAlive: true`」组合后既不够用、又在满额时连 agent 想开测试页签也被挡。两者同属「只按早期单页签定位规划，未按多页签落点策略与日常容量重估」。

**落地实现**：

- **落点规划收敛为纯函数（新增 `src/main/webbrowser/webTabOpenPolicy.ts`）**：`planWebOpen(tabs, activeTabId, target, tabLimit)` 按序返回四种落点 —— ① `activate`：已有**同 URL 的用户页签**（活动页签优先命中），崩溃 / 错误态且未冻结时带 `reload: true`，冻结页签只唤醒不重载；② `reuse-blank`：当前活动页签是**未导航过的空白用户页签**（`owner === 'user'` + `status === 'ready'` + `navSeq === 0` + 无 `pendingUrl` + `url` 为 `''` / `about:blank`）；③ `new-tab`：未达上限；④ `limit-reached`：已达上限并回带上限值。URL 比对经 `canonicalOpenUrl`（`new URL().href` 规范化大小写与默认尾斜杠、保留 query/hash），加载中 / 失败态页签按 `effectiveTabUrl`（优先 `pendingUrl`）参与比对，快速连点同一链接不会开出一排页签；`agent` 页签永不参与命中或复用。
- **服务端分流（`src/main/webbrowser/WebBrowserService.ts`）**：`open()` 拿到 plan 后分四支 —— `activate` 走 `activateTab`（`tab.dead` 时 `recreateTab`，非冻结且 `plan.reload` 才 `loadTabUrl`）、`reuse-blank` 走 `thawTabForNavigationImpl` + 切到该页签 + `loadTabUrl`、`new-tab` 走既有 `newTab`、`limit-reached` 直接 `return { ok: false, reason: 'tab-limit', limit }`（**不落任何导航、不覆盖任何页签**）。页签上限统一读 `tabLimit()`，`buildState.tabLimit` 与右键菜单「在新页签打开」置灰判据同源；`WebTab` 新增 `pendingUrl`（`loadTabUrl` 置位、导航落定清除）支撑上面的去重比对。空 URL 的 `open('')`（网页通知激活 / 独立窗唤回）语义不变。
- **默认上限 8 → 20 与旧配置迁移**：`src/shared/webBrowser.ts` 新增 `WEB_TAB_LIMIT_DEFAULT = 20`、`WEB_TAB_LIMIT_MIN`·`WEB_TAB_LIMIT_MAX = 1`·`50`、`WEB_VIEW_LRU_LIMIT_DEFAULT`·`MIN`·`MAX`；`settings.ts` 的 `DEFAULTS.browser`、`settingsGroupSanitizers.sanitizeBrowserSettings` 的 clamp 区间、`webTabRestoreStore` 的落盘截断上限（`MAX_PERSISTED_TABS`）与 `pendingForSync` 的兜底值全部改读这组常量（此前 8 / 20 各写一份）。`SCHEMA_VERSION` 2 → 3 新增一条 append-only 迁移：**只把仍等于旧默认 8 的 `browser.tabLimit` 升为 20**，用户自行改过的非 8 值原样保留（迁移前旧文件照常另存 `.v2.bak`）。设置页「标签页上限」可填范围放宽到 1–50，提示文案改为「标签页上限 1–50；常驻视图上限 1–20，超出常驻上限的视图按最久未用销毁」（`LimitField` 改为接收 `min` / `max`）。
- **超限轻提示（三端同口径）**：`webOpen` / `webTabNew` 的 IPC 返回类型由 `void` 改为 `WebTabOpenResult`（`ok` / `reason?: 'tab-limit' | 'invalid-url'` / `limit?`）—— 对话链接经 `chatStoreWebActions.webOpenInPanel`、主窗面板「+」经 `WebBrowserPanel`，命中 `tab-limit` 时 `showToast({ kind: 'warn' })` 弹新文案 `webTabLimitToast`（带实际页签上限，提示「关闭部分页签或在设置中调高上限」）；弹出独立窗「+」命中时在按钮下方 `showHint`。三条入口都**不静默失败**。

**验证与待实测**：定向 `npx vitest run` **25 文件 / 391 例全绿** —— 新增 `webTabOpenPolicy.test.ts` 7 例（规范化比对、空白判据、四落点、`agent` 页签不命中）；`webPopupBringToFront.test.ts` 扩至 15 例（连续打开 3 个不同链接依次新开并激活、前两个页签 `loadURL` 未被改写；空白页签原位复用且同 URL 切回不重载；`tabLimit = 2` 时第 3 个链接返回 `{ ok: false, reason: 'tab-limit', limit: 2 }` 且不覆盖既有 / 冻结页签，满额时点已开链接仍可唤醒）；`schemaVersion.test.ts`（v2 → v3 只迁 8、保留自定义值）、`settings.test.ts`、`webTabRestoreStore.test.ts`、`chatStore.webOpenPopped.test.ts`（`tab-limit` 弹 Toast）补齐用例，`RaceManager.engineMigration.test.ts` / `race.journey.test.ts` 跟随 `SCHEMA_VERSION = 3`。可失败性自检：把 `planWebOpen` 临时改成恒返回 `new-tab` → 上述两个浏览器用例 6 例按预期报红，复原后转绿。终态 `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0，本会话允许面 24 个文件 `oxlint` 0 warning / 0 error，`npm run verify:artifacts` 通过；按契约 417 **未跑全量**。**待用户实测**：① 对话里连续用内置浏览器打开 3 个不同链接 → 依次新增并激活 3 个页签、前两页内容不变；② 再点第一个链接 → 直接切回该页签，不新增重复页签；③ 点「+」建空白页签后点对话链接 → 直接在该空白页签加载；④ 设置 › 内置浏览器 › 高级 → 旧默认 8 已自动变 20、可填 1–50；⑤ 把上限临时设为 3 并开满，点第 4 个链接 → 不覆盖既有页签，顶部弹「内置浏览器标签页已达上限（3 个）…」警告（英文版对应英文提示）。

**行为口诀**：**「打开链接是『找落点』不是『导航当前页』 —— 同页就去、空白就填、都没有才新开；满了就提示，绝不拿别人的页签垫背」**。

## 未输入地址时的空态入口全放开 · builtin 控制态势条下线（功能设计遗漏收口，2026-12-04 · 契约 721 / 771）

**背景与判据（功能设计遗漏，非纯代码 bug）**：用户附面板截图提「内置浏览器没有输入地址时，也应该可以点击除了发送报错给 agent 之外的其他按钮。并且把下面那行什么内置浏览器控制运行中去掉」。核对源码确认两处归属错位：

1. **空态被按「无视图 = 全部禁用」一刀切** —— 工具条每个按钮的 `disabled` 判据都是 `!hasView`（`webViews[sessionId]` 尚未建组），等于把「有没有已载页面」当成「能不能用这个入口」。于是未输地址时：刷新、DevTools、调试抽屉、放大（dockFocus）、弹出独立窗、「···」菜单里的视口档位 / 硬刷新 / 清理数据（保留登录 / 全部）/ 关闭浏览器全部点不动，而它们本身并不需要已载页面 —— 调试抽屉只是采集缓冲为空（空态即列表为空）、DevTools 可以先开再导航、弹出窗可以先出窗再输地址、视口档位是组级设定。真正依赖页面数据与历史的入口（前进 / 后退 / 发送报错给 Agent / 批注 / 录制 / 书签星标）才是该禁用的。
2. **应用级全局控制态被挂进单会话 dock** —— 地址栏下方那条 `data-builtin-control-strip`（状态点 + 报错 `Tip` + 「停止服务 / 重试」）承载的是 browser use 全局单例的运行状态与启停，与契约 721「全局控制态只上标题栏、不进单会话 dock」的归属口径分叉（该条是 2026-11-28 双胶囊收口时的遗留）。

**落地实现**：

- **渲染层放开空态入口（`src/renderer/src/components/WebBrowserPanel.tsx`）** —— 移除 10 处 `disabled={!hasView}`：刷新、DevTools、调试抽屉、放大、弹出独立窗、视口档位预设（5 项）、硬刷新、清理数据（保留登录）、清理数据（全部）、关闭浏览器；调试抽屉由 `{drawerOpen && hasView && <WebDebugDrawer/>}` 改为 `{drawerOpen && <WebDebugDrawer/>}`（无页面也可展开，采集为空就是空态）。**明确保留**的禁用：前进 / 后退（`!view?.canBack` / `!view?.canForward`）、发送报错给 Agent（`!hasView || errTotal === 0`）、批注与录制（`!view?.annotateSupported`）、书签星标（无 `http(s)` 当前页）、页签冻结 / 关闭与「+」的既有条件。
- **主进程按需建组（`src/main/webbrowser/WebBrowserService.ts`）** —— 新增 `ensureGroup(sessionId, root = '')`：已有组直接复用，否则 `createGroup(sessionId, '', root, false)`（空白 tab，不导航）并 `evictLru`。`toggleDevtools` / `popToggle` 收 root 形参并改为「先 `ensureGroup` 再动作」，不再「无组就静默 return」；`webBrowserIpc.ts` 的 `webOpenDevtools` / `webPopToggle` 补传 `cwdOf(sessionId)` 作 root（分区与工作区归属同源）。`setViewport` 无组时不丢弃档位：写入 `pendingViewports` 再 `pushOff`，`pushOff` / `getState` 的 off 状态投影带上该档位（切档位在面板上立即可见），`createGroup` 建组时消费并删除暂存（`viewportPreset` 初值来源）；`close()`、`syncSessions` 的会话删除 / 归档对账都会清理暂存，避免跨会话残留。
- **态势条下线** —— 删除 `showBuiltinControlStrip` / `builtinSettingEnabled` / `browserSvc` 三个选择器与整段 `data-builtin-control-strip` DOM（状态点、报错 `Tip`、「停止服务 / 重试」按钮），全局控制态回归标题栏 `ControlStatusBadges` 一处；`src/renderer/src/i18n/domains/panels.ts` 的 `controlBuiltinActing` / `controlBuiltinReady` 文案键暂留未删（当前已无消费者），契约 721 补写该禁令。

**验证与待实测**：新增 `src/main/webbrowser/webEmptyStateActions.test.ts` 3 例（无组 `toggleDevtools` 自动建空白组并打开 DevTools、再点关闭；`popToggle` 自动建组并弹出独立窗；`setViewport` 暂存档位 → 回推 off 状态带该档位 → 后续导航建组继承）；`WebBrowserPanel.popupFocus.test.tsx` 新增 1 例（不设 `webViews`，逐一点验 10 个工具栏钮的 disabled 态与 `webReload` / `webOpenDevtools` / `dockFocus` / `webPopToggle` 落点、调试抽屉可展开、`···` 菜单 5 项可点并验证 `webSetViewport` / 硬刷新 / 两种清理 / `webClose` 实参）；`ControlStatusBadges.test.tsx` 把原「按运行时 `mode` 决定是否显示态势条」改为断言 running / starting / acting / error 四态下一律不出现该条。终态 `npm run typecheck` 四段（node / web 含 `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `contract-verify` 全链静态守卫 / mobile / tests）exit 0，本会话改动 6 文件 `oxlint --deny-warnings` 0 warning / 0 error，定向 `npx vitest run` **6 文件 / 51 例全绿**（按暂存树复跑）（余为 `WebBrowserPanel.airspace` / `webPopupBringToFront` / `devtoolsLifecycle` 回归）。按契约 417 **未跑全量**。**待用户实测**：打开右侧「浏览器」标签页不输地址 → 工具栏除前进 / 后退 / 发送报错给 Agent（三角感叹号）外均可点，地址栏下方不再有「内置浏览器控制运行中」整行；点 DevTools / 调试数据 → 就地建空白组并生效；点弹出独立窗 → 出窗后可继续输地址；「···」选 1280 → 再输地址建组后视口即 1280。

**行为口诀**：**「空态不是禁用态 —— 入口缺的是页面就等页面，缺的只是数据才该禁用；全局的东西只上标题栏」**。

## 自动操作不抢占窗口与输入焦点（导航 / 切页 / 弹窗 / 解冻全链路，功能设计遗漏收口，2026-12-04 · 契约 772）

**背景与判据（功能设计遗漏收口，非纯代码 bug）**：用户报「内置浏览器自动操作时可以不要抢占鼠标焦点吗？我还在输入框里输入呢就断了」。核对源码确认根因不是某处写错，而是**「不抢焦点」只被规划在「工具执行不强弹面板」这一层**：2026-09-12「静默后台优先」只规定 `BrowserService` 执行时不弹面板、不切会话，而后新增的三条通道各自都没有「焦点」这一维 ——

1. **视图构造没规划焦点**：agent 页签与用户页签共用 `WebContentsView`，构造时未显式关闭 Electron 默认的 `focusOnNavigation: true`，于是每次主帧导航（采集预热 `about:blank`、`loadURL`、`Page.navigate`、reload、后退/前进、冻结重建）都会 `SetInitialFocus()`，把焦点从 Composer / 地址栏抢进网页。
2. **CDP 桥没规划焦点**：Playwright 的 `page.bringToFront()` / `newPage()` 会下发 `Page.bringToFront`，桥原样转给宿主视图 ⇒ Chromium 侧 `Activate()+Focus()` 跨 `0×0` 视图甚至跨操作系统窗口强抢焦点。
3. **切页 / 解冻没规划焦点**：`agentActivateTab` 被 agent 的 `new_page({foreground:true})` / `show_page` / `resolvePage` 解冻复用时，会无条件 `restore()/show()/focus()` 独立弹出窗；`window.open` 原生客窗默认 `show:true`，即使 opener 早已失焦（用户在 Composer 打字、或已切去别的应用）也照样弹到最前。

**落地实现**：

- **关闭导航自动夺焦（`src/main/webbrowser/WebBrowserService.ts` / `webSessionPartition.ts`）** —— `buildView` 与 `popupWindowOptions` 统一声明 `focusOnNavigation: false`：后台 / `0×0` / 停靠视图的导航不再抢焦，**已获焦页签自身的站内与跨域导航仍保留焦点与 `autofocus`**（用户先点页面再提交表单可继续打字）。
- **桥侧拦截 `Page.bringToFront`（`src/main/browser/builtinCdpBridge.ts`）** —— 新增 `ackIfFocusOnlyCommand`，页面会话与 OOPIF 子会话共用：`Page.bringToFront` 直接 ack `{}`，其余 `Page.*`（如 `Page.reload`）照常转发，拦截面不被写宽。
- **agent 切页只切页（`src/main/browser/hostTypes.ts` / `BuiltinBrowserHost.ts` / `webAgentBridgeHost.ts` / `WebBrowserService.ts`）** —— `agentActivateTab` 增加 `opts?: { focus?: boolean }` 并四层透传：`focus === false` 时只 `activateTab`（挂载 / 解冻 / 视口 / 预热不变），**不** `restore/show/focus` 独立窗；仅当弹窗「非最小化且不可见」时补一次 `showInactive()`。_X11 实测：最小化态 `restore()` 即使紧跟 `showInactive()` 也会把 OS 焦点抢走_，故最小化态宁可不显窗，回执里如实给 `visible=false`。
- **agent 调用点全部传 `{ focus: false }`（`src/main/browser/pageTools.ts`）** —— `new_page({foreground:true})`、`show_page`、`resolvePage` 的两条解冻分支（休眠台账 / 活跃台账）；用户主动入口 `browserActivityProjection.ts` 点活动条仍是默认 `focus: true`（唤回前台）。
- **`window.open` 弹窗按 opener 是否真持焦分流（`webSessionPartition.ts` / `WebBrowserService.ts`）** —— `executeWindowOpen` 先求 `openerActive`（`tab.view.webContents.isFocused()` 或 `guestWin.isFocused()`），`allow-popup` 在失焦时改传 `{ show: false }` 建窗，再由 `trackGuestPopup`（`did-create-window`）对「不可见」客窗调 `showInactive()`：用户看得见、关得掉，既不夺焦、也不留长期占 `POPUP_LIMIT = 4` 配额的「黑洞窗」。
- **`target="_blank"` 首帧后再接力焦点（`WebBrowserService.focusNewTabWhenCommitted`）** —— 用户自己持焦时 `new-tab` 仍接焦，但新视图首帧尚未提交，回调内同步 `wc.focus()` 会静默失效（真机探针 `immediateNewTabFocused:false`）；改由 `focusOpenedTab` 在 `did-finish-load` 补一次，并复核四条守卫（同组仍注册 / tab 未销毁且仍是活动页签 / 宿主窗仍持焦 / 主窗 webContents 未接管焦点），任一条不满足即放弃，绝不在异步窗口里夺焦。
- **回执文案按 `popped` 分流（`pageTools.ts`）** —— 抽 `builtinInactiveVisibilityNote(popped)`，`new_page` 与 `show_page` 共用：独立弹出窗被最小化提示「未强制唤起以避免抢占输入焦点」，面板收起提示「内置浏览器面板未展开」，不再把两种情况混写成一句。

**验证与待实测**：定向 `npx vitest run` **10 文件 / 205 例全绿**（`webPopupBringToFront.test.ts` 覆盖视图 / 客窗 `focusOnNavigation`、`openerActive` 四态（用户持焦 / 失焦、guest 持焦 / 失焦）、new-tab 接力与「首帧前失焦则不补焦」、`did-create-window` 客窗 `showInactive` 与 `POPUP_LIMIT` / `closed` 回收；`builtinCdpBridge.test.ts` 独立用例断言「页面会话与 OOPIF 子会话的 `Page.bringToFront` 都不进 `sent`，而 `Page.reload` 照常转发」；`webAgentBridgeHost.test.ts` 三分支（最小化静默 / 非最小化仅 `showInactive` / 默认唤回）；`BrowserServiceBuiltin.test.ts` 四个 `{ focus: false }` 调用点与两种不可见提示）。终态 `npm run typecheck` 四段 exit 0，11 个改动文件 `oxlint` 0 warning / 0 error（提交时工作树另有并行会话在途的 `chatStore.subagentEvidence.test.ts` 类型缺口，非本对话文件，按契约 359 点名归属），按契约 417 **未跑全量**。真实 Electron 44.5.1 / Chromium 152 端到端探针：主窗 `winFocused / mainWcFocused / activeElement=composer / blur 事件数 0` 贯穿后台与前台 `new_page`、跨域 `navigate_page`（含 `<input autofocus>` 页）、`go_back`、`reload`、`fill`、点击链接导航、离屏截图、弹出态 `show_page`、agent 触发 `window.open`；专项探针另证 `showInactive()` 不改 `_NET_ACTIVE_WINDOW`、失焦后 `webContents.isFocused()` 不残留、`DOM.focus + Input.insertText` 中文输入不激活主窗、用户持焦时 `target="_blank"` 新页签确实接焦。**待用户实测**：桌面端在 Composer 连续打字（含中文输入法）时让 Agent 连续 `new_page` / `navigate_page` / `click`（含弹出客窗）/ `show_page`，期望光标与候选词不中断、后台客窗可见但不抢焦点；用户自己在页面里点表单 / `target="_blank"` / 主动触发登录弹窗时仍能立即键入（Windows / macOS 真机观感待确认）。

**行为口诀**：**「Agent 操作网页只许动页面、不许动焦点 —— 导航不夺焦、切页不唤醒、弹窗不抢焦；只在用户自己持焦时才接力」**。

## 窄视口提示条「可关闭 + 触发条件收口」（功能设计遗漏，2026-12-05）

**背景与判据（功能设计遗漏收口，非纯代码 bug）**：用户附右侧网页面板截图（外部站点 CI 页面）报「这个提示每次都有还不能关闭，怎么设计」。核对后确认不是某处写错 —— 普通页窄视口提示从接入起就是一段**无条件常驻、不可关闭、无动作入口**的静态 `div`：同屏紧邻的 Agent 页提示有「放大 / 弹出」、面板下方微提示有「知道了」，只有它既没有退出也没有出口。根因是设计只规划了「提醒」一层：窄视口提示的本意是「防把窄栏下的响应式布局当成 bug 批注给 Agent」，但没规划「提醒够了怎么关掉」、没规划「不想看移动布局时怎么变宽」、也没规划「用户自己就是要看移动端布局」这一态 —— 于是只要面板宽 `<768px`（默认 800px 面板在窗口 `<1192px` 时即被 `window.innerWidth - 420` 钳到 <768）就永久贴一行黄条，主动选 `iPhone 14` 预设、页面已崩溃 / 加载错误、页面已弹出独立窗口时照样出现。

**落地实现**：

- **共用外壳（`src/renderer/src/components/WebBrowserPanel.tsx`）** —— 抽出 `NarrowHintBanner` 同时承载 `kind='user'`（`data-narrow-hint`，`webNarrowHint`）与 `kind='agent'`（`data-agent-narrow-hint`，`webAgentNarrowHint`），两条提示不再各写一份 DOM 与按钮组：文本区实际截断时经 `<Tip onlyOverflow>` 兜底全文，右侧统一 `{!dockFocus && 放大}` + `弹出到独立窗口` + `× 不再提示`（`aria-label` 与 `Tip` 同文案）。
- **关闭记忆分键持久化** —— 复用既有 `useDismissibleFlag`：普通页落 `cyberslots:web-narrow-hint-dismissed`、Agent 页落 `cyberslots:web-agent-narrow-hint-dismissed`，互不干扰；关闭后切会话、重开面板、重启均不再弹出。
- **触发条件收口** —— `showUserNarrowHint = hasView && !popped && !blocking && !isAgentTab && !!view?.narrowViewport && view.viewportPreset !== 'iphone14' && !narrowHintDismissed`；`showAgentNarrowHint` 接 `!agentNarrowHintDismissed`。显式 `!isAgentTab` 保证「Agent 页提示被关掉」不会在 `<768px` 时掉回普通页黄条；`iphone14` 排除后，用户主动模拟移动端不再被劝退。
- **文案** —— `src/renderer/src/i18n/domains/panels.ts` 新增 `webNarrowHintDismiss`（`不再提示` / `Don't show again`），中英对称。

**验证与待实测**：定向 `npx vitest run` **8 文件 / 69 例全绿** —— `WebBrowserPanel.airspace.test.tsx` 覆盖两条提示的按钮序列（`放大 / 弹出到独立窗口 / 不再提示`）、`dockFocus` 下收起「放大」、点击关闭后立即隐藏 + `localStorage` 落盘 + 重挂不复现、Agent 提示关闭后不回落普通页提示，以及 `popped` / `iphone14` / `crashed` / `off` 四类不展示；连带 `WebBrowserPanel.popupFocus` / `WelcomeOverlay` / `i18nParity` / `i18nEnglishPurity` / `packGate.smoke` / `OverlaySurface` / `RightDock.widthIsolation` 一并跑过。`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0，改动 3 文件 `oxlint` 0 warning / 0 error，按契约 417 **未跑全量**。**待用户实测**：① 面板拖窄到 `<768px` 打开外部网页 → 提示条右侧有「放大 / 弹出到独立窗口 / ×」，悬停 `×` 显示「不再提示」；② 点 `×` 后立即收起，切会话、刷新、重启后均不再出现；③ 切到 `iPhone 14` 预设、弹出独立窗口、页面崩溃占位或未开页面时提示不出现；④ Agent 页 `<1280px` 提示同样可关，关掉后即使宽度 `<768px` 也不会掉回普通页黄条。

**行为口诀**：**「提醒也是界面 —— 只提醒不给出口，等于把一行高度永久抵押给一句用户早就看懂的话」**；**「用户主动选的模拟态不要劝退，两条提示各记各的记忆」**。

## 弹出态主窗面板不再保留 URL 地址栏（同一交互双入口收口，2026-12-08）

**背景与判据（设计收口，非纯代码 bug）**：用户附右侧「浏览器」面板截图问「内置浏览器弹出时，右侧面板有个 url 输入框，弹出之后，这里就不需要 URL 输入框了吧」。核对源码确认：弹出态（`WebViewState.popped`）下 `WebBrowserPanel` 的工具行仍整条渲染地址胶囊（输入框 + URL 池下拉 + Chrome 历史建议），而同一页面的 Omnibox 就在独立窗口的工具栏里；占位文案也写着「导航仍在面板地址栏操作」。两个地址入口指向同一份活动页签：面板入口在「看不到页面」时语义含糊 —— 输入即写进独立窗页签，并会经 `navigate()` 的 `revealPoppedWindow` 把独立窗唤回前台。按「导航入口单一真源」收口：地址栏只留在页面所在的窗口。

**落地实现**：

- **地址胶囊按 `popped` 门控（`src/renderer/src/components/WebBrowserPanel.tsx`）** —— 输入框与 URL 池下拉整体包进 `{!popped && (…)}`；弹出态改挂 `<div className="min-w-0 flex-1" />` 等宽占位，右侧操作按钮组（批注 / 录制 / DevTools / 调试数据 / 报错 / 下载 / 放大 / 弹出 / 更多）仍贴右缘，工具栏版式与内嵌态一致（不留「地址栏位置塌陷」的观感差）。
- **airspace 与快捷键同步收口** —— `useAirspaceIntersection(addrDropRef, !popped && addrFocused && groupedPool.total.length > 0, …)`：不渲染的下拉不再登记 `web.addressDropdown` popover reason；view 内 `Ctrl+L` 转发（`webShortcut.key === 'addressbar'`）在弹出态 `addrRef.current?.focus()` 为 no-op（`ref` 为 `null`），地址栏由独立窗自己的 Omnibox 承接，主窗不做第二次入口。
- **占位文案改口径（`src/renderer/src/i18n/domains/panels.ts`）** —— `webPoppedHint` / `webPoppedHintTabs` 中英双语由「导航仍在面板地址栏操作」改为「导航请在独立窗口的地址栏操作」（`Page popped out to a separate window — navigate from that window's address bar`），不再指向已移除的入口。
- **保留面** —— 内嵌态地址栏行为完全不变（跟随活动 tab、历史下拉、书签条、`Esc` 失焦分层）；主进程 `WebBrowserService.navigate` 的 `revealPoppedWindow` 兜底保留 —— 独立窗 Omnibox 与程序化入口（对话链接 / 终端 / 通知走 `open`）仍走同一唤回链路，本次只撤掉主窗面板这一条人工入口（2026-11-19 条目里「面板地址栏手动导航唤回弹窗」随之消失）。

**验证与待实测**：定向 `npx vitest run src/renderer/src/components/WebBrowserPanel.popupFocus.test.tsx src/renderer/src/components/WebBrowserPanel.airspace.test.tsx` → **2 文件 / 20 例全绿**（`popupFocus` 新增 1 例：弹出态 `webAddressPlaceholder` 输入框为 `null`、回内嵌态重新出现；`airspace` 覆盖地址栏下拉的 popover 登记与弹出态不参与 dock 布局同步）；`npx vitest run test/i18nParity.test.ts test/i18nEnglishPurity.test.ts` → **2 文件 / 28 例全绿**；`tsc --noEmit -p tsconfig.web.json` 通过；`scope:check` 通过。按契约 417 **未跑全量**。**待用户实测**：① 打开某会话「浏览器」面板 → 点工具栏「弹出到独立窗口」→ 主窗工具行只剩后退 / 前进 / 刷新与右侧操作按钮组，无 URL 输入框，中央占位写「页面已弹出到独立窗口，导航请在独立窗口的地址栏操作」；② 点「回嵌到面板」→ 地址栏恢复、可输入并出历史下拉；③ 在独立窗地址栏输入新地址 → 正常导航（唤回链路不变）。

**行为口诀**：**「页面在哪个窗口，地址栏就只留在那个窗口 —— 主窗面板只剩占位与唤回」**。


## 地址栏超长 URL 显示省略号（内嵌面板与弹出窗 Omnibox 同口径，2026-12-10）

**背景与判据（功能设计遗漏收口，非纯代码 bug）**：用户报「内置浏览器地址栏，url 超出宽度范围应该显示省略号」。核对确认不是某处写错：地址栏沿用 `<input>` 的 UA 默认表现 —— 文本超宽时按字符硬切，路径中段被截断且没有任何省略提示，看不出「后面还有」；而同一面板的 URL 池、书签行、页签标题早已统一 `truncate` 省略号口径。地址栏是唯一没被这条展示约定覆盖的文本面，属「地址栏只规划了常规长度 URL 的展示，漏了超长 URL」的功能设计遗漏。

**落地实现**：

- **内嵌面板胶囊（`src/renderer/src/components/WebBrowserPanel.tsx`）** —— 地址输入框类名补 `text-ellipsis`（= `text-overflow: ellipsis`）。`<input>` 的 UA 默认 `overflow: hidden` 已提供裁切，故**不写 `truncate`**：契约 270 禁止 `truncate` 与显式 `overflow-*` 同元素混用，且 `.truncate` 的 `min-width: 0` / `overflow-x: clip` 对输入框没有意义。
- **弹出窗 Omnibox（`src/renderer/popup.html`）** —— `#addr` 的胶囊规则补 `text-overflow: ellipsis`；弹出态是同一地址栏的另一宿主，两侧必须同一条口径，不能一边省略一边硬切。
- **交互口径：失焦省略、聚焦让位** —— 失焦态尾部显示 `…`；聚焦后 Chromium 原生让位给编辑滚动（省略号消失、光标可见、可继续滚动看全文），与 Chrome 自身 Omnibox 行为一致 —— 展示用省略号，编辑不让省略号吃掉可编辑区。
- **未改动面** —— 无 i18n 键、无 IPC / 主进程改动、无新增依赖；URL 池下拉、书签行、页签标题的既有 `truncate` 不变。

**验证与待实测**：定向 `npx vitest run src/renderer/src/components/WebBrowserPanel.airspace.test.tsx src/renderer/src/components/WebBrowserPanel.popupFocus.test.tsx` → **2 文件 / 23 例全绿**；`npm run typecheck` 四段（node / web 含 `ui-guard` / `contract-verify` 等全链静态守卫 / mobile / tests）exit 0；`npm run scope:check` 通过。另做两项机制实测：① 本项目 Tailwind 管线（`tailwindcss -c tailwind.config.js --content` 指向改动文件）确实产出 `.text-ellipsis { text-overflow: ellipsis }`；② Chromium（与 Electron 同引擎）实测 `<input>` 加 `text-overflow: ellipsis` 后失焦出省略号、聚焦自动滚动。按契约 417 **未跑全量**。**待用户实测**：① 面板地址栏输入一条长 URL 回车，点消息区让地址栏失焦 → 尾部显示 `…`（不再硬切）；② 点回地址栏 → 省略号消失、可正常编辑与滚动；③ 弹出到独立窗口后重复 ①②，观感一致。

**行为口诀**：**「地址栏是输入框，但没在编辑时它就是一行展示文本 —— 失焦给省略号，聚焦把场地让给光标」**。

## 派生子会话（XAgent 子代理）的浏览器组归属父会话（2026-12-13）

**背景与判据（功能设计遗漏收口）**：内置浏览器组此前按「一个会话一个 `WebGroup`」建模，`derivedKind:'xagent'` 的派生子会话被当成独立宿主 —— 它会自建一组用户看不见的后台页、看不到父会话正在浏览的页签，而 `syncSessions` 又会因子会话 `root`（worktree / scratch）与父组不一致把整组判失效销毁。属「组归属只按会话 ID 一一对应规划、未按『派生会话继承宿主』规划」的设计遗漏，不是纯代码 bug。

**落地实现**：新增纯叶子 `src/main/webbrowser/webAgentGroupScope.ts`（组定位 / 创建者页签隔离 / 关闭授权），`WebAgentBridgeHost` 增 `setGroupResolver`，全部 `agent*` 方法统一经 `resolveGroupSessionId` 定位父组：懒建组用父会话 `root`（避免 `syncSessions` 误毁组），`isolatedContext` 的 partition 仍带调用者 `sessionId`，`agent` 页以 `tab.sessionId` 记创建者 —— `agentListTabs` 共享 `user` 页但只暴露自己创建的 `agent` 页，`agentCloseTab` / `closeAgentTabs` 只关自己开的页；被父会话占坑的共享 `user` 页由 `isBuiltinTabClaimedByOther` + `filterUnclaimedBuiltinTargets` 过滤后零等待转独立后台页（非主动导航工具自动 `carryUrl` 延续当前 URL），共享页的 `close` / `crash` 监听登记到 `ref.appPageOff`，`releaseSession` 自动摘净。主进程在 `browser.bindSessionResolver` 之后注入 `webBrowser.setAgentGroupResolver`，映射来源与活动投影共用同一 `sessionInfoResolver`。

**验证与待实测**：定向 `npx vitest run src/main/webbrowser/webAgentBridgeHost.test.ts src/main/browser/browserActivityProjection.test.ts src/main/browser/BrowserServiceBuiltin.test.ts` 全绿（组路由 / 创建者隔离 / 被占页转独立页 / 监听摘净）；`npm run typecheck` 四段 exit 0；按契约 417 **未跑全量**。**待用户实测**：父会话右侧开着某网站时派子代理操作网页 → 子代理另起自己的后台页、不抢占也不关闭父会话用户页，任务结束释放后父会话页仍可正常点击。契约见 `docs/agents/browser-computer.md` 806。

## 弹出窗 / 回嵌后整页黑屏收口：挂载单一真源与合成器重挂修复（功能设计遗漏，2026-12-15 · 契约 814）

**背景与判据（功能设计遗漏收口，非纯代码 bug）**：用户附弹出窗截图问「我这个弹出的内置浏览器怎么站点都黑了啊」—— 页面区域整块只剩宿主底色，页签条与地址栏正常。核对后确认不是某处的孤立写错，而是**弹出 / 回嵌的视图挂载生命周期只规划了「把活动页签搬过去、再搬回来」这一条主线**，三个维度没被设计覆盖：

- **① 同一宿主内「隐藏」被实现成摘离再挂回** —— 切页隐藏走 `removeChildView` +（需要时）`addChildView`，而同一子系统的 agent 页与保活页签走的是「bounds 归零 `0×0`、保持挂载」的零挂载保活。同一交互两条路径，且**摘离再挂回会拆坏该 `WebContentsView` 的合成器子树挂接**。
- **② 跨窗迁移只搬活动页签** —— `popOut` / `popIn` 只处理活动页签；弹窗内的后台保活 / `agent` 页签被摘离后仍留 `zeroMounted: true`，账面状态与真实挂载脱节（既不在宿主 `children` 里，也不该认为自己是「已挂载但归零」）。
- **③ 没有任何「重挂后重建合成器挂接」的步骤** —— Electron 44 Linux/X11 Aura 的 `AddChildView` 对被摘离过的 view **不会完整重建** `ui::Layer` / `DelegatedFrameHost`，表现为宿主底色黑屏；即使对窗口做一次透明度轻推（`setOpacity(0.99999 → 1)`），单页签弹窗内后续 `reload()` / `loadURL()` 仍会再次黑屏，且 `webContents.capturePage()` 抛 `UnknownVizError`。

**落地实现**：

- **挂载单一真源（新增 `src/main/webbrowser/webViewMount.ts`）** —— 五个出口收口全部挂载与摘离：`attachChildView`（挂入并置顶）/ `ensureChildViewAttached`（只保证在位）/ `detachChildView`（摘离并打待修复标记）/ `detachExceptHost`（只摘非目标宿主）/ `popInViews`（回嵌整组归位）。要点：同宿主已在 `contentView.children` 内且无需修复时**不重复 `addChildView`、也绝不先 `removeChildView` 再 `add`**；摘离过的 view 进模块级 `WeakSet` 待修复标记，Linux 上重挂后插入一个瞬态轻量 `Electron.View` 哨兵 → 再 `addChildView(view)`（走 Views 的 `ReorderChildView` 路径重建 Aura/Viz 图层挂接）→ 立即摘掉哨兵并清标记；非 Linux 或拿不到 `View` 构造器时退化为直接挂入（不伪造修复）。宿主销毁竞态一律 `try/catch` 吞掉、不改状态机。
- **同窗零销毁（`src/main/webbrowser/webTabLifecycle.ts`）** —— `mountTabImpl` 改走 `detachExceptHost` + `attachChildView`（同宿主切页零销毁）；`unmountTabImpl` 的保活 / `agent` 分支改 `ensureChildViewAttached`：已经在宿主里就只把 bounds 归零（`OFF`）并关后台节流，不再摘挂载；非保活页签仍完整摘离并恢复后台限流。
- **弹窗与回嵌接线（`src/main/webbrowser/WebBrowserService.ts`）** —— `popOut` 的摘离走 `detachChildView(this.win, view)`、chrome 页 `did-finish-load` 后的挂入走 `attachChildView(popup, view)`（P19/P20 的「等 chrome 页提交再挂 + `show()`」时序不变）；`popIn` 整段收口为 `popInViews(popup, this.win, g.tabs, view, OFF)`：从 popup 摘净**全部**页签视图（防窗口销毁带走后台页签引用），弹窗内的零挂载保活 / `agent` 后台页签一并迁回主窗并保持 `0×0` 待命（主窗已销毁则把 `zeroMounted` 复位为 `false`），活动页签挂回主窗归零。已无必要的窗口透明度轻推路径一并删除。

**验证与待实测**：

- 定向 `npx vitest run src/main/webbrowser/` → **43 文件 / 656 例全绿**。新增 `webViewMount.test.ts` 7 例（同窗只按需 `add` 绝不 `remove` / `contentView` 无 `children` 的轻量 mock 兼容 / `detachExceptHost` 不误摘目标宿主 / Linux 哨兵重排修复并清标记 / 非 Linux 与无哨兵工厂退化且不抛错 / 已滞留顶层仍能补做修复 / `popInViews` 全页签归位）；`webTabLifecycle.test.ts` 新增 1 例（主窗与弹窗内切换 keepAlive 页签均不触发 `removeChildView`；仍滞留主窗的后台页签切进弹窗时只从主窗摘离并迁入，`zeroMounted` 同步）。
- 定向 `npx vitest run src/main/browser/BrowserServiceBuiltin.test.ts src/main/browser/screenshotProvenance.test.ts` → **2 文件 / 54 例全绿**（确认摘挂载口径变更未影响内置浏览器截图的表面策略）。
- **Electron 44 Linux/X11 真机像素探针**（会话临时脚本，未入库；真实 `WebBrowserService` + 真实窗口 + `desktopCapturer` 采样中心像素）**22 个检测点全绿**：多页签的 dock → `popOut` → 弹窗内 `reload` / `navigate` / 切页 → 新建页签 → 面板折叠重开 → `popIn` → 回主窗切页与刷新，以及单页签 `popOut → reload → navigate → popIn → reload` 六个点（此前同一探针在单页签弹窗 `reload` / `navigate` 后会露出宿主底色或仅白底，`capturePage` 报 `UnknownVizError`）。
- 改动 5 文件 `oxlint` 0 warning / 0 error；`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0。按契约 417 **未跑全量**。
- **待用户实测**：① 开一个会话的「浏览器」面板只留 1 个页签，点工具栏「弹出独立窗口」→ 网页正常显示（不是黑底），点工具栏刷新与地址栏导航都正常出画面；② 多开几个页签，在弹窗内来回切、刷新、导航 → 页面始终正常；③ 点「回嵌到面板」→ 主窗面板内切页签、折叠再展开侧栏、刷新，页面仍正常渲染且不黑。

**行为口诀**：**「同一个宿主里换页只改 bounds，绝不摘了再挂；换宿主才摘，挂回去必须把合成器挂接重建一次；回嵌把弹窗里的页签全部搬回来，一个都不许留在已销毁的窗口里」**。
