# 4.6 执行心跳（网络中断可观察 + 本轮计时）

顶栏运行中显示（仅在会话 `busy` 时挂载）：

| 状态 | 文案 | 颜色 |
|---|---|---|
| 引擎刚有事件（<12s） | 绿点脉冲 `执行中 · Ns` | 墨色 |
| 等待授权（awaiting） | 黄色 `等待授权…`（独立分支，**不**走静默升级） | 黄色 |
| 12–44s 无引擎事件 | 黄色 `等待响应 Ns`（取代执行中 + 本轮计时） | 黄色 |
| ≥45s 无引擎事件 | 红色 `疑似停滞 Ns`（取代执行中 + 本轮计时） | 红色 |

数据源：
- `ui.lastActivityAt` —— 任意引擎事件（`noteActivity` 钩子）刷新一次，按引擎事件判「静默秒数」
- `ui.turnStartedAt` —— 仅在 **空闲→忙碌** 跳变时盖章的纯内存瞬态字段，按它算「本轮实时用时」
- `busy` prop —— `ChatView.Heartbeat` 的外部输入，含 sending/dispatching 在途与 `status==='running'/'awaiting'/'starting'`

## 本轮实时用时（`执行中 · Ns`）

`<12s` 静默区间内、且当前回合已盖章起点的，「执行中」后追加 `· 42s` / `· 1m30s` 表款——整数秒、满分钟补零稳宽度（`1m05s`）。`fmtTurnElapsed`（`ChatView.tsx:939`）独立成函数，与 `MessageList.fmtElapsed`（活动窗一位小数、防「Thought for 0s」）口径不同但语义对偶。

- 切换会话 / 切回本会话：起点在 store，重挂不归零
- 等待/停滞档已被静默秒数占用，本轮计时不混排
- 引擎空闲但 UI `sending` 在途（引擎启动期等投递）：盖过「执行中」档，本轮计时也照常走
- 跨引擎（claude / codex / kimi / omp / opencode / antigravity）口径一致

## `turnStartedAt` 盖章口径（store）

为什么用 store 字段、不按消息流推算：被杀死的回合永远等不到 `turn_end` 落地，重启续聊时若按「最后一个 `turn_end` 之后的首条消息」推算，会把旧消息当本轮起点、计时顶到几十分钟前——「执行中 · 70m」之类的残影。

字段 `ui.turnStartedAt?: number`（`chatStore.ts:107`），纯内存瞬态，**不参与消息持久化**，重启后自然为空、续聊从零起表。

### 跳变判定

`sessionTurnBusy(get, sessionId)`（`chatStore.ts:3224`）—— `status ∈ {running, awaiting, starting}` 或 `sending[sessionId]` 或 `dispatching[sessionId]` 任一为真即视为忙碌。`stampTurnStart` 在 `busy===false` 时盖章 `Date.now()`，忙碌中**不重盖**（避免被中途状态推进 / steer 注入 / 排队续发顶掉起点）。

### 盖章点（5 处）

调用方必须把 `stampTurnStart` 放在 `sending/dispatching/新状态` 置位 **之前**，否则守卫看到的已是忙碌态、永远盖不上：

| 路径 | 文件:行 | 触发 |
|---|---|---|
| `sendPromptTo`（用户发送） | `chatStore.ts:2224` | 渲染层点击发送 / 回车 |
| 赛马结果回投 | `chatStore.ts:2365` | `RaceManager.sendHostEcho` |
| `sessionGoalSet`（goal 下发） | `chatStore.ts:2951` | Composer goal 输入提交 |
| `session.dispatching` | `chatStore.ts:3854` | 主进程 `promptInner` 入口（cron / 回退重放等非渲染层来源） |
| `session.status` 兜底 | `chatStore.ts:3739` | 引擎自发回合（`wasTurnBusy===false && isBusyStatus(event.status)`），覆盖前 4 路都没盖章的极端 |

### 清除点（2 处）

| 路径 | 文件:行 | 触发 |
|---|---|---|
| `turn.ended` | `chatStore.ts:4066` | 渲染层 foldMessage 入口 mutateUi |
| 状态回落 | `chatStore.ts:3748` | `session.status === 'idle' \|\| 'error' \|\| 'closed'` —— 覆盖无 `turn.ended` 收尾的 closed / 后台回合 |

## 同款计时口径「不按消息流推算」的对照

- §4.20 赛马泳道计时（`RaceLane.tsx:167`）—— 早期实现同款按「最后一个 `turn_end` 之后首条消息」推算；本轮 store 化后未改泳道（赛马按 lane 隔离、独立 race 持久化、不存在被杀回合残影问题），但同一口径在主会话已修
- §4.18 GoalBar 计时锚点 —— 同源问题（`goalClockLedger` 模块级 Map 跨重挂载），2026-08-25 单独收口
- §4.45 claude 后台任务挂起账本 —— 不同的瞬态字段（`bgPending`），但「不参与持久化、重启后归零」的纯内存瞬态口径一致

## 重启后续聊的修复

修复前实现：Heartbeat 按「最后一个 `turn_end` 之后的首条消息」推算起点。断开 app 重启一个被杀的回合（远程控制 / 进程崩溃 / 用户强退）没有 `turn_end` 收尾，旧消息被误判为「本轮」起点 → 用户一续聊立刻显示「执行中 · 70m」。修复后：store `turnStartedAt` 重启清零（瞬态不持久化），续聊从零起表；纯内存语义与 lastActivityAt 等其他瞬态字段一致。

## 窄列单行化（顶栏紧凑档 + 12px 迟滞）

**背景 / 判据**：右 dock 打开或窗口收窄时中间列压到保底 `min-w-[340px]`，「疑似停滞 59s」/「Possibly stalled 59s」整串换行成两行、把 `h-12` 顶栏撑破；英文状态词更宽，再叠加 cwd chip 与 dsh 模式 chip 同排挤占，会话标题被压到只剩两三个字。原设计只按宽列规划了「状态词全量常显」，**没规划窄列档位** —— 属功能设计遗漏。

**改法**（纯决策收进 `src/renderer/src/components/chatHeaderLayout.ts`）：

- 顶栏拆两簇：左 identity（`flex min-w-0 flex-1 items-center gap-3`，装标题 / 锁 / 定时徽标 / `⋯` 菜单 / cwd chip / worktree 分支 / dsh 模式）+ 右 status（`flex shrink-0 items-center gap-3 whitespace-nowrap`，装用量 chip + Heartbeat），删掉原先的裸 `<div className="flex-1" />` 占位；重命名输入补 `min-w-0 max-w-full`，`⋯` 与定时徽标外层、worktree 分支钮补 `shrink-0`。
- `headerRef` 用 `useLayoutEffect` 在首帧绘制前同步测 `clientWidth`（避免 340px 先按宽档闪一帧），再挂 `ResizeObserver` 跟随后续变宽变窄；档位由纯函数 `resolveChatHeaderLayout(width, prev)` 求解，带 12px 迟滞防边界抖动；宽度 `0` / 未测量（jsdom、首帧）回落宽档。
- 紧凑档 Heartbeat 只留「圆点 + 秒数」（停滞 → `59s` + `bg-err`、等待响应 → `20s` + `bg-warn`、执行中 → 本轮用时 `1m03s` + `bg-ok`，尚无用时则只剩圆点），等待授权用短词 `hbAwaitingPermShort`（`待授权` / `Approve`）；完整状态 + 静默时长仍走 `<Tip>` 悬浮与根节点 `aria-label`，原生 `title` 一律移除。
- `12s` / `45s` 阈值、状态映射、文案、颜色、Tip 全部由 `resolveHeartbeatView()` 单一事实源给出（该模块同时导出 `HEARTBEAT_WAITING_SEC` / `HEARTBEAT_STALLED_SEC`），组件内不再重写阈值；`h-1.5 w-1.5 translate-y-px` 圆点光学校正、`fmtTurnElapsed` 输出、`bg-ok` / `bg-warn` / `bg-err` 语义一律不动。
- `<header>` 的 `flex h-12 shrink-0 items-center gap-3 px-5` 类名逐字保留（WCO 安全区契约锚点）。

| 档位（`header.clientWidth`） | Heartbeat | cwd chip | dsh 模式名上限 |
|---|---|---|---|
| `>= 492px` | 完整文案（`执行中 · 1m03s` / `等待响应 Ns` / `疑似停滞 Ns` / `等待授权`） | 显示 | `max-w-40` |
| `480–491px` | 迟滞带：保持进入前档位 | 显示 | 随档位 |
| `412–479px` | 紧凑（圆点 + 秒数 / `待授权`） | 显示 | `max-w-24` |
| `400–411px` | 紧凑 | 迟滞带：保持进入前档位 | `max-w-24` |
| `< 400px` | 紧凑 | 隐藏 | `max-w-24` |

**验证**：`src/renderer/src/components/ChatView.heartbeat.test.tsx` 覆盖档位与 12px 迟滞（±10px 来回抖动 6 轮不振荡）、`12s` / `44s` / `45s` 阈值边界、zh / en 双档文案、`<Tip>` 悬浮内容与 `aria-label`、零原生 `title`、头部两簇类名与重命名输入可收缩，以及 `ResizeObserver` 在 340 / 420 / 490 / 492px 四段的实际档位切换。jsdom 只能验类名与状态，真实像素级单行判定（`getClientRects().length === 1`、`header.scrollWidth <= header.clientWidth`）**待真机实测**。

> [← 返回总览](../index.md)