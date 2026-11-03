# 引擎语义矩阵（提取前置 · S0）

> **快照说明**：本册是 2026-09-19 对 7 个适配器的**现状快照**，用于设计尚未实施的四个提取物
> （`TurnUsageAccumulator` / `BackgroundLedger` / `SubagentStream` / 错误面工具集）。
> 它不是长期契约 —— 代码变了就以代码为准，并**回来更新这里**。
> 每条结论都带 `文件:行号`，行号基于当时的工作区（非 HEAD）。

> 目的：把 7 个适配器在五条提取面上的**现状差异逐字段摊平**——只有摊平了，提取物接口才装得下现实。
> 没有这张表不许动提取物。
> 状态：**进行中**（5 条轴并行调查；已完成者在下文有正文，未完成者为「待补」）。
> 基线：工作区（非 HEAD），因为工作区有 151 个未提交改动。
> **2026-11-03 更新**：`antigravity` 已整体退役，下文所有 agy 列/冻结说明仅作历史对照，不得作为新引擎模板。

| 轴 | 对应提取物 | 状态 |
|---|---|---|
| ① 工具卡构造 | A4 `ToolCardBuilder` | 待补 |
| ② 用量口径 | A1 `TurnUsageAccumulator` | ✅ §② |
| ③ 后台账本 | A3 `BackgroundLedger` | ✅ §③ |
| ④ 子代理过程流 | A2 `SubagentStream` | ✅ §④ |
| ⑤ 错误面 | A5 `engineErrors` | 待补 |

---

# ③ 后台账本（A3 `BackgroundLedger`）

## ③.0 三类引擎的分野（先立骨架）

| 类 | 引擎 | 可观测信号 | 账本必须长什么样 |
|---|---|---|---|
| **A 有完整生命周期事件** | claude（`task_started`/`task_notification`）、KAP（`background.task.started/terminated`）、codex（`SubAgentActivity` + 子线程 `turn/completed`） | 起 + 终成对 | 可开 pending 通道（「已完成待接续」是真实中间态），可回合内精准减记 |
| **B 只有派发可观测** | omp（`details.async`）、opencode（`metadata.background` + 注入文本）、kimi ACP（`run_in_background` 入参） | 只有起，终要嗅探/推断 | 必须有独立收账路径（嗅探终态 / turn 起点兜底 / 生命周期上界）；`pending` 语义多半不成立 |
| **C 完全无后台概念** | dsh（`background` 只是自发回合的 `stopReason`）、antigravity（冻结，只有 `receipt`） | 无 | 不构造账本；`backgroundPending` 缺省 |

> **B 类里三家又各走一条完全不同的收账路**（omp=键控+带内嗅探+硬上界；opencode=注入文本减记+回合起点；ACP=纯回合起点）——**这才是提取的真正难点**，不是 A/B 之差。

## ③.1 逐引擎现状（关键维度）

| 维度 | claude | codex | omp | opencode | KAP | ACP | dsh |
|---|---|---|---|---|---|---|---|
| **结构** | 标量 `bgAlive`+`pendingCont`+3 张 Set/Map `ClaudeAdapter.ts:336-362` | 标量 `bgAlive`+`bgCountedAgents:326`，**无 pending** | **键控** `Map<jobId,{type,toolCallId,expiresAt}>:315` + 匿名兜底 `:317` + `bgAlive` 为派生 getter `:327` | 标量 `bgAlive:227`+2 Set | 标量 `bgAlive:228`+`pendingCont:229`+`bgTaskNames:272`，**无 per-id 台账** | 标量 `bgAlive:123`+1 Set | 无 |
| **登记 +1** | `sniffBackgroundToolUse:2008`（`run_in_background===true`）；闸门型（不 +1）：`is_backgrounded:1578`、回执文本 `:2558` | `countBackgroundAgent:1480` ← `spawn_agent.receiverThreadIds:1617` / `SubAgentActivity(started):1643` | `sniffBackgroundDispatch:1381` ← `details.async.state==='running':1385` | `sniffBackgroundTask:1619` ← `metadata.background===true:1620`（**入参 `input.background` 必须忽略**） | `onBackgroundTask:1850` ← `background.task.started:1851` | `sniffBackgroundToolCall:752` ← 入参 `:754` | — |
| **减记 -1** | ✅ 独立终态减记 `onTaskTerminated:2023` ← `task_notification`；+ `settleBackgroundOnContinuation:2035`；幂等=`bgTaskToolUses.delete` 闸门 | ✅ `releaseBackgroundAgent:1493` ← 子线程 `turn/completed:1188` / `SubAgentActivity:1650,1654`；幂等=先 delete 才减；`Math.max(0,…)` | ✅ **四条**：`sniffBackgroundSettle:1464` / `settleInBandBackground:1542` / `sweepBgLifetime:1513` / `settleBackgroundSniff:1816` | ✅ `settleBackgroundOnTaskInject:1635`（synthetic 注入文本） | ✅ `background.task.terminated:1862`（地板挡负，**非按 id 幂等**） | ❌ **无终态减记**，仅 turn 起点归零 `:778` | — |
| **超时/上界** | `pendingCont` 30s 保鲜 `BG_PENDING_TIMEOUT_MS:96` | **零定时器** | per-job `expiresAt`（引擎声明 `timeoutSeconds`，封顶 15min，+15s 宽限）`:1391-1394`，最早到期重挂 `:1499` | **零定时器** | 30s（**是 pending 保鲜期，非任务超时**）`:116` | 无 | — |
| **复位** | `reset:2086`（spawn / interrupted）；末个 pending 认领发 **`reset`**`:2046`；注入兜底清账发 **`terminated`**`:2056`；派发失败回滚发 **`reset`**`:2521` | `reset:1516`（仅 `start()`）；起跑清账发 **`timeout`**`:1508` | `reset:1835`（仅 `start()`）；**从不发 terminated**；收账全发 `timeout` | `reset:1672`（`startInner` / `host.onExit`） | `reset:1897`（仅 WS `open`） | `reset:768`（仅 `start()`）；收账发 `timeout:782` | — |
| **迟到残帧守卫** | ✅ `bgReceiptTombstones:362` | ❌ | ✅ `toolBgReceiptMarked:326` + 守卫 `:1400-1412` | ❌ | ❌ 账本级无 | ❌ | — |
| **双拼写/双计** | 三登记源闸门分离；忽略 `task_updated` 等 `:1593` | 靠去重集 | 三张去重表 | 忽略表 `:139/140` | ✅ `task.*` 进 `KNOWN_IGNORED_EVENTS:98-99`，只认 `background.task.*` | 忽略表 `:54` | — |
| **`backgroundPending`** | `bgAlive>0 \|\| pendingCont>0` `:2091` | `bgAlive>0`，5 处全带 | `bgAlive>0`，6 处全带 | `bgAlive>0`，单点 | 同 claude `:1900`，7 处全带 | `bgAlive>0`，2 处全带 | ❌ **不带**`:890` |
| **标题来源** | ✅ `backgroundTaskTitle:3453`（引擎人写 description 优先 → `shellCommandTitle` 首行 + 60 字） | 卡标题 `L('子代理')`；真名=`agentPath` 末段 | ❌ `u.title:1442`（**未过 shellCommandTitle**） | ✅ `state.title → input.description:1625` | ⚠️ started 快照**不带 title**`:1859` | ❌ `u.title:759` | — |
| **`bgWait`** | ❌ | ❌ | ❌ | ❌ | ✅ **唯一** `BG_WAIT_TITLE_RE:120` | ❌ | ❌ |
| **receipt/background** | `background` 异步子代理；`background+receipt` 后台 Bash 回执；终态翻回 | 无 receipt；`background:true` 开卡 | receipt=单发 task/bash；fanout 子卡 `background` | receipt=`task && meta.background`，**不打 background** | receipt + `background`（未归并卡） | receipt 同帧折入，**刻意不打 background** | 无 |

## ③.2 提取障碍（★决定接口形状）

| # | 障碍 | 为什么不能共享 |
|---|---|---|
| B1 | **登记信号识别**（+1 判据） | 七家七套，全是协议知识（`run_in_background` / `is_backgrounded` / `details.async` / `metadata.background` / `background.task.started` / `receiverThreadIds`）。共享件只能收下已判定好的「这是不是一个后台任务」 |
| B2 | **减记信号识别**（-1 判据） | 同上（`task_notification` / `SubAgentActivity` / 子线程 `turn/completed` / hub 快照 / 注入文本 / 聚合回执） |
| B3 | **fail-open 方向与豁免判据** | omp「task 型不被 hub 快照收账」、claude「workflow 分流」、codex「unified exec 后台终端不入账」——都是**按协议形态定制的误伤豁免**，无法参数化成通用规则 |
| B4 | **收账时序编排** | 「`timeout` 快照必须排在 `turn.started` **之后**」（`CodexAdapter.test.ts:573-578`、`KimiAdapter.ts:776`、`OpencodeAdapter.test.ts:454`），为避开 `SessionManager.ts:6047-6052` 的 drain 路径 B 判定 |
| B5 | **`receipt`/`background`/`bgWait` 三个卡级标记** | 描述的是「这张卡的文本是不是回执」「这张卡在等谁」，与账本计数只有间接关系 |
| B6 | **标题取值** | 落到代码是每引擎一张 input schema 表；共享件最多收一个已算好的字符串 |

**结构性障碍**：八个适配器全是 `implements EngineAdapter`（纯接口，**无共享基类**）→ 提取物只能是**组合式字段**（`private bg = new BackgroundLedger(...)`），每家仍需保留薄封装。**净减代码量有限，净减 bug 面显著** —— 这个取舍要写进方案。

## ③.3 ★ omp 不能并入同一实现（本轴最重要的结论）

omp 与其余六家有**四处本质差异**：

1. **键控 + 反查**：`settleInBandBackground:1545` 必须按宿主 `toolCallId` 反查 jobId —— 标量账本没有这张反向索引。
2. **按类型豁免**：task 型不参与 hub 快照与带内收账（`:1479`/`:1488`/`:1546`）—— 需要账本认识 `kind` 并支持过滤。
3. **per-job 到期调度**：`expiresAt` + 取最早重挂（`:1499-1507`），与 claude/KAP 的「单定时器」是两种数据结构。
4. **匿名兜底子账**：`bgAliveAnon:317` + `bgSniffedToolCalls:320` + 独立到期点 `bgAnonExpiresAt:283`。

1、4 可用可选参数表达；**2、3 不能** —— 它们把「账本」从「计数器」变成「带分类和调度的小型作业表」。硬塞进参数会让接口长成 `if (engine !== 'omp')` 分支树。

**建议切法**：提取 **`BackgroundLedger` 覆盖 6 家**，omp 保留自持 `bgJobs`，只复用共享的 **广播 / 快照 / 动词语义**三件（固化成被它调用的纯函数）。**不要为了「一个类」把 omp 削成标量** —— 那会拆掉它防「挂一整夜」的两道防线。

## ③.4 接口设计要点（从差异反推）

**a) 取消字符串 `change` 参数，改成语义化动词。**
今天 `reset`/`terminated`/`timeout` 的选择已经按**调用点**分裂，不是按引擎分裂。若做成 `emit({change: 'reset'|'terminated'})`，就是把 `04-256` §1.7 的事故（回滚发 `terminated` → 假报喜）原样搬进共享件。应改为：

```
settleCompleted()  → 发 terminated（真终态，会播公告）
drain()            → 发 timeout（不再跟踪，放行队列/挂起门）
rollback()         → 发 reset（计数自愈，零公告）—— 类型上不具备发 terminated 的能力
```

**b) 两个独立的可选超时能力，不要合并成一个 `timeoutMs`**：
- `pendingTtlMs`（单定时器，claude/KAP 的 30s）
- `perJobTtl(record) => number`（最小堆/重挂扫描，omp）

**c) 账本必须内建 `key → owner` 二级索引**（供按宿主 `toolCallId` 反查），这是不能省的一格。

**d) 内建 tombstone**：`add()` 对已 settle 的 key 直接拒绝并记日志 —— 把 claude 与 omp 两套各写各的残帧守卫合流，新引擎默认获得。

## ③.5 提取后能消灭的坑

| # | 坑 | 现在哪家有 | 提取后为何不可能再犯 |
|---|---|---|---|
| P1 | 只增不减 → 假阳性挂起死锁 | codex（修复前）、omp（整夜实证）、**ACP 仍存在**（`KimiAdapter.ts:118-127`） | 「有 started 必须有可达终态」变成构造契约；未配对可被对账断言的单测捕获 |
| P2 | 回滚/失败发 `terminated` → 假报喜 | claude 曾是（已修），新调用点随时可能重犯 | API 层消除：`rollback()` 只会发 `reset` |
| P3 | 下溢/重复减记 | **KAP 无 per-id 幂等**（重复 terminated 会重复减，只有地板挡负） | 账本内建 key 去重 |
| P4 | 迟到残帧重新登记/改写 | omp + claude 两套各写各的 | 账本内建 tombstone |
| P5 | 清账不发事件 → 下游永久滞留 | claude 初版（`04-45:155`） | 账本不提供裸赋值，清账只能经四个动词，每条必发快照 |
| P6 | `backgroundPending` 漏带/口径不一致 | dsh/agy 完全不带 | 提供 `hasPending()` + 用契约测试遍历所有 `turn.ended` 发射点断言「必须带」 |
| P7 | `timeout` 与 `terminated` 混用导致队列/挂起门不释放 | `RaceManager.ts:282` 与 `chatStore.ts:4691` 都只认 `timeout` | 三个动词把「该不该播公告」「该不该放队列」编码进语义 |
| P8 | 标题取命令原文污染会话流 | **omp `:1442`、ACP `:759` 仍未清洗**（`04-256` 只修了 claude） | 共享 `backgroundTaskTitle` 纯函数上提（现为 claude 私有 `:3453`） |

## ③.6 迁移的行为等价判据（A 级，逐字必过）

1. `CodexAdapter.test.ts:605-630` —— 父回合内消费完子代理 → `backgroundPending:false`（**死锁回归锚点**），含「双到只减一次」
2. `CodexAdapter.test.ts:564-586` —— `timeout` 快照索引 > `turn.started` 索引
3. `ClaudeAdapter.test.ts:1415` —— pending 30s 无人认领必发 `timeout`
4. `ClaudeAdapter.test.ts:1443` + `:1317` —— 派发失败/被拒必须回滚且**不得发 `terminated`**
5. `ClaudeAdapter.test.ts:1470` —— interrupted 收尾先归零再 `turn.ended`
6. `KimiKapAdapter.test.ts:478` —— 下溢补偿（alive 不为负、pending 照加）
7. `KimiAdapter.test.ts:90` —— ACP turn 起点收账发 `timeout`
8. `OmpAdapter.test.ts:938`/`:964` —— 带内守卫与带内收账（整夜死锁回归锚点）
9. `OmpAdapter.test.ts:723` —— 生命周期上界到点收账

**建议**：为共享账本新建一份**参数化契约测试**（同一套断言跑 6 家 mock），把 A 级断言从「每引擎各写一遍」变成「每家跑一遍」。

## ③.7 顺带发现的文档漂移（三条，均在被当契约引用）

| 文档说法 | 代码事实 |
|---|---|
| `AGENTS.md:17` / `04-12:52` / `04-20:76` 引 codex 字段 `backgroundActiveAgents` | **该字段不存在**，实为 `bgCountedAgents`（`CodexAdapter.ts:326`） |
| `04-12:53` 写 codex 广播 `session.backgroundTask: terminated` | **该事件类型不存在**，实为 `background.status{change:'terminated'}`（`CodexAdapter.ts:1496`） |
| `04-45:41` 写 ACP 起点「归零 + 广播 terminated」 | 代码实际发 `timeout`（`KimiAdapter.ts:782`） |

---

## ③.8 S3 实施结果（2026-09-20）

**交付物**：`src/main/engine/backgroundLedger.ts`（+ `backgroundLedger.test.ts` 28 例）。
**四家接入**：claude / codex / KAP / opencode。omp 按 §③.3 刻意不并入（保留自持台账），
dsh / agy 无后台概念。

**API 形态（语义化动词，不用字符串 `change` 参数）**：

| 动词 | 语义 | 用户 |
|---|---|---|
| `register(key?, {title?})` | 登记 +1，广播 `started`；key 已存活或已结算（tombstone）→ 拒绝 | 四家 |
| `settle({key?, title?, onUnderflow})` | 真终态：alive 地板 −1、pending +1（有通道时），广播 `terminated` | 四家 |
| `revoke(key)` | **派发被拒/失败**：出位 + 地板 −1，广播 `reset`（**类型上不具备发 `terminated` 的能力** → 不可能假报喜） | claude |
| `claimPending()` | 认领待接续（KAP 口径：静默，归 0 拆 TTL） | KAP |
| `settleOnContinuation()` | 接续回合开始（claude 口径：认领 + 归 0 补发 `reset`；无可领则清存活账） | claude |
| `drain()` | 不再跟踪，广播 `timeout`（alive 已 0 则静默）；**刻意不清 key 集** | codex / opencode |
| `rollback()` | 计数自愈，广播 `reset`；清 tombstone（新事件代级可重申） | 四家 |
| `quietReset()` / `suspendPendingTtl()` | 断连 / 销毁期的两个**显式静默**口 | claude / KAP |

**三个必填/显式声明（编码协议事实，不是偏好）**：

1. `settle().onUnderflow` **必填**：`'compensate'`（claude/KAP —— 终态事件本身就是
   「有任务存在过」的证据，alive 已 0 也要 pending+1 并广播，否则完成语义永久抑制）
   vs `'ignore'`（codex/opencode —— alive 为 0 时整体空转，不误熄别人的徽章）。
2. `opts.pendingChannel`：该引擎有无「已完成待接续」这个中间态（claude/KAP 有）。
3. `opts.retiredMax`：**tombstone 开关**，编码「终态可不可锚定」—— claude/opencode 的
   终态来自嗅探/注入文本、锚不实，必须拒重申；codex 的终态按线程 id 锚定，出位即允许
   重申（**既有契约，有测试钉住**，`retiredMax: 0`）。

**修掉的真实缺陷 / 结构性消除的坑**：

| # | 坑 | 处置 |
|---|---|---|
| P1 | 只增不减 → 假阳性挂起 → 死锁 | 「有 started 必须有可达终态」成为构造契约；`drain` **不清 key** 堵死「迟到 started 记上假账」这条具体路径 |
| P2 | 回滚/失败发 `terminated` → 假报喜 | API 层消除：`revoke()` / `rollback()` 只会发 `reset` |
| P3 | 下溢 / 重复减记（KAP 无 per-id 幂等） | 账本内建 key 去重 + 地板；KAP 从此有幂等 |
| P4 | 迟到残帧重新登记 | 账本内建 tombstone（**有界**，超上限淘汰最旧；claude 原先无界） |
| P5 | 清账不发事件 → 下游永久滞留 | 动词只此八个，且**除两个显式静默口外每条必发快照**；不提供裸赋值 |
| P7 | `timeout` 与 `terminated` 混用致队列不释放 | 三个清零动词语义分明（`drain`=不再跟踪 / `rollback`=自愈 / `revoke`=没起来） |

**刻意保留在适配器**（协议知识，见模块头「刻意不做的事」）：谁算后台任务、谁算终态、
误伤豁免、**广播次序**（`timeout` 必须排在 `turn.started` 之后）、卡级标记
（`receipt`/`background`/`bgWait`）、标题取值表、claude 的两张**卡级分类**表
（`bgSniffedToolUses`/`bgTaskToolUses` —— 生命周期与计数不同，任务已终态出位而卡还没收）。

**动了一处既有测试**（唯一一处，必须记账）：`ClaudeAdapter.test.ts:1813` 那条
「pending>0 的 init 是后台汇报回合」**白盒直写**了被提取掉的私有字段
（`g.pendingCont = 1`）。账本刻意不提供裸赋值（那正是 P5），故改为走**公开路径**
造状态（`bg.register('seed')` → `bg.settle({onUnderflow:'compensate'})`），断言读
`g.bg.pending`。改动更**强**（现在真跑了一遍 register+settle 而非魔术写），非弱化。

**门禁**：新增三条 denylist 规则（`deny.hand-rolled-background-ledger` /
`deny.local-background-status-emitter` + 上批的 `deny.local-usage-arithmetic`），
并新增一条**denylist 自检**（注入合成样本断言六条规则全部真会拦、正例零误报）。

**验证**：`npm run typecheck` 绿（node + web + 两个 AST 守卫）；`npm test`
**450/451 文件 / 3966/3967 用例**，唯一失败是本机 `resolveClaude.test.ts` 的既有
环境性漂移；`test/engineParity.test.ts` 11/11 绿；四家适配器既有测试全绿
（claude 142 / codex 83 / KAP 50 / opencode 45），其中 A 级判据逐条命中：
codex 死锁回归 + 时序顺序、KAP 下溢补偿 + TTL、opencode 双到只减一次 + 时序 + onExit。

---

# ④ 子代理过程流（A2 `SubagentStream`）

## ④.0 逐引擎现状（只列有差异的维度）

| 维度 | claude | codex | KAP | opencode | omp | ACP | dsh |
|---|---|---|---|---|---|---|---|
| emit transcript | ✅ `:2744/2786` | ✅ `:1246/1301` | ✅ `:1765/1785` | ✅ `:1083/1141` | ❌ | ❌ | ❌ |
| 替代形态 | — | — | — | — | 只 `progress.line`（回执文本末行） | 无 progress | 无子代理 |
| 工具条目形态 | **分离式** `:2370`+`:2504` | **自足式** `:1290`（kind 恒 `tool_call`） | **分离式** `:1728`+`:1739` | **自足式** `:1132` | — | — | — |
| 工具信号域 | 全部工具 | **仅 `commandExecution`** `:1146-1179` | 全部 | 全部 | — | — | — |
| 环形+`toolAt`平移 | 400，无 toolAt | 400，**有平移** `:1277-1279` | 400，无 toolAt | 400，**有平移** `:1119-1121` | — | — | — |
| 尾沿读值 | 按 seq find `:2729` | 同 `:1240` | 现场读 `openIdx` `:1798` | 读尾下标 `:1155` | — | — | — |
| 进度行独立节流 | 300ms | 300ms | 300ms | **无**（自算行 `:1166`） | — | — | — |
| 终态处理 | flush→cancel→delete | flush→cancel | flush→cancel→delete；**回合尾只 cancel 不 flush** `:1805` | flush→cancel；**dispose 不 flush** `:359` | — | — | — |
| 双通道防双显 | ✅ `sawTextDelta/sawThinkDelta` | 无 | 无 | `partSent` 前缀去重 | — | — | — |
| splitter 隔离 | n/a | n/a | n/a | ✅ 每子会话独立 `:951` | — | — | — |
| 结果截断 | 4000 | **2000 尾截** | 2000 头截+… | 父 part 输出 | 4000 | 无 | — |
| 成员匹配键 | `tool_use_id` | `agentThreadId` | `subagentId` + adopt | `childSessionId`↔`toolCallId` | 槽位 `::i` | — | — |

对照列 · antigravity（冻结）：无 transcript；`progress.line` 三档固定文案 `:538/546/562/575`；`receipt:true`；**自建 2000 字截断** `:797`（不走 `captureTaskPrompt`）。

## ④.1 四家重犯的同一个 bug —— 逐条对照

| 4a16774 修的问题 | claude | codex | KAP | opencode | **还有几家各写一遍** |
|---|---|---|---|---|---|
| a O(n²) 重发全文 | `schedule():2763` | `:1263` | `:1707` | `:1101` | **4 家**（coalescer 已共享，但「脏位记账」4 份） |
| b 尾条快照过期 | seq find `:2729` | 同 `:1240` | `openIdx` `:1798` | 尾下标 `:1155` | **4 家，三种实现** |
| c splitter 串台 | n/a | n/a | n/a | 已修 `:951` | 仅 1 家 |
| d 结构事件时序 | flush→push `:2767` | `:1267` | `:1771` | `:1106`+`:1127` | **4 家** |
| e 进度行被冲空 | `:2793` | `:1306` | `:1790` | `:1148`（行源需自造） | **4 家** |
| f 终态丢尾段 | `:1706/2569/2115` | `:1397` | `:1661`（回合尾只 cancel） | `:984`（dispose 不 flush） | **4 家，两种特例** |
| g 环形下标未平移 | n/a | `:1277` | n/a | `:1119` | **2 家，一字不差的同款循环** |

**未被 4a16774 覆盖、但同样各写一遍**：工具结果幂等守卫（仅 opencode 有 `:1073`）；`seq` 身份语义（codex/opencode 靠 `toolAt` 回填 vs claude/KAP 靠渲染层 `toolCallId` 配对 —— 同一个「配对」问题在适配层与共享层各有一套）。

## ④.2 无过程流引擎的表达（★不该用 waived 布尔位）

三档显式枚举，而非「有/无」：

| 档 | 谁 | 含义 |
|---|---|---|
| `transcript` | claude / codex / KAP / opencode / **dsh** | 有精细过程流 |
| `progressOnly` | **omp**（回执行）、**agy**（固定文案） | 有卡有进度行，无转录 |
| `none` | **kimi ACP**（连 progress 都没有） | — |

> **dsh 的过程流要自己开流**（2026-10-01）：父流的 `session/follow` 确实**一个字节都不转发**子会话事件
> （`subagent/catalog` 只给身份、结算通知只给终态），但**另开一条子会话 follow 流**即可拿到全量
> 实时帧（`session/follow` 的 subagent 地址 + `assistantStream`，与官方 `openChild` 同款）——
> 本适配器正是这么做的（认领即开、收卡即关），组装全量复用共享件 `SubagentStream`，
> 故 dsh 归 `transcript` 档。**代价是明确的**：每个活跃子代理占一条 follow 流，事件量正比于真实活动
> （早期曾以「事件数随子代理数线性膨胀」为由不做，2026-10-01 用户裁定反转）。
> 流未覆盖到的卡（历史子代理 / 订阅被拒 / 认领太晚）由结算后的 `session/projections` 取 `turnOutline` **预览**兜底
> —— 粒度如实更低（逐回合、截断带「…」）；**流过条目的卡不再回退这份预览**（两套 `seq` 体系混发会互踩，
> 且实时全文比预览保真更高，反向覆盖即降级）。

## ④.3 提取障碍（★）

1. **opencode 的流来源是「另一个订阅」，不是同一连接分流**（`:943-965`）——唯一 `attach` 会做 I/O 的引擎，也是唯一需要「订阅台账 + 退订句柄」的（`:240-244`）。**订阅生命周期必须是接口一等公民**。
2. **后台派发路径与「卡收=流收」正面冲突**：opencode 父卡收尾时子代理仍在服务端跑，**不能退订**（`:1462-1474` 打 receipt、`:1487-1495` 显式排除）。
3. **KAP 的 adopt 归并**（`:1693`）：非 swarm 子代理与发起它的 `Agent` 卡是**同一张卡**（复用 `toolCallId`）—— 2026-09-21 起**前台与后台派发都归并**（此前后台另开执行卡，同一次派发裂成两张）；swarm 成员 / 嵌套 / 旧引擎恒不 adopt。
4. **KAP 回合尾只 cancel 不 flush**（`:1805`，理由：条目始终在 transcript 里、卡跨回合不销毁）—— 与「终态必须 flush」的另三家相反，硬编码会重复下发。
5. **claude 双通道**：完整块是 2.1.x 唯一来源（回归锚点），不能删。
6. **codex 工具信号域窄**（只 `commandExecution`）—— 提取后差距会显性化为**覆盖缺口**。
7. **opencode 无独立行源**（从 part 文本自算 `:1166`）—— 统一接口必须给行源留策略位，否则要么把它的行写成空串、要么把别家的行冲空。

## ④.4 迁移等价判据（A 级）

| 不变量 | 四处写法（同一条） |
|---|---|
| **尾沿必发最新全文** | `KimiKapAdapter.test.ts:741-745` / `OpencodeAdapter.test.ts:842-865` / `ClaudeAdapter.subagentTranscript.test.ts:105-106` / `CodexAdapter.subagentTranscript.test.ts:78` |
| 转录帧带真实进度行 | `ClaudeAdapter.subagentTranscript.test.ts:64` / `CodexAdapter...:61` |
| 结构事件先 flush 旧尾再落新条目 | `KimiKapAdapter.test.ts:732-753`（精确断言事件序列） |
| 终态尾条早于 completed upsert | `KimiKapAdapter.test.ts:755-777` |
| 子会话退订恰好一次、可重入 | `OpencodeAdapter.test.ts:871-902` / `OpencodeEventHub.test.ts:176-223` |
| 后台派发父卡收尾不退订 | `OpencodeAdapter.test.ts:822-840` |
| 闭栏 ``` 收尾冲 splitter hold 尾 | `OpencodeAdapter.test.ts:764-786` |
| 共享件独立判据（**不得改动语义**） | `scripts/smoke-subagent-transcript.mjs`（21 项） |

---

## ④.5 S4 实施结果（2026-09-20）

**交付物**：`src/main/engine/subagentStream.ts`（+ `subagentStream.test.ts` 23 例）。
**四家接入**：claude / codex / KAP / opencode。omp（无转录）不涉及；dsh 于 2026-10-01 接入（子会话 follow 实时流 + 结算兜底，见 ④.2）。

**API**：`pushText / pushThink / pushToolCall / pushToolResult / patchTool /
setLine / clearLineSource / flush / flushIfDirty / cancel / close` + `line` / `transcript` 只读。

**结构性消除的坑**（逐条对应 §④.1 那张「同一个 bug 修了四遍」的表）：

| 原坑 | 消法 |
|---|---|
| **a** O(n²) 重发全文（脏位记账四份） | 条目与游标由本类独占，节流回调**现场读**当前条目 |
| **b** 尾条快照过期（四家三种写法） | 同上：闭包绝不持条目快照（`KAP:732-753` 的 A 级判据钉着） |
| **d** 结构事件时序（四家各写一遍） | `pushToolCall` / `pushToolResult` / `append` **内部**先冲刷再落条目 |
| **e** 进度行被冲空（四家各写一遍） | 转录帧**恒带**当前行；且**先推行再落/续条目**（次序倒了首帧带空行） |
| **f** 终态丢尾段（两种特例） | `close()` = 先冲刷尾条再停表；`cancel()` = 只停表（KAP 回合尾 / opencode dispose 各取所需） |
| **g★** 环形下标未平移（**两家一字不差的同款循环**） | `patchTool(toolCallId, …)` 按 id 在**活窗口**查找 —— 调用方拿不到下标，`toolAt` 那类平移**在类型上写不出来**。挤出窗口 = 返回 `false` 且不下发（而不是像旧下标那样**改错条目**） |

**迁移中被实测逼出来的三处模块修正**（都由子代理的 A 级判据暴露，不是我预想的）：

1. **★ 写时复制**：续写与 `patchTool` 必须**替换对象**而不是就地改。就地改会让
   **已下发的帧被后续增量追溯改写** —— KAP 的 A 级判据 `:732-753` 立刻红
   （四家原实现都是 `transcript[i] = {...prev, text}` 的替换写法）。已加专测钉住。
2. **先推行、再落条目**：原实现把行推导放在 append **之后** → 转录帧带的是空行 /
   上一帧的旧行，直接违反「转录帧带真实进度行」（claude `:64`、codex `:61`）。
   四家原本都是「先推行」的次序。已加专测钉住。
3. **`flushIfDirty()`**（opencode 提出并实测承重）：`flush()` 与
   `createTailCoalescer.flush()` 同语义是**无条件**重发，而「关掉这条流但没有待发
   变更」的路径（opencode `releaseChild`）不该再补一刀。此前 opencode 靠自留
   1 bit `tailPending` 绕过；该位已收进共享件（`releaseChild` 改调 `flushIfDirty()`，
   本地记账归零）。

另修一处零键纪律：`pushToolResult` 不再凭空写 `text: ''`（claude 的旧条目无该键）。

**刻意留在适配器**（协议知识，见模块头「刻意不做的事」）：订阅生命周期
（**opencode 的 attach 做 I/O，且后台派发路径不能退订** —— 判据 `:822-840` 通过，
`SubagentStream` 构造时只闭包 `toolCallId` 字符串、物理上够不着订阅台账）、
卡片归并 adopt（KAP）、工具信号域（codex 仅 `commandExecution`）、
双通道防双显（claude `sawTextDelta/sawThinkDelta` 原样保留）、
工具结果幂等守卫（opencode）、工具文本截断上限（**各家不同，共享件不截**：
claude 4000 / codex 2000 尾截 / KAP 入参 2000 + 输出 4000）。

> **2026-09-21 更正**：上面这句「各家不同」**是错的** —— 复用审计（`reuse-audit.mjs`）扫出
> 四家 `SUBAGENT_TRANSCRIPT_ARG_MAX = 2000` / `_OUTPUT_MAX = 4000` **值完全相同**，截断函数
> 同为 `truncateMiddle`，差别只在传进去的正文是什么。上限已收敛进
> `@shared/subagentTranscript`（见 `## ⑪`）。原文保留以存史，但**不要**再据此判断「不能统一」。

**门禁**：新增两条 denylist 规则（`deny.local-transcript-index-bookkeeping` /
`deny.local-transcript-coalescer`），denylist 自检扩到**八条规则**全覆盖。
（2026-09-21 又加两条 → 现为 **10** 条，见 `## ⑪`。）

**验证**：`npm run typecheck` 绿；`npm test` **451/452 文件 / 3997/3998 用例**
（唯一失败是本机 `resolveClaude.test.ts` 的既有环境性漂移）；`npm run build:mobile` 绿；
`test/engineParity.test.ts` 11/11 绿；四家 A 级判据逐条命中（尾沿最新全文 / 转录帧带真实
进度行 / 结构事件先 flush / 终态尾条早于 completed / 退订恰好一次可重入 /
后台派发父卡不退订 / 闭栏 ``` 冲 splitter 尾）。

**本批未做**：假正常改判的共享机制（⑤.6.4，现只有 omp 有实现）、
`guardBlocks` 空内容守卫生成器（⑤.6.2，方向相反）」、
远端投影截断（`settingsProjection` 的 `TRANSCRIPT_REMOTE_MAX` —— 本批**未改 wire 形状**，
故无需动它）。

---

# ② 用量口径（A1 `TurnUsageAccumulator`）

## ②.0 逐引擎现状（只列有差异的维度）

| 维度 | claude | codex | omp | opencode | KAP | ACP | dsh |
|---|---|---|---|---|---|---|---|
| 数据源 | `result.usage`+`modelUsage`；单次占用另取 message_start/delta | `thread/tokenUsage` 的 `total`/`last` | `res.usage`；`usage_update` 只给 used/size | `step-finish`；message 级 tokens 兜底 | `turn.step.completed` | `usage_update`（**无 token**） | `usage` chunk |
| **语义类别** | 回合累计 | `total`=**会话累计**、`last`=单次 | **会话累计（待坐实，见 ②.4）** | 单次（增量） | 单次 | 仅上下文水位 | 单次 |
| 差分 | 无需 | `diffBreakdown`+首回合 `total−last` 反推+**双基线** | **无** | 无需 | 无需+`usageSteps` 防双计 | — | 无需 |
| cache 语义 | input **不含**缓存 → 相加 | **已含**；兼容端点 `cached>input` 归一 | **单列**，适配器不归一（靠读时） | 单列 → 适配器相加；cached 只取 read | 三桶相加 | 单列 | 三桶互斥相加 |
| apiCalls | `num_turns` 真实 | 逐推送 +1 真实；bg 独立 | **估算** `1+去重工具数`+`estimated` | 逐 step +1 真实 | 逐 step 真实 | — | 逐 chunk 真实 |
| contextUsed | `lastApiInputTokens`（最后一次单次调用） | **`last.totalTokens`**（非 total） | `usage_update.used` | 最后一步全量 | `agent.status.updated` | `usage_update.used` | `lastCallTotal` |
| contextSize | **习得表** `modelWindows.json` | 引擎自报 | 引擎自报 | **静态目录** | 引擎自报 | 引擎自报 | 引擎自报 |
| snapshotInFlight | ✅（只读 heldUsage，**无 contextUsed**） | ✅（含 contextUsed，双基线） | ❌ | ✅（无 contextMax） | ✅ | ❌（**正确的保守**：used-only 会被丢弃） | ✅（无 contextMax） |
| 估算兜底 | `chars/1.7`+`approx` | 无 | `chars/1.7`；**有一处估算不标 approx** `:713-720` | 无 | 无 | `chars/1.7` | 无 |
| 挂起期合并 | ✅ `heldUsage`+`mergeHeldUsage` | 等价物=bg 基线+`pendingSubagentUsage` | 无 | 无 | 无 | 无 | 无 |
| 子代理并入 | **不并入** | **跨回合并入**（收卡入池→下回合结算） | 不并入 | **明确不并入** | **同回合并入**+`usageSteps` 防双计 | — | — |
| totalTokens | 重算 | 重算 | **沿用引擎值** | 重算 | 未设 | 未设 | 重算 |

## ②.1 结论：4 个正交开关 + 1 条无条件规则

| 差异轴 | 表达方式 |
|---|---|
| A3 会话累计需差分 | `{cumulative:true}` ✅ |
| CX 基线反推 + 双基线 | **不能参数化** → 累积器只收**注入式基线**（`setBaseline` / `feedAbsolute` / `settle`），推算留适配器 |
| CX `last` 单次快照 | `{lastCallOnly:true}` ✅ |
| OC reasoning 单列 | `{reasoningSeparate:true}` ✅ |
| 估算 calls | 共享 `estimateCalls(去重工具数)` + `apiCallsEstimated` ✅ |
| 挂起/子代理三种时序 | 惰性池 `stage(b)` / `takeStaged()`，**何时 stage/take 全由适配器决定** |
| **cache 语义** | ❌ **不要做成开关** —— `cached > rawInput → input += cached` 这条规则**对所有引擎都安全**（已含缓存的正常路径不会触发），应做成**无条件幂等归一**收进累积器内部，等于把 `normalizeBreakdown` 提升为全员共享 |
| `totalTokens` | 统一重算（`normalizeTurnUsage` 本就不读该字段，零风险） |
| `costUsd` | **明确排除**（三处口径各异且下游无消费者，见 ②.3） |

## ②.2 提取障碍（必须留适配器）

1. CX 的基线反推与双基线（`:991-994`/`:297`/`:929`）
2. CX 的跨回合待结算池（`:1400-1411`→`:1349-1365`）——并入时机是语义不是算术
3. CL 的挂起触发条件（`asyncTaskIds.size>0 && promptActive` `:3149`）+ 兜底定时器（`:1938-1958`）+「快照只能读 heldUsage 不能读 lastUsage」这条约束本身是适配器知识
4. KAP 的 `usageSteps` 防双计（`:1667-1670`/`:1757`）挂在子代理视图上
5. **子代理是否并入是产品决策**（CX/KAP 并入、CL/OC 明确不并入）——累积器只提供池子，**不能默认并入**
6. DSH 的 `liveUsageSeen` 去重（`:152`/`:493`/`:559`）——实时帧与 settlement 报同一笔账
7. OC 的两条量并存（`step-finish` 进回合账 / `message.tokens` 只当 contextUsed）
8. OC 的 compaction 消息排除（`:1219-1221`）
9. 上下文窗口解析链（习得表 / 静态目录 / 引擎自报）——累积器只收最终数值
10. **KIM/OMP 保持不实现 `snapshotInFlightUsage` 是正确的保守选择**（used-only 快照会被 `SessionManager.ts:5308` 静默丢弃），不要为了「7 个都实现」硬造

## ②.3 提取后能消灭的坑（含两处 live bug）

| # | 坑 | 现状 | 提取后 |
|---|---|---|---|
| 1 | **OMP / agy 把会话累计当回合量透传 → 总账虚增** | `OmpAdapter.ts:701-712` 无基线无差分 | 累计语义需显式声明，基线缺省时统一反推或拒绝入账 |
| 2 | **★ 检查点写路径完全没归一（live bug）** | `SessionManager.ts:5856-5859` 直接取 `u.inputTokens` 建行（`:5176` 直接 `accum`），而消息行走的是 `:5231` 归一版 → **同一引擎的 error/闪退/退出冲账回合，`input` 比正常回合少一份 cached** | 写路径只有一处归一 |
| 3 | `cached > input` 嗅探只有 codex 有 | `CodexAdapter.ts:1988` | 无条件幂等应用 |
| 4 | `apiCalls` 估算公式两处、去重口径不同 | 适配器 `Set` 去重 vs 读时「tool_call 消息计数」`usageSummary.ts:45` | 单点，存量行与运行时行不可能不同 |
| 5 | `chars/1.7` 三份拷贝 + 一处不标 approx | `ClaudeAdapter.ts:3673` / `OmpAdapter.ts:2428`（`:713` 不标） / `KimiAdapter.ts:919` | 单点 + 强制标 approx |
| 6 | `totalTokens` 三种口径 | 重算 / 沿用引擎值 / 缺失 | 统一重算 |
| 7 | `snapshotInFlightUsage` 与 `finishTurn` 同口径只靠注释 | 实际字段差：CX/CL/KAP/DSH/OC 都不带 `contextMax`，CL 不带 `contextUsed` | 同源构造 |
| 8 | 挂起/子代理合并算术三份 | CL 手写四字段相加 / CX / KAP 就地 `+=` | 单点 |

## ②.4 ★ 已坐实（2026-09-20，S2 开工前）：omp 是**回合增量**，不是会话累计

**结论：omp 的 ACP `prompt` 响应 `usage` 是回合增量；`cumulative` 绝不能加。**

证据（omp 18.1.18 dist `cli.js`，ACP server 类内）：

```js
// 回合开账抓绝对累计快照
promptTurn = { …, usageBaseline: this.#Ce(session.sessionManager.getUsageStatistics()) }
// 收尾用基线差分
usage: this.#Me(t.usageBaseline, session.sessionManager.getUsageStatistics())
// agent_end 路径同样
usage: this.#Me(s.usageBaseline, session.sessionManager.getUsageStatistics())
```

- `#Ce(e)` = 绝对累计快照 `{input, output, cacheRead, cacheWrite, totalTokens, …}`；
- `#Me(e,t)` = 逐字段 `Math.max(0, t.X - e.X)`，产出
  `{inputTokens, outputTokens, totalTokens, cachedReadTokens?, cachedWriteTokens?}`，
  且 `totalTokens` 差值为 0 时整体返回 `undefined`。

**判定依据**：我们适配器读的字段名与 `#Me` 的输出**逐字相同**（`cachedReadTokens`
在整个 22 MB bundle 里只出现一次，就在 `#Me` 里）；`#Ce` 用的是另一套名字
（`cacheRead`/`cacheWrite`）。**引擎自己做了差分。**

**推论**：②.3 坑 1 的「omp 把会话累计当回合量透传 → 总账虚增」**不成立**
（那条是 agy 的实测被误记到 omp 头上 —— 矩阵原就怀疑「四轮 11827→23726→
35697→47740」两处同数）。omp 真正的问题是**另一个**：`inputTokens` 不含缓存且
从不归一，于是同一回合在「消息行」（读时归一）与「检查点行」
（`SessionManager.ts:5834` 直取 `u.inputTokens`）差一份 cache read，再加上
`cachedWriteTokens` 被整个丢弃。两项均已修（见下）。

**另一个必须记住的教训**：`npx tsc --noEmit` 在仓库根是**假绿** —— 根
`tsconfig.json` 是 solution 形态（`files: []` + references），不展开 references，
实际编译 0 个文件。**只有 `npm run typecheck`（走 `-p tsconfig.node.json` /
`tsconfig.web.json`）算数。**

## ②.4b 原始未决记录（保留，供追溯）

**OMP 的 `res.usage` 到底是不是会话累计？** 代码里没有任何差分、文档（`04-17-omp.md`）也没记。若确认累计 → 这是**当前 live bug**（总账虚增）；若其实是回合量 → **不能加 `cumulative`**，否则会把正确的值差分成错的。**这条不确认就把结论固化进共享件。**

补充事实：调查中被引作 omp 证据的「四轮 11827→23726→35697→47740」，与本会话早前对 **agy**（`gemini-3.8-flash-low`，`agy --input-format stream-json`）的实测输出**完全同数**。两处是否为同一次实测被误记，需核对；agy 的会话累计语义**已由该实测坐实**，omp 的**尚未**。

## ②.5 迁移等价判据（A 级）

| 判据 | 位置 | 覆盖 |
|---|---|---|
| ★★★ 归一规则现成判据 | `src/shared/usageSummary.test.ts:6-42` | approx 剔除 / `cached>input` / omp·agy 原始语义 / codex 不重复累加 |
| ★★★ A3+B+C 三条差异的合并判据 | `CodexAdapter.test.ts:277-304` | 第三方端点归一 + 基线反推 |
| ★★★ 时序③跨回合池 | `CodexAdapter.test.ts:234-275` | 子代理独立线程收卡并入父回合 |
| ★★★ 逐调用累加 + contextUsed 取最后值 | `OpencodeAdapter.test.ts:571-599` | 两步工具循环 |
| ★★★ 估算 calls | `OmpAdapter.test.ts:1042-1062`；`KimiAdapter.test.ts:103` | 去重口径 |
| ★★★ 快照同口径 | `DshAdapter.snapshot.test.ts:31-45` | 零累计 null / 三桶折叠 |
| ★★★ 单次 vs 回合累计分流 | `ClaudeAdapter.test.ts:1051-1090` | 子代理 stream_event 不混入主线程占用 |
| ⚠ **零覆盖（最大迁移风险）** | `KimiKapAdapter.test.ts` grep `usage`/`apiCalls`/`inputTokens` **全无命中** | KAP 的逐步累计 + 子代理并入 + 防双计**没有任何单测** → **先补锚点再动** |
| ⚠ 盲区 | `SessionManager.checkpoint.test.ts:112/137/253/303/374` | stub 全是 codex 语义（input 已含 cached）→ **②.3 坑 2 测不出来**；迁移时应补一条 omp 语义的检查点行用例 |


---

## ②.6 S2 实施结果（2026-09-20）

**交付物**：`src/main/engine/turnUsage.ts`（+ `turnUsage.test.ts` 27 例）。
六引擎全部接入（antigravity 冻结、未动）。既有适配器测试**一行未改**全绿。

**口径修复（真实缺陷）**：

| # | 缺陷 | 修法 |
|---|---|---|
| 1 | **omp `inputTokens` 不含缓存且从不归一** → 同一回合「消息行」（读时归一）与「检查点行」（`SessionManager.ts:5834` 直取）差一份 cache read | 三桶相加 + 无条件幂等归一收进 `bucketsToBreakdown` |
| 2 | **omp `cachedWriteTokens` 整个丢弃** → 总上行少算一份缓存写入 | omp 分支改读该字段并计入总上行（不计入 cached 子集 —— 写入不是命中） |
| 3 | **omp usage_update 兜底分支漏标 `approx`** → `chars/1.7` 估算被当真实数据入账 | `estimateTokens` / `approxUsage` 单点，估算行必带 `approx` |
| 4 | **claude 挂起池里 held 的 `apiCalls` 在「有调用无 token」时被丢** | 挂起池统一由累积器持有计数，`finish()` 先读计数再清池 |
| 5 | **移动端 `TurnParts.tsx` 手抄第六份 cache 嗅探**（审计漏项，由新 denylist 当场抓出） | 真源下沉 `@shared/usageSummary.normalizeInputTokens`（渲染层不能 import 主进程模块） |
| 6 | `totalTokens` 三种口径（重算 / 沿用引擎值 / KAP 不设） | 恒重算（`normalizeTurnUsage` 本就不读该字段，零风险） |
| 7 | `chars/1.7` 三份拷贝 | 单点 `estimateTokens` |

**★ 一条必须记住的陷阱**：归一**对加法不成立**
（`normalize(a+b) ≠ normalize(a)+normalize(b)`）。两个**已归一**的量相加必不触发
（`a.cached+b.cached ≤ a.input+b.input`），但掺入**未归一**的量时，出口归一会把
对方已含的 cache 再加一遍。故一切池/挂起/待结算结构的契约是**只存已归一的量**。
codex 的跨回合子代理池踩在这个边界上（`closeSubagentCard` 入池前先归一），
`turnUsage.test.ts` 有一条专门的锚点钉住它。

**codex 的刻意分歧**：它是唯一「会话累计型」通道，有**两个互不污染的账户**
（prompt 回合 / 后台回合各一套基线）+ 首回合 `total − last` 反推基线 ——
这些是协议知识，累积器刻意不猜。故 codex 只用**纯函数层**
（`diffBreakdown` / `normalizeBreakdown` / `usageFromBreakdown` /
`snapshotFromBreakdown`），`snapshot ≡ finish` 的字段集同源仍由共享件保证。

**未做（有意）**：omp / kimi 不实现 `snapshotInFlightUsage` —— 保持既有保守选择
（used-only 快照会被 `SessionManager` 静默丢弃），不为了「六家都有」硬造。

**门禁**：新增四条 denylist 规则（`deny.chars-per-token-estimate` /
`deny.cached-over-input-sniff` / `deny.local-usage-arithmetic` /
`deny.virtual-uri-regex`）。上线当场抓出第 5 条（移动端第六份拷贝）。

**验证**：`npm run typecheck` 绿（node + web + 两个 AST 守卫）；
`npm test` **449/450 文件 / 3938/3939 用例**，唯一失败是本机 `resolveClaude.test.ts`
的既有环境性漂移（基线冻结时即存在）；`npm run build:mobile` 绿；
`test/engineParity.test.ts` 10/10 绿。

---

# ① 工具卡构造（A4 `ToolCardBuilder`）

## ①.0 两处合并语义（所有坑的根源）

| 层 | 位置 | 语义 |
|---|---|---|
| 事件级字段（`title`/`toolKind`/`toolName`/`status`/`locations`） | `chatStore.ts:5798-5803` | `event.X ?? prev.X` —— **显式 `undefined` 安全** |
| **`content` 整块** | `chatStore.ts:5802` → `mergeToolContent` `{...prev,...next}` | **浅合并：`next` 上任何显式 `undefined` 的键都擦掉 `prev` 同键** |

`mergeToolContent` 只对 3 个键做了保活补丁（`taskPrompt` `:5642`、`subagent` `:5651`、`progress` `:5656`），**其余 18 个子字段裸覆盖** —— 这是「有值才建键」纪律存在的唯一原因。

## ①.1 逐引擎现状（只列有差异的维度）

| 维度 | claude | codex | omp | opencode | KAP | ACP | dsh |
|---|---|---|---|---|---|---|---|
| 产出点 | **18 处**（一卡多帧状态机） | **14 处**（单帧全量） | **10 处** | **4 处**（part 快照重放 + `partSent` 守卫） | **12 处** | 4 处 | 2 处 |
| `toolCallId` | `block.id`，**空串无守卫** | `item.id`；子代理合成 `subagent:<thread>` | `u.toolCallId`，空串无守卫；fanout `::i` | `callID ?? partID`（有降级） | 空串无守卫 | 空串无守卫 | **开卡与终态算法不同（见坑 D）** |
| title 清洗 | 仅 execute `:2360` | 仅 execute `:1559` | **无条件清一切** `:1206` | **不清** `:1500` | 有（等待卡豁免 `:1342`） | 无条件 `:635` | 有 + 专用解包器 `:1122` |
| `toolKind` | 名字映射表 `:3388`；子代理强制 `task` | 事件类型硬编码 | **引擎自报直通** `:1273` | 名字映射表 `:1813` | display.kind 硬编码 | **直通**（仅 task 覆写） | 名字映射表 `:1100` |
| `status` | 无映射，字面量 | `mapItemStatus:2011`（含 `declined`） | `mapStatus:2177`（default 返回原串） | `mapToolStatus:1853` | 无映射 | **裸 cast** `:638` | 无映射 |
| **终态防回退** | ❌ | ❌ | ✅ **独家** `:1227-1236` | ❌ | ❌ | ❌ | ❌ |
| `diff` | ✅ 完整 before/after | ❌ **从不** | ✅ | ❌（只有 patch） | ✅ | ✅ | ❌ |
| `patch` | ❌ | ❌ | ✅ | ✅ | ❌ | ❌ | ❌ |
| `additions/deletions` | LCS 补 | ❌ | LCS 补 | **自报** `:1831` | LCS 补 | LCS 补 | ❌ |
| `changeKind` | ❌ | ❌ | ❌ | ✅ **独家** | ❌ | ❌ | ❌ |
| `matches`/`exitCode` | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ✅ |
| `content.command` | ✅ | ✅ | ✅ | ❌ **缺口** | ✅ | ✅ | ✅ |
| `progress` | line+tail+events+transcript | line+transcript | line（回执尾行） | line+transcript（无 tail/events） | line+transcript | ❌ | ❌ |
| `receipt` 翻回 false | ✅ 三处 | ❌ | ✅ 一处 | ❌ | ❌ | ❌ | ❌ |
| `bgWait`/`images`/`workflow` | workflow ✅ | ❌ | images+autoApproved ✅ | ❌ | bgWait ✅ 独家 | ❌ | ❌ |
| 虚拟路径过滤 | ❌（靠下游 3 层） | ❌ | ✅ **独家** `:2392` | ❌ | ❌ | ❌ | ❌ |
| 「有值才建键」 | 部分 | ✅ **有注释** `:1549` | ✅ **真删键** `:2230` | 有守卫 | ⚠️ **有反例** `:1415` | 有注释 | 有守卫 |

## ①.2 差异维度（14 条，标能否参数化）

**能参数化**：D1 diff 三态（完整/patch/无）· D2 行数统一调 `fillEditCounts`（**收益最大**）· D4 终态防回退台账 · D5 `toolKind` 三来源（`toolKindFromEngine` 开关）· D6 title 清洗策略（`always|execute-only|never`）· D7 id 合成 + 空串守卫 · D8 子代理 name 三写法 · D9 `receipt`/`background` 三态 API · D10 `progress` 透传 · D12 有值才建键 · D13 虚拟路径过滤 · D14 compact 卡 id 形态（**刻意不统一**）

**不能参数化**：D3 状态映射表（引擎词汇互不相交；接口应接受**已归一化的 `ToolCallStatus`**）· **D11 `content.command`** —— opencode 不产是**真实缺口**（违反 `types.ts:355` 契约），提取时应改为 `toolKind==='execute' → command 必填`

## ①.3 提取障碍（必须留适配器）

1. **5 套子代理生命周期状态机**（claude/codex/omp/opencode/KAP 各自的 cards/台账/去抖定时器）——它**驱动**卡片产出时机；builder 只应是**纯函数**
2. **omp 的 fanout 拆卡与产物回填**（回执文本语法 `(job \`X\`)`、`Background task X complete.`、`<task-result>` 信封）——协议解码，非卡片构造
3. **KAP 的 `displayView`**（`2212-2293`）——它是 builder 的**上游投影**（输出已是 builder 的输入形态）
4. **各家标题来源解包器**（dsh `invokeExpressionPayload` / codex `agentDisplayName` / claude `backgroundTaskTitle`）
5. **opencode `partSent` 增量守卫** + codex started/completed 两帧语义 —— 传输层语义

**结构性预警**：codex `fileChange` 只有 `locations` 无 `content`（唯一「编辑卡无 diff/patch/行数」形态）→ **接口必须允许「有 locations 无 content」**，否则 codex 会被迫造假数据。

## ①.4 提取后能消灭的坑（10 条，含 2 处 live bug）

| # | 坑 | 现状 | 提取后 |
|---|---|---|---|
| **A** | 显式 `undefined` 擦旧 content 键 | **唯一现存反例：`KimiKapAdapter.ts:1415`** `content:{text}`（`text` 可为 undefined）→ 擦掉 `:2273` 写入的 text | builder 内部 `if (v!==undefined)`，调用方无法再犯 |
| **B** | 漏调 `fillEditCounts` → 编辑卡无 +N/−N | **codex / dsh 从不调**（真实盲区） | builder 返回前统一调一次（幂等） |
| **C** | 终态被迟到 in_progress 帧打回（卡永远 Delegating） | **只有 omp 修了**（注释记载「实测挂死」） | 台账收进 builder，7 家统一获得 |
| **D** | **★ dsh 开卡 id 与终态 id 算法不一致（live bug）** | `evt.callId` 缺失时开卡 `call-<turnId>-<name>`（`:530`）、终态 `result-<turnId>`（`:552`）→ **终态永远找不到开卡的卡，卡永久转圈** | builder 收口 fallback 生成器 |
| **E** | 空 `toolCallId` 建卡 | 5 家开卡侧无守卫（claude 结果路径有 `:2476`，开卡侧没有 —— **同源不一致**） | builder 入口 `if (!id) return` |
| **F** | 虚拟路径 leak 到 locations | 只有 omp 在适配器层过滤；下游 3 层兜底且**前两层只对 editish 卡生效** | builder 统一 `mapLocations` |
| **G** | `receipt`/`background` 忘翻回 false | codex/opencode/KAP 从不翻回 | 三态 API 强制表态 |
| **H** | `toolKind`/`status` 未经映射直通 | omp `:1273`、ACP `:638`（裸 cast） | 显式开关区分「已归一化 / 引擎直通」 |
| **I** | opencode 命令卡缺 `content.command` | 违反 `types.ts:355` 契约 | execute 卡强制必填 |
| **J** | `matches`/`exitCode` 只 2 家填 | 5 家即使引擎给了也丢 | 统一入口 |

## ①.5 迁移等价判据（A 级）

1. **`shellCommand.test.ts` 全绿** —— builder 必须只调用 `shellCommandTitle`/`shellCommandLabel`，**不得自实现清洗**
2. `editCounts.test.ts:34` 「引擎已上报行数时不覆盖」—— builder 统一调用的合法性依据
3. `OmpAdapter.test.ts:317`（终态防回退）+ `:52`（title 清洗）—— omp 断言必须原样通过
4. `chatStore.subagent.test.ts:30-139` —— content 合并语义的完整回归网
5. `ClaudeAdapter.subagentTranscript.test.ts:64` / `CodexAdapter.subagentTranscript.test.ts:61` —— 「转录携带真实进度行」= 坑 A 的跨引擎判据
6. `KimiAdapter.test.ts:137` / `ClaudeAdapter.subagentTranscript.test.ts:110` —— taskPrompt 三态
7. `DshAdapter.liveText.test.ts:192` —— 「command 契约只属 execute 卡」

## ①.6 接口形态建议

**`buildToolCard(frame: ToolCardFrame, opts): EngineEvent | undefined`** —— 输入是**已归一化字段 + 显式开关**（`{rawTitle?, cleanTitle?, toolKindFromEngine?, diff?, patch?, command?, settled?}`），输出**单帧** `tool.upsert`。

**状态机与协议解码一律不进 builder**；`opts` 必须存在 —— D5/D6/D8/D9 四条差异（kind 来源、title 清洗策略、子代理 name 写法、receipt 三态）**无法用统一默认值表达而不改变任一家的现有行为**。

---

# ⑤ 错误面（A5 `engineErrors`）

## ⑤.0 逐引擎现状（只列有差异的维度）

| 维度 | claude | codex | omp | opencode | KAP | ACP | dsh |
|---|---|---|---|---|---|---|---|
| `classifyError` | ✅ 2 个函数（exit/result 两表）`3657/3665` | ✅ `2040` | ✅ `2416` | ❌ **无**（产出点写死） | ✅ `2352` | ✅ `905`（**关键词表最窄**，只有 auth） | ❌ **无**（写死） |
| 关键词表 | provider 多 `rate/usage limit/credit` | `auth\|401`→provider | provider 多 `credential/api key` | — | client 多 `fetch failed/econnrefused` | 仅 auth | — |
| 结构判别 | ❌ | ❌ | 仅 busy（不参与归类） | ❌ | ❌ | ❌ | ❌ |
| 假正常改判 | ❌ | ❌ | ✅ **唯一** `:104` 尾部锚定 + 护栏 `:855` | ❌ | ❌ | ❌ | ❌ |
| 空内容方向 | **必须保留 text** `:801` | 空块有毒 `:556`（**无 `===0` 兜底**） | 有毒+兜底 `:648` | 必须保留 `:407` | 必须保留 `:2046` | 有毒+兜底 `:352` | 必须保留 `:1021` |
| `stopReason` 未知值 | 本地判定无入口 | **原样透传** | **原样透传** | 本地判定 | **原样透传** | **原样透传** | ✅ **唯一审计 + 归一**`:659` |
| `max_tokens` | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ 唯一 |
| `interrupted` | ✅ 唯一（其余用 cancelled） | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `quotaExhausted` | ❌ | ❌ | ❌ | ❌ | ✅（**结构码** `rate_limit`/`quota` `:1547`） | ❌ | ❌ |
| compatAudit 条数 | 7 | 8（含 `rpc.ts:127` **集中式 `-32601`** ← 最佳模式） | 10 | **6（12 处 catch 只有 1 处 rejected）** | 14 | 7（**parse-error 0 覆盖**） | **16（三类齐全）** |
| 看门狗 | **内联**（唯一） | 共享 | 共享 | 共享 | 共享 **+ 独立 60s reconcile** | 共享 | 共享 |
| kill 段 | 杀树 | 杀树 | 杀树 | **重启共享 serve** | **重启 host** | 杀树 | **重启 host** |

对照列 · agy（冻结）：`classifyError:812` 关键词最全（含 `permission_denied`/`resource_exhausted`）；`quotaExhausted` 带 `quotaEmail`/`quotaResetsInSeconds`（**全仓唯一**）。

## ⑤.1 ★ 系统性 bug A：错误文案先本地化、再喂重试正则 → **中英文界面下重试判定相反**

- 机制：`src/main/i18n.ts:22` 的 `L(zh,en)` 按界面语言**只返回一种**文案；`turnRetry.ts:21` 的 `NEVER_RETRY_RE` / `:30` 的 `RETRYABLE_RE` 是**纯文本正则**。
- 实例：codex 进程退出 —— 中文 `codex 进程意外退出`（`CodexAdapter.ts:415`）**不匹配** `RETRYABLE_RE` 的 `process exited`；英文 `codex process exited unexpectedly` 匹配 → **同一故障，中文界面不重试、英文界面重试**。claude `:575` 同款。
- 影响面：**所有经 `L()` 的 error message 产出点**（claude `524/575/1610`、codex `415`、omp `759/772`、opencode `298/319`、ACP `413`、KAP `521`、dsh `219/247/807/824`）。
- **修法**：`error` 事件加 `code?: string` 携带**语言无关的英文原文或引擎错误码**；`turnRetry` 优先吃 `code`，`message` 降级为兜底。

## ⑤.2 ★ 系统性 bug B：看门狗错误**永远不可重试** —— 与三处代码注释/文档的显式意图相反

- 意图（明写）：`OpencodeAdapter.ts:596` 「看门狗中止 ≠ 用户主动停止：直接 abort 不设 `cancelRequested`，**赛马编排器可对此类瞬时错误自动重试**」；`DshAdapter.ts:800` 同款；`04-12-engine-layer.md:7` ③ 同款。
- 实际：7 家的 fire/kill 文案**全部**含「中断」或 `interrupt`（claude `3211/3220`、codex `640/651`、omp `878/889`、opencode `594/610`、ACP `415/426`、KAP `524/539`、dsh `808/825`），而 `NEVER_RETRY_RE:21` 含 `interrupt|中止|中断` → **全部命中终态分支**（`:39` 先于 `RETRYABLE_RE` 判定）。
- 附带：`OpencodeAdapter.ts:298` / `DshAdapter.ts:219` 的 server-exit 文案含 `interrupted` → **共享 server 崩溃也永不自动重试**。
- **修法**：`error` 事件加 `transient?: boolean`，由产出点显式声明（看门狗 fire 段 `transient: true`），`turnRetry` 优先信该字段。

## ⑤.3 `error` 与 `turn.ended{error}` 成对性**无机制保证**

7 家都是手写两行。现存不成对产出：claude `524`/`2173`、codex `790`、opencode `910/918`、KAP `1537`、dsh `247/632`（均为「无 turnId 的控制路径」，属合理例外）——但**没有任何标记区分「刻意不成对」与「忘了成对」**。历史事故：`04-12-engine-layer.md:7`⑤ 记载 codex exit handler 不 resolve `turnDone` → `runTurn` 永久悬挂。
**修法**：共享 `emitTurnFailure(ctx, {...})` 一次发两件套；不成对的必须走显式入口 `emitAmbientError()`。

## ⑤.4 dsh `streamError` 不入 `turnHadError` —— 假正常改判的第二处缺口

`DshAdapter.ts:627-629` 只 emit error，**不置 `turnHadError`**；而 `:643 stopReasonOf` 的 `'completed'` 分支读它 → 事件流断了但引擎随后 `completed` → **回合被判为正常 `end_turn`**，重试链不启动。对比 `OpencodeAdapter.ts:1285` 的 `session.error` 分支**有**置位。
**修法**：把「error 已 emit」与「stopReason 必为 error」绑成不变量（共享旗标 + `finishTurn` 强制读取）。

## ⑤.5 吞错点全清单（本批次最该治的东西）

**判定标准**：吞掉的是**降级路径本身**（协议方法被拒 / 字段名错），调用方把失败解读为「该引擎没有这个能力」。

| # | 位置 | 吞的是什么 | 后果 |
|---|---|---|---|
| **1** | **`codex:736`** `thread/settings/update` `catch { /* 旧版无此实验方法 */ }` | 任何失败（**含 wire 字段名错**） | **无 compatAudit**。同族前科：`SandboxPolicy.type` 发 kebab-case（协议要 camelCase）→ 反序列化静默失败 → **模式热切从未真同步过**（`04-12:14`） |
| **2** | **`codex:819`** steer `catch { log.warn; return false }` | `turn/steer` 任何失败（含字段名错） | **无 compatAudit**；调用方把 `false` 读作「不可 steer」→ **原生引导从未生效**（`00-changelog:2804` 实锤，2026-08-12 才发现） |
| **3** | **`omp:918`** `setModel` 二段兜底 | 第二段被拒**完全无人接** | **无 compatAudit**。同文件 thinking 轴**有**留痕；而 thinking 轴曾因同款吞错**被埋 5 个月**（`omp:1010` 自陈）。**模型轴至今留着同一个洞** |
| **4** | **`kimi:471`** 同款二段兜底 | 同上 | **无 compatAudit**；调用方 `.catch(() => undefined)` → ACP 丢档零痕迹 |
| **5** | **`opencode:687`** 权限应答 `catch(() => undefined)` | 应答投递失败 | **无 compatAudit**。该协议面**已改名过一次**（1.17→1.18）；再改一次 → 应答静默丢失 → 引擎永久停在等授权，只能靠 30 分钟看门狗 |
| **6** | **`opencode:826/856/872/715/1333`** 提问应答 | 整批答案投递失败 | 同上；同端点在 KAP `:690` 是**留痕**的 |
| **7** | **`opencode:898`** / **`codex:776`** `fork` 抛错分支 | 抛错（非 2xx 分支已留痕） | 另 4 家（omp/kimi/KAP/dsh）**全部留痕** → 这两处是漏网 |
| **8** | **`dsh:398/740`** `.then(r => !r.ok && record).catch(() => undefined)` | **传输层抛错** | 半吞：协议拒绝可见、链路失败不可见 |
| **9** | **`dsh:258/260/296/421`** 模型/effort 应用 | 静默 | UI 显示已切换、引擎仍是旧档 —— 与 claude `:1040` 明确要杜绝的「点了 yolo 其实还在 default」同类 |
| **10** | **`opencode:1762`** 权限预放行 PATCH | 静默 | 兜底是权限卡照弹，影响可控但无留痕 |

**明确不该被「统一吞错治理」误伤的**：`opencode:580 reportTurnChannelFailure`（有 78/78 实证支撑的刻意静默，`OpencodeAdapter.test.ts:229` 守着）。

## ⑤.6 提取障碍

1. **错误载荷结构完全不同**（claude `result.is_error` / codex JSON-RPC `error{code,message}` / omp ACP `RequestError` / opencode SSE `error.name` / dsh `turn/end.errorMessage`）→ **只统一输出** `{source, message, code?}`，**不统一输入**。
2. **「空内容」定义各家相反**（4 家「必须保留 text」vs 3 家「空块有毒」），但**共同不变量是 `blocks.length >= 1`** → 提 `guardBlocks({blocks, mode: 'keep-text'|'skip-empty', fallbackText})`，两者都保证 `>=1`。
3. **图片装配通道完全不同**（base64 / `localImage` 路径 / `file://` / `resource_link` / `file_id` 上传）→ **白名单可共享**（已在 `attachments.ts:14-20`），**装配不可共享**。顺带：codex `:557/:802` 有**两处内联正则**，应改引 `inlineImageMime`。
4. **假正常改判的尾部特征是引擎特定的** → 提**机制**（尾部锚定 + 8KB 封顶 + 命中即「error + turn.ended(error) + 可选 contextLost」三件套），**pattern 表由适配器注入**（其余 6 家可为空表，但机制就位）。
5. **`source` 在 opencode/dsh 是「产出点写入」而非「文本推断」**，且承载刻意产品语义 → 分类器不统一，**只统一不变量 + 表驱动单测契约**。
6. **kill 语义按架构分化**（杀树 vs 重启共享 host）→ `TurnWatchdog` 五态不动，`onKill` 继续注入（现状已正确）。
7. **中文单语化污染分类输入**（⑤.1）→ 分类必须先于本地化。
8. **claude 是唯一内联看门狗**（`turnWatchdog.ts:2-3` 显式承认）→ 建议一并收敛（内联实现缺 `paused`/`killTimer` 封装保护，`ClaudeAdapter.ts:3188/3257` 手工清表有漏清风险）。

## ⑤.7 既有测试面 + 覆盖缺口（★）

**最硬的两份判据**：`turnRetry.test.ts`（6 例，含 `:27` 假正常改判 —— **AGENTS.md 第 13 条的自动化判据**）、`turnWatchdog.test.ts`（12 例，**重构看门狗时不可动**）。
**假正常改判唯一有专测的引擎**：omp（`OmpAdapter.test.ts:1126/1177/1229/1251` + 不误判例）—— 断言三条：`source==='provider'`、`turn.ended` **恰好 1 条**且 `stopReason==='error'`、`contextLost` 的有/无按路径区分。
**空内容/图片判据**：`KimiKapAdapter.test.ts:146/158/167/178/188`（**「一张坏图不污染整段历史」的行为化**）。

**缺口（本批次应补）**：

| 缺口 | 现状 |
|---|---|
| `classifyError` 的 source 断言 | **全仓 0 例** |
| 语言相关性 | **0 例**（⑤.1 的 bug 就在这） |
| kimi / KAP / dsh 错误面 | **0 例** |
| 看门狗 `resume` 接线（各适配器出卡→应答） | **0 例**（⑤.1/⑤.2 的漏点靠约定） |
| opencode / dsh 吞错点 | **0 例** |
| omp 模型轴两段兜底**全失败** | **0 例**（只测了「configId 被拒 → optionId 成功」） |

## ⑤.8 顺带发现：`ClaudeAdapter.ts:798-800` 两行中文注释已损坏为字面 `?`（0x3F）

同函数内的字符串字面量完好，同区域 omp/kimi/KAP 的同义注释完好 → 疑似某次并发写入的编码事故（与记忆里「工作区常被第二个会话并发编辑」吻合）。若 S1 要动 `buildUserContent`，顺手修复即可。

---

## ⑤.9 S5 实施结果（2026-09-20）

**两条系统性缺陷已修**（`error` 事件新增两个字段 + 分类器改为「声明优先、文本兜底」）：

```ts
// types.ts 的 error 事件新增：
code?: string;        // 语言无关的英文原文 / 引擎错误码
transient?: boolean;  // 产出点显式声明的瞬时性
```

`classifyTurnError(source, message, hints)` 的判定次序改为：
**`transient` → `quotaExhausted` → `code`（语言无关）→ `message`（兜底）**。
第三参兼容历史的 `boolean` 形态（既有判据文件按 `classifyTurnError(s, m, true)` 调用）。

### ⑤.1 语言相关性 —— 已修

- **根因**：`NEVER_RETRY_RE` / `RETRYABLE_RE` 是纯文本正则，而喂进去的 `message` 是
  `L(zh,en)` 本地化**之后**的文案（只返回界面语言那一种）。
- **实测后果**（新锚点 `turnRetry.test.ts` 逐字钉住）：codex 进程退出，中文
  `codex 进程意外退出 (code=1)` **不重试**（既不含英文 `process exited`，也不含中文表
  里的 `进程退出` 子串 —— 中间夹了「意外」），英文 `codex process exited unexpectedly`
  **重试**。**同一故障，中英文界面判定相反。**
- **修法**：`error.code` 携带语言无关原文；已落到产出点：codex / claude 的
  **进程退出**分支（`code: 'process exited unexpectedly'`）、dsh 的 `streamError`
  （`code: 'event-stream-error'`）、六个引擎的看门狗（见下）。

### ⑤.2 看门狗错误永远不可重试 —— 已修

- **根因**：七家的 fire/kill 文案**全部**含「中断 / interrupt」，而 `NEVER_RETRY_RE`
  就含 `interrupt|中止|中断` → **永远命中终态分支**；与三处代码注释明写的意图
  （「看门狗中止 ≠ 用户主动停止，赛马编排器可自动重试」）相反。
- **修法**：**12 个产出点**（6 个非冻结引擎 × fire + kill 两个分支）全部显式声明
  `transient: true`，并附 `code: 'watchdog-idle-timeout'` / `'watchdog-kill-escalated'`。
  分类器**优先信**该字段 —— 显式声明压过文本嗅探。

### ⑤.4 dsh `streamError` 不入 `turnHadError` —— 已修

`protocol.ts` 明写该帧是「逻辑流自身的**终结帧**（impl 中途崩溃 / session-not-found）」，
故事件流已不可信：现置 `turnHadError`，引擎随后报 `turn/complete{completed}` 不会再把
回合判成正常 `end_turn`（重试链能启动）。刻意**不**标 `transient` —— 本帧同时覆盖
`session-not-found` 这类需要用户改配置的终态。

### ⑤.5 吞错点 —— 已修 4 处（本批最该治的）

| 位置 | 处置 |
|---|---|
| codex `thread/settings/update` `catch {}` | 补记 **非 `-32601`** 的失败（`-32601` 已由 `rpc.ts:127` 集中入账，不重复）。本方法正是 `SandboxPolicy.type` 命名事故（模式热切从未真同步）的宿主 |
| codex `turn/steer` `catch { return false }` | 同上（`ActiveTurnNotSteerable` 是预期降级、只记日志）。字段名错曾让**原生引导从未生效**却被读作「不可 steer」 |
| omp `setModel` 二段兜底 | **两段各自留账**：只记第一段会让「模型轴从未生效」与「方法真被砍」在审计面上长得一模一样 —— 同族的思考轴曾因此被埋 5 个月 |
| dsh `respond(approval)` / `respond(question)` 的 `.catch(() => undefined)` | 传输层抛错此前**完全不可见**（协议拒绝已留痕、链路失败没有）→ 补记 |

`compatAudit.record` 按 `kind:detail` 指纹去重计数（不是每帧一条日志），故无刷屏风险。

### 新增覆盖（补上 §⑤.7 点名的缺口）

`turnRetry.test.ts` +9 例：语言相关性 4 例（含**逐字钉住 bug 本身**的那条）、
`transient` 压制 4 例、`code` 未命中时本地化兜底 1 例。
`classifyError` 的 source 断言、语言相关性此前**全仓 0 例**。

**验证**：`npm run typecheck` 绿；`npm test` **450/451 文件 / 3975/3976 用例**
（唯一失败是本机 `resolveClaude.test.ts` 的既有环境性漂移）；受影响引擎套件
（claude/codex/omp/opencode/dsh/kimi + turnRetry + turnWatchdog）**290/290 全绿**。

### 本批**未做**（明确记账，不含糊）

| 项 | 为什么没做 |
|---|---|
| ⑤.3 `emitTurnFailure` 成对发射 helper | 需要给 7 家 60 个 `error` 发射点分类「刻意不成对 vs 忘了成对」，是独立一批的量；现有不成对产出均为合理的控制路径例外 |
| ⑤.6.2 `guardBlocks({blocks, mode})` 空内容守卫 | 4 家「必须保留 text」vs 3 家「空块有毒」，方向相反；守卫要保证的共同不变量只有 `blocks.length >= 1`，收益小于触及 7 家发送路径的风险 |
| ⑤.6.4 假正常改判的**共享机制** | 现只有 omp 有实现（带 4 条专测）。提机制要抽出「尾部锚定 + 8KB 封顶 + 三件套」，并让其余 6 家注入空 pattern 表 —— 是独立一批 |
| ⑤.5 剩余 6 处（opencode 权限/提问应答、fork 抛错分支、dsh 模型/effort 应用） | 与已修 4 处同族，但每处都要单独判断「失败是否确实不可见」；留给下一批 |
| ⑤.6.8 claude 内联看门狗收敛到 `TurnWatchdog` | 触及 claude 回合控制流（唯一内联实现），风险与 S10 的 `TurnController` 同级，应一起评估 |

---

# ⑨ 对抗评审（Opus ×2）与修复（2026-09-20）

两路只读对抗评审：**A** = 四件提取物本体 + 门禁；**B** = 六引擎迁移等价性 + 错误面改动 + 本轮用量修复。
各自 0 条阻断，但查出下面这些**真问题**（均已修复并补判据）。

## ⑨.1 已证实的缺陷（按严重度）

| # | 问题 | 根因 | 修复 |
|---|---|---|---|
| **A1** | `turnUsage.add()/addDelta()/hold()` **不归一**，但 JSDoc 承诺「内部再过一次幂等归一」 | 实现只调 `addBreakdown`，漏了 `normalizeBreakdown`；`snapshotFromBreakdown` 同样不归一 | 三处入口各归一一次；补 3 条用例（喂半归一值不双计 + snapshot≡finish）。**这是模块卖点自身被绕过** |
| **B1** | dsh/opencode 的看门狗强杀 `transient` 是**死信** | `turnError` 是**单槽**：kill → `host.stop()` → onExit 再发一条无标记的 error 覆盖之；且裸 server 崩溃永不重试（正是本次要修的缺陷类） | 两处 onExit error 带 `code:'server-exited'` + `transient:true` |
| **B2** | opencode `snapshotInFlightUsage` **不再是只读** | 经 `prepareUsage`→`feedFallbackUsage` 把消息级快照**落账**并置 `hasStepUsage`；30s sweep 落在 `message.updated` 与 `step-finish` 之间 → 该步 token 双计 | 兜底量只并入**快照视图**（`addBreakdown`+`snapshotFromBreakdown`），唯一落账点回到 `finishTurn`；补复现用例 |
| **A2** | 门禁**假阴性**（现实形态）：`fallback.settingsViewSysPrompt` 对 omp/claude/dsh 的格不可证伪 | ① 窗口 40 行必然罩住无关的 `{engine === 'omp' && …}` JSX；② `collectEngineIdsFromText` 第④条是裸 `${id}\b`（带 `i`）→ `renderComp(` 被判成 omp | ① 窗口收 8 行（只罩那条三元链）；② 第④条加前导约束（`^`/非标识符字符/`is` 前缀）。**副产物**：该面暴露**dsh 的真实缺陷** —— dsh 是 contextSeed-only，尾支却声称「真注入面」→ 由 `R` 改判 `L` + fixTask（agy 同款）；omp/claude 尾支成立 → 改 `W` + 机制级理由 |
| **A3** | 「legacy 新引擎禁用」**无机制** | `LEGACY_DEBT` 一律进弱提示 → 新引擎 30 面全填 legacy 即可零硬违例合入 | 新增冻结基线 `LEGACY_BASELINE_ENGINES`（**刻意手写**，派生写法会让新引擎自动进名单）；非基线引擎的 legacy 格 = 硬违例 `LEGACY_NOT_FOR_NEW_ENGINE` + 自检 |
| **B3** | omp 强杀后 SDK reject 的 error 覆盖 `transient` | 同上单槽覆盖（文案未证伪，故不依赖文案） | catch 里 `watchdogKilling` 时带 `code`/`transient` |
| **B4** | `SettledTools` 首版**锁死首个终态** | 旧 omp 台账允许**终态→终态纠正**（completed→failed），首版会把它冻住 | 只挡「非终态打回终态」；终态→终态放行并改锁 + 2 条用例 |
| **A4** | denylist 四条规则**漏掉最自然的写法** | `this.cachedInputTokens > this.inputTokens`（成员访问，右侧 `\w*[Ii]nput` 跨不过 `.`）/ `Math.floor` / 箭头与类方法简写的重写 | 模式收紧三处；补「只放变体」的自检用例（防止规则退回只认标准形） |
| **A5** | `backgroundLedger` 模块头不变量**为假** | 声称「每条动词必发快照」，实际 `claimPending` 与 `settleOnContinuation` 的中间档递减不发 | 改注释为准确表述（清零/登记必发，pending 中间档递减除外，归 0 必发 `reset`）；04-257 与 SKILL 同步 |
| **A6** | `subagentStream.close()` **静默丢最后一截进度行** | 只 `coalescer.flush()`，随后 `cancel()` 把挂起的 `linePending` 一起丢掉 | `close()` 在 cancel 前补发挂起的行 + 2 条用例 |
| **A7** | `transcript` getter 注释称「只读快照」但返回**活数组** | `return this.entries` | 返回浅拷贝；元素仍同引用（要改走 `patchTool`） |

## ⑨.2 一处**未改**（记录判断）

`KimiKapAdapter` 的看门狗强杀按**取消**收尾（`resolve('cancelled')` → `stopReason='cancelled'`），
而重试链只在 `stopReason==='error'` 启动 → 那 2 个 `transient` 标记在 KAP 上**名义生效**。
这是既有设计（「中止=取消」会抑制 chatStore 的队列派发），改它属于语义变更，**已就地注释说明**、不在本次范围。

## ⑨.3 未能证伪的声称（评审明说）

- `backgroundLedger` 的「`rollback`/`revoke` 类型上不具备发 `terminated`」、tombstone 上限、pending TTL 重挂、双到幂等、`drain` 不清 key 集
- `subagentStream` 的「续写写时复制」「结构事件先 flush」「`patchTool` 替代下标平移」
- `normalizeInputTokens` 的幂等与 NaN/负值容错
- 门禁 G0 双向键集、`switch-cases`/`binding-*` 抽取、五类违例自检；19 个绑定锚点首次出现均在定义处
- 「12 个看门狗产出点」清点：全仓恰 12 处（claude 2 + codex/dsh/kimi/omp/opencode 各 2），antigravity 无 `TurnWatchdog`

## ⑨.4 被改写测试的成色（评审结论：**未弱化**）

- claude 两条 compact 用例：判据**有意倒置**（旧 workaround 正是用户报障根因），且新增 `used` 值断言；旧的安全属性（size=0 不污染 chatStore）上移到 `SessionManager` 层并由新用例钉住
- KAP 的白盒用例：改写后走**协议驱动**路径，比原「直设内部字段」更强

## ⑨.5 本轮新增判据（合计 +23 例）

`turnUsage.test.ts` +3（入口归一）· `SessionManager.contextWindow.test.ts` +4（窗口下发接线）·
`SessionManager.checkpoint.test.ts` +3（窗口补齐）· `subagentStream.test.ts` +3（close 补发 / 快照返回）·
`opencode` +1（快照只读，复现双计）· `toolCard.test.ts` +2（终态纠正）·
`engineParity.test.ts` +4（denylist 变体 / 门禁假阴性 / 新引擎禁 legacy）

**验证**：`npm run typecheck` 0 错误；`npm test` **452/453 文件 / 4018/4019 用例**
（唯一失败仍是本机 `resolveClaude.test.ts` 的既有环境性漂移）；门禁 15/15 绿。

---

# ⑩ 剩余项清零 + 测试闭环（2026-09-20 收尾）

## ⑩.1 门禁借款：18 → 3（且这 3 条全部被 antigravity 冻结挡住）

**2 条真还清**（改代码）：

| 借款 | 还法 |
|---|---|
| `fallback.settingEffectToast · dsh` | switch 缺 dsh 分支 → 落 default 显示 **codex** 的权限文案。新增 `settingEffectPermDsh`（中英各一条，文案按 `DshAdapter.setMode` 真语义写：热切权限预设 + auto/yolo 自动放行挂起审批）。`en: Record<keyof typeof zh, string>` 保证双语文案键编译期对齐 |
| `fallback.settingsViewSysPrompt · dsh` | dsh 是 contextSeed-only，设置页却走尾支声称「真系统提示词注入」。改为显式具名 `engineSystemPromptContextSeed` |

**13 条撤诉**（核实后证明原 fixTask 描述不实 / 不是缺项，**不改代码**）：

- `docOverrideEngines × 5`（codex/omp/claude/dsh/agy）：判据已核实并成文 ——
  `documentPolicy.resolveNativeDocumentExtensions` **遍历 `engineNativeExtensions`**，
  未声明者集合为空 → 用户覆盖永不被查询 → 不入名单是**正确态**。当前声明者只有
  kimi（5 种）与 opencode（.pdf）。
- `engineEffortsFor × 4`（kimi/codex/claude/agy）：该函数是**运行时目录型**水合器；
  这三家的档位由各自静态表/快照提供（`rpcHandler` 里各自的 `snapshotHydrate` 分支），
  **不经过它** → 返回 undefined 正确。
- `settingsSubagents · kimi`：**原前提两处都不实** —— ① kimi 走 unified 单卡
  `KimiSubagentCard`（`SettingsView.tsx:3043`），根本不进逐角色编辑器；② 该编辑器的
  尾支是 `['inherit']`（**不是** omp 目录）。
- `settingEffectToast · agy`：该 switch **本来就有** `case 'antigravity'`（i18n 键也在册）→
  并未落 default。
- `thinkingTier / defaultEffortsFor · agy`：已核实并成文 —— `renderer/src/effort.ts` 的
  default 分支注释即写「antigravity 等：无档位面，不下发」，落到 `[]`/undefined 是正确结果。

**仍剩 3 条（全部 agy 冻结项，需决策而非写码）**：`contextSeedSysPrompt · agy`（其设置项
疑似静默失效）、`nativeSlash · agy`（两处说法矛盾需实测定论）、`settingsViewSysPrompt · agy`
（尾支对 agy 同样撒谎，修它等于改 agy 面）。按 `AGENTS.md:61-66` 不动其代码。

## ⑩.2 收窄探针窗口**暴露的假阴性**（本次最有价值的连环发现）

| 面 | 问题 | 处置 |
|---|---|---|
| `fallback.settingsViewSysPrompt` | 窗口 40 行必然罩住无关的 `{engine === 'omp' && …}` JSX → **把分派链整段删掉门禁照样绿** | 窗口收 8 行；**副产物**：暴露 dsh 的真实谎报（见上表） |
| `fallback.defaultEffortsFor` | 窗口 25 行罩到紧邻的 `availabilityFromSnap`，其返回对象里一行 `antigravity: snap.antigravity.installed` 造成 WAIVER_STALE 假阳性；**更糟的是 kimi/opencode/dsh 的 `R` 是假通过** —— 它们只被那个邻居函数“看见”，本函数其实只列 codex/claude/omp | 窗口收 4 行；三家改正为 `W`（档位另有来源）；并借此**修复 `stripComments` 漏剥行尾注释**（`return undefined; // antigravity 等：无档位面` 曾被当成“源码提到了 agy”） |

## ⑩.3 顺手修掉的**已提交损坏**（与本次重构无关，属存量）

`SettingEffectToast.tsx` / `src/shared/ipc.ts` / `ClaudeAdapter.ts` /
`Sidebar.arrange.test.tsx` 四文件共 ~22 行**中文注释在 HEAD 里已变成字面 `?`（0x3F）**
（`ClaudeAdapter` 的那两行是 S0 审计时就记过的同款）。按代码语义逐条重写为准确注释，
全仓 `???` 归零。**零行为影响**（只动注释）。

## ⑩.4 测试闭环（能做的都跑了）

| 环 | 命令 | 结果 |
|---|---|---|
| 类型 | `npm run typecheck`（node+web+两守卫） | **0 错误** |
| 单元/集成 | `npm test` | **453/455 文件 · 4026/4028 用例**；唯一失败 = 本机 `resolveClaude.test.ts` 既有环境性漂移（连跑两轮一致） |
| 门禁 | `npx vitest run test/engineParity.test.ts` | **绿**（含 denylist 变体 / 假阴性 / 新引擎禁 legacy 三类自检） |
| 移动端 | `npm run build:mobile` | **绿** |
| **真机（引擎侧）** | `npm run phase0` | **通过** —— 真起 Kimi CLI、真跑多轮 prompt（MiniMax-M3），观测到 6 类 update；**并在引擎可用斜杠命令里看到 `skill:engine-onboard`** |
| **真机（用量线）** | `node scripts/probe-usage.mjs` | **通过** —— 实测 KAP `usage_update` 载荷只有 `{size, used}`（无 token 桶），**印证 S2 语义矩阵该条结论** |
| **共享件判据** | `node scripts/smoke-subagent-transcript.mjs` | **21/21 全通过**（S4 的既有独立判据） |
| **★ 报障端到端** | 新增 `src/main/remote/usageProjection.integration.test.ts` | **4/4 通过**：真 `SessionManager` + 真 `RemoteService` 接线（`engineEventTap → ingestEngineEvents → push('session.runtime')`），覆盖「引擎报窗口 / 只有 used / 完全未知 / 引擎报窗口不被覆盖」四走向；并做**变异验证**（摘掉补齐 → 恰好那条复现报障的用例变红，且红出的值就是用户看到的陈旧高位） |
| 按引擎文案 | 新增 `SettingEffectToast.engineCopy.test.tsx` | **5/5**：七引擎文案互不串台 + dsh 不再显示 codex 文案 + `sysPromptHintKey` 逐引擎取值与主进程真值对齐 |

**没跑的（与原因）**：`probe-omp-async-bg.mjs`（约 3 分钟真跑）、`probe-claude-subagents.mjs`
（真起 claude 多子代理）等**长时真机探针** —— 它们验的是**引擎线上事实**而非本次代码，
且会消耗真实额度；需要时说一声我跑。**真机点击级**（桌面点压缩 / 手机端看环）本环境无设备，
已用上面那条端到端集成用例替代（少了渲染层一环，其余全链真连）。

---

## ⑪ E1–E4 收敛实施结果（2026-09-21）

本轮是 **S1–S5 之后的第二轮收敛**：S1–S5 把「五条提取面」立起来，这一轮用
**复用审计**（`reuse-audit.mjs`，本次新增）扫出剩余的「同符号 ≥3 处各写一遍」，
按 SKILL 的「差异三分类」处置。

### E1 CLI 版本探测：5 份 → 1 份（`src/main/engine/cliVersionProbe.ts`）

- **收什么**：缓存 / 失败 TTL(5min) / **输入变化作废** / **同键 in-flight 去重** 的状态机，
  同步与异步共用一份缓存，`peek()` 只读不 spawn。
- **注入什么**（协议知识留各家）：`resolve`（跑哪条命令，含 claude 的 env 表）、
  `timeoutMs`（实测 claude 10s / omp·dsh 8s / opencode 5s）、`parse`（版本串格式）、
  `readDirect`（dsh 源码树读 package.json 的捷径）、`cacheKey`。
- **顺手封掉的三个真缺陷**（Opus 复核时又补认了第三条）：
  ① omp/opencode **入参变化不作废缓存**（改了 CLI 路径，版本读数与「以版本为闸」的能力门还是旧 CLI 的）；
  ② claude/omp/opencode 的异步去重**不带输入键**（并发问两个不同路径，第二个拿到第一个的结果）；
  ③ **claude 异步探测的 env 缺失**（旧代码 `spawnProbe(spec, 10_000)` 直接传 `resolveClaudeCli` 的产物，
     而该 spec **不带 `env`** → npm `cli.js` 形态下（`command === process.execPath`）子进程缺
     `ELECTRON_RUN_AS_NODE=1`，会把 Electron 二进制当 app 拉起 → 超时 → 异步路径报「未安装」，
     与**同步**路径（有 `claudeSpawnEnv`）结论分叉）。新实现在 `resolve` 里统一求值 env，两路一致。
- **自查额外堵的一处**：`settleByKey` —— 先发的慢探测完成时键已换，其结果不得写进当前键的
  缓存（变异验证：去掉守卫对应测试即红）。
- **真机验证**：`scripts/probe-cli-version.mjs` —— claude 2.1.274 / omp 18.1.18 /
  opencode 1.18.31 / dsh 0.1.1-rc.2，四家同步与异步读数一致；入参变化作废语义实测生效。
- **未迁**：antigravity（`AGENTS.md:61-66` 冻结），其副本登记进新 deny 规则的 `allowedFiles`。

### E2 转录截断上限：4 份 → 1 份（`@shared/subagentTranscript`）

四家值**完全相同**（2000 / 4000）、截断函数同为 `truncateMiddle`；旧注释「口径互不相同」
是错的（**正是它挡住了这次收敛**，同时该错话还扩散到了 `03-subagent.md` 与本册上文）。
四个适配器改为 import 共享常量；`subagentStream.ts` 的错注释一并更正。

### E3 门禁看住上述两条（`DENY_RULES` 8 → 10）

- `deny.hand-rolled-version-probe`：判据取**绕不开的状态变量**
  （`PROBE_FAIL_TTL` / `cachedVersion` / `failedAt` / `probedEntry|probedKey`）——
  第一版把函数名也算进去，立刻误报迁移后的合法薄包装（4 处），收窄后干净。
- `deny.local-transcript-caps`：只认**定义形态**（`= 数值`），引用放行。
- 两条都补了自检样本（正例零误报 + 变体形必拦），并**实测「真会拦」**：临时放一个违例文件
  → 门禁红并点名两条；删掉 → 绿。

### 本轮同期完成的「按模型分账」（不属 E1–E4，但同一批）

回合用量按模型分账落地：`UsageInfo.byModel`（各段之和 ≡ 总量；未自报模型的部分由统计侧
**残差归行模型**）→ `UsageRow.byModel` → `usageStats` 按模型桶 / `ownUsageCost` /
`turnUsageCosts`（**四个出口**）。真机证据：claude 的 `result.usage` **只含主线程调用**
（子代理在 `result.modelUsage` 另立条目），opencode 的子会话用量此前**完全丢弃**；
两家已修（codex/KAP 从「并入但记在主模型名下」改为分账），omp 协议无子代理用量字段
（无法分账，已在上文登记）。

### 验证

`npm run typecheck`（node + web + hooks-guard + check-reuse）绿；全量 `npm test`
**4093 passed / 1 failed**（唯一失败＝本机 `resolveClaude.test.ts` 既有环境性漂移）；
`build:mobile` 绿；`test/engineParity.test.ts` 15/15 绿；三个真机探针全绿
（`probe-cli-version.mjs` / `probe-claude-usage-split.mjs` / `probe-opencode-subagent-usage.mjs`）。

---

# 附：S0 结论汇总（驱动 S1–S5 的决策清单）

| 提取物 | 接口结论 | 最大障碍 | 必须先做的前置 |
|---|---|---|---|
| **A4 ToolCardBuilder** | 纯函数 `buildToolCard(frame, opts)`；`opts` 必须存在（D5/D6/D8/D9 无法用统一默认值表达）；**状态机与协议解码不进 builder** | codex `fileChange` 只有 locations 无 content；omp 回执语法解码；KAP `displayView` 是上游 | 无（最低风险，建议首做） |
| **A1 UsageAccumulator** | 4 个正交开关 `{cumulative, lastCallOnly, reasoningSeparate}` + `estimateCalls()` + 惰性 `stage/take` 池；**cache 语义做成无条件幂等归一、不做开关**；基线由适配器注入 | codex 基线反推+双基线；子代理并入是产品决策 | **★ 坐实 omp `res.usage` 是否会话累计**；KAP 用量路径**零测试覆盖，先补锚点** |
| **A3 BackgroundLedger** | **omp 不并入**（键控+per-job TTL+kind 豁免+匿名子账）；取消字符串 `change` 参数，改 `settleCompleted/drain/rollback` 三动词；两个独立超时能力 | 登记/减记信号识别（协议知识）；收账时序编排 | 无 |
| **A2 SubagentStream** | 采集面抽象 `SubagentStreamSource.attach/detach`（订阅生命周期是一等公民）；无过程流引擎用**三档枚举**非布尔 | opencode 的订阅是 I/O；KAP adopt 归并；后台派发不退订 | 无 |
| **A5 engineErrors** | 只统一**输出** `{source, message, code?, transient?}`；统一**机制**（尾部改判 / guardBlocks / 三动词错误套）；分类器留适配器 | 错误载荷结构完全不同；空内容定义相反；装配通道不同 | 无 |

**三个跨批次必修的系统性问题**（不属任何单一提取物，但不修则新引擎必重犯）：
1. **⑤.1 语言相关性** —— error 加 `code`（语言无关），重试判定改用 `code`
2. **⑤.2 看门狗不可重试** —— error 加 `transient`，看门狗 fire 段显式声明
3. **②.3 坑 2 检查点写路径未归一** —— `SessionManager.ts:5856-5859` 改为走同一归一函数

