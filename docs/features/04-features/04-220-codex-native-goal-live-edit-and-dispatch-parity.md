# 4.220 Codex 原生 Goal 运行时中途替换与双端分流闭环（supportsLiveGoalEdit 能力真源 · inFlight 非阻塞直发 · busy 编辑入口守卫 · 移动端同构与 RPC 穿透 · 契约 158）

## 1. 概述与设计背景

在 CyberSlots 架构中，Goal 目标模式用于驱动 AI 智能体执行长期自治任务（由底层 Goal Driver 跨多回合循环接力推进，直至目标完成或用户介入）。在长跑任务执行过程中，用户经常根据执行情况需要微调目标细节、修正约束或彻底更换目标方向。

在既有设计中，系统对处于执行状态（`inFlight` / `busy`）下的会话，将所有新发送的消息与 Goal 提交一律作为排队项推入 FIFO 等待队列（`enqueueTo`）。该策略在普通 Prompt 下能够有效防止并发争抢引擎，但在 Goal 模式下引发了严重的体验缺陷：
1. **丧失中途控制力**：用户点击 GoalBar 铅笔编辑新目标并点击发送后，新目标并没有替换正在执行的任务，而是被压入排队队列；只有当老目标把所有回合彻底跑完、甚至把错误方向做到底之后，新目标才可能出队，丧失了「中途纠偏」的现实意义；
2. **各引擎能力抹杀与误导**：不同引擎对 Goal 的管理机制存在本质差异（Codex 具备官方原生线程级目标元数据操作，支持不打断执行中的回合无缝替换目标；而部分引擎如 Kimi 替换需连坐杀回合，Claude/Antigravity 则是外挂模拟续跑）。一律排队的实现不仅抹杀了 Codex 原生强大的中途替换能力，还在不支持替换的引擎上让用户误以为编辑即可生效。

本项收口基于对各引擎底层 Goal 协议的深度核实与解耦，确立了 `supportsLiveGoalEdit` / `goalLiveEdit` 能力模型，在桌面端 Composer、移动端 GoalStatusPill、远程 RPC 与主进程适配层全面打通「Codex 原生 Goal 运行时中途替换与全链路状态机分流闭环」，并沉淀为工程契约。

---

## 2. 根因分析与黄金判据

### 2.1 各引擎底层 Goal 生命周期机制对比

经过对引擎底层协议与生命周期的权威审计，各引擎对 Goal 状态控制的能力矩阵如下：

| 引擎 | 中途替换（Live Edit） | 暂停 / 继续 | 底层实现性质与约束 |
|---|:---:|:---:|---|
| **Codex** | ✅ 原生支持 | ✅ 原生支持 | **全套原生**：`thread/goal/clear + set` 是线程级元数据 JSON-RPC 操作，与在跑回合正交；替换目标不打断当前在飞回合，当前回合结束后内置 goal driver 自动按新目标发起下一个续跑回合接力干活。 |
| **Kimi KAP** | ❌ 不支持中途替换 | ✅ 原生支持 | **驱动原生但替换有连坐副作用**：agent-core-v2 具备独立 goal driver 与 pause/resume 原生控制；但其 replace 机制必须前置调用 cancel，在 busy 状态下 cancel 会**连坐杀掉当前正在执行的回合**，无法实现非打断平滑替换。 |
| **Claude Code** | ❌ 不支持 | ⚠️ 客户端模拟 | **适配层模拟**：CLI `/goal` 命令本身存在，但强制续跑依赖适配层的 Stop hook 逻辑；`setGoal` 前置执行 `waitEngineQuiesce()` 阻塞等待，暂停为「下一棒起点才生效的软暂停」。 |
| **Antigravity** | ❌ 不支持 | ⚠️ 杀进程模拟 | **已冻结**：headless 无进程内暂停面，pause 等同杀掉当前进程，resume 为重发 `/goal` 重新拉起。 |

### 2.2 判据结论：功能设计遗漏与状态机分流收口

本项变更属于**功能设计遗漏与状态机分流收口**：
- 系统此前将「所有引擎的 Goal 均视为普通 Prompt 式排队任务」进行了一刀切处理，遗漏了“Codex 原生支持线程级目标替换，无需且不应入队等待”的架构设计；
- 在不支持中途替换的引擎（Kimi / Claude / Antigravity）处于执行中（`busy`）时，未对其 GoalBar 编辑入口施加守卫，导致用户在执行中点编辑后陷入「以为已生效、实际进队列、甚至连坐打断」的认知混淆；
- 补齐引擎能力感知、桌面与移动端发送分流、RPC 穿透与编辑入口守卫后，全链路能力面真实对齐，杜绝虚假交互。

---

## 3. 关键架构与实现细节

### 3.1 引擎层能力定义与快照投影（SSOT）

在引擎适配器抽象层中显式声明中途替换能力，并在会话构建时固化为能力快照下发：

1. **引擎适配器特征声明（`src/main/engine/EngineAdapter.ts` & `CodexAdapter.ts`）**：
   ```ts
   export interface EngineAdapter {
     // ...
     /** 是否支持在回合执行中途无损替换 goal（如 codex 原生线程级 thread/goal/set）。
      *  支持的引擎在 busy 时发送 goal 不入 FIFO 队列、直接调用 setGoal 替换；
      *  不支持的引擎（如 kimi 替换会连坐杀当前 turn、claude 为软模拟）在 busy 时
      *  隐藏编辑入口，发送则入队等待回合结束。 */
     readonly supportsLiveGoalEdit?: boolean;
   }
   ```
   `CodexAdapter` 显式声明：
   ```ts
   readonly supportsLiveGoalEdit = true;
   ```

2. **会话能力快照计算（`src/main/engine/SessionManager.ts`）**：
   主进程在 `buildAdapter` 完成后，将 adapter 的能力提取为会话元数据（`meta.capabilities`）：
   ```ts
   s.meta.capabilities = {
     goal: !!adapter.setGoal,
     steer: !!adapter.steer,
     fork: !!adapter.fork,
     compact: !!adapter.compact,
     swarm: !!adapter.setSwarm,
     goalLiveEdit: !!adapter.supportsLiveGoalEdit,
   };
   ```

3. **双端共享类型同构（`src/shared/types.ts` & `mobile/src/rpc/protocol.ts`）**：
   ```ts
   export interface SessionCapabilities {
     goal: boolean;
     steer: boolean;
     fork: boolean;
     compact: boolean;
     swarm?: boolean;
     goalLiveEdit?: boolean;
   }
   ```

### 3.2 桌面端 Composer 发送与 GoalBar 编辑入口精准分流（`src/renderer/src/components/Composer.tsx`）

桌面端根据会话快照与事务状态，进行双重分流控制：

1. **发送分流（直发替换 vs 入队等待）**：
   ```ts
   const goalLiveEdit = meta?.capabilities?.goalLiveEdit ?? meta?.engine === 'codex';

   // ... 在 send() 的 goalMode 分支中：
   // busy/投递/回退期间 goal 提交入 FIFO 队列 —— 否则主进程虽然会
   // 串行等待空闲，但可能抢在已排队普通消息之前动笔。
   // 例外：具备中途替换能力的引擎（goalLiveEdit，codex）且非回退事务时
   // 直发 —— 「替换原 goal 继续任务」而非排队等新 goal；回退事务在重置
   // 引擎绑定，直发会撞车，一律入队。
   if (inFlight && (undoing || !goalLiveEdit)) {
     useChatStore.getState().enqueueTo(sessionId, fullText, paths, undefined, { goal: true });
   } else {
     void useChatStore.getState().setGoal(fullText, paths);
   }
   ```

2. **GoalBar 编辑按钮门禁（`Composer.tsx` 的 `GoalBar`）**：
   ```ts
   {/* 编辑目标：仅在空闲状态、或引擎具备中途替换能力（goalLiveEdit，如 codex）时
       提供编辑入口；不支持中途替换的引擎（kimi/claude/agy）在 busy 时隐藏编辑按钮，
       防止误导用户以为可中途替换（kimi 替换会连坐杀在跑回合，claude 为软模拟）。 */}
   {(!busy || goalLiveEdit) && (
     <button
       type="button"
       onClick={() => { ... }}
       className="rounded p-0.5 text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
       title={t('goalEdit')}
     >
       <Pencil size={11} />
     </button>
   )}
   ```

### 3.3 移动端全链路同构与远程 RPC 穿透

1. **移动端 GoalBar 编辑门禁（`mobile/src/components/GoalStatusPill.tsx`）**：
   提取 `session.capabilities?.goalLiveEdit`，同样在 `(!busy || goalLiveEdit)` 门控下渲染编辑铅笔图标，非 Codex 引擎在 busy 期间静默隐藏。
2. **移动端发送分流（`mobile/src/pages/SessionPage.tsx`）**：
   在发送 Goal 时，对 `goalLiveEdit` 为 true 的会话，跳过本地兜底队列与桌面排队预检，直发 `session.goalSet` RPC 远程调用。
3. **远程 RPC 服务端放行（`src/main/remote/rpcHandler.ts`）**：
   `sessionGoalSet` 处理中，放行处于 `running`/`awaiting` 但具备 `goalLiveEdit` 的会话：
   ```ts
   const liveEdit = meta.capabilities?.goalLiveEdit ?? meta.engine === 'codex';
   const isBusy = meta.status === 'running' || meta.status === 'awaiting';
   // 支持中途替换的引擎（codex）在 busy 时直发替换，不报 4009；
   // 不支持的引擎仍报 4009 引导手机转入排队队列；
   // 但投递在途（dispatching）与回退事务（undoing）必须强拦截入队。
   if ((isBusy && !liveEdit) || isDispatching || isUndoing) {
     throw new RpcError(4009, 'session busy');
   }
   ```

---

## 4. 运行时语义与时序状态机澄清

为确保开发者与用户对中途替换的真实机制具有清晰一致的认知，在此明确三层时序语义：

1. **状态层（立即生效）**：
   调用 `setGoal` 后，CodexAdapter 通过 JSON-RPC 依次向 codex app-server 下发 `thread/goal/clear` 与 `thread/goal/set`。codex 线程上的目标立即更新，返回权威快照，客户端 GoalBar 立即同步新目标，对话流中插入「已作为 Goal 发送」气泡，这一步是毫秒级立即生效的。
2. **在跑回合（不被打断、正常收尾）**：
   替换目标发生时，当前正在执行的回合（包含已下发的模型输入与上下文）不会被强制打断，模型按当前这一棒的任务上下文跑完输出和工具调用。这种设计保护了在途计算成果，杜绝了暴力 cancel 导致的半截代码损坏。
3. **续跑回合（无缝按新目标接力）**：
   当前在跑回合自然结束后，Codex 底层的 goal driver 检查到线程上存在新的活跃目标，会自动拉起下一轮续跑回合（Next Turn），以新目标为核心提示词继续长跑任务。
4. **回退事务保护（强制入队）**：
   当会话处于提问级回退（`undoing`）期间，底层正在进行磁盘快照检出与引擎会话重建，此时无论引擎是否支持 live edit，一律强阻断直发并安全转入排队队列，杜绝并发重写引擎状态锁。

---

## 5. 研发与设计契约（沉淀至 AGENTS.md）

本次改进沉淀为 `AGENTS.md` **契约 158**：
> **引擎原生 Goal 运行时替换（Live Edit）与编辑门禁契约（强制）**：Goal 在执行中途（`busy`/`inFlight`）的实时替换能力严格由引擎适配层 `supportsLiveGoalEdit`（单一真源，Codex 官方原生支持）结合会话能力快照 `capabilities.goalLiveEdit` 判定；支持的引擎在执行中直发 `setGoal` 立即替换目标（当前回合不打断跑完、下一续跑回合按新目标接力）、GoalBar 保留编辑入口；不支持的引擎（Kimi 替换连坐杀回合、Claude 延迟软模拟）在 `busy` 时必须严格隐藏 GoalBar 编辑按钮，发送时强制入 FIFO 队列等待，杜绝虚假交互与连坐杀回合；会话处于回退事务（`undoing`）时为防重置冲突一律强制入队。

---

## 6. 全量验证与测试保障

1. **单元测试与集成测试**：
   - 运行相关测试套件 `src/main/remote`、`SessionManager.undo.test.ts`、`Composer.*.test.tsx`（138/138 项全部通过）；
   - 移动端全量测试套件（605/605 项全部通过）。
2. **静态类型与代码复用安全守卫**：
   - `npm run typecheck`（Node + Web 双配置、`hooks-guard` 501 个文件与 `check-reuse` 874 个文件）零报错通过；
   - 移动端 `npx tsc --noEmit -p mobile/tsconfig.json` 零报错通过。
3. **实机交互验证**：
   - 在 Codex 任务执行中（Running 状态下）点击 GoalBar 编辑铅笔，输入新目标并回车，GoalBar 立即原地更新为新目标，当前回合平稳跑完，下一回合以新目标继续接力输出；
   - 在非 Codex 会话中运行任务时，GoalBar 编辑按钮自动隐藏，空闲时恢复。

---

> [← 返回总览](../index.md)
