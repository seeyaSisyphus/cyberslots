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
- **录制通道已扩到 6 个引擎**（dsh/kimi/omp + claude/codex/antigravity）：claude/codex 走
  `createProcess` 的 stdin/stdout tee，antigravity 走 `AntigravityAcpProcess` 的 Stream `tap`，
  三者都落 `proc` 通道。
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
- **还有 4 个场景「方案里有、磁盘上没有」**：`compact` / `background` / `auto-retry` / `resume`
  已在 `scripts/engine-scenario-gaps.json` 的 `planned` 里登记理由，并由场景覆盖门禁保证
  「planned 必须真的还没录制」——录了就必须挪进基线或缺口清单，不许两头挂着。四者的
  阻塞点：compact 要压到阈值（成本/不稳定）、background 触发提示因引擎而异、
  auto-retry 需稳定故障注入、resume 需要两段式驱动（录制器与回放都是单回合模型）。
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
- **`background` 场景（claude + omp 两家）**：prompt 让引擎用 `run_in_background` 起一个短命令
  （`sleep 5; echo …`），断言**后台账本被点亮过**。关键认知：**适配器直连录制看不到
  `background.tasks`**（那是 SessionManager 由 registry 合成的全量快照），适配器只发
  `background.status{alive}` 与 `background.task.upsert/settled`；断言必须按后者写，
  否则永远「未观察到后台任务」。claude 还会对 `background_tasks_changed` 显式忽略
  （注释：进度已由 parent_tool_use_id 转发覆盖）。另外 background 完成后引擎可能**再起一轮**，
  该场景的用量不做「累计差」算术（真值由 expected.json 钉），只断言非零。
  **omp 的触发方式是「异步子代理」**：prompt 让它用 `task` 工具派发 async 子代理，wire 里是
  `subagent_lifecycle{detached:true}`；回放必须先按公开路径**作答一次 task 审批**，否则会卡在
  扩展 UI 闸门（第一版 60s 超时就是这么来的）。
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
  `~/.config/opencode/opencode.json` 的 provider 配置里，必须 `--model-id
  <provider>/<model>` 指定已配置模型（`opencode auth list` 显示空不代表不能用）。
  录出 `opencode/basic-turn @2.2.7`（59 帧）并认证；旧 `todowrite` 仍是 legacy 参照。
  同一 `--model-id` 下 edit/shell/cancel/plan/question/subagent/steer/resume 均一次录成
  （extra 9 格）；cancel 要在 `CANCEL_STATES` 注册 `opencode: ['cancelled']`；resume 走
  服务端会话 id（两段录制），回放侧按 `snapshot.phases` 切第二段。opencode 没有
  background 事件面，background 场景仍不可录；`question-multi` 可录（表单多问），
  但 `approval` 在非交互默认模式不触发（引擎按默认策略放行）—— 两者已登记 n/a。
  回放器要能吃两种夹具形态（裸 SSE 帧 / `{channel:'ws',direction:'in',payload}` 信封）。
- **opencode 的录制接缝已就位（`OpencodeAdapterOptions.onSseTap`）**：opencode 走
  `OpencodeServerHost` + HTTP/SSE，直接在 HTTP 流上 tee 要处理分块/重连；改成在
  **解码后的 v2 事件**上只读透传一份（与 replay 夹具同形：`{type, data}`）。生产不传
  → 零行为变化；适配器侧有 try/catch 兜底。录制器注册表**已加上** opencode（`ENGINE_DEFAULTS` / `REQUIRED_CHANNELS: ['ws:in']` /
  版本探测 / bundle 导出 / runEngine 分支）。**但本机录不成**：opencode serve 返回
  `session.step.failed{provider.auth, 401}` —— 这台机器没有 opencode 的模型凭据，
  录出来的回合必是 error。所以 `opencode.covered` 仍是 0，等有凭据的机器再录
  `basic-turn` 并写回放测试（帧形已就位，可直接喂 `opencode.onSse`）。
  两个顺带修掉的坑：① 打包必须把 `undici` external（opencodeHttp 依赖它，否则
  bundle 里 CJS `require('node:assert')` 炸）；② fetch tap 必须忽略 `AbortError`
  （引擎 dispose 时 abort 在途请求是正常语义，不能算「录制期读取失败」）。
- **doctor 现在也能体检 T2 引擎**：`DOCTOR_T2_ENGINES = [pi, opencode, qoder]`；
  不给 `--scenarios` 时**按现场已 recorded 的夹具自动推断**（`recordedScenariosFor`），
  一个夹具都没有的引擎（如 qoder）直接拒绝并提示先录一轮 —— T2 不承担 T1 的 10 场景
  默认要求，也不会被混进 T1 常备名单。报告新增 `scenarioSource`（explicit /
  t1-defaults / recorded-fixtures），读报告即可复核体检范围。另：`--json` 时进度行
  走 stderr，stdout 只有 JSON（否则 `--json > out.json` 会解析失败）。Pi 1.5.2 实测：`--engine pi --scenarios basic-turn
  --candidate <pi bin 目录>` 能录、能出结构差异报告。此外覆盖盘面现在**同时写进
  report.json / report.md**（以前只在 stdout）。
- **pi 已接入并真机重录（首个 T2 引擎）**
- **跑 `src/main/engine` 全目录时的已知红**：qoder 的错误分类 5 条用例失败，来自
  他会话在途的 `QoderAdapter.ts` / `QoderTransport.ts` 改动（本会话未编辑这些文件）。：`PiAdapterOptions.createChannel` + `onFrame`
  是现成接缝；录制器加了 `pi` 分支（入站 `onFrame` 记 rpc:in、出站 write/request 记
  rpc:out），两个必填项：`sessionDir`（用隔离临时目录）与 `PI_NODE`（pi 要系统 Node
  ≥22.19，用官方逃生门指向当前运行时）。**夹具形态**：recorder 写信封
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
- **qoder 本机录不了（已实测）**：`qodercli` 存在（1.1.86）但**未登录** —— ACP 握手后
  start 挂起约 10 分钟，最终回合以 `cancelled` 收尾（`endTurn=0`），录制器拒绝落盘。
  已登记为 `environmentBlocked`（opencode 同型）。教训：**接缝存在 ≠ 能录**；没登录时
  不要接录制分支（本轮一度把 qoder 分支接上并录出 43 帧，检查后发现是**误落到 omp 分支**
  的产物 —— 分支插错了位置，已回滚，不留未验证的录制代码）。
- **qoder 也已有 `createChannel` 注入缝**（`QoderAdapterOptions.createChannel`），录制
  只需包一层记录 request/notify/respond 与 onMessage；回放可复用
  `FakeQoderChannel`（responder 用录制回执、push 录制入站帧）。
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
  覆盖表还有 `blocked`（环境阻塞：缺凭据/缺 CLI）—— 与 n/a（机制上不可能）、
  legacy（只有旧夹具）区分开；当前唯一一条：`opencode/basic-turn`（本机无模型凭据，
  401）。blocked 必须登记 `environmentBlocked` 且真的出现在 blocked 行（反向也查），
  有 recorded 夹具就不许再挂 blocked。
- **覆盖表带 per-engine 小计与严格档**：`summary.byEngine[engine] = {covered, legacy, n/a,
  extra, total}`（`opencode`/`pi` 现在是 `covered=0`，`qoder` 连夹具都没有 —— 一眼可见
  「这几个引擎还没接传输接缝」）。CI 可选严格档：`--check --fail-on-drift`（当前 drift=0
  应通过）、`--check --fail-on-legacy`（有 legacy 夹具即退出 1）。
- **legacy 夹具要逐格解释**：覆盖表里 `legacy` 状态的 5 格（codex 旧 onNotification
  三件套、opencode/todowrite、pi/basic-turn）不是「懒得重录」，而是当前录制器**产不出
  那种帧**（旧协议通道 / 引擎没有传输接缝）。`engine-scenario-gaps.json` 的
  `legacyAccepted` 逐格写理由（≥30 字），`test/engineScenarioLegacy.test.ts` 守：
  灰格必须有登记、登记必须仍对应 legacy 夹具（重录取代后要删）、不许重复。
- **版本漂移是可见状态，不是静默接受**：覆盖表带 `versionDrift[]`（同一引擎出现多个
  `engineVersion` 时列出各版本的归属场景）+ `summary.driftEngines`；`engine-scenario-gaps.json`
  的 `versionDrift` 必须为每个漂移引擎写一条 ≥30 字解释，**没有漂移却留 note 也红**。
  **旧漂移已归零**：dsh 的 `assistant-stream-text` / `snapshot-projections` / `tool-result-v4`
  三条曾停在 0.1.7-rc.2，本轮给录制器补了这三条场景定义（分别用「两段说明文」/
  「普通回合」/「bash echo」提示词）并用 0.2.2-rc.1 重录 —— dsh 夹具现在单版本 17 场景，
  台账从 7 条降为 6 条（旧的 0.1.7 条目随重录消失）。注意 `tool-result-v4` 的含义变了：
  旧夹具是「v3 包装 / v4 一等形态」两代并存，引擎升级后只剩一种形态 —— 新夹具改成
  「连续三次命令」把「结果帧能按 callId 对回调用卡」钉牢（断言仍是 ≥2 条结果）。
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
  `CS_WIRE_RUNTIME=1`（排障/CI 不落盘）。**仍缺**：opencode / pi / qoder 无公开传输接缝（中长期）；真机会话冒烟（单测已绿，未跑真机）。
- **计划仍剩（非本 skill 可代办）**：G2 从 10 场景补到方案列的 14 场景（需真机录制）；
  G7 把散文契约全量迁成 G1 不变量 ID / G2 场景（当前是 **40 有绑定 / 72 冻结债务**，
  门禁为 `scripts/engine-contract-binding-guard.mjs`：新契约必须挂不变量码 / 「场景 X」/
  contract-verify 三者之一；场景必须带标记，裸词不算 —— 见契约 465 的 `steer` 反例）；P3 回合骨架下沉与减行（AG 1213 → 1177 行；已外提 `antigravityTurnError` +
  `antigravityToolViews` 两个纯函数模块，各带单测；剩下的大件是「回合骨架下沉」本身）。
  退出期 detached 安装**仍无自动回滚入口**（产品决策：启动时网络回滚风险高）。
