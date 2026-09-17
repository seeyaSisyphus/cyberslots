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

## 7. 2026-09-17 深度加固：空闲期注入型完成盲区实证、生命周期上界超时自动收账与 session_busy 有界退避重投

### 7.1 真实事故排查与协议盲区深度实证

2026-09-17 用户在使用 OMP 引擎时连续反馈两起严重阻断体验的线上事故：
1. **后台任务假阳性无限挂死（会话 `66d0b857`）**：用户执行含长任务的会话，`bg_18` 与 `bg_19` 两条后台 bash 作业在 07:24~07:25 派发，其中 `bg_18` 在 120s 超时后被引擎杀死（实证 `Command timed out after 120 seconds`）、`bg_19` 也随之完成。然而 07:26 之后**没有任何后台任务在跑**，CyberSlots 界面却永久挂载「后台任务运行中」，07:41 用户发送新消息收尾时仍判定 `background pending; completion deferred`，导致会话完成系统通知与 `completedAt` 盖章被推迟了十余分钟；
2. **用户新提问静默丢失与红字假报错（会话 `a7728558`）**：在作业 `bg_7` 完成后，用户发送接续提问「好了」，但该消息被标为红色错误回合（`stopReason: 'error'`），消息文本丢失且**从未送达引擎**，被迫重复打字。

通过新编写的实机探针 `scripts/probe-omp-async-bg.mjs` 与交通日志 `traffic-run2-continuation.jsonl` 双重比对核实，彻底查清了深层根因：
- **上游 omp 18.1.18 源码实证**：omp 的 ACP 适配器（`packages/coding-agent/src/modes/acp/acp-agent.ts`）在没有开放 `promptTurn` 时，其 `#handlePromptEvent` 前置直接返回（`if (!promptTurn || promptTurn.settled) return;`）；而后台作业完成时的 `async-result` 注入根本没有 ACP wire 映射通道。因此，作业在空闲期完成后，引擎内部自发发起的「接续回合」对外部客户端**完全不发射任何网络事件**（客户端处于全盲状态）；
- **现有收账机制全盘失效**：此前实现的同回合 hub 轮询（路径③）和带内送达守卫（路径④）仅能覆盖「模型自主收账」或「结果随工具前台返回」的场景，面对「注入型完成」两路皆空；
- **`session_busy` 拒绝本质是消息未送达**：在客户端全盲的接续回合执行期间，若用户通过客户端调用 `session/prompt` 发送新消息，omp 会抛出 `AgentBusyError`，映射为 ACP JSON-RPC `-32003 RequestError`（`data.reason = 'session_busy'`）。此前适配器未针对忙状态做重试，直接将其作为普通异常抛出判为回合错误，造成了极其恶劣的「用户消息丢失」故障。

### 7.2 收账路径⑤：声明超时驱动的生命周期硬上界（`details.timeoutSeconds`）

为根除假账永久挂死，在 `OmpAdapter.ts` 引入第 ⑤ 条收账路径 —— **生命周期硬上界定时自动结清**：
1. **工具超时提取**：在 `sniffBackgroundDispatch` 嗅探派发回执时，提取 `rawOutput.details.timeoutSeconds`（引擎自身对 bash 等命令超时即杀，实证输出 `Command timed out after N seconds`）作为该作业的硬生命周期上限；未声明超时的作业（如 task / eval 等）取 15 分钟绝对上限（`BG_LIFETIME_FALLBACK_MS = 15 * 60_000`）；
2. **宽限期与定时器重挂（`armBgLifetime`）**：在超时基础上统一增加 15 秒宽限（`BG_LIFETIME_GRACE_MS = 15_000`，吸收进程退出与清理延迟），计算出绝对过期时间戳 `rec.expiresAt`；
3. **到期自动结清（`sweepBgLifetime`）**：到点自动将已过期的 `jobId` 从 `bgJobs` 剔除（匿名账 `bgAliveAnon` 同样按最早过期点结清），并发射 `change: 'timeout'` 的 `background.status` 广播，触发会话完成收口与 `completedAt` 盖章；
4. **互不干扰与早退撤销**：若后台作业在硬上界到达前已通过 hub 轮询、带内返回或下回合起点结清，`armBgLifetime` 会重新扫描并自动重排或清除定时器，杜绝重复收账；
5. **容错方向原则**：生命周期上界严格恪守「只向少计方向容错」的工程原则，最坏情况仅为提前停止后台指示，绝不把假账挂成永久死锁。

### 7.3 `session_busy` 有界指数退避重投（`promptWithBusyRetry`）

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

### 7.4 自动化回归单测（`OmpAdapter.test.ts`）

在 `src/main/engine/omp/OmpAdapter.test.ts` 新增 5 项专用单测（套件测试数增至 80 项全绿）：
1. `生命周期上界兜底：声明超时者到点收账，未声明者取绝对上限（假账不挂永久）`：验证 90s 超时任务在 90s+15s 宽限到达时精确结清，未声明的 task 在 15 分钟到达时兜底结清；
2. `生命周期上界与其他收账路径互不干扰（早于上界收账后定时器不再补发）`：验证 hub 轮询提前结清后，后续时间推进不再触发冗余广播；
3. `忙拒 → 不判错，退避后原样重投同一消息（消息不丢）`：模拟第 1 次 prompt 抛 `-32003`，退避 1.5s 后重投成功，断言零 error 事件且请求参数完全一致；
4. `重投窗口耗尽才按错误回合收尾`：验证持续忙拒场景下多次退避尝试，超时后最终收口；
5. `重投等待期间用户停止 → 立即按 cancelled 收尾且不再重投`：模拟退避等待中调用 `adapter.cancel()`，断言立即中断且 stopReason 为 cancelled。
