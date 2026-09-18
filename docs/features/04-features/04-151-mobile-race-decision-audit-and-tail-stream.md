# 4.151 移动端赛马决策审计与产物审阅全闭环 · 人工放行二段确认 · 选手剔除重试与初审采纳 · 泳道直播按需快轮询与 tail 截断

> 对应更新：2026-09-11 追加 · 归属模块：移动端 / 大模型赛马 / 远程控制与状态机 · 涉及端：移动端 PWA / 手机浏览器 / 桌面端主进程 · 模块编号：§4.151

## 一、背景与用户痛点

在 CyberSlots（赛博老虎机）多引擎桌面客户端向手机端（PWA / 移动 Web）投影大模型赛马（§4.20 / §4.144 / §4.146）的全链路能力演进中，发令后的控制闭环与长回合监控存在深层次的断层与体验缺陷：

1. **审计未通过与修复失败流程卡死，无法人工放行交付**：
   - 桌面端在执行者修复轮数耗尽或审计员判定 FAIL 时，支持查看缺陷清单与审计全文，并提供「人工放行交付（`raceOverrideAudit`）」通道，允许用户在确认部分未满足项属于无法通过静态 diff 验证的 UI 表现或已知次要问题时，保留当前成果结束赛马；
   - 移动端此前完全缺失审计卡（`RaceAuditCard`）与放行 RPC，审计未通过时仅在头部展示失败或停滞，手机端用户无法干预，形成闭环死锁。
2. **选手管控（剔除与重试）在移动端缺失**：
   - 桌面端支持在规划（planning）、反驳（rebuttal）或裁判阶段采纳前，剔除（eliminate）明显劣质的选手（在场选手 $>2$ 条保底铁规），或对因网络超时/异常退出的选手执行单路白纸重跑（retry）；
   - 移动端泳道卡片此前仅承载纯只读状态与活动摘要，缺乏交互控制入口，遇到单模型异常停摆时只能整场作废。
3. **AI 初审推荐到达后无法在手机端落地与采纳**：
   - AI 初审（`preJudgeMode !== 'off'`）完成后，桌面端在裁判卡头部弹出推荐策略横幅、核心理由与一键采纳/忽略操作；
   - 移动端此前在初审完成后等待卡直接消失，用户不仅看不到初审推荐的具体决策依据与全文理由，还必须在 6 种策略按钮中手动查找对比，无法一键采纳。
4. **全流程用量与阶段成本黑盒**：
   - 完赛后移动端缺乏与桌面端同口径的各阶段（规划/反驳/裁判/执行/修复/审计）用时、上下行 Token 与 USD 名义费用统计（`RaceStatsCard`），无法即时评估多模型赛马消耗。
5. **长回合泳道直播永远停留在开头（tail 消息截断遗漏）与 150ms 延迟下的流式选型**：
   - 用户在连接延迟降至 150ms 以内后，提出能否做 6 路选手会话逐 Token 实时推流；
   - **架构评估**：赛马作为并发 6+ 路后台角色的监控型看板，全量开启逐 token 泛洪推流将对个人 WebSocket 链路产生极大消息吞吐冲击与手机渲染负担；
   - **致命设计遗漏**：更关键的是既有 `race.messages` RPC 仅支持从头部 `offset` 分页。在长回合超过 120 条消息的实际场景中，手机端打开泳道直播 Sheet 永远只能获取到会话开头的 120 条历史，后续几十轮甚至上百条最新输出由于未传 `tail` 参数被直接截断在视野之外，形成严重的「信息停滞假死」假象。

---

## 二、核心架构与分层落地

针对上述痛点，本轮完成了主进程远程投影扩展、5 大决策控制 RPC、移动端审计与决策闭环卡片、选手两段式防误触操作、产物全屏抽屉以及泳道直播按需快轮询与 tail 截断机制的系统性升级：

```
                    ┌─────────────────────────────────────────────────────────────┐
                    │                      桌面端主进程                           │
                    │   RaceManager / RaceOrchestrator 编排器 (最终状态权威)      │
                    └──────────────────────────────┬──────────────────────────────┘
                                                   │
                ┌──────────────────────────────────┴──────────────────────────────────┐
                ▼                                                                     ▼
   【投影扩展 (raceProjection.ts)】                                   【5 大控制 RPC (rpcHandler.ts)】
   - audit: { passed, issues, hasBody }                               - race.overrideAudit (人工放行交付)
   - auditOverridden: boolean                                         - race.eliminateRacer (在场>2 剔除)
   - stats: Record<stage, { durationMs, tokens, cost }>               - race.retryRacer (单路当前阶段重试)
   - preJudgeRecommendation: { strategy, summary }                    - race.acceptPreJudge (采纳初审)
   - maxRepairRounds: number                                          - race.dismissPreJudge (忽略初审)
                │                                                     - race.messages: tail: true 截断
                └──────────────────────────────────┬──────────────────────────────────┘
                                                   │ WebSocket (JSON-RPC 2.0)
                                                   ▼
┌─────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│                                             移动端 PWA / Web                                            │
│                                                                                                         │
│   ┌────────────────────────┐  ┌────────────────────────┐  ┌─────────────────────────────────────────┐   │
│   │ 审计卡 RaceAuditCard   │  │ 决策卡 RaceDecision    │  │ 泳道操作与直播 (RacePage.tsx)           │   │
│   │ - 审计中/通过/放行三态 │  │ - 初审推荐横幅 (⚡)    │  │ - ✂ 剔除 (3s 武装自动复位防误触)        │   │
│   │ - 缺陷清单 (前 5 条)   │  │ - 一行理由 + 详情抽屉  │  │ - ↻ 单路重跑 (停摆且产物缺失)           │   │
│   │ - 人工放行二段确认红钮 │  │ - 一键采纳 / 忽略按钮  │  │ - 2s 按需快轮询 (Sheet 开启时启动)      │   │
│   │ - 修复中「第 n/N 轮」  │  │ - 推荐到达自动选中策略 │  │ - tail: true 最新消息 + 贴底跟随守卫    │   │
│   └────────────────────────┘  └────────────────────────┘  └─────────────────────────────────────────┘   │
│                                                                                                         │
│   ┌────────────────────────────────────────────────────┐  ┌─────────────────────────────────────────┐   │
│   │ 产物全文抽屉 RaceArtifactSheet                     │  │ 统计卡 RaceStatsCard                    │   │
│   │ - 规划/反驳/方案/审计报告/初审理由 Markdown 渲染   │  │ - 总计行 + 6 阶段耗时/Tokens/名义费用   │   │
│   └────────────────────────────────────────────────────┘  └─────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 1. 主进程远程协议与投影层扩展（`raceProjection.ts` + `rpcHandler.ts` + `src/shared/remote.ts`）

- **数据类型定义扩展（`src/shared/remote.ts`）**：
  - `RemoteRaceGroup` 补充审计摘要与控制字段：
    ```ts
    audit?: { passed: boolean; issues?: string[]; hasBody: boolean } | null;
    auditOverridden?: boolean;
    stats?: Record<string, { durationMs: number; inputTokens: number; outputTokens: number; costUsd: number }>;
    preJudgeRecommendation?: { strategy: RemoteRaceAdoptStrategy; summary: string } | null;
    maxRepairRounds?: number;
    ```
  - `RemoteRaceArtifactKind` 产物类型扩充支持 `'audit'`（审计报告全文）与 `'preJudgeDetail'`（初审推荐详细理由）。
- **投影映射落地（`src/main/remote/raceProjection.ts`）**：
  - `toRemoteRaceGroup` 函数抽取并映射 `group.audit` 状态、`group.auditOverridden` 放行标记、各阶段 `group.stats` 台账以及初审推荐摘要，随 `race.get` 与 `race.list` 统一推送。
- **5 大控制 RPC 接口（`src/main/remote/rpcHandler.ts`）**：
  - `race.overrideAudit`：校验 `group.stage !== 'done'` 且存在未通过审计且未交付，调用 `race.overrideAudit(group.id)` 叫停审计与修复，保留当前工作树交付收官；
  - `race.eliminateRacer`：校验阶段处于规划、反驳或裁判未采纳期，且有效选手（未剔除角色）数量 $>2$（编排器硬性底线），调用 `race.eliminateRacer(group.id, role)`；
  - `race.retryRacer`：校验处于规划或反驳阶段，清除该选手本阶段历史白纸重跑，调用 `race.retryRacer(group.id, role)`；
  - `race.acceptPreJudge`：校验裁判阶段且推荐存在且未采纳，调用 `race.acceptPreJudge(group.id)` 自动采纳推荐策略；
  - `race.dismissPreJudge`：调用 `race.dismissPreJudge(group.id)` 忽略推荐；
  - **RPC 层状态门禁**：在 RPC 入口前置校验状态窗口，不满足条件时抛出标准化错误 `RemoteError(4009, 'race_invalid_state')`，手机端据此给出精准 Toast 提示，编排器作为底层安全最终防线。
- **`race.messages` tail 模式支持**：
  - 改造消息读取逻辑：
    ```ts
    if (params.tail === true) {
      return { total: all.length, items: toRemoteMessages(all.slice(-limit)) };
    }
    return { total: all.length, items: toRemoteMessages(all.slice(offset, offset + limit)) };
    ```
  - 解决超过 120 条的长回合在手机端无法获取最新动态的缺陷。

### 2. 移动端决策与审计闭环组件（`RaceAuditCard.tsx` + `RaceDecisionCard.tsx`）

- **审计卡 `RaceAuditCard.tsx`**：
  - **三态呈现**：
    1. 审计进行中：呈现 `BrandSpinner`（绑定 `var(--accent)`）与 `.activity-text` 流光，标明当前处于初次审计或「第 n/N 轮修复后审计」；
    2. 审计通过：以浅绿/中性紧凑圆角行标明「✓ 验收审计已通过」，不侵占视口空间；
    3. 审计未通过：红底轻微警示背景，列出前 5 项关键 issues，提供「查看完整审计报告」入口（联动 `RaceArtifactSheet`）；
  - **人工放行二段确认安全机制**：
    - 点击「人工放行交付」按钮后，进入 3s 武装倒计时（`armed === true`），按钮文案变为「确认放行交付？」并附带红底强调；
    - 挂载 `window.setTimeout`，3 秒内无二次点击自动复位为安全初始态，杜绝小屏误触导致提前结单；二次确认触发 `overrideRaceAudit`。
- **裁判决策卡升级 `RaceDecisionCard.tsx`**：
  - **⚡ 初审推荐横幅**：当存在 `race.preJudgeRecommendation` 且尚未做出采纳决定时，在决策卡顶部挂载金色推荐卡片；
  - **展示与联动**：展示推荐采纳策略标签（如 `adoptA` / `preferB`）与一行核心评语；点击「详情」呼出产物抽屉阅读 AI 初审生成的完整论证细节；
  - **快捷操作**：点击「采纳」直接提交推荐策略；点击「忽略」将横幅淡出收起，恢复纯人工策略选择器；初审结果到达时自动预选该推荐项。

### 3. 选手管控与全流程成本统计（`RacePage.tsx` + `RaceStatsCard.tsx`）

- **泳道卡操作栏重构（`RacePage.tsx`）**：
  - 外层容器解耦，将卡片交互与操作按钮分流，杜绝 `<button>` 嵌套语法错误；
  - **✂ 剔除选手按钮（`EliminateLaneButton`）**：仅在规划/反驳或裁判未采纳期且有效选手 $>2$ 时浮现；同样采用 3s 武装倒计时二段确认机制，点按两次方执行剔除；
  - **↻ 重试选手按钮**：当处于规划/反驳阶段、当前阶段产物缺失且该选手会话处于 `stopped` 或 `error` 时露出，支持单路快速自愈。
- **用量与费用统计卡 `RaceStatsCard.tsx`**：
  - 独立结构化表格展示：规划、反驳、裁判、执行、修复、审计各阶段用时（`formatDuration`）、输入输出 Token 总量与预估 USD 名义费用；
  - 表头与数值一律声明 `whitespace-nowrap tabular-nums`，杜绝时间与金额数字折行；
  - Kimi 等按次计费或未返回 token 的引擎清晰标注说明，与桌面端口径保持一致。
- **完赛横幅状态收敛**：
  - 赛马结束且 `race.auditOverridden === true` 时，横幅文案自动分流切换为「🏁 人工放行已交付」，并渲染金色高亮状态。

### 4. 泳道直播按需快轮询与 tail 贴底跟随体系（`RacePage.tsx`）

- **流式策略权衡与按需快轮询（On-demand Fast Polling）**：
  - 经过针对 150ms 延迟环境的实测分析，放弃开销极大的 6 路逐 token 泛洪推流，确立按需快轮询架构；
  - 仅在用户主动点击某个角色泳道、呼出该角色的直播抽屉（`laneRole !== null`）时，启动 2000ms 定时器增量拉取该角色消息；关闭抽屉立即销毁定时器，零多余网络与算力消耗；
  - 赛马详情页打开期间，将赛马总体投影的轮询兜底频率由 5s 提速至 2500ms（与 `race.updated` 推送双通道保鲜）。
- **`tail: true` 最新截断抓取**：
  - 移动端在 `loadRaceMessages(raceId, laneRole, { tail: true })` 中显式指定 `tail` 参数，服务端切片返回末尾 120 条，彻底终结长回合只能看开头的缺陷。
- **触控距离守卫与贴底自适应（Sticky Scroll Guard）**：
  - 消息增量更新时，若用户视口位于底部，自动平滑贴底跟随；
  - 监听滚动容器 `onScroll` 事件：通过 `scrollHeight - scrollTop - clientHeight` 实时测量距底距离；
  - 当用户主动向上划动翻看历史（距底 $>40\text{px}$）时，立即解除自动贴底标记（`userScrolledUp = true`），防止用户阅读历史时被新消息强拽回视口底部；
  - 用户重新滑回底部（$\le 40\text{px}$）时，自动恢复贴底跟随，兼顾实时监控与历史阅读。


### 5. 移动端赛马产物审阅四态状态机与本地摘要降级重试闭环（`RaceArtifactSheet.tsx` / `RacePage.tsx`，2026-09-17 收口，契约 181）

- **暂无内容误导与痛点根因**：
  - 用户在移动端赛马完赛或审计阶段点击查看「审计报告」时反馈：页面直接呈现「暂无内容」（Empty State），误以为审计员未生成任何报告；
  - **根因深度排查**：
    1. **二态判定逻辑缺陷**：旧版仅依赖 `text ? <正文> : <暂无内容>`，当 `fetchArtifact` 遭遇网络错误返回 `false` 时，`text` 保持 `undefined` 被粗暴判定为「暂无内容」；空正文（`text === ''`）更是导致永久转圈；
    2. **本地摘要被丢弃**：移动端本地 `race.audit` 快照已具备结构化结论（`passed` 与 `issues` 列表），但拉取正文失败后全部丢失，未向用户展示任何已知信息；
    3. **重试通道缺失与竞态穿透**：无任何失败重试按钮；且缺少请求序号守卫，快速切角色或多次点击重试时旧请求响应会覆盖新结果。
- **严谨四态状态机与请求序号守卫（`RaceArtifactSheet.tsx`）**：
  - 重构状态机，精准分流四态：
    1. **正文展示态（text 有值）**：正常 Markdown 排版渲染全文；
    2. **加载失败态（failed && !cachedText）**：
       - 若持有 `fallbackText`（本地摘要）：立即展示本地摘要 Markdown，并在顶部挂载纤细提示条「正文加载失败，当前显示摘要」及行内「重试」按钮；
       - 若无摘要：居中展示 `CircleAlert` 错误图标、「加载失败」提示与全宽「重试」主按钮；
       - 若此前已有 `cachedText`：在后台刷新失败时保留既有正文，不回退白屏；
    3. **真正空态（loaded && !failed && !text）**：仅在接口明确返回空内容且本地无摘要时展示「暂无内容」；
    4. **加载中态（!loaded && !failed）**：居中渲染 14px `BrandSpinner` 脉冲动效。
  - 挂载 `reqSeqRef` 请求序号递增守卫与卸载标记，迟到或已注销的请求一律丢弃，杜绝时序竞态。
- **本地摘要多语言规范化（`RacePage.tsx` & i18n）**：
  - 彻底清理原主进程中硬编码合成的中文摘要，改为由前端基于 `race.audit` 与当前语言环境动态组装（`artifactFallbackText`）；
  - 新增 `raceAuditSummaryTitle`、`raceAuditSummaryVerdict`、`raceAuditSummaryPassed`、`raceAuditSummaryFailed`、`raceAuditSummaryNoIssues` 及 `raceArtifactLoadFailed` 6 个 i18n 词条，完整覆盖通过、未通过、未通过但无具体 issues 等全分支。
- **服务端权威判空与接口收口（`rpcHandler.ts` / `raceProjection.ts`）**：
  - 主进程 `race.artifact` RPC 仅回传原始正文全文，判空统一以 `body?.trim()` 为准；`raceProjection.ts` 的 `hasBody` 判定同步对齐，消除前后端口径撕裂。
---

## 三、研发与设计契约（`AGENTS.md` 沉淀）

本轮落地沉淀为 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 74 条硬性契约：

> 74. **移动端赛马决策闭环、人工放行二段确认与按需快轮询贴底契约（强制）**：移动端赛马全链路操作（采纳/批注/定稿/剔除/重试/放行）必须在 RPC 层与编排器同构状态门槛（不满足回 4009）；审计未通过人工放行（`RaceAuditCard`）与选手剔除（`EliminateLaneButton`）属于破坏性/交付级关键动作，必须采用 3s 武装自动复位的二段确认交互防误触；角色会话消息拉取（`race.messages`）在长回合场景必须支持末尾切片模式（`tail: true`，取末尾 limit 条），严禁仅从头部 offset 分页导致永远看不到最新输出；lane 直播抽屉打开期间对该角色消息执行 2s 按需快轮询并在关闭时立即停止，页面开起期间赛马投影轮询提速至 2.5s；直播抽屉必须挂载触控距离守卫：内容增加自动平滑贴底，用户主动向上翻看历史（距底 $>40\text{px}$）即刻解除跟随防强行拽回，滚动回到底部（$\le 40\text{px}$）自动恢复贴底。

> 181. **移动端赛马产物审阅四态状态机与本地摘要降级重试契约（强制）**：移动端赛马产物抽屉（`RaceArtifactSheet`）查看审计报告等产物全文时，必须严格维护四态状态机（正文 / 失败 / 真正空态 / 加载中），严禁把拉取失败或空正文误判为「暂无内容」空态；网络拉取失败时若持有本地快照摘要（如 `race.audit` 结论与 issues），必须首帧展示本地摘要并保留失败警告横幅与重试入口；正文请求必须挂载请求序号守卫防御时序竞态；主进程严禁下发硬编码合成的中文摘要，判空口径以 `body?.trim()` 为权威真源。

---

## 四、改动文件清单

| 层次 | 路径 | 核心改动说明 |
|---|---|---|
| **共享协议** | `src/shared/remote.ts` | `RemoteRaceGroup` 扩展 `audit` / `stats` / `preJudgeRecommendation` 等字段，产物类型补齐 `audit` 与 `preJudgeDetail` |
| **主进程** | `src/main/remote/raceProjection.ts` | 投影逻辑补齐审计状态、放行标记、分阶段台账与初审摘要 |
| **主进程** | `src/main/remote/rpcHandler.ts` | 新增 `overrideAudit` / `eliminateRacer` / `retryRacer` / `acceptPreJudge` / `dismissPreJudge` 5 个 RPC；`race.messages` 接入 `tail: true` 切片支持 |
| **移动端协议** | `mobile/src/rpc/protocol.ts` | 补充新 RPC 签名与 `tail` 参数支持 |
| **移动端状态** | `mobile/src/store/remoteStore.ts` | 接入 5 大新 action，`loadRaceMessages` 支持 options 透传 |
| **移动端组件** | `mobile/src/components/RaceAuditCard.tsx` | 新建审计卡组件：审计中流光、未通过 issues 列表、3s 武装人工放行二段确认红钮 |
| **移动端组件** | `mobile/src/components/RaceStatsCard.tsx` | 新建赛马用量与耗时统计卡组件：总计行 + 6 阶段耗时/Tokens/名义费用表格 |
| **移动端组件** | `mobile/src/components/RaceDecisionCard.tsx` | 决策卡集成初审推荐横幅（⚡）、一行理由、采纳与忽略按钮，初审到达自动预选 |
| `mobile/src/components/RaceArtifactSheet.tsx` | 产物全屏查看抽屉：重构为严谨四态状态机（正文/失败/空态/加载中），请求序号守卫防御竞态，支持本地摘要首帧展示、失败横幅降级与就地重试 |
| `src/main/remote/rpcHandler.raceArtifact.test.ts` | 新增主进程产物 RPC 契约测试：覆盖方案、审计报告正文拉取、空白文本归一化与不存在产物合法错误处理（5/5 PASS） |
| `mobile/src/components/RaceArtifactSheet.test.tsx` | 产物抽屉组件测试：覆盖四态流转、本地摘要首帧呈现、失败横幅重试、空正文空态判定与时序竞态拦截（8/8 PASS） |
| **移动端页面** | `mobile/src/pages/RacePage.tsx` | 泳道头部集成 3s 武装剔除与单路重试；直播抽屉 2s 快轮询 + tail 截断 + 贴底跟随守卫；页面轮询提速至 2.5s；人工放行完赛横幅 |
| **国际化** | `mobile/src/i18n/zh.ts` / `en.ts` / `types.ts` | 补齐审计、放行、剔除、重试、初审采纳与统计卡双语词条 |
| **测试** | `mobile/src/store/remoteStore.raceFire.test.ts` | 新增 5 大控制 action 与 tail 消息拉取单元测试 |

---

## 五、自动化测试与多端验证

1. **移动端 Store 控制 Action 单元测试（`remoteStore.raceFire.test.ts`）**：
   - 验证 `overrideRaceAudit` 正确发起 `race.overrideAudit` 并就地更新 store 状态；
   - 验证 `eliminateRacer` 正确向服务端传递 `raceId` 与 `role`；
   - 验证 `retryRacer` 成功触发当前阶段选手重跑；
   - 验证 `acceptPreJudge` 与 `dismissPreJudge` 状态流转无误；
   - 验证 `loadRaceMessages` 携带 `{ tail: true }` 时参数正确序列化传递至 RPC 客户端。
2. **全量回归测试**：
   - 移动端单测全量执行：`npx vitest run mobile/src`，**32 个测试套件，141 项测试全量 PASS**；
   - 桌面端主进程类型检查：`npm run typecheck:node` 零错误通过；
   - 移动端静态编译：`cd mobile && npx vite build` 产物构建成功（dist/assets 编译无警告）；
   - 前端代码规范与 Hooks 守卫校验：`scripts/hooks-guard.mjs` 校验 191 个文件通过。

3. **产物审阅四态状态机与本地摘要重试全链路验证（2026-09-17 收口）**：
   - `npx vitest run mobile/src/components/RaceArtifactSheet.test.tsx mobile/src/pages/RacePage.test.tsx src/main/remote/rpcHandler.raceArtifact.test.ts src/main/remote/raceProjection.test.ts`，31 项测试全部绿标通过（31/31 PASS）；
   - 全量 23 个赛马测试套件 133 项用例 100% 绿灯；
   - `npm run typecheck`（Node + Web 双配置 + 486 个 hooks-guard 静态守卫）零错误；
   - `npm run build:mobile` PWA 生产构建成功，确认编译产物包含新国际化词条与四态逻辑。
---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
