# 4.324 工程门禁体系化：CI 骨架 · DAG 调度器 · 四道棘轮门 · 会话回放快照 · 持久化版本纪律（契约 344）

本模块记录 2026-10-04/05 一轮「**把工程约定变成机器化门禁**」的建设工作。用户诉求是：**看 dsh（DeepSeek Harness）源码，其快速迭代了大量功能，肯定有较好的 AI 工程实践，看看它是怎么做的、有哪些工程约束与 AI 编程方法值得 CyberSlots 学习见**。

调研 dsh 后的核心结论只有一句：**dsh 的工程优势不在「写得快」，而在「每条写进 AGENTS.md 的约定都有一个可执行门禁，且门禁统一编排进 CI」**。本仓此前的约定大多停留在**文档与自觉**层面 —— 本次要补的正是这条从「文本」到「机器」的落差。

---

## 一、背景与判据

**判据：功能设计遗漏（工程护栏自身的遗漏）**。对照 dsh 后逐项核对，本仓缺的不是规则，而是**规则的执行面**：

| 缺口 | 实证 |
| --- | --- |
| **无 PR CI** | `.github/workflows/` 只有 `release.yml`（打 tag 出制品）。「本地自觉」是唯一防线，任何机器上的绿都不构成合并前的证据 |
| **门禁声明分散** | 约定写在 `AGENTS.md`，检查散在 `typecheck:web` 的 `&&` 链与各 guard 脚本里，**CI 与本地两处口径必然漂移** |
| **存量违规无出口** | 直接上硬门禁会把红灯钉死（本仓 43 万行存量、oxlint 300+ 条违规），那样的门禁很快会被 `--no-verify` 绕过 |
| **上游 wire 漂移无防护** | 引擎适配器（`src/main/engine/*`）的核心风险是**上游字段改名/搬层后静默丢消息**（不报错），逐字段单测挡不住 |
| **持久化无版本号** | 数据目录四个 JSON 没有版本号，「这文件是哪个版本写的」无人能答，旧数据被按新语义**静默**解读 |
| **仓库散落物反复长回** | 根目录与 `scripts/` 累积了一次性探针、临时补丁、数字名文件（shell 重定向写错落下的） |

> **核心口径**：门禁的价值 = **判据强度 × 被真实执行的频率**。判据再严，只要它不在 CI 上跑、或因为它常年红而被绕过，防护就等于零。故本轮一律采用**棘轮（ratchet）**：**存量记基线，只减不增** —— 门禁从落地第一天起就是绿的且有意义，而不是先红半年。

---

## 二、CI 骨架：把「本地自觉」变成「远端强制」

新增 `.github/workflows/ci.yml`，三条 lane 并发 + 一个聚合判定：

| lane | 内容 | 说明 |
| --- | --- | --- |
| `static` | `npm run check:ci:static` | 类型检查链（含 5 道 AST/文档守卫）+ 仓库卫生 + 最小规则集 lint |
| `test` | `npm run check:ci:behavior` | 全量单测 |
| `coverage` | `npm run check:ci:coverage` | 覆盖率棘轮（**与 test 分开跑**，见下） |
| `all-checks-passed` | 聚合判定 | 分支保护**只挂这一个** required check |

三处关键决策：

- **`windows-latest` runner（不可换 ubuntu）** —— 依赖树里 `@lydell/node-pty-win32-x64` / `@nut-tree-fork/libnut-win32` 是 Windows 专用预编译包，别的平台装不到、装出来也是错的平台二进制；单测里还有一批真 git / 真文件系统子进程用例。与 `release.yml` 同 runner，避免「CI 绿、发版红」两套口径。
- **聚合 job 作唯一 required check** —— lane 增删时不用改分支保护规则，也不会因为漏勾某条 lane 而让红着的 PR 合进去。判定口径：任一 needed job **不是 success**（failure / cancelled / skipped）即红；`if: ${{ !cancelled() }}` 让它在别的 job 失败后仍然运行并给出结论，而不是留下一个「跳过的绿」。
- **覆盖率 lane 与 test lane 分开** —— v8 插桩会加重本仓那批**负载敏感**用例（真 git 子进程 / 墙钟断言）。合并后一旦假红就分不清「覆盖率退步」还是「机器忙」；分开则两条信号各自干净，代价是多跑一次套件（换取的诊断确定性值得）。

**灰度策略（observational 2 周）刻意不写 `continue-on-error: true`**：job 级 `continue-on-error` 会让该 job 在 `needs.<job>.result` 里报成 `success`，聚合 job 因此看不见失败 —— 门禁变成永远绿的摆设，正是本模块要防的那类失效。正确的灰度做法是**分支保护**：前 2 周先不要把 `all-checks-passed` 勾成 required check，CI 照常跑、失败照常红、但拦不住合并；连续 2 周绿后勾上即可，**一行 YAML 都不用改**，聚合判定逻辑在灰度期就已经被真实失败验证过。

另有一处 CI 环境坑记在 workflow 注释里：`package-lock.json` 里有历史遗留的私服 tarball 地址，GitHub runner 到不了，原样 `npm ci` 会挂在第一步；npm 的 `replace-registry-host=always` 会把 lock 里的 host 段整体改写成 `--registry` 指定的源，两条必须成对出现（`NPM_CI_FLAGS`，与 `release.yml` 同源），且只作用于本次 runner 的安装过程、不改仓库里的 lockfile。

---

## 三、门禁调度器：`scripts/run-gates.mjs`

门禁一旦超过五六个，`npm run a && npm run b && ...` 这种串行链就有三个具体问题：**慢**（互不依赖的门禁本可并发，串行让总时长等于各自之和）· **信号糊**（`&&` 在第一个失败处停住，后面的门禁根本没跑，「这次 PR 有几个问题」永远答不出来）· **口径分叉**（CI 里写一遍 job 依赖、`package.json` 里再写一遍串行链，两处必然漂移）。

调度器把「依赖关系」变成**一份**声明，本地与 CI 都读它：

```
node scripts/run-gates.mjs <聚合> [...]   # 跑一个或多个聚合
node scripts/run-gates.mjs --list         # 列出聚合与门禁依赖图
node scripts/run-gates.mjs --selftest     # 合成反例自检
```

DAG 模型（移植 dsh 的 run-gates）：

- `needs` —— 硬依赖：前驱失败则本门禁**跳过**（不跑没有意义的检查）
- `after` —— 软顺序：只要求「排在其后」，前驱失败也照跑
- `allowFailure` —— 允许失败：结果照报但不让整批变红（灰度期用）
- `failFast` —— 首个失败即取消未启动的门禁（默认开）
- `concurrency` —— 并发度上限（默认取 CPU 数，避免把 8 核机跑成假红）

**聚合名与 CI lane 一一对应**：`ci-static` / `ci-behavior` / `ci-coverage` / `ci-all`。`planGates` 对「依赖不在集合内」**报错而不是忽略** —— 静默忽略等于「依赖写了但没生效」，那正是调度器要消灭的那类漂移。`topoLayers` 对成环报错而不是死循环。

**纪律**：本脚本只负责**编排与汇总**，不实现任何判据 —— 每条门禁都是既有脚本，这样门禁本身仍可单独运行与单独自检。

**唯一一条「必须把东西跑起来」的门禁：`wfcard:probe`**（2026-10-10 接入，契约 381）—— 它跑 `scripts/_wfcard-row-probe.cjs --revert`，用 **Electron 离屏**渲染真实组件 + 真实构建 CSS，量手机端卡片的像素几何（⤢ 与标题行是否同轴 / 是否侵入次行 / 标题与命中盒是否严格齐平 / 命中盒是否在约束内取满）。**为什么非它不可**：jsdom 无排版引擎，`getBoundingClientRect` 恒为零 —— 契约里写死的那些像素口径在单测里量不出来。单次运行即覆盖两态（交付态 26 项 + 复刻态 12 项能红自检），故**只声明一条、不另立 `--selftest` 门禁**（`--revert` 就是它的自检）。它接进 `ci-static`，但**灰度期带 `allowFailure: true`**：离屏实测比纯静态门禁重（重建 Tailwind CSS + esbuild bundle + 起离屏窗口），首次进 CI 需观察宿主稳定性，稳定后摘掉开关转硬门禁；单跑用聚合 `node scripts/run-gates.mjs wfcard-probe`。

---

## 四、四道棘轮门

### 4.1 仓库卫生 `scripts/verify-tracked-artifacts.mjs`

拦住一次性散落物**入库**，8 条判据规则：数字名（shell 重定向写错文件描述符落下的）· 字面量 `$null` · `.tmp-*` / `.tmp_*` · `patch*.txt` · `__patch_*.py` · 一次性改写脚本 · `scripts/probe-*.mjs`（一次性探针）· `scripts/tmp-*`。

- **基线 77 条**（`scripts/tracked-artifacts-baseline.json`），清理清单见 [一次性散落物清理清单](../../tracked-artifacts-cleanup.md)，逐个人工确认后 `git rm --cached`（**保留磁盘文件**，探针仍可在本地继续跑）再 `--update-baseline` 收紧。
- **显式放行 `*.test.*`** —— 探针判据的回归测试是长期资产，不是散落物（`scripts/probe-relay-health.test.ts` 锁住滑动窗口算法口径）。
- `.gitignore` 同步补了这批模式，防「未跟踪时误 add」；但 gitignore 不管已跟踪文件，**存量由基线接管**。
- `--selftest`：8 条规则 + 端到端合成反例 7 个 → 门禁判定 exit 1（预期 1）；记入基线后 exit 0（预期 0）。
- **另一条「不进基线」的硬判据（2026-11-27，契约 704）**：`findCaseCollisions` 把 `git ls-files` 归一化小写后查重，命中即 `exit 1` 并逐组点名 —— 仅大小写不同的已跟踪路径在 Windows/macOS 检出后会争同一物理文件，会让工作区永久显脏且 diff 出现假变化；详见 §十六。

### 4.2 最小规则集 lint `scripts/lint-guard.mjs` + `.oxlintrc.json`

规则面**刻意只有 2 条**：`no-unused-vars` + `no-floating-promises`（`categories` 全 `off`，避免演变成风格战争）。基线 196 条存量违规（`scripts/oxlint-baseline.json`），**只减不增**。

- 去重键为 `<相对路径>|<规则名>`，**行号不入键** —— 行号会随无关编辑漂移，把行号入键会让基线变成噪音。
- `no-floating-promises` 需要类型信息，故走 `--type-aware`（`oxlint-tsgolint`）。
- oxlint 在有违规时退出码为 1，故**不能以退出码判断「执行失败」** —— 只有拿不到 JSON 才算真失败（配置错误 / 二进制缺失）。
- `--staged` 只查暂存文件，供 pre-commit 钩子用。

### 4.3 覆盖率棘轮 `scripts/coverage-guard.mjs`

按**顶层目录**分区记基线（`src/main` 57.21% / `src/renderer` 47.32% / `src/shared` 94.16% / `src/preload` 0% / `mobile/src` 64.75%），只许涨不许跌。

- **为什么按目录而不是全局百分比**：全局数字会被「新增一批未覆盖文件」稀释，却看不出是哪个目录退的；分目录后告警直接指到该修的目录。
- **为什么不在 `vitest.config.ts` 写 thresholds**：vitest 的 thresholds 是全局/单文件两档，43 万行存量下 per-file 100% 不现实。
- **`reportOnFailure: true`**（`vitest.config.ts`）—— 本仓那批负载敏感用例在满载下会假红，若报告只在全绿时才产出，覆盖率棘轮就永远拿不到数据、门禁会静默失效。两条信号彼此独立才便于分别诊断。
- 取数用**语句覆盖率**而不是行/分支：语句计数是 v8 与 istanbul 两种 provider 都稳定给出的口径，跨 provider 切换不会让基线无故漂移。
- `--update-baseline` **拒绝下调**（棘轮只升不降）；确属删死代码导致的合理下降须手工编辑基线文件并在 PR 说明。

### 4.4 决策记录树 `.agents/notes/` + `scripts/notes-guard.mjs`

「为什么这样做」此前散落在三处，而三处都不适合承载**决策**：commit message（squash 后只剩一行标题）· `docs/`（是现状描述，下次改代码就覆盖成新现状，读不到「当初否掉了什么」）· 代码注释（只在改动本地成立）。后果可观察：同一个问题被反复重新讨论，每次讨论完又再次丢失。

采用**路径即索引**：`{lifecycle}/{class}/yyyy-mm-dd-topic.md`

- **生命周期闭集** `proposed` / `implemented` / `archived`；**没有 `rejected/`** —— 被否掉的方案作为 `implemented/` 记录的 `Alternatives considered` 章节留痕，单独成篇会让「否掉的原因」脱离「最终选了什么」而难以理解。
- **类别闭集** `architecture` / `feature` / `process` / `simplification` / `testing` / `bug-fix`（闭集是刻意的，防止类别增殖成标签垃圾场）。
- **强制 `## Alternatives considered`** —— 只写结论不写取舍，正是决策记录退化成变更日志的原因。这条由门禁强制，不靠自觉。
- **`archived/` 冻结**（`archived.sha256.json` sha256 封印）：改一个字节、删一条都会被门禁拦下。归档的意义是「当时确实这么想过」，允许回改等于允许事后美化。确需纠错时在正文加 `notes-guard: unfreeze` 标记并在 PR 说明，把「纠错」与「美化」在流程上分开。
- 检索用 glob（`archived/**` 看历史、`proposed/**` 看待议），**不需要索引文件**（索引会漂移、会在多人并行时争用）。

门禁挂在 `npm run typecheck` 链上（与 `agents-md.mjs check` 同位），本地与 CI 同一入口。

---

## 五、会话回放快照：`test/snapshots/` + `test/snapshot/replay.ts`

引擎适配器的核心风险**不是「代码写错了」，而是上游 wire 格式漂移** —— 引擎 CLI 升级后字段改名 / 嵌套变深 / 多出一层包装，适配器静默丢弃或错误映射，UI 上表现为「消息少了半截」「用量对不上」，**而且不会报错**。逐字段单测挡不住：它只验证「我写的映射对已知输入正确」，不验证「真实录制的会话仍被正确映射」。

做法：把**真实会话的 wire 帧**录成 JSONL 存进 `test/snapshots/<engine>/<scenario>/`，回放时经**真实**归一化函数跑一遍，与 `expected.json` 逐字段比对。**全程无密钥、无网络、无子进程，CI 可跑**。

首批 **6 个场景**：dsh 3（`assistant-stream-text` / `snapshot-projections` / `tool-result-v4`）+ codex 3（`agent-message-delta` / `command-execution` / `parent-child-thread-split`），回放测试 8 例全绿。

三处设计要点：

- **三态控制** `CS_SNAPSHOT=replay`（默认，CI 用）/ `record` / `refresh`；后两者**必须显式授权** `CS_SNAPSHOT_ALLOW_WRITE=1` 才写盘 —— 写盘会覆盖已提交的期望输出，一旦被误触发，快照就从「回归防护」变成「把当前行为记成正确」。非法值直接报错而不是静默退回 replay（静默会让 CI 悄悄不校验）。
- **类型化令牌归一化**：对时间戳 / 会话 id / 绝对路径做 `<ts>` / `<sessionId>` / `<absPath>` / `<uuid>` 令牌替换。不归一化的话，快照在别人机器上、或第二天，都会因为「时间戳变了」而假红，假红的快照很快会被无脑 `--refresh`，防护随之失效。令牌是**类型化**的而不是简单抹平，这样「时间戳字段被误当成字符串透传」这类漂移仍然可见 —— 故时间键走**字段名白名单**（`ts` / `at` / `createdAt`…）而不是「所有大整数」一刀切（会话 id、token 计数、seq 也可能是大整数）。
- **目录扫描而不是清单常量**：新增场景只要建目录就自动纳入，不会因为忘记登记而漏跑（漏跑是无声的，正是最危险的失败模式）。同理，归一化里**刻意保留 `unknown` 帧**而不是过滤掉 —— 上游新增帧类型时正是我们想看见的漂移信号。

`dsh.replay.test.ts` 与 `protocol.wire.test.ts` 的分工：后者用**手写单帧**验证「某个已知形态映射正确」，前者用**整段录制**验证「一次真实会话的整体归一化结果没变」—— 前者挡不住「多帧交互后状态错位」与「上游整体改版」。

---

## 六、持久化版本纪律：`src/main/config/schemaVersion.ts`

数据目录四个 JSON（`settings.json` / `sessions.json` / `cron-tasks.json` / `races.json`）此前**没有版本号**，字段增删只能靠「读的时候顺手兼容一下」散落在各处。后果是「这文件是哪个版本写的」无人能答，旧数据被静默按新语义解读 —— 而这类错误不会抛异常，只会在用户机器上表现为「会话莫名消失」「设置莫名回默认」。

三条纪律（缺一不可）：

1. **单一版本号** —— 所有持久化文件共用一个 `SCHEMA_VERSION`。分文件各记版本会让「整体升级到第几代」失去唯一答案。
2. **append-only 迁移** —— 每代一个 `migrate-vN-vN+1` 函数，**只新增、永不改写**。改历史迁移会让「旧数据 → 当前」的路径依赖代码的当前形态，那正是版本纪律要消灭的东西。
3. **旧文件永不静默改写** —— 迁移前先把原文件另存为 `*.v<N>.bak`，迁移写新文件。用户回退旧版本时仍能读回自己的数据；没有这一步，升级就是单向门。

版本号缺失（历史数据）视为 **v0**，因此每个已发布的旧数据都能被逐级迁移上来，不需要为「无版本号」单开一条特判路径。迁移是**纯函数**（`(data, fromVersion) => data'`，不碰磁盘），落盘与备份由 `runMigrations` 统一处理，于是迁移逻辑本身可以在单测里逐代回放验证。

接入点在 `src/main/index.ts` 的 **`app ready` 之前**（`resolveUserDataDir()` 之后）：必须**先于**任何存储读取，否则存储读到的是未迁移的旧结构。失败不阻断启动 —— 单文件坏了记日志跳过，交各存储既有的「留证 + 回退默认」流程。安全边界：数据版本**高于**程序支持版本时必须拒绝加载，而不是尽力解读。

---

## 七、本地 pre-commit 钩子：`scripts/install-hooks.mjs`

`.git/hooks/` **不进版本库**，克隆下来是空的。若只把钩子脚本提交进 `scripts/`，新克隆的机器上它永远不会执行 —— 门禁就成了摆设。故钩子内容写成**可提交的脚本**（`install-hooks.mjs`），由它负责落到 `.git/hooks/`。当前两步：`pre-commit`（下文）与 `commit-msg`（fix 提交的 `Defect-Class` / `Found-By`、快照期望修改的 `Behavior-Change`）。2026-11-17 之前还装过 `reference-transaction`（`main` 合入回执闸），现已下线并会在 install/remove 时清理旧残留，见 §十五。

钩子职责只做**秒级**检查：对**暂存文件**跑 oxlint 最小规则集（`lint-guard.mjs --staged`）。**为什么不跑全量门禁**：pre-commit 是「写代码当下」的反馈通道，一旦超过几秒，开发者就会用 `--no-verify` 永久绕过它 —— 那时连秒级检查也一起失效。全量检查（typecheck / test / coverage / 卫生门禁）留给 CI。

命令：`node scripts/install-hooks.mjs`（安装，已存在则先备份）/ `--remove`（卸载，仅当是本工具安装的）/ `--status`（查看状态）。

---

## 八、工程约束清单（本轮沉淀）

- **一条约定 = 一个可执行门禁**：写进 `AGENTS.md` 的每条规则都必须有机器判据，且统一编排进 CI。
- **每条门禁必须带 `--selftest` 反例**：证明它真会红，而不是永远返回「通过」（承接契约 205 ①）。
- **棘轮优先于硬阈值**：存量记基线、只减不增，门禁从第一天起就是绿的且有意义。
- **门禁声明只有一份**：本地与 CI 读同一个 `run-gates.mjs` 的 `AGGREGATES`，口径不可能分叉。
- **调度器只编排不判据**：每条门禁仍可单独运行与单独自检。
- **不一次性清理存量**：逐个人工确认、只做 `git rm --cached`、保留磁盘文件，单 commit 可 revert。

**明确不做的事**（对照 dsh 的有意取舍）：不引入 ESLint 全量配置（只用 oxlint 2 条规则 + 基线）· 不设 per-file 100% 覆盖（43 万行存量下不现实）· 不做 dsh 的发布面门禁（publint / NodeNext 等适用于发布库，本仓是单包应用无发布面）· 不做中英双语三元组文档门（既定策略为中文文档、按需撰写）· 快照回放不追求初期全覆盖（先在 dsh / codex 试点，归一化器稳定后再推广）。

---

## 九、验证

- **门禁自检**：`run-gates` / `lint-guard` / `verify-tracked-artifacts` / `coverage-guard` / `notes-guard` 的 `--selftest` **全部通过**（分别覆盖分层·成环·闭包·CI 口径一致性、去重键·计数·棘轮判定、8 条判据规则 + 端到端合成反例、分区归类 + 合成报告 + 棘轮判定、骨架 6 类反例 + 归档冻结）。
- **回放快照**：`npx vitest run test/snapshot` **8 例通过**（2 文件）。
- **持久化迁移**：`npx vitest run src/main/config/schemaVersion.test.ts` **18 例通过**（代次连续、逐级迁移、备份完整、当前代不写盘、高版本拒绝加载）。
- **调度器依赖图**：`npm run gates:list` 打印 **5 个聚合 / 15 条门禁**，拓扑分层正确（`ci-static` L1 十条 → L2 `typecheck:web`；`ci-coverage` L1 两条 → L2 `coverage:guard`；单跑聚合 `wfcard-probe` L1 一条）。
- **实跑 `ci-static`（2026-10-09 记录，当时 8 条）**：8 条门禁中 7 条绿，`lint` 红（2 处基线外新增违规，属**其他对话**的改动，本模块不修）。**2026-10-10 接入 `wfcard:probe`（灰度 `allowFailure`）后为 11 条**，该条单跑实测 `✓ 4.4s exit 0`（探针两态 ALL PASS）。

**待用户实测 / 待办**：CI 文件尚未入库，`pull_request` 触发器需入库后才生效；分支保护勾选 `all-checks-passed` 为 required check 需在 GitHub 侧操作（灰度 2 周后再勾）；77 条存量散落物按清理清单逐条确认后 `git rm --cached`。

---

## 十、测试执行分级与全量入口（契约 417，2026-10-18 追加）

**背景**：全量 Vitest 约 900 个测试文件 / 9000+ 用例。vitest 4 默认 `forks` 池按 `availableParallelism - 1` 起 worker，8 核机器上 7 个 Node 进程会把 CPU 打满，峰值 RSS 1.4GB+；对话内 agent 此前没有分级纪律，容易顺手 `npm test`。

**决策**（用户明确选择 advisory，不做运行时硬拦截）：
- 代理默认只跑定向用例：`npx vitest run <file...>` / `--changed` / `--dir <dir>` / `-t <pattern>` / `npx vitest related <file>`。
- 全量只在 CI/发布闸口、跨切面改动、用户明确要求时升级。
- 人工全量入口：`npm run test:full`（转发 `vitest run`，支持 `--coverage` / 文件过滤）。
- 本地默认并发：`vitest.config.ts` 的 `maxWorkers: process.env.CI ? undefined : '40%'`（8 核 → 3 worker；实测 1/3/7 worker 为 10.7s/5.2s/4.7s，峰值 795MB/1.1GB/1.4GB，3 是拐点）。

**落地**：
- 契约 417 写入 `docs/agents/process.md`，`AGENTS.md` 索引与常用命令同步；engine-onboard skill 的全量指引改为 `npm run test:full`。
- `scripts/test-full.mjs`：跨平台全量入口，透传参数/退出码（信号按 `128 + n`）。
- `scripts/test-policy-guard.mjs`：静态策略门禁，校验 `test:full` 入口、契约 417、AGENTS 索引、skill 指引；`--selftest` 10 组（1 正例 + 9 反例）。
- `typecheck:web` 同时跑真实校验与 selftest；`run-gates` 的 `ci-static` 新增 `test-policy`（真实校验）与 `test-policy:selftest`。

**验证**：`node scripts/test-policy-guard.mjs --selftest` 10 组通过；真实校验通过；`node scripts/run-gates.mjs --selftest` 5 聚合 / 17 门禁通过；`npm run typecheck` 通过；`npm run test:full -- test/packGate.smoke.test.ts` 3 例通过。**未跑全量**（advisory 设计）。Opus 两轮对抗审核：0 阻断 / 0 主要。

---

## 十一、架构体量棘轮：`scripts/arch-budget-guard.mjs`（2026-10-21 追加，契约 452）

**背景与判据（功能设计遗漏收口）**：P5 原方案拟从零建 capability / UI 一致性门禁，实地探测证伪其前提 —— 仓库已有 `src/shared/engineCapabilities.ts` 三态穷举 + conformance/parity 门禁、`src/shared-ui` + `scripts/shared-ui-registry.json` + `check-reuse` R7、CI 三 lane、`coverage-guard`、`install-hooks`、`test-policy-guard`；真实缺口是**没有全仓通用的单文件体量棘轮**，AI 可以继续往 `SessionManager.ts`（2210 分支 / 5011 语句 / 667KB）等上帝对象里塞代码而不被拦。按契约 205「一条约定 = 一个可执行门禁」，补这一条而不是重复造门禁。

**指标与政策**：TypeScript AST 统计 `branches`（`IfStatement` / `ConditionalExpression` / `SwitchStatement` / `CaseClause` / 循环 / `CatchClause` / `&&` / `||` / `??`）、`statements`（`ts.isStatement`，`setParentNodes=true`）、`bytes`（UTF-8）。扫描 `src/**/*.{ts,tsx,mts,cts}` + `mobile/src/**/*.{ts,tsx,mts,cts}`，排除 `*.test.*` / `*.spec.*` / `*.d.ts` / `*.d.mts` / `*.d.cts` / `__fixtures__/` / `fixtures/` / `node_modules|dist|out|.git`，symlink 跳过。政策 **400 / 2000 / 200000**；实测 756 个产品文件全扫约 2.6s，25 个越界（3.3%）。200KB 这一层专门兜住 `src/shared/types.ts` 这类「分支极少、体积巨大」的类型 god-file。

**棘轮与账本**：存量 25 条进 `scripts/arch-budget-baseline.json` 祖父基线（从冻结 HEAD `74b33f7f` seed，**绝不从共享脏工作树 seed**）；`history` 是唯一权威，`grandfathered` 是它的投影，加载时按路径重放并逐条逐指标比对，手改数字不追加记录即红（契约 205④）；下调/剪除自动追加带日期的 `lower` / `prune` 行，上涨/新增债必须 `--accept-regression <path> --reason "<理由>"` 追加 `accept` 行。

**fail-closed 与写读同口径**：基线缺失/损坏/policy 或 parser 版本不一致/parse error/空扫描根/非法路径/超长理由/并发改写一律拒绝且零写入。`seedBaseline` 与 `planBaselineUpdate` 写入前逐路径调用 `isValidBaselineKey`（`src/` 或 `mobile/src/` 前缀、POSIX 规范化、拒绝整键 `__proto__`/`constructor`/`prototype`），与 `parseBaseline` 共用同一套判据；`grandfathered` 用 null-prototype，成员判定一律 `Object.hasOwn`，`hasOwnProperty` / `toString` 等原型名不能伪装成祖父条目。`writeBaselineAtomic` 用 pid + 自增序号唯一 tmp、加载后改写检测、EPERM/EACCES/EBUSY 有界退避（与应用侧 `atomicFile` 同预算），清理失败不覆盖原始错误。

**接线**：`package.json` 的 `typecheck:web` 在 `ui-guard` 之后、`agents-md` 之前执行 check；新增 `arch:report` 只读清单；`scripts/run-gates.mjs` 新增 `arch-budget:selftest` 并加入 `ci-static`（5 聚合 / 21 门禁）。接线用例硬断言「该段精确等于 `node scripts/arch-budget-guard.mjs`」（追加 `--report` / `--selftest` 会静默降级门禁）、出现次数为 1、label 含 arch-budget。

**验证**：`node scripts/arch-budget-guard.mjs --selftest` **257 项**通过；`npx vitest run scripts/arch-budget-guard.test.ts` **122/122** 通过；冻结 HEAD 树 check 与 `--update-baseline` 均 exit 0 且基线 byte-identical；`node scripts/run-gates.mjs --selftest` 5 聚合 / 21 门禁通过；`oxlint --type-aware` 0 诊断；契约 203 变异自检（删新增越界检测 / 删祖父增长检测 / 删写路径校验 / 删 `Object.hasOwn` / 删原型键校验均精准转红）。按契约 417 **未跑全量**。

**运维边界（如实声明）**：当前共享脏工作树有 15 条其他会话的在途增长/改名，`npm run typecheck` 会红；对应会话需重构降回基线，或确认合理后 `--update-baseline --accept-regression <path> --reason "<理由>"` 留痕。本变更未回退、未吸收他人在途改动（契约 359/368）。三个新文件（guard / test / baseline）必须与 `package.json`、`run-gates.mjs` 一起入库，否则 `typecheck:web` 会以「基线缺失」失败。

---

## 十二、架构治理 P0/P1：依赖方向 / 引擎字面量 / 契约绑定 / 暂存区干净检出四道门禁 + 场景测试骨架（2026-10-23 追加）

**背景与判据（工程护栏的功能设计遗漏补齐）**：用户先要求「分析 CyberSlots 架构有何要调整之处」，以赛马模块 git 历史为证：赛马路径 feat 后第一次修正中位数约 2 天，9–10 月窗口 **65% 的赛马提交是其他功能顺带改到的**；根因归纳为三条 —— 同一事实在多处实现（主进程 / IPC / RPC / 桌面 / 手机各写一遍）、功能用标记字段渗进核心（`SessionMeta.raceId` 在 `SessionManager` 有 45 处引用）、测试把真正出事的接缝 mock 掉（`src/main` 54% 测试使用 `vi.mock`，无一条 create→send→race→deliver→restart 旅程）。用户随后要求「实施」。本轮只落 **P0（四道可执行门禁）** 与 **P1（场景测试骨架 + 赛马全链样板）**；P2 起的结构性重构（赛马状态机 / selectors / repository、ops 层、SessionPolicy、EngineProfile、回合内核）依赖这两层安全网，尚未开始。

**① 依赖方向门禁 `scripts/check-deps.mjs`**：AST 解析 `src/**` + `mobile/src/**` 的静态 import / re-export / 动态 import，按层判定七条规则 —— D1 `src/shared` 只许依赖 shared 自身；D2 `src/renderer`、`mobile/src`、`src/preload` 禁 import `src/main`；D3 `src/main/engine` 禁 import `race` / `cron` / `remote` / `ipc`；D4 `src/main/race`、`src/main/cron` 等功能模块只许 `import type` 内核模块；D5 `src/main/engine/<engine>` 适配器互不 import；D6 `race` / `cron` 不被其他功能反向依赖；D7 不新增文件级 import 环。扫描 798 个文件 / 5044 条边，存量 8 条违规（D4×5 / D5×3）+ 5 个文件环进 `scripts/deps-baseline.json`，只减不增；`--selftest` 覆盖 D1–D7 正反例与棘轮三态，`--update-baseline` 上涨必须显式 `--accept-regression --reason`。

**② 引擎字面量比较棘轮 `scripts/check-engine-literals.mjs`**：逐文件统计 `engine === 'x'` / `!==`、`switch (engine)` 的 case、`[..].includes(engine)` 三类硬编码，EngineId 从 `src/shared/types.ts` 运行时解析（解析不到 fail-closed，防解析器静默空扫）。存量 309 处 / 43 个文件进 `scripts/engine-literals-baseline.json`；落地时把 `src/main/engine/compactionHistory.ts` 的 7 处引擎分支改为查表（`NATIVE_COMPACTION_READERS` / `FILE_FORK_HANDLERS` / `MAX_IMAGES_BY_ENGINE`），存量降至 308。修复方向仍按契约 311/450 走 `engineCapabilities` 具名谓词或 `capabilityOf`。

**③ 契约绑定门禁 `scripts/contract-verify.mjs`**：解析 `docs/agents/*.md` 的编号契约，扫描测试文件与门禁脚本里的「契约 N」点名；生产代码里的点名不算绑定。451 条契约中 93 条被测试/门禁点名、358 条未绑定进 `scripts/contract-verify-baseline.json`（只减不增）；新契约必须被测试点名，或在 `scripts/contract-verify.json` 登记 `verify`（测试/门禁 id）+ `owner`，否则红。`--selftest` 覆盖「生产点名不算 / manifest 腐烂 / 非法条目 / 棘轮」。

**④ 暂存区干净检出 typecheck `scripts/staged-typecheck.mjs` / `npm run check:staged`**：把 `git diff --cached` 导出到临时目录（只含暂存内容，不含工作树未暂存改动），按触及路径选择 node / web / mobile 配置跑 `tsc`，专拦「工作树里有、暂存区里没有」的并发提交缺依赖（`e108dafa` / `523b696b` / `ce95bcdf` 类事故）。`--selftest` 覆盖漏暂存依赖→红 / 补齐→绿 / 无关暂存→跳过 / 项目选择；对真实仓库 `--all` 跑三套 tsc 通过。重门禁不进 `ci-static` 真跑（CI 本就是干净检出），只把自检接入。

**⑤ 接线**：`scripts/run-gates.mjs` 新增 `deps:selftest` / `engine-literals:selftest` / `contract-verify:selftest` / `staged-typecheck:selftest` 四条自检并加入 `ci-static`（5 聚合 / 30 门禁）；`package.json` 的 `typecheck:web` 链在 `notes-guard` 之后接入 `check-deps` / `check-engine-literals` / `contract-verify`，另增 `check:staged` / `check:deps` 脚本。

**⑥ 场景测试骨架 `test/scenario/`**：`harness.ts` 用**真实** `SessionManager` + **真实** `RaceManager`/`RaceOrchestrator` + 脚本化假引擎（按 prompt 特征返回规划 / 反驳 / 最终方案 / 审计裁决正文），数据落临时 userData，重启即在同一目录重建一套服务；引擎事件经 `SessionManager.onEngineEvent` 私有接缝注入、适配器经覆盖 `buildAdapter` 私有接缝替换（`SessionManager.modelHeal.test.ts` 先例）。`race.journey.test.ts` 三条旅程：J1 全链完赛 `delivered` + 同一 `RaceGroup` 经桌面 selector 与 `toRemoteRaceGroup` 双端读数一致 + 重启终局不变；J2 judging 等待决策时重启不误判为被打断、重启后可继续采纳到完赛；J3 building 进行中重启双端一致标记被打断、`resume` 重跑当前环节后完赛。

**验证**：四道门禁 `--selftest` 与真跑均通过（deps 8 条存量 / 5 个环、engine-literals 308 处、contract-verify 358 条存量）；`npx vitest run test/scenario` **3/3 全绿**（约 48s，真实时钟）；契约 203 可失败性自检：把 `raceMemberStatus` 改成恒返回 `waiting` 后 J3 在成员状态断言处转红，删除变异文件后恢复全绿；`npm run check:staged --all` 三套 tsc 通过；`lint-guard` 通过（178 / 基线 188）；按契约 417 **未跑全量**。`typecheck:web` 仍被并行会话在途 `arch-budget` 违规阻断（`KimiKapAdapter` / `SettingsView` / `MessageItem` / `shared/types.ts` 等），与本轮无关，已在对应会话处理。

**边界（如实声明）**：场景骨架目前只覆盖赛马一条功能链；`SessionManager` 没有正式适配器注入口，测试走私有方法覆盖（最小生产改动应是构造参数 `adapterFactory`，本轮未改生产代码）；`RaceManager` 的回合结算窗为真实 2s，单条旅程约 16s，后续可在 ctor 增加 `settleMs` 选项缩短。J2 的变异检验显示「重启前不落盘」仍然绿 —— 说明该用例不依赖 `disposeAll` 显式落盘，不能当作持久化完整性的证明。

## 十三、架构治理 P2/P3 + stream-kernel 流内核收口（2026-10-23 追加）

**背景与判据（功能设计遗漏补齐与架构收口）**：P0/P1 门禁与场景骨架落地后，继续处理「同一事实多处实现 / 功能标记渗进核心 / 双端各写一份」的存量问题。P2 先收赛马：`src/shared/raceMachine.ts` 把 14 个命令的准入收敛为 `COMMAND_STAGES` + `EXTRA_RULES` + `raceCommandAllowed` / `raceTerminalPatch`，编排器 15 处、RPC 12 处内联状态闸全部委托；`RaceRepository` 把 `races.json` 收为版本化信封（`schemaVersion` + 旧裸数组迁移 + 更高版本拒绝加载 + 载入期对账纯函数 + 终态统一 `raceTerminalPatch`）；`raceCircuitRank` 成为桌面 RaceCircuit / MissionControl 与手机 RacePage 的单一阶段秩；手机赛马 wire 类型改 `@shared` 再导出。P3 持久化：`schemaVersion.ts` 新增 `.schema-versions.json` sidecar，顶层数组的 `sessions.json` / `cron-tasks.json` 不再每次启动备份+重写；`settings.json` 落盘保留 `schemaVersion`；新增 `@shared/sessionPolicy`，`SessionManager` 的 retry / suspend / archive / worktree / usageRollup / family / unattended 共 9 组策略型 `raceId` 分支改走 `policyOf`。

**stream-kernel（合流 `b45ae4fa`）**：`src/shared/streamItems.ts` 的 `buildRenderItems` / `renderItemEqual` / `streamItemKey` 与 `src/shared/agentState.ts`、`src/shared/subagentTranscript.ts` 构成流渲染纯逻辑单源；桌面 `src/renderer/src/components/stream/` 收口 `TranscriptItem` / `TranscriptPane` / `ToolRow` / `WorkedRow` / `ActivityGroupSummary` / `TailWindowed`；`src/shared-ui` 收口 `SubagentResultSectionView` / `SubagentStatsView` / `ThinkingRevealWindow` / `AgentOrbitRing` / `RowIconSlot`；`MessageItem` 与 `SubagentTranscript` 的 ESM 环已拆开。新增 `test/streamKernel.imports.test.ts` / `test/transcriptCrossEnd.parity.test.tsx` 与 `typecheck:tests` / `stream-kernel:guard`，并接 `ci-static`。

**验证**：四端 `tsc`（node/web/mobile/tests）0 错误；`check-reuse` OK（1858 文件 / R1 115 符号）；定向 18 文件 145 例、复审关联 5 文件 55 例、`remoteService` 18 文件 113 例全绿；`arch-budget` 因共享工作树其他会话持续写入出现基线增长（非本对话文件），待并发会话收口后统一刷新。按契约 417 **未跑全量**。**边界**：Step D `useMobileSessionStream` 经评估无法在不改变行为前提下与 SessionPage 的定位/窗口提交事务共用，未硬做，决策记录见 `.agents/notes/implemented/architecture/2026-10-23-mobile-session-stream-extraction.md`。

## 十四、门禁体检与可信度修复（2026-11-03 追加）

**背景与判据（工程护栏收口，非产品新功能）**：用户要求「检查 typecheck 和单测等门禁检查是否有问题」，随后要求「问题都处理掉」。体检结论是门禁并未全绿，且**红灯互相遮蔽**：`check:ci:static` 默认 failFast 只跑 4/33 条即中止（报告读起来像「只有 lint 有问题」）；`typecheck:web` 是一条 14 段 `&&` 链，`arch-budget` 一红，后面 9 道（含 `contract-verify`）根本不跑 —— 契约 506 的红就是这样被藏住的；`typecheck:tests` 只 include 6 个文件，套件的语法错误在类型检查里完全看不见；全量单测 7 文件 13 例红、另有 1 个套件因语法错误整包不可加载；覆盖率 lane 因插桩超时拿不到数据。属「门禁只按『每条规则有可执行门禁』规划，未按『门禁互相遮蔽 / 测试必须能红 / 棘轮账本跨分支合并对账』规划」的工程护栏收口。

**① 坏测试重写（契约 203）**：`test/conformance/lifecycle.conformance.test.ts` 自 `59cacbee` 起是「少一个 `() => {` + 5 个 `expect(true)` 占位」的不可运行骨架（suite 0 例可跑），重写为真实 5 用例 —— 终态恰好一次 / 终态晚于 `turn.started` / cancel 兑现全部 pending / dispose 清算在途 / 迟到旧代帧不改判，走 `FakePiChannel` 与生产同一条适配器事件路径。`src/main/fs/browse.test.ts` 的 `it.skip` 写在用例体内（Vitest 4 抛 `Calling the test function inside another test function`），改为独立临时目录 + `ctx.skip()`，且不再用 `catch` 吞掉断言失败。

**② stale 测试对齐现行契约（不是产品回退）**：`ContextOverflowRail`（行条单一壳 + `empty:hidden`，契约 492）、`JudgePanel.preJudge`（补 `sessions` meta 才能走 `sliceInheritedHistory`）、`piPermission` / `moreMenu`（契约 479 单档隐藏 + codex 三档权限面）、`race.journey`（契约 483「零改动不得判 PASS 交付」→ 场景真落盘 + 写工具直报）。

**③ 场景骨架（`test/scenario/harness.ts`）**：补 `settings.shadowGit` —— 缺键会让 `minFreeBytes` 读成 `undefined`，被当成「磁盘不足」静默跳过快照，Builder 的改动摘要恒为空（契约 483 直接判零改动）；脚本引擎新增 `{ text, writes }`，先等回合前快照落地再真实写盘并补发 `tool.upsert` 回执，J1–J4 四条旅程（含旧版裸数组 `races.json` 升级为 v1 信封）全绿。

**④ 棘轮账本与契约绑定**：`arch-budget` 对 `OmpAdapter`（契约 506 的 24 行）与合并后 `Composer` 的实测增量走 `--accept-regression` 并写带日期的历史行；合并后**按实测重新对账**，不把并发会话在途改动固化进基线（`--update-baseline` 顺手要收紧的 `SessionPage` 一档已原样退回，与第十二节「绝不从共享脏工作树 seed」同一条纪律）。`contract-verify.json` 为契约 505（Kap wire 代际三层选路，verify = `kapWireProtocol.test.ts` 42 例 + `KimiKapAdapter.test.ts`）、506（omp 后台任务终态边界）、507（双端输入框原地上浮）补强绑定。

**⑤ lint 与静态守卫清理**：删 8 处未使用导入/变量（`catalogCommandService` / `queueCommandService` / `sessionRuntimeStore` / `adaptedRpcHandler` / `remoteHost` / `composition/desktop` 等）；两个 Phase X 归档脚本（模板字符串里嵌未转义 ``` 围栏、从来不是合法 JS，产出物已是同名 `.md`）显式移出 lint 扫描面并写明理由，另修 2 个归档脚本的未用变量；lint 基线 188 → 153 收紧。`scope:selftest` 把「中文示例 pattern 去匹配英文路径」的错误断言改成真值/反例三条；`rpc-parity` 的 `useQueueDrag` 接线改 `client.call.bind(client)`，动态 method 不再记成 unresolved。

**⑥ 覆盖率 lane 复活**：`SessionPage.questionJump` 是 CPU 密集的几何替身用例，v8 插桩下单例 17~70s，原 45/60s 预算必然超时且中途 abort 会留下跨用例污染；套件级与逐用例预算统一 180s（≈2.5× 实测上界，断言强度不变），覆盖率六分区全部不低于基线。

**⑦ 两处产品缺陷**：`TowerPill` 离场 210ms 落账定时器在卸载时未撤销，迟到 `dismiss` 会把下一条同签名行条误标为已关闭（`useRef` + 卸载 cleanup）；`chatStore` 的 outbox 防抖落盘在 preload 桥缺失（单测 / 早期启动）时直接调 `window.cyberslots.outboxSave`，从定时器抛 uncaught TypeError 把全绿套件的退出码打成 1（`typeof` 守卫）。

**验证**：`node scripts/run-gates.mjs ci-static --no-fail-fast` **33/33 通过、失败 0、跳过 0**；`npm run test:full` **14396 例 / 0 失败 / 25 跳过**（连跑两轮一致）；`coverage:guard` 六分区全部不低于基线；`typecheck` 四配置 0 错误；`scope:check` 通过。

**边界（如实声明）**：本轮只修红灯与可信度，**未改门禁编排** —— `check:ci:static` 仍默认 failFast、`typecheck:web` 仍是长 `&&` 链（报告失真与互相遮蔽的结构性风险仍在，建议后续把 `contract-verify` / `agents-md` 从链里拆成独立门禁并让 `ci-static` 默认 `--no-fail-fast`）；`typecheck:tests` 仍是 6 文件抽样，未改为全量。共享工作树里其他会话的在途改动（`chatStore` / `remoteStore` / `SessionPage` 的 Workflow 行条关闭记忆、未提交的契约 505 正文等）不属于本对话改动面，其增长需由对应会话自行 accept。

## 十五、工程门禁两项退场：改动面 worktree 硬边界与 `main` 合入回执闸（2026-11-17 追加，非产品新功能）

**背景**：P0 止血闸时代加过两道「代理纪律」型硬约束，上线后都没有换来一次真实收益，按用户决策退场 —— ① `scripts/scope-guard.mjs --init` 拒绝在主工作树做代码型声明（只放行 `--doc-only`）；② `reference-transaction` 钩子把 `refs/heads/main` 绑到 `scripts/land.mjs` 合入回执。

**判据**：两道闸都是**本机纪律装置**，不是产品能力。① 本仓自带 worktree 功能，是否隔离属用户按需决定（原话：「需要时我自己在 worktree 里启动对话即可」），工具链不该替用户选；② 回执闸只在本机生效（CI 不装钩子、`.git/hooks` 不入库），上线后唯一一次推进 `main` 走的是 `CS_LAND_BYPASS_REASON` 旁路 —— 正是引入它的那次提交本身（`f66346c3`），正常提交零次，旁路一多便退化成流水账。

**落地**：
- **① 改动面声明去门槛（`scripts/scope-guard.mjs`）** —— 删除 `isMainWorktreeDir` 判定与拒绝分支（原「P0 硬边界：代码型会话必须在独立 git worktree 中开展」），连带删除只服务于该逃生门的 `--doc-only` 模式（模板不再写 `mode` 字段、check 不再做非文档降级）；`--selftest` 改为钉「主工作树内 `--init` 成功 / 重复 `--init` 不覆盖 / init 后 check 通过」。契约 588。
- **② `main` 合入回执闸下线（删除 `scripts/git-hooks/reference-transaction.mjs`）** —— `install-hooks.mjs` 不再安装该钩子，并在 install/remove 时清理旧版残留安装与 `.git/cs-hooks` 镜像副本（只动带归属标记的）；`land.mjs` 保留为**手动**合入工具（`ci-static` + `vitest related` 后 ff，仍拒绝在主工作树运行），回执 `<git-common-dir>/cs-land-receipts/<sha>.json` 降级为证据留痕、不再有钩子读它；旁路账本两助手抽到 `scripts/lib/gitBypass.mjs`（`commit-msg` 与 `health-report` 共用）。契约 589。
- **③ 连带收口** —— `run-gates.mjs` 删掉 `reftx:selftest` 声明与它在 `ci-static` lane 的位置（67 条门禁）；`AGENTS.md`「隔离与回退优先」改为「回退优先」（隔离 worktree 不强制）。

**验证**：`install-hooks` / `commit-msg` / `health-report` / `land` / `precommit-guard` / `run-gates --selftest` 全绿；临时仓库真链路 —— 装新钩子后 `main` 上 `git commit` 成功，裸 `fix` 提交仍被 `commit-msg` 拒（另一道闸未被误伤）；`npm run typecheck` 0 错误、`oxlint` 干净、`scope:check` 全部改动在允许面内。

**行为口诀**：**「worktree 由用户自选，合入回执退成证据；本地只剩秒级两道钩子」**。

## 十六、仓库卫生门禁补「大小写冲突」硬判据 + 打包入口 CLI fail-closed（2026-11-27 追加，契约 702/703/704）

**背景（用户三项问题报告，Windows 10 真机 / git 2.27.0 / HEAD `5a39afea`）**：

1. `scripts/pricing-check.mjs` 在 Windows 上必然失败（`node scripts/pricing-check.mjs --selftest` 退出码 2，报 8 条 `Could not resolve "D:democyberslots/src/main/usage/pricingPages.ts"`），且挂在 `typecheck:web` 链上、`pack:dir` 只把它降为告警 —— 门禁红着而打包「全绿」，潜伏多日。
2. `docs/adrs/` 有一对**仅大小写不同**的已跟踪条目，Windows 工作区因此永久显示「已修改」，`git diff --stat` 报 287 行假变化。
3. `scripts/dist.mjs` 对未登记参数静默放行 —— 想只做占用探测（`--dir --check`）却启动了一次完整打包，与另一路 `pack:dir` 并发 `emptyDir` 同一产物目录。

**判据**：①按纯代码 bug 处理（实现把本机路径直拼进 ESM 字符串字面量，与既定设计不符）→ 入避坑模式 BP-PROC-010，不进功能列表；②③按**功能设计遗漏**补：仓库卫生门禁的判据面只按「一次性散落物文件名」规划，从未规划「大小写不敏感文件系统上两条目争同一物理路径」；打包入口的 fail-closed 严格性只覆盖平台旗标（`pack-target.mjs`），普通开关仍按白名单「认得的才生效」，且没有「只探测不打包」的正式入口。

**落地**：

- **大小写冲突硬判据（`scripts/verify-tracked-artifacts.mjs`）** —— 新增 `findCaseCollisions`：`git ls-files` 结果按小写归一分组，`length > 1` 即命中；`cmdCheck` 在散落物判据**之前**先跑它，命中即 `exit 1` 并逐组点名（≤20 组，其余计数省略），附处理指引「`git mv` 改名，**别只 `git rm --cached`**（Linux/macOS 检出时会丢文件）」。这是本门禁**唯一不进基线**的判据（大小写冲突没有「存量豁免」的道理，`tracked-artifacts-baseline.json` 只管散落物）。`--selftest` 用 `git update-index --add --cacheinfo` 往临时仓库索引注入 `docs/CaseCollision.md` ↔ `docs/casecollision.md` 一对合成反例，**在大小写敏感的 Linux 上也能证明判据真会红**（不需要物理双文件）。
- **存量修正** —— 两份内容不同的报告里，「Phase X … Final Status Report」那份 `git mv` 为 `docs/adrs/phase-x-execution-report-final-status.md`（避开既有 `phase-x-final-status-report.md`），`PHASE-X-COMPLETE-EXECUTION-REPORT.md` 原样保留 —— 两端检出都不丢文件，也不再用 `rm --cached` 那种只摘索引的坏修法。
- **打包入口参数 fail-closed（`scripts/dist.mjs` / `scripts/pack-target.mjs`）** —— 详见 [04-13-packaging.md](04-13-packaging.md) 的 2026-11-27 小节：白名单与 profile 清单下沉 `pack-target.mjs` 单一真源，`parseDistArgs` 对未登记开关 / 多余位置参数 / `--profile` 缺值非法 / 冲突组合一律抛 `DistUsageError` 并以退出码 `2` + 用法结束；新增 `--check` 只探测开关（首道占用闸口后即返回）；告警档有失败时 done 行带 `（注意：N 项告警档未通过）`。
- **路径字面量生成收口（`scripts/pricing-check.mjs`）** —— `buildBundleEntry(root)` 先把 `\` 统一转 `/` 再 `JSON.stringify` 生成每条导出路径（同时规避 `replaceAll` 对 `$` 替换序列的特殊解释）；`--selftest` 增 Windows 反斜杠与含 `$` 路径两条反例；新增 `test/pricingCheck.script.test.ts` 用真实 `esbuild.transformSync` 验证生成物能过 TS 解析，并登记进 `test/tsconfig.json` 显式列表。

**验证**：`node scripts/pricing-check.mjs --selftest` → `selftest OK`；`node scripts/verify-tracked-artifacts.mjs` → 通过（索引 5985 / 违规 1 / 基线 1，大小写冲突 0 组）；`--selftest` → 通过（判据面 9 条规则、端到端合成反例 8 个、大小写冲突 1 组）；`node scripts/dist.mjs --dir --check` → `占用探测通过` 后 exit 0（零构建），`node scripts/dist.mjs --dir --bogus` → 未知参数 + 用法 exit 2；`npx vitest run test/packTarget.test.ts test/pricingCheck.script.test.ts` → 2 文件 / 23 例全绿；`npm run typecheck:node|web|tests` 通过（`typecheck:web` 内含 `pricing-check --selftest` 等全链静态守卫）。按契约 417 **未跑全量**；Windows 真机三项复现**待用户实测**。

**行为口诀**：**「索引里不许有只差大小写的两条目；本机路径进代码字面量先转 POSIX 再 `JSON.stringify`；打包入口的每个开关都得登记 —— 打错参数直接退出码 2」**。

## 十七、全量门禁清扫：四 lane 一次跑齐 · 两处真缺陷修复 · 棘轮账本随最新代码对齐（2026-11-27 追加，非产品新功能）

**背景**：用户要求「跑全量 typecjeck 和单测等门禁，有问题则解决」。当时工作区有多个对话并行推进（Antigravity 额度查看、SideChat 权限、屏幕投送等），本次只做门禁侧：把 `ci-static` / `platform` / `ci-behavior` / `ci-coverage` 四条 lane 全部跑穿，把每个红点先归到「真缺陷 / 账本滞后 / 他会话在途」三类，再分别处理。

**判据（三类分账，均不进功能列表）**：

- **纯代码缺陷两处** —— ① K4 压缩内核在「同回合内新一轮压缩取代在途卡」时，把**刚被取消的旧卡 id** 分配给了新卡，卡对生命周期、`turn-ended` 收尾与去重计数全部失真（`compactionKernel.model.test.ts` 的 fast-check 属性用例打出反例：`c-1` 先 `canceled` 又 `in_progress`）；② `desktopEventProjector` 的 stream 投影按 `ui[sessionId].messages` 必有取值写死，缺该字段的 ui 条目（队列态占位 / 最小替身）会让**整批信封派发**抛 `TypeError: Cannot read properties of undefined (reading 'length')`。
- **测试基建一处** —— `SessionManager.steerEcho.test.ts` 的 `afterEach` 只 `rmSync` 不先 flush / dispose，满载下写盘微任务仍在飞，清理撞 `ENOTEMPTY` 连带整包红。
- **账本 / 期望滞后一批** —— 并行会话已合入的代码没有同批收紧棘轮账本与回放期望：`engine-compatibility` 存量基线留着 14 条已不存在的旁路身份、`engine-retry-codes.json` 冻结表缺 `not-upgradable` / `npm-failed` 且 `antigravity-upstream-terminated` 的瞬时判定未翻边、认证台账 `dsh@0.2.2-rc.5` 的 `evidenceSha256` 与回放期望不同源、`dsh/background` 期望缺公告标题字段，另有认证清单 / 兼容横幅 / CLI 升级闸 / 赛马完赛角色数等**其他会话功能**的陈旧期望。这类只做对账，不写功能描述。

**落地**：

- `src/main/engine/ir/compactionKernel.ts`：`started` 分支分配 `cardId` 时排除 `existing?.cardId`（刚被取代的那张），取代语义固定为「旧卡 `canceled` + 新卡新 id」；`src/main/engine/ir/compactionKernel.model.test.ts` 增确定性回归用例 `superseding active manual card with a new compactionId allocates a fresh cardId instead of reopening the canceled card`（断言旧卡先 canceled、`second.cardId !== first.cardId`、`turn-ended` 只收新卡）。
- `src/renderer/src/store/desktopEventProjector.ts`：改 `curUi?.messages?.length`（字段缺省按 0 计），`src/renderer/src/store/chatStore.bgTimeoutKick.test.ts` 四例恢复。
- `src/main/engine/SessionManager.steerEcho.test.ts`：`afterEach` 先逐个 `flushMessageWrites()` + `disposeAll()` 再 `rmSync(..., { maxRetries: 10, retryDelay: 50 })`。
- 账本对账：`scripts/engine-compatibility-engine-tests-baseline.json` 删 14 条僵尸身份（按三面扫描结果逐条保留仍存在的）；`CS_RETRY_CODES=refresh` 重生成 `scripts/engine-retry-codes.json`；`scripts/engine-certification-ledger.json` 的 dsh `evidenceSha256` 随 `test/snapshots/dsh/background/expected.json` 重算；`scripts/engine-fixture-baseline.json` / `scripts/engine-onboarding-baseline.json` 前移到含同批证据的提交；`lint` 面清掉两处新增未用变量（`src/main/app/sessionDispatch.ts` 的 `RaceArtifactSelection`、`src/main/engine/engineEventOwnership.test.ts` 的 `TYPES_SRC`）。
- **逾界纪律**：只改本会话声明面内文件；其他对话在途的文件出现在越界清单里时只点名归属，不回退、不改写、不替对方提交（契约 359）。
- **规范沉淀受限**：「压缩卡被取代后不得复用已终态 cardId」本是跨引擎卡生命周期的通用不变式，但 `docs/agents/engine.md` 的体积预算只剩 2 字节（162871 / 162873，只减不增），本次不动预算文件，故只在本节与回归用例里固定判据，契约编号待后续代码会话腾出预算后再补。

**验证（终态，均在最后一次本会话编辑之后）**：

- `node scripts/run-gates.mjs ci-static --no-fail-fast` → **69/69 exit 0**（四段 `typecheck`；`lint` 违规 124 ≤ 基线 131；`engine-compatibility` 报 `stock=107 baseline=107 added=0 removed=0 zeroBypass=0`；`engine-fixture` / `engine-onboarding` / `engine-parity` / `wfcard:probe` 等全套守卫与自检全绿）。
- `node scripts/run-gates.mjs platform --no-fail-fast` → **45 文件 / 850 通过 / 1 跳过，exit 0**。
- `node scripts/run-gates.mjs ci-behavior --no-fail-fast` → **1786 文件（1784 通过 / 2 跳过）· 20346 例通过 / 25 跳过 / 0 失败，exit 0**；跳过的两个文件是环境变量门控的 live 烟测（`src/main/engine/omp/OmpAdapter.smoke.live.test.ts`、`src/main/remote/_probeDeferBytes.test.ts`）。
- `node scripts/run-gates.mjs ci-coverage` → 采集跑完（Statements 77.89% / Branches 72.30% / Functions 73.48% / Lines 81.07%），lane **未绿**：6 文件 16 例失败全部落在并行会话的在途改动（`src/shared/antigravity*`、手机 `SelectSheet` / `SessionComposerFooter.antigravitySwitch`、桌面 `Composer.addMenuAccount`、`src/shared/sidechat`），`coverage:guard` 另报 `src/shared-ui 99.44% < 基线 100%`（并行会话新增的 `src/shared-ui/components/QuotaChannelSummaryView.tsx`）；`test/snapshot/kimi.replay.test.ts` 在满载派发下 1 例 `idleStatusCount` 时序抖动，独立重跑 **50/50 全绿**。该 lane 的收尾需待并行会话合入后复跑。
- 定向复核：`npx vitest run src/main/engine/ir/compactionKernel.model.test.ts src/renderer/src/store/chatStore.bgTimeoutKick.test.ts src/main/engine/SessionManager.steerEcho.test.ts` → **3 文件 / 20 例全绿**。

**行为口诀**：**「门禁红了先分账：真缺陷改代码、账本滞后收账本、他会话在途只点名 —— 四条 lane 跑到终态，才算收尾」**。

## 十八、性能治理体系：单一预算真源 · 全链路 `perf.*` 遥测 · P1–P7 静态卫生 · 确定性预算/包络回归 · 扩展点防腐化（2026-12-08 追加，契约 785/786）

**背景**：用户先问「近期性能优化做了很多次，为何如此频繁地出现性能问题？反思架构与门禁该如何优化」，随后追问「本项目以后还会做大量新功能，不会改着改着把性能架构改坏了吧？怎么防范？」。

**判据：功能设计遗漏（工程护栏盲区，非纯代码 bug）**：

- **观测偏科** —— 既有 `deviceMonitor` / `diagnostics` 只认「整机 CPU/内存 ≥90% 持续 15s」。2026-12-02 整机仅 41%（渲染单核 100%、93 个应用进程）、12-06 V8 堆 3.3GB OOM、12-07 大会话切换阻塞 3–5 秒，三场均未触发告警；主进程缺 Event Loop / `large_object_space` / `app.getAppMetrics()` 观测，渲染层无性能 scope。
- **门禁零性能面** —— 30+ 静态门禁与 23 份基线几乎不覆盖运行时性能与内存红线，测试夹具规模比真机小 2–3 个数量级；近 3 个月 14 次带尾注的性能修复中 11 次（79%）由用户发现。
- **扩展点默认无界** —— 新引擎事件、远端推送、IPC/RPC 通道与消息大载荷没有编译期约束；新功能开新目录/新 Store/新事件即可绕过老热路径黑名单。

**落地**：

- **单一预算真源与窗口聚合（`src/shared/perfBudgets.ts` / `perfWindow.ts`）** —— 采集下限、告警预算、5 分钟窗口、分级节流（主进程 Event Loop 30s / 内存与进程 60s / 渲染 jank 30s / 手机 60s）与 IPC/RPC 长通道覆写集中声明；定长对数直方图用单调钟 `performance.now()` 输出 p50/p95/max，观测间隔超过 3 个窗口周期自动作废；`CS_PERF_LOG=0|off` 全关停（桌面经加载 URL `csPerfLog=off`、手机经公开设置只读投影传递，主进程日志入口再兜底丢弃 `perf.*`）。
- **三端遥测（只写既有 `main/renderer/mobile-*.jsonl`，不新增分片）** —— `src/main/system/perfMonitor.ts` 采 Event Loop lag/ELU、V8 `oldSpace`/`largeObject` 与 `app.getAppMetrics()` 进程画像（30s 内部轻采样、5 分钟窗口落盘 1 条；压力越阈 60s 节流并联动 `createDiagnosisTrigger`）；`ipcHandle` 统一计时写 `perf.ipc`；`messageStore` 冷加载/淘汰抖动与慢算价写 `perf.store`；渲染 `src/renderer/src/log/perfMonitor.ts` 覆盖 longtask、rAF 掉帧、切会话、projector storm 与常驻抖动（仅可见页采样）；手机 `perf.mobile` 仅越阈 `warn` 且 ≥60s 节流。告警只记摘要，严禁正文、payload、事件流、凭据与进程命令行。
- **静态卫生门禁（`scripts/perf-hygiene-guard.mjs`，P1–P7）** —— P1 热路径同步 FS；P2 造新引用 Store selector（放行原始值 selector，`ScheduledView` 合法布尔 selector 不动）；P3 非对话目录读 `.messages`/`pinHistory`；P4 驻留展示字段裸 `.slice()`/`.substring()`（排除数组浅拷贝）；P5 整对象 `JSON.stringify` 缓存键；P6 裸 `setInterval`/`ipcMain.handle`/`webContents.send`；P7 模块顶层无界命名缓存。祖父基线 `scripts/perf-hygiene-baseline.json` 去重键不含行号、只减不增；永久冷路径仅规则绑定注解（`// perf-hygiene-allow[P1]: <理由>`）并受 `maxAllowDirectives` 棘轮，临时豁免走 `scripts/perf-hygiene-exemptions.json` 的 `owner`/`reason`/`expiresAt`（过期即红）；历史扩面只能显式 `--accept-expansion --reason` 留痕。接入 `typecheck:web` 与 `ci-static`（含 `--selftest`）。
- **确定性回归（`test/perf/perfBudget.test.ts` / `perfArchitectureInvariants.test.ts` / `envelope.test.ts`）** —— 只断言硬件无关的计数、字节、N→2N 线性比例与 `--expose-gc` 子进程堆不变量，零绝对墙钟；I1–I5 覆盖全事件合批、远端背压、未知大字段、100 轮结构零残留 + 30 轮 GC 子进程线性下界、`CS_PERF_STRICT` 正反；全局成本包络在稳定公共接缝（`set()`/IPC/读盘/出站帧/可淘汰字节/子进程）断言 ≤ `scripts/perf-envelope-baseline.json` 且结果哈希一致，合法上调走 `--accept-regression --reason` 并在 `history` 留痕。经 `perf:budget` 编入 `ci-behavior`，零新增 CI lane。
- **扩展点防腐化（契约 786）** —— `src/shared/engineEventPerfPolicy.ts` 穷举全部引擎事件（`batchMode` 承载 `ui-batch` 与 `queue-only-batch`，含 `coalesce`/`affectsMessages`/`runtimePatch`），删除投影器与 outboxBridge 的本地事件集合；`src/shared/remoteEventContracts.ts` 强制声明 `backpressure`/`maxPayloadTier` 并派生可丢弃方法；`src/shared/channelPerfPolicy.ts` 统一 IPC/RPC 覆写、响应体深度 ≤3/节点 ≤64 有界采样与 `PerfBudgetViolationError`（仅 `CS_PERF_STRICT=1` 抛错，生产恒仅节流告警）；`SessionScopedRegistry` 强制 `session-bound`/`bounded` 并挂 `SessionManager`/`chatStoreRuntime`（不接管契约 320/707 核心淘汰），`managedRuntime` 托管后台 interval/子进程并设软配额，`ipcSend.ts` 以 `ordered-stream`/`coalesce-latest` 区分有序流与可覆盖快照；移动端 `volatileSessionLru` 按 32 会话/256 digest 有界清理且活跃路由免淘汰；`SidecarBlobRef` 通用侧车引用 + 落盘 ≥64KiB 未知大字段巡检，`estimateMessagesBytes` 未知字段深度 ≤4/节点 ≤128 有界采样。
- **缺陷度量闭环** —— `scripts/lib/gitTrailers.mjs` 增补 `Defect-Class: perf` / `Found-By: perf-log`；`scripts/health-report.mjs` 增设性能段（30/90 天数量、发现来源、用户发现占比、复发文件、未映射签名标红）；`arch-hub-guard` H5/H6 冻结 `SessionUiState` 字段上限与策略表单一真源，`check-deps` D15 禁非对话组件导入重消息数据。

**验证（终态，均在最后一次本会话编辑之后）**：

- `npx vitest run test/perf src/shared/perfWindow.test.ts src/shared/boundedCache.test.ts src/shared/channelPerfPolicy.test.ts src/shared/engineEventPerfPolicy.test.ts src/shared/sessionScopedRegistry.test.ts src/main/system/perfMonitor.test.ts src/main/system/perfLogAnalysis.test.ts src/main/system/managedRuntime.test.ts src/main/util/ipcSend.test.ts src/main/util/ipcHandle.test.ts src/main/system/diagnostics.test.ts src/main/system/processDiagnosis.test.ts src/main/engine/messageStore.coldLoad.test.ts src/main/engine/session/sessionPersistenceHelpers.test.ts src/main/remote/remoteService.perfGuard.test.ts src/main/remote/relayLeg.test.ts src/renderer/src/log/perfMonitor.test.ts mobile/src/store/remoteStore.volatileLru.test.ts mobile/src/store/remoteStore.perf.test.ts` → **23 文件 / 152 例全绿**（11.9s）。
- `node scripts/perf-hygiene-guard.mjs --selftest` → 42 组正反例 + 双态豁免 + 基线收紧/膨胀通过；真仓扫描 1811 个生产文件 / 950 个语法落点 / 817 个基线签名 / 规则绑定注解 2/2 / 临时豁免 0 条 → OK。
- `node scripts/arch-hub-guard.mjs --selftest`（H1–H6 共 17 反例）、`node scripts/check-deps.mjs --selftest`（D1–D15）、`node scripts/baseline-ratchet-guard.mjs --selftest`（27 份基线）、`node scripts/health-report.mjs --selftest`、`node scripts/contract-verify.mjs`、`node scripts/agents-md.mjs check` 全部 exit 0。
- `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0。
- 按契约 417 **未跑全量**；桌面/手机真实交互压测**待用户实测**（多子代理并发 + 大会话切换后核对三端 `perf.*`、`CS_PERF_LOG=0` 静默、`CS_PERF_STRICT=1` 抛错）。

**行为口诀**：**「先有度量再上门禁，先有护栏再重构 —— 新功能漏填性能语义，就让编译器和门禁替人记住」**；**「性能债只减不增，绝对墙钟不进 CI」**；**「大结构终态就搬出快照，未知字段只做有界采样，绝不拿 `JSON.stringify` 当尺子」**。
