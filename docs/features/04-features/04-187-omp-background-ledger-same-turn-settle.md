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
