# 4.146 赛马消耗宿主对话归并 · 赛马费用链打通 · Codex 后台子代理初审死锁根治与绝对超时熔断

## 1. 背景与痛点根因

在大模型赛马工作流（§4.20）与用量统计系统（§4.16）的日常使用中，用户与测试反馈了三处严重的状态机与数据断层问题：

1. **赛马消耗在宿主对话内隐形（会话 vs 全局用量巨大落差）**：
   赛马角色会话（`meta.raceId`）作为编排层内部工作会话，侧栏天然隐藏、用户不可在侧栏直选。此前宿主对话顶栏的「本对话累计用量」（`SessionUsageChip`）与移动端用量卡（`SessionUsageSheet`）仅扫描宿主消息文件自身的 `turn_end` 统计行与台账。一场深度赛马烧掉数万乃至数十万 Token、数元乃至数十元费用，在全屏用量统计页（`UsageView`）如实显现，但回到发起该赛马的宿主对话顶栏，看到的依然只是宿主自身几轮寥寥无几的对话用量。用户产生「全局统计费用极高、但在各个对话里根本找不着钱烧在哪」的困惑。
   *判据*：**功能设计遗漏**。与 2026-08-25 中断/回退回合并入顶栏用量面板属于同根问题——系统设计了赛马寄生于宿主对话（`parentSessionId`）的生命周期，却遗漏了在会话用量展示层将归属其下的赛马角色消耗合并投影。

2. **赛马统计卡阶段费用恒显示 $0.00（半截费用链路）**：
   赛马结束后的赛后统计卡（`RaceStatsCard`）虽规划了阶段用量与估算费用列（`costUsd`），但在主进程 `RaceManager.onTurnEnded` 回调中，此前仅折叠了 Token 字段，从未调用计价算法计算费用，导致统计卡所有环节的费用恒定显示为 `$0.00`。
   *判据*：**功能设计遗漏 / 半截链路打通**。展示端已做好费用列渲染，数据流源头却未接通计价引擎。

3. **Codex 后台子代理假阳性挂起导致赛马初审永久死锁**：
   在 AI 初审（`preJudge`）开启并使用 Codex 引擎执行多子代理任务时，初审环节经常卡死在「AI 初审评审中…」（`stage === 'judging'` 且 `preJudgeSettled === false`）。观察子代理卡片均已顺利执行完毕，但父回合却永远不推进；重启应用后该赛马因被判为纯等待态，依然定格在初审中且无任何恢复重试入口。
   *根因*：`CodexAdapter` 的 `bgAlive` 降级账本原设计假设是「子代理晚于父回合完成 → 引擎自起接续回合 → 新回合起跑收账」。然而当父回合在内部通过 `wait_agent` 等工具直接消费完子代理结果并正常收尾时，接续回合永远不会到来；`bgAlive` 出现假阳性，导致父回合的 `turn.ended` 恒定背负 `backgroundPending: true`。`RaceManager` 收到挂起信号后将角色回合挂入 `awaitingBgDrain` 集合，而 drain 信号永不触发，整场赛马陷入永久死锁。

---

## 2. 核心架构与落地细节

### 2.1 赛马消耗展示层归并（SSOT 统一口径 · 零双计）

#### ① 主进程 SSOT 单点归并（`src/main/engine/SessionManager.ts`）
- `sessionUsageCost(sessionId)` 方法拆分为：
  - `ownUsageCost(sessionId)`：纯粹计算该会话自身（消息文件 `turn_end` + 中断/回退/检查点双台账）的用量与费用，维持既有口径绝对不变；
  - 赛马消耗动态归并：若该会话名下存在关联的赛马角色会话（通过注入的 `raceRoleSessionsResolver(sessionId)` 获取），则遍历所有存活的角色会话，逐一计算其 `ownUsageCost`；
  - 汇总合并：将角色会话的费用累计入总 `costUsd`，模型明细合并至 `byModel`，并在返回的 `SessionUsageCost` 对象中新增专用的 `race` 统计块：
    ```ts
    race?: {
      sessions: number;    // 角色会话总数
      calls: number;       // 角色累计 API 请求数
      input: number;       // 实际上行 Token（含缓存）
      output: number;      // 模型下行 Token
      cached: number;      // 命中缓存 Token
      costUsd: number;     // 赛马累计估算费用
      costPartial: boolean;// 是否包含缺费率模型
    }
    ```
- **模块解耦与环依赖规避（`src/main/index.ts`）**：
  `SessionManager` 不反向引用 `RaceManager`。在应用装配层（`index.ts`），通过 `sessions.setRaceRoleSessionsResolver((hostId) => race?.getRoleSessionsForHost(hostId) ?? [])` 注入查询回调，桌面 IPC 与移动端 RPC 共享该唯一实现。

#### ② 架构红线守护
- **只读归并，绝不拷行**：绝不把赛马角色的 `turn_end` 复制到宿主消息文件中。全局 `usageStats` 依然基于各会话独立文件与台账聚合，全局统计零双计；
- **防递归归并**：角色会话自身（`meta.raceId != null`）在调用 `sessionUsageCost` 时严禁再做赛马归并，防止二次递归放大；
- **已删角色跳过**：若用户或系统清理了部分角色会话，已删角色直接跳过，避免台账口径错乱。

#### ③ 桌面顶栏用量 Chip 呈现与浮层重拉（`src/renderer/src/components/SessionUsageChip.tsx`）
- **数字指标合并**：将 `cost.race` 的 calls、tokens、cachedTokens 全量并入顶栏请求次数、Token 消耗及缓存命中率计算；开奖式滚字组件（`RollingNumber`）以平滑补播展示合并后的数值；
- **明细卡新增「其中赛马」拆分行**：在预估费用总额下方新增独立的赛马拆分行（`其中赛马 ¥X.XX`，若含未匹配费率模型显示 `≥` 前缀）；
- **浮层展开主动重拉**：赛马期间宿主会话通常处于静止空闲态。在浮层展开（`open === true`）的回调中显式触发一次 `fetchCost()`，确保用户点击展开时即刻获得最新赛程的累计归并费用。

#### ④ 移动端用量 Sheet 双端同构（`mobile/src/components/SessionUsageSheet.tsx`）
- 同构扩展 `mobile/src/rpc/protocol.ts` 中的 `SessionUsageCost` 接口；
- 移动端 Hero 双卡（Token 消耗卡 + 预估费用卡）同步并入赛马指标；
- 预估费用卡下方展示同款 `其中赛马 ¥X.XX` 拆分指示；
- 补齐中英文 i18n 词条（`sessUsageRace`）。

---

### 2.2 赛马费用估算链路接通（`src/main/race/RaceManager.ts`）

在角色回合收束 `onTurnEnded` 时：
1. 从 `sessions.meta(sessionId)` 解析当前会话实际运行的引擎与模型；
2. 接入计价系统 SSOT：`findPricing(model)` 获取官方基准费率与错峰窗口配置；
3. 调用 `estimateRowCostUsd` 计算单回合费用（严密支持 DeepSeek 高峰/错峰窗口、上下文分档阶梯、缓存折价及 CNY 汇率折算）；
4. 将计算所得的 `costUsd` 与 `cachedInputTokens`、`contextUsed` 累加至 `RaceStats` 当前阶段统计桶并广播 `race.stats` 事件；
5. 赛后统计卡（`RaceStatsCard`）各环节费用指标真实呈现，彻底终结 `$0.00` 假数据。

---

### 2.3 Codex 后台子代理账本终结减记与死锁根治

#### ① CodexAdapter 账本减记闭环（`src/main/engine/codex/CodexAdapter.ts`）
- **根因消除**：新增私有方法 `releaseBackgroundAgent(agentThreadId: string)`；
- 当收到 `SubAgentActivity` 的 `completed` 或 `interrupted` 状态通知，或收到子线程的 `turn/completed` 通知时，精准从 `backgroundActiveAgents` 去重集合中剔除该 `agentThreadId`；
- 若去重集成功删除该条目，则将 `bgAlive` 降级账本计数减一，并在降至 0 时对外广播 `session.backgroundTask: terminated` 事件；
- 无论父回合是在回合内通过 `wait_agent` 消费完毕，还是在接续回合中收尾，账本均能精确归零，`turn.ended` 不再错误背负 `backgroundPending: true`。

#### ② RaceManager 15 分钟绝对超时熔断（`src/main/race/RaceManager.ts`）
- 引入 `BG_DRAIN_MAX_WAIT_MS = 15 * 60 * 1000`（15 分钟绝对上限）；
- 将 `awaitingBgDrain` 容器由裸 `Set<string>` 重构为带定时器的 `Map<string, NodeJS.Timeout>`：
  - 进入等待时调用 `markBgDrain(sessionId, onTimeout)`，启动 15 分钟熔断定时器（`unref()` 防挂起主进程）；
  - 收到 drain 信号时调用 `unmarkBgDrain(sessionId)` 清理定时器并正常推进；
  - 若引擎账本假阳性或底层任务僵死导致 drain 信号迟迟不至，15 分钟超时后**强制按当前已有的 transcript 交卷推进**，物理阻断赛马永久挂死。

#### ③ 初审在飞中断恢复态识别（`RaceManager.ts:loadPersisted`）
- 修复 `loadPersisted` 阶段识别逻辑：若恢复时发现赛马处于 `stage === 'judging'` 且 `preJudgeSettled === false`、未产出推荐且未采纳，不再作为不可恢复的等待决策态处理，而是正确标记为被中断态，在界面提供「▶ 继续赛马」重跑入口，使异常崩溃或强退后的初审可以重新跑通。

---

## 3. 架构规范沉淀

在根目录 `AGENTS.md` 沉淀以下架构契约：

1. **赛马角色消耗归并宿主对话契约**：
   赛马角色会话不入侧栏，其消耗在展示层作为宿主对话的一部分归并（`SessionUsageCost.race` 拆分）；主进程归并走只读投影（零转写、零复制 `turn_end` 行到宿主消息文件，确保全局统计与台账零双计），角色会话自身（`meta.raceId`）不可递归归并，已删角色会话跳过；`SessionManager` 通过依赖注入 `RaceRoleSessionsResolver` 回调解耦 `RaceManager` 避免模块循环引用。

2. **引擎后台子代理生命周期与终结减记契约**：
   后台子代理降级账本（如 `CodexAdapter` 的 `bgAlive` 与 `backgroundActiveAgents` 去重集合）必须在收到子线程 `SubAgentActivity` completed/interrupted 与 `turn/completed` 时精准减记并广播 `terminated`，严禁仅依赖接续回合起跑时清零；杜绝父回合内直接消费完子代理结果时因接续回合永不触发而引发假阳性挂起（`backgroundPending=true`）导致赛马等上层状态机死锁；上层挂起门（如 `RaceManager.markBgDrain`）必须配有绝对超时（如 15 分钟）熔断兜底。

---

## 4. 验证结果与自动化测试

1. **赛马归并与全局零双计单测**：
   `src/main/engine/SessionManager.checkpoint.test.ts` 新增专项用例：
   - 宿主归并赛马角色用量与费用；
   - `race` 块独立拆分数据正确；
   - 角色会话自身不递归归并；
   - 已删除角色会话优雅跳过；
   - **断言全局统计与台账零双计**（`usageStats` 宿主与角色各自独立，数字绝对对齐）。
   全套 16 项 checkpoint 测试全部通过（16/16 PASS）。

2. **CodexAdapter 子代理减记单测**：
   `src/main/engine/codex/CodexAdapter.test.ts` 新增 3 项专项测试：
   - 父回合内消费完毕即刻减记，收尾不再挂起（死锁回归靶点）；
   - interrupted 中断事件减记收卡；
   - 减记后同一线程重新 started 时正确恢复计数。
   全部测试通过。

3. **双端类型检查与组件回归**：
   - 桌面端：`npm run typecheck`（Node + Web 双配置 + `hooks-guard` 439 文件扫描）零错误通过；
   - 移动端：`cd mobile && npx tsc --noEmit -p tsconfig.json` 零错误通过；
   - 移动端测试：`mobile/src/components/SessionUsageSheet.test.tsx` 2/2 PASS；
   - 关联测试集：`src/shared/race.test.ts`、`src/main/remote/raceProjection.test.ts`、`src/main/usage/pricing.test.ts` 共 89 项单测全数绿标通过。

---

> [← 返回总览](../index.md)
