# 4.122 会话级 Git Worktree 独立工作区隔离开发与安全合流全链路（v2）· 零污染独立检出 · 冲突零副作用预演与隔离区解决 · 纯 FF/CAS 原子合流 · 跨端支持

## 1. 需求与背景

在传统 AI 编程助手模式下，Agent 对工作区文件的编辑、命令执行、重构与测试直接落在用户当前的主工作目录中。这在实际生产开发中存在诸多严重痛点：
1. **主工作树污染风险**：用户本地可能存在未提交的实验性代码或暂存区修改，Agent 的大批量编辑易与用户未提交修改产生混杂、覆盖甚至丢失；
2. **多会话并发冲突**：用户针对同一仓库并发发起两个不同功能或 bugfix 任务时，同一物理路径下的文件写入会发生严重竞态破坏；
3. **回退破坏性**：若 Agent 出现逻辑走偏，直接在用户工作区做 reset 或回滚可能误伤用户本人的修改；
4. **多分支切换代价大**：在用户主仓库执行 `git checkout` 会导致本地 IDE 重新索引、依赖锁重载、编译缓存失效。

用户诉求：**AI 编写代码应在独立的 Git 分支和隔离检出（Git Worktree）中进行，与用户本地正在进行的工作完全物理隔离；开发并验证通过后，能够一键平滑、安全地合流回主分支。**

---

## 2. 核心架构与设计决策（v2）

Worktree 子系统（主进程 `WorktreeService.ts` 单例，挂载于 `SessionManager`）采用全新的 **v2 架构**，确立了以下核心工程与设计公理：

```
用户主仓库 (checkoutTop) ─────────── 保持零污染、零接触 ──────────┐
  │ HEAD: main                                                 │
  │                                                            │
  ▼ [git worktree add]                                         │ [原子 Fast-Forward]
隔离检出目录 (userData/worktrees/<repoHash>/<branch>/)         │ (ff-only / update-ref CAS)
  │ 分支: cs/MMDD-xxxx                                         │
  │                                                            │
  ├── 1. AI 在此独立写代码、跑命令、做 commit                 │
  ├── 2. 合流时在任务 worktree 里 merge main (基分支)           │
  │      └── 冲突留在隔离区，AI 在自己写代码的上下文里解决 ──────┘
  └── 3. 解决完成/无冲突 ───► 主仓原子推进 ───► 会话反向映射回源目录
```

### ① 独立检出目录落在源码仓库之外
- 检出路径统一落盘于 `userData/worktrees/<repoHash8>/<branch-slug>/`（如 `userData/worktrees/a1b2c3d4/cs-0906-ab12/`）；
- 绝对不在用户工作区或父目录内部创建 `.worktrees/` 文件夹，确保用户主仓库的 `git status` 洁净无痕，杜绝误提交或杀软锁盘。

### ② 按源检出（checkoutTop）去重与混合工作区部分隔离
- **按源检出聚合**：多目录工作区通过 `git rev-parse --show-toplevel` 与 `worktree list --porcelain` 解析 `checkoutTop`；属于同一检出的多个子目录（如 monorepo 内的 `packages/web` 与 `packages/core`）共享同一个 worktree 检出实例，通过 `relCwd` 相对路径动态映射；
- **混合工作区部分隔离**：工作区包含部分 git 仓库与部分非 git 文件夹时，系统对 git 目录创建隔离检出，对非 git 目录安全直通源路径（`mapRootToWorktree` 对未命中条目恒等返回），并通过 `warnings` 向用户明确点名提示。

### ③ 主仓工作树零接触原则（合流方向创新）
按主仓工作树零接触原则，合流过程绝不在用户当前主工作树中执行 `git merge`，彻底规避破坏用户未提交暂存区的风险：
1. **隔离区内解决冲突**：在任务自己的 worktree 内部执行 `git merge <baseBranch>`；
2. **冲突留在隔离区**：若发生冲突，现场完整停留在 worktree 内（`MERGE_HEAD` 与未合并文件清晰保留）；AI 在自己刚刚写过代码的上下文与依赖环境中运行，可通过一键「AI 解决冲突」自动修复，或由用户介入排查；
3. **主仓原子 Fast-Forward**：worktree 内合并完成或两分支本来就可平滑快进时，主仓基分支对任务分支必然是纯 fast-forward 关系：
   - 若基分支在源侧有检出：执行 `git merge --ff-only <taskBranch>`；
   - 若基分支在源侧当前无检出（纯 bare 或 detached）：通过 `git update-ref` 带 CAS（Compare-And-Swap，旧 hash 校验）直接原子推移指针，完全不触碰任何物理工作树；
4. **零副作用冲突预演**：在合流前，通过 `git merge-tree --write-tree`（Git $\ge 2.38$）在底层内存树中做零副作用预演，不碰工作区和索引即可精准拿到冲突文件列表。

### ④ 附着现有分支（existing 模式）
用户若在既往会话中创建了 `cs/*` 任务分支并选择保留，新会话可以直接选择「附着已有分支」；系统补建 worktree 检出，并将 `managed` 标记为 `false`（该检出归属会话，但分支属于用户资产，会话删除时绝不删除该分支）。

### ⑤ Fork 与切换引擎（独立检出与复制语义）
- **Fork 与切引擎（Switch Engine / `forkToEngine`）同构隔离**：隔离会话执行 Fork 或切换引擎时，`forkFrom` 均会从父任务分支的实时 tip 检出全新分支 `cs/MMDD-yyyy` 并创建新独立检出，杜绝并发竞争与进程级工作区冲突（Sidechat 分支则共享原检出）；
- **携带未提交改动**：自动扫描并迁移父会话 worktree 中的未提交修改；原父会话及其分支原样不动；
- **路径映射契约（`pathMap`）**：`forkFrom` 返回 `pathMap` 映射（父检出路径 → 新检出路径），用于重置新会话的 `cwd` 与 `workspaceRoots`；历史上下文种子（`contextSeed`）按 `pathMap` 映射重写历史文本中的工作区绝对路径并注入当前生效目录声明，严禁原样透传父检出绝对路径导致新引擎沿历史旧路径越界写回旧检出。

### ⑥ 中途无缝迁移（WT-43）
> 2026-11-28 起另有推荐路径 §⑲「会话中途派生隔离 Worktree」：不原地换根、不改源会话 `cwd`，改为派生新的隔离子会话（原会话已打开的文件 / 终端 / cron / sidechat 全部不受影响）；本节保留为旧接口说明。

普通未隔离会话在执行过程中若用户希望切换到隔离模式，支持一键中途迁移：
- 从当前源仓库 HEAD 创建新任务分支与 worktree 检出；
- 调用 `carryChanges`：通过 `git diff --binary` 打出已跟踪改动补丁并在新检出中 apply，同时复制 untracked 新建文件（自动过滤 `.git` 与 `.gitignore` 规则）；
- 迁移失败时全量回滚清理，保障源仓库与数据完整性。

### ⑦ 恢复与自愈保障（ensureAlive）
- 会话懒唤醒或应用重启时，若 worktree 检出目录被意外删除，系统按分支名称原位自动重建检出；
- 若分支已被外部强制删除，抛出类型化错误 `WORKTREE_BRANCH_MISSING`；源仓库丢失抛出 `WORKTREE_SOURCE_MISSING` —— 绝不静默回退至主仓库写盘。

### ⑧ 删除安全预检（precheckDelete / cleanup）
会话删除前，系统首先发起预检：
- 检查是否存在未提交的脏文件（`git status --porcelain` 截断前 50 条）以及是否存在尚未合并至基线的新增提交；
- 存在未合流修改时弹窗警示并要求用户二次确认；
- 用户确认删除后：若分支有未合流提交，系统保留 Git 分支只销毁 worktree 物理检出；仅当无新增提交或已完全合流时，才一并清除 `cs/*` 任务分支。

### ⑨ 并发安全红线
所有只读 Git 操作（`status` / `diff` / `worktree list`）一律强制注入环境变量 `GIT_OPTIONAL_LOCKS=0`，彻底杜绝后台状态扫描与 Agent 自身的 `git commit` 争抢 `.git/index.lock` 引发的假死。

### ⑩ 检出删除 junction/symlink 摘链防护（stripLinks，2026-09-11 补齐）
- **红线**：`git worktree remove --force` 在 Windows 会**穿透 junction 删除目标内容**（本机五路删除实测：pwsh `Remove-Item -Recurse`、cmd `rd`、Git Bash `rm -rf`、Node `fs.rm` 均不穿透只解链，唯独 git 穿透）；会话在检出里手工建的 `node_modules` junction（指向主仓依赖目录，便于在检出内跑 tsc/vitest）曾导致合流/清理连环五次清空主仓 `node_modules`；
- **防护**：`removeCheckout` 执行 git 强删前先 `stripLinks(path)` 递归摘除检出内全部 symlink/junction——`lstat` 判定（junction 在 Dirent 层误报为 directory），只 `unlink` 解链、绝不触碰链接目标；真实 `node_modules` 目录不进入（巨型依赖树无检索价值，外链不会藏在里面）；
- **回归测试**：`WorktreeService.test.ts` 在检出内埋根 + `mobile/` 两级 junction 指外部目录，`cleanup` 后断言检出已删、目标内容完好。

### ⑪ 检出写操作占用闸与跨会话互斥防护（runWorktreeOp / worktreeOpsBusy，2026-09-12 演进）
- **背景与多会话破坏风险**：此前隔离区写操作（`quickCommit`、`mergeApply`、`mergeAbort`、`mergeFinalize`、`migrateWorktreeSession`）仅在入口判定单个会话 `status === 'running'`，缺乏会话级写操作独占锁与跨会话共享检出并发互斥机制：
  1. **双端重入竞态**：桌面端与移动端同时触发 finalize 时会发起并发调用，造成重复 cleanup 报错与双重引擎热重启；
  2. **跨会话共享检出破坏**：fork 或换引擎派生分支共享同一检出时，一端 AI 正在隔离区解冲突写文件，另一端被用户或另一会话发起 quickCommit 半成品、mergeAbort 丢弃解冲突进度或触发 cleanup 强删检出；
  3. **执行期未标记忙碌（AI 撞 cleanup 强删）**：写操作执行期间（特别是 finalize 到 cleanup 的耗时窗口），会话未广播 dispatching 忙碌，用户或定时任务发出的 prompt/steer 仍能进入并启动 AI 回合，AI 在检出里写文件直接撞上 cleanup 的 `git worktree remove --force`，导致写出的代码被强删丢失！
- **机制与实现**：
  - **统一占用闸执行器**：在 `SessionManager` 中引入 `worktreeOpsBusy = new Set<string>()` 集合，并抽象 `runWorktreeOp(s, opLabel, opEnLabel, fn)` 守卫执行器统一包装所有写操作；
  - **同会话重入互斥**：已在执行写操作的会话再次发起写操作直接拒绝并抛出明确错误（「会话正在执行{op}隔离区，请稍候」）；
  - **共享检出跨会话互斥**：执行前先调用 `worktreeCheckoutsInUse(s.meta.worktree)` 扫描全量会话：若同一检出路径下有其它会话处于 `running` / `awaiting`、在途投递（`dispatching`）或正在执行写操作（`worktreeOpsBusy`），一律强力阻断，杜绝破坏其它分支的在途任务；
  - **全程广播 dispatching 与 cron 视忙排队**：写操作期间将会话加入 `worktreeOpsBusy`，并全程广播 `session.dispatching`（`active: true`）忙碌信号；`prompt()` 与 `steer()` 校验 `worktreeOpBlocking()` 坚决拦截，`isSessionBusy(s)` 将其视忙使定时任务（cron）自动改走排队，从源头杜绝 AI 回合与 cleanup 撞车；
  - **单测覆盖**：新增 `src/main/engine/SessionManager.worktreeOpsGuard.test.ts` 4 项单元测试全量验证同会话重入拒绝、跨会话共享检出冲突拦截、占用期 prompt/steer 拦截及 cron 视忙排队与恢复。

### ⑫ finalize 与 cleanup 之间未提交改动检测兜底防强删（mergeCleanupEntry，2026-09-12 补齐）
- **背景与漏洞**：`WorktreeService.mergeCleanupEntry` 原设计在合流 finalize 成功后无条件执行 `removeCheckout`（`git worktree remove --force`）。但若在 finalize 提交与 cleanup 物理删除之间的微小窗口期内，隔离检出被外部终端、独立进程或解冲突遗留塞入了未提交修改，原实现会无差别强删整个物理目录，造成用户未提交的代码永久丢失。
- **机制与实现**：
  - `WorktreeService.mergeCleanupEntry` 在执行物理删除前增加 `git status --porcelain` 强校验；
  - 凡检测到未提交脏文件，立即放弃删除并返回 `'kept'`，任务分支与物理检出完整保留作为防丢最后防线；仅当完全干净时才执行删除并返回 `'removed'`；
  - `SessionManager.mergeFinalize` 联动该返回值，在系统公告中明确点名「检出包含未提交改动已被安全保留在：{path}」，确保用户透明可知；
  - **单测覆盖**：扩充 `src/main/worktree/WorktreeMerge.test.ts` 增加「finalize 与 cleanup 之间检出变脏 → cleanup 保留检出与分支」单测（19/19 PASS）。


### ⑬ 检出迁移改动携带 diff 格式逐字节保真（gitExact，2026-09-13 补齐）
- **背景与 Corrupt Patch 漏洞**：用户在切换引擎（`forkToEngine` / `fork`）或迁移 Worktree 会话携带未提交修改时，偶发报错 `error: corrupt patch at line N` 并抛出 `WORKTREE_MIGRATE_FAILED` 导致迁移回滚。排查确认：`WorktreeService.carryOne` 调用通用 `git()` 辅助函数生成 tracked diff，该函数统一执行了 `stdout.trim()`；在 unified diff 规范中，空的上下文行（首字符空格）与末尾换行是 hunk 声明行数（`@@ -a,b +c,d @@`）的物理组成部分。若最后一个 hunk 以空上下文行结尾，`.trim()` 会将该行吃掉，导致 `git apply` 校验实际行数与元数据失配引发 `corrupt patch`；同时通用 `git()` 的默认 `maxBuffer` 偏小，大型补丁存在溢出截断风险。
- **机制与实现**：
  - 新增专用命令执行器 `gitExact(cwd, args, timeoutMs)`，原样返回 `stdout`，严禁 `.trim()` 截断；
  - `maxBuffer` 显式扩容至 256MB（`256 * 1024 * 1024`），确保大型项目改动补丁无损载入；
  - `carryOne` 中无论是否有 HEAD 提交（`HEAD` 或 `--cached` diff），统一改用 `gitExact` 生成补丁文件；
  - **回归测试**：`src/main/worktree/WorktreeMerge.test.ts` 新增「diff 尾部空上下文行不被 trim（corrupt patch 回归）」用例，真实模拟末尾空行场景，单测绿灯通过。

### ⑭ 隔离检出自动共享源仓 node_modules 依赖软链（linkSharedDeps，2026-09-14 补齐）
- **背景与痛点**：在隔离检出（`userData/worktrees/<repoHash>/<branch>/`）中，因 `.gitignore` 忽略了 `node_modules`，新检出天然没有任何依赖。虽然会话在提交前被要求运行 `npm run typecheck` 和 `vitest` 测试，但缺乏依赖导致验证命令根本无法执行；此前部分 AI 会话会自发在检出内通过手动执行 `mklink /j` 建立软链，但由于缺乏版本一致性闸口，且合流清理时 Windows `git worktree remove --force` 会穿透 junction 连环清空主仓依赖（曾引发严重事故，虽已由 §2.⑩ `stripLinks` 防御解链，但建立软链本身仍属于无序的会话野生行为）。
- **机制与实现**：
  - **单点共享依赖模块（`src/main/worktree/sharedDeps.ts`）**：实现 `linkSharedDeps(checkoutPath, sourceTop)`，浅扫检出目录（$\le 3$ 层，跳过 `node_modules` 与隐藏目录）自动定位全部 package 根目录（如根目录与 `mobile/`）；
  - **逐字节一致性安全闸口**：比对检出与源仓对应目录的 `package-lock.json`（任一侧缺失时退比 `package.json`），仅当两侧依赖描述文件**逐字节完全一致**时才创建指向源仓 `node_modules` 的软链；Win32 平台使用无需管理员权限的 `'junction'`，POSIX 平台使用 `'dir'` symlink；
  - **只增不覆盖与漂移跳过**：若 lockfile 发生漂移、目标路径已存在真实目录或已有链接、或源仓对应目录尚无依赖时，一律跳过并不阻断；漂移情况通过 `create` 与 `fork` 的 `warnings` 点名透出，指引会话若需验证先执行 `npm install`；
  - **全生命周期接入（`WorktreeService.ts`）**：在 `create`（创建检出及动态追加目录）、`ensureAlive`（重启/唤醒恢复重建检出）以及 `forkFrom`（派生新会话独立检出）三处统一挂载 `linkSharedDeps`，全流程自动静默就绪；
  - **规范红线约束**：在 `AGENTS.md`【会话级 Git Worktree 隔离开发规范】中沉淀红线禁令：**严禁经此 junction 执行 `npm install/ci/prune`**（透明可写会穿透写源仓依赖造成静默漂移），任务需改依赖时必须先摘链再真实安装。
- **单测与回归**：`WorktreeService.test.ts` 新增 5 项单测（覆盖 lockfile 一致建链 + cleanup 摘链目标完好、lockfile 漂移跳过建链、嵌套 package 根各自比对、真实 node_modules 不覆盖、ensureAlive 重建后链恢复，18/18 PASS）。

### ⑮ 移动端非 Git 目录 Worktree 创建降级确认与 RPC 错误分流收口（2026-09-17 收口）
- **现象与痛点**：用户在移动端首页为非 Git 目录开启 Worktree 隔离开关并创建会话时反馈（附实操截图）：界面未弹出「未检测到 Git 仓库」确认框，而是直接报错弹出通用 Toast「参数无效（工作区可能已被删除）」，无法引导用户一键降级转为普通模式创建；而桌面端（`NewSessionView.tsx`）能正常弹出确认框，两端交互表现严重不一致；
- **根因分析**：
  1. 主进程 RPC 派发层（`rpcHandler.ts`）在捕获底层抛出的 `WorktreeError` 时，统一将其封装为带有 `WORKTREE_` 类型化前缀 message 的 `-32602`（`RpcErrorCode.InvalidParams`）错误；
  2. 移动端 `HomePage.tsx` 的 `createSession` catch 分支在错误分流判定时，先判断了 `err.code === -32602`，导致所有携带 `WORKTREE_NOT_GIT` 的错误被通用的「参数无效」Toast 抢先拦截截胡，移动端已设计好的 `NonGitConfirm` 确认层永远无法被触发；
  3. 单元测试 `HomePage.worktree.test.tsx` 历史 mock 错误地使用了 `RpcError(-32603, ...)`，导致单测与服务端真实行为脱节，出现了虚假的「全绿通过」；
- **机制与实现**：
  1. **错误判定优先级重构（`mobile/src/pages/HomePage.tsx`）**：将 `opts.worktree && (err.message.includes('NOT_GIT') || err.message.includes('not a git repository'))` 判定移至 `err.code === -32602` 之前，优先按 message 特征识别非 Git 目录并唤起 `NonGitConfirm`，支持一键转普通模式；其他 `WORKTREE_*` 前缀错误提示 `worktreeCreateFailed`；最后才回退至通用参数无效 Toast；
  2. **单测真实错误码对齐（`mobile/src/pages/HomePage.worktree.test.tsx`）**：纠正 mock 错误码为服务端真实的 `-32602`，彻底闭环端到端回归防守；
  3. **规范沉淀**：在 `AGENTS.md`【会话级 Git Worktree 隔离开发规范】沉淀「跨端 RPC Worktree 错误分流与非 Git 降级确认契约（强制）」。

### ⑯ 合流重叠分类三点 diff 口径 · 自动临时收起（auto-stash）通道与全回滚（2026-10-05 补齐）
- **背景与痛点**：用户报「只要主分支有新的代码未提交，就无法合并」。排查发现两处「只按简单前提规划、漏了真实分叉形态」的功能设计遗漏：① 重叠分类用**两点 diff**（`base..task`）算「合流将触及的文件」，当基线（main）已超前于分叉点（用户在源目录又提交过）时，两点 diff 会把**基线独走的提交反向呈现为 `D`/`M`**，虚拟出「合流删除/修改 ∩ 源目录脏」的**假对撞**而误阻断——那些文件 finalize 的 ff 根本不写（ff 只写分支带入的改动）；② 源目录的未提交改动与合流触及文件重叠时一律硬阻断，而其中**纯修改型且未暂存**的一类本可安全自动处置。
- **机制与实现（`src/main/worktree/WorktreeService.ts`）**：
  - **三点 diff 口径（`classifyBaseOverlap`）**：改用 `${baseBranch}...${taskBranch}`（`merge-base..task` = 分支自身改动集），基线独走的提交不再计入；finalize 执行时任务分支已含基线（`merge-base` = 基线 tip），三点 ≡ 两点，执行路径口径不变。
  - **重叠分级**：`autoStash` = 纯修改型且**未暂存**（合流侧 `op=M` ∩ 用户侧 ` M`），可走临时 stash 自动通道；`hard` = 一切类型对撞（合流新增 ∩ 未跟踪/被忽略的同名文件、合流删除 ∩ 用户改动、用户侧删除/未合并态、**任何已暂存改动（`X≠空格`，因 `stash apply` 不保 index）**、子模块 gitlink、超 `AUTO_STASH_MAX_FILES` 的病态规模）——维持手动阻断。
  - **`ffWithAutoStash` 自动通道**：临时 `git stash push -- <重叠文件>` → `merge --ff-only` → 原样 `stash apply` 恢复；apply 按 **commit hash 寻址**（下标在核对与 apply 之间可能因用户并发压栈漂移，会把别人的条目 apply 进来），并用 `refs/stash` 前后比对判定条目归属（不受瞬时失败影响）；`drop` 因 git 只接受 `stash@{idx}` 而无法 hash 寻址，该残余窗口以「apply 已用 hash + 启动残留扫描兜底」缓解。
  - **行级冲突全回滚（`rollbackBaseFf`）**：`ref` CAS 回旧 tip → 触及文件复原 → stash 重应用；任一失败路径都抛出携带 `git stash` 恢复指针（hash）的降级公告。
  - **`GIT_LITERAL_PATHSPECS=1` 全程挂载**：带路径的 `stash push` / `checkout` / `rm` 一律加此环境变量，杜绝 `[ ]*?` 等特殊字符路径被 git pathspec 当 glob 过度匹配而误伤兄弟文件。
  - **分类 fail-closed**：`classifyBaseOverlap` 抛错即阻断重试（旧实现 `.catch(() => 零重叠)` 会把分类失败当「无重叠」→ 裸 ff → 被忽略文件静默覆盖洞复活）；ignored 扫描失败同样向上传导。
- **残留自愈（`SessionManager.sweepStashResidues`，启动期）**：崩溃/强杀/断电若落在「push 与 apply 之间」，改动会留在带 marker（`cyberslots-merge …`）的 stash 里、用户完全不知情。启动 20s 批对隔离会话覆盖的全部 repoRoot **只读** `git stash list` 扫 marker（正常路径 apply 干净即 drop，marker 还在 = 一定残留），命中即落系统公告 + 通知中心（铃铛角标）+ 精准匹配残留所在仓库的会话，**绝不自动 pop**（可能误并进已变化的源目录）；每仓失败记 `log.warn`，整体失败与「真无残留」区分。
- **precheck 超时根治**：重叠分类曾用全树 `git ls-files --others --ignored` 扫「合流新增 ∩ 被忽略文件」，在病态自嵌套 `node_modules` 树下实测 >120s / 22.5MB，撞 30s 上限被杀 → 预检 31–32s 超手机端 20s 默认超时。改**逐候选 `lstatSync` 磁盘探测**（只对合流触及文件各一次 syscall，微秒级），检测语义是旧实现的**严格超集**（空目录、断链 symlink、junction、dir/file 冲突全 fail-closed 阻断）。
- **单测与回归**：`WorktreeMerge.test.ts` 覆盖自动通道成功/行级冲突全回滚/暂存态硬阻断/被忽略同名文件阻断/`-uall` 目录形展开/基线超前分叉假对撞（反跑旧两点代码精确复现红单）/崩溃残留扫描（去掉 marker 过滤即变红）/空目录同名阻断，全套 37 项 PASS。

### ⑰ 合流失败常驻失败卡 · 错误文案双端展示层解构（2026-10-06 补齐）
- **背景与痛点**：用户真机实测报两处：① 「这个提示不要闪一下就消失啊，要常驻吧」——合流动作失败后提示一闪而过；② 「错误信息里文件每个纵向排列？」——错误正文里文件挤成一行、还被从单词中间截断（`st ash` / `inde x.ts`）。根因都是「错误提示只按『瞬时反馈』规划」的功能设计遗漏：**① 闪失**——双端错误是组件本地 `useState`，而失败路径在 `setError` 后紧跟 `await refresh()`，refresh 成功即 `setError(null)` 把错误清掉；且面板一关、会话一切，失败痕迹全无（桌面端部分路径靠「先 refresh 后 setError」的时序绕过，注释自承此坑）。**② 挤行**——主进程消息本就是「描述 + `\n` + 逐行文件清单」（`files.join('\n')`），渲染层整段塞进 `<p>{text}</p>`，HTML 把 `\n` 折叠成空格，再叠 `break-all` 从中间硬断单词。
- **机制与实现**：
  - **错误分级双轨（双端 `WorktreeMergeSheet.tsx` / `WorktreeMergePanel.tsx` + `remoteStore` / `chatStore`）**：`precheck` 拉取错误（轻量、可被重试成功自动清）留在组件本地 `error`；**动作执行错误**（提交/合流/派发/中止）提升为 store 字段 `worktreeMergeActionError`（`Record<sessionId, { msg, ts }>`），**precheck 成功绝不清它**（闪失根治）；仅「知道了」/「重试」（清卡 + 重新预检）/ 合流成功可清。内存级——面板重开保留，应用重启消失。
  - **常驻失败卡 UI**：内容区顶部，`⚠ 上次合流动作未执行` + 右侧时间戳（提示这是历史事件，下方 precheck 数据才是最新）+ 描述段 + 文件清单 + 机器码小字徽标 + 「知道了 / 重试」。
  - **错误文案展示层解构（新增 `src/shared/worktreeMergeError.ts` 纯函数，双端共用单一真源）**：`stripCodePrefix` 剥机器码前缀（`WORKTREE_MERGE_FAILED:` 进小字徽标、正文上卡，契约 309 双轨精神）；`parseWorktreeErrorBody` 把正文按「尾部连续路径样行」拆成描述 + `files[]`（判据：单行无空格且含 `/` 或 `\`——描述里含全角括号路径 `源目录（D:/x）` 不误判）。双端描述段用 `whitespace-pre-line break-words`（保留描述内换行、不再 `break-all` 断单词），文件清单复用 precheck 同款等宽逐行 `FileList` 组件渲染（观感与下方自动收起清单一致）。
  - **同源缺陷顺带收口（桌面端）**：finalize 失败原走逐仓 `entryErrors`，在 merge/blocked 视图下无处展示 → 改上常驻卡；apply 失败原「行内 + 卡」重复展示 → 去复读（全局失败消息只上卡，逐仓各异错误才走行内）。
- **单测与回归**：`src/shared/worktreeMergeError.test.ts` 7/7（剥前缀、描述含路径不误吞、Windows 反斜杠、多句描述换行保留、无清单、小写前缀不误判机器码）；双端 `WorktreeMergeSheet.test.tsx` 20/20 与 `WorktreeMergePanel.test.tsx` 12/12（含「失败上常驻卡 · precheck 成功不清 · 机器前缀剥成徽标 · 文件清单逐行渲染 · 知道了/重试清除」）；实施契约 203 可失败性自检：双端各一次——回退旧实现（失败走本地 `setError`）→ 新用例精准变红，去掉清单逐行渲染 → 文件清单节点数断言变红；双端 `typecheck` + `i18nParity` 通过。

### ⑱ 隔离区自建共享依赖软链不再误判为未提交改动（dirtyFilesFor 单一口径 + quickCommit 提交排除，2026-10-12 补齐）
- **背景与痛点**：用户手机端合流抽屉截图报障「怎么 worktree 里 node_modules 还要合流」——`node_modules` / `mobile/node_modules` / `resources/relay-server/node_modules` 三条被列为未提交改动、要求先提交才能合流。根因属**功能设计遗漏**：§⑭ `linkSharedDeps` 规划了软链共享依赖，但没规划软链与 git 脏判定/提交路径的交汇——`node_modules/` 尾斜杠 ignore 只匹配**目录**，git 把 symlink/junction 当非目录条目，裸 `git status --porcelain` 把自建软链报成 `?? node_modules`（本地最小复现 + 用户真实隔离区逐条实证，三个 package 根均为 symlink）；合流/删除预检/待合流探测/管理界面全部脏判定直读裸 porcelain，自己造的软链把合流堵死；且 `quickCommit`（「立即提交」）的 `git add -A` 会把软链收进提交——软链入树后随合流写进基线，与源检出同路径真实目录撞车。
- **机制与实现（`src/main/worktree/`）**：
  - **软链清单单点（`sharedDeps.ts`）**：新增 `listSharedDepLinks(checkoutPath)` —— 复用 linkSharedDeps 同款 package 根扫描（≤3 层、跳过隐藏目录），只认 symlink/junction 形态的 `node_modules`（真实目录 = 会话自装，与本通道无关）；扫描失败退化为无豁免（裸 porcelain 口径）不阻断主流程。
  - **脏判定单一口径（`WorktreeService.ts` `dirtyFilesFor`）**：裸 porcelain 之后仅剔除 `??`（未跟踪）形软链条目（已跟踪路径的改动照常算脏；兼容 Windows junction 被 git 报成目录形的尾斜杠），9 个读点统一改走它：`mergePrecheck` / `mergeApply` / `mergeFinalizeEntry` / `mergeCleanupEntry`、`pendingSummary`、`precheckDelete`、管理界面 `probeManageCheckout` / `manageRemoveCheckout`、`quickCommit` 脏判定。
  - **提交排除（`quickCommit`）**：`git add -A` 改 `git add -A -- . ':(exclude,literal)<每条软链>'` —— 逐 path 自带字面量语义（不能用 `GIT_LITERAL_PATHSPECS`，它会连 pathspec magic 一起关掉）；软链绝不入树；检出仅剩软链「脏」时判 noop，不制造空提交。
- **单测与回归**：`WorktreeService.test.ts` 补「自建软链不算脏（裸口径确为 `?? node_modules`）→ precheckDelete/pendingSummary 不报脏、真实改动照常报出且清单不混软链」；`WorktreeMerge.test.ts` 补 3 例：仅挂软链时 precheck→apply→finalize→cleanup 全链路直通（用户截图场景）、quickCommit 提交树无 `node_modules` 且软链保持未跟踪不卡 finalize、仅有软链时判 noop。**契约 203 能红自检**：4 条新用例在未修复代码上精准转红（软链被算脏 / quickCommit 把软链收编提交），修复后转绿；worktree 四文件 96/98 绿（2 例存量 Windows 路径断言在 Linux 基线同样红，已按契约 207 用 stash 归因）；消费方 5 文件（SessionManager 相关 + towerBranches）73/73 绿；`npm run typecheck` 双配置零错误、`scope:check` 通过。
- **已知边界（如实）**：AI 在隔离区**自行**跑 `git add -A`（如「让 AI 提交」路径的引擎自由命令）仍可能把软链提交进任务分支——产品管不了 AI 自由命令；此情形合流 finalize 的**类型对撞闸会安全阻断**（不污染基线，需手动 `git rm --cached node_modules` 清账）。彻底封死需给用户仓库开 `extensions.worktreeConfig` 写 per-worktree `core.excludesFile`（实测可行但属持久修改用户仓库配置），侵入性大，未做。
- **规范沉淀**：`docs/agents/worktree.md` 新增第 393 条契约「隔离区自建共享依赖软链不算未提交产出（强制）」。

### ⑲ 会话中途派生隔离 Worktree（Fork-to-Worktree）与 Plan 零打断实施（2026-11-28 补齐）
- **背景与判据（功能设计补齐，非纯 bug）**：用户先问「是否应该设计一个如果对话里没有文件变更，可以中途转成 worktree 形式的功能？」，随后逐条裁定「对话如果有变更就不可以转」「影子 git 不可用不给转」「plan 里零打断」「分支名可自定义（非非法名即可）」「双端同构」，最后追加「如果对话变更都已经 commit 了，则可以转到 worktree」。逐条核对确认 §⑥ WT-43 的「原地迁移」模型漏规划三件事：① **原地改当前会话 `cwd`** 会撕裂已打开的文件预览 / 内置终端 / 内置浏览器 / sidechat / cron 的目录归属，且必须强杀旧进程并走 `rebindRoot` 换台账（契约 614）；② `carryChanges` 把**整仓**未提交改动复制进新检出（源目录原样留脏），迁移后又清掉源目录台账，日后合流必撞 `baseDirtyFiles` / 行级冲突，且那批改动再也不能从本会话回退；③ Plan 审批挂起态（`awaiting`）完全没有入口 —— 而「方案聊完、准备动手」恰是最需要隔离的时刻。
- **模型（Immutable Session Identity）**：转入隔离区 = **派生一个新的隔离会话**（`parentId` 指向源会话），源会话的 `cwd` / 台账 / 已打开视图 / 终端 / cron / sidechat 全不动；反悔只需删子会话，不必再造「放弃隔离回源」。归属锚点（契约 365）写**子会话 id**，源会话**不做** `rebindRoot`。
- **门禁单一真源（`worktree:isolate-precheck` / 手机 `worktree.isolatePrecheck`）**：`policyOf().worktreeMigratable` + `chatMode === 'work'` + 非隔离 / 非 sidechat / 非 xagent 子会话 + 非归档 + 宿主控制面空闲（Plan 派生允许「本条计划审批卡」造成的 `awaiting`，其余未决交互卡仍判 `busy`）+（单根要求本会话仓内改动已全部进 `HEAD`；多根走 §㉑ 零仓内改动 + 全源检出干净通道，见契约 875）+ `ChangeTracker` fail-closed（影子判拒 / 台账损坏 / 有回合但缺基线 / 未核验被关闭回合 `unverifiedClosedTurn` / 待扫描队列 `closedScanPending` / 在途回合 `openTurnPending`）+ Git 仓可用且无直通非 git 目录 + **本会话改动已全部提交**。桌面与手机只消费该结果，禁止各自推导资格。
- **「已 commit」按 git `HEAD` 精确核验**：`ChangeTracker.inspectForIsolate` 额外输出本会话 `changedAbsPaths`（`touched` / `accepted` / 在途 / 待扫 / 多层 `linked` 去重后的规范绝对路径）；`WorktreeService.inspectForIsolate(folders, { sessionChangedAbsPaths })` 先跑一次全仓 `git status --porcelain -z --no-renames`（覆盖修改 / 暂存 / 删除 / 未跟踪 / 冲突，并对 `core.ignorecase=true` 归一大小写），再只对磁盘现存路径补一次 `GIT_LITERAL_PATHSPECS=1` 作用域 `--ignored=traditional`（覆盖被 `.gitignore` 忽略但仍落盘者，兼容 `[id]` glob 与中文路径、分块防命令行超长）；符号链接按祖先目录 + 叶节点双向 `realpath` 核验，逃出仓库根 / 指向嵌套仓 / 未诞生 HEAD / git 异常一律 fail-closed。只统计「本会话碰过的路径仍未提交」的件数 `uncommittedSessionChangedCount`；**源目录其它未提交改动不阻断**，仅作 `sourceDirtyCount` 提示（不会带入隔离区）。
- **与变更面板的「已提交」保护闸同源**：文件变更 Rail / Tab 的逐文件提交态（`uncommitted` / `staged` / `partial` / `committed` / `ignored`）与回退 / 接受安全闸共用 `src/main/worktree/sessionGitState.ts`（locale 固定 `LC_ALL=C`、`maxBuffer` 与 `gitReadExact` 同口径、HEAD 前后一致采样、多根 / 多基线 / 符号链接 / 嵌套仓 fail-closed）；派生预检的 `countUncommittedSessionPaths` 与它同库同口径。详见 [04-349-changes-rail-snooze-revive-and-single-source.md](04-349-changes-rail-snooze-revive-and-single-source.md) §五与契约 717。
- **派生实现（`src/main/engine/session/worktreeBranchOut.ts` 纯编排器）**：只经窄接口 `WorktreeBranchOutHost`，不 import `SessionManager`、不写引擎名字面量比较（守 D10 / `engine-literals`）。顺序：锁内冻结工作区快照（`captureWorkspaceIsolateSnapshot`，预检 / 创建 / 映射 / 交接同源，漂移抛 `WORKTREE_WORKSPACE_CHANGED`）→ `create([...snapshot.roots], engine, branch?, { exactBranch, pathStyle, requireAllGit: true, nonGitPolicy: 'reject', cleanlinessPolicy: 多根 ? 'require-clean-verified' : 'any' })` → `mapWorkspaceToWorktreeStrict` 严格映射（拒绝直通 / 坍缩）→ `markOwnership(子会话)` → 会话历史交接 → 建子会话（`cwd` / `workspaceRoots` 取同一映射结果、`planMode` 按需退出、`contextSeed` 追加路径边界声明）→ 严格事务提交（`saveMessages(skipUsageCache) → sessions.set → persistMetasOrThrow`）；中途任一步失败一律回滚检出 + 清理子会话消息 / usage cache / seed + 写盘撤回，残留随错误上抛，源会话零改动。详见 §㉑。
- **引擎交接只认能力位**：新增 `EngineManifest.worktreeForkNativeCwdSafe`（`claude` / `codex` / `omp` = true，`kimi` / `opencode` / `pi` / `dsh` / `antigravity` = false）。Plan 派生与不安全引擎一律走 **text-seed**（`serializeHandoverHistory` 预算窗口，超预算时预检即回报 `rehomeTrimsContext`）；安全引擎优先 file fork / `forkSource()`，**绝不调用 `forkable.fork()`**（部分引擎原生 `:fork` 不接受新 `cwd`），claude 的 `claudeForkKind === 'lazy'` 跨目录无效时丢弃并退回 seed。
- **自定义分支名（`@shared/worktreeBranchName` + `create({ exactBranch })`）**：前端实时校验 15 类 Git ref 违规 + ≤120 字符，空串 / 纯空白归一为「自动命名」（`cs/MMDD-xxxx`）；主进程再跑 `git check-ref-format --branch` 与 `show-ref` 权威复核，用户显式命名**非法**抛 `WORKTREE_INVALID_BRANCH`、**撞名**抛 `WORKTREE_BRANCH_EXISTS`（**绝不自动 `-2`**），多仓任一撞名全量回滚。落盘目录用 `branchPathStyle: 'custom-slug'`（单段安全 slug + 6 位 `sha1(branch)`），`feat/a/b` 与 `feat/a-b` 不再撞目录；自动命名保持 `legacy` 路径零变化，契约 370 管理扫描仍按 `symbolic-ref` 读真分支、不反推目录名；中途加目录继承该会话既有 `branchPathStyle`。
- **Plan 零打断（`worktree:implement-plan-in-worktree` / 手机 `worktree.implementPlanInWorktree`）**：单次 `runWorktreeOp(..., { allowPlanAwaiting: true })` 持锁贯穿「派生子会话 → `host.prompt(..., ack:'dispatch')` 等新引擎**真接单** → 源 / 子双侧 `markPlanImplemented` → 本地 `permission.resolved` 折叠源审批卡 → `close(源会话)`」。**严禁向源引擎 `answerPermission`**：reject 同样会被引擎当真实答案并恢复 `running`（Claude / Kimi / dsh / opencode 四条路径实证），等于把源引擎放回源目录继续写盘。首投失败返回 `stage:'prompt-failed'` 并**保留子会话**（已建检出与子会话不当失败回滚），源审批卡不动，重试不会重复建分支；未带 `messageId` 时按最新未实施 `planDoc` 兜底，`planExitRequestId` 一并纳入折叠。
- **双端同构 UI**：桌面 `ChatView` `⋯` 菜单「在隔离 Worktree 中继续…」每次打开重拉预检、不可用**禁用 + Tip** 点名原因（`archived` / `busy` / `multi-root-unverifiable` / `not-git` / `shadow-unavailable` / `has-changes`），`WorktreeMigrateDialog` 无「携带源目录未提交改动」勾选项、有可选分支名输入；手机 `SessionTitleMenu` 同款条目（禁用态 + 一行截断原因副文案）、`WorktreeMigrateSheet`（Hug Content 抽屉 + 钉底操作区）。两端共用 `@shared-ui/hooks/useWorktreeIsolateController`（预检 nonce 防陈旧、提交防重、分支名行内校验 + 服务端 `INVALID_BRANCH` / `BRANCH_EXISTS` 归槽）与共享 i18n `@shared/i18n/worktreeIsolate`（双端同源键集）。
- **Plan 实施入口（并排轻次钮）**：桌面 `PlanDocCard` 展开态 / `PlanDocPanel` / `PermissionSheet` 计划审批卡，手机 `MessageBubble` 的 PlanDocCard / `ApprovalCard` 计划抽屉，并排一枚描边次钮「在 Worktree 中实施」；`awaiting` 态照常可点（只 `running` / `starting` / `sending` / `dispatching` 与「在途派生」禁用），在途期间桌面 `1–9` 数字快捷键、`Ctrl+K`、`answerPermissionTo` 与面板批注重审一律锁死，手机 `StreamPane` 阻断主会话工作树上下文穿进子代理转录。
- **提交后即时解锁**：`has-changes` / `busy` 不写入跨挂载长缓存；被拦期间桌面监听窗口 `focus` 与焦点离开内置 `.xterm` 终端、手机监听前台返回（`visibilitychange` + `focus` 合并去重 + 500ms 冷却）、内置终端抽屉关闭、Plan 审批抽屉重开自动重查，提交完回到界面即可点。
- **移动端返回栈收口**：新增 `runAfterBackInterceptSettled(fn, { expectClose })` —— 抽屉关闭后等 `history.back()` 的 `popstate` 落定再 `replaceState` 覆盖当前会话帧（契约 69）；`history.back()` 在途时兜底不短于 500ms，`expectClose: true` 禁 pre-paint rAF 抢跑，切会话 / 卸载自动取消挂起回调。
- **路径边界声明（`workspaceFacts.worktreeIsolateNote`）**：写入子会话 `contextSeed` —— 声明检出 `cwd`、源目录路径只作参考且**禁止修改**、`node_modules` 为共享软链需先摘链再 `npm install / ci / prune`（沿用 §⑭ 选项 A 共享依赖）。不改 `workspaceFactsText` 既有每轮事实块口径。
- **验证与待实测**：定向 `npx vitest run` **20 文件 / 219 例全绿**（关键锚点：`exactBranch` 撞名抛 `BRANCH_EXISTS` 且多仓回滚、`custom-slug` 防 `a/b` 与 `a-b` 撞目录、`inspectForIsolate` 全提交放行 / 部分提交仍拒 / 软链豁免 / 未诞生 HEAD fail-closed、真实类实例「已提交放行 → 再改一个文件又拒」、Plan 挂起态派生时 `answerPermission` 未被调用、单锁持到首投、`prompt-failed` 保子、`awaiting` 态次钮可点且全局数字快捷键锁定、移动端抽屉关闭后不弹回源会话、`i18nParity` / `i18nEnglishPurity` 对齐）；`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0。按契约 417 **未跑全量**；桌面 Electron 与手机 PWA 真机端到端**待用户实测**。
- **规范沉淀**：`docs/agents/worktree.md` 新增契约 715（派生新会话模型 / 门禁 fail-closed / 能力位分流）、716（Plan 零打断编排红线）。

### ⑳ 工作区 / 仓库之外的改动：进变更清单但不阻断隔离（2026-12-02 收口）
- **背景与判据（功能设计遗漏，非纯代码 bug）**：用户贴两张截图问「这种不在对话生成的不在工作区的文件，比如计划文件在引擎自己目录里，就无法转 worktree，怎么优化呢」—— ① 隔离预检把对话判成 `has-changes`：「本会话有 3 个未提交的文件改动，提交后即可转入隔离区」，而这 3 个文件全在引擎自己的目录（Antigravity `brain/` 脑目录、`antigravity/accounts/slot-*` 槽位）里的 `*.md` 计划文件，**根本不可能被 `git commit` 进当前仓库**，于是入口永久死锁；② 变更面板把同一批文件错标成「已忽略 (2)」与「变更 1 · 无基线 M」。根因是两处口径都只规划了「工作区根内」：`normRel(root, abs)` 对根外路径产出 `../..` 形态，而影子侧忽略探测 `checkIgnored` 对越界相对路径**恒返 `unknown`**（契约 737 的 fail-closed）⇒ 区外条目既剪不掉也不敢删，最终被固化进 `protectedUntracked` 并在 `list()` 里被当作 `gitState:'ignored'`（假「已忽略」）；`countUncommittedSessionPaths` 把「仓外路径」与「仓内未提交」并入同一个 `uncommittedCount` ⇒ 预检永远拦。而建隔离区并不会丢失这些区外文件（新旧会话访问的是同一绝对路径），无需阻断。用户定调：「直接放行给提示吧，cwd外变更也进入变更清单」。
- **变更台账：根外路径一律 `tracked:false`，不再参与忽略探测** —— `src/main/engine/changeTrackerSemantic.ts` 新增 `isOutsideRootRel(rel)`（空串 / `..` / `../…` / 根与 UNC 绝对路径 / 跨盘符），`changeTrackerList.ts` 的 `computeDiffScopeFor` 改复用它（送进 git 的 pathspec 域零变化，仍绝不越界）；`changeTracker.ts` 的 `isGitInvisible` 对根外路径恒 `true` ⇒ `list()` 直接输出 `{ tracked: false }` 并**跳过 `checkIgnored`**，历史台账里被误写进 `protectedUntracked` 的区外路径也不再被覆写成 `ignored`；`revert` / `undoPreview` / `undoRevert` 对根外路径一律按 `git-invisible` 跳过 ⇒ 回退绝不碰外部文件（状态码与冲突语义零变化）。
- **Plan 挂起态：区外写入不再被算作「未核验的工作区写」** —— `changeTrackerAttribution.ts` 的 `recordEdit` / `recordToolTerminal` 仍把区外编辑记入 `touched` / `files` / `toolPaths`（清单可见、预检可计数、工具失败可回收），但**不再置** `mutationTools` / `hasMutation` / `anySuccessfulMutation`；`changeTracker.ts` 的 `hasDirtyOpenTurn` 只按**根内** `pending.files` / `pending.toolPaths` 判脏 ⇒ `inspectForIsolate` 的 `openTurnUnverifiedWrite` / `unverifiedClosedTurn` 不再被区外计划文件毒化，Plan 审批挂起态点「在 Worktree 中实施」不再被误拒 busy。
- **预检：新增 `externalCount` 与路径三分类（`src/main/worktree/sessionGitState.ts`）** —— 新增 `classifySessionPathCandidate` 产出 `in-repo`（仓内待核验相对路径）/ `blocked`（仓内不安全或不可核验）/ `external`（纯仓外，键为规范化路径），`countUncommittedSessionPaths` 返回 `{ uncommittedCount, externalCount, checkFailed }`：**纯仓外**（词法与物理均在仓库之外、且不经软链指向仓内，按 `workspacePathKey` 去重）只计 `externalCount`、不计入阻断；**继续 fail-closed 阻断**——`.git/`、仓内软链逃逸仓外、**仓外软链指向仓内未提交文件**（穿透核验，防绕过）、嵌套 git 仓、monorepo 同仓兄弟目录、未诞生 HEAD（0 commit）与 git 探测异常。`WorktreeService.inspectForIsolate` 透传 `externalSessionChangedCount`，`worktreeBranchOut.ts` 落成 `WorktreeIsolatePrecheck.externalChangedCount`（`eligible:true` 与 `has-changes` 两种结果都带，后者仍只按仓内未提交数报数）。
- **双端提示与接受口径** —— `src/shared/worktreeIsolate.ts` 的 `WorktreeIsolatePrecheck` 新增可选 `externalChangedCount`；`src/shared/i18n/worktreeIsolate.ts` 新增共享键 `worktreeIsolateExternalChangesNote`（「本会话另有 {n} 个工作区外文件改动，不受隔离区影响。」/ 英文同占位符）。桌面 `WorktreeMigrateDialog` 与手机 `WorktreeMigrateSheet` 在「源目录脏」提示之后各渲染一行中性提示（0 / 缺省不渲染）；派生成功时子会话系统公告追加一行同义说明，**不进 `warnings`**（成功 Toast 保持绿色，不误报黄色告警）。`sessionLifecycleOpsCoordinator.changesAccept` 允许「已在会话台账 `touchedPathsFor` 内」的区外路径单文件接受（`changesDiff` / `changesRevert` 的会话词法边界一律不动）。
- **验证与待实测** —— 定向 `npx vitest run --maxWorkers=4` **14 文件 / 154 例全绿**：`WorktreeService.test.ts`（纯区外 `uncommitted=0 / external=2`、仓外软链指向仓内未提交仍计 1、monorepo 兄弟目录仍阻断、混合清单 `uncommitted=6 / external=1`）、`changeTracker.emptyScope.test.ts`（区外 E2 条目 `tracked:false` 且 `gitState` 缺省、`checkIgnored` 零调用、旧台账 `protectedUntracked` 不产生伪 `ignored`、`force` 回退不碰外部文件、接受后仍无 `gitState`）、`changeTracker.isolate.test.ts`（区外编辑 `openTurnUnverifiedWrite` / `unverifiedClosedTurn` 保持 false，根内编辑照旧置位）、`worktreeBranchOut.test.ts`（纯区外 `eligible:true` + `externalChangedCount`、混仓 `has-changes` 带该计数、子会话公告含提示且 `warnings` 为空）、`sessionWorktreeCoordinator.worktreeIsolate.test.ts`（真实类实例端到端：区外计划文件 → 清单 `tracked:false` → 普通与 Plan 两种预检均 `eligible` → 真实派生检出）、`sessionLifecycleOpsCoordinator.changes.test.ts`（`changesList` 区外条目不误标 `ignored`、台账内区外路径可接受 / 台账外仍拒）、双端弹层 / 抽屉提示渲染与 0 值不渲染用例；`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）**exit 0**；按契约 417 **未跑全量**。**待用户实测**：打开写过引擎目录计划文件的对话 → 变更面板出现该文件且标「无基线」而非「已忽略」→ `⋯` 菜单「在隔离 Worktree 中继续…」可点 → 弹层出现「本会话另有 N 个工作区外文件改动，不受隔离区影响。」→ 创建并切换成功、新会话首条系统提示带同义一行；Plan 模式「在 Worktree 中实施」同样可点。
- **行为口诀**：**「仓库外面的文件不该卡住仓库里面的隔离 —— 它们进清单但不进阻断；引擎自己目录里的计划文件永远 commit 不了，就别拿 `commit` 当解锁条件」**。
- **规范沉淀**：`docs/agents/worktree.md` 契约 715 补强——隔离资格须把「仓内未提交（阻断）」与「纯仓外（放行 + `externalChangedCount` 提示）」拆两级，区外路径一律不进 `checkIgnored`。
### ㉑ 多目录 Workspace 零改动中途转入隔离 Worktree（v3.1 架构收口，2026-12-24 补齐）
- **背景与判据（功能设计遗漏补齐，非纯代码 bug）**：§⑲ 曾把多根工作区一律判 `multi-root-unverifiable`，用户追问「多目录 Workspace 在没有任何文件改动时，中途转入隔离 Worktree 怎么实现」。复核确认多根并非不能隔离，而是「本会话改动跨根归因 + 脏改动携带」尚不可靠，因此先开放**零仓内改动专用通道**：仅当本会话没有仓内改动记录且所有源检出 Git 可观测干净时放行，任一目录有改动记录 / 未提交改动 / 探测失败即拒绝，不携带改动、也不承诺「提交后一定能转」；共享依赖按 Option A 沿用既有 `linkSharedDeps`（契约 393 软链摘链与脏豁免 + 交接禁令提示），隔离边界明确收窄为「Git 工作树全根隔离 + 共享只读 `node_modules` 软链已知例外」。
- **策略与探测分层（高内聚低耦合）**：
  - `src/main/engine/session/worktreeIsolatePolicy.ts`（新增）：不可变工作区快照 `captureWorkspaceIsolateSnapshot` 在锁内一次性冻结规范化 `effectiveWorkspaceRoots`（旧会话 `workspaceId` 回退只读一次）、active cwd 与有序指纹；`verifyWorkspaceSnapshotUnchanged` 在创建与交接前复核漂移抛 `WORKTREE_WORKSPACE_CHANGED`。单根沿用已提交核验；多根零改动通道按 `priorRootChangeRecorded` / 仓内改动记录 → `multi-root-unverifiable(session-changed)`、源检出脏 → `multi-root-unverifiable(source-dirty)`、探测失败 → `git-probe-failed` 精确分流；纯仓外 Plan 文件只计 `externalChangedCount` 不阻断。编排器不再堆策略分支。
  - `src/main/worktree/worktreeIsolateProbe.ts`（新增）：三态 Git 探测（`git` / `non-git` / `probe-failed` 分离，统一 `gitReadRaw` 固定 `LC_ALL=C`）；逐唯一 `checkoutTop` 用 `dirtyFilesFor` 复核清洁度，读取失败显式 `sourceDirtyCheckFailed` + 精确 `sourceDirtyFailedFolders`（绝不把失败当干净）；`multi-root-zero-change` 逐路径跨仓分类（纯仓外才放行，悬空 / 相对 / 多跳软链按真实父目录解析 fail-closed）。
  - `src/main/worktree/sessionGitState.ts` 复用 `gitRunner` 底层原语（`probeRepoHead` / `gitReadRaw` / `NOT_GIT_REPO_RE`），`dirtyFilesFor` 改 `gitReadExact` 且 porcelain 解析兼容 CRLF；`classifySessionPathCandidate` 补相对悬空软链按 `realpath(dirname)` 解析并规范 `seen` 键，封堵目录别名两跳逃逸。
- **单链严格创建与事务回滚**：
  - `WorktreeService.create` 复用同一条创建链，新增 `requireAllGit` / `nonGitPolicy: 'reject'`（禁止非 Git 直通与探测失败降级）与 `cleanlinessPolicy: 'require-clean-verified'`（每仓 add 前后 + 多检出终态复核 HEAD 与干净态）；`mapWorkspaceToWorktreeStrict` 拒绝未命中 / 直通源路径 / 子目录坍缩，子会话 `cwd` 与 `workspaceRoots` 必须取同一映射结果（含旧 `workspaceId` 回退会话）；`cleanupWithReport` 产出 `WorktreeCleanupResidue`（`remove-checkout` / `delete-branch`），并用 `gitReadRaw` 区分分支确不存在（exit 1）与瞬时故障，避免误删契约 370 托管标记。
  - `src/main/engine/session/sessionCreateTransaction.ts`（新增）：派生会话提交顺序 `saveMessages(skipUsageCache: true) → sessions.set → persistMetasOrThrow`（唯一落盘与广播点，消除 200ms 防抖刷盘泄漏半成品子会话）；失败时内存删除 + `dropUsageRowCacheEntry` + `removeSeedFile` + `deleteMessages` + 立即写盘撤回 + 尽力回滚检出；`attachResiduesToError` 合并去重残留，`WorktreeError.residues`、IPC `data.residues` 与消息 `[WORKTREE_RESIDUES]` 区块三处同源保真，双端弹层提示残留指引；`MessageStore.delete` 在写链 rejected 时仍清理快照 / journal 与状态。
  - `src/main/engine/workspaceFacts.ts`：`worktreeIsolateNote` 多根版本列出全部隔离根与全部源目录禁令，仍带共享软链勿穿透警告；`workspaceFactsText` 的 400 字截断不替代一次性完整禁令。
- **ChangeTracker 多根归因与换根历史保留**：
  - `src/main/engine/changeTrackerIsolate.ts`（新增）：拆分只读门禁汇总与多根归属纯谓词（`isAbsInsideAnySessionRoot` / `isAnyToolPathInWorkspace` / `hasInRootPendingPaths` 覆盖全部根）；`detectRebindIsolateHistory` 在 `preserveIsolateHistory` 换根前无条件核查 `fileToolWindows` / `pendingTurns`，并递归折叠 `linked` 子会话的改动、在途写、缺失基线与损坏台账；`shadowGit.getIsolateShadowStatus` 双向规范路径匹配且空表零 syscall 快速路径。
  - `sessionEventHandlers`：`session_move` 换根判定按规范路径并接入 `effectiveWorkspaceRoots` 回退，多根同工作区切主目录传 `preserveIsolateHistory: true`；`changeTrackerLedgerCodec` 空台账裁剪豁免 `priorRootChangeRecorded`。
- **双端预检状态机与错误 / 残留保真**：
  - `@shared/worktreeIsolate` 收口：`WorktreeIsolatePrecheck` 增 `multiRootBlockKind` / `probeFailedFolders` / `rootCount`；`isWorktreeIsolateCleanlinessBlocked` / `shouldCacheWorktreeIsolatePrecheck` / `shouldWatchWorktreeIsolateRecheck` / `resolvePrecheckAfterLoad` 双向覆盖合格态、可恢复阻断态与瞬态失败（800ms 冷却、瞬态失败清零冷却、`bypassCooldown` 强刷不被陈旧 in-flight 吞掉）；`worktreeIsolateIneligibleMessageSpec` / `worktreeIsolateSubmitErrorSpec` 统一双端文案；`parseWorktreeIsolateError` 剥离 Electron IPC 前缀与 `[WORKTREE_RESIDUES]`，优先消费结构化 `data.residues` 防双显。
  - 桌面 `usePlanWorktreeIsolate` 改为模块级 `scopeKey = sessionId + planRequestId` 单飞状态表（三处 Plan 入口共享、引用计数全局监听、`focus` / `.xterm` focusout 重查）；手机 `useWorktreeIsolateAction` 同口径（前台 / 关终端 / 重开审批重查）；`useWorktreeIsolateController` 提交拒绝后 finally 重查、编辑分支名清错误但保留残留提示；双端弹窗 / 抽屉渲染精确 `source-dirty` 文案、无边框「重试」按钮与残留提示，`session-changed` 不显示无效重试。
  - `appResult.toRemoteError`：`WorktreeError` 用 `cutText(message, 1500)` 保留残段，仅 `residues?.length > 0` 时附 `data.residues`；`mobile/src/rpc/client.ts` 为 `worktree.isolatePrecheck` 60s / `branchToWorktree` 120s / `implementPlanInWorktree` 120s 配超时。
- **验证与待实测（按契约 417 未跑全量）**：3 轮对抗式评审终审 `APPROVED (0 blocking / 0 major / 0 minor)`；定向 18 文件 / 306 用例全绿（`worktreeBranchOut` 23、`sessionWorktreeCoordinator.worktreeIsolate` 8、`WorktreeService` 32、`WorktreeMerge` 47、`changeTracker.isolate` 24、`messageStore` 68、`sessionEventRouter.errorIsolation` 8、`worktreeIsolate` 10、双端 hook / 组件与 i18n parity 等）；5 项关键不变量变异可失败性自检逐项 `PROVEN_RED` 并字节级恢复；`typecheck:quick`（node / web / mobile / test 四套增量 tsc）与 `hooks-guard` / `check-deps` / `check-reuse` / `rpc-wire-parity-guard` / `agents-md check` / `lint` 通过；`arch-budget-guard` 本会话文件达标（3 个无关并发文件越界未触碰）；接缝包回归相关 `WorktreeMerge.test.ts` 47/47 通过，其余红项为无关并发会话改动。Dev Harness 可启动、过布局神谕并干净退净，但其安全策略禁用 `worktree:*` / `workspace:*` 与 `sessionCreate({ workspaceId })`，**未能在 Harness 内完成端到端 UI 验收，待用户实测**（最小复现：干净双目录 Workspace 经 `⋯` →「在隔离 Worktree 中继续…」进入保留双根的新隔离会话；第二目录变脏显示精确 `source-dirty` 与重试；已有仓内改动记录不显示无效重试；多根 Plan 实施派发到双根隔离会话）。
- **行为口诀**：**「多目录只放行零仓内改动且全源检出干净；根清单一次快照贯穿预检、创建、映射与交接；创建前后复核，失败尽力回滚显式报残留；双端只消费共享状态机，阻断 / 合格 / 瞬态双向重查」**。
- **规范沉淀**：`docs/agents/worktree.md` 契约 715 修订（多根零改动通道与纯仓外口径）、716 补强（多根 Plan 同源资格与失败不派发）、新增契约 875（多根派生快照 / 严格创建 / 残留上报 / 双端状态机）。

---

## 3. 界面交互与双端功能闭环

### 桌面端体验
1. **新建会话页（`NewSessionView` / `WorkspaceDialog`，2026-09-11 演进，详见 §4.150）**：
   - **常驻置顶与偏好记忆**：Worktree 隔离开关（`WorktreeToggle`）直接常驻于引擎选择器正下方居中展示，偏好实时存入 `localStorage`（`cyberslots:new-session-worktree`）；
   - **一步直达开启会话**：点击 PROJECTS 历史项目、WORKSPACES 历史工作区或选定文件夹直接发起创建进入会话，移除多余确认条与开始按钮；选非 Git 目录弹轻量对话框（`DialogFrame`）支持一键以普通模式创建；
   - 点击分支切换图标可展开分支选择器（`WorktreeBranchPicker`），自由选择「创建新分支 `cs/...`」或「附着现有 `cs/*` 分支」；
2. **会话顶栏与合流面板（`ChatView` / `WorktreeMergePanel`）**：
   - 顶部工具栏展示 Worktree 分支胶囊（`GitFork` 图标 + 分支名 + 变更状态）；
   - **分支胶囊三色待处理高亮与懒拉预检（`WorktreeBranchChip.tsx`，2026-09-11 演进）**：胶囊已拆为独立组件，按隔离区状态着色——冲突解决中琥珀（warn）/ 有待提交改动（dirty）或待合流提交（ahead）金色（accent）/ 干净中性灰，与移动端头部徽标同口径；高亮数据为组件自懒拉 precheck（进入/切换会话 + 回合收尾 + 程序化提交 nonce 三触发，token 丢弃切会话后迟到响应），刻意不读 `worktreePending` 汇总表（无 dirty 维度，表达不了「代码待提交」）；Tip 悬浮层同步展示状态行（「冲突解决中…」/「隔离区有 N 个提交待合流 · 未提交改动」）；
   - 点击唤出通透毛玻璃合流面板，展示预演结果（无冲突 / 待合并 / 冲突中）；
   - 发生冲突时，提供「让 AI 解决冲突」专属动作，自动组装冲突文件路径与上下文提示词发送至输入流，由 Agent 在隔离区内解决冲突并验证；
   - 合流成功后成功视图定格 600ms 即自动关闭并浮出全局 success Toast（详见下方第 4 条），仍支持合流时勾选「合并后删除隔离区并回到主目录」或保留隔离；
3. **删除与迁移弹窗**：
   - `WorktreeDeleteDialog`：直观展示未提交文件列表与提交数，提供保留分支安全删除选项；
   - `WorktreeMigrateDialog`：**（2026-11-28 收口）** 普通会话「在隔离 Worktree 中继续…」（入口在 `ChatView` 头部 `⋯` 菜单，不可用置灰 + Tip 点名原因）—— 基于当前对话**派生新的隔离子会话**、可选自定义任务分支名、无「携带源目录未提交改动」勾选项；Plan 三处实施面（`PlanDocCard` / `PlanDocPanel` / `PermissionSheet`）另带并排次钮「在 Worktree 中实施」（`awaiting` 态可点，在途锁全局数字快捷键）。

5. **桌面端 Plan 零打断实施入口（2026-11-28 补齐，契约 715 / 716）**：
   - `usePlanWorktreeIsolate` 为三处实施面共用预检与直达通道：按 `sessionId + planRequestId + 状态 + 变更刷新 tick + updatedAt + 消息数 + 工作区根签名` 去重单飞，跨入口共享在途忙态；`has-changes` / `busy` 不写长缓存，被拦期监听窗口 `focus` 与焦点离开内置终端后自动重查（提交完即刻解锁）；
   - 点击后无弹窗、无确认框：主进程单次 `runWorktreeOp` 内派生新隔离子会话 → 等新引擎真接单 → 双端计划卡标已实施 → 本地折叠源审批卡 → 关闭源会话；成功后自动切到子会话并 Toast 分支名，首投失败给 `warn` Toast 并保留子会话。
4. **桌面端合流成功自动收场（`src/renderer/src/components/WorktreeMergePanel.tsx`，2026-11-18 收口，契约 603）**：
   - **痛点与判据**：`worktreeMergeFinalize` 成功后桌面端停在成功视图、必须再点「完成」才关窗，而移动端同一终态早已按契约 83 定格 600ms 自动收起抽屉并弹全局 Toast——同一交互只规划了移动端，属**功能设计遗漏收口（双端交互不一致）**；
   - **改法**：成功视图（逐仓绿勾 + `→` 基线短哈希）保留 600ms 后自动 `closeWorktreeMerge()`；结果文案（`worktreeMergeSuccessReturned` / `worktreeMergeSuccessKept`）在关闭同时经全局 `showToast({ message, kind: 'success' })` 承接；自动离场定时器在手动关闭（X / Esc / 完成）、切会话、面板卸载时清理，触发时校验 `worktreeMergeSessionId` 仍指向原目标，避免旧定时器关掉定格期内重开的同会话面板；finalize 失败仍留在面板并上常驻失败卡；
   - **回归锚点**：`WorktreeMergePanel.test.tsx` 新增「合流成功：定格 600ms 后自动关闭面板，结果文案改由全局 Toast 承接」（fake timers 只接管倒计时；断言定格期内成功视图仍在、推进 600ms 后 store 面板归 null 且 Toast 为 success），15/15 PASS；

### 移动端体验
1. **首页新建抽屉同构（`mobile/src/pages/HomePage.tsx`，2026-09-11 演进，详见 §4.150）**：
   - 引擎选择器正下方常驻隔离开关（偏好存 `cyberslots:mobile-worktree`），点击项目/工作区/选定目录一步直达秒开会话；非 Git 目录弹出毛玻璃 `ConfirmDialog` 确认框；
   - **目标级创建状态分流（`creatingTarget`）**：彻底解除点项目误触发 Chat 卡 BrandSpinner loading 动效的缺陷，被点击项目/工作区就地微光高亮并展示 Spinner，底部动态提示目标工程名；
2. **移动端会话页与合流抽屉（`mobile/src/pages/SessionPage.tsx` / `mobile/src/components/WorktreeMergeSheet.tsx`）**：
   - **顶栏分支徽标升级**：顶部工具栏动态呈现 Worktree 分支胶囊（`worktreeBranch`），点击直接唤出贴底通透的 `WorktreeMergeSheet` 合流抽屉，告别仅 Toast 的只读限制；
   - **输入框上方合流行条与忙碌解耦（`WorktreeMergeBar` / `SessionPage`）**：输入框上方 rails 区（与队列/赛马/目标横条同槽位）在隔离区有待合流提交或处于冲突态时浮现，展示提交数、冲突告警与标准定宽插槽内的「合并」及 ChevronRight 图标；**会话忙碌时仅将左侧图标切换为 BrandSpinner 动效，文案恒定保持真实合流状态**（彻底废除误导性的「AI 正在处理…」顶替文案，消除用户误判 AI 正在自动合流的痛点）；
   - **抽屉状态机全量镜像与精细反馈**：抽屉按 Git 实时预检分流呈现：
     - **未提交改动（dirty）与 noop 反馈**：展示脏文件清单；单仓时提供无边框提交标题输入框，点击「让 AI 提交」一键派发并收起抽屉；支持「立即提交」快速提交，提交结果重构为 `done`（展示提交标题与 commit hash）与 `noop`（工作区已是干净状态时显式给出中性提示）状态机；
     - **冲突解决中（conflict）**：列出未解决冲突文件清单，支持一键「让 AI 解冲突」以及带两段防误触确认的「放弃合并」；
     - **可合流（mergeable）与 600ms 成功自动关闭**：展示提交计数、基线前进提示与冲突预演，支持「合并后删除隔离区并回到主目录」勾选（非末引用时安全置灰并给出说明），主按钮一键合流并自动 finalize；合流成功或纯清理成功后主按钮就地过渡为绿色 Check 成功态、条目带绿勾与短哈希，600ms 延迟平滑自动收起抽屉并弹出全局 Toast；
     - **已被基线包含（nothingToMerge / alreadyMerged）**：提示「已并入基线」，末引用时提供「清理并回主目录」；
     - **阻断状态（blocked）**：主仓库存在未提交修改（baseDirtyFiles）时明确引导「请在电脑端主仓库提交或 stash 临时改动」；**（2026-10-05）** 源目录纯修改型未暂存重叠改走自动临时收起通道（不再阻断），面板以中性色列「将自动临时收起」区；
     - **动作失败常驻失败卡（2026-10-06 收口）**：抽屉内容区顶部常驻「⚠ 上次合流动作未执行 + 时间戳 + 描述 + 逐行文件清单 + 机器码小字徽标 + 知道了/重试」——动作执行错误提升到 `remoteStore.worktreeMergeActionError`（按 sessionId 键控），**precheck 成功绝不清**（根治旧实现 `setError` 后 `refresh` 把错误清掉的「闪失」），面板重开保留、应用重启消失；文件清单复用 precheck 同款等宽逐行组件（不再被 HTML 折叠成一行 + `break-all` 从单词中间截断）；
   - **主进程提示词装配零漂移与只提交不修改红线（`worktree.mergeDispatch` / `worktreeMergePrompt.ts`）**：AI 提交与解冲突的提示词统一在主进程读取桌面设置中的模板（`settings.worktreePrompts`）与全局语言偏好，在服务端拼接后复用 `sessionSend` 原路投递；**在 dirty 提交提示词中注入严格红线约束**：禁止新建、编辑、删除任何代码文件、配置或注释，禁止执行格式化或 lint --fix 等改写命令，审查发现问题仅在回复说明、绝不顺手修改，防污染任务分支；
   - **合流成功即时感知**：合流成功后服务端显式补推 `session.updated`，移动端触发 `invalidateMessages` 重拉，消息流中即刻呈现 ✅ 系统合流总结公告，会话就地变回源目录普通会话。
   - **徽标色调快照驱动与投影 SSOT 收口（`remoteService.ts` / `SessionPage.tsx`）**：顶栏徽标三色（冲突琥珀 / 待合流或未提交金色 / 干净中性灰）的唯一数据源收敛为移动端共享 `pendingMerge` 快照（同桌面 Sidebar `worktreePending` 口径）——首页聚合拉取与本页 precheck 回写双通道保鲜，进入会话**首帧即正确着色**（无 precheck 往返灰窗）；快照缺失（未曾拉取/旧桌面）降级中性灰不误导。同时删除 `remoteService.ts` 内过期的本地 `toSummary()` 拷贝，`session.updated` 事件推送统一改用 `settingsProjection.toSessionSummary` 单一权威投影，根治引擎唤醒事件推送缺 `worktreeBranch` 字段导致「徽标消失→列表响应回来又重现」的闪烁；precheck 返回 null（非隔离会话）不回写快照。
3. **会话列表待合流分支徽标无界纯色块收口（双端 `SessionCard.tsx` / `Sidebar.tsx` / `index.css`，2026-09-12 收口）**：
   - 隔离会话在存在待合流改动（ahead/dirty）或处于冲突中（merging）时，桌面侧栏（17px）与移动端会话卡（15px）的分支图标（`GitBranch`）统一挂载圆形状态底衬（`.wt-branch-badge`）；
   - **严格践行去硬线与无界色块设计契约**：彻底剔除此前附加的 1px 内描边（`box-shadow: inset 0 0 0 1px ...`），底衬调整为轻柔清透的 18% 无界纯色块（待合流金色 `color-mix(in srgb, var(--accent) 18%, transparent)` / 冲突琥珀 `var(--warn) 18%`）；在白底卡片或深色底板上自然呈现为一枚柔和微光斑，消除生硬圆圈轮廓，双端视觉规范统一。
4. **双端输入框上方叠层行条（TopRails）层级置顶与边框收口（双端 `Composer.tsx` / `SessionPage.tsx`，2026-09-12 收口）**：
   - **交付第一优先级置顶**：隔离检出合流行条（`WorktreeMergeBar` / `mergeBar`）代表工作区存在尚未并入主干的独立提交或待解决冲突，具有最高的交付与风险警示优先级。在此前实现中，桌面端误将 `cronRail`（定时任务去向）排在首位，移动端误将 `cronRail` 与等待发送队列排在合流行条上方，导致待合流提醒被反向压制；
   - **双端严格一致的垂直层级**：双端输入框上方叠层行条卡（TopRails）统一以 `WorktreeMergeBar`（合流条）为绝对第 1 个子元素，其后依序为定时任务去向（`cronRail`）→ 等待发送队列（`QueuePanel` / `queue`）→ 待办清单（`PlanWidget`）→ 赛马状态（`RaceStatusPill`）→ 文件改动（`ChangesBar`）→ 目标状态（`GoalBar`）；
   - **移动端边框与分隔线精准对齐**：移动端 `mergeBar` 置顶后，当下方存在任意后续 rail 时挂载底部细线（`borderBottom`）；`cronRail`、等待发送队列与 `showPlanPill` 的 `separator` 与 `borderTop`/`borderBottom` 判定统一排除已置顶的 `mergeBar`，杜绝双重边框与背景缝隙；
   - **双端测试守卫**：桌面端新增 `Composer.topRailsOrder.test.tsx` 严格断言存在队列时 `WorktreeMergeBar` 必为首个子元素；移动端 `SessionPage.worktreeBadge.test.tsx` 扩充多 rail 并存时 `mergeBar` 绝对置顶断言。
5. **移动端合流抽屉极简无感闭环与就地微动效（Button Morphing）收口（`mobile/src/components/WorktreeMergeSheet.tsx`，2026-09-12 收口）**：
   - **移除硬编码限高与自然包裹（Hug Content）**：移除了 `<Sheet>` 上死板硬编码的 `cardClassName="min-h-[30vh]"` 约束，改为随内容自然弹性贴合包裹；大按钮始终紧贴在抽屉最底部，下方由 `px-4 pb-4` 优雅收口，彻底根除“按钮上浮、下方空白一大块”的排版畸变；
   - **防抖动高度守卫（Zero Jitter）**：合并/清理执行期间保留提交完成横幅与条目信息，点击「合并回主分支」或「清理并回主目录」时不再提前清空 `commitOutcome`，卡片高度全程稳定不坍塌、不跳动；
   - **就地微动效流转（Button Morphing）与触感反馈**：执行中主按钮保持金色背景并旋转 `BrandSpinner` AI 脉冲；成功瞬间触发手机成功轻震（`haptics.notification('success')`），按钮背景平滑过渡为翡翠绿（`var(--ok)`，`transition-all duration-200`），文字原地变为 `<Check size={14} className="stroke-[2.5]" /> 已合并回主分支`（或已清理并回到主目录）；仓库行条目左侧点亮绿勾，右侧提交数平滑替换为目标 commit 短哈希（如 `→ 6b412345`）；
   - **优雅自动离场与无感闭环（Auto-Dismiss & Toast）**：保持 600ms 定格确认期，让视线与触感从容接收完成反馈；随后自动触发抽屉离场（顺滑播放贴底抽屉专用的 `sheet-dock-out` 动效 240ms 滑落收起）；抽屉收起后，主屏幕上方自然浮出 Toast 提示：`已合并回源仓库，本会话已回到主目录继续工作。`；用户无需二次点击无意义的「完成」按钮；
   - **多语言与单测覆盖**：新增中英文 `worktreeMergeSuccessBtn` 与 `worktreeMergeCleanupDoneBtn` 文本；`WorktreeMergeSheet.test.tsx` 扩充 14 项单元测试（覆盖按钮成功态、600ms 延时自动退出与 Toast 校验，14/14 PASS）。
6. **双端 dirty 快速提交零产出（noop）状态反馈与中性提示收口（双端 `WorktreeMergePanel.tsx` / `WorktreeMergeSheet.tsx`，2026-09-12 收口）**：
   - **零提交反馈缺失根因**：隔离区处于未提交（dirty）状态时，用户点击「立即提交」按钮，若工作区改动在此前已被外部进程或 AI 提交/还原，底层 `worktree.quickCommit` 检查工作区已干净返回 `{ ok: true, entries: [{ status: 'noop' }] }`；在此前实现中，双端未对 `noop` 做独立状态机分流，视图未发生状态流转时用户只能看到提交按钮置灰，无法确定是处理失败还是已成功；移动端甚至会因为 `r.ok === true` 误弹「已提交」成功 Toast 造成认知混淆；
   - **提交横幅重构为 done / noop 状态机**：双端组件将原 `justCommitted` 扩充为 `commitOutcome`（`{ kind: 'done', title, hashes }` 与 `{ kind: 'noop' }`）；
     - **`done` 态**：存在真实 commit 产生时，展示绿色完成横幅与 Commit Hash，移动端派发成功 Toast；
     - **`noop` 态**：零提交产生时，全数据视图下显式呈现中性信息横幅：`没有需要提交的改动（隔离区已是干净状态，改动可能已被提交或还原）`，移动端同步派发中性 Toast，严禁制造已提交假象；
   - **多语言与单测覆盖**：双端补齐中英文 `worktreeMergeCommitNoop` 词条；桌面端 `WorktreeMergePanel.test.tsx` 新增 noop 零产出中性提示单测（7/7 PASS）；移动端 `WorktreeMergeSheet.test.tsx` 新增 noop 中性横幅与中性 Toast 单测（14/14 PASS）。
7. **Worktree 隔离会话动态加目录源路径反映射与存量污染实体启动清扫（`src/main/engine/SessionManager.ts`，2026-09-12 收口）**：
   - **分支名工作区泄漏与脏实体膨胀根因**：隔离会话在运行中途添加外部目录时，`SessionManager.sessionWorkspaceUpdate` 会先将目录集合改写为隔离检出目录（`userData/worktrees/<repoHash>/<branch>/...`）以便引擎进行隔离开发；但此前实现遗漏了建账反映射处理，直接持检出路径去执行工作区指纹查找（`findWorkspacesByFingerprint`）与实体创建（`created.folders`），导致：
     1. 指纹查找必然与现有按源目录建账的实体 miss，每次中途加目录都会在 `settings.workspaces` 中新建一个独立工作区实体，导致设置表单向膨胀；
     2. 实体名称通过 `workspaceDisplayName` 从路径 basename 衍生，直接拼出了 `cs-0909-ryz4 + cs-0909-ryz4` 这类分支名标题，被移动端 `workspace.list` RPC 与桌面新建对话页直接读取并渲染，严重违反「严禁向用户暴露无意义的临时检出分支目录名」的设计规范；
   - **写侧源路径反映射闭环**：`sessionWorkspaceUpdate` 在指纹匹配与创建实体前，通过 `entityMembers = wt ? members.map((m) => mapWorktreeToRoot(wt, m)) : members` 将隔离检出路径全面反映射回用户宿主源目录；指纹比对、实体 `folders` 持久化及自动命名全部基于真实项目路径收敛，会话运行时内部的 `s.meta.workspaceRoots` 与 `s.meta.cwd` 保持检出路径不受影响；
   - **存量污染实体启动期自愈清扫（Auto Sweep）**：`SessionManager` 构造函数挂载 `sweepWorktreeWorkspaceEntities()`，在应用启动时自动检测 `settings.workspaces`，一旦发现条目 `folders` 含有 `userData/worktrees/` 临时路径即判定为历史污染实体并执行过滤剔除与落盘保存；绑定了被清理实体的历史会话继续保留自身 `workspaceRoots` 快照正常工作，实现双端工作区列表静默自愈。
8. **双端合流改动文件清单全量独立滚动与硬截断消除（双端 `WorktreeMergePanel.tsx` / `WorktreeMergeSheet.tsx`，2026-09-17 收口，契约 180）**：
   - **硬截断痛点根因**：隔离区处于未提交（dirty）或冲突解决中（conflict）时，合流面板需要展示变更文件列表；此前实现中硬编码了 `FILE_LIST_CAP = 20`，超过 20 个文件时强制截断仅展示前 20 项并尾随 `… +N`，超出部分的文件在任何操作下均不可见，用户无法核验完整的待合流改动；
   - **全量渲染与容器独立滚动**：彻底废除 `FILE_LIST_CAP = 20` 硬截断，改为全量展示改动文件列表；
   - **容器限高与交互防抖**：
     - **移动端 `WorktreeMergeSheet.tsx`**：文件清单容器设置 `max-h-[38vh]` 并开启 `overflow-y-auto overscroll-contain` 内部独立平滑滚动，长清单手势滑动受限于清单内部，滑到边缘不穿透抖动抽屉，且确保下方的提交标题输入框与「立即提交」/「让 AI 提交」等核心行动按钮常驻可见；
     - **桌面端 `WorktreeMergePanel.tsx`**：文件清单容器设置 `max-h-56` 并开启 `overflow-y-auto overscroll-contain scroll-quiet` 内部平滑滚动，界面整洁不失衡；
   - **自动化单测守护**：`WorktreeMergeSheet.test.tsx` 与 `WorktreeMergePanel.test.tsx` 各自扩充 34+ 文件的全量渲染与容器滚动断言测试，断言前 20 条与超出 20 条之后的文件（如第 21 条、第 34 条）均真实挂载于 DOM，彻底消除 `… +N` 截断。
9. **双端提交标题输入框一键清空（Clear）与移动端防失焦收口（双端 `WorktreeMergePanel.tsx` / `WorktreeMergeSheet.tsx`，2026-10-01 收口，契约 296）**：
   - **痛点与设计决策**：合流面板在未提交改动（dirty）状态下提供提交标题输入框并支持一键「带入对话标题」；此前缺乏一键清空机制，用户修改自拟标题时需手动逐字删除；移动端触屏无真实 hover 且容易发生 Sticky Hover 粘滞，因此双端建立明确分流：
     - **桌面端（`WorktreeMergePanel.tsx`）**：输入框外层包裹 `group relative`，仅在存在标题内容（`commitTitle.length > 0`）且处于鼠标悬停（Hover）或获得焦点（Focus）时浮现清空按钮（X）；按钮采用 `h-5 w-5 rounded-full` 居中对齐，支持 `<Tip>` 悬浮提示「清空标题」（`Clear title`）；通过 `onMouseDown={(e) => e.preventDefault()}` 阻止失焦，点击执行清空并即刻调用 `titleInputRef.current?.focus()` 维持输入焦点；
     - **移动端（`WorktreeMergeSheet.tsx`）**：严格依循移动端 While-Editing 规范，仅在有内容且聚焦（`commitTitle.length > 0 && titleFocused`）时浮现清空按钮；未聚焦浏览态绝对隐藏以保持界面纯净不遮挡长文本；按钮采用外层 $28\text{px} \times 28\text{px}$ 舒适触控区与内层 $16\text{px}$ 柔和圆盘设计，关键挂载 `onPointerDown={(e) => e.preventDefault()}` 阻止输入框默认失焦导致键盘收起或点击事件被吞噬，触发 `haptics.impact('light')` 轻震反馈并保持聚焦；
     - **避让与多语言**：双端输入框右侧显式预留内边距（桌面 `pr-7` / 移动端 `pr-8`）防止长标题与叉号叠碰；补齐桌面端与移动端四处 i18n 词条（`worktreeMergeClearTitle`）；
   - **自动化单测守护**：`WorktreeMergePanel.test.tsx` 扩充 hover、unhover、focus 显隐与点击清空并保留 focus 单测（9/9 PASS）；`WorktreeMergeSheet.test.tsx` 扩充 focus 唤出、blur 隐藏、pointerdown 防失焦与点击清空保留 focus 单测（16/16 PASS）。
10. **移动端合流抽屉 dirty 态提交输入与动作钮钉底，根治软键盘抬起遮挡（`mobile/src/components/WorktreeMergeSheet.tsx`，2026-10-05 收口，契约 180）**：
    - **痛点根因（功能设计遗漏）**：dirty 态把提交标题输入框与「立即提交 / 让 AI 提交」两枚动作钮留在滚动区内。软键盘抬起时 `Sheet` 已正确地把卡片抬到键盘上方并扣成 `82vh - inset`，但滚动区里 `max-h-[38vh]` 的文件清单不随卡片缩小，把输入框与按钮顶出卡片下沿 —— 正好压在键盘后面；契约 180 此前只钉了「清单不截断」，漏了「输入与动作钮不参与卡片扣高」这一半。
    - **改法（钉底操作区）**：把 dirty 态的标题输入框与两枚动作钮整体移出滚动区，改为卡片直接子节点的 `shrink-0 px-4 pb-4` 钉底操作区；卡片高度压缩只作用于文件清单滚动区，输入框与按钮始终留在键盘上方。与既有 `ExportSheet` / `RaceTuneSheet` / `SessionPickerSheet` 的「滚动区 `min-h-0 flex-1` + 底栏 `shrink-0`」范式同源，未给 `Sheet` 公共壳新增 API。
    - **回归锚点（`WorktreeMergeSheet.test.tsx`）**：为该用例铺设 `visualViewport` 键盘几何环境（jsdom 原生无该 API，不铺设时 `useKeyboardInset` 恒 0、键盘路径不可测），断言卡片被抬到键盘上方并扣掉键盘高度后：标题输入与两枚动作钮**不在**滚动容器内、其容器为卡片直接子节点且含 `shrink-0`（不参与 flex 压缩）。对旧结构实测转红（`scroll.contains(input) === true`），对修复后转绿。
    - **验证**：`WorktreeMergeSheet.test.tsx` 17/17 PASS；键盘避让 + 兄弟抽屉 6 文件 44/44 PASS；移动端全量 190/191 文件、1240/1241 用例 PASS（唯一失败 `ArchivePage.searchSwipe.test.tsx` 已在干净树复现为存量失败，与本次无关）；`typecheck:mobile` 0 错误；`scope:check` 通过。Chromium 真机视口（412×915 + 320px 键盘）像素级对账：修复前输入框底 657 / 键盘顶 595（被盖 62px）、「立即提交」底 710（被盖 115px）、「让 AI 提交」底 755（被盖 160px）；修复后三者分别为 481 / 534 / 579，全部落在键盘上方，文件清单仍可独立滚动。

11. **移动端派生隔离 Worktree 与 Plan 零打断实施入口（2026-11-28 补齐，契约 715 / 716）**：
    - **标题菜单同构入口**：`SessionTitleMenu` 组 1 新增「在隔离 Worktree 中继续…」—— 菜单打开时懒拉 `worktree.isolatePrecheck`（nonce 防陈旧；切会话 / 状态 / 工作区变化即失效），不可用时禁用并给一行截断原因副文案（`has-changes` 会点名剩余未提交件数）；点击开 `WorktreeMigrateSheet`（Hug Content 抽屉 + 钉底「取消 / 创建并切换」），无「携带改动」勾选项，分支名可选并实时校验；
    - **Plan 1A 零打断**：`MessageBubble` 的 PlanDocCard 与 `ApprovalCard` 计划评审抽屉里并排「在 Worktree 中实施」（`awaiting` 态可点，只 `running` / `starting` / `sending` / `dispatching` / 应用内在途忙态禁用），点击无弹窗直接派生并切到新会话；`StreamPane` 把主会话工作树上下文截断，子代理转录 / 赛马泳道不会出现该入口；
    - **返回栈与解锁**：抽屉关闭后经 `runAfterBackInterceptSettled` 等 `popstate` 落定再 `replaceState` 覆盖当前会话帧（契约 69），慢设备下不会被迟到回退弹回源会话；被 `has-changes` 拦截期间监听前台返回（`visibilitychange` + `focus` 合并去重）、内置终端抽屉关闭与 Plan 审批抽屉重开自动重查，提交后回到界面即自动解锁。
---
## 4. 关键改动文件

| 模块 / 路径 | 核心作用 |
|---|---|
| `src/main/engine/session/worktreeBranchOut.ts` | **（2026-11-28 新增，2026-12-24 收口为纯编排器）** 会话中途派生隔离 Worktree：门禁评估、派生新隔离子会话、Plan 零打断实施；只经窄接口 host，不 import `SessionManager`、不写引擎名字面量，引擎交接按 `EngineManifest.worktreeForkNativeCwdSafe` 分流；策略 / 事务 / 探测已分别下沉 `worktreeIsolatePolicy` / `sessionCreateTransaction` / `worktreeIsolateProbe` |
| `src/main/engine/session/worktreeIsolatePolicy.ts` | **（2026-12-24 新增）** 隔离资格策略域：锁内一次性工作区快照与漂移复核、单根已提交核验 / 多根零改动通道分流（`session-changed` / `source-dirty` / `git-probe-failed`）、纯仓外计数与上下文精简提示 |
| `src/main/engine/session/sessionCreateTransaction.ts` | **（2026-12-24 新增）** 派生会话严格提交（`saveMessages(skipUsageCache) → sessions.set → persistMetasOrThrow`）与四产物回滚（内存 / usage cache / seed / 消息 / 检出）、残留合并去重与桌面通知、`attachResiduesToError` |
| `src/main/worktree/worktreeIsolateProbe.ts` | **（2026-12-24 新增）** 三态 Git 探测（`git` / `non-git` / `probe-failed`）、逐 `checkoutTop` 清洁度复核（含 `sourceDirtyFailedFolders`）与多根跨仓路径分类（`multi-root-zero-change`） |
| `src/main/engine/changeTrackerIsolate.ts` | **（2026-12-24 新增）** 隔离门禁汇总与多根归属纯谓词（全部根判内）、`detectRebindIsolateHistory`（`preserveIsolateHistory` 换根前折叠自身与递归 `linked` 子会话证据） |
| `src/shared/worktreeIsolate.ts` / `src/shared/worktreeBranchName.ts` / `src/shared/i18n/worktreeIsolate.ts` | **（2026-11-28 新增）** 派生隔离区共享契约：不可用原因与文案键映射、提交错误解析（`INVALID_BRANCH` / `BRANCH_EXISTS` / 通用）、Git 分支名校验与单段安全 slug、双端同源词条 |
| `src/shared-ui/hooks/useWorktreeIsolateController.ts` | **（2026-11-28 新增）** 「在隔离 Worktree 中继续」弹窗 / 抽屉的双端无头状态机（只依赖 `react` + `@shared/*`）：预检 nonce 防陈旧、提交防重、分支名实时校验与服务端错误归槽 |
| `mobile/src/components/WorktreeMigrateSheet.tsx` | **（2026-11-28 新增）** 手机端派生隔离区抽屉：消费共享无头控制器，无「携带改动」勾选项、Hug Content 卡片 + 钉底「取消 / 创建并切换」，成功后 `upsertSession` + `replaceState` 切到子会话 |
| `mobile/src/hooks/useBackIntercept.ts` | **（2026-11-28 新增）** `runAfterBackInterceptSettled`：等模态返回拦截的 `history.back()` 与 `popstate` 落定后再替换路由（契约 69 配套）；`history.back()` 在途时兜底不短于 500ms，`expectClose` 禁 pre-paint rAF 抢跑 |
| `src/renderer/src/hooks/usePlanWorktreeIsolate.ts` | **（2026-11-28 新增）** 桌面 Plan 三处实施面共用的「在 Worktree 中实施」预检缓存与零打断直达 Hook（按会话 + 计划卡去重单飞、在途忙态跨入口共享、提交后焦点 / 终端离焦自动重查） |
| `src/main/worktree/WorktreeService.ts` | Worktree 核心服务单例，实现创建、恢复、预检、合流预演、原子推进、中途迁移与迁移修复；**（2026-12-24）** 新增 `requireAllGit` / `nonGitPolicy:'reject'` / `cleanlinessPolicy:'require-clean-verified'`（创建前后 + 跨仓终态复核 HEAD / 干净态）、`mapWorkspaceToWorktreeStrict` 严格映射与 `cleanupWithReport` 残留上报；**（2026-11-28）** 新增 `create({ exactBranch, pathStyle })` 严格分支名（非法 `INVALID_BRANCH` / 撞名 `BRANCH_EXISTS` 且不自动 `-2`、多仓撞名全量回滚）与 `custom-slug` 落盘目录，`inspectForIsolate` 按 git `HEAD` 精确核验本会话改动是否已提交；实现 `gitExact` 保证迁移补丁逐字节保真无损输出。**（2026-10-05）** 合流重叠分类改三点 diff 口径（`merge-base..task`）根除基线超前假对撞；新增 `ffWithAutoStash` 自动临时收起通道（纯修改型未暂存重叠）+ `rollbackBaseFf` 行级冲突全回滚 + `stashResidues` 残留扫描；`GIT_LITERAL_PATHSPECS=1` 全程挂载；被忽略文件检测改逐候选 `lstatSync`（替代 >120s 全树扫描）；`quickCommit` 加 `--no-verify`（旧快照钩子脚本缺失不再挡提交） |
| `src/main/worktree/sessionGitState.ts` | **（2026-12-02 收口）** 会话改动路径三分类 `classifySessionPathCandidate`（`in-repo` / `blocked` / `external`）与 `countUncommittedSessionPaths` 的 `externalCount`：纯仓外路径（引擎脑目录 / 系统目录里的计划文件，词法与物理均在仓外、不经软链指向仓内）只计数不阻断，仍对 `.git/` / 仓内软链逃逸 / 仓外软链指向仓内未提交文件 / 嵌套仓 / monorepo 兄弟目录 fail-closed |
| `src/main/engine/changeTrackerSemantic.ts` / `changeTracker.ts` / `changeTrackerAttribution.ts` / `changeTrackerList.ts` | **（2026-12-02 收口）** 根外路径口径单一真源：`isOutsideRootRel` + `isGitInvisible` 对根外恒 true（区外 E2 条目固定 `tracked:false`、不调 `checkIgnored`、旧台账伪 `ignored` 自愈、回退/撤销跳过）；`recordEdit` / `recordToolTerminal` 的区外写入不置 open-turn mutation 位，`hasDirtyOpenTurn` 只按根内 pending 判脏 |
| `src/main/worktree/sharedDeps.ts` | 隔离检出共享依赖软链单点模块：浅扫 package 根（≤3 层），两侧 package-lock.json 逐字节一致时 junction 到源仓 node_modules，开箱即跑 typecheck/vitest |
| `src/main/worktree/WorktreeService.test.ts` | 覆盖单目录、子目录、同仓多目录、非 git 混合、删除预检、恢复自愈、junction 摘链穿透回归以及共享依赖软链安全闸口等 18 项系统级单测 |
| `src/main/worktree/WorktreeMerge.test.ts` | 覆盖纯 FF、update-ref CAS 防竞态、merge-tree 预演、冲突解决、abort、existing 附着、迁移携带、diff 尾部空上下文行不被 trim（corrupt patch 回归）、**自动临时收起通道成功/行级冲突全回滚/暂存态硬阻断/被忽略同名文件与空目录阻断/`-uall` 目录形展开/基线超前分叉假对撞/崩溃残留扫描/quickCommit 钩子脚本缺失** 等 37 项合流单测 |
| `src/shared/worktreeMergePrompt.ts` | AI 解决合流冲突与 dirty 提交提示词模版与生成器，注入「只提交不修改任何代码/配置/注释」红线（含单测覆盖） |
| `src/shared/worktreeMergeError.ts` | **（2026-10-06 新增）** 合流错误文案展示层解构纯函数：`stripCodePrefix` 剥机器码前缀、`parseWorktreeErrorBody` 按「尾部连续路径样行」拆描述 + 文件清单（双端共用单一真源，含 7 项单测） |
| `src/main/engine/SessionManager.ts` | 接驳 Worktree 创建、fork、delete、resume、migrate 生命周期与错误兜底；通过 `runWorktreeOp` 建立隔离区写操作占用闸与跨会话互斥防护（`worktreeOpsBusy`）；在 `appendSystemNote`（提交/合流/迁移系统公告）直写磁盘后通过 `session.noteAppended` 事件广播同步渲染层内存，消灭旧内存覆盖缺陷；管控工作区动态更新中的源路径反映射（`mapWorktreeToRoot`）与启动期残留脏实体自愈清扫（`sweepWorktreeWorkspaceEntities`）。**（2026-10-05）** 新增 `sweepStashResidues` 启动期残留 stash 扫描（只读，命中 marker 即落系统公告 + 通知中心 + 精准匹配残留仓库的会话） |
| `src/main/engine/SessionManager.worktreeOpsGuard.test.ts` | 隔离区写操作占用闸单元测试：覆盖同会话重入拒绝、跨会话共享检出冲突拦截、占用期 prompt/steer 拦截与 cron 视忙排队及恢复（4/4 PASS） |
| `src/renderer/src/store/chatStore.noteAppended.test.ts` | 主进程系统公告推送事件单元测试：覆盖渲染层折叠追加可见性、同 ID 幂等查重与不触发二次落盘调度（3/3 PASS） |
| `src/main/ipc.ts` / `src/shared/ipc.ts` | 定义并注册 10 项 Worktree 专属 IPC 通道与数据结构（inspect, merge, delete-precheck 等） |
| `src/main/remote/rpcHandler.ts` / `src/shared/remote.ts` | 注册 5 项远程合流 RPC（`worktree.mergePrecheck/Apply/Abort/Finalize/Dispatch`），复用 `SessionManager` 忙闸（4009）、末引用卡口与热重启编排；服务端拼装提示词 |
| `src/main/remote/remoteService.worktreeMerge.test.ts` | 覆盖不可见会话 4004、非 worktree、busy 4009、AI 提交/解冲突提示词装配、finalize 补推等 10 项 RPC 单元测试 |
| `mobile/src/rpc/protocol.ts` / `mobile/src/rpc/client.ts` | 移动端 Worktree 合流协议类型与**分方法 RPC 超时覆盖**（`worktree.mergePrecheck` 60s / `mergeApply` 120s / `mergeFinalize` 180s / `mergeAbort` 60s / `mergeDispatch` 60s / `pendingSummary` 120s / `quickCommit` 120s，替代原 20s 默认；finalize 等串行写操作与影子 git 争 `index.lock` 实测可拖 10–107s） |
| `mobile/src/components/WorktreeMergeSheet.tsx` | 移动端贴底合流抽屉组件：全量镜像桌面状态机、无硬线视觉规范、提交标题输入框 focus 唤出 clear 清空按钮（pointerdown 防失焦 + haptics 反馈 + 光标保留）、Button Morphing 就地微动效与 600ms 自动关闭；移除 20 项截断，清单全量渲染 + 38vh 独立滚动 |
| `mobile/src/components/WorktreeMergeSheet.test.tsx` | 移动端合流抽屉单元测试（覆盖 loading / dirty 自定义标题与 clear 按钮 focus 唤出防失焦 / conflict 两段放弃 / mergeable / cleanup 置灰 / quickCommit noop / 成功态按钮就地变形 / 600ms 延迟自动收起 / 大量清单全量渲染与独立滚动，**含常驻失败卡：失败上卡 · precheck 成功不清 · 机器前缀剥徽标 · 文件清单逐行渲染 · 知道了/重试清除**，20/20 PASS） |
| `mobile/src/components/WorktreeMergeSheet.tsx`（2026-10-05 收口） | dirty 态提交标题输入与「立即提交 / 让 AI 提交」两枚动作钮移出滚动区，改为卡片直接子节点 `shrink-0` 钉底操作区；卡片扣高（键盘抬起 82vh-inset）只压缩文件清单滚动区，根治输入框与按钮被顶出卡片下沿压在键盘后面（契约 180 收口） |
| `mobile/src/components/WorktreeMergeSheet.test.tsx`（2026-10-05 收口） | 新增「dirty 态键盘抬起」回归锚点：铺设 `visualViewport` 键盘几何环境，断言输入与两枚动作钮不在滚动容器内、其容器为卡片直接子节点且 `shrink-0`（对旧结构可红；现 17/17 PASS） |
| `src/renderer/src/components/WorktreeToggle.tsx` | 桌面端 Worktree 隔离开发开关组件 |
| `src/renderer/src/components/WorktreeBranchPicker.tsx` | 桌面端已有任务分支附着选择器 |
| `src/renderer/src/components/WorktreeMergePanel.tsx` | 桌面端合流状态机面板、冲突展示、dirty 提交标题 hover/focus 浮现 clear 清空按钮及 Tip 悬浮提示、dirty 快速提交（done/noop 反馈）与一键合流控制；清单全量展示 + 56 行独立滚动。**（2026-10-06）** 动作失败上常驻失败卡（`chatStore.worktreeMergeActionError`）、错误文案按 shared 解构为描述 + 逐行文件清单、finalize 失败与 apply 失败去复读。**（2026-11-18）** finalize 成功后成功视图定格 600ms 自动关闭，并交由全局 success Toast 承接结果（与移动端同口径，契约 603）；离场定时器在手动关闭 / 切会话 / 卸载时清理，触发时校验目标 sessionId 防误关 |
| `src/renderer/src/components/WorktreeMergePanel.test.tsx` | 桌面端合流面板单元测试（覆盖无冲突 finalize / dispatch 失败 / 非末引用禁用 / dirty 快速提交 / noop 提示 / blocked 展示 / 标题输入框 hover 与 focus 显隐 clear 按钮及点击清空并保留 focus / **合流成功定格 600ms 自动关闭并派发 success Toast**，**含常驻失败卡用例**，15/15 PASS） |
| `src/renderer/src/components/WorktreeMergeBar.tsx` | 桌面端会话内合流行条，busy 时 BrandSpinner 与真实合流状态解耦展示（含单测） |
| `src/renderer/src/components/WorktreeDeleteDialog.tsx` | 桌面端会话删除未合流数据安全阻断与确认弹窗 |
| `src/renderer/src/components/WorktreeMigrateDialog.tsx` | 桌面端派生隔离 Worktree 确认弹窗：接入共享无头控制器，无「携带源目录未提交改动」勾选项、可选自定义任务分支名（行内校验 + 服务端撞名 / 非法归槽）、预检失败可重试、成功切入新隔离子会话并弹 Toast |
| `mobile/src/components/WorktreeToggle.tsx` | 移动端新建会话工作区隔离抽屉开关组件 |
| `mobile/src/pages/HomePage.tsx` | 移动端首页：创建会话重构 catch 链，优先按 NOT_GIT 归因唤起非 Git 确认弹层并支持转普通模式，根除通用 -32602 截胡 |
| `mobile/src/pages/HomePage.worktree.test.tsx` | 移动端 Worktree 开关预查与创建会话单元测试（对齐真实服务端 -32602 错误码，覆盖非 Git 目录降级确认） |
| `mobile/src/pages/SessionPage.worktreeBadge.test.tsx` | 移动端顶栏 Worktree 分支徽标点按唤出抽屉与 rails 行条交互单元测试 |
| `src/renderer/src/components/WorktreeMergeBar.test.tsx` | 桌面端合流行条可见性与 busy 解耦单元测试（7 项全部通过） |
| `src/renderer/src/components/WorktreeBranchChip.tsx` | 桌面端顶栏分支胶囊独立组件：三色待处理高亮（冲突琥珀 / 待提交或待合流金色 / 干净中性）+ precheck 懒拉三触发纪律 |
| `src/renderer/src/components/WorktreeBranchChip.test.tsx` | 分支胶囊高亮单元测试（7 项：dirty 金 / ahead 金 / 冲突琥珀 / 干净中性 / IPC 失败兜底 / 两种触发重拉） |
| `src/renderer/src/components/Composer.tsx` | 桌面端输入框组件：导出 `TopRails` 并调整行条层级，将 `WorktreeMergeBar` 置为第 1 位首元素 |
| `src/renderer/src/components/Composer.topRailsOrder.test.tsx` | 桌面端 TopRails 顺序断言测试：严格保证合流条处于容器首位 |
| `mobile/src/pages/SessionPage.tsx` | 移动端会话页：将 `mergeBar` 移至 `railsVis` 容器首位，并重构 `separator` 与 `borderBottom` 关联边界 |
| `mobile/src/pages/SessionPage.worktreeBadge.test.tsx` | 移动端 Worktree 徽标与行条测试（含合流条与多 rail 并存时首位层级断言） |
---

## 5. 验证结果

1. **服务层与合流全链路测试**：
   - 运行 `npx vitest run src/main/worktree/`，全量 31 项测试通过（13/13 WorktreeService，18/18 WorktreeMerge）；
   - 验证覆盖纯 FF 合流、CAS 原子引用保护、`merge-tree` 冲突预演、conflict 状态恢复、abort 回退、中途迁移二进制补丁携带、fork 实时 tip 派生以及 junction 摘链穿透回归（检出内埋两级 junction 指外部目录，cleanup 后目标内容完好）等全部边界。
2. **移动端与交互单测**：
   - 运行 `npx vitest run mobile/src/pages/HomePage.worktree.test.tsx mobile/src/pages/SessionPage.worktreeBadge.test.tsx src/renderer/src/components/WorktreeMergePanel.test.tsx mobile/src/components/WorktreeMergeSheet.test.tsx src/main/remote/remoteService.worktreeMerge.test.ts`，全量单测全部绿标通过（新增 18 项合流相关测试）；
   - 徽标快照收口后续验证：`SessionPage.worktreeBadge.test.tsx` 7/7 PASS（新增「pendingMerge 快照有待合流：precheck 未回前徽标首帧即金色（无灰窗）」与「precheck 回写快照：快照金色但 precheck 干净 → 徽标回落中性灰且快照被纠正」2 项用例）；`SessionPage` 全部 16 文件 42 例、`remoteService.worktreeMerge` 12 例与 `settingsProjection` 6 例全部通过，`npm run typecheck` 双配置零错误；
   - 桌面端顶栏分支胶囊（2026-09-11）：`WorktreeBranchChip.test.tsx` 7/7 PASS（dirty 金 / ahead 金 / 冲突琥珀 / 干净中性 / IPC 失败兜底 / 两种触发重拉）；全量 `npm test` 302 文件 / 2217 用例与 `npm run typecheck` 全部通过。
   - **双端 TopRails 行条置顶收口验证（2026-09-12）**：`Composer.topRailsOrder.test.tsx`（2/2 PASS）、`WorktreeMergeBar.test.tsx`（7/7 PASS）、`PlanWidget.rail.test.tsx`（2/2 PASS）、`SessionPage.worktreeBadge.test.tsx`（8/8 PASS）及移动端全量 rail 测试（46 项全部通过）；`npm run typecheck`（Node + Web 双配置）与移动端 `tsc --noEmit` 全量零错误。
   - 在 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 80 条固化「输入框上方叠层行条（TopRails）层级顺序与 Worktree 置顶契约（强制）」。
   - **移动端 Worktree 合流抽屉极简无感闭环验证（2026-09-12）**：`WorktreeMergeSheet.test.tsx`（14/14 PASS），覆盖成功态按钮就地微动效变形、条目绿勾短哈希对账、600ms 延迟自动触发离场及全局 Toast 派发；`mobile/src/pages/SessionPage.worktreeBadge.test.tsx`（7/7 PASS）；移动端 `npx tsc --noEmit` 与桌面端 `npm run typecheck` 零错误。
   - 在 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 83 条固化「移动端合流抽屉极简无感闭环与就地微动效契约（强制）」。
   - **双端 dirty 快速提交 noop 中性提示收口验证（2026-09-12）**：`WorktreeMergePanel.test.tsx`（7/7 PASS）与 `WorktreeMergeSheet.test.tsx`（14/14 PASS）；双端 `npm run typecheck` 与 `npm test` 全量通过；
   - 在 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 88 条固化「隔离工作区快速提交零产出（noop）中性反馈契约（强制）」。
   - **双端合流改动文件清单全量独立滚动收口验证（2026-09-17）**：`WorktreeMergePanel.test.tsx`（8/8 PASS）与 `WorktreeMergeSheet.test.tsx`（15/15 PASS），模拟 34 个脏文件场景，严格断言第 21 与第 34 条改动文件均真实渲染于 DOM、容器挂载 `overflow-y-auto`、不再出现 `… +N` 截断文本，手机端断言底部提交输入框与行动按钮常驻可见；全量 `npx vitest run worktree` 11 套件 121 项测试全绿；`npm run build:mobile` 构建成功。
   - 在 `AGENTS.md` 固化第 180 条强制契约「双端隔离区合流改动文件清单全量独立滚动契约（强制）」。
3. **远程 RPC 与跨端编排**：
   - `remoteService.worktreeMerge.test.ts` 10/10 PASS，验证了跨端忙闸保护、主进程统一提示词组装与 finalize 后 `session.updated` 即时广播机制。
4. **架构规范守卫**：
   - 在 `AGENTS.md` 中固化「会话级 Git Worktree 隔离开发规范」：落盘路径约束、主仓工作树零接触原则、纯 FF/CAS 原子合流以及 `GIT_OPTIONAL_LOCKS=0` 并发锁保护。

5. **工作区反映射与存量清扫守卫（2026-09-12 收口）**：
   - 验证 `sessionWorkspaceUpdate` 在隔离会话加目录场景下，`settings.workspaces` 实体 `folders` 恒定为宿主源码源路径，不再持久化 `userData/worktrees/` 路径；
   - 验证启动清扫逻辑，成功剔除含检出路径的存量实体；全工程 `npm run typecheck`（Node + Web 双配置）与 `hooks-guard` 零错误通过；
   - 在 `AGENTS.md`【会话级 Git Worktree 隔离开发规范（WorktreeService.ts）】中沉淀命名工作区实体源路径反映射与存量清扫契约。

6. **隔离区写操作占用闸与防强删兜底验证（2026-09-12 收口）**：
   - 运行 `npx vitest run src/main/engine/SessionManager.worktreeOpsGuard.test.ts`（4/4 PASS），验证了同会话重入拒绝、共享同一检出的多会话并发写操作强阻断、占用期 prompt/steer 硬拦截与 cron 视忙改走排队队列全链路守卫；
   - 运行 `npx vitest run src/main/worktree/WorktreeMerge.test.ts`（19/19 PASS），验证了 finalize 与 cleanup 之间隔离检出变脏时，`mergeCleanupEntry` 自动放弃删除并返回 `'kept'`，任务分支与检出完整保留；
   - 在 `AGENTS.md`【会话级 Git Worktree 隔离开发规范（WorktreeService.ts）】中沉淀「隔离检出写操作占用闸与跨会话互斥契约」及「未提交改动防强删兜底契约」；
   - 全工程 `npm run typecheck`（Node + Web 双配置）与静态守卫扫描零错误通过。

7. **系统公告内存与磁盘实时同步验证（2026-09-13 收口）**：
   - 运行 `npx vitest run src/renderer/src/store/chatStore.noteAppended.test.ts`（3/3 PASS），验证了主进程在 `quickCommit`、`mergeFinalize` 与 `migrateWorktreeSession` 直写系统公告后，通过 `session.noteAppended` 事件推送即时追加进渲染层内存消息流，打开中的会话首帧可见；
   - 验证了同 ID 幂等查重机制以及追加时不触发 `schedulePersist`，彻底根除桌面端持旧内存副本在后续防抖保存时将磁盘新公告抹除覆灭的隐患；
   - 在 `AGENTS.md`【会话级 Git Worktree 隔离开发规范】沉淀「主进程直写系统公告内存与磁盘实时同步契约（强制）」。

8. **改动携带 diff 原样输出与 corrupt patch 根治验证（2026-09-13 收口）**：
   - 运行 `npx vitest run src/main/worktree/WorktreeMerge.test.ts`，新增用例「diff 尾部空上下文行不被 trim（corrupt patch 回归）」及全量 26 项用例全部 PASS；
   - 最小 Git 仓库复现确认：未 trim 补丁 `git apply --check` 顺利通过，经 `.trim()` 后必报 `error: corrupt patch at line 8`；
   - 在 `AGENTS.md`【会话级 Git Worktree 隔离开发规范（WorktreeService.ts）】沉淀「未提交改动携带（carryChanges）补丁保真契约（强制）」。

9. **隔离检出自动共享源仓 node_modules 依赖软链验证（2026-09-14 收口）**：
   - 运行 `npx vitest run src/main/worktree/WorktreeService.test.ts`，全量 18 项测试（含新增 5 项共享依赖软链用例）全部通过（18/18 PASS）；
   - 验证了 lockfile 一致自动建链与 cleanup 摘链目标完好、lockfile 漂移安全跳过、多 package 根独立比对、真实目录防覆盖与 ensureAlive 重建恢复；
   - 在 `AGENTS.md`【会话级 Git Worktree 隔离开发规范（WorktreeService.ts）】沉淀「隔离检出共享依赖软链契约与 npm install 穿透写红线（强制）」。
10. **移动端非 Git 目录 Worktree 创建降级确认与 RPC 错误分流收口验证（2026-09-17 收口）**：
   - 运行 `npx vitest run mobile/src/pages/HomePage.worktree.test.tsx`，12 项用例全量通过（12/12 PASS，覆盖 mock 服务端真实 `-32602` 错误码下非 Git 目录准确弹出 ConfirmDialog 模态确认层并支持转普通模式创建）；
   - 运行 `cd mobile && npx tsc --noEmit -p tsconfig.json`，零错误通过；移动端全量 124 个测试套件 578 项测试全绿通过（124/124 PASS）；
   - 在 `AGENTS.md`【会话级 Git Worktree 隔离开发规范（WorktreeService.ts）】沉淀「跨端 RPC Worktree 错误分流与非 Git 降级确认契约（强制）」。
11. **双端合流提交标题一键清空与防失焦及触觉反馈收口验证（2026-10-01 收口）**：
   - 运行 `npx vitest run src/renderer/src/components/WorktreeMergePanel.test.tsx`，9 项用例全量通过（9/9 PASS，覆盖无内容无按钮、有内容无交互隐藏、hover 浮现、unhover 隐藏、focus 浮现、mousedown 防失焦、点击清空文本与重新聚焦）；
   - 运行 `npx vitest run mobile/src/components/WorktreeMergeSheet.test.tsx`，16 项用例全量通过（16/16 PASS，覆盖未聚焦隐藏、聚焦且有内容浮现、pointerdown 拦截失焦、点击清空文本并触发轻触感与重新聚焦、失焦自动隐藏）；
   - 运行 `npx vitest run test/i18nParity.test.ts`，多语言词条对账通过（6/6 PASS，覆盖双端中英文与占位符对齐）；
   - 实施契约 203 可失败性自检：临时反转移动端 `pointerdown.defaultPrevented` 断言与桌面端悬浮状态，确认测试精准变红；
   - 在 `AGENTS.md` 沉淀第 296 条契约「双端输入框一键清空显隐与防失焦及触觉反馈契约（强制）」。
12. **移动端合流抽屉 dirty 态钉底与软键盘避让收口验证（2026-10-05 收口，契约 180）**：
    - 运行 `npx vitest run mobile/src/components/WorktreeMergeSheet.test.tsx`，17 项用例全量通过（17/17 PASS，含新增「dirty 态键盘抬起：标题输入与动作钮钉底常驻滚动区之外，卡片扣高只压缩文件清单」）；
    - 实施契约 203 可失败性自检：对修复前的旧结构跑同一条用例，精准转红（`expected true to be false`，即输入框仍被困在滚动容器内），修复后转绿；
    - 键盘避让 + 兄弟抽屉（`Sheet.keyboard` / `KeyboardInsetSpacer` / `KeyboardInsetSpacer.vk` / `FolderBrowser` / `WorkspaceSheet`）6 文件 44/44 PASS；`npm run typecheck:mobile` 0 错误；`npm run scope:check` 通过；
    - Chromium 真机视口（412×915 + 320px 键盘）像素级对账：修复前输入框底 657 / 键盘顶 595（被盖 62px）、「立即提交」底 710（被盖 115px）、「让 AI 提交」底 755（被盖 160px）；修复后三者分别为 481 / 534 / 579，全部落在键盘上方，文件清单仍可独立滚动。
13. **合流重叠分类三点 diff · 自动临时收起通道 · 残留自愈 · precheck 超时根治验证（2026-10-05 收口）**：
    - 运行 `npx vitest run src/main/worktree/`，全量 54 项通过；`WorktreeMerge.test.ts` 37/37（含「基线超前分叉假对撞」用例：完整复现 base 独走新增/修改文件 + 源目录脏/暂存的现场，反跑旧两点代码**精确复现红单** `['base-new.txt','base-changed.txt']`，修复后全绿）；
    - 实施契约 203 可失败性自检：① 去掉崩溃残留扫描的 marker 过滤 → 用例红（用户自己的 stash 被误报）；② 删掉 hard 阻断段 → 类型对撞用例红（旧 `/源目录/` 宽断言下为绿，收紧为区分性 `类型冲突`/`行级冲突` 后才红）；③ 破坏 op-A 存在性检查 → 「被忽略文件/空目录」两用例红、`-uall` 用例保持绿；
    - 手机端 `mergePrecheck` RPC 超时单独放宽（`mobile/src/rpc/client.ts`：precheck 60s / apply 120s / finalize 180s / abort 60s / dispatch 60s / pendingSummary 120s / quickCommit 120s，finalize 等串行写操作会与影子 git 争 `index.lock` 实测可拖 10–107s）；
    - `git stash drop <hash>` 实测被 git 2.53 拒（`not a stash reference`），故 `drop` 无法 hash 寻址，已在代码注释如实标注该残余窗口与缓解（apply 已用 hash + 启动残留扫描兜底）。
14. **合流失败常驻卡与错误文案解构验证（2026-10-06 收口）**：
    - 运行 `npx vitest run src/shared/worktreeMergeError.test.ts mobile/src/components/WorktreeMergeSheet.test.tsx src/renderer/src/components/WorktreeMergePanel.test.tsx test/i18nParity.test.ts`，全量 45 项通过（shared 7 + Sheet 20 + Panel 12 + i18n 6）；
    - 实施契约 203 可失败性自检：双端各一次——回退旧实现（失败走本地 `setError`）→ 新用例精准变红（卡被 refresh 清掉）；去掉文件清单逐行渲染 → 文件清单节点数断言变红；
    - 双端 `typecheck`（Node + Web 双配置）与 `tsc --noEmit -p mobile/tsconfig.json` 零错误；`hooks-guard` / `ui-guard` 通过；`scope:check` 本次文件零越界。

15. **桌面端合流成功自动收场验证（2026-11-18 收口，契约 603）**：
    - 运行 `npx vitest run src/renderer/src/components/WorktreeMergePanel.test.tsx`，15 项用例全量通过（15/15 PASS，新增「合流成功：定格 600ms 后自动关闭面板，结果文案改由全局 Toast 承接」：fake timers 只接管 600ms 倒计时，先断言定格期内成功视图与短哈希仍在、`worktreeMergeSessionId` 未清，推进 600ms 后断言面板归 null 且全局 Toast 为 `success` 并含「已合并回源仓库」）；
    - `npm run typecheck`（node / web / mobile / tests）四段 exit 0；按契约 417 未跑全量；桌面端真机待用户实测：打开有待合流提交的隔离会话 → 点输入框上方合流行条 → 「合并回 main」→ 成功态约 0.6s 自动关闭并浮出 success Toast，无需再点「完成」；
    - `docs/agents/worktree.md` 沉淀第 603 条契约「双端合流成功自动收场契约（强制）」。
16. **Worktree 换根影子 git 台账同步与孤儿库回收（2026-11-18 收口，契约 614）**：
    - **背景与判据**：`/shadow-git-log-analyzer` 诊断 + `check-shadow-baselines` 实测后确认，属**功能设计遗漏** —— 会话 `cwd` 变更只规划了运行时 `session_move`（`sessionEventRouter` 调 `changes.rebindRoot`）一条入口，worktree 的**合流回源 / 迁入隔离区 / 多根工作区切主目录**三条入口都只改 `meta.cwd` 而不动变更台账。后果两条：① 旧根 `baselineHash` 与回合记录留在台账上，切根后 `diffStat` 立刻 `fatal: bad object`，旧快照变成悬空账（线上 2026-11-05 之后新建会话里的 6 条悬空基线全部出自这条路径，逐条回溯 trace 确认）；② 检出目录被删除后没有任何人回收其影子仓库，每清理一个隔离检出就永久留下一只 ~35MB 孤儿库（实测已攒 9 只 / 330MB）。
    - **机制（换根重绑）**：`WorktreeHost` 新增 `changes: Pick<ChangeTracker, 'rebindRoot' | 'destroyRoot'>`（组合根注入 `get changes() { return smRef.changes; }`）；新增私有 `rebindChangesRoot()`，路径真的变了才 `await changes.rebindRoot(id, nextCwd, false)`，失败只 warn 不阻断，并**统一在 `forward('session.meta')` 之前 await** —— 渲染层收到新 cwd 会立刻拉变更清单，先广播后会撞上还没清掉的旧台账。三个调用点：`sessionWorkspaceUpdate`（切 `activeCwd`）、`rebindFromWorktree`（合流归还源仓）、`worktreeMigrate`（迁入隔离区）。
    - **机制（孤儿回收）**：新增 `destroyUnreferencedWorktreeShadowRoots(removedCheckouts, extraCandidates)`，只在「检出目录确实被删」且「已无任何会话引用该路径」（`meta.cwd` / `workspaceRoots` / `worktree` 各 entry 三处都查）时才 `changes.destroyRoot(path)`。`worktreeMergeFinalize` 只回收 `mergeCleanupEntry` 返回 `removed` 的检出（`kept` 因脏留存、`failed` 一律保留）；`worktreeManageRemoveCheckout` 只回收无宿主会话的孤儿检出 —— 有 `holder` 的托管检出只删工作树、分支留给 `ensureAlive` 重建，其影子库必须保留。
    - **验证**：新增 `src/main/engine/SessionManager.worktreeChanges.test.ts` 5 例走真实 `SessionManager → SessionWorktreeCoordinator → ChangeTracker → ShadowGit` 链路（合流 + 清理：断言 `session.meta` 广播那一刻旧台账已清空、源仓影子库保留、被删检出影子库已销毁；`kept` 检出影子库保留；迁移：源目录影子库保留；`activeCwd` 切换触发重绑而仅调换目录顺序不触发；孤儿检出 vs 有宿主检出）；`sessionCoordinators.unit.test.ts` 的 `WorktreeHost` 桩补 `changes`。**契约 203 能红自检**：短路 `rebindChangesRoot` 后 4 条断言精准转红，还原即全绿。`npm run typecheck` 四段 exit 0；按契约 417 **未跑全量**。真机 worktree 合流 / 迁移 / 多根切主目录**待用户实测**。
    - **规范沉淀**：`docs/agents/worktree.md` 沉淀第 614 条契约「影子 git 台账换根与孤儿库回收契约（强制）」。
17. **XAgent 嵌套隔离检出从父叉与降级提示回传（2026-11-18 收口，契约 622）**：
    - 子代理 `access:'worktree'` 且父会话已在隔离检出时，`SessionLifecycleOpsCoordinator` 优先 `worktree.forkFrom(parentMeta.worktree, engine)`，用返回的 `pathMap` 换算 `cwd` 与多根（无父检出才退回 `worktree.create`）；`shared` 模式继承父 `cwd` / `workspaceId` / `effectiveWorkspaceRoots`，不再被 `settings.workspaces[0].folders[0]` 拉回源仓。
    - 纯聊天父会话（`chatMode:'chat'`）不继承 scratch / workspace / worktree，子会话走独立 `makeScratchDir` 并保持 `chat` 模式；跨引擎信任只在检出建成后对非托管（直通）目录补写，托管检出由 `WorktreeService` 的 `inheritTrusted` 负责，建 worktree 失败不会提前污染源仓信任。
    - `forkFrom` / `create` 的降级 `warnings` 同时写入父会话消息流（`⚠ [<子任务名>] …`，契约 369），XAgent 子会话销毁后提示仍可见；`absorbChanges` 改为 async 并等待子会话扫描落定，父会话切到同工作区其他有效根也能吸纳。
    - 验证：`npx vitest run src/main/engine/session/sessionCoordinators.unit.test.ts` **17 例全绿**（shared 继承、嵌套 forkFrom、chat 隔离、信任边界、警告透传、删除清理）；按契约 417 **未跑全量**。
18. **会话中途派生隔离 Worktree 与 Plan 零打断实施验证（2026-11-28 补齐，契约 715 / 716）**：
    - 定向 `npx vitest run src/shared/worktreeBranchName.test.ts src/shared/worktreeIsolate.test.ts src/shared-ui/hooks/useWorktreeIsolateController.test.tsx src/main/worktree/WorktreeService.test.ts src/main/engine/changeTracker.isolate.test.ts src/main/engine/session/worktreeBranchOut.test.ts src/main/engine/session/sessionWorktreeCoordinator.worktreeIsolate.test.ts src/main/remote/remoteService.worktreeIsolate.test.ts src/renderer/src/hooks/usePlanWorktreeIsolate.test.tsx src/renderer/src/components/WorktreeMigrateDialog.test.tsx src/renderer/src/components/stream/leaves/PlanDocCard.test.tsx src/renderer/src/components/PermissionSheet.test.tsx mobile/src/hooks/useBackIntercept.test.tsx mobile/src/pages/session/useWorktreeIsolateAction.test.tsx mobile/src/components/WorktreeMigrateSheet.test.tsx mobile/src/components/SessionTitleMenu.test.tsx mobile/src/components/MessageBubble.worktreePlan.test.tsx mobile/src/components/ApprovalCard.test.tsx test/i18nParity.test.ts test/i18nEnglishPurity.test.ts` → **20 文件 / 219 例全绿**；
    - 关键锚点：`exactBranch` 非法 / 撞名分流与多仓回滚、`custom-slug` 防 `a/b` 与 `a-b` 撞目录、`inspectForIsolate` 全提交放行 / 部分提交仍拒 / 共享软链豁免 / 未诞生 HEAD fail-closed、真实临时 Git 仓库 + 真实 `SessionWorktreeCoordinator`/`ChangeTracker` 实例的「提交后放行 → 再改一个文件又拒」、Plan 挂起态派生全程未调用 `answerPermission`、`runWorktreeOp` 单锁持到首投、`prompt-failed` 保留子会话、`awaiting` 态次钮可点而全局 `1–9` / `Ctrl+K` 被锁、移动端抽屉关闭后不弹回源会话；
    - `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；按契约 417 **未跑全量**；桌面 Electron 与手机 PWA 真机端到端**待用户实测**：① 干净会话 `⋯` / 标题菜单「在隔离 Worktree 中继续…」→ 可填自定义分支名 → 创建后顶栏出现该分支、原会话与其终端 / 预览完好；② 改一个文件不提交 → 条目置灰并点名「N 个未提交的文件改动」，commit 后自动解锁；③ Plan 评审 `awaiting` 态点「在 Worktree 中实施」→ 无弹窗直接进入隔离会话并开始实施，源会话审批卡收口、源目录 0 改动。
19. **自动合流与目标仓库自定义钩子解耦、合并提交策略校验按净引入判定（2026-12-02 收口）**：
    - **背景与判据**：用户报「我 main 分支都 commit 了，为何无法合流」，界面报 `[commit-msg] 改动 test/snapshots/…/expected.json 必须在提交信息尾注带有效 Behavior-Change:` 后紧跟合流失败。实测该会话（`cs/1201-mkax`）分叉基线 `7e1aa290`，净差异只有 6 个 `src/main/engine/omp/**` 文件（**没动 `expected.json`**），`git merge-tree --write-tree` 预演 **0 冲突**，但 `worktree.mergeApply` 记 `statuses: 'error'` + `conflicted: false` 并自动回滚。判据拆分：
        - **产品侧 = 功能设计遗漏**：合流第一步在隔离检出内反向 `git merge --no-edit <基分支>`（先把已提交基线吸收进任务分支，后才能对 main 纯 ff），此路自始只规划了「git 原生合并天然成功」，**未规划**目标仓库自带 `commit-msg` / `pre-merge-commit` 钩子 —— 程序化流程无法交互补写提交信息尾注，钩子非零退出即判失败并 `merge --abort`。历史上 `94f44dcf` / `ab290df1` / `b916c0e9` 三次合流都靠手工在合并提交里补 `Behavior-Change:` 才过关（同一坑第 4 次踩中）。
        - **门禁侧 = 纯代码 bug（已登记 BP-PROC-013）**：`commit-msg` 用 `git diff --cached --name-only`（暂存区 vs `HEAD`）取「本次改动文件」，合并提交把上游那 23 个提交带来的 323 个文件全算成本次改动，于是上游早已合规提交的 `test/snapshots/kimi/subagent/expected.json` 被二次索要尾注。
    - **改法一：内部反向合并走 `--no-verify`（`src/main/worktree/worktreeMerge.ts`）**：该 `merge` 不是用户新写业务提交，只是把已提交基线吸收进任务分支以实现后续纯 ff，故按 `git ≥ 2.24` 能力探测（`canMergeNoVerify()`）追加 `--no-verify`，跳过 `pre-merge-commit` / `commit-msg` 钩子（与同文件 `quickCommit` 的 `git commit --no-verify` 对齐）；**真实冲突仍如实落入 `conflicted`**（回归用例钉死），`--no-commit` / `--abort` 等状态机语义零变化。同时把原「merge-tree 能力」单用途缓存重构为 `gitVersionAtLeast(major, minor)`：`git version` 改为**不经 `-C <repo>`** 的独立调用（仍走契约 366 的 `gitEnv()` 净化环境），**只在成功解析出版本时才写缓存**（瞬时失败不再永久钉成 false），merge-tree 预演（≥2.38）与 `--no-verify`（≥2.24）共用同一份机器级版本事实。
    - **改法二：合并提交按「本次净引入」判定（`scripts/git-hooks/commit-msg.mjs`）**：经 `git rev-parse --git-path MERGE_HEAD` 读合并态（兼容主仓 / linked worktree / octopus 多父），逐 merge parent 用 `git merge-base --all HEAD <parent>` 枚举**全部**共同祖先（避免 `HEAD...parent` 在 criss-cross 下非确定性选单基），再逐基比对 `diff(mb, parent)` 与 `diff(mb, HEAD)`；仅当「暂存态 `:0` 与该 parent 完全一致 ∧ 该 parent 改过此路径 ∧ `HEAD` 未改过此路径」才算**上游单边干净继承**并豁免，多父合并另需其余 parent 无独立分歧改动。**防绕过不开口子**：合并中改写 `expected.json` / 膨胀基线（evil merge）、双边冲突选 `--theirs` 抹平 `HEAD` 已收紧的基线、criss-cross 双 merge-base 偷退、`--allow-unrelated-histories` 覆盖 `HEAD` 既有文件（仅放行相对 `HEAD` 新增的路径）、无 `MERGE_HEAD` 的 `git merge --squash` 全部照旧拦截；`merge-base` 非精确 `status === 1` 的任何异常、`MERGE_HEAD` 半残行（非 40/64 位 SHA）、暂存清单读取失败一律 **fail-closed** 退回全量校验；命令统一走 `runGit`（`64MiB` maxBuffer + `-c diff.relative=false` + `--` + `windowsHide`）。
    - **验证**：`node scripts/git-hooks/commit-msg.mjs --selftest` **OK**（21 组反例：linked worktree 干净合并放行 / evil merge 改写 expected / evil merge 膨胀基线 / 反向偷退基线 / `--squash` / 双边 `--theirs` / criss-cross 双基 / unrelated 新增放行 vs 覆盖拦截 / 损坏 `MERGE_HEAD`）；`node scripts/install-hooks.mjs` 重新同步 `<git-common-dir>/cs-hooks/` 镜像（`cmp -s` 逐字节一致），`install-hooks --selftest` / `baseline-ratchet-guard --selftest` / `land --selftest` / `arch-budget-guard` 全部 **OK**；定向 `npx vitest run src/main/worktree/WorktreeMerge.test.ts` **47 例全绿**，新增两条真实临时仓用例（`仓库有拦截默认合并信息的 commit-msg / pre-merge-commit 钩子时，mergeApply 经 --no-verify 仍能无冲突合流` —— 修前稳定报红 `Expected: "merged", Received: "error"`；`防副作用锚点：加 --no-verify 后遇到真冲突仍如实落入 conflicted`），两条都用 `resolve()` + 临时仓本地 `core.hooksPath` 隔离宿主全局配置防假绿；按契约 417 **未跑全量**。`typecheck` 的 node / tests 段被他会话在途文件 `src/main/scriptExplain.ts` / `src/main/titleGen.ts` 的 `MainLang` 导出改名中断（与本改动无关）。**待用户实测**：装了自定义提交钩子的仓库开隔离区会话提交一次 → 主分支再推进一个改动 `expected.json` 的合规提交 → 点「合并回 main」应直接完成并在 CLI 手动 `git merge --no-edit main` 同样放行。
    - **行为口诀**：**「自动合流不是用户提交 —— 别人的钩子不许拦我们的合并；门禁只该管『这一次到底新带进了什么』，继承来的旧账不该二次收费」**。

20. **工作区 / 仓库之外改动不阻断隔离 Worktree 验证（2026-12-02 收口，契约 715 补强）**：
    - 定向 `npx vitest run --maxWorkers=4` **14 文件 / 154 例全绿**（`WorktreeService.test.ts` / `sessionGitState.test.ts` / `changeTracker.emptyScope.test.ts` / `changeTracker.isolate.test.ts` / `changeTracker.pathIdentity.test.ts` / `worktreeBranchOut.test.ts` / `sessionWorktreeCoordinator.worktreeIsolate.test.ts` / `sessionLifecycleOpsCoordinator.changes.test.ts` / `WorktreeMigrateDialog.test.tsx` / `WorktreeMigrateSheet.test.tsx` / `worktreeIsolate.test.ts` / `i18nParity.test.ts` / `i18nEnglishPurity.test.ts` / `vs16Census.test.ts`）。
    - 关键锚点：区外 E2 条目 `tracked:false` 且 `gitState` 缺省、`checkIgnored` **零调用**、旧台账 `protectedUntracked` 不再产生伪 `ignored`、`force` 回退与 prompt undo 均不碰外部文件；区外编辑下 `openTurnUnverifiedWrite` / `unverifiedClosedTurn` 保持 false 而根内编辑照旧置位；`inspectForIsolate` 纯区外 `uncommitted=0 / externalCount=2`（同路径 `.` 归一后去重）、仓外软链指向仓内未提交文件仍计 1 阻断、monorepo 兄弟目录仍阻断、未诞生 HEAD 仍 fail-closed；`evaluateWorktreeIsolateEligibility` 纯区外 `eligible:true` + 混仓 `has-changes`（带 `externalChangedCount`）；真实类实例端到端“区外计划文件 → 清单 `tracked:false` → 普通 / Plan 两种预检均放行 → 真实派生检出并清理”；双端弹层 / 抽屉提示渲染与 0 / 缺省不渲染。
    - `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；按契约 417 **未跑全量**；Electron 与手机 PWA 真机**待用户实测**。

21. **多目录 Workspace 零改动中途转入隔离 Worktree 验证（2026-12-24 收口，契约 715 修订 / 716 补强 / 875 新增）**：
    - 3 轮对抗式评审（含源码级核验）终审 `APPROVED (0 blocking / 0 major / 0 minor)`；定向 `npx vitest run` **18 文件 / 306 例全绿**（关键锚点：双仓真实 Git 预检 / 派生 / 脏第二根阻断、同仓并列子目录共享检出 `relCwd` 映射、旧 `workspaceId` 回退保留全部映射根、`require-clean-verified` 预检后 / 创建中变脏回滚且无残留、非 Git 直通拒绝、严格映射拒绝坍缩、`preserveIsolateHistory` 保留 linked 子会话与在途写、相对 / 多跳悬空软链 fail-closed、双端双向重查与残留提示去重）。
    - 5 项关键不变量变异可失败性自检逐项 `PROVEN_RED` 并字节级恢复；`typecheck:quick` 四套增量 tsc 与 `hooks-guard` / `check-deps` / `check-reuse` / `rpc-wire-parity-guard` / `agents-md check` / `lint` 通过；按契约 417 **未跑全量**；Dev Harness 安全策略禁用 `worktree:*` / `workspace:*` 通道，**Electron / 手机 PWA 端到端待用户实测**。

---
> [← 返回功能索引](../index.md)
