# Bug Pattern Registry（活跃模式）

> 默认只读本文件；详情按需打开同目录 `<ID>.md`。维护规则见 [README.md](README.md)。
> **体量硬红线（由 `scripts/doc-budget-guard.mjs` 门禁守卫）**：活跃表上限 **30 行**、本文件 ≤ 24 KB、全库 ID 唯一；Top 5 高频为下方活跃表按「次数」的严格投影；已稳定覆盖或 90 天未复发条目一律迁入独立归档文件 [archive.md](archive.md)（严禁在本文件末尾内嵌归档大表）。

## Top 5 高频

| ID | 症状 | 次数 | 域 | 修复模式 |
|---|---|---:|---|---|
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 12 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 有界条件轮询（禁固定 sleep、禁取末条事件）+ ≥60s 预算 |
| BP-PROC-012 | 跨平台守卫只按宿主 OS 单测假绿，新增探测反把全平台打坏 | 10 | process | 守卫带能红反例与宿主无关断言；身份/环境读不到一律 fail-closed，探针只用真实输出 |
| BP-BROWSER-011 | 在途安装/清理交错无代次校验：幽灵拦截器、复活已清策略、跨代误删 | 8 | browser | 在途表带代次且返回后复核 epoch/身份，清理等在途收口，回收按组身份 |
| BP-ENG-019 | 测试断言钉死随权威数据演进的字面版本/录制值，认证清单或录制换代即假红 | 4 | engine | 断言只钉语义不变量：版本/用量从权威清单或录制取，或用例内临时覆盖清单并 finally 还原；禁字面录制值 |
| BP-PROC-020 | 测试夹具用公网风格 IP/示例密钥/真实路径，命中 repo-pii-guard 即 CI 红 | 3 | process | 夹具一律用保留占位：TEST-NET 203.0.113.x / example.com / [redacted-placeholder] / <user> |

## 活跃模式

| ID | 症状（≤40字） | 次数 | 域 | 修复模式（≤60字） | 状态 | 最后出现 |
|---|---|---:|---|---|---|---|
| BP-BROWSER-019 | 原生 WCV 停靠隐藏走 passive effect + 全屏视图仍等冻帧抓图，新画面先上屏才慢半拍消失 | 1 | browser | 单一路由白名单 + 唯一 IPC 写者，store 变化 t=0ms 同步归零、恢复经 rAF；整页 view 跳冻帧 | ✅ 契约 877 + 单测锚点（`dockedWebViewController.test.tsx` / `shellRoute.test.ts`） | 2026-12-24 |
| BP-BROWSER-020 | 归零隐藏只置 OFF 未清 dockRect，后台切 tab/重建按旧矩形把已隐藏网页重弹 | 1 | browser | `clearAndHideDocked` 同步清 `dockRect`/`dockCssRect`（留 `lastKnownDockCssRect`）、跳过 popped、`dom-ready` 清孤儿 | ✅ 契约 877 + 单测锚点（`webBounds.test.ts`） | 2026-12-24 |
| BP-ENG-056 | Electron 下 stat/realpath 命中 `.asar` 子路径：归档句柄永久泄漏且 mtime 失真 | 2 | engine | `.asar` 子路径跳过 stat，指纹只锚外层归档本体；探测缓存键纳入最终解析来源 | ✅ 单测锚点（`cliVersionProbe.test.ts` / `resolveDsh.node.test.ts` / `cliExecutable.test.ts`） | 2026-12-24 |
| BP-ENG-055 | 异步链路嵌同步探测，配置页冻结主进程 | 1 | engine | 命令解析与版本门一并异步化；用禁 spawnSync 回归守住计划与快照 | ✅ 契约 860 + 单测回归 | 2026-12-23 |
| BP-ENG-054 | 目录缓存用完成时新 revision/代次给旧快照背书 | 2 | engine | 入口快照定 revision/代次，回调复核同源再写缓存；无快照回退入口起点 revision | ✅ 契约 872 + 单测（`engineCatalogFacade` / `KapServerHost`） | 2026-12-23 |
| BP-ENG-053 | 空待办误当历史致空白分叉 | 1 | engine | 仅滤前导空 plan，复检同判据并留后续清空快照 | ✅ engineSwitch 单测 | 2026-12-23 |
| BP-ENG-051 | 终端增量投影按静态字符串处理，丢字/吞输出/跨代串数据 | 2 | engine | 独立 ANSI 状态机 + incarnation/entrySeq 游标 + 当前 proc/owner 原子收口 | ✅ 契约 865 + 单测/真实 PTY（`terminalText.test.ts` 等） | 2026-12-22 |
| BP-REMOTE-009 | 解锁重连的自动对账与并发变更读取未单飞，重复重算拖住恢复 | 1 | remote | 自动 refreshAll 共享在途 Promise；同会话同目录 changesList 单飞并在 finally 释放 | ✅ 单测锚点（remoteStore.approvalsReconcile / sessionLifecycleOpsCoordinator.changes） | 2026-12-22 |
| BP-SESSION-002 | evict 写失败仍在 finally 清空消息数组，退出即丢未落盘消息 | 1 | session | 仅持久化全成功后清内存，失败保留并归还 states；flushAll 按 rev 排空所有写链换代再抛错 | ✅ 契约 862 + 单测锚点（`messageStore.test.ts`） | 2026-12-21 |
| BP-WORKTREE-008 | 磁盘空闲用 bfree 含 root 保留块，ENOSPC 仍判空间充足 | 1 | worktree | 空闲探测统一 `(bavail ?? bfree) * bsize`（守卫 bsize>0）且 GC 前新鲜探测，禁复用缓存 | ✅ 单测锚点（`shadowGit.test.ts` 低磁盘预检） | 2026-12-21 |
| BP-WORKTREE-009 | 单仓 GC 失败阻断全局节流，每次启动重写数 GB pack | 1 | worktree | 逐仓 try/catch 隔离 + 纯 `--git-dir` 批投影；部分成功推进 marker，全阻塞 24h 退避 | ✅ 单测锚点（`shadowGit.test.ts` / `session/shadowGitGuard.test.ts`） | 2026-12-21 |
| BP-ENG-047 | 取消回合混合逐步/累计账跳过残差补齐致漏记用量 | 1 | engine | 逐步账与累计读数并存时按「累计−已入账步和」非负残差补齐且绝不双计；`session.step.failed` 带用量照步入账 | ✅ 契约 854 + 单测锚点（`opencodeCompactionUsage.test.ts` / `OpencodeAdapter.test.ts`） | 2026-12-20 |
| BP-ENG-048 | 响应未结算即清撤单登记，取消窗口内仍误判投递成功吞 Auto-Return | 1 | engine | 在途/撤单登记保留至 DeliveryLatch 真结算；取消先锁 false 再 abort，背压期销毁未 flush 响应 | ✅ 契约 641 / 854 + 单测锚点（`builtinMcpHttpGateway.test.ts` / `mcpCallKernel.test.ts`） | 2026-12-20 |
| BP-BROWSER-018 | 白帧/冻结旧帧/截断签名被当正常截图证据 | 1 | browser | 二次仍 blank/stale 必 fail-closed，重拍走真实 invalidate；视觉签名只取视口可见直接文本节点，截断标 skipped | ✅ 契约 867 + 单测锚点（screenshotTool / screenshotProvenance / pageEnvironment.visualSignature） | 2026-12-22 |
| BP-BROWSER-017 | 截断文本切片保留 V8 父串，64KB 正文钉住整份 MB 响应体致堆 OOM | 1 | browser | 先有界预截断脱敏，再 `cutDetachedText`/`detachDisplayText` 剥离父串；自动取体按原始体积闸门 | ✅ 契约 846 + 单测锚点（`netBuffer` / `navigationEvidence` / `pwDebugCollector` `--expose-gc` 堆探针） | 2026-12-19 |
| BP-UI-030 | Markdown 选区行号失败回退 L1，且去重漏比正文静默吞选区 | 1 | ui | AST source position 映射真实行号，缺失不伪造；代码选区去重纳入正文快照 | ✅ 单测锚点（`FilePreviewPanels.selection.test.tsx` / `mdPlugins.test.ts`） | 2026-12-22 |
| BP-UI-028 | 1px 流光/扫描线伪元素与紧邻行 border-t 同位叠线 | 2 | ui | `.card-sweep` 进行态紧邻下方首块条件省略 `border-t`（`showSweep && ...` 守卫），终态保留；`ui-guard` U10d 静态硬拦 | ✅ 单测锚点（`MessageItem.workflowCard` / `TurnParts.workflowCard`）+ `ui-guard` U10d | 2026-12-17 |
| BP-UI-029 | 自写 CSS 类接手 Tailwind 网格时丢掉 `items-stretch`，同排卡片高度参差、卡内贴底动作区错位 | 1 | ui | 自定义网格类必须显式声明 `align-items: stretch` 并在单测里读 CSS 断言禁退回 start/center；禁假定 Grid 默认语义 | ✅ 契约 562 + 单测锚点（`MissionControl.layout.test.tsx` CSS 静态断言 + 离屏 Electron 几何探针） | 2026-12-20 |
| BP-UI-027 | 独立窗手写 CSS 截断用 overflow:hidden 切平 g/j/p/y 降部 | 1 | ui | 手写单行截断与 .truncate 同口径：overflow-x: clip + overflow-y: visible + 安全行高 | ✅ 单测锚点（`popupReloadAndTabs.test.ts`） | 2026-12-17 |
| BP-ENG-019 | 测试断言钉死随权威数据演进的字面版本/录制值，认证清单或录制换代即假红 | 4 | engine | 断言只钉语义不变量：版本/用量从权威清单或录制取，或用例内临时覆盖清单并 finally 还原；禁字面录制值 | ✅ 单测锚点（codex replay / `engineCliUpdate.test.ts`） | 2026-12-16 |
| BP-PROC-020 | 测试夹具用公网风格 IP/示例密钥/真实路径，命中 repo-pii-guard 即 CI 红 | 3 | process | 夹具一律用保留占位：TEST-NET 203.0.113.x / example.com / [redacted-placeholder] / <user> | ✅ repo-pii-guard 零新增基线 | 2026-12-16 |
| BP-BROWSER-016 | 跨窗待决状态先清后推且无归属回退 fail-open，密码卡丢失/越权代答/非法决策落保存 | 1 | browser | 迁移先建后清再推状态；无归属请求 fail-closed；枚举非法一律拒绝 | ✅ 单测锚点（`passwordStore.test.ts` / `webHostAuth.test.ts` / `webBrowserIpc.test.ts`） | 2026-12-16 |
| BP-UI-025 | 独立窗自建 Tailwind 入口漏 base 默认值与动画，`.border` 全失效、backdrop/transform 静默失效 | 1 | ui | 仅 utilities 时作用域内补 `--tw-*` 默认值 + `border-style: solid` + 缺失 keyframes，禁引全局 Preflight | ⚠️ 观察中 | 2026-12-16 |
| BP-UI-026 | 多层浮层 z-index 与 Esc/焦点各自为政：视觉顶层与键盘顶层相反、发送中 Esc 穿透、挂载顺序定优先级 | 3 | ui | 语义档位 dialog/confirm/critical 封顶 + 三端层带真源与 `<main isolate>` + Esc 归属仲裁与 Z5 门禁 | ✅ 单测锚点（`crossTreeConfirm` / `useEscClose` / `zIndex` / `layerContract`）+ `z-layer-guard` Z5 | 2026-12-22 |
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 12 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 有界条件轮询（禁固定 sleep、禁取末条事件）+ ≥60s 预算 | ✅ 单测锚点（`opencode.replay` 冻住 `Date.now()`） | 2026-12-07 |
| BP-ENG-052 | 后台账本 pending 永久卡死与未登记任务假计数、无标题公告 | 1 | engine | TTL 早醒重排最近 deadline；keyed 结算必传 key 禁匿名补偿，清 alive 迁墓碑 | ✅ 单测锚点（`backgroundLedger.test.ts` 等）+ 契约 654 | 2026-12-22 |
| BP-ENG-049 | 流式重连迟到快照按内容指纹去重：误吞新 step 回答又放行旧基线二次重放 | 1 | engine | 迟到帧只按身份水位判新旧（revision 单调不减 → seq 全序 → turn/step → 同 attempt 文本兜底）；正文后思考暂存待正文后置冲刷 | ✅ 单测锚点（`DshAdapter.liveText.test.ts` / `dshSubagentRuntime.test.ts` / `protocol.wire.test.ts`） | 2026-12-21 |
| BP-ENG-050 | shell 拼接截断含空格路径/参数 | 2 | engine | 最终 spawn 边界转义清 args；%* shim 二次展开 | ✅ 契约 408/652 + 单测 | 2026-12-22 |
| BP-BROWSER-011 | 在途安装/清理交错无代次校验：幽灵拦截器、复活已清策略、跨代误删 | 8 | browser | 在途表带代次且返回后复核 epoch/身份，清理等在途收口，回收按组身份 | ✅ 单测锚点 | 2026-12-16 |
| BP-PROC-012 | 跨平台守卫只按宿主 OS 单测假绿，新增探测反把全平台打坏 | 10 | process | 守卫带能红反例与宿主无关断言；身份/环境读不到一律 fail-closed，探针只用真实输出 | ⚠️ 观察中 | 2026-12-01 |

## 历史归档入口

> 已归档模式（共 122 条）独立存放于 [archive.md](archive.md)，默认不加载；按需 grep 检索。
