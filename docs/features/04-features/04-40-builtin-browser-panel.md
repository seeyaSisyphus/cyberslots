# 4.40 内置浏览器面板（WebContentsView dock + 页面批注 / 调试抽屉 / DOM 拾取 Design Mode）

> 2026-08-16 补充成文：内置浏览器是右侧 dock 的 Browser tab，负责「用户验证页面 + 指哪改哪」的反馈闭环；本模块记录调试抽屉、页面批注、DOM 拾取增强（Design Mode）。

- **多 tab 页面视图**：每个会话一组 `WebContentsView`（WebGroup），多 tab、活动 tab 挂载、后台/冻结 tab 保活或惰性重建；支持地址栏、前进/后退/刷新、标签页冻结/恢复、弹出独立窗口（popup）、视口档位（自适应 / 1280 / 1440 / iPhone / iPad）、URL 池与证书信任、密码管理器（V2）。
- **调试抽屉（WebDebugDrawer）**：Console / Network / Storage 三 tab 全量快照 + 增量合并，F12 风格网络详情（Headers / Payload / Response / Stream），勾选 / 全选 / 过滤 / 仅失败，保留日志，DOM 拾取；所有外发报告过脱敏确认闸（`gateWebSend`）。
- **页面批注闭环**：批注模式点选 / 框选页面元素 → 提取 selector、Vue/React 组件路径、样式摘要、元素盒、裁剪截图 → 输入「改成什么」→ 发送或加入清单；支持 iframe / shadow DOM 深度定位、micro-app 上下文、复验重裁、清单逐条发送前探活。
- **DOM 拾取 / Design Mode（2026-08-16 增强）**：调试抽屉的「拾取元素」从原来只取 outerHTML 升级为完整设计反馈：
  - 注入层复用 `elementInfo`：selector + 组件路径/源码 + 元素文本 + 关键 computed styles + 元素盒；
  - 主进程按元素盒精确裁剪截图（`capturePage` + DSF 归一化 1x PNG，失败不阻塞拾取）；
  - 拾取后先弹确认卡：元素截图预览 + 目标 / 组件 / 源码 / 关键样式 + 修改意图输入框；
  - 确认发送时截图落盘为临时附件，HTML + computed styles + 用户意图组装 prompt，走现有 `sendPromptTo` 管线。
- **实现**：`src/main/webbrowser/WebBrowserService.ts`、`annotationLayer.ts`、`src/renderer/src/components/WebBrowserPanel.tsx`、`WebDebugDrawer.tsx`、`src/shared/webBrowser.ts`。
- **页面操作录制（2026-09-16 新增）**：在批注之外补齐「时序流程」表达通道——用户在真实页面里照常操作一遍，系统把演示沉淀为**结构化步骤序列**（动作 + 可重定位选择器 + 组件/源码路径 + 元素截图）交给 AI，解决批注「一条批注 = 一个元素 + 一句指令」表达不了「先点 A、填 B、切到 C 页才复现」的问题。与批注**复用同一注入层**（isolated world + binding + 跨导航存活）但**行为相反**：批注靠拦截页面交互工作，录制必须零干扰；人机区分只能在主进程按**单条 CDP 命令**打标（页面侧 `isTrusted` 实测恒为 `true`）；敏感字段值在**采集时刻**即脱敏（密码/卡号/验证码明文不入产物）。**2026-09-17 加固**（收口时序 · 清单 SSOT · 裁图按 tab 分账 · send/tochat 双入口同闸 · 同组单 tab 在录互斥）。**2026-09-18 加固**（录制载荷瘦身与 selector 定位精度：模型口径 / 回放口径分离 · `Site:` 行折叠 · `Refs:` 压缩 · 深页兜底全链根因修复 · role/可访问名入产物 · 每步补站点 URL，实测外站 2 步消息 1382 → 420 字符）。详见独立模块文档 [04-219-page-action-recording.md](04-219-page-action-recording.md) §8 与 §9。
- **聊天正文链接接入与本地文件打开（2026-09-15）**：聊天正文的本地文件 Alt+点击仅工作区内开本面板；网页 Alt+点击开本面板、Ctrl 交系统浏览器、普通点击按 browser.urlOpenPreference（internal/external/ask）。详见 [04-03-conversation.md](04-03-conversation.md) / [04-41-desktop-shell-chat-ux.md](04-41-desktop-shell-chat-ux.md)。
- **全量权限自绘确认闸与本对话记忆（2026-09-17 新增）**：网页权限在 ask 模式下彻底废除系统原生 MessageBox；全面收拢至自绘确认闸（主窗口 React WebPermissionDialog + 弹出窗 popup.html TS 模态），支持 openExternal / 地理位置 / 通知 / 麦克风与摄像头 / 指针锁定 / 全屏 / 未知权限兜底；SSO 客窗权限自动路由所属会话窗口；提供「允许 / 本对话一律允许 / 拒绝 / 本对话一律拒绝」四键交互，纯内存按「本对话 × 权限类型」记忆。详见独立模块文档 [04-224-builtin-browser-unified-permission-dialog.md](04-224-builtin-browser-unified-permission-dialog.md)。
- **侧栏导航三态觉醒指示体系与动态感知气泡（2026-09-17 新增）**：右侧栏 Globe 按钮折叠态三态指示 —— 加载中挂 PlanetOrbit 天体引力公转星轨动效、后台存活闲置展示 Mac Dock 同款 4px 居中圆点底点、录制中红点高敏脉冲互斥；悬浮 Tip 升级为结构化卡片（展示加载状态/独立窗口/标签页数 + 活动页标题/URL）。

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
- **调试抽屉顶部清除/图标按钮水平对齐**：此前清空按钮、刷新按钮、DOM 拾取按钮等因缺少 flex 居中约束，内联 SVG 按基线排版向上漂浮 1.5px。收口为统一补齐 `flex items-center justify-center h-5 w-5 rounded`，将图标几何中心与 Tab 药丸及输入框严格锁定在同一水平线上，实测垂直残差降至 0.0px。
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
- **后台截图明确降级引导（`BrowserService.ts`）**：
  实测证实 Electron WCV 在窗口隐藏、最小化或 0×0 挂载时缺乏真实 display surface，`capturePage` 与 CDP 离屏截图均无法出图。`take_screenshot` 明确抛出友好降级错误：「内置浏览器后台运行中（面板未展开/窗口最小化），无法截图；可改用 snapshot/extract_content 等文本工具」，引导 AI 引擎平滑降级到 DOM/AX 树等文本工具高效完成任务。
- **自动化单测与回归验证**：
  `src/main/browser/BrowserServiceBuiltin.test.ts` 17 项单元测试全量 PASS，覆盖后台建页、复用、中途交接、CDP 虚拟视口、选择器 force 直投、观测旁路不建页与截图降级提示等全链路分支。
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


## 本对话新增 / 完善的内置浏览器能力（侧栏导航三态觉醒指示体系与动态感知气泡 · 网页加载引力星轨 · Mac Dock 存活底点，2026-09-18，详见独立模块文档 [04-252-builtin-browser-rail-state-orbit-and-dock-dot.md](04-252-builtin-browser-rail-state-orbit-and-dock-dot.md)）

用户在使用内置浏览器协同开发时反馈体验痛点：当右侧面板折叠收起时，除了高敏的录制状态在侧栏图标挂红色角标外，用户对内置浏览器的后台运行状态完全处于黑盒盲区 —— 不知道网页是否仍在加载中、后台是否有存活且打开的页面、更不知道当前驻留在哪个网页上。经研判，该问题属于**折叠态下工具运行感知与背景存活指示的功能设计遗漏收口**。全面实施「**侧栏导航按钮三态觉醒指示体系与结构化感知气泡**」：

- **动态任务态：天体引力公转星轨动效（`PlanetOrbit`）**：
  - 当内置浏览器处于网页加载态（`webView.status === 'loading'`）时，右侧栏的 Globe 地球导航按钮（`RailButton`）挂载天体引力公转星轨组件 `PlanetOrbit`（公转半径 12.5px，携带三颗错峰脉冲星芒公转绕转），与赛马电路星轨同构，赋予后台在途网页加载极富科技感与品牌辨识度的动态视觉反馈。
- **静态存活态：Mac Dock 极简存活底点指示（`bg-ink-faint`）**：
  - 当后台存在已打开的标签页（`webView.tabs.length > 0 || webView.url`）且当前闲置非加载、右侧面板处于折叠未展开状态时（`webAlive && !panelOpen`），`RailButton` 底部正中呈现一颗 4px 直径的居中低对比度圆点（`h-1 w-1 rounded-full bg-ink-faint`），沿袭 Mac Dock 存活底点经典心智，明确告知用户当前会话后台已有浏览器实例在驻留保活，消除“误以为后台没开”的重复点击焦虑；展开面板时底点自然隐退。
- **录制高敏报警态：红色脉冲角标最高优先级（`badge='record'`）**：
  - 当页面录制处于活跃状态时（`webRecording === true`），右上角红色脉冲圆点（`bg-err animate-pulse`）拥有最高视觉优先级，互斥压制底点指示，确保敏感审计信号在任何情况下均绝对权威可见。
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

[→ 返回总览](../index.md)
