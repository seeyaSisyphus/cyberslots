# 4.26 kimi KAP（REST+WS 单通道；历史 ACP 降级已退役，2026-07-31）
- **当前通道与选路（2026-11-08 核对）**：kimi 只保留 KAP 单通道 —— `kimi web` 拉起的 kap-server（Fastify REST `/api/v1` + WebSocket 事件流），由 `KapServerHost` 单例托管；历史 ACP 降级通道已退役（`KimiAdapter.ts` 不存在，`SessionManager` 单 KAP 选路，`SessionMeta.kimiChannel` 已废弃）。KAP 会话不在回合中热切通道，全部能力面以当前 server 实际版本为准（见下方 2026-11-08 基准化收口与「升级时必查清单」）。
- **KapServerHost（单例宝室，`src/main/engine/kimi/KapServerHost.ts`）**：全部 kimi KAP 会话共享一个 server（kap-server 本身即一 server 多 session）。**发现优先于 spawn**：先扫实例注册表 `<KIMI_CODE_HOME>/server/instances/*.json`（pid 存活）+ 读 `<home>/server.token` + `GET /api/v1/healthz` 双确认，用户自己跑的 `kimi web` 直接复用（external，绝不杀）；无活实例才 spawn `kimi web --no-open --log-level error`，解析 stdout 就绪行 `Kimi server: <url>#token=…`（剥 ANSI 色码后正则提 origin+token，fragment 缺失时兑底读 server.token）；home 变化时换代重启；app 退出树杀自有子进程（external 不杀）；`detectKap()` 同步静态探测（installed/version/running，不 spawn）供启动检测 + engineConfigs 快照复用
- **启动能力检测**：app whenReady 后 `kapHost.detectAtStartup()`（只发现不拉起；有活实例时做一次 healthz 确认，入缓存 + 日志）；server spawn 延到首个 kimi KAP 会话按需；kimi 快照 `KimiConfigSnapshot.kap`（KapDetection）接入现有 `engineConfigsGet` 能力检测面
- **会话能力快照（UI 门控单一真源）**：`SessionManager.startRuntime` 按 adapter 可选方法存在性算 `SessionMeta.capabilities = {goal, steer, fork, compact, swarm}`，经 `session.meta` patch 推给渲染层——**同一引擎不同通道能力不同**（kimi KAP 有 goal/steer/swarm，ACP 降级会话没有），所以挂会话而非引擎 id；UI 控件（goal/swarm 按钮、token 展示）按能力快照显隐，未启动过时按引擎 id 兑底（goal 则 codex 兑底）
- **KimiKapAdapter 全能力面**（`src/main/engine/kimi/KimiKapAdapter.ts`，约 48 种 KAP 事件→ EngineEvent）：
  - **Goal**（原生）：写路径 = `POST profile.agent_config.goal_objective/goal_control`（已核实：prompts 路由不消费 goal 字段，profile 才是写路径；agent-core-v2 的 IAgentGoalService.createGoal/pause/resume/cancel），clear→cancel；状态由 `goal.updated` 事件 + `GET /sessions/{id}/goal` 推拉，GoalBar 无空窗；**active goal 期间 30s 周期轮询快照（2026-08-25 补齐，与 §4.4 计时锚点台账同源收口）** —— agent-core-v2 的 `IAgentGoalService.accountTokenUsage()` 只更新内部账本、不 emit `goal.updated`，WS 推送仅在创建/暂停恢复/回合边界/完成四类生命周期点触发，首回合内 `tokensUsed/wallClockMs` 不外发、GoalBar 一直停在创建时的 0；适配器 `startGoalPoll`/`stopGoalPoll`（`GOAL_POLL_INTERVAL_MS = 30_000`，`KimiKapAdapter.ts:62`）在 `emitGoal` 收到 active 快照时启动定时拉取、paused/blocked/complete/clear/dispose 全部路径 `stopGoalPoll` 收尾，服务端 `wallClockMs` 是实时计算、拉一次时间与 token 都新鲜；goal continuation 自发续跑回合补全生命周期（bgTurn，stopReason=background）
  - **Steer**（原生）：排队 prompt + `prompts:steer` 并入活跃回合
  - **Fork**（原生）：`POST /sessions/{id}:fork` → 新会话 id（引擎侧真分支，不再历史回放）
  - **Compact**（原生）：`POST /sessions/{id}:compact` + compaction.started/completed/blocked/cancelled 四态合成回合（展示压缩前后 tokens）；自动压缩（autoCompactRatio）走同一链路
  - **Plan 模式**：`setPlanMode(true)` → profile `plan_mode`（与 `permission_mode` 正交，权限档仅记账不动）；`agent.status.updated.planMode` 反向热同步
  - **权限档启动锚定与回声防降级（2026-08-03 落地，2026-08-12 核对补档）**：启动 `refreshStatus()` 读到的 manual 不再吞掉客户端默认 YOLO——start 按 `opts.permissionMode` 主动写 KAP profile（旧/恢复会话也生效）；`desiredMode` 为客户端权威档，引擎 status 回声与期望矛盾时 `syncModeFromEngine` 重新断言并锚住 UI，不顺从 manual 降级；失败记 log + compatAudit
  - **真实 usage**：`turn.step.completed` 逐 API 调用累计（input/output/cached/apiCalls），**不再字符估算**；MessageItem 对 kimi KAP 会话照常显 token（仅 ACP 降级会话 approx 隐藏）；**用量页/赛马统计已纳入 KAP（2026-08-12）**，仅 ACP approx 排除，见 §4.16
  - **独立 thinking**：`thinking.delta` 事件（不再从正文二次切分）；effort 逐回合 body.thinking 下发
  - **模型/权限**：`GET /models` 目录 + profile 热切；permission_mode manual/auto/yolo 与 cyberslots default/auto/yolo 双向映射（plan 走独立 setPlanMode）
  - **审批/模型提问**：`work_changed`/`agent.status.updated` 的 awaiting_approval phase → 重发 `subscribe_v2` 触发 pending 回放 → 扁平 `interaction` 帧出 permission.request；审批卡含「本会话总是允许」（scope=session）
  - **Cancel / 中止（2026-08-12，设计遗漏收口）**：① `cancel()` 先取消挂起审批（`answerPermission(undefined)` → `{decision:'cancelled'}` 提交，UI 卡按「已取消」收掉），再发 abort——避免「abort 已发、引擎仍在等审批」导致回合迟迟不收尾；② **prompt id 空窗补发**：POST prompts 在途、prompt id 未返回时点停止 → 先用会话级 `POST /sessions/{id}:abort` 兜底 + `cancelRequested` 记账，`prompt()` 收到 `prompt_id` 后 `flushPendingCancel()` 补发 prompt 级 `:abort`（每回合开头重置记账，防上回合残留误 abort 下个正常回合；skill 激活回合无 prompt id 保持会话级 abort）；③ bgTurn/compactTurn（goal 续跑 / 压缩等自发回合）走会话级 abort
  - **斜杠命令**：KAP 的 prompts 路由不解析斜杠（与 ACP 不同）——prompt() 拦截：`/compact`→原生 compact；`/<skill>` 命中会话 skill 目录→`POST /skills/{name}:activate`（skill_activation 自发回合，无 prompt id，用 engineTurnId 对齐等待）；未命中→原文交模型；启动时 `GET /sessions/{id}/skills` → commands.update（含内置 BUILTIN_SKILLS）恢复斜杠菜单
  - **计划面板**：TodoList 工具的 `display.kind==='todo_list'` → plan.update（done→completed 状态映射，与 ACP planFromDisplayBlock 同源），其 tool.result 不出孤儿卡
  - **工具卡投影**：结构化 ToolInputDisplay（command/file_io/diff/search/url_fetch/agent_call/skill_call/plan_review/goal_start）→ 标题/diff/locations；审批标题按 kind 摘要而非 [object Object]
  - **WS 可靠性**：bearer 子协议 `kimi-code.bearer.<token>` 鉴权；seq/epoch 游标；volatile/durable 区分；断线指数退避重连 + 重连后在途 prompt 对账（防回合永久悬挂）；resync_required 对齐游标刷状态（消息流靠本地持久化，不靠重放）
  - REST 信封解包 `{code,msg,data}`（code 0 = 成功）；事件黑名单未知类型入 compatAudit
- **原生 swarm_mode（⚡ 唯一保留的 Swarm 面，2026-09-13 收口）**：Composer 的 ⚡SwarmToggle **只在 kimi KAP 会话渲染**（`capabilities.swarm` 门控；其余引擎无原生面不渲染该项）——点击走会话级原生开关（`setSwarm` → profile.agent_config.swarm_mode → IAgentSwarmService.enter('manual')/exit），状态由 `swarm.update` 事件驱动（`agent.status.updated.swarmMode` 回声，含引擎自发退出 auto-exit 与他端/旧版状态变化；**2.3.2+ 只能由用户手动开启，模型不能自行调用 AgentSwarm 进入**）；发送时不叠加任何提示词前缀（**swarmBoost 软引导已整体废除**，子代理派发交由模型按任务自主决策）；窄屏收进 `+` 菜单（`swarmCapable` prop 由 Composer 传入 AddMenu，2026-09-12 收纳阶梯保持）；链路 EngineAdapter.setSwarm? → SessionManager.setSwarm → IPC `session:set-swarm`
- **子代理/Swarm 可视化**（TUI 并行网格的桌面等价物）：`subagent.spawned` → 每个子代理一张任务卡（swarmIndex 编号 + 名称 + 描述，复用 omp 子代理 progress 卡机制）；子代理自身事件流（assistant/thinking delta、工具调用）按 agentId 路由到各自卡内进度行（300ms 节流、终态强刷不丢尾行）；completed/failed 收卡带 resultSummary/error；suspended 显「已挂起」；**子代理 token 并入回合统计**（逐步 usage + 完成 usage，swarm 开销不隐身）——**防双计（2026-08-12）**：逐步 `turn.step.completed` usage 每步 `usageSteps` 自增，终态 cumulative 只在 `usageSteps===0`（未走逐步）时并入，两路都推也不重复加；**终态累计 usage 不含调用次数，故只走终态路径的子代理 token 能算上、请求次数补不回**（无法从累计值反推，不编造）

- **前台子代理卡归并到父 Agent 工具调用卡（2026-08-15 落地，对齐 kimi-code TUI 官方语义）：**协议 `SubagentSpawnedEvent.parentToolCallId`（D:/demo/kimi-code/packages/protocol/src/events.ts:794，字段含义「发起本子代理的工具调用 id」）直指上层 Agent 工具调用，且时序保证 `tool.call.started → spawned → completed → tool.result`（D:/demo/kimi-code/packages/agent-core-v2/src/agent/tools/agent/agentTool.ts:351 spawned 在执行启动时同步发出）。此前适配器未消费 parentToolCallId，同一子代理被两条事件路径各开一张卡——主 agent 的 Agent 工具调用卡（标题「子代理 <agent_name>」走普通工具卡通道，由 tool.result 收尾填报告全文）+ subagent.spawned/completed 生命周期卡（标题「<name> · <description>」走 subagent:<agentId> key），两条流互不知道对方、toolCallId 不同、内容相同、状态成对，渲染层无从去重——属「子代理卡归属只按工具事件规划、未按『子代理 = 父 Agent 工具调用 + 子代理生命周期双事件流合一卡』规划」的功能设计补齐（kimi-code TUI 走同源 ID 关联，D:/demo/kimi-code/apps/kimi-code/src/tui/controllers/subagent-event-handler.ts:27,79-89 直读 parentToolCallId 定位父工具卡复用）。修法：KimiKapAdapter 新增 agentToolCalls 在途表（tool.call.started 命中 display.kind===agent_call 时登记、tool.result 注销）；subagent.spawned 命中在途表且同时满足 ①前台 ②非 swarm 成员 ③非嵌套（父调用在另一子代理内部，主时间线无卡可锚） ④确有 agent_call 工具卡可归并 时，卡视图直接锚到父工具卡——tool.upsert 变成纯标题升级（「子代理 explore」→「explore · 调查 deepseek-harness 功能」），后续进度行、终态摘要、tool.result 全文报告自然落在同一张卡上、不再需要任何去重逻辑；保留独立卡的边界（均有注释 + 测试锚定，确保语义不退化）：① 后台子代理——tool.result 先于 subagent.completed 返 task 回执卡已完结，子代理仍长跑（KAP 后台任务账本），收编会复活已完结卡；② swarm 成员——N 个子代理共享同一 parentToolCallId（AgentSwarm 工具调用一次性起多子代理），仍需各自一卡 + 父卡保留聚合 XML 全文结果；③ 嵌套子代理——父 Agent 调用在另一子代理内部，主时间线无父工具卡可锚；④ 旧引擎无 parentToolCallId——自动回落此前行为不回归（spawned payload 不含此字段则跳过归并，按原路径独立开卡）。改动 = src/main/engine/kimi/KimiKapAdapter.ts（agentToolCalls 在途表 + onSubagentLifecycle 归并判定分支 + SubagentView 小节头注释更新）+ src/main/engine/kimi/KimiKapAdapter.test.ts（5 例：前台归并 / 并行双 Agent / 后台 / swarm / 嵌套+旧引擎）。验证：该文件 16/16 通过；全量 55 文件 644 测试通过；npm run typecheck 双配置通过。
- **附件真上传**：非图片附件经 `POST /api/v1/files`（multipart 字段名 file）拿 FileMeta{id,name,media_type,size} → file 内容块进模型附件通道；上传/读取失败自动退化为路径附注（兑底不丢信息）
- **附件配额制装配（2026-08-18 落地，全引擎唯一传输层单点瓶颈收口）**：KAP 是全引擎**唯一**走 HTTP JSON body 的通道（`prompts` 路由 + kap-server fastify 默认 `bodyLimit: 1MiB`），图片 base64 内联 + 多图累积 + 超长正文叠加三类负载都曾把整回合 50001 拒收 —— 属「KAP 通道附件传输层只按内联规划、未按『字节进 JSON body 有硬上限』规划」的设计遗漏（设计时把 KAP 当成 kimi ACP 的升级，没注意到底层从 stdio JSON-RPC 换成了 HTTP）。本轮补齐 KAP 通道的「配额制附件装配」功能：**① `buildContent` 配额制（`KimiKapAdapter.ts:1684`）**——`KAP_INLINE_BUDGET = 900 * 1024`（给 1MiB 上限留头 room）、`BLOCK_OVERHEAD = 160`（JSON 块封装开销）、`inlineCost = ⌈(bytes × 4/3)⌉ + BLOCK_OVERHEAD`（base64 膨胀比）；`remaining = budget − 已用正文 − 已用图片块`，小图照常内联，超额自动改走 `POST /files` multipart 上传拿 `FileMeta.id`，prompt 里只带 `{type:'image', source:{kind:'file', file_id}}` 引用（几十字节）；**服务端同源管线** ——` `resolvePromptMediaFiles` 对 file 引用与内联 base64 走**同一** `compressImageForModel` 管线（同模型限额、同原件留存），**模型收到的像素与内联完全一致、零精度损失**（这是 KAP 修复后能仍走「服务端压缩」的关键——上传走的是 `kind:'file'`，服务端收到的是 file_id 自己取，跟内联 base64 走同一管线）。**② 多图累积记账** ——body 预算是整条，第一张内联占满后第二条起自动转上传，body 总长恒 ≤ 1MiB。**③ 上传失败兜底** ——try/catch + `compatAudit.record('kimi','rejected-method','kap files upload',…)`，回退 `[附件] path` 附注不丢信息。**④ 超长正文 spill 到临时文件**（`spillOversizedText`）——粘贴大段日志也会撑爆：`bytes > budget` 时整段正文落 `%TEMP%/cyberslots-kap-payloads/prompt-<ts>-<uuid8>.txt`，正文换成「请先用读取文件工具完整阅读 X」读取指引（kimi 文件工具支持绝对路径 + 10MB 分页），信息零损失；落盘失败按原文发，让服务端错误如实暴露。**⑤ payload 目录惰性清扫** ——`payloadSwept` 每实例一次 fire-and-forget 清 7 天前的旧文件（文件名内嵌时间戳）。**⑥ steer 排队消息复用 `buildContent`，一并修复**。**顺带修了 `logger.ts:148` 潜伏 bug** ——`record()` 把 `logDir()` 求值移进 try 块；非 electron 环境（单测）`logDir()` 会抛，原来「日志自身故障绝不外抛」的契约被自身求值破坏，本次单测正是被它绊倒才暴露。**设计哲学**：KAP 的 `{kind:'file', file_id}` 引用与 codex 的 `{type:'localImage', path}`（`CodexAdapter.ts:434`）、opencode 的 `{type:'file', url:'file://…'}`（`OpencodeAdapter.ts:319+`）**本质同源** ——「字节不进 JSON、引用先行、服务端自取」是已经走过的两个引擎的设计范式，KAP 这次补齐到同一范式。其它引擎对比：kimi ACP / claude / omp 走 stdio stream-json 传输层无 body 上限；antigravity 只发路径文本。多图/大图场景下**全引擎再无传输层单点故障**。**端到端配额数学**：1MiB JSON body 上限 − 约 30KB 文本余量 = 单图最大内联约 900KB；累计到 5 张 200KB 图 ≈ 1MB 配额正好耗尽，第 6 张起自动转上传，与实测踩坑曲线吻合。**单测**（`src/main/engine/kimi/KimiKapAdapter.test.ts`，6 例与 buildContent 同区块）：小图内联 base64 不走上传 / 单张大图超配额走 `/files` 引用 + `kind:'file'` / 多图累积预算第一张内联第二张转上传 / 大图上传失败退化为路径附注 / 非图片附件照常走 `/files` file 块 / 超长正文落盘临时文件 + 指引含路径且文件内容完整还原。**端到端验证**：`KimiKapAdapter.test.ts` 11→25 例全过（含本轮 6 个新增回归）、全量 55 文件 617 测试通过、`npm run typecheck` 双配置零错误。改动 = `src/main/engine/kimi/KimiKapAdapter.ts`（`buildContent` 配额制 + `spillOversizedText` + `sweepPayloadDir` + 函数头注释扩写）+ `src/main/log/logger.ts`（`record()` `logDir()` 求值 try 兜底）+ `src/main/engine/kimi/KimiKapAdapter.test.ts`（6 例新回归）。**本轮未支持/做不到**：图片像素压缩（不属于 KAP 协议层，引擎侧 `compressImageForModel` 已做）；多文件 >50MB（multipart 上限，理论上不存在——文件工具自己读更合适）；kimi ACP 通道无此问题（stdio 无 body 上限）
- **文档附件原生通道（2026-08-16，详见 §4.38）**：KAP 对 `.pdf/.doc/.docx/.xls/.xlsx` 声明 `nativeDocumentExtensions`，默认走原生上传，不再本地重复抽文本；可通过设置 → 工具 → 文档附件把整个通道或某个模型覆盖为 `extract`；原生发送失败负缓存会自动改本地提取
- **多问题逐问全量回答**：一个 question 下发的 1-4 个子问题按序逐张出卡（多问时标题带 (n/N) 进度），每答一问即出下一张，全部答完**一次性合并 POST**（KAP 协议要求整体提交）；multi_select 以 multi 形态提交（UI 单选取一项），跳过/关闭→skipped；**回上一题（2026-08-12）**：第 2 题起卡头「← 上一题」按 `__back__` 应答 → 收掉当前卡、flow 挂起、同一 requestId 重出前一题卡（多选勾选保留），改答后再继续推进，最终合并 POST 以最后一次答案为准（详见 §4.3 提问卡）
- **plan_review / goal_start 富确认卡**：`permission.request` 事件与 permission/ask_user 消息新增 `body` 字段，PermissionSheet 两类卡都加卡内滚动正文区；`displayBody()` 按 display kind 生成正文：plan_review→计划全文（退出计划评审前看完整计划再批）、goal_start→objective+完成判据、长/多行命令全文；短内容不出正文区。**plan_review 的 1–3 个方案选项与 `selected_label` 回传见下方 2026-10-27 对接收口**
- **opencode goal 不支持显式提示**：opencode 核心无 goal API（仅第三方插件）——goal 图标对 opencode 会话照常展示，点击弹瞬态「引擎不支持原生 Goal」提示（2.6s 自消）而非隐藏（产品要求：显式告知）
- **后台派发回执改写与独立子代理活跃保活（2026-09-12，详见 §4.156）**：后台派发的 `tool.result` 改写为本地化短文案（如 `已在后台运行，完成后自动汇报 — 任务描述`）并打上 `receipt: true`，UI 展开摘要标签正名为「派发回执」；派生的 `subagent:<id>` 独立执行卡打上 `background: true`，回合结束（`turn.ended`）不提前收敛，真实终态恒由 `subagent.completed` 驱动；内置 `isError` 校验防派发失败误标
- **后台任务等待卡具名化映射（2026-09-12，详见 §4.156）**：通过 `bgTaskNames` 映射（`background.task.started` 事件 TaskInfo.description + 回执 `description:` 字段 + 发起卡命令行回退三路互补登记），在 `tool.call.started` 动态拦截 `Waiting up to Ns for task <id>` 正则并改写为 `等待后台任务：{name}` / `Waiting for background task: {name}`，彻底消除长串随机 hash 裸 ID 带来的视觉噪音
- **本轮未支持/做不到**：旧 ACP 会话无损迁 KAP（v1/v2 会话存储不互通，只能历史重放式迁移）· ACP 降级会话的 goal/steer/swarm（ACP 协议面无此方法）· kimi 原生多根工作区（引擎无多根概念，维持 contextSeed 注入）· 原生 undo（`:undo` 与现有影子快照回退体系语义需缝合，后排）· KAP 独有的终端流/文件 watch/后台任务/transcript 导出
- **稳定性提醒**：kap-server 是 private 包、版本 0.1.0、WS 协议刚经 v2 breaking change，**无对外稳定承诺**——kimi CLI 升级可能破协议，靠 ACP 兜底 + 兼容审计监控；全部字段按 kimi-code 源码逐项核实。**2026-10-27 已用真实 KAP 2.3.0 完成 plan_review 两方案回合联调**；2.3.1+ 锁展示名与 main 未发版 plan 语义仍待对应版本实测（见下方 2026-10-27 对接收口）
- 实现：`src/main/engine/kimi/KapServerHost.ts`（server 生命周期 + detectKap）/ `KimiKapAdapter.ts`（REST+WS+事件映射）；`SessionManager.ts`（工厂选路 + capabilities 快照 + setSwarm）；`shared/types.ts`（SessionCapabilities/kimiChannel/KapDetection/swarm.update 事件/permission body/AppSettings.kimiPreferKap）；`engineConfigs.ts`（kimi 快照 kap 字段）；`index.ts`（启动检测 + 停机）；IPC `session:set-swarm`；渲染层 `chatStore`（setSwarm/swarm.update/能力门控）/ `Composer`（SwarmToggle 分流 + goal 能力门控）/ `PermissionSheet`（富正文区）/ `MessageItem`（token 展示门控）；新增依赖 `ws`（Electron 主进程无全局 WebSocket）；i18n `goalUnsupported`/`swarmNativeTag`

## 2026-10-20 对接收口（KAP 目录元数据 / 等待态自动注入 / 实测事件漂移）

> 上游 kimi-code 2.2.0（2026-10-14）与 main HEAD 对账后，CyberSlots 侧按「引擎已把能力递到手上」补齐。协议面本身无破坏点（kap-server 路由表快照与事件字面量集合在 2.0.0→HEAD 零变化），改动集中在消费面；处理集以**实测 wire** 为准，不按 `events-zod` 类型联合推导。

- **`GET /api/v1/models` 结构化目录（功能设计遗漏补齐）**：此前只取 `items[].model` 一个字段，展示名 / 思考档位 / 上下文窗口全丢。现由 `KapServerHost.fetchModelCatalog()` 统一拉取并解析 `display_name` / `max_context_size` / `capabilities` / `support_efforts` / `default_effort` / `upgrade`（snake_case → camelCase），server 级缓存 60s、换代（`reset`）作废、响应代次守卫（在途响应不得写进新代次缓存）。`@shared/kimiEfforts.ts` 成为档位值域唯一合成口径（`always_thinking` 无 `off` 行、合成不足两档不出控件、默认档不在值域取中位），config.toml 与 KAP 目录共用，杜绝两侧值域分叉。
- **桌面消费**：`models.update` 新增 `catalog` 载荷（适配器唯一出口 `emitModels`，`available` 与 `catalog` 同帧下发；空表视为无更新以保留旧表）；`chatStore` 落 `ui[sessionId].models.catalog`；`resolveEffectiveEffort` 目录优先、config 别名表回落（含真正决定下发值的 `sendPromptTo` 与切模型重校验）；`contextWindowForModel` 与 `modelDisplayLabel` 接入。**展示名语义**：引擎 `display_name` 是 `displayName ?? name ?? id` —— 用户写了 `display_name` 的别名直接用；用户没写时引擎回落到上游模型 id，此时保留用户别名（否则「Kimi K3」会显示成「kimi-k3-1」），判据 = 展示名是否等于该别名的 `model` 键。
- **移动端同构（契约 260）**：`SessionManager.kimiCatalog()` 复用同一份 server 缓存，`rpcHandler` 水合时一次调用同时取展示名与档位；labels 投影套用与桌面同一条 alias guard，避免双端同 id 不同名。
- **`upgrade` 迁移元数据**：已解析进 `KimiCatalogModel.upgrade`；**kimi-code 2.3.0（2026-10-21）起正式下发**，UI 接线与 `retired_default` 消费见 2026-10-22 对接收口 §B.5。
- **等待态 / 塔会话自动注入（功能设计遗漏补齐）**：对齐上游 TUI `canSteerQueueIntoRunningTurn` —— 引擎确在跑（`running` / `awaiting`）、会话能力面 `steer === true`、非投递在途 / 回退 / `sending`、本会话队列为空，且「后台任务存活 `bgPending.alive > 0`（主 agent 可能卡在 `WaitFor`，单次上限 90s）」或「塔模式开启」时，输入直接 `steer` 进当前回合而不是排队。按钮同位切换为折返箭头 +「注入当前回合」文案；引擎拒绝或异常时降级入队并如实提示。
- **注入内容保真**：`steerLive` 空闲降级分支与 `steerQueued` 同口径直发附件与选区；注入请求携带 `displayText`（选区信封只随请求下发，不得落成用户气泡与权威消息库正文）；降级入队同样带全附件与选区。
- **NotifyUser 兜底（不开启实验面）**：上游 `NotifyUser` 中途进度默认关，但 `kimi web` 的 kap-server 硬编码声明 `update_panel` 能力，嵌入宿主无法拒收。适配器把该工具卡正名为「`title` 作卡头、`message` 作正文」的进度卡（不落裸入参 JSON），并用 `notifyToolCalls` 守卫结果帧（引擎输出恒为固定回执样板，不得覆盖正文）。**不建专门进度面板 UI**，flag 保持关闭。
- **实测事件漂移收口**：以本机 `compat-audit.jsonl`（10-11→10-16，91 条 unknown-event）为真源 —— 11 个实测名字进白名单（`context.spliced` / `prompt.started` / `prompt.queued` / `turn.steer` / `task.notified` / `agent.created` / `agent.disposed` / `permission.approval.*` / `event.approval.resolved` / `event.question.answered`），并补反向自检用例（未知事件必须落审计）。`subagent.cancelled` 纳入生命周期终态（映射 `canceled`；此前漏收会让卡永远 `in_progress`）。
- **交互推送直达**：`event.approval.requested` / `event.question.requested` 载荷与 REST 列表项同形，直接出卡（提问复用 `adoptQuestion` 幂等去重），比「`work_changed` → 拉列表」快一拍；分派必须先于子代理流路由，否则子代理发起的审批 / 提问会被 `onSubagentStream` 静默吞掉。`agent.status.updated.phase.approval` 只有 `{approvalId, toolCallId}`，仅作「有审批在等」的信号触发全量拉取，不拿它出卡。
- **失效开关清理**：`KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL` 已随上游 0.42.0 删除（全包零读取点），spawn env 不再写入；「跟随主模型」只靠最小合法形态 PATCH + 回读对账（`degradedReason`）如实上报残留（契约 334）。
- **验证**：定向 8 套件 **144 例全绿**（`src/main/engine/kimi` + `kimiEfforts` + `effort` + `steerLive` + `steerOnWait` + `modelCatalogs`）；`npm run typecheck`（node / web / mobile + 全门禁）通过；真机探针（本机 kimi CLI 2.1.1）实拉 `/api/v1/models` 得 9 条目录，`display_name` / 档位 / 窗口解析与 wire 一致；契约 203 变异自检逐项验证可红；未跑全量（契约 417）。
- **未做 / 边界**：`event.approval.resolved` / `event.question.answered` 仅白名单不渲染（跨宿主作答的卡片消解仍未接线，属既有缺口）；`retired_default` 已消费（系统公告，见 2026-10-22 对接收口 §B.5）；`WaitFor` 上限 90s 与塔打断语义以引擎为准，本端只做输入分流。

## 2026-10-22 对接收口（kimi-code 2.3.0 / 10-16→10-22，18 commits）

> 同步：`engines/kimi-code` 已从 `8fcd3326e`（2026-10-16，2.2.0）快进到 `44cdf8f40`（2026-10-22，2.3.0），18 个提交；kap-server 0.2.5。**协议面结论：事件类型字面量零增删**（`events-zod.ts` 只新增 `session.occupied` / `session.stale` 两个错误码字符串），路由表新增 `POST /sessions/{id}:reload`、`POST /sessions/{id}:takeover`、`POST /sessions/{id}/rating`、`POST /client_configs`。真正的破坏点在**同一会话多客户端并发写**与**空闲会话生命周期**，不是字段改名；现有适配器不会编译期坏，但会在多客户端 / 长空闲 / 模型目录刷新三类场景静默或半静默退化。
>
> **落地状态（2026-10-22 实施，2026-10-23 定稿）**：P0-1 / P0-3 与 B.4 / B.5 已落地，A.1 的「建议」按实施期核实结果收窄（`runSkill` / `goal resume` 不重试）。改动面 = `KimiKapAdapter.ts`（`KapApiError` + `apiRetry` + `emitApiError` + `__global__` 分发 + `takeover/reload/restoreSession`）、`KapServerHost.ts`（`fetchModelCatalog(force)`）、`SessionManager.ts`（三方法 + 取消归档时 restore）、`EngineAdapter.ts`、`src/main/ipc.ts` / `preload/index.ts` / `shared/ipc.ts`（`session:takeover` / `session:reload`）、`MessageItem.tsx` + `i18n/domains/engine.ts`（ErrorCard 接管/重载入口）。
> - **① 结构化错误与退避**：`api()` 非 0 信封与「HTTP 200 + 非 JSON」一律抛 `KapApiError{code,msg,method,path,httpStatus,requestId,details}`；`details` 只对 40931/40932 透出（kap-server `PUBLIC_DETAIL_CODES`），`holderLabel()` 优先拼上游 `clientDisplayName`（2.3.1+），缺省时回落 pid/hostname/clientIdentity/startedAt，**token 永不出 UI**。`apiRetry` 的 1s/2s/4s 仅用于 **prompt / compact / fork**；`skill :activate`（`recordActivation` 先落 `SkillActivated` 再 submit，重试会重复激活标记）与 `goal resume`（服务端先应用生命周期再抛 40931，重试会重放 `GoalUpdate`）**刻意不重试**；40932 一律不重试。
> - **② 用户可见错误**：`emitApiError` 把 40931 → `code:'session-occupied'`（文案含 holder 标签与「确认对方已退出可接管」）、40932 → `code:'session-stale'`（「请重载后重试」）；prompt / runSkill / compact / fork / controlGoal 的 catch 统一走它。启动 `setModel` / `setMode` / `setPlanMode` 失败与 `reassertMode` 失败（60s 节流）改为 `system.notice`，不再只写 compatAudit。
> - **③ 接管 / 重载 / 恢复**：`takeoverSession()` 有在途回合时本地拒绝（服务端无 liveness 检查，直接 unlink 锁）；`reloadSession()` 40901 原样上抛由调用方排队；`restoreSession()` 供本地取消归档时让引擎侧会话重新可见。三者成功后都清 `terminatedByEngine` 闩锁。链路 EngineAdapter → SessionManager → IPC `session:takeover` / `session:reload` → preload → ErrorCard（40931 二次确认「确认接管」+ 风险文案，40932「重载会话」）。
> - **④ 全局事件**：`onWsMessage` 先分流 `session_id === '__global__'`（独立 journal），**不推进 `lastSeq`/`epoch`、不喂看门狗、不动后台账本与 active/bgTurn**；`onGlobalEvent` 按类型分发：catalog → `refreshCatalog(true)` + `emitModels` + `retired_default` 公告（当前模型命中 `from` 时提示「将退役 / 已切换」，绝不自动 setModel）；config → 合并窗口内 `changedFields`（并集）后按需强制刷目录 + `refreshStatus`（技能域变更一并 `refreshSkills`）；plugin → `refreshSkills`；archive/delete 命中目标会话 → 终态收口。1s 尾部去抖，payload 按类型合并（`changedFields` 并集、`retired_default` 跨帧保留），不做「latest wins」丢弃。
> - **⑤ 终态收口**：引擎侧归档/删除时收掉子代理卡、审批/提问卡、GoalBar、后台台账（`bg.rollback()`）、塔/swarm 状态，解挂 active/bg/compact 等待并广播 idle（`detail: session-archived|session-deleted`），`onWsMessage` / `onEvent` / `surfaceApproval` / `adoptQuestion` 全部加终态守卫；`start` / `takeover` / `reload` / `restore` 重置闩锁，本地取消归档后事件流恢复。
> - **⑥ 目录刷新**：`KapServerHost.fetchModelCatalog(force = false)` 绕过 60s TTL；force 撞上在途请求时**先等旧请求落地再发新请求**（避免拿到变更前数据），非 force 复用 single-flight；代次守卫保留。
> - **⑦ 验证**：定向 `KimiKapAdapter.test.ts` **126 例** + `KapServerHost.test.ts` **15 例** + `MessageItem.errorCard.test.tsx` **14 例** = **155 例全绿**；`typecheck:node` / web `tsc` 通过；契约 203 变异自检（关掉 40931 退避 → 重试用例红；关掉 `__global__` 分支 → 全局事件用例红）。
> - **未做 / 边界**：P0-2 idle reclaim 集成回归（需 `KIMI_CODE_SESSION_IDLE_RECLAIM_MS` 真机环境）、P1-6 危险守卫设置开关、P1-7 插件技能限定名回归、`upgrade` 迁移徽标 UI（数据层已解析，未出选择器）；外部删除只做终态收口，**不做**本地会话删除簿记（cron / 归档联动仍只在本地入口）；`takeover` 跨主机场景无 liveness 校验，必须用户确认。

### 2.3.0 功能面速览（`[KAP]` = 与嵌入对接直接相关；`[TUI]` = 只影响官方 TUI/Web；`[引擎]` = 引擎行为/性能）

- `[KAP]` 多客户端会话占用提示：同会话第二个客户端发送时 TUI 弹「重试 / 取消」，或先重载他端更新再重发；kap-server 映射 `40931 SESSION_OCCUPIED` / `40932 SESSION_STALE`。
- `[KAP]` 会话锁接管 `POST /sessions/{id}:takeover`；会话重载 `POST /sessions/{id}:reload`（重读 config/插件/技能/子代理，主 agent 收到外部变更提醒）。
- `[KAP]` 空闲会话 30 分钟回收（web/desktop，`KIMI_CODE_SESSION_IDLE_RECLAIM_MS`，透明 resume）。
- `[KAP]` 默认工作区 `~/KimiCode/Default`（无项目聊天；`POST /sessions` 支持 `default_workspace: true`，`GET /workspaces` 带 `is_default`）。
- `[KAP]` 模型迁移元数据 `upgrade { model, migration_markdown, retirement_at }` 正式下发；`event.model_catalog.changed.retired_default`；TUI `/provider refresh`。
- `[KAP]` `[permission] dangerous_command_guard = false` 现在关闭全部内置守卫确认策略（危险命令 / 敏感文件 / git 控制路径）。
- `[KAP]` 插件技能改为限定名 `<pluginId>:<skillName>`，裸名不再可调用；插件名允许大写、点分段、`@` 后缀。
- `[TUI]` 有历史时切模型弹四选一确认（新会话 / 压缩继续 / 直接继续 / 取消），由云配置 `model_switch_confirm` 控制；会话评分规则共享到 CLI/server，新增 `disable_feedback_survey` 配置。
- `[TUI]` 首回合后自动生成会话标题；流式 thinking 可展开；footer git 状态读取不再阻塞；overflow 预览行完整显示；`/compact` 忙时入队；todo 提醒 5 步；Gemini 4 修复等。
- `[引擎]` 跨进程会话锁（含僵尸锁回收 / 接管）、大会话 resume 提速、transcript turn ordinal 对齐 wire id + `wedged` 标记、后台任务通知折行修复、subagent 工具描述按可用性对齐。
- `[引擎]` hooks 改为在 session cwd 执行；新增 `SessionEnd`（`exit`/`archive`）与 `SessionHeartbeat`（60s）；MCP `[mcp] default_deferred`；remote control 单次传输上限 10 MiB → 100 MiB。
- `[构建]` TypeScript 7（native compiler），tsdown 0.23.1；与 CyberSlots 运行时无关。

### A. P0：先接，否则用户可见故障

**1. 跨进程会话占用锁（40931 / 40932）**

- 上游 `agent-core-v2` 为每个 session 加 `{KIMI_CODE_HOME}/locks/sessions/{id}.lock`，写路径（prompt / compact / undo / cron / delete / fork / archive / append flush）持锁；锁在会话空闲后约 3s 释放，进程退出释放；`KIMI_CODE_SESSION_LOCK=0` 可整体关闭（不建议）。
- 冲突语义：`40931 SESSION_OCCUPIED` = 另一个 Kimi Code 进程正在写；错误**信封顶层** `details.holder` 带 `pid/hostname/clientIdentity/startedAt`（`data` 恒为 null；holder 在锁文件不可读 / 已消失时**可缺省**；`token` 字段存在但不得进 UI）。`40932 SESSION_STALE` = 本进程读到的 wire 已被别的客户端改过，`details` 只有 `{sessionId}`；服务端对 prompt / skill activate / compact 会**自动 close+resume 并重试一次**，只有 undo 仍返回 40932。
- 新增 `POST /api/v1/sessions/{id}:takeover`，仅用于「确认另一个进程已退出、锁是残留」时；若对方仍在跑，接管会让两边历史交错，UI 必须二次确认。
- **CyberSlots 现状（已改）**：`KimiKapAdapter.api()` 原先把非 0 code 一律抛普通 `Error`，只保留字符串；`prompt()` / `runSkill()` / `compact()` / `setModel()` / `setMode()` / `setPlanMode()` / `setGoal()` / `fork()` 都走它。本轮已改为 `KapApiError`（code/details/method/path）并按上节落地；`fork()` 的 40931 不再静默返回 null。启动时 `setModel` / `setMode` 失败现在会 emit `system.notice`（不只 compatAudit）。
- **建议（已按核实结果落地，A.1 原文按此收窄）**：① `api()` 抛结构化 `KapApiError { code, msg, details, method, path }`；② 40931 退避重试**只给 prompt / compact / fork**（1s / 2s / 4s 覆盖 3s 锁释放窗口）；`skill :activate` 与 `goal resume` **不重试**（前者会重复 `SkillActivated`，后者会重放 goal 生命周期），40932 不重试；③ profile 写路径（setModel / setMode / setPlanMode / setSwarm / setTower）不持会话锁、**不会**返回 40931，无需特殊分支；只有 goal resume 起续跑回合会 40931，原样上抛；④ `takeoverSession()`（`POST :takeover`）+ ErrorCard 二次确认入口，文案明确「仅在确认另一个 Kimi Code 进程已退出时」；⑤ 40932 统一提示「会话已被其他客户端更新，请重载后重试」，prompt 路径依赖服务端自动重试，profile 路径由用户触发 `:reload`；⑥ 启动 setModel / setMode / setPlanMode 的失败 emit `system.notice`（不只 compatAudit）。
- **验收**：两个 `kimi web` / TUI 进程同时打开同一 session；A 跑长回合时 B 发消息 → B 显示占用卡而非「未知错误」；A 回合结束后 B 重试成功；A 进程被 kill 后 B 可 takeover 并继续；B 的会话事件不因 40932 reload 重复或错乱。

**2. 空闲会话回收（默认 30 分钟）**

- `kap-server` 新增 `SessionIdleReaper`（`packages/kap-server/src/services/sessionIdleReaper.ts`），默认 `30 * 60 * 1000`，每 60s 扫一次；`KIMI_CODE_SESSION_IDLE_RECLAIM_MS=0` 关闭；会话在下次访问时透明 resume，状态不丢。`SessionEnd` hook 在 idle unload 时不触发；`SessionHeartbeat` 在 unload 期间暂停。
- **CyberSlots 现状**：适配器 WS 订阅在 idle reclaim 后仍保持；服务端 `detachSession` 保留 targets，下一次 prompt 时 `reattachSession`，理论上透明。但没有实测 / 回归；如果 resume 与 WS reattach 的时序有缝，会出现「首条消息丢 turn.started」的旧型卡死（适配器已有 reconcile 兜底，但会慢 15s）。
- **建议**：① 不改默认（30min 省内存）；② 加一条集成回归：把 `KIMI_CODE_SESSION_IDLE_RECLAIM_MS` 设 1s，等回收后发 prompt，断言 turn.started / turn.ended 与 usage 正常；③ 若产品要求「会话常驻」，在 `KapServerHost.spawn` 的 env 里显式设 `KIMI_CODE_SESSION_IDLE_RECLAIM_MS=0`，并在设置页标注内存代价；外部 adopt 的 `kimi web` 不受本端控制。

**3. `:reload` 与 `:takeover` 两个新动作**

- `POST /sessions/{id}:reload`：重读 config.toml / 插件 / 技能 / 子代理目录，close+resume，主 agent 会收到 AGENTS.md / 技能 / 子代理变更提醒；活动回合中返回 40901。
- **建议**：CyberSlots 在「设置变更 / 安装插件 / 编辑 AGENTS.md / 手动刷新」时优先调用 `:reload`，替代杀 server 或重建会话；调用前确认 `main_turn_active === false`，40901 时排队到回合结束。`takeover` 见上。

### B. P1：能力已递到手上，建议本轮接线

**4. 全局 WS 事件目前被适配器整体丢弃（模型目录 / 配置 / 插件变更）**

- 上游 `SessionEventBroadcaster` 的 global 事件（`event.model_catalog.changed`、`event.config.changed`、`event.plugin.changed`、`event.session.archived/deleted`、`event.workspace.*`）信封 `session_id = '__global__'`（`GLOBAL_SESSION_ID`）。`KimiKapAdapter.onWsMessage()` 原先只认 `msg.session_id === this.sessionId`，所以这些帧在 `onEvent` 之前就被 return；本轮已加 `__global__` 分支（不更新会话游标、不喂 watchdog），`KNOWN_IGNORED_EVENTS` 同名条目已移除。
- **影响**：① 用户在 `kimi web` / TUI 里 `/provider refresh` 或后台 catalog 刷新后，CyberSlots 的模型选择器不会更新；② `retired_default` 不会提示；③ config / plugin / skill 变更不会热刷新；④ 外部 archive / delete 不会通知，UI 可能停在无事件会话。
- **落地（本轮已接）**：`onWsMessage` 最先分流 `__global__`（独立 journal），**不更新会话游标、不喂 turnWatchdog、不动后台账本与 active/bgTurn**；`onGlobalEvent` 按 type 分发：catalog → `refreshCatalog(true)` + `emitModels(curModel)` + `retired_default` 公告；config → 合并窗口内 `changedFields` 并集后按需强制刷目录 + `refreshStatus`（技能域变更一并 `refreshSkills`）；plugin → `refreshSkills`；archive/delete 且 payload.sessionId 匹配 → 终态收口。1s 尾部去抖且按类型合并 payload（`retired_default` 跨帧保留，不用 latest wins）。`event.workspace.*` / `event.capability.changed` / `event.config.warning` / `event.di.unit_changed` 明确无动作、不进 unknown-event 审计；其余类型落 `kap-global:*` 兼容审计。
- **验收**：伪造 `{type:'event.model_catalog.changed', session_id:'__global__', seq:1, payload:{...}}`，断言 catalog 刷新且 `lastSeq` 不变；`event.session.archived` 匹配当前会话时 UI 有提示。

**5. `upgrade` / `retired_default` 正式发布**

- 2.3.0 起 `GET /models` 的 `upgrade { model, migration_markdown, retirement_at }` 已正式下发（此前只在未发布 HEAD）；`event.model_catalog.changed.retired_default { from, to, from_display_name }` 也随 catalog 刷新出现。
- **CyberSlots 现状**：`KimiCatalogModel.upgrade` 已解析（`KapServerHost.ts`），`src/shared/types.ts` 注释已同步为「2.3.0 起正式下发」；`retired_default` **已消费**（catalog 变更时按 `from / to / from_display_name` 出 `system.notice`，当前模型命中 `from` 才提示、绝不自动 setModel）；**`upgrade` 徽标 UI 未做**（数据已到手，模型选择器未展示）。
- **建议（② 未做，③ 已落地）**：① 模型选择器对带 `upgrade` 的模型显示「将退役 / 建议迁移到 X」徽标，点开显示 `migrationMarkdown`；② `retired_default` 到达时如果当前会话模型正是 `from`，出系统公告并刷新 `curModel`；③ 不自动替用户切模型（避免上下文错配），只提示。

**6. 危险命令守卫开关语义扩展（升级清单第 1 条）**

- 2.3.0 `[permission] dangerous_command_guard = false` 现在关闭**全部**内置守卫确认策略：危险命令、敏感文件（`.env` / `id_rsa`）、git 控制路径；不只是 dangerous-command。默认仍 `true`；env `KIMI_CODE_DANGEROUS_COMMAND_GUARD=false` 同义。
- 策略链顺序未变：`dangerous-command-ask` 仍在 `yolo-mode-approve` / `session-approval-history` 之前；yolo 对 dangerous 仍 ask，auto 整条跳过（但禁用 AskUserQuestion）。所以「YOLO 仍弹 rm -rf」的结论**继续成立**。
- **建议**：① 更新 `04-26` 第 1 条「用户可选应对」：关掉开关现在会连敏感文件 / git 控制路径一起关，安全代价更大；② 如果产品决定给用户开关，只在**自有 server** 的 spawn env 写 `KIMI_CODE_DANGEROUS_COMMAND_GUARD=false`，外部 adopt 的 `kimi web` 不生效；默认保持开启；③ 设置页文案必须写明「关闭后危险命令 / 敏感文件 / git 控制路径都不再确认」。

**7. 插件技能限定名**

- 2.3.0 起插件技能以 `<pluginId>:<skillName>` 注册；裸名不再可调用；插件名允许大写、点分段、`@` 后缀。
- **CyberSlots 现状**：`refreshSkills()` 用服务端返回的 `name` 建拦截表，`prompt()` 的正则已允许 `:`，`runSkill()` 用 `encodeURIComponent`，理论上已兼容；但 UI 的斜杠菜单 / 命令面板若按 `name` 截断或去前缀，可能显示不全。
- **建议**：加一条回归：`/<pluginId>:<skillName>` 能命中 `:activate`，裸名回落普通 prompt；确认命令菜单显示限定名且可搜索。

### C. P2/P3：了解即可，按产品需要

- **默认工作区**：`POST /sessions` 新增 `default_workspace: true`（与 `workspace_id` / `metadata.cwd` 互斥），路径 `~/KimiCode/Default`（从 Documents 迁来），`GET /workspaces` 带 `is_default`。CyberSlots 始终传 cwd，不受影响；若做「无项目新对话」可直接用；若列工作区，过滤 `is_default` 避免把默认工作区当项目。
- **会话评分 / `disable_feedback_survey`**：评分规则移到 `config.toml`，新增 `POST /sessions/{id}/rating`；CyberSlots 不调用就不弹。若嵌入 server 不想有评分，可在自有 home 的 config 写 `disable_feedback_survey = true`，不要改用户全局配置。
- **模型切换确认**：TUI 在「有历史时切模型」弹四选一（新会话 / 压缩继续 / 直接继续 / 取消），由云配置 `model_switch_confirm` 控制；CyberSlots 若要同款，可 `POST /client_configs {name:'model_switch_confirm'}` 取规则。纯产品对齐，不是协议必需。
- **MCP `default_deferred`**：`[mcp] default_deferred = true` 在 experimental tool-select 开启时让所有 MCP 工具按需加载，单 server 可 `deferred:false` 退出。CyberSlots 目前 KAP 不注入 MCP，用户自配很多 MCP 时可提示。
- **Hooks**：`PreToolUse` / `Stop` 等改为在 session cwd 执行；新增 `SessionEnd`（`exit` / `archive`）与 `SessionHeartbeat`（60s）；idle unload 不触发 SessionEnd、heartbeat 暂停。CyberSlots 不用 hooks，了解即可。
- **Transcript**：`wedged` 可选字段 + turn ordinal 对齐 wire id；CyberSlots 不读 `/transcript`，不影响。
- **大 session resume 性能**：冷启动更快，正向收益。
- **Remote control 100MiB / TypeScript 7 / TUI 功能**（自动标题、流式 thinking 展开、footer git 非阻塞等）：与 KAP 嵌入无关。

### D. 建议落地顺序

| 顺序 | 事项 | 代码落点 | 验收 |
|---|---|---|---|
| 1 | `KapApiError` + 40931/40932 映射 | `KimiKapAdapter.api()` / `prompt()` / profile 写路径 | 双进程并发测试 |
| 2 | 40931 退避重试 + takeover 入口 | `KimiKapAdapter` + IPC / 设置页 | kill 持锁进程后可恢复 |
| 3 | 全局事件分发 + catalog/config/plugin 刷新 | `onWsMessage` / `KNOWN_IGNORED_EVENTS` / `refreshCatalog` | 伪造 `__global__` 帧 |
| 4 | `upgrade` / `retired_default` UI | `KimiCatalogModel` + 模型选择器 | 目录含 upgrade 时可见 |
| 5 | 危险守卫文档 / 开关 | `04-26` + `KapServerHost.spawn` env | 设置页文案与行为一致 |
| 6 | `:reload` 接线 | `KimiKapAdapter.reload()` + 设置 / 插件变更路径 | 40901 排队 |
| 7 | 插件技能限定名回归 | `refreshSkills` / `runSkill` | `/<plugin>:<skill>` 可用 |
| 8 | idle reclaim 回归 | `KapServerHost` 测试 env | 回收后首条消息正常 |

> **不建议**：为了让 40931 消失而给自有 server 设 `KIMI_CODE_SESSION_LOCK=0`；用户同时开 TUI 时会重新回到「两边同时写、wire 交错」的旧问题。**不建议**默认关闭 `dangerous_command_guard`；这是全局安全开关，且会连带关闭敏感文件 / git 控制路径守卫。

## 2026-10-27 对接收口（kimi-code 2.3.x / plan_review 多方案与 plan 状态交接）

> 同步：`engines/kimi-code` 从 `44cdf8f40`（2.3.0）快进到 main `93137cad2`，24 个提交；npm 已发布 2.3.1 / 2.3.2 / 2.3.3，main 仍有未发版变更。**协议面结论**：WS 事件字面量零增删，REST 路由只移除 terminals（本端零引用）；现有适配器不会编译期坏，本轮处理消费面缺口。

- **plan_review 多方案（功能设计遗漏补齐）**：上游 `ExitPlanMode(options[{label,description}])` 提供 1–3 个方案，批准时按 `selected_label` 全等匹配执行。本端此前只接计划全文，方案被批准后引擎不知道执行哪一个。现由 `src/main/engine/kimi/kapApprovalDisplay.ts` 解析为稳定的 `plan:<i>`，**保留 label 原文（不 trim，全等匹配所需）**，`KimiKapAdapter.answerPermission` 回传原始 `selected_label`；普通计划无 options 时仍保持「允许 / 本会话总是允许 / 拒绝」三选项。桌面 `PermissionSheet` 与手机 `ApprovalCard` 显示 label + description；手机只按 `plan:*` 识别方案、按 option `kind` 识别拒绝，避免模型把方案命名为「跳过」时误走 reject。无人值守优先选择引擎标记的 `(Recommended)`，否则取首项，且计划全文仍先于自动批准投 `plan.document`。
- **plan 状态交接（功能设计遗漏收口）**：`planActiveAck` 只在收到引擎 `plan:true` 回声时置位；plan 分支先于权限回声处理，权限重断言读取的是已清除的 `desiredPlan`，不会把刚经评审退出的 plan 写回 `true`。计划批准与无人值守自动批准都会清除客户端开启意图；开启尚未确认时的旧 `false` 快照仍会重断言，避免启动/resume 丢 plan。
- **锁持有方与事件面**：40931 的 `holder.clientDisplayName` 优先展示（如 `Kimi Code Web`），token 永不出 UI；旧版缺少展示名时回落 `clientIdentity`。真实 KAP 回合新观测到 `plan.revision`（只有 key/sha/bytes，无正文），纳入 `KNOWN_IGNORED_EVENTS`，不再刷 `unknown-event`。被停止子代理的半截正文补回归锚点，确认仍在转录中、卡按 `canceled` 收尾而非 `completed`。
- **行为文案与无需改动项**：权限 auto/YOLO 副标题补充「计划模式可能仍需评审」；swarm 文案标明 2.3.2+ 只能手动开启，子代理说明同步为默认仅明确委派。terminals 移除本端零引用；Tower `state.json` 结构未变；`import-sessions` 没有 KAP 路由，未强行接入。
- **验证**：真实 KAP 2.3.0 回合产生两个方案，选择 `Beta (Recommended)` 后审批回执 `code=0`、引擎 transcript 含 `Selected approach: Beta (Recommended)`、最终 `plan_mode=false` 且未重开、错误事件 0。定向 166 例全绿（KAP/叶子 145、远程投影 1、桌面 3、移动 11、i18n 6）；反向变异覆盖 selected_label、plan 重断言、锁展示名、远程 description、桌面说明与叶子函数，均按预期转红后恢复。`typecheck:node` / `typecheck:mobile` / `typecheck:tests`、web TSC 与 `npm run lint` 通过；按契约 417 **未跑全量**。完整 `npm run typecheck` 与 `scope:check` 仍被其他并发会话在途改动阻断。**待用户实测**：2.3.1+ 锁占用卡的客户端展示名；main 未发版 auto 档计划评审及桌面/手机实际视觉交互。

## 2026-10-30 对接收口（权限档热切放行在途审批 —— 跨引擎口径收口）

> 用户报障：「这个对话已经 yolo 模式为何一直弹出权限申请」（与上方升级清单第 1 条同型报障，2026-10-09 首次记录）。

- **根因必须分两层说（否则会把引擎语义误当宿主缺陷去修）**：
  - **① 引擎语义（主因，非本端缺陷）**：kimi 引擎的 `dangerous-command-ask` 策略排在 `yolo-mode-approve` **之前**，yolo 档对危险命令（`rm -rf` 等）仍**逐条 ask**；宿主按设计如实投射（`surfaceApproval` → `permission.request`）。主会话并发派发多个子代理、每个子代理跑清理命令时，卡片成批出现在主会话流里 —— 看着像「子代理在申请权限」，实为引擎对每条危险命令的逐条确认。**kimi 里 auto 档才是「真·免审批」**（引擎整条跳过守卫，代价是 `AskUserQuestion` 被引擎禁用）。
  - **② 宿主侧真缺口（本次修）**：dsh（`DshAdapter.ts:925`）/ opencode（`OpencodeAdapter.ts:1303`）在 `setMode` 切到 auto/yolo 时都会把**在途挂起审批一次性放行**（纯权限轴行为），**kimi 此前独缺** → 用户切到 yolo 后，已经挂起的审批卡仍一直等应答，「不再问」的意图落不了地。
- **改法（`src/main/engine/kimi/KimiKapAdapter.ts`）**：`setMode` 切到 `auto`/`yolo` 后遍历 `pendingApprovals`，逐条经 `answerPermission` 放行 —— 回 `POST /sessions/{id}/interactions/{id}`（`{kind:'approval', decision:'approved'}`）+ 出本地 `permission.resolved`（已出卡的收掉）；`plan_review` 走**推荐项**回填 `selected_label`（新增 `src/main/engine/kimi/kapApprovalDisplay.ts` 的 `recommendedPlanOptionId`：`labels` 是 optionId → 引擎 label 的映射，反查得 `plan:N`，避免裸 `approve` 把方案选项丢掉）。
- **明确不做（安全底线）**：**auto/yolo 档不得在审批「到达时」静默自动批准** —— 引擎侧的危险命令守卫是 `rm -rf` 的最后一道保险（升级清单第 1 条的底线），宿主静默放行等于绕过它。arrival 路径保持如实出卡；放行只发生在**用户显式切档那一刻**（与 dsh / opencode 的「档位热切一次性放行」同款，非 dangerous 特例）。
- **验证**：`src/main/engine/kimi/KimiKapAdapter.test.ts` 新增 4 例（切 yolo 放行 + 本地 resolved / 切 auto 放行 / plan_review 推荐项 `selected_label` 回填 / **反例**：auto 与 yolo 档**新到达**的审批仍如实出卡且不回 POST）；先复现失败（摘掉放行分支 → 3 例红、反例仍绿），修复后 `src/main/engine/kimi/` 4 文件 **171 例全绿**；`npm run typecheck:mobile` / `typecheck:tests` 通过；`npm run typecheck:web` 除**存量红**（契约 483–491 / 493 未在 `contract-verify` 登记绑定，`HEAD` 已红、非本次引入；工作区侧另一会话的基线更新已把 483–491 收进存量，仅余 493）外全绿（`arch-budget-guard` / `agents-md check` / `hooks-guard` / `ui-guard` 等均 OK）；`npm run typecheck:node` 除另一会话未提交的 `src/main/app/promptCommandService.ts` 存量红外全绿；`arch-budget-guard` 棘轮基线已按本次增长登记。

## 2026-11-08 基准化收口（kimi-code 2.5.0）

> 用户确认 `@moonshot-ai/kimi-code@2.5.0` 已发布，要求以其为最低基准并删除旧版本兼容。原 2026-11-01 双代际实现（2.4.1 v2 ack 失败降级 legacy、2.4.0 transcript probe、legacy subscribe/旧 approvals/questions、`lastSeq/epoch` 游标）在 2.5 stable 成为基准后既无收益，又会在 `/meta` 缺失时半启动或静默重连；本轮收口为单代际。

- **版本闸门（`kapWireProtocol.ts`）**：`KAP_MIN_VERSION = '2.5.0'`；`/api/v1/meta.server_version` 的 major.minor < 2.5.0 → `unsupported`，启动/重连抛用户可见升级错误；`server_hello.max_event_buffer_size` 是 2.4 及以下专有负信号，出现即拒绝；`unknown` 仍是显式未决态，不猜测旧版本、不静默发 legacy。`selectKapWire` 只返回 `unknown | v2 | unsupported`。
- **订阅收口（`kapCommon.ts` / `KimiKapAdapter.ts`）**：只发 `subscribe_v2`；ack 按请求 id 关联（`client_hello` ack 不再误当订阅回执），2s 无响应重发一次后显式 error，ack 顶层 `code:1` 直接拒绝；删除 legacy subscribe、`lastSeq/epoch`、`resync_required`、2.4.0 probe 与一次性 legacy fallback。`onWsMessage` 先处理 ack/ping，再处理无 seq 的 v2 会话控制帧。
- **交互/投影收口**：interaction 应答只走 `POST /sessions/{sessionId}/interactions/{interactionId}`；删除旧 `event.approval.requested` / `event.question.requested` 分支、`pullApprovals/pullQuestions`；`transcript.reset/ops` 信封去掉顶层 seq/epoch/volatile；子代理策略删除旧引擎 `legacy` 分支（保留父工具帧 `agentRefs` 五类边界）；`kapToolView` 删除 legacy 4000 字截断，2.5 工具结果全文；`drainLedgerForGeneration` 用 `bg.rollback()` 并同批清 rail 明细（契约 506）。
- **兼容性**：2.4 及以下不再静默降级，直接提示升级；2.5.x / 3.x 仍走同一 v2 wire。`test/conformance/capability.anchors.test.ts` 的 kimi 自由文本锚点改由扁平 interaction 帧驱动，断言 `/sessions/sess-1/interactions/qid-1`。
- **验证**：`npx vitest run src/main/engine/kimi` → 15 文件 / 379 例全绿；`npx vitest run test/conformance/capability.anchors.test.ts` → 127 例全绿；`npm run typecheck` 全链通过；`node scripts/lint-guard.mjs` 148/148；`arch-budget` adapter 639 branches / 1434 statements / 163509 bytes，低于基线；按契约 417 未跑全量。**待用户实测**：本机 kimi 2.5.0 新建/恢复会话，transcript 正文/工具/usage/子代理正常；把 CLI 换回 2.4 时应看到明确升级错误而不是静默 legacy。
- **行为口诀**：**「2.5 是底线，旧版直接拒；订阅只发 v2，交互只走 interaction；ack 认请求 id，换代明细同清」**。

## 2026-11-09 结清收口（重试链全终态结清 + 恢复/撤销后续发等待队列）

> 用户实测 Kimi 会话在自动重试恢复后，回合已完成但等待队列不自动派发。根因属「重试生命周期 × 等待队列」交汇点未规划：KAP transcript 只在单步 `step.state === 'completed'` 分支调 `recoverRetry`，回合级 `completed` 若先到（或对应 step 终态帧缺失），引擎侧链停在 `scheduled`、渲染层条目停在 `waiting`，渲染层闸口持续判 `turn-retry` 扣留队列，且此后不再有事件来踢。完整方案与闸口语义见 [04-189 §6.1](04-189-turn-error-auto-retry-and-cancel.md)，此处只记 KAP 侧落地：

- **终态三分解**：`endTurn` 按 `header.state` 分流 —— `completed` → `recoverRetries(agentId, wireTurnId)`、`cancelled` → `cancelRetries(agentId, wireTurnId)`（新，物化 `turn.retry.cancelled`）、`failed` → `exhaustRetries(agentId, wireTurnId)`，三者都排在 `turn.ended` **之前**（`failed` 旧实现排在之后，会让渲染层在 `turn.ended` 当场误判为「自愈中」而压灭未读红点）。
- **回合消失 / 投影重建也结清**：`settleIdleTurns`、`handleRemoved`、`resetWireProjection`、`resetAll` 四个出口同批调用 `cancelRetries`；否则断线换代或引擎侧归档后，条目永远停在 `waiting` 且已无回合可结清。
- **一次收尾只上报一条**：`recoverRetries` 同一波只对一条链发 `recovered`，被同 step 新链取代的陈旧链静默置态（`retryByStep` 只在仍指向该链时删除）。触发条件（哪些 step / 回合进入恢复）不变，变化在 `retryByStep` 清理改为条件删除，避免误删新链。
- **隔离只按 `wireTurnId`**：`recoverRetries` / `cancelRetries` / `exhaustRetries` 均按 `chain.wireTurnId` 精确匹配；`phaseRetryOwnsStep` 只用于「是否起新重试」判据，**不参与**回合结清。
- **渲染侧**：`turn.retry.recovered` / `turn.retry.cancelled` 清条目后立即尝试 `dispatchNextQueued`，是否派发仍由 `queueDispatchBlockReason` 单点裁决（用户停止闩锁 / 归档 / 在途态保护均不变）。
- **验证**：`npx vitest run src/main/engine/kimi/kapTranscriptIngress.test.ts src/renderer/src/store/chatStore.retryQueue.test.ts` → **2 文件 / 46 例全绿**（ingress 41 + retryQueue 5）；新增锚点覆盖无关回合隔离、多链只上报一条、cancelled 结清与物化，均已验证可失败性；按契约 417 **未跑全量**。**待用户实测**：Kimi 会话排队多条消息后触发一次可恢复错误，恢复完成应只发队首一条；退避窗口点停止，队列应保留而非卡在重试态。
- **行为口诀**：**「完成结清、中止撤销、失败耗尽；一次收尾只报一条」**。

## 2026-11-01 对接收口（2.5 transcript/interaction 基础；2.4 兼容已于 2026-11-06 删除）

> 历史说明：本节保留 2.5 仍有效的 transcript/interaction 设计；其中 2.4.1 legacy 降级、2.4.0 probe、旧 approvals/questions 与 `lastSeq/epoch` 游标已随 2026-11-08 基准化删除，当前行为见上节。

> 同步：`engines/kimi-code` main `a2afdbc7d` 实际是 `2.5.0-canary`，领先 npm 已发布 `@moonshot-ai/kimi-code@2.4.1`（tag `2c73f3f50`）8 个提交。2.4.1 stable 与 main/2.5 不是同一协议代际：stable 仍接受 legacy `subscribe`，但 2.4.0 起审批/提问旧事件与 `/approvals`、`/questions` 路由已删除；main/2.5 进一步删除 legacy `subscribe`、顶层 seq/epoch/resync 与逐会话 `turn.*`/`tool.*` 事件，只接受 `subscribe_v2`，正文/工具/usage/任务全部改走 `transcript.reset/ops`。属「KAP 适配只按 2.3.x 单一 wire 规划、未按协议代际与 interaction 独立轴规划」的功能设计遗漏补齐。

- **版本闸门（当前）**：`/api/v1/meta.server_version` 的 major.minor < 2.5.0 → `unsupported`，启动/重连明确报升级错误；`server_hello.max_event_buffer_size` 是 2.4 及以下专有负信号，出现即拒绝；`unknown` 仍是显式未决态，不猜测旧版本。历史双轴（2.4.1 v2 ack 失败降级 legacy、2.4.0 transcript probe）已删除。`KapServerHost` 的 server 级 `serverMeta` 缓存（3s 超时、成功 TTL 60s、失败 15s、single-flight、`serverId`/`startedAt` 换代守卫）保留，外部 `kimi web` 共用同一事实源。
- **transcript 单事件入口（`kapTranscriptTypes.ts` / `kapTranscriptStore.ts` / `kapTranscriptIngress.ts` + `-Base.ts` / `-Tasks.ts`）**：按 agent 维护 turn/step/frame/task/prompt/meta/interaction/attachment/todo 状态；`transcript.reset` 的 `snapshot.items` 恒空（`TRANSCRIPT_RESET_TAIL_TURNS=0`），只播种 tasks/interactions/prompts/meta，绝不回放历史、不清本地消息库；`append` 按 UTF-16 offset 去重，text/thinking 只投影 assistant（确知 `role='user'` 丢弃），`frame.upsert` 只发后缀不重复；step usage 四桶差分、`calls` 仅首帧/终态为 1，`turn.usage`/`meta.agent.usage` 只存不入账；`meta.goal` 合并保留 `wallClockMs`/预算，`phase.retrying`/`step.retry` 投影为可见 `turn.retry.*`；`compaction` 四阶段 marker 合成压缩卡；`notice` 按整码枚举映射 error/system.notice；reset 后冷启动 running turn 先建 skeleton，首个 live step/frame 才发 `turn.started`。seq 按 agent 追平；跳号先 `GET /sessions/{id}/transcript/ops?agent_id&since_seq`（`batches[{seq,ops}]`、`complete:true`）回放，失败/不完整才重建该 agent，绝不 `resetAll()` 其他 agent。
- **interaction 单卡入口（`kapInteractionWire.ts` / `kapInteractionIngress.ts` / `kapInteractionResponder.ts`）**：pending 只由扁平 `interaction` 帧出卡；`transcript.ops` 的 `interaction.upsert` 只对账/收卡，防双卡。approval/question 全形态；plan_review 1–3 方案 label 原文（不 trim）与 `selected_label`；question 逐问 `(n/N)`、多选、`__back__`、skip、`dismissed`（取消≠作答）；unattended 自动批准先 `plan.document` 再 POST；30min 周期对账 + subscribe ack 后 pending 回放；`expires_at` 到点只提示、不静默清卡（契约 485）；错误码按协议枚举 `40001`/`40404`/`40902`/`41001`/`41002` 分类（契约 496）。应答路由必须是 `/sessions/{sessionId}/interactions/{interactionId}`；本批同时修复此前误写为 `/interactions/{id}` 导致 404 的纯实现 bug（回归用例锁定完整路径；一次性、非高危，按 bug-patterns 准入不新增 BP）。
- **子代理 / 后台（`kapSubagentPolicy.ts` / `kapSubagentHistory.ts` + 适配器接线）**：五类边界（前台归并 / 后台 / swarm / 嵌套 / 无父 ref）单点判定；transcript 线用父工具帧 `agentRefs` 还原 parentToolCallId，`display.agent_name` 还原 profile，`subagentName` 缺失按 description 降级；子代理历史 5 页 / 500 turn / 8MiB，补种 tool 帧并显式提示截断；后台账本 keyed `register`/`settle` + 孤儿终态 `compensate` + generation 换代，不 `reset` tombstone；2.5 主工具 `tool.result` 用 `stringifyOutputFull` 全文，不再保留 legacy 4000 截断。
- **架构收口**：`KimiKapAdapter.ts` 保留既有 `onEvent` 48 类 reducer 与全部 EngineEvent 发射锚点，新增逻辑全部下沉叶子；N1（不含 `displayView`）/N2（附件装配）净减后接线，最终 **639 branches / 1434 statements / 163509 bytes**，三项均低于 `scripts/arch-budget-baseline.json` 的基线 640/1434/164153。`EngineAdapter` 主接口、`SessionManager` 装配、`src/shared`、渲染层、移动端未改；能力快照未新增 public 方法。
- **关键文件**：`src/main/engine/kimi/KimiKapAdapter.ts`、`KapServerHost.ts`、`kapApprovalDisplay.ts`、`towerBackground.ts`，以及 `kapCommon.ts` / `kapWireProtocol.ts` / `kapTranscriptTypes.ts` / `kapTranscriptStore.ts` / `kapTranscriptIngress.ts`（Base/Tasks）/ `kapInteractionWire.ts` / `kapInteractionIngress.ts` / `kapInteractionResponder.ts` / `kapSubagentPolicy.ts` / `kapSubagentHistory.ts` / `kapAttachments.ts` / `kapToolView.ts` / `kapTurnBinding.ts`；测试共 15 个文件。
- **验证**：`npx vitest run src/main/engine/kimi` → **15 文件 / 379 例全绿**；`test/conformance/capability.anchors.test.ts` → **127 例全绿**；`npm run typecheck` 全链通过；`arch-budget-guard` adapter 639/1434/163509 低于基线；`lint-guard` 148/148。按契约 417 **未跑全量**。**待用户实测**：本机 kimi 2.5.0 新建/恢复会话，transcript 正文/工具/usage/子代理正常；把 CLI 换回 2.4 时应看到明确升级错误而不是静默 legacy。
- **[RETIRED] 历史双通道**：当前代码已单 KAP（`KimiAdapter.ts` 不存在，`SessionManager` 单 KAP 选路）；本文件 2026-11-01 已把标题与首段改为单通道并保留历史说明，ACP 降级细节不再作为现状描述。
- **行为口诀**：**「2.5 是底线，旧版直接拒；订阅只发 v2，交互只走 interaction；ack 认请求 id，换代明细同清」**。

## 2026-11-09 收口（提问卡成功收卡回带作答 —— 单题/末题不再误显示「已跳过」）

**用户反馈**：手机端会话截图里，AskUserQuestion 选了「走 ACP」的选项，流内记录卡却显示「已跳过」。

**根因（功能设计遗漏：提问收卡多入口只规划了取消一条）**：`KapInteractionLifecycle.resolve` 是审批/提问共用的「统一收卡」通道，只按「取消收卡」设计，未规划「成功收卡要把本次作答原样带回」；KAP 2.5 协议收口（`86057242`）后，多题流切题与末题 `respondQuestion()` 成功收卡都只发裸 `permission.resolved`（无 `optionId` / `note`），而 `messageFold` 对裸事件一律收敛为 `__cancelled__` —— 已作答卡被改写成「已跳过」。实测消息库两张单题卡（requestId 均为 `#0`）的 `answeredOptionId` 都是 `__cancelled__`，选项与 note 全丢。

**改法**：

- **① 适配器回带作答（`src/main/engine/kimi/KimiKapAdapter.ts` / `kapInteractionResponder.ts`）**：新增 `KapAnswerEcho`；`respondQuestion(qid, body, answer?)` 成功后把 `answer` 透传给 `resolve(id, answer?)`；`KapInteractionLifecycle.resolve` 仅当本次收卡只剩单张 step 时把 `optionId` / `note` 并入 `permission.resolved`，多 step 同时收卡（对账/终态）仍只发裸事件、按取消收口。多题流切题分支同步回带。
- **② 折叠层防御（`src/shared/messageFold.ts`）**：`permission.resolved` 的 `answeredOptionId` 解析改为 `event.optionId ?? 已有值 ?? (note ? '__note__' : '__cancelled__')`：裸事件只对**从未作答**的卡表示取消，已作答卡不再被降级为「已跳过」；多选 `answeredOptionIds` 同步保留。

**回归锚点**：`src/main/engine/kimi/KimiKapAdapter.test.ts` 新增/加强 3 例（单题作答回带 `optionId`、自定义回答回带 `note`、多题流两问分别回带）；`src/shared/messageFold.test.ts` 新增 1 例（已作答卡再收裸事件不回退，覆盖单选 / 多选 / 自定义 note）。

**验证**：`npx vitest run src/shared/messageFold.test.ts src/main/engine/kimi/KimiKapAdapter.test.ts` → **2 文件 / 238 例全绿**；`npx vitest run src/main/engine/kimi test/engineCapabilityEmitParity.test.ts test/conformance/capability.anchors.test.ts` → **17 文件 / 518 例全绿**；`typecheck:node` / `typecheck:web`（tsc + 静态门禁）/ `typecheck:mobile` / `typecheck:tests` 通过（总 `npm run typecheck` 仍被任务外契约 516–519 绑定缺失阻断）。按契约 417 **未跑全量**。**待用户实测（须重启应用让主进程加载新代码）**：Kimi 会话单题/多题提问卡选任一选项提交 → 记录卡显示所选选项名；自由文本回答显示 `Other: 原文`；关闭提问仍按取消显示「已跳过」。

**行为口诀**：**「成功收卡带答案，裸事件才算取消；已答的卡不许再翻成已跳过」**。

## 2026-11-10 收口（子代理模型名补显与历史补种超时防过程流空白）

**用户反馈**：手机端截图显示，Kimi 派生的 Plan / Explore 子代理卡标题仅展示类型与徽标，标签旁缺失模型名；点击展开卡片后，弹窗内仅显示任务书，中间执行过程流全空。

**根因（功能设计遗漏）**：
1. **模型名展示遗漏**：生产环境安装的 Kimi CLI 2.5.0 在 `subagent.spawned` 与任务帧中均未提供 `model` 字段（仅 upstream 开发源码在任务帧携带）。该版引擎中子代理模型通过子 Agent 自身发出的 `agent.status.updated`（`meta.agent.model`）上报，而 `KapTranscriptIngress` 此前对非主 Agent 状态全量丢弃，导致卡片无法取得模型信息。
2. **过程流永久空白遗漏**：子代理开卡时通过 `KapSubagentHistory.seed()` 调用 REST 接口拉取历史，历史就绪（`markHistoryReady`）前实时过程事件全部积压在 live 缓冲队列。若 REST 请求挂起卡死（缺少超时），live 缓冲达到 2000 条上限后丢弃头部帧（产生 `subagent-history-buffer-overflow`），且永远无法触发 `flushBuffer` 放行实时流，造成展开弹窗永久空白。

**改法**：
- **① 子代理模型多源补显与动态更新（`kapTranscriptIngressBase.ts` / `kapTranscriptIngressTasks.ts` / `KimiKapAdapter.ts`）**：`KapTranscriptIngress` 从子 Agent 自身 `meta.agent.model` 与 task 中提取模型；开卡前先到的随 `subagent.spawned` 带出，开卡后到的补发 `subagent.model.updated` 事件；`KimiKapAdapter` 订阅该事件并通过 `buildToolCard` 更新 `content.subagent.model`，同时保留已有 `agentType` 等元数据。
- **② 单页 REST 历史拉取 15s 硬超时（`kapSubagentHistory.ts`）**：增加 `HISTORY_PAGE_TIMEOUT_MS = 15_000` 超时保护，超时后在卡内流注入提示通知「子代理历史读取失败，live 流继续」（不干扰主界面）并记录 `subagent-history-failed` 兼容审计；`finally` 保证必调 `markHistoryReady` 放行 live 实时流，杜绝无限卡死。
- **③ 契约沉淀**：新增契约 523（子代理历史补种超时与模型跨代自愈契约），绑定真实测试用例。

**回归锚点**：
- `src/main/engine/kimi/KimiKapAdapter.test.ts`：新增 `子代理 model 开卡后才到（subagent.model.updated）：补发 content.subagent.model 且不擦类别` 与 `子代理历史补种：单页 REST 卡死超时后按失败处理并放行 live（markHistoryReady 必达）`；
- `src/main/engine/kimi/kapTranscriptIngress.test.ts`：新增 `旧版引擎 task/spawned 不带 model：子 agent 自身 meta.agent.model 补显`（覆盖开卡前随 spawned 带出、开卡后补发更新两种时序）。

**验证**：`npx vitest run src/main/engine/kimi/KimiKapAdapter.test.ts -t "子代理"` 32/32 全绿；`npx vitest run src/main/engine/kimi/kapTranscriptIngress.test.ts -t "旧版引擎 task/spawned 不带 model"` 2/2 全绿；`agents-md sync/check` 与 `contract-verify` 全绿；按契约 417 未跑全量。**待用户实测**：Kimi 引擎派发子代理后，卡片标签旁展示模型名；点开弹窗可正常滚动查看执行过程流。

**行为口诀**：**「子代模型随帧补，超时放行保实时；开卡前后皆有账，过程不堵字不空」**。

## 2026-11-10 收口（2.5 扁平 usage 帧接入 —— 上下文占用实时刷新）

**用户反馈**：手机端会话截图显示 Kimi 会话上下文占用卡一直停在 `8%（已用 79.3k / 窗口 1.05M）`，而对话内容与执行记录明显远超这个量。

**根因（功能设计遗漏：KAP 适配按旧协议代际规划，漏接 2.5 新增的扁平 usage 帧）**：该会话由 antigravity fork 到 kimi，`79.3k` 是交接种子 `branchSeedTokens`；Kimi 2.5 已跑完 21 次 API 调用、真实上下文约 `439.9k`，但适配器从未发出 `usage.update`。2.5 把上下文水位改为无 `payload` 包装的顶层扁平 `type:'usage'` WS 帧（`{session_id, agent_id, context_tokens, max_context_tokens}`），同时删除了 `GET /api/v1/sessions/{id}/status`（404）与 transcript `meta.merge`（`agent.status.updated` 不再派生）；`KimiKapAdapter.onWsMessage` 只把 `(msg.payload ?? {})` 交给 `onV2SessionEvent`，且没有 `type === 'usage'` 分支，整条帧被静默丢弃 —— 旧的两条水位通道在 2.5 下全部失效。

**改法**：

- **① 统一归一函数（`src/main/engine/kimi/kapCommon.ts`）**：新增 `resolveKapContextUpdate`，把 `usage-frame` / `step` / `compaction` / `agent-status` / `status` 五种来源收敛为唯一 `{nextCtx, emit}` 输出。`usage-frame` 只认主 agent（`agent_id` 缺失按 `main`，子代理 `agent-0` 等帧一律丢弃，防子代理占用污染主会话环）；`subscribe_v2` 首帧 `context_tokens:0` 只记窗口上限、不发射 `used:0`（防首轮前冲掉交接种子 `branchSeedTokens`）；窗口缺失时按 `lastCtx.size` → 模型目录 `maxContextSize` 回退；同值帧去重。
- **② 步级测量推进（`KimiKapAdapter.ts`）**：`turn.step.completed`（`calls > 0`）按 `inputOther + inputCacheRead + inputCacheCreation + output` 立即推进 `lastCtx` 并发 `usage.update`；wire 上 step 完成先于 `prompt.completed` / `turn.ended`，因此 `turn.ended.usage` 的 `contextUsed` / `contextMax` 不再滞后一轮，尾随到达的同值 `usage` 帧自动去重。
- **③ 压缩与状态水合（`KimiKapAdapter.ts`）**：`compaction.completed` 在 2.5 无 `/status` 时直接用 `tokensAfter` 与已知窗口回灌；`onAgentStatus` 与 `refreshStatus` 的 `context_tokens` / `max_context_tokens` 统一走同一函数；`onWsMessage` 把原始帧一并传入 `onV2SessionEvent`，`type === 'usage'` 不再被 payload 兜底吞掉。
- **④ 快照期望刷新**：`test/snapshots/kimi/*/expected.json` 六场景回放期望补 `usage.update` 事件与 `turn.ended.usage.contextUsed` / `contextMax`。

**回归锚点**：`src/main/engine/kimi/KimiKapAdapter.test.ts` 新增「2.5 扁平 usage 帧 + step 步级测量」与「compaction.completed：2.5 无 /status 时凭 tokensAfter 与已知窗口直接回灌 usage.update」两例，覆盖首帧零值不冲种子、子代理帧隔离、步级完成即时推送、`turn.ended.contextUsed`、尾随同值去重、压缩后水位回灌。

**验证**：`npx vitest run src/main/engine/kimi/KimiKapAdapter.test.ts test/snapshot/kimi.replay.test.ts` → **2 文件 / 210 例全绿**；`npx vitest run test/conformance/publicPipeline.kimi.test.ts` → **16 例全绿**；`npm run typecheck:node` 通过；`typecheck:tests` 被并行会话的 `mobile/src/i18n` 缺 `towerDegrade_unowned-legacy` 键阻断（与本对话文件无关）；`node scripts/engine-compatibility-guard.mjs` 通过（added=0 / removed=0 / zeroBypass=0）；`arch-budget` 中 `KimiKapAdapter.ts` 三项均低于基线，整体红项均为并行会话文件；按契约 417 **未跑全量**。**待用户实测**：重启应用后打开 Kimi 2.5 会话继续发一条消息，占用卡应从 `79.3k（8%）` 跳到引擎真实水位（该会话约 `439.9k`），并在每个工具调用/回答步完成后实时递增；压缩完成后占用值应下降。

**行为口诀**：**「扁平 usage 只认主代理，首帧零值只记窗口；步级完成即推水位，回合结束带上 contextUsed」**。

## 2026-11-10 收口（2.5 扁平 `task` / `task.list` 帧全量接入 —— 后台 Bash 可见、重连不丢不幽灵、派发回执不抢跑）

**用户反馈**：手机端截图四问 ——「日志说还剩三路审核没返回，但 subagent 卡已经灰色结束」「后台任务是否正确识别了？怎么没有后台任务 rail」「输入框也不是后台任务执行中的 placeholder」「对话状态也不是执行中」。

**根因（功能设计遗漏：KAP 适配按子代理实体代际规划，漏接 2.5 的任务实体线与任务权威位；另有一处既有假权威缺陷）**：

1. **协议代际**：2.5 把任务态整体挪到 WS 顶层扁平帧 —— `type:'task'`（单任务全量状态，末帧即终态，`kind ∈ shell | subagent | other`，`detached` 才是后台判据）、`type:'task.list'`（某 agent 当前**未终态**任务全量，协议自述「replaces the client list」）；transcript 线**一条 task 数据都没有**（`task.upsert` 已删）。`onWsMessage` 只接了 `type:'task'` 且 `onTaskFrame` 里 `kind !== 'subagent'` 直接 return → 后台 Bash 与 other 任务整段丢弃；`task.list` 无分支 → 冷启动 / 重连 / 热重启的任务快照整份被丢。于是后台账本（`alive/pending`）、rail 明细、输入框「后台任务运行中」占位、会话后台运行态**全部恒空**。
2. **既有假权威**：2.5 的 `transcript.reset` 快照**没有 `tasks` 键**（实测 6 个录制场景全是 `items/interactions/attachments/prompts/hasMoreOlder` 五键），而 `seedTasks` 把 `emptyState().tasks`（空 Map）当**权威空集**做「缺席 → 2s → lost」清扫；catchup REST 兜底还会伪造 `tasks: []`。⇒ 一次普通重连就把在飞任务判 `lost`（tombstone + 终态粘滞不可复活）、把在跑子代理卡翻成 failed。接 G1 之前必须先拆这颗雷，否则「每个后台 Bash 都被重连打死」。
3. **回执抢跑**：派发回执（后台 `Agent` 的 `tool.result` 只是 `task_id/status: running` 回执）按「`subagents` 里是否已有视图」决定卡状态；扁平帧若被 park 或尚未到达，`merged` 为假 → 卡立刻写成 `completed` 且不带 `background`，子代理过程流随后无处可挂 —— 正是截图里「卡已灰色结束却还在等三路」的观感来源。

**改法**：

- **① 任务权威位与 catchup 去伪造（`kapTranscriptIngressTasks.ts` / `kapCommon.ts`）**：`seedTasks(agentId, state, authoritative)` 只在 `Array.isArray(snapshot.tasks)` 时才做反向清扫（缺键＝无权威，保留原值不伪造）；catchup 快照改为「服务端没给就不带 `tasks` 键」；反向清扫与 `applyTaskList` 统一只对**已登记**（`registered === true`）的缺席者排 `lost`（未登记的前台 / 归并子代理没有账本项要清，收 lost 会把重放出来的 completed 卡翻成 failed）；任何任务帧到达即 `lostTasks.delete(taskId)`（撤销待结算，防 2s 宽限到点把活任务收掉）。
- **② `task.list` 全量对账（`KimiKapAdapter.ts` / `kapTranscriptIngressTasks.ts`）**：`onWsMessage` 新增 `type === 'task.list'` 分支 → `onTaskListFrame`（session 不匹配 / `tasks` 非数组只落 `protocol-mismatch` 审计并 return，**绝不当权威空集**；正常快照走 `log.debug`，不刷 compat-audit）→ `buildKapTaskListEntries` 把每条帧转 `TranscriptTask`，解析失败的条目按 task_id 收集为 `rejected` 并落审计 → `dropKapPendingTaskFrames(ownerAgentId)` 作废该 agent 陈旧 park 帧 → `applyTaskList(ownerAgentId, entries, rejected)`。`applyTaskList` 按 **agent 切片**工作（投影键就是 `ownerAgentId`，主 agent 的全量永远碰不到子代理自起的任务），`rejected` 算 present 且撤销其已排程 lost，缺席且已登记者 2s 宽限后收 `lost`。
- **③ 后台判据开闸（`kapCommon.ts` / `KimiKapAdapter.ts`）**：`buildKapSubagentTask` 泛化为 `buildKapTask`（`kind` 三值映射对齐 dist `toTaskState`；`detached` 缺省按 `kind` 对齐 `kapTranscriptStore.normalizeTask` 口径；`child_agent_id` 仅 subagent 必填；`parent_tool_call_id` / `swarm_index` 进实体；标题 `description` 优先，shell 缺省回退 `shellCommandLabel` 单行清洗 + `truncateOneLine(…, 60)`，绝不让命令原文整段进标题）；`onTaskFrame` 拆掉 kind 门（shell / other 直达同一投影，且**不进**父卡 park 门 —— 它们不 spawn 不建卡，`parent_tool_call_id` 只喂 rail link）、看门狗 `feed()` 前置到所有 kind 门之前；`processTask` 对**前台** shell / other 在 `detached` 判定后早退（0 事件 0 投影条目，防长会话无界增长；闸门放 ingress 而非适配器，因为 `detached` 可在生命周期内 false→true 转后台），已登记任务的终态帧即使缺 `detached` 也照常结算（防 alive 永久大于 0 把占位与 `canSuspendAdapter` 卡死）；`backgroundInfo` 的父工具调用取 `ref?.parentToolCallId ?? task.parentToolCallId`（rail 项带 `link.toolCallId`）；`onSessionTerminatedByEngine` 补 `bg.rollback()` + `resetBackgroundTaskDetails()`（引擎归档 / 删除后没有任何事件能结算账本，不归零就常亮「后台任务运行中」）。
- **④ 派发回执兜底（`KimiKapAdapter.ts`）**：`isReceipt` 分支第一行 `flushPendingTaskFrames(toolCallId)` —— 被 park 的父子代理帧先补挂，`merged` 判定才看得见它；`status: merged ? 'in_progress' : 'completed'` 与 `content.background` 的既有语义保持（未归并的 swarm / 嵌套 / 旧引擎父卡没有别的收尾路径，「回执即终态」必须保留）。**不引入延迟收卡状态机**：实测 task 起始帧恒早于回执（同 socket 同步发送），真实窗口只有「帧缺失」，G2 的 `task.list` 才是它的回收源。
- **⑤ 模型与终态解析收敛（`kapCommon.ts` / `KimiKapAdapter.ts`）**：`kapTaskStateFromFrame`（`status`/`outcome` → 投影状态，分类不可读时按 completed 收口、只用 token 形状的新枚举落审计）、`buildKapTaskListEntries`、`parkKapPendingTaskFrame`（LRU 32，淘汰留 `protocol-mismatch` 痕迹）、`dropKapPendingTaskFrames` 收敛为纯函数（含体量预算考虑）。
- **⑥ 关于 `expectContinuation` 的实测结论（不要按「只有子代理有接续」改回去）**：引擎 `agent-core-v2/src/agent/task/taskService.ts` 的 `fireTerminalEffects()` 只以 `isDetached` 为闸，随后对**任何 kind** 调 `notifyAgentTask()` → `loop.notify({ turnScoped: false })`，会话 idle 时会自起接续回合。因此后台 Bash / other 终态后**同样会**自起接续回合，`background.task.terminated` 一律 `pending + 1`；曾尝试按 `info.kind === 'agent'` 收窄，会导致「本端算作无接续」与引擎真实行为相反，已撤回。

**回归锚点**：

- `src/main/engine/kimi/kimiTaskFrames.test.ts`（**新增，27 例**，全部走公开 `onWsMessage`）：T1-a 后台 shell 入账本 + rail（含 `link.toolCallId`）/ T1-b 标题取 `shellCommandLabel` 首行且 ≤60 / T1-c `kind:'other'` 无 link / T1-d 终态 `pending=1` 且 `alive` 归零 / T1-e 前台 shell 0 事件后转后台只计一次 / T1-f 归档出口归零 / T1-g 超长命令单行截断 / T2-a 冷启动 `task.list` 补种 / T2-b 缺席 2s 收 `lost` / T2-c 未登记不误杀 / T2-d subagent 条目按 `parent_tool_call_id` 归并父卡 / T2-e 2.5 真形状 reset 不清扫 / T2-f 旧形状 `tasks: []` 仍能清扫 / T2-g 缺 `tasks` 键只落审计 / T2-h per-agent 隔离 / T2-i 条目级漂移不算缺席 / T3-a 回执前补挂 / T3-b 回执先到帧后到仍复活同卡 / T3-c 前台 shell 命令卡保持既有非目标语义 / T4-a..d 重复终态去重、换代清墓碑、lost 宽限可取消、adapter 墓碑单独生效。
- `src/main/engine/kimi/KimiKapAdapter.test.ts`：改写旧 B7（`task.upsert` + `tasks: []`，2.5 已无此 op）为 T2-e / T2-f 两例；`background.task.*` 账本 20 例、派发回执与子代理卡既有用例保持绿。

**验证**：`npx vitest run src/main/engine/kimi test/conformance/capability.conformance.test.ts test/snapshot/kimi.replay.test.ts src/main/engine/backgroundLedger.test.ts` → **20 文件 / 548 例全绿**（含 6 个真实 wire 录制场景回放：`task.list` 恒为空集，场景未多播任何 `background.*` 事件即为「不许多发」守卫）；`npx vitest run test/conformance` → 全绿；`npm run typecheck:node` 通过；`npx oxlint` 改动文件 0 warning 0 error；`arch-budget-guard` 本批文件零违规（`新增越界 0`；余下红项为并行会话的 `OpencodeAdapter.ts` / `SessionManager.ts`）；`verify:artifacts` 基线外无新增散落物；「能红」变异自检 21 变 16 红（恢复 `kind !== 'subagent'` 门 → 10 例红、删权威位 → T2-e 红、删回执前 flush → T3-a 红、删 `registered` 过滤 → T2-c 红）。按契约 417 **未跑全量**。**待用户实测**：见 `docs/features/index.md` 同日条目的最小复现步骤（后台 Bash → rail/占位/侧栏徽标；断网重连不丢不幽灵；冷启动重新出现；后台子代理父卡保持进行中且只有一张卡）。

**行为口诀**：**「缺键不算空集，per-agent 才算账；detached 才是后台，回执先补挂」**。

## 2026-11-17 收口（kimi-code 2.6.2 认证晋级 + 后台续跑/重叠回合机制）

> 用户先要求派 Antigravity XAgent 只读审核「Kimi 后台任务结束后自起接续回合」的机制与门禁，审核返回 2 P0 / 4 P1 / 1 P2；随后要求「全部修复」。判据：**重叠回合共享单槽账本/状态**（续跑被旧 `active` 吞、正文与用量串账、子代理迟到用量记到新回合）与**缺少并发 idle 运行时规则**属**纯 bug**（登记 [BP-ENG-020](../../bug-patterns/index.md)）；**「残缺 background 夹具只在 eval 模式校验」「生命周期判据只看第一个续跑」**属**门禁设计遗漏**。

- **① 回合法账按 `localTurn` 分槽（`kapEventStream.ts`）** —— `TurnUsageAccumulator` 由单实例改为 `Map<localTurn, TurnUsageAccumulator>`：新增 `resetTurnUsage(turnId)` / `finishTurnUsage(turnId)`，`addStepUsage(usage, opts, turnId)` 与 `snapshotInFlightUsage()` 均带回合身份（快照取最新活跃回合）。`turnUsage` getter 保留以兼容既有调用点，但始终返回「当前回合」的账。重叠时序下，续跑开账不再 `reset` 旧 prompt 的累计，旧 prompt 收尾也不再把续跑用量结算进自己名下。
- **② 回合身份路由与多续跑分槽（`kapEventStream.ts` / `kapTurnBinding.ts` / `kapSubagentEvents.ts`）** —— 宿主面 `getBgTurn/setBgTurn` 改为 `getBgTurns/setBgTurn/clearBgTurn`，允许多个后台续跑与 compact 并存；`currentTurn(p)` 按「引擎回合号 → `knownEngineTurns` 绑定 → 显式 `localTurn` → 最新活跃回合」解析，不再依赖「当前 active」猜。`turn.started` 仅当 `localTurn` / `promptId` / `engineTurnId` 与本回合全等时才归入旧 `active`，`ActivePrompt.settled === true` 的槽不再认领新回合；`turn.ended` 只关闭与自身 `engineTurnId`/`localTurn` 匹配的槽。compact 仅在无打开的 active/bg 时才另起合成回合，旧 prompt 尚未退出时压缩卡内联原回合（避免把原回合并进压缩回合）。缺回合号时宁可留待对账，不再用 `-1/-2` 哨兵收尾。
- **③ 子代理归属创建回合** —— `SubagentView.turnId` 在 `subagent.spawned` 时固定，进度帧 / todo / 模型更新 / 终态 / 迟到 `turn.step.completed` 用量一律使用该回合；`addStepUsage` 增加可选 `turnId` 入参，避免旧子代理的迟到帧污染后续续跑的账。
- **④ 运行时不变量 `session.status.activity-after-idle`（`src/main/engine/turnInvariantLedger.ts`，共享）** —— 新增 `runtime` 级规则：`idle` 之后出现的正文/思考/新开进行态工具卡（或仍处于 `openTurns` 的回合活动）即报违例并按 code 去重；**豁免**既有工具卡的原地更新（`activeTools`）与无 `startedHighWater` 的冷启动首卡（`tool.upsert` 不报警）。并发回合被旧回合提前 `idle` 覆盖的漏报面由此被堵住。
- **⑤ notification 起源续跑可结清（`kapTranscriptIngressTasks.ts`）** —— 引擎后台续跑常以 `notification`（`task.completed` 等）item 开头，`origin` 上没有 `kind`，旧判据只看 `originKind` 会把它当 user 回合永久挂在 `startedTurns`。新增 `notificationOriginKind` 与共享的 `hasNonUserLiveTurn`：`idle` 宽限启动与 `settleIdleTurns` 使用同一来源判定，收尾原因仍区分 compaction / background。
- **⑥ 录制与回放的生命周期门禁（`scripts/engine-recorders/observer.mjs` / `selftest.mjs` / `test/snapshot/kimi.replay.test.ts`）** —— 新增 `backgroundContinuationProblems(events)`：初始回合唯一且正常收尾；存在后台待接续证据（`backgroundPending` 或 `pending>0`）与任务终态；任务明细与计数两条账都归零；每个回合恰好一次 `turn.started`/`turn.ended`；每个续跑落在自己的边界内、进入 `running`、有正文/思考/工具活动，且收尾前不得出现 `idle`；全部收尾后必须回落 `idle`。录制等待改为 `waitForBackgroundContinuation`（真实事件续期 + 总预算），超时直接抛 `E_RECORD_FAILED` 而不写残缺夹具；`replay` 与 `eval` 共用该门禁（旧实现只在 `eval` 分支检查，日常回放任残缺血缘）。
- **⑦ 2.6.2 认证晋级** —— 14 场景 probe 证据经 `engine-doctor --promote --write` 晋级；结构差异仅「新增 `task.completed` notification（含 `source`/`output`）与任务 `ended_at/outcome`，`item.output` 扩为对象或字符串」，人工审阅后以 `--accept-structural-change` 写入台账 `anomalies`。`test/snapshots/kimi/**` 换为 2.6.2 三件套，`test/snapshots/_archive/kimi/2.5.2/` 归档 14 场景，台账 `kimi@2.6.2` live 条目覆盖全 14 场景（`evidenceSha256=6dfe0a82…`），`ENGINE_CERTIFIED_VERSIONS.kimi` 与覆盖总表同步。
- **验证** —— 定向联合 `npx vitest run src/main/engine/kimi/ test/conformance/publicPipeline.kimi.test.ts test/conformance/engineCompatibilityBackground.test.ts test/snapshot/kimi.replay.test.ts scripts/engine-wire-recorder.test.ts src/main/engine/turnInvariantMonitor.test.ts test/engineCertification.snapshots.test.ts test/engineScenarioCoverage.test.ts` → **28 文件 / 571 例全绿**（新增重叠用量、多续跑/compact 分槽、notification 开头的 `onWsMessage` 全链、子代理迟到用量等回归，均已验证可失败性）；recorder `--selftest` **26/26**；`npm run typecheck` 四段 + 全链静态守卫通过；夹具隐私 / fixture / contract-binding / 场景覆盖 / `verify:artifacts` / `git diff --check` 通过。按契约 417 **未跑全量**。
- **待用户实测** —— 重载应用后触发一次真实后台任务：续跑期间桌面输入框与会话列表应显示运行中、续跑正文归入新回合、token 用量不与首轮串账；续跑结束后两处应自动回落空闲。
- **行为口诀** —— **「一笔账跟一个回合走，一个回合只收自己的尾；续跑缺一段就判录制失败」**。

## 2026-11-19 收口（共享宿主崩溃孤儿自愈 —— 父死看门狗 + 外部实例存活期 + 自采纳守卫）

> 用户贴引擎卡「`Update failed` — `An external instance of this engine is running (started outside this app) …`」并追问「我重启过 cyberslots 了啊」「这是 cyberslots 的 bug 吗」。判据：**功能设计遗漏补齐** —— 上文「发现优先于 spawn、external 绝不杀」这条承诺本身成立，漏的是它的**归属前提**：`tryAdopt()` 只认「pid 存活 + healthz 通」，而应用崩溃/强杀后自家 `kimi web` 会变成孤儿（`ppid` 转 systemd）继续活在实例注册表里，被下一次启动原样采纳成 `external` —— 于是升级闸门（有外部实例就不换包文件）被自家残留永久挡住，用户重启只会重新采纳同一个孤儿。同轮一并修掉两处实现漏出口：`adoptedExternal` 无存活期（真外部实例退出后闸门仍永久为真）、`start()` 的 `waitHealthy`/回读/PATCH 失败只清 `this.child` 不杀进程（下次 `ensure()` 把自家 child 采纳成 external）。

- **① 父死看门狗（`KapServerHost` 接线 `src/main/platform/parentWatchdog.ts`）** —— spawn 后异步取 server 身份并起看门狗：app 硬死时 stdin EOF 立即触发（5s 周期 `alive` 探活兜底），POSIX 先 SIGTERM、3s 后 SIGKILL，Windows `taskkill /T /F`；带身份令牌时杀前与补刀前都复核 `/proc/<pid>/stat` starttime（PID 复用不误杀）。看门狗自身失败一律 **fail-open**（只降级日志，绝不杀健康 server）。`endWatchdog` 只 `stdin.end()` 放行，绝不主动 SIGTERM/SIGKILL 看门狗（会砍掉它的 3s 升级窗口）。
- **② 失败出口唯一化** —— 新增 `disposeChild(child, reason)`：先 `killEngineTree(child)` 再放行看门狗，且只在「仍是当前 child」时动当前代看门狗；`waitHealthy` + `refreshLiveSecondary` + `patchSecondaryModel` 整段纳入 try/catch 统一走该出口（PATCH 失败不再留下「`this.child` 已清但进程还活」的中间态）。`stop()` 顺序固定为「先停自有 server 再放行看门狗」，external 仍**只断引用、绝不杀**。
- **③ 采纳守卫与闸门存活期** —— `tryAdopt()` 开头拒绝自家 child；采纳成功记 `externalPid`，`get adoptedExternal()` 改为 `external && externalPid !== undefined && alive(externalPid)`（真外部实例退出即解锁升级）；`reset()` 清 `externalPid`。`ensure()` / `confirmAlive()` 对 external 的既有行为不变。
- **④ 启动期存量清扫（`src/main/platform/hostOrphanSweep.ts`，`src/main/index.ts` 在构造宿主前执行）** —— 只清扫**正向证明为自家孤儿**的进程：`pgid !== pid` 且组首领已死/缺失、`tty_nr === 0`（挡住用户在内置终端自启的 `kimi web`）、uid 一致、cmdline 白名单（`kimi-code` 或 `main.mjs` + `web`）、cwd 物理身份命中 `KIMI_CODE_HOME` / `~/.kimi-code`；只单杀、绝不组杀，日志不含 cmdline / token。
- **⑤ 升级拒绝可诊断（`src/main/engine/engineCliUpdate.ts`）** —— 拒绝分支补 `log.warn`，文案改为「在本次运行之外启动的实例（可能是你手动启动的，也可能是上次异常退出的残留）」，`code`/`reason` 与「零文件变更」语义不变。
- **验证** —— 定向 `npx vitest run src/main/platform/{parentWatchdog,processIdentity,hostOrphanSweep}.test.ts src/main/engine/kimi/KapServerHost.test.ts src/main/engine/opencode/OpencodeServerHost.test.ts src/main/engine/engineCliUpdate.test.ts src/main/engine/dsh/dshHostRegistry.test.ts src/main/engine/dsh/DshServerHost.error.test.ts` → **8 文件 / 251 例全绿**（`KapServerHost` 34 例覆盖看门狗接线、fail-open、`stop()` 顺序、`waitHealthy` 失败成对清理、拒绝自家 child、外部 pid 死亡解锁）；`npm run typecheck` 四段 exit 0；按契约 417 **未跑全量**。详见 [04-12-engine-layer.md](04-12-engine-layer.md) 同日小节。
- **待用户实测** —— 重建启动后日志应见 `app.startup / orphan host swept`（自家 kimi 残留被清）；设置 › 引擎 › Kimi 点升级不再被 external-instance 挡住；在外部终端自起的 `kimi web` 仍应被复用为 external（不被清扫、不被杀），且此时升级**仍应被正确拒绝**。
- **行为口诀** —— **「先证归属再认亲：自家 child 不采纳、残留孤儿先清掉；闸门记住 pid，进程一死就放行」**。

## 2026-11-20 收口（kimi-code 2.7.0 对接与认证晋级 —— KAP 1.0.0 协议面换代）

> 用户提出「kimi 引擎更新了，做对接」。按 engine-upgrade skill 走 S1→S4，`kimi --version` 实测 **`2.7.0`**，`GET /api/v1/meta` 自报 `kimi_agent_protocol_version: "1.0.0"`（服务端内置 `kap.md` 亦写明 KAP `1.0.0` / CLI ≥ `v2.7.0`）。判据：**协议面换代（功能设计遗漏补齐，非纯 bug）** —— 不是加字段，而是同一批语义换了承载：`usage`→`context`、全局广播不再带 `session_id`、`GET /sessions/:id` 换了状态表达、`:abort`→`:cancel`、REST `/goal` 下线。旧适配器在 2.7.0 上会「静默失明」（水位不刷、全局刷新全丢、丢帧对账永远拿不到 `main_turn_active`、Goal 面 404），因此按 `isKap10Version()` 做**双代兼容**，2.6.2 语义零回退。

- **① 方言目录与帧判据（`dialect.ts` / `kapWireProtocol.ts` / `kapTranscriptTypes.ts` / `kimiWireDecoder.ts`）** —— WS agent feed 的 `usage` 帧在 KAP 1.0 改名 `context`（字段仍是 `context_tokens` / `max_context_tokens`），解码与 `AGENT_FEED_FRAME_TYPES` 与 `usage` 同口径；`agent` 帧 `status` 新增 `ended`（与 `idle` 同走 idle 宽限收尾，不再被当未知状态丢弃）。全局广播族 `session` / `workspace` / `invalidated` / `config` 与 `event.host.changed` 全部登记：`invalidated` / `config` / `session` 进 handled（并写明各自语义），`workspace` / `event.host.changed` / `event.capability.changed` 进 ignored（机房/宿主注册表遥测，对会话无影响）；`event.session.created` / `event.session.work_changed` / `session.meta.updated` 等 2.6 旧帧改判 ignored（1.0 不再发，登记只为可解释）。新增 `KAP_1_0_MIN_VERSION = '2.7.0'` 与纯函数 `isKap10Version()`（按核心 semver 比较，prerelease 不参与判定）。
- **② 无 `session_id` 的全局帧路由（`kapWsClient.ts`）** —— KAP 1.0 的全局广播**不带 `session_id`**（2.6 时代是 `session_id='__global__'`）。入站路由改为三分：命中会话帧 / 全局目标（`__global__`、`*`、或「无 `session_id` 且命中全局目录」）/ 其余。全局侧：`invalidated` 按 `kind`（`models` / `plugins`）**分键去抖** —— 同一 1s 窗口内的模型失效与插件失效不再互相覆盖（原来共用 `event.model_catalog.changed` 键，后到的会把先到的整条丢掉）；`config` 区分「带 `warnings` 且无 `changedFields` 的告警 telemetry」（**不触发刷新**）与「全量配置变更」（打 `fullRefresh` 标记绕过空 `changedFields` 过滤，等价于刷新目录 + skills + status）；`session` 按目标会话 id 隔离 —— 非本会话直接忽略，`archived` / `deleted`（或 `session.archived === true` 且不是 `restored`）走外部归档终态，其余转发 work_changed（含 `pending_interaction`，审批卡补拉不丢）。
- **③ 会话状态与取消的双代兼容（`KimiKapAdapter.ts`）** —— 取消：`2.7.0` 直连 `POST /sessions/:id:cancel`；`2.6.x` 仍走 `:abort`，且首次遇到 `404` / `400` 自动回落一次 `:cancel`（未知版本也能自救）。丢帧对账：`GET /sessions/:id` 在 1.0 不再回 `main_turn_active`，改认 `activity === 'idle' | 'background'` 为「本回合已收尾」；`turn` 与脱敏占位符（`<text:length=N>`）一律**保持等待**（漏收可自愈，误收会丢结果）。状态水合：1.0 的 `GET /sessions/:id` 也不回 `agent_config` / `usage`，模型 / 权限档 / plan / Swarm / Tower 回落读 main agent feed 快照（`agentFeedOf('main')`），且**缺字段不再把 `swarm` / `tower` 清零**（只认显式 boolean 才改状态）。
- **④ Goal 面改走 WS（`KimiKapAdapter.ts` / `kapEventStream.ts`）** —— 1.0 删除了 `GET /sessions/:id/goal`（实测 404），Goal 状态只剩 WS `goal` 帧 + `agent_config.goal_objective` / `goal_control` 写入。新增 `fetchGoalSnapshot()`：首次 404 即置「REST 不支持」并**停用 30s 轮询**（否则每 30s 一次 404 白刷）；`goal.updated` 帧把快照缓存进 `lastGoal`，`setGoal()` 改目标时据缓存判定「已有 Goal → 先 cancel 再建」（引擎 `goal.already_exists` 无 replace 面），`controlGoal('clear')` 同批清缓存与 `lastGoalStatus`。
- **⑤ 14 场景真机录制与原子晋级** —— `engine-wire-recorder --preflight`（probe `2.7.0`）→ `engine:doctor --evaluate --retry 2`：14/14 录制成功、真实 `KimiKapAdapter` 回放 `drive=ok`、`unclassifiedFrames=0`、native 能力面 **19/19**；差异未获人工理由前评估为 `BLOCKED`（不静默放行），审阅后 `engine:doctor --promote --write --accept-structural-change "<逐条 diff 理由>" --accept-review "<评估依据>"` **观察期**晋级：`test/snapshots/kimi/**` 换成 2.7.0 三件套、旧 2.6.2 归档 `test/snapshots/_archive/kimi/2.6.2/`（归档回放全绿）、台账 `kimi@2.7.0 live(probation)`（`evidenceSha256=7020efa95a4ee091260a2115ca5bb2ddf3298e3358c473fc436dac6a4b51243b`）+ 旧 2.6.2 置 `superseded`、认证清单 `kimi: []` + 观察期 `['2.7.0']`、覆盖总表 14 格 → `2.7.0`（`capability-probe` / `question-free-text` 仍是 `extra`）。另在 `/tmp` 跑通一次 `capability-probe` 实盘（725 帧正常收尾）后删除临时产物。
- **⑥ 录制 / 回放基建（`scripts/engine-recorders/constants.mjs` / `test/helpers/engineCompatibility/kimiDriver.ts` / `test/snapshot/kimi.replay.test.ts`）** —— 脱敏 `preserveKeys` 补 `change` / `activity` / `last_turn_outcome` / `pending_interaction`（`session` 广播的关键判据键，不保真会被占位串吞掉、回放断言无意义）；Fake KAP server 支持 `:cancel`；回放里「等第二次会话状态刷新」的等待次数改为**按录制实际命中的 `GET /sessions/:id` 条数**（KAP 1.0 比 2.6 少一次 GET，写死 2/3 会超时）。
- **验证** —— 定向全绿：`npx vitest run src/main/engine/kimi/ test/snapshot/kimi.replay.test.ts` → **24 文件 / 489 例**；与 `test/snapshot/productionComposition.smoke.test.ts` 联合 → **25 文件 / 513 例**；`test/conformance/capability.conformance.test.ts` **62 例**、`npm run test:engine-parity` **32 例**；`npm run typecheck`（node / web 全链静态守卫 / mobile / tests）**exit 0**；`engine-wire-recorder --selftest` **28 项**、`engine-doctor` / `engine-wire-diff` / `engine-protocol-diff` selftest 与 `engine:compat:guard`（Kimi 新增旁路 0）/ `engine:lifecycle:guard` / `conformance-provenance`（22/22）/ `engine-coverage-truth` / `verify:artifacts` 全部通过；`engine:doctor --status --engine kimi` → **`PROMOTED`**（`2.7.0` / `probe` / `eval=REVIEW`）。**提交面在隔离 worktree（HEAD + 本次提交内容）复验**：`npx tsc --noEmit -p tsconfig.node.json` 与 `-p test/tsconfig.json` **exit 0**、`test/engineCertification.snapshots.test.ts`（23 例）+ `test/engineScenarioCoverage.test.ts`（8 例）+ 本轮 Kimi 定向 489 例全绿（主工作树有并行会话的在途晋级改动，故提交面单独验）。按契约 417 **未跑全量**。
- **待用户实测** —— ① 新建 kimi 会话发普通对话：正文流式、应用内上下文水位随 `context` 帧刷新（不再停在 0）；② 回合中途点停止：回合干净落地、不卡「运行中」；③ 会话内建 Goal、改目标、清空 Goal：GoalBar 与引擎一致、无 404 报错；④ 开 Swarm / Tower 后断网重连：行条与模式栏状态仍在（不再被清零）；⑤ 审批、提问、计划模式、`/compact`、steer、子代理卡各一次：卡片正常收敛。
- **行为口诀** —— **「1.0 换帧不换义：`usage` 改叫 `context`、全局广播不带 `session_id`、旧 REST 端点按自报版本分支且一次回落就记住」**。

## 2026-11-25 对接收口（kimi-code 2.7.3 对接与认证晋级 —— 运行中 Goal 原地改写 / 子代理单独停止）

> 用户提出「kimi 引擎升级了，完成对接」。按 `engine-upgrade` skill 走 S1→S4：`kimi --version` 实测 **`2.7.3`**（本机 `@moonshot-ai/kimi-code` 2.7.3），`GET /api/v1/meta` 自报 KAP `1.0.0`（与 2.7.2 同代际）。判据：**功能设计遗漏（能力面补齐，非纯代码 bug）** —— ① 旧适配器把 Goal 改写规划成「先 `cancel` 再建」（2.7.0 的 profile 面确实没有 replace），于是 `supportsLiveGoalEdit` 缺省、`busy` 时 GoalBar 隐藏编辑入口；2.7.3 的服务端 `routes/sessionAgentConfig.ts` 已把 `goal_control` 扩到 `'edit'`（调 `IAgentGoalService.editGoalObjective`，只改目标、与活跃回合正交），降级判据失实。② 子代理只有「整回合取消」一条路 —— KAP 早有 WS `task.stop` 控制帧（`taskState` 回执带任务状态），但适配器未接；更底层的是 spawn 卡只写 `transcriptIds`、不写 `content.subagent.ids`，双端大窗按契约 343 判不出可停成员，入口根本不会渲染。

- **① Goal 运行时原地改写（`src/main/engine/kimi/KimiKapAdapter.ts` / `src/main/engine/EngineAdapter.ts` / `src/shared/engineCapabilities.ts`）** —— `supportsLiveGoalEdit = true`（能力面 `goalLiveEdit` 由 `unsupported` 转 `native`，`Steerable` / `Goalable` 的注释同步改写）。`setGoal()` 重写为三条分支：
  - **未完成 Goal（`active` / `paused` / `blocked`）** → `POST /sessions/{id}/profile` 下发 `{ agent_config: { goal_control:'edit', goal_objective, model? } }` **原地改写**，**不 cancel、不发 starter prompt、不打断在跑回合**；`busy` 时到此为止（回合结束后引擎按新目标续跑），空闲时 `paused`/`blocked` 补一次 `goal_control:'resume'`、`active` 补发 starter prompt。
  - **`complete` 态** → `replaceCompletedGoal()`（先 `cancel` 再重建，失败时回写原目标防「UI 显示旧 goal、引擎已无 goal」脱钩）；`busy` 时给可读拒绝（`当前 Goal 已完成，请先等待当前回合结束后再设新目标`），不再连坐杀在跑回合。
  - **错误码分流**：`40914 GOAL_NOT_FOUND` → 清本地缓存重走创建（服务端已无 goal 的竞态）；`40915 GOAL_STATUS_INVALID` → 空闲走 complete 分支、忙时拒绝；其余错误原样上抛。每次 profile 写入同批带 `model`（`applyAgentConfig` 先 `setModel` 再 `editGoalObjective`），goal driver 的续跑回合不再可能报「Model not set」。
- **② 子代理单独停止（`cancelSubagent` / `subagent.ids` / WS 控制通道）** ——
  - `KapWsClient.sendControlRequest(payload, timeoutMs = 15_000)`：发帧时挂 `request_id`（`randomUUID`），入站 `response` 帧先按 `pendingControlRequests` 精确配对解决，未命中才回落到原 `onControlResponse`；超时、发送抛错、`closeSocket` / socket `close` 成批 reject，定时器 `unref()`（不吊住进程）。
  - `KapTranscriptIngressTasks.findTaskBySubagentId(subagentId)`：遍历各 agent 投影的 tasks，按 `task.agentId === subagentId && kind === 'subagent'`（回落 `task_id === subagentId`）返回 `{ ownerAgentId, taskId, state }`，优先返回非终态命中。
  - `KimiKapAdapter.cancelSubagent(subagentId)`（新增 `SubagentInspectable` 面）：未启动 / 已终止 / 本地任务已是终态 → `false`；否则发 `{ type:'task.stop', session_id, agent_id: ownerAgentId, task_id }`；回执 `40401` / `40406` → `false`，其余 `code !== 0` 抛 `KapApiError`；回执里任务已 `ended(completed|failed|timed_out|lost)` 也返回 `false`（no-op 成功，已结束就没什么可停的）。
  - 卡面寻址：`decodeKapSubagentSpawnFrame` 在 `accepted` 时给 `content.subagent` 加 `ids: [childAgentId]`；`KapSubagentEvents` 同一语义写入 spawn 帧、终态 / 取消收口时 `ids: []` 并保留 `transcriptIds` / `model` / `agentType`（终态帧与取消帧新增可选 `subagent` 透传）—— 模型徽标、大窗 ⤢ 成员历史与「停止子代理」三者不互相顶掉。
- **③ 2.7.3 错误码与通知（`kapCommon.ts` / `kapTranscriptIngressTasks.ts`）** —— `KAP_ERROR_META` 只按上游 `llm-adapter/protocol/errors.ts` / `profile/errors.ts` 已核实码扩表：`provider.api_error`（provider）/ `provider.auth_error`（provider, 非瞬时）/ `provider.connection_error`（provider, 瞬时）/ `provider.filtered`（provider, 非瞬时）/ `context.overflow`（provider, 瞬时）；未登记码仍回落 engine/非瞬时/非配额并记 `unknown-error-code`（契约 496 不变）。`handleNotice()` 对 `model.not_configured` 的 warning 出可执行提示（`所选模型「<alias>」未配置或已失效，请切换模型或检查配置`），不再只把别名回显给用户。
- **④ 认证晋级与取证** —— `engine-wire-recorder` 真机重录三个辅助探针：`capability-probe`（714 帧，`capabilityProbe.goalLiveEdit: true`）、`question-free-text`（963 帧）、`steer-ack`（2113 帧，`steer consumption confirmed`）；`engine-doctor --engine kimi --scenarios <14 正式场景> --evaluate --stage-expected-diff --promote --write --accept-review "<逐条 diff 理由>"` 晋级：`test/snapshots/kimi/**` 全部换成 2.7.3 三件套（14/14 `drive=ok`、wire 结构差异 **0**、未分类帧 0、native 能力面 **21/21**、`evidenceSha256=06db1f7a19f771ff58517aa37f954f74dcef625500d5a20b0abbc9c5d63e5893`）→ `ENGINE_PROBATION_VERSIONS.kimi = ['2.7.3']`、`ENGINE_CERTIFIED_VERSIONS.kimi = []`；旧 2.7.2 全量归档 `test/snapshots/_archive/kimi/2.7.2/` 并在台账置 `superseded`；`question-background` 合成夹具（`2.7.2-synthetic`）不入归档、原位留在 live；`node scripts/engine-scenario-coverage.mjs --write` 后覆盖表 **136 格 / 未登记漂移 0**。
- **⑤ 真机探针（`HOME` 指向真实 kimi 账户目录，不写盘）** —— ① Goal：starter 回合 `busy = true` 时 `setGoal('…')` → WS 推新目标 `goal.update`、在跑回合未被取消并正常 `stopReason: "end_turn"`、`controlGoal('clear')` 后回落 `goal: null`；② 子代理：主会话派生的后台子代理卡带 `content.subagent.ids: ['agent-0']` → `cancelSubagent('agent-0')` **201ms** 返回 `true`、卡立即 `canceled` + `ids` 消失 + `background.task.settled(canceled)`，主回合照常 `end_turn`。
- **⑥ 单测 / 锚点更新** —— `KimiKapAdapter.test.ts`（`cancelSubagent` 用真实 WS 推 `response` 帧覆盖成功 / 已终态 / `40406` / 未知 task 四态；`setGoal` 覆盖 edit / resume / complete-busy 拒绝 / `40914` 兜底）、`kapCommon.test.ts`（错误码白名单 + 四码归类）、`kapTranscriptIngress.test.ts`（`model.not_configured` notice）、`engineAdapterFacet.test.ts`（kimi 增 `SubagentInspectable`）、`engineCapabilities.test.ts`（`goalLiveEdit` native = codex + kimi）、`test/conformance/capability.anchors.test.ts`（新增 `kimi.goalLiveEdit` 锚点）、`test/engineCapabilityScenarioProbe.test.ts`（`steer-ack` 期望引擎补 kimi）。
- **验证** —— 定向 `npx vitest run src/main/engine/kimi/ src/main/engine/engineAdapterFacet.test.ts test/engineCapabilities.test.ts test/conformance/capability.anchors.test.ts test/conformance/capability.conformance.test.ts` → **26 文件 / 727 例全绿**；`npx vitest run test/snapshot/kimi.replay.test.ts` → **50 例全绿**（14 场景 + `question-background` + 权威对账）；34 文件 / 925 例联合跑 **922 通过**，3 例红均属并行会话在途（`omp/question-choice-free-text` 夹具缺 `Other` select 帧、`dsh@0.2.2-rc.5` 台账 sha 与现场不符、一次满载下 `kimi/steer` 的 `idleStatusCount` 时序抖动 —— 单跑 `kimi.replay` 50/50 全绿）；`npm run typecheck` 四段 exit 0、`npm run build:mobile` 通过、`engine:lifecycle:guard` / `engine-scenario-coverage --check --fail-on-drift` / `engine:doctor --capability-audit --engine kimi`（native 21/21、缺口 0）通过。按契约 417 **未跑全量**。
- **待用户实测** —— ① Kimi 2.7.3 会话 Goal 回合 `running` 未结束时改目标：GoalBar 即时切到新目标、当前回合不被打断、结束后按新目标续跑；② 派发长跑后台子代理后，在任务卡执行详情大窗点「停止子代理」：只该成员 `canceled`、停止入口消失，主会话后续输出不断。
- **行为口诀** —— **「改目标不杀回合：edit 原地换，忙时不重建；子代理只停自己那张卡：有 ids 才有按钮，task.stop 不连坐主回合」**。

## 2026-11-26 对接收口（kimi-code 2.8.0 对接与认证晋级 —— 回合收口改 `continuation` · 静态只读 Bash 自动放行）

> 用户提出「/engine-upgrade kimi更新了做好适配」。按 `engine-upgrade` skill 走 S1→S4：`kimi --version` 实测 **`2.8.0`**（`@moonshot-ai/kimi-code`），`GET /api/v1/meta` 仍自报 KAP `1.0.0`（与 2.7.3 同代际，最低支持版本仍 `2.7.2`）。判据：**协议面纯增量 + 一处权限策略变化（能力补齐，非纯代码 bug）** —— 三条结构命中全是新增可选字段，唯一行为变化是上游把「静态只读 Bash 命令」纳入自动放行；现有适配器不会因此失明，但 `approval` 探针的触发条件与 `steer` 回放的状态条数会变。

- **① 上游 2.8.0 变更面（`packages/kap-server` + `packages/agent-core-v2`）**
  - `in:ws:session` 增 `workspace_root` / `environment_id`（上游「name the session project root and agent location」）；`turn.ended` 与 `in:ws:turns[]` 增 `continuation: 'turn' | 'background' | 'none'`（上游「replace `turn.ended` `loopEnd` with `continuation`」，供客户端区分「还有续跑回合 / 转后台 / 真结束」）。两者皆为可选、与既有字段共存。
  - 新增 `BashReadOnlyApprovePermissionPolicyService`（`feat(agent-core-v2): approve statically read-only Bash commands`）：`manual`（Always Ask）档下**静态可判定为只读**的 Bash 命令（`echo` / `cat` / `ls` 一类）自动 `approve`，不再产生 `interaction(approval)`；策略链中 `dangerous-command-ask` 仍排在其之前，`rm -rf` 等危险命令与写盘命令照旧逐条询问。
  - 其余上游新增（`/context/summary` / `/context/items` / `sessions/{id}:continue` / `:close` / `predict-prompt` / `agent_close` / `@Sessions` 引用 / 媒体引用失败回退等）均属上游 Web/Desktop 自用面，本端未接、不引入兼容负担。
- **② 适配器改动（`src/main/engine/kimi/`）** —— `kapTranscriptTypes.ts` 的 `ConversationTurnHeader` 补可选 `continuation?: 'turn' | 'background' | 'none'`（仅类型保真，不参与收尾判据）；`KimiKapAdapter.ts` 抽出 `emitIdleIfTurnOwnsSession(localTurn)` 替换 `prompt()` / `runSkill()` 的 `finally` 里裸发 `idle`：仅当「未销毁 + 无在途前台 / 后台 / 压缩回合 + `this.turnId === localTurn` + 非 `terminatedByEngine`」才兜底发 `idle`。修复前 `steer` 续跑回合已由 `kapEventStream` 收口并发出 `idle`，旧回合 `finally` 微任务恢复后又补发第二条 → 回放快照 `idleStatusCount` 3 vs 2 抖动（真机复测捕捉；属时序 bug，按 `BP-ENG-024` 计次）。
- **③ 取证工具链适配（`scripts/`）** ——
  - `engine-wire-recorder.mjs`：`approval` 新增 `promptByEngine.kimi`，经 native Bash 向工作区外 `/var/tmp/wire-approval-probe-kimi.txt` 重定向写入并回显（只读 `echo` 已被上游自动放行，旧通用探针会恒判「引擎未走审批路径」），提示词显式禁 Read/Write/Edit 兜底；`engine-recorders/selftest.mjs` 同步正/反例（必须点名 native Bash、必须写工作区外绝对路径、不得出现 kimi 不支持的 `sandbox_permissions`）。
  - `engine-doctor.mjs`：晋级保留名单从只认覆盖表 `extra` 扩到 `extra` + `legacy` —— `kimi/question-background`（`2.7.2-synthetic` 确定性事故回归夹具，登记在 `engine-scenario-gaps.json#legacyAccepted`）不再被晋级归档出 live，避免合成夹具回放与覆盖守恒被打断（契约 644 同步扩写为「`extra` 或 `legacy` 合成回归夹具」）。
- **④ 14 场景真机取证（探针 `deepseek/deepseek-flash`）** —— 14 个正式场景全部 `recorded`（`engineVersion=2.8.0`、`engineVersionSource=probe`），真实 `KimiKapAdapter` 回放 **14/14 `drive=ok`**、`unclassifiedFrames` 0、census 无新增/消失帧、native 能力面 **21/21**；另在真实账户下录通 `question-background`（`stopReason=background`）、`steer-during-tool`、`steer-with-background` 三个探针（仅作现场证据，不进认证夹具）。
  - 结构差异：`approval` 8（run1 模型省略可选 `tool_input_display.description` / `input.description`，run2 仅 3 条增量 → 方差 5 < 结构 8，`expectedDiff` 判 `VALUE_ONLY`）、`shell` 27 / `shell-error` 31（只读 Bash 自动放行后 0 审批交互，`shell-error` 另有模型可选 `description`）、其余 10 场景 3–4 条（`session.workspace_root` / `environment_id` / `turn.continuation`，`resume` 另含 `turns[].continuation`）。
- **⑤ 语义 diff 判读（staging `expected.json`：CLEAN=1 / VALUE_ONLY=5 / SEMANTIC_CHANGED=8）** —— `cancel` `CLEAN`；`approval` / `basic-turn` / `plan` / `resume` / `steer` `VALUE_ONLY`（仅 `_mergedLength` / `usage` / `contextUsed` 与会话 id 波动）；`shell` / `shell-error` 因只读 Bash 自动放行不再出现 `permission.request` / `permission.resolved` 与 `POST /interactions`（非只读命令如工作区外写入仍触发审批，`approval` 场景即为反证）；`background` / `compact` / `edit` / `question` / `question-multi` / `subagent` 仅模型 `thinking.delta` 有无与次序、`question` 选项数 3 → 4（`opt_0_2` + `skip`）、`compact` 少一条事件 —— 按契约 598 属非不变量时序 / 模型文本选择，回合起收、`stopReason`、工具卡终态、后台任务账本、提问与子代理收口全部保持。
- **⑥ 观察期原子晋级与验证** —— `engine:doctor --engine kimi --from <14 场景候选> --evaluate --stage-expected-diff --promote --write` 唯一写口：14 场景三件套写入 `test/snapshots/kimi/**`，旧 live 全量归档 `test/snapshots/_archive/kimi/2.7.3/`；台账 `2.7.3 → superseded`、`2.8.0 live(probation)`（`evidenceSha256=8c97af06c8be85174aa32779281cfc4b49f413a9a74e9a21d7cab9b0144da39a`），`ENGINE_CERTIFIED_VERSIONS.kimi = []` + `ENGINE_PROBATION_VERSIONS.kimi = ['2.8.0']`（FlightRecorder 自动护航）。归档回滚校验：`2.7.2` / `2.7.3` 14/14 回放通过，`2.7.0` 低于最低支持版本，`2.5.2` / `2.6.2` 属旧 `kimi.kap.wire.v2` 代际不可回放 → `rollbackCompatible: false` / `wireCompatible: false` 如实记账。覆盖总表 18 格（14 `covered` + 3 `extra` + 1 `legacy`）重生成；`capability-probe` / `question-free-text` / `steer-ack` 同步重录为 `2.8.0`（能力面对照 `2.7.3` 无变化）。验证：`npm run typecheck` 四段 exit 0、`run-gates engine-upgrade --engine kimi` **17/17**、定向终态 **33 文件 / 702 例**（含 `kimi.replay` 50 例与 `src/main/engine/kimi/` 23 文件 491 例）全绿；按契约 417 **未跑全量**。
- **待用户实测** —— ① 设置 › 引擎显示 `kimi 2.8.0` 并按观察期轻提示呈现；② `Always Ask` 档下只读 Bash（如 `echo ok`）直接放行、工作区外写入仍弹审批卡且同意后干净回 `idle`；③ 流式回合中发 `steer`：续跑并入第二回合，结束后只回落一次 `idle`；④ 审批 / 提问 / `/compact` / 后台任务 / 子代理卡各一次，终态正常；观察期稳定后若要转正，执行 `node scripts/engine-doctor.mjs --engine kimi --promote --graduate --write`。
- **行为口诀** —— **「只读放行不等于免审批：静态只读命令引擎自己签，写盘仍要问；回合的 `idle` 只许回合主人发一次，续跑接手后旧 `finally` 必须闭口」**。

## 2026-12-01 对接收口（kimi-code 2.8.1 对接与认证转正 —— 协议产物零差异 · 模型可选入参噪声按引擎声明归一）

> 用户提出「kimi 引擎版本升级了，做好适配」。按 `engine-upgrade` skill 走 S1→S4：`kimi --version` 实测 **`2.8.1`**，认证台账停在 `2.8.0`（观察期）。判据：**补丁版零协议差异 → 适配器零改动**；唯一工程改动是取证工具链把「模型可选入参的存在性翻转」按引擎声明归入噪声（否则升级被 `INCONCLUSIVE` 误堵），非用户可见功能。

- **① 上游 2.8.1 变更面（`@moonshot-ai/kimi-code@2.8.0..@2.8.1`）**
  - `toolSelectService`：原生工具 unload 消息只对「同一请求里此前声明过、且尚未卸载」的动态工具发射，修 `unloaded_tool` 会话错误（纯模型侧提示塑形，不改 KAP wire）。
  - `@moonshot-ai/core`：Gemini / Vertex 请求取消即断开底层连接，并即时上报流式 usage。
  - `packages/kap-server/src/protocol` 与 `agent-core-v2/src/agent/tools` 零改动。
- **② 协议产物 diff** —— `npm run engine:protocol:diff --engine kimi --from @moonshot-ai/kimi-code@2.8.0 --to @moonshot-ai/kimi-code@2.8.1`：**结构变化 0**（95 个协议产物文件逐字相同，`$defs` +0/−0、`required` 删除 0、属性删除 0）。同版本 `GET /api/v1/meta` 仍自报 KAP `1.0.0`。
- **③ 14 场景真机取证与方差收口** —— 14 个正式场景全部 `recorded`（`engineVersion=2.8.1`、`engineVersionSource=probe`），真实 `KimiKapAdapter` 回放 **14/14 `drive=ok`**、`unclassifiedFrames=0`、census 零新增/消失帧、native 能力面 **21/21**。首轮 `--strict-auto` 在 3 个场景判 `INCONCLUSIVE`（方差 ≥ 与基线差异）：
  - `basic-turn`：模型偶发 reasoning item（携带 `$.item.started_at`），同版本两遍一遍有、一遍无；
  - `background`：10s 心跳 `in:ws:ping` / `out:ws:pong` 数量随录制时长漂移（run1=4 处、run2=12 处），2.8.0 基线整段无心跳；
  - `shell-error`：Bash 工具入参 `description` 是模型可选写的人写标题 —— 连录两轮各 3 遍，第一轮 run1 省略 / run2、run3 带，第二轮反向翻转，同版本结构方差恒为 4。
  - 收口：前两者重录即收敛（结构差异 0）；`description` 按 pi / omp / agy 既有口径在 `scripts/engine-candidate-eval.mjs` 新增 `KIMI_OPTIONAL_LEAF_PATHS`（`$.item|set.input|display.description`、`$.request.tool_input_display.description`），走 `optionalLeafPaths` **只豁免「一侧缺席、另一侧单个 string」的存在性翻转**，`string → object` 类型退化与消费字段的删除/改名照常阻断；`scripts/engine-wire-diff.test.ts` 补正反例（豁免生效 / 不配豁免必红 / 类型退化必红）。
- **④ 单写口晋级（直接转正）** —— 合并候选根 `--from … --promote --write --accept-review … --graduate`：14 场景三件套写入 `test/snapshots/kimi/**`，2.8.0 全量归档 `test/snapshots/_archive/kimi/2.8.0/`；台账 `2.8.0 → superseded`、`2.8.1 live(certified)`；`ENGINE_CERTIFIED_VERSIONS.kimi = ['2.8.1']`，`ENGINE_PROBATION_VERSIONS` 移除 kimi。直接转正依据：协议产物零变化、适配器零改动；2.8.0 观察期两笔 FlightRecorder 事故包回放 `passed=true`（`turn.open-at-finalize` 属有界缓冲截断产物、台账记 ci-only，非运行时违例）。
- **⑤ 语义 diff 判读（staging `expected.json`：CLEAN=3 / VALUE_ONLY=8 / SEMANTIC_CHANGED=3）** —— `cancel` / `compact` / `resume` `CLEAN`；`approval` / `basic-turn` / `edit` / `plan` / `question` / `question-multi` / `shell` / `steer` `VALUE_ONLY`（仅 `_mergedLength`、`usage.contextUsed` 等单次录制字面值，契约 598 非不变量）；`background` 少 `permission.request` / `permission.resolved` 并多 `thinking.delta`（只读 Bash 从 2.8.0 起直放 + 模型思考块有无）、`shell-error` `thinking.delta` ↔ `text.delta` 使 `eventTypes` 14→13、`subagent` 的 `subagent.stats.totalTokens` 15688→15723 及 `subagent.ids` 波动 —— 均为模型侧流式差异，卡片/提问/审批/子代理外观不变。
- **⑥ 覆盖表与漂移登记** —— `scripts/engine-scenario-coverage.json` 的 14 个 kimi 行同步 `2.8.1`；`scripts/engine-scenario-gaps.json#versionDrift` 登记 kimi：能力探针 `capability-probe` / `question-free-text` / `steer-ack` 保留 2.8.0（extra 辅助证据，不进认证场景集），`driftEngines=4` / `unregisteredDrift=0`。
- **验证与待实测** —— `scripts/engine-wire-diff.test.ts` **24 例全绿**（含新增 3 断言）；`test/snapshot/kimi.replay.test.ts` + `test/snapshot/productionComposition.smoke.test.ts` 通过；不变量族 7 文件 **235 例全绿**、`test/engineScenarioCoverage.test.ts` 8 例通过；`engine-upgrade` 聚合的 decoder / replay / smoke / doctor·recorder·wire-diff·protocol-diff selftest / lifecycle / fixture-privacy / contract-binding / parity / coverage-truth 全绿；`engine-capability-evidence --check --engine kimi` 与晋级前一致（`proven=1` / `unproven=1` `totalToolUseCount` / `deferred=1` `totalDurationMs`，`contradiction=0` / `sideChannelErrors=0`）。`typecheck` 当时被并行会话在途文件 `cliUpdateState.ts` / `cliUpdateRollback.ts` 的编译错误阻断（错误清单不含本对话文件）；`engine:compat:guard` / `engine-fixture:guard` / `engineCertification.snapshots` 红项分别为他会话测试文件新增断言、历史提交 `9abb31ee` 缺 dsh 夹具、codex / antigravity 在途台账错位，均非本对话改动。按契约 417 **未跑全量**。**待用户实测**：① 设置 › 引擎显示 `kimi 2.8.1` 且无「未认证」徽标；② 新建会话发一轮工具调用 + 一次审批（工作区外写入）+ 一次子代理，卡片/审批/子代理卡外观与终态正常；③ 设置 › 诊断无新增 kimi 协议告警。
- **行为口诀** —— **「协议产物零差异的补丁版零适配；方差被模型可选入参吃满时，按引擎声明 `optionalLeafPaths` 只放过存在性翻转 —— 类型退化与消费字段照常阻断」**。

## 2026-12-01 收口（子代理回合收尾 idle 守卫换代 —— `emitIdleIfTurnOwnsSession` → `emitIdleIfSessionQuiescent` · 终局活性不变量）

> 用户报「Windows 上 head 最新代码 + 最新版 kimi 的会话，回合已正常 `end_turn` 收尾，`status` 却卡在 `running`」；审核确认属纯代码 bug（守卫令牌误用）+ 门禁功能设计遗漏，与上游协议版本无关。本小节取代上一节（2.8.0）里的 `emitIdleIfTurnOwnsSession(localTurn)` 守卫描述，以本处为准。

- **现场** —— 会话 `54dc65dc…`（`kimi/k3.1-pro`、`yolo`）：`turn_end / end_turn` 已落库、`completedAt` 已写、`prompt turn completed ms=2874937`，但 `status` 仍 `running` 直到重启；期间输入框恒显「执行中…（可继续输入，发送即排队）」、新消息只进队列（`blockedBy: 'status'`）、点停止无效。横向对照：同机无子代理的 kimi 会话正常落 `idle`，唯一带原生子代理（`agent-0`）的会话就是这条。
- **根因** —— 唯一 idle 出口用 `this.turnId === localTurn` 当「本回合是否仍拥有收尾权」，而 `this.turnId` 是 `turnSettlement.nextTurnId` 的只增高水位；主回合派 kimi 原生子代理时，`kapTurnBinding` 给非 main agent 的 transcript 分配 `nextTurnId + 1` 并回写主适配器计数器 → 主回合 `localTurn = 1`、收尾时 `this.turnId = 2` → 判「已被接管」，静默跳过唯一的 `session.status('idle')`。
- **改法** —— `KimiKapAdapter.emitIdleIfSessionQuiescent()` 取代原守卫：`extraTurnActive = turnSettlement.isTurnActive() || active || bgTurns.size > 0 || compactTurn || 阻塞审批 / 提问`，命中时不补发，否则交内核 `TurnLifecycleKernel.emitIdleIfQuiescent`（幂等靠 `emittedStatus` 真实发射闩，只由 canonical 实际发出的 `session.status` 帧更新；`error` / `closed` 永不补 `idle`）；`prompt()` / `runSkill()` 的 finally、`bgTurn` / `compactTurn` 收尾全部走这一出口。看门狗 `onTurnWatchdogFire` / `onTurnWatchdogKill` 报错归因改 `this.active.localTurn`（不再挂到高水位编号上）；`KapEventStream` 在 `mainAgentId` 未就绪时 `fromMain` 收紧为「无 agentId 或 `KAP_MAIN_AGENT_ID`」（子代理 `turns.removed` 不再可能撞号结算主回合）。**不动**：`kapTurnBinding` 的编号分配（子代理 transcript 仍需独立编号做投影隔离）、`cancel()` 不加强制 idle 兜底（无活跃回合时本就无可中断对象）。
- **验证与待实测** —— `ir.test.ts` 新增发射闩用例（`initialState:'idle'` 不预置、重复 finally 去重、`turn.started` 复位、契约 600 的 error/closed 边界），`KimiKapAdapter.test.ts` 新增「主回合 + 子代理 transcript 推进编号 → 必发 idle」「`runSkill` 同规」「v1 steer 续跑不重发第二条 idle」「WS 重连对账后落 idle」「阻塞审批不误发」，`kapEventStream.test.ts` 新增未登记非 main `turn.ended` 与 `finishCompactTurn` / `bgTurn` 静默收口；四文件 + 内核/台账/不变量相关共 10 文件 **620 例**全绿，`test/snapshot/kimi.replay.test.ts` 50 例全绿（`kimi/subagent` 恢复尾部 `idle`）。按契约 417 **未跑全量**。**待用户实测**：派一次原生子代理、等回合结束后看 `sessions.json` 应为 `idle` 且保留 `completedAt`，下一条消息直接派发；停止 / steer / 审批行为不变。

> 行为口诀：**「idle 只许由『还活着的回合』放行，不许由『下一个编号』放行」**。

## ⏳ kimi 升级时必查清单（挂账项）

> 以下各项**当前实现已按现有引擎能力定稿**，属上游行为/字段所限的降级或语义差异；**每次 kimi-code 升级时必须逐条复核**，上游变化即可摘除并改走新行为。

- **[ ] 1. 危险命令守卫（dangerous-command guard）在 yolo 档是否仍对 `rm -rf` 类命令强制逐条审批、「本会话总是允许」是否仍无法覆盖**（2026-10-09 挂账，用户报障「这个对话已经 yolo 模式为何一直弹出权限申请」） —— 影响「YOLO = 免审批」的产品承诺：kimi 会话选 YOLO 后，含 `rm -rf` 的 Bash 命令**仍逐条弹审批卡**。
  - **现状（kimi-code 2.1.1 源码级核验；行号随版本漂移，按符号名搜）**：引擎权限策略链 `AgentPermissionPolicyService.policies`（`dist/main.mjs`）按序求值、**首个非 undefined 结果即返回**；`dangerous-command-ask`（`DangerousCommandAskPermissionPolicyService`）排在 `yolo-mode-approve` 与 `session-approval-history` **之前**。其 `evaluate` 对 **Bash** 工具命令做 shell 解析：`auto` 档**整条跳过**（`if mode === "auto" return`）；`yolo` 档对 `dangerous` 判定**仍返回 `{kind:"ask"}`**（仅 `unanalyzable` 判定被 yolo 放过）。`rm -rf` 的豁免面只有「操作数全落在 `/tmp` / `/temp`」（`RM_SAFE_TEMP_ROOTS`）——项目目录内的 `rm -rf _use`、`rm -rf _tmp_e2e_*` 等**全部命中 dangerous**。守卫可整体关闭：`config.toml` 的 `[permission] dangerous_command_guard = false`（env `KIMI_CODE_DANGEROUS_COMMAND_GUARD=false` 同义），默认开；非交互式引导（`bootstrap.args.nonInteractive`）下该守卫**不装入**策略链。
  - **2026-10-22 复核（kimi-code 2.3.0 / PR #4250）**：该开关语义已扩展 —— `dangerous_command_guard = false` 现在关闭**全部内置守卫确认策略**：危险命令、敏感文件（`.env` / `id_rsa`）、git 控制路径；不再只关 dangerous-command。默认仍 `true`。策略链顺序与 yolo/auto 行为未变（yolo 仍对 dangerous ask；auto 整条跳过但禁用 `AskUserQuestion`），所以本条主结论**继续成立**，但「用户可选应对 ①」的安全代价要按三条守卫一起算。
  - **2026-11-26 复核（kimi-code 2.8.0）**：策略链新增 `BashReadOnlyApprovePermissionPolicyService`（排在 `yolo-mode-approve` / `default-tool-approve` / `git-cwd-write-approve` 之后、`fallback-ask` 之前），只对静态判定的只读命令自动放行；`dangerous-command-ask` 仍排在其前，yolo 对 dangerous 仍逐条 ask，本条主结论不变。副作用：只读 `echo` / `cat` 不再弹审批卡，录制器 `approval` 场景因此改用「工作区外重定向写入」触发真实审批。
  - **2026-12-01 复核（kimi-code 2.8.1）**：2.8.0→2.8.1 只改动态工具卸载与 Gemini / Vertex 取消、用量上报，`packages/kap-server` 与权限策略链零改动，`BashReadOnlyApprovePermissionPolicyService` 与 `dangerous-command-ask` 的相对顺序未变，本条主结论继续成立。
  - **「本会话总是允许」对它无效的双重原因（均为引擎设计）**：① **策略链顺序** —— 危险命令的 `ask` 在 `session-approval-history` 被查询**之前**就已返回，会话级允许规则根本到不了这一步（决定性）；② Bash 的会话规则是**命令字面量 pattern**（`literalRulePattern(name, args.command)`），命令文本一变即不匹配。
  - **精确反例（真机，2026-10-09，会话 `d58a8a60`「qoder工具调用报错」，engine session `session_6b66f875`）**：引擎 `/status` 实报 `permission:"yolo"`（客户端 sessions.json 同为 yolo，两侧一致）；会话内多轮清理类命令（跑测试后清 `_use` / `_acc` / `_tmp_e2e_*`）——消息库 **18 张审批卡 18/18 含 `rm -rf`**（无一张是不含 rm -rf 的命令）；用户点「本会话总是允许」16 次、「允许」2 次，卡片照旧逐条弹出。**非本端缺陷**：适配器如实投射引擎挂起的 approvals（`surfaceApproval`），引擎侧确实在问。
  - **底线（已保证）**：本端**不做**任何自动批准/静默丢弃 —— yolo 下卡面如实弹出、可正常应答（`answerPermission` → `POST /sessions/{id}/interactions/{id}`）；「切到 auto/yolo 时挂起审批卡自动放行一次」的既有设置联动不受影响（那是**档位热切**的一次性放行，不是对 dangerous 的特例）。**2026-10-30 补**：kimi 侧此前缺该联动（切档后旧卡仍挂着等应答），现已在 `setMode` 补齐为一次性放行，与 dsh / opencode 同口径；**到达即放行仍禁止**（否则静默绕过引擎的危险命令守卫），详见下方「2026-10-30 对接收口」。
  - **反直觉点（如实向用户解释）**：kimi 引擎里 **auto 档比 yolo 档更宽松** —— auto 被视作「无人可问」而整条跳过守卫（连 `rm -rf` 也放行，代价是 `AskUserQuestion` 被引擎禁用）；yolo 反而保留危险命令确认。选 YOLO 仍见审批卡属引擎语义，不是档位没生效。
  - **用户可选应对（均已核实；本端零代码改动）**：① `~/.kimi-code/config.toml` 加 `[permission]` `dangerous_command_guard = false` 后重启 kimi 服务 —— yolo 下不再弹（2.3.0 起代价：危险命令、敏感文件、git 控制路径都不再有引擎侧确认）；② 会话档位切「全自动（auto）」—— 守卫整条跳过（代价：模型不能再向用户提问）；③ 保持现状，把弹卡当 `rm -rf` 的最后一道保险。
  - **升级后怎么做**：① 在新版包内搜符号 `DangerousCommandAskPermissionPolicyService` / `dangerous-command-ask`，核验 `evaluate` 的 yolo 分支是否仍对 `dangerous` 返回 ask、auto 是否仍整条跳过；② 核验策略链顺序（`dangerous-command-ask` 与 `yolo-mode-approve` / `session-approval-history` 的相对位置）；③ 核验 `permission.dangerousCommandGuard` 配置键与 `KIMI_CODE_DANGEROUS_COMMAND_GUARD` env 是否仍存在、豁免面（`RM_SAFE_TEMP_ROOTS`）是否扩大；④ 上游若改为「yolo 跳过 dangerous」或「会话允许可覆盖 dangerous」——本端**零代码改动**即自动生效（卡不再弹），届时摘除本条挂账并把「auto 比 yolo 宽松」段从本文件 / `index.md` 删掉（**不留已不存在行为的描述**）；⑤ 上游若新增按项目/目录的豁免面，再评估是否在设置页暴露开关。

- **[ ] 2. NotifyUser 实验面与 `/models` 迁移字段（`upgrade` / `retired_default`）**（2026-10-20 挂账，2026-10-22 部分解除） —— 当前 `notify_user` 默认关、kap-server 硬编码声明 `update_panel` 能力（嵌入宿主无法拒收），本端只在工具卡层兜底；`upgrade{model,migration_markdown,retirement_at}` 与 `event.model_catalog.changed.retired_default` **已于 kimi-code 2.3.0（2026-10-21）正式发布**，本端已消费 `retired_default`（系统公告）、`upgrade` 已解析但**选择器徽标 UI 未接线**。
  - **升级后怎么做**：① 核验 `notify_user` flag/env 与宿主能力闸口是否新增可拒绝通道（若可拒绝，在 `KapServerHost` 声明能力面并在 UI 暴露开关）；② 核验 `/models` 是否正式下发 `upgrade`（2.3.0 已下发，按 2026-10-22 对接收口 §B.5 接线迁移提示与目录刷新）；③ 核验结果帧输出样板是否变化（`notifyUserTool.ts` 的固定回执串），变了要同步 `notifyToolCalls` 守卫的假设；④ 核验 `event.model_catalog.changed.retired_default` 的 `from/to/from_display_name` 是否仍为当前 wire 形态。

- **[ ] 3. 多客户端会话锁 / 空闲回收 / 全局事件（2026-10-22 新挂账）** —— 2.3.0 引入跨进程 `40931/40932` 与 `:takeover`、30 分钟 idle reclaim（`KIMI_CODE_SESSION_IDLE_RECLAIM_MS`）、以及 `session_id='__global__'` 的全局事件族。CyberSlots 已接结构化错误 / 可安全重放退避 / takeover·reload·restore / 全局事件 / 终态收口（见上方「落地状态」）；本条保留为**每次升级后的复核清单**。
  - **升级后怎么做**：① 核验错误码仍为 `40931 SESSION_OCCUPIED` / `40932 SESSION_STALE`，**信封顶层** `details.holder` 是否仍带 `pid/hostname/clientIdentity`（`data` 恒为 null，holder 可缺省）；② 核验 `POST /sessions/{id}:takeover` / `:reload` / `:restore` 路由仍在，`:reload` 忙时仍回 40901；③ 核验 idle reclaim 默认值与 env 名未变，`SessionEnd` 是否仍不在 idle unload 触发；④ 核验 `GLOBAL_SESSION_ID` 仍为 `__global__`，全局事件是否仍走独立 journal（处理时不得更新会话游标）——**2.7.0（KAP 1.0.0）起该判据已扩为「无 `session_id` 且命中全局目录」，`__global__` 只是其中一种形态**（见上方 2026-11-20 小节 ②，既有的 `*` 哨兵与 1.0 的无 `session_id` 广播同走全局分支）；⑤ 核验 `skill :activate` 是否已幂等（幂等后可放宽「不重试」结论）、`goal resume` 的 40931 抛出点是否已移到生命周期应用之前。

- **[ ] 4. `POST /sessions/{id}:wait` 是否改用（2026-11-20 新挂账）** —— KAP 1.0 新增 `:wait`（能力位 `session_wait`；阻塞到 `activity !== "turn"`、出现待审批/提问或 `timeout_ms` 到期，`0..60000` 默认 15000，回 `{ session, pending_interactions, timed_out }`），可替代当前「帧驱动 + `GET /sessions/:id` 兜底对账」的收尾判定。本轮**故意不接**：现有对账在 1.0 下已认 `activity`、零轮询开销，多一条阻塞式长连接反而引入超时/断线新失败面。触发再评估的信号：真机出现「回合已结束但 UI 仍显示运行中」的对账延迟，或需要精确等待「下一次交互出现」的编排场景。
  - **升级后怎么做**：核验 `:wait` 的 `session_wait` 能力位与 `timed_out` 语义是否仍存在；若 1.0 之后的版本把 `GET /sessions/:id` 的 `activity` 也一并移除，则必须改用 `:wait` 或 WS 帧自证（禁止退回猜判）。

> [← 返回总览](../index.md)
