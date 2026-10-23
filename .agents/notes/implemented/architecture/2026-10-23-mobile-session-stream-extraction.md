# 手机端会话窗口/流式回显 Hook 未落地（Step D）

## 背景

Gemini 4 Argon 对 `refactor/stream-kernel` 的评审提出 Step D：把 `SideChatOverlay` 复制自
`SessionPage` 的尾部窗口拉取、三段式 refetch、向上分页与流式回显管线抽成
`mobile/src/hooks/useMobileSessionStream.ts`，让两端共用。

## Alternatives considered

- **全量共用 Hook（评审建议）**：被否。`SessionPage` 的 `loadOlder/refetch` 与以下事务强耦合：
  `jumpLock` 定位事务、`enqueueWindowUpdate` 串行窗口提交、`capturePrependAnchor` /
  `windowCommitPinRef` 前插补偿、`adaptivePageLimit` / `learnPageBytes` 自适应页长、
  `queueAutoLoad` / `loadAllOlder` 自动续载、`sessionGenRef` 代次校验、`pending` + `queued`
  对账。`SideChat` 则是 `forkSeedCount` 边界 + 固定 150 条 + 直接 `setMsgWindow`。任何
  统一 API 都会退化成大量 `mode` 分支或改变一端行为（分页错位、视口拉扯、历史丢失）。
- **只抽 SideChat 一份 Hook**：被否。`SessionPage` 仍保留原实现，等于把两份复制变成
  「Hook + 原实现」两份，违反契约 202 禁止半迁移。
- **先抽安全子集（如 REFETCH_DELAYS 常量 / 纯 merge 函数）**：已具备。`messageWindow.ts`
  的 `mergeTailWindow/mergeOlderWindow/mergeGapWindow/olderPageAnchorId` 已是双端共用纯函数；
  再抽调度器无法覆盖两端的事务差异，收益不足。
- **保留现状并记录阻塞点（最终选择）**：不新增死代码、不做半迁移；等后续把 SessionPage
  的定位/窗口提交事务先抽成显式状态机，再评估共用。

## 结论

本轮不落地 `useMobileSessionStream`；`SessionPage.tsx` 与 `SideChatOverlay.tsx` 的窗口实现
保持原样，行为零变化。后续若重启 Step D，前置条件是先把 `jumpLock` / `windowCommitPinRef` /
`sessionGenRef` / 自适应页长收敛为可注入的显式策略，而不是在 Hook 内写 `if (isSessionPage)`。
