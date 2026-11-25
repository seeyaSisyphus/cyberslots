# 04 · 已踩过的坑（元规律 + 逐引擎索引）

这些坑的共同点：**不报错、只是行为不对**。每接一个引擎都要主动问一遍，别等用户发现。

## 一、15 类元坑（跨引擎反复出现，按危害排序）

### 1. 静默吞错把「协议写错」伪装成「引擎不支持」★最贵
`.catch(() => undefined)` / 空 catch 吞掉的是**降级路径本身**时，调用方会把失败读成
「这个引擎没有这个能力」，而且**永不报警**。已实证两次：

- **omp 思考档 5 个月未生效**：`set_config_option` 的 wire 字段名必须是 `configId`，旧实现写
  `optionId` → 每次下发被拒 + 被静默 catch 吞掉。当年探针也用错字段名，反而得出「精细档必须走
  spawn flag」的错误结论。
- **codex 原生 steer 从未生效**：`turn/steer` 误发 `turnId`（协议要 `expectedTurnId`）→ 服务端拒绝
  → 客户端 catch 降级为「不支持即时引导」。
- **codex 思考档 2 个月未生效**：`collaborationMode.settings` 是 Rust 结构体，serde 无 rename/alias，
  必须 **snake_case**；写 camelCase 被静默忽略置 null。

**规矩**：任何 catch 都要么显式报错，要么 `compatAudit.record(engine, kind, detail)` + 写明为何允许静默。

### 2. 后台账本只增不减 → 死锁 ★两起事故
账本的**减记路径**比登记路径重要。codex 假设「子代理晚于父回合完成 → 引擎自起接续回合 → 起跑收账」，
但父回合内 `wait_agent` 消费完结果时**接续回合永不到来** → `backgroundPending` 恒 true → 赛马初审死锁。
omp 同形态「台账挂一整夜、等待队列死锁」。

**规矩**：先设计「观测到终态即刻减记」+ 绝对超时兜底，再考虑起跑清零。
**只向「少计」方向容错，绝不向「多计卡死」方向容错。**

### 3. 会话累计 usage 当回合值 → 数字翻倍
`result.usage` / `thread/tokenUsage.total` 这类是**会话/线程累计**，直接喂 `turn.ended` 会逐轮虚增
（实测 4 轮 11827→23726→35697→47740）。必须差分，且首回合无基线时用 `total − last` 反推。

### 4. 只吃一条到达路径 → 「停止/引导点了没反应」
「请求响应」与「事件通知」两条到达路径**都要吃**，且要有「id 迟到」的补发机制。
codex 的 turn id 空窗（响应迟于流式事件）**被踩了两次**。

### 5. 增量文本无节流无上限 → O(n²)
按 delta 逐条重发全文，会把 IPC 与落盘吹成 O(n²)。三件必备：**节流器 + 长度上限 + 尾沿现场读当前值**。

### 6. 显式 `undefined` 擦键（浅合并）
`content` 是 `{...prev, ...next}`：显式 `undefined` 的键会**擦掉**上一帧的值。
子字段一律「有值才建键」。三个有保活补丁的键（`taskPrompt`/`subagent`/`progress`）是例外，不是范例。

### 7. 虚拟协议路径污染变更台账
`agent://` `pr://` `local://` `xd://` `conflict://` 会自然出现在工具 locations / 编辑路径里，
漏过滤就变成「改了 0 个文件却多出一条变更」。用 `toolCard.ts` 的 `filterLocations`（全仓唯一真源）。

### 8. 空内容被上游拒且**污染整段历史**
空 `text` 块会被 API 400 / Internal error；不支持的图片格式（bmp/avif/heic）会让之后每轮请求都被拒。
注意**各家方向相反**：有的「空文本不发块」，有的「必须保留 text 块」——但共同不变量是
**最终载荷非空**（`blocks.length >= 1`）。

### 9. 引擎把致命失败当正常文本吐回
omp 把 `Generation failed with finish reason: MALFORMED_FUNCTION_CALL` 当**普通正文**流回并正常
`end_turn` → 无人值守静默停摆。修法：**尾部锚定**特征正则 + 改判 `provider` error + 进自动重试链
（且**不发** `contextLost` —— 引擎上下文完好）。

### 10. Windows / Electron 平台层
树杀 `taskkill /T /F`（孙进程继承 Chromium SingletonLock 句柄 → 下次启动 `Error code: 32`）、
`windowsHide`（codex 的 `.js` 启动器会再 spawn 一层控制台孙进程，`windowsHide` 管不到）、
系统 Node 探测（Electron 内置 Node 版本过旧）、npm 多根择优（只查 `%APPDATA%\npm` 会 spawn 旧副本）。
**一律复用共享件**，这是全仓唯一「提取后再没复发」的一层。

### 11. 共享件加字段/改语义只改「主路径」→ 出口漏改（★2026-09-21 实测两起）
一条语义往往有**多个出口**：快照 / 结算 / 退出冲账 / 同步 / 异步 / 按段计费 / 台账读回。
给 `UsageInfo` 加 `byModel`（按模型分账）时漏了两个：
- `checkpointRow` **三个调用点只接了 2 处** → 退出冲账（`disposeAll`）写出的行不带分账，
  而检查点台账是**同 turnId 覆盖式**写入 → 优雅退出把 sweep 已经落盘的带分账行**整行冲掉**，
  在途多模型回合瞬间退化成「整笔归主模型」；
- 单回合费用出口（`turnUsageCosts`）没走残差规则 → 气泡漏计主线程那段；子代理模型未命中
  费率时**整条气泡连费用都不显示**（比改动前更差）。

修法：加字段/改语义前先 `grep` 出**全部构造点与消费点**列成清单逐个勾掉；能收敛成一个出口
的（提取物）就别留第二个。**判据不是「主路径跑通了」，而是「清单勾完了」。**

### 12. 「为什么不提取」的注释没对账 → 错注释变成护身符
`subagentStream.ts` 曾写：「工具入参/输出的转录上限**由各适配器自己定**（claude 4000 /
codex 2000 尾截 / KAP 入参 2000、输出 4000 —— 口径互不相同）」——实测四家
`SUBAGENT_TRANSCRIPT_ARG_MAX = 2000`、`_OUTPUT_MAX = 4000` **完全相同**，截断函数同为
`truncateMiddle`，差别只在传进去的正文是什么。一句与代码不符的注释把一次零风险收敛
**挡了整整一轮**（直到复用审计扫出同名常量才翻案）。

修法：凡写「各家口径互不相同 / 故不统一」，必须配 `grep` 证据与日期，并在注释里给
file:line 对账；**注释不是证据，代码才是**。

### 13. 状态机类提取物的「输入键」没贯穿三处 → 串台与陈旧
`resolve*.ts` 五家各写一份「成功缓存 + 失败 TTL + 同步/异步两版」的版本探测，缝里长出：
- **入参（CLI 路径）变化不作废缓存**（omp/opencode 漏）→ 用户改了路径，版本读数与
  「以版本为闸」的能力门都还是旧 CLI 的；
- **异步去重不带输入键**（claude/omp/opencode 共享一个模块级 Promise）→ 并发问两个不同
  路径时，第二个调用方拿到第一个的结果；dsh 干脆没去重（并发各 spawn 一次）。

提取时若只把「去重」按键分开、却把「落缓存」留作单一槽位，还会多出一种更隐蔽的形态：
**先发的慢探测**完成时键已换，它的结果被写进**当前键**的缓存（后续同键调用拿到别的
CLI 的版本）—— 这个是我自己写完复查时才堵上的（`settleByKey`）。

修法：提取状态机先把**输入键**显式化（`cacheKey`），确认**缓存写入 / in-flight 去重 /
作废判断三处同一个键**；配一条变异验证（去掉守卫那条测试必须红）。

### 14. 后台非阻塞提问在 `turn.ended` 被裸取消，或与重放/重启混淆
只按单一布尔或「回合一结束就清空全部挂起提问」处理审批/提问卡，会把后台非阻塞提问（如 Kimi `AskUserQuestion{background:true}`）在正常 `turn.ended` 时误杀，或在服务端重放旧 pending 时复活已答卡（tombstone 冲突）。

修法：交互生命周期统一走 `@shared/interactionPolicy` 二维模型（`blocking` / `persistence: 'turn' | 'session'` / `reopen`）与 K6 `pipeline.question`；跨回合存活的会话卡仅在作答、中止、上下文丢失或进程重建时收口；取消哨兵唯一引用 `CANCELLED_INTERACTION_OPTION_ID`（受 `engine:lifecycle:guard` 规则 10/11 强制）。

### 15. Steer 跨回合交接丢因果、无确认回显插在旧统计行前、或被并发后台回合提前误结算
引导输入横跨「协议确认（K8）↔ 宿主回显与队列因果（`SteerLifecycleCoordinator` / `commandCausality`）↔ 双端折叠」三层：
- 无 `steer.confirmed` 的 `boundary-emulated` 引擎（omp/pi）在回合末无新输出时若仍按旧 `turnId` 回显，气泡会插进旧回合 `turn_end` 统计行上方；
- `turn-splitting` / `hybrid` 引擎（kimi/claude/opencode）若按 `in-turn` 在 `turn.ended` 直接取消在途 steer，或跨回合 `turnId <= 0` 未把 `commandId` 透传给下一回合 `DispatchOwner`，都会导致引导丢失或并发后台回合收尾提前把待认领的 `steered` 命令误结算；
- 非用户自发回合（`background` / `compaction` / `goal` / `subagent` / `continuation`）若在 `turn.started` 抢先绑定 `commandCausality`，会劫持用户排队指令的因果归属。

修法：在插件 `protocolProfile.steer` 声明 `ackMode` / `turnTopology` / `cancelSupported`；`confirmable` 引擎唯一经 `pipeline.steer.*` 维护台账与撤回竞态（规则 13/14）；宿主与双端统一消费 `@shared/steerPolicy`（R1/R2 守卫），非用户自发回合以 `canClaimDispatchOwnerOnTurnStart` 守卫，严禁各适配器/端内再手写第二套 steer 判定。

## 二、逐引擎坑索引（接入同类引擎时先读对应行）

| 引擎 | 该引擎最该先读的坑 |
|---|---|
| **claude** | stdin 交错污染（并发 `setGoal` 两条 user 消息都落进 stdin → 用「预留写权」互斥）；旧版 CLI 对未知 `--effort` 档**抛错导致进程起不来**（启动旗标恒钳保守档 + 运行期热切）；v2 task 系统给**任何跑得够久的工具调用**都发后台任务通知（实测 144 条假公告）；`--forward-subagent-text` 下 delta 与完整块双通道（见过 delta 就跳过完整块）；回合间连续多条 steer 需按 `user_message_uuids` 集合精确扣减（防盲计数器残留把后续自发续跑误标为 `user`） |
| **codex** | 协议里三套命名法并存（`thread/start` 用 kebab-case、`settings/update` 用 camelCase、`collaborationMode.settings` 用 snake_case）—— 混用**不报错只是没同步**；`thread/start` 不落 rollout → 零轮次会话 `resume` 必失败（应无条件静默）；`turn/steer` 的请求字段名与回程 item 字段名**不同名**且零测试覆盖 |
| **kimi**（KAP） | 引擎回声恒为初始档 → **客户端权威档必须与回声分离**（顺从回声会被持久化覆盖，重启后永远 manual —— 出过 25 分钟「Waiting for approval」事故）;`task.*` 与 `background.task.*` 是同一生命周期的**双拼写广播**（只许计一种，否则计数翻倍）;HTTP body 有 1MiB 硬上限（需配额制 + 转上传 + 正文 spill 落盘）;原生 `steerAck` 走主 agent transcript `item.ended(user_message)` 的 `prompt_ids` + `placement`（`hybrid` 拓扑：`steer` 同回合 / `opener` 切回合），后台提问（`background:true`）须跨 `turn.ended` 存活 |
| **opencode** | **回合成败唯一由 SSE `session.idle` 决定**，HTTP 响应只是错误通道（长回合末尾的静默收尾期曾被误判断连 → 78/78 假报错）;`--port 0` 的语义是「优先抢 4096」，会与用户自跑实例抢端口;hub 严格按 `sessionID` 分发 → 子会话事件**父 listener 收不到**（转录恒空的直接根因）;part 是**全量快照**不是增量 |
| **omp** | `--add-dir` 决定 shell 工作目录（不传则命令落到 CLI scratch）;`rawInput.name` **不是工具名**而是子代理实例名;`<task-result>` 的匹配键是 `id`（agentId）不是角色名（同批同角色会撞同一槽位，结果丢一半）;空闲期**事件黑洞**（无开放 promptTurn 时引擎不发射任何事件，唯一信号是 `session_busy`）;异步后台子代理呈两回合自发续跑（`spontaneous-two-turn`） |
| **dsh** | 语义 id ↔ cwd 焊死且无释放端点（换目录必报 conflict）;实时正文在**持久事件移除后**改走进程内帧（无 seq、不落盘）;重连快照必须**首次不回放、重连才补档**;卡面标题退化成解释器名（需专用解包器）;受保护 `system/message` 头缺失会致日志永久 corrupt（契约 461） |
| **antigravity** | 已开启会话二次恢复优先走 `session/resume`，回退 `session/load` 必须走静默抑制窗收敛防重放帧冲刷在途流（契约 587）;合并计费池（Gemini + Argon）按模型配额隔离;异步 `invoke_subagent` 靠子会话完成消息收卡而非 ACP 派发回执（`bgTracking` 按可控性标 `live`/`detached`） |
| **pi** | 手动 `compact` 在途期须拦住 `agent_settled` 抢收;进程异常退出或 `dispose()` 收尾必须传 `emitIdle: false` 防滞后 `idle` 覆写 `closed`/`error`;需高版本 Node 运行时（可用 `PI_NODE` 指定）;核心无审批轴（`permissionModes` 仅 `default`，切引擎需走 `inheritPermissionMode` 契约 489） |

## 三、既有「同类修复」的提交线索（考古用）

```bash
git log --oneline -- src/main/engine/<engine>          # 该引擎的全部历史
git log --oneline --grep="子代理" --grep="用量" --grep="账本"   # 横向专题
```

值得一读的几次收口：`4a16774`（子代理转录：同一个 bug 在四家各修一遍）、
`8aff363`（codex 后台账本假阳性死锁）、`c6…`/`3097aa8`（omp 假正常改判）、
`6e3925e`（引擎适配层加固：思考档兼容 / 协作模式 / 后台挂死）、
`bf209f7`（多引擎适配器协议加固）、`e95b553`（命令卡标题清洗全引擎接入）。
