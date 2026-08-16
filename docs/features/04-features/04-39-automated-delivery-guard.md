# 4.39 自动化输入安全门（Automated Delivery Guard）

- **功能定位（2026-08-16，功能设计补齐）**：CyberSlots 存在多条**程序代发**消息路径——定时任务、赛马各阶段、Antigravity 自动切号后的“继续”、赛马结果回流等。此前这些路径没有统一安全闸门：若会话正停在权限审批 / ask-user 提问弹窗上，自动 prompt 可能替用户作答；若回合正在运行，自动 prompt 也可能并发打断当前回合。现新增统一“自动化输入安全门”，让自动发送只在该发的时候发，不该发的时候排队/跳过/报错。
- **设计原则**：
  - 用户主动发送（composer / 明确点击）**不拦截**，保持既有行为；
  - 只有 `origin='auto'` 的程序代发受安全门约束；
  - `running` = 回合执行中，禁止再开新 prompt；
  - `awaiting` = 停在审批/提问弹窗，禁止注入，避免替用户作答；
  - `idle / starting / error / closed` 不额外拦截（prompt 自身的 `ensureRuntime` 负责等启动/恢复）。

## 核心实现

- 纯函数模块：`src/main/engine/automatedPromptGuard.ts`
  - `PromptOrigin = 'user' | 'auto'`
  - `automatedPromptBlockingStatus(status)`：返回 `running` / `awaiting` / `null`
  - `automatedPromptBlockedError(status, sessionId?)`：带哨兵 `AUTOMATED_PROMPT_BLOCKED` 的可读错误
  - `assertAutomatedPromptAllowed(status, origin)`：非 `auto` 恒放行；`auto` 且 `running/awaiting` 抛错
- 共享类型与哨兵：`src/shared/types.ts`
  - `PromptOrigin`
  - `AUTOMATED_PROMPT_BLOCKED`
  - `QueuedMessage.source` 扩展为 `'cron' | 'auto'`（自动消息转排队时保留来源语义）

## 主进程接入（写入边界双重校验）

- `SessionManager.prompt` 新增 `origin` 参数，默认 `'user'`：
  - prompt 开始前校验一次；
  - 视觉转写 / 引擎启动完成、真正写入引擎前**再校验一次**，防止长投递期间状态变化造成竞态；
  - slash command / promptSkill / 普通 prompt 三条分支都在 `markDispatched()` 前复验。
- `SessionManager.automatedPromptBlockingStatus(sessionId)` 供赛马等主进程编排方在回显前预检。
- `main/ipc.ts`：`sessionPrompt` 透传 `origin`；IPC 捕获到安全门哨兵时只记通道摘要，不把 prompt 正文带入错误日志。

## 已标记为自动来源的路径

| 路径 | 位置 | 被拦截时的行为 |
|---|---|---|
| 定时任务直接发送 | `src/main/cron/CronService.ts` | 主进程安全门抛错；绑定会话忙碌时原本已走 `enqueueCron` 排队 |
| 赛马各阶段角色 prompt | `src/main/race/RaceManager.ts` | 回显前预检拦截，避免留下“未发送的指令气泡”；编排器不自动重试 |
| Antigravity 自动切号后“继续” | `src/renderer/src/store/chatStore.ts` | 渲染层自动来源先转队列；主进程复验被拦则撤回乐观气泡并转队列 |
| Antigravity 非额度错误自动重试“继续” | 同上 | 同上 |
| 赛马结果回流宿主会话 | `src/renderer/src/store/chatStore.ts` `sendRaceResult` | 忙碌/等审批时降级为原有系统公告，不留下“未发送的结果卡” |
| 定时任务排队消息重新派发 | `chatStore.dispatchNextQueued` | 按 `QueuedMessage.source` 传回 `auto`，继续受安全门约束 |

## 被拦截后的消息保全

- **渲染层自动消息**（`sendPromptTo(..., 'auto')`）：
  - 本地先看 `running/awaiting`，是则直接 `enqueueTo(..., { source: 'auto' })`，不插乐观气泡；
  - 主进程复验被拦时，撤回刚插入的乐观气泡并转入同一 FIFO 队列；
  - 等回合/审批结束后由既有派发链路自动补发，消息不丢。
- **赛马**：`RaceOrchestrator.runTurnWithRetry` 识别 `AUTOMATED_PROMPT_BLOCKED` 后**不进入瞬时错误自动重试**，直接上报当前阶段错误，由用户处理审批后手动重跑。
- **赛马结果回流**：若宿主会话 busy，抛出哨兵错误由 `raceStore` 走既有降级公告，不硬闯。

## 相关改动文件

- `src/main/engine/automatedPromptGuard.ts` / `automatedPromptGuard.test.ts`
- `src/main/engine/SessionManager.ts`
- `src/main/ipc.ts`
- `src/main/cron/CronService.ts`
- `src/main/race/RaceManager.ts` / `RaceOrchestrator.ts`
- `src/renderer/src/store/chatStore.ts`
- `src/shared/types.ts` / `src/shared/ipc.ts`

## 验证

- `automatedPromptGuard.test.ts` 4 例全绿：`running/awaiting` 拦截、`idle/starting/error/closed` 放行、用户来源恒放行、错误消息带哨兵。
- `racePrompts.test.ts` 10 例全绿。
- 相关 `typecheck:node` 通过；web 侧受工作区其它 WIP 既有报错影响，本次改动文件未引入新类型错误。

> [← 返回总览](../index.md)
