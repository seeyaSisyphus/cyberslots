# 4.21 引擎兼容性审计（优雅降级 + 全量记账）
- **定位**：应对引擎 CLI 升级带来的协议漂移（砍方法/加事件/改格式）——原则是「对用户静默、对维护者全记账」：降级保证程序不崩（最坏丢个别功能），审计保证维护者不瞎（引擎新增能力也能从未识别消息里第一时间发现）
- **compatAudit 单例**（`src/main/engine/compatAudit.ts`）：降级点统一入口 `record(engine, kind, detail, raw?)`，三分类 `unknown-event`（引擎发来不认识的事件/通知）/ `rejected-method`（我方调用被拒）/ `parse-error`（报文解析失败）；按指纹（engine+kind+detail）内存聚合计数，原始报文样本落 `userData/logs/compat-audit.jsonl`（每指纹只落前 3 条、单条截断 2000 字符，防高频未知事件刷爆磁盘）；`record()` 全程 try/catch，审计自身故障不反噬会话链路；重启后计数清零但 JSONL 留存全部历史
- **四引擎插桩点**：kimi = 未知 sessionUpdate + `unstable_forkSession`/`unstable_setSessionModel` 被拒；omp = 未知 sessionUpdate + fork 被拒；codex = 未知通知/item/server request + rpc 层集中记 -32601（新增 `RpcError` 保留错误码，此前错误码被抛弃只剩文本）+ 畸形 JSON 帧（以 `{` 开头却解不动才记，banner/日志行不误报）；opencode = 未知 SSE 事件/part + fork 非 2xx + SSE 解析失败（EventHub 层）
- **白名单防噪**：已知且刻意不渲染的类型不算漂移不入账 — kimi/omp 的 user_message_chunk/session_info_update/plan_removed；codex 的 thread/started 与各类 `*Delta` 流（后缀豁免）、item 的 userMessage/agentMessage/reasoning；opencode 的 session.status/diff/updated、part 的 step-start/snapshot/patch/file —— 保证黄点只对真正的未知行为亮
- **UI 入口**：侧栏齿轮按钮右上角**小黄点**（有条目才亮，不弹窗不打断，悬停提示）；设置 → 模型页底部**「引擎兼容性诊断」卡**：无条目显绿色「未发现协议异常」；有条目按引擎分组列「分类徽标 + 明细（等宽字体）+ ×次数 + 最近时间」，附「打开审计日志位置」钮（openIn explorer 定位 JSONL，日志仅首条记账后存在故无条目时不给钮）
- **数据链路**：IPC `compat:audit-get`（启动拉存量）+ 推送通道 `compat:audit`（1.5s 节流，新指纹/计数增长时整快照推）；chatStore `compatAudit` 字段为小黄点与诊断卡共同数据源；类型定义 `shared/types.ts`（CompatAuditKind/Entry/Snapshot）
- **维护工作流**：引擎升级 → 跑一轮会话 → 黄点亮 → 诊断卡看条目（如 `codex · 方法被拒 · thread/fork ×3`）→ JSONL 取原始报文 → 只改对应 adapter；新引擎版本常规发来的新事件确认无需适配后加进白名单消音

> [← 返回总览](../index.md)
