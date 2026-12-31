# Bug Pattern Registry（活跃模式）

> 默认只读本文件；详情按需打开同目录 `<ID>.md`。维护规则见 [README.md](README.md)。
> **体量硬红线（由 `scripts/doc-budget-guard.mjs` 门禁守卫）**：活跃表上限 **30 行**、本文件 ≤ 24 KB、全库 ID 唯一；Top 5 高频为下方活跃表按「次数」的严格投影；已稳定覆盖或 90 天未复发条目一律迁入独立归档文件 [archive.md](archive.md)（严禁在本文件末尾内嵌归档大表）。

## Top 5 高频

| ID | 症状 | 次数 | 域 | 修复模式 |
|---|---|---:|---|---|
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 12 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 有界条件轮询（禁固定 sleep、禁取末条事件）+ ≥60s 预算 |
| BP-BROWSER-011 | 在途安装/清理交错无代次校验：幽灵拦截器、复活已清策略、跨代误删 | 8 | browser | 在途表带代次且返回后复核 epoch/身份，清理等在途收口，回收按组身份 |
| BP-ENG-019 | 测试断言钉死随权威数据演进的字面版本/录制值，认证清单或录制换代即假红 | 4 | engine | 断言只钉语义不变量：版本/用量从权威清单或录制取，或用例内临时覆盖清单并 finally 还原；禁字面录制值 |
| BP-WORKTREE-010 | 自建 node_modules 软链混入 ls-files 未跟踪致携带误报 | 3 | worktree | `ls-files` 未跟踪消费口按 `listSharedDepLinks` 剔除软链，禁只靠尾斜杠 ignore |
| BP-UI-026 | 多层浮层 z-index 与 Esc/焦点各自为政：视觉顶层与键盘顶层相反、发送中 Esc 穿透、挂载顺序定优先级 | 3 | ui | 语义档位 dialog/confirm/critical 封顶 + 三端层带真源与 `<main isolate>` + Esc 归属仲裁与 Z5 门禁 |
## 活跃模式

| BP-UI-036 | 不满一屏复位未同步位置基准/清近底定时器，致永久拒写、离底死锁与卸载泄漏 | 3 | ui | 任何写 `scrollTop` 的零 scroll 事件路径一律同步四条基线（`lastWritten`/`prevScrollTop`/`prevScrollHeight`/`prevClientHeight`）并清近底确认定时器（含卸载）；`scrollHeight < clientHeight` 时 `lastWritten` 钳位 0 | ✅ 单测锚点（`useStickToBottom.test.tsx` 3c/5b/5c/5d） | 2026-12-29 |
| BP-PROC-023 | 脱敏与隐私扫描各写正则，转义/多方案漏脱敏且互判假红 | 2 | process | freeze 与 guard 共用同一 O(n) 扫描器与 JSON 视角；表驱动断言原文必红、脱敏后必绿 | ✅ 契约 912 + 单测锚点（`evidenceSecurity.test.ts` 86 例） | 2026-12-27 |
| BP-PROC-024 | 手写 JS/JSX 剥注释或 trailer 倒扫，边界样例修一冒一 | 2 | process | 剥注释与锚点提取直接用 ts.createSourceFile AST；trailer 用 git interpret-trailers --parse | ✅ 契约 912 + `e2e-selectors-guard --selftest` / `evidenceSecurity.test.ts` | 2026-12-27 |
| BP-ENG-060 | 透传的用户配置被当自有临时文件退出误删/跨代互删 | 1 | engine | 显式拆 `path`/`ownedPath`，外部透传 `ownedPath` 恒 undefined；自有临时名带 epoch+seq | ✅ 单测锚点（`directMcpGateway.test.ts` / `claude.plugin.test.ts`） | 2026-12-28 |
| BP-REMOTE-010 | 共享冷读绑定首订阅者 signal，A 断连致 B 响应被静默吞 | 1 | remote | 订阅者独立 signal + `refCount` 归零才 abort 并同步摘表；仅自身 `signal.aborted` 才吞取消 | ✅ 单测锚点（`messageStoreColdRead.test.ts` `runShared` / `isConnClosedAbort`） | 2026-12-28 |
| BP-MOBILE-002 | 定位飞行期内容增高未补偿、向上跳冲过目标上方再回拉，落点对过程错 | 2 | mobile | 内容变化在产生处同帧补 `scrollTop` 再续飞；`direction='up'` 禁超目标上方；闸门按入口逐档接线 | ✅ 契约 893 + 单测锚点（`SessionPage.questionJump.test.tsx` P/Q/R） | 2026-12-26 |
| BP-WORKTREE-010 | 自建 node_modules 软链混入 ls-files 未跟踪致携带误报 | 3 | worktree | `ls-files` 未跟踪消费口按 `listSharedDepLinks` 剔除软链，禁只靠尾斜杠 ignore | ✅ 契约 393/886 单测锚点 | 2026-12-26 |
| BP-WORKTREE-011 | lockfile 双向全等把源仓增量装包判成依赖漂移拒链 | 2 | worktree | 依赖闸口改 `source ⊇ checkout` 单向超集满足 + 防遮蔽守卫；检出所需包改版/降级/遮蔽才 fail-closed | ✅ 契约 886 单测锚点（`sharedDeps.test.ts` / `WorktreeMerge.test.ts`） | 2026-12-26 |
| BP-ENG-057 | OMP 恢复预检只认首行 session，title-first 会话误判缺失 | 1 | engine | 预检与分叉共用头部解析，允许首行定宽 title 槽后定位 session 头；真实 title-first 夹具锚定 | ✅ 契约 876 + 单测锚点（`compactionHistory.test.ts` / `SessionManager.seedDowngrade.test.ts`） | 2026-12-25 |
| BP-UI-035 | 编辑卡把 `[绝对路径]` 标题按末段截取，文件名留尾括号且图标退化 | 1 | ui | 优先取 locations/diff.path，缺失时用 unwrapReadTitle 拆信封再取基名 | ✅ 单测锚点（`EditCard.align.test.tsx` / `TurnParts.edit.test.tsx`） | 2026-12-29 |
| BP-BROWSER-020 | 隐藏/弹出未清 dockRect，后台切 tab、重建或回嵌按旧矩形把已隐藏网页重弹 | 2 | browser | 隐藏、popOut/popIn 与换窗迁移统一清 dockRect/dockCssRect（留 lastKnownDockCssRect）、跳过 popped、dom-ready/did-navigate 清孤儿 | ✅ 契约 877 + 单测锚点（`webBounds.test.ts`） | 2026-12-25 |
| BP-UI-032 | 销毁 xterm 后 Viewport/IME 裸 setTimeout 与 rAF 读空 renderer 抛 TypeError | 1 | ui | 销毁前调 `disposeXtermSafely`：置空 `syncScrollArea`、以 window 为 receiver 取消 `_refreshAnimationFrame`、复位组字双标志 | ✅ 契约 891 + 单测锚点（`terminalTheme.test.ts` / `TerminalPanel.keepAlive.test.tsx`） | 2026-12-26 |
| BP-ENG-019 | 测试断言钉死随权威数据演进的字面版本/录制值，认证清单或录制换代即假红 | 4 | engine | 断言只钉语义不变量：版本/用量从权威清单或录制取，或用例内临时覆盖清单并 finally 还原；禁字面录制值 | ✅ 单测锚点（codex replay / `engineCliUpdate.test.ts`） | 2026-12-16 |
| BP-UI-026 | 多层浮层 z-index 与 Esc/焦点各自为政：视觉顶层与键盘顶层相反、发送中 Esc 穿透、挂载顺序定优先级 | 3 | ui | 语义档位 dialog/confirm/critical 封顶 + 三端层带真源与 `<main isolate>` + Esc 归属仲裁与 Z5 门禁 | ✅ 单测锚点（`crossTreeConfirm` / `useEscClose` / `zIndex` / `layerContract`）+ `z-layer-guard` Z5 | 2026-12-22 |
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 12 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 有界条件轮询（禁固定 sleep、禁取末条事件）+ ≥60s 预算 | ✅ 单测锚点（`opencode.replay` 冻住 `Date.now()`） | 2026-12-07 |
| BP-BROWSER-011 | 在途安装/清理交错无代次校验：幽灵拦截器、复活已清策略、跨代误删 | 8 | browser | 在途表带代次且返回后复核 epoch/身份，清理等在途收口，回收按组身份 | ✅ 单测锚点 | 2026-12-16 |
| BP-ENG-058 | 活跃 ACP 回合内子代理完成通知只靠回合末补结，长回合卡死在途态与后台徽标 | 1 | engine | 独立只读 peek 游标随既有 tailer 轮询消费完成通知；限真实 prompt 回合且 expectContinuation=false，回合末幂等去重 | ✅ 单测锚点（`antigravityTranscriptWatch.test.ts` / `AntigravityAdapter.continuation.test.ts`） | 2026-12-26 |
| BP-PROC-021 | 构建/部署脚本校验完即放行：末尾 exit(0) 覆盖失败码、产物新鲜度只看 mtime | 2 | process | 校验失败写 process.exitCode 且收尾保留；新鲜度加 version/channel 指纹对账，禁只比 mtime | ⚠️ 部分锚点（`test/mobileGuard.test.ts` 指纹单测；退出码靠 deploy 实跑） | 2026-12-26 |
| BP-PROC-022 | 测试框架自身把单次 run 递增快照算多次 flaky、ACK 后新日志判失败、回放缺 ID 卡在途或生孤儿卡 | 2 | process | flaky 按 runId 取终态去重；flush 快照 lastFlush 只查本次 token；回放按工具名复用未终结 ID 且空补丁沿用 lastToolCallId | ✅ 契约 912 + 单测锚点（`analyze.mjs --selftest` / `recorder.test.ts` / `scriptedAdapter.test.ts`） | 2026-12-27 |
| BP-SESSION-003 | fork 子会话把继承历史与父会话误判为本会话并跳过 session link 派单 | 1 | session | 文本种子/每回合现算事实/重播收缩统一声明 current_session_id 与 forked_from_session_id；session_list/outline/read 返回 hostSessionId 与 relationToHost | ✅ 契约 901 + 单测锚点（`sessionLinkRpc.test.ts` / `historySeed.test.ts` / `workspaceFacts.test.ts`） | 2026-12-28 |
| BP-WORKTREE-012 | rebase 完成后残留 REBASE_HEAD 被当进行中，永久误报并阻断提交 | 1 | worktree | 进行中判定只认 Git 自身状态目录 rebase-merge/rebase-apply，禁认完成后残留的伪引用 REBASE_HEAD | ✅ 单测锚点（`gitShip.test.ts` 残留 REBASE_HEAD 真 Git 用例） | 2026-12-29 |

| BP-ENG-061 | 解包 JS shim 用 Electron 内置 Node 跑，随附原生模块 ABI 不符即崩 | 1 | engine | 运行时按显式配置→shim/安装目录随附 Node→PATH node→Electron 兜底解析，禁一律走 ELECTRON_RUN_AS_NODE | ✅ 单测锚点（`customAcpRuntime.test.ts` / `cliExecutable.test.ts`） | 2026-12-29 |
| BP-ENG-062 | stdout EOF 早于 stderr 排空即收尾探针，退出码与错误详情丢失 | 1 | engine | 退出结算等 close/退出排水且带超时与持管兜底，stderr/退出码脱敏落盘，非 JSON stdout 禁落正文 | ✅ 单测锚点（`acpProcess.test.ts` / `customAcpProfileStore.test.ts`） | 2026-12-29 |
| BP-ENG-063 | 取消与看门狗共用宽限定时器互相抢占，强杀不可达或慢取消误杀 | 1 | engine | 普通取消与看门狗各自独立定时器（3s < 4s 宿主窗），看门狗超时走幂等 retireRuntime 而非只 finishTurn | ✅ 单测锚点（`acpCustomReview.test.ts` / `turnRetry.engineCodes.test.ts`） | 2026-12-29 |
| BP-ENG-064 | 在途异步收尾按陈旧对象引用清态，跨代误删运行中 Attempt 致切号静默退出 | 1 | engine | 换代新建 Attempt 并在在途态记录 resumedAttempt；收尾只清确属自身代次的 Attempt，取消/迟到帧凭身份复核 | ✅ 单测锚点（`antigravityRecovery.test.ts` / `xagentAntigravityFailover.test.ts`） | 2026-12-29 |
| BP-BROWSER-022 | 审批脱敏/结果净化用错目标上下文，敏感页信息经审批卡与 LLM 泄漏 | 1 | browser | 上下文解析单一真源：显式目标优先活动页，isolatedContext 仅 new_page，多弹窗优先 taint 页；await 后复核，歧义 fail-closed | ✅ 契约 913 + 单测锚点（`browserSecretTaintGuard.test.ts` / `actionPreview.test.ts` / `webSecretTaintGuard.test.ts`）+ E2E `C15g` | 2026-12-30 |
| BP-SESSION-005 | 在途异步结果只凭取消标志写回，旧响应覆写同 id 新修订或回灌已失效缓存 | 3 | session | 写回前同步维护 latest 引用（身份 + 引用 + 修订 + 重试计数）四重比对；缓存命中与回写一律复核 clearGen/dropGen/驻留态与删除代次 | ✅ 单测锚点（`RaceLane.test.tsx` / `TaskCard.deferredTranscript.test.tsx` / `messageStore.test.ts`） | 2026-12-30 |
| BP-ENG-065 | 额度刷新与空串路径比较共触全局作废，温备池代际被推进致 agy ACP 启动中止 | 1 | engine | 失效分两级：只读刷新仅清存在性缓存，全局作废带 reason 并留痕；可选路径比较前先归一化 | ✅ 单测锚点（`resolveAntigravity.test.ts` / `antigravityAcpStandbyPool.test.ts` / `accountPool.test.ts`） | 2026-12-30 |
| BP-BROWSER-021 | 探测失败/不可读被当作安全：敏感聚焦漏审批闸，密码与凭据输入绕过审批 | 2 | browser | 探测改三态（sensitive/not-sensitive/unknown），不可读、异常与跨域 opaque origin 一律 unknown → 强制审批；补可编辑态校验抑制 aria-label 假阳性；瞬态失败不写判定缓存 | ✅ 契约 879 + 单测锚点（`snapshotJournal.test.ts` / `probePage.test.ts` / `keyAlias.test.ts`） | 2026-12-30 |
| BP-UI-037 | Tailwind v3 透明度档位表外（如 ring-accent/12）与未注册 token（bg-bg-surface、shadow-xs）静默不生成，focus 环回落默认蓝色或样式裸奔 | 1 | ui | 修饰符透明度只用 v3 默认档位表（/5、/10、/20、/25、/30、/40、/50、/60、/70、/80、/90、/95、/100，自定义颜色另查生成产物），颜色/阴影 token 必须在 tailwind.config 注册；改视觉后 grep 编译产物确认真实生成 | ⚠️ 单测锚点（`RaceLane.test.tsx` 断言类名禁含 focus-within:ring-2 / ring-accent/12 / shadow-xs） | 2026-12-31 |
## 历史归档入口

> 已归档模式（共 153 条）独立存放于 [archive.md](archive.md)，默认不加载；按需 grep 检索。
