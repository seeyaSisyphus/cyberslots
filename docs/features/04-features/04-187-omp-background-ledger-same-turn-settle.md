# 4.187 OMP 引擎后台任务账本同回合轮询终态收账与 ACP 空闲期缺口闭环

## 1. 业务背景与用户诉求

用户在使用 OMP（Oh My Pi）引擎执行涉及后台长命令（如 `npm test`、`tsc` 构建检查、多子代理协作等）的任务时反馈：
- 会话中当轮任务明明已经结束，且模型已在正文中给出了最终回答，但输入框上方持续常驻显示「后台任务运行中」（`bgPending.alive > 0`）；
- 侧栏与总控台的会话完成通知被无限期延迟（`turn ended with background pending; completion deferred`）；
- 若用户后续不再向该会话发送新的提问，该会话的后台挂起标记和 BrandSpinner 将永久停留在运行中状态，严重破坏用户对任务执行状态的真实感知。

随后用户在「腾讯云ASR免费额度」会话中再次反馈类似现象：「任务结束了还说后台任务执行中。如果是 omp 引擎问题则无需修复」。

---

## 2. 根因剖析与功能设计遗漏

经过深入对照 CyberSlots 会话日志、`OmpAdapter.ts` 状态机与 oh-my-pi 核心源码（`@oh-my-pi/coding-agent`）的完整时序链条，定位出两层深浅不同的成因：

### 2.1 功能设计遗漏：同回合 hub 轮询消费导致后续注入被上游抑制
在原版设计中，`OmpAdapter` 的后台挂起账本（`bgAlive` 降级嗅探）仅规划了三种收账时机：
1. **注入接续回合开启（`ensureBackgroundTurn`）**：后台作业跑完，引擎发起自发接续回合汇报；
2. **下个 prompt 回合起点兜底**：用户发送下一条消息时清零；
3. **引擎重启或 reset**。

然而，实测发现：当模型在**同一回合内**自主调用 hub 工具（`hub wait`、`hub jobs`、`hub cancel`）轮询等待并消费了后台作业结果时，omp 引擎源码 `buildJobResult`（`tools/hub/jobs.ts`）会对已呈终态的作业执行 `acknowledgeDeliveries`，从而**主动抑制后续的结果注入**。
- 这导致预期的「自发接续回合」永远不会触发；
- 若用户当次提问已达成目标并不再输入新消息，第 2 点的「下个回合起点」也永远不会到来；
- 适配器旧设计将「注入接续回合必定到来」作为唯一完成信号，漏掉了「模型同回合内自主轮询已消费」这一关键生命周期分支，导致 `bgAlive` 永久挂 1。此属典型的**功能设计遗漏收口**。

### 2.2 协议层缺口：ACP 模式空闲期事件抛弃（上游 omp 引擎设计边界）
在第二阶段针对「腾讯云 ASR」会话的深度排查中，追踪到另一类特殊场景：
- 作业 `bg_3`（长耗时编译检查）被 omp 的 `bash.autoBackground` 后台化后，当前主回合自然结束（`stopReason: 'end_turn'`）；
- 作业在随后的**空闲期（Agent Idle）**真实执行完毕；
- 然而查看 omp 源码（`packages/coding-agent/src/modes/acp/acp-agent.ts`）：其核心事件调度函数 `#handlePromptEvent` 前置声明了硬守卫：
  ```ts
  if (!promptTurn || promptTurn.settled) return;
  ```
  即只要主 prompt 回合已收尾（`settled`），内部所有的进度事件、yield 队列刷新均直接丢弃；常驻的 `#handleLifetimeEvent` 仅转发模型与思考档位变更。
- 因此，当后台作业在「回合已结束、无新 prompt 在飞」的空闲窗口完成时，omp 在 ACP 协议面上**对客户端完全不产生任何网络事件**。

---

## 3. 核心修复与状态收拢（`src/main/engine/omp/OmpAdapter.ts`）

针对 2.1 节的功能设计遗漏，在 `OmpAdapter.ts` 中重构后台任务账本机制，由粗粒度的标量计数升级为具名精准收账：

### 3.1 具名作业账本与类型管理
将适配器内部的 `bgAlive` 改为基于 `Map` 驱动的动态派生属性：
```ts
/** 跟踪中的后台作业表：jobId -> 作业类型（'bash' | 'task' 等）。 */
private bgJobs = new Map<string, string>();
/** 无法提取 jobId 的匿名后台作业计数（向后兼容兜底）。 */
private bgAliveAnon = 0;

get bgAlive(): number {
  return this.bgJobs.size + this.bgAliveAnon;
}
```

### 3.2 回合内在途终态嗅探（`sniffBackgroundSettle`）
在每次接收到 `tool_call_update` 时，除嗅探启动（`sniffBackgroundDispatch`）外，同步执行在途终态嗅探：
1. **Task 聚合终态回执**：全量 spawn 收齐后，`details.async.state` 变为 `completed` 或 `failed`，精准结清该任务并从 `bgJobs` 移除；
2. **Hub 快照逐笔核销**：解析 `details.jobs[]`（来自 `hub wait` / `hub jobs`）或 `details.cancelled[]`（来自 `hub cancel`）。若快照中作业状态非 `running` 且命中当前跟踪中的 `jobId`，立即结清减记；
3. **Task 批次防误伤隔离**：`task` 型作业批次在 hub 快照中虽然单个 spawn 可能显示 completed，但整批是否收齐必须严格依赖聚合回执（①），因此 hub 快照明确跳过 `task` 类型，防止过早误收。

### 3.3 状态广播与无感收尾
- 结清广播事件采用 `change: 'timeout'` 而非 `terminated`，避免渲染层向用户弹出已无意义的「结果将在本轮结束后自动接续」误导公告；
- 保留原有自发接续回合开启（`ensureBackgroundTurn`）、下回合起点（`turn-start`）及引擎重启作为安全网兜底。

---

## 4. ACP 空闲期缺口专项排查与决策闭环

针对 2.2 节定位到的 omp ACP 协议空闲期静默问题，严格恪守工程设计原则：
1. **拒绝客户端虚假超时**：曾评估是否增加「回合结束后 N 分钟强行清零」的客户端兜底，但该做法具有严重副作用：若后台运行的是真实的长期开发服务（如 `npm run dev` 启动的 Web 服务），硬编码超时会导致运行中的服务徽标被错误抹除，破坏状态真实性；
2. **决策闭环**：在协议面缺乏事件通知时，「作业在空闲期已完成」与「作业真实长期运行中」在客户端侧不可区分。遵循用户明确裁决「如果是 omp 引擎问题则无需修复」，不在客户端引入破坏状态语义的黑盒定时器；
3. **自愈机制验证**：该状态为纯内存态，用户在会话中发送下一条消息时，新回合起点的 `turn-start` 机制将自动同步结清账本，或通过重启应用立即消除。

---

## 5. 研发规范与契约沉淀

在根目录 `AGENTS.md` 中更新「后台挂起账本终结减记与绝对超时契约」，正式将 OMP 适配器纳入统一的后台账本终结减记规范：
- 引擎后台任务挂起账本（如 CodexAdapter `bgAlive`/`backgroundActiveAgents`、OmpAdapter `bgJobs`/`sniffBackgroundSettle`）在启动嗅探后，必须在观测到子代理终态或同回合 hub wait/jobs/cancel 终态快照时即刻精准减记；
- 严禁仅依赖起跑清零或注入接续回合，杜绝父回合内消费完成时发生假阳性无限挂起死锁。

---

## 6. 自动化回归与测试验证

在 `src/main/engine/omp/OmpAdapter.test.ts` 中新增 4 个专属单测覆盖收账全路径：
1. `hub wait/jobs 快照终态 → 回合内收账（omp 抑制注入后不再永久挂「后台任务运行中」）`：验证同回合 hub wait 返回 completed 后 `bgAlive` 归零且派发 `timeout` 状态；
2. `hub 快照仍 running 不收账；未跟踪 jobId 终态不广播`：验证运行态与无关任务不发生误收；
3. `task 聚合回执翻终态（details.async completed）→ 收账`：验证聚合 details 驱动的批量收账；
4. `task 型作业不被 hub 快照误收`：验证 fan-out 主 spawn 先完成时不被 hub 快照过早结清。

全量验证结果：
- `OmpAdapter.test.ts` 全部 47 项单测 100% 通过；
- `npm run typecheck`（Node + Web 双配置 + hooks-guard 静态守卫）全绿无报错。

---

## 7. 收账路径④：bash 作业前台返回带内收账与 running 残帧注册守卫（根治等待队列整夜死锁）

### 7.1 真实事故排查与带内返回场景实证

在 2026-09-13 的真实开发场景中，用户执行涉及 `npm run build:mobile` 的长命令：
1. **自动后台化决策**：omp 根据 `bash.autoBackground` 判定将该 bash 命令转入后台作业（如 `bg_4`）；
2. **前台完整返回**：然而该命令在短时间内执行完成，其完整结果随原 `tool_call` 工具卡**前台同步返回**（宿主卡状态直接翻转为 `completed`，且文本内容为完整的构建产物日志，**没有任何** `Backgrounded as job` 标识）；
3. **running 残帧滞后到达**：引擎派发作业时的 `state: 'running'` 派发回执稍后异步到达。适配器旧逻辑只要看到 `state: 'running'`，便无条件将 `jobId` 登记进 `bgJobs` 存活表；
4. **收账路径全盘失效与整夜死锁**：
   - 由于结果已在原工具卡前台送达，模型知晓命令已完成，**不会调用 `hub wait` / `hub jobs` 轮询**（路径③ 失效）；
   - 结果不是通过异步注入接续回合送达，**不会触发自发接续回合**（路径① 失效）；
   - 适配器 `bgJobs` 产生假阳性挂账（`bgAlive = 1`），当轮 `turn.ended` 恒带 `backgroundPending: true`；
   - 渲染层发送队列因检测到后台挂起而无限期扣留后续排队指令；且由于无超时兜底，会话整夜处于死锁挂起状态（实证整整卡住一整夜），直至次晨用户手动发送 steer 消息才通过 `turn-start` 兜底清账。

该故障属于典型的**后台作业账本生命周期模型功能设计遗漏**：旧设计仅考虑了「作业在后台长久跑、模型轮询 hub 或等异步接续注入」的典型形态，漏掉了「作业虽被引擎标记后台化、但结果实际已随原调用前台带内送达，且 running 派发回执延迟到达」的时序交错分支。

### 7.2 核心实现（`src/main/engine/omp/OmpAdapter.ts`）

为彻底根除迟到残帧挂账与前台返回死锁，在 `OmpAdapter.ts` 中引入第 ④ 条收账路径 —— **带内收账与 running 残帧注册守卫**：

1. **反向索引与台账升级**：
   将 `bgJobs` 的值结构由纯字符串 `type` 升级为包含宿主调用反向引用的结构体：
   ```ts
   private readonly bgJobs = new Map<string, { type: string; toolCallId: string; expiresAt: number }>();
   ```
   建立后台作业 `jobId` 到其发起工具调用 `toolCallId` 的一对一反向映射。

2. **真后台化标记台账（`toolBgReceiptMarked`）**：
   引入 `toolBgReceiptMarked: Set<string>` 标记集合与双通道文本提取辅助函数 `toolUpdateText`：
   - 经 omp 源码实测，真正留在后台运行的 bash 工具卡，其终态回执文本必定携带 `Backgrounded as job` 标识；
   - 前台同步返回完整结果的工具卡则绝不带此标识；
   - 在每次 `tool_call` / `tool_call_update` 事件的最前置，检查文本是否包含该标识并记录进 `toolBgReceiptMarked`，作为区分「结果带内送达」与「真后台化」的单一真源判据。

3. **迟到 running 残帧注册守卫（`sniffBackgroundDispatch`）**：
   在派发回执嗅探入口增加前置拦截守卫：
   ```ts
   if (
     type !== 'task' &&
     toolCallId &&
     !this.toolBgReceiptMarked.has(toolCallId) &&
     (this.settledTools.has(toolCallId) ||
       ['completed', 'failed', 'canceled'].includes(mapStatus(String(u.status ?? ''))))
   ) {
     log.info('engine.omp', 'background dispatch skipped — result already delivered in-band', {
       jobId: typeof jobId === 'string' ? jobId : undefined,
       toolCallId,
     });
     return;
   }
   ```
   若宿主卡已处于终态（或本帧 update 自带终态）且从未出现过后台化标记，明确该作业结果已在带内送达，直接拒绝登记迟到的 running 残帧回执，杜绝假账入库。

4. **宿主终态带内即时结清（`settleInBandBackground`）**：
   在工具卡翻转终态时（`status === 'completed' | 'failed' | 'canceled'`），若该卡未出现过后台化标记，立即调用 `settleInBandBackground(toolCallId)`：
   - 遍历 `bgJobs`，精准结清所有挂在该 `toolCallId` 名下的非 task 作业；
   - 若有作业被结清，立即向渲染层广播 `background.status`（`change: 'timeout'`），重置 `bgAlive` 计数；
   - 即使 running 残帧在终态之前已被登记，宿主卡终态瞬间亦能即刻将其核销。

5. **Task 型作业形态豁免**：
   对于 `task`（子代理）类型作业，「派发即完成」回执卡是其固有正常形态（卡上文本为任务书或派发确认，执行结果由后续异步事件注入或聚合回执返回）。因此守卫与即时收账均明确跳过 `type === 'task'`，避免破坏正常的子代理跨回合后台运行生命周期。

6. **只向「少计」方向容错原则（Fail-Open）**：
   带内收账与守卫策略严格恪守「只向少计方向容错」的设计原则：即使未来 omp 引擎修改了后台回执标记文本或回执语义，最坏情况仅为真后台作业被提前销账（优雅降级退回旧版本无后台跟踪状态），绝不会向「多计卡死」方向出错导致等待队列无限期死锁。

### 7.3 自动化回归单测（`OmpAdapter.test.ts`）

在 `src/main/engine/omp/OmpAdapter.test.ts` 中新增 4 项专属回归测试：
1. `宿主卡已终态无标记 → 迟到 running 残帧不登记（不留挂死假账）`：断言宿主工具已 completed 且无标记时，随后到达的 running 残帧被守卫拦截，`bgAlive` 恒为 0，零广播；
2. `running 先登记后前台结果到 → settleInBandBackground 即时结清收账`：断言 running 回执先登记（`bgAlive=1`），随后前台结果以无标记翻转 completed 时，带内收账立即触发核销，`bgAlive` 归零并广播 `change: 'timeout'`；
3. `真后台化（带有 Backgrounded as job 标记）→ 正常登记不被带内收账误结清`：断言携带标记的真后台作业正常登记，即便宿主卡 completed 也不会被带内收账误结清，台账正确保留；
4. `task 终态卡不被带内收账误伤（task 仍走注入/聚合回执）`：断言 task 派发回执翻 completed 时，不触发带内收账，保留 `bgJobs` 供聚合回执与接续回合收账。

---

## 8. 2026-09-17 深度加固：空闲期注入型完成盲区实证、生命周期上界超时自动收账与 session_busy 有界退避重投
### 8.1 真实事故排查与协议盲区深度实证

2026-09-17 用户在使用 OMP 引擎时连续反馈两起严重阻断体验的线上事故：
1. **后台任务假阳性无限挂死（会话 `66d0b857`）**：用户执行含长任务的会话，`bg_18` 与 `bg_19` 两条后台 bash 作业在 07:24~07:25 派发，其中 `bg_18` 在 120s 超时后被引擎杀死（实证 `Command timed out after 120 seconds`）、`bg_19` 也随之完成。然而 07:26 之后**没有任何后台任务在跑**，CyberSlots 界面却永久挂载「后台任务运行中」，07:41 用户发送新消息收尾时仍判定 `background pending; completion deferred`，导致会话完成系统通知与 `completedAt` 盖章被推迟了十余分钟；
2. **用户新提问静默丢失与红字假报错（会话 `a7728558`）**：在作业 `bg_7` 完成后，用户发送接续提问「好了」，但该消息被标为红色错误回合（`stopReason: 'error'`），消息文本丢失且**从未送达引擎**，被迫重复打字。

通过新编写的实机探针 `scripts/probe-omp-async-bg.mjs` 与交通日志 `traffic-run2-continuation.jsonl` 双重比对核实，彻底查清了深层根因：
- **上游 omp 18.1.18 源码实证**：omp 的 ACP 适配器（`packages/coding-agent/src/modes/acp/acp-agent.ts`）在没有开放 `promptTurn` 时，其 `#handlePromptEvent` 前置直接返回（`if (!promptTurn || promptTurn.settled) return;`）；而后台作业完成时的 `async-result` 注入根本没有 ACP wire 映射通道。因此，作业在空闲期完成后，引擎内部自发发起的「接续回合」对外部客户端**完全不发射任何网络事件**（客户端处于全盲状态）；
- **现有收账机制全盘失效**：此前实现的同回合 hub 轮询（路径③）和带内送达守卫（路径④）仅能覆盖「模型自主收账」或「结果随工具前台返回」的场景，面对「注入型完成」两路皆空；
- **`session_busy` 拒绝本质是消息未送达**：在客户端全盲的接续回合执行期间，若用户通过客户端调用 `session/prompt` 发送新消息，omp 会抛出 `AgentBusyError`，映射为 ACP JSON-RPC `-32003 RequestError`（`data.reason = 'session_busy'`）。此前适配器未针对忙状态做重试，直接将其作为普通异常抛出判为回合错误，造成了极其恶劣的「用户消息丢失」故障。

### 8.2 收账路径⑤：声明超时驱动的生命周期硬上界（`details.timeoutSeconds`）

为根除假账永久挂死，在 `OmpAdapter.ts` 引入第 ⑤ 条收账路径 —— **生命周期硬上界定时自动结清**：
1. **工具超时提取**：在 `sniffBackgroundDispatch` 嗅探派发回执时，提取 `rawOutput.details.timeoutSeconds`（引擎自身对 bash 等命令超时即杀，实证输出 `Command timed out after N seconds`）作为该作业的硬生命周期上限；未声明超时的作业（如 task / eval 等）取 15 分钟绝对上限（`BG_LIFETIME_FALLBACK_MS = 15 * 60_000`）；
2. **宽限期与定时器重挂（`armBgLifetime`）**：在超时基础上统一增加 15 秒宽限（`BG_LIFETIME_GRACE_MS = 15_000`，吸收进程退出与清理延迟），计算出绝对过期时间戳 `rec.expiresAt`；
3. **到期自动结清（`sweepBgLifetime`）**：到点自动将已过期的 `jobId` 从 `bgJobs` 剔除（匿名账 `bgAliveAnon` 同样按最早过期点结清），并发射 `change: 'timeout'` 的 `background.status` 广播，触发会话完成收口与 `completedAt` 盖章；
4. **互不干扰与早退撤销**：若后台作业在硬上界到达前已通过 hub 轮询、带内返回或下回合起点结清，`armBgLifetime` 会重新扫描并自动重排或清除定时器，杜绝重复收账；
5. **容错方向原则**：生命周期上界严格恪守「只向少计方向容错」的工程原则，最坏情况仅为提前停止后台指示，绝不把假账挂成永久死锁。

### 8.3 `session_busy` 有界指数退避重投（`promptWithBusyRetry`）

针对接续回合导致的 `-32003 session_busy` 冲突，重构 `prompt()` 发送链路：
1. **忙拒特征判定（`isAcpSessionBusyError`）**：
   ```ts
   function isAcpSessionBusyError(err: unknown): boolean {
     const e = err as { code?: unknown; data?: { reason?: unknown }; message?: unknown } | null;
     if (e && typeof e === 'object') {
       if (e.code === -32003) return true;
       if (e.data && typeof e.data === 'object' && e.data.reason === 'session_busy') return true;
     }
     return /already processing|session_busy/i.test(String(e?.message ?? err ?? ''));
   }
   ```
2. **有界指数退避**：遭遇忙拒时不发射 error、不关闭回合，而是按阶梯 `BUSY_RETRY_DELAYS_MS = [1_500, 3_000, 6_000, 12_000, 24_000, 30_000, 30_000, 30_000]`（累计约 136 秒重投窗口）原样重发同一条消息负载，直至引擎接续完毕空闲接单；
3. **用户中止即时响应**：在重投等待期间，若用户在界面点击了停止按钮（触发 `cancel()`），置位 `this.promptCancelRequested = true`；重投链路立即跳出退避循环，由调用方按 `stopReason: 'cancelled'` 收尾，不再向引擎发送，并允许用户重新编辑草稿；
4. **窗口耗尽兜底**：若 136 秒耗尽后引擎仍未空闲，方才向上抛出异常按常规错误收口，确保会话不无限期等待。

### 8.4 自动化回归单测（`OmpAdapter.test.ts`）

在 `src/main/engine/omp/OmpAdapter.test.ts` 新增 5 项专用单测（套件测试数增至 80 项全绿）：
1. `生命周期上界兜底：声明超时者到点收账，未声明者取绝对上限（假账不挂永久）`：验证 90s 超时任务在 90s+15s 宽限到达时精确结清，未声明的 task 在 15 分钟到达时兜底结清；
2. `生命周期上界与其他收账路径互不干扰（早于上界收账后定时器不再补发）`：验证 hub 轮询提前结清后，后续时间推进不再触发冗余广播；
3. `忙拒 → 不判错，退避后原样重投同一消息（消息不丢）`：模拟第 1 次 prompt 抛 `-32003`，退避 1.5s 后重投成功，断言零 error 事件且请求参数完全一致；
4. `重投窗口耗尽才按错误回合收尾`：验证持续忙拒场景下多次退避尝试，超时后最终收口；
5. `重投等待期间用户停止 → 立即按 cancelled 收尾且不再重投`：模拟退避等待中调用 `adapter.cancel()`，断言立即中断且 stopReason 为 cancelled。
