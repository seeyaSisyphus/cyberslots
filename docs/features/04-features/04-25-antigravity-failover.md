# 4.25 Antigravity 额度不足自动切号 —— 2026-11-09 随引擎重新接入恢复

> **当前状态：已恢复（2026-11-09）**。当前实现默认关闭、需用户显式开启；只有硬额度错误与同槽 `/usage` 坐实后才按账号顺序串行切换，403/ToS 熔断整条链，候选成功交接后才提交 `activeSlot`。2026-11-10 补充：agy 把 `⚠ Individual quota reached…` 当普通正文 + `end_turn` 返回时，适配器也会识别为硬额度错误并进入同一恢复链。详见 [04-342-antigravity-acp-boundary.md](04-342-antigravity-acp-boundary.md)。
>
> **2026-11-15 补充（选号通道感知 + 切号提速）**：切号链的**切号门槛不变**（仍须硬错误 + `/usage` 双证据坐实），但候选筛选与耗时优化 —— 候选槽按模型通道权限过滤（纯 Gemini 账号不再承接 Claude / Argon 模型）、按稀缺通道升序排序（先用普通号）、无效候选（无凭据 / 已退出 / 粘性 `auth-required` / 冷却期内）0 成本剪枝不再 spawn `/usage`，并新增 15s 源槽耗尽缓存与 30s 候选可用缓存（命中即 0 次 CLI spawn 直切）。详见 [04-352-antigravity-account-fleet-and-channel-aware-failover.md](04-352-antigravity-account-fleet-and-channel-aware-failover.md) 与文末「2026-11-15」小节。
>
> **2026-11-13 补充（按宿主能力门控）**：非隔离平台（Windows/macOS，`agy` 槽 2–4 共享 OS 凭据）账号快照下发 `multiAccountSupported=false`，设置页隐藏「额度耗尽自动切号」开关，恢复链 `autoSwitchEnabled` 强制为 false，`findFailover` 跳过非隔离槽位（残留 `restrictedAt` 不误熔断）；Linux 行为不变。详见 [04-23-antigravity-accounts.md](04-23-antigravity-accounts.md) 的 2026-11-13 小节。
>
> **2026-11-13 补充（冷却终点与双向对账）**：通道冷却终点只取**已归零窗口**的 `resetsAt`，`/usage` 或冷启动额度缓存证明可用时立即撤销陈旧冷却。详见下文「2026-11-13：冷却终点只认归零窗口 + 双向对账」。
>
> 下文为 2026-11-03 退役时的历史记录，仅作沿革参考。

## 原功能

每个 antigravity 回合正常收尾后查当前账号额度，任一时间窗低于阈值即预切；回合因额度耗尽报错时自动切号并按会话/赛马角色续接。相关实现集中在 `src/shared/agyPolicy.ts`、`agyAccounts.ts`、`chatStore` 自动切号段与设置页阈值配置。

## 删除面

- `agyPolicy` 纯函数（选号门槛、熔断窗口、预切判断）、`agyAccounts` 切号/额度查询、主进程 8 个 agy IPC。
- `chatStore` 的 `autoSwitchAgy` / `maybeProactiveSwitchAgy` / `maybePreCheckAgyAccount` / `drainRaceRescue`、设置页自动切号开关与阈值、i18n 与测试。
- 赛马开局账号预检钩子（`RaceManager.beforeRacePrompts`）与 `beforeRacePrompts` host 可选接口一并删除。

## 有意保留

`google-antigravity` 作为 omp provider 的模型字符串与 OMP 配额通道保留（数据面，不属于 agy 引擎）。用户确认没有 agy 对话，本功能不提供任何恢复或迁移路径。

## 2026-11-13：冷却终点只认归零窗口 + 双向对账

**背景**：用户附用量截图反馈「有额度啊怎么没识别到」—— 槽 1 / 2 / 4 的 `Claude and GPT models` 均为 `5h 100%` / `weekly ~48%`，硬额度耗尽时却报「当前账号及备用账号均没有已坐实的可用额度」。属功能设计遗漏：冷却的写入判据与撤销路径两侧都没设计。

**判据（两处）**：

1. **冷却终点（`antigravityQuota.ts` 的 `antigravityQuotaResetAt`）** —— 通道「何时恢复」只取 `remainingFraction <= 0` 的必需窗口（`5h` / `weekly`）的 `resetsAt` 最大值；归零窗口缺 `resetsAt` 时返回 `undefined`，由调用方走 5 分钟短回退，**绝不**借未耗尽窗口（如还有一半余额的 `weekly`）的重置时间。无归零窗口时保持原口径（取整组 `resetsAt`，供非冷却用途）。
2. **撤冷却（`accountPool.ts` 的 `reconcileCooldowns`）** —— 任何 `cooldowns` / `cooldownUntil` 的写入都必须配一条撤销路径：已知额度对 `gemini` / `thirdParty` 逐通道校正（2026-11-25 起 Argon 已并入 Gemini 主池，旧 `argon` 冷却加载时并入 `gemini`），`available` 或已过期 → 删除；仍 `exhausted` 但记录晚于真实重置 → 缩回；`cooldownUntil` 按剩余通道重算，全清则删除账号状态键（不留空壳）。

**挂点**：`loadQuotaCache`（冷启动读 `quota-cache.json` 后立即对账，脏则 `persist`，升级后首次启动自愈历史 `accounts.json` 的虚高冷却）与 `fetchAccount`（每次 `/usage` 成功后对账并持久化）。**实时证据永远压过历史记录**。

**选号影响**：`findFailover` 的候选跳过条件（`cooldown > now`）因此只反映真实耗尽窗口，`/usage` 一确认可用即重新参与选号。

**验证**：`src/main/engine/antigravity/antigravityQuota.test.ts`（5h 归零 + weekly 有余额取 5h、归零窗口缺 `reset_time` 不借 weekly、weekly 归零才取周重置）、`accountPool.test.ts`（只按 5h 写冷却、`/usage` 恢复后立即切回、冷启动缩回或清掉历史虚高）、`antigravityRecovery.test.ts` —— 定向 **3 文件 / 83 例全绿**；`npm run typecheck` / `npm run lint` 通过。按契约 417 **未跑全量**，**待用户实测**。

## 2026-11-15：选号通道感知 + 切号提速

**判据**：属**功能设计遗漏补齐**（选号维度缺失），非切号门槛放宽。账号池早已按 `thirdParty` / `gemini` / `argon` 三通道分桶，但「该账号能不能跑这个模型」从未参与候选筛选；候选遍历也只有「逐个真查 `/usage`」一条路。

**实现（详见 [04-352-antigravity-account-fleet-and-channel-aware-failover.md](04-352-antigravity-account-fleet-and-channel-aware-failover.md)）**：

- **通道权限跳号**：`antigravityQuotaLacksChannel` 命中（已知额度桶完全不含目标模型通道）→ 该候选 0 成本跳过，不为其 mkdir 与 spawn `/usage`。
- **稀缺通道保底**：同为目标通道时按 `antigravityQuotaExtraHigherChannels` 升序 —— 用 Gemini 时先消耗纯 Gemini 号，把 Claude / Argon 号留给它们能跑的模型。
- **无效候选剪枝**：无本地凭据 / 已退出登录 / 粘性 `auth-required`（凭据 mtime 未刷新）/ 冷却期内 → 直接跳过。
- **两级提速缓存**：源槽 15s 内已坐实耗尽 → 免重复探测；候选槽 30s 内已有 `ready` 快照且该通道余量 ≥5% → 0 次 CLI spawn 直接切换（余量不足 5% 时实时复检防误切）。
- **并发与刷新**：`failoverInFlight` 单飞改为按「源槽 + 通道」分键复用（同源同通道并发共享一轮探测，不同通道串行排队）；`refreshAll` 改 4 路并发 worker 池，整体截止按槽位数自适应。

**切号门槛不变**：仍须「硬错误 + `/usage` 坐实」双证据，`antigravityAutoSwitch` 仍默认关闭；本次只改**选谁**与**多久**，不改**何时切**。

**验证**：定向 14 文件 / 187 例全绿（含「跳过未配置空槽与粘性 `auth-required` 槽，不触发额外 `/usage` 探测」「连续切号 3 → 4 → 2」）；按契约 417 **未跑全量**。**待用户实测**：见 4.352 第 6 节。

## 2026-11-15：子代理（XAgent）切号与结果回传闭环

**背景**：用户询问「agy 引擎子代理里面如果额度耗尽了可以自动切号，然后还能让主进程正确拿到执行过程和结果吗」，随后确认要求处理好。经排查，当使用跨引擎子代理机制（XAgent）派发 `engine: 'antigravity'` 任务时，若子代理或父会话在多账号自动切号恢复（`quotaExhausted` 触发 `handoverAntigravityAccount`）时发生重试或完成，存在跨模块时序与状态判据遗漏。

**判据**：属**功能设计遗漏补齐**（多账号池切号恢复与跨引擎子代理生命周期/调度器交汇点未对齐）：
1. **子代理切号重试错误残留**：子代理在原槽位触发 `quotaExhausted` 错误后自动切号重试并拉起新回合（`turn.started`），但 `ChildRunner.attachChildSubscriptions` 未清空 `run.lastError`，导致切换到新槽位成功执行后，主进程收到的结果仍携带着上一槽位的额度耗尽错误。
2. **父会话交接瞬态误判关闭**：父会话若是 Antigravity 且在子代理执行期间同样触发切号恢复，其内部调用 `SessionManager.close(parentId)` 使父会话进入瞬态 `status === 'closed'`。`ReturnScheduler` 此前仅凭 `statusOf(parent) === 'closed'` 误判父会话已永久关闭（`parent_closed`），直接放弃回传或抛错；且 `SessionManager.bgTasksFor` 与 `injectHostEvent` 在 `closed` 状态下阻断了宿主子代理后台任务台账的读取与更新。
3. **跨槽位子代理转录记录回溯缺失**：子代理过程文件读取（`antigravitySubagentTranscriptPath`）此前仅按当前活跃槽位查找（`preferredSlot`），子代理在切号前于历史槽位生成的转录文件（transcript）在切号后无法被主进程回溯读取。

**实现**：
- **子代理重试错误清零（`src/main/xagent/ChildRunner.ts`）**：在 `attachChildSubscriptions` 收到新回合的 `event.type === 'turn.started'` 时重置 `run.lastError = undefined`，隔绝前序槽位的历史错误污染。
- **父会话交接感知与回传延迟冲刷（`src/main/xagent/ReturnScheduler.ts`）**：新增 `isParentHandovering` 与 `watchParentRecovery`；当父会话为 `'closed'` 但 `pendingAccountRecovery(parentId)` 存在时判定为 `'running'`（原因 `parent_busy`），延迟等待交接完成；待恢复 Promise 落定后，自动通过 `onParentTurnIdle` 唤醒延迟队列，将执行结果准确回传至已切换到新槽位的父会话。
- **交接窗口宿主任务通道连贯（`src/main/engine/SessionManager.ts`）**：`bgTasksFor` 与 `injectHostEvent` 放行条件放宽为在 `this.agyRecovery.isHandovering(sessionId)` 为真期间仍允许访问和更新宿主派生的子代理后台任务视图，保持台账连贯，常规关闭仍严格清理。
- **跨槽位子代理转录记录回溯（`src/main/engine/antigravity/antigravitySubagentTranscript.ts`）**：新增 `collectAntigravityTranscriptContexts`，优先检索当前槽位，未命中则自动扫描 `accounts/slot-<N>` 历史有效槽位目录（过滤软链接），实现切号前后子代理完整执行过程的一致回溯。
- **后台命令追踪器抽离重构（`AntigravityAdapter.ts` / `antigravityBackgroundCommandTracker.ts`）**：按 BP-ENG-014 规范将 `AntigravityBackgroundCommandTracker` 从适配器本体无损迁出，使 `AntigravityAdapter.ts` 分支数由 406 降至 <= 400，满足架构预算门禁。

**关键文件**：`src/main/xagent/ChildRunner.ts`、`src/main/xagent/ReturnScheduler.ts`、`src/main/engine/SessionManager.ts`、`src/main/engine/antigravity/antigravitySubagentTranscript.ts`、`src/main/engine/antigravity/AntigravityAdapter.ts`、`src/main/engine/antigravity/antigravityBackgroundCommandTracker.ts`、`test/xagentAntigravityFailover.test.ts`。

**验证**：定向 `npx vitest run`（12 文件 / **147 例全绿**，包含 `xagentAntigravityFailover.test.ts` 3 例、`XAgentService.test.ts` 10 例、`SessionManager.antigravity.test.ts` 7 例、`antigravitySubagentTranscript.test.ts` 8 例、`antigravityBackgroundCommandTracker.test.ts` 2 例、`AntigravityAdapter.test.ts` 52 例等）；`npm run typecheck` 四配置通过；`oxlint` 0 error；`xagent-boundary-guard` 与 `arch-budget-guard` 通过。按契约 417 **未跑全量**。**待用户实测**：配置多个 Antigravity 账号槽位，派发子代理并在子代理运行期间模拟/触发额度耗尽切号，观察最终回传结果无残留报错、过程抽屉完整可查。

## 2026-11-18：永久受限熔断 + 串行 `/usage` + Cron 禁自动切号（合规收口，详见 4.342 §18）

- **永久粘性熔断**：`accountPool.ts` 的 `restricted()` 移除 10 分钟自动恢复，403/ToS 命中后持久化锁死、`shouldQuery` 跳过、`antigravityAccountRowActions` 对受限槽隐藏「切换」并暴露「登录」，仅手动完成重登 / 退出 / 移除槽位解除。
- **单路串行 `/usage`**：`refreshAll` 移除 4 路并发工作器，改为逐槽串行刷新并锁定复用在途同代 `fresh` 探测（`reusableInFlight`）。
- **无人值守定时任务禁自动切号 & XAgent 同槽继承**：`sessionPromptCoordinator` 对非 `race` / 非 `xagent` 的 `auto` 定时任务标记 `unattendedAuto`，阻断 `antigravityRecovery` 在额度耗尽与模型不可用时的自动跨账号轮换（403/ToS 仍照常执行 `markRestricted`）；`sessionLifecycleOpsCoordinator` 让 `xagent` 派生的 Antigravity 子会话继承父会话 `antigravityAccountSlot`。
  > **2026-11-30 修正**：上述「按 `origin==='auto'` 反推无人值守」的判据已被 `PromptOrigin='cron'` 取代 —— `auto` 一律允许切号，只有真正的定时触发（`'cron'`）才禁跨号，见文末 2026-11-30 小节。

## 2026-11-23：恢复器按回合实际模型 + 官方 reset + 原生自起仲裁

**背景**：会话 7 张 429 红卡与 6 条「未能通过 `/usage` 坐实额度耗尽」灰条排查途中，发现恢复链本身还有三处设计缺口（详见 [04-342-antigravity-acp-boundary.md](04-342-antigravity-acp-boundary.md) §26 的完整现场）。**切号门槛不放宽**：仍然是「硬错误 + `/usage` 坐实」双证据才切，provider 侧 `accountFailover.ts` / `accountPool.ts` **未改一行**。

**判据**：前两项属**功能设计遗漏**（判定输入维度缺失），第三项是**纯代码竞态**（同一 attempt 被新旧两条链共用后又被旧 `finally` 删除）：

1. **模型身份取错来源**：`recover()` 一律用 `current.modelId`（会话当前模型）去 `findFailover`。Worker / 协调器换过模型时，报错通道与主会话当前模型并不一致，会同时造成错误归因、错误额度判断与错误通道健康状态。现改为优先取 `turn.ended.resolvedModel`（`failure.modelId || current.modelId`），`noteModelUnavailable` / 公告文案同源。
2. **官方 reset 未接线**：`AntigravityFailoverContext.quotaResetMs` 早已存在，但生产恢复链从未传值，导致官方硬额度也可能退化成 `unconfirmed`。现由 `error` 事件用 `parseAntigravityQuotaResetMs(event.message)` 提取并随 failure 透传（例：`Resets in 1h7m24s` → `4_044_000`）。
3. **额度打点时机**：`noteQuotaSuspect` 原在 `error` 到达时按主会话当前模型打点，会先污染错误的通道；现改在 `turn.ended` 按 `resolvedModel` 定点结算（`userStopped` 也照样结算）。
4. **原生自起竞态**：原生 `turn.started { origin: 'continuation' }` 在 `/usage` 在途时到达，旧实现把它改绑到旧 `attempt`，旧恢复 `finally` 再删掉这条 `attempt`，于是下一个失败回合在 `recover()` 的 `!attempt` 早退处彻底丢失恢复。现由原生 continuation **取代**旧恢复：新建 attempt、清空 `queuedFailures`、`cancelProbe()` 中止旧探测；旧恢复 `finally` 判 `superseded` 记 `cancelled`，迟到返回 `switch` 也过不了 `canContinue()`，绝不 handover / resume。恢复器自己 `origin: 'user'` 的成功续跑不触发该分支。

**验证**：`antigravityRecovery.test.ts` 新增「官方硬额度按回合 resolvedModel 与显式 reset 进入安全切号判断」（断言 `findFailover(1, 'claude-sonnet-5-5-high', { sessionId: 's', quotaResetMs: 4_044_000 })`）、「原生 continuation 作废旧恢复且保留新 attempt；恢复器 origin:user 续跑不误判」（旧探测 `cancelProbe`、旧 decision 返回 `switch` 也不交接、新 attempt 随后失败仍能切到槽 3 并续跑；自身续跑恰好一次 handover / resume / 公告），并把 Signal 打点用例改为「`error` 不提前打点、`turn.ended` 按实际模型打点」。定向 10 文件 / **314 例全绿**；`npm run typecheck` 四段（node / web + 全链静态守卫 / mobile / tests）全绿。按契约 417 **未跑全量**。**待用户实测**：多账号 + 官方硬额度（`Individual quota reached … Resets in …`）时，确认切号后公告里显示的是真正耗尽的模型通道，且原生自起接续不再吞掉下一次恢复。

## 2026-11-24：赛马因果身份跨切号延续 + 原生子代理硬额度上浮 + 中断进度进种子 + 并发开局按池分槽

**背景**：用户问「antigravity 引擎，subagent，赛马选手，如果没额度了能做自动切号吗？如果 subagent 没额度了就断了，就白跑了，赛马也是」。逐场景核查后确认三件事：XAgent 子代理本就是独立派生会话、能各自切号续跑；**赛马的自动切号续跑会永久停在「运行中」**（框架早已接通，丢的是因果身份）；**原生 Subagent / Swarm 命中硬额度被刻意吞掉**，即便父会话最终切号也丢掉子代理已跑进度；**并发派生的赛马角色 / XAgent 子代理开局全挤同一个槽**。切号门槛本身不放宽：仍是「硬错误 + `/usage` 坐实」双证据。

**判据：功能设计遗漏（三处）**

1. **因果身份没有跨代设计**：切号链只规划了「回合重跑」，没规划「同一个用户指令在换代后仍是同一条命令」。旧回合 `turn.ended(error)` 把 `commandId` 结掉，续跑用的新 `prompt` 拿到新 UUID，赛马 / 定时任务 / XAgent 侧的 `expectedCommandId` 过滤便把**续跑成功的那次** `turn.ended` 当外来事件丢弃 → 会话永久停在运行中（`RoleTurnRunner` 的 `getRoleLiveState` 一直停在旧代）。
2. **原生子代理的额度失败只按「只收该卡」规划**：Worker 隔离（避免 sibling 连坐）是对的，但没有区分「确凿硬额度该让父会话止损」与「通用 429 / 瞬时」，也没有「父会话切号时把中断子代理已跑进度带过去」这一层 —— 交接种子只序列化父会话消息。
3. **派生会话开局没有负载维度**：赛马角色与 XAgent 子代理一律继承父会话槽位，`pickUsableSlot` 只看可用性不看当前并发负载，多路并发会同时打满同一个号。

**落地**

1. **因果身份跨切号延续（`commandCausality` / `sessionEventHandlers` / `antigravityRecovery` / `SessionManager` / `RoleTurnRunner`）**
   - `reopenTurnForRetry` 不再丢弃旧 `turnKey`：保留 `commandIdForTurn` 反查（`recordSettledTurn`）并同步解绑该回合的 `steeredOnTurn` 以便新世代重新绑定；新增 `reopenDeferredForRetry`（`backgroundPending` 挂起回合）与 `settleUnboundSteered`（恢复中止时结清无主 steer）。
   - `applyTurnEndedEvent` 先落账号恢复观测、再结算因果链；仅在 `stopReason === 'error'` 且确有在途账号恢复时重开同一 `commandId`，成功续跑的 `end_turn` 不被误重开。
   - 恢复器把 `commandId` 带进 `attempt`（`notePrompt` / `noteGoal` / `bindCommandId` 三条入口），`resume` / `resumeGoal` 透传；`prompt` 返回 `{ delivered: false }` 时抛 `AbortError` 而非静默成功，`onRecoveryAborted` 权威结清（校验重试链存在且 `entry.status === 'dispatched'`，并透传真实错误文案）。中止后不再广播「已切换到账号 N 并交接续跑」。
   - `RoleTurnRunner` 改用**事件携带的 producer epoch** 判归属（`markEventProducerEpoch` 的进程内 WeakMap 经 `Symbol.for('cyberslots.eventProducerEpochMap')` 共享，避开 race → engine 的值依赖），不再拿 `MainEnvelopeSequencer` 的 `Date.now()` 时间戳当世代；切号 `bumpAdapterEpoch` 后同一 `commandId` 的新回合继续推进 attempt 的 `adapterEpoch` / `turnId`。
2. **原生子代理硬额度上浮与止损（`antigravityContinuation` / `AntigravityAdapter` / `antigravityTranscriptWatch` / `antigravityTurnSuppression` / `antigravitySubagentController`）**
   - 新增 `AntigravityExecutorFailureArbiter`（下沉到 `antigravityContinuation.ts`，`AntigravityAdapter` 分支数回到 400 预算内）：`quota` 优先级高于 `transient` 且**禁止被覆写降级**；key 统一剥掉 `RESOURCE_EXHAUSTED (code 429):` 一类 gRPC 前缀，使「日志 + 原生通知」双到达能精确抵消；`cancel` / `resetFailureLogMark` / `respawnForPermissions` / `onProcessExit` 一律清理挂起态，旧回合 timer 不会跨回合误杀。
   - 新增 `parseAntigravitySubagentQuotaFailure`（只认 `sender=system` 的非 Swarm 原生失败、排除通用 429）与 `shouldEscalateAntigravitySubagentQuota`（要求 `owned` + 父/子模型同通道）；`failWorker` 返回 `{ accepted, owned, childModel }`，`hasOnlyDifferentChannelWork` 让「在跑子代理全在别的通道」的无归属硬额度日志不升级父会话。跨通道固定模型的 Worker 失败仍只收该卡。
   - 升级时 `finishTranscriptFailure` 先停转录轮询（`watchGen` 让 `stop()` 立即跳出同批 `pollOnce`）、`adoptTranscriptTurn()` 失败即返回、硬额度置 `setIdleSuppressed(true)` 并向旧进程 `cancel` —— 防止旧进程紧随的 `PLANNER_RESPONSE` 起新回合、抢占取消 `/usage` 切号探测。
   - `agent_message_chunk` 里引用 `<SYSTEM_MESSAGE>` 失败样例时，只对**已追踪 child** 生效，不再误吞正文或误触发切号。
3. **中断子代理进度进交接种子（新增 `src/main/engine/subagentHandoverProgress.ts`，接线 `historySeed` / `sessionSwitchCoordinator`）**
   - 对 `failed` / `canceled` / `in_progress` / `pending` / 仅派发回执的子代理卡与未完成 workflow，抽取「任务目标 + 尾部执行进展」；跨槽只读补读旧槽 `transcript_full.jsonl`（多子会话 `toolCallId` 去重、陈旧 `sessionFile` 回落重新解析）。
   - 预算：单卡 ≤2.4k、目标 ≤500、全局 12k 按卡缩容；`historySeed` 的贪心候选面同步计入（保持「零二分兜底」自校），切号种子不再只带父会话正文。
4. **并发开局按池负载分槽（`accountFailover` / `accountChannelHealth` / `accountPool` / `ports` / `antigravityRecovery` / `sessionLifecycleOpsCoordinator`）**
   - `pickBalancedAntigravitySlot`：403 受限即全池熔断返回 `undefined`；冷却 / 耗尽 / 疑似 429 / 缺通道 / Pro 门槛先剪枝；再按「异常 → 超软上限 → 低余量 → 活跃负载 → 层级 → 确认健康 → 余量 → 偏好 / 活跃槽」排序。空或未知 `modelId` 走整槽负载 `activeSlotLoadFor`，并跳过**全通道**耗尽的槽。
   - 30s 开局租约 `noteOpeningLease` 只参与负载计数，不改写通道热槽偏好（避免影响既有单会话切号汇聚语义）。
   - `sessionLifecycleOpsCoordinator` 仅在 `antigravityAutoSwitch` 开启时为赛马角色（`raceId`）与 XAgent 子代理（`derivedKind: 'xagent'`）取均衡槽；请求 `modelId` 为空时回落引擎默认模型；关闭自动切号时维持原「继承父槽」行为。`src/shared/antigravity.ts` 的通道映射补齐 `sonnet` / `opus` / `haiku` / `flash(_lite)` / `hydrogen` / `neon` / `orchestrator` 别名，跨通道隔离不再因别名落 `unknown` 失效。

**验证**：定向 **11 文件 / 277 例全绿**（`RaceManager.antigravityFailover` 9、`RoleTurnRunner` 6、`xagentAntigravityFailover` 5、`commandCausality`、`antigravityRecovery`、`antigravityContinuation`、`AntigravityAdapter.continuation` 52、`antigravitySubagentController`、`subagentHandoverProgress`、`historySeed`、`accountPool` 92）。`npm run typecheck` 四段（node / web + 全链静态守卫 / mobile / tests）与 `arch-budget-guard` / `check-deps`（race 不再对 engine 形成值依赖）/ `check-reuse` / `contract-verify` 全绿。按契约 417 **未跑全量**；**待用户实测**：① 双 Antigravity 选手赛马中途真实额度耗尽后自动切号并正常交卷；② 原生 `invoke_subagent` / Swarm 命中平台硬额度后父会话切号、新槽种子带子代理进度；③ 并发 XAgent / 赛马开局槽位分散。

**行为口诀**：**「切号换的是账号不是命令：commandId 跟回合走到底；硬额度才上浮，通用 429 只收卡；子代理进度进种子，并发开局先看负载」**。

## 2026-11-25：通道口径收敛（Argon 并入 Gemini）后的切号影响

- 通道真源只剩 `gemini` / `thirdParty`（详见 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §17），自动切号 / 快切缓存 / 通道健康 / 发问前预切全部按两通道键记账，不再有「有效通道折叠」。
- 旧 `accounts.json` 的 `cooldowns.argon` 在加载时取 `max` 并入 `cooldowns.gemini`，升级后不会把「argon 已耗尽」误判成「Gemini 满额」而切回该号。
- **Pro 门槛不变**：`antigravityModelRequiresPro` 此时仍把 `argon` / `hydrogen` / `orchestrator` 系列判为 Pro 模型（**2026-12-01 起改判：`hydrogen` / `flash` 降为基础模型，`neon` / `carbon` 纳入高阶，见 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §22**）；`antigravityQuotaHasProChannels` 现在等价于「有 `thirdParty` 桶」（免费号只有 `Gemini Models` 组，不能承接 Pro 模型）。
- **切号门槛不变**：仍是「硬错误 + `/usage` 坐实」双证据，`antigravityAutoSwitch` 默认关闭、风险自担的口径与文案一字不动。

## 2026-11-26：第三方模型 `Third-party quota reached` 模板纳入硬额度识别（XAgent 不再断线）

**背景**：用户附会话截图与主日志问「派 agy xagent，没额度后没自动切号呢，而是 xagent 断开了」。现场实证：派发 `antigravity` / `claude-opus-5-5` / `high` 的只读审核 XAgent（槽 3，`thirdParty` 通道）跑到第 35 轮命中真实 429，`agy` 在同一回合把
`⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.`
当普通 assistant 文本吐出并以 `stopReason: 'end_turn'` 收尾；本端却按正常完成结算（`child.settled` 的 `status: completed` / `closeReason: normal`），报错文案被当成 `resultSummary` 回传父会话。同一账号池里 `thirdParty` 有余量的备用槽当时就在，`antigravityAutoSwitch` 也是开的。

**判据：功能设计遗漏（非纯代码 bug）** —— 硬额度通知识别当初只按 Gemini 家族的单一模板规划，漏了第三方模型通道的官方模板：

- 模板差异两处：主语 `Individual quota reached` vs `Third-party quota reached`；第三方模板多一句 `Please switch to Gemini models or upgrade …`。
- `QUOTA_NOTICE_CORE_SOURCE` 写死 `Individual … Please upgrade your subscription …`，于是 `antigravityQuotaNotice` / `isAntigravityQuotaNoticeText` / `parseAntigravityQuotaResetMs` 对第三方模板全返回 `undefined`。
- 连锁：`decidePromptStop` 落 `{ kind: 'end' }`（`unrecognizedQuota` 兜底也只认 `Individual quota reached`）→ 适配器不发 `quotaExhausted` → `ChildRunner` 按 `completed / normal` 释放子会话 → 恢复器从未收到 quota 失败，自动切号链根本没启动。
- 更根本的问题：五个消费点各自内联只认 `Individual` 的半条正则（`antigravityStopPolicy` / `antigravityTurnError` / `antigravityContinuation` / `antigravityWarmupExecutor` / `antigravityFailure`），任何一处漏配都会让整条恢复链静默失效。

**落地**：

1. **单一真源（`src/main/providers/antigravity/antigravityQuota.ts`）**：`QUOTA_NOTICE_HEAD_SOURCE` 改为 `(?:Individual|Third-party)\s+quota\s+reached`；`QUOTA_NOTICE_CORE_SOURCE` 补可选 `switch\s+to\s+Gemini\s+models\s+or\s+`；`QUOTA_NOTICE_PATTERN` 补 `i` 标志与可选末尾句号（与 `QUOTA_NOTICE_HEAD_PATTERN` / `QUOTA_RESET_DETAIL_PATTERN` 同口径，容忍上游大小写与标点微调）。导出 `hasAntigravityQuotaReachedHeader(text)` 作为「是否官方硬额度通知」的唯一谓词；`parseAntigravityQuotaResetMs` 同源解析 `4h56m47s` → `17 807 000ms`。正文引用（前缀分析语、「接下来我继续执行」等非末尾片段）仍不误判。
2. **五个消费点改走共享谓词**：
   - `antigravityStopPolicy.ts`：`end_turn` 的 `unrecognizedQuota` 审计兜底；
   - `antigravityTurnError.ts`：`isAntigravityGenericResourceExhausted` 的排除项 —— 硬额度不再被降级成 `antigravity-transient` 通用 429、也不再跳过切号；
   - `antigravityContinuation.ts`：`isAntigravitySubagentHardQuotaDetail` —— 原生子代理 / Swarm Worker 命中第三方额度也能上浮父会话；
   - `antigravityWarmupExecutor.ts`：预热失败分类（`quotaExhausted: true` 回填）；
   - `antigravityFailure.ts`：抽出 `parseAntigravityExecutorError`（`parseAntigravityTerminalNotice` 与 `parseAntigravityFailureLog` 共用），无 `RESOURCE_EXHAUSTED (code 429)` 前缀的裸 `agent executor error: … Quota reached …` 行也归 `kind: 'quota'`。
3. **切号链效果**：回合以 `antigravity-quota-exhausted` + `quotaExhausted: true` 收尾 → `antigravityRecovery.observe` 用 `parseAntigravityQuotaResetMs` 得 `quotaResetMs` 传 `findFailover` → `accountFailover.verifyFailoverSource` 给源槽 `thirdParty` 通道写冷却（**`/usage` 仍回报 100% 可用也以官方 `Resets in` 为准**，显式证据压过滞后读数），`cooldowns.gemini` 不被误写（通道隔离）→ 交接备用槽并 `resume` 续跑。`turnSettle` 把旧槽的 `error` 挂起到新槽发起 `turn.started`，新槽首帧清空旧槽流式残留，XAgent `resultSummary` 与父会话提示只含备用槽结果。

**回归锚点**：

- `src/main/providers/antigravity/antigravityQuota.test.ts`：Third-party 模板正例（含 `⚠` 前缀、分块换行、`0s`、混合大小写、省略末尾句号）、反例（正文引用、非末尾片段、`disk quota reached`）、`parseAntigravityQuotaResetMs('… Resets in 4h56m47s.')` → `17 807 000`。
- `src/main/engine/antigravity/antigravityStopPolicy.test.ts` / `antigravityTurnError.test.ts` / `antigravityContinuation.test.ts` / `antigravityWarmup.test.ts`：五个消费点各自的第三方模板断言。
- `src/main/engine/antigravity/antigravityFailure.test.ts`：无 gRPC code 前缀的 `agent executor error … Quota reached` 行归 `kind: 'quota'`。
- `src/main/engine/antigravity/AntigravityAdapter.test.ts`：「第三方模型 `Third-party quota reached` 即使以 `end_turn` 返回，也转为 quota error 触发恢复链」。
- `test/xagentAntigravityFailover.test.ts`：两例基于真实 `AntigravityAdapter` + fake `agy` + `SessionManager` + `XAgentService` 的切号闭环 —— ①`/usage` 报 `thirdParty` 为 0 时按 `/usage` 重置时间钉冷却；②`/usage` 仍报 100% 可用时凭 `Resets in 4h56m47s` 钉冷却。两例都断言：源槽只发一条 `antigravity-quota-exhausted` / `quotaExhausted: true` 错误、`cooldowns.gemini` 未写、子会话切到 2 号槽、`task.error` 为空、`resultSummary` 与父会话提示含备用槽结果且不含额度文案。

**验证**：提交态定向 `npx vitest run` 上述 8 文件 **174 例全绿**（`antigravityQuota` 28 / `antigravityStopPolicy` 8 / `antigravityTurnError` 10 / `antigravityContinuation` 10 / `antigravityFailure` 21 / `antigravityWarmup` 22 / `AntigravityAdapter` 68 / `xagentAntigravityFailover` 7）；改动文件 `oxlint` 0 warning / 0 error，`tsc -p test/tsconfig.json --noEmit` exit 0，`hooks-guard` / `check-reuse` / `check-deps` 通过。按契约 417 **未跑全量**；`AntigravityAdapter.continuation.test.ts`（52 例）在九文件并发重负载下曾有一条 15ms 定时器用例抖动，单独复跑 52/52 全绿（与本改动无交集）。

**待用户实测**：准备两槽 —— 其中一个 `thirdParty`（Claude / GPT）5h 或周额度已耗尽且未到重置点，另一个有余量，`antigravityAutoSwitch` 开启；派 `antigravity` / `claude-opus-5-5` 的 XAgent 跑到命中 `Third-party quota reached`。期望：界面出现 quota 错误而非「完成」，源槽 `thirdParty` 进入冷却，自动切到备用槽继续跑，最终由备用槽把结果回传父会话。

**行为口诀**：**「额度文案认模板不认家族：一处真源管全量，消费点只准复用一个谓词；`Resets in` 是官方重置证据，`/usage` 滞后也得让路」**。

## 2026-11-30：自动切号判据与「无人值守」解耦 —— `PromptOrigin` 三分 + 来源全链携带

**背景**：用户附截图问「查这个agy对话为何没能自动切号继续，我手动切的」。日志还原（会话 `659487fd…`，非赛马、非子会话）：16:21 派 Kimi XAgent，16:38:22 子任务结算、16:38:30 `ReturnScheduler` 自动回传父会话（`origin:'auto'`）启动新回合；`#4` 槽早在 10 分钟前因额度耗尽进入冷却（同一槽位当天 16:28 / 16:30 对两个普通用户回合都正常切号到 `#10` / `#6`），但这次回传回合的**回合前静默预切被跳过**，3.2s 后 `#4` 返回 `antigravity-quota-exhausted`（`Resets in 3h16m31s`），**回合后配额切号又静默中止**，直到 16:57 用户手动从 `#4` 切到 `#6` 并手打「继续」才恢复。同一对话在 14:43 → 14:45 已完整复现过一次（`#3` 槽 `Resets in 73h39m47s`）。

**判据：功能设计遗漏（非纯代码 bug）** —— 2026-11-18 的「无人值守定时任务禁自动切号」只规划了「程序代发 = `origin === 'auto'`」一条反推判据：`origin === 'auto' && !skipAccountRecoveryWait && !raceId && derivedKind !== 'xagent'` 被当作「定时触发」的近似定义，于是 XAgent 自动回传、赛马结果交付、定时任务「立即运行」与瞬时重试这些同样走 `'auto'` 的程序代发全被当成无人值守 Cron 拦死；反过来赛马、XAgent 子会话又靠 `raceId` / `derivedKind` 逐个豁免 —— 全是「从来源旁证反推来源」，系统里从未有过「定时触发」这个独立来源。

**落地**

1. **共享来源契约（`src/shared/domain/session.ts`、`src/shared/ipc.ts`）**：`PromptOrigin = 'user' | 'auto' | 'cron'` —— `auto` = 程序代发（XAgent 回传 / 赛马交付 / 定时任务「立即运行」/ 瞬时重试），`cron` = 无人值守定时触发；新增 `isAutomatedPromptOrigin()`（`auto` / `cron` 在自动化安全门上完全同权）与 `promptOriginForQueuedMessage()`（排队项来源单一归一：缺省 → `user`，`source:'auto'` → `auto`，`source:'cron'` 且 `unattendedAuto === false` → `auto`，其余 `source:'cron'` → `cron`，旧持久化缺字段 fail-closed 视为定时）。`QueuedMessage.unattendedAuto` 随 `OutboxEnqueueRequest` / `OutboxEnqueueInput` 落盘，`OutboxStore` 的克隆 / 加载清洗 / 入队三处都保留显式 `false`（不得把它当成缺省丢掉）。
2. **派发侧（`sessionPromptCoordinator.ts`、`sessionQueueCoordinator.ts`、`CronService.ts`、`SessionManager.ts` / `sessionPort.ts` / `sessionLifecycleOpsCoordinator.ts`）**：`unattendedAuto` 只由 `origin === 'cron'` 派生并随 `notePrompt` 下发，`raceId` / `derivedKind` / `skipAccountRecoveryWait` 全部退出合规推断；安全门与并发派发守卫改走 `isAutomatedPromptOrigin()`；`enqueueCron(..., { manual })` 写 `unattendedAuto: opts?.manual !== true`，出队与空闲 `steerQueued` 两条路共用 `promptOriginForQueuedMessage`；Cron 定时 tick → `'cron'`（单绑直发 / 独立无头 / 多目标直发 / 忙碌排队全覆盖），`runNow` 与多目标「重试失败项」 → `'auto'`。
3. **恢复侧（`antigravityRecovery.ts`）**：新增 `isUnattendedAutoRestricted(sessionId, { unattendedAuto, includeLastContext })` 三态判定 —— 显式 `true`（`origin:'cron'` 的 Prompt 启动期）恒拦，覆盖「旁路 `turn.ended` 已把 Attempt 清掉」的窗口；显式 `false` 或未传（`warmUp` 冷唤醒 / 手动压缩 / Goal 控制等非 Prompt 启动）只查当前活跃 `Attempt`、**绝不读历史 `lastContext`**（否则上轮 Cron 正常结束后用户再点会话会被历史 Cron 标记误拦）；`includeLastContext: true` 仅供 Prompt 回合前预切使用（`recoverModelUnavailableBeforeTurn` / `recoverCooledSlotBeforeTurn`），并在 `await findFailover` 之后、handover 之前实时复查。403 / ToS 的 `restrictedFailure` 分支仍绕过该门禁无条件 `markRestricted`。
4. **启动与重试（`sessionRuntimeLifecycle.ts`、`retryChain.ts`、`sessionRetryRouter.ts`）**：`activeStarts` 为每次启动维护一份共享可变来源上下文 —— `ensureRuntime(s, { unattendedAuto })` 在判活 / 等 `s.starting` 之前更新它（后到的 Cron 汇合把 `true` 单调升级、绝不降级），`startRuntime` 在首个 `await` 前注册、外层 `finally` 按引用清理、`disposeAll` 清空；`healAntigravityUnavailableAccount` 用 getter 在入口、探号返回、种子落地后三次实时求值。瞬时重试在起链时把 `unattendedAutoFor()` 快照进 `RetryRecord`，跨 `fail()` / `begin()` 保持不变，`fireTurnRetry()` 按快照发 `'cron'` 或 `'auto'` —— 定时 Cron 不得借重试绕过禁令，普通 auto / XAgent / 赛马 / 手动 Cron 重试后仍可切号。
5. **渲染层与共享测试替身（`chatStore.ts`、`promptDelivery.ts`、`test/helpers/outboxIpcTestDouble.ts`）**：渲染层自动化判据与排队来源改用共享谓词与同一映射；替身复用同一来源函数、对齐归档会话无条件扣留（不再放行 `cron` / `auto`）、`modelId` / `effort` / `xagentDispatch` 透传与 `setModel → prompt` 顺序，并按契约 204 改为从 `SessionQueueCoordinator` 源码派生公开面做 parity。

**关键文件**：`src/shared/domain/session.ts`、`src/shared/ipc.ts`、`src/main/infra/automatedPromptGuard.ts`、`src/main/cron/CronService.ts`、`src/main/app/sessionPort.ts`、`src/main/engine/SessionManager.ts`、`src/main/engine/session/{sessionPromptCoordinator,sessionQueueCoordinator,sessionRetryRouter,sessionRouterTypes,sessionCoordinatorAssembly,sessionRuntimeLifecycle,sessionLifecycleOpsCoordinator}.ts`、`src/main/engine/antigravity/antigravityRecovery.ts`、`src/main/engine/lifecycle/retryChain.ts`、`src/main/outbox/{OutboxStore,types}.ts`、`src/renderer/src/store/{chatStore,promptDelivery}.ts`、`test/helpers/outboxIpcTestDouble.ts`。

**验证**：连派 Kimi XAgent 对抗式只读复审 4 轮（R1 指出「Attempt 被正常 `turn.ended` 清理后仍可走模型不可用预切」与替身 parity 缺口；R2 指出「历史 `lastContext` 会误拦非 Prompt 冷启动」与替身缺 `setModel`；R3 指出「`warmUp` 在途被 Cron 汇合时后到的 `unattendedAuto` 丢失」；R4 `APPROVE`，终轮零残留 P0/P1/P2）。定向 `npx vitest run` **21 文件 / 357 例全绿**；按契约 417 跑完 `npm run test:full` **1849 文件 / 21255 用例**，本会话 16 个测试文件 16/16 通过（其余 12 个失败文件均属同工作树他会话在途改动或独立基线，已单独归因）；契约 203 实现反证 7 组（改回 `unattendedAuto = isAutomatedPromptOrigin(origin)`、写坏队列 `cron` 来源映射、回退 `attempts.get()?.unattendedAuto`、去掉启动上下文升级、让替身跳过 `setModel` 等）均按预期报红并 SHA-256 逐字节复原；末笔改动后 `typecheck:node` exit 0、`typecheck:web` / `typecheck:tests` 本会话文件零错误、`electron-vite build` exit 0、`oxlint` 0 warning / 0 error。

**待用户实测**：① 普通 Antigravity 父会话（停在即将/已经耗尽的槽）收到 XAgent 自动回传后撞额度耗尽 → 自动切到备用槽并在同一对话续跑，回传不丢；② 同一槽位上定时 Cron 触发（空闲直发与忙碌排队出队各一次）→ 留原槽报额度错误，403/ToS 仍熔断标记受限；③ 同一任务点「立即运行」（空闲与忙碌各一次）→ 按显式用户触发允许切号续跑；④ 定时 Cron 正常结束后切回该会话冷唤醒（适配器已挂起、原槽模型不可用）→ 允许切到支持该模型的槽，不被历史 Cron 标记误拦；⑤ 会话 `running` / `awaiting` 时 XAgent 回传、赛马交付、Cron 直发三条路径仍被 `AUTOMATED_PROMPT_BLOCKED` 拦截或转入队列，不打断当前回合、不替用户点审批。

**行为口诀**：**「『程序代发』不等于『无人值守』—— 只有定时触发才禁跨号；来源要随消息一路带到队列、重试和冷启动，别让下游靠 `raceId` / `derivedKind` 反推」**。

## 2026-12-06：新建会话按模型能力开局选槽，与运行期自动切号解耦（详见 4.375）

**判据：功能设计遗漏（补齐）** —— 自动切号此前是「选槽」的唯一入口：新建会话只按 `activeSlot` 或继承父槽规划，用户从池级总集选了只有备用槽支持的模型时，若关闭 `antigravityAutoSwitch` 就会开局撞墙；运行期切号门槛与「开局选号」被混成一个开关。

**改法**

- **开局选槽**：赛马（`raceId`）、XAgent（`derivedKind === 'xagent'`）、无头定时任务（`scheduleAntigravitySlot: true`）新建 Antigravity 会话时统一走 `pickBalancedAntigravitySlot`，按目标模型 + 思考档能力与负载选槽，**不受 `antigravityAutoSwitch` 限制**；同引擎 XAgent 父槽健康兼容且关闭自动切号时仍严格继承父槽。
- **能力与熔断**：`pickBalancedAntigravitySlot` 过滤 `isSlotModelUnavailable`（含 Pro 专属 Gemini、`/usage` 缺通道）、冷却 / 耗尽 / 登录中 / 受限槽，思考档按「明确支持 > 需钳制 > 未探测」排序；存在 403/ToS 受限槽时全池熔断，禁止 `pickBalancedSlot` / `pickUsableSlot` 二次兜底跨槽。
- **未绑槽普通新建**：`resolveSessionAccountSlot` 按三态目录判定（`yes` 留、`no` 重调度、`unknown` 让位给实证 `yes` 槽；实证槽均冷却时保留健康活跃槽），投机选槽不写匿名开局租约。
- **复用与换模型**：XAgent `agent_retask`、定时任务同引擎换模型、队列延后切模型经 `rehomeAntigravitySlotForModel` 在交接锁内原子换绑，目标槽不支持的思考档自动钳制。
- **运行期不变**：`antigravityAutoSwitch` 仍只控制已启动对话在硬额度 + `/usage` 双证据后的切号；Cron 无人值守运行期仍禁止自动切号（契约 729）。

**验证**：见 4.375 §9（含 403 熔断、冷 Free 槽不承接 Pro 模型、`rehome` 换绑与思考档钳制回归；按契约 417 未跑全量）。

**待用户实测**：默认槽为 Free、备用槽为 Pro 且关闭 `antigravityAutoSwitch` 时，从 XAgent / 赛马 / 无头定时任务选仅 Pro 槽支持的模型，应开局直接绑定 Pro 槽；已启动对话额度耗尽仍不自动切号。

**行为口诀**：**「开局按能力找号，运行期才谈自动切号 —— 别让一个开关既管新建又管续命」**。
