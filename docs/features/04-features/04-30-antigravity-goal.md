# 4.30 Antigravity 引擎 goal 模式 —— 引擎原生自主目标（借 agy `/goal`，2026-08-12）
- **定位**：antigravity 是**最后一个没实现 goal 的引擎**，本轮接入既有 goal 抽象（`EngineAdapter.setGoal/controlGoal` 可选方法，`SessionManager` 按方法存在性算能力快照 `capabilities.goal` → UI 的 🎯 按钮 / GoalBar / IPC / cancel 联动 / complete 桌面通知**全链路零改动生效**）；**非纯代码 bug，是功能设计遗漏收口**——goal 是引擎级能力面，缺席即缺功能
- **机制（借 agy 原生，不自驱续跑）**：`setGoal` 不发明 prompt，而是拼 `agy -p "/goal <objective>" --print-timeout 12h`（`GOAL_PRINT_TIMEOUT`）走既有 spawn/stream-json 解析管线——由 **agy 进程内 `goal_stop_hook`** 强制续跑、审计到模型自报完成（语义 = 一次超长 headless 运行，`num_turns>1` 只表现为同一流里更多 step，cyberslots **不需要自驱续跑循环**）；goal 回合的过程事件（text/tool/子代理卡）复用现有解析
- **goal 快照（adapter 内存态真源）**：headless stream-json 没有 goal 事件、agy 的 `GoalState` 存会话里不外发，故 cyberslots 侧自记账——`tokensUsed` 从 `result.usage.totalTokens` 累计、`timeUsedSeconds` 本地计时（`goalAccumMs`，**暂停不清零**）；`launchGoalTurn(fresh)` 新建（替换语义，对齐 codex clear+set）/ resume 改 `status:'active'`；配套：工作目录上下文对 `/` 开头的命令文本**尾挂**（否则 `/goal` 不在 prompt 开头不被 CLI 展开）、`start()` emit 一次空 goal 冲掉重启后残留的旧 GoalBar
- **终态结算（`handleResult`）**：goal 回合 SUCCESS→`complete`（透传后本地清空，渲染层发完成公告）；额度耗尽（`probeQuotaExhaustion` 坐实）→`usageLimited`；其余失败→`blocked`；已是 paused（用户主动暂停）不被迟到的 result 翻案；**spawn 失败 / 非 0 崩退（无 result）也兜底落 `blocked`**——GoalBar 不永远「进行中」
- **controlGoal**：
  - `clear` → 杀进程树 + `goal=null`
  - `pause` → 停 goal 时钟 + `status:'paused'` + 杀进程树（headless 无进程内暂停面，同用户停止）
  - `resume` → `--conversation <cid>` 续接会话重发 `/goal <原 objective>`（agy 的 GoalState 存会话里，续跑自然接上）
- **版本门（`resolveAntigravity.agySupportsGoalCommand`）**：print 模式的斜杠命令/技能展开是 **agy ≥1.1.9** 加的，旧版 `-p "/goal …"` 会被当纯文本发；构造器里旧版用实例属性遮蔽摘掉 `setGoal/controlGoal`（`!!adapter.setGoal` 能力快照自动 false → UI 走「不支持」提示）；**探测失败默认放行 true**（旧版最坏 `/goal` 当文本、无害降级，probe 有 8s 超时 + 失败 TTL 不反复阻塞；版本探针本身已把失败 TTL 从 30s 放宽到 300s）
- **并发护栏**：goal 回合运行期任何新 prompt（含 resume 重入）走 `prompt` 的 superseded 守卫**显式报错**，不静默排队；`launchGoalTurn` 不 await 整回合（goal 可达数小时，prompt 的 Promise 要到进程 close 才 resolve，IPC 不能挂着），运行期失败走 error/turn.ended 事件流
- **探针**：`scripts/probe-agy-goal.mjs`（对照组 / `/goal` 组 / resume 组三跑，判 `num_turns` / `step_type` 分布 / 完成令牌）——**尚未实测**（环境无网跑不了 agy），网络可用时跑一次确认
- 实现：`src/main/engine/antigravity/AntigravityAdapter.ts`（`setGoal/controlGoal/launchGoalTurn/stopGoalClock/goalTimeSeconds/emitGoalUpdate` + spawn 失败/崩退兜底 + 工作目录尾挂修正 + `start()` 冲空 goal）+ `resolveAntigravity.ts`（`agySupportsGoalCommand` 版本门 + probe 失败 TTL 调整）；复用既有 goal 抽象与事件流，渲染层/UI/IPC 零改动

> [← 返回总览](../index.md)
