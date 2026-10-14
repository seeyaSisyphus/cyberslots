# 4.232 外部目标项目事件幂等去重与新建会话路由防回退（来源标记判据与时间解耦 · `externalFolderGate` 纯函数真源 · `bootId` + `sweptDescendant` 识别自愈链回声 · `decideLockFailureAction` / `parseSweepOutcome` 收口无效 relaunch · 契约 174）

## 1. 概述与设计背景

在 CyberSlots 桌面客户端中，支持通过 Windows 系统资源管理器右键菜单「通过 CyberSlots 打开」或在终端/命令行传入目录路径快速打开工程项目。
当触发该操作时，系统会将目标文件夹路径传递给运行中的主实例，进入新会话页（`NewSessionView`）并自动进入 `externalProjectTarget` 外部工程聚焦态，用户可直接查看该工程信息并通过黄色开始对话按钮或回车快捷键一键发起会话。

在既有设计中，用户反馈在 Windows 资源管理器中右键某个文件夹并点击「通过 CyberSlots 打开」，客户端正常拉起并展示新建会话预选卡片；但当用户点击开始对话或回车后，会话虽然已经在后台成功建立，界面却没有跳转进新建的对话流中，依然停留在新建会话页面。

该缺陷由 Electron 单实例锁（`requestSingleInstanceLock`）在拿锁失败时的多阶段自愈重试机制派发多次重复的 `second-instance` 事件所致。首次修复（2026-09-17）在主进程建立 `sendExternalFolderToRenderer` 统一去重出口并实施**固定 10 秒时间窗口**与平台大小写不敏感对比，解决了当时窗口内的重复投递。

**2026-09-28 用户再次实测复现**：同一操作在新建会话并正常使用一段时间后，界面被自动拉回该目录的新建对话页（`activeSessionId` 被清空）。经核查，固定时间窗只是把触发概率压低，并未消除机制 —— 一旦单实例自愈链耗时被拉长到超过窗口，判据即被击穿。本次将判据**与时间解耦**：改为按广播**来源**识别自愈链回声，时间窗降级为兜底；同时从源头收口「真实例存活时仍 relaunch」这条无效自愈链。

---

## 2. 根因分析与黄金判据

### 2.1 复发根因：固定时间窗被自愈链耗时击穿

以 2026-09-28 实测现场（右键目录 → 建好会话并正常使用 → 被拉回新建页）的四次 `second-instance` 广播时序为例（相对时刻，单位秒）：

| 时刻 | 事件 | 判据结果 |
| --- | --- | --- |
| 21.981 | 第 2 实例首次 `requestSingleInstanceLock` 失败 → 广播#1 | **投递**（用户看到专属新建页） |
| 24.422 | 同进程清孤儿后**重试**锁（`bootId` 不变）→ 广播#2 | 抑制（距上次投递 2.44s） |
| 28.700 | 用户创建会话成功 | — |
| 34.621 | `--cs-swept` 后代进程拿锁失败 → 广播#3 | **判为新事件 → 投递 → 拉回新建页** |

旧判据比较的是 `now - lastExternalFolderSent.at`，而 `at` **只在真正投递时推进**（被抑制的事件不推进），因此真实击穿量是 `34.621 − 21.981 = 12.64s`（超出 10s 窗 2.64s），**不是**相邻两次广播之间的 10.199s。这一修正说明：链路只要再慢一点，20s、30s 的阈值同样会被击穿，**调阈值治不了本**。

### 2.2 自愈链本身在真实例存活时是无效的（实测 6/6）

对全部日志分片统计 `single-instance lock unavailable, relaunching once` 事件：共 6 次，`swept` 值**全部为 0**（即 `sweepOrphanEngines()` 没清到任何孤儿 → 锁被**活实例**持有），且**没有任何一次** relaunch 子进程成功接管（其中一次 `another instance is running, exiting` 明确先于后续的 `app ready`，说明子进程同样拿不到锁并退出；之后的 `app ready` 是用户另一次正常启动）。

即：`swept === 0` 时 `app.relaunch --cs-swept` 必然徒劳 —— 新进程撞同一把锁，只会再走一遍整条链、多广播一次 `second-instance`，并让用户白等约 10s。这条链既是启动风暴的来源，也是本 bug 重复广播的来源。

### 2.3 判据结论：功能设计遗漏与外部事件生命周期收口

本项缺陷属于**功能设计遗漏与外部事件生命周期收口**：
- 判据设计时默认了「同一次右键产生的重复广播都落在固定窗口内」这一前提，而该前提在自愈链被拖长时不成立；
- 正确判据应是**来源**而非**时间** —— 自愈链产生的广播是「同一次启动的重试」或「relaunch 后代」，二者可被来源标记唯一识别，与耗时无关；
- 同时，`swept === 0`（锁被活实例持有）时不应再触发 relaunch，从源头消除重复广播与启动风暴。

---

## 3. 关键实现与架构细节

### 3.1 纯函数判据真源 `src/main/externalFolderGate.ts`

判据本体抽为**不 import electron 的纯模块**（与 `windowPlacement` 同款），时间与状态由调用方注入，可单测、可按真实日志时序重放。导出面：

- `decideExternalFolderDelivery(state, event, now)` —— 外部文件夹事件是否投递；
- `decideLockFailureAction({ sweepRan, sweptCount, alreadySwept })` —— 锁重试失败后该 `relaunch` 还是 `exit`；
- `externalFolderLockPayload()` / `readExternalFolderSource()` —— 来源标记的 wire 形状（写读成对）；
- `isSweptArgv()` —— 从广播 argv 兜底识别自愈链后代；
- `normalizeExternalFolderKey()` —— 平台大小写规范化。

### 3.2 来源标记：`bootId` + `sweptDescendant`

拿锁方随 `requestSingleInstanceLock(additionalData)` 携带来源标记传给首实例（`additionalData` 是 Electron 文档指定的可靠通道 —— `argv` 会被 Chromium 追加/重排，`additionalData` 不会）：

- `bootId`：进程启动唯一标识（`pid` + 时间 + `randomUUID` 片段；掺随机数是因 `pid` 会被系统复用，纯 `pid`+时间可能碰撞）；
- `sweptDescendant`：该进程是否为 `--cs-swept` 自愈链后代。

`second-instance` 处理器优先取 `additionalData`；首实例可能是未升级的老版本而读不到时，退回 argv 里的 `--cs-swept` 兜底（该 flag 由本程序 relaunch 时自行追加，必然出现在 argv 中），两条独立路径互为保险。

### 3.3 `decideExternalFolderDelivery` 分支顺序

| 顺序 | 条件 | 结果 | 理由 |
| --- | --- | --- | --- |
| ① | 来源是 `swept` 后代 | **抑制**（不看时间） | 这类进程存在的唯一理由就是重试已被活实例持有的锁，其广播只是首环回声。`app.relaunch` 原样复用 argv，故后代携带的目录必然与其链首环相同，不会吞掉真实意图 |
| ② | 目标不同 / 首次投递 | **投递** | 新的用户意图 |
| ③ | 同 `bootId` | **抑制**（不看时间） | 同一进程内的锁重试（一次启动内 `requestSingleInstanceLock` 被调多次） |
| ④ | 另一进程、同一目标 | 走 10s 窗（`EXTERNAL_FOLDER_SAME_TARGET_WINDOW_MS`） | 可能是又一次真实右键，也可能是「同一次点击被启动了两次」，事件层不可区分；按非对称代价取舍（误投递会清空会话视图，误抑制只是让用户重试一次） |
| ⑤ | 来源不可识别 | 走 30s 兜底窗（`EXTERNAL_FOLDER_FALLBACK_WINDOW_MS`） | 广播方是老版本时不带标记，只能靠时间窗；窗口必须盖住整条自愈链（实测 ~16s） |

①②③ 与时间无关，故自愈链再长也不击穿 —— 这是本次根治的核心。被抑制的事件**不推进状态**（`at`/`bootId` 保持上次真正投递的值），保证 `elapsedMs` 是真实值，也防止回声先到时污染后续判定。

### 3.4 无效 relaunch 收口：`decideLockFailureAction` + `parseSweepOutcome`

原逻辑在锁重试失败后无条件 `relaunch --cs-swept`。现改为纯函数判定：

```
sweepRan && sweptCount === 0  →  exit      （锁被活实例持有，relaunch 必然无效）
否则                            →  alreadySwept ? exit : relaunch
```

关键前提是 `sweepRan` 必须可信，为此 `sweepOrphanEngines()` 返回 `{ ran, killed }` 而非裸数字，并由纯函数 `parseSweepOutcome({ stdout, stderr, status, error })` 判定：

- `res.error`（ENOENT / 超时）或 `status !== 0` → `ran: false`；
- **stderr 非空** → `ran: false`（CIM 枚举中途失败属非终止错误：脚本仍输出 `0` 且退出码 0，只能靠 stderr 识别）；
- **stdout 为空** → `ran: false`（`spawnSync` 在 ENOENT / 超时 / 非零退出时都给出空 stdout，若只看「能否解析成数字」会被 `?? '0'` 兜成 0 而误判为成功）；
- 首行非非负整数 → `ran: false`。

**为什么必须区分「跑完没清到」与「没能执行」**：后者（失败/超时/非 win32）`killed` 同样为 0，但那不代表有活实例 —— 若据此放弃 relaunch，会表现为「双击后没有任何窗口出现」（首次拿锁失败的广播无人接收）。故清扫没能执行时必须保留 relaunch 这条自救路径。

配套的脚本侧要点（删掉即静默回归，`orphanSweep.test.ts` 直接断言脚本文本锚住）：

- `taskkill ... 2>$null` —— taskkill 在「进程已在枚举与击杀之间自行退出」时会把本地化错误写进 stderr，那是良性竞态，不得污染 `ran` 判据；
- 击杀计数用 `$LASTEXITCODE` —— 无条件记为「已杀」会让日志主动撒谎、并丢掉唯一能区分「杀不掉」的信号；失败项以 `!` 前缀输出并记 `orphan engine kill failed`。

已知残余（知情取舍）：若锁被 `orphanSweep` 模式外、无权限读取命令行、或父 PID 被复用的进程持有，仍会 `ran:true, killed:0` 而判 `exit`。此时旧逻辑的 relaunch 同样自救不了（子进程撞同一堵墙），最终结果一致，只是少了启动风暴。

### 3.5 调用点收敛

主进程两处外部文件夹投递点全部收归统一出口，并各自携带来源：

1. **`app.on('second-instance')`**：来源优先取 `additionalData`，否则用 `isSweptArgv(argv)` 兜底；
2. **冷启动期 `pendingExternalFolder` 延迟投递**：传 `SELF_COLD_LAUNCH_SOURCE`（**刻意** `sweptDescendant: false`）—— 能走到冷启动投递说明本进程已拿到锁（即自愈链的胜者），其 argv 里的目录就是用户当初右键的那个，是真实意图，不能按「自愈链回声」抑制。

窗口前台激活（`showMainWindow`）保持独立无条件调用、不参与去重，确保窗口稳定抢回前台焦点。

---

### 3.6 目标目录的判据归属与载荷不变式（2026-10-14，Windows 打开错目录根治 · 契约 400）

**报障**：在 `D:\projects\scanner` 右键「通过 CyberSlots 打开」，实际打开的是 `D:\demo\cyberslots`；新建会话预选目标与随后创建的会话 `cwd` 全是后者，当天日志里根本没有用户选中的那个目录（无任何报错）。

**根因链（逐环实测）**：

1. 注册表里的命令是**开发态**形态：`"…\electron.exe" "D:\demo\cyberslots" "%1"`，于是右键目标目录时的真实 argv 是 `[electron.exe, <appPath>, <目标目录>]` —— **第一个位置参数是 Electron 的 appPath，目标在最后一个**；
2. 持有单实例锁的是打包版 `CyberSlots.exe`，开发态 Electron 拿不到锁 → 把 argv 广播给首实例；
3. 首实例用「从 `argv[1]` 起取**第一个存在**的目录」解析 → 选中 appPath。旧实现只在 `!app.isPackaged` 时跳过 appPath，而**解析发生在打包版里**，它跳过不了开发态的 appPath —— 两边对「哪个参数是 appPath」的认知天然不同。

**改法（判据归属 + 载荷不变式）**：

- **解析判据跑在产生 argv 的那个进程**：第二实例在 `requestSingleInstanceLock` **之前**解析自己的 argv（`pickExternalFolder`），结果随 `additionalData` 的 `csExternalFolderTarget` 键广播；首实例**优先采用**该字段，不再自行重解析（`src/main/externalFolderTarget.ts` 的 `resolveSecondInstanceFolder` 是纯函数，三态可单测）。
- **载荷三态严格区分**：字段**缺失**（`undefined`，未升级的老版本广播方）才退回本地解析 argv；广播方显式 `null`（解析过、确实无目标）**不投递**且不得退回解析；字符串一律先过「**绝对路径 + 存在 + 是目录**」校验（不通过按 `null` 处理）—— 目录可能在广播与处理之间被删，也可能来自异常启动器。
- **argv 兜底解析**：**从末位往前**取首个有效目录（启动器把目标追加在命令行尾部；只靠 `-` 前缀排除开关，**不得假设开关一定在位置参数之前** —— Electron 文档明言该 argv 会被重建/追加），并跳过本应用自身路径（`app.getAppPath()`、exe 所在目录；比较前先归一化，`D:\app` 与 `D:\app\.` 是同一路径）。
- **去重键与解析口径统一**：`normalizeExternalFolderKey` 复用 `normalizeForCompare`（小写 + 剥尾部路径分隔符）—— 只做小写是不够的：`path.win32.resolve` 对**根**会保留尾分隔符（实测 UNC `\\server\share\` 原样保留），同一目标会产出两个 key 而二次投递。
- **注册指向发布版**：Windows 注册命令优先指向**已构建的发布版** `CyberSlots.exe`（该形态 argv 里根本不会多出 appPath），并校验产物完整性（复用 `scripts/dist.mjs` 的必需文件清单，防指向「exe 在、运行时缺一半」的半成品）、多候选取 **mtime 最新**；一份都没有才退回开发态命令并记 `warn`。
- **漂移判据连参数一起比**：`win32CommandDrifted` 比对「注册命令里解析出的 exe **+ 固有参数**」与期望目标 —— 旧判据是「命令字符串是否包含当前 `process.execPath`」，开发态 execPath 是 `electron.exe`、正确目标是 `CyberSlots.exe`，它会把这条真失配判成一致，**自愈永远不纠正坏条目**。

**两个必须记住的写法**（删掉即静默回归）：① 注册命令的 `appPath` 必须**显式单列**（`ExpectedCommand.appPath`），**绝不复用 `args[0]`** —— 打包版下 `args[0]` 是字段码，会写出 `"CyberSlots.exe" "%1" "%1"` 这种畸形命令，而判据又永远判它漂移（设置页黄标消不掉、每次启动重写 9 个注册表值）；② 判据必须有用例钉住「写入/载荷 → 查询」**round-trip** 与三态分支本身 —— 埋在主进程里的判据等于零覆盖（把 `!== undefined` 手滑成 `!`、或删掉 `null` 分支，全套用例仍会全绿）。

**验证**：`npm run typecheck` 三配置 exit 0；相关套件 145 例绿 / 13 跳过；**Windows 专属契约 301 套件用平台仿真真跑 19/19**；变异自检 11 处逐条「改坏必红 → 还原复绿」（取首个目录 / 不排除 appPath / 不校验存在性 / 只比 exe / 漂移判据恒 true / 载荷不校验 / 三态写成 `!` / payload 默认写 null / 去重键退回小写 / 盘根不补分隔符 / 把字段码当 appPath）；`src/main/` 全量失败集合与改动前逐行 diff 一致。**待用户实测**：Windows 真机重打后开关一次，注册命令应为 `"…\CyberSlots.exe" "%1"`，日志出现 `context menu target drift detected` 与 `external folder received via second-instance`（`targetFrom: "payload"`、`folder` 为用户选中的目录）。已知残留（无 Windows 机器可证）：`Drive\shell` 传的盘根 `D:\` 若被 `"…"` 吞成 `D:"`，盘根右键会解析失败 → 聚焦但不投递（旧实现同样失败，非本次引入）。

---

## 4. 研发与设计契约固化

本项设计规范已严格精简沉淀入 `docs/agents/session.md`（索引见根目录 `AGENTS.md`）：

> **174. 外部目标项目事件幂等去重与新建会话路由防回退契约（强制）**：Windows 资源管理器右键「通过 CyberSlots 打开」或命令行唤起外部项目文件夹时，Electron 单实例锁（`requestSingleInstanceLock`）在拿锁失败后会连续触发多次 `second-instance` 广播（横跨进程 relaunch，实测跨度可达 ~16s）。主进程向渲染层派发外部项目打开事件（`IPC.appOpenExternalFolder`）必须走统一出口 `sendExternalFolderToRenderer`，判据真源在 `src/main/externalFolderGate.ts`（纯函数、可单测）。判据必须**与时间解耦**地识别回声：拿锁方随 `requestSingleInstanceLock(additionalData)` 携带来源标记（`bootId` + `sweptDescendant`），`swept` 后代（argv 带 `--cs-swept`）的广播**一律抑制**、同 `bootId` 的锁重试**一律抑制**——这两条不看时间，故自愈链再长也不击穿。时间窗只用于另两种情形：可识别「另一进程」指向同目标时沿用 10s 窗（防同一次点击被启两次，**不放大**以免吞掉用户正当的再次打开），来源不可识别时用 30s 兜底窗（须盖住整条链）。**严禁把判据退回纯固定时间窗**——2026-09-28 实测链路 12.64s 击穿 10s 窗，重复派发让渲染层 `openExternalFolder` 二次清空 `activeSessionId`、把刚创建完成的会话强行拉回新建页。另：单实例锁重试失败后是否 relaunch 必须走纯函数 `decideLockFailureAction`（真源同 `externalFolderGate.ts`），其 `sweepRan` 输入必须来自 `parseSweepOutcome`（`orphanSweep.ts`，纯函数可单测）——**严禁**只看「stdout 能否解析成数字」：`spawnSync` 在 ENOENT / 超时 / 非零退出时都给出空 stdout，经 `?? '0'` 兜底会误判为「清扫成功」；空 stdout、`status !== 0`、`res.error`、以及 CIM 非终止失败（stdout 为 `0` 但 stderr 非空）一律判 `ran:false`。`PS_SCRIPT` 内 `taskkill` 必须带 `2>$null`（良性竞态「目标已自行退出」的本地化错误不得污染 stderr 判据）、击杀计数必须用 `$LASTEXITCODE` 区分成功/失败（不得把「杀不掉」谎报为「已杀」）——这两条是删掉即静默回归的写法，`orphanSweep.test.ts` 直接断言脚本文本锚住。**仅**当清扫**确实跑完**（`ran === true`）且清到 0 个孤儿时才判「锁被活实例持有」直接退出、不再 relaunch（实测 6/6 次 relaunch 都是该场景且全部无效，只会多广播一次并让用户白等 ~10s）；清扫**没能执行**时必须保留 relaunch 这条自救路径，否则会「双击无窗口、永不启动」。已知残余：若锁被 `orphanSweep` 模式外/无权限读取命令行/父 PID 被复用的进程持有，仍会 `ran:true,killed:0` 而判 exit（此时旧逻辑的 relaunch 同样自救不了，最终结果一致）。窗口前台激活（`showMainWindow`）保持独立调用不去重。

---

## 5. 验证与回归测试

1. **类型检查验证**：`npm run typecheck`（Node / Web / Mobile 三配置 + `hooks-guard` / `check-reuse` / `ui-guard`）全部零错误通过。
2. **单元测试**：
   - 新建 `src/main/externalFolderGate.test.ts`（28 例）—— 含用实测现场时间戳做的**时序重放锚点**（4 次广播只投递第 1 次）、旧判据失效点固化（12.64s 击穿 10s 窗）、`swept` 抑制不污染状态、冷启动与 `second-instance` 交错、来源标记 wire 形状、以及 `decideLockFailureAction` 的四种输入组合与「绝不出现无限 relaunch 链」断言；
   - 新建 `src/main/orphanSweep.test.ts`（14 例）—— 固化 ENOENT / 超时 / 非零退出 / 空 stdout / stderr 非空（CIM 非终止失败）/ 脏首行等失败形态均判 `ran:false`，并直接断言 `PS_SCRIPT` 含 `2>$null` 与 `$LASTEXITCODE`（防「删掉即静默回归」）。
3. **脚本行为实测**：以只读同构脚本实跑 `powershell -NoProfile -NonInteractive -Command <同构脚本>`，确认健康路径 `status:0` / `stdout:"0"` / **stderr 为空**（证明 stderr 判据不会在正常机器上造成假失败）；另实测 `taskkill` 对已消失 PID 会写 stderr、加 `2>$null` 后被正确抑制；`$LASTEXITCODE` 分支实测成功/失败分别落入 `killed` / `failed`。
4. **回归面**：全量 `vitest` 5950 例通过（当时并存的引擎切换重构分支另有 17 例失败，与本项改动无交集，已隔离复跑确认）。
5. **验收待用户实测**：资源管理器右键目录 → 建好会话并正常使用，期望界面**不再**被拉回该目录的新建对话页。
6. **2026-10-14 追加（目标目录判据归属 · 契约 400）**：新建 `src/main/externalFolderTarget.ts` + 同名用例（18 例，覆盖「开发态 electron 命令行取末位」「目标在 appPath 之前靠排除自身路径」「`.` / `D:\app\.` 归一化」「只认目录」「Windows 大小写口径」「多目录取末位」「相对路径按注入 cwd」「打包版 argv」「三态求解（载荷/null/缺失）」「载荷校验：不存在/相对/文件一律丢弃」）；`src/main/externalFolderGate.test.ts` 扩到 33 例（新增 `csExternalFolderTarget` 的 wire 形状、`undefined` 与 `null` 的语义分野、去重键剥尾分隔符）；`src/main/platform/contextMenu/win32Exe.test.ts`（10 例：发布版优先 / 无产物退回 / 半成品拒用 / 候选取 mtime 最新 / 探针抛错不炸 / 平台无关路径数学）；`src/main/platform/contextMenu.reg.test.ts` 扩到 19 例（新增 enable→查询 round-trip 与漂移判据的 exe+参数比对）。**变异自检 11 处**逐条「改坏必红 → 还原复绿」，见 §3.6。

---

> [← 返回总览](../index.md)
