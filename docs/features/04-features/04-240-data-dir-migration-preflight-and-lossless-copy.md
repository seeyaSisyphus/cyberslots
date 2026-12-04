# 4.240 数据目录迁移增强目标预检与无损复制机制（inspectDataDir 写权限探测与磁盘空间测算 · 空间与权限前置拦截 · 预检 checking 动效与请求序号防抖 · process.noAsar 旁路 · node_modules 任意层级排除 · 符号链接不穿透 · dirSize 迁移专用预扫 · 契约 187）

## 1. 概述与背景

在用户实际将数据目录（`userData`）自定义迁移至外部存储、其它磁盘驱动器或自定义文件夹时，历史实现主要围绕「选择目标目录 → 递归复制文件 → 写入指针文件 → 重启应用」的基本链路规划。但在处理真实复杂环境的大容量目录迁移时，暴露出了以下关键容灾与体验隐患：

1. **目标缺乏前置可写性与剩余空间安全闸门**：原 `inspectDataDir` 仅检查目标是否为当前目录及是否非空，未探测目标目录是否具备写入权限（如只读挂载卷、权限受限目录），亦未测算目标驱动器的剩余可用磁盘空间。若目标不可写或空间不足（`freeBytes < requiredBytes`），复制会在进行到中途时突发抛错或引发 `ENOSPC` 磁盘写满，导致原复制中断并遗留不可用的半截残损数据；
2. **Electron ASAR 内核拦截导致复制崩溃**：在 Electron 运行时中，底层 `fs.cp` 在遇到路径中包含 `.asar` 的文件或目录（如某些工具链临时文件或带扩展名文件）时，Electron 默认的 ASAR 挂钩机制会尝试将其作为 asar archive 解析，抛出 `Invalid package` 错误直接导致迁移整体失败；
3. **依赖目录与符号链接盲目穿透引发体积膨胀与污染**：隔离开发工作区（`userData/worktrees/...`）内往往包含庞大的 `node_modules` 依赖树与跨目录符号链接（junction）。全量穿透递归会导致小文件数量暴增至数十万、迁移极其缓慢，且 Windows 下穿透 junction 会将主仓目标内容实体化复制；
4. **预扫并发覆盖缺陷致预估体积严重缩水**：`prescanBytes` 在 `Promise.all` 内部采用 `total += await ...` 复合赋值。在异步事件循环挂起期间并发项互相覆盖读取的旧值，导致 N 个顶级目录扫描结果仅保留最后完成的一项（例如 3.68 GB 真实数据被误算为几 MB），使空间安全检查失效且进度条分母偏小；
5. **预检期间界面假死与时序竞态**：对 GB 级真实目录进行递归体积统计需耗时数秒（实测约 4.4s）。原界面先 `await` 预扫再弹出确认弹窗，用户点击后数秒内界面无任何响应宛若卡死；且未建立在途请求序号守卫，用户重选目录或关窗时慢扫描迟到返回会重新点亮弹窗；
6. **错误呈现生硬且缺乏分级**：预检失败与复制失败混为一谈，界面直接暴露 Electron IPC 底层 `Error invoking remote method 'data-dir:migrate': Error:` 报错前缀，且主进程硬编码中文缺少双语支持。

为彻底解决上述问题，本项重构为数据目录迁移构建了从「前置健康探测 → 目标安全闸门 → 复制机制无损旁路 → 渲染层平滑反馈」的完整容灾闭环，并沉淀为工程契约 187。

---

## 2. 根因剖析与黄金判据

### 2.1 根因剖析

- **安全边界设计遗漏**：将目录迁移视作单一的复制事务，忽视了真实操作系统层面的写权限受限、磁盘容量不足等边界故障，缺乏前置防呆检查；
- **运行时环境适配遗漏**：未针对 Electron 的 ASAR 文件系统代理行为设置旁路，使得标准文件复制被伪包解析机制拦截；
- **文件拓扑语义未隔离**：未将「应用持久化核心数据」与「可复原的 node_modules 缓存及符号链接」做语义分流，违背了隔离工作区依赖软链不穿透的既有设计；
- **异步并发逻辑缺陷**：在并发循环中使用依赖共享变量的复合赋值（`+= await`），引发典型的异步丢失更新（Lost Update）并发缺陷；
- **交互生命周期设计遗漏**：未将大目录预扫的耗时纳入 UI 反馈状态机，缺少前置「检查中」动效与防抖取消。

### 2.2 判据结论：功能设计遗漏与状态容灾收口

本项改动属于典型的**功能设计遗漏与状态容灾架构收口**：
数据目录迁移是影响客户端全量会话、配置与凭据资产的核心生命周期操作。通过补齐目标写权限探测、剩余空间门禁、ASAR 旁路、依赖跳过、符号链接不穿透与预检状态机，从根本上消除了迁移崩溃、数据半截损坏与界面假死隐患。

---

## 3. 核心设计与实现细节

### 3.1 目标写权限探测与磁盘空间安全闸门（`src/main/config/dataDir.ts`）

在 `inspectDataDir` 预览阶段引入物理探测与空间测算：

```ts
/** 测试目标目录是否可写（尝试在目标目录写入并删除一个微型探针文件）。 */
async function checkWritable(target: string): Promise<{ writable: boolean; error?: string }> {
  try {
    mkdirSync(target, { recursive: true });
    const probe = join(target, `.migrate-perm-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    await writeFile(probe, '');
    await unlink(probe);
    return { writable: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { writable: false, error: msg };
  }
}

/** 获取目标路径所在驱动器的可用空间（字节）。 */
async function checkDiskSpace(target: string): Promise<{ freeBytes: number | null }> {
  try {
    const s = await statfs(target);
    return { freeBytes: s.bavail * s.bsize };
  } catch {
    return { freeBytes: null };
  }
}
```

- **安全拦截规则**：
  1. `checkWritable` 探测目标目录可写性，返回 `{ writable, error: writeError }`；
  2. `checkDiskSpace` 通过底层 `statfs` 计算目标驱动器真实可用字节数（`bavail * bsize`）；
  3. `inspectDataDir` 提前测算 `insufficientSpace = freeBytes !== null && requiredBytes > freeBytes`；
  4. `migrateDataDir` 在真正执行文件复制前施加双重硬阻断：不可写或空间不足时直接抛出类型化双语错误（`L(...)`），**绝对不修改指针文件**，确保原数据目录 100% 完好无损。

### 3.2 复制机制 ASAR 旁路与无损过滤策略（`src/main/config/dataDir.ts`）

针对 Electron 打包运行时的特有行为与工作区依赖拓扑实施安全加固：

1. **`process.noAsar` 运行时旁路**：
   在 `migrateDataDir` 的 `fs.cp` 复制窗口期间显式置位 `process.noAsar = true`，使 Electron 文件系统层将所有 `.asar` 路径视为普通文件/目录原样处理，杜绝 `Invalid package` 崩溃；复制收尾必须在 `finally` 块中严格复原原始状态（`process.noAsar = prevNoAsar`），确保不污染后续进程生命周期；
2. **任意层级排除 `node_modules`**：
   复制过滤器在任意层级匹配到名为 `node_modules` 的目录时直接返回 `false` 予以跳过。新环境中的隔离检出在合流或执行任务时可按需自愈重建依赖，大幅节省数万小文件复制开销；
3. **符号链接与 Junction 复制为链接本身（不穿透）**：
   对符号链接与目录联选点（junction），先调用 `readlink` 提取其原始相对/绝对目标，在目标目录就地调用 `symlink` 重建对应链接（Windows 目录类型使用 `'junction'` 免管理员权限提权），并从 filter 中返回 `false` 阻止 Node.js 递归进入链接目标。若建链失败（如跨磁盘卷或特权受限）记录 `log.warn` 并平滑跳过，绝不让单个软链中断整库迁移；
4. **既有防线保持**：
   维持 `MIGRATE_SKIP`（跳过 Cache/GPUCache/SingletonLock 等 14 项 Chromium 纯易失项）与 `preserveTimestamps`（保留 mtime，避免依赖时间戳的本地缓存因迁移整库失效）。

### 3.3 预扫 `prescanBytes` 并发覆盖修复与 `dirSize` 职责解耦

彻底修复异步并发求和缺陷并收敛口径：

1. **并发求和安全性重构**：
   将 `prescanBytes` 中并发更新的 `total += await ...` 彻底改写为 `Promise.all` 收集独立结果数组、再通过同步循环遍历求和，杜绝变量竞态丢失更新；
2. **`dirSize` 口径收窄（`src/main/fs/dirSize.ts`）**：
   `dirSize` 增加 `opts: DirSizeOptions = {}` 可选参数，仅迁移预扫开启 `{ skipNodeModules: true }`，使迁移空间预估口径与实际 `fs.cp` 排除口径精准吻合；常规「存储占用」卡不传该选项，保持如实统计用户目录真实体积；
3. **全局符号链接不穿透**：
   `dirSize` 内部统一对符号链接/junction 进行 `e.isSymbolicLink() return 0` 守卫，杜绝 junction 指回主仓导致死循环或翻倍计数。

### 3.4 渲染层四态状态机、序号防抖与错误分级（`SettingsView.tsx`）

将数据目录迁移弹窗升级为完备的四态生命周期模型：

1. **四态流转（`checking` → `confirm` → `migrating` → `done`）**：
   - `checking`：用户选定新路径后立刻点亮弹窗，居中呈现 `BrandSpinner` 搭配中性墨提示「正在检查目标目录（权限与剩余空间）…」，彻底消灭 4.4s 假死等待；
   - `confirm`：预检完成展示源目录与目标路径，若目标不可写或空间不足，以红色警告文本显式提示具体差额并禁用「迁移数据并重启」主操作；若非空提示覆盖同名文件；
   - `migrating`：复制在途状态，禁用关闭按钮，实时展示当前处理文件与百分比进度；
   - `done`：复制成功已写指针，提供「删除原目录并重启」与「保留原目录并重启」双分支；
2. **请求序号防抖取消（`migSeq`）**：
   引入 `migSeq = useRef(0)`。打开弹窗、重选目录或关闭弹窗时自增序号。异步 `dataDirInspect` 回调核验序号是否匹配，过期结果自动丢弃，彻底杜绝慢扫描回调后意外唤醒弹窗；
3. **IPC 错误前缀剥离与分级提示**：
   封装 `stripIpcError(err)` 正则剔除 Electron 封装的 `Error invoking remote method ...` 噪音；区分 `migPreflightErr`（预检失败，尚未开始复制）与 `migErrorMsg`（复制中途失败，原目录保持完好），各司其职提供清晰诊断；
4. **双语国际化支持（`settings.ts`）**：
   补齐 `dataDirChecking`、`dataDirPreflightFail`、`dataDirModalWriteErr`、`dataDirModalSpaceErr` 中英文案。

### 3.5 迁移收尾检出路径自愈（`repairMigratedWorktrees`）

数据目录复制完成后、写回新指针之前，自动调用 `repairMigratedWorktrees(target, oldRoot)`：
- 扫描新目录下 `userData/worktrees/` 内各工作区分支配置，自动校正 `.git` 引用文件与 worktree gitdir 中的绝对路径；
- 确保迁移完成后隔离工作区无需手动重构，开箱即可继续使用。

---

## 4. 研发契约沉淀（`AGENTS.md` 契约 187）

在根目录 `AGENTS.md` 沉淀强制工程契约：

> **187. 数据目录迁移目标前置健康检查与无损复制契约（强制）**：
> 1. **前置健康检查与强力拦截**：`inspectDataDir` 必须在迁移前对目标目录进行可写性物理探针测试（写入并删除微型文件）与驱动器可用空间测算（`statfs`）；当目标不可写或所需空间超过可用空间时，`migrateDataDir` 必须强力拦截拒绝执行，绝对严禁在空间不足或不可写时修改指针文件，原目录保持 100% 完好；
> 2. **复制机制 ASAR 旁路与收尾复原**：复制全过程必须置位 `process.noAsar = true` 旁路 Electron ASAR 拦截，收尾在 `finally` 块中严格复原原始状态，杜绝路径含 `.asar` 抛出 `Invalid package` 崩溃；
> 3. **依赖跳过与符号链接不穿透**：复制过滤器在任意层级一律跳过 `node_modules`；遇到符号链接/junction 必须仅复制链接本身（直接重建 symlink/junction），严禁穿透递归复制链接目标内容；
> 4. **预扫并发求和防覆盖**：目录体积预扫（`prescanBytes`）严禁在 `Promise.all` 内部使用 `+= await` 复合赋值；必须收集数组后通过同步循环累加求和，确保空间校验阈值与进度百分比分母准确；`dirSize` 仅在迁移预扫显式开启 `skipNodeModules`，常规存储统计如实计量；
> 5. **渲染层预检状态机与防抖防假死**：选定目录后必须立即弹出 `checking` 动效弹窗（`BrandSpinner` + 双语检查提示），严禁先等待数秒预扫再亮窗导致界面假死；预检请求必须挂载自增序号守卫（`migSeq`），用户重选或关闭时在途回调自动作废；错误呈现必须剥离 IPC 前缀并对预检失败与迁移失败实施分级反馈。

---

## 5. 验证与回归记录

1. **端到端自动化验证探针（`scripts/probe-datadir-migrate.mjs`）**：
   - 探针全面修复 stub 依赖（补齐 `shell`，隔离 `WorktreeService`），扩充至 29 项端到端断言，覆盖：
     - `A1 ~ A3`：目标不存在（非空=false）、目标=当前（isCurrent=true）、空串解析为默认目录；
     - `B1 ~ B10`：条目与跳过计数、核心配置复制、层级跳过 node_modules、保留 mtime、指针原子写入、进度条目边界与 items=11 收尾；
     - `B'1 ~ B'5`：node_modules 任意层级排除、`.asar` 路径原样复制、源码文件复制、junction 复制为链接本身不穿透、`process.noAsar` 运行时旁路与收尾复原（断言 `trace=[true, null]`）；
     - `C1 ~ C3`：嵌套路径与非法路径防卫性拦截、拦截后指针保持不变；
     - `E1 ~ E3`：预检 requiredBytes 与实际复制口径严格一致（55 vs 55 字节）、不可写目标在复制前拦截且不写指针、空间不足标记测试；
   - 执行 `node scripts/probe-datadir-migrate.mjs`，29/29 项断言全部绿色通过。
2. **真实目录只读预检（验证耗时与空间检查）**：
   - 针对真实目录 `%APPDATA%\CyberSlots`（3.68 GB 真实数据）测算至外部目录 `D:\cyberslots-storage`（剩余 53.10 GB）：
     - 预检耗时 4402 ms，精确探测可写性与剩余空间，证实 `checking` 状态机与并发修复的必要性；
3. **TypeScript 类型安全与 Hooks 规范校验**：
   - 运行 `npm run typecheck`（Node + Web 双配置）：
     - `tsc -p tsconfig.node.json` 0 错误；
     - `tsc -p tsconfig.web.json` 0 错误；
     - `scripts/hooks-guard.mjs` 静态 AST 检查通过（482 个文件 0 违规）；
4. **核心单测回归**：
   - 运行 `npx vitest run src/main/config src/main/remote`，168 个测试套件、1152 项测试全量通过。

---

## 6. 2026-12-04 追加：macOS 指针位置 / 临时目录判据 / 诊断可观测性 / 设置卡状态机与同卷身份

> 现场：macOS 实测报「数据目录迁到自定义目录后，renderer 崩馈重启又回落到默认目录」。反馈列的 3 个「待查点」逐条核实**均不成立**（`syncFallbackPointer` 在 macOS 打包态 `f === pf` 直接返回、任何平台都不会把指针改回默认；`render-process-gone` 只 `reload()` 不改指针；`processPendingOldDataDir` 明确保留 macOS 指针文件）。但核实过程中摸到**4 处真实隐患**（纯实现缺陷 + 一处状态机功能设计遗漏），一并收口。

- **① 打包态指针真实位置（注释纠错）** —— `pointerFile()` 在 macOS 打包态的落点是 `~/Library/Application Support/CyberSlots/data-path.json`（`appData`），**不是** `.app/Contents/MacOS/data-path.json`；旧注释误导排障方向，已按代码修正。指针格式仍为 JSON `{"dataDir":"<abs>"}`（纯文本忽略），写入走原子写 + 回读校验。
- **② 临时目录判据三平台对称（纯实现缺陷）** —— `isTempDir()` 原在 macOS 只比 `os.tmpdir()`，而 macOS 的 `$TMPDIR` 在 `/var/folders/...` 与 `/tmp` 间会变：同一路径某次启动算「临时」、重启后算「正常」→ 首次生效、重启被拒且当时 logger 还没就绪（告警丢失）→ 表现为「静默回落默认目录」。改法：统一拦截 `tmpdir()` / `/tmp` / `/private/tmp` / `/var/tmp` / `/private/var/tmp`子目录（按物理身份判定，符号链接别名同样命中）；拒绝时**不写任何指针**。
- **③ 启动解析诊断行（可观测性缺口）** —— `resolveUserDataDir()` 跑在 `app ready` 之前，此时 logger 不可用（写路径未定），旧实现只能是 `warn` 打空。改为把早期回落原因结构化记入 `resolution`（`ignoredTempDir` / `pointerError` / `requestedDir` / `fallbackError` / `isolationOverride` / `beside` / `fallbackDir`），由 `initLogger()` 后的 `logDataDirResolution()` 一次性输出 `data dir resolved` + 三条告警（`invalid data path pointer ignored` / `temp dir pointer ignored as stale global anchor` / `data dir unavailable, falling back to default userData`），「重建/重启后跑到别处」不再靠翻文件系统猜。指针文件损坏 / 纯文本时记 `pointerError` 并在 Win/Linux 穿透读兜底（显式 `{"dataDir":""}` 视为恢复默认，**不**穿透）。
- **④ 设置卡状态机（功能设计遗漏收口，`src/main/config/dataDir.ts` + `ipc/system.ipc.ts` + `SettingsStorageCards.tsx`）** —— 新增 `getDataDirStatus()` → `DataDirStatus { current, defaultDir, pointer, isCustom, needsRestart }` 与 `IPC.dataDirStatus`；卡片改用状态接口（旧 `dataDirGet` 保留兼容）：① 旧实现 `canReset` 只看 `pending`，重启后进入自定义目录时 `pending` 为空 → 「恢复默认」按钮永久置灰（现在 `isCustom` 让它在位）；② 迁移成功后 `pending` / `needsRestart` 未同步 → `appRelaunch()` 失败退回卡片时「重启生效」提示不出现（现在迁移成功即同批更新，relaunch 失败先 `closeModal()` 再退卡）；③ 弹窗渲染门从 `(migInfo || migDone)` 改为把 `migPath` / `migPreflightErr` 一并计入 —— GB 级目标的预检转圈与预检失败错误提示不再是不可达死代码；④ 选到当前目录的符号链接 / 大小写别名时 `applied === true` 不再误亮「重启生效」；⑤ 「恢复默认」后卡片显示**目标默认目录**而不是旧自定义路径。
- **⑤ 同卷身份与跨卷大小写（`src/main/util/pathIdentity.ts`，纯实现缺陷）** —— `physicalPathKey` / `isPathWithinPhysical` 新增 `splitCanonicalPath`：保留 `realpathSync.native` 已解析祖先段的**规范大小写**，仅对目标卷尚未落盘的尾段按目标卷策略归一（旧实现把已解析祖先也用「目标卷小写」重写，跨卷时字面大小写不同就判不同路径）；`darwinVolumeCaseInsensitive` 改为沿同卷祖先链探测（先验 `parent.dev === cur.dev` 再试 `swappedCasePath(cur)`，挂载点 / firmlink 不再污染父卷缓存），抵达挂载根则只 `readdir` 在同卷内做 `lstat` 对换探活（零写盘、零子进程；空卷不写负缓存）；`nearestExistingDirectory` 改由 flavor-aware 的 `splitCanonicalPath` 上溯，防 `Z:\\No\\Such` 这类跨平台路径在 POSIX 上经 `path.posix.dirname` 落回 `.` 去探 CWD。`rebaseTargetDir` 只在 darwin 传 `{ caseInsensitive: pathVolumeCaseInsensitive(oldRoot) }`，Windows 仍按 `winMode` 大小写无关（否则 Windows 迁移后嵌在数据里的路径 rebase 会失败）。
- **⑥ 回归锚点** —— `src/main/config/dataDir.pathIdentity.test.ts`（临时目录四形态拒绝、符号链接别名、损坏指针穿透读与 `pointerError` 日志、`getDataDirStatus` 自定义目录、`processPendingOldDataDir` 隔离 / 自删守卫）、`src/main/util/pathIdentity.test.ts`（跨卷混合大小写、非 ASCII / 纯数字目录名探活不落 CWD、不写探针文件）、`src/main/config/pathRebase.test.ts`（大小写选项口径）。定向 `npx vitest run` 四文件 36 例全绿；`npm run typecheck` 四段 exit 0。按契约 417 **未跑全量**。**待用户实测（macOS）**：迁移到非临时目录→重启→`data dir resolved` 指向新目录；强杀/渲染层崩馈重启仍指向新目录；设置页「恢复默认」可用且点后显示重启提示（路径为目标默认目录）；把指针改成纯文本或临时目录时，主日志能直接看到对应的 `invalid data path pointer ignored` / `temp dir pointer ignored as stale global anchor`。

> 行为口诀：**「指针一旦写定就只许用户显式改写 —— 崩馈重启、临时目录、兜底同步任何一条路都不许改回去」**；**「临时目录判据要三平台对称、按物理身份判 —— `$TMPDIR` 会变，不能当判据」**。

> [← 返回总览](../index.md)
