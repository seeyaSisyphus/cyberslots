# 4.257 引擎接入对齐体系：公共能力提取 · 逐面门禁 · `engine-onboard` skill

> 缘起：用户问「想做一个对接引擎的 skill，怎样才能让新引擎实现已对接引擎的全部功能、细到子代理的任务卡/过程/结果，并且避免踩已经踩过的坑」。
> 全面审计 7 个适配器（合计 ~1.45 万行）后的结论：**光写清单没用 —— 清单会被漏，门不会被漏；而能提取的公共能力应当提取，让「做错」在结构上不可表达。**

## 一、审计结论：根因是「公共能力没提取」，不是「没人写文档」

| 能力 | 几家各写一遍 | 实测后果 |
|---|---|---|
| 用量累计→回合差分 + 口径归一 | claude/codex/omp/opencode/dsh/kimi×2 | omp 四轮数字翻倍虚增；codex 撞 `total` vs `last`；`cached > input` 两种端点语义 |
| 子代理过程流下发治理 | claude/codex/KAP/opencode | **同一个 bug 在 `4a16774` 被修了四遍**（O(n²) 重发全文、尾条快照过期、splitter 串台、结构事件时序） |
| 后台任务账本 | codex/omp/opencode/KAP/claude | **两起死锁**（codex 赛马初审、omp 台账挂整夜） |
| 工具卡字段构造 | 全部 7 家 | claude 唯一漏接展示标签清洗；codex 的显式 `undefined` 擦键；omp 虚拟路径污染变更台账 |
| 回合生命周期编排 | claude 内联一份，其余用共享类 | claude `awaiting` 永久卡；codex turn id 空窗被踩两次 |

**反证**：已提取到 `src/main/engine/*.ts` 的能力（`killTree` / `turnWatchdog` / `compatAudit` / `editCounts` /
`shellCommand` / `compactionFormat` / `imageCap` / `sessionCwdBinding` / `systemPromptSeed` / `historySeed` /
`visionBridge`）**接入后没有再出现过同类坑**。平台层尤其明显 —— 树杀、系统 Node 探测、npm 多根择优
提取成共享件后，那三条 Windows 坑再未复发。

## 二、公共能力提取（落地 5 件）

> 分五批实施（S1–S5），**每批独立可交付、可单独回滚**，每批都以「既有适配器测试
> **一行不改**全绿」作行为等价的判据。逐批的实施结果、被实测逼出来的修正、
> 以及**明确未做**的项，见 `.agents/skills/engine-onboard/references/06-current-status-semantics.md`。

| 模块 | 覆盖 | 接入 | 消灭的坑（要点） |
|---|---|---|---|
| `src/main/engine/toolCard.ts` | 工具卡构造（标题清洗策略 / 有值才建键 / 补算 +N−N / 虚拟路径过滤 / 空 id 守卫 / 终态防回退） | 全部 6 家 | 漏清洗、显式 `undefined` 擦键、虚拟路径污染台账、迟到帧打回终态 |
| `src/main/engine/turnUsage.ts` | 三桶 → 总上行、**无条件幂等**缓存归一、`totalTokens` 恒重算、`chars÷1.7` 估算、`snapshot ≡ finish` 同源 | 全部 6 家（codex 只用纯函数层，理由见其导入处） | omp 的 `inputTokens` 不含缓存导致「消息行 vs 检查点行」差一份 cache read；omp 丢弃 `cachedWriteTokens`；估算漏标 `approx`；`totalTokens` 三种口径 |
| `src/main/engine/backgroundLedger.ts` | 后台任务账本（语义化动词 / key 幂等 / tombstone / pending TTL / **清零与登记必发快照**；唯一例外是 pending 的中间档递减，归 0 时必发 `reset`） | claude / codex / KAP / opencode（**omp 按设计不并入**，见 §③.3） | 只增不减 → 假阳性挂起死锁；回滚发 `terminated` 假报喜；下溢 / 重复减记；迟到残帧重登记；清账不发事件 |
| `src/main/engine/subagentStream.ts` | 子代理过程流（续写游标 / 环形窗口 / 尾沿现场读值 / 结构事件先冲刷 / 进度行 / **按 id 修补**） | claude / codex / KAP / opencode | 同一 bug 被修四遍的那一族；**两家一字不差的 `toolAt` 下标平移循环**被结构性废除 |
| `src/shared/virtualPath.ts` | 虚拟命名空间路径判据 | 适配器 / SessionManager / changeTracker / 渲染层 | 4 份内联正则 |
| `src/main/engine/cliVersionProbe.ts` | CLI 版本探测（**在途与缓存按 key 分离** / 失败 TTL / `readDirect` 免 spawn 捷径 / `peek` 只认已落定值） | claude / omp / opencode / dsh 四家 resolver 退化为薄包装 | 在途单槽被顶替 → 同入参反复 spawn；更早一版在途 Promise 不分 key → **把 A 的版本回给问 B 的调用方**（两会话配不同 CLI 路径时必现） |
| `@shared/subagentTranscript` 的两个上限常量 | 转录工具入参 / 输出上限的**唯一声明地**（2000 / 4000） | claude / codex / KAP / opencode 改 import | 四家各声明一份、**值完全相同**，而文档与注释都写着「各家互不相同」（**错结论**：实测值一致、截断函数同为 `truncateMiddle`） |

### 2.1 逐件说明

#### `toolCard.ts` —— 工具卡构造的唯一实现

把 7 家各写一遍的构造纪律**结构性地**收口，调用方无法再犯：

- **标题清洗**：`shellCommandTitle` 统一入口 + 显式策略 `cleanTitle: 'always' | 'execute-only' | 'never'`
  （对齐各家现状，不是一刀切）；
- **`content` 组装**：`buildToolContent()` 只建有值的键 —— **不可能再写出显式 `undefined` 擦键**
  （KAP `content:{text}` 那个反例被结构性消灭）；
- **编辑行数**：`fillEditCounts` 统一在返回前调用（只在 diff 有任一侧正文时补算，避免 `+0 −0` 噪声）；
  codex/dsh 此前从不调用是真实盲区；
- **虚拟路径过滤**：`locations` 自动过滤 `agent://` 等；
- **空 `toolCallId` 守卫**：空 id 不建卡（此前 5 家开卡侧无守卫，同源不一致）；
- **终态防回退**：`SettledTools` 台账（把 omp 独家实现提为共享，迟到的 `in_progress` 帧打不回已完成）。

配套单测 33 例（`toolCard.test.ts`），并**迁移全部 6 个适配器**（antigravity 按 `AGENTS.md` 冻结未动；claude 20 处 / omp 15 / codex 15 /
KAP 13 / opencode 6 / dsh 3），既有适配器测试**一行未改**全绿。

#### `turnUsage.ts` / `backgroundLedger.ts` / `subagentStream.ts`（S2–S4）

三者共同的形状：**把「各家各写一遍的状态机 / 构造纪律」收成一个模块，让「做错」
在类型上不可表达**。

- `turnUsage`：`snapshot()` 与 `finish()` **同源构造**（字段集差一截曾靠注释维持）；
  `cached > input` 的端点归一从「只有 codex 有」变成**全员无条件幂等**。
  ⚠ 一条必须记住的陷阱：**归一对加法不成立** —— 一切池/挂起结构的契约是「只存已归一的量」。
- `backgroundLedger`：动词按**语义**分派而非字符串 `change` 参数，于是
  `rollback()` / `revoke()` 在**类型上**不具备发 `terminated` 的能力（假报喜不可能复发）；
  `drain()` **刻意不清 key 集** —— 清了会让迟到 `started` 记上一笔永远等不到终态的
  假账，正是踩出过死锁的那条路径（契约方向：只向「少计」容错）。
- `subagentStream`：调用方**拿不到下标**，`patchTool` 按 `toolCallId` 查找 ——
  codex/opencode 那份一字不差的 `toolAt` 平移循环被结构性废除（挤出窗口从
  「改错条目」变成「返回 false 且不下发」）。

配套单测：`turnUsage.test.ts` 27 例 / `backgroundLedger.test.ts` 28 例 /
`subagentStream.test.ts` 23 例，每条都对应一个「各家重犯过」的具体坑。

### 2.2 `src/shared/virtualPath.ts` —— 虚拟路径判据下沉

虚拟命名空间正则原本有 **4 份内联拷贝**（适配器 / `SessionManager.noteEdit` / `changeTracker` /
渲染层 `canOpenPanel`）。渲染层**不能** import 主进程模块，故只有 `src/shared/` 能被四者共用 ——
真源下沉后四处改为同一实现，`toolCard.ts` 原样再导出以免调用方多记一个路径。

## 三、引擎接入门禁（`test/engineParity.*`）

把「静默漏配」变成「**必须显式豁免并写理由**」：

- **矩阵**（`test/engineParity.matrix.ts`）：**30 个待登记面 × 7 引擎**的全量表格。G0 断言两侧键集双向相等 ——
  **新增引擎不逐面表态，门禁直接红**。格子四态：`registered`（已登记）/ `waived`（刻意缺席，必须写
  **机制级理由**）/ `legacy`（存量借款，只警告，**新引擎禁用**）/ 缺格（红）。
- **核对器**（`test/engineParity.guard.ts`）：**作用域化**抽取（绑定名 / `switch` 锚点 / 窗口），
  避免大文件里引擎名的无关出现造成假阳性；剥注释后匹配（解释「为什么缺席」时必然提到引擎名）；
  合成样本自检（V 类违例真的会被拦）。
- **报告器**（`.agents/skills/engine-onboard/parity-report.mjs`）：总览 + 单引擎 30 面逐条表态
  （新引擎接入时的填空视图）。

覆盖三类**提取不了**的面：离散登记决策、消费侧静默兜底（新引擎会落到别家语义）、能力缺席声明。
另加**重复实现 denylist**（首条规则：禁止任何文件重新实现虚拟路径正则）—— 提取物**必须被接入才生效**，
denylist 就是那把锁。

> **2026-09-21 补两条规则（提取的收口）**：提取物存在 ≠ 没人重写。补 `deny.hand-rolled-version-probe`
> （适配器里不许再手写版本探测状态机；pattern 只认状态变量，刻意放过 `failedAt` 这类同名无关标识）
> 与 `deny.local-transcript-caps`（任何地方不许再声明那三个转录上限常量）。后者**刻意保留原名**：
> 职责已从「去重」转为「**禁止复活**」—— 2026-09-23 按用户要求整体去截断后，规则仍拦「再声明一次」。
> 其 `roots` **含 `src/shared`** 不是冗余：唯一允许的声明地就在那里，把 shared 纳入扫描面这条
> `allowedFiles` 豁免才不是死配置（只扫 `src/main/engine` 时它永远匹配不到，是误导性摆设）。
> 两条规则各有合成样本自检，正例零误报。

## 四、`.agents/skills/engine-onboard/`（仅斜线触发）

`SKILL.md`（12 条核心红线 + P0–P7 阶段表 + 子代理派发策略 + 收尾自检清单）
与 5 册见：`01-registries`（待登记面与强制力分层）· `02-contract`（`EngineAdapter` 全成员 +
`EngineEvent` 全量 + 降级矩阵）· `03-subagent`（任务卡/过程流/结果逐字段要求 + 八引擎能力矩阵）·
`04-pitfalls`（10 类元坑 + 逐引擎坑索引）· `05-ui-parity`（双端卡片字段要求 + 静默兜底点 + 白名单）。

## 五、顺带收口的三件事

1. **用户中止 → 排队消息不得自动派发**（用户实测报障，claude 引擎）：根因不是 `turn.ended` 分支
   （它本就按 `userStopped` 早退），而是**其它 8 个自动派发路径** —— 其中 `session.dispatching`
   结束那条**完全不看 `userStopped`**，而 `stopRequested` 已在 `turn.ended` 里被消费（delete）失忆。
   修法：`dispatchNextQueued` **单点**设持久闩锁（`userStopLatch`），置位于用户中止、解除于新回合起跑
   或用户再次发送。回归测试 `chatStore.userStopQueue.test.ts` 5 例，并做**变异验证**（摘掉闸门 → 恰好
   依赖它的 3 例变红）。
2. **kimi ACP 通道移除**（引擎侧已由 KAP 取代）：删除 `KimiAdapter` 及其测试、`buildAdapter` 通道选路
   （KAP 起不来改为**显式抛错**而非静默降级）、`Meta.kimiChannel` / `settings.kimiPreferKap` /
   `McpToolSupport` 的 `'kimi-acp-only'` 值及其全部消费点（含移动端设置开关与两条 i18n 文案）。
3. **存量零风险对齐**：移动端 4 份手写引擎名表收敛到 `@shared/types` 的 `ENGINE_LABELS`
   （此前 5 个引擎显示名不一致）；`trustConsequence` 补齐 agy/dsh 两键、动态拼 key 改显式全量表
   （此前这两引擎的信任弹窗后果文案为空）；`planStreamsAsText` 由排除式黑名单改**显式全量表**。

## 六、验证

- `npm run typecheck`（node + web + 两个 AST 守卫）**0 错误**；`npm run build:mobile` 绿。
- `npm test`：**451/452 文件 / 3997/3998 用例通过**；唯一失败为
  `resolveClaude.test.ts > readClaudeAliasModelMap`（**本机 settings.json 映射漂移的既有
  环境性失败**，非回归；基线冻结时即存在）。
- 全量曾两度出现单条抖动（`SessionManager.undo.test.ts` 与另一条），**定点复跑均绿、
  次轮未复现** → 判定为并行负载下抖动，非本次改动引入。
- 门禁 `test/engineParity.test.ts` **11/11** 绿（硬违例 0；17 项 `legacy` 作为弱提示在案），
  含 denylist 自检：**八条规则逐一注入合成样本验真会拦、正例零误报**。
- 报告器两种用法均实跑通过。

> **操作提醒（本次踩到，已写进记忆）**：仓库根 `npx tsc --noEmit` 是**假绿** —— 根
> `tsconfig.json` 是 solution 形态（`files: []` + references），不展开 references、实际编译
> **0 个文件**。类型检查只认 `npm run typecheck`。

## 七、未完成（明确记在案）

计划里的五件提取物**全部落地**（S1–S5，六引擎接入；antigravity 按 `AGENTS.md` 冻结未动）。
剩余未做项，按批记在 `references/06-current-status-semantics.md` 的各「实施结果」小节，摘要：

| 未做 | 为什么 |
|---|---|
| `TurnController`（A6 回合生命周期编排） | 唯一会**侵入控制流**的提取物，风险明显高于其余自包含状态机；应在 A1–A5 稳定后再议 |
| ⑤.3 `emitTurnFailure` 成对发射 helper | 需给 7 家约 60 个 `error` 发射点分类「刻意不成对 vs 忘了成对」；现有不成对产出均为合理的控制路径例外 |
| ⑤.6.2 `guardBlocks` 空内容守卫 | 4 家「必须保留 text」vs 3 家「空块有毒」方向相反，共同不变量只有 `blocks.length >= 1`，收益小于触及 7 家发送路径的风险 |
| ⑤.6.4 假正常改判的**共享机制** | 现只有 omp 有实现（带 4 条专测）；提机制要抽「尾部锚定 + 8KB 封顶 + 三件套」并让其余 6 家注入空 pattern 表 |
| ⑤.5 剩余 6 处吞错点 | 与已修 4 处同族（opencode 权限/提问应答、fork 抛错分支、dsh 模型/effort 应用），每处需单独判断「失败是否确实不可见」 |
| ⑤.6.8 claude 内联看门狗收敛 | 触及 claude 回合控制流（唯一内联实现），风险与 `TurnController` 同级 |
| `S0.5` 语义矩阵的 omp 逐字段快照 | omp 按设计不入 `BackgroundLedger`；其自持台账的字段快照仍只在 §③.3 有结论级记录 |

**两处遗留**（与本次改动无关，但顺手记下）：本机 `resolveClaude.test` 的环境性失败（改测试还是
改环境需决策）；`.dev/scope.json` 当前声明的是**另一个任务**的允许面（压缩卡片/围栏修复），
本任务未覆盖它以免打断并发会话。
