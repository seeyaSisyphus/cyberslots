---
name: engine-upgrade
command: engine-upgrade
disable-model-invocation: true
description: 仅斜线命令触发（禁止 AI 自动触发）。将已接入引擎安全跃迁到目标版本：按步骤难度分级（Class-A/B/C）路由任务与 XAgent 分工 → 状态探查 → 候选录制与评估 → 单写口原子晋级 → 受控升级与收尾。【红线：单跑diff未测方差不可结论；只认 probe 证据；Staging 重算 expected 后由 promote() 唯一落 live；禁覆盖 live 目录与 --generate --write】
---

# 引擎版本跃迁（Engine Upgrade）

仅用于**已接入引擎**的版本升级与认证；新引擎接入走 `engine-onboard`，单引擎 bug 走常规修复流程。

## 0. 唯一状态机入口

任何时候先读当前状态，按给出的唯一建议命令推进：

```bash
npm run engine:doctor -- --status --engine <id>
```

> 引擎各场景差异与排障见 [references/engine-quirks.md](references/engine-quirks.md)，门禁与事务详情见 [references/promotion-internals.md](references/promotion-internals.md)。

## 1. 三层真值

| 层 | 回答问题 | 真值来源 | 禁止 |
| --- | --- | --- | --- |
| 版本因果 | 是否上游版本变化导致 | `npm run engine:protocol:diff -- --engine <id> --from <old> --to <new>`；运行时由 `cliVersionProbe`（含 `binaryStatFingerprint`）探测漂移 | 仅看单次录制字段增减反推或永久缓存旧版本 |
| 运行时能力 | 适配器能否稳定消费新 wire | 真实适配器驱动回放 + `engine-candidate-eval` + `production-composition` / `journey` 冒烟 | 拿 `structural:false` 当用户无感 |
| 用户可见 | 卡片/提问/审批/子代理外观 + 兼容告警 | Staging 重算后的 `expected.json` diff + `ProtocolIssue` 审计与契约 590 三通道（侧栏齿轮黄点 / 设置诊断卡 / 一次性去重 Toast）校验 | 以不报错替代外观审阅、静默吞未知帧或在对话内挂常驻横幅 |

## 2. 步骤任务分级（Class-A / Class-B / Class-C）与 XAgent 调度原则

本 Skill **不绑定具体模型或引擎名**，按步骤复杂度与权限风险划分三档 Class；协调者（或用户）可在执行时动态将各 Class 指派给不同档位的模型 / XAgent：

| 任务级别 | 能力与职责边界 | 允许改动范围 | 硬禁区（越界立即停手转交） |
| --- | --- | --- | --- |
| **Class-A**（只读侦察 / 机械录制与门禁执行） | 状态探查、`protocol:diff`、`--capability-audit` 与 `engine-capability-evidence --check`（S1b-Delta / S1b-Reality 离线盘点）、Pre-flight、候选录包、`--strict-auto` 评估、无结构变更且非 `S1b required` 的观察期晋级、既定单测/门禁运行与证据汇总 | 仅命令行运行与 `.dev/engine-doctor/**` 报告产出（零源码与快照改动） | **禁改** `src/**`、`mobile/**`、`scripts/engine-*.mjs`、`test/snapshot/*.replay.test.ts`；禁传 `--accept-structural-change` / `--accept-review` / `--accept-capability-audit` / `--graduate` / `--engine-version`；遇到任何 `diffBlocking` / `unclassifiedFrames` / `modelMismatch` / `SEMANTIC_CHANGED` / `NO_BASELINE` / `S1b required` / `contradiction` / `NATIVE_MAPPING_REGRESSION` 必须原地停手转交 |
| **Class-B**（单引擎局部适配与断言修复） | Wire 差异归因、目标引擎 `dialect` / 解码器 / `versionOverrides` 修复、未支持能力解锁的最小协议探针、回放不变量测试调整、`--from` 零重录复验与事故回放定位 | 目标引擎 `dialect`、`*WireDecoder.ts`、`<id>.plugin.ts` 的 `protocolProfile.versionOverrides` 及对应单引擎测试 | **禁改**共享 K1–K8 内核、`@shared/steerPolicy`、`@shared/interactionPolicy`、UI 组件、跨端协议与测试基础库；禁止弱化或删除回放不变量来凑绿；遇跨层改造、新原生能力接入或 `SEMANTIC_CHANGED` 用户后果需裁决时升级 `Class-C` |
| **Class-C**（跨层架构、语义终审与正式签字） | 跨层/传输/认证升级定级与已解锁能力接入（转 `engine-onboard`）、`SEMANTIC_CHANGED` 用户可见外观裁决、`--accept-structural-change` / `--accept-review` / `--accept-capability-audit` 签字、`--graduate` 转正、新增 `native` 子键时跑 `--require-proven subagent.stats`、UI 升格前全引擎横向实证对账 | 全仓（遵循常规任务边界与共享件准则） | 不做无差别的首次录包与常规跑测，应直接消费下级留存的 `--from <recordedDir>` 与 `report.md` 零重录终审 |

- **严控自动化（`Class-A`）与跨档零重录移交**：
  ```bash
  npm run engine:doctor -- --engine <id> --strict-auto --evaluate --fail-on-verdict --retry 2
  npm run engine:doctor -- --engine <id> --from <recordedDir> --strict-auto --promote --write
  ```
  - `--strict-auto` 触发阻断时会自动落盘 `Wire`/`Snapshot`/`report.json`/`report.md` 而不改 `live`；后续档位修完解码器后直接复用 `--from` 复验，不重复启动 CLI 录制：
    ```bash
    npm run engine:doctor -- --engine <id> --from <recordedDir> --evaluate --stage-expected-diff --fail-on-verdict
    ```
  - **跨档最小交接包**：`<engine>`、旧/新版本号、升级类别与当前阻断 Step、`<recordedDir>` 与 `report.md` 路径、`expectedDiff.overallVerdict`、`unclassifiedFrames`、`semanticChanges` 摘要。

## 3. 标准化跃迁流（逐步骤标注 Class）

### S1 只读侦察、未支持能力复查与分流定级（默认 `[Class-A]` 执行；探针与定级按 `[Class-B]` / `[Class-C]`）

1. **`[Class-A]` 状态与协议因果**：执行 `npm run engine:doctor -- --status --engine <id>` 核对当前认证版本、缺口场景与下一步命令；对声明了上游生成协议产物的引擎（`kimi` / `omp` / `codex`）跑只读对比（含生命周期字段、`$ref` 变化，以及 `codex` 的 Rust `#[experimental("...")]` 实验性协议面与 `FeatureSpec` 特性开关阶段/默认值变更检测）：
   ```bash
   npm run engine:protocol:diff -- --engine <id> --from <old> --to <new>
   ```
2. **`S1b` 未支持/降级能力复查（`S1b-Delta` + `S1b-Reality`：`[Class-A]` 盘点 → `[Class-B]` 探针 → `[Class-C]` 裁决）**：
   - **触发口径**：① **必须复查（`required`）**：主版本跃迁（`major` 变化）、`0.x` 次版本跃迁，或 `protocol:diff` / `censusDiff` / `sideChannelDiff` / 能力证据 / 实验性协议面 / 特性开关漂移 / 未归因非热切设置轴（`unclassified`）出现信号；② **按需提示（`recommended`）**：普通 `minor` 版本跃迁（建议同步检查 `actionable` 运行期设置切换与特性开关）。
   - **`S1b-Delta`（版本增量复查）**：按 `oldTag..newTag` 源码 diff（覆盖协议、服务与核心步级执行器目录如 `opencode` 的 `packages/core/src/session`、`dsh` 的 `packages/core/agent{,-loop}`、`codex` 的 `protocol` 与 `features`）/ 官方 Changelog / `protocol:diff` / `sideChannelDiff` 核对本次新解锁的能力与特性开关转正。
   - **`S1b-Reality`（存量真值抽查，离线零 token + 可选特性开关探针）**：每次升级可执行下列两命令，直查真机 `wire.jsonl`（默认合并 `subagent` + `subagent-stats`，可 `--scenario` 定向）、旁路信道、延迟未接子键（`client-not-connected`）以及**运行期设置切换非热切项**（`settingSwitchEffects`：`model` / `effort` / `permission` 的 manifest AST 声明 × `scripts/engine-setting-switch-audit.json` 结构化原因，防「本端已改写实现或上游早已支持但 manifest 仍保守」）；对登记了 CLI 特性观测的引擎（如 `codex` 的 `step_model_switching`）可加 `--probe-features` 现场核对；**严禁以 `oldTag..newTag` 无改动反推「上游协议不支持」**：
     ```bash
     node scripts/engine-capability-evidence.mjs --check --engine <id>
     npm run engine:doctor -- --capability-audit --engine <id> --probe-features
     ```
   - **上游核查渠道与处置边界**：开源仓只读 `fetch` 按 tag diff，闭源引擎只看官方 Changelog 与 CLI/握手帧（来源总表见 [references/promotion-internals.md](references/promotion-internals.md)）。遇到 `contradiction`（`SOURCE_ABSENT_BUT_OBSERVED`）、`NATIVE_MAPPING_REGRESSION` / `SOURCE_DROPPED_REGRESSION` 或 `S1b required` 时，`Class-A` 立即停手转交（现网弱语料的 `unproven` / `unobserved` 不阻断常规晋级）；疑似解锁交 `[Class-B]` 做最小探针；暂缓接入须更新理由（禁留失实「上游无此能力」）。
   - **UI 升格联动规范**：当 UI 将某能力字段升格为主视图一等展示位前，必须先对全部已接入引擎跑通横向实证对账与真值补齐，避免 UI 空位放大隐蔽缺口（详规见 [references/promotion-internals.md](references/promotion-internals.md)）。
3. **分流定级**（若版本号未变且 `--status` 为 `CLEAN` 则无需跃迁，直接收尾）：
   - **纯加性/无退化 → `[Class-A]`**：只新增未见帧/字段、既有回放与能力面无退化 → 走 S2 录制与方差校准（默认零源码改动），直达 `S4a` 凭 `probe` 证据晋级观察期。
   - **字段/帧方言或版本局部策略漂移 → 移交 `[Class-B]`**：协议通道与能力面不变 → 进入 `S3a` 维护目标引擎 `dialect`、`*WireDecoder.ts` 与 `<id>.plugin.ts` 的 `protocolProfile.versionOverrides`。
   - **新能力解锁/传输/认证/跨层变更 → 移交 `[Class-C]`**：立即转交 `engine-onboard`。

### S2 Pre-flight 与候选录制取证（`[Class-A]`）

先零消耗探活，再带 `--strict-auto` 跑候选体检：

```bash
node scripts/engine-wire-recorder.mjs --engine <id> --preflight
npm run engine:doctor -- --engine <id> --strict-auto --evaluate --fail-on-verdict --retry 2
```

- 大批量/易超时场景可调用录制器断点续录与瞬态重试：
  `node scripts/engine-wire-recorder.mjs --engine <id> --resume-dir <dir> [--scenarios s1,s2] --retry 2`
- 涉及后台提问、并发引导、子代理统计/工具计数与旁路实证，或**回合内模型热切验证**时，可按 `engine-scenario-extras.json#probes` 显式点名真机探针（如 `question-background` / `steer-during-tool` / `steer-with-background` / `subagent-stats` / `model-hot-switch`；均不进正式认证集）。运行 `model-hot-switch` 须传 `--switch-model-id <alt-model>`（与初始模型不同），录制器会在两步工具回合的运行窗内调用 `adapter.setModel()` 并由 wire 分析器产出 `hot-observed` / `next-turn-only` / `rpc-sent-unconfirmed` / `switch-failed` 结论。当新增或升格 `native` 子代理统计子键时，`[Class-C]` 须执行 `node scripts/engine-capability-evidence.mjs --check --engine <id> --require-proven subagent.stats` 验实。
- 规则：认证仅接受 `engineVersionSource === 'probe'`；出现 diff/mismatch 时 doctor 自动触发按需方差测量，严禁绕过。

### S3 差异审阅与映射修复（`[Class-B]` 修复 / `[Class-C]` 语义终审）

```bash
node scripts/engine-wire-diff.mjs --old <baselineDir> --new <candidateDir> --classify
```

- **S3a 方言/解码器修复（`[Class-B]`）**：面对 `BLOCKING` / `unclassifiedFrames`（不涉新能力/传输/跨引擎状态机），根据真实 wire **仅调整目标引擎 `dialect` 目录（`defineDialectCatalog`）、`*WireDecoder.ts` 纯映射层（返回 `{ intents, issues }`，严禁静默 `default: return []` 吞帧）与 `<id>.plugin.ts` 的 `protocolProfile.versionOverrides`**（按 semver 区间求值；**方言目录外禁 `asRecord` / `isRecord` / `JSON.parse` 解析 raw wire**）；修复后用 `npm run engine:doctor -- --engine <id> --from <recordedDir> --evaluate --stage-expected-diff --fail-on-verdict` 零重录验证。
- **回放断言纪律（契约 598，`[Class-B]`）**：回放测试只钉语义不变量，严禁把单次录制的字面值（token 数、具体版本号）或受 I/O 时序决定的事件相对位置（如 `system.notice`）钉进断言；非不变量时序须在比对前双侧同构归一。
- **S3b 语义与外观终审（`[Class-C]`）**：遇到 `SEMANTIC_CHANGED`、`REVIEW` 或需要 `--accept-structural-change` / `--accept-review` 时，人工/高阶审阅用户可见变化（卡片/提问/审批/子代理外观及契约 590 三通道告警），形成包含具体场景、变更帧/字段路径与用户后果的审阅依据。

### S4 单写口原子晋级（唯一写 live 通道：`S4a [Class-A]` / `S4c [Class-B]` / `S4b [Class-C]`）

- **S4a 纯加性观察期晋级（`[Class-A]`）**：仅当 `--strict-auto --evaluate` 无阻断且 `expectedDiff` 为 `CLEAN` / `VALUE_ONLY` 时执行（默认进入观察期 `ENGINE_PROBATION_VERSIONS`，自动开启 `FlightRecorder` 有界脱敏内存缓冲）：
  ```bash
  npm run engine:doctor -- --engine <id> --from <recordedDir> --strict-auto --promote --write
  ```
- **S4b 需审阅签字晋级或转正（`[Class-C]`）**：涉及 `--accept-structural-change`、`--accept-review`、`S1b required`（须附 `--accept-capability-audit` 点名具体能力面/子键与结论）或观察期稳定后 `--graduate` 时，复用 `--from` 执行唯一写口（独立记录台账 `capabilityAudit` 字段，不污染 `anomalies`）：
  ```bash
  npm run engine:doctor -- --engine <id> --candidate <candidateDir> --promote --write
  npm run engine:doctor -- --engine <id> --from <recordedDir> --promote --write \
    --accept-structural-change "<点名受影响场景、帧或字段路径及理由>" \
    --accept-review "<点名受影响场景与值差异/UI后果审阅依据>" \
    --accept-capability-audit "<点名具体能力面/子键与 S1b-Delta/S1b-Reality 核查结论>" \
    --graduate
  ```
- **S4c 事故回放定位与回归固化（`[Class-B]` 复现 / `[Class-C]` 确认固化）**：`--incident` 复现可由 `Class-B` 执行；确认固化为非认证回归夹具（`test/snapshots/<engine>/_incidents/`）需 `Class-C` 签发 `--confirm`：
  ```bash
  npm run engine:doctor -- --incident <incidentDir>
  npm run engine:doctor -- --promote-incident <incidentDir> --confirm "<已审阅确认理由>"
  ```
- 晋级事务在隔离 Staging 重算并校验 `expected.json` 后原子同步归档、`live`、台账与 `engineCertification.ts`（任一步失败全量回滚）。完成后可交由 **`[Class-A]`** 运行既定回归与分层门禁：
  ```bash
  npx vitest run test/engineCertification.snapshots.test.ts test/snapshot/productionComposition.smoke.test.ts
  node scripts/run-gates.mjs engine-upgrade --engine <id>
  ```

### S5 受控升级闸门（应用侧逻辑改动属 `[Class-C]`；现状按契约跑既定测试属 `[Class-A]`）

认证闸 → 忙闸复查 → 停引擎 → 安装 → 作废缓存（`invalidateAllCliVersionProbes`，含 `binaryStatFingerprint` 重检）→ 回读版本 → 装后闸。
- `allowUncertified` 仅本次放行，不落盘、不回滚；外部静默升级后由指纹漂移与 `ProtocolIssue` / 契约 590 三通道（侧栏齿轮黄点 / 设置诊断卡 / 一次性去重 Toast）非阻断告警提示，不硬拦截正常会话，严禁在对话视图挂常驻横幅。
- 回滚仅限破坏性阶段失败且精确回退源版本。

### S6-S7 冒烟与收尾（证据三件套：`[Class-A]` 执行校验；若修失败则按问题级别升级）

1. **`[Class-A]` 验收证据**：定向测试与检查通过记录（未实测真机须明示「待用户实测」+ 最小复现步骤；只跑定向须写「未跑全量」）；凡触发 `S1b`（`required` / `recommended` 已展开）者，收尾必附「未支持/降级能力复查结论」（仍不支持 / 已解锁转 `engine-onboard` / 已解锁暂缓并已更新理由）。
2. **`[Class-A]` 改动面约束**：改动列表 ⊆ `scope:check` 允许面（严禁修改 `docs/**` 或回退其他会话改动）。
3. **`[Class-A]` 终态门禁**：最新一版代码上的 `npm run typecheck`、`npm run verify:artifacts`、`npm run engine:compat:guard`（新测试零私有旁路，统一用 `adapterTestSeams.ts`）、`npm run engine:lifecycle:guard`（全量旁路棘轮：IR 字面量 / 裸审计 / `direct-kernel-ingest` / 方言外 raw wire 解析 / K6 与 K8 唯一装配点 / 交互取消哨兵单点 / 解码入口单点 / `confirmable` 引导接线）与相关 `replay` / `journey` / `projectionParity` / `production-composition` 测试全绿。

## 4. 硬红线

1. **禁止手写或覆盖 live 基线**：禁止手动向 `test/snapshots/<engine>/<scenario>/` 拷贝文件、禁止对 live 树手动执行 `CS_SNAPSHOT=refresh`、禁止用 `engine:evidence --generate --write` 重建已存在台账。
2. **禁止跳过 fail-closed 检查**：`unknown` / `flag` 版本、损坏 JSONL（`skipped > 0`）、缺场景缺方差均不得晋级。
3. **禁止无录制通道引擎认证**：无 recorder 通道或 `legacy-unknown` 只可回放，不可写入认证清单。
4. **禁止单跑 diff 下归因结论**：未过方差地板前只能报告 `INCONCLUSIVE`。
5. **禁止泄露隐私**：证据、报告与提交物不得出现本机绝对路径、`.dev/` 临时目录、密钥或私有 registry。
