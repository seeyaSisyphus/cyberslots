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
  - `race.overrideAudit`：门卫按**终局性质**判（2026-09-26 修订，原为 `group.stage !== 'done'`）—— 存在未通过审计且未交付，且 `raceOutcome(group)` 为 `undefined`（进行中的回环窗口）或 `'undelivered'`（修复预算耗尽未交付）时放行，「用户中止」（`aborted`）一律拒绝（否则中止场次会冒出放行按钮、一按就把「我自己停的」标成「已交付（人工放行）」），调用 `race.overrideAudit(group.id)` 叫停审计与修复，保留当前工作树交付收官；**该门卫必须与编排器 `RaceOrchestrator.overrideAudit` 同批同口径**，否则会出现「桌面能放行、手机报 `race_invalid_state`」；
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

### 6. 移动端赛马审计卡问题条目行内 Markdown 渲染与产物抽屉顶部间距收口（`RaceAuditCard.tsx` / `RaceArtifactSheet.tsx` / `MdBody.tsx` / `index.css`，2026-09-28 收口，契约 255）

- **背景与痛点**：
  1. 用户实测移动端赛马在审计阶段查看审计卡时反馈：审计未通过的问题条目中包含大量裸反引号与星号（如 `` `QuestionPin.tsx` 的 `onJump` 改为必填 ``、`全量 grep **零命中**`），未按 markdown 渲染；而点击「查看报告」弹出的抽屉中走 ReactMarkdown 渲染却完全正常，两端视觉呈现产生强烈割裂感；
  2. 点击「查看报告」进入产物抽屉后，正文首行「审计结论」二级标题与顶部灰色水平分割线完全贴合，没有任何上部留白，视觉局促感强烈。
- **根因分析（功能设计遗漏 / 样式边界遗漏收口）**：
  1. **审计问题条目未走行内 Markdown 管线** —— `RaceAuditCard.tsx` 将 `audit.issues` 数组项直接作为纯文本插值渲染（`· {issue}`）。审计问题条目是编排器从审计正文列表项提取的文字片段，自然带有代码反引号、强调星号与路径等 markdown 语法标记；纯文本直出直接破坏了原本的语法解析，导致裸标记暴露。
  2. **缺少轻量级行内 Markdown 渲染件** —— 移动端此前只有 `MdBody.tsx` 的 `Md` 组件，而 `Md` 外层固定包裹 `.md-body`（声明 `font-size: 14.5px; line-height: 1.78; color: ...`）且内部 `<p>` 默认具备 `margin: 0.7em 0`；若将 `Md` 直接套用于紧凑的单行条目，会导致单行摘要被强制膨胀为 14.5px 正文段落，破坏父级的 11.5px / `text-ink-soft` 字阶分层与紧凑行距。
  3. **产物抽屉首元素 margin-top 清零引发贴边** —— 全局移动端样式中声明了 `.md-body > :first-child { margin-top: 0 !important; }`，旨在消除气泡正文首行顶部的多余外边距；但 `RaceArtifactSheet.tsx` 的滚动容器仅声明了 `px-4 pb-4`（**完全没有顶部内边距**）；当正文以 `<h2>` 等标题开头时，标题自身的外边距被强制清零，导致文字顶缘直接撞在 `border-b` 分割线上（实测间隙为 0px）。
- **具体落地方案**：
  1. **`MdBody.tsx` 提取并导出 `MdInline` 行内渲染管线**：
     - 与 `Md` 共用同一套 remark/rehype 插件配置（`defaultRemarkPlugins`、`defaultRehypePlugins`、`markdownUrlTransform`）、围栏作用域（`MdFenceScope`）、代码分流（`MdCodeChip`）与本地文件链接处理（`MobileMdLink`），保障全端语法解析能力 100% 同构；
     - 覆写段落 `<p>` 为 React Fragment（`p: ({ children }) => <>{children}</>`），消除块级段落自带的上下外边距；
     - 外层挂载 `className="md-body md-inline"`：利用 `.md-body` 完整复用行内代码胶囊（`.md-body code`）、代码块与链接样式，杜绝重复手写 CSS。
  2. **`mobile/src/styles/index.css` 新增 `.md-inline` 样式覆盖**：
     - 紧随 `.md-body` 规则之后声明 `.md-inline { font-size: inherit; line-height: inherit; color: inherit; }`；
     - 同权重选择器依靠样式表后置顺序胜出，将段落级字号、行高与墨色完整让位给调用方父容器，使条目文本完美继承外部声明的 `text-[11.5px] leading-relaxed text-ink-soft`。
  3. **`RaceAuditCard.tsx` 条目排版与项目符号解耦**：
     - 问题条目接入 `<MdInline text={issue} />`，彻底消除反引号与星号裸露；
     - 条目行改为 `flex items-start gap-1`，将项目符号 `·` 抽离为独立的 `<span className="shrink-0 select-none">·</span>` 占位，避免长条目多行折行时第二行顶格对齐造成的视觉错位。
  4. **`RaceArtifactSheet.tsx` 滚动容器补齐 `pt-3` 顶部内边距**：
     - 滚动区类名由 `px-4 pb-4` 修正为 `px-4 pt-3 pb-4`，保证首元素无论是标题还是普通段落，距离顶部分割线均有 12px 的标准呼吸留白；
     - 挂载 `data-testid="race-artifact-scroll"` 供自动化回归锁定。

### 7. 移动端赛马卡型号名自适应收缩与多余省略号根除（`RacePage.tsx`，2026-09-28 收口，契约 257）

- **背景与痛点**：
  - 用户实测移动端赛马并在详情页查看参赛选手卡片时截图反馈：「手机赛马红圈处这还有空间，不需要省略号吧？」（截图中选手 A 显示为 `wb:deepseek-v4.1-f…`，其右侧至右对齐的「进行中」状态文字之间存在超过 $100\text{px}$ 的大面积可见空白区域，但型号名却被提前粗暴打上了省略号）。
- **根因分析（功能设计遗漏 / 宽度分配契约收口）**：
  - **死板的硬编码宽度上限（`max-w-[120px]`）** —— 早期为了防止极端长型号名撑破行，在 `RacePage.tsx` 的选手卡（`racerRoles`）与实施角色卡（`executionRoles`）首行中对型号名 span 声明了 `truncate text-[10.5px] font-mono text-ink-faint max-w-[120px]`；
  - **空闲空间浪费与假省略** —— 在标准移动设备（如 iPhone 14 / $390\text{px}$ 视口、内容区 $\sim 340\text{px}$）下，首行仅包含 24px 引擎圆片、45px 选手名与 32px 状态文字，型号名本有超过 $210\text{px}$ 的充裕展开空间；`wb:deepseek-v4.1-flash`（23 字符，自然宽度约 $127\text{px}$）仅因超出 $120\text{px}$ 便被强制截断为 18 字符加省略号（`wb:deepseek-v4.1-f…`），而右侧白白空出了 $101.83\text{px}$ 的无效间隙，给用户造成强烈的界面残破与信息遮蔽感；
  - **收缩弹性链条缺失** —— 首行其余兄弟元素未显式锁定 `shrink-0`，若直接移除上限，极窄视口下会导致角色名（「选手 A」）或状态文字（「进行中」）被错误挤压折行。
- **具体落地方案**：
  - **移除硬编码 `max-w-[120px]`，换用 `min-w-0 truncate`**：型号名 span 类名调整为 `min-w-0 truncate text-[10.5px] font-mono text-ink-faint`；在空间充裕时按自然内容宽度（flex-basis auto）完整舒展展开，彻底根除假省略号；在空间不足时依靠 `min-w-0` 放行自然 flex 收缩并由 `truncate` 优雅呈现省略号。
  - **同排兄弟项全量挂载 `shrink-0` 弹性保护**：
    1. 角色名标签（`t(ROLE_KEYS[role])`）声明 `shrink-0 text-[13px] font-semibold`，杜绝「选手 A」字形被压缩折行；
    2. 采纳胜出徽标（`raceWinnerBadge`）声明 `shrink-0 self-center rounded ...`，杜绝「已采纳」徽标变形；
    3. 右侧状态文字（`statusText`）声明 `ml-auto shrink-0 self-center whitespace-nowrap text-[10.5px]`，确保「进行中」、「已冲线 🏁」等状态始终单行居右对齐，绝不被压成多行；
    4. 剔除（`EliminateLaneButton`）与重试（`RetryLaneButton`）按钮已自带 `shrink-0`，整行弹性收缩预算由型号名 $100\%$ 独占吸收。
  - **双位置对齐同步**：参赛选手区（`racerRoles`）与裁决实施区（`executionRoles`）两处完全一致收口。

### 8. 移动端审计卡「查看报告」重复入口收敛为卡头右上角单一真源（`RaceAuditCard.tsx`，2026-11-18 收口）

- **背景与痛点**：
  - 用户截图手机端赛马「🛡 独立审计」卡（审计未通过 20 项）指出：卡头右上角已有一枚「查看报告」，而「人工放行」按钮上方又出现一条蓝字「查看报告 →」，两处点开的是**同一份**审计报告抽屉，同屏出现两个长相与行为都一样的入口。
- **根因分析（功能设计遗漏 / 重复入口收口）**：
  - 审计卡早期把「issues 被硬截断到前 5 项」这件事交给「查看报告 →」承担 —— 即让「还有更多问题没列出来」的截断提示**复用了全文入口的文案与动作**，于是同一产物在同一张卡内被规划出两条跳转路径（卡头入口管全文、列表尾入口管「还有更多」），与全应用「卡内只露摘要、全文统一走单一入口」的既有心智不一致。
- **具体落地方案**：
  - **删除 issues 列表下方的「查看报告 →」按钮**（原条件 `audit.issues.length > 5 && audit.hasBody`），`RaceAuditCard.tsx` 内的审计报告入口只剩卡头右上角一枚（`audit?.hasBody` 时显示，触发 `onViewArtifact('audit', t('raceAuditReport'))` 打开 `RaceArtifactSheet` 全文抽屉）。
  - **issues 仍只列前 5 项**：看齐全部 20 条摘要与阅读完整正文都走这同一枚入口，不再为列表截断单独挂第二个跳转。
  - **不变项**：「人工放行」按钮及其 3s 武装二段确认、审计进行中整卡让位给「裁决与实施」区的审计角色卡、`race.auditOverridden` 提示行、审计通过态（`hasBody` 时同样只留卡头入口）一律原样保留。
- **验证**：
  - `mobile/src/components/RaceAuditCard.test.tsx` 新增 1 例：7 条 issues + `hasBody` 下断言卡片只渲染 1 枚「查看报告」、不再出现「查看报告 →」、「人工放行」仍在，点击命中 `onViewArtifact('audit', '审计报告')`；
  - 定向 `npx vitest run mobile/src/components/RaceAuditCard.test.tsx mobile/src/components/RaceArtifactSheet.test.tsx` → **2 文件 21 例全绿**；
  - `npm run typecheck:mobile` 与 `npm run typecheck:tests` 通过；按契约 417 **未跑全量**；真机 PWA **待用户实测**。
---

## 三、研发与设计契约（`AGENTS.md` 沉淀）

本轮落地沉淀为 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 74、181、255 与 257 条硬性契约：

> 74. **移动端赛马决策闭环、人工放行二段确认与按需快轮询贴底契约（强制）**：移动端赛马全链路操作（采纳/批注/定稿/剔除/重试/放行）必须在 RPC 层与编排器同构状态门槛（不满足回 4009）；审计未通过人工放行（`RaceAuditCard`）与选手剔除（`EliminateLaneButton`）属于破坏性/交付级关键动作，必须采用 3s 武装自动复位的二段确认交互防误触；角色会话消息拉取（`race.messages`）在长回合场景必须支持末尾切片模式（`tail: true`，取末尾 limit 条），严禁仅从头部 offset 分页导致永远看不到最新输出；lane 直播抽屉打开期间对该角色消息执行 2s 按需快轮询并在关闭时立即停止，页面开起期间赛马投影轮询提速至 2.5s；直播抽屉必须挂载触控距离守卫：内容增加自动平滑贴底，用户主动向上翻看历史（距底 $>40\text{px}$）即刻解除跟随防强行拽回，滚动回到底部（$\le 40\text{px}$）自动恢复贴底。

> 181. **移动端赛马产物审阅四态状态机与本地摘要降级重试契约（强制）**：移动端赛马产物抽屉（`RaceArtifactSheet`）查看审计报告等产物全文时，必须严格维护四态状态机（正文 / 失败 / 真正空态 / 加载中），严禁把拉取失败或空正文误判为「暂无内容」空态；网络拉取失败时若持有本地快照摘要（如 `race.audit` 结论与 issues），必须首帧展示本地摘要并保留失败警告横幅与重试入口；正文请求必须挂载请求序号守卫防御时序竞态；主进程严禁下发硬编码合成的中文摘要，判空口径以 `body?.trim()` 为权威真源。

> 255. **移动端赛马审计问题行内 Markdown 渲染与产物抽屉顶栏间距契约（强制）**：审计问题条目从审计正文列表项提取，常包含行内代码/加粗等 markdown 片段，界面呈现时严禁纯文本直出（导致用户看到裸反引号/星号，与「查看报告」抽屉渲染不一致）；必须通过行内 markdown 渲染组件（`MdBody.tsx` 的 `MdInline`）渲染，且必须通过 `.md-inline`（`font-size/line-height/color: inherit`）将整段正文排版（14.5px / 1.78 / 全量颜色）让位给调用方父级（11.5px / ink-soft），复用 `.md-body` 内部 `code` 胶囊与链接等子元素样式，列表项目符号（·）解耦为独立 `shrink-0` 槽位防折行缩进错位；产物全屏抽屉（`RaceArtifactSheet.tsx` 等模态抽屉）内部滚动容器必须提供顶部内边距（`pt-3`），严禁因 `.md-body > :first-child { margin-top: 0 !important }` 清零首元素（如 `<h2>` 标题）的外边距而导致标题紧贴顶栏分隔线。

> 257. **移动端赛马卡型号名自适应收缩与多余省略号根除契约（强制）**：移动端赛马卡（`RacePage.tsx` 的 racerRoles 与 executionRoles 角色卡首行）型号名严禁使用硬编码宽度上限（如 `max-w-[120px]` 导致右侧仍有大面积空闲时发生假截断与伪省略号）；必须采用 `min-w-0 truncate` 弹性收缩架构，自然展示完整型号名，仅在整行空间真正耗尽时才触发收缩截断；同排角色名（`shrink-0`）、状态文字（`ml-auto shrink-0 whitespace-nowrap`）及徽标必须一律声明 `shrink-0`，确保在极端窄屏或多按钮拥挤状态下，收缩压力 100% 由型号名独占吸收，状态与角色文字严禁被压折行。

## 四、改动文件清单

| 层次 | 路径 | 核心改动说明 |
|---|---|---|
| **共享协议** | `src/shared/remote.ts` | `RemoteRaceGroup` 扩展 `audit` / `stats` / `preJudgeRecommendation` 等字段，产物类型补齐 `audit` 与 `preJudgeDetail` |
| **主进程** | `src/main/remote/raceProjection.ts` | 投影逻辑补齐审计状态、放行标记、分阶段台账与初审摘要 |
| **主进程** | `src/main/remote/rpcHandler.ts` | 新增 `overrideAudit` / `eliminateRacer` / `retryRacer` / `acceptPreJudge` / `dismissPreJudge` 5 个 RPC；`race.messages` 接入 `tail: true` 切片支持 |
| **移动端协议** | `mobile/src/rpc/protocol.ts` | 补充新 RPC 签名与 `tail` 参数支持 |
| **移动端状态** | `mobile/src/store/remoteStore.ts` | 接入 5 大新 action，`loadRaceMessages` 支持 options 透传 |
| **移动端组件** | `mobile/src/components/RaceAuditCard.tsx` | 审计卡组件：问题条目接入 `MdInline` 行内 markdown 渲染并解耦独立项目符号槽位，消灭裸反引号/星号；审计中流光、3s 武装人工放行二段确认红钮 |
| **移动端组件** | `mobile/src/components/MdBody.tsx` | 新增导出 `MdInline` 单行 markdown 行内渲染件，段落降级 Fragment 消除块级上下边距，包裹 `.md-body.md-inline` |
| **移动端组件** | `mobile/src/components/RaceArtifactSheet.tsx` | 产物全屏查看抽屉：滚动区补齐 `pt-3` 消除首行「审计结论」标题与顶部分割线贴边；四态状态机、本地摘要首帧展示与失败重试 |
| **移动端样式** | `mobile/src/styles/index.css` | 新增 `.md-inline` 样式覆盖（排在 `.md-body` 之后，继承父级字号/行高/颜色），消除整段正文排版对单行摘要的膨胀污染 |
| **移动端组件** | `mobile/src/components/RaceStatsCard.tsx` | 新建赛马用量与耗时统计卡组件：总计行 + 6 阶段耗时/Tokens/名义费用表格 |
| **移动端组件** | `mobile/src/components/RaceDecisionCard.tsx` | 决策卡集成初审推荐横幅（⚡）、一行理由、采纳与忽略按钮，初审到达自动预选 |
| `src/main/remote/rpcHandler.raceArtifact.test.ts` | 新增主进程产物 RPC 契约测试：覆盖方案、审计报告正文拉取、空白文本归一化与不存在产物合法错误处理（5/5 PASS） |
| `mobile/src/components/RaceArtifactSheet.test.tsx` | 产物抽屉测试：覆盖四态流转、本地摘要呈现、失败重试、`pt-3` 顶部留白与标题贴线防护（11/11 PASS） |
| `mobile/src/components/RaceAuditCard.test.tsx` | 新增审计卡测试：覆盖行内代码胶囊化、加粗语法解析、独立项目符号槽位与通过态隐藏（4/4 PASS） |
| **移动端页面** | `mobile/src/pages/RacePage.tsx` | 泳道头部集成 3s 武装剔除与单路重试；直播抽屉 2s 快轮询 + tail 截断 + 贴底跟随守卫；页面轮询提速至 2.5s；人工放行完赛横幅；移除卡片首行型号名 `max-w-[120px]` 硬顶，同排项加挂 `shrink-0` 与 `whitespace-nowrap` 保障弹性自适应（契约 257） |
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

4. **审计卡行内 Markdown 渲染与抽屉顶部内边距收口验证（2026-09-28 收口）**：
   - 新增 `mobile/src/components/RaceAuditCard.test.tsx` 4 例，断言行内反引号与星号被正确解析为 `<code>` 与 `<strong>`，文本不再裸露 markdown 源码；
   - `RaceArtifactSheet.test.tsx` 补充滚动容器 `pt-3` 样式断言 1 例；
   - 定向套件执行：`npx vitest run mobile/src/components/RaceAuditCard.test.tsx mobile/src/components/RaceArtifactSheet.test.tsx mobile/src/pages/RacePage.test.tsx`，**28/28 PASS**；
   - 移动端组件与页面全量测试通过（`mobile/src/components` 572 项、`mobile/src/pages` 208 项全绿）；
   - 代码复用与界面静态守卫检查全绿：`node scripts/check-reuse.mjs` OK、`node scripts/ui-guard.mjs` OK、`node scripts/hooks-guard.mjs` OK。

5. **选手卡型号名宽度自适应与防假截断全链路实测（2026-09-28 收口，契约 257）**：
   - 编写真实组件树离屏渲染探针（`.dev/racepage-model-probe.cjs` + `.dev/racepage-probe.html`，Electron 离屏挂载真实 `RacePage` + 最新构建产物 CSS，视口 $390\text{px}$）：
     - **场景 1（用户截图同款）**：`wb:deepseek-v4.1-flash`（23 字符，自然宽度 $127\text{px} > 120\text{px}$）完整渲染无省略（`client=127`、`scroll=127`、`ellipsized=false`），右侧保留 $101.83\text{px}$ 自然留白；
     - **场景 2（超长兜底保护）**：40+ 字符超长型号名仍精准触发省略号保护且行未撑破（`client=221`、`scroll=312`、`ellipsized=true`），右侧与状态文字紧密对齐（间距仅为布局 `gap-2` 的 $8\text{px}$）；
     - **场景 3（中等长度基准）**：`deepseek-v4.1-flash`（$110\text{px}$）与短型号 `k3-256k`（$40\text{px}$）自然完整显示；
     - **场景 4（最挤极限行）**：同时挂载「已采纳」徽标 + 重试按钮 + 状态文字（6 项并存），行横向溢出严格为 $0\text{px}$；
     - **契约 203 可失败性反例自检（反向自检）**：把源码改回 `max-w-[120px]` 并重新构建，场景 1 即刻因“自然宽大于 120px 却打出省略号且右侧还剩 108.84px 空闲”精确报错转红，还原即绿，证实探针具备真实拦截判别力；
     - **离屏像素级核对**：输出实机截图 `.dev/racepage-shot.png`，视觉确认 `wb:deepseek-v4.1-flash` 完整无省略、右侧自然留白舒展；
   - 移动端全量测试执行：`npx vitest run mobile/src`，**157 个测试文件、905 项用例 100% 绿灯全部通过**（`RacePage.test.tsx` 13 项全部通过）；
   - 移动端类型检查：`npm run typecheck:mobile` 零错误通过；
   - 移动端静态编译新鲜度检查：`node scripts/mobile-guard.mjs` 确认产物为最新（FRESH）。
---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
