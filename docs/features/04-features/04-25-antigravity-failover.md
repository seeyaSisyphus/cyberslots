# 4.25 Antigravity 额度不足自动切号（阈值驱动 + 耗尽兜底，2026-07-30；2026-08-12 赛马断点续接 + 竞态修复）

## 触发与决策（保持）

- **两层触发（用户拍板：阈值检测为主、耗尽报错为兜底）**：① **主动·阈值**——每个 antigravity 回合**正常收尾**后，查当前活动账号余量（`agyActiveQuota`，60s 缓存），任一时间窗（5小时/7天）剩余低于阈值即预切，赶在耗尽前换号；② **反应式·兜底**——回合真因额度**耗尽报错**时（结构化标记 `quotaExhausted:true`，引擎在发 `turn.ended` 前完成核实），渲染层据此自动切号
- **挑号策略（`pickAgySwitchTarget` 纯函数）**：三道硬门槛 = 查得到(ok) + 非当前账号 + **两个时间窗剩余都 ≥ 阈值**（任一窗低就快堵，Claude 组双窗同时约束）；合格池按「**短板窗** min(各窗剩余) 最厚」优先（可用寿命由更紧的窗决定，短板最厚 = 切过去最耐用、最不易立刻再触发——阈值+buffer 门槛天然防抖，替代「切号次数上限」）；无合格目标则**不硬切**

## ★ 额度核实时机前移：turn.ended 同步带标记（2026-08-12，时序竞态修复）

- **问题**（2026-08-03 日志还原）：旧 `reportQuotaExhaustion` 在 `handleResult` 内 `void this.reportQuotaExhaustion(turnId)` 异步触发——`turn.ended(error)` 先于额度核实到达渲染层，赛马编排器 `runTurnWithRetry` 1.5s 后盲目重发 prompt（必撞同一没额度账号），等 `quotaExhausted:true` 事件到达时节阶段链已被反复重试打"死"；且切号扫全池耗时 ~3 分钟，期间第二次 `quotaExhausted` 事件被 `agyAutoSwitchInflight` 互斥锁静默吞掉，`raceResume` 只发一次空转
- **修复**（设计补齐，非纯代码 bug）：`handleResult` 命中泛化错误文案 `"Agent execution terminated"` 时，**先 `await probeQuotaExhaustion()` 核实额度（force 绕缓存、15s 超时），再发 `turn.ended`**——`turn.ended.quotaExhausted` 与回合终态**同步**到达，消除"结束先于核实"的竞态根因；同时 `AntigravityAdapter` 新增 `settleTurn()` 防重入闸门（`close` 事件在 probe 窗口内到达时让位给 `handleResult.then()`，由它发唯一的 `turn.ended`，不再补发第二条不带标记的重复 `turn.ended`）。额度未耗尽时仍补发本条无标记的裸 error 事件（含原始错误文案，不全吞）

## ★ 并发重入总闸 + 纵深防御（2026-08-12，防 rogue「继续」）

- **问题（真实事故「已冲线 + 没自动切号」）**：agy 引擎在中途 `error_message` 步（如 step 152/154/156）只 emit error **不 emit `turn.ended`**，回合其实还在跑 —— 旧 `chatStore` 的**非额度错误自动重试**分支没有赛马角色守卫，误判回合失败，1.5s 后给赛马角色会话发 rogue「继续」；编排器 `onTurnEnded` 挂着的回调误收该新回合的 `turn.ended`，把「继续」那段 transcript 当成交卷产物落盘 → 泳道判定 `finishedOf(racer)=true` **假冲线**；且 rogue 回合同样撞额度，与原回合 probe 完成后的 quota 错误并发触发切号，被 `agyAutoSwitchInflight` 互斥 / 3 次/10 分钟熔断挡掉 → 看起来**没自动切号**。属「适配器缺并发重入保护 + 渲染层重试缺赛马角色守卫」两层功能设计遗漏收口，非纯代码 bug
- **适配器并发重入总闸（最后防线）**：`prompt()` 开头除 `disposed` 外新增 `promptActive` 守卫 —— 上一回合未收尾期间（子进程在跑；或 result 已收但额度 probe 异步未完）任何路径再调 `prompt()` 直接 throw `[superseded]`，**根本不让第二个子进程起来**，杜绝 rogue 回合。编排器消费方（`runRacerTurn`/`runTurnWithRetry`/`safe`）与渲染层自动补发（切号/重试「继续」）一律把 `superseded` 当中性打断语义静默吞掉（与「剔除/重跑规划打断」同款），不弹横幅
- **收尾放行点唯一化（`settleTurn`）**：回合收尾（关 `promptActive` + 回 idle）只在唯一放行点发生 —— `close` 的 `finish()` 仅在 `!gotResult`（result 未到）时收尾；result 已到则让位给 `handleResult.then()`，它发完**唯一**的 `turn.ended` 才 `settleTurn()`。否则 `close`（子进程打印完 result 立即退出）远早于异步 probe 完成，probe 窗口期闸门形同虚设
- **过期 `turnId` 守卫（兜底）**：`.then()` 回调里 `turnId !== this.turnId` 防御 —— 即便未来某未知路径放进新回合，旧 probe 的回调也不把旧 turnId 事件误投新回合、不踩掉新回合的闸门
- **泛化错误延迟到 probe 结论后发**：`needsCheck`（"Agent execution terminated"）场景不再在 probe 前先发无标记错误 —— probe 坐实耗尽 → 只发带 `quotaExhausted` 的额度错误；未坐实 → 在 `turn.ended` 前补发无标记泛化错误（含原始文案，不全吞）。消除「1.5s 自动重试「继续」与 probe 后切号路径并发打架」的普通会话场景
- **渲染层补发统一 catch（`catchAutoResume`）**：切号后「继续」、非额度自动重试「继续」三处自动补发的 `.catch` 统一接入 —— `superseded` 静默吞（原回合收尾后由正当路径接回，不留 unhandled rejection、不留孤儿「继续」气泡），其余记 warn；`sendPromptTo` 的 IPC 失败日志同步跳过 superseded，避免与调用方静默处理重复记 error

## ★ 赛马编排器识别额度终态：不盲目自动重试（2026-08-12）

- `runTurnWithRetry` 取到 `onTurnEnded` 传来的 `quotaExhausted` 标志后，在 reject 的 Error message 尾部追加 `QUOTA_FLAG = ' [quotaExhausted]'` 哨兵
- `runTurnWithRetry` 的 catch 分支新增 `quotaErr(err)` 判否：若 err.message 含该哨兵 → **不执行"1.5s 后重发 prompt"的盲重试**，直接抛给上层（`runRacerTurn` → stage chain），把复活交给切号后的 `retryRacerIfMissing` 精确补跑；非额度错误保持原行为（瞬时错误自动重试一次）
- 顺带保护整条编排链所有角色（选手/裁判/Builder/Auditor），`continuePrompt` 已注入给所有可能因额度中断的 agy 会话

## ★ 切号后精确补跑：按会话类型分流，赛马走断点续接（2026-08-12）

- **普通 antigravity 会话**（行为不变）：主动切静默换 keyring + 系统公告一条；耗尽切换号后发「继续」接回（agy 带 `--conversation <cid>` 续上，从断点继续）
- **★ 赛马角色会话（行为变更）**：
  - **不再调 `raceResume` 整阶段全选手重跑**——改为通过 `raceRoleOfSession()` 从 raceStore 反解该选手的 role，调新增 IPC `race:retry-racer-if-missing`（→ `RaceOrchestrator.retryRacerIfMissing`）
  - **断点续接（保留会话 + conversation_id）**：`retryRacerIfMissing` **不重建会话**——若选手有已记录的 session，直接发 `continuePrompt()`（「刚才中断了，请从中断点继续并交卷」）让 agy 带原 conversation_id 从断点接续；若续接失败（conversation db 已清/断点已脏）兜底弃旧会话、白纸重跑当前阶段
  - **续接提示词（`racePrompts.continuePrompt`）**：不再提额度耗尽（"刚才中断了，请从中断点继续并交卷（完整内容直接作为回复正文输出，不要写入任何文件）"）——模型不关心也不需知道切号原因，只知道接着干并交卷
  - **只补跑缺产物的那名选手**：如果切号期间对手已补齐产物，该选手不再重跑；不打扰已在跑或已产出的选手
  - **兜底**：无会话可续（旧会话被清）或续接失败 → 弃旧会话、`ensureRole` 重建全新会话、白纸重跑当前阶段阶段提示词（自包含引入对手产物，不丢比赛进度）
  - **反解不到 role 的兜底**：`raceRoleOfSession` 查不到时（raceStore 尚未收录该 race 快照），仍走 `raceResume` 整阶段重跑

## 手动重试改为白纸重做（2026-08-12，行为变更）

- 泳道 ↻ `retryRacer`（手动重试）现在**弃用旧会话**（`delete g.sessions[racer]`，只断引用不删数据，侧栏仍可回看），`ensureRole` 以原配置**重建全新会话**白纸重跑——阶段提示词自包含任务+对手产物，不依赖旧对话记忆；避免旧失败尝试锚定新回合
- **重试时自动清除赛马错误横幅**：`raceStore.retryRacer` 在调用 IPC 前乐观清 `errors[raceId]`，不再让已翻篇的错误挂在视图顶部
- 对比赛马编排器重构：`retryRacer` 手动白纸重做 vs `retryRacerIfMissing` 切号断点续接——两条路径**语义分离**，各走各的 `ensureRole`/直接续接

## 顺位重构：`clearInterrupted` + `advanceIfChainDead` 公共 helper（2026-08-12）

- 把重试/续跑两句重复逻辑（摘打断标记 + 链死则代为推进阶段）从 `retryRacer` / `retryRacerIfMissing` / 各路径尾部三角重复中抽成两个私有 helper：
  - `clearInterrupted(g)`：摘掉重启打断标记并持久化，避免链被重试拉活后「继续赛马」横幅卡死
  - `advanceIfChainDead(g)`：链活着则由链自行推进，链已死且当前阶段产物齐 → 代为推进下一阶段

## 并发与全局性护栏（保持不变）

- agy 认证真源是**全局唯一一条 keyring**（切号影响所有 antigravity 会话），故 `agyAutoSwitchInflight` 全局互斥只允一个切换在途
- 赛马主动切时若**同场还有角色在跑则跳过**（避开某 agy 刚 spawn、尚未读完 keyring 的启动竞态临界区；一旦进程跑起即免疫后续切号，在途回合不受影响）

## 会话续接无损（保持不变）

- 切号不丢上下文——agy 对话历史存**本地 SQLite**（按 CLI 安装存储、不按账号），续接时从本地重放整段历史发给新账号；代价 = 整段历史 token 重计入新账号（实测 input ~19k→40k），长对话轮换的额度成本已隐含在「挑短板最厚账号留 buffer」的策略里

## 切号弹窗触发口径（保持不变）

- 切号弹窗/自动切**只在确认额度耗尽时出现**，非额度类错误（网络/工具错，切号救不了）一律不弹
- 手动切号弹窗的 `switchAgyAccount` 为**赛马感知**（角色会话切后走 `retryRacerIfMissing` 精确补跑、普通会话发「继续」）

## 设置项（保持不变）

- 设置 → 模型 →「Antigravity 账号」卡片内「额度不足时自动切号」开关（`settings.antigravityAutoSwitch`，**默认关**）+ 切号阈值输入（`settings.antigravityQuotaThreshold5h` 和 `antigravityQuotaThreshold7d`，独立配置，默认 5h=15 / 7d=5）

## 实现

- `src/main/engine/antigravity/AntigravityAdapter.ts`（`handleResult` await probe 前移 + `settleTurn` 唯一收尾放行点 + `probeQuotaExhaustion` 静默探测 + `emitQuotaError` 补报告警 + `prompt()` 并发重入总闸 + 过期 `turnId` 守卫 + 泛化错误延迟到 probe 结论后发 + 额度未耗尽补发无标记错误）
- `src/renderer/src/store/chatStore.ts`（赛马角色排除非额度自动重试守卫 + `catchAutoResume` 统一静默吞 superseded；主动切号阈值「继续」/赛马分支 `retryRacerIfMissing` 亦复用）
- `src/main/race/RaceOrchestrator.ts`（`retryRacerIfMissing` 续接模式 + `retryRacer` 白纸重建 + `runTurnWithRetry` 额度识别不盲重试 + `clearInterrupted`/`advanceIfChainDead` helper + `QUOTA_FLAG` 哨兵管道）
- `src/main/race/racePrompts.ts`（`continuePrompt` 断点续接提示词）
- `src/main/race/RaceManager.ts`（`onTurnEnded` 透传 `quotaExhausted` 第三参）
- `src/renderer/src/store/chatStore.ts`（`raceRoleOfSession` session→role 反查 + `autoSwitchAgy` 赛马分支走 `retryRacerIfMissing` 精确补跑）
- `src/renderer/src/store/raceStore.ts`（`retryRacer` 清错误横幅）
- `src/shared/types.ts`（`turn.ended` 已有 `quotaExhausted?: boolean`，本轮补齐全链路透传）
- `src/shared/ipc.ts` + `src/main/ipc.ts` + `src/preload/index.ts`（新增 `raceRetryRacerIfMissing` IPC 通道）

> [← 返回总指引](../index.md)
