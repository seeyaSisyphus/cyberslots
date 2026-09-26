# 04-256 · 引擎后台任务表达统一：标题取值 · 派发态识别 · 双端对齐

> 用户起于一句观察：「cc引擎这些后台任务就是执行的脚本？有必要显示出来小字吗？其他引擎为何少有这个提示文案」，
> 随后追加两条硬要求：「**派发时的状态也要识别**」「**手机端需要和桌面功能对齐**」。
> 本文是该轮设计（经 6 轮对抗评审）与实施的收口记录。

## 一、问题事实（逐条代码核实）

1. **公告是"桌面渲染层合成物"，不是会话事实**：`chatStore.ts` 的 `background.status` 分支合成定型文案并落盘；
   主进程只镜像计数（`SessionManager`），remote 旁路原先**没有** `background.status` 分支 → 手机端拿不到任何后台态，
   只看到桌面落盘的系统消息文本。
2. **手机 locale 独立于桌面**（`mobile/src/i18n/index.ts`，`cs_mobile_locale` + navigator）→ 桌面用中文合成的公告，
   在英文手机上原样显示中文。
3. **CC 的公告标题取了命令原文**：`toolSubject()` 对 execute 类工具取 `input.command`，而 CLI 的 Bash 自带人写
   `description`（本机实测 43/43 次后台 Bash 均带）→ 会话流里出现整条 `npx vitest … | sed … | grep … | head -12`。
4. **只有 CC 没接全仓的展示标签清洗**：`@shared/shellCommand` 的 `shellCommandTitle`（剥 shell 包装 + `cd <cwd>` 前缀）
   已被 codex / kimi / omp / KAP / dsh 接入，claude 是唯一漏项。
5. **后台 Bash 卡"派发即完成"**：launch 的 tool_result 走通用收卡被标 `completed`，卡面无任何后台标记 ——
   与"同步命令跑完了"长得一模一样；而同一引擎的后台 **Agent** 卡有 `background` 标记 + 进度行 + 保持 in_progress。
6. **各引擎表达参差**：KAP / omp / opencode 的后台派发已有 `receipt`「派发回执」；kimi ACP、omp 的 bash job、
   antigravity 的异步委派三处**无任何标记**（antigravity 还因此把任务书文本标成「结果」）。
7. **派发失败会假报喜**：`isError` 回滚分支发 `terminated` → 渲染层播报「后台任务已完成」，而命令压根没跑起来。

## 二、设计（定稿要点）

### 1. 标题取值规范
```
公告标题 = 引擎人写标签（description / title / 回执 description）
         ?? shellCommandTitle(命令, {cwd}) 的首行 + 截 60 字
         ?? 工具名
```
- 公告标题与**卡面标题刻意分离**：卡面仍是命令展示标签（`tool.upsert.title` = 显示标签，全引擎一致）。
- 回退路径不得含换行、不得含 ANSI 转义；`toolSubject` 不动（工具卡视觉零影响）。

### 2. 派发态识别（判据二分，不得混用）
| 通道 | 有真终态事件？ | 该打 | 卡头 | 卡终态 |
|---|---|---|---|---|
| claude 后台 Bash（`task_notification`）、claude 后台 Agent、KAP、codex 子线程 | ✅ | `background: true`（text 是回执时并打 `receipt`） | `in background` | 保持 in_progress → 引擎事件收卡 |
| kimi ACP、omp bash job / 单发 task、opencode task、antigravity 异步委派 | ❌ | 只打 `receipt: true` | `dispatched` | 派发即终态（诚实表达） |

**严禁给无终态事件的通道打 `background`** —— 卡会永远转圈（omp 有"台账挂 1 整夜"实证）。
> **2026-09-21 演进（见本册第六节）**：判据由**二分扩为三分** —— opencode task 从「无终态事件」档移入新增的**降级终态通道**档
> （打 `background + in_progress`，但必须给出**有证据的收敛点**），并补「**一次派发只允许一张卡**」；契约 199 已同步改写，KAP / opencode 落地见 6.3 / 6.4。

### 3. 公告去噪
- 同轮多条在 **1.2s 窗口**内合并为一条（最多列 3 个任务名 + 计数）；窗口计时器与 `persistTimers` 同处清理清单
  （`deleteSession` 摘除 + `beforeunload` 先兑现），防 ghost 消息文件复活与关窗丢公告。
- 文案入 i18n（桌面 `domains/shell.ts`），规则抽到 `@shared/bgNotice`（选键 + 填参，三处共用）。

### 4. 公告语言对齐（notice 结构化）
`UnifiedMessage` 的 system 变体增可选 `notice: { type:'bgDone'; names: string[]; count: number }`；
合成时**同时写** `text`（旧端/旧记录回退）与 `notice`；两端渲染**优先 notice 按本机 locale 重渲染**。
白名单投影是这条链路的命门：`settingsProjection.toRemoteMessages` 的 system 分支必须透传 `notice`，
否则手机端静默退回桌面语言文本（等于没做）。

### 5. 双端对齐清单（D1.1–D1.6）
| # | 桌面 | 手机端 |
|---|---|---|
| 1 | `Sidebar` 会话行「后台运行中」徽标 | `StatusBadge` 可选 `bg` 参（`digest.bg`） |
| 2 | 门槛 `status ∉ {running,starting,awaiting,error}` 且非 dispatching | 同门槛；优先级 `raceAwaiting/error > bg > interrupted` |
| 3 | `Composer` 占位「后台任务运行中（可继续输入）」 | `SessionPage` 占位链（`runtime.bg`） |
| 4 | — | 后连可见：`session.digests` 随行返回 `bg`（缓存命中/未命中**两条路径统一 overlay**）+ `background.status` 到达时 `markUpdated` |
| 5 | 公告跟随桌面语言 | 公告按**手机本地 locale** 渲染（notice 结构化） |
| 6 | 卡级 `content.background` 无视觉（仅生命周期门控）→ **2026-09-22 起桌面同样补上执行态微标（见第七节）** | **卡头微标签**（两端同构） |

> 已知结构差异：桌面侧栏状态位是"同槽互斥"（bg 盖过未读），手机端未读点是**独立槽位** →
> 裁定**并存不压制**（两者可同时为真），写入契约避免日后被当成不一致。

## 三、实施落点

| 区域 | 文件 | 要点 |
|---|---|---|
| 引擎 | `claude/ClaudeAdapter.ts` | `backgroundTaskTitle`；登记点后移 + 条件收窄；`handleTaskNotification` 无条件清标题 + **补 else 分支收后台 Bash 卡**（含 tombstone 乱序保护）；派发回执发不带 status 的 `{background, receipt}`；isError 回滚改 `reset`；卡面标题接 `shellCommandTitle` |
| 引擎 | `kimi/KimiAdapter.ts` / `omp/OmpAdapter.ts` / `antigravity/AntigravityAdapter.ts` | ACP 回执折进**同帧** content（不建幽灵卡）；omp bash job 复用 task 落点补 receipt；agy 开卡补 receipt |
| 渲染 | `store/chatStore.ts` | 1.2s 合并窗口（按 sessionId 键控）+ 三处不丢 + 文案入 i18n |
| 契约 | `shared/types.ts` / `shared/remote.ts` / `shared/bgNotice.ts` | `notice` 结构化、`SessionRuntimeView.bg`、`SessionDigest.bg`、`RemoteMessage.tool_call.{background,receipt}` |
| 主进程 | `SessionManager` / `remoteService` / `rpcHandler` / `settingsProjection` | 计数访问器；`background.status` → runtime + `markUpdated`；digests overlay；notice / 标记透传 |
| 手机 | `StatusBadge` / `SessionCard` / `SessionPage` / `MessageBubble` / i18n 三件 | 徽标（可选参、门槛照抄）、占位、公告本地语言 |

## 四、验证

- 定点单测：`ClaudeAdapter.test.ts`（新增 5 例：派发态/乱序/标题/回退/不泄漏）、`chatStore.bgNoticeName.test.ts`（8 例：合并/无名/超 3 名/删会话/英文）、`remoteService.background.test.ts`（5 例）、`MessageItem.bgNotice.test.tsx`（5 例）、`SessionCard.bgBadge.test.tsx`（9 例）、`MessageBubble.noticeLocale.test.tsx`（3 例）、`TurnParts.shellBg.test.tsx`（3 例）。
- 双端类型检查：`typecheck:node` / `typecheck:web` / mobile `tsc` 三配置零错误。
- 生产验收（需真机）：CC 会话起 3 条 `run_in_background` 长命令 → 会话流只出现 **1 条**合并公告、标题为人话、
  卡头显 `in background` 且直到 `task_notification` 才收卡；kimi ACP / omp 会话全程无「已完成」字样；
  手机端在桌面窗口开/关两态下均能看到徽标与占位。

## 五、明确不做

后台任务面板；新增引擎事件类型；改动 `bgAlive`/`pendingCont` 与 `reset`/`timeout` 语义；给降级通道伪造完成事件；
手机端自造桌面没有的形态（顶部胶囊）；非后台类公告（Goal / 任务完成）的结构化（另案）。

## 六、2026-09-21 追加：判据三分（降级终态通道）与「一次派发 = 一张卡」

### 6.1 报障与判据

用户报障：**一次后台派发在界面上裂成两张卡** —— 一张立刻转灰的「派发回执」卡 + 一张承载过程流与结果的执行卡，
读起来像"发了两个子代理"，且灰卡上永远看不到过程。判据：**功能设计遗漏（收口）** ——

- 第二节的判据二分只回答了"该打哪个徽标"，**没回答"一次派发允许出现几张卡"**；kimi KAP 把归并（`adopt`）刻意限定在
  前台派发（`p.runInBackground !== true`），后台派发另开 `subagent:<agentId>` 执行卡 → 同一次派发裂两张。
- opencode 被划进"无终态事件 ⇒ 派发即终态"，可它的**过程流与结果随后还要落到同一张卡**上 —— 自证语义与后续落卡
  自相矛盾；而它确实有终态证据（注入文本 / 子会话 idle / server 进程更替），归为"无终态"是分类错误。

### 6.2 契约演进（三点，`AGENTS.md` 契约 199）

| # | 原表述 | 2026-09-21 修订 |
|---|---|---|
| 1 | 判据**二分**：有真终态事件 / 无终态事件 | 加第三类**降级终态通道**：终态只存在于可能丢失的旁路（opencode 注入文本），允许打 `background + in_progress`，但**必须同时给出有证据的收敛点**，且收敛点不得靠"回合起跑猜测"（后台任务跨回合存活是既定用法） |
| 2 | （无此规则） | **一次派发只允许一张卡**：后台派发同样归并到发起它的工具卡，派发回执挂在该卡上但**不写终态** —— 同一次派发裂成两张会被读成两个子代理，且回执卡上永远看不到过程 |
| 3 | （例外未成文） | 四类例外仍各自一卡：旧引擎缺 `parentToolCallId` / swarm 成员 / 嵌套子代理 / **同一父卡已派生过子代理**（引擎内部重试）。独立卡由 `completed/failed` 收；**只有父工具卡是「回执即终态」**（它没有别的收尾路径） |

### 6.3 KAP 落地（`src/main/engine/kimi/KimiKapAdapter.ts`）

- **生命周期帧的派发顺序**（报障的直接根因）：`subagent.spawned / started / suspended / completed / failed` 必须先于
  "子代理流路由"分发 —— 终态帧同样携 `agentId`（= 视图键），先经流分支会被静默 fall-through 吞掉，后果是卡永远
  `in_progress`、交付摘要永不落（实测：子代理其实跑完了，摘要就在转录最后一条）。
- **归并扩到后台**：`adopt` 不再排除 `runInBackground`；派发侧保持 `in_progress`（回执短文案），终态由引擎帧收卡，
  并**显式翻回 `receipt:false, background:false`**（`content` 是浅合并语义，漏了会让卡永远挂着回执徽标）。
- **防互相覆盖**：视图存活期内 `parentTaken` 挡住"同一父卡派生第二个子代理"（引擎内部重试 / 漏标 swarmIndex 的旧引擎）。
- **无界增长收口**：归并成功即摘 `agentToolCalls`（后台派发的回执是该 id 唯一的 `tool.result`，真实结果支路永远不来清它）；
  代价是"视图终态删除后重试另开独立卡"（重试是新的执行，另开卡不谎报），已写进契约与 `references/03-subagent.md`。
- **事件流确证丢失的收敛点**：冷订阅重试耗尽才 `cancelOpenSubagentCards()`（`cancelled` 幂等位），迟到终态仍能翻 `completed`。
- **id 兼容**：终态帧 id 回退 `subagentId ?? agentId`，防止某版本只带 `agentId` 时终态帧静默丢弃。

### 6.4 opencode 落地（`src/main/engine/opencode/OpencodeAdapter.ts`）

- **台账** `bgTaskCards: toolCallId → { desc, jobId, turnId, settled, settledStatus }`；派发回执改写为
  `status:'in_progress'` + `receipt:true` + `background:true` 短文案（jobId 取 `state.metadata.jobId`，回退回执 XML 的 `<task id>`）。
- **三处收敛点（都在有证据处，刻意不按回合起跑收）**：① 注入回合 `settleBackgroundTaskCard`（**jobId 精确锚 → 描述兜底**；
  多命中 / 零命中只告警不动手，"宁可漏收，绝不误收"）；② 子会话 idle（`releaseChild`，引擎自证"该会话无在途回合"，
  手里有 `callId` 时直接精确锚，避开同描述任务的歧义）；③ server 进程更替（host exit：job 是 server 进程内 fiber，
  随进程全灭；**已 `settled` 的卡不翻成 canceled**）。
- **防回退**：已收终态卡的重复 part 快照**整帧不发** —— `content` 是浅合并，否则终态翻回的 `receipt:false / background:false`
  与摘要会被派发态盖回去，而渲染层两个徽标与"回执 / 结果摘要"标签**都不看 `status`**；`settled` 条目**保留**作为
  "这张卡已收终态"的记忆（摘掉即复位）。顺带堵掉"为已释放子会话重复 `subscribeChild`"的 listener 泄漏。
- **单向降级**：`settledStatus` 允许"迟到的注入报 failed"把已完成改判 failed（idle 只证明停了、不证明成了），反向不允许。
- **台账上限 32**：超限**优先逐出已收终态条目**（活卡是唯一收卡依据，丢了永远转圈）；全是活卡时丢最旧并留 `warn`。

### 6.5 验证

- 单测：`OpencodeAdapter.test.ts` 10 例、`KimiKapAdapter.test.ts` 11 例 —— 全生命周期一张卡 / 注入迟到一个回合不得收卡 /
  帧序对调（回执先于 spawned）仍只一张卡 / 例外四类各自成卡 / 重复快照整帧不发 / host exit 不覆盖终态 / 台账逐出策略 /
  单向降级 / 事件流确证丢失收 canceled。**变异验证**：把早退、降级闸、逐出策略、上限逐个改坏，确认对应用例精确报红后还原。
- 终态检查：`npx vitest run src/main/engine/kimi/ src/main/engine/opencode/ test/engineParity.test.ts test/skillDocCounts.test.ts`
  → **9 文件 / 141 用例全绿**；`npx tsc --noEmit -p tsconfig.node.json` 零错误；`hooks-guard` / `check-reuse` 绿。
- **待用户实测**：后台派发的卡面形态（一张卡、派发态与终态徽标、过程流与结果落同一张卡）需真机确认一次。

### 6.6 记录在案的取舍（未做）

- 台账逐出 `settled` 条目后，该 part 的重复快照仍可能把卡复位回派发态（需同时有 33+ 个后台任务且老 part 重推）；
- KAP `resync_required`（durable 缓冲溢出）丢帧不收敛子代理卡：epoch 变化不能证明子代理已死，故意只在"订阅重试耗尽"收卡（误收比漏收更糟）；
- 未 `settled` 的重复快照仍会重订阅子会话（存量行为）。
## 七、2026-09-22 追加：卡面执行态三态（运行中 / 已派发不跟踪 / 结束无标）

### 7.1 用户裁定与判据

用户裁定三态并明确边界：**跑着才有标**（金色「后台 · 运行中」）、**引擎不提供终态事件时换中性词面**（「已派发 · 不再跟踪」）、**结束一律清标不留痕**，且**不给卡加「停止后台任务」按钮**；同时要求「拿不到的就直说」。判据为**功能设计遗漏（收口）**：第五节 D1.6 把桌面那侧记成「卡级 `content.background` 无视觉（仅生命周期门控）」，但各引擎终态翻回口径并不一致（claude / KAP / opencode 终态显式 `background:false`；codex 收卡帧不带该键、omp fan-out 终态帧仍带 `true`）—— 桌面一旦补上微标，「完成后是否留标」就随引擎分叉，且同一词面只换颜色会被读成「还在跑」。

### 7.2 落地

| 层 | 文件 | 要点 |
|---|---|---|
| 判据（唯一实现） | `src/shared/taskExecBadge.ts` | `taskExecBadge(view, phase)` → `bg-running` / `bg-detached` / `none`；`phase !== 'running'` 直接 none（**结束清标是硬条件**），等待卡（`bgWait` / 远端 `wait`）优先排除；桌面与手机经 `@shared` 别名共用同一份源码 |
| 字段与投影 | `src/shared/types.ts`、`src/main/remote/settingsProjection.ts`、`src/shared/remote.ts`、`mobile/src/rpc/protocol.ts` | 新增 `bgTracking: 'live' \| 'detached'`（缺省 live）与 `bgFallbackSettled`（兜底收尾标），两者都同帧透传到手机端 |
| 生产者 | `src/main/engine/antigravity/AntigravityAdapter.ts` | headless `invoke_subagent` 派发帧打 `bgTracking:'detached'`（协议面无逐子任务终态事件、结果由主代理转述），**刻意不打 `background`**（打了会被 `turn.ended` 豁免、永远转圈） |
| 生产者 | `src/main/engine/claude/ClaudeAdapter.ts` | 「CLI 自动后台化」的命令卡（入参无 `run_in_background`、引擎自陈 `task_started.is_backgrounded`）补挂 `background:true`；通用收卡**显式翻回 `false`** |
| 折叠层 | `src/shared/messageFold.ts` | `turn.ended` 兜底收敛 task 卡时写 `bgFallbackSettled`（**本应用推的结论、不是引擎事实**）；`mergeToolContent` 在任何后续引擎帧到达时擦除该标（**含只有 status、没有 content 的终态帧**） |
| 词条 | 桌面 `src/renderer/src/i18n/domains/misc.ts` + 手机 `mobile/src/i18n/{types,zh,en}.ts` | `subagentBackground`（后台 · 运行中）、`subagentDetached`（已派发 · 不再跟踪）、`subagentDetachedNote`、`subagentFallbackSettled`、`subagentStatsUnavailable` |
| 卡面 | `src/renderer/src/components/MessageItem.tsx` + `mobile/src/components/TurnParts.tsx` | 展开区常驻三类说明：无终态通道（不跟踪终态与内部过程）、回合结束兜底收尾（可能仍在引擎侧继续）、引擎未回报用量；三者都纳入 `hasDetail`（否则「只有说明」的卡展不开） |

### 7.3 验证

- 定点：`src/shared/taskExecBadge.test.ts` 8 例（运行 / 结束 / detached / 等待优先 / 取值顺序 / 文案键齐备）；双端任务卡用例（运行中亮标、结束清标、detached 中性标 + 常驻说明、兜底收尾说明、用量缺口说明及「已有用量」「派发回执」两条负例）；`src/shared/messageFold.test.ts`（写标 / background 卡不写 / 后续帧与非 content 终态帧都擦标）；`settingsProjection.test.ts`（两字段透传）；`AntigravityAdapter.subagentStep.test.ts`（detached 且不带 background）；`ClaudeAdapter.test.ts` 自动后台化 2 例（挂标 + 翻回；入参自带 `run_in_background` 的卡不重复挂）。
- 门禁：`npm run typecheck`（node / web 含 hooks-guard·check-reuse·ui-guard / mobile）零错误；`npm run scope:check` 改动全在声明允许面内；`npx vitest run` **499 文件 / 4473 用例全绿**。

### 7.4 记录在案的取舍（未做）

- 不在卡上加「停止后台任务」：需要 `EngineAdapter` 具备 per-job cancel 能力（当前只有会话级 `cancel()`），属另一批。
- 结束不留痕：**严禁同一词面只换颜色**；若要留痕须换词面（如「曾后台」）并做成设置项。
- omp 单发 task / bash job 与 antigravity 的「派发即完成」形态**不打后台标**：协议面上这些卡的派发帧即终态（`receipt` 正名），硬打会得到永不消失的假标。
- 未给「无终态通道」的引擎伪造任何完成事件；`bgFallbackSettled` 只描述「本应用不再跟踪」，不冒充引擎终态。

## 八、2026-09-26 追加：claude 前台 `task_started` 误标收口（判据收窄 + 结构化证据优先）

### 8.1 报障与判据

用户报「所有 subagent 都挂着后台标签」。核实结论**一半是真相**：CLI 新版**缺省就把子代理放后台**（入参不写 `run_in_background` 即后台），本机扫描 CyberSlots 的 claude 会话（`Agent`/`Task` 首帧去重口径）= 真后台 **≈192** 次 / 前台同步 **≈91** 次（2026-09-26 快照）—— 多数标是引擎事实；**但前台那批被误标了**。

判据为**功能设计遗漏（收口）**：2.1.259 那轮「144 条假公告」修复（§二 派发态识别）已确证「CLI 的 v2 task 系统给**任何跑得够久的工具调用**都发 `task_started`（前台照发）」，却只收窄了 `bgTaskToolUses`（公告 + 账本）—— **没问「`task_started` 还有谁在消费」**。`asyncTaskIds` 仍无条件登记，而它是三处的**共同判据**：

| 消费点 | 位置 | 误标后果 |
|---|---|---|
| 「后台」微标 | `emitToolResult` 的异步派发支路（`asyncTaskIds.has(id)` 命中即打 `background:true`） | 前台卡挂上永不自清的「后台」标 |
| 异步收卡 | 同支路 `return`（不进同步收卡） | 卡保持 `in_progress` 不收敛 |
| 回合挂起 | `handleResult` 的 `asyncTaskIds.size > 0` 判据（`turnHeld`） | **误挂起主回合**（统计行与会话置闲被推迟） |

生产触发序：同一 `tool_use_id` 的**同步结果先于通知到达**时命中（结果被当派发回执处理）。

### 8.2 落地

| # | 改动 | 要点 |
|---|---|---|
| ① | 登记收窄（`src/main/engine/claude/ClaudeAdapter.ts`） | 只有引擎**显式自陈前台**（`is_backgrounded === false`）才不进 `asyncTaskIds`。刻意**不是**「只收 `=== true`」：`is_backgrounded` 是较新字段，旧 CLI（本项目基线 2.1.220）的 `task_started` 不带它，只收 true 会让那些版本的**真后台** Agent 静默退化（既不挂起也不挂标）；缺字段 = 无从判断 → 沿用旧行为（收） |
| ② | 集合刻意不合并 | `bgTaskToolUses` 保持只认 `=== true`（它驱动用户可见公告 + 账本，缺字段按「少计」方向容错）—— 与 `asyncTaskIds` 的容错方向**相反**，故两处判据必须分别写明，严禁统一成一个口径（审核点名的次要问题即此处注释曾写错） |
| ③ | 收卡判据结构化优先 | 文本前缀兜底（`Async agent launched successfully`，2.1.220 实测模板）是「某版本漏发 `is_backgrounded`」这一协议退化的**唯一通道**，必须留着；但**不得压过结构化证据**：`toolUseResult` 是引擎对本次结果的直接分类，本机全库（2.4 万条 `tool_use_result`）实测两形态**严格互斥** —— 后台派发回执恒 `{isAsync:true, status:'async_launched', agentId, outputFile}`（≈260 例），前台同步结果恒 `{status:'completed', agentId, resolvedModel, totalTokens, …}` 且**无** `isAsync`（≈151 例）。故「结构化非 async + 终态 status（或带子代理结果字段）」= 前台同步结果的确证，此时即便文本命中前缀也走同步收卡 |

`agentId` 单飞子句刻意留宽（语料里同步结果 100% 带 `status`，该子句零样本）：它是「结果字段在场即非回执」的兜底，误判还需 `task_started` 同时漏登记（双重退化）；`status:'async_launched'` 单列排除 —— 它是异步派发的**自身**标记，出现即不当同步结果。

### 8.3 验证

- 新增 5 条回归锚点（`ClaudeAdapter.test.ts`）：前台 Agent 不进集合 / 不挂标 / 不挂起回合 + **收卡后迟到通知是纯 no-op**（不复活卡、不改判、不播公告）、前台 Bash 同判据、真·后台（`is_backgrounded:true`）不受收窄影响、无 `task_started` 但回执确证异步仍按后台处理、边界（文本命中前缀但结构化明示同步 → 走同步收卡）。
- **变异验证**：把判据改回旧的无条件登记 → 2 例精确报红（非假绿），还原即绿。
- **竞态**：两种时序（结果先到 / 通知先到）实测均为 no-op —— 无滞留标、无幻影公告。
- 定点：`npx vitest run src/main/engine/claude/` **11 文件 / 224 例全绿**；`npm run typecheck` 三配置零错误（含 hooks-guard / check-reuse / ui-guard）。
- 一轮独立对抗审核：**0 阻断 / 0 主要**；1 条次要（注释把两个集合的判据写成一个口径）已修，2 条建议（补「迟到通知是 no-op」锚点、注释补 `agentId` 子句的经验依据）已采纳。

### 8.4 记录在案的取舍（未做）

- **真后台卡的后台标不去掉**：CLI 缺省后台化是引擎行为，那 190 次的后台标是引擎事实；本次只修「前台被误标」这一半。
- 「后台」词面在多数卡上出现是否算吵（改词面 / 只在跨回合时显示）—— 属另一个取舍，未做。
- 未改 `bgTaskToolUses` 的「只认 `=== true`」口径：它已按「少计」方向容错，与本次收窄无关。

