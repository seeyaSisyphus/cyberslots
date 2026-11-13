---
name: engine-upgrade
command: engine-upgrade
disable-model-invocation: true
description: 仅斜线命令触发（禁止 AI 自动触发）。把一个**已接入**引擎从版本 A 安全跃迁到版本 B：仓库拉源码对账 → 候选录制取证 → 方差地板定级 → 认证原子步 → 受控升级 → 冒烟 → 留档。【核心红线：单跑不得下归因结论；认证只认 probe 证据；证据/期望/清单/台账必须同批；闸门顺序不可交换；allowUncertified 只放行不撤销；无录制通道的引擎不得认证；做不到真机就写「待用户实测」】
---

# 引擎版本跃迁（Engine Upgrade）

把一个**已经在 CyberSlots 里能跑**的引擎，从一个版本安全升到另一个版本，并让这次升级
**留下可复核的证据**，而不是靠「升上去看看会不会炸」。

> 本 skill 只做版本跃迁。新引擎接入 → `engine-onboard`；单引擎 bug → `workflow`；
> 只加模型 → 改模型目录表。
>
> `disable-model-invocation` 只是部分 harness 会解析的约定；本程序侧不解析它。
> 「仅斜线触发」靠 `command` 与这条说明共同约束。

## 0. 心法：三层真值，别混成一层

| 层 | 回答什么 | 真值来源 | 不允许的做法 |
| --- | --- | --- | --- |
| **版本因果** | 这次差异是版本导致的吗？ | 上游**自己生成**的协议产物（schema / 生成类型 / manifest）在两个 ref 上的结构 diff | 拿一次录制的字段增减反推协议变了 |
| **运行时能力** | 适配器还能正确吃下新 wire 吗？ | 真实适配器 + 既有 replay 断言（`test/snapshot/`） | 只看 `structural:false` 就说用户无感 |
| **用户可见** | 卡片/提问/审批/子代理有没有变样？ | `expected.json` 摘要 + UI 断言 | 用「适配器没报错」代替 |

三条各自独立，缺一条就不许下结论：
**因果层是必要不充分**（`omp` 的 `AskUiRequest` 在 schema 里原样保留，运行期却从 `ask` 改成
`select` —— schema diff 对这类改动是假绿）。

## 1. 边界与前置

- 只在用户**明确指定引擎与目标版本**时开工；读 `docs/agents/engine.md`（契约 528 升级认证与回滚、
  529 适配器世代）与 `AGENTS.md` 的完成定义。
- 禁改 `docs/**`、禁提交、禁 `git stash/checkout .`、禁动其他并发会话的脏文件。
- 不要 spawn 真实 CLI 的步骤（录制）需要用户授权；没有授权就停下说明「哪一步需要提权」。
- **无录制通道的引擎不得认证**：当前录制/体检只覆盖有 recorder 通道的引擎
  （`scripts/engine-wire-recorder.mjs` 的 `ENGINE_DEFAULTS` 是唯一真源）。
  其余引擎只能做因果层对账 + 真机冒烟，并如实标「无认证证据」。

## 2. 步骤

### S1 版本事实三方对账（只读）

1. 本机 CLI 版本、`test/snapshots/<engine>/*/snapshot.json` 的 `engineVersion`、
   上游 tag 三方对齐，找出「CLI 已新、证据还旧」的漂移。
2. 上游源码：`git -C <engines-root>/<name> fetch --tags` 后**只读**对比，不 checkout：
   ```bash
   npm run engine:protocol:diff -- --engine kimi --from <old-tag> --to <new-tag>
   ```
   输出 `structural` 结论与 `notSufficient` 指针。`structural:false` 只说明「不是版本导致的」，
   **不说明**用户无感。
3. 没有上游源码的引擎：直接跳到 S2，并在报告里写明「缺因果层证据」。

### S2 候选录制取证（需要真实 CLI）

```bash
npm run engine:doctor -- --engine <id> --fail-on-verdict
```

- 产出在 `.dev/engine-doctor/<engine>-<stamp>/`：每个场景的 `wire.jsonl` / `snapshot.json` /
  `report.md`（对基线的结构差异 + 判级）。
- **同一版本至少录两遍**（第二遍用 `--out` 指到另一个目录），第二遍是**方差地板**：
  方差不为 0 的场景（例如提问文案、取消时序）不能用「有 diff」判漂移。
- 录制产物必须带 `engineVersionSource`：`probe` 才是现场探测，`flag` 是调用方指定 ——
  **认证只接受 `probe`**。

### S3 定级（把「一个数字」拆成三类）

```bash
node scripts/engine-wire-diff.mjs --old <baselineDir> --new <candidateDir> --classify
```

- `BLOCKING`（structural 增删/类型变化）→ 必须改适配器或明确接受并登记；
- `REVIEW`（仅值变化、疑似搬家）→ 人肉看是否用户可见；
- `CLEAN` → 逐字节一致。
- 同时看两次同版本录制的差异量：**升级差异必须显著大于方差地板**，否则结论是 `INCONCLUSIVE`，
  不许写成「无影响」。
- 判级结论写进报告：每条差异 ≥ 一句「用户可见后果 + 凭什么这么判 + 证据路径」。

### S4 认证原子步（唯一合法的「把新录制变成真值」）

顺序不可拆、必须同一提交单元：

1. 把候选 `wire.jsonl` + `snapshot.json` 覆盖进 `test/snapshots/<engine>/<scenario>/`；
2. 用**显式授权**重算期望（这一步改写真相锚，必须先看过 S3 的判级）：
   ```bash
   CS_SNAPSHOT=refresh CS_SNAPSHOT_ALLOW_WRITE=1 npx vitest run test/snapshot/<engine>.replay.test.ts
   ```
3. `git diff test/snapshots/<engine>/*/expected.json` 逐条审阅：卡片类型/工具卡/提问/审批/
   子代理有没有**掉东西**。掉东西 = 回退，不许「先刷新再说」。
4. 回归：`npx vitest run test/snapshot/<engine>.replay.test.ts`（不设环境变量）。若某条断言
   依赖**旧协议形状**（例如把 `select` 当 `ask` 断言 `answers`），改成**按入站 method 分流**，
   不许删断言、不许放宽。
5. 重建台账并改认证清单（同批）：
   ```bash
   npm run engine:evidence -- --generate --write   # 从现场夹具派生 sha/来源/场景集
   ```
   然后只把**有 `probe` 台账条目**的版本写进 `src/shared/engineCertification.ts`。
6. 门禁：`npx vitest run test/engineCertification.snapshots.test.ts`（认证↔台账↔现场三向一致）。

> 反向不成立：**台账为空时不许把版本留在认证清单**；清单里每个版本都必须有 live probe 条目。
> 程序化 `promote()` 已实现（归档旧 live → 写新 live → 校验 sha → 追加台账），入口是
> `engine:doctor --engine <e> --promote [--write]`。晋级前会算**候选 wire vs live 基线**的结构差异：
> 有新增/删除帧、字段类型变化时 `--write` 直接拒绝，必须带 `--accept-structural-change "<理由>"`
> 才放行，理由写进台账 `anomalies`。**这一步是防「换个版本重录一次就把上游漂移烤成新真值」的，
> 不是防「看不到新帧」**——新帧本身早已被 `engine-wire-diff` 判 BLOCKING。

### S5 受控升级（应用侧行为）

闸门顺序固定：**认证闸 → 忙闸复查 → 停引擎 → 安装 → 作废缓存 → 回读版本 → 装后闸**。

- 目标版本必须在**计划阶段**钉死：`latest` 已认证就升 `latest`；否则取「最高的已认证且高于当前」；
  安装 argv 与界面显示的命**同源**（禁止一处写 `@latest` 一处写版本号）。
- 用户显式「仍要升级」（`allowUncertified`）只影响**放行**：装后未认证也**不得**再回滚。
- 无认证清单的引擎不设闸（`undefined` ≠ 空数组：空数组表示「体系在、证据没到」，必须拒绝）。
- 回滚只发生在破坏性阶段之后（安装失败 / 装完版本未变 / 装后读不到版本 / 装后未认证且未 allow）；
  取消、忙闸、计划失败、未认证拦截一律**不回滚**。回滚是精确 pin 回 `from`，回滚目标**不需要**在清单里。
- **未认证拦截要给两条路，且「选不做」是合法结局**：界面必须同时给「仍要升级」（一次性
  `allowUncertified`，不记忆、不落盘、不改清单）与「暂不升级」（只收起提示）。用户选择不做时
  不得反复弹窗、不得记成设置项、不得因此把它当成「已认证」；下次再点仍走同一道闸。
- 外层异常：已进入安装阶段后抛错也必须走回滚（npm 形态精确旧版本；self 形态无备份时如实
  返回「不支持」）。

### S6 升级后冒烟

- 契约层：`npx vitest run test/snapshot/<engine>.replay.test.ts <相关 conformance>`
- 版本表：应用里「检查更新 → 升级」走一遍，确认目标版本是认证版本、
  升级后版本表读数正确、失败卡可见。
- 真机：一轮对话 / 一次审批 / 一次子代理 / 一次提问，四件套都点一遍（做不到就标「待用户实测」）。

### S7 收尾（证据三件套）

1. 验收证据，或明确「待用户实测」+ 最小复现步骤（点哪里、看到什么、期望什么）；
2. 改动清单 ⊆ 允许面（`npm run scope:check` 通过；他人并发改动只点名不回退）；
3. 绑定终态的门禁结果：定向测试 + `npm run typecheck` + `npm run verify:artifacts`。
   只跑定向必须写「未跑全量」（契约 417）。

## 3. 硬红线

1. **单跑不下结论**：同版本方差没测出来之前，任何差异都只能是 `INCONCLUSIVE`。
2. **证据来源**：认证只接受 `source:'recorded'` + `engineVersionSource:'probe'` + 三元 sha 匹配；
   `flag` / `legacy-unknown` 可以回放，不能认证。
3. **因果层不充分**：`structural:false` ≠ 用户无感（`ask→select` 就是反例）。
4. **契约 282**：禁止用「适配器返回值域里没有 X」反推「引擎没有 X」。
5. **认证原子性**：证据、`expected`、台账、清单、sha 必须同一批改动；拆开必回退。
6. **闸门顺序不可交换**；排队 flush 复用同一套闸。
7. **`allowUncertified` 只放行不撤销**；无清单引擎不设闸。
8. **回滚不越权**：取消/忙闸/计划失败/未认证拦截不回滚；回滚目标不必已认证。
9. **写口唯一**：候选夹具根只读；`refresh` 只在 S4 第 2 步（显式授权）；`CS_SNAPSHOT_ROOT`
   只给候选评估用，非 eval 见到就必须抛。
10. **诚实覆盖**：报表与 UI 不得把 `undefined`（无体系）画成绿；没有录制通道就不许认证。
11. **证据卫生**：记录里不写本机绝对路径、`.dev/` 临时目录、私有 registry、密钥。
12. **完成定义**：没真机实测就写「待用户实测」；只跑定向就写「未跑全量」。

## 4. 与 `engine-onboard` 的分工

| | engine-onboard | engine-upgrade（本 skill） |
| --- | --- | --- |
| 对象 | 新引擎接入、能力面矩阵对齐 | 已接入引擎的版本跃迁 |
| 产物 | 适配器 + 能力面 + parity 矩阵 | 证据卷宗 + 定级 + 认证 + 受控升级 |
| 衔接 | 接入后若有版本变化 → 交本 skill | 升级发现新能力面 → 回 onboard 补矩阵 |

## 5. 当前缺口（如实登记，别当已完成）

- **G3「没有复现夹具就不许修」已落地**（契约 546）：`scripts/engine-fixture-guard.mjs`
  改 `src/main/engine/<engine>/` 非测试源码时要求同批带夹具或该引擎测试；强制起点由
  `scripts/engine-fixture-baseline.json` 的基线提交决定（只许前移）。无法复现时在提交信息写
  `Engine-Fixture-Waiver: <机制级理由>`。
- **P3 ACP 基座已扩到会话生命周期**：`acp/{acpProcess,acpChannel,acpHandshake}.ts`
  抽进程壳/通道/initialize/openSession；`acp/{acpWire,acpSession,acpPermission}.ts` 再抽
  纯映射单一真源、`session/update` kind 分发骨架、审批判定骨架。antigravity 与 qoder
  都已迁入（AG replay expected 未刷新、qoder 30 例）。**回合状态机、工具词表、错误/配额
  分类、elicitation 仍留各自适配器**；omp 不是 ACP，不迁基座。
- **G2 场景矩阵已落**：`test/engineScenarioMatrix.test.ts` + 判定内核
  `test/engineScenarioMatrix.guard.ts`。三份场景清单（录制器 `SCENARIO_DEFINITIONS` /
  doctor `DOCTOR_SCENARIOS` / 矩阵）由**两条一致性守卫**锁死；逐格判「三件套齐全 +
  `source==='recorded'` + 有 engineVersion」。**录不出来的格不许删清单、不许降档**：必须在
  `WAIVERS` 里写机制级原因（≥30 字）+ 可核证据路径（仓库相对路径且必须存在），
  且「有夹具却声明豁免」会红（陈旧豁免）。每条规则都有反例用例
  （`engineScenarioMatrix.guard.test.ts`，9 例）。当前 **10 场景 × 6 个 T1 引擎零豁免**（basic-turn / edit / question / question-multi /
  cancel / approval / shell / shell-error / steer / subagent）；另有 `plan` 在 4 个引擎上
  有额外录制（未进认证基线，原因见 §5）。
- **G5 `testedRange` 已落**：`src/shared/engineCertification.ts` 的 `testedRange(engine)`
  由**认证证据集合**派生（`versions` + `min`/`max`），刻意不做 `>=x <=y` 的字符串区间承诺
  —— 区间里没录过的版本不能被声称「已测」。消费者回答「本机版本是否已测」时用它，
  别自己拼版本比较。
- **G6 内核旁路棘轮已落（2026-11-11）**：`scripts/engine-lifecycle-bypass-guard.mjs`
  + `scripts/engine-lifecycle-bypass-baseline.json`；裸 `type:'tool.upsert'` 零容忍，
  `buildToolCard` 直发终态（含 `as const`/三元/`&&`/属性访问）记棘轮，基线按 **HEAD 提交树**
  冻结（30 处/5 文件）并带构造点指纹（等量替换也红），只减不增；`--accept-increase` 才可
  显式放宽。接入 `ci-static`（guard + selftest 成对）。静态判据不覆盖 `status` 变量/简写/
  spread、别名 import，靠 code review 兜底。
- **P2 三块内核已收口（2026-11-11）**：`ToolCardRegistry` **9/9 引擎**（claude/kimi/omp/codex/
  dsh/antigravity/opencode/qoder/pi）。两种接入口径：claude/codex 是**补丁语义**（终态帧只发
  本帧声明键，等价、expected 不变）；其余是**终态整卡重建**（kimi 属行为修正、expected 审阅后
  刷新；omp/antigravity 等价或仅纯新增；pi 只做状态记账）。`Question`（`questionRegistry.ts`）
  **8/9 有提问面的引擎**（kimi/claude/codex/omp/dsh/antigravity/opencode/pi；qoder 无提问面）：
  已答必回带 / 未答终态结清 / 跨代不串。`RetryChain` 已接线 SessionManager（`retryChains` +
  hooks；turnRetry 14 例 / SessionManager 702 例全绿），`recover()` 不发 cancelled。
  **Question 接入后注意 skip 语义**：显式跳过必须回带 `optionId:'skip'`，否则折叠层按未答=取消
  （`publicPipeline.kimi` 有锚点）；dsh 的「跳过」是**整批 cancel**，不是单题 skip。
- **回放测试可能不驱动适配器**：`dsh.replay.test.ts` 只测协议归一化，不能当 adapter 等价判据——接新引擎前先确认回放真的实例化了适配器（dsh 用 dsh 单测 + publicPipeline 承担）。
- **变异验证必须 cp/cmp 还原**：`toolCardRegistry.mergeContent` 若留在「整卡替换」态，回放
  可能仍绿（不断言终态 diff）但 changes 测试红 —— 子代理返回后父任务必须独立复跑
  `src/main/engine/lifecycle` 单测并比对 sha。
- **引擎档位（Tier）**：`src/shared/engineTiers.ts` 是唯一真源 —— T1 = claude / codex / kimi /
  omp / dsh / antigravity，T2 = opencode / pi / qoder。本轮只落「档位声明 + 一致性门禁」；
  **parity 矩阵的「缺格必红」没有放宽**，按档位的场景覆盖门禁随 G2 落地。
- **候选评估**：`engine:candidate:eval` 已可用（temp 根 + `eval` 驱动，不覆盖基线、
  不重算 expected），但它只回答「适配器能不能吃」，不回答「用户可见是否变化」。
- **doctor 的三开关已可用**（`--repeat` 方差地板 / `--evaluate` 候选评估 / `--promote`
  带 verdict 晋级）。`promote` 只覆盖有 recorder 通道的引擎——**这是认证前提，不是待修缺口**
  （没有录制通道就没有 probe 证据，不允许晋级）。
- **录制通道已覆盖全 9 个引擎**：6 家 T1（dsh/kimi/omp + claude/codex 走 `createProcess`
  stdin/stdout tee + antigravity 走 `AntigravityAcpProcess` Stream `tap`）与 3 家 T2
  （opencode `onSseTap`、`pi`/`qoder` `createChannel`）均已接入录制器与 `runtimeWire`。
- **已纳管 6 个引擎**：dsh / kimi / omp / claude（2.1.322）/ codex（0.167.0）/
  antigravity（1.5.5，模型 `gemini-3.8-flash`），
  都是十场景真机录制 + 回放 + probe 台账 + doctor 清单（2026-11-11）。纳管的前提是
  **每引擎 10 个场景的 `test/snapshots/<engine>/<scenario>/` 三件套**（doctor 自检双向断言
  `DOCTOR_ENGINES ≡ 认证清单键`，缺场景会直接红）。
- **`SessionManager` 构造期新增任何调用都要容忍空桩**：单测直接用 `{}` 当
  `dshHost`/`host` 等依赖构造（`SessionManager.turnRetry.test.ts` 等 5 个文件）。
  第 7 轮我在构造期直接调 `this.dshHost.setWireTap(...)`，把 17 条无关用例打红；
  修法是能力探测（`typeof this.dshHost?.setWireTap === 'function'`），不是改测试桩。
  新接缝要么走「可空调用」，要么一律延迟到首次真实使用点。
- **`steer` 的三个实测坑（已在夹具/回放里钉住）**：
  ① **claude 的 steer 会另起一回合**（`turn.started` ×2，注入回合终态是 `background`
  而不是 `end_turn`，因为 `injectedTurnActive` 为真）。录制器若只等首个 `prompt()`
  就退出，会把第二个回合截断成「永远开着」——回放里表现成 `turn.open-at-finalize`，
  看着像适配器 bug。现在 `runScenario` 会 `waitForEndTurns(2)` 等注入回合收尾再退出。
  ② **claude 的 `result.modelUsage` 是会话累计**：多回合时「本回合用量 = 本次累计 −
  上次累计」，断言必须按差分核对（各回合 usage 之和 == 最后一次累计），不能拿求和当真值。
  ③ **omp 的 steer 走 `transport.request` 而不是 `send`**：证据在 `fake.requests`，
  不在 `fake.outbound`；断言找错通道会得到「适配器没发 steer」的假红。
- **原「`planned` 四场景」已清零**（`plannedScenarios: 0`）：`compact` / `background` /
  `resume` 已按引擎能力落地（已录制或登记为机制 `n/a`），`auto-retry` 迁入 `notRecordable`
  （改由 `scripts/engine-retry-codes.json` + `turnRetry.engineCodes.test.ts` 锁定真值）。
- **`resume` 是两段式场景（录制器已支持，**六家全录**）**：先跑一轮拿引擎会话 id
  （权威来源是 `adapter.start()` 的返回，不是事件），dispose，再带 `resumeSessionId`
  重开跑第二轮；两段帧连写一个 wire，边界进 `snapshot.json` 的 `phases`（回放按帧数切片，
  不猜）。回放断言三件事：续接后 `engineSessionId` **等于**第一段、假 CLI 参数里真的有
  `--resume <id>`、没有 `resumeDowngraded`。两个 claude 方言坑：① 第二段首个出站是
  `get_context_usage`，`request_id` 随机（`ctx-usage-*`，要归一化）；② 第二段 `result.modelUsage`
  是**会话累计**，本回合用量 = 累计 − 第一段累计。
- **resume 的续接入口各家不同名，传错名字会静默「新建会话」**：claude 传
  `resumeSessionId`（生 `--resume <id>`）、codex 传 `resumeThreadId`（JSON-RPC
  `thread/resume`）、kimi 传 `resumeSessionId`（服务端持久化会话，第二段**没有**
  `POST /sessions`）、omp 传 `resumeSessionId` 但值是**会话文件绝对路径**（`--session`，
  且录制回放要在 sessionDir 下真的造出那个文件，否则 `resumeSessionFileExists` 不过、
  适配器会静默新建）、dsh 传 `resumeSessionId`（先 `session/projections` 探针，
  命中就直接 follow，**第二段没有 `session/create`**）、antigravity 传
  `resumeSessionId`（ACP `session/load`，不是 `session/new`）。回放侧统一三查：
  续接入口被调用、会话 id 与第一段一致、没有降级新建。codex 第一次录制就因为传了 claude 的名字，phase 2 里还是
  `thread/start` —— 现在录制器会在断言里查「第二段出站是否真的含续接入口」
  （codex 必须有 `thread/resume`），回放侧再查一遍（`thread/resume` 的 threadId 等于
  第一段、且**没有** `thread/start`）。
- **按引擎追加的必需场景（`scripts/engine-scenario-extras.json`）**：基础 10 场景对 6 个
  T1 一视同仁；`plan` 只在 claude/codex/kimi/antigravity 有意义（omp 无轴、dsh 上游受限），
  于是用 extras 对那 4 家**强制要求**（矩阵与 doctor 读同一份文件：矩阵按 extras 逐格判、
  doctor 在未显式传 `--scenarios` 时按引擎自动补齐）。配套门禁：场景缺口清单里
  `deferred-baseline` 必须写 `requiredBy`，并与 extras 文件逐引擎对账 —— 删掉某家 extras
  会立刻红，不会「静默掉出体检面」。
- **plan 场景的选择器（四家都带场景级断言）**：claude = `control_request{set_permission_mode, mode:'plan'}`；
  codex = `thread/settings/update`（线程策略热同步）；kimi = `POST /sessions/:id/profile {agent_config.plan_mode:true}`；
  antigravity = `session/set_config_option{configId:'mode', value:'plan'}`。四家在收到 ack 后都会发
  `modes.update{planMode:true}`（kimi 除外，KAP 没有 modes 面），断言里两条都要查 —— 只查
  「请求发出去了」不足以证明适配器状态更新了。
- **`background` 场景（claude + omp + kimi + dsh + opencode 五家）**：prompt 让引擎起一个短后台任务
  （`sleep 5; echo …`），断言**后台账本被点亮过**。关键认知：**适配器直连录制看不到
  `background.tasks`**（那是 SessionManager 由 registry 合成的全量快照），适配器只发
  `background.status{alive}` 与 `background.task.upsert/settled`；断言必须按后者写，
  否则永远「未观察到后台任务」。claude 还会对 `background_tasks_changed` 显式忽略
  （注释：进度已由 parent_tool_use_id 转发覆盖）。另外 background 完成后引擎可能**再起一轮**，
  该场景的用量不做「累计差」算术（真值由 expected.json 钉），只断言非零。
  **omp 的触发方式是「异步子代理」**：prompt 让它用 `task` 工具派发 async 子代理，wire 里是
  `subagent_lifecycle{detached:true}`；回放必须先按公开路径**作答一次 task 审批**，否则会卡在
  扩展 UI 闸门（第一版 60s 超时就是这么来的）。
  **后台开关不是同一个词（按引擎）**：claude/kimi/dsh 是 Bash 的 `run_in_background`；
  **opencode 是 `task` 工具的 `background: true`**（Bash 没有这个开关，点名 Bash 只会走前台）。
  opencode 的 `session.tool.called` 带 `input.background:true` → 适配器 `bg.register()` 发
  `background.status`。录制器自检因此放宽成「`run_in_background` **或** `background:true`」，
  并且 `background` 场景支持 `promptByEngine`（opencode 有自己的那条）。
- **脱敏绝不能把工具名一起吞掉**（2026-11-12 真机踩坑）：opencode v2 的工具名在
  `session.tool.*` 载荷的 `data.name`（比 payload 低一层）。通用脱敏会把它变成
  `<text:length=8>` —— 回放里 `SUBAGENT_TOOL` 判定失效，`subagent`/`edit`/`bash` 全部退化成
  `toolKind:'other'`，**后台登记分支根本进不去**（表现：夹具里明明有 `background:true`，
  回放却一条 `background.status` 都没有；而录制结束时观察器是绿的）。修法是按「工具帧」放行
  `name`：claude 认 `type:'tool_use'` 块，opencode 认 `type` 以 `session.tool.` 开头的载荷，
  并把 `toolName` 标记传给子对象（名字在 `data` 里）；两处都仍要求 `STRUCTURAL_TOKEN_RE`
  （含空白的模型自拟名照旧占位），非工具帧的 `name`（会话标题等自然语言）**必须仍占位**。
  自检里有三条反例钉这件事。**通用教训：脱敏后要检查「回放分支是否还认得出来」** ——
  结构保真不只是键名和层级，还包括那些被当作枚举使用的短 token。
- **opencode 的 `approval` 用「第二配置档」录制（2026-11-12 打通）**：本机
  `~/.config/opencode/opencode.json` 把 build/explore agent 的 `bash`/`external_directory`
  设为 `allow`，所以 `probe-default` 档永远录不到审批。录制器新增
  `--config-profile permission-ask`：**只用 env 覆盖本次子进程**
  （`OPENCODE_CONFIG_CONTENT`），不写用户配置；快照里 `configProfile` 如实记成
  `permission-ask`。**关键细节：v2 的权限是 agent 级声明**
  （`agent.build.permission.{bash,edit,external_directory}='ask'`）—— 顶层
  `{"permission":{...}}` 实测不生效（录不到审批），agent 级立刻能录。
  该档目前只对 opencode 实现，其它引擎声明会直接报错（不许谎报配置档）。
  approval 回放断言只认「解析出非提问 `permission.request`」；应答链路
  （`permission/reply` → `permission.replied`）由 OpencodeAdapter 单测覆盖 ——
  回放不代替用户作答，别把「没有 resolved」当成 bug。
- **覆盖总表**（`scripts/engine-scenario-coverage.json`，`npm run engine:coverage`）：
  引擎 × 场景一张表，状态 `covered`（要求 + 有 recorded）/`extra`（基线外真机语料）/
  `missing`（要求但缺夹具）/`planned`（已登记待录，含架构上不可录的 auto-retry）/
  `legacy`（只有 legacy-unverified）/`n/a`（登记为**不可录制**：omp plan、omp compact、agy compact、
  agy background）。`n/a` 由 `engine-scenario-gaps.json` 的 `unrecordable` 声明，
  `test/engineScenarioUnrecordable.test.ts` 守四条纪律：有 recorded 夹具就不许挂 n/a、
  理由 ≥30 字、不许与基线/extras 要求重叠、不许重复登记。**planned 是全局列表**
  （`planned[]` + `summary.plannedScenarios`，不逐引擎铺行）；行内带 `engineVersion`，
  用于判断夹具归属与陈旧度。「根本不可录」分两层：逐引擎 `unrecordable`（→ 行内 n/a）
  与**全局** `notRecordable`（引擎无关，如 auto-retry 在 SessionManager 层 → 列表项，
  不铺 9 行）；两者都要求理由 ≥30 字、且不许有夹具/被要求。真值全部读现有文件（矩阵基线 / extras / 缺口清单 /
  磁盘夹具），**不手改**；`--check` 由 `test/engineScenarioCoverageTable.test.ts` 真的跑
  CLI 校验新鲜度。回答「到底覆盖了多少」看这张表，不要再去交叉三份 JSON。
  `engine:doctor` 与 `engine:candidate:eval` 的报告头现在都带这行汇总（`- 覆盖：covered=… / missing=…`），
  且 selftest 会断言 `missing === 0`（要求了却没夹具的格子不许存在）。
- **`auto-retry` 不是可录制场景（架构事实）**：重试链在 **SessionManager**（`retryChain`），
  录制器直连适配器永远走不到它。它的真值改成「错误码 → 是否重试」的冻结表：
  `scripts/engine-retry-codes.json` + `turnRetry.engineCodes.test.ts`（扫适配器源码的
  `code` 与邻近 `transient`/`quotaExhausted` 提示，按真实 `classifyTurnError` 计算）。
  新增错误码组合、或文本表改动导致既有码翻转，都会红；刷新须显式
  `CS_RETRY_CODES=refresh` 并评审 diff。
- **dsh 的 background 触发词要精确**：明细来自 `started background subagent job <id>`
  回执（`SUBAGENT_BACKGROUND_RE`）与 `tool-workflow/run-start`。第一版提示词写
  「subagent/task 工具 + run_in_background」或「workflow 工具」都得到普通回合；
  改成明确点名的 **`subagent` 工具 + `run_in_background: true`** 才成功（wire 里的权威
  证据是 `subagent/catalog` 事件）。dsh 回放是归一化-only（没有事件面），所以断言落在
  录制帧上。
- **opencode 已解锁并真机重录（2026-11-12）**：blocked 的真实原因不是「没凭据」，而是
  **默认模型（zen 免费档）走 opencode 自己的 auth**——本机的凭据写在
  ~/.config/opencode/opencode.json 的 provider 配置里，必须 --model-id <provider>/<model> 指定已配置模型。早期试过 `deepseek/deepseek-flash`，之后已统一切成 **`minimax/MiniMax-M3.1-Flash`** 并全量重录（doctor / 录制器均用该 `--model-id`；T2 引擎全部落 `extra`，故目前 `extra: 13, legacy: 1 (todowrite), n/a: 1 (shell-error)`）。
  两段式 resume 走服务端会话 id，回放侧按 `snapshot.phases` 切第二段；cancel 要在 `CANCEL_STATES` 注册 `opencode: ['cancelled']`。
  回放器兼容裸 SSE 帧与 `{channel:'ws',direction:'in',payload}` 信封。
- **opencode 的录制接缝已就位（`OpencodeAdapterOptions.onSseTap`）**：opencode 走
  `OpencodeServerHost` + HTTP/SSE，直接在 HTTP 流上 tee 要处理分块/重连；改成在
  **解码后的 v2 事件**上只读透传一份（与 replay 夹具同形：`{type, data}`）。生产不传
  → 零行为变化；适配器侧有 try/catch 兜底。录制器注册表**已加上** opencode（`ENGINE_DEFAULTS` / `REQUIRED_CHANNELS: ['ws:in']` /
  版本探测 / bundle 导出 / runEngine 分支）。（注：未传可用 `--model-id` 时默认 zen 档会 401，因此必须传已配置的 `--model-id minimax/MiniMax-M3.1-Flash`。）
  两个顺带修掉的坑：① 打包必须把 `undici` external（opencodeHttp 依赖它，否则
  bundle 里 CJS `require('node:assert')` 炸）；② fetch tap 必须忽略 `AbortError`
  （引擎 dispose 时 abort 在途请求是正常语义，不能算「录制期读取失败」）。
- **opencode 统一用用户指定的 `minimax/MiniMax-M3.1-Flash` 录制**（2026-11-12 全量重录 11 个
  场景，含 resume/background；快照 meta 带 `modelId`）；跨模型录制会让 doctor 的
  `modelMismatch` 检查失效。**遗留问题**：① opencode 的 `serve` 会留下 ppid=1 的常驻进程（录制结束 `host.stop()`
  杀不掉已 detach 的服务），多跑几轮后机器上会堆 5–6 个；② 两段式 `resume` 的耗时强依赖 provider：
  公网 deepseek 曾单次要 5–10 分钟（`--timeout 600` 也不稳），换 `minimax/MiniMax-M3.1-Flash`
  后只需 ~15s（2026-11-12 实测）——**先量再决定是否归为慢场景**，别把 provider 慢当成引擎慢。**已修**：录制器收尾按端口 kill 监听者（`killPortListeners`，
  lsof -ti tcp:<port>），正常退出不再留孤儿；**未修**：被 SIGTERM 强杀的录制仍会漏。
  另：doctor 把 `resume`/`compact` 归为**慢场景**：T2 自动推断默认跳过（`skippedSlow`
  进报告），`--include-slow` 才跑；T1 想快速体检可用 `--exclude-slow` 从默认清单里
  剔掉它们（两个开关互斥）。spawn 超时会被单独标 `timedOut`（区分「引擎失败」与
  「录制太慢被自身预算掐断」）。
- **doctor 的三条噪声政策（opencode 实测得出）**：① 同版本重录（`sameVersion`）的
  结构差异**不阻断**（版本没变，差异来自模型/时序）；② 基线/候选模型不同
  （`modelMismatch`）也不阻断，报告单列「模型不同」；③ 两段式场景（resume/compact）
  的 spawn 预算翻倍，否则会被 doctor 自身超时误杀（本机 resume 单次要 5–10 分钟）。
  这些都在报告里显式成节，读的人能分清「协议漂移」与「重录噪声」。
- **子进程管道会被引擎 daemon 继承，害死 `spawnSync`**：doctor 用 `stdio:'pipe'` 等 recorder，
  而 opencode serve 会 double-fork 并继承父进程的 stdout/stderr —— recorder 已写盘退出、
  spawnSync 却在等「所有写端关闭」，一挂 20+ 分钟。修法：doctor 把 recorder 输出重定向到
  `<output>/_recorder.{stdout,stderr}.log`（`stdio:['ignore',fd,fd]`）再读文件；recorder 侧
  成功路径显式 `process.exit(code)`，不等事件循环排空。
- **`killPortListeners` 必须限定 `lsof -ti tcp:<port> -sTCP:LISTEN`**（2026-11-12
  踩到自杀）：不加 `-sTCP:LISTEN` 时 lsof 会把「连着该端口的客户端」也列出来，而录制器
  自己就是那个客户端 —— 表现为录制刚结束就被 SIGTERM（exit 143，耗时恰好等于收尾时刻）。
- **opencode 的 provider 选择直接影响可测性**：`deepseek/deepseek-flash`（公网
  api.deepseek.com）在本机经常 150s+ 无响应；`kimi/k3.1-pro` 与
  `minimax/MiniMax-M3.1-Flash` 都能 10–20s 内出回合（`wb/*` 指向本地代理，代理没起时
  会立刻报 error 回合）。**2026-11-12 起用户指定统一用 `minimax/MiniMax-M3.1-Flash`**，
  全部 opencode 夹具（11 场景，含 resume/background）已按它重录；doctor 全量
  （`--include-slow`，10 场景）拿到 **REVIEW / blocking=false / ok=true**。
  替换模型时**必须整批重录**：`snapshot.json` 带 `modelId`，混模型会让 doctor 的
  `modelMismatch` 检查失效、也让「同版本重录结构差异」的解释站不住。
  看门狗实现注意：`Promise.race` 里的 `setInterval` 必须在竞速结算后 `clearInterval`，
  否则「录完 N 分钟后它才到点」会把进程杀掉 —— 表现是「写盘成功但退出码 2」的假失败。
- **夹具隐私是门禁，不是人工巡检**：`scripts/engine-fixture-privacy-guard.mjs`
  （`npm run engine:fixture:privacy`，已进 `ci-static` 成对注册）扫 `test/snapshots/**`
  的 `wire.jsonl` / `snapshot.json` / `expected.json`，六类红线零容忍：家目录绝对路径、
  `sk-*`/`AKIA*`/`ghp_*`/`xox?-*`、`Bearer <token>`、PEM 头、邮箱、非回环 IPv4
  （127.0.0.1 / 0.0.0.0 放行 —— 本地服务端口是正常观测）。**不设基线**：隐私泄露没有
  「历史存量」一说。输出只回显 `文件:行号 + 规则 + 掩码`，绝不回显疑似值本身。
  当前 327 个夹具 0 命中；加新场景后不用再靠人肉 grep。
- **运行期采集（`runtime-capture`）可回放、但永不可认证**：`test/snapshot/replay.ts` 的
  `SCENARIO_SOURCES` 现在包含 `runtime-capture`（导出器的「可被读取器解析」承诺由此成立），
  而 `isCertifiableSource()` 仍只认 `recorded`。闭环用例在
  `test/runtimeWireExport.test.ts`（导出 → `readWireFrames`/`readMeta` → 断言不可认证）。
  这条曾经是**假的**：`readMeta()` 的来源枚举没有它，真去读会抛错，而 exporter 单测只
  手工 `JSON.parse` 行 —— 典型的「文档承诺没被实现/没被验证」。报错文案现在从集合派生，
  避免加来源时提示信息又开始骗人。
- **变异要打在断言真正覆盖的分支上**（2026-11-13 实测）：验证 catalog 身份隔离时，
  第一次把「no-identity 回落」改了 → 测试全绿（用例都传显式 identity，覆盖不到）；
  改成「未知身份回落任一目录」→ 2 条立刻红。**变异为绿不等于测试是假的**，先确认
  改的分支是否在断言路径上。
- **过程流契约的两处隐形缺口**（2026-11-13，契约 440）：①「系统行独立」在
  `subagentStream.pushNotice` 里实现，但**没有任何测试**——补断言时注意帧里同一 seq 会重复下发，
  要按 seq 取最后一次才是渲染层视图；②「单独停止成员不打断主回合」只在 RPC 语义上有测试，
  要断言 `cancelSubagent` 之后**没有任何 turn.ended/error 事件**。
  两条都做了变异验证（notice 改成 text / cancelSubagent 入口插 turn.ended → 均红）。
- **「半覆盖」契约可以靠补一条真断言收口**（2026-11-13，契约 325）：展示名双轨本来就有测试，
  只缺「模式附翼中性色」。做法：在现有 `EnginePicker.test` 的附翼用例里断言
  生效胶囊 `classList.contains('text-ink')` 且 **不含** `text-accent`，未生效为
  `text-ink-soft`；变异（给 Segmented 加 `variant="accent"`）立刻红 → 才登记绑定。
  注意 `text-ink` 是 `text-ink-soft` 的子串，必须用 `classList.contains` 而非字符串包含。
- **给引擎补运行期采集走 `createChannel` 接缝**（2026-11-13）：pi/qoder 适配器都已有
  `createChannel?: (options) => Channel` 注入面（脚本录制器早就用它），运行时只需
  `runtimeWire/<engine>Tap.ts` 包一层通道 + SessionManager 条件注入。
  **注意 qoder 的 ACP 回执不走 `onMessage`**（transport 内部 `take(id)` 直接 resolve），
  必须在 `request` 边界补记 `{method,result}`，否则导出里只有出站没有回执。

### 运行期 wire 采集的真机冒烟（需要用户 5 分钟，GUI 操作）

代码侧已就绪（`src/main/engine/runtimeWire/` 7 文件 43 例全绿），但**只能在 GUI 里验收**：

1. **开启**：设置 → 引擎 → 「引擎帧采集（诊断）」（设置键 `engineWireRuntime`，默认关；
   等价 env `CS_WIRE_RUNTIME=1`，两者任一开启即生效）。
2. **跑场景**：**9 家引擎全部可采集**：
   - `dsh`：宿主级 ws tap + **按帧内 sessionId 路由**（`setWireTap` + `sessionRoute`）；
   - `omp / claude / codex / kimi / antigravity / pi / qoder`：process · rpc 通道；
   - `opencode`：SSE 事件流（只录 `ws:in`，与录制器口径一致，HTTP 控制面不录）。
   每家开一个会话完成一个回合即可。
3. **导出**：会话菜单 →「导出对话日志」（IPC `sessionExportLogs`）。运行期帧随 zip 一并带走。
4. **验收判据**：
   - zip 内出现运行期 wire 段，帧数 > 0；
   - 帧里的正文/命令是占位（`<text:length=N>`），不含原文/凭证；
   - 该证据标 `runtime-capture` —— **只作排障证据，不可认证**（`isCertifiableSource === false`）。
5. **失败即上报**：导出里完全没有 wire（先确认开关真的开了）/ 帧数 0 / 出现未脱敏原文。

- **「运行时替换」类行为先看有没有 replace 语义**（2026-11-13，契约 158）：codex 的
  `setGoal` 是 **clear + set**（否则新目标继承旧 tokens/time/createdAt），且替换窗口内必须
  **吞掉引擎的 `thread/goal/cleared`**（否则乐观 GoalBar 闪一帧）。这两点都能直调私有
  `onNotification` + 注入 `rpc` 断言，不需要起真进程。
- **转录层的「单一逻辑回合」靠一条全员断言就能锁**（2026-11-13，契约 150）：
  `buildTranscriptMessages` 产出的**每一条**消息都必须 `turnId === 0`（子代理整段执行归属
  一个逻辑回合），工具条目 `kind` 恒为 `tool_call`（结果就地回填，不改 kind）。
  变异时注意：`turnId: 0` 在文件里有 **4 处**，只改一处测试不会红（那处不在断言路径上）——
  必须全点改才验证得出。
- **「单一真源」类契约可以靠复用守卫加码**（2026-11-13，契约 338）：Plan 闸口
  `planModeSupported(engine, agentPreset)` 已有谓词测试（preset 分档 + 其余引擎回落矩阵），
  但「全链路只许用它」没法靠用例证明 —— 把它加进 `check-reuse` 的 R1 denylist（实现只许在
  `src/shared/`），任何端内再写一份都会被门禁抓住（当前 R1 159 个符号，selftest 18 条违例全命中）。
- **「flaky 测试」先当成真 bug 查**（2026-11-13 accountPool）：那条用例 50% 红，我一度归因为
  「测试用真实时钟」。读到断言后才发现是**生产代码的精度缺陷**：`mtimeMs`（带小数）与
  `Date.now()`（截断整数）直接比大小 → 同毫秒写入的凭据被误判成「刚重新登录」→ 多 spawn 一次
  （正好是这段要防的周期性弹窗）。修法一行：两端 `Math.floor` 对齐精度。判据：
  「拿墙钟与文件时间比大小」的启发式必须**先对齐精度**，否则 50% 概率的假绿/假红会长期潜伏。
- **对称容忍才是对「录制停手时机」的正解**（2026-11-13 补充）：`session/close` 是否入册取决于
  「录制器停手」与「适配器 dispose」的先后，同一套夹具里两种都出现过（basic-turn 没有、background/resume 有）。
  于是对齐 out 帧数必须**两端各剥尾部 close**，而不是单边 `filter` —— 单边会造成新的不对称红。
- **回放脚手架的三个隐藏假设**（2026-11-13 antigravity 回放 12→2）：
  ① 收尾一次性写「回执」会与「dispose 再发一帧」竞态 → 回执必须**可重写**（首写后每帧刷新）；
  ② dispose 期的 `session/close` 不属录制面，别算进 unmatched；
  ③ out 帧数对齐要排除 `session/close`，否则永远多一条。
  修完仍不绿的（`background`/`resume` 各少一条 out）就是**适配器真的少发了帧**，属引擎侧行为变化，
  要么补回、要么重录 —— 别再往脚手架里加容忍。
- **「按实际情况做」先看现场事实，别等答复**（2026-11-13）：用户回「根据实际的情况做」后我核对发现
  ① 对方已录出 `antigravity/background`（新目录 + 新提示词），我留的 `unrecordable` 已成陈旧条目；
  ② 他们的新提示词没命中自检的「后台标记」规则（agy 用 `WaitMsBeforeAsync`，不是 `run_in_background`）；
  ③ 他们的大改把 `typecheck` 卡在一处联合类型不匹配（`callId` 实际可为 undefined）。
  三处都按事实修掉后 `ci-static` 回到 55/55。教训：**别人的 WIP 会留下「陈旧登记 / 失配规则 / 半截类型」三类尾巴**，
  按现场核对而不是按昨天的结论行动。
- **别用「豁免/跳过」机制去吞别人正在补的缺口**（2026-11-13 antigravity/background）：我一度加了
  `WIRE_UNPROBEABLE` 让 doctor 跳过该场景，随后发现并发会话已经**删掉** gaps 里的 unrecordable 条目、
  把它加进 extras、并在适配器里为它铺路 —— 也就是说那是**在途目标**，不是「天生不可录」。
  已整段回退。判据：`gaps.unrecordable` 里还有没有这条 + extras 是否要求 + 适配器近期是否在改它。
- **两条用例互斥时，先判断哪条是「更新的设计决策」**（2026-11-13 转录流尾动词，我踩过）：
  `transcriptCrossEnd.parity`（commit 版）断言「工具全完的流尾组 = Exploring」，而并发会话新写的
  `SubagentTranscript.liveWindow` 断言同一形态 = `Working…`。我第一版去给共享解析器加
  `verbFromCounts` 让**旧**断言变绿 —— 代价是新设计那条直接红。
  正解是**改过期夹具**：进行态要「至少一条在途条目」（不带 `output` 或 `streaming`），
  全完则按设计是 `Working…`。产品代码一行没动。

- **引擎自身的问题：只登记，不改本端，下次升级复查**（用户 2026-11-13 定策）：登记处用认证台账
  已有的 `anomalies[]`（写在对应 engine@version 条目上，措辞必须包含「升级到下一版时复查什么」）。
  `engine-doctor` 会用 `knownAnomaliesFor(ledger, engine, version)` 按「同引擎+版本全等」把清单
  打进报告与 Markdown 的「引擎侧已知异常（等引擎修复，下次升级复查）」一节 —— 下次对接无需凭记忆。
  **不要**为引擎侧症状在本端造补偿逻辑（例如硬造后台事件、猜 task id）；只在能如实标注时降级并写清证据。
- **测试里的 `as unknown as` 有两条正法**（2026-11-13，清零 10 处后 compat guard 转绿）：
  ① **私有成员** → `Reflect.get(obj,'field')` / `Reflect.set(...)` / `Reflect.get(obj,'m').call(obj,…)`；
  ② **结构体桩**（只实现部分成员）→ `as Partial<T> as T`（不产生 `nested-unknown-as` 身份）。
  ③ 同类适配器已有 `AdapterInternals` 类型时直接用 `x.as.xxx = …`，别在用例里现写 cast。
  注意 guard 按 **file + 规范化表达式 sha** 计身份、**拒绝基线净上调**，所以只能改写法不能刷基线。
- **改旁路要按「身份」逐条改，绝不能拿正则扫全文**（2026-11-13 险情）：我一度把
  `(a.adapter as unknown as {sessionID}).sessionID = S` 全文替换成 `a.as.sessionID = S`，
  结果改掉了别人有意保留的 99 处写法（`removed=91`、相关用例直接红）。正解：看 guard 报的那几行
  （file+表达式 sha 的「新身份」），只改那几处；改完 `stock` 应**下降**且该文件用例全绿。
- **`engine-compatibility-guard` 的 engine-tests 基线只允许删除**：`--update-baseline` 对新增身份
  直接拒绝（「已有基线拒绝净上调/新增身份」）。所以「新测试写了 `as unknown as`」只能靠改测试或
  在生产面加测试钩子解决，不能靠刷基线。
- **有的是「引擎事件」，wire 夹具天生表达不了**（2026-11-13 antigravity background）：
  适配器 emit 的 `background.status` 不经 ACP NDJSON，proc tap 录不到；`--settle-after-turn` 能让
  观察者等到这条**内存事件**（录制器断言会过），但落盘 wire 里一帧都没有 → 回放必然只剩普通回合
  （实测 `stopReason: error`，因为回放环境没有可读转录）。这类能力要用 **EngineEvent 级用例**
  （注入通知、断言事件序列）覆盖，别硬造 wire 夹具。
- **`--settle-after-turn <秒>`**：录制器通用开关（默认 0.5s），回合结算后继续观察 N 秒，
  给「后台任务在回合结束后才通知」的引擎留窗口。
- **`antigravity/background` 的定论（有 wire 证据，别再重复猜）**：agy 1.5.8 在 ACP 里把
  daemon/后台 `run_command`（`IsDaemon: true, WaitMsBeforeAsync: 500`）**一律标成 `completed`**，
  既不发 "running as a background task" 文本，也不留 in_progress 卡 → 适配器的
  `promoteOpenExecuteToolsAtTurnEnd` 不触发 → 零 `background.status` → 录制器断言必红。
  不是权限问题（`session/request_permission` 正常应答）、不是额度、不是 agy 挂了（都验过）。
  要覆盖：适配器把 daemon 卡晋升，或录制器给 background 场景加「回合结束后观察窗」。
- **`--idle-timeout` 中止也要落 wire**（本轮补）：原先中止走 `process.exit(2)`，绕过了
  `--keep-wire` 的落盘（它在 `runEngine` 返回之后），于是「0 帧」和「有帧没等够」现场无法区分。
  现在静默中止也写 `wire.failed.jsonl`（header 带 `aborted=idle-timeout` / `frames=N`）。
- **antigravity 的模型是分通道配额的**（2026-11-13 实测）：引擎默认档 `gemini-4-argon-*` 走
  `argon` 通道，周窗常先耗尽（`remainingFraction: 0`），此时 agy 会**把额度公告当正文**回
  `stopReason=end_turn` → 录制器判 `error`（`antigravity-quota-exhausted`）。改用
  `--model-id gemini-3.8-flash-medium` 立即恢复。判断依据看
  `~/.config/CyberSlots/antigravity/{accounts,quota-cache}.json` 的各通道 `remainingFraction`。
- **`antigravity/background` 目前录不出来**（三次尝试：1 次掉额度、2 次挂死 10 分钟无输出）。
  适配器侧其实有 `BackgroundLedger` + `background.status`（agy 1.5.1+ 在命令转后台时不发 ACP
  文本，只在 turn end 由 `promoteOpenExecuteToolsAtTurnEnd` 晋升），所以 n/a 的理由是
  **录制器侧不可复现**，不是能力缺失。再试时优先用「子代理后台任务」而不是 shell 长命令，并留
  `--keep-wire`。
- **体检的探针模型默认取「基线夹具自报的 modelId」**（2026-11-13）：多数引擎默认档走自身
  auth，本机凭据在 provider 配置里 → 不带 `--model-id` 必 401；而基线当年就是那么录成的，用它
  既跑得通又可比（否则还会被 `modelMismatch` 降级成 REVIEW）。实测 opencode 同场景从
  `FAILED(401)` 变 `recorded(结构差异 0)`。报告里要标 `probeModelId` + 来源（flag/baseline）。
  ⚠️ 计算出的新字段**必须逐个透传**到 `runs[]` 与 `scenarios.push`，否则会被逐字段重建静默丢掉 ——
  只有真跑一次看 JSON 才发现。
- **新开关要在 `--help` 里可发现，并加一条自检**（2026-11-13）：第 7 轮给 doctor 接上了
  `--keep-wire` 透传，却忘了 recorder 的 usage 文本里没有它 —— 排障时最需要的开关恰恰最难发现。
  给 tool 的 usage 加开关后，顺手在它的 `--selftest` 里加一条「`--help` 必须列出这几个易忘开关」。
- **状态码别用裸子串匹配**（claude `classifyExit` 的既有缺陷，已记录未改）：`m.includes('401')`
  会把 `line 401:` / `pid 40123` 判成 provider 鉴权失败，污染 `source`（错误卡徽标 + 重试分类）。
  要用词边界 `/\b(401|403|429)\b/`。
- **`turn.ended` 的 `backgroundKind` 是「有才带」**（2026-11-13 pi `piTurnEnd`）：压缩/目标/任务
  回合不带它 → 压缩卡被当普通回合收尾、排队消息滞留；普通回合灵它 → 每次正常回答都被当后台任务结算。
  两向都要有 ★ 用例（普通回合连 `Object.keys` 都不许出现该键）。另注意 `durationMs` 保持
  **键恒在**（值 `undefined`）：IPC 结构化克隆会保留 undefined，改「省略键」会悄悄改掉消费方判据。
- **抽载荷时顺手清死代码**：`...(cond ? {} : {})` 这类空展开是重构残留，落在同一函数里就该一起删
  （本次 pi `finishTurn` 就有一行）。
- **「启发式剥错误正文」要连分片一起测**（2026-11-13 qoder）：provider 错误正文会当成
  `agent_message_chunk` 混进流里，且能与真实回答**同帧**。判据必须双向：① `t.startsWith(p)`
  （整段是错误）；② `p.startsWith(t)`（**这一片可能是错误块开头**，流式分片必需）——
  少了 ② 适配器不缓冲，错误正文直接漏进 transcript。另要钉「以 `[Error]` 开头但不是已知块 →
  原样保留」，以及**把已知取舍写成用例**（真实回答恰好以错误句式开头会被吞），否则后人会当 bug 改坏。
- **体检报告要给出「下一步」，不能只说 FAILED**（2026-11-13）：把失败分类成
  401（凭据/模型未配置 → `--model-id`）/ 403 / 429（限流，**别据此改适配器**）/ 端口占用 /
  网络 / 超时，各给一句可执行解法；**认不出就不编**（返回 undefined，引导看
  `_recorder.stderr.log` + `--keep-wire`）。分类**顺序**有讲究：401 必须先于泛化 network
  （provider 错误体常同时带网关字样），selftest 里要有一条「混合时必须优先归 401」。
- **用量计费判定要双向钉**（2026-11-13 pi `piTurnAccounting`）：① **全零帧不该计**（中止/错误
  帧也发 `message_end`，`usage` 全零，收下就让 `apiCalls` 虚增、均价被摊薄）；② **缓存命中的真调用
  该计**（`input=0 / cacheRead=500`，判定必须用折过缓存的 `breakdown.inputTokens`）。后者的反例
  是「有人简化成 `usage.input > 0`」—— 静默漏计，面板少算钱却看不出错。两条都要有 ★ 用例。
- **`engine-onboarding:guard` 扫的是原始文本，连注释也算**（2026-11-13 自己踩）：新测试里
  只要**注释**出现 `Record<EngineId`，哪怕文件里一个真实注册表都没有，守卫也会报「新增注册面」。
  两条出路：① 改写注释（推荐，若确实没有表）；② 真建了表就 `--update-baseline --reason`。
  更好的做法：**别新增「新引擎必须手工补一行」的表** —— 用元组数组
  `ReadonlyArray<readonly [EngineId, X]>` + 用例逐台对照 `ENGINE_LABELS` 保证完备性，
  既不少引擎强制，也不多一张要人记得同步的表。
- **跑一次真机体检，胜过再抽一层**（2026-11-13）：`engine-doctor --engine opencode` 实测 FAILED，
  但报告只说「1 条 error 事件」—— 原因要手工 `--keep-wire` 翻 wire 才知道是 401。两个已修：
  ① `error` 事件记**标识级摘要**（source/status/标识符形态 code，**绝不带自由文本 message**，
  因为适配器常用「原始 message 兜底 code」，不校验形态就是泄漏通道）；
  ② doctor 透传 `--keep-wire`，失败时留 `wire.failed.jsonl`（成功路径仍不落盘）。
  自查口诀：体检失败却说不出「哪一类失败」，就是体检自身该修。
- **opencode 体检必须先 `--model-id`**：probe 默认档走引擎自身 auth，本机凭据在 provider 配置里，
  不指定已配置模型 → 首回合 401（recorder 注释里早写明，但只有摘要能让人一眼看出）。
- **错误文案的「归属前缀」要按错误码分类**（2026-11-13 qoder）：上游排队 / 额度耗尽本身就是完整
  可读句，套「X 引擎错误：」会让人去重装引擎。把免前缀码做成导出常量集合
  （`QODER_SELF_CONTAINED_CODES`）而不是散落 `||`，并补一条「**只有这些码免前缀**」的反例用例
  （新分类仍套前缀）—— 否则日后有人图省事把 `noPrefix` 写成 `true` 也没人发现。
  另外：`...(x !== undefined ? {x} : {})` 这类透传必须测 **`false` / `0` 也算有值**，
  否则 `!x` 写法会把它们静默吞掉。
- **流自愈的「凑不齐就别拼」要用类型表达**（2026-11-13 pi `piStreamRepair`）：权威全文明示
  「不以已见为前缀时绝不按长度切后缀」（`abc`+`xyz123`→`abc123`）。抽成
  `noop | mismatch(seenLength, authoritativeLength) | tail(tail)` 三态，**mismatch 分支在类型上就没有
  tail 字段**，用例可以断言 `'tail' in r === false`。必测四条「看似能拼」：长度相同改中间一字、
  权威更短、权威为空、仅空白差异（长度相等 ≠ 前缀）。
- **「计数 vs 逐项集合」是附件/配对类代码的高频错**（2026-11-13 pi）：`collectImages` + `attachmentNotes`
  这对方法里，未内联清单必须用**逐项路径差集**，不能用 `inlined.size` 切数组前缀 ——
  `[png, pdf, png]` 会切出后面那张**成功**的图，报成「没内联」。抽纯函数时把这条反例直接写成用例
  （变异 = 换回 slice 即红），比写注释有效。
- **全量红了 N 条时，先逐条溯源再判归属**（2026-11-13）：我一次把 6 条全量红都记成「他会话在途」，
  复核后**两条是自己的**（opencode 台账 sha、omp/compact 的 extras 漏登记）。判据：`git diff --stat`
  看夹具/能力表是谁动的 + 逐台跑 sha 比对函数（别用整表重生成）。凡「范围守则里写着要更新某三条守卫样本」
  的任务，红在哪条守卫就该先怀疑自己。
- **认证台账刷新不要用 `--generate --write`**：它会**重探在线引擎版本**并 promote，把「证据 sha 同步」
  偷换成「重新认证」（实测把 antigravity 1.5.5 抬成 1.5.8、旧条目翻 superseded）。要只同步 sha 就
  **只替换那条 `evidenceSha256`**；盖章前先跑该引擎的回放测试（15/15 绿=夹具与适配器自洽）+ 看 diff 语义。
- **tap 写好了不等于挂上了**（2026-11-13）：`runtimeWire/*Tap.test.ts` 只证明「包一层能落帧」，
  证明不了 `SessionManager` 挂了 9 台。补一条**接线守卫**（逐台写死注入形态 + 每处必须就近
  `runtimeWire ?` 门控），漏挂一台即红。真机冒烟要人操作，守卫是唯一自动检测路径。
  注意门控形状可能被并发会话重构（多变量 → 单一 `runtimeWire`），守卫要按「注入形态 + 就近窗口」
  判定，别绑定变量名。
- **抽取后「未使用局部变量」会立刻把 lint 打红**（2026-11-13 qoder）：把 `title`/`keepExisting`
  的推导搬进纯函数后，原处的局部变量与类型导入就空了 —— 抽取收尾必须跑一次 `npx oxlint <file>`，
  别等 `npm run lint` 的基线外新增来提醒。
- **「过程型」契约里有一半其实能机械化**（2026-11-13，486/487）：别急着判「只能 code review」——
  - 486「新增能力不得平铺进主接口」→ **接口可选面冻结清单**：AST 取 `EngineAdapter` 的
    `foo?(` / `readonly foo?:` 成员，与冻结清单比对，**只减不增**（多→提示建 facet，少→提示同步清单）。
    再加一条「facet 不得 `extends EngineAdapter`」（否则等于换名平铺）。
  - 487「先文档化归属、后拆类型」→ **归属登记表**：AST 取 `EngineEvent` 联合变体（正则啃多行
    成员会漏，实测只抓 9/51），逐个登记 `engine|host|product`，**未登记即红**=强制先做归属决策；
    并反向断言「仍是单一联合」，防止有人提前拆形状却不迁消费点。
  剩下真正不可机械化的（如 447 引擎退役：共享件先迁、僵尸导出、迁移幂等）要如实留债，
  别拿「每个 EngineId 都有矩阵行」这类别处已有的断言来凑。
- **两种「测试写得像真的、其实是绿的」陷阱**（2026-11-13 各踩一次）：
  1. **同一事件里两个 handler 都按旧 state 算，最终值不变** —— 契约 319 的「点开关双击翻回」：
     `Toggle.onClick` 与整行 `onClick` 在同一事件里都算 `!worktreeOn`，写的是同一个值，所以
     「最终值」断言对删掉 `stopPropagation` 完全不敏感。可观测的是**写了几次** →
     spy `Storage.prototype.setItem` 断言恰好 1 次（删掉 stopPropagation → 2 次 → 红）。
  2. **裸词被注释蒙混** —— 契约 133 断言 `relay.js` 只认 `ESRCH` 才退出：`toMatch(/ESRCH/)`
     在注释「// ESRCH = 进程不存在」里也命中，删掉代码判据仍绿。改成
     `/err\.code\s*===\s*['"]ESRCH['"]/`（带比较形态）才真红。
  通则：**源码断言必须匹配「代码形态」而不是词**；行为断言必须挑一个**实现改坏就会变**的量
  （次数 / 顺序 / 调用参数），别挑「两个 bug 互相抵消后仍然成立」的量。
- **双端契约要两半都搜**（2026-11-13，契约 169 补桌面半）：移动端早就有
  `MessageBubble.sentAsGoal.test.tsx`，桌面却只有可用性判据 —— 指示条挪位/改对齐都不会红。
  补断言的判据写法：找「带 `justify-end` 且含文案」的那一行，再断言它**是气泡容器的最后一个
  子元素**（= 渲染在正文下方），比只看 class 更贴身。变异（`justify-end` → `justify-start`）必红。
- **给 SessionManager 换宿主桩不要改构造实参**（2026-11-13）：`engine-compat` 的旁路棘轮按
  **源码里的断言文本**计数，把 `{ ensure: … } as never` 改成带 spread 的版本会被判「新增旁路」。
  用 `Object.defineProperty(sm, 'dshHost', { value: stub, configurable: true })` 覆盖只读私有字段，
  零类型断言、零棘轮噪音。
- **契约 345 的两个必测点**：① `transcriptDir` 缺席 ≠ 数据不存在（dsh 走官方
  `session/follow` 子代理地址，且**显式抬窗**到 500 —— 服务端缺省 50 会丢首条派发任务书）；
  ② 服务端 `hasMore` 必须翻成 `tooLarge` 透传到 UI，归一化时丢掉就是静默错误。
  两处都能用 dshHost 桩断言（第 5 参 = 抬窗条数；`hasMore:true` → `tooLarge`）。
- **「长尾契约」常常已经有人测过，只是没搜对关键词**（2026-11-13）：
  364 的锚点是 `OmpAdapter.subagent.test.ts` 的 `{ text: 'ls -la', toolKind: 'execute' }`
  与 `subagentStream.test.ts` 的「tool_result 按 toolCallId 配对」；
  418 的锚点是 `ClaudeAdapter.existingFeatures.test.ts` 的 ⑨（reset id 不作 resume 锚点）
  与 ②（撤回不回 control_response）。搜**断言里的值**（命令原文、reset id）比搜契约标题有效。
- **生命周期用表驱动测试覆盖所有 stopReason**（2026-11-13）：对
  `end_turn / cancelled / max_tokens / max_turn_requests / refusal / 未知值` 逐行断言
  「恰好一条 turn.ended（终态符合预期）+ 恰好一条 idle 且为回合最后一帧 + idle 之后无帧」。
  统计时必须**只看本回合窗口**（从 `turn.started` 起）—— start 阶段也会发一次 idle，
  全局计数会误判。变异（把 refusal 映射成正常结束）→ 该行立刻红。
- **计时器型状态机也要抽成对象**（P3 第十八刀，2026-11-13）：antigravity 的「自起接续回合
  静默窗口」原本是适配器里的一个 `setTimeout` 字段 + 两段方法。抽成 `SelfResumedQuiet`
  （`arm(stillWaiting, onQuiet)` / `clear()` / `pending`，计时器工厂可注入）后能精确测三件事：
  到点重计、clear 后旧回调不再生效、重复 arm 只保留一个在飞。
  变异（删掉重计分支）→ 用例红。适配器只留「哪些挂账算还没安静」的判定。
- **收尾顺序可以抽成「可注入编排」**（P3 第十七刀，2026-11-13）：`finishTurn` 的最后五步
  （`cancelPending → emitUsageUpdate → [error] → turn.ended → idle`）抽成
  `finishAntigravityTurn(input, deps)`，适配器只做状态清理再委托。四条单测分别钉住
  有错/无错的精确顺序、idle 必为最后一帧、清理回调只调一次；AG 全套 251 例绿。
  **约定**：调用方先切换状态（turnActive/error/usage 快照）再调用编排 —— 这样所有
  「状态已变」的副作用都早于任何广播。
- **收尾事件的顺序也要先用测试锁死**（2026-11-13）：`finishTurn` 的顺序契约是
  `usage.update → error → turn.ended → session.status(idle)`，且 **idle 之后不得再有任何帧**
  （终态后再发帧 = 渲染层二次收尾）。在搬状态机之前先用一条顺序测试把它钉住：
  变异（把 turn.ended 提到 error 之前）立刻红（`expected 14 to be less than 13`）。
- **回合终态载荷也要纯化**（P3 第十六刀，2026-11-13）：`finishTurn` 里两个事件的形状
  （`error` 的 `code` 回落 message/transient/quota；`turn.ended` 的自起接续只在 `background`
  时带 `backgroundKind:'task'`；配额双透传；`durationMs` 键在但值为 undefined、usage 无值时
  整键不出现）抽成 `buildAntigravityTurnEnd`，4 条单测；回放 28 例绿。
  事件**顺序**（cancelPending → usage 广播 → error → turn.ended → idle）仍留适配器。
### antigravity 旁路模块索引（接入新引擎时照这个骨架拆）

| 模块 | 直接单测 | 负责什么（一句话） |
|---|---|---|
| `antigravityStopPolicy` | ✓ | 停止原因顺序：配额伪装 > 终止通知 > 正常结束 |
| `antigravityToolPatch` | ✓ | ACP `tool_call{,_update}` → 工具卡补丁 |
| `antigravityElicitation` | ✓ | 表单逐问出卡载荷 + 整单回包答案 |
| `antigravitySessionState` | ✓ | `session/new|load` → 模型/模式/plan 投影 |
| `antigravitySessionInput` | ✓ | `session/new` 入参 + prompt ContentBlock |
| `antigravityPromptUsage` | ✓ | 回合用量/上下文占用（逐回合，不差分） |
| `antigravityTurnEnd` | ✓ | 回合终态载荷（error / turn.ended 形状与配额透传） |
| `antigravityTurnFinish` | ✓ | 收尾顺序编排（cancel → usage → error → ended → idle） |
| `antigravitySelfResumedQuiet` | ✓ | 自起接续回合的静默窗口计时器（重计/清除） |
| `antigravityAcp` | ✓ | 工具种类/正文映射、历史对账、模型基名归一 |
| `antigravityCatalog` | ✓ | 目录缓存身份隔离（按 CLI identity 分键） |
| `antigravityTurnError` / `antigravityQuota` / `antigravityFailure` | ✓ | 错误分类 / 配额识别 / 失败日志解析 |
| `antigravityProtocol` | ✓ | 协议字段解析（`str`/`num`/initialize 等） |
| `antigravityToolViews` | ✓ | 工具卡视图/子代理视图映射 |
| `antigravityRecovery` / `antigravitySessionRecovery` | ✓ / — | 恢复器（会话级无直接单测，靠适配器与场景覆盖） |
| `AntigravityAdapter` | ✓ | 编排：回合生命周期、事件发射、重连 |
| `AntigravityAcpProcess` / `resolveAntigravity` / `accountLogin` / `accountPool` / `accountEnvironment` / `antigravityHeadless` | ✓ | 进程/凭据/账号/无头能力（与协议面解耦） |

**契约编号查询**：本表只写职责，具体契约（编号 + 正文）在 `docs/agents/engine.md` 按关键词搜
（如「停止原因」「工具卡」「目录型」）。新引擎的旁路模块建议同款命名：`<engine><领域>.ts` +
同名 `.test.ts`，**每个模块都必须有自己的单测**（否则只能靠回放间接覆盖，改坏时定位慢）。

- **ACP 引擎的回合用量归一也是纯函数**（P3 第十五刀，2026-11-13 antigravity）：
  `PromptResponse.usage.inputTokens` 是**逐回合**上下文占用（同进程三轮 7009→12153→12235），
  每轮整份取用、**绝不做累计差分**；`apiCalls = 1 + 去重工具调用数` 且标 `apiCallsEstimated`
  （agy 不报调用次数）。抽成 `buildPromptTurnUsage` 后 4 条单测钉住；回放 253 例绿。
  注意共享归一语义：缓存桶并入**计费上行**，`cachedInputTokens` 仍单列。
- **pi/compact 与 omp 不同：阈值看「多轮历史」而非单轮上下文**（2026-11-13 实测）：
  单轮 70k / 120k token（335KB / 526KB 提示词）仍回「会话内容太少，无需压缩」——
  它要的是**多轮累积的可压缩对话**，而录制器只跑单轮 prompt。故 pi/compact 保持
  `unrecordable`，但理由从「短历史 noop」升级为上面这条可复现结论。
- **omp/compact 其实可录（2026-11-13 纠正旧结论）**：旧 n/a 的理由是「短历史 noop、加长到 800 句
  仍 noop」——真因是 **800 句只有 ~1-2 万 token**，而压缩阈值看**上下文占用**。用
  `--prompt-file` 喂 ~7 万 token 历史即可录成（335KB 提示词走 argv 会 `argument list too long`，
  Linux 单参数上限 128KB）。生成：`python3 -c "print(('alpha bravo … ' * 4600) + '请只回复 OK')" > /tmp/filler.txt`。
  回放侧要给 omp 驱动加 `compactEvents`（压缩事件必须在 `compact` 回执之后回放，否则压缩卡
  抢在第一段回合里被 turn.ended 误结），断言「压缩卡 in_progress→completed + 回合 background 收尾」。
- **全量里的随机假红先查 afterEach 清理，别急着改断言**（2026-11-13）：`turnClock` 用例
  ~20% 失败，报的是断言行，真因是 `afterEach` 的 `rmSync(tmpdir, {recursive, force})` 撞上
  SessionManager 的**异步落盘/日志仍在飞** → `ENOTEMPTY`。修法：
  `rmSync(..., { maxRetries: 10, retryDelay: 50 })`（Node 内置重试，不改断言、不弱化语义）。
  连跑 20 次 0 失败（修前 3/15 失败）。
- **审批卡载荷的「缺省 body 必须是 undefined」**（2026-11-12）：opencode v2 的权限请求把
  `action` 与 `resources[]` 分开下发，抽成 `buildPermissionAskedEvent` 时注意缺 resources
  要留 `body: undefined`（空串会被渲染层当成「有正文但为空」而撑行）；选项固定三档
  （`allow_once` / `allow_always` / `reject_once`），kind 决定渲染分流。
- **表单字段解析的「value 才是 optionId」**（2026-11-12）：opencode 的 `form.fields[]`
  解析可抽成 `parseFormFields` —— 服务端 `validateField` 的白名单是 **`value`**，
  用 label 提交会命中 `Invalid option for form option`；`label` 缺省回落 `value`；
  只有 `type==='multiselect'` 才多选；`required` 只认显式 `true`。
- **opencode 多问表单与附件分流也值得抽**（P3 第十一/十二刀，2026-11-12）：
  `formStepOptions`（选项一律 `allow_once` + 末尾 `skip(reject_once)` —— 缺它没有整单放弃入口，
  kind 写错会让「跳过」变成一行假答案）、`buildFormAnswer`（自由文本独占、显式跳过=整键缺席、
  多选拷贝数组）、`splitOpencodeAttachments`（图片/文本/PDF 走 files，其余只作 pathNotes）。
  11 条单测 + opencode 331 例绿；适配器 3753 → 3712 行；arch-budget 三项继续下降。
- **opencode 的 resume 水位扫描也可抽**（P3 第十刀，2026-11-12）：`backfillContextUsage`
  的判定（遇 **completed 压缩即停**、非 completed 不停车、零输出 assistant 跳过继续找更旧、
  只吃 message 行的 `tokens`）→ `pickResumeContextUsage`。事故锚点：`GET /api/session` 的
  `.data.tokens` 是会话累计计费量（45.15M/1M 窗口事故），**严禁**回落该字段。5 条单测 +
  opencode 回放 166 例绿；适配器 3753 → 3742 行，arch-budget 三项下降。
- **pi 的启动参数/开卡正文也可抽**（P3 第九刀，2026-11-12）：`buildPiLaunchArgs`
  （**resume 优先于 fork**、思考档缺省 `max`、system-prompt 传原文）、`piMessageModelSlug`
  （缺 provider/model 任一半回落会话模型，不许拼 `provider/`）、`piToolStartContent`
  （edit 优先 diff `args.edits[]` 三件套，其次写入内容 + path，不全就不给正文）。
  10 条单测 + pi 回放 117 例绿；适配器 1845 → 1833 行，arch-budget 三项下降并剪除越界行。
- **pi 的扩展 UI 请求也有纯载荷段**（P3 第八刀，2026-11-12）：`confirm/select/input/editor`
  四种提问型请求的**选项合成 + permission.request 载荷**可抽成 `buildPiUiCard` ——
  其中 `input/editor` **绝不能**合成「提交」按钮（空输入会把字面量 `submit` 回喂引擎）。
  计时器/pending/看门狗暂停留在适配器（有状态）。5 条单测 + pi 回放 107 例绿（等价），
  适配器 1865 → 1845 行。
- **纯逻辑抽取范式可跨引擎复用**（P3 第二家：qoder，2026-11-12）：同一套「把适配器的
  `applySessionState` / mode↔权限映射 / configOptions 解析搬到旁路模块 + 单测 + 回放 expected
  不变作等价」在 qoder 上再做一遍：`qoderSessionState.ts`（9 条单测）、适配器 1676 → 1599 行。
  抽取时注意**缺省语义**：响应不带 `models`/`modes` 块必须**沿用旧值**（不是清空），
  否则 resume 进计划态会显示成非计划；这类「缺失 ≠ 空」是抽纯函数时最容易改坏的地方。
- **判断「有没有测试」不能只 grep 一端**（2026-11-12 教训）：契约 241 我先判「只有半条测试」，
  实际 `mobile SubagentTranscript.test.tsx` 早有双向断言 —— 我只搜了 `showBackToBottom`
  （prop 名只存在于移动端）和 renderer 目录。正确姿势：**桌面 + mobile 两端都搜**，且用
  **语义关键词**（「回到底部」「回执行」）而不是 prop/类名。
- **G7 有明确终点，不要为清零而假绑**：引擎契约总账 **112 条 / 100 有真值绑定 / 12 冻结债务**
  （基线文件 `scripts/engine-contract-binding-baseline.json`）。
  剩余 12 条（`29/69/79/133/143/169/263/319/345/447/486/487`）：其中 `447/486/487` 属纯过程型评审纪律，无可执行真值；其余 9 条待补可执行用例并做变异验证。
  债务基线冻结在 12：**新引擎/新契约不得抬高这个数**，但也不要为了数字好看去凑。
- **P3 抽取后必须跑一次全量**（不是只跑定向）：两个守卫会因「代码搬家」变红，且都是真问题 ——
  ① `engineCapabilityEmitParity`：证据按**文件**读取（`ADAPTER_SRC` + `EVIDENCE_EXTRA_FILES`），
  判据/发射点抽到旁路模块后必须把新模块加进 `EVIDENCE_EXTRA_FILES`（否则「已接线」被误报成缺席）；
  ② `turnRetry.engineCodes`：错误码靠 `code: '<id>'` **字面量**扫描，写成
  `code: cond ? 'x' : y` 会让该码从冻结表消失，触发「表里残留」假红 —— 字面量要写回
  `code: 'x'` 形态（或把码搬到旁路模块）。
  **顺带**：这两个守卫的「变异点字符串」也会随搬家失效（替换落空 → 用例恒绿），
  必须同步改成新代码里的真实片段。
- **绑定前先确认测试断言的是同一条语义**（2026-11-12 实操）：这一批里
  `shellCommand.test.ts` 同时有「包装命令 → 命令体」与 `stripEchoedCommand` 两个 describe，
  只有后者对应契约 244；`TurnParts.taskCard.test.tsx` 的 `pb-2.5` 用例对应 266，
  而三态微标对应 212（同一个文件服务多条契约是正常的，但**必须逐条对上 describe**）。
- **覆盖总表的两档严格模式要实跑确认**（2026-11-12）：
  `--check --fail-on-blocked` 现在 **exit 0**（环境阻塞已清零：qoder 登录后 7 场景、
  opencode 13、pi 6）；`--check --fail-on-legacy` 仍 **exit 1**（legacy=4：codex 三条旧
  协议参照 + opencode todowrite）—— 这是「只回放、不认证」的已知存量，不是欠账。
- **T2 体检的「慢场景跳过」要用真夹具验证一次**（2026-11-12）：qoder 有了 resume 夹具后，
  自动推断会跳过 resume（`skippedSlow:['resume']`）但其余 6 场景照跑 —— doctor 输出
  `scenarioSource=recorded-fixtures`、`verdict=REVIEW`、`blocking=false`、`ok=true`。
  这条同时验证了「新增夹具会改变推断集合」，改 doctor 自检时要跟同一口径。
- **`engine-doctor --promote` 的干跑已实证**（2026-11-12）：对已有夹具跑
  `--promote`（不带 `--write`）会**先算候选 vs 基线的结构差异**，非空时报告
  「晋级被结构变化阻断（未审阅）」并列出归档版本/路径，**不写盘**。这正是
  「检测层看得见漂移、晋级层不许闭眼盖章」的执行点。
- **会话入参也值得抽**（P3 第六刀，2026-11-12 antigravity）：`session/new|load` 的公共参数
  （`_meta.systemPrompt` **只在**「初始化 prompt + 非空白 systemPrompt」时出现，多写会让
  引擎把首轮当带附加指令）与 `prompt` 的 ContentBlock 构造（图片内联 / 非图片降级
  `resource_link` / **空内容必须抛错**）抽成 `buildSessionParams` + `buildPromptBlocks`
  （图片读取以参数注入，单测可精确控制「压得下 / 压不下」两分支）。
- **会话状态投影里有两套「模型列表」口径，别混**（P3 第五刀，2026-11-12 antigravity）：
  `configOptions.model` 的枚举值是**基名列表**（权威）；`models.availableModels` 是
  「基名 × 思考深度」的**展示矩阵**，只在枚举缺失时回落，且要 `antigravityCanonicalModelId`
  归一去重（后缀形如 `-low|-medium|-high`）。plan 是**粘性**的：只置真、不因当前模式
  不是 plan 而回落。抽成 `resolveSessionState` 后 6 条单测钉住；回放 expected 不变即等价。
- **逐问出卡的载荷也能抽成纯函数**（P3 第四刀，2026-11-12 antigravity）：
  `buildElicitationStep({flowId, form, index, turnId})` 返回 `exhausted` 或一张卡的
  `requestId/options/event`（多字段才带 `(n/N)`、`canBack` 从第二问起、`skip` 永远追加、
  body 由「表单说明 + 字段说明」拼、`prefill` 只在声明时下发）；registry 入账与
  `session.status` 广播留在适配器。5 条单测钉住；回放 expected 不变即等价。
- **工具卡补丁构造也能抽成纯函数**（P3 第三刀，2026-11-12 antigravity）：ACP 的
  `tool_call{,_update}` → 补丁的映射（status 缺省语义 / 标题回落 toolCallId /
  计划正文只认 `rawInput.plan|planText` / `locations` 只取显式下发 / 子代理视图仅
  `kind==='task'` 才请求）搬进 `antigravityToolPatch.ts`，8 条单测直接钉住；
  回放 expected 不变即等价性证明。**注意**：ACP 没有 `canceled`（只有 pending/
  in_progress/completed/failed），未识别状态按「不声明」处理，别让非法值进状态机。
- **回合停止原因判定必须可单测**（P3 抽取范式，2026-11-12 antigravity）：这段
  `switch (response.stopReason)` 有三条**顺序敏感**语义 —— ①配额通知伪装成 `end_turn`
  时必须先判 quota（否则用户拿到「成功」而实际被截断）②终止通知次之（要读失败日志定性）
  ③非 `end_turn` 不看这两个探针（否则取消/上限会被误判成配额）。抽成纯函数
  `decidePromptStop` 后 7 条分支测试直接钉住顺序；变异验证（把 quota/terminal 调序）
  立刻 1 红。适配器只保留副作用，回放 expected 不变即等价性证明。
- **`shell-error` 的失败判据必须看「终态卡」，且按 `toolCallId` 归组**（2026-11-12 修）：
  ①旧实现 `find()` 取第一张卡（开卡 in_progress）→ 断言恒真，agy/opencode/qoder 的
  「失败」夹具全是假绿；②改成取最后一张后 claude 又假红 —— 因为 claude 的终态是**补丁**
  （只带 `status`/`content`，没有 `toolKind`/`toolName`），按名字筛卡会把失败卡漏掉。
  正确做法：先按「开卡帧认出的壳」收集 `toolCallId`，再取这些 id 的**最后一条**卡判终态。
- **qoder 的 resume 走 `session/load`（2026-11-12 补录）**：第二段必须断言
  「**有** `session/load`、**没有** `session/new`」，且不得出现
  `session.meta{resumeDowngraded:true}`（那是续接失败降级成新建）。回放要按
  `snapshot.phases` 切第二段，并把第一段 `session/new` 回执里的 sessionId 作为
  `resumeSessionId` 传进适配器 —— 否则第二段的帧会被 `if (params.sessionId !== this.sessionId)`
  全部丢弃（表现为「回放几乎没事件」）。回放器为此多了个诊断输出：出站方法序列
  （`calls`），断言 `session/load` 就靠它。
- **pi 没有子代理卡通道**（`PiAdapter` 全文件 0 处 subagent 引用）：实测点名 `task/subagent`
  也不出卡，`pi/subagent` 登记 `unrecordable`（是**适配器未接**，不是引擎不可能）。
- **compact 的驱动方式按引擎分三种**（2026-11-12 补 opencode）：① claude 是**真实回合**
  （`/compact`，会多一次 `turn.ended`）；② codex/kimi 是「发起后台压缩回合 / 接口调用」；
  ③ **opencode 是异步 Inbox 项**（HTTP 立即受理，收尾走 `session.compaction.*`，没有第二个
  本地回合）。录制器因此要在 opencode 分支也调 `runCompactPhase`（等不到 turn.ended 无妨，
  30s 超时返回 false），断言看「压缩卡成对」而不是回合数。pi 没有 `BackgroundLedger`
  接线（只有 `stopReason:background` 的回合语义）→ `pi/background` 登记 `unrecordable`。
- **不是所有引擎都把「命令非零退出」映射到状态机**（实测四家）：antigravity / qoder
  的 `tool_call.status` 对失败命令回 `completed`，opencode 只有 `session.tool.success`，
  dsh 的 `tool/result{isError:false}`、pi 的 `tool_execution_end{isError:false}` ——
  错误只在正文（脱敏后不可判）。五家都登记在
  录制器的 `STATUSLESS_FAILURE_ENGINES`：`shell-error` 只证明「失败命令不打断回合、
  卡片照样收口」，**不能**证明「卡面显示失败」。opencode / qoder / pi 登记 `unrecordable`
  （T2 不要求）；antigravity / dsh 是 T1 必需格，保留弱证据（agy 回放里显式钉住
  「终态语义是 completed」）。
  **能映射失败的四家（claude / codex / kimi / omp）必须走强判据**：终态卡是
  `failed`/`canceled`，否则录制直接红。2026-11-12 用新判据重录 claude（592 帧）与
  kimi（255 帧）均通过 —— 强判据不会误伤合法引擎。
- **录制器有静默看门狗**：`--idle-timeout <秒>`（默认 240）——超过该时长没有任何协议帧
  即中止录制、先按端口清理引擎服务再硬退出（信息明确，不会只剩 143）。**局限**：
  opencode 挂起时仍会持续发心跳/轮询帧，看门狗对它是「哑的」（实测 120s 超时仍未触发），
  这种情况只能用外层 `timeout` + `--model-id` 排查 provider。
- **回放期望绝不能编码墙钟**：`durationMs` 是两次 `Date.now()` 之差，1ms 抖动就让
  `opencode/resume` 假红（本机实测 3/5 次失败）。`replay.ts` 的 `stableStringify` 现在
  对 `durationMs` 归零（键与类型仍保留，删除/改名照样红）；pi 的回放直接 `toEqual`
  事件数组、不走 `stableStringify`，所以它仍在自己的归一化里归零 —— 这条差异别「统一」
  掉，否则 pi 会整片假红。
- **结构对比必须剔除「动态位 / 传输层 / 模型行为可选帧」**：opencode 实测同版本重录会被
  判成 BLOCKING —— 本地端口每次不同、`/api/session/<id>` 每次不同、推理帧有没有取决于
  模型这一轮行为。`engine-wire-diff` 现在把端口/会话 id/UUID 归一（label 层面），并支持
  `ignoreChannels: ['http']`（传输层不参与结构比较）与 `noiseLabels`（按引擎声明可选帧）；
  doctor 对 opencode 用 `DIFF_NOISE_LABELS`（reasoning.* / renamed）后，同版本重录从
  BLOCKING 降为 REVIEW（structural=0，仅剩值变化）。
- **doctor 现在也能体检 T2 引擎**：`DOCTOR_T2_ENGINES = [pi, opencode, qoder]`；
  不给 `--scenarios` 时**按现场已 recorded 的夹具自动推断**（`recordedScenariosFor`），
  一个夹具都没有的引擎（如 qoder）直接拒绝并提示先录一轮 —— T2 不承担 T1 的 10 场景
  默认要求，也不会被混进 T1 常备名单。报告新增 `scenarioSource`（explicit /
  t1-defaults / recorded-fixtures），读报告即可复核体检范围。另：`--json` 时进度行
  走 stderr，stdout 只有 JSON（否则 `--json > out.json` 会解析失败）。Pi 1.5.2 实测：`--engine pi --scenarios basic-turn
  --candidate <pi bin 目录>` 能录、能出结构差异报告。此外覆盖盘面现在**同时写进
  report.json / report.md**（以前只在 stdout）。
- **pi 已接入并真机重录（首个 T2 引擎）**：`PiAdapterOptions.createChannel` + `onFrame`
  是现成接缝；录制器加了 `pi` 分支（入站 `onFrame` 记 rpc:in、出站 write/request 记
  rpc:out），两个必填项：`sessionDir`（用隔离临时目录）与 `PI_NODE`（pi 要系统 Node
  ≥22.19，用官方逃生门指向当前运行时）。（注：并发会话在途修改 `QoderAdapter.ts` 等共享文件时不要跨会话踩线。）**夹具形态**：recorder 写信封
  `{channel,direction,payload}`，`piSnapshot.replay.test.ts` 已改成两种形态都吃（只回放
  `direction==='in'`）；normalizer 用 `pi.replayEvents`。pi 1.5.2 已进
  `ENGINE_CERTIFIED_VERSIONS`（probe 证据与认证必须同批）。注意：**T2 引擎不能进
  extras**（矩阵门禁会红），所以 pi 记 `extra` 而不是 `covered`。已录六场景
  （basic-turn / edit / shell / cancel / steer / resume，均 1.5.2；cancel 要在
  `CANCEL_STATES` 注册 `pi: ['cancelled']`，否则录制器直接拒绝；resume 的续接目标是
  **会话文件绝对路径**，正好等于 start() 返回的 engineSessionId，默认 optionFor 即可，
  回放侧按 `snapshot.phases` 切第二段）。**pi 没有 plan 通道**（适配器直接报
  「Pi 核心没有计划模式」）；**approval 也走不到**（permission 请求不触发）。**question 录不出来**：pi 的提问走
  `extension_ui_request`（confirm/select/input/editor），提示词点名 `ask_user` 也不会触发，
  模型直接文字作答 —— 别在这上面反复试，等能稳定触发 extension_ui 的提示词再说。补充：pi 的提问工具名是 **`ask`**（不是
  `ask_user`），但即使提示词点名 `ask` 并写成硬性要求，模型也不调用（wire 里连
  `tool_execution_start` 都没有）—— 该工具在非交互录制模式下大概率不可见。
- **qoder 已接入并真机录制 7 场景（1.1.86，2026-11-12 登录后）**：
  `basic-turn / edit / shell / cancel / subagent / resume / approval`，`--model-id wb/deepseek-flash`（`extra: 7, n/a: 4`）。
  接缝是 `QoderAdapterOptions.createChannel`：录制器包一层记
  `request/notify/respond/respondError`（出站）与 `onMessage`（入站）。
  **三个必须记住的坑**：
  ① **回执不经过 `onMessage`** —— `QoderTransport` 在 `take(id)` 里就把响应 resolve 了，
  所以原始回执 id 不在夹具里；录制器只能在 `channel.request()` 边界记 `{method, result}`，
  回放按 **method 队列** 配对（`test/snapshot/qoder.replay.test.ts` 的 responder）。
  ② **协议枚举必须保真**：`jsonrpc`（常量 `'2.0'`）与 `sessionUpdate`
  （`agent_message_chunk` / `tool_call` / …）脱敏成 `<text:length=N>` 后回放认不出帧类型，
  已加进 qoder 的 `preserveKeys`。
  ③ **qoder 的取消 API 是 `cancel()`**（不是 `abort()`）。
  回放复用 `FakeQoderChannel`，但**必须由 `createChannel(options)` 现造**并把
  `options.onMessage` 接给假通道 —— 第一版自己 new 了一个空 onMessage 的通道，
  5 个场景全都只收到启动投影（推帧推给空气）。
  **录不出的四家**（有实测依据，别反复试）：`plan`（ACP 模式清单没有 plan 档，适配器直接
  报「Qoder 会话模式清单没有 plan 档」）、`question`（录制里没有 `isQuestion:true` 的
  permission.request）、`steer`（适配器没有 steer 通道）、`shell-error`（statusless 引擎工具收口不报 `failed`）。
  早年那次「qoder 录出 43 帧」是**误落到 omp 分支**的假证据（分支插错位置）；
  现在 `grep "engine === 'qoder'"` 有落点、帧里带 `session/update` 才算数。
- **覆盖总表已进 CI 静态 lane**：`engine-scenario-coverage:check`（`--check --fail-on-drift`：
  表必须与磁盘一致 + 漂移为 0）与 `engine-scenario-coverage:selftest`（临时夹具树证明
  状态判定、n/a 优先次序、过期检测都成立）成对注册在 `scripts/run-gates.mjs` 的 ci-static。
  `--fail-on-legacy` 没进 CI（当前 legacy=4），需要零容忍时可手工跑；发布前另用
  `--check --fail-on-blocked`（环境阻塞未清零即红，输出带 unblock 检查单）。
  **n/a 与 blocked 行自带 `reason`**（读表即可知道为什么录不了，不必翻 gaps JSON）；
  blocked 行还带 `unblock` **解锁检查单**（可照抄的命令，测试要求必须含 `node scripts/`；
  n/a 是机制不可录，不许有 unblock）。`coverageSummary()` 已抽到
  `engine-scenario-coverage.mjs` 供 doctor / candidate-eval 共用，两份报告的 markdown
  都会渲染「未覆盖·blocked（含解锁第一行）/ 未覆盖·n/a（只给原因）」。
  覆盖表还支持 `blocked`（环境阻塞：缺凭据/缺 CLI）—— 与 `n/a`（机制上不可能）、
  `legacy`（只有旧夹具）区分开；当前**环境阻塞已清零**（`opencode` 切换已配置模型后已全量录完并记入 `extra: 13`）。若出现阻塞格，须登记 `environmentBlocked`（有 `recorded` 夹具就不许再挂 `blocked`）。
- **覆盖表带 per-engine 小计与严格档**：`summary.byEngine[engine] = {covered, legacy, n/a,
  extra, total}`（当前 T2 三家均记在 `extra`：opencode 13 / pi 6 / qoder 7，共 `covered=79 / extra=30 / legacy=4 / n/a=15`）。CI 可选严格档：`--check --fail-on-drift`（**unregisteredDrift=0** 即通过）、`--check --fail-on-legacy`（有 legacy 夹具即退出 1）。
- **legacy 夹具要逐格解释**：覆盖表里 `legacy` 状态的 **4 格**（codex 旧 onNotification
  三件套 + `opencode/todowrite`）不是「懒得重录」，而是当前录制器**产不出**
  那种帧（旧协议通道 / 实验特性依赖）。`engine-scenario-gaps.json` 的
  `legacyAccepted` 逐格写理由（≥30 字），`test/engineScenarioLegacy.test.ts` 守：
  灰格必须有登记、登记必须仍对应 legacy 夹具（重录取代后要删）、不许重复。（`pi` 六场景在 `extra`，无 legacy 格。）
- **版本漂移是可见状态，不是静默接受**：覆盖表带 `versionDrift[]`（同一引擎出现多个
  `engineVersion` 时列出各版本的归属场景）+ `summary.driftEngines`；`engine-scenario-gaps.json`
  的 `versionDrift` 必须为每个漂移引擎写一条 ≥30 字解释，**没有漂移却留 note 也红**。
  当前 `driftEngines: 1`（`unregisteredDrift: 0`）：`dsh` 目录下 `assistant-stream-text` /
  `snapshot-projections` / `tool-result-v4` 三条 extra 夹具仍为 `0.1.7-rc.2`（与其余 14 个 `0.2.2-rc.1` 共存），已在 `gaps.versionDrift.dsh` 登记说明；`tool-result-v4` 在 `0.2.2-rc.1` 演进后可按需重录收拢。
- **提示词评审已前移到录制器自检**（`--selftest` 新增一条）：工具类场景（edit/question/
  question-multi/approval/shell/shell-error/background/subagent）的每个提示词变体**必须
  出现具体工具名**（bash/shell/task/subagent/ask_user/write/edit/…），`background` 还必须
  含 `run_in_background`。新增场景时提示词写「用你的工具」这种模糊说法会直接红 ——
  这正是 dsh/kimi 两轮摸黑试错换来的规矩。
- **kimi 的 background 要点名 `task` 工具**：用「Bash + run_in_background」无效（0 帧），
  必须写成「**`task` 工具 + `run_in_background: true`**」；KAP 回来的 `task` 帧会被适配器
  转成 `background.task.upsert`（v2 原生 `task.*` 与 v1 别名 `background.task.*` 防双计，
  账本只计后者）。这条与 dsh 的结论同型：**模糊工具名不会触发，必须点名具体工具**。
- **`compact` 复用两段式骨架（claude/codex/kimi/dsh 四家已录；omp 引擎侧 noop、agy 无通道）**：第一段跑一轮普通回合，第二段
  调公开 `adapter.compact()`（claude 内部就是发 `/compact` 并标 `compactTurnActive`，
  终态 `background`）；边界写 `snapshot.phases`，回放只跑第二段用 `driver.compact()`。
  **三家的压缩形态不同**：claude 是一个真实回合（`/compact`，终态 background，会多一次
  turn.ended）；codex 是 `thread/compact/start` + 后台压缩回合（发 `contextCompaction` item，
  终态 background）；kimi 是 KAP 压缩接口（没有本地回合）。**录制必须等压缩收尾**
  （codex 不等就会留下 turn.started 无 ended，回放判 `turn.open-at-finalize`）；
  **回放要连第一段一起跑**（握手在 phase 1、压缩请求在 phase 2），只切第二段会因为缺
  `thread/start`/`session/new` 而卡住。
  **omp 不要录 compact**：引擎对内容不足的会话直接回 noop（「会话内容太少，无需压缩」），
  加长 prompt 也只是变慢、仍 noop；antigravity 适配器没有 compact 通道（能力面就没有）。
  两个坑：① `/compact` 是适配器内部生成的斜杠命令，录制里是 `<text:length=8>` 占位，
  比对时只在 compact 场景按长度还原（且对已是占位串的**不重复**按长度重算）；
  ② 压缩回合的 `result.modelUsage` 同样是**会话累计**，本回合用量要减掉第一段基线。
- **resume 首回合用量必须按「帧归属」判定（已修的真 bug）**：codex 在 `thread/resume`
  之后会补发一帧**历史累计** `thread/tokenUsage/updated`，其 `turnId` 是**上一回合**。
  若把它当本回合首帧去反推基线、或计一次 apiCalls，resume 首回合就会报出 2× 的
  inputTokens 与 apiCalls=2（并行跑快照时表现为随机 flake）。修法：只认
  `params.turnId === activeCodexTurnId` 的帧做基线反推与调用计数（回归锚点：
  `CodexAdapter.test.ts` 的「补发的 tokenUsage 帧」用例，去掉 gate 立刻红）。
  另外：这类**补发帧与初始化的相对顺序**不是语义不变量，回放摘要里不要把它写死，
  改为「剔除后显式断言值」（codex resume 的 expected 已按此处理）。
- **基线之外的 recorded 场景要有去处**：`scripts/engine-scenario-gaps.json` +
  `test/engineScenarioCoverage.test.ts` 把「不在 10 场景基线里、但磁盘上确实 recorded」
  的场景钉成三类：`deferred-baseline`（有意暂不进基线，须给 evidence 且 evidence 里
  真的提到该场景）/ `extra-evidence`（有测试引用）/ `orphan`（**没有**任何测试引用，
  理由 ≥60 字符说明处置意向）。当前登记：`plan`（deferred，4 引擎）、
  `assistant-stream-text`、`snapshot-projections`、`tool-result-v4`（都是 extra-evidence：
  后两个由 `dsh.replay.test.ts` 的 `listScenarios` **动态发现**回放，不按名字引用 ——
  所以「按名字 grep 找不到」不等于死夹具，别误删）。证据判定要认两种形态：字面提及，
  或「会覆盖该场景的动态回放文件」（同引擎目录下真有该场景）。
- **计划场景（`plan`）需要「先切模式再 prompt」**：录制器新增 `prepareScenario()`
  （`SCENARIO_DEFINITIONS[x].planMode === true` → `await adapter.setPlanMode(true)`），
  断言 `modes.update{planMode:true}` 真的出现（本地旗标不算数）。回放侧同理：**必须在
  prompt 之前**调 `driver.setPlanMode(true)`，否则出站帧序列与摘要都对不上（claude 的
  `set_permission_mode` 出站在 user 帧之前，假 CLI 若不暂存「user 之前收到的控制帧」
  会死等 → 15s 超时，已修）。当前覆盖：claude / codex / kimi / antigravity 有录制；
  **omp 无 plan 轴**（`setPlanMode` 是 no-op，永远发不出 `planMode:true`）；
  **dsh 被上游 SERVER 重试挡住**（`failureCode:'SERVER'`、retry 7/10），不是通道缺口。
  因此 `plan` 暂不进认证基线（doctor 的 9 场景），只在矩阵之外作为额外证据。
- **失败命令场景（`shell-error`）的两个实测坑**：① 有的引擎（codex）会**拒绝执行**
  `false` / `sh -c "…; exit 3"` 这类「注定失败且无信息量」的命令，直接不调工具；换成
  `cat /nonexistent-…`（真会失败、又像正常操作）才稳定触发。② 卡面正文在录制里一律是
  占位串，所以失败判据只能看**状态机**（`tool.upsert.status !== 'completed'`），
  不许拿文本匹配 `exit/error` 冒充证据。
- **多交互场景要逐闸推进（`question-multi` / 两次审批）**：回放夹具的「应答同步点」不能
  只设一个。实测：omp 的 `afterInteraction` 单闸设计下，第二问的帧会在作答前抢跑，被
  `turn-end` 结清（`settled open questions { reason: 'turn-end', answered: 0 }`），随后作答
  落到 `unknown requestId`。现已在 `OmpReplayPlan.interactions[]` 改成**按录制顺序的闸门
  列表**；新增「一回合多次交互」场景时必须逐闸推进，否则会得到假绿/假红。
- **多问的语义断言**：`question-multi` 要求 ≥2 张提问卡、每张卡回带**自己的**答案
  （kimi/omp 用例逐卡比对 `answeredOptionId`），claude/codex/antigravity 则按
  「一次请求里的 `questions[]` 长度」折算期望卡数（单问请求=1 张）。
- **codex 的 subagent 判据与它的开卡形态绑定**：codex 先发 `subAgentActivity(started)`
  开一张 `toolName:'subagent'` 的卡，任务书来自异步 `thread/list`（可能晚于回合结束），
  所以录制器接受 `content.subagent` / `taskPrompt` / `toolName:'subagent'` 三种证据。
  另外 legacy 的 `codex.replay.test.ts` 只覆盖三个旧协议目录，新协议（proc 信封）走
  `codex.appServer.replay.test.ts` —— 两个测试按 `normalizer` 分流，别再全量遍历目录。
- **antigravity 的额度是「按模型」的**：默认模型可能没额度、`agy acp` 会把配额提示当
  assistant 文本返回（适配器归类 `quota notice returned as assistant text`）。录制时显式
  `--model-id gemini-3.8-flash` 即可；另外 `jsonrpc` 是协议常量，必须留在 `preserveKeys`
  里，否则脱敏会把 ACP 流打废。
- **「当前版本未认证」已常驻标记**（item 6）：设置页版本行按 `certifiedState()` 四态渲染
  （`certified` / `uncertified` / `no-system` / `unknown`），无认证体系与未探到版本都不展示；
  与「目标版本被认证闸拦下」的 `cliUncertifiedNotice` 是两套文案，别混用。
- **退出期间升级**：POSIX 上 npm 子进程仍是 detached（退出后继续跑完），但现在会在破坏性
  阶段前落 `engine-cli-upgrade-in-flight.json`，下次启动对账：装到目标/仍是起点即清标记，
  其余留痕并让版本表如实显示异常。**没有**自动回滚入口。
- **外部 adopt 的实例**（例如外部 kimi web）：升级闸已加 `externalRunning` 判定，命中直接
  拒绝并提示先关闭。只有 kimi 有「adopt 外部宿主」能力；其余引擎没有可 adopt 的外部实例，
  故该闸按能力面已闭合（不是漏做）。
- **`omp` 富表单（已核实：不是缺口）**：适配器已 `set_ask_dialog{enabled:true}` 走**富帧**路径，
  多字段走逐问出卡（标题带 `(n/N)`、可回上一题、跳过 = 空 `selectedOptions`），多选与自由文本
  （`customInput`）都已实现；只有宿主不 opt-in 时才回退「select + Other(editor)」。
  `askForm.test.ts` 14 例钉住硬语义（`cancelled` = abort 整回合、单选下 selected 与
  customInput 互斥）。
- **记录器脱敏已改为结构判据（BP-ENG-013）**：审批 select 的选项族只按
  `type/method/选项枚举` 判定是否保真，不再看 `title` 前缀；title 里的命令仍按正文占位。
  旧 cassette 已重录覆盖；剩余的是指纹字段治理，不是判据漏洞。
- **运行期 Wire 采集已落地（默认关）**：`src/main/engine/runtimeWire/`（ring buffer +
  结构化脱敏 + 候选夹具导出），接缝已覆盖 **omp（createTransport）/ claude·codex
  （createProcess 只读 tee）/ antigravity（ACP tap）/ kimi（fetchImpl + createWebSocket
  两个构造期接缝，默认透传全局）/ dsh（宿主 ws 只读 tap + **按 sessionId 路由**；
  路由不到就丢，见 `runtimeWire/sessionRoute.ts`，单测钉住两会话并发不串帧）**；
  脱敏对**敏感键**（`*Token` / `apiKey` /
  `authorization` / `cookie` / `credential`）一律 `<redacted>`，只在词尾匹配，避免
  `widgetKey` 这类正常字段被误杀。开启方式：设置页 `engineWireRuntime` 或 `CS_WIRE_RUNTIME=1`。
  采集产物**自动并入既有「导出会话日志」包**（`engineWire` 字段），`source` 固定
  `runtime-capture`，永远不会被认证体系当成 `recorded`。开关有两条通道：设置页
  「引擎帧采集（诊断）」（`engineWireRuntime`，默认关、IPC 载荷非布尔回退 false）与
  `CS_WIRE_RUNTIME=1`（排障/CI 不落盘）。**接缝已全覆盖 9 引擎**（6 家 T1 + `opencode` `onSseTap` + `pi`/`qoder` `createChannel`，均在 `SessionManager.ts` 接入）；**仍缺**：真机会话冒烟（单测已绿，未跑真机）。
- **计划仍剩（非本 skill 可代办）**：G2 其余多模型重录；
  G7 把剩余 12 条冻结债务逐条迁成 G1 不变量 ID / G2 场景 / `contract-verify`（当前引擎契约是 **100 有真值绑定 / 12 冻结债务**，总契约 **522 条 / 278 存量未绑定**；
  门禁为 `scripts/engine-contract-binding-guard.mjs` 与 `scripts/contract-verify.mjs`：新契约必须挂不变量码 / 「场景 X」/
  contract-verify 三者之一；场景必须带标记，裸词不算 —— 见契约 465 的 `steer` 反例）；P3 回合骨架下沉与减行（AG 现为 1218 行，已外提多个纯函数模块并配单测；剩下的大件是「回合骨架下沉」本身）。
  退出期 detached 安装**仍无自动回滚入口**（产品决策：启动时网络回滚风险高）。
