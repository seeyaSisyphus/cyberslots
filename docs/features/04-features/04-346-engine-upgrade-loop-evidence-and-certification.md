# 引擎升级闭环（源码归因 · 方差地板 · probe 证据认证 · 钉版本执行）与 `engine-upgrade` skill

> 2026-11-11。承接 [4.343 升级兼容门禁与认证闸口](04-343-engine-upgrade-conformance-and-certification-gate.md)：把「能录能比」推进到「比出来的结论可信、认证的证据可核、升级的目标钉得住」，并把整套工序沉淀成 skill。
> 前置契约：[528 升级认证与失败回滚](../../agents/engine.md)、[529 适配器事件世代与 dispose](../../agents/engine.md)；本轮新增契约 543/544。

## 一、用户诉求与判据

用户诉求：「引擎一升级就要重新适配」。上一轮已建了录制/回放、结构差异与认证闸，但真机验证时暴露出四个**功能设计遗漏**（不是单点 bug）：

1. **判据把运行方差当协议漂移** —— 同一版本连录两遍，`question` 场景差 2/2、`cancel` 差 6/9；而 `basic-turn` 两遍完全一致。原判据「有 diff 即漂移」在这类场景上必然假红。
2. **认证清单与证据脱节且不可达** —— 旧 cassette 没有版本来源字段，认证清单要么空转（谁都不能升），要么把 registry `latest` 当唯一目标（`latest` 跑到认证前面时，已认证版本永远装不上）。
3. **证据可信度没有闸** —— 录制时按内容嗅探决定是否脱敏，把审批选项令牌化，回放时适配器据此把审批卡判成提问卡，`expected.json` 于是把**伪影**固化成「正确行为」。
4. **升级执行链有四个真洞** —— 只取 registry `latest`（TOCTOU）、实际 argv 写 `@latest`、装后只判「版本没变」、外层异常（已进入安装阶段后抛错）不回滚。

## 二、三层真值：把「一次录制」拆成三个不同的问题

| 层 | 回答什么 | 真值来源 | 反面教材 |
| --- | --- | --- | --- |
| 版本因果 | 差异是版本导致的吗？ | 上游**自生成**协议产物在两个 ref 上的结构 diff（`scripts/engine-protocol-diff.mjs`） | omp 18.18.6 的 `AskUiRequest` 在 schema 里原样保留，运行期却从 `ask` 改成 `select` |
| 运行时能力 | 适配器还能正确吃下新 wire 吗？ | 真实适配器 + 既有 replay 断言（`test/snapshot/`） | 「适配器没报错」不等于用户可见行为没变 |
| 用户可见 | 卡片/提问/审批/子代理变样了吗？ | `expected.json` 摘要逐条审阅 + UI 断言 | 用 `structural:false` 推断「用户无感」 |

**因果层是必要不充分**：`engine-protocol-diff` 的报告内建 `notSufficient` 指针，禁止把它读成「无影响」。

## 三、落地

### ① 因果层 `scripts/engine-protocol-diff.mjs`

按引擎声明协议产物根（kimi: `kap-server/src/protocol` + `transcript/src/{contract,ops}` + `docs/*-manifest.d.ts`；omp: `modes/rpc/wire`；codex: `app-server-protocol/schema/json`），用 `git -C <repo> show <tag>:<path>` **只读**对比两个 ref，输出变更文件、`$defs/required/properties` 结构差计数与 `structural` 结论；无生成产物的引擎如实返回 `unsupported`。带 `--selftest`（仅 description 改动 → `structural:false`；删 `required` → `true`；schema 平但运行期变 → `runtime-only`）。`npm run engine:protocol:diff`。

### ② 差异层 `scripts/engine-wire-diff.mjs`

- typed-dispatch 帧（`extension_ui_request` 等）把 `method` 并入 label —— omp 的 `ask→select` 从十几条路径差收敛成 1 行；
- `structural`（增删字段/类型/required）与 `value-only`（仅值变化）分开统计，`summary` 保持既有字段向后兼容；
- `classify()` → `BLOCKING | REVIEW | CLEAN`，`--fail-on-verdict` 只对 `BLOCKING/INCONCLUSIVE` 失败；`--classify` 输出分栏 JSON。

### ③ 证据层 `scripts/engine-evidence.mjs` + 台账

- `evidenceSha256` 覆盖 `wire.jsonl + expected.json + snapshot.json` 三件套（缺一即抛错）；
- `promote()` 是唯一合法写口：校验 verdict（`blocking` 为空、sha 匹配、来源 `probe`）→ 归档旧 live 到 `test/snapshots/_archive/<engine>/<version>/<scenario>` → 写新 live → 重算 sha → 追加 `scripts/engine-certification-ledger.json`；
- `--generate [--write]` 从现场夹具派生台账（无来源字段的旧夹具如实标 `legacy-unknown`，不冒充 `probe`）；
- 录制器新增 `engineVersionSource`（`probe` = 现场探测 / `flag` = 调用方指定），认证只认 `probe`。

### ④ 候选评估通道 `test/snapshot/replay.ts`

显式根（参数 > `CS_SNAPSHOT_ROOT` > 基线根）；**候选根只读**：非 eval/record 写盘一律拒绝，`refresh` 只能在基线根用显式授权执行；新增 `eval` 模式（不写盘、跳过逐字节相等，只跑驱动与不变量）。默认无环境变量时行为逐字节不变。

### ⑤ 执行层 `src/main/engine/engineCliUpdatePolicy.ts`

- `resolveUpdateTarget`：`latest` 已认证 → `latest`；否则取「≤ latest 且 > current 的最高已认证版本」（不能凭空猜：`latest` 未知时不钉版本）；委托更新器（self/native）不可钉版本，`pinnable:false` 保持 `latest`；
- 安装 argv 与界面显示命令**同源**，末项是 `<pkg>@<plan.to>`；
- 装后闸 `decideAfterInstall`：无清单 → keep；已认证 → keep；`allowUncertified` → keep（**不撤销用户选择**）；未认证 → 回滚 `uncertified-after-install`；读不到 → 回滚 `version-unreadable`；
- 外层 catch 在已进入破坏性阶段后回滚（npm 精确旧版本；self 无备份如实 `unsupported`）。

### ⑥ 真实重录与期望审阅

dsh 0.2.2-rc.1 / kimi 2.5.2 / omp 18.18.6 各六场景重录（本机 kimi 由 2.5.0 升到 2.5.2），进 live 后显式授权重算 `expected.json` 并逐条审阅：

- omp `edit` 的期望卡片由 `ask_user` 恢复为 `permission` —— 修的是**证据伪影**，不是改判据；
- omp `question` 因 18.18.6 改用 `select`（单个 `value`）而非 `ask`（`answers` 数组），回放断言改为**按入站 method 分流**（删断言/放宽一律禁止）。

认证清单从「全空」变为 `dsh: ['0.2.2-rc.1'] / kimi: ['2.5.2'] / omp: ['18.18.6']`，每个版本都有 live `probe` 台账条目；dsh 的 0.1.7-rc.2 三份旧夹具保留可回放但明确不支撑认证。

### ⑦ `engine-upgrade` skill

`.agents/skills/engine-upgrade/SKILL.md`（仅斜线触发）：三层真值工序、认证原子步、受控升级闸门顺序、12 条硬红线、与 `engine-onboard` 的分工，以及**如实登记的当前缺口**（`promote` 只覆盖有 recorder 通道的引擎、退出期 detached 安装无自动回滚入口、外部 adopt 仅 kimi 有闸、记录器脱敏策略仍待收敛；候选评估 CLI、doctor 的 `--repeat/--evaluate/--promote`、UI 认证四态与 G3 夹具门禁均已落地 —— 缺口清单以 skill §5 为唯一真源）。omp 富表单经核实**不是**缺口 —— 适配器已 `set_ask_dialog` 走富帧，多字段/多选/自由文本齐备。

## 四、关键文件

`scripts/{engine-protocol-diff,engine-evidence,engine-wire-diff,engine-doctor,engine-wire-recorder}.mjs`、`scripts/engine-certification-ledger.json`、`src/main/engine/engineCliUpdatePolicy.ts`、`src/main/engine/engineCliUpdate.ts`、`src/shared/engineCertification.ts`、`test/snapshot/replay.ts`、`test/snapshot/replayRoot.test.ts`、`test/engineCertification.snapshots.test.ts`、`test/snapshots/{dsh,kimi,omp}/**`、`.agents/skills/engine-upgrade/SKILL.md`。

## 五、验证与待实测

- 全量 `npm run test:full`：**1348 文件 / 16118 通过 / 4 失败 / 25 skip（643s）**；4 个失败全部是 `src/main/config/dataDir.pathIdentity.test.ts` 在 `$HOME` 下 `mkdtemp` 被本机文件沙箱拒绝（`EACCES`），放开权限复跑 **4/4 通过**，与本次改动无关。
- 定向套件 **39 文件 / 842 例全绿**（含 `test/snapshot/`、`test/conformance/`、认证三向校验、engine-cli 更新与 policy）；`typecheck:node/tests/mobile` 0 error；`arch-budget` / `engine-compatibility-guard` / `verify:artifacts` / `notes:guard` / skill 注册检查全绿；doctor、evidence、protocol-diff、wire-diff、recorder 的 `--selftest` 全部通过。
- **待用户实测**：设置页「检查更新 → 升级」应显示目标为认证版本（链路不落在 `uncertified` 死路）；升级后版本表读数正确；对话/审批/子代理/提问四件套真机可见。
- 后续（本轮已补）：候选评估 CLI（`npm run engine:candidate:eval`）与 doctor 的 `--repeat/--evaluate/--promote` 已落地，UI 认证四态（`certifiedState()`）与 G3 夹具门禁（契约 546）也已补齐。仍剩：`promote` 只覆盖有 recorder 通道的引擎、退出期 detached 安装无自动回滚入口、外部 adopt 仅 kimi 有闸、记录器脱敏策略待收敛 —— 细节以 skill §5 为准。

## 六、2026-11-22 追加：认证台账双字段语义拆分与最低支持版本单一真源（契约 645）

**用户诉求与判据**：pi 最低支持抬到 1.6.0 之后，归档 1.5.2 处于「回放能被适配器吃下、产品却拒绝启动」的夹缝，而台账只有 `rollbackCompatible` 一个字段，两种语义被重载 —— 记 `false` 就把「旧 wire 还能不能解析」这条信息彻底丢掉，记 `true` 又是对用户撒谎。判据：**功能设计遗漏** —— 只规划了「能不能回滚」一根轴，漏了「当前适配器还能不能消费旧 wire」这根独立轴；同时「最低支持版本」在脚本侧没有真源，只能靠回放时的版本门间接体现。

**① 双字段语义（一条证据只回答一个问题）**

| 字段 | 回答什么 | 判据来源 |
| --- | --- | --- |
| `rollbackCompatible` | **产品能否运行**该归档版本 | 归档版本 ≥ `scripts/engine-min-supported.json` 中该引擎的底线（无下限引擎恒 `true`），**不含** wire 解析结论 |
| `wireCompatible` | **当前适配器能否消费**该归档 wire | 归档夹具逐场景回放驱动是否全部 `drive=ok` |

`verifyArchiveRollbackCompatibility()` 逐版本返回 `{ version, scenarios, runnable, wireCompatible, compatible, passedScenarios, failedScenarios }`，汇总 `{ rollbackCompatible, wireCompatible, status, versions }`，`status` 区分 `no-archive` / `compatible` / `wire-incompatible` / `unsupported-version` / `incompatible` / `unverified`。四个组合都可表达，关键是反例组合 **`rollbackCompatible:false` + `wireCompatible:true`**（`status:'unsupported-version'`）：版本不予支持，但旧 wire 仍可解析 —— 信息不丢，也不谎称可回滚。历史条目缺 `wireCompatible` 一律按 `'unknown'` 解释（读侧 `effectiveWireCompatible()`），**不重写**历史台账。

**② 最低支持版本单一真源**：新增 `scripts/engine-min-supported.json`（`{ "<engine>": "<version>" }`，无下限的 `claude` / `codex` / `omp` **不列**），脚本只读 JSON、不复制版本字面量。`test/engineMinSupported.guard.test.ts` 双向守卫：与产品常量逐项对齐（`PI_MIN_VERSION` / `KAP_MIN_VERSION` / `MIN_DSH_VERSION` / `ANTIGRAVITY_ACP_VERIFIED_VERSION` / opencode 的 v2 协议门），并拒绝未知引擎键、非法 semver、以及给无下限引擎补条目 —— 改任一字节即红。

**③ 回放下限只走显式开关**：`test/piSnapshot.replay.ts`（及同类 replay）的探针版本**默认保持夹具原样**，认证/回归测试因此仍看到真实版本并在版本门处如实失败；仅当显式 `CS_REPLAY_PROBE_FLOOR=1` 时，低于底线的版本才抬到下限用于验证旧 wire 消费能力。`verifyArchiveRollbackCompatibility()` 只对 `runnable === false` 的归档在回放子进程注入该变量，跑完即清 —— 不把 clamp 变回无条件默认行为。

**④ 台账写入与校验**：`promote()` 同批写入 `rollbackCompatible` 与 `wireCompatible`；`assertEntryShape` 白名单接受 `true | false | 'unknown' | undefined`（`'maybe'` 之类直接抛错）；`appendLedger` 的幂等判断纳入两字段（避免「结论变了但 sha 未变」被跳过）。`evidenceSha256` 与场景集口径**未放宽**：仍按 `entry.scenarios` 与现场三件套重算。

**⑤ 验证**：`node scripts/engine-evidence.mjs --selftest` 通过；定向 `scripts/engine-evidence.test.ts` / `test/engineMinSupported.guard.test.ts` / `test/piSnapshot.replay.test.ts` / `test/engineCertification.snapshots.test.ts` 共 **4 文件 / 54 例全绿**；`npm run typecheck` 四段通过。真实归档实测（`test/snapshots/_archive/pi`）：1.5.2 → `rollbackCompatible:false` + `wireCompatible:true` + `status:'unsupported-version'`（11/11 场景经下限探针回放通过），1.6.0 → 双 `true` + `status:'compatible'`；`CS_REPLAY_PROBE_FLOOR` 开/关对照：关闭时 1.5.2 因版本门失败（默认未被悄悄改变），打开时 12/12 通过；篡改 JSON 后守卫测试 2/2 红。按契约 417 **未跑全量**。

**⑥ 台账回填口径**：pi 的 live 条目本轮**未回填** `wireCompatible`（缺省即 `'unknown'`）—— 台账只经 `promote()` 唯一写口，且本轮不改写历史条目；真实回放证据已取得，留待下一次针对 pi 的完整晋级事务由 `promote()` 落盘。

**行为口诀**：**「能不能跑看版本底线，能不能读看 wire 回放；一条证据只回答一个问题，缺证据就写 unknown」**。

**关键文件**：`scripts/engine-evidence.mjs`、`scripts/engine-min-supported.json`、`test/engineMinSupported.guard.test.ts`、`test/piSnapshot.replay.test.ts`、`scripts/engine-evidence.test.ts`、`test/engineCertification.snapshots.test.ts`。

## 七、2026-11-25 追加：`S1b` 未支持 / 降级能力复查与上游变更核查双通道（与 §4.5 / §4.12 的 steer 重构同批）

**用户诉求**：「engine upgrade、engine onboard 两个 skill 需要更新吗？upgrade 的 skill 里希望增加引擎大版本更新时检查之前未支持的功能有无变化」，并进一步给定核查渠道口径：「开源引擎可以搜索本机已经 clone 的仓库源码，pull 源码看变更；非开源的可以去找官方 changelog（agy 是 `antigravity.google/docs/changelog`，claude code 是 `anthropics/claude-code` 的 `CHANGELOG.md`）」。**注**：`agy` 这条渠道口径已于 2026-12-03 改判为官方 GitHub 仓库的 `CHANGELOG.md`（详见 §九，下表已按最新代码更新）。

**判据：功能设计遗漏（工序缺了一整个环节）**。升级闭环此前只对**已支持面**做回归 —— `engine-doctor` 只重录既有场景、`engine-scenario-coverage` 只追踪 `native` 面缺口；而此前标成 `unsupported` / `emulated` / `waived` / `unrecordable` 的能力在上游解锁后**没有任何回头检查入口**。于是「上游早就给了、理由却还写着『上游协议无此能力』」这类失真会永久残留（Kimi 2.7.2 的 `background` 提问、Kimi 2.7.3 的 Goal 原地改写都是这么被漏掉的）。两个 skill 也同步滞后于代码：仍写 `K1–K7` / 「九项旁路守卫」、共享件表缺 `@shared/interactionPolicy` 与 `@shared/steerPolicy`。

### ① 四张单一真源清单（AST 直读，不手抄）

`buildUnsupportedCapabilityAudit(engine)`（`scripts/engine-scenario-coverage.mjs`）一次拉齐：

| 清单 | 真源 | 口径 |
| --- | --- | --- |
| 能力面降级 | `src/shared/engineCapabilities.ts` 的 `ENGINE_CAPABILITIES` | `state === 'unsupported'` / `'emulated'`，带原机制理由与 `via` |
| 子代理卡字段 | 同文件 `SUBAGENT_CARD_FIELDS` | 该引擎缺席字段（`unsupported`） |
| 注册/兜底面豁免 | `test/engineParity.matrix.ts` | 该引擎 `waived` 项与理由 |
| 录制不可得场景 | `scripts/engine-scenario-gaps.json` | 该引擎 `unrecordable` 场景 |

未知引擎 **fail-closed 抛错**（不允许「查不到就当没有缺口」）。

### ② 触发口径三档（与用户确认）

`classifyVersionJump` + `detectCapabilitySurfaceSignals` + `assessUnsupportedCapabilityRecheck` 纯函数裁决：

- **`required`（强制复查）**：主版本跃迁、`0.x` 次版本跃迁、或协议/能力位出现新增面（新增帧类型、`unclassifiedFrames` 非空、`capabilities` / `tools` / `commands` / `configOptions` / `steer` / `plan` 等能力字段新增）。
- **`recommended`（提示按需复查）**：普通 `minor` 跃迁且无新增协议面。
- **`none`**：同版本或普通 `patch` 且无新增协议面（静默不打扰）。

### ③ 三态处置闭环

1. **仍不支持 / 机制未变** → 留证保现状（附证据，如协议无端点、无对应帧字段）。
2. **疑似解锁**（上游出现对应端点 / 帧 / 字段 / 参数）→ 升 `Class-B` 做**最小原始帧探针实证**（`engine-upgrade` 红线：禁凭文档与代码猜测）。
3. **确认已支持** → 移交 `Class-C` 转走 `engine-onboard`（改三态声明、补锚点与适配、清 `unrecordable` 并补录夹具）；本期暂缓接入必须把 `unsupported` 理由改写为「上游新版本已提供但暂缓接入」，**禁止保留已失实的「上游协议无此能力」**。

### ④ 上游变更核查双通道（`UPSTREAM_AUDIT_SOURCES`）

| 类型 | 引擎 | 来源 | 核查方式 |
| --- | --- | --- | --- |
| 开源（本机已检出） | `kimi` | `../engines/kimi-code`，tag `@moonshot-ai/kimi-code@<ver>` | `kap-server/src/protocol` + `agent-core-v2/src/agent/tools` |
| 开源 | `codex` | `../engines/codex`，tag `rust-v<ver>` | `app-server-protocol/schema/*` |
| 开源 | `omp` | `../engines/oh-my-pi`，tag `v<ver>` | `coding-agent/src/tools` 等 |
| 开源 | `opencode` | `../engines/opencode-v2`，tag `v<ver>` | `packages/{protocol,session,schema}` |
| 开源 | `pi` | `../engines/pi`，tag `v<ver>` | `packages/coding-agent/{src,schemas}` |
| 开源 | `dsh` | `../deepseek-harness`，tag `dsh-v<ver>` | `packages/{web,api,acp,session,interaction,subagent,plan,mcp}` |
| 闭源 | `antigravity` | 官方仓库 `CHANGELOG.md`（`google-antigravity/antigravity-cli`，辅以同仓 Releases 与本地 `agy` 的 `/changelog`） | Antigravity CLI / ACP 条目 + `agy --help` 与 `initialize` 握手（`agentCapabilities` / `promptCapabilities` / `configOptions`） |
| 闭源 | `claude` | 官方 `CHANGELOG.md`（`anthropics/claude-code`） | `claude --help` 与 `system/init` 握手（`capabilities` / `tools` / `slash_commands` / `skills`）；**严禁**把第三方非官方镜像仓当官方真值 |

**开源安全拉取纪律**：先 `git status` 确认干净 → `git -C <repo> fetch --tags --prune`（干净时才 `pull --ff-only`）→ `git log --oneline <oldTag>..<newTag>` + `git diff --stat <oldTag>..<newTag> -- <focusPaths>` → 按 S1b 缺口关键词在 diff 里检索。**只读**，绝不在上游仓改写 / reset / commit。

**隐私**：清单只输出**相对路径与公开 URL**，不泄露本机绝对路径（`--selftest` 逐条校验 8 引擎全覆盖且无绝对路径）。

### ⑤ 自动提示与 Skill 同步

- `npm run engine:doctor -- --capability-audit --engine <id> [--json]`：一键输出四源清单 + 上游核查渠道。
- `runDoctor` 计算 `report.unsupportedCapabilityRecheck` 并渲染进 `report.md` 的 `## 未支持/降级能力复查清单（S1b）`（`required` 展开全表、`recommended` 只给摘要与命令、`none` 静默省略）。
- `.agents/skills/engine-upgrade/SKILL.md`（141 行 ≤ 200 行门禁）：S1 内嵌 `S1b`，并在 S6–S7 要求触发者收尾附复查结论；`references/promotion-internals.md` 新增「S1b 上游变更核查来源与检索 SOP」。
- `.agents/skills/engine-onboard/SKILL.md` 与分册：`K1–K7 → K1–K8`、「九项 → 14 项」旁路守卫、`Steerable` 补 `steerTurnTopology` / `steerHandoffTimeoutMs`、共享件表补 `@shared/steerPolicy` 与 `@shared/interactionPolicy`，`references/04-pitfalls.md` 补元坑 #14（后台非阻塞提问跨回合存活）与 #15（steer 跨回合交接 / 并发后台误结算 / 无确认落位）。

### ⑥ 验证与待实测

- `node scripts/engine-scenario-coverage.mjs --selftest`（四源解析、未知引擎 fail-closed、三档分级、8 引擎上游来源覆盖与路径隐私）与 `node scripts/engine-doctor.mjs --selftest`（`required` 展开 / `recommended` 提示 / `patch` 静默 / `patch`+新增帧升 `required` 端到端）全绿；`test-policy-guard`（含 `--selftest`）通过。
- 真跑 `--capability-audit`：`kimi`（基线 `2.7.2`）21 项、`dsh`（`0.2.2-rc.5`）24 项、`antigravity`（`1.5.17`）35 项、`claude`（`2.1.331`）23 项；开源两家的 tag 与目录 diff 命令、闭源两家的 changelog URL 与握手点均正确，零绝对路径泄露。
- 定向单测 `skillDocCounts` / `engineDoctorStatus` / `engineScenarioCoverage` / `engineScenarioCoverageTable` / `engineScenarioUnrecordable` **5 文件 38 例全绿**；`npm run lint` 124 ≤ 131、`npm run typecheck` 四段 exit 0。按契约 417 **未跑全量**。
- **待用户实测**：下一次真实跨大版本（或 `0.x` 次版本 / 新增协议面）升级时，`--capability-audit` 应输出完整四源清单与上游渠道，`report.md` 应自动带 S1b 章节；按输出的 `fetch/log/diff`（开源）或 changelog + 握手（闭源）能实际定位到对应能力变动。

**关键文件**：`scripts/engine-scenario-coverage.mjs`、`scripts/engine-doctor.mjs`、`src/shared/engineCapabilities.ts`、`test/engineParity.matrix.ts`、`scripts/engine-scenario-gaps.json`、`.agents/skills/engine-upgrade/{SKILL.md,references/promotion-internals.md,references/engine-quirks.md}`、`.agents/skills/engine-onboard/{SKILL.md,references/01-registries.md,references/02-contract.md,references/04-pitfalls.md,references/05-ui-parity.md}`。

**行为口诀**：**「升级不只回归已支持面 —— 旧的不支持理由也得重新见一次证据；开源查 tag diff，闭源查官方 changelog 与握手，缺证据就不能写下结论」**。

## 八、2026-11-26 追加：认证清单降级为开发者回归基线（用户侧改为默认放行 + 一键回退兜底，契约 528/544 改写 / 691 新增）

本节只说明**认证体系的位置变了**，完整落地见 [04-12 引擎层](04-12-engine-layer.md) 末节「引擎升级「方案 A」」。

- **语义变更**：`ENGINE_CERTIFIED_VERSIONS` / `ENGINE_PROBATION_VERSIONS` 与 `engine:doctor` / `engine-evidence` / 台账三件套 sha 校验**全部保留**，但它们只回答「这个版本我们真机验证过吗」，不再回答「用户能不能升级」。用户侧 `IPC.engineCliUpdate` 缺省 `allowUncertified: true`，弹窗按 `assessUpgradeCompatibility` 六档（tested / below-tested / untested-compatible / major-jump / unknown-target / no-baseline）做**非阻塞**提示。
- **为什么不每版都适配**：认证是精确版本白名单，上游 patch 频率远高于本程序的录制与发版频率；把认证当用户闸门必然制造「点确认 → 被拦 → 再点仍要升级」的告警疲劳。回归基线仍在升级前后按需重录，只是不再阻塞日常升级。
- **兜底链路**：高于实测基线运行自动开 `FlightRecorder` 内存环形缓冲；真出现协议漂移由 `compatAudit`（侧栏黄点 / 诊断卡 / 去重 Toast）暴露；用户可一键回退到「上次升级前版本」或「最近实测基线」（npm 精确装旧版，原生走同目录 `.bak` 独立副本恢复），目标一律由主进程重算，不接受渲染层传入的命令或路径。
- **仍生效的硬约束**：晋级唯一写口仍是 `engine-evidence` 的 `promote`（先归档旧 live 再写新 live、重算 sha、追加台账）；装后闸 `uncertified-after-install` / `version-unreadable` 仍保留给显式 enforce 调用方；`engineCertification.snapshots` 与 `engineMinSupported.guard` 不动。

## 九、2026-12-03 追加：`S1b` 上游核查来源改判 —— antigravity 的 changelog 真源迁到官方 GitHub 仓库

**用户诉求**：「engine-upgrade skill 的 antigravity changelog 改成从 github 获取」。

**判据：功能设计遗漏（核查渠道只按「官网文档页」规划，漏了「逐版本发布事实源」这条口径）**。`S1b` 的工序要求是「截取 `<oldVer>` 与 `<newVer>` 之间的全部变更条目」（见 §七 ④ 与 `promotion-internals.md` §1.5），但 `UPSTREAM_AUDIT_SOURCES.antigravity.changelogUrl` 自建立起指向的是官网文档页，`changelogNote` 也只有「重点查阅 Antigravity CLI / ACP 相关版本更新条目」一句。于是 Class-A 阶段按这张表抓取，落在一个**没有逐版本条目的页面**上 —— 所谓「按版本增量核查」实际没有可读的增量输入。属「核查渠道只规划了『有个官网页面』，未规划『能逐版本对齐的事实源』」。

**改法（单一真源 → skill 表格 → 自检断言，三处同步）**：

| 位置 | 改动 |
| --- | --- |
| `scripts/engine-scenario-coverage.mjs` 的 `UPSTREAM_AUDIT_SOURCES.antigravity`（单一真源） | `changelogUrl` 改为 `https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md`；`changelogNote` 补明「以 Google Antigravity 官方 GitHub 仓库 `CHANGELOG.md`（及 Releases）为准，重点查阅 Antigravity CLI / ACP 相关版本更新条目；本地 `agy` 交互界面亦可输 `/changelog`」 |
| `.agents/skills/engine-upgrade/references/promotion-internals.md` §1.5 上游来源总表 | `antigravity` 同一行同步为官方仓库 `CHANGELOG.md`（辅以同仓 Releases 与本地 `/changelog`）；`claude` 行（Anthropic 官方 `CHANGELOG.md`）与六条开源引擎条目不涉及、未动 |
| `scripts/engine-doctor.mjs --selftest` | `antigravity --capability-audit` 的断言从旧官网地址改指 GitHub 链接，防止真源被静默退回旧地址 |

**未变的口径**：仍只认**官方**发布物（官方仓库的 `CHANGELOG.md` / Releases、本地 `agy` 交互界面的 `/changelog`），第三方非官方镜像仓照旧禁止当作官方真值；`cliProbes`（`agy --help` / `agy acp --help` / `initialize` 握手）与 `sideChannels`（`antigravity.subagent.brain` brain 旁路）不受影响。

**验证**：

- `npm run engine:doctor -- --capability-audit --engine antigravity` 实跑输出 `官方 Changelog：https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md` 与新的核查说明（`--capability-audit` 与 `report.md` 的 `## 未支持/降级能力复查清单（S1b）` 走同一渲染函数，自动继承）。
- `node scripts/engine-scenario-coverage.mjs --selftest`（8 引擎来源覆盖、闭源 `changelogUrl` 必须 HTTPS、无本机绝对路径）与 `node scripts/engine-doctor.mjs --selftest` 全绿。
- `npm run typecheck`（node / web 含全链静态守卫 / mobile / tests 四段）exit 0、`npm run verify:artifacts` 通过。按契约 417 **未跑全量**。改动只影响 `--capability-audit` 与 `report.md` 的 URL / 说明文字，无 UI 交互面，无需真机实测。

**关键文件**：`scripts/engine-scenario-coverage.mjs`、`scripts/engine-doctor.mjs`、`.agents/skills/engine-upgrade/references/promotion-internals.md`。

**行为口诀**：**「核查渠道要指到逐版本的发布流水，不是指到官网首页 —— 闭源引擎的 changelog 真源错了，S1b 就等于没有增量输入」**。

## 十、2026-12-15 追加：native 能力面缺口棘轮支持 Canary 单测覆盖（契约 824）

**背景与判据**：并行会话为全 8 引擎新增 `readOnlyAttestation` native 能力面（证据为 `src/main/engine/readOnlyCanary.test.ts` 的协议级 Canary 单测），但该面的契约是适配器方法断言，无法在正常可写回合的录制 wire 中观测，也没有对应录制场景；`buildNativeCapabilityGaps` 只按「能力面 → 已录场景」统计，导致每个引擎各多 1 个缺口（总数 17 > 基线 9），所有引擎的 `--promote --write` 都被 fail-closed 拒绝。属「能力面覆盖模型只规划了场景证据，未规划单测 Canary 证据」的功能设计遗漏。

- **① Canary 覆盖登记（`scripts/engine-scenario-coverage.mjs`）** —— 新增 `CAPABILITY_FACE_CANARY_TESTS`（当前登记 `readOnlyAttestation → src/main/engine/readOnlyCanary.test.ts`），为每个引擎配置 `it('<Engine>：…')` 用例标记；缺测试文件、缺该引擎用例或只有空文件 / 注释仍分别产出 `missing-canary-test` / `missing-canary-engine-case` 缺口，不得冒充 covered。只有显式登记的能力面才走 canary 分支，其余 native 面仍必须由已录场景证明。
- **② 自检与基线** —— `--selftest` 增加正反例：有逐引擎 Canary 用例时不计缺口；删掉引擎用例 / 删掉文件时重新计缺口并给出对应 reason。修复后总缺口回到 9/9，`scripts/engine-capability-scenario-baseline.json` 仅同步 `faceCount` / `totalNative` / `coveredNative` 元数据（`totalGaps` 与 `byEngine` 不变，棘轮只降不升）。
- **③ 验证** —— `node scripts/engine-scenario-coverage.mjs --selftest`、`--check --fail-on-drift`、`node scripts/baseline-ratchet-guard.mjs` 通过；`run-gates engine-upgrade --engine dsh --no-fail-fast` 的 `engine-scenario-coverage:check` 与 dsh `decoder` / `replay` / `smoke` / `invariants` 全绿；dsh `0.3.0-rc.2` 转正不再被该棘轮阻断；按契约 417 未跑全量。

**行为口诀**：**「能力面能在 wire 里看见就录场景；看不见但适配器有断言，就登记逐引擎 Canary 用例 —— 缺文件、缺引擎用例都还算缺口，棘轮不降不许晋级」**。

## 十一、2026-12-22 追加：Claude 2.1.354 / 2.1.355 init 表面目录与 FlightRecorder 配额保护

**背景与判据**：GitHub issue #43（Claude Code `2.1.354`、Windows 安装包）报告三类连锁问题：新版本 `init.tools` / `init.capabilities` 与 `commands_changed`、`ui_log` 未进方言目录而持续产生 `unknown-event`；会话切入子目录后新 init 的 cwd 被当成漂移，且完整绝对路径直接进入审计指纹；高于实测基线自动开启 FlightRecorder 时，首帧 6–7 条纯新增漂移可逐条触发 `protocol-issue` bundle，打满单会话 5 份上限并挤掉后续高严重度故障取证。判据为**协议兼容与运行期取证面的功能设计遗漏补齐**：只规划了「差异必须可见」，没有规划「合法子目录状态、路径指纹脱敏与低危差异的取证预算」。

- **① 目录补齐（`src/main/engine/claude/dialect.ts`）** —— `CLAUDE_TOOL_CATALOG` 增加 `McpTaskCheck`、`SavePlugin`、`SendToProject`、`SendToProjectContext`；`CLAUDE_CAPABILITY_CATALOG` 增加 `update_queued_message_v1`、`notification_turn_card_host_v1`、`send_to_project_menu_v1`。`CLAUDE_SYSTEM_SUBTYPE_CATALOG` 将 `commands_changed`（插件命令清单刷新遥测）与 `ui_log`（插件 UI 日志）登记为 `ignored`，经统一分类产生 `safe-ignore` / `info`，不再落 `unknown-event`，也保留对其他真正未知子类型的审计能力。登记只表示协议面已知，不宣称本端实现了这些工具或能力对应的新行为。
- **② cwd 身份与固定脱敏指纹（`claudeAgentInit.ts`）** —— `auditInitSurface` 复用 `isPathWithinPhysical(reportedCwd, cwd)`：回报 cwd 与会话根相同或位于根内子目录（含大小写、分隔符、尾分隔符、真实路径与软链身份）时不记漂移；根外路径统一记 `surface:init.cwd:outside-workspace`，并以 `surfaceDriftSeen` 按固定指纹去重。任何根外 `detail` 都不再拼 `reportedCwd`，因此 `compatAudit` 的指纹、`compat-audit.jsonl` 与日志摘要不会随子路径无限增加或明文写入绝对路径。
- **③ 统一上报与配额隔离（`protocolIssue.ts` / `sessionCoordinatorAssembly.ts`）** —— 所有漂移继续走 `reportProtocolIssue` 写兼容性审计，未在引擎侧绕开生命周期旁路门禁。新增 `shouldCaptureProtocolIssueIncident`：`info` 不捕获；`warn` / `error` 中排除 `surface:init.tools:+` 与 `surface:init.capabilities:+`，其余协议问题保持原捕获规则。`sessionCoordinatorAssembly` 的 `addProtocolIssueListener` 统一消费该判定后，纯新增漂移只进 `compatAudit`，不再生成 `protocol-issue` incident bundle；权限模式与根外 cwd 异常仍按原规则上报和取证，`invariant-violation`、`watchdog-kill`、`adapter-exit` 与用户手动报告等通道不变。
- **④ 认证边界** —— 目录登记解决「高于实测基线版本的已知面被误报」；是否晋级正式认证版本仍独立受 `engine-evidence` 完整场景录制、probe 台账与哈希校验约束，不能凭单次 init 探针或目录登记改写认证清单。
- **⑤ 验证与待实测** —— 代码提交 `99730260` 包含 `dialect.test.ts`、`ClaudeAdapter.initSurface.test.ts`、`ClaudeAdapter.pathIdentity.test.ts`、`ClaudeAdapter.existingFeatures.test.ts` 回归：覆盖全部新增目录项、两个系统子类型的 `safe-ignore` 分类、Windows / POSIX / realpath 子目录放行、根外固定指纹去重与零路径泄漏、纯新增只审计不捕获、权限与根外异常仍捕获、其他引擎告警与 `info` 过滤保留。五文件定向套件 **39/39** 通过，过滤条件等价收敛后终态 `ClaudeAdapter.initSurface.test.ts` **11/11** 通过；人为重新引入三类旧实现时共 11 个断言转红、移除新配额判定时 1 个断言转红，恢复后全绿（按契约 417 **未跑全量**）。`npm run typecheck` 四套检查完整通过，接缝测试本体 **81 文件 1529 用例**通过。本机 Claude Code `2.1.355` 真机执行受控 `cd <子目录>` 后连续两帧 init 审计为空、协议问题为空、未知系统子类型为空；另以真实 `FlightRecorder` 验证 7 条未来新增漂移只产 7 条审计、0 份 bundle，随后的 `invariant-violation` 成功落盘。**待用户实测**：Windows 安装包中新建 Claude 会话并进入子目录后检查 `compat-audit.jsonl` 与 `engine-wire/`。

**关键文件**：`src/main/engine/claude/dialect.ts`、`src/main/engine/claude/claudeAgentInit.ts`、`src/main/engine/ir/protocolIssue.ts`、`src/main/engine/session/sessionCoordinatorAssembly.ts`，以及上述四个 Claude 测试文件。

**行为口诀**：**「已知目录进 handled / ignored；根内子目录不是漂移，根外只写固定脱敏指纹；新增面审计可见但不花故障取证配额」**。

## 十二、2026-12-22 追加：OMP 19.8.8 协议适配与认证转正（代码提交 `d65d0f92`）

**背景与判据**：OMP 19.8.7 起 host tools 禁止 `mcp__` 前缀，并引入 `todo_updated` 与 `/goal set` 原地目标替换；19.8.8 模型目录新增 `thinking.effortMap` 等元数据。判据为**协议升级适配与功能设计遗漏补齐**：宿主工具的模型侧提示必须跟随真实命名；Goal live edit 已有官方可达接口，不能继续标 unsupported；todo 工具外变更和模型思考档约束也需同步到能力面与 UI。

- **① Host tools 命名闭环** —— `src/main/engine/omp/hostToolsBridge.ts` 注册名由 `mcp__<server>__<tool>` 改为 `cs__<server>__<tool>`；`src/main/engine/mcpToolHints.ts` 新增 `omp_host_double_underscore` 风格并生成同名锚点，`src/main/engine/plugins/omp.plugin.ts` 统一按 OMP 注入该风格，避免模型看到的提示名与实际注册名分叉。
- **② 方言与能力投影** —— `dialect.ts` / `dialectInbound.ts` / `ompWireDecoder.ts` 接入 `todo_updated{phases[]}` → `plan.update`，`loop_updated`、`dictation_levels` 显式归为已知 `safe-ignore`，入站帧继续全量经方言目录与 `PureWireDecoder`，不靠静默 return 伪装支持。`requiresEffort:true && suppressWhenOff !== true` 的模型过滤 Off 思考档。
- **③ Goal live edit 与恢复** —— `supportsLiveGoalEdit = true`；活动回合以 `/goal set <objective>` 加 `streamingBehavior:"steer"` 下发，不先发送 `abort`。`get_state.goal` 用于恢复水合，目标事件按 objective 去重；读回失败写 `goal-live-edit-readback-failed` 审计。`ENGINE_CAPABILITIES.goalLiveEdit` 对 OMP 升为 `native`，锚点位于 `test/conformance/capability.anchors.test.ts`。
- **④ 认证与快照** —— 正式 CLI 已升级到 `omp/19.8.8`；`src/shared/engineCertification.ts` 的 OMP certified 清单更新为 `['19.8.8']`，`scripts/engine-certification-ledger.json` 只保留 OMP 本代变更，19.8.6 转 superseded 并保留归档回放。15 个正式场景各三件套更新，`test/snapshots/_archive/omp/` 同时保存 19.8.6 与 19.8.8 归档证据。`test/snapshot/omp.replay.test.ts` 的 plan 驱动先应答合法 `form` 提问，再处理计划审批或普通权限卡。
- **⑤ 验证边界** —— R7 真机 `/goal set` 在活动回合内替换成功且替换前无 `abort`；R8 的 `cs__probe__echo_19_8_8` 在 19.8.6、19.8.8 候选和正式二进制上均注册成功。doctor 15 场景 `drive=ok`、未分类帧 0，最终 graduate 为 `CERTIFIED` 且 15/15 `CLEAN`、结构差异 0。终态关键套件 **142/142**、接缝包 **648/648**、认证与回放 **49/49** 通过，`typecheck:quick` 与 `npm run build:mobile` 通过。全量 Vitest（8GB worker 堆）实测 **24,746 通过 / 29 跳过 / 3 失败**，其中 2 项属其他会话 Pi 1.11.0 覆盖表未同步，事故回放清理 `ENOTEMPTY` 单独复跑 **3/3** 通过，另记 1 个 worker unhandled error；最终完整 `typecheck` 与其他治理门仍受并行会话浏览器改动阻断。**待用户实测**：双端计划卡随 `todo_updated` 更新、活动回合改 Goal 不中断，以及 host tool 调用后任务卡、过程流与结果三件套正确显示。

**关键文件**：`src/main/engine/omp/{hostToolsBridge,dialect,dialectInbound,ompWireDecoder,OmpAdapter,ompRuntimeSync}.ts`、`src/main/engine/mcpToolHints.ts`、`src/main/engine/plugins/omp.plugin.ts`、`src/shared/{engineCapabilities,engineCertification}.ts`、`scripts/engine-certification-ledger.json`、`scripts/engine-scenario-coverage.json`、`test/snapshot/omp.replay.test.ts`、`test/snapshots/omp/**`、`test/snapshots/_archive/omp/**`。

**行为口诀**：**「宿主工具命名与模型提示同源；新帧先归类再投影；Goal 原地替换走 steer 且先别 abort；认证转正必须经历场景评估与 graduate」**。

## 十三、2026-12-23 追加：engine-upgrade 体系加固 —— 运行期设置切换 S1b 审计、Codex Rust 实验面/特性开关 diff 与 model-hot-switch 探针（代码提交 `ba778539`）

**背景与判据**：复盘发现 `engine-upgrade` 体系漏检了运行期热切模型能力变更：`modelSwitchEffect` 等设置切换表未纳入 S1b 审计真源；非热切原因与特性开关不可追踪；Codex `turn/settings/update` 标注 `#[experimental]` 且被上游默认 `experimental_api:false` 裁掉、导出 schema 中不可见；OpenCode / DSH 重点核查目录漏了执行循环；29 个录制场景零 `setModel` 调用；旧流程只核对「上游是否新增」，不核对「本端保守声明是否仍成立」。判据为**升级体系功能设计遗漏补齐**（本轮只更新升级工具链、Skill 与对应测试，不触碰业务适配层与快照）。

- **① 运行期设置切换 S1b 审计与反垃圾门禁（`scripts/engine-setting-switch-audit.json` / `scripts/engine-scenario-coverage.mjs`）** —— 新增非热切 `model` / `effort` / `permission` 的结构化原因登记（`protocol-absent` / `experimental-disabled` / `client-not-connected` / `policy-conservative` / `not-applicable`）与特性开关观测项（`codex` 的 `step_model_switching` + `turn/settings/update`）；AST 解析各引擎 `*.manifest.ts` 的 `modelSwitchEffect`/`permissionSwitchEffect` 与 `EFFORT_SWITCH_EFFECT`（解析失败 fail-closed），`checkSettingSwitchAuditConsistency` 挂入 `--check` 做反垃圾（manifest 已升格热切仍残留旧登记即红，未归因非热切轴计入 `unclassified` 并拉升 S1b 为 `required`）；`buildUnsupportedCapabilityAudit` 增加 `nonHotSettingSwitches` / `featureFlagWatches`，`CAPABILITY_SURFACE_FIELD_RE` 补 `switchModel` / `selectModel` / `setModel` / `modelSelection` / `step_model_switching` / `next_step_settings` / `turn_settings` / `thread_settings` / `settings_update` / `featureFlags` / `experimentalApi` 等复合信号。同步补全 `UPSTREAM_AUDIT_SOURCES` 的 Codex（`protocol` + `features` + `cliProbes`）、OpenCode（`packages/core/src/session`）、DSH（`packages/core/agent`、`packages/core/agent-loop`）路径。
- **② Codex Rust `#[experimental]` 与 `FeatureSpec` 协议对比（`scripts/engine-protocol-diff.mjs`）** —— Codex 协议产物根新增 `codex-rs/app-server-protocol/src/protocol` 与 `codex-rs/features/src`，独立 `kind: 'rust'` 路径（不进 TS 生命周期解析，避免 `timeout` 等字段误报）；安全跳过嵌套注释、普通/原始字符串与字符字面量（含 `'"'`）后提取 `#[experimental("...")]` 增删与 `FeatureSpec { key, stage, default_enabled }` 阶段/默认值变化（`promoted` 判定覆盖 `default_enabled` 翻转与 `removed/deprecated → beta/stable`），顶层 `parseRustFeatureSpecBody` 跳过嵌套花括号与字符串防伪字段干扰；报告输出 `experimentalChanges` / `featureFlagChanges`，新增实验面或转正即 `structural: true`。
- **③ 特性开关现场探针与防绕过锚点（`scripts/engine-doctor.mjs` / `scripts/engine-candidate-eval.mjs`）** —— `--capability-audit --engine codex --probe-features [--fail-on-verdict]` 只读白名单执行 `codex features list`（`--candidate` 置顶 `PATH`，Windows 附 `shell:true`），漂移/缺失/命令错误在 Section 6b 展示并令 `--fail-on-verdict` 退出 1；`runDoctor` 透传探针结果与 `featureFlagDiff`，`--probe-features` 在无 S1b 触发时也保留探针摘要；`featureFlagDiff.errors` 注入 `'featureFlagProbe'` 到 `requiredSignals`，数组态未转正项过滤；`model` / `effort` / `permission` 加入 `GENERIC_PATH_LEAVES`，禁止裸词绕过 `--accept-capability-audit` 锚点校验。
- **④ `model-hot-switch` 真机探针（`scripts/engine-scenario-extras.json` / `engine-wire-recorder.mjs` / `engine-recorders/{cli,constants,engines,observer,selftest}.mjs`）** —— 八引擎 `probes` 登记 `model-hot-switch`（`coverage: 'extra'`，不进正式认证集）；CLI 新增 `--switch-model-id`（非空、不得等于 `--model-id`、`model-hot-switch` 必填且在 `parseArgs` 与 `adapter.prompt()` 前校验，零 token 浪费）。录制在真实前台工具执行窗内调用 `adapter.setModel`（30s 超时保护），记录 `switchAtFrame` / `switchDoneAtFrame`；`analyzeModelHotSwitchWire` 严格按切换窗切片（启动期切模帧不计入在途 RPC），区分 `mid-turn` 与 `next-turn` 出站（Codex `thread/settings/update` 仅下回合）、按请求 id 关联 JSON-RPC `error` / `targetUnavailable` 与 `setModelReturnedEffect`，跳过 Step 1 滞后 `toolUse` 帧，按八引擎真实 wire 形态（DSH `assistant/message` source、Claude `[1M]` 后缀、Kimi `set.debug` 裸模型名、OpenCode 脱敏 `providerID` 多段斜杠、OMP/Pi 等）判定 `hot-observed` / `next-turn-only` / `rpc-sent-unconfirmed` / `switch-failed`，并以 `initialAlreadyTarget` / 实测初始模型等于目标 fail-closed 防假绿；`modelSwitchProbe` 经 `writeRecording` 持久化到 `snapshot.json` 并在 recorder stdout 与 `report.md` 渲染；DSH runner 补传 `args.modelId`。
- **⑤ 验证与待实测（按契约 417 未跑全量）** —— 独立审核子代理两轮只读对抗复审后签出 Approve（首轮 4 项 P0 / 4 项 P1 / 5 项 P2 全部闭环）。5 项 `--selftest` 全过（recorder 32/32），定向 Vitest 5 文件 **111/111** 通过（`engine-protocol-diff.test.ts` / `engine-wire-recorder.test.ts` / `engine-candidate-eval.test.ts` / `engineDoctorStatus.test.ts` / `engineScenarioCoverage.test.ts`），`oxlint` 0 警告 0 错误，`tsc -p test/tsconfig.json` 0 错误，`verify:artifacts` 通过。只读实测：`node scripts/engine-doctor.mjs --capability-audit --engine codex --probe-features --fail-on-verdict` 通过（`step_model_switching` 仍为 `under-development(false)`，0 漂移）；`node scripts/engine-protocol-diff.mjs --engine codex --from rust-v0.175.0 --to rust-v0.177.4` 检出 7 条 `#[experimental]` 与 16 条 `FeatureSpec` 变化。**待用户实测**：真机运行 `node scripts/engine-wire-recorder.mjs --engine opencode --scenario model-hot-switch --model-id <modelA> --switch-model-id <modelB> --output /tmp/hot-switch-probe`，期望退出码 0、stdout 打印 `modelSwitchVerdict=...`，`/tmp/hot-switch-probe/model-hot-switch/snapshot.json` 的 `modelSwitchProbe.wireAnalysis.verdict` 给出四态结论（Codex 默认关闭 `step_model_switching` 时应为 `next-turn-only`）。

**关键文件**：`scripts/engine-setting-switch-audit.json`、`scripts/engine-scenario-coverage.mjs`、`scripts/engine-protocol-diff.mjs`、`scripts/engine-doctor.mjs`、`scripts/engine-candidate-eval.mjs`、`scripts/engine-scenario-extras.json`、`scripts/engine-wire-recorder.mjs`、`scripts/engine-recorders/{cli,constants,engines,observer,selftest}.mjs`、`scripts/engine-protocol-diff.test.ts`、`scripts/engine-wire-recorder.test.ts`、`test/engineDoctorStatus.test.ts`、`.agents/skills/engine-upgrade/{SKILL.md,references/promotion-internals.md,references/engine-quirks.md}`。

**行为口诀**：**「非热切设置轴必须有结构化原因与特性开关观测，升格即清旧登记；Codex 实验 RPC 与 FeatureSpec 变更进 Rust 协议 diff；热切判定只认工具窗内切模帧与切后新步骤帧，启动期帧与滞后 toolUse 帧不算证据」**。

