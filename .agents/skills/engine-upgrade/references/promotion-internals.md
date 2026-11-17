# 升级体检与原子晋级机制（Promotion Internals）

本参考说明 `engine-doctor.mjs` 与 `engine-evidence.mjs` 协同执行的状态机与门禁规则（事实源码以两脚本为准，不在此抄录代码）。

## 1. 状态探查与候选评估
- **`--status`**: 只读巡检全部或指定引擎的 tier、认证版本、ledger 来源（仅 `probe` 可晋级、`legacy-unknown` 仅可回放）、当前缺口场景，并输出下一步唯一建议命令。
- **候选录制与 Pre-flight**: 调用 `engine-wire-recorder.mjs` 前可执行 `--preflight` 快速校验二进制存在、`--version` 探针与目录权限（`0` token，缺二进制等不可重试故障按 `E_PREFLIGHT_FAILED` 快 fail）；批量断续录支持 `--resume-dir` + `--retry`。
- **Fail-closed 门禁**:
  - 版本必须来自现场探针（`engineVersionSource === 'probe'`）；`flag` / `unknown` 只可用于排障对比，严禁 `--promote`。
  - `engine-wire-diff` 遇到非法 JSONL（`skipped > 0`）或解析错误一律判停，不可用 `--accept-structural-change` 绕过。
  - `--evaluate` 运行 `engine-candidate-eval.mjs`，除校验回放稳定性外还检查版本与 `modelId` 一致性。

## 2. 按需方差地板与缓存
- 对 live 基线逐字或结构 `CLEAN` 且同模型（`modelMismatch === false`）的场景，仅需单遍录制（`effectiveRepeat: 1`）。
- 若出现结构变化、解析错误或跨模型不匹配，自动触发同版本第 2 遍方差测量（`variance-cache.json` 按 `{engine, version, scenario, modelId}` 缓存已测结果）；若显式传 `--repeat 1` 且无有效方差缓存，禁止直接 `--promote`。

## 3. Staging 重算 `expected.json` 与单写口 `promote()`
- `recomputeStagedExpected` 通过受控环境变量（`CS_SNAPSHOT=refresh CS_SNAPSHOT_ALLOW_WRITE=1 CS_SNAPSHOT_STAGE=1 CS_SNAPSHOT_STAGE_ROOT=<stagingDir>`）在隔离候选树内调用回放测试刷新 `expected.json`，绝不污染 live 基线 `test/snapshots/**`。
- `engine-doctor --promote --write` 执行以下原子事务（任一步失败自动回滚 live、archive、台账与 `engineCertification.ts`）：
  1. 校验 `evaluation` 结论为 `PASS` 或已审阅 `REVIEW`、场景覆盖完整、无阻断结构漂移（或已带 `--accept-structural-change "<reason>"` 且不含解析损坏）。
  2. 将旧 live 版本归档到 `test/snapshots/_archive/<engine>/<version>/`。
  3. 写入候选 `wire.jsonl`、`snapshot.json`（保留真实 `recordedAt`）与 staging 验证后的 `expected.json` 到 live 目录。
  4. 更新 `scripts/engine-certification-ledger.json`（记录 `recordedAt`、场景集与代码 `revision`）及 `src/shared/engineCertification.ts` 清单。
  5. 运行 `test/engineCertification.snapshots.test.ts`、`test/snapshot/productionComposition.smoke.test.ts` 与回滚兼容检查，确保三向账本与真实组合根装配自洽。

## 4. 运行时外部升级防线与分层门禁
- **二进制指纹失效**：`src/main/engine/cliVersionProbe.ts` 通过 `binaryStatFingerprint`（`realpath + mtimeMs + size`）识别外部终端静默覆盖 CLI，安装完成同时调 `invalidateAllCliVersionProbes()`，确保长驻进程立即重探能力而不依赖重启。
- **非阻断兼容告警**：未认证版本或解码器产出的 `ProtocolIssue`（`unknown` / `schema-drift` / `parse-fail`）经 `protocolIssue.ts` 汇总至 `compatAudit` 并推渲染层 `EngineCompatBanner` 非阻断横幅。
- **分层门禁调度**：运行 `node scripts/run-gates.mjs engine-upgrade --engine <id>` 按引擎层级并行触发 `decoder` / `replay` / `productionComposition` smoke / `conformance` 门禁及各项静态守卫（`engine:compat:guard`、`engine:lifecycle:guard`、`engine:contract-binding`）。
