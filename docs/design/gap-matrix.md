# 差距矩阵与实施清单（第 0 步盘点 + 批次回滚清单）

> 比对层：`src/shared/`（跨进程共享契约）。统计口径以本仓库实际盘点为准。
> 本清单同时是**逐项可回滚清单**：每项列出的文件即该功能全部落点，回滚 = 关 flag（运行态）
> 或按文件清单 `git checkout` 回滚（代码态）。所有新能力一律独立模块 + 独立 IPC namespace +
> feature flag 默认关闭，关 flag 即回到现状。

## 0. 盘点基准（实测）

- 现有子系统：`main/race/*`（赛马编排：RaceOrchestrator + RaceManager + racePrompts + engineArtifacts）、
  `main/engine/shadowGit.ts`（影子 git 快照：snapshot/diffStat/diffNames/merge3/revertFile，255 行）、
  `main/engine/changeTracker.ts`（会话文件台账，648 行）、`main/usage/*`（providerQuota/ompQuota）、
  `main/notify.ts`（notifyWithSession 系统通知 + sessionActivate 定位）、`main/titleGen.ts`（AI 标题）、
  `main/cron/CronService.ts`、`renderer` 侧 `SearchPanel.tsx` / `DiffView.tsx` / `ArtifactsPreview.tsx` /
  `RoleTuneDialog.tsx` / `raceStore.ts` / `chatStore.ts`。
- 现状：选手规划/反驳**只读交卷（正文产物）**，仅 Builder 写盘（`shared/race.ts:161`）；跨会话检索已有
  `session:search`（标题 + 消息正文）；写盘追踪与审计 diff 依赖 shadowGit；无音视频/SSH/移动端实现。
- 明确不存在：Quick Open 弹层、AI Vault 会话历史库、Worktree 隔离、Diff 行级留言回灌、rd荣誉类库、
  Race Report/Snapshot/Replay/Diff Arena/角色库/续跑时间线、Budget Guard、CLI、外部触发、通知聚合。

## 1. 差距矩阵（cyberslots 已有 vs 见同类 vs 原创新增）

| 设计点 | 批次 | 分类 | 接入位置 | 复用模块 | 需新 build |
|---|---|---|---|---|---|
| Quick Open 全局检索 | P1-1.1 | 见同类 | `renderer/src/components/QuickOpen.tsx`（新）+ `shortcuts.ts` | 既有 `session:search` / chatStore 会话索引 / `SearchPanel` 结果行 | 否（纯渲染层） |
| AI Vault 会话历史库 + 续跑 | P1-1.2 | 见同类 | `main/ai-vault/`（新：vaultScanner/vaultIndex/vaultService） | 既有 `sessions.json`、`userData/messages/*.json`、`SessionManager` | 否，`src/main/engine/SessionManager.ts` 增续接入口 |
| Git Worktree 隔离赛跑 + 胜者合并 | P1-1.3 | 见同类（自身差异化） | `main/race/worktreeRunner.ts`（新）| `RaceOrchestrator.spawnRole` 的 cwd 决议 + `shared/race.ts` 决议函数 | 否，仅替换“选手写盘目录” |
| Diff 评审闭环（行留言→回灌 Builder） | P1-1.4 | 见同类 | `renderer/.../workspace/DiffView.tsx` + `main/race/RaceOrchestrator.ts`（新增反馈回合） | `racePrompts.ts`（feedbackPrompt 新）/ `RaceManager` | 否 |
| Budget Guard 成本预算熔断 | P2-2.1 | 结合其余 | `main/usage/budgetGuard.ts`（新） | `main/usage/*`、`contextFallbackRules` 满窗降切 | 否 |
| CyberSlots CLI 最小集 | P2-2.2 | 结合其余 | `src/cli/`（新）+ `main/automations/inbox`（新） | `CronService` 任务模型、settings/cron JSON | 否（node 脚本） |
| 外部触发 external-job-mappers | P2-2.3 | 结合其余 | `main/automations/external-manager.ts`（新） | `CronService`、`RaceManager.create`、CLI 收件箱 | 否 |
| 通知聚合 / 未读中心 | P2-2.4 | 见同类 | `main/notify-center.ts`（新）+ `notify.ts` 扩展 | `notify.ts`、`SessionManager.maybeNotify`、`onSessionActivate` | 否 |
| Agent 状态感知 / AI 合成标题增强 | P2-2.5 | 见同类 | `main/titleGen.ts` 扩展 + `main/agent-status.ts`（新） | `titleGen.ts`、引擎会话 meta | 否 |
| Race Report 赛马总结报告 | P3-3.1 | 原创新增 | `main/race/raceReport.ts`（新） | `RaceGroup`（胜负/产物/stats/audit）、`RaceManager` | 否 |
| Race Snapshot + Replay 合一 | P3-3.2 | 原创新增 | `main/race/raceSnapshots.ts`（新）+ 编排器阶段钩子 | `engine/shadowGit.ts`（快照基建） | 否 |
| Unified Diff Arena 并列棋盘 | P3-3.3 | 原创新增 | `renderer/.../race/DiffArena.tsx`（新）+ `race:arena` | `shadowGit.diffStat/diffNames`、`ArtifactsPreview` | 否 |
| 角色库 / 策略模板 | P3-3.4 | 原创新增 | `renderer/.../race/RoleLibrary.tsx`（新）+ `main/config/roleTemplates.ts`（新） | `RoleTuneDialog` 表单模型 | 否 |
| 失败续跑可视化时间线 | P3-3.5 | 原创新增 | `renderer/.../race/ResumeTimeline.tsx`（新） | `RaceGroup.interrupted` + 新增中断记录 | 否 |
| 终端滚动历史落盘（轻量） | P4-4.1 | 长线（仅落盘） | `main/terminal/*` + `renderer/.../TerminalPanel.tsx` | 既有 xterm 会话滚动缓冲 | 否 |

## 2. 明确不做（本版本，清单）

移动伴侣 App(E2EE)、Design Mode 嵌入式浏览器、Ghostty 级自研终端、Computer Use 三套原生侧车、
插件市场/语言包、Eval Harness、多账号轮询、Session Export 独立打包、Worktree 预热池。
语音输入（4.2）与远程 SSH（4.3）仅记录决策：4.2 采用系统/云 STT 兜底、sherpa-onnx 仅作可选 POC 不作为首选；
4.3 明确暂缓不排期。

## 3. 全局纪律

- 每个功能 = 独立模块 + 独立 IPC namespace + feature flag（默认关），关 flag 即回现状；新能力一律走新
  adapter，不改既有引擎/ACP 适配语义。
- 每功能绑定 1–2 个具体技术风险 + 兜底（见各功能实现文件头注释与下节）。
- 每批统一跑 `typecheck`(node+web) + vitest 纯函数测试 + i18n 双语（en 漏译编译期报错）。

## 4. 回滚实测头（每项独立 commit 建议前缀）

`feat(p1-quickopen)` / `feat(p1-aivault)` / `feat(p1-worktree)` / `feat(p1-diffreview)` /
`feat(p2-budgetguard)` / `feat(p2-cli)` / `feat(p2-external)` / `feat(p2-notifycenter)` /
`feat(p2-agentstatus)` / `feat(p3-racereport)` / `feat(p3-snapshotreplay)` / `feat(p3-diffarena)` /
`feat(p3-rolelibrary)` / `feat(p3-resumetimeline)` / `feat(p4-terminal-scrollback)`。
（注：工作区存在前会议遗留的大量未提交改动，逐项独立 commit 需先与用户确认基线处理，见收尾。）
