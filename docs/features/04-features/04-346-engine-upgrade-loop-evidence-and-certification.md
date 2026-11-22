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
