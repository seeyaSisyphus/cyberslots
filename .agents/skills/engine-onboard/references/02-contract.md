# 02 · 接缝契约（EngineAdapter + EngineEvent + 降级矩阵）

真源：`src/main/engine/EngineAdapter.ts`（123 行）与 `src/shared/types.ts` 的 `EngineEvent` 联合。

## 1. 一个机制优先记住：能力快照 = 可选方法是否存在

`SessionManager.startRuntimeInner` 在建 adapter 后按下式推导会话能力：

```
capabilities = { goal: !!adapter.setGoal, steer: !!adapter.steer, fork: !!adapter.fork,
                 compact: !!adapter.compact, swarm: !!adapter.setSwarm,
                 goalLiveEdit: !!adapter.supportsLiveGoalEdit }
```

**新引擎只要不实现某方法，UI 自动隐藏对应入口，桌面 + 手机 + 赛马全链路一致，零 UI 代码。**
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
- `answerPermission` 的**第一行**应 `resume()` 看门狗（出卡时 `pause()` 过，漏 resume 会永久停表）。
- `cancel()` 必须**先撤挂起审批再发协议中断**：引擎停在等授权上时中断救不回来。

## 3. 可选方法与降级路径（缺省即不支持，UI 自动收敛）

| 方法 | 语义 | 缺省后果 |
|---|---|---|
| `fork()` | 原生会话分叉（sidechat） | 返回 null / 不实现 → 客户端回退**历史重放 + contextSeed** |
| `compact()` | 上下文压缩 | UI 隐藏压缩入口 |
| `command()` | 原生斜杠命令回合 | 路由层回退「文本展开」或原样透传 |
| `promptSkill()` | 原生技能注入 | 回退「读技能文件」文本展开 |
| `steer()` | 注入在途回合 | 渲染层退回 FIFO 排队 |
| `steerConfirmable` | steer 被**真正消费**后才回显 | 缺省 = steer 成功后立即回显 |
| `setSubagentModels()` | 逐角色模型下发 | 该引擎无「子代理模型」入口 |
| `setGoal()` / `controlGoal()` | 引擎原生 goal | goal 入口**整体隐藏**（严禁置灰误导） |
| `supportsLiveGoalEdit` | busy 时改 goal 立即生效 | busy 时隐藏编辑入口，提交退队列 |
| `setSwarm()` | 原生 swarm 开关 | 不渲染该控件 |
| `nativeDocumentExtensions` | 协议能原生发文档的扩展名 | **省略 = 全部本地文本提取**（注意：这反而是最保守的默认） |
| `modelDocumentExtensions()` | 模型层文档能力识别 | 只按引擎级集合决策 |
| `snapshotInFlightUsage()` | 在途回合用量快照（**纯只读**） | 崩溃/错误收尾终账缺少最后一段数据 |
| `setContextWindow(size)` | 主进程下发的上下文窗口（引擎自报缺席时兜底） | 适配器恒不知窗口 → 自己的 `usage.update` 只发 `size=0`（下游当无数据丢弃）、压缩卡片算不出百分比 |

`snapshotInFlightUsage` 的硬约束：**口径必须与 `finishTurn` 构造的 `UsageInfo` 逐字段一致**、
**不得清空/消费任何累计槽**、**严禁读跨回合残留值**（会把上回合用量记到本回合）。
无可靠中途累计的引擎**应当不实现**（omp / kimi ACP / antigravity 就是缺席的）。

`setContextWindow` 的硬约束：**引擎自报窗口优先** —— 实现方只在自己尚未从协议里学到窗口时
用它兜底，后续任一自报值必须能覆盖它（claude 的 `result.modelUsage`、dsh 的 `request/context`
都是这样，实报即覆盖）。**不实现也可**（窗口本就自报的引擎不需要它），且它**不进能力快照** ——
能力快照是显式键表，不是 `Object.keys(adapter)`（见 §1）。

> 为什么这条接缝必要：部分引擎的窗口只从协议帧里拿，而那条链路上**反向代理会剥掉**这些字段
> （2026-09-20 实测：claude 走代理时 `result.modelUsage` 缺席 → 窗口恒 0 → 压缩后占用更新
> 被整条吞掉、卡片只剩干数字）。主进程侧知道窗口（模型目录 / 习得表，
> `SessionManager.syncContextWindowForModel`），故由它下发。

## 4. EngineEvent（39 个）分组与「必须发吗」

| 组 | 事件 | 新引擎 |
|---|---|---|
| 会话状态 | `session.status` / `session.meta` | **必须**（`detail:'engine-exited'` 是死进程自愈约定） |
| 回合 | `turn.started` / `turn.ended` | **必须**；`turn.started` 必须先于本回合一切 delta，`turn.ended` 必须最后 |
| 文本 | `text.delta` / `thinking.delta` | 文本必须；思考看引擎有无原生通道 |
| 工具 | `tool.upsert` | **必须**（用 `src/main/engine/toolCard.ts` 构造，别手写） |
| 计划 | `plan.update` / `plan.document` | 有真源才发；`plan.update` **只承载引擎原生原子任务清单**（严禁按行正则拆计划文本） |
| 审批 | `permission.request` / `permission.resolved` | 有审批面必须（否则引擎永久停在等授权） |
| 命令/模型/模式 | `commands.update` / `models.update` / `modes.update` / `thinking.update` | 模型与模式必须；其余看能力 |
| 用量 | `usage.update` | **必须**（ContextRing / 满窗降切 / 自动压缩全靠它） |
| 目标/后台 | `goal.update` / `swarm.update` / `background.status` | 有原生面才发 |
| 通知/队列/远程 | `system.notice` / `user.echo` / `steer.confirmed` / `cron.*` / `remote.*` | **与引擎无关，适配器不用管**（`steer.confirmed` 除外，由适配器发） |

## 5. 契约细则（会咬人的）

- **turnId 是「本代内从 1 递增的局部号」**，`SessionManager` 负责映射成会话全局号；`≤0` 是无回合哨兵。
- **id 稳定性**：`toolCallId` 全生命周期不变（渲染层按它就地刷新）；`requestId` 必须稳定
  （应答按它路由）；steer 的 `messageId` 必须透传为引擎侧 `client_user_message_id`。
- **状态过渡**：只有 `running` 才刷 `meta.updatedAt`（预热/唤醒的 starting→idle 不得刷，否则侧栏乱跳）。
- **错误上报走事件不走 throw**：`error` + `turn.ended{stopReason:'error'}` 成对；
  `error.source`（`client`/`engine`/`provider`）决定自动重试分类。
  **`error.message` 必须过 `L(zh,en)` 本地化**（用户要读它），而**自动重试分类吃的是
  `error.code` / `error.transient`，不是 message** —— 因为 `turnRetry` 的正则是纯文本表，
  message 却是本地化后的单一语言文案：不填 `code` 就会出现「同一故障中英文界面重试判定相反」
  （实测：`codex 进程意外退出` 不匹配英文 `process exited`，也不含中文表的 `进程退出` 子串）。
  两条纪律：
  - 产出点握有**原文或错误码**：填 `code`（语言无关）；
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
