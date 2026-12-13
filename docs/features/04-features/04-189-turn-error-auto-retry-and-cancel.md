# 4.189 回合错误自动重试机制与生命周期控制

> 瞬时错误指数退避续跑 · 重试中未读静默防打扰 · 错误卡倒计时与执行中就地取消 · 队列阻塞与模型隔离安全红线 · 默认 5 次

---

## 1. 业务背景与用户诉求

在长时间运行的 AI 对话与多步骤自动化任务中，AI 回合（Turn）常因外部环境波动而偶发异常中断。常见故障包括：
- 网络链路瞬时抖动、TCP 连接重置、DNS 解析抖动；
- 模型服务提供商网关返回 500 / 502 / 503 / 504 错误或 429 频率限制（Rate Limit）；
- 接口握手与流式响应超时；
- 上游模型生成畸形工具调用（如 `MALFORMED_FUNCTION_CALL` 或 `UNEXPECTED_TOOL_CALL`）被适配层改判为 `provider` 瞬时错误。

此前系统在回合遭遇此类错误时，直接在消息流呈现红色错误卡并结束回合。这导致自动化流程中断、长任务静默挂起，用户必须手动进入会话重新键入「继续」才能恢复。

在实际使用与迭代中，用户提出了三项关键反馈与功能设计遗漏收口需求：
1. **程序内默认次数收口（「程序内默认值5次」）**：原默认重试次数偏多，用户决策将程序内默认额外重试次数收敛为 **5 次**（平衡网络自愈成功率与避免死循环消耗 Token）；
2. **重试期间未读状态防打扰（「出错了自动重试时不要对话列表有未读图标」）**：系统在后台退避重试属于自愈阶段，并未产生需要用户处理的有效新回复。若在重试期间将会话标记为未读（点亮小金点或琥珀点），会误导用户以为 AI 已给出完整回答而频繁点入查看，造成严重认知干扰；属功能设计遗漏收口；
3. **就地取消机制闭环（「自动重试那块再加个按钮“取消”，点击就不用重试了」）**：当重试启动后，若用户已发现提问有误或希望立即介入，此前界面缺乏直接停止重试的控制通道，只能被动等待退避倒计时结束或被迫强制杀进程；错误卡在退避倒计时与重试执行中需提供显式的「取消」按钮，支持一键撤销重试链。

---

## 2. 核心架构与错误分类器

自动重试核心逻辑由纯模块 `src/main/engine/turnRetry.ts` 承载，坚持**只重试瞬时故障、绝不重试终态错误**的原则。

### 2.1 错误精准分类（`classifyTurnError`）

```
                     ┌── network-transient ── 网络掉线、ECONNRESET、ETIMEDOUT
                     ├── http-5xx ─────────── 500、502、503、504、429 Rate Limit
   TurnError ───────┤── timeout ──────────── 握手超时、读写超时
                     ├── engine-transient ─── 模型畸形工具调用改判、临时引擎异常
                     │
                     └── 终态错误（不重试） ── auth (401/403/Key无效)、quota (欠费)、
                                             context (满窗)、policy (内容安全)
```

- **可重试类型**：网络波动、HTTP 5xx、超时、引擎瞬时报错。
- **终态不可重试类型**：API Key 失效、账户欠费、上下文超限、触发安全审核。此类错误重试不仅无法自愈，且会浪费计算配额，因此直接收敛报错并标记会话未读。
- **HTTP 429 不再单一归类（2026-12-13 收口，详见 §10）**：同一 `429` 先按语义二分 —— **套餐/周期/账户硬额度耗尽**（`HARD_QUOTA_RE`）一律终态不重试，**真速率/并发限流**才进 429 专用长冷却档。判定次序固定为：`transient: false` / `quotaExhausted` → 结构化终态码 / 硬配额 → 429 策略 `never` → `transient: true` / 瞬时码白名单 → 文本表与 HTTP 429 兜底；产出点随手标的 `transient: true` **不得**再短路硬额度判定。

### 2.2 带抖动的指数退避算法（`computeTurnRetryDelay`）

退避延时计算遵循 Full Jitter 指数退避公式：
$$\text{delay} = \min\left(\text{maxDelayMs}, \text{initialDelayMs} \times \text{backoffFactor}^{\text{attempt} - 1}\right) \times (1 \pm \text{jitter})$$

- 初始退避：5,000ms（5 秒）；
- 最大退避：300,000ms（5 分钟）；
- 退避倍数：2.0；
- 随机抖动：$\pm 15\%$，有效打散并发重试，防止网络恢复瞬间形成流量洪峰。
- **429 走另一套档位**：普通 429 默认 60s 起步、单链最多 3 次；上游显式 `Retry-After` 与指数退避基准拆成两个字段，只做正向防惊群抖动，不乘 $2^n$、不被 `maxDelayMs` 压短（详见 §10）。

---

## 3. 状态机与生命周期流

自动重试状态机由主进程 `SessionManager` 统筹编排，渲染层 `chatStore` 折叠消费：

```
[回合执行] ──> turn.ended(error)
                    │
                    ├── 命中不可重试 / 赛马会话 / 重试开关关闭
                    │       └── 标未读 (unread: true) ──> 弹错误通知 ──> 终态停止
                    │
                    └── 命中瞬时可重试
                            │
                            ▼
               turn.retry.scheduled (记录 attempt, 算延时, unread: false, phase: 'waiting')
                            │
             ┌──────────────┴────────────────────────────┐
             │                                           │
    [用户手动输入 / 归档 / 取消]                   [退避等待期 (waiting)]
             │                                           │
             ▼                                           ├── 无关并发/后台回合到达（error 或 end_turn）
      取消定时器 (撤销重试)                               │   └── 绝对事件隔离：直接 return 忽略，防误推进/误消除
                                                         │
                                                  [退避定时器到期]
                                                         │
                                                         ▼
                                                turn.retry.started (phase: 'running')
                                                         │
                                                         ▼
                                               sessions.prompt('继续', origin: 'auto')
                                                         │
                                        ┌────────────────┴────────────────┐
                                        ▼                                 ▼
                                   [重试回合成功]                   [重试回合仍失败]
                                        │                                 │
                                        ▼                                 ▼
                             turn.retry.recovered                 是否达到 maxAttempts?
                                        │                                 │
                                        ▼                         ┌───────┴───────┐
                                原错误卡追加已恢复标记              ▼               ▼
                                正常完成盖章与未读处理            [否: 下轮退避]    [是: 耗尽]
                                                                                    │
                                                                                    ▼
                                                                          turn.retry.exhausted
                                                                                    │
                                                                                    ▼
                                                                           标未读 (unread: true)
                                                                           弹自动重试失败通知
                                                                           保持发送队列阻塞
```

### 3.1 退避等待期事件绝对隔离（`pending.phase === 'waiting'`）

在退避等待阶段，重试 Prompt 尚未正式点火派发（`activeTurnId` 为 `undefined`）。在此窗口内，会话可能接收到引擎自发回合（如长任务后台嗅探结果、目标完成通知或 `/compact` 压缩回合）的收尾事件。
- **错误回合隔离**：若在此阶段收到 `error` 回合，该错误必与本重试链无关，状态机直接 `return` 忽略，严禁误将重试计数 `attempt` 递增或重排定时器；
- **成功与取消回合隔离**：若在此阶段收到 `end_turn` 或 `background` 收尾，严禁误判为重试成功（`recovered`）而提前删除重试链，杜绝原失败任务丢失重试机会；若收到 `cancelled`，同样直接忽略以等待退避定时器正常触发。
- **运行期精确匹配**：进入 `running` 阶段后，仅认领本重试链明确绑定的 `activeTurnId`，实现重试生命周期与引擎并发事件的严格解耦。

---

## 4. 未读状态机防打扰与通知降噪收口

针对「出错了自动重试时不要对话列表有未读图标」的交互规范，在主进程与渲染层完成双向状态机收口：

1. **主进程未读记账守卫（`src/main/engine/SessionManager.ts`）**：
   - 在 `turn.ended` 处理分支中，检测到回合属于可重试错误且重试调度成功（`this.turnRetries.has(sessionId)`）时，将 `s.meta.unread` 明确置为 `false`；
   - 只有重试链达到最大上限耗尽（`turn.retry.exhausted`）或初次遇到终态不可重试错误时，才置 `s.meta.unread = true`；
   - 避免后台自愈过程中给会话点亮黄色未读圆点。
2. **渲染层纯函数判定与终态保真收口（`src/renderer/src/store/chatStore.ts`）**：
   - 收到 `turn.retry.scheduled` 事件时，即刻将本地 `sessions` 列表中该会话的 `unread` 清除；
   - 提炼并导出纯函数 `turnErrorRetryInFlight(stopReason, retry)`：
     ```ts
     export function turnErrorRetryInFlight(stopReason: string, retry: TurnRetryViewState | undefined): boolean {
       return stopReason === 'error' && !!retry && retry.phase !== 'exhausted';
     }
     ```
   - 修复此前直接使用 `retry?.phase !== 'exhausted'` 判定导致的假阳性漏洞：当发生鉴权失效（auth）、账户欠费（quota）、上下文溢出（context）等不可重试的终态错误时，前端未登记 `turnRetry` 条目（`undefined`），`undefined?.phase !== 'exhausted'` 恒为 `true` 导致终态错误被误判为重试在途而将未读点错误压灭；
   - 收口后严格要求**必须存在活跃重试条目且非 exhausted** 才抑制未读，无重试条目的终态错误与耗尽错误如实点亮侧栏与总控台未读点，与主进程 `turnRetries.has()` 语义绝对对齐。
3. **通知降噪策略**：
   - 重试退避期间禁止弹出任何 OS 系统通知或悬浮气泡；
   - 仅在重试耗尽或初次终态错误时，向通知中心统一推送通知，提醒用户人工介入。

---

## 5. 错误卡交互升级与就地取消闭环

错误卡组件（`src/renderer/src/components/MessageItem.tsx`）全面升级重试态交互展示与操作入口：

### 5.1 三态清晰呈现

1. **退避等待态（`waiting`）**：
   - 文案：`↻ 自动重试 N/M · Xs`（每秒实时倒计时）；限流冷却时改为 `↻ 限流冷却中 N/M · Xs 后重试`；
   - 配备中性「取消」按钮，点击立即终止重试；仅当 `retry.canRetryNow === true`（宿主重试链）时额外展示主操作「立即重试」，点击跳过剩余冷却直接续跑；引擎自发重试不写该字段，一律不渲染（避免点了没反应）。
2. **执行中态（`running`）**：
   - 文案：`↻ 自动重试 N/M · 执行中…`；限流冷却后开跑时改为 `↻ 限流冷却完成 N/M · 执行中…`；
   - 配备中性「取消」按钮，支持即时打断在途回合。
3. **成功恢复态（`recovered`）**：
   - 错误消息文末自动追加浅绿色淡雅标签 `（已自动恢复）`，保留历史错误审计痕迹但不误导用户。
4. **耗尽停止态（`exhausted`）**：
   - 底部提示 `已重试 N 次仍失败`，N 取**实际已重试次数**（`attempt ?? maxAttempts`）—— 上限 3 次但第 1 次就碰到终态错误时不得显示「已重试 3 次」；
   - 提供主操作按钮 **「重试当前任务」**：点击向引擎投递 `继续`（`origin: 'user'`），延续既有上下文，杜绝盲目重发原 prompt 导致上下文断裂。
5. **双端一致**：桌面 `ErrorCard` 与手机 `ErrorBubble` 同一套文案键（`src/shared/i18n/errorRetry.ts`）、同一倒计时锚点（手机把主进程下发的 `remainingMs` 重锚为本地 `nextAt`，重挂载不回跳）；手机归档只读视图直接不注入重试回调，三个按钮都不渲染；错误卡按 `turnId` 精确归属，目标卡不在当前尾窗时不再错绑最近一张旧卡。

### 5.2 随时就地取消机制（`sessionRetryCancel`）
- **IPC 通道**：新增 `IPC.sessionRetryCancel`（`session:retry-cancel`）；
- **主进程 `SessionManager.cancelAutoRetry(sessionId)`**：
  - 若处于 `waiting` 态：注销延时定时器，清理会话活跃重试台账，重置错误卡状态；
  - 若处于 `running` 态：清理重试台账，并协同底层引擎适配器调用 `adapter.cancel()` 中断正在执行的重试回合；
- **渲染层 `chatStore.cancelTurnRetry(sessionId)`**：
  - 乐观清除前端重试状态机与倒计时定时器；
  - 发起 IPC 请求同步主进程，撤销整条重试链并保持发送队列安全阻塞。
- **成功回包按代际清态（2026-12-13 收口）**：取消 / 立即重试都先捕获操作时的 `retryId`，回包只允许清「仍是同一代」的条目（`patchTurnRetryClear`）；IPC reject 保留状态并 Toast 提示，不再乐观清空 —— 否则主进程定时器还在跑，用户却已看不到倒计时。

### 5.3 立即重试（`sessionRetryNow`，2026-12-13）

- **IPC `IPC.sessionRetryNow`（`session:retry-now`）/ 远程 RPC `session.retryNow`**：命中当前会话的宿主 `RetryChain` 且仍在 `waiting` 时清定时器立即点火，返回 `triggered: true`；无链（含引擎自发重试）返回 `false`，前端弹「当前暂无可立即执行的自动重试」并重新对账 runtime。

---

## 6. 队列安全闸口与模型隔离红线

自动重试机制确立了四项严格的安全边界红线：

1. **发送队列强阻塞（`queueDispatchBlockReason`）**：
   - 唯一闸口是 `src/renderer/src/store/queueDispatchDiagnostics.ts` 的 `queueDispatchBlockReason(sessionId)`：返回非 `null` 即阻断，其中重试进行中（渲染层 `phase` 为 `waiting` / `running`）返回 `turn-retry`，耗尽后该条目仍在（`exhausted`）时同样阻断；
   - 严禁在当前任务失败时跳过失败项自动发送队列中的下一条消息，防止产生上下文错乱与级联任务破坏；
   - **与续发的关系**（见 6.1）：恢复 / 撤销把重试条目清空后闸口不再返回 `turn-retry`，此时续发是「状态已离开重试链」的结果，不是绕过本条阻断。
2. **模型隔离与绝对不自动切模型**：
   - 重试过程严格锁定当前会话的 `meta.engine`、`meta.modelId` 与思考深度配置，绝不进行任何自动换模型操作；
   - 避免未授权切换贵模型或降级弱模型破坏输出质量。
3. **赛马会话严格排除**：
   - 赛马角色会话（`meta.raceId` 存在）完全排除在自动重试之外；
   - 赛马任务的异常由 `RaceOrchestrator` 既有的初审采纳、重试与淘汰工作流统一仲裁。
4. **用户意图最高优先级**：
   - 重试退避期间，用户若手动键入新消息发送，或点击停止按钮、归档会话、关闭会话，自动重试定时器即刻取消，绝不与用户操作发生冲突。

### 6.1 恢复 / 撤销后队列续发（2026-11-09 补齐，同日审核补漏）

原实现只在 `turn.retry.recovered` 清除重试状态，队列派发全靠后续某个允许的派发触发点；Kimi KAP 若回合已收尾而对应 step 终态帧缺失，引擎侧链停在 `scheduled`、渲染层条目停在 `waiting`，`queueDispatchBlockReason` 持续返回 `turn-retry`，等待队列被无声扣留（且此后不再有事件来踢）。现约定：

- **引擎侧全终态结清（KAP）**：主 agent 回合进入终态时按状态分流 —— `completed` 走 `recoverRetries(agentId, wireTurnId)`、`cancelled` 走 `cancelRetries(agentId, wireTurnId)`、`failed` 走 `exhaustRetries(agentId, wireTurnId)`，三者都排在 `turn.ended` **之前**；`settleIdleTurns` / `handleRemoved`（回合消失）与 `resetWireProjection` / `resetAll`（投影重建、断线换代）同批结清。回合隔离只按 `chain.wireTurnId` 精确匹配。
- **一次收尾只上报一条**：`recoverRetries` 同一波只对一条链发 `turn.retry.recovered`，被同 step 新链取代的陈旧链静默置态。逐链上报会让渲染层重复触发派发。
- **中止不是自愈**：`cancelled` 走 `turn.retry.cancelled`（物化在 `buildKapInternalEvent`），不复用 `recovered` —— 否则错误卡会打出「（已自动恢复）」，把被中断的重试说成自愈。
- **渲染侧清后按闸口续发**：`turn.retry.recovered` / `turn.retry.cancelled` 清掉条目后，若该会话等待队列非空立即调用 `dispatchNextQueued`；`recovered` 仅在事件 `retryId` 与本条目一致时才清（provider 链与客户端链共用同一个渲染槽，迟到旧链不得清新条目）。真正发不发仍由 6 的单一闸口裁决：`running` / `sending` / `dispatching` / `background` 命中则 500ms 后重试；**用户停止闩锁与归档保护在 `dispatchNextQueued` 前置一次性 `return`，不武装重试定时器**。
- **出队到发送的在途闩**：`dispatchNextQueued` 出队即 `splice`，但 `sendPromptTo` / `setGoalTo` 要 500ms 后才调用、`sending` 那时才置位。这段窗口内任何重入（一次收尾连来的第二条结算事件、`recovered` 紧跟 `turn.ended`）都会再摘一条，绕开「一次只发一条、等下个回合收尾再发下一条」的串行语义；`queueDispatchArmed` 让窗口内重入判 `in-flight` 直接让位。
- **回归锚点**（均已验证可失败性，回退对应实现即红）：
  - `src/main/engine/kimi/kapTranscriptIngress.test.ts`：「成功回合收尾必须结清仍在 waiting 的 retry」「无关回合收尾不得结清其它回合的重试链」「同回合多条重试链只上报一条 recovered」「回合被中止（cancelled）必须撤销等待中的重试链并上报 cancelled」；
  - `src/renderer/src/store/chatStore.retryQueue.test.ts`：「recovered 后空闲会话自动派发队首且仅一次」「recovered 时仍在运行则不抢发，回合收尾后再发」「同一次收尾连来两条 recovered 只发一条」「回合中止（turn.retry.cancelled）清后同样续发队首」「陈旧链的 recovered 不得清掉更新中的条目」。
- **验证**：`npx vitest run src/main/engine/kimi/kapTranscriptIngress.test.ts src/renderer/src/store/chatStore.retryQueue.test.ts` → **2 文件 / 46 例全绿**（ingress 41 + retryQueue 5）；`typecheck:node` / `typecheck:web`(tsc 本体) / `typecheck:mobile` / `typecheck:tests` 0 错误；按契约 417 **未跑全量**。

---

## 7. 设置配置与跨端支持

在通用设置中新增「错误自动重试」控制卡片：
- **总开关（`enabled`）**：是否启用回合错误自动重试；
- **额外重试次数（`maxAttempts`）**：数值输入（1~10 次），**程序默认 5 次**；
- **最大退避时间（`maxDelayMs`）**：数值输入（1~30 分钟），默认 5 分钟；
- **429 限流处理（`rateLimitPolicy`，2026-12-13 新增）**：分段选择 `delay`（隔一会重试，默认）/ `never`（不自动重试）；说明文案明确「遇到 429 限流时先冷却隔一会再试，或直接停下；套餐/用量上限一律不自动重试」；
- 说明文案明确告知用户：“模型或网络返回错误时自动重试；重试期间与耗尽后均会阻塞等待发送队列，不会自动发送下一条，也不会自动更换模型。”
- 移动端 PWA（`mobile/src/pages/SettingsPage.tsx`）同步对齐配置项（含 `429 限流处理` 分段控件），支持跨端双向同步与防覆盖；文案统一取 `src/shared/i18n/errorRetry.ts` 的双端共享词条。

---

## 8. 关键改动文件清单
| `src/main/engine/turnRetry.ts` | **新增** | 瞬时与终态错误分类器 `classifyTurnError`，Full Jitter 指数退避延时计算 `computeTurnRetryDelay` |
| `src/main/engine/turnRetry.test.ts` | **新增** | 单元测试，覆盖各类网络错误、HTTP 5xx、假正常改判、终态错误排除与延时抖动区间 |
| `src/main/engine/SessionManager.turnRetry.test.ts` | **新增** | 状态机集成测试，覆盖起链、waiting 期无关错误与正常收尾事件隔离、running 期推进与 auth 终态拦截（6 例） |
| `src/renderer/src/store/chatStore.turnRetry.test.ts` | **新增** | 渲染层纯函数单元测试，覆盖 `turnErrorRetryInFlight` 各阶段判定与终态错误回归（5 例） |
| `src/main/config/settings.ts` | 配置升级 | 新增 `ErrorRetrySettings` 配置模型、消毒逻辑与默认值（`maxAttempts: 5`） |
| `src/shared/types.ts` | 类型定义 | 新增重试事件 `turn.retry.*`、视图状态 `TurnRetryViewState`、错误卡 `retry` 字段 |
| `src/shared/ipc.ts` | 协议扩展 | 新增 `IPC.sessionRetryCancel` 通道及请求类型 |
| `src/preload/index.ts` | 预加载桥 | 暴露 `sessionRetryCancel(sessionId)` 预加载接口 |
| `src/main/ipc.ts` | 主进程 IPC | 注册 `IPC.sessionRetryCancel` 处理器，桥接 `SessionManager.cancelAutoRetry` |
| `src/main/engine/SessionManager.ts` | 核心编排 | 接入重试生命周期管理、waiting 期事件绝对隔离、未读状态机守卫（重试中 `unread: false`）、就地取消与中断处理 |
| `src/renderer/src/store/chatStore.ts` | 状态归约 | 监听重试事件更新错误卡状态、`turnErrorRetryInFlight` 终态未读保真、`queueDispatchBlockReason` 队列阻塞（2026-11-09 起含 recovered / cancelled 清后续发与 `queueDispatchArmed` 出队在途闩）、就地取消方法 |
| `src/renderer/src/store/queueDispatchDiagnostics.ts` | 闸口真源 | `queueDispatchBlockReason` 返回阻断原因（含 `turn-retry`）、`in-flight` 派发结局与结构化诊断日志 |
| `src/main/engine/kimi/kapTranscriptIngressBase.ts` / `kapTranscriptIngressTasks.ts` | 引擎侧结清 | 终态三分解（`recoverRetries` / `cancelRetries` / `exhaustRetries`）、回合消失与投影重建出口同批结清（2026-11-09 补齐） |
| `src/renderer/src/components/MessageItem.tsx` | UI 交互 | 错误卡重试倒计时、执行中展示、恢复成功标签、耗尽后重试当前任务按钮、「取消」按钮及操作回调 |
| `src/renderer/src/components/SettingsView.tsx` | 设置面板 | 桌面端通用设置面板新增「错误自动重试」控制区块与说明 |
| `src/renderer/src/i18n.ts` | 多语言 | 补齐重试中英文文案（`errorRetry*` 系列词条） |
| `src/main/engine/turnRetry.ts` | 策略升级（2026-12-13） | 硬配额 `HARD_QUOTA_RE` / `isHardQuotaMessage`、`isRateLimit429Error`、`parseRetryAfterMs`、`evaluateTurnErrorRetry`（60s / 3 次 / 超长熔断）、`evaluateBlockedEngineRetry`、`BlockedRetryTurnGuard` |
| `src/main/engine/EngineAdapter.ts` | facet 扩展 | 新增 `RateLimitPolicyAware` / `BlockedRetryAbortable` 及 `asBlockedRetryAbortable` |
| `src/main/engine/session/sessionEventRouter.ts` | 集中总闸 | `turn.retry.scheduled` 拦截（硬配额 / `never`）、唯一终态 error、后续 retry 帧与公告抑制、确认失效后 `escalate` 强停、按回合通知去重 |
| `src/main/engine/lifecycle/retryChain.ts` | 调度 | 显式等待 `explicitDelayMs` 与指数退避基准分离（只正向抖动、不乘 2^n、不被 `maxDelayMs` 压短） |
| `src/main/engine/session/sessionRetryRouter.ts` | 调度 | 429 冷却参数落链、`retryAutoRetryNow` 立即点火、`fireTurnRetry` 仅 running 补结算 |
| `src/main/engine/{omp,pi,kimi,opencode}/*` | 引擎强停 | 严格强停 facet 实现（`abortBlockedRetry`）+ 回合 / transport 代际复核 |
| `src/main/engine/{codex,claude,dsh}/*` | 引擎入口拦截 | 最早重试帧处 `BlockedRetryTurnGuard.intercept` + 回合代际复核（三引擎 `emitsRetryFrames: false`） |
| `src/shared/domain/settings.ts` / `src/main/config/settings.ts` / `settingsSanitizers.ts` | 设置 | `ErrorRetryRateLimitPolicy` 与 `rateLimitPolicy`（默认 `'delay'`） |
| `src/shared/i18n/errorRetry.ts` | **新增** | 双端共享重试 / 429 文案基座（`errorRetryZh` / `errorRetryEn`） |
| `src/shared/ipc.ts` / `src/preload/index.ts` / `src/main/ipc/session.ipc.ts` | 协议 | `IPC.sessionRetryNow`（`session:retry-now`）与 `sessionRetryNow` 预加载接口 |
| `src/main/remote/*` | 跨端 | `session.retryNow` 路由、`rateLimitPolicy` 设置投影与增量 patch 校验、runtime `retry.reason` / `canRetryNow` / `remainingMs` 投影 |
| `src/renderer/src/components/stream/leaves/ErrorCard.tsx` / `src/renderer/src/store/continueTurnAction.ts` / `chatStore.ts` | 双端 UI | 限流冷却文案、「立即重试」仅 `canRetryNow === true`、`triggered:false` Toast、`expectedRetryId` 代际清态 |
| `mobile/src/components/MessageBubble.tsx` / `src/pages/SessionPage.tsx` / `src/store/remoteRuntimePush.ts` | 双端 UI | 同一套倒计时 / 立即重试 / 取消、`remainingMs` 重锚、归档只读隐藏、按 `turnId` 精确归属 |

---

## 9. 验证与回归记录

1. **重试状态机与未读判定专项测试验证**：
   - 运行 `npx vitest run src/main/engine/SessionManager.turnRetry.test.ts src/main/engine/turnRetry.test.ts src/renderer/src/store/chatStore.turnRetry.test.ts`：15 项测试全部通过（15/15 PASS）；
   - 验证 SessionManager 状态机：验证起链、退避等待（waiting）期无关错误回合不推进计数、waiting 期无关正常收尾不误判 recovered、running 期认领回合正常推进、running 期无关回合不推进、auth 终态不可重试错误不起链；
   - 验证 chatStore 判定：验证 `turnErrorRetryInFlight` 在 waiting/running 返回 true，在 exhausted、已恢复、成功收尾及无重试条目的终态错误下恒返回 false；
2. **全量静态类型检查**：
   - 运行 `npm run typecheck`（`typecheck:node` 与 `typecheck:web` 双配置 + `hooks-guard`）：100% 编译通过，无类型错误与 Hook 违规；
3. **重试链结清 × 等待队列（2026-11-09 补齐，含审核补漏）**：
   - `npx vitest run src/main/engine/kimi/kapTranscriptIngress.test.ts src/renderer/src/store/chatStore.retryQueue.test.ts` → **2 文件 / 46 例全绿**（ingress 41 + retryQueue 5）；
   - 新增 6 条锚点均验证**可失败性**（回退对应实现即精准转红）：无关回合隔离、多链只上报一条、cancelled 结清与物化、双 recovered 只发一条（在途闩）、cancelled 清后续发、陈旧链不清新条目。
4. **交互与场景覆盖验证**：
   - 验证网络错误触发自动重试时，会话列表不出现未读红点；
   - 验证等待倒计时与执行中点击「取消」按钮，重试状态即刻停止，定时器安全释放；
   - 验证重试成功后原错误卡展示 `（已自动恢复）`，会话恢复正常交互；
   - 验证终态错误（如 auth 失败）发生时，即使重试功能全局开启，也立即点亮未读红点并弹出错误通知；
   - 验证重试耗尽后正确亮起未读红点并弹出错误通知，队列安全阻断。
---

## 10. 429 限流与硬配额二分、引擎内重试统一阻断（2026-12-13）

### 10.1 用户现场与判据

用户附截图报「识别到错误是 429 就不用自动重试了吧，或者推迟，隔一会重试？设计下」。现场：`omp` 接第三方 API 返回 `HTTP 429` + `type=rate_limit_error`，正文写明「已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量」，界面却立即进入 `1/5` 自动重试倒计时。

**判据：功能设计遗漏（三处）** ——

1. **同一 429 被当成一种语义**：分类器把产出点显式 `transient: true` 排在最前，硬额度文案被上游随手标的 `retryable: true` 短路；只有 `quotaExhausted: true` 才拦得住，而第三方 API 的中文 429 文案不会带该标记。
2. **真 429 与 5xx 共用短退避**：统一 5s 起步（`5s → 10s → 20s → 40s → 80s`），连撞同一个分钟级 RPM / TPM 滑动窗口。
3. **闸门装错了位置**：策略判定只挂在 `turn.ended` 之后的宿主 `RetryChain` 上，而引擎进程内自建重试（7 家各有入口）完全在闸门视野外 —— 只拦宿主链等于没拦。

### 10.2 二分判定与分类优先级（`src/main/engine/turnRetry.ts`）

- **硬配额签名 `isHardQuotaMessage` / `HARD_QUOTA_RE`**：`已(达到|触及|超过|超出)…(用量|额度|套餐)上限`、`Token Plan … (用尽|耗尽|不足|超限)`、`(升级|购买|充值)…(套餐|积分)`、`余额不足`、`insufficient_quota`、`exceeded your current quota`、`billing/spend/usage/plan/monthly/weekly limit`、`quota exhausted|depleted`、`upgrade your plan`、`balance is too low` 等。**要求明确耗尽谓词**，「未达到 / 剩余 / 仅提到上限」等信息性文案不命中；`TRANSIENT_ERROR_CODES` 与 `antigravity-transient` 先排除，保住 Antigravity 通用 `check quota` 的切号 / 重试语义。
- **限流识别 `isRateLimit429Error`**：认 `status === 429`、结构化限流码（`ratelimitexceeded` / `provider.rate-limit` / `rate_limit_error` / `too_many_requests` / `throttling` 等）与中英文文本（`rate limit` / `too many requests` / `rpm|tpm` / `请求频繁` / `触发限流` / `速率限制` / `并发上限`），并排除文件行号形态的 `:429`。
- **`classifyTurnError` 判定次序（越靠前越是真值）**：① `transient: false` 与 `quotaExhausted`；② 结构化终态码 `TERMINAL_ERROR_CODES` 与硬配额文案；③ 429 策略为 `'never'` 且命中限流；④ `transient: true` 与结构化瞬时码白名单；⑤ 文本表与 HTTP 429 兜底。

### 10.3 冷却策略：普通 429 走长档，显式等待不参与退避放大

`evaluateTurnErrorRetry` 在分类通过后额外产出 429 冷却参数：

- **无上游提示**：`suggestedDelayMs = max(60_000, initialDelayMs)`、`suggestedMaxAttempts = 3`（与用户 `maxAttempts` 取较小者），跨过常规 1 分钟窗口又不会无限挂起；
- **有上游提示**（`parseRetryAfterMs`）：支持 `retry_after_ms`、`Retry-After: 120`、`Retry-After: 1m500ms` / `1m 30s`（复合单位按最长文本优先，`ms` 先于 `m`）、`try again in 45s`、`resets in 20m`、中文「N 分钟后重试」；取 `max(15s, 解析值 + 2s)` 作本次冷却；
- **超长熔断**：解析值超过 `max(10min, maxDelayMs)` 直接判 `cooldownTooLong` 不挂机等待（例如「resets in 50m」）；
- **与指数退避彻底分离（`src/main/engine/lifecycle/retryChain.ts`）**：显式等待写 `explicitDelayMs`，调度时只做 `0 ~ +10%` 正向防惊群抖动，**不乘 2^n、不被普通 `maxDelayMs` 压短、不向下穿破下限**，消费即清；后续该链再遇普通 5xx 才回落到 `baseDelayMs` 指数档。

### 10.4 引擎内重试统一闸门

**两层拦截，同一套语义**：

1. **集中总闸（`src/main/engine/session/sessionEventRouter.ts`）** —— 对会投递重试帧的引擎（`emitsRetryFrames: true`：`omp` / `pi` / `kimi` / `opencode`）在 `turn.retry.scheduled` 处按 `evaluateBlockedEngineRetry` 判定，命中即：① 补发**唯一** `error(transient: false)`（已有同回合 error 则就地升级为终态）；② 压掉同回合后续 `turn.retry.*` 帧、重试公告与重复 error；③ 优先调用 `BlockedRetryAbortable.abortBlockedRetry(turnId, { escalate })`，无该 facet 时退回 `cancelEngineRetry()` / `cancel()`。
2. **引擎最早重试入口（`emitsRetryFrames: false`：`codex` / `claude` / `dsh`）** —— 在收到引擎重试信号的当下用同一守卫 `BlockedRetryTurnGuard.intercept` 拦截，不发布重试帧、不发公告、补终态 error，并按自身能力取消（claude `api_retry` / `api_error`、codex `error{willRetry:true}`、dsh `llm/retry`）。

**共享守卫 `BlockedRetryTurnGuard` 的不变量**：

- 单回合**只发一次**终态 error；
- 取消严格区分 `in-flight` / `confirmed` / `failed` —— **绝不把被拒或失败的取消当成已确认去重**（否则引擎真实重试继续跑，而本端以为已停）；
- 取消已确认后若引擎仍推进（`attempt` 递增、换新 `retryId`、或异步确认后再来帧），立即作废旧确认并携带 `escalate: true` 直达静默强停；
- 「确认失效后的强停」与「普通取消失败重试」**分开计数**，强停永远不会被 3 次普通上限吞掉；
- 所有 `await` 之后、发升级 RPC 前、kill / dispose 前都重新校验「同一适配器代次 + 同一活跃回合（OMP 另加同一 transport）」，陈旧操作只记日志退出，**不得中止新回合**。

**七引擎接线要点**：

| 引擎 | 闸门入口 | 严格强停实现 |
|---|---|---|
| `omp` | `onAutoRetryStart` 命中即发 `abort_retry` | `abortBlockedRetry`：校验 `abort_retry` / `abort_and_restore_queue` / `abort` 的 `success`；升级路径核对 `activeTurn.id` 与**发起时的 transport**；全失败静默强停（`suppressExitEmit = true`）后再结清，不产生第二条 `omp-exit` |
| `pi` | `auto_retry_start` / `agent_end(willRetry)` | `abortBlockedRetry`：校验 `res.success`，按 `attempt` 决定 `abort_retry` 还是升级 `abort`；升级失败 `settleCurrentTurn('error') + terminate()`；去重标记只在 `startTurn()` 换代重置，`settled` 后迟到帧忽略 |
| `kimi` | transcript `scheduleRetry` | `abortBlockedRetry`：`prompt:abort` → `session:cancel` → 均失败则 `host.stop()` 并以 `error` 结清回合（不吞错 resolve） |
| `opencode` | `engineRetry` 调度 | `abortBlockedRetry`：`interrupt` 校验 `res.ok`，失败先以 `error` 结清本地回合再停共享 host（不补发 `server-exited`） |
| `codex` | `error{willRetry:true}`（含自发后台回合） | adapter 侧取消前校验 `hasActiveLocalTurn + child`；后台回合按 `localTurn` 消费阻断态、以 `stopReason: 'error'` 收口且不双发错误 |
| `claude` | `api_retry` / `api_error` | adapter 侧入口与失败回包全链路 `isTargetActive()`；`control_response` 错误强停 |
| `dsh` | `llm/retry` | `runBlockedRetryAbort`：`session/cancel` 失败可重试并有界，升级后强停；`turn/end(error)` 在阻断态不重复投影错误，自发回合同样以 `error` 收口 |

### 10.5 立即重试与双端错误卡

- **IPC `session:retry-now` / RPC `session.retryNow`**：`retryAutoRetryNow` 只认宿主 `RetryChain`，`waiting` 态清定时器立即点火并防重复触发；无链返回 `false`。
- **按钮可见性**：桌面 `ErrorCard` 与手机 `ErrorBubble` 仅在 `retry.canRetryNow === true` 时渲染「立即重试」—— 引擎自发重试帧不写该字段，`undefined` 不得当成可执行（否则点击必然 `false`，表现为按钮无反应）。
- **失败反馈**：`triggered: false` 与 IPC / RPC 异常都弹 Toast 并重新对账 runtime；取消动作 IPC reject 时保留状态并提示（不再乐观清空）。
- **代际安全清态**：取消 / 立即重试先捕获操作时的 `retryId`，回包只允许清同一代（`patchTurnRetryClear`），迟到的旧回包不会清掉新一代重试链。
- **倒计时锚点**：手机把主进程 `remainingMs` 重锚为本地 `nextAt` 并移除该字段，重挂载不回跳。
- **其他双端收口**：耗尽文案用实际次数 `attempt ?? maxAttempts`；归档只读视图不注入三个重试回调（按钮不渲染）；错误卡按 `turnId` 精确匹配，目标卡不在尾窗时不再错绑最近一张旧卡。

### 10.6 设置与跨端投影

- `ErrorRetryRateLimitPolicy = 'delay' | 'never'`，`ErrorRetrySettings.rateLimitPolicy` 默认 `'delay'`；主进程 `DEFAULTS` 与 `settingsSanitizers` 同口径（非法值回落默认，旧配置缺字段按 `'delay'`）。
- 远程设置投影与增量 patch 校验同步保留该字段（桌面 / 手机双向同步不丢），`RateLimitPolicyAware` 让适配器在引擎重试入口实时读取当前策略（改设置立即生效，无需重启会话）。
- 桌面设置「429 限流处理」分段控件（`隔一会重试` / `不自动重试`）与手机设置页同一套文案键（`src/shared/i18n/errorRetry.ts`）。

### 10.7 错误通知时机

回合内 `error` 的 OS 通知延后到 `turn.ended` 重试分类落定之后再发：可自动恢复的错误（含普通 429 冷却）不提前打扰，只有终态错误与重试耗尽才通知一次。`turn.retry.exhausted → 崩溃兜底（无 turn.ended）`、`turn.ended → 迟到 exhausted`、重复 `session.status(error|closed)` 按回合去重，各只发一次。

### 10.8 回归锚点与验证

- **策略与状态机**：`src/main/engine/turnRetry.test.ts`（硬配额 / `500ms` / `1m500ms` / 429 长冷却与超长熔断 / `BlockedRetryTurnGuard` 三态与 1→2→3→4 连续升级）、`src/main/engine/SessionManager.turnRetry.test.ts`（硬配额不起链、普通 429 长冷却、`retryAutoRetryNow`、双结算防护、集中总闸 Cancelable / 非 Cancelable 双路、代际升级、通知去重）、`src/main/engine/lifecycle/retryChain.test.ts`（显式等待不翻倍 / 不向下抖动 / 消费即清）。
- **引擎适配器**：`omp/OmpAdapter.test.ts`、`omp/ompTurnLifecycle.test.ts`、`pi/PiAdapter.test.ts`、`pi/piAdapterEvents.test.ts`、`kimi/KimiKapAdapter.test.ts`、`kimi/kapTranscriptIngress.test.ts`、`opencode/OpencodeAdapter.test.ts`、`opencode/engineRetry.test.ts`、`codex/CodexAdapter.test.ts`、`codex/codexTurnStream.test.ts`、`claude/ClaudeAdapter.test.ts`、`claude/claudeSystemRouter.test.ts`、`dsh/DshAdapter.retryNotice.test.ts`。
- **双端与跨端**：`src/renderer/src/components/MessageItem.errorCard.test.tsx`、`mobile/src/components/MessageBubble.errorDetail.test.tsx`、`mobile/src/pages/SessionPage.retry.test.tsx`、`mobile/src/store/remoteRuntimePush.ordering.test.ts`、`mobile/src/pages/SettingsPage.parity.test.tsx`、`src/main/remote/settingsProjection.test.ts`、`src/main/remote/rpcHandler.settingsPatch.test.ts`。
- **验证**：`scope:check` 通过（本任务 80 个改动文件全在允许面内）；`npm run lint` 91 ≤ 基线 105；`NODE_OPTIONS=--max-old-space-size=4096 npm run typecheck` 四段（node / web 含全链静态与架构守卫 / mobile / tests）exit 0；定向 `npx vitest run` **42 文件 / 1494 例全绿**；按契约 417 **未跑全量**。
- **待用户实测**：① 真机撞套餐 / Token Plan 硬上限 → 零重试零倒计时、单张错误卡、开启通知时只弹一次，后台不再发请求；② 普通 429 → 双端「限流冷却中 N/3」倒计时、立即重试可跳过冷却、取消可停、耗尽显示实际次数；③ 切到「不自动重试」后引擎与宿主都不再续跑；④ 取消在途时切 OMP 审批档或开新回合，新 transport / 新回合不被旧请求失败误停，且无额外 `omp-exit` 错误卡。

---

> [← 返回功能索引](../index.md)
