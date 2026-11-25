# 02 · 接缝契约（EngineAdapter + Facets + EngineEvent + 降级矩阵）

真源：`src/main/engine/EngineAdapter.ts`、`src/shared/engineCapabilities.ts` 与 `src/shared/engineEventOwnership.ts`（`EngineEvent` 三层联合）。

## 1. 一个机制优先记住：能力快照 = 声明可用 ∧ 实例实况

`SessionManager` 在建 adapter 后经 `@shared/engineCapabilities` 的 `projectSessionCapabilities` 与 `FACE_ADAPTER_MEMBER` 按 8 个快照位（`SNAPSHOT_BIT_FACE`）推导会话能力：

```
capabilities = { goal, steer, steerCancel, fork, compact, swarm, goalLiveEdit, tower }
// 每位 = (ENGINE_CAPABILITIES[engine][face].state !== 'unsupported') && !!adapter[member]
```

**新引擎只要不实现某独立 Facet，UI 自动隐藏对应入口，桌面 + 手机 + 赛马全链路一致，零 UI 代码。**
版本/环境不支持某能力时（例：claude 旧 CLI 无 `/goal`），惯用手法是**在构造器里把该方法置
`undefined` 遮蔽原型方法** —— 能力快照自动变 false，不需要任何「我不支持」的上报协议。

## 2. 必需方法（8 个）

`start` · `prompt` · `cancel` · `setModel` · `setMode` · `setPlanMode` · `answerPermission` · `dispose`

几条不成文但会咬人的约束：

- `start()` 必须返回可持久化的 `engineSessionId`。**最佳实践是客户端预生成**（claude 用
  `--session-id <我方 UUID>`）：首回合没跑完也能续接，空窗期崩溃不丢分支。
- `prompt()` resolve = 回合结束；抛错 = 消息没送达引擎（会保留 `contextSeed` 供重试）。
- `dispose()` 必须 `killEngineTree` + `awaitEngineTreeExit` **串行等死透**，且**不能用
  `child.killed` 判死**（只表示信号已发出）。热重启撞残留状态锁会让新进程启动即崩。
- **退出 / 销毁防覆写终态（K2 `emitIdle: false`）**：适配器进程异常退出或 `dispose()` 收尾在途回合时必须显式传 `emitIdle: false`，防止滞后 `idle` 覆盖 `closed` / `error`；`SessionManager` 推进 `adapterEpoch` 并在入口丢弃旧代帧（契约 529）。
- `answerPermission` 的**第一行**应 `resume()` 看门狗（出卡时 `pause()` 过，漏 resume 会永久停表）。
- `cancel()` 必须**先撤挂起审批再发协议中断**：引擎停在等授权上时中断救不回来。

## 3. 独立 Facet 能力与降级路径（契约 486：缺省即不支持，UI 自动收敛）

`EngineAdapter` 主接口锁死上述 8 个必需方法；**全部可选能力已拆分到独立 Facet 接口（`FacetedEngineAdapter`，按需 `implements`，严禁再往主接口平铺方法）**，由 `asSteerable`、`asForkable` 等运行时窄化守卫消费：

| Facet / 成员 | 语义 | 缺省后果 |
|---|---|---|
| `Forkable.fork()` / `ForkSourceable.forkSource()` | 原生会话分叉 / 惰性分叉源采集（契约 372：fork 延迟到分支自身进程首启执行） | 返回 null / 不实现 → 客户端回退**历史重放 + contextSeed** |
| `Compactable.compact()` | 上下文压缩 | UI 隐藏压缩入口 |
| `CommandCatalogAware.command()` / `commandsReady` | 原生斜杠命令回合与冷启动目录就绪信号 | 路由层回退「文本展开」或原样透传 |
| `SkillPromptable.promptSkill()` | 原生技能注入 | 回退「读技能文件」文本展开 |
| `Steerable.steer()` / `steerConfirmable` / `steerTurnTopology` / `steerHandoffTimeoutMs` | 注入在途回合；`steerConfirmable` 为 true 时经 K8 `pipeline.steer.*` 发 `steer.confirmed` 后回显，并由 `steerTurnTopology`（`'in-turn' | 'turn-splitting' | 'hybrid'`）决定 `turn.ended` 时取消还是进入有界交接窗口；缺省 `steerConfirmable` 走 `boundary-emulated`（有新输出时工具/段边界回显，无新输出时落 `turn_end` 之后并按非中止绑定下一回合 owner） | 渲染层退回 FIFO 排队；未声明 `steerTurnTopology` 时按策略表默认 `in-turn` 处理 |
| `SteerCancellable.cancelSteer()` | 撤回已受理但未消费的 steer（契约 446） | `steerCancel` 位为 false，不提供引导中撤回 |
| `SubagentConfigurable` | `setSubagentModels` / `setBuiltinAgentSwitches` / `setBuiltinAgentTakeovers` | 该引擎无「子代理模型 / 内置代理」配置入口 |
| `Goalable`（`setGoal` / `controlGoal` / `supportsLiveGoalEdit`） | 引擎原生 goal；`supportsLiveGoalEdit` 为 busy 时即时改目标 | goal 入口**整体隐藏**（严禁置灰误导）；无 liveEdit 时 busy 退队列 |
| `Swarmable.setSwarm()` / `Towerable.setTower()` | 原生 swarm / tower 开关（契约 527：塔按引擎对话隔离） | 不渲染对应控件 |
| `DocumentCapable`（`nativeDocumentExtensions` / `modelDocumentExtensions`） | 协议可原生发文档的扩展名 / 模型级文档输入能力识别 | **省略 = 全部本地文本提取**（最保守默认） |
| `TelemetryReadable`（`snapshotInFlightUsage` / `takeBackgroundUsage`） | 在途回合只读用量快照 / 消费型后台用量收回 | 崩溃/错误终账缺少最后一段数据；后台用量无收回通道 |
| `ContextWindowAware.setContextWindow(size)` | 主进程下发上下文窗口（反代剥离/引擎自报缺席时兜底） | 适配器恒不知窗口 → `size=0` 时占用 update 被下游丢弃 |
| `SubagentInspectable` / `Continuable` / `PromptPreparable` / `SteerBoundaryNotifying` / `DialectCensusAware` / `CancelableEngineRetry` / `SessionLifecycleFacet` / `NativeInjectable` | 子代理直控与历史兜底 / 原生空 content 续生成 / 提示前预处理 / 切段边界通知 / 方言普查快照 / 取消引擎重试 / KAP 运维接管 / 原生注入句柄 | 按各自能力面静默降级到宿主通用路径或隐藏入口 |

`snapshotInFlightUsage` 的硬约束：**口径必须与 `finishTurn` 构造的 `UsageInfo` 逐字段一致**、
**不得清空/消费任何累计槽**、**严禁读跨回合残留值**（会把上回合用量记到本回合）。
无可靠中途累计的引擎**应当不实现**（omp / kimi KAP 就是缺席的）。

`setContextWindow` 的硬约束：**引擎自报窗口优先** —— 实现方只在自己尚未从协议里学到窗口时
用它兜底，后续任一自报值必须能覆盖它（claude 的 `result.modelUsage`、dsh 的 `request/context`
都是这样，实报即覆盖）。**不实现也可**（窗口本就自报的引擎不需要它），且它**不进能力快照** ——
能力快照是显式键表，不是 `Object.keys(adapter)`（见 §1）。

> 为什么这条接缝必要：部分引擎的窗口只从协议帧里拿，而那条链路上**反向代理会剥掉**这些字段
> （2026-09-20 实测：claude 走代理时 `result.modelUsage` 缺席 → 窗口恒 0 → 压缩后占用更新
> 被整条吞掉、卡片只剩干数字）。主进程侧知道窗口（模型目录 / 习得表，
> `SessionManager.syncContextWindowForModel`），故由它下发。

## 4. EngineEvent 三层所有权（51 种，契约 487）

`EngineEvent` 已按所有权拆为三组互不相交的子联合（真源：`src/shared/engineEventOwnership.ts`）：
- **`EngineStreamEvent`（30 种）**：协议帧投影，由适配器经 `EngineSessionPipeline` + `TurnLifecycleKernel` + K1–K8 内核产出；
- **`HostSessionEvent`（15 种）**：`cron.*` / `remote.*` / `session.dispatching` 等宿主事件，仅由宿主（`SessionManager`）产出，适配器严禁发；
- **`ProductFeatureEvent`（6 种）**：`tower.*` / `swarm.update` / `thinking.promote` / `usage.subagent-duration` / `subagents.conflict`（按产品特性与能力归属按需发）。

| 组 | 事件（`EngineStreamEvent` 核心面） | 新引擎 |
|---|---|---|
| 会话状态 | `session.status` / `session.meta` / `session.contextLost` | **必须**（`detail:'engine-exited'` 是死进程自愈约定） |
| 回合 | `turn.started`（含 `origin` 语义归因）/ `turn.ended`（含 `showStats` 声明） | **必须**；`turn.started` 必须先于本回合一切 delta，`turn.ended` 必须最后；凡用户可见回答的后台/自起续跑回合必须显式带 `showStats: true`（契约 575；即使插件 `protocolProfile.turnSettlement.spontaneousShowStats` 设为 `false` 作防空回放基线，`reduceTurnSettlement` 仍以显式 `showStats: true` 优先） |
| 文本 | `text.delta` / `thinking.delta` | 文本必须；思考看引擎有无原生通道 |
| 工具 | `tool.upsert` | **必须**（用 `src/main/engine/toolCard.ts` + K7 构造，别手写） |
| 计划 | `plan.update` / `plan.document` | 有真源才发；`plan.update` **只承载引擎原生原子任务清单**（严禁按行正则拆计划文本） |
| 审批 | `permission.request` / `permission.resolved` | 有审批面必须（否则引擎永久停在等授权；成功收卡须回带作答载荷，契约 521）；支持后台非阻塞提问的引擎按 `@shared/interactionPolicy` 二维模型填 `background` / `blocking` / `persistence: 'turn' | 'session'` / `reopen`，跨回合存活项不得在 `turn.ended` 裸取消，取消哨兵唯一引用 `CANCELLED_INTERACTION_OPTION_ID` |
| 命令/模型/模式 | `commands.update` / `models.update` / `modes.update` / `thinking.update` / `subagents.update` | 模型与模式必须；其余看能力 |
| 用量 | `usage.update`（+ `ProductFeatureEvent` 的 `usage.subagent-duration`） | **必须**（ContextRing / 满窗降切 / 自动压缩全靠它） |
| 重试/后台/目标 | `turn.retry.*` / `background.status` / `background.task.{upsert,settled,lost,reset}` / `goal.update` | 有精确后台任务帧的引擎须发 `background.task.*` 与计数同源同灭（契约 419/502/506）；有原生重试/目标面才发 |
| 引导与宿主通知 | `steer.confirmed` / `steer.cancelled` / `user.echo` / `system.notice`；`HostSessionEvent`（`cron.*` / `remote.*` 等） | `ackMode === 'confirmable'` 引擎须经 K8 `pipeline.steer.*` 发 `steer.*`（契约 504，禁裸拼字面量）；`user.echo` 属 `EngineStreamEvent` 但引导回显落位由宿主 `@shared/steerPolicy` 统一裁决，`cron.*` / `remote.*` 属 `HostSessionEvent` 仅宿主发 |

## 5. 契约细则（会咬人的）

- **turnId 是「本代内从 1 递增的局部号」**，`SessionManager` 负责映射成会话全局号（在途追踪由多槽 `InFlightTurnTracker` 按全局 `turnId` 与 `adapterEpoch` 隔离）；`≤0` 是无回合哨兵。K2（`turnSettlementKernel` 多槽 `spontaneousTurns`）与 K3（`usageKernel` / `turnUsage.openTurn(turnId)`、`snapshotTurnInFlight(turnId)`、`finishTurn(turnId)`）均按局部 `turnId` 隔离并行/自发回合，严禁单槽覆盖。
- **id 稳定性**：`toolCallId` 全生命周期不变（渲染层按它就地刷新）；`requestId` 必须稳定
  （应答按它路由）；steer 的 `messageId` 必须透传为引擎侧 `client_user_message_id`。
- **状态过渡**：只有 `running` 才刷 `meta.updatedAt`（预热/唤醒的 starting→idle 不得刷，否则侧栏乱跳）。
- **错误上报走事件不走 throw**：`error` + `turn.ended{stopReason:'error'}` 成对；
  `error.source`（`client`/`engine`/`provider`）决定自动重试分类。
  **`error.message` 必须过 `L(zh,en)` 本地化**（用户要读它），而**自动重试分类吃的是
  `error.code` / `error.transient`（及结构化瞬时码整码白名单，契约 496），不是 message** —— 因为 `turnRetry` 的正则是纯文本表，
  message 却是本地化后的单一语言文案：不填 `code` 就会出现「同一故障中英文界面重试判定相反」
  （实测：`codex 进程意外退出` 不匹配英文 `process exited`，也不含中文表的 `进程退出` 子串）。
  两条纪律：
  - 产出点握有**原文或结构化错误码**：填 `code`（语言无关，严禁按码名字面子串猜测语义）；
  - 产出点明确知道这是**瞬时故障**（看门狗中止、共享 server 崩溃）：置 `transient: true`
    —— 它压过文本表，因为这类文案必然含「中断/interrupt」而**命中终态黑名单**
    （而代码注释明写「看门狗中止 ≠ 用户主动停止，可自动重试」）。
- **`background.status.change` 值域**：`started` / `terminated` / `timeout` / `reset`。
  **`terminated` 恒等于真终态**；回滚/失败必须发 `reset`（发 `terminated` = 假报喜）。
- **`turn.ended.stopReason`**：`end_turn` / `background` 之外一律被渲染层视为中断
  （用于把未终态工具卡标取消）。未知值**必须归一**并记 `compatAudit`，透传会让它静默走「非 error」分支。
- **压缩回合**必须以 `stopReason:'background' + backgroundKind:'compact'` 收尾，否则渲染层拿旧
  usage 重复触发自动压缩 → 死循环。
- **回合用量必须含「本回合所有模型」的消耗，并按模型分账**（2026-09-21 立）：一个回合可能对
  多个模型发生调用（子代理默认跑子代理模型、引擎内部还有次级模型调用），而回合行只有一个
  `model` 字段 —— 只取其一会把另一部分**记到主模型名下**或**整笔丢掉**。契约：
  `turn.ended.usage.byModel` 列出本回合每个模型的 token（各段之和 ≡ 总量；引擎未自报模型的
  部分由统计侧**残差归行模型**）。实测坑：claude 的 `result.usage` **只含主线程调用**
  （子代理每次调用在 `result.modelUsage` 里另立条目 —— 只用前者会让整个子代理消耗在会话累计
  与全局统计里消失，用户报的「用了 k3 但总计里查无此模型」就是这个根因）。
  **新引擎的验收判据**：拿一次真机回合，断言 Σ各模型 ≡ 回合总量，且子代理模型在 `byModel`
  里有名有姓（`scripts/probe-claude-usage-split.mjs` 是现成样板）。
