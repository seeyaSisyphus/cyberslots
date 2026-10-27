# Kimi 原生 Tower 协议编排分册（kimi-code 2.3+ / agent-core-v2）

> 在 **Kimi (`kimi`)** 会话中收到 `/workflow` 指令时，**必须走原生 `Tower` 12 工具编排协议**（工作区级控制塔 `.tower/` + 隔离 worktree 任务分支 + 精确 commit tip 评审闸口），严禁退化为主线程单打独斗或混用 `AgentSwarm`。

---

## 1. 前置硬门禁：检查 `tower_mode`（模型不可自启！）

Kimi 引擎的 `Tower*` 工具由两级独立开关门控，**模型自身没有任何工具可以开启 Tower 模式**（强行调 `TowerInit` 只会返回 `TOWER_MODE_USER_ENABLED_ONLY`）：

1. **第一步先看当前可用工具集**：
   - **情况 A：工具集里没有 `TowerStatus` / `TowerInit`**，或调用 `TowerInit` 返回 `TOWER_MODE_USER_ENABLED_ONLY` / `experiment-off` / `feature-not-assembled`：
     - **立即停止本回合**（不要写任何业务代码，更不要用单线程假冒工作流！），直接向用户输出清晰指引：
       > 当前会话尚未开启 Kimi **Tower（控制塔）模式**，引擎规定仅用户可开启。
       > 1. 请点击会话顶栏的 **🗼 Tower** 开关（或在输入框发送 `/tower on`）；
       > 2. 若提示实验开关未启用，请先在 `~/.kimi-code/config.toml` 开启 `[experimental]` 下的 `tower = true`（或环境变量 `KIMI_CODE_EXPERIMENTAL_TOWER=1`）并重启会话；
       > 3. 开塔就绪后再次发送 `/workflow <你的任务>` 即可启动完整多路对抗编排。
   - **情况 B：`TowerStatus` 可用且模式已激活**：
     - 先调 `TowerStatus({})` 查看当前仓库是否已有残留塔状态：
       - `not-initialized` → 调 `TowerInit({})`（默认锚定当前主检出分支为 `base`；禁止传远程跟踪分支或不存在的分支名）；
       - 已有旧任务已全部 `merged` / `abandoned` → 直接复用该塔规划新批次任务（注意分支名全历史唯一，新 mission 的 ASCII 标题不要与历史撞名）；
       - 若存在其他未完结在途任务 → 先向用户确认是继续收尾旧任务还是另起批次。

2. **Tower 激活期的互斥禁令（引擎代码级硬拦截）**：
   - 主代理（控制塔角色 `tower`）**禁止调用 `TodoList`、`AgentSwarm`、`CreateGoal`**——进度跟踪一律走 `TowerPlan` / `TowerMission` / `TowerStatus`；
   - **主代理自己绝不直接写业务源码**！一切调研/评审走 `survey` worker，一切代码改动走 `build` worker（仅合流冲突收口允许塔做极小集成修正）；
   - **绝对严禁手改 `.tower/comms/` 下的任何文件**（`state.json` / `inbox/*.md` / `reviews/*.md`）——所有协议产物只能经 `Tower*` 工具读写，手写会直接破坏 `TowerMerge` 闸机。

---

## 2. Kimi Tower 工具速查与铁律（`.strict()` 校验，多传未知键即报错）

| 工具名 | 调用方 | 精确入参 Schema | 关键不变量 |
|---|---|---|---|
| `TowerInit` | 仅主塔 | `{ base?: string }` | 幂等初始化 `.tower/`，默认取当前分支 |
| `TowerPlan` | 仅主塔 | `{ missions: [{ title, scope, tasks?, context?, deps?, kind?: 'build' \| 'survey' }] }` | **`title` 必须纯可打印 ASCII 英文**（`\u0020-\u007E`，含中文直接拒收！用于生成 `feat/<slug>` 分支）；`scope` 必填且不可写全仓通配 `**`；`build` 任务的 `scope` 必须两两不相交或以 `deps` 串行 |
| `TowerSpawn` | 仅主塔 | `{ name, kind: 'worker' \| 'reviewer', mission_id?, review_target?, model?, instructions? }` | **`kind` 只有 `'worker'` 或 `'reviewer'` 两个枚举值**（`survey` 任务同样传 `kind: 'worker'` + `mission_id`！）；`name` 全局唯一且禁取 `'tower'`/`'all'`；`reviewer` 必传 `review_target`（分支名如 `'feat/impl-core-04'`）且一次性使用（禁 resume） |
| `TowerInbox` | 全员 | `{ limit?: number, include_read?: boolean }` | 读取并推进调用方已读水位线；**worker 未把收件箱读到 0 未读前调 `TowerComplete` 必被拒** |
| `TowerSend` | 全员 | `{ to, subject, body, scope?, action?, consent_ref? }` | 发给运行中成员会实时 steer 注入其当前回合 |
| `TowerFinding` | 全员 | `{ type: 'bug'\|'improve'\|'vuln'\|'idea', title, severity?, summary, location?, details, suggested_fix }` | 记录本任务 `scope` 之外发现的重要问题供主塔路由 |
| `TowerMission` | 主塔 / 归属 worker | `{ id, status?, note?, blocker?, clear_blockers?, task_done?, task_drop?, task_drop_reason?, scope? }` | `merged` 只能由 `TowerMerge` 置位；扩 `scope` 仅主塔可调 |
| `TowerComplete` | **仅 worker** | `{ report: string }` | 主塔工具集中无此工具；`survey` 必须零文件改动（zero-diff），`build` 必须已在 worktree 提交 git commit 且无未完成 task / 无未读 inbox |
| `TowerReview` | **指定 reviewer** | `{ target, status: 'clean' \| 'p1-Nitems' \| 'p2-Nitems', merge: 'merge' \| 'fix-then-merge' \| 'hold', findings, checks?, decision }` | **`status` 严格匹配 `/^(clean\|p[12]-\d+items)$/`**；仅 `status: 'clean'` **且** `merge: 'merge'` **且** 绑定当前精确分支 tip 才放行合流！非 clean 会自动把已完成 mission 打回 `active` 返工；同一 reviewer 对同一分支最多 5 轮 |
| `TowerRebase` | 仅主塔 | `{ mission: string }` | 当前序分支合流导致 `stale-base` 时在空闲 worker 的 worktree 上执行干净变基（保留原 clean 评审绑定） |
| `TowerMerge` | 仅主塔 | `{ branch: string }` | 硬闸门 18 项全过才执行 `git merge --no-ff`；对零 diff 的 `survey` 分支为安全 no-op 结案（置 `merged`） |
| `TowerTeardown` | 仅主塔 | `{ force?: boolean, exclude?: string[], dry_run?: boolean }` | 全部任务结案后清理 `.tower/worktrees/wt-*`（保留 `.tower/comms/` 审计轨迹） |
| `TowerStatus` | 全员 | `{}` | 查看全盘任务、成员存活、收件箱计数与每个未合流分支的阻塞码 |

---

## 3. Kimi Tower 上的灵活对抗编排（守死协议物理定律，放开任务图拓扑）

> **跨回合异步节奏与拓扑自由度**：
> - **协议硬边界**：`TowerSpawn` 启动后台子代理后，主塔**必须结束当前回合**等待子代理完成通知唤醒，严禁在同一回合空轮询 `TowerStatus`。
> - **编排无天花板**：下方五波次是**标准基准骨架，而非死板套路**。主塔作为总架构师，应按任务难度自由定制任务图——例如在 Wave 1 增派**双路架构竞速 `survey`** 或**疑难根因复现实验 `survey`**、在 Wave 3 将不相交模块拆成多路并行 `build` worktree 同步推进、或在 Wave 4 针对安全/极限性能加派专精红队 `survey`。只要覆盖「探针实证 + 三大方案评审底线 + 结果多维红队」即可自由发挥。

### Wave 1 · 并行只读探针与多维方案思辨（`kind: 'survey'` 零改动调查）
1. 主塔极速定位任务入口，初始化本会话 `.dev/scope-session-<topic>.json`，速览相关 `docs/agents/<域>.md`、`docs/features/04-features/README.md` 与 `docs/bug-patterns/index.md`；**在调用 `TowerPlan` 之前，先在对话流输出 5–10 行「开工路线简报」**（复述诉求与预期行为、主攻链路与边界、本次塔编排波次规划——若存在重大产品意图分叉则先停下请用户确认，方向清晰则紧接着直接规划派发）。
2. 调 `TowerPlan` 一次性规划 **4 个 `kind: 'survey'` 只读任务**（注意 `title` 纯英文 ASCII，`scope` 填相关子目录如 `["src/main/**"]`）：
   - `M1`（`title: "SURVEY-PROBE-01 runtime facts and callers"`）：探针取证——全链路入口/出口、共享符号的全部既有调用方、`file:line` 证据、必要的只读命令实测输出；
   - `M2`（`title: "SURVEY-ARCH-02 architecture and shared reuse"`）：架构与公共能力复用评审——盘点 `src/shared/`、`src/shared-ui/`、`src/main/util/`、`src/main/infra/`、引擎共享件与半成品，运行 `node scripts/check-reuse.mjs --dupes`，评估 `arch-budget` 与模块切分方案；
   - `M3`（`title: "SURVEY-FACTS-03 correctness exits and contracts"`）：方案正确性与全出口红队——对照 `docs/agents/<域>.md`，穷举并发竞态、取消/异常/重启恢复、移动端 `RemoteService` 跨端推送+补拉与测试「能红」要求；
   - `M4`（`title: "SURVEY-FEATURES-04 feature linkage and bug history"`）：**项目功能清单防误伤、关联联动与历史缺陷红队**——分层查阅 `docs/features/04-features/README.md` + 命中的 `04-XX-*.md`（及 `grep` `docs/features/index.md` 相关条目）、`docs/features/05-findings.md` 与 `docs/bug-patterns/index.md`（命中打开 `<ID>.md`），盘点受波及既有功能防误伤守卫、必须同步联动的兄弟功能入口、以及严禁重犯的 `BP-*` 历史缺陷与回归测试清单。
3. 同一回合内连发 4 次 `TowerSpawn({ kind: 'worker', mission_id: 'M1'..'M4', name: 'survey-probe' / 'survey-arch' / 'survey-facts' / 'survey-features', instructions: '...' })`（叮嘱 worker：**严禁修改任何跟踪文件或 `docs/`，保持分支 zero-diff**，完成后读空 `TowerInbox` 并调 `TowerComplete(report)` 提交完整证据报告），随后**结束本回合等待唤醒**。

### Wave 2 · 对抗裁决、定稿 `.dev/<topic>-spec.md` 与规划实施批次
1. 唤醒后，主塔循环调用 `TowerInbox({})` 直至未读清零，提取四路 `survey-summary`。
2. 对 `M1`..`M4` 的零 diff 分支调用 `TowerMerge({ branch: 'feat/...' })` 做 no-op 收口结案。
3. 主塔主持**对抗合议**：吸纳破局级减法设计（若存在能消除成片复杂度的更优架构，优先采用），解决架构复用、协议事实与存量功能联动之间的冲突（如有未实测分歧可再派一个精准验证 `survey`），确定最终方案、**存量功能防误伤与关联联动清单 + `BP-*` 防线**、可测不变量与精确改动文件集，更新 `.dev/scope-session-<topic>.json` 的 `allowed`（并将权威方案写入未跟踪的 `.dev/<topic>-spec.md` 供后续 worker/reviewer 共读；`.dev/` 被 `.gitignore` 忽略，不污染 git 分支）。
   - 若为 `plan-only` 模式或存在重大产品分叉需用户拍板，在此汇报并停下；否则**先在对话流输出 3–6 行「定稿方案与施工简报」**（选定机制、红队拦下的风险点、各 `build` 分支职责），让用户对即将展开的多 worktree 施工一目了然。
4. 调 `TowerPlan` 规划 `kind: 'build'` 实施任务（`M5`, `M6`, ...）：
   - **纯英文 ASCII 标题**（如 `"IMPL-CORE-05 shared state and main service"`）；
   - **`scope` 精确覆盖该 worker 需要新建/修改的全部源码、关联联动入口与测试文件**（picomatch 语法，如 `["src/shared/foo.ts", "src/main/bar/**"]`——漏写关联联动文件会导致合流卡在 `out-of-scope`！）；
   - 多任务若文件不相交可并行，若有先后依赖显式填 `deps: ["M5"]`；
   - `context` 原样填入用户的关键约束 + `.dev/<topic>-spec.md` 路径、关联联动必做项与 `BP-*` 避坑红线。

### Wave 3 · 隔离 Worktree 实施（`TowerSpawn` `kind: 'worker'`）
对所有无未满足依赖的 `build` 任务并行调用 `TowerSpawn({ kind: 'worker', mission_id, name, instructions })`，在 `instructions` 中明确注入 CyberSlots worker 守则：
- 在分配的 `.tower/worktrees/wt-N` 内工作，先读 `.dev/<topic>-spec.md`（绝对路径 `<repoRoot>/.dev/<topic>-spec.md`，核对联动清单与避坑防线）、相关 `docs/agents/<域>.md`、命中的 `docs/features/04-features/04-XX-*.md`（只读！）与 `docs/bug-patterns/index.md`（命中打开 `<ID>.md`）；
- 在守住 `scope` 与 spec 不变量的前提下自主打磨最佳实现；若实测发现底层行为与 spec 预期不符，及时通过 `TowerSend(to="tower", ...)` 上报实测证据协同调整，绝不盲目硬写错误逻辑；修改任何共享符号前先 grep 全仓既有调用方，**严禁删改既有功能的特例守卫造成误伤**，确保关联入口同步联动，严格遵循 `BP-*` 修复模式；
- 严禁修改 `scope` 之外的文件、严禁触碰 `antigravity` 冻结区、严禁修改 `docs/features/**` 或 `docs/bug-patterns/**`；
- 编写覆盖全出口且满足「改坏实现必红」（契约 203）的定向单测，在 worktree 内同时跑通**本次新增单测 + 受波及既有功能的关联定向单测**与对应 `typecheck`；
- **只 `git add` 源码与测试变更并 `git commit`**（严禁提交构建产物或临时文件），随后调 `TowerMission` 勾选全部 tasks、调 `TowerInbox` 清零未读，最后调 `TowerComplete({ report })` 发起评审请求。
- 主塔派发完毕后**结束回合**等待 worker 完成唤醒。

### Wave 4 · 多角度实施后红队对抗审核与返工闭环
> **核心机制警示**：Kimi Tower 的合流闸门 `evaluateMissionGate` 以分支上**最新一条** `TowerReview` 裁决为准（仅 `status: 'clean'` + `merge: 'merge'` + 绑定当前精确 commit tip 才放行；`fix-then-merge` 与 `hold` 均阻断合流，非 clean 会自动把 mission 翻回 `active`）。

对每个进入 `completed`（待审态）的 `build` 分支 `feat/<slug>`，执行**多维对抗审核**：
1. **多视角独立挑刺 + 守门评审**：
   - 若为多模块重度改动：先并行派 2–3 个只读红队 `survey` 任务（`AUDIT-ARCH` 专查复用/半迁移/契约/`check-reuse`；`AUDIT-EDGE` 专查故障注入/竞态/测试假绿；**`AUDIT-FEATURES` 专读 `docs/features/04-features/04-XX-*.md` 与 `docs/bug-patterns/index.md` 严查既有功能误伤、关联功能漏联动与历史缺陷复发**），读完其 `TowerInbox` 报告后，再派**终裁守门 `reviewer`**（`TowerSpawn({ kind: 'reviewer', review_target: 'feat/<slug>', name: 'gate-rev-r1', instructions: '...' })`）综合红队线索并亲自检查 `git diff base...feat/<slug>`、跑定向与关联回归测试后提交 `TowerReview`；
   - 若为单模块清晰切片：直接在 `TowerSpawn({ kind: 'reviewer', review_target: 'feat/<slug>', name: 'rev-<slug>-r1', instructions: '...' })` 的 `instructions` 中强制要求同时逐项核查 **① 正确性/全出口/异常取消收尾、② 公共能力复用与领域契约、③ 测试「能红」与跨端/安全边界、④ 对照 `docs/features/` 与 `docs/bug-patterns/` 核查既有功能零误伤、关联联动闭合与零历史错误复发** 四大维度后提交 `TowerReview`。
2. **基于实质收敛的返工重审闭环（引擎单 reviewer 上限 5 轮）**：
   - 若 `TowerReview` 给出 `p1-Nitems` / `p2-Nitems` 或 `fix-then-merge` / `hold`：
     - 任务已自动翻回 `active`；只要问题每轮都在实质收敛，主塔即唤醒原 worker（`Agent(resume="<workerAgentId>", run_in_background=true, prompt="...")` 或 `TowerSend`）在原 worktree 修复（同步核查既有调用方与 `BP-*` 防线，防修 A 坏 B）、补测试、新提交 commit 并再次 `TowerComplete`；若连续原地打转或发现方案级冲突则果断停下调整策略或请用户定夺；
     - **严禁复用旧 reviewer**（reviewer 是一次性的）——必须以新名字 `rev-<slug>-r2` 重新 `TowerSpawn(kind: 'reviewer')` 复审新 commit tip，直至拿到精确 tip 的 `status: 'clean'` + `merge: 'merge'`！

### Wave 5 · 依序合流、主检出终验与拆塔收尾
1. 按 `deps` 拓扑序逐个执行 `TowerMerge({ branch: 'feat/<slug>' })`：
   - 若前序分支合流后报 `stale-base` → 先调 `TowerRebase({ mission: 'M<n>' })`（无冲突自动保留 clean 评审绑定），再调 `TowerMerge`；
   - 若主检出存在并发会话的脏文件重叠阻断 `base-dirty` → 立即核查 `git status`，属于其他并发会话的文件严禁回退或硬抹，如实向用户报告冲突路径并协调后再合流。
2. 全部任务 `merged` 后，执行拆塔清理 worktree：
   - 先跑 `TowerTeardown({ dry_run: true })` 核对将移除的 `wt-*` 清单，确认无误后调 `TowerTeardown({})`（`.tower/comms/` 审计轨迹自动保留）。
3. 在合流后的主工作树上完成 **W6 终态门禁验证**（`npm run typecheck`、必要时 `npm run typecheck:mobile`、定向或受控全量 `vitest`、`node scripts/scope-guard.mjs --scope .dev/scope-session-<topic>.json`、`npm run verify:artifacts`），按主 SKILL.md 输出**证据三件套**。
