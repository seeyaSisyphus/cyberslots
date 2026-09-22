# 后台子卡终态归属：加载期收敛唯一真源 + omp 引擎死亡扫卡

> 2026-09-22 · 用户报障「omp 派发的几个后台 subagent 任务，cancel 的判定时机有问题」

## 现象

真实数据复盘（会话消息文件里 `turn16` 的 6 张 fan-out 子卡 `call_…::0..5`，模型 `gateway/deepseek-v4:high`）：

- **磁盘上这 6 张恒为 `in_progress`** —— `@shared/messageFold` 的 turn.ended 兜底显式豁免 `content.background` 卡（「跨回合在引擎侧后台运行，真实终态由引擎后续事件驱动」），主进程折叠口径正确；
- **用户一点进会话，6 张全变 Canceled** —— 而此刻后台子任务仍在引擎侧跑（会话状态是 `idle`，不是 `running`）；
- 改判只在渲染层内存里：主进程消息库与磁盘仍是 `in_progress`；且改判产物会并入 live 列表、**按 id 覆盖持久化真值**，此后连 `force` 重水合也拿不回真态（**粘住、不可逆**）。

## 根因（三处同源遗漏）

1. **渲染层 `hydrateSession` 有一份手写的「加载期终态改判」**：判据只有会话状态（`running/starting/awaiting`），而后台子代理/后台命令**跨回合在跑时会话状态本就恒为 idle** —— 「后台还在跑」被当成「进程已死」，一点进会话就把仍在运行的卡涂成 Canceled。
2. **omp 适配器从不发 `canceled`，也没有引擎死亡时的开卡清收**（claude 有 `cancelOpenSubagentCards`、opencode 有 hostExit 扫卡）→ 这些卡的终态没有任何合法来源；唯一「顺手」给出终态的就是上面那份**视图层**改判：口径不一致、时机不可预期（取决于是否水合 / LRU 是否卸下）、结果不可逆。
3. **会话销毁路径（undo/close）按仓库口径刻意不 emit**（「销毁不广播」：dispose 的迟到事件不得回写已摘引用的会话）→ 这批判残的唯一收尾人就是加载期收敛；而 `close()` 当时不淘汰消息库，驻留命中即返、**收敛永不重跑**。

## 落地

### ① 终态收敛的唯一真源 = 主进程消息库的加载期收敛

`chatStore.hydrateSession` 删掉那份手写改判（含 `streaming:false` 归一 —— 同一归一主进程收敛里已有），改为**原样采用** `sessionMessagesGet` 送来的消息。

判据：只有主进程知道「引擎是否真的死了」（它按 adapter 驻留/淘汰判定，且与磁盘、手机端同口径）；渲染层的水合是**纯读视图合并**，不得自行改判终态。同 `@shared/messageFold` 的分工：引擎活着时由引擎事件驱动终态，引擎确已死才由加载期收敛收尾。

> 反例警告：**不要把 background 豁免加进加载期收敛**。收敛只在「引擎已死」时跑（非驻留才重载，而 `suspendAdapter` 要求 `idle` + `bgAlive=0` 且会 dispose 进程）；豁免会让硬崩/强杀后残留的卡永远转圈 —— 那正是收敛存在的理由。

### ② omp 引擎死亡扫卡（`OmpAdapter.cancelOpenSubagentCards`）

把「已开卡且未结算」的 fan-out 槽位收成 `canceled`（`background:false` / `receipt:false` / 文案「子代理随引擎进程停止而中断」），走 `settledTools` 终态守卫：

- 调用点两处：`child.on('exit')`（意外退出与看门狗强杀共用入口）、`respawnForApproval()` 杀旧进程前；
- **`dispose()` 刻意不调用**（对齐 claude/codex/opencode 的「销毁不广播」口径，残留交加载期收敛）；
- 只收**未结算**槽位：已收终态的卡不得翻成「被中断」（回填的产物正文比 canceled 更全，翻掉不可逆）；
- 台账 / 槽位**刻意不删**（同 kimi「不删视图」）：进程刚死时管道里可能还有在途帧，父 id 的 update 必须继续路由进 `fanoutUpdate` 才不会被当成新工具卡发出幻影父卡；而**已关联 agent 名**的槽位，迟到的真产物仍能按「终态→终态允许纠正」把 canceled 覆盖成 `completed` + 正文（`fanoutSlotForAgent` 按 agent 名命中槽位；从未关联过的 agent 不再认领已结算槽位）。

### ③ `SessionManager.close()`：让加载期收敛真正发生

- `await this.messageStore.evict(sessionId)`（同 `suspendAdapter` 一样淘汰消息库，但那里是 fire-and-forget，这里**必须 await**）：下次读取按磁盘重载 → 跑加载期收敛 → 残留进行态收 `canceled`，桌面/手机/磁盘三方同口径；**写链必须先落地**，否则会与随后的 `delete()` 抢同一个 rename 目标（已删文件复活成孤儿）。
- 有残留时（`bgAlive > 0 || bgPending > 0`）把会话 `bgAlive/bgPending` 归零并广播 `background.status {change:'reset', alive:0, pending:0}`：adapter 摘引用后不会再发 `background.status`，不复位则侧栏「后台运行中」徽标与队列放行判据（`canDispatchQueuedNow`）会被一个已不存在的后台任务长期挡住。**刻意用 `reset` 而非 `timeout`**：渲染层对 reset 不踢派发队列（同引擎重启口径），回退/关闭后不替用户自动发排队消息。

## 口径（后续改动须遵守）

1. `content.background` 卡的终态只能来自三处：**引擎自己的事件**、**适配器死亡扫卡**（会话仍存活时）、**「引擎确已死」的加载期收敛**。视图层不得按会话状态自行判断。
2. 引擎死亡路径分两类：**会话仍存活**（崩溃/看门狗/适配器内重启）→ 适配器当场发终态；**会话被销毁**（undo/close/delete/suspend）→ 不广播，由加载期收敛接手 —— 因此 `close()` 必须淘汰消息库。
3. 收敛是「**读路径不回写磁盘**」：视图/手机立刻拿到收敛结果，磁盘随下次快照同口径（不引入读触发的写放大）。

## 验证

- `npm run typecheck` 全绿（`hooks-guard` / `check-reuse` / `ui-guard` 均 OK）；
- 定点：`OmpAdapter.test.ts` 新增 5 例（未结算收 canceled / 已收终态不翻 / 迟到真产物覆盖 canceled / respawn 接线 / dispose 不 emit）、`SessionManager.messageStore.test.ts` 新增 2 例（close 后重载收敛、bg 计数归零 + reset 广播）、`chatStore.hydrateOwnership.test.ts` 新增 2 例（水合不改判）；
- 全量 vitest（本轮最后一次实跑，工作区含并发会话在途测试文件）：**4347 用例仅 1 红** —— `resolveClaude.test.ts`（本机 `settings.json` 别名映射漂移的已知环境依赖，非本轮改动）；更早一轮全量里另见 `SessionManager.userStopped.test.ts` 的 Windows 清理竞态（`afterEach` 的 `rmSync` 报 ENOTEMPTY），复跑未再现（该用例不碰 `close()` 路径，单独跑 5 passed）。

## 知情项（未修，按证据分级）

- **codex 崩溃路径无扫卡等价物**（child exit 不发 `canceled`）：其跨回合后台子卡在「崩溃且不 close」窗口内会一直转圈，直到 close/delete/suspend 淘汰或应用重启。建议按 codex 自己的单一收口 `closeSubagentCard(thread, 'canceled')` 补 —— 但它同时承担「子代理用量入池」语义，**须先真机探针**再动用量口径。
- **omp fan-out 子代理是否计入 `bgAlive`** 取决于派发回执（`details.async`）是否到达：未到达时侧栏「后台运行中」徽标缺位（既有口径：只向「少计」方向容错，不在本次改动面）。
- 扫卡的 **child exit 接线点无直接测试**：本仓测试环境不起真实子进程，只能直调私有扫卡方法（覆盖水平与 `ClaudeAdapter.test.ts` 的既有做法一致）。删掉 `child.on('exit')` 里那一行不会有用例变红。
