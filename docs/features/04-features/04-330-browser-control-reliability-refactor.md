# 4.330 浏览器控制可靠性与生命周期重构（动作作用域 · 稳定 pageId · 连接/宿主代次 · 网络采集跳次隔离 · 数据出口脱敏 · 采集与推流生命周期 · 契约 448 叶子拆分）

> 2026-10-26 落地：针对 `browser use`（受管 Chrome / 日常浏览器 / 内置浏览器 / CDP 应用接管）在多会话、长回合与真实页面时序下的可靠性缺口，按「动作生命周期 → 页面身份 → 连接与宿主代次 → 网络采集语义 → 数据出口安全 → 采集/推流生命周期」六个维度重构。判据：均属**功能设计遗漏 / 补齐 / 收口**——原设计只覆盖「单会话、单页面、动作即时返回」的 happy path，漏了并发会话、迟到异步结果、跨进程页面重建、重定向多跳、超时与断连竞态等真实形态。

- **关联文档**：[04-29-browser-everyday.md](04-29-browser-everyday.md)（日常浏览器）、[04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md)（内置浏览器面板）、[04-163-browser-and-computer-stability-and-watchdog.md](04-163-browser-and-computer-stability-and-watchdog.md)（稳定性加固）、[04-199-browser-computer-token-efficiency-and-reliability.md](04-199-browser-computer-token-efficiency-and-reliability.md)（Token 效率）、[04-260-builtin-browser-network-capture-parity.md](04-260-builtin-browser-network-capture-parity.md)（网络采集对齐）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **涉及核心文件**：
  - 动作/页面/连接：`src/main/browser/BrowserService.ts`、`actionScope.ts`、`actionScopeRegistry.ts`、`sessionGate.ts`、`pageIdentity.ts`、`pageRef.ts`、`pageTools.ts`、`pageRuntime.ts`、`probePage.ts`、`actionPreview.ts`、`actionHistory.ts`、`remoteInput.ts`、`screenshot.ts`、`domQuiet.ts`、`navProbe.ts`、`snapshotWire.ts`、`dataTools.ts`、`payloadSpill.ts`、`uploadPath.ts`、`approvalText.ts`、`actionOverlay.ts`、`screencastRegistry.ts`、`hostTypes.ts`、`hostFactory.ts`、`BrowserHost.ts`、`EverydayBrowserHost.ts`、`BuiltinBrowserHost.ts`、`builtinCdpBridge.ts`
  - 内置浏览器采集：`src/main/webbrowser/WebBrowserService.ts`、`netCapture.ts`、`netBodyFetch.ts`、`netEntryId.ts`、`netBuffer.ts`、`captureDebugger.ts`
  - 共享脱敏叶子：`src/shared/sensitiveText.ts`、`src/main/util/urlRedact.ts`

---

## 一、问题背景与根因分析（判据：功能设计遗漏 / 补齐 / 收口）

### 1. 动作没有生命周期：监听晚于动作、错误被吞、锁被悬挂动作占死

- **现象**：点击后立即导航时偶发「元素失效」误报；页面关闭/崩溃时回执仍显示成功；外部中止（回合结束/会话回收/断连）后同会话后续调用长时间排队。
- **根因**：动作前没有统一装监听、动作后没有有界收敛；`click`/`fill` 在观察到导航/popup/关页时把真实 `uidErr` 吞成成功；中止只中断「动作后的等待」，不中断动作体本身，且会话串行锁的锁尾跟随调用方竞速而不是真实动作终态。属**动作生命周期设计遗漏**：只规划了「动作立即返回」的同步心智，没规划异步动作的真实终态、外部打断与页面事件竞争。

### 2. 页面没有稳定身份：下标当 ID、跨会话抢页、内置页跨进程重建丢身份

- **现象**：`list_pages` 与 `select_page`/`close_page` 之间页面增删会操作错页；两个会话可同时持有同一 Page；内置浏览器跨进程导航后旧 `pageId` 无法重解析；用户页与 agent 页归属混淆。
- **根因**：页面身份用数组下标与 `Page` 对象裸引用表达，没有服务级账本；`newPage()` 返回后先写桶再读 owner，存在 TOCTOU；内置页身份键未带组代次。属**页面身份与归属设计遗漏**。

### 3. 连接与宿主没有代次：stop 后旧 ensure 复活、CDP app 异端口互相清场、采集初始化被悬挂楔死

- **现象**：`ensure(); stop()` 紧接执行时服务被旧调用复活成 `running`；同会话换 CDP app 后旧端口断开会清掉新连接；内置浏览器采集初始化偶发整代超时，多个等待者各自重试。
- **根因**：建连单飞只绑定连接代次、未绑定服务生命周期；CDP app 只按端口归桶，没有连接身份；采集初始化总预算（12s）小于串行阶段预算之和（30s），且单飞等待后不重读当前代。属**连接/初始化生命周期设计遗漏**。

### 4. 网络采集语义不完整：重定向串跳、ExtraInfo 错配、二进制预取、正文预算按 UTF-16 记账

- **现象**：多跳重定向后状态码/响应头/正文串跳；`responseReceived` 先到、`requestWillBeSent` 迟到时被误判成重定向并清空响应；已知二进制仍发 `Network.getResponseBody`；中文/emoji 正文实际占用是预算的 3~4 倍。
- **根因**：同一 `requestId` 的续跳没有 hop 代次，异步回填只按 id 校验；响应侧 ExtraInfo 到达即合并、不与本跳状态码对账；取体准入只看类型不看 MIME；正文预算用 `.length` 记 UTF-16 码元。属**网络采集语义设计遗漏**。

### 5. 数据出口与上传准入：敏感头/支付字段/行内凭据漏脱敏，上传只校验非空

- **现象**：`get_network` 的 `X-Api-Key` / `Proxy-Authorization` / 裸 `Bearer` / `sk-` / `ghp_` 可原样进入最终 JSON 与落盘文件；`cardNumber` / `cvv` 等支付字段与非字符串敏感值漏打码；`upload_file` 接受任意绝对路径。
- **根因**：脱敏按少量精确头名与字符串 JSON 值规划，未覆盖支付语义与非字符串标量；上传只规划了「路径存在」，未规划工作区根、符号链接与 `fsGuard` 边界。属**数据出口/上传安全设计遗漏**。

### 6. 采集与推流生命周期：初始化预算错配、推流 start/stop 竞态、CDP 命令无超时

- **现象**：内置浏览器慢但正常的采集初始化被整代判死；推流启动失败时清理自等死锁；旧 `Page.stopScreencast` 晚于新 `start`；轮询降频后恢复成功仍按 3s 慢档出图。
- **根因**：采集初始化总预算与阶段预算未对齐；推流 start/stop 没有按会话串行化，失败清理重入同一 transition；CDP 命令未设预算；poll 恢复路径不重置间隔。属**采集/推流生命周期设计遗漏**（其中「transition 内重入 transition」为纯并发缺陷，已登记 `BP-BROWSER-002`）。

---

## 二、架构设计与落地细节

### 1. 动作作用域（ActionScope）与会话闸门（SessionGate）

- **动作前装监听、动作后有界收敛（`actionScope.ts`）**：`createActionScope` 在动作执行前同步挂主 frame 导航、当前页 popup、dialog 与页面 close/crash 监听；动作后按 `navGraceMs`（统一 100ms）观察延迟导航，再等文档就绪（`navLoadCapMs` 10s）与 DOM 静默（`settleCapMs`），总预算 4s、dialog dismiss 上限 2s。任何等待失败/超时都不阻塞回执。
- **abort 只释放调用方，不冒充动作终态**：`run()` 先武装 abort 竞速再调用动作，并暴露 `actionSettled`（真实动作 Promise 终态）。外部 abort（`turnEnded` / `sessionReleased` / `disconnected`）可立即让调用方拿到 `AbortError`，但 `SessionGate.withLock` 的锁尾只跟随真实 `fn`；`releaseSession` 不再无限等待锁尾。
- **真实写屏障**：`SessionGate.trackWrite` 登记写动作的作用页，`actionSettled` 前该页对**其他会话**不可认领（`isPageBlocked`），同会话后续读写调用以「上一动作仍在收口」快速失败（`assertWriteAllowed`），而不是排在悬挂动作后面死等。
- **失败不冒认成功（`actionFailureReceipt`）**：页面关闭/崩溃一律返回「动作结果未知」错误（含原始错误），不宣称「已重建」；上传执行段错误只给路径长度脱敏文案；`dispatched` 只表示动作体真正开始，不用页面事件替代动作成功凭据。
- **popup 与 dialog**：每个 popup 都入账并挂 close/crash 监听，只有第一个成为活动页；活动 popup 的 dialog/close/crash 进入 outcome，dispose 时对称摘除监听。`refreshActivePage` 只在作用页仍是活动页时刷新，避免旧页覆盖新页标题。
- **批处理中断**：`batchInterrupted` = 导航/popup/关页 + dialog + 外部 abort；`fill_form` 每项写入前检查，首个字段弹窗后不再继续填后续字段，并如实回执「已填 N/M、剩余未填」。

### 2. 页面身份账本（PageLedger）与页面工具（pageTools / pageRuntime）

- **pageId 单一真源（`pageIdentity.ts`）**：`p<boot32>-<n>`，`boot32` 为进程启动随机 128-bit（32 hex），`n` 进程内单调、永不复用；记录同时持有 `owner`、`origin`、`ownsPage`、`builtin` 键与 `Page` 对象。builtin 以 `(epoch, tabId)` 为稳定键：同一 tab 的 Page 跨进程重建时复用同一 `pageId`；组重建（epoch 递增）后同号 tabId 不复用旧 id。休眠 builtin id 保留 `(key, owner)` 供旧 pageId 重解析，且有界（256 条）；`markStale` 同时退休 live 与 dormant，`clearDormantBuiltin` 在断连/换代/会话回收时清理。
- **list/select/close/new_page 全部改按 pageId**：`list_pages` 输出 `pageId`（不再输出 `index`），按数值后缀排序；`select_page`/`close_page` 以 pageId 解析并复核 owner/stale；受管可关本会话认领页，everyday 只关自建页，builtin 只关 agent tab，用户页与 app 页受保护。
- **页面工具执行守卫（`pageTools.ts`）**：`PageExecutionGuard` 携带会话代次 + 桶身份 + abort 判据；`new_page` 在 `newPage()` 返回后**先同步 bind/claim 再等 viewport**，发现他人 owner 不写桶、不关闭对方页；每个 await 之后与关页/绑页/导航等副作用之前复核，`releaseSession` 之后迟到创建的页面由 `discard` 安全关闭（已归他人绝不关）。
- **builtin 目标新鲜度**：`selectBuiltinActionTarget` 统一「面板可见 = 用户活动 tab；面板隐藏 = 该会话 agent 后台 tab（active 优先，否则最后一个）」；`probePage`/`actionPreview`/`sessionPage` 共用同一判据，面板隐藏时审批归域与截图不会错指用户 tab。`agentNewTabWithCleanup` 在创建超时/代次失效时关闭迟到创建的 agent tab，不留孤儿。
- **页面运行时（`pageRuntime.ts`）**：每页 CDPSession 缓存带**单飞**（并发 `getPageCdp` 共享同一创建，不双建泄漏）；创建与复用在每个 await 后复核「会话桶 + 代次 + Page + pageId」，迟到 session 立即 detach；detach 有 3s 上限，`stop()` 不被悬挂 detach 拖死；页面标题/URL 刷新同样复核代次，旧页结果不回写新页。

### 3. 连接与宿主生命周期（BrowserService / 三宿主 / CDP app）

- **服务生命周期令牌**：`ensure()` 在**首个 await 前**捕获 `lifecycle`，`stop()` 递增该令牌；`stop` 发生在 ensure 的 await 窗口内时，旧调用有界返回当前状态，不再 `++connEpoch` 领取新代把服务复活。建连单飞绑定 `connEpoch` + 生命周期；`teardownPromise` 单飞先清场再建连；`assertCurrent(epoch, host, life)` 三判据在每个 await 后复读。
- **宿主进程防孤儿（`BrowserHost` / `EverydayBrowserHost` / `BuiltinBrowserHost`）**：三宿主各自持有 `lifecycle` 代次，`findFreePort`/attach/建组等 await 后复核；stop 发生在启动窗口内时，已 spawn 的 child 立即 kill、不写 `debugPort`、旧 `starting/ensuring` 的 finally 按身份清理，stop 后立即 ensure 建立新代而非复用已作废 promise。
- **CDP 应用接管（`builtinCdpBridge` 之外的 `BrowserService`）**：`cdpConnSeq` 生成进程内单调 `connId`；`attachCdpApp` 在首个 await 前捕获服务生命周期 + 会话代次，同端口**跨会话**拒绝幂等返回、同端口同代共享一次建连；连接后轮询页面、等待在途建桶、读取标题期间每步复核代次；提交前**重读活页**并入桶（等待期间新开的窗口不丢），断线则不提交并关闭本次连接；同会话换 app 时先摘旧监听、关旧连接，再登记新连接；旧端口的迟到断连/旧 popup 按 `connId` 隔离，不清新桶。
- **CDP 桥（`builtinCdpBridge.ts`）**：stop 入口同步进入 `stopping`，先停止接纳新 WS，再 flush 当前连接（带终态帧）→ close(1001) → 销毁 socket → 关 HTTP；`start()` 等待 `stopping` 落定并复核代次，迟到 `doStart` 只清理自身不写旧字段；stop 返回时不留未纳管活动连接。
- **内置桥目标生命周期**：`Runtime.enable` 先 disable 再 enable 强制重报执行上下文；`Page.captureScreenshot` 走 `webContents.capturePage`；`Target.closeTarget` 恒拒、`Target.createTarget` 不支持；目标集 diff 以真实主 frame id 为 targetId，活动 tab 切换/组销毁/主 frame 跨进程更换都触发 attached/detached 事件。

### 4. 网络采集（netCapture / netBodyFetch / netBuffer / dataTools）

- **hop 代次与单跳语义（`netCapture.ts`）**：每个 `requestId` 维护 hop；续跳整幅替换 `status`/`resHeaders`（不与上一跳合并），清空旧正文/请求体/MIME/错误并递增 hop；结束标记按 `(id, hop)` 记账，取体 await 期间续跳不会被误判已结束。
- **ExtraInfo 按 hop 归属**：请求侧早到的头暂存并在建条目/续跳时重放；响应侧一律等到本跳 `responseReceived`，用 `statusCode` 对账后再并入，上一跳迟到的 Set-Cookie 等就地丢弃。
- **response-before-request**：`responseReceived` 先到建 `partial` stub；`requestWillBeSent` 迟到且**无** `redirectResponse` 时走同跳补全（只补 method/url/type/reqHeaders，保留 status/resHeaders/MIME/正文，不递增 hop、不清结束标记），只有带 `redirectResponse` 才走续跳。
- **取体准入与失败分类（`netBodyFetch.ts`）**：缓冲优先；已知非文本 MIME 在发 `getResponseBody` 前即拒绝（XHR/Fetch 仅在 MIME 缺失时探取）；`base64Encoded` 且 MIME 非文本一律视为二进制、不按 UTF-8 解码；13 个失败码（entry-evicted / body-dropped / still-loading / binary / type-unsupported / session-gone / session-unsupported / capture-not-ready / timeout / budget / circuit-open / cdp-error / request-failed）各有单一判据与可行动文案；并发 4、单条 2s、总预算 6s、首条超时熔断；CDP 错误先脱敏再裁剪。
- **正文预算（`netBuffer.ts`）**：条目上限 1000 + 正文总预算 8MiB；预算按**真实 UTF-8 字节**（`Buffer.byteLength`）记账，中文/emoji 不再放大 3~4 倍；超预算先丢最旧正文、保留条目并标 `bodyTruncated`；`clearResponseBody` 同时扣减记账，重定向续跳不虚高。
- **数据整形（`dataTools.ts`）**：`get_console` / `get_network` / `get_storage` 统一按 `limit` 取最近 N 条；header 按敏感段整值打码、普通值过行内掩码；postData 走 JSON/urlencoded 结构化打码 + 行内兜底；正文先掩码/URL 脱敏再截断（`bodyTruncated` 仍按原文长度）；错误与 `bodyUnavailable` 同走 `redactErrorEntry`；超大正文只在覆盖脱敏规则的窗口内处理，避免对几十 MB 正文反复跑正则。
- **子 target**：`Target.setAutoAttach` 的 enable 有 deadline，`finally` 必放行 `runIfWaitingForDebugger`（漏放行会让 worker/iframe 永久卡死）；无 debugger 时给确定性失败码而不是静默错误。

### 5. 采集初始化（captureDebugger.ts）

- **阶段序列**：attach → net（Page/Runtime/DOM/Network/Target）→ frame（`Page.getFrameTree`）→ layer（批注/通知层注入）；`captureReady` 在 net 阶段结束置真，`frameReady` 单独表示 frame tree 已落盘，`isCaptureReady` 四真才算就绪。
- **预算对齐**：`CAPTURE_STAGE_TIMEOUT_MS = 3s`，串行命令 10 条 → 阶段预算和 30s；`CAPTURE_INIT_TOTAL_MS = 36s`（≥ 阶段和 + 6s 余量），每条命令 deadline 取 `min(阶段上限, 剩余总预算)`，慢但正常的初始化不再被整代判死。
- **多等待者单飞**：`ensureCaptureInit` 判空→自增代次→写回 `initPromise` 三步同步完成，同拍等待者共享一代；确定性失败同代拿同一错误；超时只由赢家 compare-and-invalidate 换代，输家重读状态；旧代在每个 await 后由 `isCurrent` 停住；detach/销毁让等待者结算，不再永久悬挂。
- **agent 快照不带正文**：`agentNetworkEntries` 给 agent 的 network 条目剔除 `body`（保留 `bodyTruncated` 等元数据），正文走 `agentNetworkBodies` 按需取；调试抽屉 `debugSnapshot` 保持原样（本机查看）。
- **生产 driver 可测**：`createCaptureInitDriver(host)` 收口 `isReady/start/invalidate`，`WebBrowserService.ensureDebugger` 只保留一行接线，避免测试手抄 driver 造成「叶子绿、生产漂移」。

### 6. 推流生命周期（screencastRegistry / browserScreencast）

- **按会话串行**：`ScreencastRegistry.transition` 保证同会话 start/stop 顺序执行；start 内先 `stopCurrent` 再建新 cast；失败清理只能调 `stopCurrent`（不重入 transition），彻底消除「transition 内等 transition」自等死锁。
- **CDP 有界**：`Page.startScreencast` / `stopScreencast` / `detach` 各有 3s 上限，poll 截图 6s；stop 先置 `stopped` 再清理，迟到帧/迟到错误状态不再写入。
- **poll 恢复**：cast 无帧或停流时切 poll 兜底；连续失败降频到 3s，恢复成功后立即回到正常 `intervalMs`（不再永久慢档）；pending 帧 latest-wins + 逐帧 ack 释放 Chromium 背压。
- **标注生命周期**：cast 是 overlay 的唯一持有者（start 末尾 attach、stop 首部 detach）；annotate/hide 只对本 cast 的活页生效，失败绝不改变动作回执；`fill` 仅在 committed 阶段注入，避免审批前幽灵标注。

### 7. 数据出口与上传安全

- **上传准入（`uploadPath.ts`）**：`no-root → not-absolute → stat-failed/not-file → outside → guard-denied` 顺序 fail-closed；根与候选都 realpath 一次；只收普通文件、符号链接一律拒绝；包含判定用 `path.relative` 逐段比较（POSIX 大小写敏感、Windows 由 win32 语义忽略大小写）；`fsGuard` 只认 deny 规则（approve 档不阻断合法上传）；执行段直接使用准入返回的 realPath，判定与执行同源。
- **敏感审批页面新鲜度**：审批时捕获「目标页 + 当时 URL」快照，批准后执行前复核页面仍是同一页且 URL 未变；页面已导航则拒绝写入并如实说明「敏感审批后页面已变化」。
- **审批预览只读**：`buildPreview` 不调用 `sessionPage` 建页，只读会话桶已有页；无页时只发无截图/无数据访问的审批卡；截图缓存只在同一页复用时生效，不把用户 tab 的旧截图贴到 agent 页；内置面板隐藏时审批归域与预览目标统一走 `selectBuiltinActionTarget`。

### 8. 叶子拆分与架构体量

- **契约 448 叶子**：动作作用域、会话闸门、页面账本/工具/运行时、探测、预览、历史、远程输入、截图、DOM 静默、导航探针、快照线型、数据整形、落盘、上传准入、审批文案、推流注册表、网络采集/取体/条目 id、采集初始化全部下沉为可直测叶子；`BrowserService` 只保留门面与结构注入。
- **状态单一所有权**：页面集合仍在 `PageRef`，账本只持身份与归属；CDP 会话缓存只在 `pageRuntime`；推流 cast 与 transition 只在 `screencastRegistry`；动作历史只在 `actionHistory`；截图离屏偏好只在 `screenshot`。`BrowserService` 三项架构指标（分支/语句/字节）均低于基线，未上调棘轮。

---

## 三、验证与测试

1. **定向单测**：`npx vitest run src/main/browser src/main/webbrowser` → **54 文件 / 990 例全绿**。覆盖动作同步 abort、写屏障与跨会话认领、连续 `new_page`、迟到页丢弃、builtin 面板隐藏审批归域、CDP app 同端口/异端口/迟到 attach/换 app、`ensure(); stop()`、宿主防孤儿、CDP 创建单飞、采集多等待者与预算、bridge 真实 WebSocket 关停/重连、重定向 hop/ExtraInfo/response-before-request、二进制预取、最终 JSON 脱敏、推流失败重试与 poll 恢复等。
2. **可失败性自检（契约 203）**：对关键分支逐一「临时改坏实现 → 指定用例转红 → 恢复 → 复绿」，覆盖 `probePage` URL 基线、`new_page` 写屏障、CDP app 提交前重读、CDP 创建单飞、推流 transition 串行、截图 freshness、dormant 有界、导航回执去重；恢复后与备份逐字节一致。
3. **类型检查**：`npm run typecheck:node` / `typecheck:web` / `typecheck:mobile` / `typecheck:tests` 全部通过（web 链内含 arch-budget / check-reuse / check-deps / agents-md / notes / contract-verify / test-policy / rpc-wire / ipc-parity）。
4. **门禁**：`npm run lint` 无新增；`arch-budget-guard` 通过（`BrowserService` 分支 650 < 基线 690、语句 1730 < 基线 1731、字节 161592 < 基线 161783；`WebBrowserService` 低于基线）；`check-reuse`、`check-deps` 通过。
5. **改动面**：`scope:check` 中 `src/main/browser` / `src/main/webbrowser` **0 越界**；报告中的其他越界项均属并发会话在途改动，未回退、未提交。
6. **纯 bug 登记**：`BP-BROWSER-002`（串行化 transition 内重入自等死锁）、`BP-BROWSER-003`（response 先到 request 迟到被误判重定向）、`BP-BROWSER-004`（重定向同 id 只按 id 记账）已登记避坑模式库；其余边界类修复随本次 commit 记录。
7. **未跑全量**（契约 417）：仅跑浏览器/内置浏览器定向与四项类型检查，未跑 `test:full`。

---

## 四、待用户实测

本环境无法起真实 Chrome/Electron，以下需真机验证（给出最小复现）：

1. **连续 `new_page` 与回合收尾**：同一会话连续两次 `new_page` 应均成功；第一次仍在建页时结束回合，旧页不得被误关、新回合不得提前接管。
2. **内置浏览器面板收起后的 inspect**：绑定用户 tab 后收起面板，再调 `get_network`/`get_storage`；审批 host、白名单与截图必须指向实际 agent 后台页，而不是用户 tab。
3. **CDP 应用换端口/换应用**：OldApp 断开不得清掉 NewApp 的桶；旧 popup 不得入新桶；stop/release 期间迟到 attach 不得返回成功。
4. **推流启动失败与重试**：内置后台 tab CDP 不可用时，`startScreencast` 应有界报错、`releaseSession` 不挂死，随后可重新启动；最小化/遮挡恢复后帧率应回到正常档。
5. **网络采集**：多跳重定向的 Set-Cookie/状态码/正文不串跳；OOPIF/Worker 响应可取体；二进制响应不被 UTF-8 解码；`get_network(includeBody)` 最终 JSON 不含敏感 header/postData/正文凭据。
6. **敏感写入审批**：审批等待期间页面导航后批准，不得写入新页面；审批卡截图不得复用其他页面旧图。
7. **上传**：工作区外文件、符号链接、大小写变体目录（POSIX）应被拒绝；合法文件上传使用 realpath。
