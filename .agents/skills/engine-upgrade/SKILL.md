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
> 程序化 `promote()` 也已实现（归档旧 live → 写新 live → 校验 sha → 追加台账），但当前**没有
> CLI 入口**，等价能力走上面的 1–5 步。

### S5 受控升级（应用侧行为）

闸门顺序固定：**认证闸 → 忙闸复查 → 停引擎 → 安装 → 作废缓存 → 回读版本 → 装后闸**。

- 目标版本必须在**计划阶段**钉死：`latest` 已认证就升 `latest`；否则取「最高的已认证且高于当前」；
  安装 argv 与界面显示的命**同源**（禁止一处写 `@latest` 一处写版本号）。
- 用户显式「仍要升级」（`allowUncertified`）只影响**放行**：装后未认证也**不得**再回滚。
- 无认证清单的引擎不设闸（`undefined` ≠ 空数组：空数组表示「体系在、证据没到」，必须拒绝）。
- 回滚只发生在破坏性阶段之后（安装失败 / 装完版本未变 / 装后读不到版本 / 装后未认证且未 allow）；
  取消、忙闸、计划失败、未认证拦截一律**不回滚**。回滚是精确 pin 回 `from`，回滚目标**不需要**在清单里。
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

- **候选评估 CLI 未落地**：`engine-candidate-eval` 还不存在，候选 wire 只能用
  `doctor` 看结构差异 + 手工按 S4 覆盖后回放；做不到「不覆盖基线先评估」。
- **doctor 没有 `--repeat/--evaluate/--promote`**：方差地板与晋级要按上面的命令手工串。
- **UI 未展示「当前版本无证据」**：认证态只在数据层，界面仍只显示版本与更新状态。
- **退出期间升级**：POSIX 上 npm 子进程是 detached，退出后仍可能继续替换包且无人回读校验。
- **外部 adopt 的实例**（例如外部 kimi web）不会被停引擎；升级前需用户手工关闭。
- **`omp` 富表单**：新版本把提问改成 HTML 表单，RPC 宿主没有 formDialog，多字段/多选退化为
  逐字段 select（单选正常）。
- **记录器脱敏曾按内容嗅探**（`title` 前缀）决定是否保留审批选项，导致旧 cassette 把审批
  录成了提问卡；本批已用新录制覆盖，但脱敏策略与指纹字段仍需继续收敛。
