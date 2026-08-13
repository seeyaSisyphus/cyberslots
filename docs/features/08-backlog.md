# 八、已知遗留小项（下轮顺手修）

- **归档宿主可再发新赛马而全隐身（功能设计缺口，2026-08-12 识别）**：已归档会话「打开查看」不强制还原（仍归档态、只读阅读），ChatView/Composer/RaceSetup 对归档会话无发令拦截——归档会话点 ⚔ 赛马发令立即开跑（planning/running/judging），但宿主已归档被总控台泳道/待办/侧栏角标/任务栏 badge 全口径排除（`raceHostArchived`），**活跃赛马在总控台完全隐身**（只有打开该归档会话才看得到），且绕过「进行中不可归档」的对称拦截（拦截只发生在归档时刻、不在发令时刻）。目标口径：发令入口拦截归档宿主的会话（与「进行中不可归档」对称，归档=收起，收起状态不起新任务），或发令前自动还原宿主；涉及 `ArchivedView.openSession` / `Composer` ⚔ 入口 / `RaceSetup.startRace` / `raceStore.startRace`（按 `parentSessionId` 宿主 `archived` 判定）。
- **赛马阶段错误的状态可见性/回灌（功能设计缺口，2026-08-12 识别）**：`race.error` 目前只写入 `raceStore.errors`（赛马视图顶部错误横幅可见），宿主对话没有错误公告，总控台赛马泳道与侧栏宿主行也没有错误/停摆提示，主进程错误路径未把赛马置为 `interrupted`，界面会看起来仍在运行。目标口径：阶段链失败或裁判不可审计等 `race.error` 应同步为停摆态（`interrupted=true` 或等效标记），`raceStore` 首次错误回灌宿主对话 system 公告，总控台泳道显示错误徽标、侧栏宿主行显示错误态，恢复/重试动作清停摆标记；涉及 `RaceOrchestrator.safe` 与各 `race.error` 发射点、`raceStore.applyRaceEvent`、`MissionControl.RaceStrip`、`Sidebar.raceHint/RowIndicator`、i18n。
- English 下 Composer 权限选择器（手动审批/全自动/YOLO）未入 i18n 字典
- kimi「Approve for this session」对同回合并发的第二个同名授权不生效（引擎侧行为）——可选做客户端侧会话内自动批准记忆
- Goal 状态为内存态，应用重启丢失（可选持久化；排队队列已于 2026-08-12 经 outbox.json 持久化，见 §4.5）
- outbox 排队队列 300ms 防抖：正常关闭有 beforeunload 兜底 flush；异常闪退在最后 300ms 内的队列变更仍可能丢（可接受窗口，见 §4.5）
- ScheduledView 删除任务无二次确认（可复用侧栏二段确认模式）
- 打包版无应用图标、未签名（杀软误报风险，后期项）
- 旧会话（消息持久化功能之前创建的）历史为空，属历史数据非 bug

> [← 返回总览](index.md)
