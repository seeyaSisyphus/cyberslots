# BP-ENG-039：旁路列表/落盘取证只取一次，异步落盘未就绪被当作「不存在」

- **症状**：`codex` `0.173.0` 真机 `subagent` 场景里，子代理卡的模型徽标、角色、派发任务书与 `turn_end` 的 `usage.byModel` 同时丢失。`thread/list { parentThreadId }` 在 `subAgentActivity(started)` 当下返回 `data: []`，直到子线程首个 `turn/started` 之后的第三次请求才返回该线程。同一现象在 `0.172.0` 已作为「录制方差」被观察过（当时靠在两遍录制里挑时序稳定的一对晋级，未修代码），升级后从偶发变成稳定。
- **根因**：适配器把「旁路取证面的一次查询」当成「实时权威全集」——`ensureSubagentMeta` 在 `subAgentActivity(started)` 一到就拉列表，未命中即记账 `subagentMetaDone` 不再重试；而列表读的是引擎 SQLite `state_db`，子线程元数据在事件发出之后才异步落盘。事件（通知面，实时）与档案（列表 / 落盘面，最终一致）是两条不同步的通道，代码却按「同一时刻必然可用」处理。
- **正确做法**：
  - 旁路取证面的「未命中」只表示「此刻还没有」，不得当作「不存在」：在后续生命周期信号（如子线程首个 `turn/started`、回合收尾）对未完成项补拉一次；已有请求在途时进待办集合排队，仍保持单飞（N 个子代理不放大成 N 次请求）。
  - 事件自报字段优先留底（`subAgentActivity.model` → `card.activityModel`），收卡结算前若列表仍未给出模型，用自报值按 `engine` 权威档回填，避免 `usage.byModel` 缺键。
  - 只有服务端明确回 `-32600`（invalid request）/ `-32601`（method not found）才允许整会话短路并静默降级；`dispose()` 必须复位该标记。
- **回归锚点**：`src/main/engine/codex/CodexAdapter.subagentMetaFetch.test.ts`（「subAgentActivity 时 thread/list 返回空 → 子线程 turn/started 触发补拉并回填模型/角色/任务书」「thread/list 失败且 subAgentActivity 带 model → 收卡兜底回填模型并按模型入账 byModel」）。
- **相关**：BP-ENG-019（回放断言钉非语义不变量，会掩盖这类时序差异）；契约 345（「字段缺席不等于数据不存在」的同族原则，针对跨引擎专有字段与分页窗口）。
