# 4.147 赛马角色消耗展示层归并宿主用量 · Codex 后台子代理账本终结减记 · 角色回合后台挂起绝对超时与初审重启恢复

> 对应更新：2026-09-11 追加 · 归属模块：用量统计 / 大模型赛马 / 引擎后台任务交互 · 涉及端：桌面端主进程 / 桌面端渲染层 / 移动端 PWA · 模块编号：§4.147

## 一、背景与用户痛点

在 CyberSlots（赛博老虎机）的日常使用与大模型赛马（§4.20）深度执行过程中，随着长任务与多引擎对抗工作流的复杂化，用户与排障审计发现了三处关于用量核算与后台挂起状态机的严重体验断层与死锁缺陷：

1. **赛马角色消耗在对话级别完全隐形，主对话用量与全局统计产生诡异割裂**：
   - 赛马角色会话（`meta.raceId` 存在）为了防止打扰侧栏正常工作流，设计上不入侧栏会话列表；
   - 用户在宿主对话中发起赛马并跑完数个环节（双规划、交叉反驳、裁判融合、实施等）后，宿主对话顶栏的用量面板（`SessionUsageChip` / `SessionUsageSheet`）此前只统计宿主自身寥寥几个回合的 token 与费用；
   - 而在全局用量统计（`UsageView`）中却真实记录了赛马跑出的显著消耗，导致用户看到「全局费用很高、本对话费用极低」的严重账目断层；
   - 与 2026-08-25 中断/回退回合台账兜底（§4.16）同理，赛马同样是宿主会话派生出的真实消耗，在展示层缺少归并通道。
2. **Codex 后台子代理账本假阳性挂起，导致赛马初审永久死锁**：
   - Codex 引擎在执行 `spawn_agent` 派生子代理时，适配层（`CodexAdapter.ts`）维护 `bgAlive` 降级账本以追踪后台任务生命周期；
   - 此前账本设计为只增不减，仅在新回合起跑或引擎重启时收账清零（设计假设为「子代理晚于父回合完成 → 引擎自起接续回合 → 新回合起点清零」）；
   - 但在赛马 AI 初审等场景中，父回合在自身内部通过 `wait_agent` 工具同步等待并消费完了子代理输出，随后当前父回合顺利结束并交卷；
   - 此时由于当前任务已全部完结，引擎绝不会再自发启动接续回合，导致 `bgAlive > 0` 无法被清零；父回合收尾事件被强行打上 `backgroundPending: true` 标记；
   - 上层 `RaceManager` 挂起门接收到 `backgroundPending: true` 后，将角色回合无限期扣留等待 drain 信号；而接续回合永不发生，使得赛马初审在判定完成的瞬间永久卡死。
3. **RaceManager 角色回合后台挂起缺乏绝对超时退出机制，且初审在飞重启无法恢复**：
   - `RaceManager` 的 `awaitingBgDrain` 此前使用简单的 `Set<string>` 标记；
   - 当引擎账本发生假阳性（如上述 Codex 场景）或后台子代理卡死时，drain 信号永远无法到达，导致角色回合交卷被无限期拦截；
   - 此外，客户端若在 AI 初审执行中途重启（或用户主动重开），处于 `judging` 阶段且 AI 初审正在输出（`preJudgeInflight`）的赛马，在 `loadPersisted` 中被错误判定为纯等待用户（`waitingUser`）；
   - 重启后后台的初审评审链进程早已死亡，但赛马界面永远定格在「初审评审中」且没有任何「继续/重跑」操作入口，形成死局。

---

## 二、核心架构与分层落地

### 1. 赛马角色消耗展示层归并宿主对话用量面板（`SessionManager.ts` + `SessionUsageChip.tsx` + `SessionUsageSheet.tsx`）

- **主进程展示层归并计算（`src/main/engine/SessionManager.ts`）**：
  - `sessionUsageCost(sessionId)` 重构：先获取宿主自身消耗 `ownUsageCost`（含消息文件行与回退/中断台账兜底）；
  - 依赖方向解耦：通过 `setRaceRoleSessionsResolver` 注入解析函数，避免 `SessionManager` 与 `RaceManager` 出现双向循环依赖；在 `index.ts` 组装阶段将 `race.list().filter(g => g.parentSessionId === parentSessionId)` 接入；
  - 遍历该宿主发起的全部赛马角色会话：提取其 `ownUsageCost`，累加 calls、input、output、cached 与 costUsd 至 `out.race`，并并入总额 `costUsd` 与按模型统计表 `byModel`；
  - **单向归并不递归**：角色会话自身（`meta.raceId` 存在）直接返回自身消耗，天然杜绝递归；
  - **全局台账不双计**：归并纯属单会话展示层口径，角色会话的 `turn_end` 行与用量台账依然只归各角色会话；全局用量统计（`usageStats`）按会话各自聚合，完全不受影响，绝不双计。
- **桌面端用量 Chip 展示与展开拉取（`src/renderer/src/components/SessionUsageChip.tsx`）**：
  - `hasRace` 纳入挂载守卫：`summary.turns === 0 && !hasLedger && !hasRace` 才会返回 null，保证纯赛马宿主会话也能正常显示用量按钮；
  - 展开弹窗即时补拉：监听 `open` 状态变化，展开时主动调用 `fetchCost()`，彻底解决「赛马进行中宿主无自身回合、无法触发已有回合收尾刷新」的盲区；
  - 折叠态与展开态拆行：折叠态将赛马 tokens 纳入滚字与展示判定；展开弹窗总费用下方独立拆行呈现「其中赛马」（`sessUsageRace`）细分金额（如 `其中赛马 ¥1.25`）。
- **移动端同构协议与抽屉呈现（`mobile/src/components/SessionUsageSheet.tsx` + `protocol.ts`）**：
  - 远程协议 `SessionUsageCost` 补齐 `race: { sessions, calls, input, output, cached, costUsd, costPartial }` 字段定义；
  - 移动端计算总 calls 与 token 时同口径并入 `cost?.race`；
  - 在费用卡内拆出小圆角胶囊行展示 `sessUsageRace`，达成双端交互与数据 100% 同构。

### 2. Codex 后台子代理账本终结减记（`src/main/engine/codex/CodexAdapter.ts`）

- **新增终结减记方法 `releaseBackgroundAgent(agentThread: string)`**：
  - 判定入参合法且成功从去重集 `bgCountedAgents.delete(agentThread)` 时才执行减记；
  - 计数器下溢保护：`this.bgAlive = Math.max(0, this.bgAlive - 1)`；
  - 广播状态变更：`emit({ type: 'background.status', change: 'terminated', alive: this.bgAlive, pending: 0 })`；
  - 删出去重集后，若该线程再次启动或被 spawn，能再次被 `countBackgroundAgent` 识别，语义完整自洽。
- **子代理终态双通道拦截**：
  - 通道 1（活动通知）：`SubAgentActivity` 收到 `completed` 或 `interrupted` 时调用 `releaseBackgroundAgent(agentThread)`；
  - 通道 2（子线程结束）：子线程触发 `turn/completed`（`threadItem/started` 分支）时调用 `releaseBackgroundAgent(thread)`；
  - 幂等保护：双通道通知先后到达时只减记一次，彻底根治父回合内 `wait_agent` 消费完毕时 `bgAlive` 残留导致的假阳性死锁。

### 3. RaceManager 角色回合后台挂起绝对超时与初审重启恢复（`src/main/race/RaceManager.ts`）

- **角色回合挂起 15 分钟绝对超时机制**：
  - `awaitingBgDrain` 由 `Set<string>` 改造为 `Map<string, NodeJS.Timeout>`；
  - 当回合因 `backgroundPending === true` 挂起时，通过 `markBgDrain` 启动一张 `BG_DRAIN_MAX_WAIT_MS = 15 * 60_000`（15 分钟）的绝对超时定时器；
  - 超时若 drain 信号始终未到，强制按当前已有的 transcript 和累计用量结算交卷（`cb('end_turn', acc, undefined, settleCost())`），赛马永不挂死；
  - 正常 drain 信号到达（无挂起回合收尾）或会话订阅注销时，调用 `unmarkBgDrain` 即刻清理定时器，防悬挂误火。
- **角色交卷费用精确估算**：
  - 结算时调用 `estimateTurnCostUsd`：按当前模型从费率表（`findPricing` + `pricingTable`）匹配费率，调用 `estimateRowCostUsd` 计算真实 `costUsd` 并随 `onTurnEnded` 上报。
- **AI 初审在飞重启恢复（`loadPersisted`）**：
  - 精确定义 `preJudgeInflight` 状态：`g.stage === 'judging' && g.preJudgeMode && g.preJudgeMode !== 'off' && !g.adopt && !g.preJudgeRecommendation && !g.preJudgeSettled`；
  - 进程重启时，将 `preJudgeInflight` 明确标记为 `interrupted: true`（而非误归入 `waitingUser`）；
  - 赛马视图恢复时，`resume` 编排管线重新触发 `runPreJudge`，自动自愈初审评审链。

---

## 三、研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【多引擎切换与用量归属契约】与【引擎进程销毁与热重启串行等死透契约】对应章节增补沉淀两项核心架构契约：

> **赛马角色会话消耗展示层归并契约**：赛马角色会话不入侧栏，其消耗在会话顶栏用量面板（`sessionUsageCost`）中作为宿主对话展示层口径归并（`race: { sessions, calls, input, output, cached, costUsd }`），面板总额与模型分布含赛马且拆行展示「其中赛马」；全局用量统计（`usageStats`）仍按各角色会话台账独立聚合，绝不双计；角色会话自身（`meta.raceId`）严禁递归归并。

> **后台挂起账本终结减记与绝对超时契约**：引擎后台任务挂起账本（如 CodexAdapter `bgAlive`）在启动嗅探后，必须在观测到子代理终态（completed/interrupted/turn_completed）时即刻终结减记，严禁仅依赖起跑清零导致父回合内消费完成时发生假阳性无限挂起；编排层（RaceManager `awaitingBgDrain`）后台挂起等待必须挂载绝对超时定时器（15 分钟），超时强制按已有产物交卷兜底防死锁；进程重启时判定初审在飞（`preJudgeInflight`）必须作为中断恢复以重启评审链。

---

## 四、自动化测试与验证

1. **Codex 后台子代理挂起账本测试（`src/main/engine/codex/CodexAdapter.test.ts`）**：
   - 验证子代理在父回合内跑完（`wait_agent` 消费）场景：终结减记成功，父回合收尾不再挂起（PASS）；
   - 验证 `SubAgentActivity(completed)` 与子线程 `turn/completed` 双到时幂等减记一次（PASS）。
2. **SessionManager 赛马用量归并测试（`src/main/engine/SessionManager.checkpoint.test.ts`）**：
   - 验证宿主归并赛马角色会话消耗：`race` 字段细分、calls/tokens 正确并入、角色自身不递归归并、全局台账不双计（PASS）。
3. **移动端会话用量抽屉测试（`mobile/src/components/SessionUsageSheet.test.tsx`）**：
   - 验证补齐 `cost.race` 字段后，抽屉正常渲染且赛马拆分行正确展示（PASS）。
4. **全工程类型检查**：
   - 执行 `npm run typecheck`，node 与 web 双配置零错误通过。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
