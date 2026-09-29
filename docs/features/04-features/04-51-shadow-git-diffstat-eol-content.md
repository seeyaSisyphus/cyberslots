# 4.51 shadow-git diffStat 行尾内容口径（纯行尾翻转不计入）
- **问题与设计遗漏**：变更面板（§4.7）/ 撤销回退预览（§4.19）/ 回合终账归因（§4.7 + §4.19）三处共用的 `ShadowGit.diffStat()` 此前走裸 `git diff --cached --numstat` —— **用户语义是「内容变化行数」却按「字节级变化行数」记账**，导致一行 CR/LF 翻转在用户仓库 autocrlf=true 下整文件被报成 +N/-N 幻影。根因非纯代码 bug，是「变更统计只按字节级 numstat 规划、未按『内容级行变化 = 用户实际编辑』规划」的功能设计遗漏（与 §4.7「编辑卡变更行数全引擎推算 + 点击直达右侧变更面板 diff」2026-08-12 同源 —— 都是为了让面板数字对齐「真实内容变化」）。实测本机影子仓库（`%APPDATA%\cyberslots\shadow-git\afd3f961aa962db654af18ea3dc26646c6bd9e39`，worktree=`D:/ai-agent/cyberslots`，基线 `d6934355dbfdb7e66793c80cf9aba8ce6457a5fd`，裸 `numstat` vs 加 `--ignore-cr-at-eol` 对照）：幻影规模 = `package-lock.json 13491/13491 → 137/137`、`AGENTS.md 282/277 → 6/1`、`.qoder/rules/brand-loading.md 107/106 → 1/0`、`BrowserServiceCdpApp.test.ts 568/568 → 2/2` 等；该快照下 flag 后无任何 M+0/0 条目 → 过滤分支不误删真实 modified 文件。
- **修复（2026-08-25，`ShadowGit.diffStat` 内容口径）**：
  1. **numstat 加 `--ignore-cr-at-eol`**（git 2.14+ 支持）：CR/LF 差异在行内字符级 diff 时被忽略、整行不计入 +N/-N；不识别时（usage 错误：`unknown option` / `unrecognised option` / `usage:`）回退裸 `numstat`，旧 git 不崩。
  2. **M + 0/0（非二进制）滤除**：纯行尾翻转 / 文件末尾换行 / mode 翻转 / 行尾空格等无内容变更的 M 条目不写进统计 —— `parseInt(a)===0 && parseInt(d)===0 && !binary && status==='modified'` 一并 continue。
  3. **保留三类边界** —— `A/D + 0/0`（**空文件增删** = 真实文件级变化，git 不允许 A 后直接 0/0 但 A 时本身是 1/0；保险起见保留）照常计入、`-/-`（**二进制** = git 不可比较，必保留）、真实 `>0` 内容变更照常。
  4. **name-status 兜底收紧**：name-status 不受 `--ignore-cr-at-eol` 影响、仍列出 EOL 文件；裸兜底会把 M+0/0 重新灌进面板 → **只在非 M 条目补回**（A/D/其他 status）；numstat 整体失败（非 usage 类：基线 hash 损坏、spawn 错误、stdout 为空）时为可见性优先放开兜底（不删 modified 条目） + `log.warn('changes', 'diffStat numstat failed — keep name-status fallback entries visible', { stderr })` 留日志便于排查。
- **关键设计取舍**：① T（typechange）在 name-status 解析处归并为 `modified`，T+0/0 随 M 一并滤除（极罕见，接受）；② numstat 失败回退兜底而非抛错 —— 面板不能因统计口径异常而整体空白，**可见性优先于口径严格**；③ 兜底（usage 错误）走同一段 stdout 解析逻辑，无重复代码；④ 锁照常持有（`ShadowGit.lock`）—— git 操作与 `snapshot/diffTrees/revertFile/gc` 互斥，gc 期间不会有半截 diffStat。
- **消费方（三处）**：
  - **§4.7 变更面板 ChangesBar / ChangesPanel** —— 每文件 `+/- N` 直接取自 `diffStat()`；旧实现下用户跑完 `git stash -u` + `git stash pop`、点开面板看到 100+ 个文件整文件翻红，纯环境往返误报成「会话改了 100 个文件」。
  - **§4.19 撤销回退预览 UndoConfirmDialog** —— 弹窗内的待回退文件 `+/- N` 列表、accepted 标记、unattributed 提示均走 diffStat；幻影会让「回退一个提问」的弹窗列出用户根本没改过的文件、回退还会真把它们还原。
  - **§4.7 + §4.19 ChangeTracker.scanTurnEnd 归因** —— `noteEdit` 后 turn 终账扫描，幻影会让 touched 集合塞满 stash 往返副作用、影响后续 revert/undoRevert 的「只动本会话文件」语义（与 2026-08-23「变更面板回退安全语义收口」互补）。
- **验证**：
  - 新增 `src/main/engine/changeTracker.test.ts` describe `'ShadowGit diffStat 行尾内容口径'`（7 例）：① 纯行尾翻转 M+0/0 不进统计；② 混合变更中只记真实内容行（1/1）；③ 空文件增删保留（A/D + 0/0）；④ 二进制保留（-）；⑤ 仅补末尾换行滤除；⑥ 旧 git usage 错误降级裸 numstat；⑦ 真实 shadow repo 行尾翻转文件清单（5 个用例文件）实证 0/0 收纳。
  - 测试矩阵：`changeTracker.test.ts` 单文件 26/26 → `src/main/engine` 全量 356/356 → 全仓 `npm test` 1104 通过 / 2 失败（均 `BrowserServiceBuiltin.test.ts` 浏览器子系统，与本改动零交集）；`npm run typecheck` node + web 双配置零错误。
  - 真实影子仓库只读命令行等价预检（`--git-dir %APPDATA%\cyberslots\shadow-git\afd3f961… --work-tree D:/ai-agent/cyberslots diff --cached --numstat --no-renames --ignore-cr-at-eol d6934355dbfd`）实证 flag 生效、幻影规模与补丁一致。
- **改动**：`src/main/engine/shadowGit.ts` `diffStat()` —— `--ignore-cr-at-eol` flag + M+0/0 滤除 + 兜底收紧 + usage 错误降级 + numstat 整体失败可见性兜底 + `log.warn`；`src/main/engine/changeTracker.test.ts` 新增 7 例（同前）。
- **与既有设计的接续**：① 与 2026-08-23「变更面板回退安全语义收口」同根 —— 都是「让变更统计 / 回退语义对齐用户意图」的连续收口，前者解决「别会话持有的别动」，本条解决「内容没变的别算」；② 与 §4.46「shadow-git 存储自动维护」分工清晰 —— 04-46 解决「存储生命周期 / 占用」，本条解决「内容统计口径 / 语义」，同一文件（`shadowGit.ts`）不同方法簇（`gc`/`listRepos` vs `diffStat`）。

- **后续收口（2026-09-25，`diffStat` 的路径限定，详见 §4.265 §5）**：本条解决「内容没变的别算」，紧随其后的**路径限定**解决「只问几个文件就别扫全树」—— `diffStat` 新增可选 `paths`，`ChangeTracker.list` 只传本会话 touched 的路径（≤200 条，超线退回整树口径）。线上实证：手机端 `session.changesList` 单次最高 **15.079s**，根因是该会话 cwd 是一个引擎 home 目录（影子 index 1.39 万文件 / 影子库 674MB）而整树 `add -A` + 两次全树 diff 的代价随根规模线性上涨；真影子库副本实测**索引失效**时 整树 18595ms vs 路径限定 **83ms**。语义用 `shadowGit.diffStatScope.test.ts` 锁死：限定口径与整树口径在同样路径上**逐条相等**，未跟踪新建与删除照常计入（`add -A` 的语义不能被路径限定破坏）。`snapshot()` 仍需整树哈希（基线口径的设计代价，未改）。

> [← 返回总览](../index.md)
