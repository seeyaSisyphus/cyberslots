# 4.360 架构整改落地与防退化门禁收口（应用服务层 · 共享领域模型 · 巨型文件拆分 · 依赖边界清零）

> 2026-11-19 落地：用户先追问「把方案里的各个阶段全部实施好了吗」，再要求「怎么防止后续这块的架构被越改越乱再出问题 → 处理好」。本批把「多引擎 / 双端对等 / 巨型文件可维护性」的架构整改方案（Phase 0–5）全量落地，并把防线钉成机器门禁：**① 主进程应用服务层 + 领域事件总线**，桌面 IPC 与远程 RPC 退化为薄转发；**② 共享领域类型与双端纯模型 / 无头控制器下沉**；**③ 27 个超限巨型文件拆回体量政策以内**（`arch-budget` 祖父基线清零）；**④ 依赖边界 D1–D13 收口、`deps-baseline` 存量清零（0 违规 / 0 环）**，并把 `engine-lifecycle-bypass-guard` 纳入 `typecheck:web`。判据：**功能设计遗漏补齐**（治理规则本身有盲区：D12 只覆盖 `rpc*Handlers` 漏了 `rpc*Routes`、IPC 域模块可绕过应用服务直连领域目录、依赖基线账本可被手改、新沉淀的双端纯模型未进 R1、生命周期旁路门禁不在日常类型链），不是纯样式/纯重构。

- **关联文档**：[04-12-engine-layer.md](04-12-engine-layer.md)、[04-331-architecture-review-remediation.md](04-331-architecture-review-remediation.md)、[04-355-engine-arch-v2-canonical-ir-and-coordinators.md](04-355-engine-arch-v2-canonical-ir-and-coordinators.md)、[04-353-cross-engine-subagent-mcp.md](04-353-cross-engine-subagent-mcp.md)、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **涉及核心文件**：`src/main/app/`、`src/main/ipc/*.ipc.ts`、`src/main/remote/rpc*Routes.ts`、`src/main/engine/plugins/`、`src/shared/domain/`、`src/shared/types.ts`、`src/shared-ui/hooks/`、`scripts/check-deps.mjs`、`scripts/deps-baseline.json`、`scripts/check-reuse.mjs`、`package.json`。

---

## 一、主进程应用服务层与领域事件总线（IPC / RPC 只做转发）

- **应用服务层（`src/main/app/`）**：`sessionDispatch`、`raceControl`、`worktreeApp`、`cronApp`、`skillProposal`、`subagentRole`、`workspaceCatalog`、`updateSettings` 与显式 `sessionPort`（`SessionQueryPort` / `SessionCommandPort`，零 `Pick<SessionManager, …>` 耦合）承载**双端共享的业务用例**；`appResult` 统一结果/错误形态。
- **领域事件总线（`src/main/app/domainEventBus.ts`）**：设置变更等跨端事件从单一真源广播，`DesktopShellSubscriber` 与 `RemoteProjectionSubscriber` 平行订阅；桌面端与手机端看到的是同一份投影，不再各自拼装。
- **接线收薄**：`src/main/ipc.ts` 只做 `registerIpc` 装配，各域分别落在 `src/main/ipc/{cron,race,worktree,system,session,extension,engine}.ipc.ts`；`src/main/remote/rpcSessionRoutes.ts`、`rpcRaceHandlers.ts`、`rpcSessionControlHandlers.ts`、`rpcWorktreeFsHandlers.ts` 同样只做参数校验与转发，业务逻辑回到 `apps.*`。
- **行为口诀**：**「能双端复用的用例进 `src/main/app`，IPC / RPC 只做薄转发」**。

## 二、共享领域类型与双端纯模型 / 控制器

- **共享领域类型拆分（`src/shared/domain/`）**：`engine` / `session` / `settings` / `tower` / `ui` / `usage` / `worktree` 七个域文件；`src/shared/types.ts` 收敛为 27 行 barrel，外部 `@shared/types` 导入路径 100% 兼容，并取消 `RemoteMessage` 豁免。
- **双端纯模型（`src/shared/`）**：`raceViewModel` / `raceSnapshotSync` / `taskCardViewModel` / `workflowCardViewModel` / `archiveModel` / `usageAggregation` / `cronTargets` / `turnStatsViewModel` / `monitorCardViewModel` / `topRailsRegistry` / `editChangeCounts` / `ipcError` / `jsonNarrow` 等唯一真源，双端卡片展示、排序、统计与错误脱敏不再各算一套。
- **共享无头控制器（`src/shared-ui/hooks/`）**：`usePlanAnnotationState`、`useSkillProposalController`、`useWorktreeMergeController`、`useRaceSeedController`、`useCronEditorController`、`useArchiveController`、`useSessionSearchController`、`useSignatureIdSet` 八个交互状态机一次改动双端同步；纯表现件继续走 `src/shared-ui/components/` + `scripts/shared-ui-registry.json`。

## 三、巨型文件拆分与体量政策回落

Phase 5 目标清单（含 10 个「悬崖」文件）全部拆回 `400` 分支 / `2000` 语句 / `200KB` 政策以内，`scripts/arch-budget-baseline.json` 的 `grandfathered` 清零（存量债务 0 条），代表性拆分：

| 原文件 | 拆出模块（部分） |
|---|---|
| `src/main/engine/SessionManager.ts` | `session/sessionLifecycleReset`、`sessionEventRouter`、`sessionRuntimeFacadeHelpers`、`sessionCoordinatorAssembly`、`sessionTowerOps` |
| `AntigravityAdapter` / `DshAdapter` / `PiAdapter` | `antigravityAdapterTurnFlow`、`antigravityAdapterInteractions`、`dshAdapterEvents`、`dshAdapterQuestions`、`piAdapterEvents` |
| `accountPool` / `CronService` / `RaceOrchestrator` / `WorktreeService` | `accountPoolStore`、`accountQuotaCache`、`accountPoolSnapshot`、`cron/*`、`raceRoleSupport`、`worktree/*` |
| `WebBrowserService` / `BrowserService` / `policy` / `performanceTool` | `webTabLifecycle`、`browserBuiltinPages`、`policyRedaction`、`policyValidation`、`performanceTraceParse` |
| `remoteService` / `turnFold` / `messageFold` | `remoteProjectionHelpers`、`turnFoldLabels`、`messageFoldHelpers` |
| `Composer` / `chatStore` / `remoteStore` / `HomePage` / `useSessionSendAndQueue` | `composer/GoalBar`、`composer/useModelPicker`、`chatStoreSessionActions`、`chatStoreManageActions`、`chatStoreQueueActions`、`remoteStoreEvents`、`remoteStoreHelpers`、`homeHelpers`、`HomeCreateSheets`、`sessionQueueActions` |
| `MessageItem` | `stream/leaves/*` 与 `TaskCard`（双流共享卡片模型） |

## 四、依赖边界与防退化门禁（本批的新增防线）

- **D1–D13 全规则收口（`scripts/check-deps.mjs`）**：`D10` 会话管理器零具体引擎导入、`D11` 核心层零 remote 反向依赖、`D12` 传输层不绕过应用服务、`D13` IPC / Composer 零具体引擎直连；`scripts/deps-baseline.json` 的 `violations` 与 `cycles` 均清零（扫描 1614 文件 / 10680 条边），此后任何红灯都 100% 是新引入违规。
- **引擎插件能力端口（`src/main/engine/plugins/`）**：`EngineCatalogFetchContext`、`EngineAccountPoolHandle`、`EngineWarmupPort`、`probeSkillProposals`、`OpencodeCatalogHostPort`、`DshCatalogHostPort`；`plugins/index.ts` 提供 `fetchPluginCatalogSnapshot` / `openPluginAccountPool` / `getPluginWarmupService` / `probePluginSkillProposals` 强类型分发。`src/main/ipc/engine.ipc.ts`、`src/main/ipc/types.ts` 与 `Composer.tsx` 改经端口，新增 `composer/ComposerAccountSlot.tsx` 以 `@shared/engines` 的 `accountPoolKind` 分发账号槽 UI，`Composer.tsx` 不再 import 具体引擎模块。
- **D12 扩面 + 基线账本防篡改**：`RPC_HANDLER_MOD_RE` 由 `rpc*Handlers.ts` 扩到 `rpc*Handlers|Routes.ts`；新增 `IPC_DOMAIN_MOD_RE` 拦截 `src/main/ipc/*.ipc.ts` 对 `cron` / `race` / `worktree` 的**运行时**直连（`import type` 放行）；`validateBaselineLedger` 在加载与 `--update-baseline` 时 fail-closed 校验 `history` 净值与存量条数守恒（`Σ(added−removed) === violations + cycles`），手改基线偷塞违规直接阻断。
- **R1 跨端纯模型符号锁定（`scripts/check-reuse.mjs`）**：把本批新沉淀的 29 个 ViewModel / 纯函数补入 `REPEAT_DENYLIST`（R1 225 个符号），双端再次各写一份即红。
- **生命周期旁路进日常类型链（`package.json`）**：`typecheck:web` 追加 `node scripts/engine-lifecycle-bypass-guard.mjs`，不再只在 `ci-static` 才跑。
- **行为口诀**：**「能力进插件端口，用例进 app 服务，纯模型进 shared；基线只减不增，账本要守恒」**。

## 五、验证与待实测

- **门禁与自检**：`check-deps --selftest` / `--report` **D1–D13 全 0、0 个环**（`deps-baseline.json` 存量清零，最后一次落账 `added 0 / removed 11`）；`check-reuse` OK（3211 文件 / R1 225 符号 / 已知债 0）；`arch-budget-guard` **1614 文件、grandfathered 0、新增越界 0**；`engine-lifecycle-bypass-guard --selftest` 14 组、`run-gates --selftest`、`packdir-typecheck-tier --selftest` 均通过。
- **类型与 lint**：`npm run typecheck`（node / web / mobile / tests 四段 + 全链静态守卫，含新接入的 `engine-lifecycle-bypass-guard`）exit 0；`npm run lint` 通过（129 / 基线 131，无新增）；本批改动文件定向 `oxlint` 0 警告 0 错误。
- **定向单测**：`test/conformance/p4.virtualEngineExtensibility.conformance.test.ts`、`test/crossEndApplication.contract.test.ts`、`test/engineParity.test.ts`、`src/main/ipc.application.test.ts`、`src/main/remote/rpcHandler.application.test.ts`、`test/piCatalogProbe.test.ts`、`src/renderer/src/components/Composer.addMenuAccount.test.tsx` **7 文件 / 88 例全绿**；合流（`62b95bc1`）后另跑 100 文件 / 1424 例全绿。按契约 417 **未跑全量**。
- **待用户实测**：① 桌面 Antigravity 会话点输入框 `+` → 账号子菜单刷新单槽 / 切换账号；② 设置页刷新各引擎模型目录与 Claude Skill Proposals 探针；③ 手机端首页与会话页正常加载。期望无缺失 handler / 插件端口报错，账号与目录数据正确。

## 六、行为口诀（防退化）

> **「能力进插件端口，用例进 app 服务，纯模型进 shared；IPC/RPC 只转发。基线只减不增，账本要守恒；新增跨端模型先登记 R1，否则不许收尾。」**
