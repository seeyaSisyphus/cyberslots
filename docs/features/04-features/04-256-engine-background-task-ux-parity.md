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
6. **各引擎表达参差**：KAP / omp / opencode 的后台派发已有 `receipt`「派发回执」；omp 的 bash job 与
   antigravity 的异步委派**无任何标记**（antigravity 还因此把任务书文本标成「结果」）。
   （原文此处另列「kimi ACP」—— 该通道适配器随后整体删除，见 §2 注。）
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
| omp bash job / 单发 task、antigravity 异步委派 | ❌ | 只打 `receipt: true` | `dispatched` | 派发即终态（诚实表达） |

**严禁给无终态事件的通道打 `background`** —— 卡会永远转圈（omp 有"台账挂 1 整夜"实证）。
> **2026-09-21 演进（见本册第六节）**：判据由**二分扩为三分** —— opencode task 从「无终态事件」档移入新增的**降级终态通道**档
> （打 `background + in_progress`，但必须给出**有证据的收敛点**），并补「**一次派发只允许一张卡**」；契约 199 已同步改写，KAP / opencode 落地见 6.3 / 6.4。
> **2026-09-22 演进（第七节）**：卡头徽标扩为**执行态三态**（运行中亮标 / 已派发不跟踪 / 结束清标），
> 判据落在 `bgTracking`（`'live' | 'detached'`，见 `shared/types.ts`）而非仅凭 `background` —— 下表「卡头」列是三态制下的简化描述。
> **2026-09-26 演进（第八节）**：claude 前台 `task_started` 误挂后台标的判据收窄 + 结构化证据优先。
> **注（已不存在）**：本行原列「kimi ACP」—— ACP 通道适配器**已整体删除**（仓内仅存 `KimiKapAdapter`），
> 该行描述与 §4「kimi ACP 会话全程无已完成字样」的验收项均随之失效。

### 3. 公告去噪（2026-09-21 起合并窗已移交主进程，见下）
- 同轮多条在 **1.2s 窗口**内合并为一条（最多列 3 个任务名 + 计数）；文案入 i18n（桌面 `domains/shell.ts`），
  规则抽到 `@shared/bgNotice`（选键 + 填参，多端共用）。
- **合并窗落点已迁**：本轮初版把窗口放在渲染层 `chatStore`（计时器纳入 `deleteSession` / `beforeunload` 清理，
  防 ghost 消息文件复活与关窗丢公告）；后续对话把**唯一投递点收归主进程** ——
  `SessionManager.queueBgNotice / flushBgNotice`（`bgNoticeBuf`）经既有 `appendSystemNote` → `session.noteAppended`
  落库并回声进视图。收益是**窗口不再随渲染窗口存亡**（桌面关窗、仅手机驱动时公告照样落库），
  代价是渲染层不再持有合并状态（`chatStore.bgNoticeName.test.ts` 相应改为「零本地合成」锚点）。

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

- 定点单测：`ClaudeAdapter.test.ts`（新增 5 例：派发态/乱序/标题/回退/不泄漏）、`chatStore.bgNoticeName.test.ts`、`remoteService.background.test.ts`（5 例）、`MessageItem.bgNotice.test.tsx`（5 例）、`SessionCard.bgBadge.test.tsx`（9 例）、`MessageBubble.noticeLocale.test.tsx`（3 例）、`TurnParts.shellBg.test.tsx`（3 例）。
  > `chatStore.bgNoticeName.test.ts` 在**公告投递点迁主进程后**已改为另一组锚点（「渲染层零本地合成 + 经 `noteAppended` 回声按 id 去重入视图」），
  > 不再是本轮初版的「合并窗口 8 例」——两处并存会误导后来者，以当前文件为准。
- 双端类型检查：`typecheck:node` / `typecheck:web` / mobile `tsc` 三配置零错误。
- 生产验收（需真机）：CC 会话起 3 条 `run_in_background` 长命令 → 会话流只出现 **1 条**合并公告、标题为人话、
  卡头显 `in background` 且直到 `task_notification` 才收卡；omp 会话全程无「已完成」字样；
  手机端在桌面窗口开/关两态下均能看到徽标与占位。
  > 原验收项「kimi ACP 会话全程无已完成字样」已失效（ACP 适配器已删除，见 §2 注）。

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

用户裁定三态并明确边界：**跑着才有标**（金色「后台」；词面刻意不含「运行中」—— 该标只在运行期出现，运行态已由卡头星轨公转 + 底缘 card-sweep 动效承载，2026-09-24 收窄）、**引擎不提供终态事件时换中性词面**（「已派发 · 不再跟踪」）、**结束一律清标不留痕**，且**不给卡加「停止后台任务」按钮**；同时要求「拿不到的就直说」。判据为**功能设计遗漏（收口）**：第五节 D1.6 把桌面那侧记成「卡级 `content.background` 无视觉（仅生命周期门控）」，但各引擎终态翻回口径并不一致（claude / KAP / opencode 终态显式 `background:false`；codex 收卡帧不带该键、omp fan-out 终态帧仍带 `true`）—— 桌面一旦补上微标，「完成后是否留标」就随引擎分叉，且同一词面只换颜色会被读成「还在跑」。

### 7.2 落地

| 层 | 文件 | 要点 |
|---|---|---|
| 判据（唯一实现） | `src/shared/taskExecBadge.ts` | `taskExecBadge(view, phase)` → `bg-running` / `bg-detached` / `none`；`phase !== 'running'` 直接 none（**结束清标是硬条件**），等待卡（`bgWait` / 远端 `wait`）优先排除；桌面与手机经 `@shared` 别名共用同一份源码 |
| 字段与投影 | `src/shared/types.ts`、`src/main/remote/settingsProjection.ts`、`src/shared/remote.ts`、`mobile/src/rpc/protocol.ts` | 新增 `bgTracking: 'live' \| 'detached'`（缺省 live）与 `bgFallbackSettled`（兜底收尾标），两者都同帧透传到手机端 |
| 生产者 | `src/main/engine/antigravity/AntigravityAdapter.ts` | headless `invoke_subagent` 派发帧打 `bgTracking:'detached'`（协议面无逐子任务终态事件、结果由主代理转述），**刻意不打 `background`**（打了会被 `turn.ended` 豁免、永远转圈） |
| 生产者 | `src/main/engine/claude/ClaudeAdapter.ts` | 「CLI 自动后台化」的命令卡（入参无 `run_in_background`、引擎自陈 `task_started.is_backgrounded`）补挂 `background:true`；通用收卡**显式翻回 `false`** |
| 折叠层 | `src/shared/messageFold.ts` | `turn.ended` 兜底收敛 task 卡时写 `bgFallbackSettled`（**本应用推的结论、不是引擎事实**）；`mergeToolContent` 在任何后续引擎帧到达时擦除该标（**含只有 status、没有 content 的终态帧**） |
| 词条 | 桌面 `src/renderer/src/i18n/domains/misc.ts` + 手机 `mobile/src/i18n/{types,zh,en}.ts` | `subagentBackground`（后台）、`subagentDetached`（已派发 · 不再跟踪）、`subagentDetachedNote`、`subagentFallbackSettled`、`subagentStatsUnavailable` |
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

## 九、2026-09-18/19 追加：等待卡身份与沙漏 · 命令卡标题展示标签清洗体系

### 9.1 等待卡不是子代理（`bgWait` 契约 + 双端沙漏）

用户对手机端截图连问「这种等待后台任务的是 subagent 吗」「沙漏⌛图标」「卡片左侧显示沙漏就可以了吧？沙漏可以转吗」。事实：KAP 的「等后台任务」调用（`Waiting up to Ns for task …`）因**带 `progress` 行**而落进 `isTaskTool` 的 `|| progress` 支路、套用了子代理 TaskCard 外观，但它**不是子代理**（没有子代理身份、不产子代理结论）。

- **判据落点** —— 新增 `ToolCallContent.bgWait?: boolean`：KAP 适配器在 `view.title == null && BG_WAIT_TITLE_RE.test(rawTitle)` 时置位（**带冲突守卫** —— 标题已有实质内容时不置），并把卡标题改写为等待语义；该字段经投影双端同构透传（`RemoteTaskCardView.wait`）。
- **双端卡头** —— 桌面 `MessageItem.tsx` / 移动 `TurnParts.tsx` 据此把左侧图标从「子代理 Bot + 星环公转」换成**沙漏**，并**不挂子代理星环**（`wait` 与子代理态互斥）；终态沙漏静止。
- **翻转动效** —— `wait && active` 时挂 `hourglass-flip`：`0% → 0deg`、`40%~60% → 180deg`、`100% → 360deg`，`3.6s ease-in-out infinite`（双端 CSS 同款 keyframes）。**刻意不在 `prefers-reduced-motion` 下降级** —— 本仓把「等待态动效」视为语义信息（用户据此判断卡还在等），与装饰性动效区别对待。

### 9.2 命令卡标题展示标签清洗体系（`@shared/shellCommand`）

用户问「命令执行卡，不是可以展开查看执行结果？展开后有原始的命令内容吧？」—— 此前卡面标题被清洗成展示标签，但**展开区只有输出**，原始命令无处可查；而命令卡恰是唯一能证明「到底怎么执行的」的地方。

- **两个入口，一条剥壳流程** —— `shellCommandLabel`（**单行**语义：取脚本体首行，用于子代理过程流行/明细行）与 `shellCommandTitle`（**主时间线卡标题**：剥壳后保留**全部行** —— 标题是这条命令唯一的持久化展示位，切掉后续行等于丢内容，渲染层按单行 CSS 截断即可既让首行可见又不丢后文）。
- **只剥两类包装噪声（都不携带用户信息）** —— ① shell 解释器包装（`"…\pwsh.exe" -NoProfile -Command '<脚本>'`，codex 实测 70% 套、omp 16%）；② 引擎自加的 `cd <会话cwd>; ` 前缀（**只在路径与会话 cwd 相同时剥** —— 模型自己写的 `cd /tmp && …` 是有意的换目录，必须原样保留）。剥引号用「连续反斜杠奇偶」判转义（`\"` 剥、`\\"` 不剥）；路径比较保留开头 `//` 语义（`//srv/share` ≠ `/srv/share`）。
- **展开区 Command 段（双端）** —— `ToolCallContent.command` 存**原始命令行全文**（适配器写入，非渲染层反推），双端 ShellCard 展开区先给 `Command` 段（原文、可滚动）再给输出；`historySeed` 取值链补 `content?.command` 兜底。**契约**：卡面 `title` 是展示标签，`content.command` 才是原文。
- **7 引擎接入** —— claude / codex / kimi KAP / omp / opencode / dsh 全部接 `shellCommandTitle`（`tool.upsert.title` = 显示标签，全引擎一致；KAP 的等待卡走 `rewriteBgWaitTitle` 不参与清洗）；claude 的后台任务公告取 `shellCommandTitle(...).split('\n')[0]`（公告与卡面标题**刻意分离**）。
- **量测（本机全库 26,952 张带包装的 execute 卡）** —— codex 6,472/9,306、omp 2,526/15,369、dsh 1,614/3,937、kimi 181/2,976、claude 0/523、opencode 0/18；清洗后单行 26,110 张、多行 6,241 张（新清洗 2,475 张），**残留包装首行 0、label ≡ title 违规 0**；解释器仍可辨（node/py 3,317、PowerShell 语法 6,823、shell 562、misc 91）。

### 9.3 2026-09-19 补两处残留：`$ ` 提示符标记与 MSYS 盘符形态

用户实拍反馈「看这个 omp 的对话，cd cwd 还重复着」—— 卡面标题仍是 `$ cd /d/ai-agent/cyberslots && node -e "…`。**两层引擎噪声叠在一起，旧规则两层都剥不掉**：

- **① `$ ` 提示符标记** —— omp 的 ACP 卡标题本身就是 `` `$ ${command}` ``（引擎源码 `acp-event-mapper.ts` 的 `buildToolStartText`）。这个 `$ ` 让 `stripLeadingCd` 的 `^cd` 锚不上、**整条形同未清洗**。新增 `stripPromptMark`（两个入口最前面统一剥 `^\$\s+`；**只认 `$` + 空白** —— `$HOME/bin/x`、`$(…)`、纯 `$` 原样保留，且不剥它会挡住解释器包装识别）。
- **② MSYS ↔ 盘符等价** —— 命令写的是 `/d/ai-agent/cyberslots`（Windows 上 MSYS bash 形态），会话 cwd 是 `D:\ai-agent\cyberslots`，旧 `samePath` 判不等。新增盘符等价分支：**仅在至少一侧本来就是盘符路径时启用**（POSIX 下 `/d/foo` 是真实存在的「根目录下的 d 目录」，无条件当盘符会误剥 —— 同既有 `//srv` 守则的谨慎口径）；两侧按小写比较（该分支必然涉及 Windows 路径，而 Windows 文件系统不区分大小写）；`D:foo`（盘符相对路径，语义不同）与 `//d/foo`（UNC）不参与。
- **量测** —— 全库 40,123 张 execute 卡：改前 **11,264 张带 `$ ` 标记、4,541 张带等于 cwd 的 cd 前缀**（omp 7,848/2,347、codex 2,466/1,226、kimi 689/534、claude 176/434、dsh 85/0 —— **不是只 omp 的问题**），改后两指标**残留 0**，标题被改写 24,905 张。
- **验证** —— `shellCommand.test.ts` 新增 6 例（omp 截图原形 / 无 cd 的 `$ cmd` / `$HOME`、`$(…)` 防误剥 / MSYS 独立生效含大小写 / 不同盘符与不同目录不剥 / `$ ` 不挡解释器包装识别）；一轮独立对抗审核 **0 阻断 / 0 主要 / 3 建议**，反向验证「把两处改动分别还原成旧行为 → 新增用例分别红 4 条 / 4 条」（非假绿），既有 `//srv` 与 `winish` 守则未被绕过、旧输入回归对照 8 例全 `same`、全库无任何位置依赖「标题以 `$ ` 开头」或「保留 cd 前缀」。

### 9.4 记录在案的取舍（未做）

- **历史卡不重洗**：落库标题不会被重新清洗，历史会话仍显示旧标题；如需干净需一次「历史标题重洗」迁移，未做。
- **`$ ` 标记全引擎全剥**（不只 omp）：codex 2,466 / kimi 689 / claude 176 张卡同样带该标记且同样无信息量；若将来要保留该提示符、只在它后面跟着可剥的 cd 时才剥，属另一取舍。
- **审核 S1**：`samePath` 拿不到平台信息，故「POSIX 主机 + cwd 恰为 `/<字母>/…` + 命令写 `X:/…`」三者同时成立时会误判等价 —— 需三者同时成立，不做非对称特判，取舍已写入代码注释。
- **审核 S2**：`stripPromptMark` 只剥一次、`|| command` 回退不可达（防御性保留）。


## 十、2026-09-28 追加：子代理卡元数据行单行锁定与执行态微标词面去冗余（「后台」）

### 10.1 用户反馈与数据实测

用户在手机端查看 DSH 仓库代码变更分析会话时，omp 派发的子代理任务卡标题为长文本，第二行显示模型徽标（`workbuddy/deepseek-v4.1-flash:max`），第三行显示金色徽标（「后台 · 运行中」），整卡被撑高至三行（高度 84px），连发两问：
1. 「后台任务一般都没有 subagent 类别 tag 吗？确认下」
2. 「如果没有，那么后台运行中 tag 可以放到模型那一行；后台标签就显示后台就行了吧？是否运行中不是有 loading 动效吗」

#### 全库数据层统计（437 张后台卡实测）

通过全库真实消息文件扫描（`%APPDATA%/CyberSlots/messages/*.json`，按 `content.background === true` 统计）：

| 引擎 | 后台卡总数 | 带 `agentType` | 无 `agentType` |
|---|---|---|---|
| codex | 217 | 0 | 217 (100%) |
| omp | 150 | 0 | 150 (100%) |
| kimi | 34 | 0 | 34 (100%) |
| claude | 36 | 6（5 个 `impl-reviewer` + 1 个 `Plan`） | 30 (83.3%) |
| **全库合计** | **437** | **6 (1.4%)** | **431 (98.6%)** |

**根因分析**：
- **omp**：fan-out 批量并行拆卡（`emitTaskFanoutCards`）通过 `rawInput.tasks` 派生子卡，协议层与适配器只带 `task` 文本与 `taskPrompt`，无每槽位角色分类；单发 `task` 虽有 `rawInput.agent`，但后台卡全量走 fan-out，故 omp 后台卡 100% 无类别徽标；
- **codex**：异步 `spawn_agent`（`collabAgentToolCall`）开卡时不带角色，角色仅在子线程 `thread/started.agentRole` 携带，异步路径实际未落上（217/217 空）；
- **kimi**：KAP 后台派发回执帧不带 `display.agent_name`；
- **claude**：唯一能给后台卡带角色的引擎（模型在 `tool_use.input.subagent_type` 显式声明角色，开卡即登记），但缺省未声明时同样为空。

结论：**后台任务卡在数据层绝大多数（98.6%）天然无类别徽标**，第二行元数据区原本只有模型与执行态微标两项。

### 10.2 三重表达冗余与空间账

代码级逻辑严格比对：
- **微标可见条件**：`phase === 'running' && background === true && !wait`；
- **动效可见条件**：`active && !wait`（其中 `active = status ∈ {in_progress, pending}`，即 `phase === 'running'`）；

微标可见 ⟹ `active && !wait` 恒成立 ⟹ **卡头左侧 Bot 圆片上的金色引力星轨顺时针公转（`engine-orbit-ring` + 3 颗 `brand-sparkle` 错峰脉冲）与整卡底缘流动金线（`card-sweep`）必然全量处于动画中**。
因此，微标字面再追加「· 运行中」属于 triple-encoding（三次复读）的视觉冗余。

**空间账与折行根因**：
- 在标准手机视口（360px~390px，卡片内容可用宽度约 260px~280px）下，原词面「后台 · 运行中」占用约 75px，叠加 32 字符长模型名（如 `workbuddy/deepseek-v4.1-flash:max` 约 188px + padding 12px = 200px）与间隙（6px），总宽达 281px，超出可用宽度；
- `flex flex-wrap` 导致微标被强制挤到第三行独占整行，整卡高度膨胀至 84px；
- 词面收窄为「后台」（英文由「Background · running」收窄为「Background」）直接释放 35px（75px → 40px），配合单行锁定彻底根治折行，在 360px+ 常见设备上让长模型名完全无需截断即可同行展示。

### 10.3 落地细节

| 层 | 文件 | 要点 |
|---|---|---|
| 元数据行排版 | `mobile/src/components/TurnParts.tsx` | 容器由 `flex flex-wrap` 改为严格单行 `flex items-center gap-1.5`；模型 chip 挂载 `min-w-0 shrink` 并在内层文字包裹 `<span className="min-w-0 truncate">`，超长时作为唯一弹性项优雅截断；类别徽标与执行态微标挂载 `shrink-0`，确保核心状态指示绝不截断 |
| 词条精简（桌面） | `src/renderer/src/i18n/domains/misc.ts` | `subagentBackground`: `"后台 · 运行中"` → `"后台"`；英文 `"Background · running"` → `"Background"`；`subagentBackgroundTip` 保持完整原理解释不变 |
| 词条精简（移动端） | `mobile/src/i18n/zh.ts` & `en.ts` | `subagentBackground`: `'后台'` / `'Background'`；提示词保持不变；满足契约 206 占位符一致性 |
| 契约更新 | `AGENTS.md` 契约 212 | 正式将金标词面从「后台 · 运行中」收窄规范为「后台」，明确记录动效承载运行态的去冗余决策 |
| 组件注释同步 | `src/renderer/src/components/MessageItem.tsx`、`src/shared/taskExecBadge.ts`、`mobile/src/components/TurnParts.tsx` | 同步更新关于微标词面刻意不写「运行中」的设计缘由注释 |

### 10.4 验证

1. **真实 Chromium 离屏几何探针（390px / 360px / 320px 三档视口，挂载真实组件树）**：
   - **折行对比**：
     - 改前（@360px）：`singleLine: false`，微标距右缘 214px（折到第二行），整卡高度 84px；
     - 改后（@360px）：`singleLine: true`，微标距右缘 13px（右对齐），**整卡高度缩减 24.25px 至 59.75px**；
   - **三 Tag 极端场景鲁棒性（真实 Claude 会话样本实测）**：
     - 针对 6 例同时具有角色（如 `◇ impl-reviewer` / `📐 Plan`）、模型与后台微标的样本，在 390/360/320 三档宽度下全量 100% 保持单行（`singleLine: true`）；微标无截断（`badgeClipped: false`），仅超长网关模型名自适应截断让位。
2. **自动化测试与可失败性反例自检（契约 203）**：
   - `mobile/src/components/TurnParts.taskCard.test.tsx` 新增单测：
     - 元数据行单行契约（不含 `flex-wrap`，模型 chip 具备 `min-w-0` 与内层 `truncate`，微标 `shrink-0`）；
     - 微标词面严格不含 `running`，且断言 `.engine-orbit-ring` 星轨公转动效必然在场；
     - 反例自检：容器改回 `flex-wrap` 或模型 chip 摘掉 `min-w-0` 即精准报红，还原即绿；
   - `src/renderer/src/components/MessageItem.subagentBadge.test.tsx` 桌面单测同步断言词面不含「运行中」；
   - `test/i18nParity.test.ts` 占位符双向与端内检查 100% 绿灯；
   - 全量测试通过。

### 10.5 记录在案的取舍（未做）

- **未将「已派发 · 不再跟踪」缩短为「已派发」**：「不再跟踪」属于核心能力缺失声明（引擎无逐任务终态事件），不是状态复读；若缩短为「已派发」会丢失"本应用不会自动接续"的关键知情权，故刻意保留。
- **桌面端未做 DOM 改动**：桌面端 `MessageItem.tsx` 卡头本就是单行 `flex w-full items-center gap-2`（标题自适应截断），原本就不存在换行第二行的问题，已具备同构表现。

## 十一、2026-10-21 追加：子代理内部 `task_started` 认领闸门与占位卡可读标题

### 11.1 问题事实

2026-10-20 真机会话：workflow 的 source-study 子代理用 `run_in_background: true` 跑两条 `git clone`（beaker / DeepChat）。父会话收到子代理内部工具的 `system/task_started`（`tool_use_id` 是子代理的 Bash call id，`is_backgrounded: true`，`task_type: local_bash`），旧实现把它当成主会话后台任务：① 记进 `asyncTaskIds` / `bgTaskToolUses`；② 发一张只有 call ID、`content:{background:true}`、`status:pending` 的占位卡；③ 终态 `task_notification` 只投递给子代理，父会话永远等不到 → 消息库留下永久 pending 的僵尸卡；移动端 `BackgroundRail` 从消息流派生后台任务（`@shared/backgroundRailState` 只收 pending/in_progress 且 `content.background===true`），于是永久显示「后台任务 (2)」。

### 11.2 设计

- **父会话认领闸门**：`task_started` 分支最顶部统一拦截（workflow / monitor / 普通后台三条路径之前）。判据：引擎自陈的 `parent_task_id` 在场，或 `tool_use_id` 命中 `subagentToolUseIds`（子代理转发 tool_use 台账）。
- **为什么需要台账**：CLI 2.1.296 schema 明确 `parent_task_id` 在 launcher 是 workflow 内部 agent / teammate 时缺席；不能用「主线程 tool_use 未发卡」的负向判据，否则会误杀缺 tool_use 帧的旧形态（`ClaudeAdapter.usageSplit.test.ts` 的容错用例）。
- **台账生命周期**：`emitToolUse` 在 `parent_tool_use_id` 非空时登记，有界 FIFO 512；spawn / dispose / conversation_reset 清空，与 `emittedToolIds` 同代际。
- **可读标题**：自动后台化占位卡在**主会话尚无该工具卡**（`!emittedToolIds.has`）时，用 `task_started.description` 作标题；`@shared/text.truncateOneLine(description, 60)` 单行化 + 60 字截断；已有工具卡时帧不带 `title`，保持命令展示标签（契约 199）。

### 11.3 落地

| 层 | 文件 | 要点 |
|---|---|---|
| 闸门/台账 | `src/main/engine/claude/ClaudeAdapter.ts` | `subagentToolUseIds` + `task_started` 顶部闸门；`emitToolUse` 登记；三处清空 |
| 标题 | 同上 | `truncateOneLine(str(ev.description), 60)`，仅无工具卡时 |
| 回归 | `src/main/engine/claude/ClaudeAdapter.test.ts` | 两种 `parent_task_id` 形态、子代理 workflow、主线程对照、可读标题、不覆盖、单行截断 |

### 11.4 验证与边界

- `src/main/engine/claude/` **20 files / 428 tests 全绿**；`check-reuse` OK；`tsc -p tsconfig.node.json` 通过；按契约 417 **未跑全量**。
- 可失败性自检：注释掉闸门/标题回退/清洗，对应用例均变红；`parent_task_id` 与台账两个半支已隔离，删任一半支都有用例变红。
- 三路对抗审核（正确性 / 最小化 / 契约与可见效果）均 0 阻断 / 0 主要；按审核删掉推测性 `emitToolResult` 登记、复用 `truncateOneLine`、修正测试断言与注释。
- **明确不做**：不为两张历史僵尸卡加 `reconcilePersistedMessages` 迁移（重载后 rail 自动清，时间线留 canceled 卡）；不改多 block 转发消息里 `return`→`continue`（既有控制流，另开任务）；不给 teammate 形态加特判（缺真机 wire 证据）；不跨引擎泛化（claude 私有协议）。
- **待用户实测**：重启应用后跑一次含 workflow 子代理 `run_in_background` Bash 的任务；期望父会话不再新增占位卡、输入框上方无「后台任务 (N)」、旧两张卡消失；若仍出现，最可能断点是「workflow 内部 agent 的转发 tool_use 是否恒先于 task_started」。

## 十二、2026-10-24 补齐：移动端后台任务等待卡文字纵向居中收口

### 12.1 问题事实

用户在手机端附截图报障：「等待后台任务xxxx文字没有在卡片里纵向居中」。

截图实况：
- 卡片为纯单行卡片，高 42px（含 1px 边框）；
- 左侧为 24px 圆形沙漏图标（`self-center`，在卡片高度内居中，中心 y=21px，上下留白各 9px）；
- 右侧为文本「等待后台任务：核查 DSH 原生变更能力」；
- 视觉表现：右侧文字明显偏上，底部留白空旷，与左侧沙漏图标不在同一水平中心线上。

### 12.2 根因与几何推导

此前为实现契约 381（移动端卡片放大按钮上提标题行），`mobile/src/components/TurnParts.tsx` 的 `TaskCard` 卡头标题容器无条件声明了 `self-start` 类名：
- **初衷**：当卡片右上角存在绝对定位的 `⤢` 放大按钮（`top-0 h-8 pt-1`，中心 y=18px）时，标题容器吸顶排布（py-2 = 8px + 标题 min-h-5 = 20px，行心 18px），使得标题行中心与 `⤢` 严格同轴（残差 ≤ 1px）。
- **遗漏**：后台任务等待卡（`wait === true`）既无次行徽标（`!badges.metadataRow`），又无过程流放大入口（`!hasZoom`）。在此纯单行卡场景下，右侧容器内部仅有 20px 的标题行。无条件挂 `self-start` 导致右侧容器在 24px 的内容可用高度内贴顶排布（上留白 9px、下留白 13px，产生 4px 上下不对称留白差；文字中心在 y=19px，比左侧沙漏图标高出 2px）。

### 12.3 改法

在 `mobile/src/components/TurnParts.tsx` 中，将标题容器的纵向对齐策略由写死 `self-start` 改为按需分流：
```tsx
<div className={`min-w-0 flex-1 ${badges.metadataRow || hasZoom ? 'self-start' : 'self-center'}`}>
```
1. **有徽标行或有放大按钮时**：保持 `self-start`，确保首行标题中心（18px）与 `⤢` 放大按钮（18px）严格同轴（契约 381）；
2. **无徽标行且无放大按钮时（后台等待卡等纯单行卡）**：切换为 `self-center`，在卡片高度内垂直居中。右侧文字中心（21px）与左侧沙漏图标中心（21px）严格同心同轴，上下留白各 11px 完全对称。

### 12.4 验证

1. **真实 Chromium 离屏几何探针（dpr=1）**：
   - 修复前：`topVsBottomColGap = 4px`，`iconVsTextCenterDelta = 2px`（文字偏上 2px）；
   - 修复后：`topVsBottomColGap = 0px`（上 11px / 下 11px），`iconVsTextCenterDelta = 0.0px`（绝对同轴）。
2. **自动化测试覆盖与契约 203 能红自检**：
   - `mobile/src/components/TurnParts.taskCard.test.tsx` 补充等待卡垂直居中单测；
   - 临时回退至 `self-start` 精准红灯拦截（`expected '... self-start' to contain 'self-center'`），还原即全绿（65/65 tests PASS）；
   - `npm run typecheck:mobile` 编译通过。

## 十三、2026-11-18 追加：后台命令卡双行任务卡化（回执清洗 · 复制仅图标 · 左侧星芒环绕）

### 13.1 问题事实

用户附手机端截图指出同一张卡（Antigravity `run_command` 转入后台）「又笨重又混乱」：

- **命令复读三遍、回执原文占满半屏** —— 卡头截断显第 1 遍、`COMMAND` 区显第 2 遍、`OUTPUT` 区又由 `Task Description:` 原样贴第 3 遍；
  `Created At: 2026-11-14T23:25:33+08:00` 与 `Tool is running as a background task with task id: 476f1918-…-8f9f285282c6/task-221`
  这类 36 位 UUID 对用户零阅读价值，却撑出半屏并触发内层滚动。
- **单行卡头被挤碎、语种割裂** —— 右侧 `in background` + `BrandSpinner` + chevron 同挤一行，手机端标题只剩约 20 个字符；
  卡内英文 `in background` / `COMMAND` / `OUTPUT` 与同屏中文（`后台任务` / `复制代码` / `后台任务运行中`）及子代理卡的「后台」金标割裂。
- **Box-in-Box** —— 外框 + `COMMAND` 顶线 + 代码块自身实线框 + `OUTPUT` 顶线，一张卡叠 4 层边框线（违背契约 2 去嵌套框）。
- **与底部 `BackgroundRailPill` 信息割裂** —— 行条已在实时走针（`46s`），流内卡片既无运行摘要也无短任务标识，
  点开只能看到静态回执原文。

判据：**功能设计遗漏** —— 卡片只按「前台单行命令」一种形态规划，后台派发回执被当成真实执行输出渲染（与 §2「派发态识别」只做了标记、
没做卡面形态是同一处规划缺口）。后续追加一条同族体验要求：进行态 loading 由**左侧图标圆槽的星芒环绕**承载，而不是右下角另挂 `BrandSpinner`。

### 13.2 改法

1. **共享回执投影（新增 `src/shared/shellBackground.ts`，纯函数零平台依赖）**
   - `parseShellBackgroundReceipt(text)` 识别 Antigravity（`Created At:` 前缀行 + `Tool is running as a background task with task id:` +
     `Task logs are available at:` + `Task Description:`）与 Claude（`Command running in background with ID: … . Output is being written to: …`、
     以及适配器归一后的「已在后台运行，完成后自动汇报…」）两类回执，提取 `shortTaskId`（剥掉前置会话 UUID，只留 `task-221` / `b1`）、
     `logPath`（剥 `file://`，兼容 `file:///C:/…`）、`descriptionCommand`（仅当消息缺 `command` 时回落），并**只保留剥噪后的真实输出** `outputText`；
     正常命令输出（含恰好命中关键词的 grep 结果）原样透传 `isReceipt: false`。
   - `resolveShellBackgroundState({ active, background, receipt })` 归约三态：`active ∧ background` ⇒ 运行中、`receipt` ⇒ 派发态，
     两者取或 ⇒ 走双行任务卡；终态自动清标（与 `taskExecBadge` 的结束清标口径一致，契约 212）。
2. **双行卡头（双端 `ShellCard` 同构：桌面 `src/renderer/src/components/stream/leaves/ShellCard.tsx` / 手机 `mobile/src/components/activityLeaves.tsx`）**
   —— 向 `TaskCard` 家族对齐：左侧 24px 圆槽（`relative` 定位锚 + `terminalSquare` 12px，进行态淡金描边底衬）替代裸图标；
   标题独占首行（`min-h-5`，右端只留 chevron）；次行承载 i18n 微标「后台」（`bg-accent/10` + `ring-inset` 淡金，Tip 说明后台线程语义）
   或「已派发」（中性 `bg-bg-hover`，Tip 说明卡上是回执而非结果）、`#短任务号`（mono `text-ink-faint`）与右端 `≥2s` 耗时。
3. **进行态星芒环绕（后续反馈收口）** —— 圆槽内进行态挂 `AgentOrbitRing`（`engine-orbit-ring` + 3 颗 `brand-sparkle`），
   与子代理卡 / Workflow 卡同一动效家族；**后台卡不再在次行右端叠 `BrandSpinner`**（保留 `≥2s` 耗时数字），
   普通前景命令卡保持行内 `BrandSpinner` 不变 —— 同一会话里两种卡形态由「是否后台」二分，绝不混用。
4. **展开区去噪 + 去 Box-in-Box** —— 纯回执态不再渲染巨型 `Output` 段，改为单行状态摘要（`shellBgRunningNote` 进行中 /
   `shellBgReceiptEmpty` 已派发无输出）+ 单行「日志 <path>」行（可复制）；`Command` 段去掉内层实线框，改无框浅底圆角
   （桌面 `rounded-lg bg-bg/85`、手机 `bg-bg` 圆角）并保留 `.scroll-quiet` 限高，命令与输出靠 `border-t` 分割线区分材质。
5. **复制按钮仅图标** —— `Command` / `Output` / 日志路径三处复制按钮统一为 6×6 纯图标钮（`Copy` / `Check` 12px，
   文案由 `aria-label`（手机）与 `Tip`（桌面）承载），根除「复制代码」文字占位；日志路径复制新增 `shellCopyLog` 口径。
6. **i18n 双端补齐** —— `shellDispatched` / `shellDispatchedTip` / `shellBgRunningNote` / `shellBgReceiptEmpty` /
   `shellLogLabel` / `shellCopyLog`（桌面 `src/renderer/src/i18n/domains/misc.ts`，手机 `mobile/src/i18n/{types,zh,en}.ts`），
   卡面微标由旧的内联英文 `in background` / `dispatched` 改为中文同源词面。

### 13.3 验证与边界

- **定向单测 8 文件 84 例全绿**：`src/shared/shellBackground.test.ts`、`mobile/src/components/TurnParts.shellBg.test.tsx`（后台/派发微标、
  回执清洗、去嵌套框、复制仅图标、星芒环绕与前景卡对照）、`TurnParts.shellCard.test.tsx`、`TurnParts.deferredBody.test.tsx`、
  `TurnParts.listAgents.test.tsx`、`src/renderer/src/components/MessageItem.bgNotice.test.tsx`、`MessageItem.shellCard.test.tsx`、
  `MessageList.thinkingFold.test.tsx`。
- **静态检查**：`npm run typecheck`（node / web / mobile / tests 四段 + 全链静态门禁）exit 0；`npx oxlint --type-aware` 对改动文件 0 warning / 0 error；
  `node scripts/scope-guard.mjs` 改动面校验通过。按契约 417 **未跑全量**。
- **行为口诀**：**「后台卡双行站，星芒绕图标转；回执只留短号与日志，复制只剩一枚图标」**。
- **视觉规范**已回写 `docs/agents/ui.md` 契约 290（③ 去内层实线框与复制仅图标，新增 ④ 后台任务形态）。
- **待用户实测**：真机 PWA / 桌面实窗触发一条转入后台的命令，确认折叠态为「圆槽图标 + 星芒环绕 + 宽标题 + 次行微标与短号」、
  展开态无 `Created At` / UUID / `Task Description` 复读、命令结束（`background` 翻回 `false`）后星轨与金标一并撤除、`Output` 显示真实输出。

## 十四、2026-11-19 追加：重启后的旧后台任务不得继续显示运行中（`bgFallbackSettled` 全视图收口）

### 14.1 问题事实与判据

用户附手机端截图指出「CyberSlots 重启后，之前的后台任务还显示执行中」。核对最新代码后确认：

- 加载期 `recoverInterruptedMessages` 对「回合正常收尾但未收到工具终态」的卡保留原始 `in_progress` 并写 `content.bgFallbackSettled`，语义是「结果未知，执行可能仍在引擎侧继续」，不伪造成功或取消。
- 但该标记此前只被 `TaskCard` 的说明行和适配器挂起判据消费；卡片状态色、活动组头、后台任务 rail、桌面放大窗仍各自读取原始 `status`，于是同一张“结果未知”卡继续转圈、显示后台徽标、走表、提供停止按钮并续排轮询。
- 实时 `turn.ended` 兜底只豁免 `content.background`：Monitor 在首条事件到达前没有该字段、后台 Workflow 的 `content.workflow` 也不在豁免面，都会被误写兜底标；`error` 收尾还会把真实后台卡/工作流/监控伪取消。
- 这是**功能设计遗漏 / 跨视图收口**：兜底事实已经有数据层真源，但“活跃”这一展示判据没有单一实现，多个视图各自解释同一状态。

### 14.2 改法

1. **共享活跃判据（新增 `src/shared/toolCallActivity.ts`）**：`isToolCallActive` 只认原始 `pending/in_progress` 且未被 `bgFallbackSettled` 关闭；`hasToolCallFallbackSettled` 同时读取桌面 `content.bgFallbackSettled`、移动端顶层字段与 `task` 投影，避免双端各写一份。
2. **统一接入**：`turnFold` / `toolPresentation` / `backgroundRailState` / `workflowRailState` / `monitorCardViewModel` / `taskCardViewModel` / `settingsProjection` 以及双端 Shell、Task、Monitor、Workflow、Edit、Review、普通工具行、活动组、桌面 `ExecTranscriptModalHost` 全部走同一判据。兜底卡显示“状态未知”与既有兜底说明，停止转圈、后台徽标、计时、停止入口与轮询；后续任何真实引擎帧到达仍由 `mergeToolContent` 擦标自愈。
3. **真实后台不被误伤**：实时 `turn.ended` 对 `content.monitor` 与 `content.workflow` 豁免；`error` 回合对 `content.background` / `monitor` / `workflow` 保留原卡，显式取消仍走原逻辑；已终态但 Workflow 视图仍有在途成员时先调用 `healWorkflowCardMessage` 收口成员，避免“卡已终态、成员仍转圈”。Monitor 的耗时投影也按同一判据决定是否外推。
4. **双端一致与可达性**：Workflow 兜底时卡头色调转中性、成员行不再显示实时工具摘要或 spinner；桌面大窗保留“冷开首拉一次历史”，但不再续排；deferred 正文取回失败时仍允许展开查看兜底说明，避免“点了没反应”。技能提案与压缩常驻卡只消费兜底标，不改各自结局状态机。

### 14.3 验证与待实测

- 定向 `npx vitest run` **33 文件 / 773 例全绿**：新增 `src/shared/toolCallActivity.test.ts`，覆盖真实 Monitor 对照、Workflow 双端 300 秒停表、`error` 后台卡、桌面 `holdOpen` 活动窗、技能提案/压缩/Review/deferred 失败等反例；临时移除共享判据后 14 条用例转红，恢复即绿。
- 完整 `npm run typecheck`（node / web / mobile / tests 四段 + 全链静态门禁）exit 0；`oxlint` 对本对话文件 0 error；按契约 417 **未跑全量**。
- **待用户实测**：重启 CyberSlots 后打开原会话，旧后台命令/子代理/Monitor/Workflow 卡显示“状态未知”、不转圈、不显示后台徽标，后台任务行条不复活；新启动的后台任务、Monitor、Workflow 仍正常显示运行，并在后续真实帧到达后恢复/收口。
- **行为口诀**：**「兜底标只说明本应用没收到终态：所有活跃面一起停，真实后台与 error 回合不许误伤；后续引擎帧一到就自愈」**。

## 十五、2026-11-23 追加：取消 / 非续跑结算不得播「后台任务已完成」（公告语义与取消语义分家）

### 15.1 问题事实与判据

用户附截图问「最后一行小字说后台任务完成了，但正文后台任务卡还在运行、后台任务 rail 也还在、主进程也没有自动接续」。逐毫秒还原（会话 `59d28f7c`，`agy` slot-6）：

- `13:56:51` 模型用 `manage_task(kill)` 取消 Turn 6 的旧工作流 `task-19`（`13:57:01` 取消、`13:57:19` 转录落盘），但 Turn 8 期间 `isBusyOnAcp()` 暂停转录轮询，这条取消通知整整 30 分钟没被消费，`task-19` 一直挂在后台账本里（每分钟一条 `workflow completion still pending after quiet window`）。
- `14:27:40` Turn 8 收尾，转录窗口终于把 `task-19` 交给 `workflow.onTaskCompletion` → `settleRun(..., 'canceled')` → `settleBg({expectContinuation:false})`；当时 `background.status` 只发 `change:'terminated'`，会话层见到 `terminated && status==='running'` 就排队公告，1.2 秒防抖后在 Turn 9 的红卡之后写进一条**无名**「后台任务已完成…将在本轮结束后自动接续」。
- 真正还在跑的是另一条 `ELECTRON_RUN_AS_NODE` 探针命令（`task-138`）：进程从未退出（`ps` 可见、`task-138.log` 0 字节），Turn 8 收尾时被 `promoteAtTurnEnd` 晋升到后台命令台账，于是正文卡与 rail 继续计时，也没有任何接续回合。

判据：**功能设计遗漏 + 取消语义误用** —— `terminated` 一个事实承担了两种语义（「完成且会自起接续」与「不会再续跑」），公告只看 `terminated`；取消路径复用 `settle` 产出 `terminated`；标题取原始命令；异常收尾不回撤已排队的公告定时器。

### 15.2 改法

1. **`expectContinuation?: false` 上线** —— `BackgroundKernel.statusEvent` / `applyTerminal`（含 `applyContinuationClaim` 的残留清零）与 `BackgroundLedger` 快照透传该标记，`EngineStreamEvent` / `ir/types` 双端类型同步；`sessionEventHandlers.applyBackgroundStatusEvent` 只在 `event.expectContinuation !== false` 时排队公告。
2. **取消走 `revoke`** —— `antigravityBackgroundCommandTracker` 的 `resolveToolUpdateExtra`（工具帧 `canceled`）与 `settle(task.canceled)` 改调 `background.revoke(ledgerKey)`（只减 `alive`、不发 `terminated`、不触发 `continueTurn`）；`antigravityWorkflow.settleRun` 在 `status === 'canceled'` 且宿主提供 `revokeBg` 时走 `revokeBg(run.ledgerKey)`；`AntigravityAdapter` 接 `revokeBg: (key) => this.background.revoke(key)`，并在 `manage_task(kill)` 完成帧上即时 `onTaskCancelled(taskId)`，不再等活跃回合结束后的转录通知。
3. **标题单行化与继承** —— `compactBgCommandTitle`（`shellCommandTitle` + 取首行 + ≤60 字）统一用于 `track` / `settle` / `promoteAtTurnEnd` / `resolveToolUpdateExtra` / rail 明细；`applyTerminal` 在结算未显式给 `title` 时继承 `liveEntry.title`，不再退化成无名公告。
4. **异常收尾撤回** —— 新增可选 `cancelBgNotice`（`SessionManager.clearBgNoticeTimers`）：`turn.ended` 为 `cancelled` / `interrupted` / `userStopped` 或非延后 `error` 时撤回该会话尚未落盘的 1.2 秒公告，避免红卡后再冒「已完成」。

### 15.3 验证与待实测

- `backgroundLedger.test.ts`：`expectContinuation:false` 随帧透传、`title` 继承；`antigravityBackgroundCommandTracker.test.ts`：取消发 `reset` 不发 `terminated` 且不 `continueTurn`、多行命令标题被压成单行；`antigravityWorkflow.test.ts`：注入 `revokeBg` 后 `onTaskCancelled` 与 `cancelAll(canceled)` 都只 `revoke` 不 `settle`；`SessionManager.messageStore.test.ts`：`expectContinuation:false` 不排队公告、取消 / 非延后 error 收尾撤回公告（该文件本轮被并行会话的 `settings.onChanged` 装配缺口整体阻断，属仓库级已知红项，非本模块改动引入）。
- 定向 19 文件 / **287 例**（本模块相关全绿）；本次改动文件 `oxlint` 0/0；按契约 417 **未跑全量**。
- **待用户实测**：取消后台命令 / `run_workflow` 后不再出现「后台任务已完成」；真正会唤醒主回合的后台任务结束时公告带单行标题；主回合随后取消或报错时 1.2 秒内不再补公告。

**行为口诀**：**「取消走 revoke，不接续就别报完成；公告只说人写标题」**。
