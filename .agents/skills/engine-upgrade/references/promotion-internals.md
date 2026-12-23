# 升级体检与原子晋级机制（Promotion Internals）

本参考说明 `engine-doctor.mjs` 与 `engine-evidence.mjs` 协同执行的状态机与门禁规则（事实源码以两脚本为准，不在此抄录代码）。

## 1. 状态探查、S1b 未支持能力复查与候选评估
- **`--status`**: 只读巡检全部或指定引擎的 tier（T1：`dsh` / `kimi` / `omp` / `claude` / `codex` / `antigravity`；T2：`pi` / `opencode`，按现有/指定场景体检）、认证与观察期版本、ledger 来源（仅 `probe` 可晋级、`legacy-unknown` 仅可回放）、当前缺口场景，并输出下一步唯一建议命令。
- **`--capability-audit` 与 `report.unsupportedCapabilityRecheck`（S1b-Delta + S1b-Reality）**：
  - 由 `scripts/engine-scenario-coverage.mjs` 通过 TypeScript AST 只读汇总五张真源表：`ENGINE_CAPABILITIES` 的 `unsupported`/`emulated`、`SUBAGENT_CARD_FIELDS` 的 `unsupported`、`SUBAGENT_STATS_CAPABILITIES` 的复合 stats 子键（区分 `unsupportedCause`: `'protocol-absent' | 'client-not-connected' | 'not-applicable'`）、`ENGINE_PARITY` 的 `waived`、`engine-scenario-gaps.json` 的 `unrecordable`，以及**运行期设置切换 `settingSwitchEffects`**（JSON 字段名为 `nonHotSettingSwitches` / `featureFlagWatches`，Markdown 节标题为 `### 6. settingSwitchEffects`；AST 直读 `src/shared/engines/<id>.manifest.ts` 的 `modelSwitchEffect`/`permissionSwitchEffect` 与 `src/shared/settingSwitchEffect.ts` 的 `EFFORT_SWITCH_EFFECT` 且解析失败 fail-closed，并与 `scripts/engine-setting-switch-audit.json` 的结构化原因 `protocol-absent | experimental-disabled | client-not-connected | policy-conservative | not-applicable` 及特性开关观测项对账；`--check` 带反垃圾门禁：manifest 升格热切后残留旧非热切登记即红，未登记原因则标为 `unclassified` 并拉升 S1b 为 `required`）（附带 `antigravity` 等 `sideChannels` 旁路路径模板，未知引擎 fail-closed 抛错）。
  - **三轴能力证据模型**：每个能力子键拆分三正交轴 —— **声明态**（`SUBAGENT_STATS_CAPABILITIES`）、**子作用域原始源可得性**（仅在对应子会话/子线程/`tool_use_result`/旁路 schema 上抽取，严禁父会话 token/usage 跨作用域冒充）与 **IR 夹具实证**（`expected.json` 是否产出，严格区分数值 `0` 与 `undefined`）。
  - **`scripts/engine-capability-evidence.mjs` 五态与硬错误**：
    - 五态：`proven`（声明 `native` + 子作用域来源观测 + `expected.json` 有产出）、`unproven`（声明 `native` 但缺源或未进 IR，细分 `'source-observed-ir-missing' | 'source-unobserved'`；`candidateMode` 仅豁免已有观测源但暂未重算 IR 的 `source-observed-ir-missing`，绝不豁免 `source-unobserved`）、`deferred`（`unsupportedCause === 'client-not-connected'` 延迟债，进 S1b 复查）、`unobserved`（`protocol-absent` 且未观测到来源）、`not-applicable`（`not-applicable` 且未观测到来源）。
    - 硬错误（均不可由 baseline 豁免，发现即全链路 `BLOCKED`）：`SOURCE_ABSENT_BUT_OBSERVED`（`contradiction`：声明协议真缺或无此面却在子作用域真实观测到来源）、`NATIVE_MAPPING_REGRESSION`（按场景与字段观测口径对比：某场景含 `expected.json` 且测到原始来源时，基线 `proven` → 候选丢失 IR 产出即阻断，不会被同批另一暂缺 `expected.json` 的场景拖成跳过）、`SOURCE_DROPPED_REGRESSION`（基线 `proven` → 候选重算 `expected.json` 后来源与 IR 均消失，或依赖旁路的 `proven` 成员在候选中整条旁路消失）、`SIDE_CHANNEL_ERROR`（旁路损坏/读失败 `malformedLines > 0 || readErrors > 0` 全链路 fail-closed 硬阻断，`audit` / `diff` / `check` / `eval` / `doctor` / `promote` 一律拦停且禁止 `--update-baseline`）与 `EVIDENCE_SCHEMA`（非可选场景下的空目录 / 未知引擎 / 损坏或缺失基线·wire·json）。
    - 支持 `--check`（对比 `scripts/engine-capability-evidence-baseline.json` 棘轮，缺失基线 fail-closed）、`--engine <id>`、`--scenario <name>`（默认并集扫描 `subagent` + `subagent-stats`）、`--candidate <dir>`、`--require-proven subagent.stats`、`--update-baseline`（在 `parseArgs()` 直接拒绝搭配 `--engine` / `--candidate` / `--scenario`）、`--selftest`。
  - **`sideChannelSchema` 与 `sideChannelDiff`**：`engine-recorders/engines.mjs` 的 `extractSanitizedSideChannelSchema` 仅对显式协议白名单容器（`tool_calls`、`usage`、`metrics`、`token_usage`、`tokenUsage`、`model_usage`、`planner_response`，`tool_calls[]` 仅保留白名单结构键）向下递归、`realpathSync` + `isWithinDir` 拒绝父目录软链逃逸、`accountSlot > 1` 优先查录制隔离槽位、`sessionFiles` 与 `childIds` 按真实路径与 `childId` 去重，损坏行/读失败输出脱敏 `sideChannelError` 并全链路硬阻断；`engine-doctor.mjs` 单独对比生成 `report.sideChannelDiff`（绝不混入 `censusDiff.unclassifiedFrames`），出现 `addedKeys` 或 `removedKeys` 即触发 S1b `required`。
  - 独立调用 `npm run engine:doctor -- --capability-audit --engine <id> [--candidate <bin目录>] [--probe-features] [--fail-on-verdict] [--json]` 可在录制前直接拉取全量清单（含 Section 6 `settingSwitchEffects` 及白名单只读特性开关探针如 `codex features list` 漂移/缺失检测；传 `--candidate` 时将候选目录置顶 `PATH`）；执行 `engine-doctor` 体检时自动评估版本跃迁、新增协议面、`sideChannelDiff`、`sideChannelErrors`、`capabilityEvidenceDiff`、`experimentalDiff`、`featureFlagDiff` 与未归因非热切设置轴（`assessUnsupportedCapabilityRecheck`，仅跳过不在 `SUBAGENT_STATS_CAPABILITIES` 的合成测试引擎，真实引擎抛错不吞掉）：
    - **`required`（强制复查，报告自动展开完整清单；`--strict-auto` 阻断并提示转交，`--promote --write` 强制要求 `--accept-capability-audit`）**：主版本跃迁（`major` 变化）、`0.x` 次版本跃迁，或 `censusDiff` / `sideChannelDiff` / `capabilityEvidenceDiff` / `experimentalDiff` / `featureFlagDiff` / 未归因设置轴（`unclassified`）出现新增帧、新增旁路键、`sideChannelErrors`、`sourceDropped`、新增未支持观测源、实验性 RPC 增删/转正、被观测特性开关漂移或高信噪比统计/设置切换复合字段（`sessionStats` / `tokenUsage` / `totalTokens` / `totalToolUseCount` / `totalDurationMs` / `subagentTiming` / `toolCalls` / `switchModel` / `selectModel` / `setModel` / `modelSelection` / `step_model_switching` / `next_step_settings` / `turn_settings` / `thread_settings` / `settings_update` 等；仍不纳入裸 `model` / `duration` / `cost` 防 patch 误报）；
    - **`recommended`（提示按需复查）**：普通 `minor` 跃迁且无上述强信号（报告给摘要计数含 `settingSwitch(actionable)` 与 `--capability-audit` 命令）；
    - **`none`**：同版本或 `patch` 小版本且无新增协议/能力面/旁路/特性开关/未归因设置轴信号（静默省略，不干扰常规小版本流程）。
  - **UI 升格联动规范**：渲染层将某能力字段升格为主视图一等展示位前，必须先跑通全引擎 `engine-capability-evidence.mjs --check` 与横向实证对账；对 `client-not-connected`（`deferred`）但协议已有的引擎优先评估补齐接线，避免主视图暴露成片空白。
- **`engine-protocol-diff` 生命周期结构 diff + Codex Rust 实验面/特性开关 diff**：除 JSON Schema 结构与 TS / Zod / ArkType 工具生命周期入参（`background`/`detached`/`async`/`timeout`/`run_in_background`）及 `$ref` 目标漂移外，还独立处理 `codex` 的 `.rs` 协议根（`codex-rs/app-server-protocol/src/protocol` 与 `codex-rs/features/src`），跳过注释/字符串/宏参数精准提取 `#[experimental("...")]` 增删与 `FeatureSpec` 阶段/默认值（`promoted`）变更，填补上游 `experimental_api: false` 导致导出 schema 不可见的盲区（绝不把 `.rs` 喂给 TS 解析器）。
- **候选录制、Pre-flight 与真机探针（`probes`）**: 调用 `engine-wire-recorder.mjs` 前可执行 `--preflight` 快速校验二进制存在、`--version` 探针与目录权限（`0` token，缺二进制等不可重试故障按 `E_PREFLIGHT_FAILED` 快 fail）；批量断续录支持 `--resume-dir` + `--retry`，`engine-doctor.mjs` 亦支持 `--retry <0-5>` 与 `--switch-model-id <id>` 透传录制器；`scripts/engine-scenario-extras.json#probes` 登记的真机探针（如 `question-background` / `steer-during-tool` / `steer-with-background` / `subagent-stats` / `model-hot-switch`，`coverage: 'extra'`）可用 `--scenarios` 显式录制取证，但不进必需矩阵与正式认证台账。
- **Fail-closed 门禁**:
  - 版本必须来自现场探针（`engineVersionSource === 'probe'`）；`flag` / `unknown` 只可用于排障对比，严禁 `--promote`。
  - `engine-wire-diff` 遇到非法 JSONL（`skipped > 0`）或解析错误一律判停，不可用 `--accept-structural-change` 绕过；同时抽取 `steerTrace` 校验 steer 关键帧相对顺序与 `prompt_ids`/`placement`/`turn_id`/`delivery` 关联字段（顺序破坏或关联错位直接 `BLOCKING`），并扫描 `test/snapshots/<engine>/_incidents/` 帧作方言普查对照。
  - `engine-candidate-eval.mjs` 内置 7 条高确定性 G1 运行期不变量（`permission.tombstone-replay-conflict` / `permission.blocking-mismatch` / `permission.premature-cancel-on-turn-end` / `steer.echo-duplicate` / `steer.confirmed-unknown-or-stale-epoch` / `steer.echo-after-own-turn-end` / `turn.ended-order-inversion`），命中结构化证据即直接 `BLOCKED`；`steer` 录制断言同步校验确认/取消收敛、禁重复确认、禁 `boundary-emulated` 伪造 `steer.confirmed`、回合单调、收尾 `idle` 与双轨证据。
- **`--strict-auto` 与 `--stage-expected-diff` / `--from`**:
  - `--strict-auto`（面向 `Class-A` 探索/执行阶段）在 `parseArgs` 层硬拒绝 `--accept-structural-change`、`--accept-review`、`--accept-capability-audit`、`--graduate`、`--engine-version` 与 `--repeat 1`，自动开启 `--stage-expected-diff` 预览；运行期遇到任何 `wire` 结构改动、`moved > 0`、`modelMismatch`、`unclassifiedFrames`、`evaluation.verdict !== 'PASS'`、`SEMANTIC_CHANGED`、`NO_BASELINE`、能力证据硬错误或 `S1b required` 即阻断 `--write` 并将诊断与已录样本持久化到 `outDir` 供上级（`Class-B` / `Class-C`）零重录交接。
  - `--from <dir>` 兼容 `<dir>/<engine>/<scenario>` 与平铺 `<dir>/<scenario>`（含 `repeat-*`），复用已有录制重跑 `diff` / `--evaluate` / `--stage-expected-diff` / `--promote`，完全不重新 spawn 引擎 CLI。
  - `validateAcceptReason`（由 `engine-candidate-eval.mjs` 导出、两端门禁共享）对 `--accept-structural-change` / `--accept-review` / `--accept-capability-audit` 强制校验最低长度、反套话词典与严格技术/S1b 锚点（禁泛化点号匹配与跨引擎借叶子名冒充），按受影响场景、`requiredItems` 与新增 `requiredSignals`（二者独立分组校验，禁止沿用旧例行理由敷衍新信号）核验理由是否点名实际项。
  - `--accept-capability-audit` 审阅结论经 `promote()` 落盘到 `scripts/engine-certification-ledger.json` 条目的独立 `capabilityAudit` 字段（`{ auditedAt, reason, triggerLevel, counts }`，`triggerLevel` 按实填写，无 S1b 触发自愿传入记 `'none'` / `'manual'`），**绝不写入 `anomalies`**（不影响 `--graduate` 转正检查）。
- **`--evaluate` & `diffExpectedJson`**:
  - `engine-candidate-eval.mjs` 除了校验回放稳定性、版本与 `modelId` 一致性，还支持 `--stage-expected-diff` 在临时 Staging 试算 `expected.json` 并按结构/字段语义对比基线（兼容 `kimi/codex/claude/dsh/antigravity` 标准对象、`omp` 摘要对象及 `opencode/pi` 事件数组三种形态），产出 `CLEAN` / `VALUE_ONLY` / `SEMANTIC_CHANGED` / `NO_BASELINE`。
  - `promote()` 在其唯一一次 Staging 重算后自动计算 `expectedDiff`；`--strict-auto` 传入 `rejectSemanticExpectedChange` 与 `requireExpectedBaseline`，若遇 `SEMANTIC_CHANGED` 或 `NO_BASELINE` 会在归档/写 `live` 前中止。

## 1.5 S1b 上游变更核查来源与检索 SOP（开源源码 vs 闭源官方 Changelog）

单一代码真源：`scripts/engine-scenario-coverage.mjs` 的 `UPSTREAM_AUDIT_SOURCES`（`npm run engine:doctor -- --capability-audit --engine <id>` 与大版本 `report.md` 会自动输出对应条目）。

| 引擎 | 类型 | 本机相对路径 / 官方 Changelog 来源 | Tag 规范 | 重点核查目录 / 交叉探针 |
| --- | --- | --- | --- | --- |
| `kimi` | 开源 | `../engines/kimi-code`（`MoonshotAI/kimi-code`） | `@moonshot-ai/kimi-code@<ver>` | `packages/kap-server/src/protocol`、`packages/agent-core-v2/src/agent/tools`（支持 `engine:protocol:diff`） |
| `codex` | 开源 | `../engines/codex`（`openai/codex`） | `rust-v<ver>` | `codex-rs/app-server-protocol/schema/{json,typescript}`、`codex-rs/app-server-protocol/src/protocol`、`codex-rs/features/src`、`codex-rs/app-server`、`CHANGELOG.md`（支持 `engine:protocol:diff` 与 `codex features list` `--probe-features`） |
| `omp` | 开源 | `../engines/oh-my-pi`（`can1357/oh-my-pi`） | `v<ver>` | `packages/coding-agent/src/modes/rpc`、`packages/coding-agent/src/tools`（支持 `engine:protocol:diff`） |
| `opencode` | 开源 | `../engines/opencode-v2`（`anomalyco/opencode`） | `v<ver>` | `packages/protocol`、`packages/server`、`packages/core/src/session`、`packages/sdk`、`packages/schema`、`CHANGELOG.md` |
| `pi` | 开源 | `../engines/pi`（`earendil-works/pi`） | `v<ver>` | `packages/coding-agent/src/modes`、`packages/coding-agent/src/extensions`、`packages/coding-agent/schemas`、`packages/agent` |
| `dsh` | 开源 | `../deepseek-harness`（`deepseek-ai/deepseek-harness`） | `dsh-v<ver>` | `packages/web`、`packages/api`、`packages/acp`、`packages/session`、`packages/core/agent`、`packages/core/agent-loop`、`packages/interaction`、`packages/subagent`、`packages/plan`、`packages/mcp` |
| `antigravity` | 非开源 | `https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md`（辅以 `https://github.com/google-antigravity/antigravity-cli/releases`，关注 **Antigravity CLI** / ACP 条目；本地 `agy` 交互界面亦可输 `/changelog`） | — | `agy --help`、`agy acp --help`、ACP `initialize` 握手返回（`agentCapabilities` / `promptCapabilities` / `configOptions` / `availableModels`） |
| `claude` | 非开源 | `https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md` | — | `claude --help`、stream-json `system/init` 握手帧（`capabilities` / `tools` / `slash_commands` / `skills` / `permissionMode`）；**禁采信本机第三方非官方镜像仓** |

### 开源引擎安全拉取与检索纪律（`[Class-A]` 只读执行）
1. **定位仓库**：先检查上表默认相对路径；若不存在，可用 `find .. -maxdepth 2 -name .git` 发现本机已 clone 仓库（输出与报告中严禁写入本机绝对路径）。若本机未 clone，改查上游 GitHub Releases/Commits 或临时只读 clone。
2. **只读拉取（严禁改写上游）**：
   - 先跑 `git -C <repo> status --short` 确认工作区状态；
   - 总是先跑只读 `git -C <repo> fetch --tags --prune`（不需要改动工作区即可做 tag 间 diff）；
   - 仅当工作区干净且处于跟踪分支时，再按需执行 `git -C <repo> pull --ff-only`；**严禁**对脏上游仓执行 `reset --hard` / `checkout` 或修改上游源码（同 `engine-onboard` 红线 14）。
3. **围绕 S1b 清单定向核查**：
   - 先跑 `git -C <repo> log --oneline <oldTag>..<newTag>` 与 `git -C <repo> diff --stat <oldTag>..<newTag> -- <重点目录>`（`kimi`/`codex`/`omp` 同步跑 `npm run engine:protocol:diff`）；
   - 将 `--capability-audit` 列出的每类旧缺口映射为协议关键词做定向 diff 检索（例：`steerCancel` → `cancel|withdraw|abort.*steer`；`planStream` → `plan`；`mcp` → `mcpServers|mcp`；`subagentRoles` → `subagent|agent.*model|role`；`compact` → `compact`；`thinkingTier` → `think|effort|reasoning`；`contextLostSignal` → `context.*lost|session.*not.*found`），命中即标记「疑似解锁」并移交 `[Class-B]` 跑最小原始帧探针实证。

### 非开源引擎 Changelog 核查纪律（`[Class-A]` 抓取 + `[Class-B]` 探针）
1. 拉取官方 Changelog 页面（可用内置 web 搜索或浏览器/HTTP 读取），截取 `<oldVer>` 与 `<newVer>` 之间的全部变更条目，特别关注 CLI 参数、headless / stream-json / ACP 协议、工具/子代理/计划/压缩/引导/审批能力变动。
2. 结合 `CLI --help` 与真机握手帧（`system/init`、`initialize`、`censusDiff` 新增帧/字段）逐项对照 `--capability-audit` 清单。
3. **Changelog 文案不是最终证据**：上游常存在「交互 TUI 已上线但 headless / ACP / stream-json 通道未暴露」的情况，凡命中疑似解锁条目必须经 `[Class-B]` 最小原始帧探针确认后，再由 `[Class-C]` 决定转 `engine-onboard` 或更新 `unsupported` 理由。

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
- **分层门禁调度**：运行 `node scripts/run-gates.mjs engine-upgrade --engine <id>` 按引擎层级并行触发 `decoder` / `replay` / `productionComposition` smoke / `conformance` 门禁及各项静态守卫（`engine:compat:guard`、`engine:lifecycle:guard` 14 项旁路棘轮含 K6/K8 唯一装配点与交互取消哨兵单点、`engine:contract-binding`）。
