# 升级体检与原子晋级机制（Promotion Internals）

本参考说明 `engine-doctor.mjs` 与 `engine-evidence.mjs` 协同执行的状态机与门禁规则（事实源码以两脚本为准，不在此抄录代码）。

## 1. 状态探查与候选评估
- **`--status`**: 只读巡检全部或指定引擎的 tier（T1：`dsh` / `kimi` / `omp` / `claude` / `codex` / `antigravity`；T2：`pi` / `opencode`，按现有/指定场景体检）、认证与观察期版本、ledger 来源（仅 `probe` 可晋级、`legacy-unknown` 仅可回放）、当前缺口场景，并输出下一步唯一建议命令。
- **候选录制与 Pre-flight**: 调用 `engine-wire-recorder.mjs` 前可执行 `--preflight` 快速校验二进制存在、`--version` 探针与目录权限（`0` token，缺二进制等不可重试故障按 `E_PREFLIGHT_FAILED` 快 fail）；批量断续录支持 `--resume-dir` + `--retry`，`engine-doctor.mjs` 亦支持 `--retry <0-5>` 透传录制器对瞬态失败自动重跑。
- **Fail-closed 门禁**:
  - 版本必须来自现场探针（`engineVersionSource === 'probe'`）；`flag` / `unknown` 只可用于排障对比，严禁 `--promote`。
  - `engine-wire-diff` 遇到非法 JSONL（`skipped > 0`）或解析错误一律判停，不可用 `--accept-structural-change` 绕过；此外会一并扫描 `test/snapshots/<engine>/_incidents/` 帧作方言普查对照。
- **`--strict-auto` 与 `--stage-expected-diff` / `--from`**:
  - `--strict-auto`（面向 `Class-A` 探索/执行阶段）在 `parseArgs` 层硬拒绝 `--accept-structural-change`、`--graduate`、`--engine-version` 与 `--repeat 1`，自动开启 `--stage-expected-diff` 预览；运行期遇到任何 `wire` 结构改动、`moved > 0`、`modelMismatch`、`unclassifiedFrames`、`SEMANTIC_CHANGED` 或 `NO_BASELINE` 即阻断 `--write` 并将诊断与已录样本持久化到 `outDir` 供上级（`Class-B` / `Class-C`）零重录交接。
  - `--from <dir>` 兼容 `<dir>/<engine>/<scenario>` 与平铺 `<dir>/<scenario>`（含 `repeat-*`），复用已有录制重跑 `diff` / `--evaluate` / `--stage-expected-diff` / `--promote`，完全不重新 spawn 引擎 CLI。
  - `validateAcceptReason`（由 `engine-candidate-eval.mjs` 导出、两端门禁共享）对 `--accept-structural-change` / `--accept-review` 强制校验最低长度、反套话词典与技术锚点，并按受影响场景核验理由是否点名实际场景、帧类型或字段路径。
- **`--evaluate` & `diffExpectedJson`**:
  - `engine-candidate-eval.mjs` 除了校验回放稳定性、版本与 `modelId` 一致性，还支持 `--stage-expected-diff` 在临时 Staging 试算 `expected.json` 并按结构/字段语义对比基线（兼容 `kimi/codex/claude/dsh/antigravity` 标准对象、`omp` 摘要对象及 `opencode/pi` 事件数组三种形态），产出 `CLEAN` / `VALUE_ONLY` / `SEMANTIC_CHANGED` / `NO_BASELINE`。
  - `promote()` 在其唯一一次 Staging 重算后自动计算 `expectedDiff`；`--strict-auto` 传入 `rejectSemanticExpectedChange` 与 `requireExpectedBaseline`，若遇 `SEMANTIC_CHANGED` 或 `NO_BASELINE` 会在归档/写 `live` 前中止。

## 2. 按需方差地板与缓存
- 对 live 基线逐字或结构 `CLEAN` 且同模型（`modelMismatch === false`）的场景，仅需单遍录制（`effectiveRepeat: 1`）。
- 若出现结构变化、解析错误或跨模型不匹配，自动触发同版本第 2 遍方差测量（`variance-cache.json` 按 `{engine, version, scenario, modelId}` 缓存已测结果）；若显式传 `--repeat 1` 且无有效方差缓存，禁止直接 `--promote`。

## 3. Staging 重算 `expected.json`、单写口 `promote()` 与观察期分级
- `recomputeStagedExpected` 通过受控环境变量（`CS_SNAPSHOT=refresh CS_SNAPSHOT_ALLOW_WRITE=1 CS_SNAPSHOT_STAGE=1 CS_SNAPSHOT_STAGE_ROOT=<stagingDir>`）在隔离候选树内调用回放测试刷新 `expected.json`，绝不污染 live 基线 `test/snapshots/**`。
- `engine-doctor --promote --write` 执行以下原子事务（任一步失败自动回滚 live、archive、台账与 `engineCertification.ts`）：
  1. 校验 `evaluation` 结论为 `PASS` 或已审阅 `REVIEW`、场景覆盖完整、无阻断结构漂移（或已带 `--accept-structural-change "<reason>"` 且不含解析损坏）。
  2. 将旧 live 版本归档到 `test/snapshots/_archive/<engine>/<version>/`。
  3. 写入候选 `wire.jsonl`、`snapshot.json`（保留真实 `recordedAt`）与 staging 验证后的 `expected.json` 到 live 目录。
  4. 更新 `scripts/engine-certification-ledger.json`（记录 `recordedAt`、场景集、`codeRevision` 与 `certificationState`）及 `src/shared/engineCertification.ts` 清单：默认 `probation: args.graduate !== true`，写入 `ENGINE_PROBATION_VERSIONS`（`certificationState: 'probation'`）；显式传 `--graduate` 才直接写入 `ENGINE_CERTIFIED_VERSIONS`（`certificationState: 'certified'`）。
  5. 运行 `test/engineCertification.snapshots.test.ts`、`test/snapshot/productionComposition.smoke.test.ts` 与回滚兼容检查，确保三向账本与真实组合根装配自洽。
- **事故复现与固化**：观察期或现场捕获的事故包目录可通过 `npm run engine:doctor -- --incident <dir>` 调用真实适配器复现违例码（`test/snapshot/incidentRegression.test.ts`），经人工确认后执行 `npm run engine:doctor -- --promote-incident <dir> --confirm "<原因>"` 经隐私扫描落盘 `test/snapshots/<engine>/_incidents/<id>/`（标 `source: 'incident', certified: false`，仅作非认证回归夹具）。

## 4. 运行时外部升级防线、飞行记录仪与分层门禁
- **二进制指纹失效**：`src/main/engine/cliVersionProbe.ts` 通过 `binaryStatFingerprint`（`realpath + mtimeMs + size`）识别外部终端静默覆盖 CLI，安装完成同时调 `invalidateAllCliVersionProbes()`，确保长驻进程立即重探能力而不依赖重启。
- **非阻断兼容告警（契约 590）**：未认证版本或解码器产出的 `ProtocolIssue`（`unknown` / `schema-drift` / `unsupported` / `parse-fail` / `safe-ignore`）经 `protocolIssue.ts` 汇总至 `compatAudit`，仅通过**侧栏齿轮黄点、设置 › 引擎诊断卡与按指纹去重的一次性 warning Toast** 提示，严禁侵入对话视图挂载常驻横幅。
- **运行期飞行记录仪（`FlightRecorder`）**：`src/main/engine/runtimeWire/flightRecorder.ts` 对观察期版本与开发构建默认启用有界脱敏内存环形缓冲（正常回合零写盘），命中 6 类异常触发器（`invariant-violation` / `finalize-invariant` / `protocol-issue` / `watchdog-kill` / `adapter-exit` / `user-report`）时原子落盘 `<userData>/engine-wire/<session>-<stamp>/`。
- **分层门禁调度**：运行 `node scripts/run-gates.mjs engine-upgrade --engine <id>` 按引擎层级并行触发 `decoder` / `replay` / `productionComposition` smoke / `conformance` 门禁及各项静态守卫（`engine:compat:guard`、`engine:lifecycle:guard` 九项旁路棘轮、`engine:contract-binding`）。
