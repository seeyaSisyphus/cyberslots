# 4.223 影子 git 四道容量闸门与磁盘防护

- **问题背景与设计遗漏**：CyberSlots 提供了「提问级改动回退」（Undo to prompt）机制，底层依赖影子 git（`userData/shadow-git/<sha1(root)>`，位于系统盘 `userData`）在每次回合开始、结束及提问前为当前工作区拍全量快照（`git add -A`）。此前影子 git 仅具备启动后 20 秒延迟维护（7 天定期 gc 与孤儿仓库清扫，详见 §4.46），**完全缺失对「工作区规模」、「整盘根目录」与「系统盘剩余空间」的前置防御**。当用户将新建会话的 `cwd` 设为系统分区盘根（如 `E:\` 或 UNC 网络共享根）或超大型无界工作树时，影子 git 会对整个盘符执行 `git add -A`，生成数十万对象将系统盘（C 盘）瞬间塞爆（用户实测遭遇 C 盘空间耗尽、写入崩溃）。此问题属于**底层改动回退底座缺乏容量防护边界与规模门限的功能设计遗漏**。
- **四道容量闸门集中闭环（`src/main/engine/shadowGit.ts`）**：所有安全门限全部收拢在 `ShadowGit.ensure()` 与 `snapshot()` 单点，使所有调用入口（快照采集、diff 计算、文件回退、自动维护）天然继承防御：
  1. **闸门 1：盘根瞬时拒用（`isDriveRoot`）** —— 通过正则 `^[A-Za-z]:[\\/]?$` 与 `^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?$` 检测 Windows 盘符根（如 `E:\`、`e:/`、`c:`）及 UNC 共享根（如 `\\server\share`）。命中即刻直接拒用，零文件系统扫描开销。
  2. **闸门 2：工作树规模扫描闸（`assessRoot`）** —— 针对常规目录，通过 BFS 队列（分批并发 64 批次）执行安全轻量初筛：跳过 `SHADOW_EXCLUDE`（`node_modules`、`dist`、`target`、`.cache` 等常见构建缓存）、跳过所有嵌套 `.git` 目录、跳过符号链接与 junction（`isSymbolicLink()`，彻底杜绝软链环或跨盘穿透）、忽略无权限系统目录。凡累计文件数超过上限（默认 200,000 个）或总字节数超过上限（默认 4GB），立即提前中断遍历并判定超限；若扫描总耗时超过 30 秒，按保守安全原则判定超时超限。
  3. **闸门 3：磁盘空闲地板保护（`minFreeBytes`）** —— 在 `snapshot()` 阶段且 `ensure()` 成功后、执行 `git add -A` 前，通过 `statfsSync(app.getPath('userData'))` 探测系统盘当前空闲字节数（`bfree * bsize`）。若剩余空间低于地板阈值（默认 1.5GB），跳过本次快照创建，并按 root 施加 60 秒节流日志警告。该闸门不置入永久拒绝态，当用户清理系统盘腾出空间后自动自愈恢复。
  4. **闸门 4：单仓库体积上限（`maxRepoBytes`）** —— 每次快照写入成功后，按 root 施加 300 秒节流，异步计算对应影子仓库 `.git` 目录物理大小；一旦超过上限（默认 2GB），转入拒绝态，后续跳过快照创建。
- **判拒动作与遗留影子仓库即时清理释放（`ShadowGit.refuse`）**：
  - 触发拒用时，将该 `root` 及其判定原因（`drive-root` / `too-large` / `repo-too-large`）持久记录在进程内 `refusals` 缓存 Map 中，后续所有操作毫秒级 fast-fail。
  - **即时销毁遗留库**：对 `drive-root` 与 `too-large` 判拒时，若磁盘上此前已存在对应的历史影子仓库（存在 `gitdir/HEAD`），立即执行 `destroy(root)` 物理删除整仓并记录释放字节数，第一时间为用户挽回被吞噬的系统盘空间；针对 `repo-too-large` 则特意保留（不毁库），维持活会话已有快照的查阅与回退能力，用户可通过「设置 → 存储」页的存储占用卡手动触发安全 gc 压缩或一键清理。
- **判拒状态面：工作区级行条（2026-09-26 改造，原「会话内联系统公告」形态已废弃，交互设计遗漏收口，契约 216，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）**：
  - **任务照跑，无痛降级**：影子 git 被拒用并不阻断 AI 任务执行，用户仍可正常发送 Prompt 并让引擎编码，仅该工作区失去「改动回退」保险。
  - **① 改走工作区级状态面（不再落对话流）** —— 判拒是**工作区级事实**（同一 `cwd` 的多会话共享同一影子仓库），旧实现把它写成会话流系统公告，导致同一事实在每个会话里各贴一条、且去重集是**进程内的**（每次启动重刷，本机实测单会话最多堆 4 条）。现改为 `SessionManager` 维护 `shadowRefusalByRoot`（root → refusal 单点），经 `session.shadowRefusal` 事件下发给该 root 下各会话；渲染层存 `chatStore.ui[sessionId].shadowRefusal`，桌面 `ShadowGitRail` / 手机 `ShadowGitPill` 以**输入框上方行条**呈现（与定时任务去向、待办清单同族），可关闭（`@shared/dismissedRails` 持久化，按 root+kind 记忆）。
  - **② 文案与建议单一真源（`@shared/shadowGitNotice`）** —— `shadowRefusalRender`（判据 → i18n key + 参数）与 `shadowRefusalSignature`（稳定签名，供去重与记忆键）双端共用同一份源码；双语说明影子 git 停用原因（盘根 / 工作树超限 / 仓库超限），明确提示改动无法回退、遗留影子仓库已清理释放磁盘，并建议改用更具体的子目录作为工作区。
  - **③ 历史公告剥离（兼容）** —— `isLegacyShadowRefusalNote` 在 `reconcilePersistedMessages` 加载期识别并剥离旧实现写进消息流的判拒公告行（否则老会话永久残留），**只清历史、不新增**。
  - **④ 去重语义升级** —— 旧「`root + '::' + sessionId` 复合键防刷屏」随公告通道一并废弃；现由「root 单点持有 + 行条可关闭 + 加载期剥离」共同保证不刷屏，且跨启动不再重刷。
- **配置化与双通道消毒验证（`src/shared/types.ts` & `src/main/config/settings.ts`）**：
  - `AppSettings` 新增 `shadowGit?: ShadowGitSettings` 配置项：
    - `maxFiles`: 工作树文件数上限（默认 200,000，下限 1,000）
    - `maxBytes`: 工作树总大小上限（默认 4GB，下限 10MB）
    - `minFreeBytes`: 系统盘空闲地板（默认 1.5GB，下限 100MB）
    - `maxRepoBytes`: 单影子仓库大小上限（默认 2GB，下限 50MB）
    - `allowDriveRoot`: 是否强制放行盘根（默认 false，防御整盘挂载）
  - 提供 `sanitizeShadowGitSettings` 纯函数，并在 `migrate()`（启动反序列化）与 `set()`（运行期写入）两道关口严格消毒，杜绝畸形配置穿透。
  - `SessionManager` 启动维护及运行时确保将最新阈值动态同步至 `ChangeTracker.shadow.limits`。
- **测试与验证保障**：
  - 新增专属单测套件 `src/main/engine/shadowGitGuard.test.ts`（9 项用例）：
    1. `isDriveRoot` 盘符根判断（大写 `E:\`、小写 `e:\`、斜杠变体 `e:/`、裸盘符 `e:`、普通子目录 `E:\workspace` 放行）；
    2. `isDriveRoot` UNC 共享根判断（`\\server\share`、`//server/share` 拦截，子路径 `\\server\share\sub` 放行）；
    3. 小阈值文件数限制（构造 5 文件目录，`maxFiles: 3` 触发 `too-large` 拒用并阻止快照）；
    4. 小阈值字节数限制（`maxBytes: 100` 触发 `too-large` 拒用）；
    5. 判拒后自动销毁遗留影子仓库（预造 `gitdir/HEAD`，判拒后断言目录已被物理清空删除）；
    6. 遍历安全跳过 `.git` 目录（嵌套 `.git` 内文件不计入工作树统计）；
    7. 遍历安全跳过符号链接/Junction（构造链接目标文件，不被重复下钻计入）；
    8. 拒绝态缓存生效（重复 `ensure` 毫秒级直接命中缓存，不重复执行 BFS 扫描）；
    9. 磁盘空闲地板测试（`minFreeBytes` 设为极大值，断言 `snapshot()` 返回 null 且不破坏仓库状态）。
  - 执行 `npx vitest run src/main/engine/shadowGitGuard.test.ts src/main/engine/changeTracker.test.ts`，36 项测试 100% 绿灯通过（36/36 PASS）。
  - 执行 `npm run typecheck`（Node + Web 双配置、`hooks-guard` 与 `check-reuse` 静态守卫）全量通过。

> [← 返回总览](../index.md)
