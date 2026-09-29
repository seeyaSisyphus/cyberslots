# 4.260 内置浏览器网络采集对齐 F12（首次导航竞态 / ExtraInfo / 子 target / 缓冲 / 预检可读性）（2026-09-21）

## 业务背景与设计意图

用户报告内置浏览器右侧面板「网络」标签与 Chrome F12 不一致，四个现象：

> ① 面板里的请求条数远少于 F12；② 部分请求点开「请求头」是空的；③ 某些行的方法列显示 `?`；
> ④ 同一个 `OPTIONS` 在「XHR+Fetch」与「其他」两个分类各出现一次。

逐条核到代码后确认：**①②③ 是采集侧的三个独立缺陷，④ 是 CDP 语义 + 面板缺 `type` 列共同造成的误读**。
本轮把前三者按根因修掉（外加缓冲容量与导航断档），并给 ④ 补上自解释能力。

## 判据先行：真机探针（`scripts/_netcap-probe.cjs`）

这类问题不能用读代码推——「窗口有多宽、丢多少、哪种修法真的不丢」只能真机量。探针做成
**服务端真实收到的请求 vs CDP 采到的条目逐条对账**：本地 HTTP 服务记录每一个实际到达的请求，
Electron 侧按生产时序（`buildView` 的 fire-and-forget、`newTab` 立刻 `loadTabUrl`、
`ensureDebugger` 的 Page→Runtime→DOM→Network 命令顺序）驱动一个 `WebContentsView`，
两侧按 (方法, 路径) 对账，缺口就是丢失。

```bash
node_modules/.bin/electron scripts/_netcap-probe.cjs all
# scenario: order | enable-first | warmup | iframe-plain | iframe | worker-plain | worker
#           | burst | cookie | preflight | opt-same | opt-cross
# 明细落 .dev/netcap-probe.log
```

### 修复前基线（本机实测）

| 场景 | 服务端收到 | CDP 采到 | 结论 |
|---|---|---|---|
| `order`（现状时序） | 6 | **0** | 网络域 ack 落在 +380ms，**整页 6 条全丢**（含 document 本身） |
| `enable-first`（先 await enable 再导航） | 6 | 0 | **3s 未完成（挂起）** —— 空 view 上 CDP 命令永久 pending，此路不通 |
| `warmup`（about:blank 预热） | 6 | **6** | 缺口 0 |
| `iframe`（OOPIF） | 4 | 2 | iframe 内 2 条静默丢失 |
| `worker` | 5 | 4 | worker 内 1 条丢失 |
| `cookie` | 12 | 12 | 条数对得上，但**请求头里 0 条含 Cookie**；ExtraInfo 里 11 条含 Cookie |
| `burst`（150 并发） | 151 | 151 | CDP 侧不丢，丢的是产品侧 100 条环形缓冲 |
| `preflight` / `opt-same` | 3 / 1 | 3 / 1 | 预检与本体都在 → ④ 确属**感知**问题 |

## 缺陷 1（主因）：debugger 晚挂 → 首个页面的请求不可回收地丢失

**根因**：页面 target 的 Network 域只能在渲染进程存在之后 enable，而渲染进程正是由导航创建的。
`buildView` 对 `ensureDebugger` 是 fire-and-forget，`newTab` 紧接着就 `loadTabUrl` —— 于是
首屏请求与 `Network.enable` 赛跑，**CDP 不回放已起飞的请求**，输的那一段永久丢失。

**修法（`warmUpCapture` + `loadTabUrl` 闸门）**：先用 `loadURL('about:blank')` 把 renderer 起起来
（空 view 上 CDP 命令会永久挂起，探针实测 3s 超时 —— 所以"先 enable 再导航"这条路根本不通），
再 `await ensureDebugger`（四条 enable 落地），之后才导航目标页。成本实测 ~100ms，且 about:blank
**不产生 HTTP 请求、不建 Network 条目**。闸门覆盖所有「新 view 上的首次导航 / 冻结重建后的首次导航」；
预热期间若又来新导航（地址栏连续输入），用 `navSeq` 作废旧的一次。

**副作用已处理**：about:blank 会真的进历史栈（实测 `["about:blank", target]`），
所以真实导航 commit 之后要摘掉它（`dropBlankHistoryEntry`；`removeEntryAtIndex` 不能删当前活跃项，
故必须等 commit）—— 否则后退键会退到一张白页。

## 缺陷 2：`method: '?'` 与「请求头为空」是同一个兜底分支

`onNetResponse` 在「只收到响应、没收到请求」时用响应侧信息建 stub（`method: '?'`、`reqHeaders: {}`）。
它是缺陷 1 的产物；缺陷 1 修好后应当罕见，但**兜底本身要留着**（极端时序仍可能命中）。
于是给它打 `partial: true`，面板「请求头」里明写 **「请求头未采集（调试连接建立于该请求发起之后）」**，
并附「可用 / 缺失 / 范围」三行清单（口径见缺陷 4 的「受影响 / 不受影响」表），
而不是笼统的「无数据」——用户读到的应该是原因与边界，不是空白。

## 缺陷 3：未订阅 `*ExtraInfo` → Cookie / Sec-Fetch-* 结构性缺失

CDP 的 `requestWillBeSent.request.headers` 只带 UA 等少数头；**Cookie、Sec-Fetch-*、Accept-*、
Host、Connection、Priority 由网络栈后加，只在 `requestWillBeSentExtraInfo` 下发**，响应侧的
`Set-Cookie` 同理只在 `responseReceivedExtraInfo`（探针实测：12 条请求里 `requestWillBeSent` 含
Cookie 0 条、ExtraInfo 含 Cookie 11 条）。原实现这两个事件零订阅 —— 所以「修好缺陷 1 也照样看不到 Cookie」。

**修法**：订阅两个事件，按 requestId 并入 `reqHeaders` / `resHeaders`。**ExtraInfo 可能早于
`requestWillBeSent` 到达**，故条目不在时先暂存 `tab.netExtra`，建条目时由 `takePendingExtra` 合并；
条目在则直接合（ExtraInfo 是网络栈真发的头，同名覆盖 requestWillBeSent 的近似值）。
暂存随条目淘汰 / 导航清空 / view 销毁一起清。

**隐私口径（重要）**：面板内**显示完整头**（Cookie / sec-* 在内，只有 `authorization` 打码）——
它们正是排查跨域与登录态问题的关键；面板底部写明「发送给 Agent 的报告会自动剥离这些敏感头」。
**外发路径一字未改**：报告仍走 `sanitizeHeaders`（剥 sec-* 与 cookie、authorization 打码）。

## 缺陷 4：OOPIF / Worker 不在页面 target 上

跨域 iframe 与 Worker 是独立 target，其内部请求不进页面的 Network 流。

**修法**：`Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true })`，
`Target.attachedToTarget` 时给该 session 补 `Network.enable` 并在 `finally` **无条件放行**
（`Runtime.runIfWaitingForDebugger`）—— 漏放行会让 worker/iframe 永久卡死，所以放行不可省。
子 target 的 requestId 只在各自 session 内唯一，故条目 id 用 `${sessionId}:${requestId}` 复合键，
条目上带 `sessionId` / `targetKind`，面板 type 列显示为 `xhr·worker` 这种归属后缀。

**必须同步收窄 agent CDP 桥的扇出面**：`builtinCdpBridge.attachTarget` 会把该 webContents 收到的
每个方法原样 send 给 playwright 会话，而桥的目标集是自建自播的。若让 auto-attach 产生的真
`Target.*` 与子 target 的 Network 事件透传下去，playwright 会收到它没申请过的会话、且子 target
的请求会被标成页面事件 —— 所以扇出只放「页面会话的非 `Target.*` 事件」（这两类事件在本次改动前
根本不存在，收窄即"桥的输入与改动前完全一致"）。

**实测结果**：worker **5/5 缺口 0**（修复前 4/5）。
**OOPIF 有结构性残留**：同一 OOPIF 会被挂两次（第一次 `waitingForDebugger=true`、第二次 `false`），
iframe 首屏子资源的请求恰好落在两次 attach 之间 → 请求事件仍可能缺，但**响应/结束事件全部到位**，
于是走 `partial` 兜底条目（用户能看到 URL 与状态码，只是没有请求头）。
性质上从「静默消失」变成「可见但请求侧字段缺失」，且面板会如实说明原因。
要彻底关掉这个窗口需要走 session 级 `webRequest`（网络栈钩子，看得到所有进程）另建骨架，
属独立架构决策，本轮未做。

### 跨站 iframe 场景：受影响 / 不受影响（面板逐条写清，文档同口径）

这条残留**不是"抓包坏了"**，而是"某几行天赋缺一半"。边界刻意收窄，且面板会在「请求头」区块直接列出
「可用 / 缺失 / 范围」三行（i18n：`dbgPartialAvailable` / `dbgPartialMissing` / `dbgPartialScope`），
用户不必翻文档：

| 维度 | 受影响 | 不受影响 |
|---|---|---|
| 目标 | **跨站 iframe（OOPIF）的首屏子资源** | 页面自身请求；**同源 iframe**（同一 target，无此窗口）；Worker / ServiceWorker（已 auto-attach，实测 5/5） |
| 时机 | iframe 首次加载那一瞬间发出的子资源（其 html 引用的 css / js / 图片 / 字体等） | iframe 的 html 文档请求本身（在页面会话上采到）；**该 iframe 内后续**的 fetch / XHR / WS / 轮询；页面后续所有导航 |
| 字段 | **请求侧**：请求方法、请求头（含 Cookie / Referer）、请求体 | **响应侧**：URL、状态码、响应头、响应体；type 列仍标出 `·iframe` 归属 |
| 行表现 | 方法列 `?` + 请求头区块黄字说明 + 三行清单 | 其余行与普通请求完全一致 |
| 可恢复性 | **不可恢复**（CDP 不回放已起飞的请求）；页面重载会再次出现同样几行 | — |

## 缺陷 5：100 条环形缓冲 + 导航无痕断档

- 条目上限 100 → **1000**（实测 150 并发就会被裁到 100）。条目上限与正文预算**双约束**：
  单条正文可达 64KB，1000 条 × 64KB = 64MB 会把常驻内存吃穿，故正文单独 8MB 预算，
  超预算**只丢正文、条目保留**（用户要的是"看得见确实发过这条请求"；请求从列表里消失则永远查不到）。
  淘汰策略抽成纯模块 `src/main/webbrowser/netBuffer.ts` + 11 例单测。
- 主帧导航：`preserve` 关时照旧清空（与 F12 默认一致）；**`preserve` 开时不再无痕断档** ——
  在导航后第一条条目上打 `navStart`，面板画一条「导航」分隔线，两页的请求读得出边界。
- 正文被预算丢弃时，详情页明写「正文已丢弃（缓冲预算）」，而不是假装没有响应体。

## 缺陷 6：同一个 OPTIONS 出现在两个分类 —— 感知问题

跨域 CORS 预检与本体在网络上就是**两个独立事务**（不同 requestId、不同 type：预检 `Other`→`Preflight`，
本体 `XHR`/`Fetch`），Chrome 同样显示两行。用户之所以读成「重复」，是因为**面板没有 type 列**。

**修法**：① 行内补 type 列（预检显式标 `preflight`，子 target 附 `·worker`/`·iframe`）；
② 「更多」面板加「隐藏 CORS 预检」开关（**默认关**：预检是真事务，默认藏起来会丢诊断信息；
判定 = `OPTIONS` 且 type ∈ {Other, Preflight}，同源 OPTIONS 与"应用自己发的跨域 OPTIONS 本体"都不命中）；
③ `isCorsPreflight` 的注释里写明**禁止去重**——去重会抹掉「预检失败导致本体没发出去」这类最需要诊断的情形。

## 验证

| 项 | 结果 |
|---|---|
| 探针（机制层，before → after） | `order` 6/6 丢 → `warmup` 6/6 命中；`worker` 4/5 → **5/5**；`iframe` 2/4 → 响应全在（`partial` 兜底） |
| 探针（历史栈副作用） | `["about:blank", target]` → 摘除后 `[target]`（`removeEntryAtIndex=true`） |
| 单测 | `netBuffer.test.ts` 11 例（条目/正文双约束、流式追加与异步回填两条记账守卫）、`webDebugNetFilter.test.ts` 12 例（含预检判定与 type 列）、`WebDebugDrawer.test.tsx` 31 例（本对话新增 7 例：type 列 / 预检开关 / 导航分隔 / 正文丢弃 / 1001 条顶掉最旧 / partial 三行清单 / 封顶提升；其余为其他对话在同期对该文件的用例） |
| 门禁 | `npm run typecheck`（node + web，含 `hooks-guard` / `check-reuse` / `ui-guard`）零错误（守卫文件数随并发会话增长，故不冻死具体数字） |

**探针的边界（务必知悉）**：它是独立 harness，复刻的是**机制**（CDP 域何时 enable、子 target 怎么挂），
不是直接驱动产品代码 —— 产品侧的接线由单测 + 对抗评审覆盖；探针跑出的修复前/后数字用于证明"哪种时序能捕获、哪种不能"。

## 已知未做

- **OOPIF 首屏子资源的请求事件**（见上，需 session 级 `webRequest` 骨架，独立决策）。
- **`associatedCookies` / `blockedCookies`**（ExtraInfo 里有，可做「被拦截的 Cookie」视图）未呈现。
- **Wasm 分桶**（CDP 无该资源类型，需 mime 嗅探）仍未做，归 `other`。

## 对抗评审收口（同日）

评审对本轮改动给出 0 阻断 / 2 主要 / 5 次要 / 3 建议，**主要两条都出在本次新增的记账机制里**（同一类错误：计数器与缓冲没有同生共死），已修并把它们改成**结构上不可能再犯**：

- **① 清空不清记账**：`debugClear` 清空了 `netLog` 却漏了 `netBodyBytes` → 计数虚高、陈旧字节没有条目可扣 → 一旦累计越过 8MB 预算，**之后每条响应都会被当成超预算丢弃**（显示「正文已丢弃」），直到下次主帧导航才自愈。
- **② SSE 追加不记账**：四个正文写入点里 SSE 那处漏传 `tab`（WS 三处都传了）→ 双向失真：记漏让长连接 SSE 可无限顶穿预算；更隐蔽的是反向失真——条目被淘汰/被丢正文时会把**从未计入**的长度扣掉，抹掉别人的账。
- **结构性修法（防再犯）**：清缓冲收成唯一出口 `clearNetBuffers(tab)`（导航清空 / 抽屉清空 / 视图销毁三处都走它，条目与记账一起清）；正文写入收成唯一出口 `appendStreamBody(e, line, tab)` 且 **`tab` 改为必填**（漏传直接编译期报错），内部走纯函数 `appendBodyLine`（含「单条超上限滑出旧内容时如实扣减」）并为此补了 2 例双向守恒测试。
- **次要中另修 4 条**：`netSessions`（子 target 登记）不再随条目缓冲一起清（清了会让仍存活的 worker/OOPIF 后续事件回解不出 sessionId → 正文取不到、归属标注丢失）；`netExtra` 暂存定界 256 键（preserve 长挂不再单调涨）；重定向续跳整幅覆盖 `reqHeaders` 后重放本跳早到的 ExtraInfo（否则第二跳起 Cookie/Sec-Fetch-* 概率性丢失）；`ensureDebugger` 半初始化失败不再永久卡死（attach 成功但 enable 抛错时，后续调用先摘再整段重跑）。
- **建议采纳 1 条**：预热闸门加 5s 上限兜底——CDP 病态挂起时不能让首次导航被永久拦住（宁可少采一段也要能打开页面）。
- **文档化的取舍（建议 s2）**：正文预算丢弃只作用于主进程缓冲；**渲染层已收到的正文副本不回溯**（下次快照/切换才对账），故同一会话里可能短暂看到"面板里有正文、主进程已丢"的不一致。
- 另：本次交付**不含**工作区里三处与本主题无关的未提交改动（`scripts/dist.mjs` / `src/shared/usageChart.ts` / `src/main/engine/changeTracker.test.ts`）——它们自会话开始就在工作区里，属并发会话的在途改动。

## 第二轮（Opus 槽位）独立审核收口（同日）

换 Opus 槽位做独立审核（要求「不复用上一轮结论」）。结论 **0 阻断 / 2 主要 / 4 次要 / 3 建议**，并逐条复跑探针复现了本文全部数字（`warmup` 6/6、`worker` 5/5、`iframe` 请求 2/4 响应 4/4、`cookie` ExtraInfo 11/12 vs `requestWillBeSent` 0/12、`burst` 151/151）。

- **M1 异步取体不闭合（上一轮那条同类错误从同步路径挪进了异步缝）**：`getResponseBody` 是 await 出来的，期间条目可能已被淘汰（>1000 条 churn）或被清空（主帧导航 / 抽屉清空 / view 销毁 —— 「页面还在加载时用户点链接」是日常动作）；此后对 `netBodyBytes` 的加减都作用在一份不存在的正文上 → 永久虚高 → 该 tab 后续正文被整批误判超预算丢掉。**修法不是加一句判断，而是把守卫内建进纯函数** `applyResponseBody(e, text, prevTotal, maxLen, stillBuffered)`（`stillBuffered=false` 时一个字节都不动），调用方就没有"忘记检查"的机会；补 2 例（写入并记账 / 不写入且不动账）。
- **M2 预热真失败 = 该 tab 采集永久停摆**：`loadTabUrl` 成功后的兜底判据写成了 `debuggerDeferred` —— 而普通新 tab 该字段恒为 false，**兜底从未生效**；warm 真失败后 `captureWarmup` 是已 resolve 的缓存 promise、永不重试，采集静默死亡直到用户打开抽屉（`ensureCapture` 才走 ensureDebugger）。已改为按 `captureReady` 判断并在加载后重挂。
- **次要 4 条**：闸门改为**只有空 view 才 about:blank 预热**（活页面上预热会把正在展示的页面刷成白页 —— CDP 挂起只发生在空 view，探针已证）；白页历史下标改列表 + 倒序摘除（「预热中途 detach → 再次预热」不再残留白页项）；stub 被续跳补全后清除 `partial`；detach 时清 `netSessions`（会话已作废）。
- **建议采纳 2 条**：补「1001 条顶掉最旧」的渲染端用例；新旧堆叠的 doc 注释删旧留新。
- **文档修正（评审明确「文档写错也是缺陷」）**：`netBuffer.test.ts` 例数 7 → 11；`appendStreamBody` / `netBuffer` 的「所有正文写入」措辞收窄为「流式追加」——整段正文走 `applyResponseBody`，两条路各有守卫（契约 209④⑤ 同步）。
