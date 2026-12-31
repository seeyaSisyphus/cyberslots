# 4.433 消息库坏尾降级自愈与手机端首屏读取失败显式错误态

> 代码提交：`9164762a1`
> 范围：`src/main/engine/messageStore*.ts`、`src/main/engine/messageJournalBuffer.ts`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/pages/session/useSessionMessages.ts`、`mobile/src/i18n/**`
> 契约：916（消息库降级标志复位口径）、918（手机端首屏确定性读取错误显式呈现）

## 一、背景与判据

用户反馈「某个对话在手机端 PWA 上一直加载不出来」（其余对话正常）。逐层核对后确认是两处独立缺陷叠加：

1. **主进程降级标志粘锁**：该会话快照完好，但 `journal.jsonl` 尾部残留 NUL 字节（进程被杀/磁盘中断留下的半帧）。恢复核按既定设计把它判为 `badTail` 并置 `degraded`；坏证据被 `retainCorruptCopy` 留存、坏尾行被跳过，但 `SessionState.degraded` 此后再无任何路径复位 —— 即使快照写平、坏 journal 被重置删除，内存态仍永久 `degraded: true`，于是 `session.getMessagesTail` 每次冷读都按契约 863 抛 `RemoteError(5001, 'session_messages_degraded')`。
2. **手机端无错误态**：`useSessionMessages` 首屏失败只有 `catch {}` 吞掉后交给 2.5s/15s 韧性补拉，确定性失败（5001）与瞬态网络抖动在 UI 上完全等价，页面永久停在「加载中…」转圈。

判据：**主进程侧属实现与既定设计不符的纯代码缺陷（降级标志无复位路径，不进功能流水、活跃避坑表 30 行已满且为单次实现自纠，按黄金判据未登记）；手机端侧属功能设计遗漏补齐（漏了确定性错误的错误态与手动重试入口）**。

## 二、主进程：降级标志的生命周期收口

### 1. 区分「仅坏尾」与「快照损坏 / IO 读错」

`recoverSnapshotAndJournalAsync` 的返回结构新增 `ioErr: boolean`（`snapReadErr !== undefined || jrnReadErr !== undefined`，另一分支取 `jrnRes.err !== undefined`），把原本只能从 `degraded` 布尔里猜的语义显式化：

- `messageJournalBuffer.ts` 新增纯叶 `classifyRecoveryDegradation({ badTail, snapshotCorrupt, ioErr?, degraded? })` → `{ degraded, badTailOnly }`：
  - `snapshotOrIo = ioErr || snapshotCorrupt`；`degraded = degraded || snapshotOrIo || badTail`；
  - `badTailOnly = degraded && badTail && !snapshotOrIo` —— **只有快照完好且无 IO 读错的坏尾才允许后续解除**。
- 纯叶 `degradedStateFields` / `shouldMarkInitialDirty` / `clearDegradedAfterReset` / `scheduleBadTailHealTask` 统一收在 `messageJournalBuffer.ts`（同时满足 `arch-budget-guard` 对 `messageStore.ts` / `messageStoreRecovery.ts` 的分支数上限）。

### 2. 坏尾必须标脏，否则永不自愈

`shouldMarkInitialDirty(rec, degraded, badTailOnly) = rec.reconciled || rec.replayedJournal || (degraded && badTailOnly)`。

关键点：坏 journal **即使含 0 条合法 op**（整段纯 NUL）也必须标脏 —— 否则「不脏 → 从不写快照 → 坏 journal 与 `degraded` 永久滞留」，实现与行为再次分叉。

### 3. 加载后的下一微任务补一次静默压缩快照

`MessageStore.scheduleBadTailHealSnapshot(sessionId, st)`（同步 `state()` 与异步 `stateAsync()` 两条入口都接）：

- `scheduleBadTailHealTask` 用 `queueMicrotask` 而非定时器：避开 `replaceAll` 同拍双写，也不留任何定时器句柄；
- 触发前逐项复核 `!shuttingDown && !deleting.has(id) && !isEphemeral(id) && states.get(id) === st && !st.snapInFlight && degradedFromBadTailOnly`（对象身份守卫，防淘汰/换代后误写）；
- 实跑 `snapshot(sessionId, { reason: 'quiet-compact' })` 并吞掉异常：失败不改变内存态，下一次真实写链仍会重试。

### 4. 只有「快照写平 + journal 重置都成功」才解除

`runSnapshotPass` 里 `resetJournal` 成功后调用 `clearDegradedAfterReset(st)`，它**只在 `st.degradedFromBadTailOnly` 为真时**清 `degraded` 与 `degradedFromBadTailOnly`。由此得到四条不可解除的边界（守契约 862）：

| 场景 | `degraded` | 是否会因后续快照而解除 |
|---|---|---|
| 仅 journal 坏尾/锚点异常（快照完好、无 IO 读错） | true + `degradedFromBadTailOnly` | 是（写平 + 重置成功后解除） |
| 快照损坏 `snapshotCorrupt` | true，无 `degradedFromBadTailOnly` | 否（永不解除） |
| 快照 / journal 非 ENOENT 的 IO 读错 | true，无 `degradedFromBadTailOnly` | 否（永不解除） |
| `resetJournal` 失败 | 保持 true | 否（本次不解除，下次成功才解除） |

非驻留冷读（`readMessagesColdAsync`）语义不变：仍然诚实返回 `degraded: true`、**不删坏 journal、不写任何文件**；自愈只发生在驻留加载后的写链。

## 三、手机端：确定性读取错误显式上屏

- `useSessionMessages` 新增返回字段 `initialLoadError: 'degraded' | 'unstable' | null`。
- 首屏 `startInitialLoad` 的 `catch` 只在**代次一致**（`gen === sessionGenRef.current`）且 `err instanceof RpcError && err.code === 5001` 时记录：`err.message === 'session_messages_degraded'` → `'degraded'`，其余 5001（如 `session_messages_unstable`）→ `'unstable'`。非 5001 的瞬态失败**仍保持轻量「加载中…」**，由 2.5s / 15s 韧性补拉接管。
- 清零点：首屏成功、后台韧性补拉成功、切会话 reset —— 三处都清零，避免桌面端愈合后错误态残留。
- `SessionPage.tsx` 的渲染分支：`items.length === 0 && !tailLoaded && initialLoadError` 时渲染 `role="alert"` 的无框错误卡（`data-testid="session-initial-load-error"`：警示图标 + 标题 + 分档说明 + 「重试」胶囊按钮 → 直接调 `startInitialLoad()`）；`tailLoaded` 仍为 `false`，发送按钮维持既有禁用口径。
- 新增 i18n 键（中英各 3 条）：`messagesLoadDegradedTitle` / `messagesLoadDegradedHint`（桌面端消息存储损坏或降级，建议先查看或重启桌面端）/ `messagesLoadUnstableHint`（桌面端消息更新过于频繁，暂未能一致性读取，请稍后重试）。

## 四、验证与待实测

按契约 417 未跑全量。定向回归：

- `src/main/engine/messageStore.test.ts`（70/70）、`src/main/engine/messageStoreColdRead.test.ts`（10/10）：新增用例覆盖 ①坏尾（含 1 条合法 op）冷读仍报 `degraded` 且不删 journal、驻留加载 + 自愈快照后 `degraded` 解除且坏 journal 被清、下次冷读 `degraded` 为空；②纯 NUL 0 条合法 op 的坏 journal 同样自愈；③`resetJournal` 失败不解除、后续显式快照成功才解除；④`snapshotCorrupt` 即使快照成功写入也保持 `degraded`；⑤`stateAsync` 路径同样传播并按期解除。
- `mobile/src/pages/SessionPage.initialLoadError.test.tsx`（3/3）：`5001 degraded`（禁用发送 + 点「重试」后恢复上屏）、`5001 unstable`、非 5001 超时保持「加载中…」。
- `typecheck`（node / web / mobile / tests）通过；`arch-budget-guard`、`scope-guard` 通过；`oxlint` 本任务 10 文件 0 error。

**待用户实测**（当前会话未重建打包桌面端、未部署 PWA）：

1. 重启一次桌面端 CyberSlots（旧实例内存里仍是 `degraded: true`），确认该对话在 PWA 可正常加载；
2. 使用含本次改动的桌面端 + PWA 后：坏尾会话在手机端应自动恢复上屏，不再永久转圈；
3. 若桌面端确实持续返回 5001，PWA 应显示「会话消息读取异常」+ 说明 + 「重试」按钮，发送按钮保持禁用；桌面端恢复后点「重试」或等后台自动重试即可上屏。

## 五、关键文件

- `src/main/engine/messageStoreRecovery.ts`：恢复结果补 `ioErr`。
- `src/main/engine/messageJournalBuffer.ts`：`classifyRecoveryDegradation` / `degradedStateFields` / `shouldMarkInitialDirty` / `clearDegradedAfterReset` / `scheduleBadTailHealTask`。
- `src/main/engine/messageStore.ts`：`SessionState.degradedFromBadTailOnly`、`stateFromRecovery` 双参透传、`runSnapshotPass` 内 `clearDegradedAfterReset`、`state` / `stateAsync` 后的 `scheduleBadTailHealSnapshot`。
- `mobile/src/pages/session/useSessionMessages.ts`：`initialLoadError` 记录与清零。
- `mobile/src/pages/SessionPage.tsx`：首屏错误卡与「重试」入口。
