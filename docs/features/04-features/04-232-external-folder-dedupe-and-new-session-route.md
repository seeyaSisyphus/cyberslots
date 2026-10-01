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

## 4. 研发与设计契约固化

本项设计规范已严格精简沉淀入根目录 `AGENTS.md`：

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

---

> [← 返回总览](../index.md)
