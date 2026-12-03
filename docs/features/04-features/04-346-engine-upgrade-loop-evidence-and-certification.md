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


