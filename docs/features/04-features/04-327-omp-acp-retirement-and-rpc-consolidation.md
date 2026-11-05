# 4.327 omp 引擎 ACP 退役 —— ACP 适配器移除与 omp-rpc 单一接入形态（2026-10-21）

## 1. 背景与判据

用户要求「把 omp 的 acp 代码去掉」。omp（`omp acp`，ACP ndjson stdio）与 omp-rpc（`omp --mode rpc-ui`，原生 JSONL RPC）是**同一二进制的两条协议壳**，共享同一 `~/.omp` 配置、同一模型目录与同一会话文件格式。

判据（功能设计收口 / 引擎退役，非纯 bug）：`src/shared/engineCapabilities.ts` 的 32 个能力面中，omp-rpc 已覆盖 30 面，且多数更强 ——

| 能力面 | omp（ACP） | omp-rpc |
|---|---|---|
| goal / goalState | U | **N** |
| steer | E | **N** |
| commandCatalog | E（仅推送） | **N**（`get_available_commands` 一等拉取） |
| contextWindowPush | U | **N** |
| 子代理 trans/ stats | U | **N** |
| contextLostSignal | **N** | U（降级） |
| fork | **N** | E（历史种子重放，降级） |

保留两条壳 = 双份维护（196KB 适配器 + 7 个测试 + 专属模块），收益为零。**接受的降级只有两项**：原生 fork 与 contextLost 专用信号。

## 2. 删除 ACP 专属（12 文件）

`src/main/engine/omp/` 整目录移除：

- `OmpAdapter.ts`（196KB，唯一 ACP 协议实现：`@agentclientprotocol/sdk` + `args.push('acp', …)`）
- `OmpAdapter.test.ts` / `.askElicitation.test.ts` / `.backgroundUsage.test.ts` / `.resumeGrace.test.ts` / `.startupStderr.test.ts` / `.subagentTail.test.ts` / `.subagentUsage.test.ts`
- `subagentTail.ts` + test（仅 OmpAdapter 消费）
- `resumeUsage.ts` + test（仅 OmpAdapter 消费）

`OmpAdapter` 的导出只有 class 本身被 `SessionManager` 的 `engine === 'omp'` 分支与测试消费，`approvalBucket` / `OmpAdapterOptions` / `ApprovalBucket` 无外部 import —— 删除面完全封闭，无反向依赖。

## 3. 共享件收口到 `src/main/engine/ompShared/`

`git mv` 迁移（保留历史），omp-rpc / codec / 主进程直接复用，零复制：

- `ompHome.ts`：agent 目录 / 会话根（`ompSessionStorage`，codec 与 resumeTarget 共用）
- `resolveOmp.ts` + test：CLI 解析、安装形态、目录拉取（`resolveOmpCli` / `fetchOmpCatalogCached` / `readOmpSnapshotAsync`）
- `subagentUsage.ts` + test：**只保留与协议无关的解析原语** —— `usageSampleFromLine`、`SubagentGenClock`、`statSafe`、`readRange`（采集策略在 `ompRpc/subagentUsage` 的 `OmpRpcSubagentUsage`）
- `textToolTranscriptGuard.ts` + test：文本工具转录兜底（契约 436，两壳共用）

所有 import / `vi.mock` / 脚本路径改指 `ompShared`；`engineCapabilityAudit`、`stubAdapters`、conformance 三文件的 `OmpAdapter` 探针删除（omp 用例不再存在）。

## 4. EngineId `'omp'` 全量移除

- `types.ts`：`EngineId` 联合、`ENGINE_LABELS` / `ENGINE_SHORT_LABELS` / `MCP_TOOL_SUPPORT` / `PLAN_MODE_SUPPORT` / `EngineConfigsSnapshot`、`McpEngineId`
- `engineCapabilities.ts`：`ENGINE_CAPABILITIES.omp` 与 `SUBAGENT_CARD_FIELDS.omp` 两表删除、`CapabilityEngineId` 收窄
- `engineGlyphs.ts`（字形 + 指纹）、`messageFold.ts`、`modelSwitchEffect.ts`、`subagentPresets.ts` / `subagentCapabilities.ts`、`vision.ts`（默认视觉目标）、`mobileImagePolicy.ts`、`extensionRegistry.ts`
- 主进程：`SessionManager`（omp 分支/回算/thinking 水合）、`engineConfigs`、`settings`、`ipc`、`rpcHandler`、`remoteService`、`settingsProjection`、`cron`、`slash`、`mcpProjection`、`modelContextWindow`、`engineCliUpdate`（`ENGINE_CLI_FAMILY` 退化为单成员）、`ompQuota`（品牌共享，路径改 ompShared）、`race`
- 双端 UI：`Composer` / `SettingsView` / `@shared/engineModelCatalog` / `EngineIcon` / `chatStore` / `effort` / i18n（引擎提示序号按实际展示序修正：antigravity 第四、claude 第五、dsh 第六、omp-rpc 第七）/ 移动端同构
- 门禁：conformance、engineParity（`PARITY_ENGINES`）、engineCapabilities、emitParity、capabilityAuditFingerprint、stubAdapters、各测试夹具

## 5. 存量数据幂等迁移（三入口单一真源）

- **sessions.json**（`SessionManager.loadPersistedMetas`）：`engine: omp → omp-rpc`，**保留 `engineSessionId`** —— ACP 会话 id 与会话文件 UUID 同源（`_<uuid>.jsonl`），omp-rpc 的 `resolveOmpRpcResumeTarget` 可解回同一文件原生 resume；解不出（布局未证实/文件已删/cwd 失配）时 `wasResume` 仍为真，走既有「resume 静默降级 → 历史种子补种」，**绝不清空导致首启空白失忆**。`subagentOverrides.omp` 键搬迁（目标已有值优先）。
- **settings**（`settings.migrate`，先于 sanitize）：`ompHiddenModels` 并入 `ompRpcHiddenModels`（目标非空优先）、`engineDefaults.omp`、`subagentRoles.omp`、`vision.targets`、`race.roles`、`documentAttachments.overrides`、`mcpServers[].engines.omp`（显式 false 不覆盖）。
- **cron-tasks.json**（`CronService.normalizeCronEngine`）：`engine` / `switchEngine` 归一 + 立即落盘。
- **races.json**（`RaceManager.normalizePersistedRoles`）：角色引擎归一 + **一次性回写**（`rolesMigrated` 标记，构造器尾部 persist）；赛马**载入 / 建场 / `updateRole` 三入口共用 `normalizeRoleConfig`** —— `omp → omp-rpc`、未知引擎在写入前拒绝（不再等到 `spawnRole → buildAdapter` 才炸，此时记录已落库、阶段链已开跑）。

## 6. 半迁移死代码清理（契约 202）

- `subagentUsage.ts`：`SubagentUsageTracker` / `ompSubagentRoot` / `subagentGenMsFromFiles` / `subagentFilesFingerprint` / `collectJsonl` 删除（ACP 专属，无生产调用方）；`subagentUsage.test.ts` 只保留解析原语与时长钟用例。
- `ompHome.ts`：`ompAgentDir` / `ompSessionsRoot` 便捷包装删除（调用方改用 `ompSessionStorage().agentDir`）。
- `SessionCost.backfillGenMs`：标注 **legacy-only**（旧快照可读、主进程不再产出；新旧 UI 管线保留向后兼容）。
- `scripts/probe-omp-*.mjs`（5 个）：标注「历史探针 / ACP 考古」并更新路径引用。

## 7. 验证

- 执行方式：`remove-omp-acp` workflow 六阶段（Plan → RemoveACP → EngineId → UI → Gates → Verify），**每阶段由 sonnet 子代理（impl-reviewer）审核**，发现 P0/P1 即修复并复审（24 agents；首轮共 P0×1 / P1×13 / P2×24，最终 Verify 复审 pass）。
- `npm run typecheck`（node / web / mobile + hooks / airspace / check-reuse / ui / agents-md / notes / test-policy）**exit 0**。
- 定向 **57 文件 / 937 例全绿**（ompShared / ompRpc / race / cron / settings / remote / conformance / capability / 双端 UI）。
- 契约 203 变异证明：回退 `updateRole` 的引擎归一 → 恰好该用例转红，恢复转绿；新增 races.json 迁移落盘、建场归一、updateRole 归一三组用例。
- 预存在的平台相关失败（dshCodec / zstdFrames / ompCodec 的 Windows 路径用例在 Linux 上红）已用 HEAD worktree 对照证明与本次删除无关。
- 按契约 417 **未跑全量**；coverage 基线（`scripts/coverage-baseline.json` 的 `src/main` 分区）因删除已测代码可能下降，发布前需跑 `npm run check:ci:coverage` 并按需 `--update-baseline`。

## 8. 待用户实测

1. 升级后打开存量 omp 会话：引擎显示「Oh My Pi RPC」，历史在、上下文续接（或出现既有降级补种提示）。
2. 设置 → 引擎：不再有「Oh My Pi」卡片；隐藏模型 / 子代理角色 / 默认模型沿用迁移后的值。
3. 旧定时任务（`engine` / `switchEngine = omp`）能正常触发；旧赛马能继续或「继续赛马」。
4. 新建会话引擎选择器无 omp；赛马「调整角色」提交 omp / 未知引擎 → 归一 / 拒绝。
