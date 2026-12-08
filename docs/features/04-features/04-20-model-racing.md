# 4.20 大模型赛马（竞争式规划工作流，DAG 编排）
- **换人接力、运行中改角色代次接管与全引擎三通道介入（2026-11-26，功能设计遗漏补齐/收口，契约 94/350/422/662 修订，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：
  - **判据：五处功能设计遗漏（非纯代码 bug）** —— ⓐ 审计修复回环只按「沿用同一个执行者会话」规划：换执行者后新会话手里没有【最终方案】，只收到一串审计条目（用户原话「执行者没有方案是不是不知道要做什么」）；ⓑ 审计问题提取把「已通过项 / 非阻塞建议」当成待修条目，且前 20 条截断可能把文末真问题截掉；ⓒ 复审的【改动摘要】只查当前这一个 builder 会话，换人后前任改动整体消失；ⓓ 「调整角色」的防重入互斥与「运行中换引擎」没分家 —— 前一次 `resume()` 拉起的阶段链把 `resuming` 锁到整条链收尾，此后保存改引擎**只落配置不重跑**（界面已显示新引擎、实际旧会话继续跑）；ⓔ 人工介入只规划了「引擎原生 steer」一条通道：不支持 steer 的引擎（agy）永远进不去，支持 steer 的也可能要等回合收尾，而用户的两种意图（「干完再补」/「跑偏立刻改道」）无处表达。
  - **① 交接包（`src/shared/race.ts` / `raceReducer.ts` / `src/main/race/raceRoleSupport.ts` / `racePrompts.ts`）** —— 新增 `RaceRoleHandoffNote`（`reason: mid-turn | failed | stopped` / `fromSessionId` / `errorSummary` ≤500 字 / `lastProgress` ≤1500 字尾窗 / `stage` / `repairRound`）与 `RaceStageNote`（本阶段用户已投递的补充约束，有界），持久字段 `RaceGroup.builderHandoff` / `stageNotes`（reducer 迁移 `role.recordHandoff` / `role.consumeHandoff` / `stageNotes.append`）。`builderPrompt(finalPlan, handoff?)` 与 `repairPrompt(issues, { finalPlan, auditBody, changesDigest, handoff })` 只在**新会话首次上场**时附【接手背景与纪律】+【前任退出/报错摘要】+【前任最近进展自述（仅供参考，以工作区代码为准）】+【用户中途补充指令】+【工作区已有改动摘要】+【完整审计报告】+【最终方案】；沿用原会话仍只发精简清单 / 「从中断点继续」（契约 94 口径不变）。审计员换人保持独立重审（不传前任半截结论），只继承 `stageNotes.auditor` 的用户关注点。交接事实随阶段切换、`repair.openRound`、`role.consumeHandoff` 与回炉重赛作废。
  - **② 审计问题提取（`racePrompts.ts`）** —— `auditPrompt` 要求 FAIL 时固定小节标题「### 必须修复的问题」，已通过项 / 非阻塞建议单独分节；`extractAuditIssues` 兼容 ATX 标题 / 独立加粗行 / 列表加粗小节头 / 序号前缀 / 括号计数后缀五类形态，保留节内子标题、跳过代码围栏与表格行，**兜底模式显式跳过「已通过项 / 非阻塞建议 / 总结」小节**，不再把已通过项当待修问题。
  - **③ 历任执行者改动摘要（`SessionPort.changesDigestMany?` / `sessionLifecycleOpsCoordinator.changesDigestMany` / `RaceManager.changesDigestMany`，`RaceGroup.builderSessions` 记本场历任 builder 会话 id）** —— 复审、换人交接与宿主变更挂接（`linkBuilderToHost` / `backfillBuilderLinks`）统一覆盖 `builderSessions` 全部会话；合并按上场先后去重同路径条目、存疑（`widened`）标记按合并结果收敛，摘要末尾仍按真实条数标注存疑。
  - **④ 代次接管（`raceReducer.ts` / `RaceOrchestrator.ts` / `raceRoleSupport.ts`）** —— `RaceRuntimeState` 新增 `resumingGeneration`，`resume(raceId, { forceTakeover })` 升代并清 `preparingRoles`；`resume.end` 只认同代（旧链落 `stale_generation`），`GENERATION_GUARDED_TYPES`（阶段 / 产物 / 回合写入）挡旧代回调。`applyRaceUpdateBuilder` / `applyRaceUpdateAuditor` 的「别的角色在飞」守卫收窄为**同闭环配对角色**（builder ↔ auditor），保存即 `resume({ forceTakeover: true })` 立即以新代次重跑当前环节；执行/修复中换执行者会先 `captureBuilderHandoff`（记 `mid-turn` / `failed` / `stopped` + 文本尾窗）再 `retire-session` 退役旧会话。
  - **⑤ 三通道介入（`@shared/race` 的 `RaceInterventionMode` / `RaceSteeringDelivery` / `RaceSendSteeringOptions`，`raceRoleSupport.applyRaceSendSteering`，`RaceOrchestrator.runSteerableTurn`，IPC `raceSendSteering` 第 5 参 + RPC `race.steer` 的 `mode` / `promoteSteerId`）** ——
    - `steer`（缺省，契约 422 语义不变）：原生回合内实时注入，以适配器受理为唯一成功判据，回执 `steered`；
    - `after_turn`（全 8 引擎，含 agy）：登记 `pendingSteers.status = queued_after_turn` + `mode`，回执 `queued_after_turn`；当前回合收笔后 `runSteerableTurn` **先不推进阶段**，把队列合并成 `followUpTurnPrompt` 在同会话补跑一轮（修复轮仍要求 `REPAIR_DECISION`、审计仍要求 `VERDICT`），队列清空才进审计 —— 显式声明并真实执行的排队，不是假送达；
    - `interrupt`（全 8 引擎）：登记后 `requestInterruptTakeover` + `abortRoleTurn('user-stop')`，旧回合的 `user-abort` 被接管标记消费（**不落 `interrupted`、不进停摆态**），随后同会话带着新指令原地续跑；对已排队的 `queued_after_turn` 可用 `promoteSteerId` 一键提速为打断执行；
    - 投递被自动化安全门 / 未送达拦下时，出队项翻回 `returned('halted')` 并保留附件；撤回只对 `queued_after_turn` 与引擎真返回 `cancelled` 生效。
  - **⑥ 双端底部一体式介入坞（新建桌面 `src/renderer/src/components/race/RaceInterventionDock.tsx` 与手机 `mobile/src/components/RaceInterventionDock.tsx`，重写双端 `RaceSteerRail.tsx`，接线 `RaceLane.tsx` / `RaceLaneSheet.tsx`）** —— 输入区从泳道顶部搬到**消息流正底部**：收起态是贴底极简引导条（带当前默认模式微标），点击原地展开为单层圆角焦点容器（无嵌套边框、1–4 行自适应 `textarea`、纯图标附件钮 + 图片托盘）；模式胶囊按引擎能力分流 —— `steerNative` 为 `[立即插话 | 本轮后追加]`，不支持原生 steer 为 `[本轮后追加 | 打断并发送]`（暖色警示 + placeholder 明说会中止当前步），滑块由实测 DOM 几何驱动（`docs/agents/ui.md` 滑动胶囊规范），`steerNative` 由 `@shared/race.raceRoleSupportsNativeSteer(engine, runtimeCap)` 单点判定并经 `RaceViewModel` / `RemoteRaceRoleView.steerNative` 双端同源投影。队列条同步瘦身：1 条直接显示胶囊、≥2 条才出折叠头；`queued_after_turn` 给「立即打断执行」+ 撤回，`accepted` 只给脉冲点 + 走针（引擎不支持撤回时不留灰按钮），`returned` 琥珀底 + 退回原因 + 重发 / 编辑 / 移除。
  - **⑦ 验证** —— `npm run typecheck` 四段（含 `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `contract-verify` 等全链静态门禁）exit 0；定向 **16 文件 / 272 例全绿**（`racePrompts`、`RaceOrchestrator.{resumePrompt,roleTune,steer,repairLedger,auditStall,outcome}`、`raceReducer.property`、`rpcHandler.raceSteer`、`SessionManager.changesDigest`、`RaceLane`、`RaceView.auditCard`、`RaceLaneSheet`、`race`、`raceViewModel`、`p4.virtualEngineExtensibility`）；改动文件 `oxlint` 0 新增告警。按契约 417 **未跑全量**。
  - **⑧ 待用户实测** —— ① 执行/修复中换执行者引擎：应立刻停旧会话，新执行者首条消息带【最终方案】+ 接手简报 + 前任改动摘要；② 用 agy（不支持 steer）发指令：默认「本轮后追加」，本轮收笔后自动补跑一轮再进审计；点「立即打断执行」当前步立刻中止并原地续跑，整场不标错、不留错误横幅；③ 支持原生 steer 的引擎（claude / codex / kimi）默认「立即插话」、可切「本轮后追加」，队列只有 1 条时无多余折叠头；双端底部坞展开 / 收起、发图发文件与滑动胶囊均正常。
  - **⑨ 独立只读审核（Antigravity · Gemini 4 Hydrogen · xhigh）** —— 结论「建议修复 P1 后合入」，无新增 P0；指出 6 项 P1（移动端 `race.cancelSteer` 未解包 `{ result }`、`promoteSteerId` 未把 `mode` 落回 reducer、追跑投递被拦时 `stageNotes` 未回滚、换人后 `fromSteerId` 附件被 `sessionId` 校验挡住、`settling` / `retryWait` 窗口接管竞态、`changesDigestMany` 对 `ChangeTracker` 增量口径假设偏差）与 5 项 P2（`line-clamp` 漏 `leading-normal`、移动端 `isComposing` 未拦、Tailwind v3 无效类与 `ResizeObserver` 观察面、换会话草稿 / `blob:` 生命周期、`preJudge` 未走代次接管等），**本回合未修，待后续跟进修**。
  - **行为口诀**：**「换人不是换个大脑继续猜 —— 方案、审计原文、盘上改动、用户约束必须一起交接；介入三档说清代价，绝不把『排到下一轮』伪装成『已送达』」**。
- **宿主赛马聚合唯一真源与相位语义（2026-11-25，功能设计遗漏收口，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目 · 契约 684）**：
  - **判据**：宿主赛马聚合此前有三套副本 —— 桌面 `sidebarModel.hostRaceState`、手机 `RaceStatusPill.mobileRaceHintForSession` / `raceHostSignals`、主进程萌宠完全不读赛马；三者对 `interrupted` / `judging` 初审 / 多场并存的相位判定各不相同。属「赛马只规划了单场展示，未规划宿主级正交事实与跨端聚合真源」的功能设计遗漏。
  - **① 三端一套聚合（`src/shared/sessionActivity.ts`）** —— `summarizeHostRaces(list)` 输出正交位 `hasRace` / `hasAwaiting` / `hasRunning` / `hasInterrupted` / `active` + 展示相位 `phase` + `latestId` / `latestActive`；`indexRacesByHost`（保留调用点完整模型类型）、`collectHostRaceActiveAt`（仅顶层排序用）、`encode/parseHostRaceStatusSignature`（低频签名）同批落地。桌面 `hostRaceState`、手机 `mobileRaceHintForSession` / `raceHostSignals` 均降为薄委托或一行 re-export，公开符号零破坏；主进程萌宠、远程归档闸口与双端自动任务 / 侧栏 / 首页共享同一份。
  - **② 相位口径** —— AI 初审执行中的 `judging` 没有 awaiting 位 → 落进 `hasRunning`（星轨常亮）；只有 `awaitingDecision` / `awaitingFinalize` 进 `hasAwaiting`；`phase` 优先级 `awaiting > running > interrupted > null`；`active = hasRunning || hasAwaiting`（被打断不算 active，宿主仍可归档）。
  - **③ 多场同宿主解耦** —— 待决策场与执行中场并存时 `hasRunning` 仍为真 → 星轨不熄；`hasInterrupted` 只作独立提示位，绝不覆盖同宿主新开跑的场次。
  - **④ 高频字段隔离** —— `activity` / `elapsedMs` / `updatedAt` / `activeAt` / `seq` 一律不进状态签名（行级卡片、折叠组头、自动任务列表不因流式帧重渲染），`activeAt` 只交给顶层排序器做家族时间冒泡。
  - **验证** —— `src/shared/sessionActivity.test.ts`（真值表含 `judging` 初审 / 待决策 / 定稿 / 被打断 / 混合相位 / 签名幂等）与双端 Hook 用例共 **3 文件 38 例全绿**（收尾复核）。
- **★ 单选手补跑失败隔离 · 剔除清账 · 初审失败态 · 泳道陈旧缓存（2026-10-05，功能设计遗漏收口，契约 339）**：用户附手机端三张实拍截图报障一组同场（三选手赛马 `84a3295b`）症状：①「选手 C 一开始失败我剔除后，还提示赛马失败有个报错」；②「选手 B 已冲线，但子代理还在执行」；③「初审已冲线，但实际失败」。逐条落主进程日志与落盘消息对账后确认为四处功能设计遗漏（非纯代码 bug），同批收口：
  - **① 补跑链失败误判整场（`RaceOrchestrator.safe(…, lane)`）** —— 现场日志：C 引擎持续 `Internal error` → 用户点 C 泳道重试 → 补跑链再失败 → `safe()` 通用分支**摘掉 `chainActive` 并落 `interrupted/error`**，而此刻 A/B 回合仍在跑、主阶段链活着。后果连锁：错误横幅「赛马失败」不消；因 `chainActive` 被误摘，点「继续」时 `resume` 的「链活着只消横幅」守卫失效 → 重跑 `runPlanning` 对在跑的 A/B 双发 prompt → 撞自动发送门再报一次错（现场日志两条 `AUTOMATED_PROMPT_BLOCKED`）。修法：`safe()` 增第三参 `lane`（`retryRacer` / `retryRacerIfMissing` 传入被补跑选手），**主链活着时补跑失败只 `log.warn` 不上浮** —— 该选手泳道自身已呈停止态，整场并未失败；主链收尾时若其仍缺产物会按原口径抛错，被剔除则照常推进。
  - **② 剔除不清旧账（`eliminateRacer`）** —— 链活着时剔除只 `return`，此前挂着的错误/打断横幅（必然是被剔者或其泳道重试留下的旧账）继续显示，表现为「剔除后仍提示赛马失败」。修法：链活着时 `clearInterrupted(g)` 清掉旧账；**剩余选手若真有失败，链收尾会重新抛出并落新横幅**，不丢失真实错误。链已死且剩余产物齐的代为推进分支不变。
  - **③ `resume` 只清打断不清错误（`resume`）** —— 选手阶段链活着时 `resume` 原只清 `interrupted`，残留 `error` 会诱导用户再点一次。修法：`hadBanner = !!g.interrupted || !!g.error`，两者一并清。
  - **④ 初审降级失败被当冲线（`preJudgeFailed` 单一真源）** —— 现场：初审（codex）回合 30 分钟无响应被看门狗中断 → `fallBackFromPreJudge` 降级纯人工，但**收场标记 `preJudgeSettled` 成功与降级共用**，双端冲线判据只认它 ⇒ 泳道挂「已冲线 🏁」而实际无推荐。修法：`@shared/race` 新增 `preJudgeFailed(g)`（已收场且无推荐），桌面 `RacePitWall.raceRoleFinished` 与芯片状态、远程投影 `raceProjection.roleView.failed` 共用它（投影新增 `RemoteRaceRoleView.failed`，手机端 `mobileMemberStatus` 见到即回 `stopped` 而非 `finished`）；`roleFinished` 的 done 分支同步排除失败的 preJudge。
  - **⑤ 泳道陈旧缓存与头部自相矛盾（`RaceLaneSheet`）** —— 现场截图：抽屉头「已冲线 🏁」，内容却仍是上次打开时的旧快照（两张子代理卡挂着进度行）。落盘消息对账证明服务端早已收笔（子代理 `completed`、回合 `turn_end` 齐备）——纯客户端缓存问题：抽屉先渲染缓存再等 2s 轮询覆盖。修法：**非运行态**角色（已冲线/已停止/等待）在本次打开首次拉取成功前不渲染旧缓存（走既有 `loading` / 失败重试态），**运行态**泳道保留旧缓存即刻上屏（直播不闪空）。
  - **⑥ 验证** —— 新增 `RaceOrchestrator.laneRetry.test.ts`（补跑失败不落整场错误 / 剔除后 resume 不对在跑选手双发 / 主链收尾照常推进 / 主链已死时补跑失败照旧落错 / 剔除清掉残留 `error`+`interrupted` 且主链照常推进）；**契约 203 可失败性自检**：临时把 `lane && this.chainActive.has(raceId)` 守卫置 `false` → 主用例如期转红（`expected 'Internal error' to be undefined`），还原复绿。`npx vitest run src/main/race src/shared/race.test.ts src/renderer/src/components/race src/main/remote` **75 文件 / 521 例通过**。**待用户实测**：三选手赛马剔除失败选手后不应再挂「赛马失败」；已冲线选手的抽屉先显示加载再显示收笔后的折叠回合；初审失败时双端显示停止态而非冲线。
- **角色会话被删除时的编排器级联与存活校验（2026-10-02，功能设计遗漏收口）**：
  - **诉求与判据**：用户追问「归档后删除对话时……有残留吗？」—— 审计发现宿主对话被删后，赛马角色会话会变成 `parentId` 指向已删会话的孤儿，且编排器侧无任何运行期收敛，属「删除级联只规划了 cron 与后台挂起标记、漏了赛马编排器的在途等待与角色登记」的功能设计遗漏；
  - **① 在途等待永久悬挂（`RaceOrchestrator.dropSession` + `RaceManager.onSessionDeleted`）** —— `runTurn` 的 `await` 只认 `turn.ended`，而会话销毁路径**刻意不 emit 终态**（`close` 注释写明）且 `delete` 会摘掉 `localListeners` → 该回调永不到来、Promise 永久悬挂（`settleRacers` 的 `Promise.allSettled` 永不合拢）。`onSessionDeleted` 原只 `unmarkBgDrain`，现扩展为调用新增的 `dropSession(sessionId)`：唤醒挂在该会话上的 `pendingTurns` 句柄（superseded 语义，与「剔除选手」同一路径）+ 从**全部角色槽位**摘除该 id；
  - **② 复用死 id 造成永久报错循环（`ensureRole` / `ensurePreJudgeSession` 存活校验）** —— 阶段间删除空闲角色会话后，`g.sessions[role]` 仍缓存已删 id，原实现 `if (existing) return existing` 不校验存活 → prompt 抛 `unknown session` → 重试耗尽 → `race.error` → 「重试当前阶段」永远打同一个死 id。收口：经 `RaceSessionHost.isSessionAlive`（`RaceManager` 实现为 `sessions.hasSession()`，O(1) 且含归档会话）判活，死 id 丢弃并重 spawn；
  - **③ 槽位覆盖完整性（易漏点）** —— `RaceRole` 共 **7** 个成员，而 `RACE_ROLES` 常量**只含 6 个**（`preJudge` 不在册，见 `@shared/race` 注释），故 `dropSession` 的全槽位遍历必须显式写 `[...RACE_ROLES, 'preJudge']`，漏写则初审链在 preJudge 会话被删后复用死 id；
  - **收尾 UX 如实说明**：唤醒只在 `runTurn` 一层静默（`runRacerTurn` 吞 superseded），阶段层拿不到产出仍会按「缺少产出」抛出并 emit `race.error`（横幅），等用户点「重试当前阶段」—— 那时 `ensureRole` 已因摘除而重 spawn 新会话，可正常续跑；即**可恢复但会留一条错误横幅**，不是完全静默；
  - **验证**：`src/main/race/RaceOrchestrator.dropSession.test.ts` 11 例全绿（含走真 `runTurn` 的集成用例锁住「**reject 而非 resolve**」语义、`preJudge` 槽位摘除），含契约 203 可失败性反向自检（把 wake 改为 `resolve('')` / 去掉 `preJudge` / 去掉存活校验，各自精确转红）。
- **定位与铁律**：重要任务的多模型竞争式规划（烧 token 换方案质量）；每个角色 = 真实独立引擎会话（RaceGroup 编排层，非特殊会话）；**只有执行者写盘**（codex/opencode/omp 只读角色走 plan 沙箱；kimi 无只读模式 → 强制 auto 自动批准（防泳道无审批区的死锁）+ READONLY_GUARD 提示词护栏兑底）；收敛后角色会话“毕业”为普通会话可继续使用
- **角色档位两轴表达（2026-08-12 两轴正交收口）**：`resolveRoleMode(role, cfg)` 返回 `{permissionMode, planMode}` 两轴——只读角色（racerA/B/preJudge/judge）用 `{permissionMode:'default', planMode:true}` 表达只读意图（codex/opencode/omp/claude）；kimi 无真 plan、维持 `{permissionMode:'auto', planMode:false}`（泛化审批兜底）+ 提示词护栏；builder 覆盖为 `{permissionMode:'auto', planMode:false}`；旧配置 `permissionMode:'plan'` 字符串兼容翻译为 `default + planMode:true`；显式覆盖时两轴各自生效
- **完整流程**：双/三选手盲跑并行规划（互不可见）→ 交叉反驳（单轮对称，方案冻结不改稿）→ 裁判（两道人工关口）→ 执行者实施 → 独立审计 → 修复回环（≤maxRepairRounds=5，2026-11-24 起缺省；执行者每轮先 `REPAIR_DECISION` 表态，全部拒绝即停等人工；超限终止未交付）
- **★ 审计摘要宽召回与「未交卷」闸（2026-09-26，功能设计遗漏收口）**：一场真实赛马跑完全程却以「未交付」终止（`repairRound:3/maxRepairRounds:3`），审计连续 4 轮 FAIL 耗尽修复配额，两处设计遗漏叠加：
  - **① 审计摘要宽召回（`ChangeTracker.auditList`）** —— 根因：审计输入的【改动摘要】四轮**逐字节相同**、恒为 2 个文件，而 Builder 实际写了 +791 行。机制：`scanTurnEnd` 的兜底归因链里 `ledgeredByOther`（查 touched/accepted/turns 三账、**不问时间窗**）让共享 cwd 下的后来者恒被否决 → `mine=[]` → 连回合记录都不落 → `changesDigest`（只取 Builder 自己台账）永远残缺 → 审计对缺失主体的证据判 FAIL。修法：**归因分双轨** —— 回退轨口径一字不动（宁缺毋滥，错挂会让 revert 误伤别会话文件），新增独立 `SessionState.auditTurns`（**不进 `turns` 索引、不参与 MAX_TURNS 淘汰、不参与 undo/revert**）记录「本回合工具窗口内确有变更、但归属被别会话台账否决」的文件；`auditList()` = `list()` 原样打底 + 仅对未覆盖的 audit-only 文件补条目（保证与保守口径零分歧：accepted 冻结统计与 ✓ 渲染、isForeign 过滤时机、顺序全部保真）。`changesDigest` 改走 `auditList`，宽召回时在摘要末尾追加**归属存疑注记（带补入条数）**交审计员对照方案核实，不让摘要冒充铁证。
  - **② 「未交卷」审计不烧修复配额（`parseAuditVerdict.hasVerdict` + `runAuditing` 可执行性闸）** —— 根因：auditor 第 3 回合查到一半就 `end_turn`，最后一段正文只剩 74 字符且**无 `VERDICT:` 行** → `parseAuditVerdict` 返回 `passed=false, issues=[]`（均为解析缺省值而非审计结论）→ 旧实现直接落盘并 `runRepair([])`，`repairPrompt([])` 生成零条目修复指令，**烧掉最后一个修复配额**（审计已发现的真问题再无轮次可修）。修法：`parseAuditVerdict` 增 `hasVerdict`（有裁决行或关键词 PASS 命中）；`runAuditing` 加可执行性闸 `actionable = passed || issues.length > 0`，不可执行 → **不落 `g.audit`、不发 `race.audit`、不推进阶段、不消耗 `repairRound`**，整体重审（上限 `MAX_AUDIT_ATTEMPTS=2`，复用同一审计会话保留部分核查上下文）；连续不可执行 → 抛 `AUDIT_STALL_FLAG` 走 `safe()` 的「待人工介入」分支（**必须落 `g.error`** 而非只发瞬态事件 —— 手机端错误横幅与「调整选手/重试当前阶段」按钮全部由投影字段 `g.error` 驱动，只发事件会让移动端停在永远转圈的「审计中」且无入口）。`auditPrompt` 补合同告知：无法完成核查也必须输出裁决行，无裁决行视为未交卷整体重审。**配额语义随之明确**：`repairRound += 1` 位置不变，但闸口保证 `runRepair` 只在 `issues.length > 0` 时可达 —— 实际含义变为「只对携带真实编号条目的修复指令计数」。
  - **③ 验证** —— `changeTracker.test.ts` 新增 T1–T5（T1 别会话持有文件进审计口径但不进保守口径且 revert 不动它 / T2 回合进行中已被认领的两轨都不认 / T3 跨实例持久化恢复 / T4 归属被全盘否决的回合仍落审计记录 / T5 打底行格式与 list 逐项一致含 accepted）、新增 `SessionManager.changesDigest.test.ts` 4 例、`racePrompts.test.ts` 增 `hasVerdict` 与全角冒号 2 例、新增 `RaceOrchestrator.auditStall.test.ts` 4 例（T8 连续未交卷重审后停等人工且 builder 收不到修复指令 / T9 正常回环不受误伤 / T10 空条目轮不计数 / T11 停等后可恢复）；**契约 203 可失败性自检**逐项（`auditOnly` 置空 → T1/T3/T4 红；`actionable` 置 true → T8/T10 红；`hasVerdict` 置 true → racePrompts 新例红）后还原复绿。
- **★ 赛马终局性质与硬终态（2026-09-26，功能设计遗漏收口）**：用户报「手机端提示『需要处理』但点进去没有任何按钮，桌面端好像已经不显示赛马有问题了」。两条根因：
  - **① 终局性质无字段（`RaceOutcome` + `raceOutcome()` 单一真源）** —— 根因：`finish(g, delivered)` 把四类结局（审计交付 / 人工放行 / 修复预算耗尽 / 用户中止）压进一个布尔，**中止与预算耗尽的产物逐字段相同**（`delivered:false` + 最近一次 FAIL 的 `audit` + `repairRound === max`；`cancel()` 无门卫，可在最后一轮修复/审计进行中被调用，该窗口是分钟级的真实窗口），事后无法区分。于是双端各自手写谓词：桌面 `activeComposerRace` 写 `stage !== 'done'` → 终态一律消失；手机 `HomePage` 写 `delivered === false` → 提示「需要处理」；同一事实两端结论相反。修法：`RaceGroup.outcome?: 'delivered' | 'overridden' | 'undelivered' | 'aborted'` 由 `finish()` 的调用方明确盖章（四调用点 1:1 映射），`@shared/race` 新增 **`raceOutcome()`（持久化值优先 + 旧数据按 `delivered`/`audit`/`repairRound` 永久回落派生，兼容跨版本中继）** 与 `raceTerminalNeedsAttention()`（只认「预算耗尽未交付」）；**双端所有消费方一律改调共享派生函数**，禁止再手写 stage 谓词。`loadPersisted` 的「宿主已删 → 收敛为 done」成为第五个终局写入点（补盖 `aborted`）。
  - **② `done` 不是不变量（僵尸复活洞）** —— 根因：`runAuditing`/`runRepair` 入口没有 done/gen 守卫（`gen` 只护着 planning/rebuttal），`cancel()` 又只盖章不唤醒在途回合 → 用户在修复回合中点「停止」后，在途回合正常收尾时链会继续推进，把已 done 的赛马 `setStage` 回工作阶段，极端路径下被审计通过分支自行为 `finish(delivered)`，把「用户主动中止」翻案成「已交付」。修法：`cancel()` 唤醒在途回合（`pendingTurns` 以 superseded 静默退场，与剔除选手同语义）+ bump `gen`；`setStage` 加 **done → 工作阶段的硬拒绝封口令**（把「入口约定」升级为「不变量」）。将来若要支持「未交付后重开」走显式 `reopen()`，不放开这道闸。
  - **③ 终态动作可达（人工放行门卫按终局性质判）** —— `overrideAudit` 与 `rpcHandler` 的镜像门卫从 `stage !== 'done'` 改为「`outcome === undefined`（进行中的回环窗口）或 `outcome === 'undelivered'`」；**两处必须同批同口径**，否则会出现「桌面能放行、手机报 `race_invalid_state`」。放行后 `finish(g, 'overridden')`。
  - **④ 界面层（决策：未交付在对话页浮现 · 结果卡合并 · 未交付进赛马栏不进待办 · 用户中止静默）** —— 桌面 `activeComposerRace` 未完成优先、无未完成时回落 `raceTerminalNeedsAttention`；桌面 pill 三链（tone/title/action）加 `raceStatusUndelivered`/`raceStatusActionRelease`/`raceStatusGoRelease`；`MissionControl.liveRaces` 收终态未交付（带「未交付」标记）而 `decisionRaces` **不动**（不进待办泳道）；`RaceView` 终态页文案由 `raceDoneEnded` 一句吞掉拆为 `raceDoneUndelivered` 专属；完成通知由 `raceAnnounceDoneEnded`（自己就混说「中止或修复轮次耗尽」）拆为 `raceAnnounceDoneUndelivered` / `raceAnnounceDoneAborted` 两条；`chatStore.sendRaceResult` 按 `raceId` 就地改写已有结果卡（一场赛马先发「未交付」、事后人工放行再发一次时不再并列两张同 raceId 的卡）——**注：该「就地改写」的落点已于 2026-09-30 从渲染层视图迁到主进程权威库，见下条**；手机端 `HomePage` 判据/标签/红点、`RaceStatusPill`（顺带消掉 `mobileRaceTitleKey` 死代码 —— 组件内原有一份手写内联链）、`RaceAuditCard` 放行门卫同步。
  - **⑤ 验证** —— `src/shared/race.test.ts` 新增 `raceOutcome` 6 例、新增 `RaceOrchestrator.outcome.test.ts` 6 例（T1 预算耗尽 → undelivered / T2 审计通过 / T3 中止 → aborted 且不误判「需要处理」/ T4 硬终态封口令 / T5 预算耗尽可事后放行 / T6 中止拒绝放行）、桌面 `RaceStatusPill.test.ts` 3 例、手机 `RaceStatusPill.test.ts` 3 例；`raceNoticeSignature` 未交付位改用 `raceOutcome`（`aborted` 与 `undelivered` 分位，向后兼容旧数据）；**契约 203 可失败性自检**（移除 `setStage` 封口令 → T3/T4 转红）后还原复绿；`npm run typecheck`（node+web+mobile）零错误。
  - **未做（记录在案）**：`race.dismiss` 跨设备「不再提醒」（用户裁决不做）、终态 `reopen()` 重开（配额耗尽的语义是「同配置再跑大概率再败」，该走独立特性）。
- **★ 赛马结果卡交付态翻案归主进程权威（2026-09-30，功能设计遗漏收口，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：用户报「人工放行后顶部赛马卡还显示『未交付』呢」（附截图：宿主对话里卡片标题行仍为「审计未通过 · 未交付 · 修复 3 轮」，紧跟着一条「赛马成果已人工放行交付」公告 —— 同屏自相矛盾）。根因是**上一条 ④ 的「就地替换」把翻案写在了渲染层视图上**：`chatStore.sendRaceResult` 的合并分支只 `mutateUi` 后 early return（刻意不发引擎 prompt），**从不改主进程消息库**；视图当场是对的，落库那张卡仍是 `delivered:false`，渲染层一重启就从磁盘水合回旧态（本机实证：赛马 `83151d31-…` 已 `outcome:"overridden"`，宿主会话的卡仍 `delivered:false`，旁边躺着放行公告）。同缺陷第二形态：视图冷（未水合/刚重启）时找不到同 raceId 的卡 ⇒ 走 append ⇒ **同 raceId 并列两张卡**，且会把整份方案重新注入宿主引擎（本机实证：宿主 `1dc760a8-…` 同一 raceId 两张卡，第二张 `turnId=5`）。判据放错层的标志 = **同一用户动作，落库结果取决于渲染层是否水合**。
  - **① 汇报文本下沉共享唯一真源（新建 `src/shared/raceResultReport.ts`）** —— 该段汇报文本此前只存在于渲染层内联拼接，于是同一份事实有两个载体（卡片的结构化 `raceResult` 与正文里的「【执行结果】…」一行）；只改结构化字段会让正文那行留在「未交付」，导出 / 全局搜索 / 换引擎历史种子（`historySeed` 序列化 `m.text`）全部读到自相矛盾的内容。现 `buildRaceResultReport`（构造）与 `rewriteRaceResultReportDelivery`（**只重写尾部交付段**，其余逐字节保留）为双端与主进程共用实现；`【执行结果】` 标签在中英双语下都是中文硬编码，是语言稳定的可定位边界（定位取 `lastIndexOf` —— 最终方案正文里完全可能自带同名字样，取最后一个才是真的那段），语言按正文首行固定语**自识别**（避免用「当前设置语言」重写历史正文造出中英混排卡），定位不到即原样返回（宁可不动不猜着改）。
  - **② 主进程权威改写（`SessionManager.patchRaceResultCard`）** —— 按 `raceId` 在权威库里找卡，同 raceId 多张时一并去重（保留与权威终局态一致的那张、删其余 **user 卡**，绝不碰 `turn_end`/助手正文），就地改写 `raceResult` 全字段 + 正文尾行，`flush` + `snapshot({awaitFresh:true})`（保持「await 返回 ⇒ .json 快照已含该变更」的既有可观测契约，同 `markPlanImplemented`），并推新回声 `IPC.sessionRaceResultPatched`（载荷含改写后的整条消息与被删 id）。新增 IPC 通道 + preload + `Window` 类型；返回值 `true` = 主进程确有卡、`false` = 无卡（首次交付）。
  - **③ 渲染层改调主进程 + 守卫搬家（`chatStore.sendRaceResult`）** —— 删掉基于「视图里找同 raceId」的判据，改先 `await` 主进程 patch：返回 `true` 即发公告后返回（**顺序红线：patch 必须先于公告完成** —— 手机端三段式 refetch 由该公告的 `noteAppended` 驱动，反序会 refetch 到旧值且不再自动重取）；返回 `false` 才走 append + `sessionPrompt`。**宿主忙碌守卫（`AUTOMATED_PROMPT_BLOCKED`）从函数最上方移到 patch 返回 `false` 之后**：patch 是元数据直写、不需要会话空闲，守卫留在最前会让「宿主正忙时放行」变成卡永远陈旧（宿主常驻不淘汰 ⇒ 加载期收敛也够不着 ⇒ 只能重启）。新增回声 handler（未水合视图 no-op，交后续水合）。
  - **④ 加载期收敛修历史坏数据（`healRaceResultCards` 挂 `reconcileLoadedMessages`）** —— 同 raceId 去重 + 交付字段与正文尾行对齐；权威态一律经 `raceOutcome()` 派生（**禁止直读 `delivered`/`outcome`** —— 旧盘数据无 `outcome`，直读会走错回落分支）；`lookup` 缺失或 race 不在 `races.json` 时视为 unknown：**不改、不标脏**（不缓存 negative，下次加载仍可补）。赛马权威态经 `RaceManager` 构造函数注入 `setRaceLookup`（照 `linkRaceRoleFamilies` 的样，闭包只捕获 `this`、无循环依赖、惰性求值不引入启动期读盘），收敛函数以**第三参数**传入（模块级函数，**不做模块级可变单例** —— 测试里同时存在多个 SessionManager 实例，单例会跨实例串味）。
  - **⑤ 手机端零改动** —— `toRemoteMessages` 已原样带出 `raceResult`，`announceSystem → noteAppended → session.invalidate` 已驱动三段式 refetch（读的是已 patch 的内存权威库），仅补回归锚点。
  - **⑥ 验证** —— 新增 `raceResultReport.test.ts` 13 例、`SessionManager.raceResultPatch.test.ts` 7 例、`SessionManager.raceResultHeal.test.ts` 9 例（**走真实加载链路**：写快照 → 新实例 → `getMessages` 触发 load → 收敛，而非直调内部函数）、`chatStore.raceResultPatch.test.ts` 11 例、`remoteService.raceResultInvalidate.test.ts` 1 例，`settingsProjection.test.ts` 与 `RaceResultCard.test.tsx` 各补 1 例；**契约 203 可失败性自检四组**（摘掉收敛格 → 6 红 / 守卫搬回顶部 → 1 红 / 判据改回视图 → 3 红 / 回声忽略 `removedIds` → 1 红）全部还原复绿；并用**本机真实坏数据**跑真实加载路径回放，两个宿主会话的卡均被修好。
  - **行为变更（记录在案）**：翻案路径刻意不发引擎 prompt（避免重复注入整份方案）。改造后行为收敛为「确定不发」—— 旧实现在视图冷时**会**重发一次（上例 `1dc760a8` 的 `turnId=5` 即那次）。存量会话的引擎上下文里可能有这段汇报，新会话不会有。
  - **已知残留（另行择时）**：`raceStore.applyRaceEvent` 在 `!s.races[raceId]` 时丢弃事件，该窗口到达的 `race.done` 会「无卡」而非「陈旧卡」，本次收敛只改卡不造卡，不覆盖。
- **★ 审计-修复仲裁与人工放行（2026-08-12，防无限拉扯设计遗漏收口）**：审计未通过后，执行者必须逐条表态并在回复最后一行输出机器可解析裁决 —— `REPAIR_DECISION: ACCEPT_ALL`（同意全部并已修复）/ `ACCEPT_PARTIAL`（至少同意一条并修复，其余说明理由）/ `REJECT_ALL`（不同意全部，**禁止改动文件**，只输出拒绝理由）。`ACCEPT_ALL`/`ACCEPT_PARTIAL` 照常进入下一轮审计；`REJECT_ALL` 由编排器停止回合并以「执行者拒绝全部审计意见，请人工介入」提示，不再自动审计-修复空转。旧执行者未输出裁决行时按「接受并继续修复」兼容，不破坏既有流程。审计卡在未通过时显示**审计正文 markdown + 问题清单**（正文 `race.audit.body`，问题条目最多 20 条），审计卡最大高度 60vh 便于查看完整审计过程；审计未通过且用户认为当前实现可接受时，审计卡提供 **「✓ 接受当前实现并交付」**（`race:override-audit`）：叫停当前执行者/审计回合，`race.done` 以 `delivered=true + overridden=true` 收尾，完成横幅/结果卡片明确显示「人工放行，审计未通过」而非普通「审计通过交付」。repairing 阶段重启/续跑时也先续/重跑当前修复回合（不跳过执行者直接重审），并在执行者再次拒绝全部意见时停等人工。
- **反驳三段式**（对象归属切割防写串）：⚔ 反驳（只谈对手方案缺陷，按选手分节）/ 🤝 吸纳（承认对手更优的点 + 若按己方实施如何吸纳；只列真正重要防过度设计，没有写“无”不硬凑 —— 声明而非改稿，冻结不破）/ 🛡 辩护（预判质疑的预防性澄清，只谈己方设计点）；互相吸纳的共识点 = 裁判高置信输入
- **裁判两道人工关口**：④a 采纳决策前置 —— 用户先选策略（采纳X / 以X为准结合其余；策略集按在场选手动态生成 4/6 项）+ 可选评语（**designate 模式赛前预置策略自动填，跳过此关口**）；④b 裁判严格按决策三段式出方案：一、最终方案（正文干净无溯源标注）/ 二、**设计溯源表**（主要设计点粒度，来源限定 选手X／共识／裁判补充；身份约束「你不是又一位选手」，裁判私货强制自曝供审计）/ 三、取舍说明；④c 批注 → 修订 v+1 循环（溯源表同步维护，批注改动标「用户批注」来源）→ 定稿交执行；出方案前可 **↩ 重新选择策略**（叫停裁判回合回选策略关口，出方案后改意见走批注道），选策略前可 **↩ 重跑规划**（清产物回炉）
- **★ AI 初审多态模式（2026-08-05，`RacePreJudgeMode`；2026-08-12 加第 4 态 designate）**：发令面板分段控件（off / suggest / designate / auto，从左到右按**裁判阶段人工介入程度递减**：关闭→仅建议→指定选手→全自动），主从关系由分段自然表达——只有开了 AI 初审才有全自动。指定选手模式是「赛前锁定信任选手 + 采纳策略」的预决策形态（见下）。preJudge 是编排器内部临时角色（`RaceRole` 加 `'preJudge'` 但不计入 `RACE_ROLES` 配置遍历），复用 judge 的引擎/模型配置但 spawn **独立会话**避免上下文污染（`ensurePreJudgeSession` 独立于 `ensureRole`，类型收窄 `Exclude<RaceRole,'preJudge'>`）。
  - **off（默认）**：纯人工 4 选 1，现状不变。
  - **suggest（半自动）**：④a 选策略前由 AI 评审各方方案，产出推荐策略 + 理由（markdown 结构化：推荐策略 / 一句话结论 / 推荐理由 / 各选手点评）；JudgePanel AdoptStep 显示紧凑 **banner**（结论一行 + 展开/采纳/忽略），展开复用 `ArtifactZoom` 弹窗查看完整详情；推荐到达时策略网格自动高亮推荐项，用户可一键采纳或自己改。
  - **designate（指定选手，2026-08-12，第 4 态）**：赛前在发令面板锁定信任的采纳策略（`RaceAdoptStrategy` 网格，C 选手未启用时隐藏 C 策略）+ 可选评语；选手完赛后进入裁判环节**零延迟自动采纳**——`runJudging` 检测 `preJudgeMode==='designate' && designateStrategy && !adopt` 即跳过 AI 初审与人工 4 选 1，直接调 `adoptStrategy` 走裁判 fuse 出方案（`resume` 重启恢复同理自动重新采纳）；定稿路径与 auto 相同（跳过批注直进执行）。UI：RaceSetup 发令面板 designate 选项卡含策略网格 + 评语输入框，**未选策略时发令按钮不亮**（预决策必填）；SettingsView 设置页 4 选项卡 + 默认策略网格（`defaultDesignateStrategy`）；JudgePanel Working 显示「AI 已自动采纳」文案、禁用撤回。
  - **auto（全自动）**：AI 推荐 → 自动采纳 → 裁判 fuse 出方案后**跳过批注定稿直接进 builder**（审计兜底，端到端无人值守）；AdoptStep 显示只读过场 banner，Working 显示「AI 已自动采纳」文案。
  - **降级**：preJudge 失败/超时/解析失败 → emit `race.preJudgeUnavailable` 降级为纯人工（不弹错误横幅不阻塞）；重启恢复含 preJudge 链路（未产出推荐重跑、auto 模式已有推荐自动采纳）。
  - **自动采纳的 UI 同步事件（2026-08-12，bug 收口）**：`adoptStrategy` 本身只落盘不发事件，auto 模式在调前额外 emit `race.preJudgeAutoAdopted` 让渲染层乐观切出 4 选 1 界面；designate 分支初版漏了这步 emit，导致主进程已自动采纳、方案已产出，但 **UI 一直停在「选择以谁为准」假死**（`raceStore` 收不到 `race.preJudgeAutoAdopted` 就切不出 Working 态）。修法 = `runJudging`(`RaceOrchestrator.ts:858`) 与 `resume`(`:601`) 两处 designate 自动采纳点各补一行 `race.preJudgeAutoAdopted` emit，与 auto 模式路径一致。属「自动采纳需回灌 UI」设计遗漏收口，非纯代码事故。
- **评审过程实时预览（2026-08-12，设计遗漏补齐；移动端见 §4.146）**：「AI 初审评审中…」等待态增加 **3 行最大行高的滚动预览区**，实时播放 preJudge 会话的最新 streaming 输出——preJudge 会话的 `text.delta` 事件本就经标准 `engine:event` 管道流入 `chatStore.ui[preJudgeSessionId].messages`，但原 UI 只渲染静态 BrandHero + 文案、完全没读取该数据（设计遗漏）；现 AdoptStep 订阅 `race.sessions.preJudge` 的 chatStore messages，`useMemo` 倒序取最新一条 `kind=text|thinking` 文本，渲染为 `max-height:48px`（3×16px 行高）+ `overflow-y:auto` 的等宽小字滚动区（`font-mono text-[11px] text-ink-faint`，低调不抢注意力），`useEffect` 监听内容变化自动贴底滚动；preJudge 会话异步创建空窗期（`race.sessions.preJudge` 尚为 undefined）优雅降级为无预览区的纯等待态（BrandHero + 文案，无闪烁）。（注：移动端于 2026-09-11 补齐远程 RPC 白名单放行、preJudge 实时视图投影、2s 轮询与滚动预览、断连状态保留与完赛冲线，详见 [04-146-mobile-race-prejudge-stream-preview-and-recovery.md](04-146-mobile-race-prejudge-stream-preview-and-recovery.md)）。
- **第三选手 C（可选）**：A/B 必选、C 发起面板行内开关；三泳道并排、三方互驳（每人收到全部对手方案按选手分节反驳）、产物预览三栏、策略集扩为 6 选 1
- **✂ 剔除选手**（仅三人以上在场且裁判选策略前；剩余 ≥2 铁规）：泳道头/产物预览栏 ✂ 二段确认（变红再点，3s 自动复位）；**标记式不删数据**（eliminated 数组，会话/产物保留可查，产物不进裁判输入，裁判 prompt 注明忽略其余选手对被剔者的反驳）；被剔运行中回合就地叫停 + 僵死等待主动唤醒；剔除后剩余产物齐自动推进下一阶段；被剔泳道不占位（不展示残留卡）；不可逆
- **容错与重试体系**：瞬时错误自动重试一次（1.5s，用户主动中止/剔除/额度耗尽不重试）；**逐选手产物落盘**（冲线即冻结，重试只补跑缺失方不重烧已完成侧）；泳道头三态 = 进行中[■中止] / 已冲线🏴 / 已停止[↻重试]（真实会话状态 + 产物落盘事实驱动，单选手重试不等其它选手）；错误横幅三出口 = ↩重选策略（judging）/ ⚙调整选手 / ↻重试当前阶段（**当前错误横幅仅赛马视图内可见；宿主对话/总控台泳道/侧栏宿主行的错误回灌为已知设计缺口，见 §八 backlog**）；**⚙ 调参即自动重跑**（保存后若阶段停摆自动重跑该选手，换引擎/模型重建会话，调了谁谁的当前阶段产物作废）；裁判/执行者等待面板均有 ■ 中止；同回合重试回显只发一行重试标记不重复贴指令原文；**★ 手动重试白纸重做（2026-08-12，行为变更）**：泳道 ↻ `retryRacer` **弃用旧会话**（只断引用不删数据，侧栏可回看），`ensureRole` 重建全新会话白纸重跑——阶段提示词自包含任务+对手产物，不依赖旧对话记忆，避免旧失败尝试锚定新回合；重试时自动清除赛马错误横幅（`raceStore.retryRacer` 乐观清 `errors[raceId]`）；**★ 额度耗尽编排器不盲重试（2026-08-12，设计遗漏收口）**：`turn.ended` 的 `quotaExhausted` 标记经 `QUOTA_FLAG` 哨兵 encode 进 reject Error message → `runTurnWithRetry` catch 分支识别并**跳过"1.5s 后重发"的盲目重试**（重试必撞同一没额度账号），抛给上层等切号后的 `retryRacerIfMissing` 补跑；**★ 额度耗尽切号后断点续接（2026-08-12，`retryRacerIfMissing`）**：只补跑缺产物的那名选手，**保留会话 + conversation_id**，发 `continuePrompt()`（「刚才中断了，请从中断点继续并交卷」）让 agy 从断点接续；续接失败兜底弃旧会话白纸重跑；续接提示词 `racePrompts.continuePrompt` 不提额度耗尽，模型只知道接着干并交卷；**★ 额续接覆盖整条编排链**：选手、Builder、Auditor 在所有可能因额度中断的 agy 会话路径上均注入 `continuePrompt()`（`retryRacerIfMissing` + `runRacerTurn` 每条选手路径 + `ensureRole` 的 Builder/Auditor spawn 路径）；防止"只有选手复活了，执行/审计卡在半路"的链式中断；**用户手动中止与引擎错误的区分（2026-08-12，原设计遗漏收口）**：`runTurnWithRetry` 靠 reject 消息含 `cancelled`/`interrupted`/`superseded` 判定不重试——但 opencode 适配器 abort 后 SSE 流事件顺序为 `error → session.idle`，`finishTurn` 仅看 `turnHadError` 一律报 `stopReason='error'`，编排器误判为瞬时错误触发自动重试（用户点停止反而自动重来，连点三次后 Thinking 残留）；现 OpencodeAdapter 新增 `cancelRequested` 标记（`cancel()` 置 true、每轮 `runTurn` 重置 false），`session.idle` / `onExit` / `reportTurnChannelFailure` 三个 `finishTurn` 调用点据此优先报 `'cancelled'`；看门狗超时（`onTurnWatchdogFire`）是引擎异常非用户操作，走独立 `sendAbort()` 不设标记仍报 error 允许重试；普通会话同样受益（`chatStore` 的 `stopRequested` + `stopReason==='cancelled'` 判定排队消息不补发、泳道不进宽限期立即显示已停止）
- **★ 赛马角色排除非额度自动重试 + 并发停滞兜底（2026-08-12，防「已冲线 + 没自动切号」）**：agy 引擎中途 `error_message` 步不 emit `turn.ended`，旧 `chatStore` 的**非额度错误自动重试**分支（1.5s 后给会话发「继续」）没有赛马角色守卫，误判回合失败 → 给赛马角色发 rogue「继续」，编排器 `onTurnEnded` 误收该新回合的 `turn.ended` 把「继续」段当交卷产物落盘 → **假冲线**。修复：① **赛马角色守卫**——`chatStore` 非额度自动重试分支对赛马角色会话排除（`errMeta.raceId` 判否，与主动切号 1387 / 压缩 1688 守卫对齐），赛马回合重试本就由 `RaceOrchestrator.runTurnWithRetry` 在真正 `turn.ended` 失败时负责（含 1.5s 退避），渲染层不插手；② **适配器并发重入总闸（adapter 侧纵深最后防线）**——`AntigravityAdapter.prompt()` 在 `promptActive` 期间直接拒发新 prompt（`[superseded]` 语义，编排器/渲染层自动补发统一静默吞），任一上游路径漏判 rogue 回合也起不来，物理杜绝假冲线（详见 §4.25「并发重入总闸 + 纵深防御」）；③ **停滞兜底（`pendingRaceRescue`/`drainRaceRescue`，后续优化核对）**——双 agy 选手同账号同时撞额度时，抢不到 `agyAutoSwitchInflight` 互斥锁 / 撞熔断的一方不再静默丢死，`autoSwitchAgy` 早退时按 `raceId:role` 登一次性 `pendingRaceRescue`，后续**任一**切号成功（`drainRaceRescue()` 全量句）或**阶段推进**（`raceStore.subscribe` 检测 `g.stage` 变化）时精确补跑 `retryRacerIfMissing` 复活；role 反查不到（raceStore 未收录快照）降级 `raceResume` 兜底；一次性语义先摘标记再触发防重入
- **交卷判定 = 静默收敛**：回合正常/background 收束后等 2s 静默期，期间引擎续跑（codex 对大 prompt 拆多内部回合/自发回合）就继续等，真安静才交卷（此时 transcript = 最终产物）；异常收束立即上报；后台挂起回合走 §4.45 挂起门（不交卷/不结算/不推进阶段，等后台结果注入后由无挂起回合收尾按真正收尾结算）；产物文本 = 会话「最后一段连续正文」（工具活动重置 + 懒重置：新回合真产出内容才清上回合正文，探索独白与空转自发回合都不污染产物）；空产出报错阻断不带病推进。**★ 计划文档优先（2026-09-26 追加，产物通道补齐）**：计划模式下方案不经正文流（`plan.document` 是唯一通道，见下条），故 `transcript()` 见本回合 `turnPlanDoc` 即**整体采用**、不与正文流拼接；无计划文档时仍走原有的正文/暂存回落链。**★ 工具型角色产物回落（2026-08-12，产物交接边界设计补齐）**：产物「最后一段连续正文」规则对**工具型角色（裁判调 `xd://propose` 提交方案等）**不成立——完整方案在工具调用前输出（被 tool.upsert 清入工具前暂存段 `turnFallback`），工具后只剩一句收尾总结（“已完成。”），若严格取 last-contiguous-text 会拿到这句短总结、最终方案只剩一句话（用户反馈「最终方案怎么这么短」）。现 `SessionManager.transcript()` 双源对比：当**暂存段（工具前正文）比收尾段长 3 倍以上**时判定收尾段仅是一句工具后总结、真正产物在工具前，返回暂存段；两条都空才真空回合。纯文本角色（选手/审计员不调工具、无暂存段）行为不变；builder 修复决策解析只看 REPAIR_DECISION 标记行、不依赖正文长短，不受影响。
- **★ 赛马产物交接补齐 `plan.document` 通道 · 计划模式下方案不再被误判「未产出内容」（2026-09-26 追加，功能设计遗漏收口，详见 [04-12-engine-layer.md](04-12-engine-layer.md)、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：
  - **背景与根因**：用户报「这个赛马里A选手已经出了方案了。为啥说报错了」—— A 泳道挂着 3895 字方案卡，错误横幅却写「选手 A 未产出内容（回合异常）」。落库核实：该回合 `turn_end=end_turn`、usage 正常、方案正文完整，但赛马交接取 `SessionManager.transcript()` 拿到**空串** → `runRacerTurn` 宽限复读两次仍空 → 抛「未产出内容」。属「产物交接只按 `text.delta` 一条通道规划、未按『计划模式下方案走 `plan.document`』规划」的功能设计遗漏：`transcript()` 只读 `turnText`/`turnFallback`（仅由 `text.delta` 喂养），而 `plan.document` 恰是 codex 原生 Plan item / claude `ExitPlanMode` / opencode `plan_exit` / kimi `plan_review` 在计划模式下方案的**唯一**通道（这些引擎的正文流提升早已被 `PLAN_STREAMS_AS_TEXT` 关闭，正文流只剩过程叙述）。触发前提是「codex 接入原生协作 Plan 模式（2026-09-15）之后的第一场 codex 选手赛马」—— 此前 codex 方案经正文流，故历史赛马不暴露。
  - **① 独立字段 + 整体替换（`SessionManager.ts`）** —— 新增 `turnPlanDoc` 缓冲与 `plan.document` 分支；计划全文**存独立字段、不并入 `turnText`、不与正文流拼接**（拼接会产出一份不存在的文档，实测：plan 之后一个「已完成。」的 `text.delta` 被追加进计划末尾）。`transcript()` 见它即整体采用（优先级高于 `turnText`/`turnFallback`，仍过既有的记账信封/裸围栏过滤与「暂存段长 3 倍」回落链）；同回合重出计划取最新全文。
  - **② 重置点收编与会话删除清理（`resetTurnText`）** —— 懒重置与工具重置收编为单一函数并纳入 `turnPlanDoc`（三处缓冲必须同口径，防半清状态让上回合产物伪装成本回合产出）；会话删除路径同清。
  - **③ 迟到 flush 不清已交卷的计划** —— 回合已收尾后迟到的 `text.delta`（慢热引擎收尾 flush 晚于交卷判定）一律保留 `turnPlanDoc`：保留至多让上回合方案多活一拍，清掉则会把刚交卷的方案变成空/残片；真·新回合仍全清。
  - **④ 两处无人值守缺口同步收口（`OpencodeAdapter` / `KimiKapAdapter`）** —— 赛马只读角色默认 `planMode:true`，故 opencode 选手与 kimi 选手同样受影响：前者 plan_exit 拦截原先只在交互路径（无人值守在更早分支就整体 reject 了提问），后者 `plan_review` 的计划全文只存在于那张被 auto-approve 撤掉的审批卡上；两者均改为在 reject/批准前先投 `plan.document`（**不带** `questionRequestId`，避免手机端合成永不可答的评审卡）。
  - **⑤ 跨引擎完整性核查** —— 七引擎逐一核过：codex / claude / opencode / kimi 四家经 `plan.document`（后两家的无人值守缺口本次补齐）；omp 经既存 `local://` 工件桥；antigravity / dsh 走正文流（`planMode:false` + `planStreamsAsText:true`）。
  - **⑥ 验证** —— `SessionManager.transcriptPlanDoc.test.ts` 新增 **9 例**、`OpencodeAdapter.test.ts` +**4 例**、`KimiKapAdapter.test.ts` +**4 例**；**防假绿实测三处**（opencode/kimi 判据改坏、kimi emit 改微任务延迟使顺序用例变红）均已还原；`src/main/engine/` + `src/main/race/` **105 文件 / 1704 例全绿**；`npm run typecheck` 三配置零错误；三轮独立审核（两轮 task 模型 + 一轮 opus）结论一致 correct，点名缺陷全部修复并反证。

- **★ 角色回合后台挂起绝对超时兜底与 AI 初审在飞重启恢复（2026-09-11 追加，死锁与挂起收口，详见 §4.147）**：
  - **15 分钟绝对超时兜底（`RaceManager.ts`）**：`awaitingBgDrain` 从简单 `Set` 升级为带定时器的 `Map<string, NodeJS.Timeout>`；当角色回合收到 `backgroundPending === true` 挂起等待 drain 时，启动一张 `BG_DRAIN_MAX_WAIT_MS = 15 * 60_000`（15 分钟）的绝对超时定时器；若引擎账本假阳性（如 Codex wait_agent 消费完子代理后无后续回合）或后台任务僵死导致 drain 信号永远不来，超时强制按当前已有 transcript 和累应用量结算交卷（`cb('end_turn', acc, undefined, settleCost())`），赛马永不挂死；正常 drain 信号到达或订阅注销时即刻清除定时器（`unmarkBgDrain`）；交卷时通过 `estimateTurnCostUsd`（`findPricing` + `estimateRowCostUsd`）同口径计算 `costUsd` 上报；
  - **AI 初审在飞重启恢复（`loadPersisted`）**：客户端进程重启时，处于 `stage === 'judging'` 且 AI 初审正在进行（`preJudgeInflight`：preJudgeMode 开启、无 adopt、无推荐结果且未结案）的赛马此前误判为纯等待用户（`waitingUser`），导致重启后初审进程早已死亡但赛马永远定格在「初审评审中」且无恢复入口；收口后明确标记为 `interrupted: true`，恢复进入赛马视图后 `resume` 编排管线重新触发 `runPreJudge`，自动自愈初审评审链。
- **★ 产物跨环节交接三层兜底（2026-08-12，防「交付进没人读得到的地方」事故链；2026-08-08 fork 赛马实测根因）**：事故 = omp 裁判把完整方案写进 `local://*-plan.md` 私有工件后正文只剩一句摘要、codex 执行者（另一个引擎进程）只能靠残篇实施，同时审计因改动摘要尚未归档被提前派出拿到「无文件改动」误判 FAIL → 卡死等人工。三层防线，任一层失效都能被下层自愈：
  - **① 文件系统解析兜底（`engineArtifacts.ts`，方案/改动摘要类跨环节产物）**：交接文本里出现 `local://<name>` 具体工件引用时，`RaceManager.transcript()` 按引擎会话 id（`sessions.engineRef`）定位 omp 工件目录（`~/.omp/agent/sessions/<工作区>/<时间戳>_<engineSessionId>/local/`），把工件**全文内联**回交接文本（单件上限 32k 字符，超长截断标注；只取 basename 防 `../` 逃逸；重复引用去重）——选手/裁判/初审所有推出读不到产物的 omp 角色统一受益。解析失败（非 omp / 目录布局变 / 文件不存在）原样返回，交 ② 门槛兜底。
  - **② 完整性机械门槛（`racePrompts.finalPlanProblems`，方案交付）**：最终方案正文引用 `local://`/`xd://` 等**具体工件指针**即判不可审计（`VIRTUAL_REF_RE` 只匹配 `local://xxx-plan.md`/`xd://propose` 这类具体指针，字符集收紧到 slug 防吞中文标点；裸 scheme 提及与 `<占位符>` 示例不匹配——本项目自身就有这些 scheme 的过滤代码），触发既有裁判自动重出（`judgePlanFixPrompt`，裁判上下文里有全文重贴一次）。与 ① 互不依赖，① 找不到工件时由它兜住。
  - **③ 提示词预防（`judgeFusePrompt` / `judgePlanFixPrompt` 输出纪律）**：明确告知裁判处于**只读规划模式**（写文件/edit 必被拒，别反复试）、**引擎私有工件（local:// 等虚拟路径）与审批单对下游执行者（另一个引擎进程）完全不可见、方案只能经本回复正文交付**——从源头减少这种交付方式。
  - **审计链时机兜底（方案归因/摘要侧）**：codex 内部回合间隔实测 3–4s，恰超 2s 静默窗 → 交卷静默期按引擎区分（`RaceManager.onTurnEnded`：codex 放宽 8s，其余维持 2s），不再在写文件途中误判交卷；shell 写文件无 fileChange 事件、靠回合末影子快照扫描（有耗时）→ `SessionManager` 把 `scanTurnEnd` 串行化进 `scanSettle` 链、`changesDigest` 先等归档落地再取（`engineRef` 访问口配套）；`RaceOrchestrator.runAuditing` 拿到空摘要时再宽限 5s 复查一次才取，而不是直接把「（无文件改动）」喂给审计员。
- **寄生于宿主对话**：`parentSessionId` 绑定发起会话；角色会话创建时通过 `parentSessionId` 挂接 `parentId` 纳入宿主家族树（2026-09-28 补齐，详见 §4.154 §8），使赛马进行的活跃时间戳能通过 `computeFamilyTimestamps` 向上冒泡带动宿主对话在「最近更新」列表中置顶前列；启动期 `linkRaceRoleFamilies` 幂等自愈补齐历史角色会话；⚔ 入口严格按当前会话过滤（本对话有未完成赛马 → 高亮（进行中 accent / 待继续警示色）+ 点击直入；只有已完成 → 下拉回看+发起；都没有 → 开发起面板；其它对话的赛马不可见）；发起可勾选**携带我历次的要求**（条目化摘录，见下方 ★ 条目；2026-09-20 前的旧口径为「用户/助手正文尾部 8K 字」，已废弃）；角色会话带 raceId 标记**侧栏隐藏**（只能从赛马视图/执行会话按钮进入）；发起/✂剔除/收尾（交付或未交付）均向宿主对话回流系统公告（永久留痕，可基于结果继续聊）；无宿主/宿主已删的赛马重启时收敛为已结束
- **★ 侧栏宿主行赛马状态提示（2026-08-12，功能设计遗漏收口）**：宿主会话自身空闲时，侧栏会话行**兜底显示名下赛马的状态**（此前无任何提示，§八 backlog 把「侧栏宿主行状态/错误回灌」列为待补项）：`SessionRow` 扫描名下赛马（`parentSessionId===meta.id`）——裁判待决策（`judging && !adopt`)／方案已出待批注/定稿（`judging && finalPlan`）／被打断待恢复（`interrupted && stage!=='done'`）→ 黄色脉冲问号「等你处理」，tooltip「赛马等你处理（待决策 / 定稿 / 恢复）」；其余活跃阶段 → BrandSpinner「赛马进行中」，tooltip「赛马进行中」；`config`/`done` 完成态不提示。优先级 = 会话自身状态 > 赛马等处理 > 赛马进行中 > 被打断 > 未读金点 > 相对时间。实现 = `Sidebar.tsx` `raceHint` 选择器 + `RowIndicator`（详见 §4.1）+ `i18n.ts`。属「宿主对话侧栏看不到名下赛马待办/进行」的功能设计遗漏收口；**错误/额度回灌于宿主行的提示仍待补（见 §八 backlog，本条目仅覆盖状态维度）**。
- **★ 归档宿主的赛马收纳口径（2026-08-12 设计核证成文）**：赛马寄生于宿主对话（`parentSessionId`），宿主对话归档即视为用户对整条任务线「收起」——该赛马**一并收纳**：不进总控台泳道/待办列、不计侧栏角标与窗口 badge，还原宿主后赛马自动回来，数据不删、进宿主对话仍可从 🏇 入口查看；无宿主的赛马（总控台直接发起）不受影响。实现 = `raceHostArchived` 共享谓词（src/shared/race.ts:118）供总控台（MissionControl.tsx）、侧栏角标（Sidebar.tsx）、任务栏 badge（App.tsx）全口径复用。归档拦截（`isRaceActive`，进行中赛马不可归档）保证能归档的宿主名下只剩终态赛马（done/config/interrupted），与「归档=收起」语义自洽：这些赛马本就不产生决策待办/引擎回合，收纳进归档一致；宿主被**删除**时赛马会被强制 done（RaceManager）。此口径此前散落在 §4.18 / §4.1，本轮在赛马模块成文。
- **⚠ 归档宿主可再发新赛马而全隐身（2026-08-12 设计缺口识别，未实现，见 §八 backlog）**：归档会话语义是「收起」，但「已归档」页『打开查看』**不强制还原**（ArchivedView，仍归档态只读阅读）+ ChatView/Composer/RaceSetup 对归档会话**无任何发令拦截**——于是 已归档会话 → 打开查看 → 点赛马发令 → 新赛马**立即开跑**（planning/running/judging），而宿主已归档被总控台泳道/待办/侧栏角标/窗口 badge 全口径排除（`raceHostArchived`）→ **一场活跃赛马在总控台完全隐身**，只有打开该归档会话才看得到，且正好绕过「进行中不可归档」的对称拦截（拦截只发生在归档时刻、不在发令时刻）。建议修法（更贴合语义）：发令入口拦截——归档宿主的会话禁发赛马（与「进行中不可归档」对称，归档=收起，收起状态不该起新任务），或发令前自动还原宿主；而非让总控台显示已归档赛马（那等于归档了还持续催人处理，破坏「归档=收起」设计）。
- **赛马视图按会话记忆（2026-08-12，设计遗漏收口）**：赛马页原由全局 `activeRaceId` 独占，`selectSession` 切会话时一律 `closeRace()`，导致「A 对话开着赛马页 → 切到 B → 再切回 A」只能回到对话流。现 raceStore 新增 `raceViews: Record<sessionId, raceId>`（纯内存，重启不保留）：从某会话打开赛马页（`openRace` / `startRace`）时记录到该会话；切走时保存、切回时自动恢复（仅当对应赛马快照仍存在）；赛马页「返回对话」显式传 `selectSession(pid, { restoreRace:false })` 清除记忆，不会下次又被拉回赛马页；新建对话 / 总控台 / Ctrl+N 等导航同样保留宿主赛马停留态；删除会话清理记录
- **宿主对话自动命名（2026-08-12，设计遗漏收口）**：新会话无提问直发赛马时，宿主对话标题不再停在「新会话」——复用首条消息命名规则（`chatStore.autoTitleIfDefault`，`raceStore.startRace` 创建成功后调用）：宿主标题仍为默认（「新会话」/「New chat」）时用**赛马任务 prompt** 命名——program 模式立即截取前 24 字落侧栏（不空窗）；AI 模式异步调主进程生成语义标题覆盖（未配置/失败静默保留截取式；期间用户手动改名则放弃覆盖）；宿主标题非默认（已命名/已聊过）不触发
- **★ 赛马结果回流宿主对话（2026-08-05）**：赛马完成（`race.done`）时把**最终方案 + 执行结果**发给宿主对话的引擎（`chatStore.sendRaceResult`），使 AI 上下文包含赛马产物——用户可直接在宿主对话就方案提问，AI 据赛马结果回答；UI 上渲染为**赛马结果卡片**（`MessageItem.RaceResultCard`，`UnifiedMessage` user 类型加 `raceResult?` 标记字段）：标题行（🏇 赛马完成 · 最终方案 vN + 审计通过/未通过 + 已交付/未交付 + 修复轮次徽章）→ 默认折叠、点击展开 finalPlan markdown → 底部「查看完整赛马」按钮（打开赛马视图回看全程）+ 提示行「可直接就方案提问」；无 finalPlan（中止/修复耗尽）或 sendRaceResult 失败时降级为纯文字系统公告；**手机端同构（2026-09-11，详见 §4.153）**：该标记字段经 `RemoteRaceResult` 精简投影随 `toRemoteMessages` 一并下发（严禁在投影层剥离），移动端 `MessageBubble.RaceResultCard` 与桌面同构渲染，无字段的历史消息按【最终方案 vN】特征回退解析成卡；**界面形态已演进**：可折叠大卡（含方案正文 / 人工放行告警条 / 「可直接就方案提问」提示行）自 2026-10-01（手机端）、2026-11-18（桌面端）收敛为不含方案正文的里程碑节点，2026-11-25 再加轻底衬成卡（见下条 ★ 与 §4.153 §2）
- **★ 双端赛马完成里程碑卡轻底衬收口（2026-11-25，设计规范遗漏收口，详见 §4.153 §2 与 [00-changelog.md](../00-changelog.md) 同日条目 · 契约 685）**：用户附手机端实拍截图提问「赛马卡完成后在对话流里能否加个类似提问的背景色，不然混在文字里不好辨认到，别太重，轻轻的克制的视觉效果」—— 该节点当时是「左右两条 1px `bg-line` 横线 + 中间一行小字」，长文流里横线与正文分隔线同形、节点不成块又无底色，视读上被读成普通文字；且内层 `shrink-0` + 两侧 `flex-1` 横线在窄屏折行时被压成 0 宽，退化为一行裸文字。**判据 = 设计规范遗漏**（只规划了「可折叠大卡」与「分割线」两种极端形态，漏了「轻量但成块」的中间档）。落地：`src/renderer/src/components/stream/leaves/RaceResultDivider.tsx` 与 `mobile/src/components/MessageBubble.tsx` 的 `RaceResultDivider` 同步改通栏轻卡片 —— `data-race-result-card` 锚点 + `w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-1 rounded-2xl border border-line/40`，底色取**用户提问气泡同一个 `--bg-hover` token 的 65% 混色**（`bg-bg-hover/65`，比气泡轻一档），整卡**不加 `shadow-*`**；删除左右横线与内层 `shrink-0` 容器，折行改由卡片内 `gap-y-1` 承担；「查看完整赛马」按钮 `rounded-md` + `hover/active:bg-bg-active/50` + `text-accent`。徽标组、版本 `vN` 与跳转（桌面 `openRace(raceId)` / 手机 `#race/<raceId>`）语义零改动。回归锚点：新增 `src/renderer/src/components/MessageItem.raceResult.test.tsx`（2 例）与 `mobile/src/components/RaceResultCard.test.tsx` 底衬断言，定向 4 文件 / 14 例全绿，`npm run typecheck` 四段 exit 0（按契约 417 未跑全量，真机观感待用户实测）
- **★ 发令面板支持附件（2026-08-12，功能设计补齐）**：赛马发令输入框（RaceSetup）获得与 Composer 同款的附件能力——三条添加链路（Ctrl+V 粘贴剪贴板图片写临时文件 / 拖放系统文件与右侧文件树节点 / 底部回形针按钮系统选文件）；图片显示缩略图（点击放大区域灯箱——非全屏 76vw×72vh 居中面板 + 滚轮光标锚点缩放 + 拖拽平移 + 双击/重置复位，2026-08-13 共享 `attachments.tsx` 组件升级、悬停 × 移除）、非图片文件显示可移除文件胶囊；发令后清空附件、重开面板清上一场草稿。传输链路全程绝对路径，`RaceCreateRequest` 与 `RaceGroup` 新增 `attachments?: string[]`（随 races.json 持久化，重试/重跑规划/重启续跑仍带得上原图）；编排器 `runRacerTurn`/`runTurn`/`runTurnWithRetry` 加附件参数，**只随双选手规划回合的首发指令携带**（续跑发「继续」不重复夹带、白纸重跑重新带上）；反驳/裁判/Builder 阶段经会话上下文与产物摘要自然继承不再重复发图；`RaceManager.prompt` 转发给 `sessions.prompt` 同时 `user.echo` 回显带附件，选手泳道历史气泡可见图片缩略图（复用 MessageItem 既有渲染）。顺带重构 `ImageThumb`/`Lightbox`/`IMAGE_RE` 抽成共享组件 `src/renderer/src/components/attachments.tsx`，Composer 改为引用删除本地重复实现。说明：发令按钮仍要求任务文字非空（附件是补充材料，与 Composer 允许纯图发送不同）；各引擎适配器按既有降级逻辑接收附件路径/内联图片（agy 走「附件路径」文本，属预期）。
- **设置 → 赛马**（⚔ 图标分类页）：默认启用第三选手开关 + **AI 初审模式默认值**（`defaultPreJudgeMode`，off/suggest/designate/auto，默认 off；designate 另带**默认指定策略** `defaultDesignateStrategy` 预填发令面板）+ 六角色（选手 A/B/C、裁判、执行者、审计）各一行默认引擎/模型/思考深度（**2026-11-30 起直接回显 `settings.engineDefaults` → 目录默认的有效值，不再有「跟随引擎默认 / 默认（最大档）」选项**，见 §4.364）；发起面板打开时按此预填，每场仍可临时调；持久化 settings.race（老配置自动迁移）
- **重启恢复**：未完成赛马保留原阶段 + interrupted 标记（judging 纯等待态原样恢复）；进赛马视图「▶ 继续赛马」手动重跑当前阶段（不自动防重启风暴；已落盘产物跳过不重烧）；泳道自行触发会话消息水合（已冲线角色恢复后历史完整可见）
- **竞态防护（编排器内建）**：阶段链存活标记（链活着时重试/剔除不代推进、resume 拒绝重入防双发 prompt）、代际计数（重跑规划后旧链尸变静默退出）、重试接管让位（链收尾时缺产物方正被重试 → 不抛旧错交棒推进）、定稿同步切阶段防双击 Builder 双发、superseded 中性打断语义（撤回/重跑/剔除的叫停不弹假错误横幅）
- **赛马视图 UI**：赛程电路 HUD（双规划→交叉反驳→裁判→执行→审计五节点）；泳道渲染**完全复用主区 MessageList**（thinking 动效/shell 动效/自动折叠同源同步），但隐藏主对话专属交互：token 统计行（竞速只看产出，消耗看用量页）、「回退到此处」（编排提问不可回退）、「按此计划实施」（实施走定稿→执行链路）；Plan 卡点击/⚢ 改**弹窗预览**（无右侧面板可用）；裁判阶段 = 冻结产物干净预览（每选手方案文档 md + 反驳/吸纳/辩护折叠，不展全过程原文噪音）；**选手徽章三档统一品牌金（2026-08-12 初步统一，2026-09-12 彻底收口）**——此前 A 用 `text-accent`、B 借用 `text-warn`（依赖历史假设 `--warn===--accent`），C 并入金色；在 2026-09-12 主题重整将 `--warn` 独立为警示琥珀后，B 徽章显出琥珀偏色；现彻底清理对 `warn` 的借用，`RaceLane.tsx` 与 `ArtifactsPreview.tsx` 的 B 徽章显式归并为 `text-accent` / `border-accent`，代码注释永久锁定防误改，A/B/C 三选手徽章真正统一品牌金，裁判/执行等非选手道保持 neutral 灰不变；**反驳展开与方案标题栏不重叠（2026-08-12，锁滞布局健壮性收口）**——fill 锁滞布局下反驳区原为固定 `max-h-[36vh]` 且默认 `min-height:auto` 不可压缩，展开后把上方方案区（`flex-1 min-h-0`）挤到近 0 高，「方案文档」标题栏溢出自身盒子被反驳区压住（截图可见重叠）；现反驳展开区改可压缩弹性区（`flex max-h-[36vh] min-h-9 flex-col`、内容 `min-h-0 flex-1 overflow-y-auto`），方案标题栏自然贴顶露出，反驳区内滚不越界
- **赛马角色满窗模型降切照常生效（2026-08-12，误伤收口）**：设置里配置的**满窗降切规则**（`contextFallbackRules`，如默认 k3 256k → k3）对赛马角色会话同样生效——占用达阈值（`autoCompactRatio`）时在回合边界/`usage.update` 热切到目标模型继续任务，不打断长回合（热切模型不产生任何正文文本、对角色 transcript 无污染）；**仅应用层自动压缩对赛马排除**（compact 回合的提示文本会混进角色 transcript、编排器拿它跨阶段交棒，交给引擎内部压缩兜底）。此前 `isRaceRole` 把降切与压缩一并关掉属**误伤**——热切降切对 transcript 无害、本不该被同一开关排除，现降切放行、压缩维持排除
- **赛后统计（📊 统计卡）**：赛马结束（done）后完成横幅下展示 —— 标题行总用时 + 总 token（↑上行/↓下行）+ **合计估算费用**，明细表逐环节（双规划/交叉反驳/裁判融合/执行/独立审计/修复回环）列出 用时、Σ token、↑上行、**其中缓存**、**实际上行（=↑上行−缓存）**、↓下行、**≈费用**（列顺序固定：Σ 在 ↑/↓ 之前，新列插在 ↑ 之后、↓ 之前；≈费用 居末）。数据源 = RaceGroup.stats 按阶段累计桶（durationMs/inputTokens/outputTokens/**cachedTokens**/**costUsd**，随 races.json 持久化 + race.stats 事件实时推）；**计时口径 = 该阶段内 AI 角色回合在飞区间的并集（2026-10-02 改，见下方 ★ 条目；旧口径为阶段墙钟累计、judging 含用户决策/批注等待，已作废）**——重试/回炉/audit↔repair 回环都累加、并发选手按并集不重复计，**等人工（选策略/批注/审核/处理故障态）期间无在飞回合即停表**；**token 口径** = 角色回合交卷时逐内部回合累计 usage 记入**起跑时所属阶段**（失败回合也记 —— token 真实烧掉了）；**kimi ACP 不参与 token 统计**（无真实 token 上报仅字符估算 approx，与用量页同口径，用时照常计入，卡底部常驻备注）；**kimi KAP 的真实 usage 照常计入（2026-08-12）**；历史已完赛无 stats 数据时统计卡自动隐藏；**★ 新列（2026-08-23，赛后统计只按基础 token + 阶段桶规划、未按『缓存命中子集与费用估算也是赛马阶段级别真实消耗』规划的功能设计补齐）**——① **缓存列**：累计 `usage.cachedInputTokens`（钳在 inputTokens 内，确保 `actuallyUp = input − cached ≥ 0`），缺省按 0 渲染（旧持久化数据缺该字段时优雅退化，不出 NaN）；② **实际上行列**：`inputTokens − cachedTokens`，明确告诉用户「真发给模型计费的 token 量」（缓存命中走折扣价不计费但仍占 inputTokens）；③ **≈费用列**：逐内部回合按 `findPricing(S…normalizeModelName(event.resolvedModel || sessionModelOf))` 查 `pricingTable()` → `estimateRowCostUsd(entry, ts, input, output, cached, cnyRate, contextUsed)` 累加，未匹配费率的回合不计（注释里点明）；错峰窗口按该回合收尾时刻判定、context 分档按 contextUsed 命中、`cnyRate` 取 settings（与用量页同口径）；④ **标题行追加 `· ≈费用 $x.xx`**（复用 `UsageQuota.fmtCost` USD 分支）；⑤ **i18n 新键** `raceStatsCached`（缓存/Cached）、`raceStatsActualUp`（实际上行/Actual up）、`raceStatsCost`（≈费用/≈ Cost）、`raceStatsNote` 补一句「费用为官方名义价折算 USD 的估算值，未匹配费率的模型不计」。
- 实现：`src/shared/race.ts`（域模型/策略/产物/事件/RaceStats 统计桶（`cachedTokens?` / `costUsd?` 两可选字段，旧数据优雅退化）/ **RacePreJudgeMode 枚举 / RacePreJudgeRecommendation / preJudge 角色 / RaceGroup·RaceCreateRequest 加 designateStrategy·designateComment**）+ `src/main/race/`（RaceOrchestrator 纯控制流状态机（依赖注入 RaceSessionHost，`onTurnEnded` seam 回调 4 参 `costUsd?`，**runPreJudge 子流程 / ensurePreJudgeSession / acceptPreJudge / dismissPreJudge / auto 模式自动定稿 / resume preJudge 恢复 / designate 自动采纳双点 emit `race.preJudgeAutoAdopted`（runJudging + resume）/ recordUsage 累计 cached+costUsd / bumpStats delta 加 cachedTokens/costUsd 字段**）/ RaceManager 组合根桥 SessionManager+IPC+races.json（**onTurnEnded 折叠器聚合 cachedInputTokens + contextUsed，私有 `estimateCostUsd(sessionId, usage, resolvedModel)` 按 turn_end 快照 resolvedModel 归一（含 claude 别名解析）后查费率算费用**）/ racePrompts 各阶段提示词 + **preJudgePrompt + parsePreJudgeRecommendation 纯函数**）+ `src/main/engine/SessionManager.ts`（**新增公开访问器 `sessionModelOf()` 给 RaceManager 估费用用；`normalizeModelName` 由 private 改 public static**）+ `src/renderer/src/store/raceStore.ts`（**preJudging 内存态 + 5 个 preJudge 事件处理 + acceptPreJudge/dismissPrejudge action + sendRaceResult 回流 / startRace 透传 designateStrategy·designateComment**）+ `components/r…

- **赛马中止按钮进行中态 + 统一出口（2026-08-12）**：选手泳道 ■ 中止 / 裁判台中止 / Builder 中止全部改走 `cancelSession`（统一在途标记、防重入、失败显性化「⚠ 中止失败」），点击后按钮切换品牌星芒 +「正在停止…」并禁用；赛马顶栏整场「中止」由 `raceStore.cancelling` 驱动同款进行中态（raceCancel IPC 在途，防连点）

- **★ 验收标准全链路联动（2026-08-23，契约缺口收口）**：`finalPlanProblems` 强制最终方案含「目标 + 分点步骤 + 验收标准」（<200 字或无结构关键词即判不可审计）但 **planPrompt 从未要求选手写验收标准**；同条流水线里 `judgeFusePrompt` 又规定「禁止引入任何选手方案与吸纳声明之外的新设计」——验收标准若不出现在选手方案，裁判只能二选一：自己编造（污染溯源表「裁判补充」）或违反输出纪律。且即便补上，验收链路也只在终产物文本里躺尸——执行者无自检、审计无锚定，PASS 仍只对「正确完整」负责。属「验收标准只按裁判产物要求规划、未按全链路（选手/执行者/审计）联动规划」的功能设计补齐。三处落地均在 `src/main/race/racePrompts.ts`，编排器零改动：
  - **① `planPrompt` 选手阶段前置** —— 要求行加「并给出可验证的验收标准」「改动范围列到模块/文件级即可」（与 `judgePlanFixPrompt`「标注涉及文件/模块」同口径收口粒度）；新增方案立场行「给出单一明确主张，不罗列互斥备选；任务模糊处按最合理假设作答并注明假设，不要反问等澄清」——单一主张保住反驳轮「辩护」节预设（互斥备选破坏可守立场）；假设出口保盲赛流水线不断流（用户评语通道负责下游校正）。
  - **② `builderPrompt` 执行者自检** ——「完成后对照方案中的验收标准逐项自检：未满足的继续修复；确无法自动验证的（如需人工确认），在汇报中说明」，让执行者成为验收链路首个消费方并对不可验证项给汇报出口。
   - **③ `auditPrompt` 审计员锚定（关键修）** —— 初版硬闸「未满足验收标准不能判 PASS」与执行者「不可验证项在汇报说明」+ 审计输入只有 `finalPlan + diffDigest`（`RaceOrchestrator.ts:997`）形成断链：审计员看不到「需人工确认」声明，对运行效果/UI 视觉等从 diff 摘要验证不了的项一律 FAIL → 修复轮烧光 → `finish(false)`。改为区分可/不可验证：「能从改动摘要验证的必须真正满足，未满足不得判 PASS；无法从摘要验证的（如运行效果、需人工确认项），依据实现方式与方案描述判断其合理性」——既保住锚定验收标准的初衷，又不逼审计员对看不见的东西下硬判决；不可验证项的合理性判定退路落给用户（人工放行 §4.20「审计-修复仲裁」覆盖同场景）。


- **★ 「等你决策」判定五处统一收口（2026-08-23，功能设计收口）**：用户反馈「左侧侧栏里这条赛马有 ? 图标、总控台说已完成评审等你采纳策略，但点进赛马，AI 初审还在执行中呢」——侧栏问号（`SessionRow` raceHint）、中控台「等你处理」待办卡（`RaceDecisionCard`）+ 赛马进行中泳道「等你决策」chip（`RaceStrip`）、系统角标（`useTaskbarBadge`）四处都裸判 `g.stage === 'judging' && !g.adopt`，但 AI 初审（`RaceOrchestrator.runPreJudge`）**在 judging 阶段内部异步跑**，编排器进裁判阶段立即 `setStage('judging')` 后才 `await runPreJudge`，初审评审中这段窗口被四处误报「等决策」，只有赛场内 `JudgePanel.AdoptStep` 正确显示「AI 初审评审中…」。属「赛马阶段判定只按字面 judging && !adopt 散写五处、未按『AI 初审是 judging 阶段内部子流程』规划」的功能设计收口，与上方「侧栏宿主行赛马状态提示」同源问题、五处此前未串到同一谓词。落地三处：**① 新增共享谓词 `raceAwaitingDecision(g)`**（`src/shared/race.ts`，`@shared/race`）—— `judging && !adopt && !(preJudgeMode 开启 && !preJudgeSettled && !preJudgeRecommendation)`，收口为单一判定源；**② `RaceGroup.preJudgeSettled` 持久化字段**（`runPreJudge` 开始复位、推荐产出 / 降级失败两路置位 + `touch()` 落盘）—— 初审评审中判定走持久快照而非渲染层内存态 `preJudging`，窗口重载/重启后依然正确；**③ 5 处消费点替换**：`App.tsx` 角标计数、`Sidebar.tsx` 未读角标 + 行内 raceHint 问号（保留「`judging && finalPlan`」等批注待办分支）、`MissionControl.tsx` 待办卡 + 泳道 chip。**验证** —— `npm run typecheck` web 配置通过；`src/shared/race.test.ts` 新增 4 例（评审中不催 / 推荐产出后催 / 降级后催 / off+已采纳+非 judging 边界），10/10 通过。
- **★ 赛马完成页锁滞布局 + 独立审计卡三态 + 泳道放大 + 回看阶段拆分（2026-08-23，功能设计收口）**：用户反馈「在赛马完成页里看执行会话的对话和审计全文，页面有滚动条，起点在中间位置，很怪」——完成页此前整页可滚、审计正文过长时**跨页滚动起点落在中部**、头部横幅/统计被顶出视野（顺带曝光 §4.17 omp 计划自批事故根因：omp 未声明 elicitation 能力时 `xd://propose` 自审自批、`current_mode_update default` 把 planMode 回声成 false）。落地均在 `src/renderer/src/components/race/RaceView.tsx`：
  - **① 完成页锁滞布局** —— done 页面**无页面级滚动条**：泳道与审计卡平分剩余高度（审计通过退化为单行、泳道独占全部剩余高度），横幅/底部统计贴底完整可见，「打开执行会话」链接保留。
  - **② 独立审计卡 `AuditCard` 三态 `layout`**（导出组件）—— `dock`（现场底部停靠卡，60vh 内滚）/ `done`（完成页：通过退化为单行、未通过弹性占满剩余高度卡内滚动）/ `full`（回看「独立审计」主区全高正文，Esc/×/遮罩关闭）；`AuditBody` 渲染完整 markdown 报告、正文缺省退化 issue 列表；头部放大按钮（Maximize2）复用 `ArtifactZoom` 看全文。
  - **③ 泳道放大 `LaneZoom`** —— 双泳道各挂 ⤢ 放大按钮 → `fixed z-50` `ArtifactZoom` 同款遮罩壳弹层，body 复用 `RaceLane` 实时流（fill）只读观看（中止/重试/剔除仍在原位泳道）。
  - **④ 审计进行中用时 `AuditElapsed`** —— 每秒跳动 mm:ss（超 1h 进位），数据源为**该阶段累积的 AI 运行时间**（`@shared/race.stageAccumulatedMs` + 在飞窗实时增量，与 rail/统计卡同口径；2026-10-02 计时口径改为「只算 AI 跑的时间」后，等人工/中断期间无在飞窗即停表但仍显示已累计值，见上方 ★ 条目）。
  - **⑤ 回看阶段拆分** —— `ReviewStageView` 从共用 BuilderSection 拆开：执行/修复阶段回看 → `BuilderSection hideAudit` 只看泳道；审计阶段回看 → 独立审计卡全高正文（此前共用导致回看执行/审计内容一致）。
  - **⑥ 编译断点修复（纯代码 bug）** —— 补回 `openBuilderSession`（刷新会话列表后打开执行会话）、done 分支不可能的 `stage === 'auditing'` 判断改为 `race.audit`。
  - **验证** —— `npm run typecheck` 双配置通过；`RaceView.auditCard.test.tsx` 新增六用例全过（done 通过单行 / done 未通过占位 + 放大 + Esc / done body 缺省退化 issues / dock 等待态 / full 回看态 / onClose 同 ArtifactZoom 遮罩透明空白关闭）。
- **★ 修复回环支线 + 逐轮台账 + 逐轮回看（2026-09-26，交互设计收口）**：用户反馈「修复回环属于哪个环节？点『执行者』和『审计』都不是，这个交互有问题」——修复回环此前**没有任何专属视觉承载**：`RACE_STAGE_ORDER` 里根本没有 `repairing`（它是审计失败后的回环分支），于是 UI 在四处各自「借位」表达且口径不一 —— 脉冲高亮落在**执行**节点（`activeIndex('repairing')=3`）、「⟲ 修复第 n 轮」红字挂在**审计**节点下方（看着像审计的子状态）、顶栏阶段标签写「修复回环」、统计卡单列一行。原型 `race-prototype.html` 本来画了一条虚线回环弧（`loop-path`，审计→执行），实现时只留了文字、弧线丢了，那行红字因此失去归属说明。更实的问题是**修复期间点「执行」节点**：`viewStage='building'` 被判为「回看」→ 主区换成只读（横幅说「仍在后台按实际进度继续」），但回看环判定是 `viewIdx !== active` 而 repairing 下两者相等 → 电路上零反馈；`BuilderSection` 回看时 `running=false` 又让 `RaceLane` 按 `!running` 兜底翻成**已冲线 🏁**，与横幅自相矛盾；且这个「回看」**永不自动退出**（自动归位只在 `viewStage === race.stage` 时触发，而 `'building'` 永不等于 `'repairing'`/`'done'`），赛马收官后仍卡在只读态看不到完成页。属「修复回环未按『审计⇄执行的有界往复』建模、逐轮明细只留最后一轮」的功能设计遗漏。落地：
  - **① 回环支线（`RaceCircuit.tsx`）** —— 六节点下方、执行与审计两节点中心之间画一条**虚线 U 形弧**（`calc` 定位 + `border-dashed`，不测量、不挂 ResizeObserver）。**几何口径**：桌面节点行不是六等分（前 5 个 `flex-1` + 末位 `flex-none w-16` = 64px），故单格宽 = `S = (100% − 64px) / 5`，而每格内的图标簇靠左 `w-16`（64px）、右侧余量留给横向连线 ⇒ **圆心 = `i × S + 32px`**；**几何定稿（2026-11-24，见文末「修复回环支线端点对齐图标中心」小节）**：弧左 = `calc((100% - 64px) * 0.6 + 31.5px)`、弧宽 = `calc((100% - 64px) * 0.2 + 1px)` —— `0.6 / 0.8 × S + 32px` 正是执行（i=3）与审计（i=4）的圆心，`31.5px` / `+1px` 是 1px 边框按 `borderWidth / 2` 内缩，使**描边中线**落在圆心；此前按「两节点正中间」估成 `0.7 × S` 会让两端整体右偏约半格。按 1/6 等分近似同样会整体右偏半格（实测 1024 宽窗口下偏 21px）；手机端 `RacePage` 用的是 `grid-cols-6` 真等分，那边才用 1/6（58.33% / 16.67%），**两端几何不同源**。轮次标注**从审计节点搬到弧线中央**（归属修正）；三态：无回环不渲染（与引入前逐像素一致）/ live 回环（err 色 + 呼吸动画）/ 已收场（muted 静态 + 结局后缀「· 后通过」/「· 未通过」）。**审计节点新增「回环态」**：repairing 期间它此前落在「未激活且未完成」的灰档，看着像没跑过，实际是跑过且判了 FAIL —— 改 err 边框 + 🛡（不打勾、不脉冲）。
  - **② 节点可点契约修正** —— 新增「**当前进行中的节点不可点回看**」（点了会立刻被判成回看，横幅说只读而内容是现场）；回看环只在真回看时画（此前 done 态点「统计」会出现有环无回看）。
  - **③ 逐轮台账（`RaceGroup.repairHistory: RaceRepairRound[]`）** —— 每轮落一条：`trigger`（打回它的那份 FAIL，n=1 即初次审计）/ `decision`（表态原档）/ `builderMessageId`（该轮修复在 builder 会话的消息锚点，回看切区间用）/ `outcome`（该轮修完后的重审结论）/ `startedAt`·`endedAt`。`parseRepairDecision` 返回值从 `{rejectedAll}` 扩为带 `decision` 原档（控制流仍只看 `rejectedAll`，但 UI 要如实区分「全同意」与「压根没表态」——后者显示成「已同意」会误导）；顺手把裁决行正则的冒号放宽为半角/全角（与 `VERDICT_LINE` 同口径，此前只认半角会把 `REPAIR_DECISION：ACCEPT_ALL` 误判成未表态）。新增 `race.repair` 事件（**整表替换**：逐字段增量会让渲染层重复实现一遍合并规则）；`RaceSessionHost.prompt` 增 `echoMessageId` 透传（回显气泡 id 预生成交给 host，锚点才能对上；重试分支不传 —— 同 id 二次到达会落成两条同 id 消息）。
  - **④ 逐轮回看（`RepairRoundView`）** —— 点弧线进只读回看：轮次 pager（多轮才出，单轮退化为一行说明）+ 该轮执行者泳道（`RaceLane` 新增 `anchorMessageId`，按 `@shared/raceTranscript.sliceRepairRound` 切出「锚点起、下一条用户消息前」的区间；锚点缺失退化整条泳道）+ 触发该轮的审计报告全文（台账优先，非最新审计）。只读：不渲染人工放行按钮（放行是「对当前」的动作，只留现场）。台账缺失的存量赛马如实显示「无逐轮台账」并兜底展示最新那份。
  - **⑤ 状态与归位修正（`RaceView.tsx`）** —— `viewStage` 升为 `{stage, repairRound}`（多轮下光有 stage 无法表达「看第几轮」）；**自动归位把轮次也算进位置**（看完第 1 轮而实际已进第 2 轮时保持回看，否则多轮对比刚点开就被拽回现场）；`ReviewStageView` 的 `'repairing'` 死分支（`onPick` 只能传节点 stage，该分支永远进不来）删除，回环走独立分支；`BuilderSection` 回看时补传 `finished`（走 `raceRoleFinished` 的正确口径，修掉「已冲线 🏁 与横幅矛盾」）。
  - **⑥ 编排器恢复不白烧回合** —— `resume` 的 `repairing` 分支此前一律重跑执行者；现在先查台账，**已有表态 = 修复回合其实已收笔**（中断发生在「修完 → 重审」之间）→ 直接进重审，不重跑执行者。台账缺失的存量数据（停在 repairing 但有 `g.audit`）现场补一条，`repairRound` 不 +1（配额语义不变）。
  - **⑦ 双端与文档对齐** —— 手机端 `RacePage` 阶段轨道画同几何回环弧（执行=第 4 格中心、审计=第 5 格中心）+ 审计节点回环态（手机端当时无回看机制，故仅展示；2026-11-26 已补齐步骤条只读回看，见本文件末节）；新增 `raceRepairLoopShort`；清掉死键 `racePageReview`；**修正文档漂移**：§4.144 写手机第 6 节点是「修复回环」，实际是「统计」（`done: 'raceStageDone'`）。
  - **⑧ 回看目标选择单一真源（`@shared/raceTranscript.repairReviewRound`）** —— 回看入口的**可点性**与**点击目标**必须同源，否则会出现「看着能点却点不动」或「点了弹回现场」这类只有上手才发现的错位（真机点验即暴露过一次：最初把「已收笔的轮」当可回看条件，live 第 2 轮时点弧线会打开第 2 轮 → 立刻被自动归位弹回）。规则收口为一个纯函数：**「正在跑的那一轮」不算可回看**（它是现场不是历史），取台账里除 live 轮外最近一轮；台账缺失的存量赛马（非 repairing）退化为看最后一轮。
  - **验证** —— `npm run typecheck` 三配置 + 三道守卫（hooks-guard / check-reuse / ui-guard）全绿；全量 `npm test` **587 文件 / 5697 用例全过**；`RaceCircuit.test.tsx` 由 6 例扩至 15 例（弧线标注 / 无回环不渲染 / 审计回环态 / 结局标注 / 键盘可达 / 当前节点不可点 / 无可回看轮次不可点）；新增 `RaceOrchestrator.repairLedger.test.ts` 6 例（逐轮落账 / 锚点透传 / 未表态如实入账 / 恢复不白烧 / 存量补账 / 事件外发）、`RaceView.repairReview.test.tsx` 6 例、`@shared/raceTranscript.test.ts` 18 例（区间切分 + 回看目标选择 8 例）。**真机点验**（`CS_USER_DATA_DIR` 隔离跑 dev 版造三种种子截图）：live 两轮回环（点弧线正确打开第 1 轮，泳道只显示该轮输出）、单轮回环（无可回看 → 弧线不可点）、存量赛马（如实提示无台账 + 兜底展示最新审计）。


- **★ 发令上下文摘录条目化编辑与分发契约（2026-09-20，契约 36，功能设计遗漏收口，详见 [index.md](../index.md) 与 [00-changelog.md](../00-changelog.md) 同日条目）**：中途转赛马的摘录此前是**客户端静默拼装**的一段文本（用户+助手正文尾部 8K 字），用户看不见发出去的是什么、也无法增删，且尾部截断会把早期的用户约束切掉、只留最近的助手论述（正好取反）；助手正文本身又是宿主 agent 的方案，整段喂给选手会把两份方案锚定到同一方向，吃掉赛马「独立竞速」的核心价值。属「摘录只按『把上下文塞进去』规划、未按『用户可见可编辑 + 只带需求真源 + 按环节分发』规划」的功能设计遗漏。落地：
  - **① 条目化编辑（双端对等）** —— 桌面 `RaceSetup` 内嵌 `ContextSeedEditor`，手机 `RaceFireSheet` 内嵌对等摘录区：宿主对话里**用户的历次提问**逐条列出（**只收 `kind === 'user'`**，助手正文/工具/思考不进），可逐条勾选、就地编辑、全选/全不选、展开收起；块头显示「已勾选 n/m 条 · 约 N 字」；宿主对话此前没有用户提问时整块不展示。编辑只改摘录条目，**绝不回写宿主对话原消息**。
  - **② 分类只定默认勾选态（不删条目）** —— 四类：确认类短噪音（`继续`/`好的`/`ok` 等，整句锚定白名单，`继续修一下 X` 不误杀）、对宿主助手的操作指令（`停`/`撤销`/`重来`）、无信息量（`就按刚才那个来` 这类句首指代句式 + 整条即指代，配合长度上限；`把这个文件删掉` 这类带实义的短指令不误杀）、与任务书重复（精确/前缀包含 ≥8 字/字符 bigram Dice ≥0.85，只与当前任务书比、不做条目间互相去重）。方向恒为**宁可漏判不可误杀**——误判的代价不对称：漏判只是多带一条，误杀是用户没注意就漏带了真要求。判定结果只影响默认勾选态，非正式要求标灰并给原因标签（可一键勾回）；任务书变化时重算分类，用户手动碰过的条目保持不动。
  - **③ 单一真源与序列化（`src/shared/raceSeed.ts`）** —— 分类规则、序列化（`【我此前的历次要求（按时间顺序）】` 标题 + 编号列表 + **按条目边界**截断，上限 `SEED_TEXT_MAX = 8000`，首条超限保头留白）、分发契约表三合一，双端经 `@shared/raceSeed` 复用（契约 24），严禁复制副本。
  - **④ 分发面（契约表驱动）** —— `SEED_RECEIVER_ROLES` / `SEED_EXCLUDED_ROLES`：**选手（规划回合）、裁判、AI 初审收到；执行者与审计不收到**。判据是「缺了会不会静默出错」与「多了会不会越界且无人能拦」：执行者缺约束由裁判在最终方案里承载，多了则**越界直接写盘**，而审计按「是否符合方案」判、越界恰是它最看不见的；审计的判据是「实现 vs 方案」，方案外的东西不在其职责内。编排器侧由 `racePrompts.taskWithSeed` 统一拼接（规划/裁判/初审三处调用），反驳回合不带。
  - **⑤ 约束承载下沉到方案（`judgeFusePrompt`）** —— 执行者只吃最终方案，故裁判被要求在「一、最终方案」内产出**【约束与不做的事】小节**（标题固定，无约束写「无」）：逐条列出从任务、摘录与各选手方案中识别到的实施期约束（含「不要动 X」这类否定式）。该小节是执行者唯一的约束来源——这是「执行者不接收摘录」的配套代价，遗漏无人可补。
  - **⑥ `race.create` 参数权威性（跨端协议）** —— 手机端发令面板自产摘录并随 `race.create` 上传；服务端语义为**参数存在即为权威**：传空串/空白＝用户关掉了携带，**绝不回落**自动生成；仅参数缺席（老客户端）才由 `buildRaceContextSeed` 按同口径兜底（只取用户原话、按条目序列化、标题恒 zh、不做重复分类——重复条目被多带而非漏带）。这条语义是「用户的选择不被静默替换」的前提，已由 `rpcHandler.raceCreateSeed.test.ts` 的空串/空白双断言锁死。
  - **⑦ 赛后只读回看** —— 摘录随 `RaceGroup.contextSeed` 持久化，发令后不可改；赛马视图顶栏提供只读回看入口（chip 显示带入条数 + 展开面板显示全文），一周后仍可复现「这场当初带了什么」。手机端**不做**回看：`RemoteRaceGroup` 等 RPC 投影不得外发 contextSeed（沿用《远程控制实施规格》「API key / contextSeed / engineSessionId / token / hostSecret 永不进任何 RPC 返回或事件」）；日后如需手机回看，正解是新增按需拉取的单品 RPC（类似 `race.artifact`），而非扩大投影。
  - **⑧ 手机端覆盖范围如实提示** —— 手机只持有**已加载的消息窗口**（非全量历史），而本机生成的是权威载荷（服务端不兜底），故窗口未加载完时在摘录块头**常驻**提示「只列出本机已加载的提问，更早的未加载（不会被带入）」——提示不能藏进展开区，否则用户看不到自己漏了什么。
  - **⑨ 验证** —— `src/shared/raceSeed.test.ts`（22 例）、`ContextSeedEditor.test.tsx`（7 例）、`rpcHandler.raceCreateSeed.test.ts`（5 例，含变异验证：实现退化为 falsy 合并时空串/空白两例立刻变红）、`RaceFireSheet.seed.test.tsx`（4 例，端到端断言上传载荷与关断语义）、`racePrompts.test.ts`（`taskWithSeed` 拼接口径 + 裁判约束小节）、`raceProjection.test.ts`（兜底口径改写）全绿；`npm run typecheck` 与移动端 `tsc --noEmit -p mobile/tsconfig.json` 零错误。契约 36 沉淀于 `AGENTS.md`。
   - **⑩ 后续演进（2026-10-26）** —— 摘录升级为双模式：默认 `user-only` 仍只收用户原话；用户可显式切「完整对话脉络」，按轮携带助手最终分析、工具文件定位与历史赛马交付方案，且每轮助手块可单独关闭。详见本节末《赛马上下文摘录双模式（2026-10-26 追加）》。

- **★ 角色会话 prompt 回显去预览截断（2026-08-23，功能设计收口）**：`RaceManager.prompt()` 此前对编排器直发的 prompt 做 **2000 字符预览截断 + 附「…（预览截断 · 完整指令已完整发送给引擎）」标注**（引擎侧收到的指令本就未截，截断只发生在用户气泡回显上）——赛马角色会话已是用户上下文中的「角色会话」（侧栏隐藏、宿主回流），气泡既非陌生人发的内容、又会被渲染层既有的「超长提问折叠（MessageItem.tsx 限高 + 展开/收起）」同款二次截断，「预览截断」与「折叠」语义重复且后者是全应用统一的长消息交互。属「赛马角色会话回显只按字面截断 + 标注『完整指令已发送』规划、未按『全应用超长提问折叠同款收纳』规划」的功能设计收口。落地：`src/main/race/RaceManager.ts` `prompt()` 删除 2000 字符截断与中英标注，`echo = text` 全文回显；引擎照常拿全文。

- **★ 移动端赛马全链路 UI 视觉重构与首发宿主自动命名（2026-09-11，功能设计遗漏与体验收口，详见 §4.144）**：针对手机端赛马状态指示生硬（脱节的 7px 黄色呼吸小圆点）、顶栏信息堆叠与进度指示器粗糙、赛后统计长用时折行、首页任务卡文字噪声多，以及手机端首发赛马宿主会话一直停留「新会话」未自动命名的问题，进行系统级重构收口：
  - **① 🪐 天体引力公转星轨 Loading 动效体系** —— 赛马进行态环节节点（`PlanetOrbit`）、选手引擎图标（`RacerEngineBadge`）与状态胶囊（`RaceHorseOrbitIcon`）全面接入金色引力星轨 + 顺时针公转行星与脉冲星芒（`engine-orbit-ring` + `brand-sparkle`），彻底废弃孤立小黄点；打断与完成态平滑停转为静态底衬；
  - **② 赛马详情页顶栏与 6 节点赛程进度面板** —— 顶栏纯图标返回与中止按钮、单行大标题截断、所属对话解耦移出；进度面板废弃旧版 "1/6" 纯文本，由 6 节点连续轨道直接呈现赛程；选手区进行中引擎图标挂载行星 Loading，已完成展示「已冲线 🏁」；
  - **③ 统计卡与决策卡排版收口** —— `RaceStatsCard` 用时值与表头统一声明 `whitespace-nowrap`，长用时绝不折行；`RaceDecisionCard` 初审等待卡 Loading 严格绑定主体色 `var(--accent)`；
  - **④ 首页赛马任务条降噪** —— 移除「赛马进行中」和「进入赛场」等文字噪声，优先展示任务标题并在右侧展示环节名与用时；
  - **⑤ 手机端首发赛马宿主会话自动命名** —— `src/main/remote/rpcHandler.ts` 处理 `race.create` 成功后复用 `autoTitleRemote`，默认标题时截取任务前 24 字或异步生成 AI 标题，与桌面端对齐；
  - **⑥ 验证** —— 自动化单测 `RacePage.test.tsx`、`HomePage.raceStrip.test.tsx`、`RaceStatusPill.render.test.tsx`、`RaceStatsCard.test.tsx`、`RaceDecisionCard.test.tsx`（5 套件 12 项测试全部 PASS），详细架构与用例见 [04-144-mobile-race-ui-and-host-auto-title.md](04-144-mobile-race-ui-and-host-auto-title.md)。

- **★ 赛马统计卡费用列「计费键唯一真源」收口 + 环节用量按起跑阶段归属（2026-10-01，功能设计遗漏收口，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：用户附两张手机端统计卡截图报「有的环节用时是零，有的是用量是零，有问题」（一场 6 环节里 4 个 ¥0、另一场整列 ¥0.00）。两条根因分属不同性质：
  - **① 计费键只在用量面板落地（功能设计遗漏收口，`src/main/race/RaceManager.ts`）** —— 计费键唯一真源 `SessionManager.normalizeModelName`（剥 provider 前缀 / 剥冒号供应商分段 / 解析 claude 别名槽位 / 去 `[1M]` 变体后缀）此前只被用量面板消费，赛马费用出口 `estimateTurnCostUsd` 把会话 `meta.modelId`（**用户选择值**）原样交给 `findPricing`，而费率表按裸模型名建键 → 不命中 → `costUsd` 缺省 → 费用列 ¥0。修法：1) 键先过 `normalizeModelName`；2) 优先级对齐用量面板「**回合自报 `resolvedModel` > 会话当前 `meta.modelId`**」（claude 别名槽位正是靠自报值才能剥出裸名）；3) 单会话直查 `sessionModelOf` 取代 `list().find(...)`（后者每次都要跑全量家族时间戳排序，本方法每个角色回合交卷都调用）；4) **归一未命中时回落原样值**再查一次 —— 用户可（且本机确实）按分段原样名自定义费率（`settings.userPricing`），只认归一结果会把用户亲手配的那条费率作废。命中与否取决于**运行期合成表**（内置 ∪ models.dev 在线缓存 ∪ 用户自定义），表里没有的模型归一后照样 miss，那是缺条目不是本缺陷。
  - **② 记账桶按结算时刻取（纯代码 bug，`src/main/race/RaceOrchestrator.ts`）** —— `recordUsage` 原按**结算时刻**的 `g.stage` 决定记账桶；而结算可能被挂起 drain 拖后数分钟，阶段也可能先走一步。**可达路径**：preJudge 回合在 `judging` 里飞着，用户点「重跑规划」——`restartPlanning` 只唤醒选手（`pendingTurns` 里没有 preJudge），紧接着 `setStage(g, 'planning')`，该回合交卷时会把裁判的预热消耗记到 `planning` 头上。修法：`runTurn` 派发时快照 `ownerStage` 传入，用量记进**起跑时所属的阶段**，与同文件计时侧 `openTurnWindow`「开窗快照阶段、关窗按窗自己的阶段结账」同源 —— 两列不同源会让同一长回合的「用时」与「token/费用」落进不同阶段行。（`cancel()` / `overrideAudit()` 会**先唤醒**在途等待，回调里直接 `off()` 不记账，那条路的用量死在唤醒路径上，任何归属规则都到不了。）
  - **③ 验证** —— 真机 16 个角色 modelId：原样键仅 4 个命中，归一后 **16/16**；存量 10 场 **9 场**存在「有 token 而 ¥0」行（`a59e0f62` 六环节中 4 个、`83151d31` 全表 ¥0、`3781f3cf` 的 `repairing` 记 6057 万 token 而费用为 0）。新增 `RaceManager.costKey.test.ts`（10 例）与 `RaceOrchestrator.usageAttribution.test.ts`（6 例），`npx vitest run src/main/race/` **12 套件 89 例全绿**；反向突变逐条验证用例非空转（去归一 → 3 例红 / 去自报优先级 → 优先级例红 / 去原样回落 → 回落例红 / 记账桶写死 `building` → 非 `building` 起跑例红）。
  - **④ 已知残留（不属本缺陷，记录在案）** —— 「0 用量」行真因是 `--resume` 重放帧（22ms、零用量）提前交卷 → 回调 `off()` 摘订阅 → 真回合 63.6 分钟后才回来、**已无监听者**（已用引擎侧原始转录对账，Δ=0），对症护栏 `isNoOpTurnEnd` + `SETTLE_VERIFY_MS` 已在基线（`3a1b61a`）；存量 10 场合计 **63,359,831 上行 / 260,619 下行** token 未进任何阶段桶，「后台 drain 扣留回合」等路径仍可能复发，需另行收口。「0s 用时」行已由同工作区的 turn-window 计时改造收口（见上方 ★ 赛马计时口径条目）。**历史赛马不回算**，仅新跑的受益。
- **★ 赛马计时口径改为「只算 AI 跑的时间」（2026-10-02，功能设计遗漏收口，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：用户提问「赛马环节计时，裁判需要人工审核，我处理时 AI 的执行已经停止，这时候就不要计时了吧？计时只管 AI 跑任务的时间？对吧？」—— 用户判断正确，而旧实现不是这个口径。**根因（功能设计遗漏）**：`setStage` 进入工作阶段打点、离开阶段结转，`Date.now() - started` 是**纯阶段墙钟**，把用户在 4 选 1 界面犹豫、写批注、审核、处理故障态的全部时间都算进了 `judging`/`auditing` 用时（旧 `raceStatsNote` 文案甚至明说「judging 用时含用户决策/批注等待」）。赛马虽是无人值守竞争式编排，但**裁判选策略 / 批注定稿 / 审计放行是设计上的人工关口**，把人的思考时间记成赛马的性能数据会让统计卡失真（用户以为自己拖慢了赛马）。新口径 = **该阶段内 AI 角色回合在飞区间的并集**。
  - **① 计时底座：角色回合运行窗（`src/main/race/RaceOrchestrator.ts`）** —— `runTurn` 派发前 `openTurnWindow(g)` 开窗并返回关窗句柄，**任何收尾路径都必须关窗**（正常交卷 / 异常收束 / `pendingTurns` 唤醒的 superseded 打断 / `host.prompt` 派发失败），漏关会让赛马永远显示「AI 在跑」且用时虚增。`turnWindows`（`raceId → 自增窗口 id → {startedAt, stage}`）**用自增 id 而非 sessionId 作键** —— 同一会话的重试/续跑会先后开窗，id 唯一可彻底避免键碰撞导致的「窗口关错」。**并集语义**由 `busySince`（`raceId → {at, stage}`）实现：首窗开启时记忙区间起点，**最后一个窗关闭才把整段区间结转进 stats** —— 逐窗累加会让 A∥B 并发选手的用时被算成两倍。增量只落进**该忙区间自己的阶段桶**（跨阶段兜底：阶段被外部推走时按窗自己的阶段记账，不污染新阶段，与用量侧 `ownerStage` 快照同源）。`closeTurnWindows` 供收官/中止结算残留窗，`settleStageTimer` 在阶段切换时兜底结算。
  - **② 计时状态与阶段事件解耦（新增 `race.timer` 事件，`src/shared/race.ts`）** —— `stageAt` 语义由「阶段进入时刻」改为「**当前阶段 AI 运行窗起点**」：有角色回合在飞时才有值，`undefined` = 没有 AI 在跑（等用户决策/批注/审核、阶段间隙、故障待处理、非工作阶段）。起停广播**必须与 `race.stage` 分开**：阶段事件会触发阶段飘字与错误横幅清除（`raceStore` 的 `race.stage` 分支顺带清 `errors[raceId]`），而计时起停是高频次要状态，走独立 `race.timer` 只动 `stageAt`、不带那些副作用。构造函数对持久化的 `stageAt` 一律清空 —— 上一进程的计时窗在本进程不存在（`turnWindows` 为空），留着会让界面按「AI 在跑」走针且停不下来；停机与人工时段都天然不计。
  - **③ 三个真实缺陷一并修掉** —— 1) **`host.prompt` 同步抛出会跳过 `.catch`**：`RaceManager.prompt` 的自动化输入安全门对「会话停在审批/提问或仍在跑」**直接 throw**（不是 reject），若不在 `runTurn` 里 `try/catch` 兜住，计时窗就永久留在「AI 在跑」——而这条路径**恰恰就是「等人工审批」本身**（停表正是本特性的目的）；2) **`setStage` 只清 `turnWindows` 不清 `busySince`** 会让下一个窗误判成「非首窗」而不记起点、不起表，两处必须一并清；3) **UI 会谎报「进行中」**：停表时 `liveElapsed=0`，统计卡退回显示「进行中」，看着像 AI 还在干活 —— 新增 `raceStatsPaused`（「已暂停」/`Paused`，桌面 `domains/race.ts` + 移动端 `zh.ts`/`en.ts`/`types.ts` 四处齐备）如实呈现，且「已入账用时照常展示」（停表 ≠ 清零）。
  - **④ 双端走针同步** —— `RaceStatsCard`（桌面/移动）、`RaceStatusPill`（桌面/移动）的走针启动条件统一为「本阶段有 AI 在跑」：`ticking = stage !== 'done' && !interrupted && stageAt != null`，停表期间**不启动 `setInterval`**；`RacePitWall` 的 `StageElapsed` 天然降级（`since == null` 即不渲染整块计时）。
  - **⑤ 验证** —— 新增 `src/main/race/RaceOrchestrator.timing.test.ts` 4 例：T1 回合在飞起表 / 收尾停表（断言 `race.timer` 的 `stageAt` 起停序列）、T2 并发选手重叠墙钟只算一次（**自校准断言**：对实测墙钟比对，「两窗相加」的旧口径会得到 ~2× 而超上界，故不写死毫秒、免并行负载抖动假红）、T3 等人工决策（judging 停在选策略）期间 `stats` 不涨且 `stageAt` 为空、T4 同阶段多段 AI 时间累加且故障态停表；手机端 `RaceStatsCard.test.tsx` 增「已暂停且无 loading 动效、已入账用时照常展示」例。`npx vitest run src/main/race src/shared/race.test.ts mobile/src/components/RaceStatsCard.test.tsx mobile/src/components/RaceStatusPill.render.test.tsx` **11 套件 78 例全绿**（连跑 3 次 + 并行负载下稳定）；`npm run typecheck`（Node + Web + Mobile + 四道 AST 守卫）零错误。**待用户实测**：发起赛马 → 停在「选采纳策略」不动 1 分钟 → 统计卡 `judging` 用时不应上涨且显示「已暂停」；选完策略后裁判开跑，用时从该段起算。
  - **⑥ 后续演进（同工作区另一对话，记录在案）** —— 本条的「运行窗」底座随后演化出**「rail 走针 = 该阶段累积的 AI 运行时间」**口径（契约 273）：`@shared/race.stageAccumulatedMs(stats, stage)`（已结算累计）+ 在飞窗实时增量 `now - stageAt`，两者不重叠故相加不重复计数，解决「中断后继续的赛马 rail 时间从 0 重走」（`resume` 会清 `stageAt`）；`AuditElapsed` 与统计卡同口径，否则同一阶段三块表三个数。**停表语义不变**。
- **★ 赛马阶段费用估算实时接通与持证入账（2026-09-11 追加，功能设计遗漏收口）**：赛后统计卡（`RaceStatsCard`）虽具备费用列展示，但此前主进程 `RaceManager.onTurnEnded` 仅累加了 token，未调用计价算法计算费用，导致统计卡所有环节费用恒定显示为 `$0.00`。本轮在 `RaceManager.ts` 收口：角色回合收尾时解析当前模型并调 `findPricing` + `estimateRowCostUsd`（支持错峰分段/上下文阶梯/CNY 折算/缓存折价），将 `costUsd` 与 `cachedInputTokens`、`contextUsed` 累加至 `RaceStats` 对应阶段统计桶并推流，彻底修复赛后费用全零缺陷。
- **★ Codex 后台子代理初审死锁根治与 15 分钟绝对超时兜底（2026-09-11 追加，状态机与容错收口，详见 §4.147）**：
  - **① CodexAdapter 子代理终结减记（`CodexAdapter.ts`）** —— 新增 `releaseBackgroundAgent`：在收到子线程 `SubAgentActivity` completed/interrupted 与 `turn/completed` 时精准从 `backgroundActiveAgents` 去重集清除并减记 `bgAlive` 广播 `terminated`，彻底根除父回合内直接消费完子代理结果时因接续回合永不触发而引发假阳性挂起（`backgroundPending: true`）的死锁根因；
  - **② 15 分钟绝对超时熔断（`RaceManager.ts`）** —— `awaitingBgDrain` 升级为带定时器的 `Map`（`BG_DRAIN_MAX_WAIT_MS = 15 * 60 * 1000`），若 drain 信号迟迟不到，15 分钟强制交卷推进，杜绝任何引擎挂起假阳性或后台僵尸任务卡死赛马；
  - **③ 初审在飞重启恢复** —— `loadPersisted` 将初审未出推荐且未采纳的在途状态正确识别为可恢复中断态，在界面露出「▶ 继续赛马」重跑入口；
  - **④ 验证** —— `CodexAdapter.test.ts` 新增 3 项子代理生命周期单测（全部 PASS），端到端赛马初审流程完全畅通。

- **★ 移动端赛马决策审计闭环与 tail 直播流式收口（2026-09-11，功能设计遗漏收口，详见 §4.151）**：针对手机端赛马发令后流程死锁（审计未通过无放行入口）、选手管控缺位、AI 初审无法一键采纳，以及长回合超过 120 条消息时 `race.messages` 头部分页导致直播内容永远停滞在开头的系统性遗漏，进行全闭环补齐：
  - **① 5 大核心控制 RPC 与投影扩展** —— `race.overrideAudit`（人工放行交付，门卫按**终局性质**判：进行中的回环窗口或「修复预算耗尽未交付」可放行，「用户中止」不得被标成人工放行，见上方 ★ 赛马终局性质条目）、`race.eliminateRacer`（在场 $>2$ 剔除）、`race.retryRacer`（当前阶段单路重试）、`race.acceptPreJudge`（采纳初审推荐）、`race.dismissPreJudge`（忽略推荐）；`RemoteRaceGroup` 补齐 `audit`、`auditOverridden`、`outcome`、`stats`、`preJudgeRecommendation` 投影字段；
  - **② 审计卡组件与人工放行二段确认（`RaceAuditCard.tsx`）** —— 审计进行中展示 BrandSpinner；未通过展示前 5 项缺陷与报告入口，并提供 3s 武装自动复位的人工放行红钮防误触；修复中展示轮数；完赛横幅支持「人工放行已交付」状态；
  - **③ 泳道卡选手管控与初审推荐横幅（`RacePage.tsx` / `RaceDecisionCard.tsx`）** —— 泳道卡集成 3s 武装剔除与停摆重试；决策卡顶部挂载初审推荐横幅（⚡）、一行评语与「查看理由」抽屉，支持一键采纳与忽略；
  - **④ 产物全屏抽屉与分阶段用量统计卡** —— `RaceArtifactSheet` 统一渲染规划、反驳、方案、审计与初审全文；`RaceStatsCard` 汇总 6 阶段耗时、Token 与 USD 名义费用，锁定不折行；
  - **⑤ 泳道直播 2s 快轮询与 `tail: true` 贴底跟随** —— `race.messages` 接入末尾 120 条切片；移动端仅在直播抽屉打开期启动 2s 快轮询（关闭即停），赛马页轮询提速至 2.5s；挂载距底 $>40\text{px}$ 滚动守卫：翻看历史暂停贴底、滑回底部自动恢复；详细架构见 [04-151-mobile-race-decision-audit-and-tail-stream.md](04-151-mobile-race-decision-audit-and-tail-stream.md)。

- **★ 移动端调整选手与环节重跑 · 错误横幅与恢复通道 · 统计卡显示币种双端对齐（2026-09-12，功能设计遗漏与全链路闭环，详见 [04-160-mobile-race-tune-rerun-and-stats-currency-parity.md](04-160-mobile-race-tune-rerun-and-stats-currency-parity.md)）**：
  - **① 远程通道与控制 RPC 补齐（`rpcHandler.ts` + `remoteStore.ts`）** —— 补齐 `race.updateRole`（逐角色更新引擎/模型/思考深度）、`race.restartPlanning`（重跑规划，未采纳阶段）、`race.rerunJudge`（重新出方案，版本追踪）、`race.revokeAdopt`（撤回采纳，未出终稿反悔窗口）四个 RPC，响应回写最新投影就地更新；
  - **② 移动端调整选手抽屉 `RaceTuneSheet`** —— 桌面 `RoleTuneDialog` 移动端同构抽屉版；逐角色独立草稿，空值物化防幻影 dirty，仅变更角色触发 updateRole；未安装引擎禁用保护；表单编辑类抽屉禁止手势下滑或点击遮罩误关（`dragToDismiss={false}`）；保存后停摆角色与出方案中裁判自动重跑；
  - **③ 入口上下文收归与桌面同款错误横幅（`RacePage.tsx` + `RaceDecisionCard.tsx`）** —— 坚决废弃顶栏全局脱节按钮；选策略页提供「重跑规划」（ConfirmDialog 二次确认）与「调整选手」；方案评审页提供「重新出方案」（版本追踪等待态）与「调整选手」；赛马报错时弹出桌面同款红色错误横幅（`race.error`），支持重选策略、调整选手、重试当前阶段与 ✕ 本地隐藏，重试拉活后清空 error 自然离场；
  - **④ 赛马统计卡估算费用接入 `displayCurrency` 显示币种设置（双端收口）** —— 桌面端 `RaceStatsCard.tsx` 从 `useChatStore` 读 `displayCurrency` / `cnyRate` 并传参 `fmtCost`；移动端 `RaceStatsCard.tsx` 本地 `fmtCost` 升级为币种感知版本，从 `useRemoteStore` 读取设置，配置 CNY 时正确以 `¥` 符号与汇率折算显示，彻底解决设置 CNY 仍显 USD 的功能遗漏；
  - **⑤ 验证** —— 移动端赛马相关测试套件（`RacePage.test.tsx`、`RaceDecisionCard.test.tsx`、`RaceStatsCard.test.tsx` 等 7 个套件 32 项单测）全部 PASS；双端类型检查 0 错误。

- **★ 移动端赛马执行过程抽屉与主对话统一流渲染管线（2026-09-12，功能设计遗漏与管线收口，详见 §4.161）**：移动端点击赛马泳道查看执行过程此前仅通过简陋单行文字（`messageLine`）展示，思考过程全量平铺且无回合折叠；角色会话不入侧栏导致审批卡死；现抽取 `StreamItems` 公共渲染出口（`buildRenderItems` / `StreamItemNode` / `RenderItemNode`）实现与主对话 100% 同构渲染（思考折叠、活动窗、独立工具卡），抽屉内增加审批直通横幅、流式贴底跟随与 `BackToBottom` 悬浮组件，详见 [04-161-mobile-race-lane-sheet-stream-items-pipeline.md](04-161-mobile-race-lane-sheet-stream-items-pipeline.md)。
- **★ 移动端赛马全链路回路与克制苹果风重构（2026-09-12，功能设计遗漏与全链路收口，详见 §4.168）**：
  - **① 输入框赛马条自适应与加号菜单直达分流（`RaceStatusPill.tsx` / `SessionPage.tsx`）** —— `activeMobileRace` 放宽覆盖 `delivered === false` 意外终结态，异常终止时赛马条不蒸发并展示 `racePillUndelivered` 错误态，点击直入赛场排查；身处角色会话自适应展示角色身份与返回宿主/查看赛马双回路；加号菜单活跃赛马点击直接跳转（消灭阻断 Toast），仅已完赛时分流发起新赛马与查看上一场；
  - **② 赛马大厅顶栏关联宿主直达与安全回退（`RacePage.tsx`）** —— 顶栏展示 `所属对话 · {title} ↗` 直达链接；左上角返回按钮在宿主存活时标为 `← 返回对话`，宿主已被物理删除或无宿主时安全自适应为 `← 返回首页`（导航至 `#home`），杜绝因跳转空 ID 造成 404/白屏与迷航；
  - **③ 首页专属赛马看板条与已归档已删除强隔离（`HomePage.tsx` / `MissionControl.tsx`）** —— 移动端首页仅在存在未完赛/异常未交付赛马时浮现顶部专属看板条；严格执行用户决策——已归档或已删除对话名下的赛马 100% 排除出首页；桌面端 `MissionControl.tsx` 同步对齐过滤已删除/已归档宿主；宿主会话卡片（`SessionCard.tsx`）标题右侧挂载 `🏇` 标识；
  - **④ 赛马页面极简克制苹果风重构与执行过程正名（`RacePage.tsx`）** —— 彻底废除「直播」术语，卡片底端操作与抽屉标题统一正名为「执行过程」；阶段轨道贯穿横线校准为 `top: 15px` 与圆圈垂直几何中心绝对对齐（消除 4px padding 偏差，残差 0.0px）；消灭角色卡片与统计卡贴边粘连（补充 `mb-3` 间距）；去油降噪，坚决贯彻苹果风（移除夸张渐变与发光阴影，采纳方案静默微胶囊，产物去除 Emoji 堆砌）；
  - **⑤ 桌面端侧栏会话行（`SessionRow`）标题右侧赛马徽标（`Sidebar.tsx`）** —— 紧跟标题右侧展示 `RaceHorse` 徽标（活跃金色、完赛浅灰），鼠标悬停 `<Tip>` 提示；
  - **⑥ 数据流与持久化健壮性（`remoteStore.ts` / `RaceOrchestrator.ts`）** —— `refreshRaces` 修复单会话刷新冲刷全局 Store Bug，采用 upsert 增量合并；编排器阶段链崩溃持久化 `interrupted = true` 与 `error` 摘要。

- **★ 赛马环节名称桌面与移动端双端统一 · 三选手自适应（三规划） · 产物区两列等宽对齐与冗余文案清理（2026-09-17，功能设计遗漏与双端一致性收口，契约 177）**：
  - **① 桌面端 HUD 节点与广播三选手自适应（`RaceCircuit.tsx` / `raceStore.ts` / `race.ts`）** —— 桌面端赛程 HUD（`RaceCircuit`）首个阶段节点此前硬编码 `raceStagePlanning`（双规划），现支持根据 `race.roles.racerC` 动态判定：存在三选手时自适应呈现 `raceStagePlanningThree`（「三规划」/「Triple planning」），两选手时维持 `raceStagePlanning`（「双规划」）；发起赛马广播公告（`raceAnnounceStarted`）同步支持三选手「三方规划中」（英文 `Three racers are planning`）；
  - **② 移动端环节名称与桌面端 100% 同源对齐（`mobile/src/pages/RacePage.tsx` & 词条同步）** —— 彻底废除移动端此前独立的简写词条体系：节点 1 由「反驳」统一为「交叉反驳」（`raceStageRebuttal`），节点 2 由「融合」统一为「裁判」（`raceRoleJudge`），节点 4 统一为「审计」（`raceRoleAuditor`），节点 5 由「完成」统一为「统计」（`raceStageStats`），与桌面端赛程电路概念模型绝对一致；
  - **③ 移动端产物区双列等宽网格排版（`RacePage.tsx`）** —— 产物区重构为 `grid grid-cols-2 gap-1.5` 双列等宽网格，每个产物 chip 声明 `w-full min-w-0 flex-1`，方案 A 与反驳 A、方案 B 与反驳 B 左右列等宽且文本 `truncate` 截断，左右边框垂直绝对对齐，消除 flex-wrap 换行导致的参差锯齿；
  - **④ 参赛选手表头冗余文案清理（`RacePage.tsx`）** —— 移除「参赛选手」区块标题右侧冗余的灰色小字 `已采纳方案`（获胜选手卡片右上角已有点亮金底 `已采纳` 胶囊，顶部定稿横幅亦有明确指示，表头堆叠属视觉噪声）；
  - **⑤ 研发与设计契约强制固化（`AGENTS.md` 契约 177）** —— 沉淀第 177 条强制契约「赛马环节双端名称统一与三选手自适应及产物双列对齐契约（强制）」。
  - **⑥ 验证** —— `RaceCircuit.test.tsx`、`RacePage.test.tsx` 等全量 23 个赛马测试套件 135 项用例全部 100% 绿灯 PASS；移动端 PWA 构建 `npm run build:mobile` 成功。

- **★ 移动端赛马产物审阅四态状态机与本地摘要降级重试闭环（2026-09-17，功能设计遗漏收口，详见 §4.151，契约 181）**：
  - **① 根除审计报告误显暂无内容** —— 修复旧版将网络失败与空正文粗暴归入 `text ? ... : <暂无内容>` 的缺陷；
  - **② 严谨四态状态机与请求序号守卫（`RaceArtifactSheet.tsx`）** —— 严格分流正文/失败/空态/加载中四态，通过 `reqSeqRef` 请求序号自增拦截时序竞态，卸载与迟到响应安全丢弃；
  - **③ 本地摘要首帧展示与失败重试** —— 网络拉取失败时若持有本地快照（`race.audit` 结论与 issues），首帧直接渲染本地 Markdown 摘要并挂载轻量失败提示条与行内「重试」按钮；无摘要则居中展示失败卡片与「重试」主按钮；
  - **④ 多语言规范化与服务端权威判空（`RacePage.tsx` / `rpcHandler.ts` / `raceProjection.ts`）** —— 本地摘要走 i18n 字典（`raceAuditSummary*` 5 键），覆盖通过、未通过与无具体 issues 全分支；主进程清理硬编码中文，判空以 `body?.trim()` 为统一标准；
  - **⑤ 验证** —— 移动端组件测试 `RaceArtifactSheet.test.tsx`（8/8 PASS）、页面测试 `RacePage.test.tsx`（12/12 PASS）、主进程测试 `rpcHandler.raceArtifact.test.ts`（5/5 PASS）；全量 23 个赛马套件 133 项单测 100% 绿灯。
- **★ 移动端赛马发令抽屉 DSH 引擎思考深度解耦归位与模式附属行（2026-09-29，契约 261，功能设计遗漏收口）**：
  - **① 痛点与根因** —— 移动端赛马发令抽屉（`RaceFireSheet.tsx`）此前在接入 DSH standard 模式时，因单行卡片宽度有限且误判「DSH 思考档随模型下发、赛马下无独立调整需求」，将执行者（Builder）主行第三槽位强占为模式选择器（显示「标准模式」），导致使用 DSH 接入 DeepSeek-R1 等推理模型时完全无法选择思考深度（`effort`）。
  - **② 主行核心属性同构归位** —— 移除在 `builder + dsh` 下强占思考深度的临时逻辑；所有角色、所有引擎主行 100% 保持完全相同的 `[图标] + [角色名] + [引擎] + [模型] + [思考深度]` 4 维度排布，思考深度正常消费 `DshModelEntry.efforts`。
  - **③ 模式下沉为卡片独立附属行（Segmented 附翼同构）** —— 仅当 `role === 'builder' && cfg.engine === 'dsh'` 时，在卡片内下方通过 `border-t border-line/40` 微细线挂载附翼，左侧统一为金色 `EngineIcon` 鲸鱼微标与模式标签，右侧直接内嵌 `Segmented size="sm"` 紧凑分段滑动胶囊（选项平铺为 `[标准模式 | 极简模式]`），支持原地 0 层级直接点选并伴随滑动高亮与触觉反馈，彻底废弃次级 `SelectSheet` 弹窗；切为其他引擎附属行自动收起，切回 DSH 重新恢复，与新建对话（HomePage）附翼形态 100% 同构。
  - **④ 提交载荷保真** —— 发令提交时，`payloadRoles.builder` 既包含用户选定的 `effort`，又包含选定的 `agentPreset`，两项独立且并存上送。
  - **⑤ 验证** —— 新增移动端组件测试 `RaceFireSheet.dsh.test.tsx` 2 项测试全绿（覆盖思考深度切换、模式附属行切换、发令 payload 双字段保真以及引擎切换动态显隐），通过契约 203 能红自检；`RaceFireSheet` 既有单测全绿；`npm run typecheck`（Node + Web + Mobile）双端全量通过。
  - **⑥ 只读角色放开 DSH 引擎（2026-10-01 收口，契约 261 修订）** —— 早期因 minimal preset 持久 shell 在只读沙箱下不可用而设的 Builder-only 禁选已失去根因（角色固定走 standard one-shot shell，只读行为正常），六处 gate 全部移除：桌面 `RaceSetup` / `RoleTuneDialog` / `SettingsView` 与移动端 `RaceFireSheet` / `RaceTuneSheet` 的引擎下拉放开 `DeepSeek Harness`（不再置灰、不再带「（仅执行者）」后缀）；只读约束与 kimi 同口径，仅靠 `READONLY_GUARD` 提示词护栏（dsh 无 planMode 通道、沙箱恒 `workspace-write`）；模式附翼仍仅 Builder 渲染（`resolveRoleAgentPreset` 对非 Builder 恒归 `standard`）。移动端附翼 `Segmented` 采用 `variant="accent"` 柔金底滑块并与模式标签紧邻成组（`gap-2.5`，消除 `justify-between` 两端拉开）；`raceDshBuilderOnly` / `raceDshBuilderOnlyTip` i18n 键双端删除；新增 `RaceSetup.test.tsx` 钉住「只读角色可选 DSH 且不渲染模式行」（契约 203 反例自检：恢复 gate 即刻报红 `expected 'true' to be null`）。
  - **⑦ 非执行者 DSH 角色只读附翼与双端同轴贯通对齐（2026-10-18 收口，契约 261 修订，功能设计遗漏补齐）** ——
    1. **痛点与根因（功能设计遗漏收口）**：用户实拍截图反馈「赛马里 dsh 选择模式的怎么没有了」（将选手 B 配为 DSH 后卡片无模式选项），随后又就初步实现反馈「两个鲸鱼图标是否应该对齐？标准模式 tag 是否应该和引擎名字那位置对齐？怎么设计」。根因在于此前 DSH 的 `agentPreset` 模式选择仅对执行者（Builder）开放，选手/裁判/审计等只读角色由主进程 `resolveRoleAgentPreset` 硬编码 `standard`；界面层此前对非执行者完全隐藏附翼，未规划固定模式的可见性指示，导致用户误认为配置项丢失；且初步实现的附翼直接复用了二级鲸鱼微标与非对称内边距，造成同一卡片上下双鲸鱼噪音与控件悬空错位。
    2. **只读模式附翼与形态差传达**：为选手 A/B/C、裁判、审计、初审等所有配为 DSH 的非执行者行挂载与 Builder 同位同几何的只读附翼：右侧采用中性静态胶囊 `[标准模式 🔒]`（ink-faint、无按压反馈、无任何可点档位），与 Builder 行可切换的 `Segmented` 滑块（或桌面下拉框）形成鲜明形态差，让用户零点击即可直观知晓该角色固定使用标准模式；末尾增加 `ⓘ` 按钮（`raceDshPresetLockedWhy`），移动端点击就地展开/收起「只读角色需要 standard 的完整工具面，故固定使用标准模式，极简模式仅执行者可选」的解释行（按角色互斥，关闭弹层自动复位），桌面端走现有 `Tip` 悬浮。
    3. **双端像素级网格同轴贯通对齐（Key-Value 对齐）**：采纳网格贯通收口方案：1）**去重噪音**：外层卡片首行已有 14px 引擎品牌图标，附翼内彻底移除重复的金色小鲸鱼，消除视觉层级倒错与双图标混乱；2）**外层内边距对齐**：附翼内边距由 `px-3` 纠正为 `px-2 py-1.5`，与主行 `px-2 py-1.5` 严格同框；3）**标签与角色名对齐**：附翼首项增加 `w-3.5 shrink-0`（14px 纯空白占位）避让主行引擎图标，56px 定宽「模式」标签文本起始点在 20px 处，与上方「选手 B / 执行者」文本左边缘像素级绝对齐平；4）**次级控件与引擎列对齐**：经 `14px + 6px + 56px + 6px = 82px`，右侧 `Segmented` 滑块与只读 `[标准模式 🔒]` 胶囊均从第 82px 起始，与主行 `[DSH]` 按钮左边缘实现 100% 同轴纵向贯通；5）**原因说明展开对齐**：就地展开的提示文本使用 `pl-5`（20px），左侧基线直接紧贴「模式」与上方角色名展开。桌面端 `RaceSetup.tsx` 保持 `grid-cols-[88px_1fr]` 列对齐与 `Tip` 悬浮，双端同构。
    4. **契约固化、多语言与测试**：更新 `docs/agents/race.md` 契约 261；新增 `raceDshPresetLockedWhy` 多语言键（桌面 `race.ts` zh/en 与移动端 `zh.ts`/`en.ts`/`types.ts` 四处齐备）；更新单测 `RaceFireSheet.dsh.test.tsx`（新增无重复微标、占位对齐与展开说明断言）与 `RaceSetup.test.tsx`（只读行呈现断言），双端 5 例全绿通过。
- **★ 移动端赛马宿主「进行中优先 / 最近更新」排序识别（2026-09-30，功能设计遗漏收口，契约 250 补齐）**：
  - **① 痛点与根因（功能设计遗漏收口）** —— 用户附截图反馈：桌面端「进行中优先」已能识别赛马对话排到最前，但手机端赛马的对话未按进行中优先筛选规则排到前面，中间还隔着几个完成的对话（实测样本：宿主会话「移动端滚动闪烁」自身最后更新为 09:48，名下赛马执行者跑到 11:25，但在移动端列表中沉于第 7 位）。根因在于移动端家族时间戳冒泡与状态排序的系统设计遗漏：
    1. **家族冒泡断链**：桌面端依靠 `linkRaceRoleFamilies` 启动期自愈将赛马角色会话（`raceId`）挂接至宿主 `parentId`（契约 250），全量会话宇宙中角色会话的最新活动时间可直接自底向上冒泡至宿主；但移动端受 `isRemoteVisible` 安全白名单限制，`session.list` 一律排除了角色会话，导致手机端家族宇宙内缺失了「角色会话 -> 宿主」这一关键血统边，宿主会话只能按自身旧 `updatedAt` 排序而严重沉底；
    2. **梯队接管缺位**：移动端「进行中优先」（`sortKey === 'status'`）排序此前纯粹依据会话自身 `statusRank(s.status)`，而赛马执行期间所有回合都发生于角色会话，宿主自身 `status` 通常为 `idle` 或 `closed`（归入最末第 3 梯队），未按名下活跃赛马的态势进行梯队接管。
  - **② 服务端 activeAt 投影扩展（`src/shared/remote.ts`、`mobile/src/rpc/protocol.ts`、`src/main/remote/raceProjection.ts`）** —— 在 `RemoteRaceGroup` 增加可选字段 `activeAt?: number`（角色会话最大 `updatedAt`）。`toRemoteRaceGroup` 遍历赛马名下各角色会话的 `SessionMeta` 动态聚合最大 `updatedAt` 并下发，无角色会话时安全缺省（不下发，客户端向后兼容回落 `updatedAt`）。
  - **③ 客户端家族后代节点内存合成（`mobile/src/components/sessionTree.tsx`）** —— 新增纯函数 `raceFamilyUniverse(universe, signals)`：为名下有赛马活动的每个宿主，在排序期内存合成一个挂在宿主 `parentId: hostId` 下的虚拟家族后代节点（`__race__${hostId}`，`updatedAt: activeAt`）。该节点仅在计算 `computeFamilyTimestamps` 时生效，不进展示集、不落盘、不篡改会话自身 `updatedAt`，与桌面端家族冒泡机制严格同口径。
  - **④ 赛马信号与状态排序梯队接管（`mobile/src/components/RaceStatusPill.tsx`、`mobile/src/components/sessionTree.tsx`）** —— 在 `RaceStatusPill.tsx` 抽象 `RaceSortSignal` 接口与 `raceHostSignals(races)` 纯函数，宿主提示复用 `mobileRaceHintForSession` 保证与卡片状态图标单一真源；`sortSessions` 扩充第 5 参数 `raceSignals`，其 `rankOf` 函数在宿主自身处于空闲梯队（`own < SESSION_STATUS_RANK.idle` 时以自身为准不越权）时，由赛马提示接管梯队：`hint === 'running'` 接管为 `running` 梯队（0），`hint === 'awaiting'` 接管为 `awaiting` 梯队（1），兼顾自身明确状态的权威性。
  - **⑤ 首页与搜索页同构接线（`mobile/src/pages/HomePage.tsx`、`mobile/src/components/SearchSheet.tsx`）** —— 首页列表传参 `raceSignals` 驱动排序；搜索抽屉空搜索「最近活跃」列表通过 `raceFamilyUniverse` 补齐家族边，消除跨页面排序口径漂移。
  - **⑥ 研发规范沉淀** —— 根目录 `AGENTS.md` 契约 22（会话展示时间与家族排序键解耦契约）补充移动端赛马角色家族冒泡合成与梯队接管强制约束。
  - **⑦ 验证** —— 新增与受影响测试 **4 个套件 39 项单测 100% 绿灯**：
    1. `src/main/remote/raceProjection.test.ts`：角色会话最大 `updatedAt` 聚合与缺省不下发断言；
    2. `mobile/src/components/RaceStatusPill.test.ts`：`raceHostSignals` 提示同口径与 `activeAt` 取最大值及缺省回落断言；
    3. `mobile/src/components/sessionTree.test.ts`：赛马合成家族节点冒泡把宿主顶起、空闲宿主进 running/awaiting 梯队、会话自身明确状态不被越权改写、合成节点不改写宿主真实 `updatedAt` 4 项断言；
    4. `mobile/src/pages/HomePage.raceSort.test.tsx`：端到端 DOM 顺序渲染断言（默认「最近更新」赛马在跑宿主排在已完成对话之前、「进行中优先」进 running 梯队居首胜过更旧的普通 running 对话、赛马已完成对照不误顶起）；
    5. 契约 203 可失败性反向自检已实测（变异 ① 关掉家族合成节点导致 3 项用例报错报红；变异 ② 关掉梯队接管导致 2 项用例报错报红；变异 ③ 投影去掉 `activeAt` 导致 1 项用例报错报红，还原后全部复绿）；
    6. 全量移动端测试 1105 项通过；`npm run scope:check` 验证本改动范围文件全部受控。
    **待用户实测**：手机端在存在正在运行的赛马时打开首页，验证默认「最近更新」与「进行中优先」排序下赛马宿主均浮动在列表前列。
- **★ 赛马 AI 初审意见产出物全关口可达与回看闭环（2026-09-30，功能设计遗漏收口，契约 281，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：
  - **① 痛点与根因（功能设计遗漏收口）** —— 用户在手机端赛马进入执行环节后查看产物，报障「回看看不到初审意见呢？」（附截图：阶段处于「执行」进行中，产物区列出方案 A/B/C、反驳 A/B/C、最终方案，唯独缺少 AI 初审意见）。根因在于 AI 初审意见此前在双端均只被当作「采纳决策前的一次性辅助提示」，仅内联在选策略（桌面 `AdoptStep` / 手机 `awaitingDecision`）分支里；一旦采纳（suggest 模式用户确认采纳、auto 模式自动采纳、或 designate 赛前预决策自动采纳），该分支即被卸载，初审推荐结论与详情在出方案等待窗口、方案评审关口（`ReviewStep`）、电路阶段回看（`readOnly`）以及产物区全部没有入口，导致用户在后续环节或赛后回看时完全找不到初审意见。
  - **② 桌面端横幅抽离与全关口复用（`src/renderer/src/components/race/JudgePanel.tsx`）** —— 提取自包含详情放大弹层（`ArtifactZoom`）的 `PreJudgeBanner` 纯组件（调用方零接线）；除采纳决策关口保留采纳/忽略动作外，在出方案等待窗口（`Working`）、最终方案评审关口（`ReviewStep` 顶部）以及电路历史回看（`readOnly`，包括无最终方案与有最终方案两分支）均常驻挂载 `actions=false` 的只读初审横幅，展示推荐策略、一句话总结与「展开」详情弹窗入口。
  - **③ 移动端决策卡同构横幅（`mobile/src/components/RaceDecisionCard.tsx`）** —— 同样抽象自包含的 `PreJudgeBanner`；在 `awaitingDecision`（含采纳/忽略动作）、`awaitingFinalize`（定稿评审只读横幅）与出方案等待窗口（`adoptStrategy && !hasFinalPlan` 伴随 `WaitingCard` 只读横幅）三分支全覆盖，消除决策后的信息断层。
  - **④ 移动端产物区「初审详情」芯片常驻可达（`mobile/src/pages/RacePage.tsx`）** —— 手机端当时无桌面式电路节点历史回看（2026-11-26 已补齐步骤条只读回看，见本文件末节），产物区是贯穿所有阶段与赛后回看的总入口。在 `deliveryChips` 中新增 `kind: 'preJudgeDetail'` 交付产物芯片（展示引擎图标与模型名称），点击直通 `RaceArtifactSheet` 查看器；正文复用 `race.artifact kind='preJudgeDetail'` RPC 端点按需拉取，与桌面详情弹窗同源，彻底根治赛马中后期与完赛后无法回看初审意见的缺陷。
  - **⑤ 研发规范沉淀** —— 根目录 `AGENTS.md` 固化沉淀第 281 条契约「赛马 AI 初审意见产出物全关口可达契约（强制）」。
  - **⑥ 验证** —— 双端针对回看、定稿评审、出方案等待与产物芯片补充 8 条严密回归用例（`JudgePanel.preJudge.test.tsx` 4 例、`RaceDecisionCard.test.tsx` 2 例、`RacePage.test.tsx` 2 例）；全部通过契约 203 能红反向自检（禁用横幅/芯片条件断言即刻报红，恢复即绿）；三套件 22/22 绿，赛马相关套件 109/109 绿；`typecheck:mobile` 与代码规范静态门禁全部通过。
- **★ 赛马各环节产物魔法贴（选区引用）双端交互收口 · 完赛与环节产物一键引用到对话 · RaceArtifactSheet 与 RaceStatusPill 引用闭环 · 产物快照去重与混合信封序列化（2026-10-01，功能设计补齐，契约 302，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：
  - **① 痛点与根因（功能设计遗漏收口）** —— 赛马完赛或推进到特定阶段后，会产生各环节成果（最终方案 finalPlan、各选手方案 planA/B/C、反驳与辩护 rebuttalA/B/C、AI 初审意见 preJudge、独立审计报告 audit）。此前这些产物只能在独立弹窗或全屏抽屉中只读查阅，无法直接带入当前输入框向 AI 追问或对比；手动复制粘贴繁琐且会丢失产物角色与来源元数据。此外，移动端赛马详情页产物抽屉（`RaceArtifactSheet`）缺乏直接引用回写宿主草稿能力，状态横条产物摘要未压平空白导致短文本假省略号，多类选区混合投递时信封导语被误标为单一类型，属于典型的大模型赛马交付成果消费链路「功能设计遗漏与双端交互收口」。
  - **② 双端状态横条完赛产物平铺与一键引用（`RaceStatusPill.tsx`）** —— 1) 桌面端与移动端输入框上方赛马横条在完赛（`stage === 'done'`）且持有方案时保持常驻，原地点击展开区平铺全量产物清单（`getRaceArtifactEntries` 汇集最终方案、选手方案、反驳、初审详情与审计报告）；2) 每项产物提供「查看」只读放大与「引用到对话」操作；3) 产物摘要压平与截断处理（`artifactSummaryPreview`）：预先压平空白后超 50 字符才截断加省略号，彻底杜绝短文本假省略号；4) 移动端点击「引用到对话」将选区标记写入当前会话草稿并弹出轻量 Toast `raceQuotedToChat`（**2026-11-17 收口：改为 `addDraftSelection` 结构化魔法贴，不再把产物 Markdown 原文贴进草稿，见下文 2026-11-17 条目**）。
  - **③ 移动端赛马详情页产物抽屉引用全链路闭环（`RaceArtifactSheet.tsx`、`RacePage.tsx`）** —— 1) 移动端赛马大厅产物区点击各环节芯片唤起全屏抽屉（`RaceArtifactSheet`）时，底部操作栏新增「引用到对话」（`raceQuoteToChat`）快捷按钮；2) `RacePage.tsx` 实现 `handleQuoteArtifact`：组装 `RaceArtifactSelection` 魔法贴标记追加进宿主会话草稿（**2026-11-17 起改为 `addDraftSelection` 注入结构化胶囊并透传产物 kind**），触发 `haptics.impact('light')` 轻触感反馈与 Toast 提示，随后自动通过哈希路由平滑跳回宿主会话（`#session/<id>`），让用户在输入框中立即可见引用胶囊并继续输入；3) 宿主会话已被物理删除时（`!parentSession`），引用按钮自适应安全隐藏，与返回导航保持同构防御。
  - **④ 产物魔法贴精准去重与重定稿兼容（`chatStore.ts`）** —— 扩展输入框选区管理 `addSelection`：对赛马产物按 `raceId + kind + text` 快照三元组对账去重；多次连点同一产物不会重复插卡刷屏；当裁判重新修订定稿（finalPlan）生成新版本方案、正文发生实质变化时，自动放行再次引用，兼顾防刷屏与版本演进感知。
  - **⑤ 混合多类型选区序列化与导语分流（`selectionChips.ts`）** —— 选区序列化器 `serializeSelections` 支持代码片段、终端快照、页面批注与赛马产物混合投递；当引用了赛马产物等多类选区时（类型数 > 1），信封导语自动分流至通用混合导语 `ENVELOPE_INTRO_MIXED`（`【以下是我引用的代码片段、终端输出与赛马产物】`），根除多类型选区被误标为单一类型的导语错位；清理缩进与 `selectionLineCount` 死代码。
  - **⑥ 双端协议与国际化规范对齐（`remote.ts`、`types.ts`、i18n）** —— 1) 契约显式互指：在 `types.ts` 与 `remote.ts` 补充注释明确桌面本地 `RaceArtifactEntry.kind`（`preJudge`）与远程 RPC `RemoteRaceArtifactKind`（`preJudgeDetail`）的映射关系，保持线上协议向后兼容；2) 双端 i18n 键名与排版对齐：统一使用 `raceQuoteToChat`（引用到对话）与 `raceQuotedToChat`（已引用产物到输入框/草稿），消除移动端异化孤儿键 `raceQuotedToDraft`。
  - **⑦ 研发规范沉淀** —— 根目录 `AGENTS.md` 沉淀第 302 条契约「赛马环节产物魔法贴引用与双端闭环及选区快照去重契约（强制）」。
  - **⑧ 自动化测试与工程验证** —— 1) 移动端产物抽屉测试 `RaceArtifactSheet.test.tsx` 8/8 PASS；2) 双端代码与类型检查通过；3) 契约 203 能红反向自检已实测。
- **★ 移动端赛马产物区反驳报告属格正名 · 消除「反驳 A」及物动宾歧义 · 改为「A 的反驳」（2026-10-01，功能设计遗漏与文案交互收口，契约 177，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：
  - **① 痛点与根因（功能设计遗漏收口）** —— 用户附手机端赛马详情页实拍截图反馈「这文字不应该叫“反驳A”吧，感觉被反驳了。」。赛马详情页移动端在产物区展示选手反驳报告时，原词条直接将英文标签直译为 `反驳 {letter}`（渲染为「反驳 A」/「Rebuttal A」）。在中文语境下，「反驳」作为动词前置加代号（“反驳 A”）默认形成及物动宾短语（“反驳 [对象 A]”），在阅读直觉上极易被误读为“针对方案 A 的反驳”或“方案 A 被反驳了”；而事实上该产物是选手 A 自身针对其余对手产出的反驳与辩护报告，主体和作者正是选手 A（芯片右侧亦标注着选手 A 的引擎与模型名）。
  - **② 词条结构由动宾式调整为偏正属格表达（`zh.ts` / `en.ts`）** —— 1) 中文：`raceArtifactRebuttal` 由 `'反驳 {letter}'` 调整为 `'{letter} 的反驳'`（渲染为「A 的反驳」、「B 的反驳」、「C 的反驳」），明确表达归属关系，彻底消除“被反驳”的语义倒错；2) 英文：`raceArtifactRebuttal` 同步调整为 `"{letter}'s Rebuttal"`（渲染为「A's Rebuttal」），双端占位符 `{letter}` 严格对齐；3) 产物全屏抽屉（`RaceArtifactSheet`）标题同步显示为 `A 的反驳`，与副标题模型名形成自洽的「作者 $\to$ 模型」格式塔认知。
  - **③ 网格排版与视觉几何保持（`RacePage.tsx`）** —— 修正后的 `A 的反驳` 仅 4 字符，与左列 `方案 A`（3 字符）在双列等宽网格（`grid-cols-2 gap-1.5`）中保持高度对称，完全不挤占右侧模型名宽度，各端排版零抖动。
  - **④ 研发规范沉淀** —— 根目录 `AGENTS.md` 契约 177 补充反驳产物芯片属格规范：「各选手反驳产物芯片统一采用偏正属格表达（中文「`{letter} 的反驳`」、英文「`{letter}'s Rebuttal`」），严禁使用动宾式「反驳 {letter}」引发被反驳歧义」。
  - **⑤ 验证** —— 1) `mobile/src/pages/RacePage.test.tsx` 同步断言更新并通过（13/13 PASS）；2) `test/i18nParity.test.ts` 占位符双向核验全绿；3) `npm run typecheck`（Node + Web + Mobile + 四道 AST 守卫）零错误全通过；4) `npm run scope:check` 通过。
- **★ 移动端赛马产物引用与抽屉查看收口 · 单源本地审计摘要兜底 · 准入对齐与换场状态复位（2026-10-02，功能设计遗漏收口，契约 302，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：
  - **① 痛点与根因（功能设计遗漏收口）** —— 在产物引用（契约 302）落地后的深度对抗式代码审查与双端对齐核对中，揪出 4 处阻断性及体验缺陷：
    1. **引用优先级倒置（致命逻辑缺陷）**：`RaceStatusPill` 的 `handleQuoteKind` 在缓存未命中时，先判断本地 issues 列表 / summary 并直接引用本地摘要，完全短路了本该调用的 `loadRaceArtifact` 异步全文拉取，导致凡有 issues 的未通过审计与初审详情永远无法引用全文；
    2. **抽屉缺兜底致 issues-only 审计呈空态**：服务端 RPC `race.artifact` 对 `audit` 只回传 `body`，空正文归一化为空串；抽屉若无缓存且无 `fallbackText` 会判定为「暂无内容」空态。`RacePage` 传了本地 issues 生成的 fallbackText，而 Pill 抽屉漏传，导致从横条点「查看」呈现空白；
    3. **条目准入与抽屉 Tab 门控脱节**：Pill 条目用 `if (race.audit)` 出行，而抽屉 Tab 用 `hasBody || issues.length`，导致出现点击后在抽屉内找不到对应 Tab 的死行；
    4. **换场未复位导致幽灵抽屉弹出**：复位 effect 仅依赖 `race` 是否为空，`race.id` 切换（换场）但旧赛马仍在抽屉态时，`viewArtifactKind` 残留上一场的类别，新场无此类别时弹出空标题+空正文抽屉；
    5. **标题标签跨层级割裂**：Pill 条目「方案 A/B/C」与抽屉 Tab「选手 A/B/C」名称不一，初审「初审」与抽屉 Tab「初审详情」不一。
  - **② 解决方案与落地细节** ——
    1. **引用优先级锁死（`RaceStatusPill.tsx`）**：重构 `handleQuoteKind` 流程为「缓存命中 → 异步拉取全文（`loadRaceArtifact`）→ 网络失败才降级本地摘要」，注释明确保留顺序；
    2. **本地审计摘要单源纯函数（`auditSummaryFallback`）**：在 `RaceStatusPill.tsx` 提取并导出 `auditSummaryFallback(audit, t)`，`RacePage` 与 `RaceStatusPill` 抽屉共用该函数作为 `fallbackText`，消除重复实现与文案漂移；
    3. **初审详情兜底对齐**：初审详情正文缺失时回落 `summary`，对齐桌面端 `detail || summary` 口径；
    4. **准入门控同构**：条目准入对齐为 `race.audit.hasBody || race.audit.issues.length`，根除死行；
    5. **换场原子复位**：复位 effect 依赖改为 `race?.id`，换场或退出时原子复位 `setOpen(false)` 与 `setViewArtifactKind(null)`；
    6. **标签同源（`RaceArtifactSheet.tsx`）**：抽屉 Tab 标签统一为 `raceArtifactPlan`（方案 A/B/C）与 `racePreJudgeDetail`（初审详情），与横条条目 100% 同源；
    7. **抽屉去硬线规范（契约 1）**：抽屉 Header、Tab 栏移除水平实线 `border-b`，依靠自然留白与字阶呼吸过渡；底部操作栏采用 35% 极细半透明微线与毛玻璃悬浮。
  - **③ 研发规范沉淀** —— 根目录 `AGENTS.md` 契约 302 增补产物引用全文优先、本地摘要单源兜底、Tab 门控与标签同源规范。
  - **④ 验证** —— 双端针对准入对齐、换场复位、全文拉取优先与本地摘要降级进行全链路代码审计；静态类型与多语言字典全面对齐；待并发依赖恢复后执行自动化测试套件。
- **★ 手机端赛马产物魔法贴全链路 · 引用入口注入结构化 `race_artifact` 胶囊 · 远程 RPC `selections` 与队列投影打通 · 草稿/发送/排队/Steer/回退/预览六面同构（2026-11-17，功能设计遗漏收口，契约 302 / 597，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：
  - **① 痛点与根因（功能设计遗漏）** —— 用户附手机截图报「手机端怎么没有赛马产物的魔法贴，手机端是原文展示的」。契约 302 当时只落地了桌面端 `chatStore.addSelection` 魔法贴通道；手机端引用入口仍用 `formatRaceArtifactSnippet` 把 Markdown 原文拼进 `drafts`，且远程 `session.send` / `goalSet` / `enqueue` / `steerQueued` 与队列投影（`RemoteQueuedItem` / `RemoteQueueConsumedItem`）均无 `selections` 字段 —— 漏了「同一交互的手机端入口 + 远程协议承载 + 回退/队列重建」。
  - **② 引用入口与草稿态（`RaceStatusPill.tsx` / `RacePage.tsx` / `RaceArtifactSheet.tsx` / `remoteStore.ts` / `AttachmentDraftRow.tsx`）** —— 引用改为 `buildMobileRaceArtifactSelection` + `addDraftSelection`（按 `raceId + artifactKind + text` 去重）；`onQuote` 透传产物 kind（切 Tab 后不再错标）；草稿行渲染「🐎 标题 (角色)」胶囊，点击以 `localSelection` 本地 Markdown 预览、`×` 只删引用；纯引用空文本可发送。
  - **③ 发送 / 排队 / Steer / 回退（`useSessionSendAndQueue.ts` / `useSessionActions.ts` / `useQueueTransitions.ts` / `SessionQueueRows.tsx`）** —— 发送前 `composeWithSelections` 前置标记并携带结构化 `selections`；本机队列项持内存态 `localSelections` 完整快照（持久化剥离）；失败回填、队列编辑、本机派发与 `session.undo` 统一 `extractSelections` 还原干净正文 + 胶囊；队列行与吸顶胶囊去 `(race:…)` 机器出处。
  - **④ 远程协议与引擎双轨（`rpcShared.ts` / `rpcHandler.ts` / `rpcSessionControlHandlers.ts` / `SessionManager` / session coordinators / `messageFold`）** —— `ingestSelections` 仅放行 `race_artifact`（≤20 张、正文上限、缺正文从赛马权威群组回补）；四条会话 RPC 放行纯选区空正文；引擎收 `serializeSelections` 信封，消息库/气泡留短标记 `displayText` + `selections`；`autoTitleRemote` 剥离标记并回退产物标题；队列快照与消费通知同批投影 `selections`。
  - **⑤ 展示（`MessageBubble.tsx` / `SelectionViewSheet.tsx` / `QuestionPin.tsx`）** —— 气泡 `SelRefChip` 补 `race_artifact` 马标图标；快照抽屉补赛马产物 Markdown 分支（无折行切换、保留角色标签）；吸顶提问胶囊去机器出处。
  - **⑥ 验证** —— 定向 18 文件 / 352 例全绿（新增 `rpcHandler.raceArtifactSelections.test.ts` 5 例 + `SessionPage.fileChips.test.tsx` 4 例等）；`npm run typecheck` 四段 + 全链静态门禁通过；`check-reuse --parity` / `rpc-wire-parity-guard` / `scope:check` 通过；按契约 417 未跑全量，真机 PWA 引用 → 发送 → 跨端气泡与队列展示**待用户实测**。
- **★ 赛马「引擎 · 模型」展示位 claude 别名槽位正名（2026-10-02，功能设计遗漏收口，契约 321）**：用户在赛马审计卡上看到 `Claude Code · sonnet · max`，而 `~/.claude/settings.json` 里已用 `ANTHROPIC_DEFAULT_SONNET_MODEL` 把 sonnet 槽位转接到第三方网关模型 —— 卡上显示的槽位名会被读成「跑的就是 Sonnet」，与真实下发的模型不符（手机端同样问题）。根因：Claude Code 的会话 `modelId` 存的是**别名槽位**（sonnet/opus/haiku/fable/default/custom）而非模型名，`@shared/claudeModelLabels`（契约 171）早已为输入框/模型选择器解决了这件事，但**赛马所有展示位都直接打印 `cfg.modelId` 原文**，从未接入该真源 —— 属「别名正名只规划了模型选择器、漏了赛马展示面」的功能设计遗漏。落地：
  - **① 共享层单一真源扩展（`src/shared/claudeModelLabels.ts`）** —— 新增纯函数 `engineRoleModelLabel(engine, modelId, claudeLabels, lang, opts?)`：claude 走既有 `claudeModelLabel`（网关映射 → 真实模型名；无映射 → 内置友好名如 `Claude Sonnet`）；其余引擎的 `modelId` 本身可读，原样返回（绝不猜测、绝不改写）。**展示专用**，下发值恒为别名槽位，不参与任何路由。
  - **② 桌面端统一取数 hook（`src/renderer/src/hooks/useEngineCatalogs.ts` 的 `useEngineModelLabel`）** —— 读取 `chatStore.claudeModelLabels` 与界面语言，默认 `short: true`（赛马各展示位都是窄列，只出真实名、不附「（Sonnet）」后缀）。消费方：`RaceView.tsx` 的 `roleSubtitle`（选手泳道/执行者/审计卡）、`JudgePanel.tsx`、`ArtifactsPreview.tsx`、`RacePitWall.tsx` 芯片 tooltip。
  - **③ 跨端投影与移动端同构** —— `RemoteRaceGroup`（`src/shared/remote.ts` 与 `mobile/src/rpc/protocol.ts` 双份协议）新增 `modelLabels?: Record<string, string>`；主进程 `raceProjection.ts` 的 `claudeRaceLabels()` **惰性求值**（角色里没有 claude 就不读盘 —— `readClaudeAliasModelMap` 每次都要 `stat` settings.json），单次求值避免重复读盘，与桌面 `claudeModelLabels` / 手机端 `SessionToolbar` 同源同值。移动端消费方：`RacePage.tsx`（角色行 + 产物芯片）、`RaceLaneSheet.tsx`（抽屉头部 meta）、`RaceArtifactSheet.tsx`（产物顶栏，经 `modelLabels` prop 传入）；发令/调参抽屉（`RaceFireSheet.tsx` / `RaceTuneSheet.tsx`）的模型选项行同样按映射改写标签。
  - **④ 研发规范沉淀** —— 根目录 `AGENTS.md` 沉淀第 321 条契约「赛马展示面 claude 别名槽位正名与跨端同源契约（强制）」。
  - **⑤ 验证** —— `npx vitest run src/shared/claudeModelLabels.test.ts src/main/remote/raceProjection.test.ts mobile/src/components/RaceArtifactSheet.test.tsx` 31 例全绿（含新增「claude 别名被网关转接时显示真实模型名而非裸槽位名」「未配映射回落内置友好名」「非 claude 引擎原样返回」「无 modelId 返回空串」「角色里有 claude 才投影 modelLabels」）；`src/renderer/src/components/race/` 全套件 65 例全绿（含 `RaceView.auditCard.test.tsx` 新增的审计卡真实模型名断言）；`npm run typecheck:node` 零错误。
- **★ 赛马中断恢复闭环（一键就地继续 · 提示词续跑保真）与全链路状态呈现收口（短名徽标 · 累积走针 · 单一 loading · 审计实时进展）（2026-10-02，功能设计遗漏收口，契约 94 / 271 / 273，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：用户在真实赛马场景连续反馈多处交互与状态机割裂痛点 —— 1)「赛马 rail，中断的赛马点击“继续”按钮只是给我弹开赛马页，并没有继续，还需要我在赛马里点继续？」；2)「这个赛马我点击继续，怎么是重发一遍任务卡而非“继续任务”」；3)「“者”是啥，显示不全啊」；4)「rail 行怎么两个 loading？」；5)「中断后继续的赛马，rail 里的时间就是继续后的时间，合理吗？」；6)「审计中怎么看不到实时进展」。根因排查与全链路收口落地如下：
  - **① 横条中断恢复一键就地直达（`RaceStatusPill.tsx` / `raceStore.ts` / `src/shared/race.ts`，契约 94 例外收口）** —— 根因：契约 94 原强调重跑入口收归环节上下文，导致横条右侧 4 个短按钮（去决策/去定稿/继续/放行）共用 `goRace()` 仅开赛马页；其中「去决策/去定稿/放行」需要进入页面上下文选择策略、写批注或阅读审计全文，但「继续」（`race.resume`）是唯一无需任何额外输入的直接执行动作，导致横条上的「继续」成了只导航不执行的假按钮。收口：1) 共享层 `src/shared/race.ts` 抽象 `raceResumeDirectly(race)` 唯一真源（非 done/config、未结算 attention 且 `interrupted === true`）；2) 桌面端 `RaceStatusPill.tsx` 短按钮改接 `handleShortAction`，双判据 `shortActionKey === 'raceStatusGoResume' && raceResumeDirectly(race)` 就地调用 `resumeRaceById(race.id)`，挂载 `resuming` 在途态防连点，失败在 `finally` 中通过 `refreshRace` 拉取权威快照自愈（杜绝乐观清除打断留下「已恢复」假象）；3) 桌面 `raceStore.ts` 补齐显式 `raceId` 的 `resumeRaceById`（横条在对话页时 `activeRaceId` 为 null，无参版本会静默 return）；4) 移动端 `mobile/src/components/RaceStatusPill.tsx` 补齐同款独立「继续」按钮，复用 `raceResumeDirectly` 单一真源，配备 `resuming` 状态机与 Toast 反馈，错误档仍保留可用（`race.resume` 正是错误横幅「重试当前阶段」的同款动作）；5) 研发规范沉淀至 `AGENTS.md` 契约 94 追加「唯一例外 = 中断恢复（继续）」。
  - **② 中断恢复提示词续跑保真与会话绑定（`src/main/race/RaceOrchestrator.ts` / `src/shared/race.ts`，契约 94 提示词口径）** —— 根因：执行（building）与修复（repairing）阶段的产物是**文件改动**，中断恢复时此前编排器 `runBuilding` / `runRepairTurn` 无条件重发首试完整任务卡（`builderPrompt(g.finalPlan)` / `repairPrompt(issues)`），把整份最终方案或问题清单从头再发一遍，导致模型丢弃已完成的一半改动甚至推翻重来。收口：1) `RaceGroup.buildingStartedFor?: string` 与 `RaceRepairRound.builderStartedFor?: string` 记录收到过方案/清单的具体 builder 会话 ID（**存会话 ID 而非布尔**：若会话被外部删除后 `ensureRole` 重 spawn 空白会话，布尔仍为 true 会导致向空白会话发送「继续」，存会话 ID 则能在 ID 不匹配时自然退回整份方案）；2) 中断恢复时比对会话 ID 一致则改发 `continueBuildPrompt()`（「刚才的回合中断了，请从中断点继续完成任务…」）；不一致或未发送过则发完整 `builderPrompt` / `repairPrompt`；3) 切离 building 阶段时清空标记；4) 遇 `AUTOMATED_PROMPT_BLOCKED` 安全门拦截仅在**本次是首发（`!resuming`）**时撤回标记（标记已指向当前会话时方案此前确已送达，被拦的只是「继续」，无条件撤回会导致下次恢复重发整份方案，退回原始 bug）；5) `resume()` 增设 `resuming` 全阶段在途守卫防双端同点并发冲突。
  - **③ 赛马审计阶段实时进展可见性（`RaceView.tsx` / `RaceAuditCard.tsx`，契约 271）** —— 根因：审计是长耗时回合（数分钟），编排器 `race.sessions.auditor` 与投影 `roleViews.auditor.activity` 数据完整，但桌面 `AuditCard` 在 `stage === 'auditing'` 时仅渲染静态占位 BrandHero + 静态文案，手机端仅转圈无实时进展。收口：1) 桌面端 `AuditCard` 现场分支复用 `RaceLane` 实时流管线（自带 hydrate/pinHistory/贴底跟随/审批直通卡），仅在 auditor 会话已存在时渲染（无会话时退回如实等待态，防 `changesDigest` 扫描窗口谎报「已停止」）；2) 现场分支加 `!review` 防重审窗口打开回环回看时 trigger 报告被新一轮实时泳道顶掉且谎报「已冲线 🏁」；3) `zoomable` 同步允许回看展开；4) dock 容器补 `min-h-0` 防矮窗内容溢出；5) 移动端 `RaceAuditCard` 现场分支将静态文字升级为**可点的实时活动行**（展示 `roleViews.auditor.activity`），点击调用 `onOpenLane('auditor')` 直达 `RaceLaneSheet` 全屏查看；门去掉 `!audit` 限制，使重审窗口（已有旧 FAIL）依然能显示当前实时活动行。
  - **④ 角色徽标短名单一真源与末字截断根除（桌面/移动 `RaceStatusPill` / `RacePitWall` / `RaceLaneSheet` / `RaceView`，契约 273）** —— 根因：代码粗暴使用 `title.slice(-1)` 取末字当徽标，导致「执行者」截为「者」、「审计」截为「计」。收口：桌面 `raceRoleShortKey` + 移动端 `MOBILE_ROLE_SHORT_KEYS` 规范化映射为标准短名（执行/审计/裁判/初审/A/B/C），全仓 9 处调用点（两端 pill、展开行、RacePitWall、RaceLaneSheet、RaceView 泳道与 LaneZoom）彻底替换末字截断 `slice(-1)`。
  - **⑤ rail 行单一 loading 与阶段累积走针（双端 `RaceStatusPill` / `RaceView.tsx`，契约 273）** —— 根因：左侧整场 running 状态与右侧成员 chip 运行态同时渲染 `BrandSpinner` 形成多重 loading 视觉混乱；走针只看 `stageAt`（当前在飞窗），中断恢复清 `stageAt` 后从 0 重走，同屏 rail 与统计卡、审计卡数据割裂。收口：1) 左侧已有整场 running 状态指示，成员 chip 运行态由重复的 `BrandSpinner` 改为静态 `bg-accent` 实心圆点，杜绝同屏多重 loading；2) 两端 rail 走针口径由纯在飞窗改由 `@shared/race.stageAccumulatedMs(stats, stage)`（已结算累计）+ 在飞窗实时增量合并呈现，跨中断/恢复不归零；3) 桌面 `AuditElapsed` 同步改吃该口径，消除同屏三块表不同数的割裂体验。
  - **⑥ 自动化测试与工程验证** —— 1) 新增主进程回归测试 `src/main/race/RaceOrchestrator.resumePrompt.test.ts` 10 例（覆盖 building 首发方案、中断恢复发继续、切离阶段清标记、安全门首发撤回/重试不撤回、重 spawn 空白会话退回整份方案、resume 在途守卫防双发等）；2) 桌面端 `RaceStatusPill.render.test.tsx` 10 例（覆盖一键继续直达、放行不抢档、失败快照自愈、徽标短名非末字残片、单一 loading、阶段累积计时）；3) 移动端 `RaceStatusPill.render.test.tsx` 6 例（覆盖一键继续直达、正常跑无继续按钮、错误档继续仍在、展开行徽标短名、阶段累积计时）；4) 桌面端 `RaceView.auditCard.test.tsx` 11 例（覆盖实时泳道渲染、无会话等待态、重审窗口回看 trigger 报告不谎报已冲线、AuditElapsed 累积走针）；5) 移动端 `RaceAuditCard.test.tsx` 8 例（覆盖可点实时活动行、点击直达 RaceLaneSheet、重审窗口活动行可见）；6) 共享层 `src/shared/race.test.ts` 25 例（覆盖 `raceResumeDirectly` 与 `stageAccumulatedMs` 纯函数）；7) 全量用例均通过契约 203 可失败性反例自检（回退实现即转红）；8) 桌面、移动端与主进程套件 236 项测试全绿。
- **★ 赛马「调整角色」按当前环节过滤可调角色 · 补齐执行者/审计（2026-10-06，功能设计遗漏补齐，契约 94，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：用户报障「赛马调整选手，实际能调整的选手和本赛马的环节不匹配，比如独立审计就没法调整呢」—— 独立审计阶段审计停摆横幅文案明写「可调整/更换审计角色后点重试当前阶段」，点开的「调整角色」弹窗却只有 选手A/B/C + 裁判，**没有审计行**，文案成了空头支票。判据为**功能设计遗漏**：同一「按环节调整角色」交互，只规划了规划/裁判两个环节的可调角色，漏了执行者与审计。
  - **① 根因（跨端同向缺项）** —— 桌面 `RoleTuneDialog.tsx` 硬编码 `[...RACER_ROLES, 'judge']`、手机 `RaceTuneSheet.tsx` 硬编码 `['racerA','racerB','racerC','judge']`；主进程 `RaceOrchestrator.updateRole` 对非 racer/judge 的角色**静默 return**（无 `updateAuditor`/`updateBuilder`）；手机 RPC `rpcHandler.raceUpdateRole` 用 `RACER_ROLES` 白名单**硬拒** auditor/builder；且 `resume` 对 auditing 走 `ensureRole('auditor')` 会**复用旧会话**，即便绕过也换不掉审计员。
  - **② 单一真源（`src/shared/race.ts` 新增 `tuneableRolesForStage(stage, eliminated)`）** —— 按当前环节过滤可调角色：双规划/交叉反驳→参赛选手；裁判融合→选手+裁判；执行→执行者；独立审计→审计；修复回环→执行者+审计（修复中可预置审计员）；config/done→空集；`preJudge` 永不入列。与 `raceProjection.roleActive` 的环节归属同源同口径，双端弹窗共用（桌面 `RoleTuneDialog`、手机 `RaceTuneSheet`）。
  - **③ 主进程 `updateBuilder`/`updateAuditor`（`RaceOrchestrator.ts`）** —— 与 `updateJudge` 同语义：引擎/模型变更弃用旧会话（保留可回看），对应环节进行中或停摆时保存即自动重跑该步（复用既有 `resume()` 阶段调度，building→`runBuilding`、auditing→`runAuditing`、repairing→修复回合+重审）。**顺序铁律：先落配置 → 过守卫 → 才叫停旧会话 → resume**（先杀后查会让旧链以 superseded 静默死亡、新链不起、`g.error` 又被清 ⇒ 双端无横幅、赛马永久静默卡死，对抗审核逮出并回归测试钉死）；守卫在「并发 resume 在跑」或「别的角色回合在飞」时只落配置不重跑，但**换引擎且目标会话空闲时仍弃用它**（否则下一轮 `ensureRole` 复用旧引擎会话，与「改引擎或模型会重建会话」文案矛盾）；**绝不动在飞的目标会话**（builder 在飞时删其引用会让 `changesDigest` 落空摘要误判 FAIL）。手机 RPC 白名单由 `RACER_ROLES` 放宽为 `RACE_ROLES`。
  - **④ 文案与投影对齐** —— 双端弹窗标题/按钮改「调整角色」，hint 说明「只列当前环节相关角色；裁判/执行者/审计保存即自动重跑」；`raceProjection.roleActive` 与桌面 `RacePitWall.raceRoleActive` 的 repairing 阶段同补 auditor（此前只认 builder，会让「修复中调整审计员」在手机端角色行被标成非活跃）。
  - **⑤ 验证** —— 新增 `RaceOrchestrator.roleTune.test.ts`（T1–T8，含 M1 静默卡死回归、新引擎真上场、空闲会话弃用）、`RoleTuneDialog.test.tsx`、`RaceTuneSheet.test.tsx`（双端按环节列角色）、`rpcHandler.raceUpdateRole.test.ts`（白名单参数校验）、`raceProjection.test.ts` repairing 双角色 active、`src/shared/race.test.ts` 纯函数 7 例；受影响面 **558 例全绿**，`npm run typecheck`（node+web+mobile 三端 + 守卫链）全绿。
- **★ 赛马「调整角色」打断态入口补齐 · 覆盖全部可调环节（2026-10-06，功能设计遗漏补齐，契约 352，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：用户报障「赛马被应用重启打断后停在审计阶段，顶部只有『继续赛马』，够不着『调整角色』，换不了审计员」。判据为**功能设计遗漏**：「调整角色」入口只规划在**错误横幅**上（门 = `error`），而 `RaceManager.loadPersisted` 对非等人工阶段干净重启只置 `interrupted`、**不写 `error`** ⇒ 错误横幅不渲染 ⇒ 换角色入口全灭，只能沿用原角色重跑；本项是把「调整角色」入口补到**打断态**、并以单一真源覆盖**全部可调环节**（选手/裁判/执行者/审计）。
  - **① 桌面打断横幅补 ⚙（`src/renderer/src/components/race/RaceView.tsx`）** —— `race.interrupted && stage !== 'done'` 的打断横幅内、`继续赛马` 前补「⚙ 调整角色」，门 `tuneableRolesForStage(stage, race.eliminated).length > 0 && !error`。`!error` 兼作**去重键**：审计停摆（`interrupted + error` 并存）由错误横幅既有 ⚙ 覆盖，两处不重复；`config` 阶段 `tuneableRolesForStage('config')=[]` 自然不显示。
  - **② 手机新增页面级打断横幅（`mobile/src/pages/RacePage.tsx`）** —— 手机无打断横幅（打断入口是顶栏 ▶ 播放键），新增页面级打断横幅（置于 `RaceDecisionCard` 之前），门 `tuneableRolesForStage(race.stage, race.eliminated).length > 0 && race.interrupted && (!race.error || errorDismissed)`。`errorDismissed` 项**必需**：手机错误横幅 ✕ 是组件态（`useState`），关掉后若本横幅仍吃持久化 `race.error` 则入口全灭（对抗审核逮出的二次缺口，与桌面 dismiss 后打断横幅接管的行为对齐）。
  - **③ 桌面 JudgePanel 去重（`src/renderer/src/components/race/JudgePanel.tsx`）** —— judging 阶段 `AdoptStep`/`ReviewStep` 自带 ⚙（门无 `!interrupted`），打断态会与横幅 ⚙ 双份；两处 ⚙ 加 `!race.interrupted` 让位（手机 `RaceDecisionCard` 打断即 `return null`，双端同构为 1 个入口）。
  - **④ i18n** —— 新增手机键 `raceTuneInterruptedHint`（zh/en/types 三处齐备，契约 206）；桌面复用既有 `raceTuneRacers`/`raceTuneRacersTitle`，未新增键。
  - **⑤ 验证** —— 新增 `src/renderer/src/components/race/RaceView.interruptedTune.test.tsx`（5 例：审计打断有入口+点击、building 有入口、config 无入口、审计停摆恰一个、judging 恰一个）、`mobile/src/pages/RacePage.test.tsx` 追加打断态 5 例（审计有入口+点开抽屉、健康无入口、审计停摆恰一个、dismiss 后接管、building 有入口）；契约 203「能红」自检三处（收窄桌面门→building 例红、放宽桌面门→审计停摆去重例红、回退手机门→dismiss 接管例红）；受影响面 **156 例全绿**、`npm run typecheck`（node+web+mobile 三端 + 守卫链）全绿。
- **★ 赛马执行/审计环节中途人工补充指令 · 双端泳道内嵌 💬 与图片输入 · 仅引擎受理才回执（2026-10-18，功能设计遗漏补齐，契约 422，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：用户在赛马执行与评审阶段发现模型跑偏时没有任何中途介入通道 —— 只能看、不能补要求，要改只能等回合结束或中止重跑。原设计只规划了阶段级入口（调整角色 / 重试 / 中止），漏掉了「长回合在途人工微调」，属功能设计遗漏。交互结论：短指令用**泳道内嵌输入器**而非独立弹框（弹框会遮住正在判断的执行上下文）；人工介入**只对执行者/审计员**开放，规划/反驳阶段的参赛选手保持同题竞速公平，不提供任何单方入口。
  - **① 双端入口（`src/renderer/src/components/race/RaceLane.tsx` / `RaceView.tsx` / `mobile/src/components/RaceLaneSheet.tsx`）** —— 桌面执行者泳道头部与审计卡头提供 💬，输入器钉在消息流上方内嵌展开；审计卡 `hideHeader`，按钮挂卡头、输入器仍在泳道内；手机在 `RaceLaneSheet` 抽屉头部提供 💬，输入器固定在抽屉头与消息流之间，流区 `min-h-0 flex-1` 自适应收缩不遮挡。触屏 Enter 走原生换行、发送只走按钮（`pointer: coarse` 判定）；桌面 Enter 发送 / Shift+Enter 换行 / Esc 收起，输入法组词期间不触发。
  - **② 投递语义（`src/main/race/RaceOrchestrator.ts` / `RaceManager.ts` / `SessionManager.steer` / `src/main/ipc.ts`）** —— 仅当前在飞的 builder（building/repairing）或 auditor（auditing）回合可接收；`sessionId` 必须等于该角色当前会话且 `pendingTurns` 有在途回合；以适配器 `steer()` 受理为唯一成功判据，成功回执 `{ delivery: 'steered' }`；无 steer 能力、无在途回合、阶段/会话已变一律显式失败并保留草稿，**不做「排队到下一条 prompt」的假成功**（执行/审计常常没有下一条）。用户回显由 `SessionManager` 在引擎受理后补发，编排器不抢跑。
  - **③ 手机 RPC（`src/main/remote/rpcHandler.ts` 的 `race.steer`）** —— 角色白名单仅 builder/auditor；`stage + sessionId + interrupted` 双重校验；文本与图片至少其一；图片落盘为异步，落盘后重检阶段/会话/配置（TOCTOU），失败回 4009 `race_invalid_state` 且不委托编排器。
  - **④ 图片输入与额度（`usePasteImages.addFiles` / `PastedImageTray.tsx` / 手机 `addImageFiles`）** —— 桌面支持粘贴与文件选择，经 `attachmentSaveTemp` 落盘后以路径随指令下发；手机复用统一选图/压缩管线。额度按**目标角色引擎**取 `@shared/mobileImagePolicy`（omp 5 张 / 其余 10 张，7MiB），支持仅图片发送；图片落盘在途时禁发，避免可见缩略图漏出本次发送。
  - **⑤ 竞态与可达性** —— 手机泳道代际守卫：换角色/关闭后迟到回执不得覆盖新泳道草稿或误报成功；角色转停即收起输入器且不自动重开；💬 与图片移除按钮补齐 `aria-label`/`aria-expanded`，新增键 zh/en/types 三处齐备（契约 206）。
  - **⑥ 验证** —— `npm run typecheck`（node / web / mobile + 全部门禁）通过；定向 **32 文件 / 243 例全绿**，含新增 `src/main/race/RaceOrchestrator.steer.test.ts`（受理/拒绝/不排队）、`src/main/remote/rpcHandler.raceSteer.test.ts`（角色白名单/图片闸/TOCTOU）、`mobile/src/components/RaceLaneSheet.test.tsx`（入口可见性/ACK/换道迟到回执）与 `src/renderer/src/hooks/usePasteImages.test.tsx`（选图落盘后才可发送）；真实编排器冒烟观察到 `{ delivery: 'steered' }`。**待用户实测**：执行/审计阶段点 💬 分别发文字、图片、仅图片；确认规划/反驳选手泳道无入口；引擎拒绝时草稿与图片保留。
- **★ 赛马双端成员状态与选场判据收口 · 手机端中止/打断/初审降级不再误显示（2026-10-22，功能设计遗漏补齐，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：同一场赛马在桌面与手机端状态不一致：手机端把用户主动中止（aborted）当「需要处理」；被应用重启打断的角色仍显示「运行中」；AI 初审降级时桌面成员行显示「等待」而泳道显示「已停止」；手机 `RacePage` 终态快捷判定绕过 `failed`。根因是双端各自手写成员状态/选场/角色集合判据（`mobileMemberStatus` 缺 `failed`/`interrupted`，`activeMobileRace` 用 `delivered === false` 裸判据，桌面 `pillMemberStatus` 缺 `failed`，`RacePage` done 快捷判定不看 `failed`），属**功能设计遗漏（两处行为设计不一致，收口对齐）**。
  - **① 共享判据单一真源（`src/shared/raceRoleState.ts` / `raceMemberStatus.ts` / `raceSelect.ts`）** —— `raceRoleActive` / `raceRoleFinished` / `racePitRolesForStage` / `raceLatestActivity` / `raceRoleConfigOf` / `raceStageRank` 收口主进程投影与桌面 `RacePitWall`；`raceMemberStatus` 四态（running/finished/stopped/waiting）按 finished→failed→!active→!hasSession→interrupted→busy→stopped 判定；`racesForSession` 收口桌面/手机/`SessionPage` 归属过滤。
  - **② 双端接线（`RaceStatusPill.tsx` 桌面/手机、`RaceLaneSheet.tsx`、`RacePage.tsx`、`SessionPage.tsx`）** —— 桌面成员行补 `failed`（初审降级→停止）；手机 `mobileMemberStatus` 增 `interrupted` 入参，`activeMobileRace` 改用 `raceTerminalNeedsAttention`（aborted 不再显示「需要处理」）；手机 `RacePage` done 快捷判定加 `!view?.failed`。
  - **③ 验证** —— 本对话最终定向回归 **26 文件 / 605 例全绿**（含 `raceRoleState` / `raceMemberStatus` / `raceSelect` / `raceProjection` / `RacePitWall` / 双端 `RaceStatusPill`）；`tsc` node/web/mobile 三配置 0 错误；`node scripts/check-reuse.mjs` 通过；按契约 417 **未跑全量**。**待用户实测**：手机端打开被打断的赛马，成员行显示「已停止」；用户主动中止的赛马不再显示「需要处理」；AI 初审降级时桌面成员行与泳道、手机成员行三处同为「已停止」。
## 赛马状态机 / Repository / 阶段秩单源（2026-10-23 追加）

**背景与判据（功能设计遗漏补齐）**：赛马路径历史修复中位数约 2 天，根因之一是状态合法性在编排器 / RPC / 桌面 / 手机各写一遍、`races.json` 无版本且终态有多个写入点、阶段秩三份实现互相矛盾（`repairing` 分别算 auditing / auditing / building）。本轮新增 `src/shared/raceMachine.ts`（14 命令准入表 + `raceCommandAllowed` / `raceTerminalPatch`）与 `src/main/race/RaceRepository.ts`（版本化信封 + 旧数组迁移 + 更高版本拒绝加载 + 载入期对账纯函数 + 终态统一），`RaceOrchestrator` 与 `rpcHandler` 的内联状态闸全部委托；`raceCircuitRank` 收口三份私有 `stageRank/stageIndex`，手机赛马协议类型改 `@shared` 再导出。

**验证**：`raceMachine.test.ts` 16 例、`RaceRepository.test.ts`、场景 J1–J4（含旧 `races.json` 升级）全绿；定向赛马套件 64 文件 571 例全绿；`check-reuse` R1 新增 `stageRank` / `stageIndex` / `raceStageRank` / `raceCircuitRank` 防回抄。**待用户实测**：手机端 repairing 进度节点与桌面一致；重启后等待采纳的赛马原样恢复。

## 赛马上下文摘录双模式（2026-10-26 追加）

**背景与判据（功能新增）**：用户提问「赛马如何能带上本对话的历史上下文，基于历史上下文开始新的赛马方案呢。怎么设计交互与双端界面，以及实现机制。原对话的agent实例和赛马选手应该是不同实例不共享上下文的吧？」。原摘录（契约 36，2026-09-20）只收用户原话以保护「独立竞速」，但真实场景中用户常先在宿主对话完成调研、代码定位与方案讨论，再发起赛马出实施计划：只带原话会让「每个要有详细实施步骤」这类指代失去所指，前序调研也全部白费；而把助手整段方案直接塞给选手，又会把两份方案锚定到同一方向。因此把摘录升级为**双模式**，默认仍防锚定、完整脉络由用户显式选择。

**实例隔离不变**：原对话 Agent 与赛马各角色（选手/裁判/执行者/审计/AI 初审）始终是不同会话实例、不同引擎进程，不共享 `engineSessionId` 或原生上下文；`parentSessionId` 只用于家族树挂载与「最近更新」冒泡。跨实例上下文只经发令面板显式装配为 `contextSeed` 字符串，随 `race.create` 下发。

### ① 共享领域层（`src/shared/raceSeed.ts`）

- `RaceSeedMode = 'user-only' | 'conversation'`，默认 `user-only`。
- `buildSeedItems(messages, prompt, lang = 'zh', gapIndex?)`：每条 user 开启一轮，聚合该轮助手 `text`（`@shared/mdFence` 过滤引擎记账/裸围栏，`planDoc` 例外保留）、工具 `locations`（去重、保序、上限 12）、历史赛马 `raceResult`（交付态、审计未通过人工放行如实标注）；流式正文不入；手机窗口中间缺口用 `gapIndex` 硬边界丢弃缺口后的前导助手内容，避免跨轮错配。
- `mergeSeedItems(prev, fresh)`：面板打开期间按消息 id 合并最新助手素材，保留用户已编辑文本、勾选态与单轮助手开关；无变化返回原引用。
- 纯状态函数：`toggleSeedItem` / `editSeedItemText` / `toggleSeedItemAssistant` / `setAllSeedItemsChecked` / `reclassifySeedItems` / `hasSeedAssistantContext` / `countSeedEntries`。

### ② 序列化与预算

- `serializeContextSeed(items, lang = 'zh', mode = 'user-only')`：第三参缺省保证旧调用与老客户端兜底 `buildRaceContextSeed` 行为不变。
- `user-only`：标题【我此前的历次要求】，`SEED_TEXT_MAX = 8000`，单行载荷逐字兼容；多行正文仅对续行加 3 空格缩进（内容不增删），保证回看计数与顶层条目区分。
- `conversation`：标题【前序对话脉络（按时间顺序 · 含我方要求与助手调研分析）】，每轮一条顶层编号 + 3 空格缩进助手块；用户要求优先占满 `SEED_CONVERSATION_TEXT_MAX = 24000`，单轮助手上限 `SEED_ASSISTANT_TURN_MAX = 6000`；某个助手块超预算时尾部截断并加 `…`，后续助手块让位，但任何用户要求不丢；无助手块时退回 user-only 标题/导语，但仍走 conversation 请求行与 24k 预算，绝不把历史赛马汇报全文重新带回。

### ③ 提示词分发（`src/main/race/racePrompts.ts`）

- `taskWithSeed` 以 `isConversationSeed` 单源识别：`conversation` 导语为「复用已核实的调研事实，独立设计竞争方案（严禁盲从前序助手的方案倾向）」；`user-only` 保持「仅供理解需求背景，非任务本身」。
- 任务书恒在前、摘录恒在后；执行者/审计仍不接收摘录（`SEED_EXCLUDED_ROLES`），约束由裁判写进最终方案【约束与不做的事】。

### ④ 桌面端（`src/renderer/src/components/race/ContextSeedEditor.tsx` / `RaceSetup.tsx`）

- 有助手产出时块头下出现「仅我的要求 / 完整对话脉络」分段；展开后每轮显示「含助手分析 · 约 N 字 · M 个文件」胶囊，可单轮关闭。
- 打开面板期间宿主消息更新按 id 合并；关闭重开重置模式、编辑态与单轮开关；关闭携带时模式与条目禁用；发令按当前模式序列化。

### ⑤ 手机端（`mobile/src/components/MobileContextSeedEditor.tsx` / `RaceFireSheet.tsx` / `mobile/src/pages/messageWindow.ts`）

- 摘录块抽为叶子组件 `MobileContextSeedEditor`（Props 与桌面对齐），`RaceFireSheet` 改吃 `historyWindow: MessageWindow`；`messageWindow.raceSeedHistory()` 单源推导消息、完整性、`gapIndex`，effect 依赖窗口全量，窗口补拉/流式完成/缺口变化都会重建。
- 关闭携带时模式分段置灰且不可切换；手机不投影 `contextSeed`（既有安全契约），赛后回看仍在桌面。

### ⑥ 回看与 i18n

- `RaceView` 回看 chip 改用共享 `countSeedEntries`（与序列化同源），不再维护私有 `seedLineCount`。
- 新增/更新 `raceContextMode*` / `raceSeedAssistant*` / `raceSeedHistoryPartial` 等键，桌面 zh/en 与手机 zh/en/types 四处齐备；`raceSeedReadback*` 文案由「要求」改为「上下文」。

### ⑦ 验证

- 定向 15 个测试文件 / 218 例全绿：`src/shared/raceSeed.test.ts`、`mobile/src/pages/messageWindow.test.ts`、`mobile/src/components/RaceFireSheet.seed.test.tsx`、`src/renderer/src/components/race/RaceSetup.test.tsx`、`ContextSeedEditor.test.tsx`、`src/main/race/racePrompts.test.ts`、`src/main/remote/raceProjection.test.ts`、`rpcHandler.raceCreateSeed.test.ts`、`RaceView.auditCard/repairReview/interruptedTune`、`RaceFireSheet.attachments/dsh/voice`、`test/i18nParity.test.ts`。
- `npm run typecheck:web`（tsc 段）、`npm run typecheck:mobile`、`npm run typecheck:node`、`npm run typecheck:tests` 零错误；`node scripts/check-reuse.mjs`、`node scripts/ui-guard.mjs` 通过；`arch-budget-guard` 中 `SessionPage` 低于基线（本功能无新增债），其余红项属并行会话。
- 反例自检：临时副本恢复旧截断逻辑后「多行首条截断点之前含正文编号」用例得到 2≠1 转红，当前实现通过。
- 按契约 417 **未跑全量**。**待用户实测**：① 桌面/手机在有「用户提问+助手分析+工具读文件」的宿主对话打开发令面板，确认双档分段；切「完整对话脉络」发令后桌面赛马顶栏回看可见【前序对话脉络】与助手分析；② 单轮胶囊关闭后该轮助手正文不进入载荷；③ 多行含 `1.`/`2.` 的用户要求发令后回看 chip 显示 1 条而非多条；④ 面板打开期间助手流式完成无需重开即可看到完整脉络。

## 移动端赛马产物抽屉与角色卡图标/文字水平居中严格对齐（2026-10-27 追加）

**背景与判据（功能设计与视觉交互收口）**：
用户附手机端两张实拍截图反馈「红框地方，图标，各个文字都要水平对齐」：
1. 产物全屏查看抽屉（`RaceArtifactSheet`）顶栏「审计报告」粗体汉字与右侧模型胶囊芯片（如 `[K kimi/k3.1-pro]`）几何中心错位，胶囊文字悬浮；
2. 赛马大厅（`RacePage`）选手卡与实施角色卡（执行者/审计）首行图标徽章严重下沉（比文字低约 5px~7px），等宽小字型号名挂在汉字下方，无法形成平齐水平线。

**根因排查**：
- **抽屉顶栏**：标题文本未显式约束行高（继承约 1.5 撑至 21px），胶囊芯片高度由内部 `py-0.5` 动态撑开（约 18.6px），缺乏等高基准，加上字阶与 `EngineIcon` 内部 `self-center` 导致三者几何中心偏移；
- **角色卡首行**：行首为 24px×24px 自绘圆形徽章（`RacerEngineBadge`），行容器声明了 `items-baseline`。在 Android / WebKit 中文字体度量下方块字 baseline 极低，导致带有 `self-center` 的徽章被向下推挤；等宽代码小字又因 baseline 与 ascent 差异产生垂直参差。

**收口改动**：
1. **产物抽屉顶栏居中（`mobile/src/components/RaceArtifactSheet.tsx`）**：
   - 顶栏标题「审计报告」添加 `leading-none`，行盒贴紧字形；
   - 右侧模型胶囊定高 `h-5`（20px），改用 `items-center px-1.5`（移除 `py-0.5`），内部 `EngineIcon` 移除冗余 `self-center`；
   - 内部模型名保留 `leading-[1.2]` 确保降部截断安全（契约 270 / ui-guard U4）；
   - 父容器 `items-center` 下实现标题、图标、模型文字垂直中心绝对对齐（无头 Chrome 实测残差 0.0px）。
2. **角色卡首行居中对齐（`mobile/src/pages/RacePage.tsx`）**：
   - 参赛选手与实施角色卡首行由 `items-baseline` 改为 `flex items-center gap-2`；
   - 移除包裹徽章的多余 `span` 与 `self-center`，角色名与状态追加 `leading-none`，型号名保留 `leading-[1.2]`；
   - 契约 390 补充澄清：行首具备 ≥20px 大尺寸图形徽章作为视觉锚点的独立卡片行必须走 `items-center`，严禁套用 baseline 造成下沉。

**验证**：
- 无头 Chrome 真实渲染像素级测算：顶栏三元素中心重合于 `66.5px`（残差 0.0px）；角色卡首行徽章、角色汉字、型号名文字中心严格重合于 `158.5px`~`159.0px`（残差 ≤0.5px）；
- 补充断言：`RaceArtifactSheet.test.tsx` 增测顶栏 `leading-none` 与芯片 `h-5` / `items-center`；`RacePage.test.tsx` 增测角色卡首行 `items-center`、去 `items-baseline` 与标题 `leading-none`；
- 定向单测 2 套件 **45 例全绿**；`typecheck:mobile` 通过；按契约 417 **未跑全量**。**待用户实测**：手机端打开赛马页面与审计报告抽屉，确认图标与文字完全处于同一水平线。

## 移动端赛马裁判方案卡去嵌套框与单槽态主按钮交互收口（2026-10-27 追加）

**背景与判据（功能设计与视觉交互收口）**：
用户附手机端实拍截图报障「赛马裁判方案卡，一个边框套一个边框，层层叠叠太多了，怎么设计」。
排查确认根因：在浅色模式下 `RaceDecisionCard` 形成了 `--bg` 白底 → `--bg-panel` 灰卡带框 → `--bg-input` 多个白盒带框的层叠反转，单卡内叠放了 10 个盒体与 8 道边框，严重违反契约 1（去硬线）、契约 2（去嵌套框）、契约 14（幽灵控件流）、契约 53（禁灰底套白盒）与 契约 66（计划评审操作收口）。属**功能设计与视觉交互收口**。

**收口改动**：
1. **AI 初审推荐外提至卡上方并去框（`mobile/src/components/RaceDecisionCard.tsx`）**：
   - 移出最终方案卡主体（对齐桌面 `JudgePanel` 同构），去掉外层实线框与内嵌「详情」小方框；
   - 只读态（定稿评审 / 出方案等待）改为无框软底整行条，整条点按直达 `preJudgeDetail` 全文抽屉（契约 281 / 356）；
   - 决策态（采纳）左半区点按看详情、右半区保留采纳与关闭。
2. **方案正文直铺卡底与超限高底部羽化**：
   - 方案卡保留唯一外层圆角卡片边界，剥离 Markdown 正文外层的 `bg-input` 纯白内衬盒；
   - 标题行 `vN` 微标去边框并与标题基线对齐（契约 390）；
   - 正文直接平铺在卡片底色上（释放 20px 横向阅读宽度）；
   - 滚动区挂载 `.no-scrollbar` 与超限高底部 28px 动态线性羽化遮罩（触底自动退去），消除文字腰斩硬边；
   - 历史批注引用去除白底块，仅保留左侧 2px 警示线。
3. **常驻轻底槽批注与主按钮单槽态切换（做法 A）**：
   - 批注 `textarea` 改用无边框轻底槽（浅色 `bg-bg-hover/80`、深色 `bg-bg-panel`，`focus` 微环）；
   - 输入为空时通栏金色主按钮显示「定稿并执行」，一旦输入非空批注就地切换为「提交批注」（清空立即恢复），彻底消除常驻置灰占位的半宽「提交批注」白框。
4. **次级操作幽灵化与采纳决策卡同构**：
   - 「重新出方案 · 调整角色」（及选策略关口的「重跑规划 · 调整角色」、策略选项与评语框）去除 `bg-input` 白底与实线边框，收拢为无边框幽灵按钮行（契约 14 / 94 / 352）。

**验证**：
- 定向测试：`mobile/src/components/RaceDecisionCard.test.tsx` 与 `mobile/src/pages/RacePage.test.tsx` 2 套件 **37 例全绿**（补充初审外提兄弟节点与无内嵌详情框断言、批注空/有/清空/提交修订及版本推进全链路状态机断言）；
- 类型与语法：`typecheck:mobile`、`typecheck:tests`、`typecheck:node`、`typecheck:web`（TSC）零错误；`oxlint` 零告警；
- 移动端生产打包：`npx vite build` 生产构建成功；
- 按契约 417 **未跑全量**。**待用户实测**：手机端在赛马裁判阶段查看初审推荐条与最终方案卡，确认无多层白框嵌套、批注框输入文字即时切换主按钮、点击初审条整行直接打开详情抽屉。

## 赛马「调整角色」入口收敛为顶栏整场总控 + 角色卡聚焦（2026-10-28 追加）

**背景与判据（功能设计遗漏收口）**：
用户提出三连问：「怎么给双端赛马设计一个总体的调整角色的入口？手机端放右上角中止旁边？这样决策实施右边调整角色就不要了，重复了？就只剩每个选手卡自己的调整，和总控的调整？比如我提前更改执行选手，不用等到执行环节再改。」
排查确认：① 「调整角色」入口此前只按**当前环节**规划（`tuneableRolesForStage`），于是规划阶段改不了执行者/审计 —— 用户必须等比赛真的跑到该环节，或先撞停一次；② 手机「参赛选手」「裁决与实施」分区标题右侧、桌面竞速泳道组头上方各挂一枚「调整角色」，与顶栏入口重复。判定为**功能设计遗漏收口**：可调集合只规划了「环节内」一档，漏了「整场总控」这一档；而编排器 `updateBuilder` / `updateAuditor` / `updateJudge` 在非对应环节本来就有「只落配置、不重跑」分支，提前配置是**底层天然支持**的能力，前端无权锁死。

**收口改动**：
1. **共享真源双档（`src/shared/race.ts`）**：
   - `allTuneableRoles(stage, eliminated)` —— 总控档可调集合：选手 A/B/C（已剔除不列）+ 裁判 + 执行者 + 审计；`done` 返回空集（`raceCommandAllowed` 对 `updateRole` 的门是 NOT_DONE，列出来只会点了没反应）；`preJudge` 永不入列。
   - `tuneRolePhase(role, stage)` —— 环节归属 `current` / `upcoming` / `past`，按「角色实际工作环节」（repairing 视作执行者与审计的共同回环）与线性秩比较得出，供界面标注；刻意不用 `tuneableRolesForStage` 判 current（那张表在 judging 也列选手，但选手此时已收笔）。
   - `tuneableRolesForStage` 原样保留，仅服务环节内快捷入口。
2. **顶栏总控（双端同位置 = 中止键左侧）**：
   - 桌面 `src/renderer/src/components/race/RaceView.tsx` 顶栏加 `SlidersHorizontal`（`Tip` + `aria-label="调整整场角色"`），`stage !== 'done'` 常驻；`raceStore` 新增 `tuneOverall` 与 `openTuneOverall()`（独立 action，避免 `onClick={openTune}` 把 MouseEvent 当首参误判成总控档），`closeTune()` 一并复位。
   - 手机 `mobile/src/pages/RacePage.tsx` 顶栏在同一位置加 32px 正圆钮（`h-8 w-8`，`!isTerminalStage` 常驻），与中止/继续组成右上操作区；页面态 `tuneOverall` 与全角色抽屉联动。
3. **弹窗/抽屉双档（`RoleTuneDialog.tsx` / `RaceTuneSheet.tsx`）**：总控档角色集合走 `allTuneableRoles`、环节内档走 `tuneableRolesForStage`；总控档逐角色标注「当前环节 / 待执行 / 已过」徽标（`data-tune-phase`），标题挂「整场」胶囊，底部提示切换为「当前环节保存即重跑；后续环节只落配置、进入该环节时生效；已过环节待重跑规划/修复回环生效」。
4. **删除重复分组入口**：手机两个分区标题右侧的「调整角色」与桌面 `DualLanes` 泳道组头上方的 `TuneEntryButton` 全部移除；角色卡/泳道头按角色 ⚙、`RaceLaneSheet` 抽屉头、打断/错误横幅入口一律保留。入口收敛为「顶栏总控（全集）+ 角色卡聚焦（单角色）」两类。
5. **提前配置的事实链路**：`planning` 阶段保存执行者 → `updateBuilder` 走 `stage !== 'building' && stage !== 'repairing'` 早退，只落 `g.roles.builder`、不 spawn、不 cancel、不打断在飞回合；主链进入 building 时 `ensureRole` 按新配置建会话。
6. **研发规范沉淀**：契约 94 补「整场总控为第二个例外」、契约 350 标题与正文改为「可调集合双档真源」（`allTuneableRoles` + `tuneRolePhase`）、契约 352 的 `TuneEntryButton` 覆盖面去掉「竞速泳道上方」；`node scripts/agents-md.mjs sync` 已重生成 `AGENTS.md` 索引区。

**验证**：
- 定向单测：`src/renderer/src/components/race/**` + `mobile/src/pages/RacePage.test.tsx` + `mobile/src/components/RaceTuneSheet.test.tsx` + `src/shared/race.test.ts` + `test/i18nParity.test.ts` 共 **22 文件 / 248 例全绿**（新增：总控列全角色、三档环节徽标、`done` 空集、顶栏入口点击开总控档、分组入口已不存在）。
- 主进程：`src/main/race/RaceOrchestrator.roleTune.test.ts` **12 例全绿**，新增 `T12`：规划阶段改 builder 只落配置（spawn/cancel/prompt 全 0），推进到 building 后 `spawns[0].engine === 'kimi'`。
- `typecheck:web`（临时排除并发会话在途的 `src/shared/raceContext.ts`）零错误；`typecheck:mobile` / `typecheck:tests` 零错误；`typecheck:node` 仅剩该并发文件 1 错。`npm run lint` 新增违规仅来自该文件。`scope:check` 18 个改动全部在声明面内。
- 按契约 417 **未跑全量**。**待用户实测**：手机端赛马页右上角滑杆位于中止键左侧；点开列出全部角色并带环节徽标；规划阶段改执行者保存后当前回合不被打断，进入执行环节执行者泳道显示新引擎；「参赛选手」「裁决与实施」标题右侧不再有「调整角色」。

## 赛马内部只读约束不得串到施工方案 · 零改动不得判 PASS 交付（2026-10-28 追加）

**背景与判据（功能设计遗漏收口）**：
用户实拍截图报「赛马执行者这轮只读，怎么还通过了审计？」。核对真实存档确认：① 裁判把**规划角色的内部只读指令**写进最终方案【约束与不做的事】第 1 条（「本轮只读，不修改、创建或删除文件」），执行者据此拒绝施工；② 审计以同一份被污染方案为验收依据，把「无文件改动」当成方案的预期行为给出 PASS；③ 编排器只认模型自报裁决，**没有零交付闸口**，于是整场被盖章「已交付」。判定为**功能设计遗漏收口**：赛马链路只规划了「裁判汇总约束 → 执行者施工 → 审计验收」三段，未规划**内部流程约束与用户实施约束的边界**（规划角色的 `READONLY_GUARD` 属赛马内部流程，不是用户需求），也未规划**零改动的交付闸**。

**收口改动**：
1. **裁判输出边界（`src/main/race/racePrompts.ts` `judgeFusePrompt`）** —— 【约束与不做的事】只收用户/项目对实施本身的约束；「本轮只读、只做规划、不要写文件、直接回复」等选手或裁判的内部流程指令严禁写入最终方案、不得交由执行者继承。
2. **方案可审计性门槛（同文件 `finalPlanProblems`）** —— 新增 `READ_ONLY_PLAN_RE`：最终方案含整轮只读约束即判不可审计，裁判自动重出一次，仍不合格则停在裁判环节并报错；具体文件/目录的禁改要求不带整轮限定，不被误伤。
3. **执行与审计阶段语义（同文件 `builderPrompt` / `auditPrompt`）** —— 明确执行者是**实施阶段**、审计员审的是**实施结果**，都不是规划评审；规划只读串话不得成为停工或零改动 PASS 的依据。
4. **零交付硬闸（`src/main/race/RaceOrchestrator.ts` `runAuditing`）** —— 两次 `changesDigest` 仍为空而审计给 PASS 时，系统驳回该裁决（`log.warn('race', 'empty delivery audit pass rejected')`）并归一为带问题的 FAIL，问题项为「执行阶段未产生任何文件改动」，沿既有修复回环推进；修复预算耗尽按 `undelivered` 终止 —— 零改动严禁盖章「已交付」。
5. **研发规范沉淀** —— 契约 483 写入 `docs/agents/race.md`（内部只读约束不得串到施工方案 · 零改动不得判 PASS 交付），`node scripts/agents-md.mjs sync` 重生成 `AGENTS.md` 索引区。

**验证**：
- 新增回归：`src/main/race/racePrompts.test.ts`「实施阶段只读串话防线」3 例（裁判隔离 / 整轮只读方案被拒且具体文件禁改不误伤 / 审计阶段语义）；`src/main/race/RaceOrchestrator.auditStall.test.ts` T12（fake timers 跨 5s 空摘要复查，回放「空摘要 + `VERDICT: PASS`」，断言不交付且审计转为带问题的 FAIL）。
- 可失败性自检：修复前 4 例按预期转红（T12 复现 `delivered: true`）；关掉零交付闸后 T12 再次转红，恢复后复验绿。
- 定向单测：`racePrompts` / `auditStall` / `resumePrompt` / `facade` / `repairLedger` / `outcome` / `roleTune` 共 7 文件 **66 例全绿**；`npm run typecheck`（node / web / mobile / tests 四配置）零错误；`scope:check` 通过（4 个改动全在声明面内）。
- 按契约 417 **未跑全量**。**待用户实测**：新赛马定稿后执行者必须实际改文件；零改动时赛马不得再显示「已交付」，而是进入修复或未交付终态。

## 赛马单角色停止放行 AI 初审（2026-10-28 追加）

**背景**：手机端赛马页「裁决与实施」区的「初审」角色卡显示「进行中」，用户点 ■ 停止只弹「操作失败，请稍后重试」（截图报障：想中止没额度的那个初审选手）。

**根因（功能设计遗漏收口 · 跨层准入清单未同源）**：
- 状态机层 `@shared/raceMachine.ts` 的 `stopRole` 判据早已显式放行编排器内部临时角色 `preJudge`（「preJudge 不在 roles 配置里，由编排器按在飞回合兜底」）。
- 手机端 `mobile/src/pages/RacePage.tsx` 的角色卡与 `mobile/src/components/RaceLaneSheet.tsx` 的抽屉头按角色状态渲染「停止此角色」入口，初审卡因此带停止按钮。
- 远程 RPC 层 `src/main/remote/rpcHandler.ts` 的 `raceStopRole` 参数校验沿用**配置展示用**角色表 `RACE_ROLES`（刻意不含 `preJudge`）→ 请求在进入取消逻辑前被 `-32602 invalid_params: role` 拒掉，界面只剩通用失败 Toast。
- 同一文件里 `race.messages` 与 `raceRoleSessionId` 两处都已为 `preJudge` 单独放行，只有 `raceStopRole` 漏登记。

**改法**：
1. `src/main/remote/rpcHandler.ts` —— `raceStopRole` 角色校验改为「`RACE_ROLES` ∪ `preJudge`」，`preJudge` 原样下传编排器；非法 role 仍回 `-32602`，编排器判无在飞回合仍回 4009（不假成功）。
2. 语义边界不变：只中止该角色当前回合（`race.stopRole`），不终结整场赛马（`race.stop` → 整场 `aborted`）；被停回合以 `cancelled` 收场并带 `USER_STOP_FLAG`，界面落「已手动停止」而非「异常结束 / 被应用重启打断」。

**实现（文件）**：
- `src/main/remote/rpcHandler.ts`（`raceStopRole` 角色校验）
- `src/main/remote/rpcHandler.raceStopRole.test.ts`（新增初审放行用例）

**研发规范沉淀**：契约 484（`docs/agents/race.md`）—— 赛马按角色的准入判定与 `@shared/raceMachine` 同源，RPC 侧严禁另抄「配置展示用」角色表当白名单。

**验证**：
- 桌面真机日志 `userData/logs/main-2026-10-28.jsonl`：13:10–13:20 十余次 `race.stopRole` → `-32602 invalid_params: role`，证明请求未进入取消逻辑。
- 定向 3 文件 **33 例全绿**（`rpcHandler.raceStopRole.test.ts` 5 / `RaceOrchestrator.roleTune.test.ts` 11 / `src/shared/raceMachine.test.ts` 17）；新增用例在修复前实际转红（契约 203 可失败性自检）。
- `typecheck:node` / `typecheck:mobile` / `typecheck:tests` 零错误；完整 `npm run typecheck` 被无关且未改动的 `src/renderer/src/components/SettingsView.tsx` 架构体量棘轮阻断；`scope:check` 2 个改动全在允许面内。
- 按契约 417 **未跑全量**。**待用户实测**：加载含本次修复的新桌面构建后，手机端赛马页「初审」角色卡点 ■ 停止 → 不再提示操作失败，仅初审回合被中止，整场赛马不中止。

## 赛马「调整角色」弹窗视觉重构（2026-10-28 追加）

**背景与判据（功能设计遗漏收口）**：
用户附手机实拍截图报障「调整角色的窗口设计下，太丑了」：
1. 灰底卡片内嵌套 3 个长相、圆角、高度、对齐完全不一的小白块（引擎、模型、思考深度各占一个小方盒），违背契约 2（去嵌套框）与契约 53（Inset Grouped Card 规范）；
2. 模型字段读取服务端未清洗长名，在卡面回显时变成 `wb / wb/g:gpt-6-sol`，双重前缀占满宽度导致无意义截断；
3. 底部堆叠多行小灰字说明挤占垂直空间；
4. 禁用态保存按钮使用 `opacity-40` 金色底，在白底下透出浑浊灰黄底；
5. 桌面端 `RoleTuneDialog` 仍使用裸表格与硬编码 Unicode 齿轮文本，提示文案未及时反映「保存即自动重跑」。
判定为**功能设计遗漏收口**：弹窗未按移动端/桌面端高品质卡片视觉规范收口。

**改法与实现**：
1. **移动端 Inset Grouped Card 一体化分组（`mobile/src/components/RaceTuneSheet.tsx`）**：
   - 彻底移除灰盒套小白块的 Box-in-Box 结构，改用饱满的 `rounded-2xl bg-bg-panel/80` 一体化卡片容器，内部行由通透半透明微细线（`divide-[color-mix(var(--line)_45%,transparent)]`）自然分割（契约 53）；
   - 三行黄金触控列：引擎（带图标与官方展示名）、模型（直接消费已剥离 provider 前缀的短展示名 `curModel`，等宽 `font-mono text-[12.5px]`，彻底根除双重前缀）、思考深度（不支持时展示中性 `—` 并禁用，高度不坍缩）；
   - 单角色聚焦模式（从角色卡或泳道头 ⚙ 进入时）角色名直接收拢至标题栏微胶囊（`调整角色 · [选手 A]`），正文省去多余的角色标题行；多角色模式才展示角色分组头；
   - 说明文字精简为单行轻柔小字 `· 改引擎或模型会重建该角色的会话（旧会话保留可回看）`，释放大量视口；
   - 保存按钮两态分流：未改动（Pristine）时低调中性灰底，有改动（Dirty）时点亮品牌金色。
2. **桌面端视觉收口与图标规整（`src/renderer/src/components/race/RoleTuneDialog.tsx`）**：
   - 头部去除硬编码 Emoji，改用 `SlidersHorizontal` 图标搭配精致关闭圆钮；单角色模式同步透出角色微标；
   - 表格行套入卡片底衬与微边框（`rounded-xl border border-line/60 bg-bg-panel/70`），角色名左侧补齐对应的官方 `EngineIcon`；
   - 说明文案精炼更新（`raceTuneDialogHint`）：如实说明「保存即生效，改引擎或模型会重建会话」；
   - 保存按钮同构接入 `dirty` 状态，未改动保持中性底色防误触。

**验证**：
- `mobile/src/components/RaceTuneSheet.test.tsx` 新增 2 例断言短展示名剥离前缀（`wb/glm-5.3` 展示为 `GLM 5.3`）与单角色预聚焦微胶囊/禁用态（10 例全绿）；
- `src/renderer/src/components/race/RoleTuneDialog.test.tsx`（5 例）、`mobile/src/pages/RacePage.test.tsx`（231 例）、`src/renderer/src/components/race/RaceView.tuneEntry.test.tsx`（8 例）全绿；
- `tsc`（web / mobile / tests 三配置）零错误通过；`npm run lint` 通过；`scope:check` 封闭；按契约 417 **未跑全量**。**待用户实测**：重新唤起手机端调整角色弹窗，确认三行齐平一体化卡片、模型无冗余前缀、修改后按钮变金；桌面端弹窗卡片规整。

## 赛马「完整对话脉络」按独立会话预置（2026-10-29 追加）

**背景与判据（功能设计遗漏收口）**：用户在上游「完整对话脉络」双模式之后继续追问「怎么设计交互与双端界面，以及实现机制。原对话的 agent 实例和赛马选手应该是不同实例不共享上下文的吧？」，并明确「像 sidechat / fork / 切引擎那样把历史塞进选手上下文，但过程页不要展示，泳道顶部给一行浅色提示」。核对代码：上一版 conversation 档只把选中的历史**拼成一段 `contextSeed` 字符串**随任务书下发（`taskWithSeed`），留下三处设计缺口 —— ① 助手分析与工具轨迹受 24k 摘要预算截断，永远进不了目标引擎的**原生会话**；② 宿主历史与选手产出同处一条消息流，过程页 / 轨迹 / 活动 / 统计 / 搜索都会把宿主轮次当成选手产出；③ 交接没有真实回执，用户无从判断「到底注入了什么、有没有被裁」。判定为**功能设计遗漏**：摘录双模式只规划了「一段字符串」这一种跨实例通道，未规划**独立会话级历史预置**。原对话 agent 与赛马各角色仍是不同会话实例、不同引擎进程，不共享 `engineSessionId`；赛马角色不建 worktree（只有执行者施工）。

**① 共享领域层（`src/shared/raceContext.ts`）**：`RaceContextRecipe`（双端上传的轻量选择结果）+ `RaceContextSnapshot`（主进程用完整消息库权威重建的冻结 `UnifiedMessage[]`）+ `RaceHandoverReceipt`（真实回执）+ `sliceInheritedHistory`（全端口径唯一的继承边界切片器）。快照保留提问、助手分析、工具轨迹、计划、权限决定、AI 提问与用户回答、错误与系统事实；内部记账、围栏碎片、压缩卡与失败回合边界不入；继承 `turn_end` 只留 idle 边界，不带宿主用量与模型快照。

**② 主进程交接三通道（`src/main/engine/session/raceHistoryInjector.ts` / `raceHandover.ts`）**：复用切引擎同一批 codec 与 `historySeed` —— 目标引擎有文件级 `encode` 则写原生会话（`native-file`），只有协议级 `inject` 则落待注入标记（`native-pending`，引擎会话建好后注入），无 codec / 命中视觉桥 / 预算装不下则回落文本重放（`text`）；窗口分级复用 `planSwitchMeasurement`，不另写阈值。快照不进 `SessionCreateRequest`（渲染层无法伪造历史），由 `SessionManager.createRaceRole()` 在**最终 cwd 与模型确定后**准备，避免原生会话头与运行参数分叉。

**③ 快照存储与生命周期（`src/main/race/raceHistoryStore.ts`）**：冻结快照落 `userData/raceContext/<raceId>.json`（原子写、紧凑序列化、结构严格校验），`races.json` 只存引用；进程内 8 场 LRU；只有 `races.json` **成功解析**才允许按存活集清理，缺失或损坏都不是删除授权；终态快照保留 30 天，进行中赛马不回收。

**④ 继承边界统一收口**：桌面泳道 / 态势条 / 轨迹 / 初审预览、主进程活动摘要与全局搜索、远程角色视图与 `race.messages` 分页、`race.messageBody` 与 `race.workflowTranscript` 取回，全部按 `forkSeedCount` 切片 —— 宿主历史在过程页不展示、不计入用量与提问归属，隐藏消息 id 也不能绕过取回。

**⑤ 双端回执提示**：桌面泳道与手机抽屉顶部一行浅色提示（`GitFork` 图标 + `text-ink-faint`），区分「待注入 / 原生交接 / 文本重放」，有裁剪时附「含工具输出裁剪」；文本档只有真实 prompt 投递成功才由待注入转为完成态。

**⑥ 任务书与重试收口**：快照在场时任务书不再拼接历史，只保留「复用已核实的调研事实、独立设计、严禁盲从前序方案」的导语；首次投递确定未送达时自动重试**重发原任务与附件**，引擎侧已接收后的中断才走「继续并交卷」；停止角色 / 中止整场 / 剔除 / 换角色 / 删会话都会立即取消退避，不再延迟重发；用户中止与整场中止不误落「失败」错误态。

**验证**：定向 30 个测试文件 / 423 例全绿（`src/shared/raceContext.test.ts`、`src/shared/raceSeed.test.ts`、`src/main/engine/session/raceHistoryInjector.test.ts`、`HistoryImageCache.test.ts`、`src/main/race/raceHistoryStore.test.ts`、`src/main/engine/SessionManager.raceContext.test.ts`、`SessionManager.nativeInject.test.ts`、`src/main/race/RaceManager.context.test.ts`、`raceChainError.test.ts`、`RaceOrchestrator.laneRetry.test.ts`、`src/main/remote/raceProjection.test.ts`、`rpcHandler.raceCreateSeed/raceMessages/messageBody.test.ts`、`src/renderer/src/components/race/RaceLane/RaceSetup/RaceStatusPill/RaceTrajectory.test.tsx`、`mobile/src/components/RaceFireSheet.seed.test.tsx`、`RaceLaneSheet.test.tsx`、`test/i18nParity.test.ts`）；`tsc` node / web / mobile / tests 四配置零错误；`check-deps`、`check-engine-literals`、`check-reuse`、`ui-guard`、`airspace-guard` 通过；`arch-budget-guard` 本功能所涉文件全部 ≤ 基线（`SessionManager.ts`、`rpcHandler.ts`、`types.ts` 均低于基线）；反例自检在隔离副本上把压缩校验、继承切片、空历史回执三处改回旧实现，对应用例分别转红。避坑库判定：本次为功能设计遗漏补齐（新增能力），不属纯代码 bug，不新增避坑条目。按契约 417 **未跑全量**。**待用户实测**：① 在含助手分析、工具读文件与压缩历史的宿主对话里切「完整对话脉络」发令，确认选手能直接复用调研事实；② 不同引擎的选手泳道顶部提示从「待注入」转为真实交接态，过程页不出现宿主旧消息；③ 纯图片提问在两种模式下都能被选中并被选手看到；④ 首次投递未送达或自动重试期间停止角色，确认不再重复收到 prompt。

## 手机端设置新增赛马分类与各角色默认配置（2026-10-29 追加）

**背景与判据（功能设计遗漏补齐）**：用户提请「手机端设置也加入赛马设置，尤其默认角色要有设置」。核对现状：桌面 `RacePane` 早已提供赛马默认阵容与各角色默认（引擎 / 模型 / 思考深度）配置，手机端却只有 `race.defaults → remoteStore.raceDefaults → RaceFireSheet` 这一条**只读**链（发令面板按默认值预填），设置页**没有任何赛马入口**，也没有 `PublicSettings.race` 写链 —— 手机端改不了、桌面改的手机看不到。判定为**功能设计遗漏**：跨端设置只规划了「桌面有、手机读」，未规划「手机可写、双端同源」。

**① 设置真源与合并（`src/shared/raceSettings.ts`）**：新增 `RACE_DEFAULT_ROLES`（A/B/C + 裁判 + 执行者 + 审计 + 初审）、`RACE_PRE_JUDGE_MODES`、`RACE_ADOPT_STRATEGIES` 三个词表与 `mergeRaceSettingsPatch` 单一真源 —— 按「角色维度 + 字段维度」增量合并：未提供的字段保留原值，`modelId` / `effort` 空串 = 未覆盖（运行时按「引擎设置默认 → 目录默认 → 可选最高档」解析，2026-11-30 起 UI 不再渲染这个空串选项，但**持久层仍需它做清除指令**，见 §4.364），采纳策略 `null` / `''` = 明确清除；未知角色、非法枚举、非法引擎 id 整包拒绝（远程载荷不可信）。合并以**当前完整 `RaceSettings`** 为基底，桌面专有开关（`worktreeIsolation` / `diffReview` / `raceReport` / `snapshotReplay` / `diffArena` / `roleLibrary` / `resumeTimeline`）与未改角色原样保留 —— 手机端只写自己看到的那一个角色，不会洗掉另一端的改动。

**② 主进程投影与写链（`src/main/remote/settingsProjection.ts` / `src/main/remote/rpcHandler.ts`）**：新增 `toRemoteRaceDefaults` 单一投影 —— 只下发公开四字段（`enableRacerC` / `defaultPreJudgeMode` / `defaultDesignateStrategy` / `roles`）与已知角色的 `engine` / `modelId` / `effort`，桌面专有开关绝不外发；`race.defaults`（发令面板预填）与 `PublicSettings.race`（设置页读）改为**共用这一个函数**，消除两处各写一套角色映射的漂移面。写链复用既有 `settings.update → SettingsStore.set → broadcastSettings`：`sanitizeRemotePublicPatch` 先合并出完整 `RaceSettings` 再落盘（`SettingsStore.set` 对 `race` 是整体替换，不先合并就会冲掉未投影字段），落库后广播桌面渲染层与其它在线手机，双端实时一致。

**③ 手机端协议与面板（`mobile/src/rpc/protocol.ts` / `mobile/src/pages/SettingsPage.tsx` / `mobile/src/components/RaceSettingsPanel.tsx`）**：协议侧新增 `PublicSettings.race?`（旧桌面未下发时为 undefined）与 `PublicRaceSettingsPatch`（按角色 / 字段部分更新；`PublicSettingsPatch` 把 `race` 整表 Omit 后单独声明，杜绝手机端整表回写）。设置页在「引擎」之后新增「赛马」分类；面板分两块 —— **参赛阵容**（默认启用选手 C 开关 / AI 初审默认模式四档 Segmented / designate 模式下的默认采纳策略选择器，候选 A/B/C 随 C 开关增减）与**各角色默认**（选手 A/B/C、裁判、执行者、审计各一行「引擎 / 模型 / 思考深度」三列选择器；初审模式为「仅建议 / 全自动」时追加初审角色行。**结构顺序已于 2026-11-25 对齐发令面板**：各角色默认 + 「默认启用第三选手（选手 C）」在前、AI 初审在后，契约 672，详见本文「设置 → 赛马」顺序对齐小节）。每个角色只发最小 patch（如 `{ race: { roles: { racerA: { modelId, effort: '' } } } }`），切引擎同时清空旧模型与档位、切模型重置档位；本地乐观更新按角色深合并，服务端回包与 `settings.updated` 为权威对账。模型候选后续按 [§4.337](04-337-model-list-unified-reuse.md) 统一走 `@shared/modelCatalog`（provider 组头 + 短名 + 当前值哨兵），与对话内抽屉、赛马发令 / 调整同形。

**④ 边界与容错**：模型目录加载失败显式报错并可重试（旧实现静默吞掉会让下拉只剩「跟随引擎默认」、用户侧是「改了没反应」）；旧桌面未下发 `race` 时整块只读（复用 `mvReadOnly` 文案），不渲染任何可写控件；未安装引擎标注「（未安装）」并禁用；冻结引擎（antigravity）既有值只读展示、不进其它角色的新候选，服务端对冻结角色的远程写入整包拒绝（不因新设置面给冻结引擎新增配置能力）。

**验证**：定向 5 个测试文件全部通过 —— `src/shared/raceSettings.test.ts`（6 例：按角色/字段合并、清空语义、策略清除、旧引擎 id 归一、模型名内部空格、非法输入整包拒绝、冻结引擎拒写）、`src/main/remote/settingsProjection.test.ts`（62 例，含公开字段白名单与高级开关不外发）、`src/main/remote/rpcHandler.settingsPatch.test.ts`（29 例，含真实 `settings.update` 回包 / 双端广播 / `race.defaults` 同源 / 非法 patch 不落库）、`mobile/src/pages/SettingsPage.raceDefaults.test.tsx`（5 例：全部角色与初审行、最小 patch、切引擎/模型清空、目录失败重试、旧桌面只读、冻结引擎只读）、`test/i18nParity.test.ts`（6 例）。**反例自检（契约 203）**：把服务端合并临时改回整表覆盖 roles → 3 例转红；把手机端角色 patch 临时改成夹带全量角色 → 1 例转红，两次均随即恢复。`npm run typecheck:mobile` / `typecheck:tests` / `npm run lint` / `npm run build:mobile` 通过；`npm run typecheck` 末段 `contract-verify` 与 `npm run test:full`（51,045 通过 / 280 失败）的失败均属其他会话在途改动（新增契约 471/474/475/476 未登记可执行绑定；失败集中在 `.dev` 探针、`.tower` 副本与外部 Pi 引擎等无关文件），本功能用例在全量运行中全绿。避坑库判定：本次为功能设计遗漏补齐（新增能力），不属纯代码 bug，不新增避坑条目。**待用户实测**：手机端「设置 → 赛马」改选手 A 的模型 → 桌面「设置 → 赛马」同步 → 重开发令面板确认按新默认预填；切引擎后旧模型应已清空。


## 移动端赛马发令抽屉 loading 态表单内容隔离与 Segmented 模式选项去透出（2026-10-30 追加，契约 90 / 契约 495）

**背景与判据（功能设计遗漏与交互层叠收口）**：用户在手机端打开「🏇 发起赛马」抽屉时反馈：在中间拉霸 BrandHero 加载中图标及文案正下方，提前悬空露出了「标准模式  极简模式」两个分段选项（且最底部为 disabled 加载态按钮）。
核对根因两条：
1. **表单底层在 loading 期间仍完整挂载**：`RaceFireSheet.tsx` 原先在 `loading === true` 时仅用一个 `absolute inset-0 z-10` 的遮罩盖在内容区上方，底层表单（角色卡片、输入框、模式选择器等）依然完整挂载进 DOM。在 `race.defaults` 或目录在途期间未做真实条件隔离，违背契约 90 移动端整页/面板级等待态动效与内容隔离规范；
2. **`Segmented` 内部 `z-10` 逃逸穿透遮罩**：`Segmented.tsx` 的选项按钮带有 `relative z-10`（用于覆盖滑动高亮块 `pill`），而外层容器未声明 `isolate`，未建立局部层叠上下文（Stacking Context）。当它与外部同样为 `z-10` 的 loading 遮罩处于同一层叠上下文时，DOM 顺序靠后的 `Segmented` 按钮层叠层级高于遮罩，导致「标准模式 / 极简模式」悬空穿透露在 loading 遮罩上面。

**① 彻底隔离 loading 渲染态（`mobile/src/components/RaceFireSheet.tsx`，契约 90）**：
- 将原先的 absolute 覆盖层升级为条件分支渲染（`loading ? <BrandHero size={56} className="hero-in" /> : <Form />`）；
- 在 `race.defaults`、`catalog` 及引擎列表收口前，内容区仅渲染居中品牌拉霸动效与「加载中…」文案，底层表单 DOM 绝不挂载，彻底根除任何表单组件在数据就绪前提前透出。

**② 组件内部层叠上下文隔离（`mobile/src/components/Segmented.tsx`，契约 495）**：
- `Segmented` 根容器补齐 `isolate`（CSS `isolation: isolate`），强制建立局部层叠上下文，确保内部按钮的 `relative z-10` 严格封闭在组件局部，绝不逃逸污染父层或与外层同级 z-index 发生不可控重叠穿透。

**③ 研发规范沉淀**：
- 修订 `docs/agents/mobile.md` 契约 90，明确整页/面板级等待态必须采用条件分支（`loading ? <BrandHero /> : <Form />`）严格隔离底层表单 DOM，严禁挂载未就绪表单仅靠绝对定位蒙层遮挡；
- 沉淀 `docs/agents/ui.md` 契约 495「组件内部局部层叠上下文隔离与去穿透契约」，运行 `node scripts/agents-md.mjs sync` 同步索引；
- 登记 `docs/bug-patterns/index.md` 避坑模式 `BP-UI-009`。

**验证**：
- 新增 `mobile/src/components/RaceFireSheet.loading.test.tsx` 涵盖 loading 期间等待态隔离、模式选项与表单不挂载，以及 RPC 返回后表单物化全链路；
- 契约 203 能红检验：临时恢复旧代码（loading 时挂载表单）精准转红，还原修复即绿；
- 定向测试：`RaceFireSheet` 全套 5 文件 30 项全绿、`Segmented.test.tsx` 5 例全绿；`npm run typecheck:mobile` 通过。

## 移动端赛马选手卡动作分层与整场中止二段确认（2026-11-05 追加，契约 516 / 517）

**背景与判据（交互设计收口）**：用户先问「赛马剔除按钮是否应该和暂停和调整按钮放一起？」，讨论后裁决**保留顶栏原位、改为贴靠右侧「进行中」状态**（底栏是纯图标流控区，塞入不可逆高危动作会带来误触与形态冲突）；随后追问「现在点击中止有确认吗」，并要求「中止也做二段确认」。两条都属设计收口：

1. **选手卡顶栏职责混杂** —— 顶栏本是「身份与状态层」，`✂ 剔除` 却插在选手标识与型号名之间：窄屏下型号名被两头挤压、右侧尚有余量就被打省略号（契约 257 的型号名自适应被前置按钮破坏），且按钮随「在场 ≥3 人 + 阶段窗口」条件渲染，出现/消失时顶栏列宽跳动。
2. **整场中止缺误触防护** —— 单角色停止（`stopRaceRole`）与整场中止（`stopRace`）已严格解耦（契约 74），但两者都是「单次点击即生效」：触屏顶栏急停键一次误触就打断在飞回合。

**① 剔除按钮归入右侧簇（`mobile/src/pages/RacePage.tsx`）**：
- `EliminateLaneButton` 与状态文本一并包进 `ml-auto flex shrink-0 items-center gap-1.5` 容器；顶栏左侧只留「图标 + 选手标识 + 型号名」，型号名独占全部剩余弹性宽度；
- 武装态从 `✂ 剔除` 变宽为 `✂ 确认剔除？` 时宽度由中间剩余空间吸收，右侧不换行掉阶；二段确认交互与 3s 自动复位不变。

**② 顶栏整场中止二段确认（同文件）**：
- 新增 `stopArmed` 状态：首次点击只进入武装态 —— 32px 正圆原地展开为红底白字胶囊 `■ 确认中止？`（高度恒定 32px，不跳版），**不调用 `stopRace`**；
- 二次点击才执行中止；**3 秒未确认自动复位**（与剔除 / 人工放行同一套二段确认心智），`raceId` 换场或赛马进入打断态时立即复位；
- 打断态的「▶ 继续」保持**单次点击直通** —— 恢复不是破坏性动作，不加阻尼。

**③ i18n 三处齐备（契约 206）**：新增 `racePageStopArmed` 入 `mobile/src/i18n/types.ts` / `zh.ts`（`确认中止？`）/ `en.ts`（`Confirm stop?`）。

**④ 研发规范沉淀**：`docs/agents/race.md` 新增契约 516（整场中止二段确认、单角色停止保持即时）与 517（选手卡顶栏只放身份与型号，剔除等破坏性动作归右侧簇），并运行 `node scripts/agents-md.mjs sync`。

**验证**：
- 定向 `npx vitest run mobile/src/pages/RacePage.test.tsx` → **38 例全绿**，新增三组用例：剔除按钮与状态同处 `ml-auto` 右侧簇（且该簇内不含型号名节点）、中止首次点击不触发 `stopRace` 且 3s 后自动复位、二次点击才调用 `stopRace`、打断态「继续」单次直通；
- 契约 203 能红自检：改坏右侧簇断言与武装态文案，对应用例精准转红，还原后全绿；
- `npm run typecheck` node / web / mobile / tests 四配置 0 错误；改动文件 `oxlint` 零违规；`scope-guard` 全部改动在允许面内；按契约 417 **未跑全量**。

**后续修订（2026-11-26）**：单角色停止不再「保持即时生效」—— 执行者 / 审计员 / 裁判 / AI 初审 / 选手的停止钮已双端统一为 3 秒武装原地确认，契约 516 已改写为「停止类动作必须原地二段确认」，详见本文件末「赛马单角色/环节停止二段原地确认」小节。整场中止的二段确认与打断态「继续」单次直通不变。
## 赛马角色配置面双端收口 · 执行者 dsh 模式建会话前可调（2026-11-05 追加，契约 261 / 350 / 518）

**用户诉求**：先问「赛马里调整角色为何不是复用的新建赛马时角色选择器组件？双端都是」，随后指出「我 builder 都没开始呢，应该可以调整 dsh 模式的啊」。

**判据：功能设计遗漏 / 交互收口** —— ①桌面发令（`RaceSetup`）、调整角色（`RoleTuneDialog`）、设置默认（`SettingsRace`）与发令内 AI 初审行各自手写同构 JSX，列宽漂成 72 / 88 / 110px、角色名前有无引擎微标也不一致，契约 261 的「主行四维同构」只能靠文字纪律兜；②调整角色自始未提供 dsh 模式（`agentPreset`）控件，而 preset 是**建会话参数**（`RaceRoleConfig.agentPreset` 注释与 `RaceManager.createRaceRole` 逐字段透传均写明），执行者会话尚未创建时本可安全调整；③移动端虽已共用 `RaceRoleConfigList`，但发令面 `variant="cards"`、调整面 `grouped`，同一组件两套外观。

**落地**：

- **① 桌面角色行唯一实现（`src/renderer/src/components/race/RaceRoleRows.tsx`）**：新增 `RACE_ROLE_GRID`（88px / 1fr / 1.4fr / 96px，表头与数据行共用同一常量）、`RaceRoleColumns`、`RaceRoleRows`；发令主表、发令 AI 初审行、设置默认主表与预审行、调整角色弹窗五处调用点全部接入，旧内联实现同批删除。**2026-11-30 起 props 瘦身为 `modelOptions + resolveTarget`**（原 `mode` / `effortOptions` / `defaultModel` / `defaultEffort` / `engineDefaults` 均已删除，`resolveTarget` 一次给出有效模型 / 档位 / 预设，见 §4.364），`variant`（`plain` / `card`）只表达容器外观，`meta` 承载总控档环节徽标，`rowDataAttr` 保留 `data-tune-role` 回归锚点；角色行统一带引擎微标。
- **② preset 可调判据（双端同源）**：门控 = `!race.sessions.builder`（会话未创建）。可切态渲染标准 / 极简分段（桌面 `Select`、移动端 `Segmented`）；已创建转只读锁形并如实展示当前模式 —— 桌面 Tip 用 `agentPresetLocked`（模式在会话创建时确定），移动端新增 ⓘ 文案 `raceDshPresetSessionLockedWhy`（执行者会话已创建，模式随会话固定）。锁定态换引擎往返（dsh→codex→dsh）不得改动已固化模式：桌面 `onRowChange` 仅在可改时重算 preset，移动端 `handleEnginePick` 在锁定时删除 `patch.agentPreset`。
- **③ 保存链路与主进程兜底**：两端调参草稿（`RoleDraft`）与 dirty / `changedRoles` 判定纳入 `agentPreset`，仅在当前引擎支持 preset 时外发。RPC `race.updateRole` 以 `sanitizeRaceRoleAgentPreset` 做 builder + 引擎白名单归一；`RaceOrchestrator.updateRole` 中央合并（各 `update*` 均为整份替换，不合并就会丢字段）：会话已创建只认旧值（UI 门禁不是唯一防线）、未锁定且未换引擎沿用旧值（防只改思考档抹掉模式）、未锁定换引擎按发令口径清空；`updateBuilder` 幂等判据纳入 preset，纯 preset 变更不再白跑一轮 `resume`。
- **④ 移动端三面统一外观（`mobile/src/components/race/RaceRoleConfigList.tsx`）**：删除 `variant` 档位，设置默认 / 发令 / 赛中调整统一为一体化内嵌分组卡（契约 53）、行距 `px-3.5 py-2.5`；`hideRoleName` 单角色聚焦时模式附翼不再留 56px 角色名列空位；新增 `data-preset-wing="editable|readonly"` 断言锚点。`RoundUp`：发令页 `RaceFireSheet` 原 `cards` 档随收口移除。

**关键文件**：`src/renderer/src/components/race/RaceRoleRows.tsx`、`src/renderer/src/components/race/RaceRoleRows.test.tsx`、`src/renderer/src/components/race/RaceSetup.tsx`、`src/renderer/src/components/race/RoleTuneDialog.tsx`、`src/renderer/src/components/SettingsRace.tsx`、`src/main/race/RaceOrchestrator.ts`、`src/main/remote/rpcHandler.ts`、`mobile/src/components/RaceTuneSheet.tsx`、`mobile/src/components/RaceFireSheet.tsx`、`mobile/src/components/race/RaceRoleConfigList.tsx`、`mobile/src/components/race/raceRoleModel.ts`。

**验证**：

- `npx tsc --noEmit -p tsconfig.web.json --composite false` 与 `-p tsconfig.node.json --composite false` → 0 错误；
- 定向 `npx vitest run src/renderer/src/components/race/RaceRoleRows.test.tsx src/renderer/src/components/race/RoleTuneDialog.test.tsx src/main/race/RaceOrchestrator.roleTune.test.ts src/main/remote/rpcHandler.raceUpdateRole.test.ts mobile/src/components/RaceTuneSheet.test.tsx mobile/src/components/RaceFireSheet.dsh.test.tsx mobile/src/components/race/raceRoleModel.test.ts` → **7 文件 / 72 例全绿**；
- 覆盖：建会话前可切 / 建会话后只读锁形 / 换引擎往返不丢 minimal（两端整链）/ 保存载荷带 `agentPreset` / 主进程锁定拒写（T9）/ 只改思考档保留模式（T8）/ 未锁定换引擎清空（T10）/ 非 builder 丢弃 preset；
- `check-reuse` / `ui-guard` / `hooks-guard` / `airspace-guard` 通过；按契约 417 **未跑全量**。

**待用户实测**：执行者未开跑时在总控档切「极简模式」并保存 → 开跑后实际使用极简；执行者开跑后再打开调整角色 → 显示「极简模式 🔒」且不可点；锁定态 dsh→codex 保存、再改回 dsh 保存 → 仍为极简；移动端新建赛马 / 调整角色 / 设置默认三处角色列表外观一致（一体化分组卡）。

**行为口诀**：**「角色行只留一份，模式看会话有没有；没建可切，建了锁死；换引擎往返不丢值」**。

## 赛马「调整角色」按钮图标双端统一为滑杆（SlidersHorizontal）（2026-11-15 追加）

**用户诉求**：用户实拍截图报「**调整角色的按钮图标为何没统一**」，并圈出两处 —— 桌面端执行者泳道头右上角那枚**纯图标**按钮（滑杆状）与独立审计卡右上角那枚**带文案**按钮（文字前挂一枚齿轮符 `⚙`）并存于同一屏，要求统一。

**判据：功能设计遗漏收口（视觉一致性）** —— 同一「调整角色」入口在桌面端**并存两套图标实现**：
- 泳道头 / 顶栏总控 / 弹窗标题 / 手机端全量入口走 `lucide-react` 的 `<SlidersHorizontal />`（矢量滑杆图标）；
- 带文案的环节级按钮走**写死在 i18n 文案里的 Unicode 字符 `⚙`**（`raceTuneRacers` / `raceTuneRoles` 文案自带 `⚙ ` 前缀）。

成因是历史两批改动各写各的：`fcc33378` 抽 `TuneEntryButton` 时沿用了旧文案（保留 `⚙`），同期新加的泳道头纯图标按钮无处放文字、只能换用矢量图标；`4157cd04` 做顶栏整场总控时把新入口统一改成 `<SlidersHorizontal />` + 无前缀纯文本，却**漏掉** `TuneEntryButton`、打断/错误横幅与裁判台手写按钮三处 —— 即「同一交互只规划了一条入口的图标」，属设计遗漏收口（非实现 bug）。

**落地**：

- **① 统一入口组件（`src/renderer/src/components/race/TuneEntryButton.tsx`）** —— 组件内改渲染 `<SlidersHorizontal size={12} className="shrink-0 self-center" />` + `<span>{t(labelKey)}</span>`（图标在前、文案在后），与泳道头 / 顶栏总控 / `RoleTuneDialog` 弹窗标题 / 手机端 `RacePage`·`RaceDecisionCard`·`RaceLaneSheet` **同款图标**；按钮容器改 `inline-flex shrink-0 items-baseline gap-1 whitespace-nowrap`（`items-baseline` 保证与同行文字链接（如「↗ 打开执行会话」）基线对齐，`self-center` 保证图标自身垂直居中）。新增三档样式 `variant`（`panel` = 面板/卡片内（默认，`compact` 窄空间档）/`banner` = 打断与错误横幅 / `action` = 裁判台底栏）与可选 `tipKey` / `labelKey`，供各面板、横幅与裁判台复用同一组件而非各写一份按钮。
- **② 三处手写按钮收归组件** —— 桌面 `RaceView.tsx` 打断横幅与错误横幅改用 `<TuneEntryButton onClick={openTune} variant="banner" tipKey="raceTuneRacersTitle" />`；桌面 `JudgePanel.tsx` 的 `AdoptStep`（选策略关口）与 `ReviewStep`（方案评审关口）改用 `<TuneEntryButton ... variant="action" />`（`ReviewStep` 传 `labelKey="raceTuneRoles"`）。
- **③ i18n 清字符** —— `src/renderer/src/i18n/domains/race.ts` 移除中英文 `raceTuneRacers` / `raceTuneRoles` 文案里的 `⚙ ` 前缀，以及 `raceLaneStopTitle` / `raceLaneRetryTitle` 两条 tooltip 文案里的 `⚙`（这两条提示的是「可随后调整配置并重试」，写死齿轮符会让人误以为另有齿轮按钮）。
- **④ 回归锚点（`src/renderer/src/components/race/RaceView.tuneEntry.test.tsx`）** —— 新增「调整角色按钮图标统一为 SlidersHorizontal」用例组：逐环节（planning / rebuttal / judging 四态 / building / auditing / repairing）与打断、报错横幅遍历页面上**每一个**「调整角色」按钮，断言其内含 `svg.lucide-sliders-horizontal`、文案与 `aria-label` 均不含 Unicode `⚙`；另加「`BuilderSection` 内 `TuneEntryButton` 保持基线对齐」用例（按钮 `items-baseline` + 图标 `self-center`）。
- **⑤ 研发规范沉淀** —— `docs/agents/race.md` 新增契约 571「赛马「调整角色」入口图标双端统一为矢量滑杆契约」，并在 `scripts/contract-verify.json` 登记可执行绑定（`verify` = `RaceView.tuneEntry.test.tsx`，`owner` = 双端八个相关源码路径）；`node scripts/agents-md.mjs sync` 已重生成 `docs/agents/INDEX.md`。
- **⑥ 关键文件**：`src/renderer/src/components/race/TuneEntryButton.tsx`、`src/renderer/src/components/race/RaceView.tsx`、`src/renderer/src/components/race/JudgePanel.tsx`、`src/renderer/src/i18n/domains/race.ts`、`src/renderer/src/components/race/RaceView.tuneEntry.test.tsx`。
- **⑦ 验证** —— 定向 `npx vitest run` **7 文件 / 68 例全绿**（`RaceView.tuneEntry` / `RaceView.interruptedTune` / `JudgePanel.preJudge` / `RaceView.auditCard` / `RoleTuneDialog` / `RaceLane` / `test/i18nParity`）；**可失败性自检**：临时摘掉组件内 `<SlidersHorizontal />` 后新图标用例按预期报红（2 failed | 13 passed），恢复后全绿；改动文件 `npx oxlint` 0 warning / 0 error；`typecheck:web`（`tsc` / `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` 全通过，后续 `arch-budget-guard` 因并发会话改动的 `AntigravityAdapter.ts` / `SessionManager.ts` 报错退出，**非本对话改动**）、`typecheck:mobile` / `typecheck:tests` 通过，`agents-md check` / `notes-guard` / `check-deps` / `check-engine-literals` / `contract-verify` 通过；`typecheck:node` 仅剩并发会话在途的 `src/main/ipc.ts` 1 错。按契约 417 **未跑全量**。**待用户实测**：桌面端赛马页执行者泳道头、独立审计卡头、执行/修复工具行、裁判台底栏与打断/报错横幅上的「调整角色」应**全部显示同一枚滑杆图标**，不再出现齿轮符 `⚙`，且执行/修复工具行的「调整角色」与右侧「↗ 打开执行会话」文字基线对齐、图标垂直居中。

**行为口诀**：**「调整角色一枚滑杆走天下，齿轮符从文案里清干净」**。

## 赛马状态行条双端可手动隐藏 · 变更即复活（2026-11-15 追加，契约 567）

**用户诉求**：赛马状态行条（桌面输入框上方 / 手机端输入卡上方）常驻遮挡输入区，用户要求「**赛马 rail 也要支持隐藏，反正可以从加号菜单进入**」。

**判据：功能设计遗漏补齐** —— 其它同族行条（待办 / 变更 / 工作流 / 后台任务 / 塔 / 影子 Git / 上下文超窗）早已接入「手动关闭 + 状态真变化后自动复活」的隐藏记忆，唯独**赛马状态行条从无关闭入口**：桌面 `RaceStatusPill` 的 `RailHeaderRow` 没传 `dismiss`（`DESKTOP_RAIL_ALIGNMENT` 里该项 `dismissible: false`），手机端 `MobileRaceStatusPill` 未接 `SwipeRail`（同行条家族里只有它没有左滑隐藏）。属「同一交互族只规划了其中一条入口」的设计遗漏，非实现 bug。

**落地**：

- **① 共享隐藏签名单一真源（`src/shared/dismissedRails.ts`）** —— 新增 `commitDismissSignature`（更新单条「按会话 id 键控的隐藏签名」并按需落盘；`omitEmpty` 为真时空串**删键**而非落 `""`）；签名本体复用既有 `@shared/raceNotice` 的 `raceNoticeSignature` / `resolveVisibleRaceNotice`（阶段 + 状态 + `updatedAt` 三元组），**赛马换代 / 阶段推进 / 报错变化 / 新进展 ⇒ 签名变化 ⇒ 行条自动复活**，隐藏不是永久静音。
- **② 桌面端（`src/renderer/src/components/race/RaceStatusPill.tsx` + 独立小模块 `src/renderer/src/store/raceRailDismiss.ts`）** —— 新增 `useComposerRaceRail(sessionId)` 单一真源 Hook：返回 `{ race, signature }` 或 `null`（含隐藏记忆判定，错误档以实时 `errors[race.id]` 为准而非重启可能残留的 `race.error`）；`Composer.TopRails` 的槽位空壳守卫与行条渲染**同源消费该 Hook**（隐藏后不再残留空壳边框）；`RailHeaderRow` 接入 `dismiss`（提示语 `raceRailDismissHint`），点击收起展开区并落库签名。隐藏记忆落在**独立小模块** `raceRailDismiss.ts`（`useRaceRailDismissed` + `persistRaceRailDismissed`，键 `cs.raceRailDismissed`，空串 = 撤销删键）—— **刻意不塞进 `chatStore.ts`**：该文件已逼近架构体量棘轮上限（`arch-budget-guard`），且本状态与其余职责无关；独立成模块后本次改动对 `chatStore` **零字节增量**。
- **③ 手机端（`mobile/src/components/RaceStatusPill.tsx` + 独立小模块 `mobile/src/store/raceRailDismiss.ts`）** —— 新增 `resolveVisibleMobileRace` / `useVisibleMobileRace`（同一签名判定）；行条本体包进 `SwipeRail`（左滑露出「隐藏」胶囊 / 贯穿长滑直接隐藏），落库前**复核签名**：离场动画窗口（210ms）内赛马有进展则**不落库、不弹「已隐藏」Toast**（不谎报），签名未变才落库；Toast 带「撤销」按钮，撤销即删键、行条立刻回来；`SessionPage` 的 `railSlots` 空壳守卫与分割线改用 `useVisibleMobileRace`（隐藏后行条与多余分割线一并退场）；隐藏记忆同样落在独立小模块（对 `remoteStore` **零字节增量**）。
- **④ 移动端 Toast 版式收口（`mobile/src/App.tsx`）** —— 用户实测反馈「**这个撤销按钮不应该换行，同时要注意和左侧内容的对齐**」：长文案（如「赛马条已隐藏，有新进展时会自动出现，也可从 + 菜单进入」）与「撤销」按钮同屏时，原 `rounded-full` 药丸把按钮挤成两行竖排（「撤 / 销」）。收口：Toast 卡片改 `rounded-[20px]` + `py-2 pl-4 pr-2/pr-4`（有/无按钮两态对称留白），文案列 `min-w-0 text-left` 吸收折行，撤销按钮 `inline-flex h-6 shrink-0 items-center justify-center whitespace-nowrap` —— **绝不换行、绝不压缩**，并与左侧文案 `items-center` 垂直居中对齐。
- **⑤ 关键文件**：`src/shared/dismissedRails.ts`、`src/renderer/src/store/raceRailDismiss.ts`、`src/renderer/src/components/race/RaceStatusPill.tsx`、`src/renderer/src/components/Composer.tsx`、`src/renderer/src/i18n/domains/race.ts`、`mobile/src/store/raceRailDismiss.ts`、`mobile/src/components/RaceStatusPill.tsx`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/App.tsx`、`mobile/src/i18n/{types,zh,en}.ts`、`docs/agents/ui.md`（契约 567）。
- **⑥ 验证** —— 定向 `npx vitest run` **16 文件 / 149 例全绿**（新增 `src/shared/dismissedRails.test.ts` 10 例、桌面 `src/renderer/src/components/race/RaceStatusPill.render.test.tsx` 14 例含「隐藏后 TopRails 彻底消失（无空壳边框）」与「隐藏后同快照保持隐藏 / 阶段推进 / errors 到来 / 新赛马开跑时自动重现」、手机 `mobile/src/components/RaceStatusPill.render.test.tsx` 12 例含「进行中左滑可隐藏 / Toast 撤销复活 / 210ms 窗口内不落库」三例、手机 `mobile/src/components/RaceStatusPill.test.ts` 18 例含 `resolveVisibleMobileRace` 隐藏与复活断言、`mobile/src/App.toast.test.tsx` 2 例 Toast 版式用例；另含 `SwipeRail.test.tsx` 8 / `SessionPage.sessionRefine.test.tsx` 4 / `HomePage.raceStrip.test.tsx` 5 / `WorkflowRailPill.test.tsx` 13 / `WorkflowRail.test.tsx` 8 / `PlanWidget.rail.test.tsx` 3 / `Composer.barAdaptive.test.tsx` 4 / `RailAlignment.test.tsx` 13 / `rails.conformance.test.ts` 19 / `i18nParity.test.ts` 6 / `raceNotice.test.ts` 10 等同族回归）；`oxlint` 对恢复的 2 个文件（`SessionPage.tsx` / `RaceStatusPill.test.ts`）0 warning / 0 error；`hooks-guard` / `ui-guard` / `check-reuse` / `airspace-guard` 全通过；`arch-budget-guard` 对 `SessionPage.tsx`（358277B < 基线 358292B）及 `chatStore` / `remoteStore` **零新增越界**（剩余 6 条违例属工作区并发会话在途改动）；`typecheck:mobile` 与 `agents-md check` / `contract-verify` 失败项均属并发会话在途文件/契约，契约 567 与本改动文件零错误；按契约 417 **未跑全量**。**待用户实测**：桌面端悬停赛马条点右侧隐藏钮 → 行条消失且不留空壳边框；手机端左滑赛马条点「隐藏」→ Toast 弹「赛马条已隐藏，有新进展时会自动出现，也可从 + 菜单进入」，「撤销」**单行不折行**且与左侧文案垂直居中；隐藏期间仍能从桌面工具栏 / 手机 `+` 菜单进入赛马；赛马推进后行条自动重现。

**行为口诀**：**「行条能藏不挡输入，签名一变就回来；撤销单行不折行，加号菜单照样进」**。


## 赛马执行页「调整角色」与「打开执行会话」水平对齐（2026-11-15 追加，契约 573）

**用户诉求**：用户附桌面端截图报「**这里调整选手和右边文字没有水平对齐**」，箭头指向执行者泳道底栏右侧的「↗ 打开执行会话 —— 右侧「变更」面板可逐文件查看 diff / 拒绝回退」。

**判据：纯代码 bug（实现与既定行内混排对齐规范不符），非功能设计遗漏** —— 同一行内两段文字的基线对齐早已有既定规范（契约 390「行内等宽与无衬线混排必须基线对齐」与 `docs/agents/ui.md`「行内混排对齐规范」），本处是实现未遵守：`BuilderSection` 执行/修复环节那条横向行容器用 `items-center`（只对齐行盒、不统一基线），而链接自身还挂死了 `self-start`（把该节点顶到行首高度）。两者叠加使右侧文字整体上飘。

**根因与实测**：Electron 离屏逐像素实测（真实编译样式 `out/renderer/assets/index-Be4hWyXj.css` + `Noto Sans SC`）：左侧「调整角色」按钮 `text-[11.5px]`、右侧链接 `text-[12px]`，两者 ascent/descent 比例不同 —— 修复前两段文字墨迹质心差 **Δ = -4.18px**（中位差 -4px），与用户截图观感一致；摘掉 `self-start` 并把容器改 `items-baseline` 后 **Δ = -0.18px**（残差 < 0.2px）。

**落地**：

- **① 横向行容器改基线对齐（`src/renderer/src/components/race/RaceView.tsx` 的 `BuilderSection`）** —— 执行/修复环节那条 `flex shrink-0 flex-wrap items-center gap-2` 改为 `items-baseline`；两段文字字号不同（11.5px / 12px）时只有基线对齐能让墨迹落同一条线。
- **② 链接摘掉 `self-start`（同一文件）** —— `self-start` 只对「独立成行的 flex-col 直系子项」有意义（完成页里独占一行的链接按钮靠它防横向铺满整宽）；进入横向行容器必须摘掉。链接类名改为 `max-w-full shrink-0 text-left text-[12px] text-accent transition hover:underline` 并**条件挂** `self-start`（仅完成页分支），另补 `max-w-full` / `text-left` 防窄屏折行后居中。
- **③ 完成页分支零回归** —— `done` 阶段链接仍独立成行并保留 `self-start`，视觉与行为不变。
- **④ 回归锚点（`RaceView.tuneEntry.test.tsx`）** —— 新增「『调整角色』与『打开执行会话』水平对齐」用例组：`building` / `repairing` 两态断言两者同处一个行容器、容器含 `items-baseline`、链接不含 `self-start`；`done` 态断言链接保留 `self-start`。**可失败性自检**：临时回退 `RaceView.tsx` 后该用例按预期报红（1 failed | 14 passed），恢复后全绿。
- **⑤ 研发规范沉淀** —— `docs/agents/ui.md` 新增契约 573「同行混排文字必须走基线对齐、严禁 `self-start` 顶格上飘契约」，并在 `scripts/contract-verify.json` 登记可执行绑定（`verify` = `RaceView.tuneEntry.test.tsx`，`owner` = `RaceView.tsx`）；`node scripts/agents-md.mjs sync` 已重生成 `docs/agents/INDEX.md`。
- **⑥ 避坑模式登记** —— `docs/bug-patterns/index.md` 新增 `BP-UI-015`「flex 行内文字挂 `self-start` 顶格上飘，与同行按钮基线错位约 4px」（次数 2：2026-10-24 移动端等待卡同根因 + 本次）。
- **⑦ 关键文件**：`src/renderer/src/components/race/RaceView.tsx`、`src/renderer/src/components/race/RaceView.tuneEntry.test.tsx`、`docs/agents/ui.md`（契约 573）、`docs/bug-patterns/index.md`（BP-UI-015）。
- **⑧ 验证** —— 定向 `npx vitest run src/renderer/src/components/race/` **16 文件 / 169 例全绿**；`npx tsc --noEmit -p tsconfig.web.json` 零错误；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` 全通过，改动文件 `oxlint` 0 违规；`agents-md sync` + `agents-md check` + `contract-verify` 通过（契约 573 已绑定）。`arch-budget-guard` 报的 10 条越界全部属并发会话在途改动（`remoteStore.ts` / `settings.ts` / `SessionManager.ts` / `rpcHandler.ts` / `chatStore.ts` / `types.ts`），本对话改动文件不在其列。按契约 417 **未跑全量**。

**待用户实测**：桌面端赛马执行/修复环节，底栏左侧「调整角色」与右侧「↗ 打开执行会话…」应落在同一水平线上；完成页的链接仍独立左对齐、不铺满整宽。

**行为口诀**：**「同行两段字，基线才是线；`self-start` 只留给独行，混排顶格必上飘」**。

## 赛马角色/阶段用时双端可见 —— 角色级耗时投影 + 跨端单调外推 + 首回合统计行补齐（2026-11-15 追加）

**用户诉求**：用户实拍手机端赛马页两张截图报「**赛马执行者看不到进行了多久**」—— 第一张执行环节进行中，执行者卡片右上角只写「进行中」、左下角只写「进行中 →」，底部「赛马统计」虽有 `执行 1h 42m`，但**角色级用时全链路缺失**；第二张点开「执行过程」抽屉，头部仍只有「进行中」而无任何时长。同时追问「**其他环节有这个问题吗**」。

**判据：功能设计遗漏补齐（非纯代码 bug）** —— 逐条排查后确认是**同一处设计缺口在七个环节的连片盲区**：

- **协议层从未投影角色时长** —— `RemoteRaceRoleView` 只有 `status` / `activity` / `finished` / `active` / `failed` / token / 费用，**无任何计时字段**；主进程 `raceProjection.roleView` 也没取任何计时（`SessionManager.turnElapsedFor` 这套现成的回合计时台账从未被赛马投影消费）。
- **视图层从未留时长槽位** —— 手机端 `RacePage` 角色卡只有状态文字、`RaceLaneSheet` 抽屉头只有状态文字；桌面端虽有 `RaceLane` 的 `· {fmtElapsed(now - turnStart)}`，但 `turnStart` 来自 `scopedMessages` 首条消息时间，**首包返回前是空窗**，且回合停下/冲线后直接消失（回看无记录）。
- **阶段统计首回合整行消失** —— 双端 `RaceStatsCard` 都只遍历 `stats[stage]` **已落账**的行，`stats[stage]` 为 `undefined` 时（首回合尚无 `turn_end` / `settleStage`）**当前阶段整行不渲染**；桌面端统计卡更只在 `stage === 'done'` 才挂载。
- **初审等待卡无时长** —— 桌面 `JudgePanel` 的「AI 初审评审中…」卡片是纯 `BrandHero` + 文案，无任何计时。
- **修复回环单轮耗时未展示** —— `RaceRepairRound` 已落盘 `startedAt` / `endedAt`，但双端均未渲染。

即：**阶段累计用时（契约 273 的「只算 AI 跑的时间」）早已规划并实现，但「单个角色这一棒跑了多久」与「环节进行中的实时用时」两个维度从未规划**，属设计遗漏。

**落地**：

- **① 共享层（`src/shared/race.ts`）** —— `RaceStageStats` 增 `roleDurations?: Partial<Record<RaceRole, number>>`（本阶段内各角色**已落账**的累计 AI 运行时长，旧持久化数据缺省为 0）；新增 `roleStageAccumulatedMs(stats, stage, role)` 与 **`resolveRaceStats(race, currentStageElapsedMs)`（双端统计卡单一真源）** —— 返回 `{ rows, total, liveStage }`，每行带 `settled` 标记与 `durationMs`；当前工作阶段已起表（`stageAt != null` 或 `currentStageElapsedMs > 0`）但**尚无正式落账**时，**合成一条 `settled: false` 的实时占位行**，使首回合阶段行不再整行消失。
- **② 主进程角色级计时（`src/main/race/raceStatsTracker.ts` + `RaceOrchestrator.ts`）** —— tracker 增 `roleWindows`（角色级运行时窗，独立于阶段墙钟并集）与 `openRoleTurn(g, sessionId)`：开窗时按 `g.sessions` 反查角色与阶段，回合收尾/中止时把该角色本次运行的时长累加进 `g.stats[stage].roleDurations[role]`（**阶段并集 `durationMs` 不重复计**）；`resetAll` / `beginStage` / `settleStage` 三处联动清理与结算。编排器 `runTurn` 在既有 `openTurnWindow(g)` 旁并列开 `openRoleTurnWindow(g, sessionId)`，两者成对闭合。
- **③ 跨端投影（`src/main/remote/raceProjection.ts` + `src/shared/remote.ts`）** —— `RemoteRaceRoleView` 增 `turnElapsedMs` / `turnClockId`（主进程 `TurnClock` 采样的**在飞回合**已流逝毫秒 + 回合身份键，配对下发）与 `stageRoleDurationMs`（该角色在本阶段的**累计**用时 = 已落账 + 在飞）；`RemoteRaceGroup` 增 `stageElapsedMs` / `stageClockId`（当前阶段累计总用时 + 阶段时钟身份键）。**严格只下发已流逝毫秒，绝不下发起点时间戳**（契约 347：跨端禁止裸减对方时钟）。
- **④ 跨端单调外推（`src/shared/monotonicClock.ts` + `mobile/src/hooks/useMonotonicElapsed.ts`）** —— 新增共享单调时钟：`stepMonotonicClock` 保证「同一 `clockId` 只前进不后退」（乱序迟到的更小样本整帧忽略）、「`clockId` 变化立即重锚」、「停表不叠加本地增量并按已展示高水位冻结防回跳」；移动端 Hook 只在 `ticking` 为真时启 1s 定时器（停表零开销），老桌面端 / 单测夹具缺省 `elapsedMs` 时回落 `fallbackBaseMs + (now - fallbackSinceMs)`。
- **⑤ 双端 UI** —— 手机端：新增 `RaceRoleElapsed` 组件（角色卡与抽屉头共用），`RacePage` 规划选手卡 / 裁决实施角色卡右端与 `RaceLaneSheet` 抽屉头副标题行接入；`RaceStatsCard` 与 `RaceStatusPill` 改走 `useMonotonicElapsed` + `resolveRaceStats`（首回合占位行的 token / 费用列显示 `—` 而非 `0`，与已结算值区分）。桌面端：新增 `StageElapsed.tsx`（`useRaceNow` / `StageElapsed` / `SpanElapsed`），`RaceStatsCard` 改走 `resolveRaceStats`；`RaceLane` 的走针**优先取 `chatStore.ui[sessionId].turnStartedAt`**（空闲→忙碌跳变即盖章，消除首包前空窗），缺失时才回落消息组起点；`JudgePanel` 初审等待卡补 `<SpanElapsed>`；`RacePitWall` 阶段耗时改「已落账累计 + 在飞增量」（暂停态保留累计值，不闪 0）；`RaceView` 审计卡 / `BuilderSection`（执行与修复环节）统一挂 `<StageElapsed>`，`RepairRoundView` 逐轮补 `<SpanElapsed>`。
- **⑥ 关键文件**：`src/shared/race.ts`、`src/shared/race.test.ts`、`src/shared/remote.ts`、`src/shared/monotonicClock.ts`、`src/main/race/raceStatsTracker.ts`、`src/main/race/RaceOrchestrator.ts`、`src/main/remote/raceProjection.ts`、`mobile/src/hooks/useMonotonicElapsed.ts`、`mobile/src/components/RaceRoleElapsed.tsx`、`mobile/src/components/RaceStatsCard.tsx`、`mobile/src/components/RaceStatusPill.tsx`、`mobile/src/components/RaceLaneSheet.tsx`、`mobile/src/pages/RacePage.tsx`、`src/renderer/src/components/race/StageElapsed.tsx`、`src/renderer/src/components/race/RaceStatsCard.tsx`、`src/renderer/src/components/race/RaceLane.tsx`、`src/renderer/src/components/race/JudgePanel.tsx`、`src/renderer/src/components/race/RacePitWall.tsx`、`src/renderer/src/components/race/RaceView.tsx`。
- **⑦ 验证** —— 定向 `npx vitest run` **52 文件 / 576 例全绿**（新增 `src/shared/monotonicClock.test.ts`、`mobile/src/hooks/useMonotonicElapsed.test.tsx`、`mobile/src/components/RaceElapsed.test.tsx`、`src/renderer/src/components/race/RaceStatsCard.firstTurn.test.tsx` 四组回归锚点；另含 `src/shared/race.test.ts`、`src/main/race/` 全量、`src/main/remote/raceProjection.test.ts`、双端 `RaceStatusPill` / `RaceLaneSheet` / `RacePage`、桌面 `race/` 全部组件）；`npm run typecheck:mobile` 通过；改动文件 `npx oxlint` 0 warning / 0 error；`hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `contract-verify` / `notes-guard` / `check-deps` / `check-engine-literals` / `verify:artifacts` 全部通过（新增越界 0）。`typecheck:node` 与 `typecheck:web` / `typecheck:tests` 各自仅剩**并发会话在途**的 `src/main/engine/qoder/QoderAdapter.ts`（`TS2339`）与 `src/renderer/src/store/chatStore.ts`（`TS2304`）报错，本对话改动文件 **0 错误**。按契约 417 **未跑全量**。**待用户实测**：手机端赛马页各角色卡右端与「执行过程」抽屉头部应显示实时走针用时（执行者首回合未结束时亦可见），底部统计表在首回合即出现当前阶段行（token / 费用显示 `—`）；桌面端泳道头计时在首包返回前即起步，初审等待卡与修复轮次行显示各自耗时。

**行为口诀**：**「角色这一棒跑多久，阶段这一关跑多久，双端一处真源；只发毫秒不发明戳，乱序迟帧永不倒退；首回合先亮行，再补数不填零」**。

## 赛马泳道观感重构（画布加宽 · 去分道线 · 头部双行 · 长指令默认折叠 · 窄栏子代理卡）与放大弹层冲线态同源（2026-11-17 追加，契约 591）

**用户诉求**：用户附三选手赛马截图报「**每个泳道是不是离得太近了，有些拥挤。而且每个泳道太窄了。三选手和两选手的界面该怎么设计**」；改完之后又报「**已冲线的选手展开看怎么状态是「已停止」**」。

**判据**：

- **布局拥挤 ⇒ 呈现层设计收敛（非 bug）** —— 三栏被 `max-w-7xl`（1280px）硬锁在中间，宽屏两侧白空、栏内有效阅读宽度只剩 ~355–380px（接近手机竖屏），连带型号名被右侧状态簇挤成 `kimi/k3.1...`、子代理名被压成 `ScoutA...`；栏间还叠了「卡片圆角边框 + `w-px` 细竖线」两道边界，观感拥挤。三选手与两选手共用一套写死宽度，未按「两选手要阅读舒适、三选手要空间最大化」分开定档。
- **展开弹层显示「已停止」⇒ 功能设计遗漏收口** —— `RaceLane` 的冲线判据是 `done = finished ?? !running`；原设计只让**原位泳道**传 `finished`（`finishedOf(r)` / `builderFinished`），**漏了 `LaneZoom` 放大弹层这条同状态入口**。于是「A 已交卷（会话回 `idle`）、B/C 仍在跑」时，外层泳道显示「已冲线 🏁」，而同一个角色的放大弹层因 `running=true` 且无 `finished` 算出 `done=false`，被判成「已停止」（同一角色、同一时刻、两种状态）。

**落地**：

- **① 画布与间距（`src/renderer/src/components/race/RaceView.tsx` 的 `DualLanes` / `src/renderer/src/components/race/ArtifactsPreview.tsx`）** —— 三选手上限 `max-w-7xl`（1280px）→ `max-w-[1720px]`、栏距 `gap-4` → `gap-5`（20px）；两选手上限 `max-w-5xl`（1024px）→ `max-w-[1320px]`、栏距 → `gap-6`（24px）；两处一并删除栏间 `w-px bg-line` 竖线（圆角卡片自身边框 + 留白已足够界定边界）。竞速期泳道与裁判阶段方案对比区（`ArtifactsPreview`）同口径，避免“规划阶段宽了、进裁判又缩回”的跳变。
- **② 泳道头双行让位（`RaceLane.tsx` / `ArtifactsPreview.tsx`）** —— 头部容器改 `flex-col gap-0.5`：首行只放徽标 + 角色名与右侧 `shrink-0` 的状态/控制簇（中止 / 剔除 / 💬 / ⚙ / ⤢）；引擎·模型·思考档副标题**独占第二行**（`w-fit max-w-full truncate pl-8 font-mono`）并挂 `<Tip side="bottom" align="start" onlyOverflow>` 兜底全文。型号名不再与状态文字争宽，长型号只在自身内截断且可悬停看全。
- **③ 长赛道指令默认折叠（新增 `src/renderer/src/components/stream/leaves/userBubbleCompactContext.ts` + `UserBubble.tsx` + `RaceLane.tsx`）** —— `RaceLane` 内容区包 `<UserBubbleCompactContext.Provider value={true}>`；`UserBubble` 在 `compactPrompt` 为真、且**无附件 / 无选区 / 无 `webDebugCard`** 时，对「含换行或超过 120 字」的纯文本指令默认渲染单行摘要条（`data-testid="race-prompt-collapsed"`，首行文字 + 「展开」），点击展开完整气泡；展开态操作行常驻「收起」钮（`shouldCompact` 时操作行常显，不再 hover-only）。首条【只读约束】不再在每条泳道首屏重复占 8–10 行。主对话 Context 缺省 `false`，普通会话表现零变化。Context 单独成叶子模块导出（不写在组件文件里）—— 写在组件文件内会被 Fast Refresh 重新求值，与 `RaceLane` 持有引用失配，表现为开发期指令不折叠（已实测）。
- **④ 窄栏子代理卡自适应（`src/renderer/src/components/MessageItem.tsx` + `src/renderer/src/styles/index.css`）** —— 子代理卡壳挂 `.subagent-card-shell` 并设 `container-type: inline-size`（零 JS 分支、只跟随所在容器宽度，非视口），模型徽标加 `.subagent-model-badge`：容器 `≤500px` 时限宽 `6.5rem` 并省略号截断，`≤380px` 时直接隐藏次要模型徽标（悬停经 `Tip onlyOverflow` 仍可看全名），优先保住子代理角色 / 任务标题的可读宽度。
- **⑤ 放大弹层冲线态同源（`RaceView.tsx`）** —— `LaneZoom` 新增 `finished?: boolean` 并透传给内部 `<RaceLane … finished={finished}>`；`DualLanes`（`finishedOf(r)`）、`BuilderSection`（`builderFinished`）、`RepairRoundView`（恒 `true`）三处调用点按外层同口径传入。`done = finished ?? !running` 的判据不动 —— 只保证每个渲染入口都拿到同一个冲线事实。
- **⑥ 关键文件**：`src/renderer/src/components/race/RaceView.tsx`、`src/renderer/src/components/race/RaceLane.tsx`、`src/renderer/src/components/race/ArtifactsPreview.tsx`、`src/renderer/src/components/stream/leaves/UserBubble.tsx`、`src/renderer/src/components/stream/leaves/userBubbleCompactContext.ts`、`src/renderer/src/components/MessageItem.tsx`、`src/renderer/src/styles/index.css`、`docs/agents/race.md`（契约 591）。
- **⑦ 验证** —— 定向 `npx vitest run src/renderer/src/components/race/ test/streamKernel.imports.test.ts` **18 文件 / 188 例全绿**（新增 `RaceLane.test.tsx` 2 例：副标题独占第二行且不被右侧状态挤压 / 长指令默认折叠 → 展开 → 再收起；新增 `LaneZoom.test.tsx` 1 例：`running && finished` 时弹层显示「已冲线」且 `not.toContain('已停止')`）；`npx vitest run test/truncateAxisDecoupling.test.ts src/renderer/src/components/MessageItem.*.test.*` **24 文件 / 190 例全绿**；`npm run typecheck:web`（含 hooks-guard / airspace-guard / check-reuse / ui-guard / arch-budget 全链门禁）与 `npm run typecheck:tests` 通过；改动文件 `npx oxlint` 0 error / 0 warning（唯一既有 warning 在 `ArtifactsPreview` 的 `tone` 参数）；`scope:check` 本会话改动全部在允许面内（越界条为并行会话在途文件，未回退未改写）。`npm run typecheck` 全链在 `typecheck:node` 阶段受并行会话在途的 `src/main/remote/rpcHandler.modelLabels.test.ts` 阻塞，非本对话改动。按契约 417 **未跑全量**。

**待用户实测**：① 三选手赛马（建议 1920px 或常规桌面宽度）「三规划 / 交叉反驳」与「裁判」两阶段泳道应铺开不再被 1280px 锁死、栏间只有 20px 留白且无中间细竖线；选手 B/C 头部第二行型号名（如 `kimi/...` / `relay-a/...`）完整或悬停可见全文。② 首条【只读约束】默认收成一行，点击展开后内容完整、可再收起。③ 派出子代理时角色名（如 `Scout…`）不再被模型徽标压成一两个字母。④ 对已冲线角色点 `⤢` 放大，弹层右上角应显示「已冲线 🏁」而非「已停止」。⑤ 两选手赛马保持居中舒适宽度（1320px 上限 / 24px 间距）。

**行为口诀**：**「宽屏吃满、分道靠留白；型号独占第二行，长指令先收一行；冲线标记从外层带进弹层，同一角色不给第二种状态」**。

## 赛马「执行 ⇄ 审计」闭环角色展示态收口（2026-11-18 追加，契约 602）

**用户诉求**：用户附两张手机端赛马截图报「**赛马审计一次后二次审计，状态就不应该显示为已冲线吧？怎么设计**」；确认选 **方案 B（闭环内去 🏁 化，细分回环专属文案，完赛才挂 🏁）** 后落地，并在子代理对抗审核后补齐二审前置窗口与回看双阶段判据。

**判据**：**功能设计遗漏收口** ——

- **冲线判据只规划了「单向产物落盘」** —— `raceRoleFinished` 对 `auditor` 只写 `!!g.audit`，而审计打回后 `g.audit` 会保留最近一次 FAIL 快照；「执行 ⇄ 审计」本是**可返场闭环**（审计不通过 → 执行者返场修复 → 审计员返场复审），设计未为返场建模，历史快照被当成本轮已完结，导致二审期间审计员挂「已冲线 🏁」并连锁吞掉运行态（计时冻结、星轨消失、单角色停止 / 补充指令入口消失、在飞过程流被折叠）。
- **修复回环的角色态两侧不对称** —— `raceRoleActive('repairing')` 同时把 `builder` 与 `auditor` 标为工作态；而此时实际跑回合的只有执行者，审计员在等待复审。一旦 `finished` 修正为 `false`，复用首轮空闲审计会话（`status='idle'`）会被 `raceMemberStatus` 误判为「已停止」并冒假重试钮。
- **未规划「阶段已切入、prompt 尚未发出」的准备窗口** —— 二审 `runAuditing` 先广播 `stage: 'auditing'`，再异步 `changesDigest`（空 diff 还会复查 5s）后才发 `prompt`；此窗口复用首轮 `idle` 会话，在无宽限的成员态判定下闪「已停止」，点「重试」会绕过守卫重开第二条阶段链，对同一会话双发。
- **回看执行阶段的阶段参数错用** —— 后台已进 `repairing` 时只读回看 `building`，`BuilderSection` 把当前阶段当作被查看阶段传给 `raceRoleFinished`，泳道与放大弹层双双落进「已停止」，与回看横幅「仍在后台继续」矛盾。

**落地**：

- **① 展示态单一真源（`src/shared/raceRoleState.ts`）** —— 新增 `RaceRoleDisplayStatus`（`running` / `repairing` / `reauditing` / `pending_review` / `pending_reaudit` / `waiting` / `stopped` / `finished`）与 `resolveRaceRoleDisplayStatus({ role, stage, repairRound, status })`：
  - `repairing` → 执行者「修复中」、审计「待复审」；
  - `auditing` → 执行者「待审阅」、审计首轮「进行中」、`repairRound > 0` 时「复审中」；
  - 异常停摆恒为「已停止」；**只有 `done` 收束为「已冲线 🏁」**；
  - `raceRoleFinished` 在 `auditing` / `repairing` 期间对 `auditor` 恒 `false`；`raceRoleActive('repairing')` 收窄为仅 `builder`（调参准入仍走独立的 `tuneableRolesForStage` / `tuneRolePhase`，不受影响）。
- **② 二审前置准备窗口（`src/shared/race.ts` / `RaceOrchestrator.ts` / `RaceManager.ts` / `raceProjection.ts` / `raceStore.ts`）** —— 新增进程内瞬态 `RaceGroup.preparingRoles` 与 `race.preparing` 事件（`persist` 剔除、载入清理、切阶段 / 收官清空）；`runAuditing` 用 `setRolePreparing('auditor', true/false)` 包裹 `changesDigest`（含 5s 复查）与 `ensureRole`，发 `prompt` 前解除；`resume` 在该窗口直接让位；`updateAuditor` 递增代际作废旧摘要链后按新引擎重跑；投影新增 `RemoteRaceRoleView.preparing`。
- **③ 成员态接入（`src/shared/raceMemberStatus.ts`）** —— 新增 `preparing` 入参：真实忙态仍优先判 `running`，非打断态下 `preparing` 按 `waiting` 处理，打断态仍收敛为 `stopped`。
- **④ 双端消费（契约 202 / 206 / 591）** ——
  - 桌面：`RacePitWall` 的 `live` 态改用 `raceMemberStatus` 接管（根治 `live=true && !sessionId` 谎报已停止），`RaceStatusPill` / `RaceView.AuditCard` / `RepairRoundView` / `BuilderSection` 全部委托 `resolveRaceRoleDisplayStatus` + `raceDisplayStatusKey`；`RaceLane` 增 `runningLabel` / `finishedLabel` 覆盖位，`LaneZoom` 同口径透传；`BuilderSection` 回看时把被查看阶段（`review ? 'building' : race.stage`）传给冲线判据。
  - 手机：`mobileMemberStatus` 透传 `preparing`；`RaceStatusPill` 导出 `mobileRoleDisplayText`，`RacePage` 角色卡与 `RaceLaneSheet` 抽屉头共用；「待审阅」在抽屉头补中性灰点（无 🏁 也无金点）。
  - i18n 四键（`raceRoleRepairing` / `raceRoleReauditing` / `raceRolePendingReview` / `raceRolePendingReaudit`）中英双端齐备。
- **⑤ 关键文件**：`src/shared/raceRoleState.ts`、`src/shared/race.ts`、`src/shared/remote.ts`、`src/shared/raceMemberStatus.ts`、`src/main/race/RaceOrchestrator.ts`、`src/main/race/RaceManager.ts`、`src/main/remote/raceProjection.ts`、`src/renderer/src/store/raceStore.ts`、`src/renderer/src/i18n.ts`、`src/renderer/src/i18n/domains/race.ts`、`src/renderer/src/components/race/{RaceLane,RaceView,RacePitWall,RaceStatusPill}.tsx`、`mobile/src/components/{RaceStatusPill,RaceLaneSheet}.tsx`、`mobile/src/pages/RacePage.tsx`、`mobile/src/i18n/{types,zh,en}.ts`。

**验证**：定向 `npx vitest run` **17 文件 / 289 例全绿**（锚点：展示态全矩阵与首轮复审真实边界 `repairRound: 1`、`preparing` 的 `waiting/stopped/running` 三路、`preparingRoles` 投影仅健康态下发、二审前置窗口 `resume` 让位与换引擎作废旧链、双端态势条 / 状态横条 / 审计卡 / 修复回看 / 抽屉渲染）；契约 203 可失败性自检（临时注释 `raceMemberStatus` 的 `preparing` 守卫 → 5 个套件转红，还原复绿）；`npm run typecheck` 四段与静态门禁（`hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `contract-verify` 等）全绿；改动文件 `oxlint --type-aware` 0 error（`src/shared/remote.ts` 2 条存量未使用类型 import warning）；`npm run scope:check` 31 个文件全部在允许面内。按契约 417 **未跑全量**。

**待用户实测**：① 一审 FAIL 进入修复第 1 轮：双端执行者显「修复中」、审计显「待复审」，不显示「已冲线 / 已停止」，不出假重试钮。② 修复完成切入二次审计的准备阶段（`changesDigest` 窗口）：审计显「待复审」，不闪「已停止」；进入回合后变「复审中」并恢复星轨、单角色停止与补充指令，角色计时从首轮累计时长继续走针（与统计卡一致）。③ 二审进行中点赛程电路「执行」节点回看、再点 `⤢` 放大：泳道与弹层均显「待审阅」而非「已停止」。④ 二审 PASS 收官后双端统一「已冲线 🏁」。

**行为口诀**：**「闭环未收束，谁都不挂 🏁；审阅、修复、复审各有名，准备窗里先等一等」**。

## 赛马执行/审计闭环的回合结算、打断态、叫停与费用展示可靠性收口（2026-11-18 追加）

**用户诉求**：用户附手机端赛马截图报「提示我需要处理，执行者显示已停止，但我看还在运行呢啊」，要求「你看看都有哪些问题」并「全部修复」；修复后要求「派子代理审核」（两路只读对抗审核又补出 4 处边界，一并收口）。

**判据**：**功能设计遗漏**（逐条根因）——

- **回合结算只规划了「忙等上限」一种兜底** —— `settleEngineTurn` 对 `automatedPromptBlockingStatus` 的 `running` / `starting`（前台回合在飞）与 `awaiting`（审批/提问阻塞）一视同仁，满 `busyMaxWaitMs`（15 分钟）即按 `end_turn` 交卷；而各引擎 `TurnWatchdog` 在 `turn.ended` 时已撤防，一旦适配层没能把会话状态切回 `idle`，静默轮询就成了唯一出口。实测事故链：执行者真在跑 → 被强判交卷 → 审计只看到改了 1 个文件的半成品判 FAIL → 自动修复指令撞上仍在跑的同一会话被 `AUTOMATED_PROMPT_BLOCKED` 拦回 → 整场赛马 `interrupted` 静默停摆。
- **`bgDrain` 挂起定时器未随续跑回合撤销** —— 首回合以 `{ backgroundPending: true }` 收尾后挂上 15 分钟绝对超时；子代理回传唤醒的续跑回合（`turn.started`）只清了静默窗定时器，没清挂起定时器，旧定时器在续跑中途引爆，再次以半成品交卷。
- **打断态只按「应用重启」一种语义规划** —— 共享判据把 `interrupted` 排在忙态判定之前，而 `interrupted` 并不只代表重启（自动发送门拦截、审计停摆等异常分支同样落 `interrupted`）。结果：「角色仍在跑」时双端一律显示「已停止」，`■ 停止此角色` / `💬 补充指令` 入口消失，反而露出点了就撞安全门的「重试」；同屏自相矛盾（成员卡「已停止」、下方活动行仍在滚动）。
- **编排器的「在飞回合」只认 `pendingTurns`** —— 回合被结算摘除后底层会话可能仍在跑（事故现场正是如此），此时 `stopRole` / `cancel` / `overrideAudit` / `updateRole` 全部叫不停；`cancelTurn` 对「仅等 drain 的空闲适配器」还会透传 `sessions.cancel`（Claude 留下 `cancelRequested` 脏标记污染下一回合，Antigravity 直接 no-op 挂等 15 分钟）。
- **恢复入口未规划「当前阶段角色仍在飞」** —— `resume` 只对 `planning`/`rebuttal` + `chainActive` 做了守卫，其它阶段直接清 `interrupted`、`clearStageClock` 并重开阶段链，接着撞安全门把 `error` 写回；手机端还先弹出「已继续执行」。
- **审计问题抽取只按「`-`/`*` + 空格」的单一列表形态规划** —— `+` 列表整条漏收；更严重的是标记正则用 `\s*` 允许零空白，把 `1. **【现存破坏性缺陷】…**` 的首颗 `*` 当列表符吞掉，条目被渲染成斜体且句尾多出一颗裸 `*`（形态覆盖不全与正则边界缺陷叠加）。
- **费用展示只规划了「有价」一态** —— 编排模型 `gemini-pro-orchestrator` 不在内置费率表，2.53M token 算价返回 `undefined` 并落盘成 `costUsd: 0`，统计卡显示 `¥0`（被读成免费）；`usage.byModel` 分段与「有价 + 无价混存」没有下限标识；历史「有 token 但 `costUsd` 为 0」的行也无法与「真免费」区分。
- **`race.list` 投影每次全量重读** —— 每 2.5s 轮询都对每个角色 `getMessages()` 全量重扫 token 与最新活动，生成期还反复走 `sessionUsageCost`（miss 路径会整表原子写）；实测单次 `race.list` 0.6–2.0s 阻塞主进程（角色消息库本场已 9MB+）。

**落地**：

- **① 回合结算上限分层（`src/main/infra/turnSettle.ts`）** —— `settleAfter` 把两条阻塞拆开：`running` / `starting` 绝不按 `busyMaxWaitMs` 强结算（改由 `SETTLE_RUNNING_MAX_WAIT_MS`（3h；显式覆写 `busyMaxWaitMs` 时按其 8 倍）硬兜底，防 Watchdog 撤防后彻底死锁），仅非运行阻塞（`awaiting`）满 15 分钟才收束，且收束原因改为 **`interrupted`**（`end_turn` 会让编排器误以为正常交卷并推进阶段链）；`bgDrain` 挂起改为 `bgPending` + 单调 `bgToken` 令牌（重复挂起去重、过期超时回调自动作废），`turn.started` 到达即 `unmarkBgDrain()`；`onMarkBgDrain` 增加 `onCancel` 回调，空闲挂起被外部取消时直接按 `cancelled` 收束。同族后续改动（`isBackgroundActive` + `bgDrainTimedOut`）进一步把「drain 超时但后台仍活跃」也收敛为 `interrupted`。
- **② 打断态运行判据（`src/shared/raceMemberStatus.ts` 的 `isRaceRoleLiveBusy`）** —— `starting`/`running`/`awaiting` 恒判忙（应用重启会把历史会话重置为 `closed`，三态只可能来自本进程真实在飞的回合），`interrupted` 只收束「未水合 / 已关闭 / 空闲 + 后台残余」；`raceMemberStatus` 改为委托该判据。双端消费：桌面 `RaceLane`、`RacePitWall`、`RaceView`（审计卡头与内嵌泳道同口径）、双端 `RaceStatusPill`、手机 `RacePage` 角色卡与 `RaceLaneSheet` 抽屉头；`RaceLane` 的收笔宽限窗叠加 `!raceInterrupted`。桌面打断态一律收起 `💬` 补充指令（与 `RaceOrchestrator.sendSteering` 及手机端同口径，契约 422），审计卡 `LaneZoom` 绑 `laneZoomable` 并在离开 `auditing` 时自动关闭、恒传 `finished={false}`（契约 591）。
- **③ 编排器在飞判据收口（`RaceOrchestrator.ts` / `RaceManager.ts`）** —— `RaceSessionHost` 新增可选 `isSessionBusy`，`RaceManager.isSessionBusy` = 会话忙 ∪ `awaitingBgDrain`；编排器统一走 `isRoleSessionBusy`（`pendingTurns` ∪ `retryWaits` ∪ `host.isSessionBusy`），`stopRole` / `cancel` / `overrideAudit` / `updateRole`（含 `updateJudge`）全部改用它；`cancelTurn` 对「仅等 drain 且前台空闲」的会话直接摘挂起并按 `cancelled` 结算，绝不透传空转的 `sessions.cancel`。另补三处防呆：`finish()` 幂等（`done` 只放行 `undelivered → overridden` 这一次人工放行翻案）、`runBuilding`/`runAuditing`/`runRepair` 跨 `await` 的 `stale(g, myGen)` 代次守卫、`resume` 的 `busyStageSession` 守卫（角色仍在飞时保留 `interrupted` 与 `stageAt` 并提示先停止，不再清计时表）。
- **④ 审计问题抽取正则（`src/main/race/racePrompts.ts`）** —— 抽出 `AUDIT_ISSUE_LIST_LINE` / `AUDIT_ISSUE_MARKER_HEAD` / `AUDIT_ISSUE_SECONDARY_BULLET` 三条同源正则：`-`/`*`/`+` 与 `1.`/`1)` 后必须紧跟空白（不吃 `**加粗**`、不把 `0.1ms` / `1.5倍` 当编号），`•`/`·` 与 `1、` 保留零空白兼容；兜底模式与剥符号共用同一组正则，杜绝「判定一套、剥离另一套」。
- **⑤ 费率与费用展示（`src/main/usage/pricing.ts` / `RaceManager.estimateTurnCost` / `raceStatsTracker.ts` / `src/shared/race.ts` / 双端 `RaceStatsCard`）** —— 内置费率表补 `gemini-4-carbon`（2 / 10 / 0.1 USD/M），并让 `queryVariants` 把 `gemini-pro-orchestrator` 映射到它（**不在表里再登记一条同名行**，否则设置页重复展示、且用户/在线覆盖 `gemini-4-carbon` 时会被静态行短路）；`estimateTurnCost` 改为返回 `{ costUsd, costPartial }`：`usage.byModel` 逐段按「原样分段（含网关定制价）→ 归一裸名」查价累加，有正耗分段未命中即标 `costPartial`，`byModel` 全是零 token 分段时回退单模型口径（**2026-11-24 更新**：该出口已收敛到 `computePricedRowSegments` 统一算术并放行残差 `byModel` —— 残差归主模型、`contextUsed` 只作用于主模型段，见本文件 2026-11-24「赛马角色回合费用按模型分账修正」小节与契约 663；上述逐段累加语义仅在「分段即全量」时等价）；`RaceStatsTracker.bump` 保留 `costUsd: undefined` 语义（不再把 `undefined + undefined` 折成 `0`）并汇总 `costPartial`；`@shared/race` 新增 `formatRaceStatsCost`（未计价 / 0 值 → `—`，部分计价 → `≥` 前缀，含 `≥<$0.01`）与 `resolveRaceStats` 的正价汇总 + 历史「有 token 但 `costUsd: 0`」兼容判据，双端统计卡共用同一出口；手机统计卡费用列 44px → 56px（防 `≥¥88.56` / `≥$12.34` 挤进相邻列）。
- **⑥ 投影缓存与内容戳（`src/main/remote/raceProjection.ts` / `rpcRaceHandlers.ts` / `messageStore.ts` / `SessionManager.ts`）** —— `roleMessageSummaryCache` 按 `SessionManager` 实例（`WeakMap` + epoch）+ LRU 512 缓存角色消息摘要，键为「载入前磁盘戳 / 载入后驻留戳」双签名 + `forkSeedCount`（`MessageStore` 淘汰回磁盘后仍能命中，无需重读）；`liveBusy` 时跳过生成期热路径 `sessionUsageCost` 但保留在飞计时走针；`rpcRaceHandlers` 统一经 `projectRace` 注入 `isAwaitingBgDrain`，`race.list` 单批复用 Claude 别名映射读取。配套修「淘汰窗口滑回旧戳」：`MessageStore` 暴露 `pendingEvictRev` 且 `stamp()` 覆盖 `pendingEvict`，`SessionManager.messageStampForRemote` 优先取常驻/在飞淘汰的权威 `rev`，冷态把 `.json` 与 `.journal.jsonl` 的 `mtimeMs:size` 一起纳入签名。
- **⑦ 关键文件**：`src/main/infra/turnSettle.ts`、`src/shared/raceMemberStatus.ts`、`src/shared/race.ts`、`src/main/race/{RaceOrchestrator,RaceManager,racePrompts,raceStatsTracker}.ts`、`src/main/usage/pricing.ts`、`src/main/remote/{raceProjection,rpcRaceHandlers}.ts`、`src/main/engine/{messageStore,SessionManager}.ts`、`src/renderer/src/components/race/{RaceLane,RacePitWall,RaceView,RaceStatsCard}.tsx`、`mobile/src/components/{RaceStatsCard,RaceStatusPill,RaceLaneSheet}.tsx`、`mobile/src/pages/RacePage.tsx`。

**验证**：改动以 7 笔原子提交落在任务分支（审计问题抽取 / 回合结算 / 费率 / 费用展示 / 投影缓存 / 解耦回合叫停 / 打断态与双端交互）。提交前定向 35 套件 / 546 例全绿、`npm run typecheck` 四段与全链静态门禁通过、`npm run scope:check` 37 个改动文件全部在允许面内；建档时于最新 main 上复跑主链路定额用例 `npx vitest run src/shared/raceMemberStatus.test.ts src/shared/race.test.ts src/main/infra/turnSettle.test.ts src/main/race/racePrompts.test.ts src/main/race/raceStatsTracker.test.ts src/main/usage/pricing.test.ts src/main/remote/raceProjection.test.ts src/main/race/RaceManager.bgDrain.test.ts src/main/race/RaceManager.costKey.test.ts src/renderer/src/components/race/RaceStatsCard.firstTurn.test.tsx mobile/src/components/RaceStatsCard.test.tsx` → **11 文件 / 247 例全绿**。契约 203 可失败性自检已实测（把 `AUDIT_ISSUE_MARKER_HEAD` 退回旧 `\s*`、或把 `isRaceRoleLiveBusy` 换回旧的 `interrupted` 优先判定，对应套件即转红，还原复绿）。按契约 417 **未跑全量**。

**待用户实测**：① 让执行者/审计员跑一个超过 15 分钟或带子代理续跑的回合，赛马不应在 15 分钟处被误判为交卷并推进审计。② 制造「打断横幅在场但角色确实还在跑」的场面（如自动发送门拦截后），双端角色卡/抽屉应显示「进行中」并可点 `■ 停止此角色` 真正叫停，不再出现「已停止」+ 点了报错的「重试」；重启应用后再进同场赛马应回落「已停止」+「重试」。③ 打断态点顶栏「继续」时若角色仍在飞，应保留耗时并提示先停止该角色，而不是弹「已继续执行」。④ 审计 FAIL 的问题列表首条若以 `**加粗**` 开头应正常加粗、句尾无多余 `*`；`+ 条目` 也能收进列表。⑤ 用 `gemini-pro-orchestrator` 跑完一场后角色卡与统计卡应有费用；未配价模型应显示 `—`，混合场景总计带 `≥`，不出现 `¥0`。⑥ 手机停在赛马页期间主进程不应再出现 0.6–2.0s 的 `race.list` 卡顿。

**行为口诀**：**「运行中的回合不吃静默窗的刀；打断不等于停跑；叫停先认会话忙；价目未知给破折号、下限加等号；列表符号后面必须有空格」**。

## 赛马角色在飞耗时真源收口 —— 后台挂起等 drain 与接续子回合不再断表（2026-11-18 追加，契约 574）

**用户诉求**：用户附手机端赛马「交叉反驳」阶段截图问「**选手 A 的进行中怎么没有时间，选手 B 有**」——`claude-opus-5-5`（选手 B）状态行显示「进行中 16m 42s」，`gemini-4-carbon`（选手 A）只有「进行中」。

**判据：功能设计遗漏补齐（非纯代码 bug）** —— 2026-11-15 落地的角色级用时只规划了「单引擎回合 `TurnClock`」与「已落账 `roleDurations`」两段真源，**整轮 `runTurn` 的完整生命周期从未有独立表针**，于是三个真实窗口都断表：

- **后台挂起等 drain 窗口**：Antigravity 等引擎子代理回传前，前台子回合先以 `turn.ended(backgroundPending: true)` 收尾、会话回 `idle`，主进程 `clearTurnClock` 随即把 `turnElapsedFor` 清成 `undefined`；而 `runTurn` 的关窗（写 `roleDurations`）要等真正交卷才发生。两段真源同时为空 → `turnElapsedMs` 不下发、`stageRoleDurationMs` 拼不出来，手机 `RaceRoleElapsed` 返回 `null`、桌面 `RaceLane` 断表（正是截图里选手 A 的形态；同屏选手 B 仍在单回合内飞，`TurnClock` 有效所以有「16m 42s」）。
- **自起接续子回合**：子代理结果落盘后唤醒接续回合，`TurnClock` 从 0 重新盖章，投影会从「16m 42s」跌回「5s」，前段耗时被整段吞掉。
- **引擎冷启动 / 防抖收口窗**：`runTurn` 已派发但适配层还没回 `running`、以及回合收笔后的防抖等待期，两段真源同样都没有值。

**落地**：

- **① 共享契约（`src/shared/race.ts`）** —— `RaceGroup` 增进程内瞬态 `roleAt?: Partial<Record<RaceRole, number>>`（各角色当前在飞回合起点，**绝不落盘**）；`RaceEvent` 增 `race.roleTimer`，并让 `race.stats` 携带同一次快照的 `roleAt` 原子同步。
- **② 主进程唯一写者（`src/main/race/raceStatsTracker.ts`）** —— `openRoleTurn` 开窗即按 `roleForSession` 反查角色写 `g.roleAt[role]`（含 `preJudge`），关窗把本次时长累加进 `roleDurations[role]` 后再清表针；`settleStage` / `beginStage` / `resetAll` / 窗口重建（`syncRoleAt`）联动清理。`roleAt` 与 `stageAt` / `stats` 写权同源收在 tracker，编排器只保留单行委托，门面 parity 测试守「服务内不得直接赋值」。
- **③ 不落盘（`src/main/race/RaceManager.ts`）** —— `persist` 与 `bgDrainSessions` / `preparingRoles` 一并剔除 `roleAt`，杜绝重启后凭旧起点算出假活耗时。
- **④ 跨端投影（`src/main/remote/raceProjection.ts`）** —— `canTick`（`!finished` 且会话非 `error` / `closed`，`interrupted` 时仅 `liveBusy` 放行）为真时优先用 `g.roleAt[role]` 折算**已流逝毫秒**并给配对身份键 `${raceId}:${stage}:${role}:${roleAt}`，`stageRoleDurationMs` = 已落账 + 在飞；未开窗（单测直调等）才回落 `TurnClock`。仍严格只下发毫秒、绝不下发起点时间戳（契约 347 / 574）。
- **⑤ 双端消费** —— 桌面 `raceStore` 按 `race.roleTimer` / `race.stats` / `race.stage` / `race.done` 维护 `roleAt` 生命周期；`RaceLane` 头部走针改「阶段角色已落账 + `roleAt` 在飞窗」，消息兜底起点跳过尾部已落盘的中间 `turn_end`（否则接续段落会从头起算），并与 `isRaceRoleLiveBusy` 的打断态判据共存；`JudgePanel` 初审等待卡优先取 `race.roleAt.preJudge` 再回落 `turnStartedAt` / `stageAt`。手机端无需改渲染 —— `RaceRoleElapsed` 拿回 `stageRoleDurationMs` 即恢复正常单调外推。
- **⑥ 关键文件**：`src/shared/race.ts`、`src/main/race/raceStatsTracker.ts`、`src/main/race/RaceManager.ts`、`src/main/remote/raceProjection.ts`、`src/renderer/src/store/raceStore.ts`、`src/renderer/src/components/race/RaceLane.tsx`、`src/renderer/src/components/race/JudgePanel.tsx`。

**验证**：改动 13 文件（7 实现 + 6 测试）；定向 `npx vitest run src/main/race/raceStatsTracker.test.ts src/main/race/RaceOrchestrator.facade.test.ts src/main/race/RaceOrchestrator.timing.test.ts src/main/race/RaceManager.bgDrain.test.ts src/main/remote/raceProjection.test.ts src/renderer/src/components/race/RaceLane.test.tsx src/renderer/src/components/race/JudgePanel.preJudge.test.tsx mobile/src/components/RaceElapsed.test.tsx src/shared/race.test.ts` → **9 文件 / 115 例全绿**；把 main 合并回任务分支时解决 3 处冲突（`roleAt` × 角色消息摘要缓存 × `isRaceRoleLiveBusy`），同批 **9 文件 / 134 例**复跑全绿；`git diff --check` 无冲突标记残留，双亲 `git diff HEAD^1..HEAD` / `HEAD^2..HEAD` 复盘无丢改动；`npm run typecheck` 四段 + 全链静态门禁通过、`oxlint` 定向 0 error、`npm run scope:check` 13 文件在允许面内。按契约 417 **未跑全量**。

**待用户实测**：① 赛马进行中让某个选手的前台回合先收尾等子代理 / drain（另一选手仍在跑）：双端选手卡与「执行过程」抽屉头都应继续显示本阶段角色用时，不再只剩「进行中」。② 子代理回传后接续子回合：耗时从原值继续走，不归零也不跳回个位数。③ 该选手真正交卷后，角色卡用时与统计卡同阶段时长对齐。

**行为口诀**：**「谁在飞认 `roleAt`，回合清表不丢表；接续子回合只累加，双端只认毫秒键」**。

## 赛马恢复/重跑清错双端同源 · 未交付收官叫停解耦在飞角色 · drain 超时遇活跃后台收敛（2026-11-18 追加，契约 612）

**诉求与判据**：用户两次报障同一直观矛盾 ——「赛马提示需要处理，执行者其实还在跑」「赛马已经终结 · 未交付，执行者还在继续改」。逐条落主进程日志对账后确认是**三处功能设计遗漏**（恢复入口只规划了「进入阶段」，没规划「进入前把上一轮失败态收干净」；终局只规划了「盖章结局」，没规划「把解耦的在飞回合收掉」；后台排空只规划了「超时就交卷」，没规划「后台仍活跃时不能交卷」）：

- **① 恢复/重跑入口只清打断不清错误，双端结论分裂** —— `RaceOrchestrator.resume()` 只清 `interrupted`，`g.error` 靠后续 `setStage()` 顺带清；而 `repairing` / `judging` 的不经 `setStage()` 的恢复路径（`runRepairTurn`、`runFuse`、`runRevise`、`adoptStrategy`、`rerunJudge`、`reviseJudge`、`revokeAdopt`、`updateJudge` 的重跑分支）都漏清，于是重启或点「继续/重试当前阶段」后：桌面读内存 `errors[raceId]` 看起来正常，手机端横幅由投影 `g.error` 驱动 → 红框与「赛马需要处理」常驻。**修法**：`clearInterrupted(g, emitStage, persist)` 扩为同时清 `g.error`；`resume()` 过 `busyStageSession` 守卫后统一清错，并在 `planning` / `judging` / `repairing` 复播 `race.stage`（同阶段复播不改变阶段语义，只让消费端清本地横幅并触发远端同步）；上述重跑入口同口径清错。注意**不得**在 `refreshRace` 里按「快照没有 `error`」抹除本地 `errors[raceId]` —— 快照可能早于瞬态 `race.error` 事件，那样会误杀正在提示的错误。
- **② 未交付收官留下解耦在跑的执行者/审计员** —— `finish(g, 'undelivered')` 只 `setStage('done')` 并盖章 `outcome`，已与 `pendingTurns` 解耦（回合仍在引擎侧真实运行）的 `builder` / `auditor` 无人收束：界面「已终结 · 未交付 + 已冲线 🏁」，执行者却继续改工作区、烧额度，且这些改动永远不会再进审计（现场实测该场收官后执行者仍自起跑了 5 个回合，直到用户人工放行才被 `cancelTurn` 打停）。**修法**：抽出 `RaceOrchestrator.cancelRoleSessions(g, roles)` 供 `overrideAudit` 与 `finish` 共用 —— 先唤醒并解绑 `pendingTurns`（防同步 `cancelled` 回调被 `safe()` 落成 user-abort 把 `interrupted` 写回），再 `cancelTurn` + 唤醒 `retryWaits`；`finish` 在 `setStage('done')` 之后、`emit('race.done')` 清 `bgDrain` **之前**调用（清 `bgDrain` 后再查 `isRoleSessionBusy` 会漏判「仅等 drain」的会话）。会话本身保留，事后仍可人工放行。
- **③ 后台排空超时把半成品当正常交卷** —— `settleEngineTurn` 的 `bgDrain` 15 分钟超时只看前台阻塞态（`automatedPromptBlockingStatus` 只认 `running` / `awaiting`）；前台已回 `idle`、引擎后台子代理仍活着时它会直接 `finish('end_turn')`，把没跑完的改动送去审计。**修法**：`TurnSettleOptions` 新增可选 `isBackgroundActive(sessionId)`，`bgDrain` 超时（及 `settleAfter` 前台忙等结束后仍 `bgDrainTimedOut`）时若后台仍活跃改判 `interrupted`；`RaceManager` 以 `@shared/backgroundTask` 的 `projectBackgroundActivity(...).blocksTurnCompletion` 注入，`owner:'host'` 与 `monitor` 类长驻观察任务豁免（它们本不该阻塞交卷）。

**验证**：改动 9 文件（4 实现 + 5 测试）。定向 `npx vitest run src/main/infra/turnSettle.test.ts src/main/race/ src/renderer/src/store/raceStore.errorSync.test.ts src/shared/race.test.ts src/shared/raceMemberStatus.test.ts src/main/remote/raceProjection.test.ts mobile/src/pages/RacePage.test.tsx src/renderer/src/components/race/RaceView.auditCard.test.tsx src/renderer/src/components/race/RaceStatusPill.render.test.tsx` → **34 文件 / 428 例全绿**，其中新增 `RaceOrchestrator.roleTune.test.ts T14`（预算耗尽收官自动 `cancelTurn` 解耦在跑的 builder/auditor，且事后 `overrideAudit` 仍可放行）、`RaceOrchestrator.resumePrompt.test.ts` T9–T11（`repairing` / `planning` 带旧错 `resume`、换执行者模型重跑均清 `g.error`）、`RaceOrchestrator.rerunJudge.test.ts` R4（`judging` 各重跑入口清错边界）、`turnSettle.test.ts`（`bgDrain` 超时遇活跃后台收束 `interrupted`、无活跃后台仍 `end_turn`）、`RaceManager.bgDrain.test.ts`（非 monitor 引擎后台活跃 → `interrupted`；仅 host/monitor → `end_turn`）、`raceStore.errorSync.test.ts`（同阶段 `race.stage` 复播与 `adopt` / `revise` / `acceptPreJudge` 清本地 `errors[raceId]`）。`npm run typecheck` 四段 + 全链静态门禁通过、`oxlint --type-aware` 0 error、`arch-budget-guard` 新增越界 0。按契约 417 **未跑全量**。

**待用户实测**：① 找一场处于 `repairing` / `judging` 且带错误横幅（含重启后的旧拦截报错）的赛马，点「继续 / 重试当前阶段」或改角色模型保存 → 双端横幅与「赛马需要处理」应即刻消失并回到正常进行中。② 人为压出「修复预算耗尽」终局 → 若后台执行者仍在跑应立即停转，且「人工放行」入口仍在。③ 执行者触发后台子代理等待超过 15 分钟仍未归零 → 应收束为打断待重试，而不是把半成品送审。

**行为口诀**：**「恢复先清旧横幅；收官先收在飞人；drain 超时看后台，活着就打断不交卷」**。

## 赛马插话（steer）等待送达与退回的双端可见性（2026-11-24 追加，契约 662）

**诉求与判据**：用户报「赛马插话就提示已用 steer 排队但没发出去，之前也看不到等待队列。怎么设计页面和交互」，并裁定「行条放泳道底部、被退回的指令也放泳道底部、复用现有行条壳组件」。逐条落代码后确认是**三处功能设计遗漏**（只规划了投递动作，没规划投递后的在途态与失败态）：

- **① 受理即报「已送达」** —— `applyRaceSendSteering` 只要适配器受理就返回 `steered`，`RaceLane` 随即弹「✓ 追加指令已送达」并清草稿、收输入框。但**受理 ≠ 引擎读到**：Kimi 一类不回传确认，回显要等当前工具结束才出现（契约 504），长工具期间用户完全看不到这条指令还在等待。
- **② 等待期界面零痕迹** —— 赛马 steer 的 `messageId` 由主进程随机生成，渲染层手里没有这条记录；它也不进主对话 `chatStore.queues`（那个队列在回合结束后会自动把排队项当 prompt 发出，套到赛马上正好违反契约 422），于是无处可显示。
- **③ 退回无人告知** —— 回合结束时仍未被读取的 steer 会发 `steer.cancelled`，泳道没有监听这一事件，指令静默丢失。

**落地**：

- **① 共享域与纯状态机（`src/shared/race.ts` / `raceReducer.ts` / `raceViewModel.ts`）** —— 新增 `RacePendingSteer`（`id` / `sessionId` / `text` / `attachmentCount` / 可选 `attachments` / `createdAt` / `elapsedMs` / `status: accepted | returned` / `returnReason: user | engine | stage-changed | halted` / `confirmable` / `cancellable`）与 `RaceSteerableRole = 'builder' | 'auditor'`。`RaceGroup.pendingSteers` 是**进程内瞬态**：`toPersistedRaceGroup` 与 `bgDrainSessions` / `roleAt` 同口径剔除，重启后不会复活一条假等待。reducer 新增 4 个迁移：`runtime.steerAccepted`（带 `replaceId` 原子替换被重发的退回项）/ `runtime.steerConsumed`（`user.echo` / `steer.confirmed` 命中即消，迟到回显也能命中）/ `runtime.steerReturned`（幂等翻 `returned`，已退回再退回是 noop）/ `runtime.steerDismissed`（**只允许删 `returned`**；在途项必须走真实撤回，不得直接丢弃）。并在 `stage.set` / `repair.openRound` / `halt.markInterrupted` / `finish` / `audit.override` / `role.sessionUnlinked` / 换会话退役等出口经 `returnAcceptedSteers` 把仍 `accepted` 的项按 `stage-changed` / `halted` 翻成 `returned`——「环节已经走了、指令还在等」不会永久挂着。事件新增 `race.steerPending`；VM 侧 `RaceRoleViewModel.pendingSteers` 对在飞 `accepted` 现算 `elapsedMs`（渲染层只负责每秒外推，口径不分裂），远程投影 `includeBodies=false` 时剥掉本机附件路径只留 `attachmentCount`；新增共享 `summarizeRaceSteerBadges`（`building` / `auditing` 的条数与是否含退回）供双端角标同源消费（R8）。
- **② 主进程真源与对账（`raceRoleSupport.ts` / `RaceOrchestrator.ts` / `RaceManager.ts` / `app/raceControl.ts`）** —— `applyRaceSendSteering(..., opts{clientId, replaceSteerId})` 以 `messageId = clientId || nextId()` 投递；受理后登记 `accepted`，`confirmable` 由 `@shared/engineCapabilities` 的 `steerAck` 判定、`cancellable` 取会话能力位（**不硬编码引擎字面量**）；若该 id 的用户回显已同步落库（非确认引擎的同步 `user.echo`），直接不留假等待。新增 `cancelSteering` / `dismissSteering` / `getPendingSteerAttachments`：撤回只在引擎返回 `cancelled` 时翻 `returned(user)`，`consumed` / `unsupported` / `unknown` 一律保持原位（守住契约 446，不抢消、不伪造成功）。`RaceManager` 在域事件批处理**先于**「是否属于本赛马」过滤捕获 `user.echo`（→ `onSteerConsumed`）与 `steer.cancelled`（→ `onSteerReturned`），含刚切入 `done` 的迟到回显；`RaceSessionHost` 补 `steerCapabilities` / `hasMessageEcho` / `cancelSteer` 三个端口。**退回的指令绝不自动变成下一条 prompt**（契约 422），只给手动重发 / 编辑回填入口。
- **③ 通道（IPC + 远程 RPC）** —— IPC 新增 `race:cancel-steering` / `race:dismiss-steering`，`raceSendSteering` 增第 5 参 `opts`，preload 一一对齐；RPC 新增 `race.cancelSteer` / `race.dismissSteer`，`race.steer` 增 `clientId` / `fromSteerId`（≤128 字符）；带 `fromSteerId` 且未附新文件时，服务端复用**已落盘**的附件路径（`mergedAttachments === undefined` 才不触发一次空落盘），重发受理后原子替换旧退回项。
- **④ 桌面 UI（`race/RaceSteerRail.tsx` + `RaceLane` / `RaceView` / `RaceCircuit` + `usePasteImages.restorePaths`）** —— 新行条复用 `railRow` 的五槽行壳原语与 `CollapsibleGroup`（**不搬** `QueuePanel`：它绑定自动派发的 `chatStore.queues` 并自带拖拽排序 / 手动 steer / 回填主输入框，套到赛马会把两套互斥语义混进一个组件）：`sending` 转圈 / `accepted` 走针 + 状态文案（非确认引擎挂「工具结束后读取」Tip）+ 仅 `cancellable` 露出撤回（`consumed` 回提示但不删行）/ `returned` 琥珀底 + 退回原因 + 重发 / 编辑 / 移除。`RaceLane` 在内容区底部常驻该行条，**不受 `steerable` 限制**（停跑、阶段切换后仍可处理退回项），头部 💬 挂待送达 / 退回数字角标；`RaceCircuit` 在执行与审计节点右上角挂角标（含退回转琥珀色）；`AuditCard` 在阶段已走开时仍渲染只读行条。`usePasteImages` 新增 `restorePaths`，让「编辑退回项」能把已落盘附件一并回填。
- **⑤ 移动端 UI（`mobile/src/components/RaceSteerRail.tsx` + `RaceLaneSheet` / `RacePage`）** —— 同一条语义、换成 `RailRow` 行壳原语（按压只用 `active:opacity-70`、不手抄行高、不在图标槽塞 spinner）；`RaceLaneSheet` 在抽屉底部挂行条与头部 💬 角标，编辑退回项且未重新附文件时给「沿用原 N 个附件」提示，撤回 / 移除 / 重发后 `refreshRaces()` 立即同步；`RacePage` 在赛道执行 / 审计节点挂角标，并在执行与审计角色卡内补「N 条待读取 / N 条已退回」微胶囊，不进抽屉也能发现退回的指令。
- **⑥ 文案** —— `raceSteeringSent` / `raceLaneSteerSent` 由「已送达 / 已注入」改为「引擎已受理，等待读取」（如实口径：真正的送达信号是消息流里出现用户气泡）；新增 `raceSteerRailTitle` / `raceSteerWaitingCount` / `raceSteerAcceptedLabel` / `raceSteerAcceptedNonConfirmableTip` / `raceSteerReturnedLabel` 与各自原因文案 / `raceSteerResendAction` / `raceSteerEditAction` / `raceSteerDismissAction` / `raceCircuitSteerWaitingTip` / `raceCircuitSteerReturnedTip` / `raceRoleSteerWaiting` / `raceRoleSteerReturned` 等双端键。

**验证**：改动覆盖共享域（`race.ts` / `raceReducer.ts` / `raceViewModel.ts` / `remote.ts` / `raceSnapshotSync.ts` / `ipc.ts`）、主进程（`raceRoleSupport.ts` / `RaceOrchestrator.ts` / `RaceManager.ts` / `raceViewModel.ts` / `app/raceControl.ts` / `sessionPort.ts` / `ipc/race.ipc.ts` / `preload`）、远程（`raceProjection.ts` / `rpcRaceHandlers.ts` / `rpcRaceRoutes.ts`）与双端 UI。定向 `npx vitest run src/main/race/RaceOrchestrator.steer.test.ts src/main/remote/rpcHandler.raceSteer.test.ts src/main/remote/rpcHandler.attachmentDocs.test.ts src/main/race/raceReducer.property.test.ts src/main/race/raceViewModel.test.ts src/main/app/appServices.test.ts src/renderer/src/components/race/RaceLane.test.tsx src/renderer/src/components/race/RaceCircuit.test.tsx src/renderer/src/components/race/RaceView.auditCard.test.tsx mobile/src/components/RaceLaneSheet.test.tsx test/conformance/rails.conformance.test.ts test/parity/raceViewModelCrossEnd.test.ts` → **12 文件 / 173 例全绿**（新增用例覆盖：受理登记与 `toPersistedRaceGroup` 不落盘、`user.echo` 消解、`steer.cancelled` 与阶段切换 / 停角色自动退回、撤回的 `cancelled` / `consumed` 双分支、只删退回项的 dismiss、`clientId` 入队与 `fromSteerId` 附件复用、桌面三态行条与诚实 toast、手机端抽屉底部行条与重发 / 编辑 / 移除）；`tsc` node / web / mobile / tests 四段 0 错误；`hooks-guard` / `check-reuse`（含 R8）/ `ui-guard` / `rpc-wire-parity-guard` / `ipc-surface-parity-guard` / `arch-hub-guard` 与行条合规（`rails.conformance`）通过。按契约 417 **未跑全量**。

**待用户实测**：① 桌面端在「执行 / 审计」回合进行中（最好让它跑一个长工具）发一条追加指令：应看到「✓ 引擎已受理，等待读取」而非「已送达」，泳道底部出现折叠行条、条目带 1s 走针，头部 💬 与赛程节点出现数字角标；等引擎读完（消息流出现用户气泡）后该条目自动消失。② 同一场景对支持撤回的引擎点「撤回」：应变为「已撤回」；若已进入当前回合，应提示「已进入当前回合，无法撤回」且条目仍在。③ 指令未被读取就切阶段 / 停角色 / 中止：条目应转为琥珀色「未读取并已退回」，并可「重发」（带原附件）/「编辑」（图片路径回填到输入框）/「移除」。④ 手机端进执行者或审计员抽屉重复 ①–③，并确认抽屉底部行条、头部角标、赛道节点角标与角色卡微胶囊同步出现。

**行为口诀**：**「受理不算送达，等引擎读了才消；退回不转下一条，留在泳道底部等重发」**。

## 赛马角色回合费用按模型分账修正 —— 残差 `byModel` 放行 · 费用出口统一口径（2026-11-24 追加，契约 585 / 663）

**用户诉求**：用户附手机端「赛马统计」与「用量」两张截图问「**这个赛马执行环节的费用统计不对吧？kimi k3.1 pro 派发了很多 deepseek-flash 的子代理**」——同一场赛马，执行环节统计卡显示 `≈费用 ¥909.60`，而用量页里同期 `kimi/k3.1 pro`（¥200.20）与 `deepseek-flash`（¥28.64）的合计只有它的零头。

**判据：功能设计遗漏（两处口径分叉，不是纯逻辑错）**——

- **① 回合结算只规划了「全量分账」一种引擎口径** —— `settleEngineTurn` 的 `finish()` 要求 `ΣbyModel` 与回合总量**逐字段全等**才肯带出 `byModel`，否则整批丢弃（当时为了防双计，见契约 213 / 585）。但 Kimi / Codex / OpenCode / DSH 的 `byModel` 是**子代理分段 + 主代理残差**约定（主代理 step 不传 `model`，残差留在 `usage` 总量里，与契约 216 的残差语义一致）：只要同一回合主代理与子代理都有消耗，全等就必败 → `byModel` 被整块扔掉。
- **② 费用出口只把统一计价落在用量页与 XAgent** —— 用量页（`effectiveUsageCore.computeRowSegments`）与 XAgent（`sessionPortImpl` → `priceRowSegments`）早已按分段计价并把残差归回主模型；赛马角色回合的 `estimateTurnCost` 却自己手写 `for (const seg of usage.byModel)` 求和：拿到残差型分段时只算子代理、漏掉主代理，拿到被丢弃的 `usage` 时又把整笔 token 按会话主模型计价（同时主回合 `contextUsed` 会被透传给子代理分段，把上下文档位算高）。
- **数值对账** —— 该场执行环节 ↑555.01M / ↓1.94M（≈99.1% 缓存命中，≈4.8M 未命中 + 550.2M 命中）：全按 `kimi-k3.1-pro`（¥13 / ¥68 / 缓存读 ¥1.30 每百万）算 ≈ **¥909.6**，与截图完全吻合；而其中 505M 是 `deepseek-flash` 子代理（¥2 / ¥8 / 缓存读 **¥0.04**，缓存读便宜 32.5 倍）。

**落地**：

- **① 回合结算放行残差（`src/main/infra/turnSettle.ts`）** —— `fold()` 逐回合统计分段总量：`ΣbyModel > 回合总量`（任何一维）标 `invalidByModel`（**双计风险不向多计方向容错**），否则：带 `resolvedModel` 的回合**立刻**把本回合残差（`总量 − ΣbyModel`，含 `cachedInputTokens` 与 `calls` 差额）落进**该回合自己的模型桶**——不等到 `finish()` 再归末回合模型，跨内部回合切模型时残差不会被错记到新模型头上。`finish()` 的出口判据由「全等」改为「`≤`」：合法残差保留 `byModel`，只有溢出越界才整批放弃。
- **② 角色费用出口统一口径（`src/main/race/RaceManager.ts`）** —— `estimateTurnCost` 构造 `UsageRow`（`model` = 归一计费键、`display` = 回合自报原样名）后直接交给 `effectiveUsageCore.computePricedRowSegments`：分段按自身模型计价、残差归回主模型、`contextUsed` 只作用于主模型段；保留「先用原始分段链查用户自定义费率、落空再按归一裸名查官方条目」的既有优先级与 `normalizeModelName` 别名兜底（窄端口替身没有 `readClaudeAliases` 时仍可解析 `sonnet` 一类槽位），未命中的正耗分段照常上报并置 `costPartial`（统计卡走 `formatRaceStatsCost` 显示 `≥` 前缀）。
- **③ 回归单测** —— `turnSettle.test.ts` 三条（无 `resolvedModel` 的跨回合残差 `byModel` 保留、切模型时残差落本回合桶、`ΣbyModel > 总量` 仍整批放弃）；`RaceManager.costKey.test.ts` 两条（`kimi/k3.1-pro` 派发 `deepseek-flash` 的单回合与 `backgroundPending` 多回合续跑都按「子代理价 + 主模型残差价」计价，并做上下双向夹紧；残差局部缺价时 `costPartial=true` 且 600k `contextUsed` 不推高 `minimax-m3` 子代理档位）。

**验证**：定向 `npx vitest run src/main/infra/turnSettle.test.ts src/main/race/RaceManager.costKey.test.ts src/main/race/raceStatsTracker.test.ts src/main/race/RaceOrchestrator.usageAttribution.test.ts src/main/xagent/XAgentService.test.ts` → **5 文件 / 104 例全绿**；`npx tsc --noEmit -p tsconfig.node.json --composite false` → 0 错误；`oxlint` 对本轮 4 个文件 0 error；`check-deps` / `arch-budget-guard` 对本轮文件无新增越界。反向自检由用例内夹紧断言承担（去掉残差放行 → 费用涨到 ≈¥909.6 的整笔口径；去掉主模型残差计费 → 跌到只剩子代理价）。按契约 417 **未跑全量**。

**待用户实测**：① 新起一场赛马，执行者用 `kimi/k3.1-pro` 并让它派发 `deepseek-flash` 子代理；执行（或修复回环）回合交卷后看「赛马统计」费用列。② 同一时段到「用量」页按模型看 `kimi/k3.1 pro` 与 `deepseek-flash` 的分项费用。③ 期望：赛马执行环节费用 ≈ 两者分项之和（不再被整笔按主模型放大），统计卡不再出现 `¥0` 或数十倍偏高；历史已落盘的旧统计保持原样（不重算）。

**行为口诀**：**「分段能对上就信分段，残差归主模型；费用只有一条算术，赛马与用量页同源」**。

## 赛马角色卡「调整角色」入口统一纯图标（2026-11-24 追加，契约 571 / 664）

**用户诉求**：用户两次实拍截图提「**调整选手的图标一律不需要文字，就图标，统一起来**」「**选手卡片里的调整选手按钮一律不要文字**」，圈出桌面端执行者泳道头、独立审计卡头上的调整入口与同屏其余带文字按钮。

**判据：功能设计遗漏收口（同一交互两种呈现）**——「调整角色」在桌面端并存两条路径：泳道头是 `rounded-md p-1` 的纯图标钮（与 `■` / `💬` / `⤢` 同规），`AuditCard` 卡头与 `BuilderSection` 底栏却是带边框带文字的 `TuneEntryButton`（`compact` 档）；于是同一张卡片上半是纯图标、下半是文字按钮。执行者卡底栏还额外堆了「↗ 打开执行会话」长文字链与一份重复的阶段计时（泳道头本身已带计时），窄窗口下把泳道压成一条标题。根因与契约 571 同类：同一入口只规划了「哪里能点进去」，没规划「角色卡边界内只能承载一枚图标」。

**落地**：

- **① 共享入口组件新增纯图标档（`src/renderer/src/components/race/TuneEntryButton.tsx`）** —— `VARIANT_CLASSES` 新增 `icon: 'rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink'`；`variant === 'icon'` 时**提前返回**，只渲染 `<SlidersHorizontal size={12} />` + `Tip`（提示仍用 `tipKey`）+ `aria-label={t(labelKey)}`，容器 `flex items-center justify-center`，**无文字、无边框**；`panel`（面板 / 等待卡）/ `banner`（打断与错误横幅）/ `action`（裁判台底栏）三档不变，仍是「图标 + 文案」的 `inline-flex items-baseline gap-1`（图标 `self-center`，与同行文字链接基线对齐，契约 390 / 571 / 573）。
- **② 泳道头与审计卡头收口（`RaceLane.tsx` / `RaceView.tsx`）** —— `RaceLane` 头部内联按钮删除、直引的 `SlidersHorizontal` 一并清掉，改为 `<TuneEntryButton onClick={onTune} variant="icon" />`（`aria-label` 仍为「调整角色」，与手机端 `RaceLaneSheet` 完全同款）；`AuditCard` 卡头的调整入口由 `compact` 改 `variant="icon"`，与同排的停止（`■`）/ 追加指令（`💬`）/ 放大（`⤢`）同位同规。**顶栏整场总控由 7×7 纯图标改为「滑杆 + 短标签『调整整场 / All roles』」**（新增 `raceTuneGlobalShort`，容器由 `h-7 w-7 items-center justify-center` 改 `flex items-center gap-1 whitespace-nowrap px-2 py-1 text-[12px]`）：角色卡只剩纯图标后，面板级全量语义必须靠文字拉开层级，否则同屏两枚同款滑杆无从分辨；打断 / 错误横幅照旧保留文字（页面级 CTA，不与角色卡边界混规）。
- **③ 执行者卡底栏去重与「打开执行会话」上提（`RaceView.tsx` 的 `BuilderSection`）** —— 整条底栏（文字版 `TuneEntryButton compact` + 「↗ 打开执行会话」长文字链 + 重复 `StageElapsed`）删除：调整入口统一由泳道头那枚图标承担；「打开执行会话」改为泳道头 `headerExtra` 的 `ArrowUpRight` 13px 纯图标按钮（`aria-label` 走 `raceOpenBuilderLabel`，点击仍先 `sessionList()` 刷新会话列表再 `selectSession(hiddenRace)`），`building` / `repairing` / `done` 三个有执行会话的阶段一致可用，无会话时不渲染；`raceOpenBuilder` 由「↗ 打开执行会话 —— 右侧「变更」面板可逐文件查看 diff / 拒绝回退」这句操作长文案改为一句短提示「打开执行会话（可单独续聊；工作区改动已在宿主对话变更栏同步）」—— 赛马 Builder 的改动早已经主进程 `linkChanges` 并入宿主会话变更 Rail，不必再教用户去右侧面板里找；底栏那句教学长句随整行移除。手机端本轮零改动（`RacePage` / `RaceLaneSheet` 本来就是纯图标、卡片外无重复入口，变更看宿主对话的 `ChangesStatusPill`）。
- **④ 回归错点（`src/renderer/src/components/race/RaceView.tuneEntry.test.tsx`）** —— `building` / `auditing` / `repairing` 改为断言入口**恰 1 / 恰 2 枚且 `textContent.trim() === ''`**；新增「全角色卡 / 泳道头（选手指驳 / 裁判泳道 / 执行 / 审计 / 修复）均统一为纯图标」的全量遍历用例（断言含 `svg.lucide-sliders-horizontal`、容器含 `items-center justify-center`）；带文案档只保留「裁判决策面 / 横幅」一条用例并继续断言 `items-baseline` + 图标 `self-center`；`BuilderSection` 组改为「泳道头 `↗` 图标存在 / 无会话不渲染 / 点击先刷新会话列表再跳转」，并断言页面里不再出现文字「调整角色」按钮与底部长教学句。

**验证**：终态定向 `npx vitest run src/renderer/src/components/race/RaceView.tuneEntry.test.tsx` → **1 文件 / 17 例全绿**；同批 7 个桌面赛马测试文件（`RaceView.tuneEntry` / `RaceView.auditCard` / `RaceView.interruptedTune` / `RaceView.repairReview` / `RaceLane` / `RoleTuneDialog` / `JudgePanel.preJudge`）**85 例全绿**；`oxlint` 对本轮 4 个文件 0 warning / 0 error；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `agents-md check` / `contract-verify` 通过。按契约 417 **未跑全量**（本工作树同时有并行会话在改 `src/main/engine/**` 与 `src/shared/race*`，全量口径不可信）。

**待用户实测**：① 桌面端进任意进行中的赛马，推进到「执行（building）」：执行者泳道头右侧应只有一枚滑杆图标（悬停出 Tip「调整该角色的引擎 / 模型 / 思考档」），泳道下方不再出现带文字的「调整角色」与「↗ 打开执行会话」长链；点泳道头 `↗` 应直接跳到执行者会话。② 推进到「审计（auditing）」或「修复回环（repairing）」：`🛡` 审计卡右上角操作区同样只剩一枚滑杆图标，点击应打开调整角色弹窗并预聚焦对应角色。③ 打断 / 报错横幅**仍带文字**、外观不变；顶栏应显示「滑杆 + 调整整场」短标签（不再是纯图标），悬停 Tip 为「可提前配置后续环节」。

**行为口诀**：**「角色卡边界内只留一枚滑杆图标；要文字的只有横幅与整场总控」**。

## 修复回环支线端点对齐图标中心 · 默认上限 3 → 5 轮（2026-11-24 追加，契约 665）

**用户诉求**：用户附赛程电路截图问「**修复回环，上扬处应该对齐环节图标的中心吧？**」，同一回合要求「**修复回环最大轮次改为 5 次**」。

**判据**：「上扬处没对上」属**纯代码 bug**（实现与上一节「① 回环支线」既定几何口径不符）：当时只记住了「桌面节点行不是六等分」，锚点却仍按「执行与审计两节点正中间」估成 `0.7 × S`；而格子里的图标簇是**左缘 `w-16`**、右侧余量留给横向连线，真实圆心 = `i × S + 32px`，于是弧线两端整体右偏约半格（720px 宽实测 `+33.89px` / `+32.89px`）。「上限 3 → 5 轮」不是缺陷，是**产品规则调整**（用户裁决）。

**落地**：

- **① 几何收口（`src/renderer/src/components/race/RaceCircuit.tsx`）** —— `LOOP_LEFT = 'calc((100% - 64px) * 0.6 + 31.5px)'`、`LOOP_WIDTH = 'calc((100% - 64px) * 0.2 + 1px)'`：`0.6 / 0.8 × S + 32px` 即执行（i=3）与审计（i=4）的图标圆心；`31.5px` 与 `+1px` 是 1px `border` 按 `borderWidth / 2` 内缩补偿，使**描边中线**（`left + 0.5` / `left + width − 0.5`）严格落在圆心，两端上扬段与 🛠 / 🛡 同轴。中段轮次标注「⟲ 修复 n 轮」仍在两节点正下方居中。
- **② 默认上限改 5（`src/main/race/RaceOrchestrator.ts` / `src/shared/race.ts`）** —— `DEFAULT_MAX_REPAIR` 由 `3` 改为 `5`，`RaceCreateRequest.maxRepairRounds` 注释同步 `Default 5`；只对**未显式传值的新场次**生效，历史场次仍用 `races.json` 已落盘的 `maxRepairRounds`（不改写旧数据、不重算旧统计）。「修复 n/N」胶囊与「修复预算耗尽 → `undelivered`」判据自动跟着走，无第二处门槛需要改。
- **③ 回归单测** —— `RaceCircuit.test.tsx` 新增「支线上扬处与执行 / 审计图标中心对齐」用例：断言两个 `calc` 表达式（jsdom 的 `cssstyle` 会把加法规范化成 `calc(31.5px + 0.6 * (100% - 64px))`，两序皆认），并按 `480 / 720 / 960` 三档容器宽验算描边中线严格等于 `i × S + 32`；`RaceOrchestrator.outcome.test.ts` 新增 `T1b`：缺省 `create()` 得 `maxRepairRounds === 5`，执行者连修 5 轮、审计连续 6 次 FAIL 后才 `finish(undelivered)`。

**验证**：定向 `npx vitest run src/renderer/src/components/race/RaceCircuit.test.tsx src/main/race/RaceOrchestrator.outcome.test.ts` → **2 文件 / 24 例全绿**；同批 9 文件 / 145 例（含 `RaceOrchestrator.repairLedger / auditStall / roleTune`、`RaceView.repairReview`、`@shared/race` / `raceTranscript` / `raceMachine`）全绿；**Chromium 静态几何探针（1920×1080）**：修复前左 / 右端点相对图标圆心 `+33.89px` / `+32.89px`，修复后 `-0.02px` / `-0.02px`；`oxlint` 对本轮 5 个文件 0 warning / 0 error，`hooks-guard` / `typecheck:mobile` / `typecheck:tests` 通过（`typecheck` 的 node / web 两段当时在本工作树并行会话的脏文件上报错，与本次改动无关）。按契约 417 **未跑全量**。

**待用户实测**：① 在桌面端发起赛马推进到「执行 → 审计未通过 → 修复回环」，看顶部赛程电路：虚线回环左右两端的竖直上扬段应正对 🛠 执行与 🛡 审计圆形图标**中心**（不再右偏半格），「⟲ 修复第 n 轮」居中在两节点正下方。② 让审计连续失败，应能自动跑到第 5 轮修复，并在第 6 次审计仍不通过时才以「未交付」收场。③ 手机端 `RacePage` 的回环弧是 `grid-cols-6` 真等分、几何本来就对得上，本轮**未改**，仅确认无回归。

**行为口诀**：**「装饰线端点对的是图标圆心（i×S + 簇偏移），不是槽位中点；修复预算只写给新场次」**。

## 泳道放大弹层去重复 header 与「轨迹」页签 · 轨迹面板整体下线（2026-11-25 追加，契约 666）

**用户诉求**：用户附放大弹层截图先提「赛马查看角色的放大弹窗里，header 的什么轨迹功能去掉。这样整个顶部 header 就可以都去掉了，这样 header 标题还和下面重复了也一起解决了」，确认后追加「轨迹不仅入口，整个功能都没用，去掉」。

**判据**：属**呈现层设计收敛 + 功能下线**（既非纯 bug、也不是新能力）。`LaneZoom` 初版按「一个弹层装两种看法」规划：自带一条 `border-b` 顶栏（标题 + 「直播 / 轨迹」分段 + 独立关闭钮），body 里再嵌一份 `RaceLane`。后果：同一角色名一屏出现两次（顶栏标题 + 泳道头）、关闭钮有两套；而「轨迹」页签（`RaceTrajectory` 的 `TimelineStrip` + 事件列表 + 检视器）与「直播」读的是**同一条消息流**的另一种结构，无人使用。

**落地**：

- **① 弹层去顶栏（`src/renderer/src/components/race/LaneZoom.tsx`）** —— 删除 `tab` 状态、`RaceTrajectory` 引用与整条顶栏；卡片下直接是 `flex min-h-0 flex-1 flex-col overflow-hidden` 的 body（`px-4 pt-2.5 pb-4`），内层只渲染 `<RaceLane … fill />`。关闭钮改挂泳道头 `headerExtra`（`ml-1` + 1:1 正圆 `rounded-full` 图标纽，`label` / `aria-label` 走 `raceZoomClose`，契约 234）；`useEscClose` 与点遮罩关闭不变。`RaceView.tsx` 两处注释同步为「LaneZoom」不再提直播 / 轨迹双页签。
- **② 轨迹面板整体删除** —— 删 `src/renderer/src/components/race/RaceTrajectory.tsx`（`buildRaceTrajectory` / `TimelineStrip` / `TrajectoryInspector` / `RaceTrajectory`）与 `RaceTrajectory.test.ts`；`src/renderer/src/i18n/domains/race.ts` 移除 `raceTraj*` 中英各 13 条（`raceTrajLive` / `raceTrajTimeline` / `raceTrajEmpty` / `raceTrajNoSession` / `raceTrajTurn` / `raceTrajApi` / `raceTrajDuration` / `raceTrajKindUser|Text|Thinking|Tool|System|TurnEnd`）。全仓 `RaceTrajectory` / `raceTraj` / `TimelineStrip` / `TrajectoryInspector` 零残留（仅 `src/shared/text.ts` 一行历史注释提到旧三处重复实现，与功能无关，未动）。
- **③ 回归锚点** —— `LaneZoom.test.tsx` 首例改为「无顶部重复 header 与轨迹页签，关闭钮收归泳道头」：断言弹层卡片（`.max-w-4xl`）只有 1 个子节点且即 body、正文不含「直播 / 轨迹 / Live / Trajectory」、角色名只出现一次、关闭钮 `className` 含 `rounded-full` 且位于泳道头状态簇（`.flex.items-center.gap-2`），并保留 `flex min-h-0 flex-1 flex-col` + 内部 `.overflow-y-auto` 的滚动约束断言与点击 / 遮罩 / Esc 三路关闭用例（含「赛道仍在跑但该选手已冲线」契约 591 用例不变）；`RaceView.auditCard.test.tsx` 与 `JudgePanel.preJudge.test.tsx` 的页签断言由「含直播 / 轨迹」反转为「不含」，并改验关闭钮在位。三例均做过「临时注入旧 `border-b` 顶栏 → 转红」的反向自检后还原。

**验证**：终态定向 `npx vitest run src/renderer/src/components/race test/i18nParity.test.ts test/i18nEnglishPurity.test.ts` → **19 文件 / 225 例全绿**（`LaneZoom.test.tsx` 3/3、`i18nParity.test.ts` 17/17）；`tsc` 的 node / web / mobile / tests 四段 0 错误；`hooks-guard` / `airspace-guard` / `check-reuse` / `split-i18n --selftest` / `ui-guard` / `arch-budget-guard` / `agents-md check` / `notes-guard` / `check-deps` / `check-engine-literals` / `contract-verify` / `test-policy-guard` / `xagent-boundary-guard` / `rpc-wire-parity-guard` / `ipc-surface-parity-guard` / `engine-lifecycle-bypass-guard` / `arch-hub-guard` / `baseline-ratchet-guard` / `shell-spawn-guard` 通过；改动文件 `oxlint` 0 warning / 0 error。按契约 417 **未跑全量**。

**待用户实测**：① 在任意赛马视图（选手指驳 / 裁判 / 执行者 / 审计卡）点角色右上角 `⤢` 放大：弹层顶部不应再有独立顶栏、重复角色标题与「直播 / 轨迹」分段，首行即泳道头（徽标 + 角色名 + 引擎·模型副标题 + 右侧状态 / 耗时），正圆 `×` 紧邻状态右侧；② 点 `×`、点遮罩、按 `Esc` 均应关闭；③ 内容超长时泳道内可纵向滚动、弹层高度不溢出。

**行为口诀**：**「放大弹层不另起一条顶栏 —— 标题与关闭钮都借被放大组件的头部；同一份消息流不设第二个平行视图」**。

## 赛马「调整角色」弹窗头行标题与角色胶囊行盒中线对齐（2026-11-25 追加）

**用户诉求**：用户附桌面端「调整角色」弹窗截图问「**adjust roles 和右侧 builder 没水平对齐**」—— 同一行还有「整场」总控胶囊。

**判据**：属**呈现层对齐规范缺失（设计遗漏收口，非纯代码 bug）**。该头行自 2026-10-28 视觉重构起就摆了三档字号（15px `SlidersHorizontal` 图标 + `text-sm font-semibold` 标题 + `text-[10.5px]` / `text-[11.5px]` 胶囊），却只规划了横向 `gap-2`，从未规划三者**共用哪条行盒**：标题 `text-sm` 自带 20px 行盒，而两枚胶囊靠 `py-0.5` 撑高（`text-[11.5px]` × 默认 1.5 行高 17.25px + 上下各 2px = **21.25px**，渲染 22px）且未锁 `items-center`。行容器 `items-center` 只能把「盒」摆齐，盒内文字仍是行高自然落点 —— 胶囊文字比标题墨迹心偏上（用户截图按 dpr 折算 `Adjust roles` 墨迹中线 47.5px、`Builder` 胶囊盒中线 45.0px ≈ 2.5px）。

**落地**：

- **① 标题显式 20px 行盒（`src/renderer/src/components/race/RoleTuneDialog.tsx`）** —— `text-sm font-semibold` 补 `leading-5`，不再依赖 `text-sm` 的隐式行高。
- **② 两枚胶囊改定高居中** —— 「整场」（`raceTuneOverallBadge`）与单角色（`raceRoleKey(singleRole)`）统一为 `inline-flex h-5 shrink-0 items-center rounded-full bg-bg-panel px-2 / px-2.5 … leading-4`：去掉 `py-0.5`、盒高写死 20px 与标题同高，`items-center` 让盒内文字按盒心居中，`leading-4` 压掉 1.5 倍行高带来的行内偏移。配色、字号、`font-medium`、左右 `px` 与 `shrink-0` 保持原样，横向节奏不变。
- **③ 回归锚点（`src/renderer/src/components/race/RoleTuneDialog.test.tsx`）** —— 新增 `describe('RoleTuneDialog 头行徽标与标题水平对齐')`：`building` 单角色档断言标题 `className` 含 `leading-5`、角色胶囊含 `inline-flex` / `h-5` / `items-center` / `leading-4`；`planning` + 总控档同口径断言「整场」胶囊。任一枚退回 `py-0.5` 或漏 `items-center` 即转红。

**验证**：定向 `npx vitest run src/renderer/src/components/race/RoleTuneDialog.test.tsx` → **1 文件 / 14 例全绿**（含新增对齐用例）；同批 `src/renderer/src/components/race/RaceView.tuneEntry.test.tsx` 一并复跑通过。**Chrome 离屏像素复核**（dpr=1、按组件真实 DOM / 类名 + 真实编译产物 CSS `out/renderer/assets/index-*.css`、中英各一组）：修复后滑杆图标 / 标题 / 「整场」/ 角色胶囊的墨迹中线英文落在 121.0~122.0px、中文 190.0~190.5px（极差 ≤0.5px），修复前胶囊比标题偏上约 1.5px。`npx oxlint` 改动两文件 0 warning / 0 error；`npx tsc --noEmit -p tsconfig.web.json --composite false`、`npm run typecheck:tests` 与 `node scripts/contract-verify.mjs` 均通过。按契约 417 **未跑全量**。

**待用户实测**：① 桌面端任意进行中的赛马 → 「调整角色」（泳道头滑杆图标 / 顶栏「调整整场」）：头行滑杆图标、标题「调整角色 / Adjust roles」与右侧「整场 / All」「执行者 / Builder」等胶囊应共用一条水平中线，胶囊内文字上下对称、不再偏高。② 中英双语界面各看一次。③ 手机端 `RaceTuneSheet` 头行本轮未改，确认无回归即可。

**行为口诀**：**「同一行里的标题与胶囊先对齐行盒，再谈盒内居中 —— 胶囊高度写死 `h-5`，不要靠 `py` 撑」**。

## 赛马赛程电路节点标签英文单行不折行（2026-11-25 追加，契约 667）

**用户诉求**：用户附英文界面赛马赛程状态栏截图问「**英文版赛马状态栏，规划和反驳不用分行吧？**」—— 英文下首节点 `Dual planning` / `Triple planning` 与第二节点 `Cross-rebuttal` 在圆圈下方折成两行，而同排中文「双规划 / 交叉反驳」都是单行。

**判据**：属**呈现层排版规范缺失（设计遗漏收口，非纯代码 bug）**。节点簇宽度固定 `w-16`（64px —— 该宽度同时决定圆圈中心 `i × S + 32px` 与修复回环弧 `LOOP_LEFT` / `LOOP_WIDTH` 的几何同源，见契约 665），而标签 `<span>` 只规划了字号 / 配色 / 状态三档，**从未规划「超 64px 的英文标签在簇内怎么摆」**：中文 2–4 字天然装得下 `64px`，英文在空格与连字符处折行，把节点行撑高、也让标签基线与圆圈中轴的观感不一致。

**落地**：

- **① 标签强制单行（`src/renderer/src/components/race/RaceCircuit.tsx`）** —— 节点标签 `<span>` 补 `whitespace-nowrap`（`text-[11px]` 与三档状态配色一字未动）；**不改 `w-16` 簇宽** —— 长英文按簇中心向两侧留白溢出即可，节点行前 5 格是 `flex-1`、图标簇靠左摆放，横向余量足够；末位「统计 / Stats」列最窄也仍单行。回环支线的轮次标注本就带 `whitespace-nowrap`（`mt-0.5 text-[10px]`），口径自此统一：**电路上所有文字都不折行**。
- **② 回归锚点（`src/renderer/src/components/race/RaceCircuit.test.tsx`）** —— 新增「节点标签强制单行不折行」：遍历六个节点的标签 `<span>`，逐枚断言 `className` 含 `whitespace-nowrap`；该档被删或改成 `break-words` 即转红。

**验证**：定向 `npx vitest run src/renderer/src/components/race/RaceCircuit.test.tsx` → **1 文件 / 16 例全绿**（含新增单行用例）；`npx oxlint` 对该两文件 0 warning / 0 error；`tsc` 的 node / web / mobile / tests 四段 0 错误。按契约 417 **未跑全量**。

**待用户实测**：① 语言切英文（English）发起一场三选手赛马，看顶部赛程电路：`Dual planning` / `Triple planning` 与 `Cross-rebuttal` 应**单行居中**在圆圈下方，不再折成两行；② 中文界面确认「双规划 / 三规划 / 交叉反驳」与回环标注「⟲ 修复 n 轮」观感不变；③ 审计失败进入修复回环后，回环弧两端仍正对 🛠 / 🛡 图标圆心（几何未受影响）。

**行为口诀**：**「定宽节点簇里的阶段标签一律 `whitespace-nowrap` —— 英文长文案向留白溢出，不要去改簇宽（那会连带推翻连线与弧线几何）」**。

## 双端「设置 → 赛马」结构顺序对齐发起赛马（2026-11-25 追加，契约 672）

**用户诉求**：用户附桌面端「设置 → 赛马」截图提「**赛马设置应该把 AI 初审那块放到下面？这样才和对话里配置赛马时的结构顺序一致**」，随后裁定「**和赛马顺序一致**」（手机端一并调整）。

**判据：功能设计遗漏 / 交互收口（非纯代码 bug）** —— 同一份赛马默认配置在两处呈现却用了两套顺序：发令面板（桌面 `RaceSetup` / 手机 `RaceFireSheet`）是「角色配置 → 同时启用第三选手（选手 C）→ 上下文摘录 / 工作目录 → AI 初审」；而双端「设置 → 赛马」自 2026-10-29 首版起把 `默认启用第三选手` 与 `AI 初审默认模式`（含 `指定选手` 的预置采纳策略、`仅建议 / 全自动` 的 `初审` 角色行）打包成前置「参赛阵容」分组压在「各角色默认」之上。`指定选手` 档因此出现依赖倒置：**先选采纳 A / B / C，再往下才看到 A / B / C 各配了什么引擎与模型**。

**① 桌面端（`src/renderer/src/components/SettingsRace.tsx`）**：撤销「参赛阵容」分组，改为两组 ——
- 第一组「各角色默认（引擎 / 模型 / 思考深度）」= `RaceRoleColumns` + `RaceRoleRows(RACE_ROLES)`（`mode="followDefault"`、`onRowChange` 语义不变），末尾紧跟 `SettingGroup mt-2` 内的「默认启用第三选手（选手 C）」`SettingRow` + `Toggle`（补 `ariaLabel`，供无障碍与测试精确定位）；
- 第二组为独立「AI 初审」：四档 `seg-track` / `seg-pill` 动效胶囊（`data-active` + 隐形加粗占位层、`Tip` 悬浮说明）一字未动，`仅建议 / 全自动` 的 `初审` 角色行、`指定选手` 的预置采纳策略网格都收进该分组并位于模式选项下方（策略网格候选仍随 C 开关增减）；
- 角色行统一走新抽出的 `renderRoleRows()`（主表与 `初审` 行同一渲染路径，避免两处再次漂移）。

**② 手机端（`mobile/src/components/RaceSettingsPanel.tsx`）**：分组同步为「各角色默认」→「AI 初审」两节 ——
- 首节 `RaceRoleConfigList(RACE_ROLES)` 之后补一张 `SettingGroup mt-2.5` 挂「默认启用第三选手（选手 C）」`SettingRow` + `Toggle`：**改用 `mobile/src/components/SettingRow.tsx` 的共享 `Toggle` 并传 `ariaLabel`，删除本文件内的重复实现**（与桌面同口径）；
- 次节标题改用发令面同名键 `raceFirePreJudgeLabel`（「AI 初审」，双端叫法自此一致），内保留四档 `Segmented` 与 `指定选手` 时的策略 `MobileSelect`（`textOverflow="fade"`）；`仅建议 / 全自动` 的 `初审` 角色卡改为该分组下方的追加块，仍在页尾就地展开。

**③ 搜索命中口径同步（`src/renderer/src/components/SettingsView.tsx`）**：`CATEGORY_SEARCH_TERMS.race` 用 `racePreJudgeLabel` 替掉已无渲染主体的 `raceLineup`，设置搜索输入「AI 初审」可命中「赛马」分类（`raceLineup` 文案键暂留未删，双端 i18n parity 不受影响）。

**④ 回归锚点**：
- `src/renderer/src/components/SettingsRace.piCatalog.test.tsx` 新增「结构顺序对齐发起赛马」——分组标题恰为 `['各角色默认（引擎 / 模型 / 思考深度）', 'AI 初审']`；`[data-race-role="auditor"]` → 第三选手开关行 → `AI 初审默认模式` 行 → `[data-race-role="preJudge"]` 逐级满足 `DOCUMENT_POSITION_FOLLOWING`，且 `preJudge` 行被初审模式行包含；`designate` 档的 `预置采纳策略` 网格同样在开关之后。
- `mobile/src/pages/SettingsPage.raceDefaults.test.tsx` 新增同构顺序用例（两节标题、`auditor` → 开关 → 初审节；`指定选手` 策略按钮与 `初审` 角色行都归属第 2 节），并把开关定位由 `button[aria-pressed]` 改为 `button[aria-label="默认启用第三选手（选手 C）"]`（角色行的段选控件也带 `aria-pressed`，旧选择器会误命中）。

**验证**：定向 6 文件 / **62 例全绿**（`SettingsRace.piCatalog.test.tsx` 4 例、`SettingsPage.raceDefaults.test.tsx` 7 例、`SettingRow.test.tsx` 8 例、`race/RaceSetup.test.tsx` 15 例、`test/i18nParity.test.ts` 17 例、`test/i18nEnglishPurity.test.ts` 11 例）；`npm run typecheck:node` / `typecheck:mobile` / `typecheck:tests` 通过，`typecheck:web` 当轮仅被并行会话新增的 `src/renderer/src/vite-env.d.ts` 引起的 3 个无关测试文件 `TS2578` 阻断（本改动文件 0 错误）；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `contract-verify` 全过；`npx oxlint` 改动文件 0 warning / 0 error。按契约 417 **未跑全量**。

**待用户实测**：① 桌面端「设置 → 赛马」自上而下应是「各角色默认（引擎 / 模型 / 思考深度）」→「默认启用第三选手（选手 C）」开关 →「AI 初审」（切 `仅建议` 看 `初审` 行、切 `指定选手` 看预置采纳策略，均在底部就地展开）；② 手机端「设置 → 赛马」同上两节顺序，`初审` 角色卡在页尾展开；③ 双端改任一角色默认后回到发令面板，确认仍按新默认预填（配置读写链路未动）。

**行为口诀**：**「设置页跟着发令面板排 —— 先配角色与选手 C，再定 AI 初审；初审的展开项留在初审分组里，不要再起一个前置『参赛阵容』」**。

## 手机端赛马角色卡「查看执行过程」提示图标与 subagent 同构为 `Maximize2`（2026-11-25 追加，契约 466 / 674）

**用户诉求**：用户附手机端赛马角色卡截图提「**赛马选手放大的图标现在是一个右上角箭头，应该做成和 subagent 一样的双向箭头**」。

**判据：功能设计遗漏 / 跨端图标语义收口（非纯代码 bug）** —— 同一个交互（整卡点按 → 就地弹出执行过程抽屉）在不同入口用了两种图标：手机 subagent 卡（`mobile/src/components/TurnParts.tsx`）与桌面赛马泳道头 / 放大弹层（`RaceLane.tsx` / `LaneZoom.tsx`）都是 `Maximize2`（`⤢` 展开语义），只有手机赛马角色卡底栏行尾是 `ArrowUpRight`（`↗`）。而 `↗` 在本应用一贯代表「跳出去」（如泳道头「打开执行会话」），角色卡点按却是**就地展开**抽屉、不跳转，图标语义与行为不符；契约 466 当初只规划了「子代理与工作流」入口的图标同构，把赛马角色卡这个同义入口漏了。

**落地（`mobile/src/pages/RacePage.tsx`）** —— 「参赛选手」区与「裁决与实施」区两处角色卡底栏行尾的 `<ArrowUpRight size={11} className="text-ink-faint shrink-0" />` 统一改为 `<Maximize2 size={13} className="text-ink-faint shrink-0" />`，`lucide-react` 导入同步替换（`ArrowUpRight` 移出、`Maximize2` 移入）。**纯图标替换**：整卡点按打开 `RaceLaneSheet` 的热区、行首文案（`raceLaneViewAction` / `raceLaneRunningAction`）与并列的停止 / 重试 / 调整图标一律不动；13px 与桌面泳道头、手机 subagent 卡取值齐平。

**回归锚点（`mobile/src/pages/RacePage.test.tsx`）** —— 新增「角色卡放大图标同构（与 subagent 一致使用 Maximize2 双向箭头）」用例：`planning` 场取两张参赛选手卡、`building` 场取执行角色卡，逐卡断言存在 `svg.lucide-maximize2` 且不存在 `svg.lucide-arrow-up-right`。

**验证**：`npx vitest run mobile/src/pages/RacePage.test.tsx -t "角色卡放大图标同构"` → **1 例全绿**（其余 50 例按 `-t` 跳过，按契约 417 **未跑全量**）；`npm run typecheck`（node / web / mobile / tests 四段 + 全链静态门禁）通过；`npx oxlint mobile/src/pages/RacePage.tsx mobile/src/pages/RacePage.test.tsx` 0 warning / 0 error。

**待用户实测**：手机端打开任意赛马详情页 → 看「参赛选手」与「裁决与实施」角色卡底栏最右侧：应为 `⤢` 双向放大箭头（不再是 `↗`），点按卡片仍正常弹出执行过程抽屉。

**行为口诀**：**「就地展开用 `⤢`，跳出去才用 `↗` —— 赛马角色卡与 subagent 卡同规」**。

## 赛马 AI 初审可调可重跑 + 手机端赛程节点还原（2026-11-25 追加，契约 484 改写 / 676 / 677 / 678）

**用户诉求**：用户附手机端赛马截图报两条「**初审执行失败，没有调整选手重新执行的配置之处**」「**顶部步骤条裁判处也少了图标，星芒围绕没有图标的中线转**」。

**判据：一条功能设计遗漏 + 两条纯代码问题** ——
- **① 初审不可调 = 功能设计遗漏**：`preJudge` 自 2026-08 起被定义为「编排器内部临时角色，不计入 `RACE_ROLES`」，于是四处按角色的清单都不放行它 —— 可调集合 `tuneableRolesForStage` / `allTuneableRoles`、视图裁决 `resolveTuneDialogRoles` + `canTune`、状态机 `raceCommandAllowed(updateRole)`、远程 `race.updateRole` 白名单。但 AI 初审**本就是用户可开启的角色**（`suggest` / `auto` 且已配 `roles.preJudge`，历史场次还会回落裁判配置），初审一旦失败（模型没额度 / 看门狗降级）整场就卡在裁判阶段：角色卡只有「重试」，换不了引擎与模型，重试只会再撞同一个死模型。契约 94 / 352 当初只规划了「选手 / 裁判 / 执行者 / 审计」四类角色的入口覆盖，漏了「内部角色一旦可被用户开启，就同属可调面」。
- **② 进度线越过「裁判」 = 纯代码问题**：手机端 `fillIdx` 取的是 `race.fillRank`（= `raceStageRank`，含 `config` 的 1..6「已到达」语义），与 0..5 的电路下标差一位，`judging` 直接被画到第 4 步「执行」。
- **③ 第 3 步圆片只剩星芒 = 纯代码问题**：节点圆片与常驻星轨同层 —— 动画 SVG 嵌在带 `scale-110`、`transition-all` 与 `box-shadow` 的容器里，移动端 Chromium 把动画子层独立合成后，静态圆片背景与编号整层丢失，看到的就是「星芒绕着一根中线转」。

**落地**：
- **共享可调真源（`src/shared/race.ts`）** —— `tuneableRolesForStage('judging')` 改为 `选手 A/B/C + preJudge + 裁判`；`allTuneableRoles` 总控集合同步加入（`done` 仍返回空集，`updateRole` 的门是 NOT_DONE）。
- **准入（`src/shared/raceMachine.ts`）** —— `updateRole` 为 `preJudge` 单列判据：`preJudgeMode` 为 `off` / `designate` 时拒，既无 `roles.preJudge` 又非 `suggest` / `auto` 时拒，其余放行；`RaceMachineState` 补 `preJudgeMode` 字段。
- **视图（`src/shared/raceViewModel.ts`）** —— `resolveTuneDialogRoles` 按 `preJudgeMode` 过滤（`off` / `designate` 自动剔除，不靠调用方各自判）并支持 `focusRole = 'preJudge'`；`canTune` 与 `banner.tuneableRoles` 统一走 `raceCommandAllowed(updateRole)`。
- **主进程（`src/main/race/raceRoleSupport.ts`）** —— 新增 `applyRaceUpdatePreJudge`：引擎 / 模型变更即 `abortRoleTurn(…, 'retire-session')` 弃旧会话并落 `retireSession`；`judging && !adopt` 窗口内先 `clearInterrupted` 再立即 `runPreJudge(g)` 用新配置重跑；在飞且**只调思考档**时不打断当回合。写入配置时把 `preJudgeRecommendation` / `preJudgeSettled` 一并复位（`raceReducer` 的 `role.updateConfig`），避免旧推荐继续冒充新配置的结论。
- **远程（`src/main/remote/rpcRaceHandlers.ts` / `src/main/remote/rpcRaceHandlers` 的 `raceUpdateRole`）** —— 白名单由「仅 `RACE_ROLES`」改为放行 `preJudge`，并按 `raceRoleConfigOf` 合并旧配置（历史场次无 `roles.preJudge` 时回落裁判配置），`agentPreset` 一律剥掉（初审没有模式档）。
- **手机端（`mobile/src/pages/RacePage.tsx`）** —— `fillIdx` 改回 `race.stage === 'repairing' ? raceCircuitRank('building') : race.circuitRank`（回环中不越过起点，与桌面 `RaceCircuit` 连线同口径）；节点徽标结构改为「静态圆片」与「星轨 `PlanetOrbit`」兄弟并列（外层 `relative isolate` + 底线 `z-0` / 网格 `z-10` / 星轨 `z-20`），圆片容器过渡由 `transition-all` 改 `transition-colors`，编号恒可见。

**回归锚点**：
- `mobile/src/pages/RacePage.test.tsx` —— 新增「裁判环节：步骤条高亮线停在第 3 步（2/5）且第 3 步圆形数字「3」与行星轨道拆为兄弟节点」（断言进度线宽 `33.33%`、圆片内无 `svg`、星轨为兄弟节点且带 `circle[r="15"]`）与「初审执行失败（stopped）：初审卡片保留并同时提供「重试」与「调整角色」（预聚焦 preJudge）」。
- `src/shared/raceMachine.test.ts`（`preJudge` 准入四态：未配置 / `suggest` / `auto` + 配置 / `off` / `designate` / `done`）、`src/shared/race.test.ts` 与 `src/shared/raceViewModel.test.ts`（可调集合、`focusRole`、`canTune`）、`test/parity/raceViewModelCrossEnd.test.ts`（双端 `canTune` 一致）。
- `src/main/race/RaceOrchestrator.roleTune.test.ts`（保存即弃旧会话 + `judging && !adopt` 窗口按新配置重跑、在飞只调思考档不打断）、`src/main/remote/rpcHandler.raceUpdateRole.test.ts`（白名单放行 `preJudge` 且剥 `agentPreset`）、桌面 `RoleTuneDialog.test.tsx` 与手机 `RaceTuneSheet.test.tsx`（初审行可调、`off` / `designate` 不列、保存下发 `race.updateRole(preJudge)`）。

**验证**：定向 `npx vitest run` **8 文件 / 138 例全绿**；`mobile/src/pages/RacePage.test.tsx` **50 通过 / 1 例既有失败**（`完赛（done）` 收束计数 3≠2 —— 该例在改动前 HEAD 的临时 worktree 中单独复跑同样失败，与本改动无导入交集，未在本次顺手改）；`npm run typecheck:node` / `typecheck:mobile` 通过；`contract-verify` / `agents-md check` 通过。按契约 417 **未跑全量**。

**待用户实测**：① 开 AI 初审（`仅建议` / `全自动`）跑到裁判阶段、让初审失败停下 → 初审角色卡应同时有「重试」与滑杆「调整角色」，点滑杆抽屉应预聚焦「初审」行（只列初审）；② 换成另一引擎 / 模型保存 → 抽屉关闭后初审卡片切回运行中并按新配置重跑（旧会话保留可回看）；③ 手机端步骤条：`裁判` 环节时金色进度线停在第 3 步（不再画到「执行」），第 3 步圆片金底 + 白色「3」清晰可见、三颗星芒在圆片外圈公转。

**行为口诀**：**「初审也是角色 —— 能开就能调，调完立刻按新配置重跑；进度线只认电路下标，圆片和星芒不许同层」**。

## 赛马 AI 初审执行错用裁判配置收口 + 编排层配置 / 派发日志补链（2026-11-25 追加，契约 679）

**用户诉求**：用户附 KAP 报错截图问「**这赛马我配置的 kimi，思考深度 max，为何报错传了 xhigh**」（`Thinking effort "xhigh" is not supported by model "kimi/k3.1-pro". Supported efforts: off, low, high, max. (code 40001)`）。追问日志后追加两问：「为何没有 log？日志有遗漏？」

**取证链**：
- 持久化配置（`races.json`）：`roles.preJudge = kimi · kimi/k3.1-pro · max`，`roles.judge = antigravity · gemini-4-neon · xhigh`。
- 会话层日志：初审会话 `session created … modelId: "kimi/k3.1-pro", effort: "max"`（建会话按用户配置，正确）。
- 实际派发：三次 `prompt dispatched … effort: "xhigh"`，紧随三条 KAP `40001`（发题已错档）；赛马层只落了一条泛化 `pre-judge unavailable, falling back to manual`。
- 代码：`runPreJudge()` 取 `const cfg = g.roles.judge` 发题，而 `ensurePreJudgeSession()` 取 `g.roles.preJudge ?? g.roles.judge` 建会话。

**判据：功能设计遗漏 / 两处配置解析不一致（非纯代码 bug）** —— 同一角色（AI 初审）在「建会话」与「发题」两个入口各取一份配置源，只要初审与裁判的引擎 / 模型 / 思考档不同，就必然「会话按 A 建、回合按 B 发」：会话层与持久化配置都显示正确值，**错在编排层没有任何一处能看出来**。契约 94 / 350 只规定了「角色配置由编排器持有、保存即重跑」，没规定「同一角色必须共用同一份配置解析」；日志侧的问题是同一件事的第二面 —— 创建 / 配置解析 / 实际派发三层只有会话层有记录，编排层没留任何摘要，所以单看赛马日志无法回答「这次初审按谁、按哪档跑」。

**落地**：
- **配置单一真源（`src/main/race/RaceOrchestrator.ts`）** —— 新增私有 `preJudgeConfig(g)`：`configRole = g.roles.preJudge ? 'preJudge' : 'judge'`（旧场次无 `roles.preJudge` 回落裁判），缺配置抛「裁判角色未配置」；`runPreJudge()` 与 `ensurePreJudgeSession()` 一律经它取 `cfg`，删掉两处各自的内联取法。
- **日志补链（同文件 + `src/main/race/RoleTurnRunner.ts`）** ——
  - `race created` 增逐角色 `efforts`（未设档记 `engine-current`），与会话层 `session created` 对账即可发现「建会话 max / 发题 xhigh」；
  - 新增 `pre-judge config resolved`：`raceId` / `role` / `configRole` / `sessionId` / `engine` / `modelId` / `effort` —— 直接回答「这次初审按谁、按哪档跑」；
  - `pre-judge unavailable, falling back to manual` 增 `role` + `sessionId`，可与会话 / 引擎层详细错误关联；
  - `RoleTurnRunner` 在每次派发前新增 `role turn dispatched`（`raceId` / `role` / `sessionId` / `engine` / `modelId` / `effort` / `attemptId` / `commandId`），覆盖规划 / 反驳 / 初审 / 裁判 / 执行 / 审计全部角色，把「编排层选了什么」与「会话层实际发了什么」串成一条链。
  - 口径：三层日志只记角色 / 引擎 / 模型 / 档位 / 会话与回合 ID 等摘要，**不记提示词正文**（`docs/logging.md`）；运行日志真实目录是 `userData/logs/`（仓库内 `logs/` 不是桌面端写入目录）。
- **回归锚点（`src/main/race/RaceOrchestrator.preJudge.test.ts`）** —— 四例：①初审专属配置与裁判不同档（`kimi·max` vs `antigravity·xhigh`）时，`spawn` 与 `prompt` 的引擎 / 模型 / 档位均为初审配置，且 `pre-judge config resolved`（`configRole: 'preJudge'`、`effort: 'max'`）与 `role turn dispatched`（`role: 'preJudge'`、`effort: 'max'`）两条日志字段齐备；②删掉 `roles.preJudge` 后建会话与发题一致回落裁判（`xhigh`、`configRole: 'judge'`）；③`create()` 的 `race created` 带 `efforts`（`judge: 'xhigh'` / `preJudge: 'max'` / `builder: 'max'`）；④`cancelled` 收场时降级日志带 `role: 'preJudge'` + `sessionId`。

**验证**：定向 `npx vitest run src/main/race/RaceOrchestrator.preJudge.test.ts src/main/race/RoleTurnRunner.test.ts src/main/race/RaceOrchestrator.rerunJudge.test.ts` → **3 文件 / 13 例全绿**；可失败性自检（契约 203）：把 `preJudgeConfig` 临时改回取 `roles.judge`，第①例立即转红（`engine` 实收 `antigravity` / `modelId` 实收 `gemini-4-neon`），恢复后转绿；`npm run typecheck` 四段（node / web / mobile / tests）与全链门禁通过，改动文件 `oxlint` 0 warning / 0 error。按契约 417 **未跑全量**。

**待用户实测**：重启桌面端加载新代码后，在原赛马点「重试当前阶段」——①初审应按 Kimi `k3.1-pro · max` 跑，不再出现 `xhigh` 的 40001；②主日志依次出现 `pre-judge config resolved`（`configRole: "preJudge"`、`effort: "max"`）与 `role turn dispatched`（`role: "preJudge"`、`effort: "max"`）；③若把初审改配成与裁判同引擎，日志里 `configRole` 应变为 `judge` 且两处档位一致。

**行为口诀**：**「同一个角色只认一份配置 —— 建会话按谁、发题就按谁；日志要能从『建了什么』一路查到『发了什么』」**。

## 手机端赛马交接回执多段披露整列换行（2026-11-25 追加，契约 680）

**用户诉求**：用户附手机端赛马执行过程抽屉顶部截图问「**顶部那行交接情况的小字，为何 agy 引擎和 kimi 引擎文字不一样？换行排列有点问题吧？**」。

**判据：一段文案差异属既有设计（不改）+ 一条折行布局属功能设计遗漏** ——
- **① 文案不同 = 窗口预算的真实披露**：回执主文案恒为「已注入筛选后的对话上下文 · N 轮（原生交接 / 文本重放）」，只在 `RaceHandoverReceipt` 命中 `truncated` / `droppedTurns > 0` / `droppedToolOutputs > 0` 时追加「交接按窗口预算有精简（含工具输出裁剪）」。agy 既无原生 codec（走文本重放），`MODEL_CONTEXT_WINDOW_RESOLVERS['antigravity-probe']` 又恒返回 `undefined`（目录不声明窗口，按「不猜值」口径不回推），`handoverSeedBudget(undefined)` 落到 `SEED_MAX_CHARS`（4 万字符）地板，本场历史超预算即被裁；kimi 的窗口读自 `~/.kimi-code/config.toml` 的 `max_context_size`，预算数倍于地板，本场未命中裁剪判据。差异是两台引擎**窗口解析结果**的如实披露，属既定「算不出窗口就保守、裁了就写清楚」口径，本次不动预算。
- **② 换行错列 = 功能设计遗漏**：手机端 `RaceLaneSheet` 把图标、主文案、裁剪提示平铺成三个横向 `flex` 兄弟节点，外层还是 `items-center`。只有一段时（kimi）表现为单行；多出第二段时（agy）两个长 `<span>` 各自收缩、各自换行，窄抽屉里就排成左右两列，图标还被 `items-center` 居中到多行块中部。旧设计只规划过「一行浅色提示」一种形态，没规划「主文案 + 附属披露」在窄容器的折行。

**落地（`mobile/src/components/RaceLaneSheet.tsx`）**：行容器由 `items-center` 改 `items-start`、`GitFork` 图标 `mt-1` 对齐首行；主文案与裁剪说明收进同一个 `min-w-0` 文本列（`data-testid="race-context-handover-copy"`），两段各为 `block` 上下排列（裁剪段 `data-testid="race-context-handover-trimmed"`），不再各占一个横向槽位；无裁剪时文本列只有一段、不产生空行。**不变**：回执数据与判定、文案键、图标、行内尺度（`mb-2.5` / `px-3` / `text-[11px] leading-5`），桌面 `RaceLane` 的行内 `ⓘ` 形态也不动。

**回归锚点（`mobile/src/components/RaceLaneSheet.test.tsx`）**：①「完整对话脉络」例改断言结构而非纯文案 —— 外层 `items-start`、恰两个子节点、`svg` 带 `mt-1`、文本列 `min-w-0` 且内含两个 `block` 段、三段文案（主文案 / 文本重放 / 含工具输出裁剪）仍齐全；②「协议级仅排定注入」例补断言无裁剪时文本列只有 1 段、裁剪节点为 `null`。可失败性自检（契约 203）：先在旧实现上跑新断言 → 转红（`expected 'mb-2.5 flex items-center justify-cent…' to contain 'items-start'`），再改实现转绿。

**验证**：`npx vitest run mobile/src/components/RaceLaneSheet.test.tsx` → **29 例全绿**；`npm run typecheck` 四段（node / web / mobile / tests）与全链静态 / 架构 / 契约门禁通过。按契约 417 **未跑全量**。

**待用户实测**：更新手机端后重开同一场赛马（agy 选手）的「执行过程」抽屉 —— 顶部提示应为图标对齐首行、两段文字居中整列换行（不再左右分栏）；kimi 选手仍只显示一段主文案、不多出空行。

**行为口诀**：**「同一句提示的多段披露住在同一个文本列里上下排 —— 各占一个 flex 槽位就会各自折行成两列；窗口算不出来就如实说裁了，不猜」**。

## 赛马单角色/环节停止二段原地确认（双端统一 3 秒武装 · 执行者/审计/裁判/选手/初审全覆盖）（2026-11-26 追加，契约 516 改写）

**用户诉求**：用户报「**赛马里点击某个环节暂停，需要二次原地确认，现在中止执行者点击一次就终止了**」。

**判据：交互入口覆盖遗漏（功能设计遗漏收口，非纯代码 bug）** —— 二段确认此前只规划了**三条**入口：移动端顶栏整场中止、剔除（`EliminateButton` / `RaceStageReview` 的 `EliminateLaneButton`）、手机端审计人工放行（契约 74/516/517 明写「单角色停止保持即时生效」）。但用户视角里「停掉某个环节的执行者回合」与「整场中止」是同一类破坏性动作 —— 两者都不可撤销地丢弃在飞回合的产出，也都会让阶段链停在半途。同一交互（停止）只在整场粒度上有误触闸门、在角色粒度上裸奔，属「一条交互只规划了其中一条入口」的设计遗漏；契约 516 原文把 `stopRole` 显式排除在确认之外，也是这条遗漏的书面固化。

**落地**：
- **① 桌面 `RaceStopButton`（新建 `src/renderer/src/components/race/RaceStopButton.tsx`）** —— 只保留一个武装态：首次点击原地展开为 `■ 确认停止？`（`border-err` / `bg-err/10` / `text-err`），二次点击才 `onConfirm()`；`3s` 超时、`resetKey`（角色会话 / `raceId`）变化、`busy` 或 `disabled` 自动复位。`busy` 时显示 `BrandSpinner`，`idleLabel` 有值的面板等待态渲染为带文字的胶囊（无值即纯图标），`onClick` 统一 `stopPropagation` 防冒泡触发放大/打开会话。
- **② 桌面接线** —— `RaceLane.tsx` 泳道头停止钮换成 `RaceStopButton`（`resetKey={sessionId}`），并新增 `stopTitle` 透传：选手/裁判沿用 `raceLaneStopTitle`，执行者传 `raceStopBuilderTitle`；`RaceView.tsx` 独立 `AuditCard` 头部传 `raceStopAuditorTitle`、`BuilderSection` 执行者泳道传 `raceStopBuilderTitle`；`JudgePanel.tsx` 裁判工作态卡（`idleLabel={t('raceCancel')}`）与裁判泳道传 `raceStopJudgeTitle`。各环节不再共用「中止该选手」这一句话术。
- **③ 手机 `StopRoleButton`（`mobile/src/components/RaceStageReview.tsx` 导出）** —— 同款 3 秒武装（红底 `确认停止？`），`shape` 支持 `rounded-lg` / `rounded-full` 以适配卡内与抽屉头两处形态，`resetKey` / `disabled` 复位，武装态点击同样 `stopPropagation`，绝不冒泡触达整卡的「打开执行过程」。
- **④ 手机接线** —— `MobileRaceRoleCard`（执行者 / 审计员 / 裁判 / 初审 / 选手共用一张卡）的停止位由 `RoleActionButton` 换成 `StopRoleButton`（`resetKey={race.id}:{role}`），手机端赛马页面各角色卡因此全部获得二段确认；执行过程抽屉头 `RaceLaneSheet.tsx` 复用同一组件（`rounded-full`）。
- **⑤ i18n（契约 206）** —— 桌面 `src/renderer/src/i18n/domains/race.ts` 新增 `raceStopBuilderTitle` / `raceStopAuditorTitle` / `raceStopRoleArmed`（`确认停止？`）/ `raceStopRoleArmedTitle`（`再次点击确认停止当前回合`）；手机 `mobile/src/i18n` 的 `types` / `zh` / `en` 新增 `raceStopRoleArmed`。
- **⑥ 不变** —— 停止命令本身仍是「只中止该角色在飞回合」（`stopRole`，与整场 `cancel` 严格区分，契约 74 的解耦保持不变）；停止后仍由错误横幅「↻ 重试当前阶段」或泳道「重试」续跑；移动端顶栏整场中止的既有 3 秒武装、打断态「继续」与「重试」的单次直通、剔除与人工放行的既有确认档位全部不动。

**验证**：`npx vitest run src/renderer/src/components/race/RaceLane.test.tsx src/renderer/src/components/race/RaceView.auditCard.test.tsx src/renderer/src/components/race/JudgePanel.preJudge.test.tsx mobile/src/components/RaceLaneSheet.test.tsx` → **4 文件 / 89 例全绿**（锚点：执行者/审计/裁判泳道与审计卡首次点击只武装、3 秒自动复位、切换会话复位、二次点击才 `cancelSession`、手机抽屉头首次点击不 `stopRole` 且不打开整卡）；`npx vitest run mobile/src/pages/RacePage.test.tsx -t "停止此角色|顶栏中止|整卡打开"` → **6 例通过**；`npm run typecheck` 四段（node / web / mobile / tests，含全链静态门禁）exit 0。按契约 417 **未跑全量**。

**待用户实测**：① 桌面端赛马执行/审计/裁判环节点一次 `■` —— 执行者应继续跑、按钮原地变红「■ 确认停止？」，3 秒不点自动恢复原样；② 3 秒内点第二次才真正中止该回合（不误触整场中止）；③ 手机端角色卡与「执行过程」抽屉头的停止钮同款二段确认，首次点击不打开抽屉；④ 武装态下切换角色卡 / 换场次应自动复位。

**行为口诀**：**「停止不是点击即执行 —— 先原地武装，3 秒内二次确认才真的停；超时、换目标、在途都自动撤回，整场与单角色一个心智」**。

## 赛马动作按钮顺序双端统一（配置/辅助在前 · 暂停/重试居后 · 视图收口最右）（2026-11-26 追加，契约 687）

**用户诉求**：用户附手机端赛马页与执行卡截图报「**赛马顶部是先调整选手够暂停，执行卡里是先暂停后调整选手，这个按钮顺序应该统一规则**」。

**判据：功能设计收口（同一按钮簇两套顺序，非纯代码 bug）** —— 同一组「暂停/停止」与「调整角色」在两类角色区各排一套：赛马页顶栏与桌面泳道头 / 审计卡头是「辅助 → 调整 → 暂停 → 放大」，手机角色卡底栏却是「暂停 → 重试 → 调整 → 放大」。这是同一交互（配置项与启停项并排）只给其中一类入口规划过顺序、另一类按实现先后堆放造成的分叉，属「两处行为设计不一致，收口对齐」。

**统一规则（硬规则）**：任何动作按钮簇恒为三段 —— **① 配置/辅助**（`💬` 补充指令 → 剔除 / 外跳等辅助项 → `SlidersHorizontal` 调整角色）**② 启停控制**（停止或重试，二者互斥同占一位；停止仍是 3 秒武装二段确认，重试仍是单次直通）**③ 视图收口**（`Maximize2` 放大 / `X` 关闭贴最右）。

**落地**：
- **① 手机角色卡底栏（`mobile/src/components/RaceStageReview.tsx`，选手卡与执行者 / 审计 / 裁判 / 初审卡共用）** —— 由「停止 → 重试 → 调整 → 放大」改为「**调整 → 重试 → 停止 → 放大**」，与赛马页顶栏「调整整场角色 → 中止」同一心智；`StopRoleButton` 的武装态、`resetKey` 复位与 `stopPropagation` 全部不变（契约 516）。
- **② 手机执行过程抽屉头（`mobile/src/components/RaceLaneSheet.tsx`）** —— 统一为「**补充指令 → 调整角色 → 重试 → 停止 → 关闭**」，触屏常驻可见与 28px 热区不变（契约 346）。
- **③ 桌面泳道头与审计卡头（`src/renderer/src/components/race/RaceLane.tsx` / `RaceView.tsx`）** —— 泳道头为「**追加指令 → `headerExtra` → 剔除 → 调整角色 → 停止/重试 → 放大**」，审计卡头为「**追加指令 → 调整角色 → 停止/重试 → 放大**」；调整入口仍是纯图标（契约 571 / 664），停止 / 重试 / 放大三钮的形态与门控不变。
- **④ 顶栏判据不变** —— 赛马页（手机 `RacePage` / 桌面 `RaceView`）顶栏「调整整场角色」继续守在「中止」左侧（契约 94 的整场总控例外），本轮只是把它与角色区的新顺序写成同一条全局规则，不改可调集合与入口归属（契约 350）。
- **⑤ 研发规范沉淀** —— `docs/agents/race.md` 新增契约 687「赛马动作区按钮顺序双端统一」，并运行 `node scripts/agents-md.mjs sync` / `check` 与 `node scripts/contract-verify.mjs`（新编号已绑定四个回归锚点）。

**回归锚点**：`mobile/src/pages/RacePage.test.tsx`（`顶栏与角色卡动作按钮顺序统一`：顶栏调整在中止前；执行卡调整在停止前、停止在放大前；已停角色卡调整在重试前、重试在放大前）、`src/renderer/src/components/race/RaceLane.test.tsx`（泳道头「补充指令 → 调整 → 停止/重试 → 放大」）、`src/renderer/src/components/race/RaceView.auditCard.test.tsx`（审计卡头同序）、`mobile/src/components/RaceLaneSheet.test.tsx`（抽屉头「补充指令 → 调整 → 重试/暂停 → 关闭」）。全部断言走 DOM 文档序比较（`compareDocumentPosition`），改回旧顺序即精准转红。

**验证**：终态定向 `npx vitest run src/renderer/src/components/race/RaceLane.test.tsx src/renderer/src/components/race/RaceView.auditCard.test.tsx mobile/src/components/RaceLaneSheet.test.tsx` → **3 文件 / 79 例全绿**；`npx vitest run mobile/src/pages/RacePage.test.tsx -t "动作按钮顺序统一"` → **1 例通过**（其余 55 例按过滤跳过）。按契约 417 **未跑全量**（本工作树同时有并行会话在改 `mobile/src/pages/RacePage.tsx` 与引擎侧文件）。

**待用户实测**：① 手机端进任意进行中的赛马（规划或执行阶段），角色卡底栏应为「调整（滑杆）→ 暂停（方块）→ 放大」；点暂停进入已停止态后变为「调整 → 重试 → 放大」；② 点开角色执行过程抽屉，右上角为「补充指令（若可用）→ 调整 → 重试/暂停 → 关闭」；③ 桌面端执行 / 审计 / 竞速泳道头为「追加指令 → 调整 → 停止/重试 → 放大」；④ 赛马页顶栏仍是「调整整场角色 → 中止」。

**行为口诀**：**「同簇按钮只有一个顺序 —— 先配置、再启停、视图贴最右；顶栏、角色卡、泳道头、抽屉头一视同仁」**。

## 赛马三处收口：指定选手模式不出初审卡 · 回合正常收尾不闪「已停止」· 手机端步骤条只读回看（2026-11-26 追加，契约 688 / 689 / 690）

**用户诉求（同一回合连问三处）**：①「指定了以 A 为准这种选手胜出策略，裁判环节就不需要显示初审卡了吧？」（附手机端赛马截图：`裁决与实施` 区除裁判卡外还挂着一张无引擎图标、无模型的「初审 · 已冲线 🏁」卡）；②「裁判执行完成时卡片会一闪而过『已停止』然后就进入执行环节了，正常完成时不应该出现『已停止』吧？」；③「手机端在赛马没结束的进行态，点击顶部步骤条里已完成的环节无法回看呢」。

### ① designate ≡ off：AI 初审角色存在性单源（契约 688）

**判据：功能设计遗漏收口** ——「AI 初审是否在场」这条判据此前散落在五处，且都只排除了 `off`：`preJudgeVisible`、`pitRolesForStageView`、`computeRaceViewStaticMeta`、主进程 `buildRaceViewModel` 的外层条件与 `raceAwaitingDecision`。而 `designate`（赛前预置「以 A 为准」）走的是 `runJudging` 里的独立分支 —— 直接 `adoptStrategy` 后 `return`，**不会 spawn 初审、不会产出推荐**。更巧的是 designate 一进裁判环节就写入 `adopt`，于是共享的 `raceRoleFinished` 把这张从未跑过的卡判成「已冲线 🏁」；主进程外层条件又为它合成了 `roleViews.preJudge`（配置仍被内层正确排除），手机端在没有推荐结果时也不会隐藏它 —— 三重叠加就出现截图里的幽灵卡。

**改法**：
- **共享判据（`src/shared/raceRoleState.ts`）** —— `preJudgeVisible(g)` 只认 `preJudgeMode === 'suggest' || 'auto'`；`off` 与 `designate` 同口径「无初审角色」。`racePitRolesForStage` 直接消费它。
- **视图层（`src/shared/raceViewModel.ts`）** —— `pitRolesForStageView` 在 designate 下过滤 `preJudge`；`computeRaceViewStaticMeta` 的 `pitRoles` 同口径过滤，`availableRoles` 只在水位 `suggest` / `auto`（或已有 `roles.preJudge` / `sessions.preJudge`）时纳入。
- **主进程投影（`src/main/race/raceViewModel.ts`）** —— 外层合成条件改为 `roles.preJudge || sessions.preJudge || suggest || auto`，不再为 designate 生成 `roles.preJudge` / `roleViews.preJudge`；designate 下 `pitRoles` 同步剔除。
- **等待决策判据（`src/shared/race.ts`）** —— `raceAwaitingDecision` 的 `preJudging` 只认 `suggest` / `auto`（此前只排 `off`，designate 会被判成「初审在飞」而延迟人工关口）。
- **手机端** —— `mobile/src/pages/RacePage.tsx` 的 `executionRoles` 对 designate 兜底剔除 `preJudge`（即便投影异常也不出卡）。编排器 `runJudging` 保持不变：designate 分支永远先于 `runPreJudge`。

**回归锚点**：`src/main/race/raceViewModel.test.ts`（designate 不合成 `roles.preJudge` / `roleViews.preJudge` / `pitRoles`，且不在 `availableRoles`）、`src/main/race/RaceManager.settlingStatus.test.ts`（真实编排链 designate 全量 envelope 断言 `roles.preJudge` / `roleViews.preJudge` 为 `undefined` 且 `pitRoles` 不含 `preJudge`）、`mobile/src/pages/RacePage.test.tsx`（裁判阶段只出裁判卡、无初审详情）、`src/shared/raceRoleState.test.ts`、`src/renderer/src/components/race/RacePitWall.test.tsx`、`src/main/remote/raceProjection.test.ts`。

### ② 结算持有期按「运行中」投影：正常收尾不再闪「已停止」（契约 689）

**判据：功能设计遗漏收口** —— 成员状态只规划了「引擎会话状态」一个维度：引擎发 `turn.ended` 后 `session.status` 立即变 `idle`，而编排器要走 `settleEngineTurn` 的 `quietWindowMs = 2000ms` 静默确认才回调 `onSettled`（`runFuse` / `runAuditing` 收到后才写产物、推进阶段）。这段「模型已收笔、编排器仍持有回合」的窗口里，`roleViews` 拿 `finished: false, active: true, status: 'idle', backgroundPending: false` 落底返回 `stopped` —— 于是**每一个角色、每一个正常回合**都会闪 2 秒「已停止」。桌面端 `RaceLane` / `RaceView` 曾用渲染层 `graceBusy` 定时器遮住，但手机端 `RacePage`、桌面态势条 `RacePitWall` / `RaceStatusPill` 与远程投影直接消费主进程 `memberStatus`，就把这段假停止如实画了出来。

**改法**：
- **持有期真源（`src/main/race/RoleTurnRunner.ts`）** —— 新增 `isRoleTurnSettling(raceId, role, sessionId)`：active 尝试态 `delivering` / `running` / `awaiting` / `bg-drain` / `settling` 一律算持有；`retryWaits` 退避同样算持有；并新增 `completingKeys` 记录「正常收笔后到编排器推进阶段」这段**同步收尾微任务链**（`onTurnEnded` → `closeWindow` / `recordUsage` → `runFuse` / `runAuditing` 的 `await` 解包），5 跳微任务后自动清；`cancelled` / `error` / `interrupted`、终场、同角色换代、会话退役与 `dispose` 立即清。`getRoleLiveState` 的 sessionId 回落也认 `completing`，角色计时不断表。
- **共享判定（`src/shared/raceMemberStatus.ts`）** —— `RaceMemberStatusInput` 新增 `settling`，优先级位于「有效运行忙态」之后、`preparing` 之前 → 返回 `running`；`finished` / `failed` / 非本环节 / 无会话 / 打断 / `error` / `closed` 一律不被 `settling` 覆盖（真实停止照旧「已停止」）。
- **视图字段（`src/shared/raceViewModel.ts`）** —— `buildRaceRoleViewModelFields` 把 `settling` 并入 `liveBusy` 与 `memberStatus`：结算窗内 `running`、可停止、`canRetry: false`（不会露出假重试钮）。
- **接线（`src/main/race/raceViewModel.ts` / `RaceManager.ts`）** —— `projectRoleView` 计算 `settling = 有会话 && !interrupted && !终局 && isRoleTurnSettling(...)` 并下传；`RaceManager.isRoleTurnSettling` 委托 `roleRunner`，桌面 IPC 视图与远程移动端投影共用同一实例。

**回归锚点**：`src/main/race/RoleTurnRunner.test.ts`（`delivering` → `settling` 全程为真、同步收尾回调内为真、微任务排空后转假；`cancelled` / `error` / `interrupted` 立即转假；`retryWaits` 为真）、`src/shared/raceMemberStatus.test.ts`（优先级与「不覆盖 finished / failed / !active / !hasSession / interrupted / error / closed」）、`src/main/race/raceViewModel.test.ts`（idle + settling → `running` / `canStop` / 非 `canRetry`，打断与 error 抑制）、`src/main/race/RaceManager.settlingStatus.test.ts`（真实 `RaceManager` + `SessionManager` + `settleEngineTurn`：600ms 静默窗内每一帧 `race.sync` / `race.stats` / `race.timer` / `race.roleTimer` 的 judge / preJudge 恒为 `running`，推进到 `building` 才转 `finished`）、`src/main/remote/raceProjection.test.ts`。

### ③ 手机端步骤条只读回看（契约 690）

**判据：功能设计遗漏收口** —— 阶段只读回看此前只规划了桌面一条入口：`RaceCircuit` 节点可点 → `RaceView.viewStage` → `ReviewStageView`（含修复回环 `repairHistory` 逐轮）。手机端 `RacePage` 顶部 6 个节点是纯展示 `<div>`（无 `onClick`、无 `viewStage`），源码注释直接写着「手机端无回看，故仅作展示」——同一交互两端只实现了一端。

**改法**：
- **回看壳（新建 `mobile/src/components/RaceStageReview.tsx`）** —— 顶部只读横幅「正在回看「X」环节（只读）· 赛马仍在后台继续」+「回到当前（Y）」；主体按环节呈现：规划 / 反驳（选手 `MobileRaceRoleCard` + 方案 / 反驳产物芯片）、裁判（策略名 + 最终方案正文按需 `race.artifact kind='finalPlan'` 拉取 + 初审摘要）、执行 / 审计（角色卡，审计走 `RaceAuditCard review` 只读档）、修复回环（轮次 pager + 触发该轮的审计报告全文）。角色卡与动作钮抽成 `MobileRaceRoleCard` / `StopRoleButton` / `RoleActionButton` 等导出件，现场与回看共用一张卡（不再各写一份）。
- **可点性与目标同源（`mobile/src/pages/RacePage.tsx`）** —— 新增 `resolveStepperNodeAction` 纯函数：未回看时「已到达且非当前且非回环中」才可点；回看态下当前节点 / 正在看的节点即「返回当前」。修复回环支线的可点性与目标同样单源取 `race.repairReviewRound`（有已收笔轮次才可点，正在跑的那轮不可点）。节点仍是 `<button>`（键盘可达 + `aria-label`），圆片与 `PlanetOrbit` 保持契约 678 的兄弟分层、进度秩仍取 `raceCircuitRank`（契约 677）。
- **归位与复位** —— `view` 升为 `{stage, repairRound}`；实际阶段推进到所看环节（回环还需轮次一致）自动退出回看；换场次（`raceId` 变化）复位；「回到当前」/ 当前节点点击同样退出。
- **只读闸门** —— `RaceAuditCard.tsx` 新增 `review?: boolean`：不受审计阶段 `auditCardMode === 'hidden'` 限制（否则回看审计环节是空的），隐藏「人工放行」与「修复中」徽标；`RaceLaneSheet.tsx` 新增 `readOnly` / `reviewStage` / `anchorMessageId`：隐藏停止 / 重试 / 调参 / 补充指令，非运行态不轮询（修复回环回看按 `@shared/raceTranscript.sliceRepairRound` 只切该轮区间，锚点缺失退化整条泳道）。
- **i18n** —— 手机 `mobile/src/i18n/{types,zh,en}` 新增 `raceReviewingBanner` / `raceBackToCurrent`；`raceRepairLoopShort` 复用既有键。

**回归锚点**：`mobile/src/pages/RacePage.test.tsx` 四例（designate 不渲染初审卡与初审详情 · building 进行态点已完成步骤进只读回看且当前 / 未达节点不可点、点「回到当前」/ 当前节点 / 阶段推进退出 · 修复回环有已收笔轮次才可点 · 完赛（done）点「统计」或「回到当前」返回完赛汇总）、`mobile/src/components/RaceLaneSheet.test.tsx`（只读回看不轮询、按锚点切轮次区间、隐藏变更动作）、`mobile/src/components/RaceAuditCard.test.tsx`（`review` 档不受阶段隐藏门限制且无人工放行）。

### 验证与待用户实测

- `npm run typecheck:web`（含 `hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget` / `contract-verify` 等全链静态门禁）+ `typecheck:mobile` + `typecheck:tests` exit 0。
- 定向 **20 文件 / 380 例，379 通过**：`src/shared/race*.test.ts`、`src/main/race/{RoleTurnRunner,raceViewModel,RaceOrchestrator.preJudge,RaceManager.settlingStatus,raceMachine,RaceOrchestrator.roleTune}.test.ts`、`src/main/remote/raceProjection.test.ts`、`src/renderer/src/components/race/{RacePitWall,RaceStatusPill}.test.tsx`、`mobile/src/pages/RacePage.test.tsx`、`mobile/src/components/{RaceLaneSheet,RaceAuditCard,RaceDecisionCard,RaceStatusPill}.test.tsx`、`test/parity/raceViewModelCrossEnd.test.ts`、`test/i18nParity.test.ts`。唯一失败为改动前既有的「完赛（done）：执行者与审计统一收束为『已冲线 🏁』」：旧期望 2，而 `done` 阶段 `pitRoles` 含裁判实得 3（与本轮改动无关，未改该用例）。按契约 417 **未跑全量**。
- **待用户实测**：① 以「指定选手（以 A 为准）」发起赛马 → 进入裁判环节后，桌面态势条与手机「裁决与实施」区只应有裁判卡，无「初审」卡与「初审详情」芯片；② 任一角色正常收笔（选手→反驳、裁判→执行、执行→审计）时，角色卡应直接由「进行中」过渡到「已冲线 🏁」或下一环节，不闪「已停止」、不出重试钮（真实取消 / 出错 / 打断仍显示「已停止」）；③ 赛马进行中点手机顶部已完成步骤（双规划 / 交叉反驳 / 裁判、或已收笔的修复回环轮次）→ 进入只读回看，可看角色过程与产物、无停止 / 重试 / 调参按钮；点「回到当前」或当前节点返回现场，阶段自然推进时自动归位，后台赛马不受影响。

**行为口诀**：**「不在场的角色不许出现；收笔到推进之间仍算在跑；手机也能翻回走过的环节」**。

### 赛马执行过程抽屉实时流式输出（2026-11-26，详见 [04-112 §2 ⑥](04-112-mobile-stream-drip-handover-and-queue-ack-loop.md) · 契约 692）

- **判据：功能设计遗漏收口** —— 主对话与 SideChat 的「攒批推 `session.stream` → 手机端打字机 → 与落盘消息无缝合并」管线**只覆盖了普通会话**：赛马角色会话被 `isRemoteEventVisible` 恒排除（`raceId`），手机端「执行过程」抽屉只靠 2s 整窗轮询、没接平滑层，思考流又无独立增量通道 ⇒ 抽屉表现为「静止 2 秒 → 整段跳变」，中途打开还会因缺基线而冻结到回合结束。
- **改法** —— 新增 `race.subscribeLane` / `race.unsubscribeLane`（`laneStreamTracker` 账本，单连接 8 条 LRU）按连接**单播**该角色的 `session.stream` / `session.thinking` / `session.taskProgress` / `session.invalidate` / `session.turnEnded`，**不放宽可见面、不进全局回放环**；订阅与 `session.getMessagesTail` / `race.messages` 均回带中途基线（16ms 合批先冲刷、`forkSeedCount` 切片、哨兵跳过）；手机端 `RaceLaneSheet` 接入共享 `useLiveStreamMessages`（`streamBuffer` offset 单调合并 + `useDripText` 打字机），订阅生效后兜底轮询降为 8s（老桌面 `-32601` 回 2s），非活跃泳道停订停轮询并在终态补拉一次。
- **锚点与待实测** —— `src/main/remote/remoteService.raceLaneStream.test.ts`（未订阅零推送 · 仅单播订阅连接 · 基线 + 精确 offset · 断连重连 · 同 id 工具刷新不切思考段）、`src/main/remote/laneStreamTracker.test.ts`、`mobile/src/components/RaceLaneSheet.test.tsx`（订阅即打字机 · 思考增量平滑 · 老桌面降级 2s 且隐藏期暂停）；**待用户实测**：赛马进行中打开抽屉正文与思考应连续逐字流出、中途重开续流、思考收笔即收尾、已冲线 / 已停止泳道重开不闪旧流。

## 赛马缺失功能补全 M1–M3：边界止血 · 双端对等 · 未交付续命 / 换人回滚 / 宿主写锁 / 历史重赛（2026-11-26 追加，契约 693 / 694）

**用户诉求（同一回合内逐步拍板）**：先问「分析最近赛马模块的提交，一部分是修复 bug，感觉更大一部分是需求设计时没考虑好细节？该如何提升架构与门禁，如何把还没设计的部分先设计好」→ 逐条商量缺失功能细节 → 出交互与界面方案 → 三轮裁决（① 破坏性动作**二次原地确认**；② 介入坞三档 + 桌面文档附件可做；③ 未交付续命改用**轮内步进器**；**4 选 A**：同宿主并发走方案 A；**赛马先不做删除**，rail 已有隐藏能力）→ 「全部实施」。

### ① 判据：功能设计遗漏 / 能力留白（非纯代码 bug）

赛马主链（规划 → 交叉反驳 → 裁判融合 → 执行 → 独立审计 → 修复回环）早已跑通，但设计里的三段完全没落地：**M1 安全与边界**（`designate` 遇选手被剔除、运行中删宿主会话、破坏性动作确认节奏双端不一致、终态角色「未上场也冲线」）、**M2 双端剪刀差**（介入坞缺「打断重做」与桌面文档附件、手机看不到背景摘录与工作中反悔策略、桌面「调整角色」缺单角色聚焦、手机中断横幅没有「继续」）、**M3 四项产品能力**（未交付续命、换执行者双策略、宿主并发锁与同工作区写保护、本会话历史切换与一键复用重赛）。另外 `RaceCommandType` / 初审模式 / 产物种类 / 按钮顺序长期由 IPC、RPC、双端能力位各写一份 —— 属「同一份规格多处手抄」，是本模块反复出漂移 bug 的结构性根因。

实施过程中另有 12 轮独立只读对抗复审，共修掉 2 项 P0（角色预配置误杀主链、异步回退锁可被绕过）与多轮 P1（`runJudging` 预热窗代际漏判、`repairing` 换执行者跳过新执行者、`error.set` 漏登代际守卫、`busyStageSession` 未按活跃角色收窄导致死锁 / 重复 `resume` 打停健康阶段、手机端修订转圈死锁等）—— 这些属**纯实现缺陷**，按规则进 [bug-patterns](../bug-patterns/index.md)（BP-RACE-003 / BP-RACE-004），不在此处重复叙述。

### ② 规格单一真源与门禁（新建 `src/shared/raceSpec.ts`）

一张表当唯一真源：`RACE_COMMAND_SPECS`（命令类别 / 破坏性级别 / 双端确认模式 / 能力位）、`RACE_DESTRUCTIVE_CONFIRM_SPECS`、`RACE_PRE_JUDGE_MODE_SPECS`（`preJudgeModeHasRole` / `preJudgeModeAutoFinalizes`）、`RACE_ARTIFACT_SPECS` + `RACE_ARTIFACT_KIND_ORDER`、`RACE_ACTION_ORDER`（契约 687 三段序的机器可读版）；`RACE_CONFIRM_ARMED_TIMEOUT_MS = 3000` 统一武装节奏。

**G-RACE-1（新建 `test/parity/raceSpecParity.test.ts`）** 穷举对齐：AST 解析 `RaceCommandType` / `RacePreJudgeMode` / `RemoteRaceArtifactKind` ↔ 规格表 ↔ `IPC` + preload ↔ `RaceControlAppService` 方法（含 `assertCommandAllowed` 与 aborted 终态拒收）↔ `race.ipc.ts` 通道注册 ↔ `rpcRaceRoutes.ts` 路由与 `rpcRaceHandlers.ts` 实现 ↔ `resolveRaceSurfaceActions` 双端能力位与确认档；`RACE_ARTIFACT_SPECS` ↔ `RACE_ARTIFACT_KINDS` ↔ `readRaceArtifactBody`。

**G-RACE-2（`scripts/check-reuse.mjs` R8 扩展）**：禁 `src/main/remote/**` 直调 `buildRaceViewModel`（必须走 `RaceManager.remoteViewModel()`）、禁 UI 直调 `chatStore.cancelSession` 停角色、禁 UI 散写 `preJudgeMode` 字面判断。

**G-RACE-3/4**：`src/main/race/raceReducer.property.test.ts` 与 `src/shared/raceReducer.test.ts` 覆盖 No-Dead-End（任意非终态至少 1 个推进 / 恢复出口）、Mode-Role 隔离、Eliminated-Strategy 互斥、Review 全写禁令；`test/scenario/race.journey.test.ts` 扩到 J5–J19（`designate`+剔除、初审失败调参、`reopen` 续修、换人回滚、同宿主写期锁与并发写刹车、删宿主级联、远程逐帧零闪停、审前中断换执行者、并发 `resume` 互斥）。

### ③ M1 边界与安全

- **破坏性动作统一 3s 原地二段确认（新建 `src/shared-ui/hooks/useArmedConfirm.ts`）** —— 3s 武装、换目标复位、在途复位、键盘可达；桌面「中止整场 / 人工放行 / 重跑规划 / 单角色停止」与手机「重跑规划」由弹窗对齐为原地确认。确认策略档位来自 `raceCommandConfirmMode` 单一真源，双端不再各自判断。
- **单角色停止收口 `IPC.raceStopRole`** —— 桌面泳道头 / 角色卡（选手 / 裁判 / 执行 / 审计 / 初审）全部改调 `raceStore.stopRole(role)`，废弃直调 `chatStore.cancelSession(sid)`；`RaceLane` / `RaceView` 的本地 2000ms `graceBusy` 遮罩删除（由主进程 `settling` 投影接管，契约 689）。
- **`designate` 遇剔除闭环** —— 剔除的正是被指定选手时，原子清 `designateStrategy`、`preJudgeMode` 降为 `off`、记 `designateFallbackReason: 'eliminated'`；裁判选策略卡顶部出单行中性提示「赛前指定的选手 C 已被剔除，请手动选择采纳策略」；`parsePreJudgeRecommendation` 硬校验推荐策略必须在**在场未剔除**选手集合内（2 人赛却回 `adoptC` 一类幻觉一律判解析失败 → `preJudge.fallback` 走人工）；剔除按钮在被指定选手上时武装提示改为「确认剔除？将转为人工选策略」。
- **运行中删宿主会话的级联闸门** —— `src/shared/raceSelect.ts` 的 `summarizeHostRacesForDelete` 按 `active`（进行中）/ `interrupted`（已停摆、含 `stage !== 'done'` 的打断态）分组；双端 `hostRaceDeleteWarn.ts`（桌面 / 手机各一份薄封装，同一判据）生成警示文案；手机新建 `mobile/src/components/HostSessionDeleteConfirm.tsx` 二次确认「中止并删除」；主进程 `RaceManager.onSessionDeleted` 兜底：名下未 `done` 的赛马立即 `cancel` 收敛 `aborted`（杜绝孤儿赛马后台烧 token 或继续改工作区）。
- **终态角色三态** —— `done` 不再一律判「已冲线」：`finished`（本阶段有产物）/ `stopped`（建过会话但未交卷 = 已中止）/ `skipped`（从未建会话 = 未执行，卡片置灰且点击不开空抽屉）；判据单点落在 `src/shared/raceRoleState.ts` 的 `resolveTerminalRoleState`，经 `buildRaceRoleViewModelFields.terminalRoleState` 双端消费，文案桌面 `raceTerminalStopped` / `raceTerminalSkipped`、手机 `raceRoleTerminalStopped` / `raceRoleTerminalSkipped`（`RaceLane` 对 `skipped` 额外降透明度并禁用放大）。

### ④ M2 双端对等

- **介入坞三档（`src/shared-ui/hooks/useRaceInterventionController.ts`）** —— 原生 steer 引擎三档「立即插话 / 本轮后追加 / 打断并发送」、非 steer 引擎两档（默认 `after_turn`）；`steerNative` 变更自动裁剪到合法档；手机短词 `插话 / 本轮后 / 打断` 防 360px 折行，打断档描边切 `warn`（2026-12-02 起分段胶囊只出文字、三档各有专属图标改由 32px 圆形发送钮承载，见本文末「赛马介入坞底栏单行化」小节）；`interrupt` 档覆盖全 8 引擎（下沉编排器，非引擎能力）。
- **桌面介入坞文档附件** —— 补 `<Paperclip>` 文档按钮（复用 `useAttachmentDraftPipeline`），`race.ipc.ts` 改调 `apps.raceControl.steerRole` 并放开文档路径校验，与手机 `rpcRaceHandlers.raceSteer` 同一条主进程通道。
- **背景摘录回看** —— `RACE_ARTIFACT_KINDS` 新增 `'contextSeed'`（按需 `race.artifact` 拉全文），轻投影只发 `hasContextSeed` + `contextSeedCount`；手机产物区首行胶囊「背景摘录（N 条）」点开用既有 `RaceArtifactSheet` 只读查看。
- **手机工作中反悔策略** —— `canRevokeAdopt` 且裁判正在出方案时，`RaceDecisionCard` 出单行轻底工作条「已选策略：以 A 为准 · 重选策略」（绝不复播流式输出，严守契约 73）。
- **桌面单角色聚焦** —— `raceStore.openTune(focusRole)` 透传到 `RoleTuneDialog`（复用 `resolveTuneDialogRoles(race, overall, focusRole)`）：泳道头 / 审计卡头 ⚙ 只出该角色行；横幅与裁判台底栏出本环节全部可调角色；顶栏总控出全角色 + 环节归属徽标。
- **手机中断横幅补「继续」** —— `showHalted` 与 `showTuneStage` 解耦（只要停摆即展示），右侧并列「调整角色」（按 `showTuneStage` 显隐）与金色主按钮「继续」（`Play`，直调 `resumeRace`）。

### ⑤ M3-1 未交付续命（`reopen`）+ 修复轮次上限

- **状态机**：新增 `reopen` 命令，准入门 = `stage === 'done'` 且 `raceOutcome() === 'undelivered'`；`aborted` / `delivered` / `overridden` 仍是硬终态。
- **协议**：`RaceReopenOptions{ addRounds ∈ 1..10, builderConfig?, revertBuilderChanges? }` → 原子 `maxRepairRounds += addRounds`、清 `outcome` / `delivered`、写 `repairHistory` 台账、宿主结果卡切进行态、回 `repairing` 续跑（`applyRaceReopen`，`src/main/race/raceReopenSupport.ts`）。
- **界面**：桌面完成页审计卡操作栏「`[ − N + ]` 步进 + `↻ 追加 N 轮继续修复`（主）+ `⚙ 换执行者续修`（次）+ `人工放行`」，手机终态未交付区首行「紧凑步进器 + 金色主按钮」、次行无边框幽灵双按钮（`ReopenRoundStepper` / `ReopenActionBar` / `MobileReopenRoundStepper`）。步进默认 2 轮、范围 1–10、主按钮文案实时随动（零弹窗）。
- **配置**：`AppSettings.race.defaultMaxRepairRounds`（4 档 `2 / 3 / 5 / 8`，默认 5，`sanitizeRaceMaxRepairRounds` 兜底）；桌面 `SettingsRace` 与手机 `RaceSettingsPanel` 新增「执行与审计」分组 1 行；发令面板给轻量幽灵触发器「修复上限：N 轮 ▾」就地切换，并补齐手机 `RaceFireSheet` 的初审四档顺序（`off → suggest → designate → auto`）与 `suggest`/`auto` 下的初审角色行。

### ⑥ M3-2 换执行者「保留交接 vs 干净回滚重做」

- **摘要与回退**：`RaceBuilderChangeSummary{ fileCount, canRollback, unavailableReason }` + `sessionTouchedSummary`（零 git spawn 的同步汇总）与 `revertBuilderSessions`（按 `builderSessions` 逆序 `revert`，自动拍 `lastUndoSafety` 反悔快照，只撤回前任执行者动过的文件、不碰用户手改）；冲突 / 影子 git 拒用时回滚选项置灰并如实说明原因；多任回退中途遇冲突按 `safetyHash` 复原已改写文件与台账，不留半回退脏盘。
- **出现条件（平时 100% 隐藏）**：改的是 `builder` + 处于 `building` / `repairing`（或未交付续修）+ 真的换了引擎或模型（只改思考档不出现）+ 盘上有前任改动；判据 `resolveBuilderSwapRollbackState`（`src/shared/raceM3Ui.ts`），并允许「会话已摘除但改动仍在盘」时用**同一**新执行者直接重试回退（不逼换第三个模型）。
- **干净重做的提示词语义**：回退成功后清 `builderHandoff` 并按干净 `builderPrompt(finalPlan)` 重做（`cleanRedo`），与「纯 `userNotes` 补充指令」解耦 —— 不再向空白基线注入「保留前任已正确落实的改动」；手机端 `(N 文件)` 轻标原地展开清单（≤6 条 + 「等共 N 个文件」）。

### ⑦ M3-3 宿主并发锁（方案 A）+ 同工作区写保护 + 赛中切托管

- **同宿主硬门禁**：`RaceManager.create` 拒绝同一 `parentSessionId` 下第二场未终结赛马（`race_host_active_conflict`），前端 `RaceToggle` / `+` 菜单在有未终结场次时首项直接变「进入当前赛马」。
- **宿主输入框按阶段智能锁**：`planning` / `rebuttal` / `judging` 与停摆态放行；`building` / `repairing` / `auditing` 锁发送（按 `raceHostLockKey(raceId, stage)` 记本阶段一次性放行，切阶段或完结自动复位）；判据 `resolveEffectiveHostRaceLock` + `raceM3Ui.partitionHostRaces`，双端同一份。锁定提示 2026-12-08 已收口为输入卡内**单行灰字 +「本阶段放行」文字链** —— 原 warn 色块底 + 双药丸按钮 + 「→ 向执行者 / 审计员补充指令」直达 + 重复 placeholder / Toast 全部下线，见本文末「宿主写锁提示双端瘦身」小节。
- **跨对话同 `cwd` 两道闸**：发令面板目录行下柔和琥珀提示「同工作区另有 N 场未完成赛马：规划与裁判只读可并发，进入写盘执行或续修时会自动确认」（只比对**去路径化**的 `cwdGroupId` 指纹 —— `raceCwdGroupId` 64-bit 双哈希 + Windows 全路径小写归一，远程投影零明文路径）；进入写盘（`judging → building` / `reopen → repairing`）时同目录他场正在 `building`/`repairing`/`auditing`：人工点击走轻量确认条（推荐「等对方完成再定稿」），`auto` / `designate` 自动刹车停在待定稿并落横幅说明（错误码 `race_cwd_write_conflict`，显式放行走 `forceConcurrentWrite`）。
- **赛中切决策托管模式**：收进顶栏「整场总控」角色列表下方折叠区（`MidRacePreJudgeBar` / `MobileMidRacePreJudgeBar`），仅在 `planning` / `rebuttal` / `judging && !adopt` 出现；切 `suggest` / `auto` 时把 `preJudgeConfig` **随 `setPreJudgeMode` 原子落库再起跑**（不再前置 `updateRole('preJudge')` 撞 `raceCommandAllowed` → 手机 4009 / 桌面静默丢配置），切 `designate` 校验目标选手在场，切 `off` 时先让在飞初审 superseded 再回人工。

### ⑧ M3-4 历史切换与一键复用重赛

- **宿主对话内历史入口**（桌面 `ComposerRaceHistoryMenu` / 手机 `MobileRaceMenuRows`）：有未终结场次时首项变「进入当前赛马」；历史行带四态结果标签（`已交付 / 人工放行 / 未交付 / 已中止`，`resolveRaceHistoryOutcomeKey` 单源）；`[↻]` 一键复用阵容重赛仅在本对话无未终结场次时出现。
- **终态入口**：桌面 `RaceView` 顶栏在 `stage === 'done'` 且本对话无其他未终结赛马时给「复用配置重赛」；手机 `RacePage` 统计卡底部居中幽灵按钮。
- **克隆预填（`buildRaceCloneSource`）**：角色引擎 / 模型 / 思考档 / `agentPreset`、启用选手 C、`preJudgeMode` / `designateStrategy`（含指定选手附言 `designateComment`）/ `maxRepairRounds` 全预填；**任务描述默认留空**，输入框下方给「填入上次任务文案」胶囊；按 `availableDesignateStrategies` 过滤已剔除选手的策略。

### 验证与待用户实测

- `npm run typecheck`（node / web 含全链静态门禁 / mobile / tests 四段）exit 0；`arch-budget-guard`（新增越界 0）、`check-deps`（0 环）、`lint`、`verify:artifacts` 与 20 项静态门禁全绿；`npx electron-vite build` 与 `npm run build:mobile` 通过。
- 赛马定向集 **114 文件 / 1430 例全绿**（新增 `test/parity/raceSpecParity.test.ts`（G-RACE-1 六组穷举）、`src/shared/raceM3Ui.test.ts`、`src/shared/raceReducer.test.ts`、`src/main/race/raceJudgingSupport` 覆盖用例、`RaceOrchestrator.{preJudge,roleTune,repairLedger,rerunJudge,dropSession}`、`RoleTurnRunner`、`RaceManager.{settlingStatus,commandGate,context}`、`RaceRepository`、双端 `RaceM3Controls` / `RoleTuneDialog` / `RaceTuneSheet` / `RaceDecisionCard` / `RaceAuditCard` / `RaceLaneSheet` / `ComposerHostLock`、`test/raceStopRoleIpc.test.ts`、`src/main/engine/session/sessionChangeUndo.test.ts`、`race.journey` J5–J19）。按契约 417 **未跑全量**。
- **待用户实测**：① 未交付终态「追加 N 轮 / 换执行者续修」全链（含干净回退、冲突恢复、同模型重试回退）；② 赛中把初审从「关闭」切「全自动」并同时改初审模型，双端无报错且按新配置起跑；③ 宿主写盘期输入框锁定与「补充指令 / 临时解锁」，同工作区他场在跑时的发令提示与定稿确认；④ 本会话历史切换与一键复用重赛（任务框留空 + 一键填上次文案）；⑤ 手机端整链（介入坞三档、背景摘录回看、工作中重选策略、中断横幅「继续」）。

**行为口诀**：**「一份规格喂双端：命令、模式、产物、按钮序只许从 `raceSpec` 读；破坏性动作一律原地 3 秒武装；未交付才能续命 —— 续命要么干净重做、要么结构化交接，绝不带着半成品假装重来」**。

---

### 引擎默认模型 / 思考深度直读与写回语义收口（2026-11-30 追加）

用户要求「所有设置到选择引擎模型与思考深度之处，都要应用（引擎设置里的默认值）」。赛马三面（**设置默认 / 发令 / 赛中调参**，桌面 + 手机）全部改吃共享解析器 `@shared/engineTargetDefaults`（完整设计见 [04-364-engine-target-defaults.md](04-364-engine-target-defaults.md) 与契约 734）：

- **显示** —— 角色行的模型与思考深度直接回显「`settings.engineDefaults` → 目录默认 → 可选最高档」的有效值；删掉 `raceFollowEngineDefault` / `raceEffortDefaultMax` / `raceEngineDefault` / `raceEffortDefault` 四个哨兵选项与对应词典键（契约 206），**空档位模型直接显示「—」而不是「引擎默认」**。
- **写回三分（本次核心）** —— 设置面选回默认即归一为 `''`（`mergeRaceSettingsPatch` 的清除语义，由 `normalizeLinkedOverride(..., 'empty-string')` 统一出口）；发令 / 调参面物化为具体快照（`materializeTargetOverride`），角色配置不再存空值指望运行期再去读设置。
- **模型能力判据** —— 设置面与发令面统一取 `'clear-when-no-efforts'`：命中目录且 `efforts: []` 的模型清掉陈旧档位（此前设置面 `'keep'` 会显示旧幽灵档、发令时又被 `'fallback'` 清空，两边口径分裂）；**目录外 / 已隐藏的幽灵模型保留已存档位**（能力未知不等于无档位，避免仅因隐藏一个模型就丢掉 Cron/赛马里的原配置）。
- **手机端修正** —— `raceRoleModel.ts` 的 `deriveRaceRoleFieldState` / `buildRoleEngineSwitchPatch` / `buildRoleModelSwitchPatch` / `materializeRoleCatalogDefaults` 全部改吃 `engineTargetModel.ts` 的 `deriveEngineTargetModel`（一次查表出模型、档位、预设）；修正切引擎取 `efforts[0]` 最低档的旧缺陷；`materializeRoleCatalogDefaults` 不再因 `catalog` 为空整体早退（目录未到时先按 `engineDefaults` 物化）；档位文案统一走 `effortLabel`（`High` / `Max`），不再显示裸小写 slug。
- **桌面状态转移契约** —— `useEngineRoleSelection.applyConcreteRoleChange` 返回的**整对象**必须整体替换草稿：`RoleTuneDialog` 原先的浅合并 `patch()` 会把已 `delete` 的 `agentPreset` 又拼回去，导致未锁定执行者从「DSH 极简」切到 `codex` 再切回时模式静默变回极简。
- **验证与待实测** —— `RaceRoleRows.test.tsx` / `RoleTuneDialog.test.tsx` / `RaceSetup.piCatalog.test.tsx` / `SettingsRace.piCatalog.test.tsx` / `raceRoleModel.test.ts` / `SettingsPage.raceDefaults.test.tsx` / `RaceFireSheet.dsh.test.tsx` 均在 37 文件 / 446 例终态套件内全绿；`npm run typecheck` 四段 exit 0，按契约 417 未跑全量。**待用户实测**：① 设置→引擎给某引擎配默认模型 + 档位 → 赛马设置行、发令卡、调参弹窗都直接显示该值且无「跟随引擎默认 / 默认（最大档）」；② 选回默认后改引擎设置 → 角色随之生效；③ 未锁定执行者 `DSH(极简) → codex → DSH` 往返 → 模式回到「标准模式」而非沿用极简。

---

## 赛马介入坞底栏单行化与三档语义图标去重（2026-12-02 追加，契约 11 / 43 收口）

用户贴手机端截图报「赛马插话按钮换行了，不好，设计下」：泳道底部介入坞展开后工具栏折成两行（`[×]` 与 `[⚡ Send]` 掉到第二行），且同屏三枚闪电并排（模式胶囊 `⚡ Steer` / `⚡ Stop & Go` 与发送钮 `⚡ Send`）。

### ① 判据：功能设计遗漏（收口对齐，非纯代码 bug）

契约 11 已给移动端 Composer 底栏定了「严禁 `flex-wrap`、必须单行」的口径，但赛马介入坞是**第二个输入面**，2026-11-26 落地时只按「把控件塞进一行、放不下就换行」实现，从未核算窄屏预算：移动端底栏 5 组控件（图片 32 + 文件 32 + 三档胶囊 ≈160–216 + 收起 32 + 带文字发送钮 72–92）合计约 360–395px，而 360–390px 屏的输入卡内宽只有约 318–348px ⇒ `[×] [⚡ Send]` 必然掉到第二行，软键盘弹起时再白吃一行高度。同批还欠三处语义去重：三档胶囊与发送钮共用 `Zap`、发送钮文字（Queue / Interrupt）与左侧胶囊复读同一档位、底栏 `×` 与泳道头 `💬` 开关重复承担收起职责。桌面端同病更重（`Live steer | After turn | Interrupt & send` 之外再挂一枚 `Interrupt & send`），多泳道 / 开右栏即折行。

### ② 底栏改单行固定序（`mobile/src/components/RaceInterventionDock.tsx` / `src/renderer/src/components/race/RaceInterventionDock.tsx`）

- **布局**：`[data-race-steer-toolbar]` 去掉 `flex-wrap`，结构锁死为「幽灵图片 / 文件圆钮（`rounded-full`，去灰底去边框）→ `min-w-0 flex-1` 弹性空白 → 纯文字三档滑动分段胶囊（`shrink-0`）→ 32px 圆形发送钮」——收缩压力全部由弹性空白吸收，胶囊与发送钮恒不折行、也不被压缩。
- **桌面编码提示外移**：`attachmentsSaving`（「图片处理中，暂不可发送…」）从底栏内挪到输入区上方独立一行，避免编码期间把底栏撑宽挤行；移动端图片 / 文档草稿托盘保持在 `textarea` 下方、工具栏上方（不参与工具栏宽度计算）。
- **圆角同构**：输入卡外层统一 `rounded-modal`（24px），与主输入框 / SideChat 分支输入框一致（此前移动端 `rounded-2xl`、桌面端 `rounded-xl`）。

### ③ 三档图标单一出口 `ModeGlyph`

- `steer` = `CornerDownRight`（↳ 即时注入）、`after_turn` = `Clock`（◷ 本轮后）、`interrupt` 独占 `Zap`（⚡，保留 `--warn` 警示色）；收起态引导条的模式微标复用同一出口（10px）。
- **分段胶囊只出文字**（桌面全称、手机短词），语义图标与提交动词统一由圆形发送钮承担：`aria-label` 随档切「发送 / 排队发送 / 打断发送」，底色随档切品牌金 / 琥珀 `--warn`，提交中态换 `BrandSpinner`(14px)。
- **收起职责唯一**：只留泳道头 `💬` 开关与贴底触发条（`data-race-steer-dock-trigger`），底栏不再挂第二枚 `×`。

### ④ 验证与待用户实测

- 定向 `npx vitest run mobile/src/components/RaceLaneSheet.test.tsx src/renderer/src/components/race/RaceLane.test.tsx test/conformance/rails.conformance.test.ts mobile/src/pages/SessionPage.raceM3.test.tsx src/renderer/src/components/race/RaceM3Controls.test.tsx src/shared-ui/hooks/useRaceInterventionController.test.tsx` → **6 文件 / 101 例全绿**。
- 新增回归锚点（双端同构）：`[data-race-steer-toolbar]` 的 `className` **不含 `flex-wrap`**、底栏内**不存在** `aria-label="收起输入框"` 的第二枚按钮、`[data-race-steer-submit]` 为 `rounded-full` 且随三档切出 `svg.lucide-corner-down-right` / `svg.lucide-clock` / `svg.lucide-zap` 与对应 `aria-label`。
- `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；`npm run lint` 通过（基线外无新增）；按契约 417 **未跑全量**。
- **待用户实测**：手机端赛马运行中（执行 / 审计阶段）打开「执行过程」抽屉 → 展开介入坞并唤起软键盘 → 底栏严格单行、发送钮不掉行；切三档时胶囊滑块与发送钮图标同步切换；桌面泳道窄栏 / 开右栏展开介入坞同观感。

**行为口诀**：**「第二个输入面也得按单行预算设计 —— 放不下就减控件，不许换行；一枚闪电只代表一档，模式归胶囊、动词归发送钮、收起归泳道头」**。

---

## 宿主写锁提示双端瘦身：单行灰字 + 「本阶段放行」文字链，跨端介入跳转链整链下线（2026-12-08 追加，契约 694 收口）

**用户诉求**：贴手机端赛马进行中的输入框截图问「赛马里不能输入的那一块好丑，怎么设计」。

### ① 判据：功能设计遗漏收口（三处叠加，非纯代码 bug）

M3-3 宿主写锁（2026-11-26）只规划了「锁 + 直达 + 放行」三件事，从未规划它们在窄屏输入卡里怎么共存：ⓐ **同一状态表达三次** —— 锁条长句「赛马「执行」正在操作工作区，已暂停宿主直接发送防写盘冲突」+ 输入框 placeholder 再写一遍「写盘中… 请点上方补充指令或临时解锁」（`rows=1` 直接溢出）+ 发送被拦的 Toast 第三遍；ⓑ **视觉重量错配** —— 约 100px 内塞进 warn 色块底 + 实心主按钮 + 描边按钮 + 灰字四级，`flex-wrap` 在 360px 必折 2–3 行，锁出现 / 消失时整卡高度跳变、消息流贴底抖动（手机锁条在卡片内、桌面在卡片外，双端结构还不一致）；ⓒ **入口位置错** —— 「→ 向执行者 / 审计员补充指令」是赛马页泳道已有的能力（契约 422 / 687），却把跨端跳转入口塞进宿主输入区，写盘期让宿主直接补指令本就易撞并发。

### ② 决策（三轮问询，逐项拍板）

① 视觉选「单行灰字 + 文字链」（无底色无边框不换行，右侧只留文字链）；② 锁定态输入框**保持禁用**（行为零变更、回归面最小）；③ 移除输入区「补充指令」入口；④ 追问「跨端跳转管线已无调用方是否一并删除」→ 选「一并删除」，孤儿状态与副作用整链下线。

### ③ 改法

- **锁条双端同构瘦身**（`src/renderer/src/components/race/RaceM3Controls.tsx` 的 `HostRaceLockBanner` / `mobile/src/components/RaceM3Controls.tsx` 的 `MobileHostRaceLockBanner`）—— 去色块底与边框、去实心主按钮与描边按钮，收敛为 `flex items-center` 单行：`Lock` 12px + `min-w-0 flex-1 truncate` 灰字（`text-ink-soft` / `--ink-soft`）+ `shrink-0` 下划线文字链「本阶段放行」（`text-accent` / `--accent`，手机点击带 `haptics.impact('light')`）；组件 props 只剩 `onUnlockOnce`（阶段名不再进锁条）。
- **文案与词典收敛** —— `raceHostLockBanner` 改「赛马写盘中 · 宿主发送已暂停」（en `Race is writing files · host send paused`）、`raceHostLockUnlockOnce` 改「本阶段放行」（en `Allow this stage`）；删除 `raceHostLockGoBuilder` / `raceHostLockGoAuditor` / `raceHostLockPlaceholder` / `raceHostLockSendToast`（双端 `zh` / `en` / `types` 同批），手机端只为 placeholder 服务的 `mobileRaceStageLabelKey` + `STAGE_LABEL_KEY` 一并删除。
- **输入区不再复读状态** —— 桌面 `composerPlaceholderText` 去掉 `hostLocked` / `hostLockStageLabel` 分支（`Composer.tsx` 不再算阶段标签）；手机 `SessionComposerFooter` 的 textarea placeholder 去掉锁分支；手机 `SessionPage` 删掉 `guardedSend` 包装与 `raceHostLockSendToast` —— 锁定期 textarea 与两个发送钮均已 `disabled`，该 Toast 分支 UI 不可达，且桌面端本就没有这条 Toast，删后双端同构。
- **跨端介入跳转链整链下线** —— 桌面 `raceStore.openRaceIntervention` / `interventionFocus` 与 `RaceView` 审计卡 / 执行段两处 `nonce` 自动展开副作用；手机 `remoteStore.requestRaceIntervention` / `pendingRaceIntervention` / `clearPendingRaceIntervention`、`RacePage` 的消费 effect 与 `laneAutoIntervention`、`RaceLaneSheet.autoOpenIntervention`。赛马页泳道内 💬 人工补充指令（引擎 steer 通道，契约 422 / 687）**不受影响**。
- **状态机零变更** —— `resolveEffectiveHostRaceLock` / `raceHostLockKey` / `hostLockUnlockedKeys` 与双端 store 的 `unlockRaceHostOnce` 原样保留：按 `raceId:stage` 记本阶段一次性放行、切阶段或完结自动复锁。

### ④ 验证与待实测

- `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；定向 `npx vitest run` **4 文件 / 18 例全绿**（`src/renderer/src/components/race/ComposerHostLock.test.tsx`、桌面与手机 `RaceM3Controls.test.tsx`、`mobile/src/pages/SessionPage.raceM3.test.tsx`：锁条文案含「宿主发送已暂停」且**不含**「补充指令」、锁条内**只有 1 个按钮**且文案为「本阶段放行」、锁定期 textarea placeholder 不含「写盘」、放行后恢复输入与发送、切 `auditing` 自动复锁）。
- 全仓 grep 十三项零命中（`src` + `mobile`）：`raceHostLockPlaceholder` / `raceHostLockSendToast` / `raceHostLockGoBuilder` / `raceHostLockGoAuditor` / `mobileRaceStageLabelKey` / `pendingRaceIntervention` / `requestRaceIntervention` / `clearPendingRaceIntervention` / `interventionFocus` / `openRaceIntervention` / `laneAutoIntervention` / `autoOpenIntervention` / `guardedSend`。
- 按契约 417 **未跑全量**。**待用户实测**：双端在赛马 `building` / `repairing` / `auditing` 期间，宿主输入卡内只应剩单行灰字「赛马写盘中 · 宿主发送已暂停」+「本阶段放行」文字链（无补充指令按钮、输入框 placeholder 不重复锁文案）；点文字链后本阶段可发送，切阶段自动重新上锁。

**行为口诀**：**「一个锁定状态在输入区只说一次 —— 一行灰字 + 一个放行链，别用色块和双药丸解释第三遍；跨端跳转入口归赛马页，输入区只管打字」**。

---

## 移动端赛马产物抽屉多段弹性收缩与正文顶缘羽化（2026-12-08 追加，契约 106 / 791 收口）

**用户诉求**：贴手机端赛马产物抽屉截图报「final plan v1，planA 那行 tag，在下面正文滚动后，tag 底部都没有边距，像被截断了似的」。

### ① 判据：功能设计遗漏（多段抽屉只按「单滚动区」规划，非纯代码 bug）

产物抽屉（`RaceArtifactSheet`）自建立起是「顶栏 + 产物 Tab 行 + 正文 + 引用栏」四段堆叠，但纵向几何只按「正文一个滚动区」规划：正文用 `max-h-[72vh]` 硬上限，四段都没有声明 flex 收缩语义。`Sheet dock` 卡片本身是 `flex max-h-[82vh] flex-col`，而带 `overflow-x-auto` 的 Tab 行按 CSS 规范 `min-height` 退化为 0 —— 长正文叠加底部安全区把总高顶过 82vh 时，被优先压扁的正是 Tab 行：Electron 离屏实测（390×844）`45.25px → 25.55px`，上下 `py-2` 各 8px 被完全挤掉、标签胶囊底缘被裁切。同批还欠一处规范收口：契约 106 的「滚动容器顶部动态羽化遮罩」只列了 `HomePage` / `SessionPage` / `SideChatOverlay` 三个容器，大抽屉正文区从未纳入 ⇒ 正文滚到 Tab 行下方时字头与标签底边硬切。

### ② 改法（`mobile/src/components/RaceArtifactSheet.tsx`）

- **固定段不参与压缩** —— 顶栏、`data-testid="race-artifact-tabs"` Tab 行与底部引用栏统一 `shrink-0`；Tab 行内边距 `py-2` 改 `pt-2 pb-3`（上 8px / 下 12px），给下方正文滚动留呼吸。
- **正文接管剩余高度** —— 滚动区由 `max-h-[72vh] overflow-y-auto` 改为 `min-h-0 flex-1 overflow-y-auto overscroll-contain`，`px-5 pt-4 pb-8` 与「首标题不贴顶栏」的 `pt-4` 口径不变（契约 255），滚动穿透被隔离。
- **顶缘羽化与复位** —— 新增 `scrollRef` + `hasScrolledTop`：`scrollTop > 2` 时挂 `linear-gradient(to bottom, transparent 0px, #000 24px, #000 100%)` 双轨 `WebkitMaskImage` / `maskImage`，滚回顶部自动撤除；`raceId:kind` 变化（切产物）时归零 `scrollTop` 并撤遮罩；关闭（`kind = null`）离场动画期间**不跳顶**，保留原滚动位置不闪空白。

### ③ 验证与待用户实测

- 回归锚点 `mobile/src/components/RaceArtifactSheet.test.tsx` 新增 2 例（文件 16 例全绿）：①头 / Tab 行 / 尾均含 `shrink-0`、Tab 行含 `pb-3`、正文含 `min-h-0 flex-1` 且**不含** `max-h-[72vh]`；②滚动超 2px 挂 24px 遮罩、回顶撤除、切 Tab 归零复位、关闭离场保持 `scrollTop`（两例在临时回退修复后均稳定判红，契约 203）。
- 定向 `npx vitest run mobile/src/components/RaceArtifactSheet.test.tsx mobile/src/pages/RacePage.test.tsx mobile/src/components/RaceStatusPill.render.test.tsx` → **3 文件 / 88 例全绿**；`typecheck:mobile` / `typecheck:node` / `typecheck:tests` 与 web `tsc` exit 0，`hooks-guard` / `mobile-guard` / `arch-budget-guard` / `ui-guard` 通过；按契约 417 **未跑全量**。
- Electron 离屏实测（390×844，真实 mobile Tailwind 产物）：修复后 Tab 行恒 `45.25px`（`pb-3` 12px 完整保留），`scrollTop=24` 时半截首行在 24px 羽化区平滑过渡；短正文时卡片自适应收缩（`276.98px`）不撑满 82vh。
- **待用户实测**：手机端打开含多个产物（Final plan v1 / Plan A / Plan B…）且正文较长的赛马产物抽屉 → Tab 行上下留白均匀、底缘不被裁切；上滑长正文时首行在 Tab 行下方柔和渐隐；滚回顶部与切换产物时视图复位。

**行为口诀**：**「抽屉里的固定段先声明 shrink-0，再把剩余高度交给正文 —— 多段抽屉不许用 max-h 抢兄弟的位置；正文滚到 Tab 底下必须有羽化过渡」**。

---

## 赛马 rail 隐藏联动宿主赛马徽标（左侧对话菜单 / 手机首页对话卡）（2026-12-08 追加，契约 567 延伸 / 793）

**用户诉求**：用户提出「赛马 rail 点了隐藏，左侧对话菜单、手机首页对话卡里的赛马图标也应该跟着隐藏」。

### ① 判据：功能设计遗漏（同一隐藏交互只规划了 rail 本身，非纯代码 bug）

2026-11-15 的赛马行条隐藏（契约 567）只规划了「rail 自己退场 + 签名变化自动复活」，漏了同一场赛马在其他入口的徽标联动：桌面左侧对话菜单 `SessionRow` 的 `<RaceHorse />` 与手机首页对话卡 `SessionCard` 的 `🏇` 都只读 `hostRace.hasRace`，rail 隐藏后徽标仍常驻，形成「rail 已藏、徽标还在」的同一状态两处不一致。属「同一交互多条入口只规划了其中一条」的设计遗漏。

### ② 改法

- **共享判定（`src/shared/raceViewModel.ts`）** —— 新增 `isHostRaceBadgeDismissed(races, sessionId, dismissedSignature, latestRaceId)`：优先取宿主当前活跃 rail 目标（`activeRaceViewModelForSession(list, sessionId, { includeDeliveredWithPlan: true })`）比对 `noticeSignature`；无活跃 rail 目标时仅在 `parentSessionId === sessionId` 条件下回退 `latestRaceId`；命中判定复用 `isRaceViewModelDismissed`，不另写第二份签名逻辑。`scripts/check-reuse.mjs` 的 R1 复用防重清单登记 `isHostRaceBadgeDismissed`。
- **桌面左侧对话菜单（`src/renderer/src/components/sidebar/SessionRow.tsx`）** —— `useRaceRailDismissed(meta.id)` 订阅同端 `cs.raceRailDismissed`；`useRaceStore` 布尔 selector 调 `isHostRaceBadgeDismissed(s.races, meta.id, dismissedRaceSig, hostRace.latestId)` 得 `raceBadgeDismissed`；`hasRace = hostRace.hasRace && !raceBadgeDismissed` 只控制 `<RaceHorse />` 徽标与 prompt Tip，不改变 `raceActive`（行尾进行态指示）、归档闸门与排序信号。
- **手机首页对话卡（`mobile/src/components/SessionCard.tsx`）** —— 同构：`useRaceRailDismissed(session.id)` + `useRemoteStore` 布尔 selector 调 `isHostRaceBadgeDismissed(s.raceViewModels, session.id, dismissedRaceSig, hostRace.latestId)`；`hasRace` 只控制 `🏇` 徽标，`raceActive` / 运行转轮 / 归档闸门不变。
- **恢复语义** —— 隐藏签名来自 `raceNoticeSignature`（阶段 + 状态 + `updatedAt`）：阶段推进 / 报错 / 新开赛马 / 撤销隐藏都会改变或清空签名，徽标自动恢复；`done + hasFinalPlan` 场景 rail 可展开，隐藏后徽标同样收起、撤销恢复。

### ③ 验证与待实测

- 回归锚点：新增 `src/renderer/src/components/Sidebar.raceDismiss.test.tsx`（2 例）与 `mobile/src/components/SessionCard.raceDismiss.test.tsx`（2 例），`src/shared/raceViewModel.test.ts` 补 `isHostRaceBadgeDismissed` 4 例（空签名 / 空列表、活跃 rail 目标匹配与推进、多场优先级与跨宿主回退、无活跃回退 `latestRaceId`）。
- 定向 `npx vitest run` **9 文件 / 87 例全绿**（含 `Sidebar.rowActions` / `Sidebar.archiveGate` / `SessionCard.homeRefine` / `SessionCard.bgBadge` / 双端 `RaceStatusPill.render`）；`npm run typecheck` 的 node / web（含全链静态门禁）/ tests exit 0；`typecheck:mobile` 增量缓存报 `src/main/app/sessionDispatch.ts` 缺导出（并发会话在途改动，非本对话文件），移动端非增量 `tsc --noEmit -p mobile/tsconfig.json --incremental false` exit 0；`check-reuse --selftest` 通过；改动文件 `oxlint` 0 error（`SessionCard.tsx` 2 条既有未使用参数 warning 与本次无关）；`scope:check` 通过；按契约 417 **未跑全量**。
- **待用户实测**：① 桌面端在赛马 rail 点隐藏 → 左侧该对话行赛马徽标同步消失（行尾转轮仍在、其它对话徽标不受影响），撤销或赛马推进后恢复；② 手机端左滑隐藏赛马 rail 并落盘 → 返回首页该对话卡 `🏇` 同步隐藏（运行转轮仍在），撤销 / 阶段推进 / 新赛马后恢复。

**行为口诀**：**「rail 藏了，宿主徽标也得跟着藏 —— 同一场赛马在哪个入口都只该露一次；只收徽标，不动进行态与归档闸门」**。

---

> [← 返回总览](../index.md)
