# 外部目标目录判据归属：为什么广播要自己带目标，而不是让首实例解析 argv

## 背景

用户报障（2026-10-14，Windows）：在 `D:\projects\scanner` 右键「通过 CyberSlots 打开」，
应用打开的是 `D:\demo\cyberslots`；新建会话预选目标与随后创建的会话 `cwd` 全是后者，
当天日志里**根本没有** `scanner` 出现过（没有任何报错）。

根因链（用户提供的日志 + 代码核对）：

1. 注册表里的命令是**开发态**形态：`"…\electron.exe" "D:\demo\cyberslots" "%1"`。
   右键 `scanner` 的真实 argv 因此是 `[electron.exe, D:\demo\cyberslots, D:\projects\scanner]`
   —— **第一个位置参数是 Electron 的 appPath，目标目录在最后一个**。
2. 持有单实例锁的是打包版 `CyberSlots.exe`；开发态 Electron 拿不到锁，把 argv 广播给首实例。
3. 首实例用「从 `argv[1]` 起取**第一个存在**的目录」解析，于是选中了 appPath。
   旧实现只在 `!app.isPackaged` 时跳过 appPath —— 而**解析发生在打包版里**，它跳过不了
   开发态的 appPath，两边对「哪个参数是 appPath」的认知天然不同。

**约束**：（a）右键菜单必须打开用户真正选中的目录；（b）开发态与打包版可能**同时存在**
且互为「广播方/首实例」，判据不能假设两边是同一份程序；（c）出错时宁可不投递，也不能
投递错目录（错目录会连带把新建会话的 `cwd` 写错）；（d）开发态不能把菜单写坏（指向
不存在的 exe = 点了完全没反应，比错目录更难排查）。

## Alternatives considered

### 1. 只修「跳过 appPath」的条件（把 `!app.isPackaged` 去掉，恒跳过 `app.getAppPath()`）

最小改动，但**不成立**：首实例是打包版，它的 `app.getAppPath()` 是**自己的**（asar 路径），
与 argv 里那个**开发态** appPath 无关 —— 换句话说，这个判据在真正出问题的那个进程里
根本拿不到要跳过的那个值。而且它只治「第一个位置参数是 appPath」这一种形态，任何
「目标在前、appPath 在后」的启动器写法都会再次误判。

### 2. 改「取最后一个存在的目录」

正向有效（`%1` / `%V` / `%F` 都由启动器追加在命令行尾部，Electron 追加的开关是 `-` 开头
会被跳过），但它仍是**猜测**：无法区分「末位目录是用户目标」与「末位目录是某个无关
参数」。只靠它，一旦启动器把 appPath 放到最后就会重新出错。

### 3. 让首实例把两边的 appPath 都排除（把自己的 + 环境变量里开发态的）

需要首实例知道**广播方**的 appPath。它无从知道：广播方是另一份程序、另一份 argv 语义。
更糟的是会造成「用户右键的目录恰是开发目录时静默失效」（用户确实可能想打开源码目录）——
**误抑制比误投递更难察觉**。

### 4. 在 `additionalData` 里只继续传来源标记，目标仍由首实例解析

即「维持现状 + 改解析方向」。这没能修掉本 bug 的**机理**（两边认知不同），只是把
「必然错」降级成「通常对」——下一次任何一侧的 argv 语义变化都会复现。

## 结论

**目标目录的判据跑在「产生 argv 的那个进程」里，结果随载荷交给首实例。**

- 第二实例在 `requestSingleInstanceLock` **之前**解析自己的 argv，把结果放进
  `additionalData`（`csExternalFolderTarget`）；首实例**优先采用**该字段，只在字段
  **缺失**（未升级的老版本广播方）时才退回本地解析。`null`（解析过、确实没有目标）与
  `undefined`（老版本没这个字段）严格区分：前者不投递，避免退回解析又选错。
- 解析判据本身（`externalFolderTarget.ts`）仍保留「跳过本应用自身路径」兜底，并**从末位
  往前扫**取首个有效目录 —— 两层独立，任一层单独成立都不至于错。
- Windows 注册命令改为优先指向**已构建的发布版** `CyberSlots.exe`：那形态的 argv 里
  根本不会多出 appPath，从源头消灭本类问题的一半成因。没有构建产物时退回开发态命令
  并记 `warn`（不把菜单指向不存在的 exe）。

顺带修掉一个**同源的静默失效**：注册状态漂移判据原先写的是「命令字符串是否包含当前
`process.execPath`」。开发态 execPath 是 `electron.exe`、正确目标是 `CyberSlots.exe`，
包含式判据会把这条真失配判成一致 → **启动自愈永远不纠正坏条目**。现在比对「注册命令里
解析出的 exe 路径」与期望目标（纯函数 `win32CommandDrifted`，平台口径可注入，Windows CI
与 Linux 本地都能验）。

可观察影响：右键任意目录都打开该目录；打包版自愈会主动重写开发态坏条目；开发态启动
自己时会记一条 target drift 日志（`registeredCommand` / `expectedExe` / `expectedArgs`）便于定位。

## 评审补记（同日，对抗式子代理评审后修订）

评审抓到三处**我自己写进去的**问题，均已修并各有「删掉即转红」的实证：

1. **blocker：写入侧把字段码当 appPath 传**（写出 `"CyberSlots.exe" "%1" "%1"`）。根因是我
   把 appPath 复用 `args[0]` 表达，而打包版下 `args[0]` 正是字段码 —— 于是**主发布路径**
   写出畸形命令，判据又永远判它漂移（设置页黄标消不掉、每次启动重写 9 个注册表值）。
   现改为显式 `appPath?: string` 字段，语义分列后这类错写在类型上就不自然；并补上评审
   要求的 **enable→查询 round-trip 用例**（把真正写入 `/d` 的值喂回查询，断言已对齐 +
   二次自愈零写入）—— 旧用例只数 `add` 次数，根本看不见「写了什么」。
2. **major：发布版产物只判 `existsSync`，半成品会被选中**。electron-builder 先 `emptyDir`
   再 `copyDir`，中途被 kill 会留下「exe 在、运行时缺一半」，指向它等于右键完全没反应。
   现复用 `scripts/dist.mjs` 的必需文件清单（含 `resources/app.asar`）做完整性校验，并在
   多个候选中取 **mtime 最新** 的那份（避免长期启动一份早于本次修复的旧构建）。
3. **minor：候选里的 `<exe 目录>/CyberSlots.exe` 是死路**（打包版走短路；开发态下那是
   `node_modules\electron\dist\CyberSlots.exe`，本仓任何流程都不产出它），已删除。

另外顺手收口了评审指出的 `currentPath` 双源矛盾：现在由 `ContextMenuBackendStatus.currentPath`
**后端自报**、门面优先采用 —— 否则 Windows 开发态会出现 `pathMismatch:false` 却
`currentPath` 指向 electron.exe、`registeredPath` 指向 CyberSlots.exe 的自相矛盾状态。

### 知情未做（评审判为 minor，附理由）

**三处键位只查了 `Directory`**（pre-existing）：若清理软件只删掉 `Directory\Background` 键，
状态仍显示健康、自愈不重写，空白处菜单会永久缺失。修法需要查全 3 个键，会把契约 301 里
「退出码 1 只查 1 次 / 查询失败重试一次」的**精确查询次数**断言整体改口径（三态分流逐键聚合），
以及把 `ctx.calls = []` 的清账语义从「每次调用一条」改成「每次三条」—— 属独立改动，
不该混进本次缺陷修复。故**留待后续**，记录在此以免遗忘。

## 第二份评审补记（目标解析侧）

评审 A 确认主方向成立（并引 Electron 官方文档「second-instance 的 argv 顺序可能变、可能被
追加参数，需要原样参数请用 additionalData」作依据），另指出 4 处已修：

1. **核心分支零覆盖**（评审判 minor，我判 major）：`fromPayload === undefined ? argv : fromPayload`
   与「`null` 不投递」原先埋在 `index.ts` 里 —— 把 `!==` 手滑成 `!`、或删掉 `null` 分支，
   **全套用例仍全绿**而线上退回「首实例自解析 argv 选错目录」。现抽成纯函数
   `resolveSecondInstanceFolder`（三态 + 来源标注）并逐条钉死；其中①故意在 argv 里放一个
   更早存在的目录，用来证明「载荷带字符串时不退回解析 argv」。
2. **载荷字符串被无条件信任**：目录可能在广播与处理之间被删，或广播方是异常启动器发来
   相对/文件路径 → 渲染层拿到不存在的 `cwd`（旧的 argv 兜底至少还过 `existsSync`）。
   现加 `validateExternalTarget`（须**绝对路径** + 存在 + 是目录；探针抛错按不通过），
   不通过一律不投递。
3. **`folder` 默认参数把「漏传」说成「明确无目标」**：`externalFolderLockPayload(source)` 漏传
   folder 会被读成 `null` → 首实例不再回退 argv、真实打开被静默吞掉。现改为可选参数：
   `undefined` **不写该键**（与显式 `null` 语义分开，各有用例）。
4. **去重键不剥尾分隔符**：`path.win32.resolve` 对根保留尾分隔符（实测 UNC `\\server\share\`
   原样保留）→ 同一目标两个 key → 二次投递（契约 174 要防的方向）。现复用
   `normalizeForCompare`（小写 + 剥尾）。

另修两处 nit：`executableDir('D:\CyberSlots.exe')` 曾返回盘相对 `D:`（与盘根 `D:\` 归一化后
同键，会把**用户右键的盘根**误判为自身路径而静默不投递）；文件头「开关必在位置参数之前」
的断言与官方文档不符，已改为只依赖「`-` 前缀可排除开关」并标注该未验证前提。

**已知残留（评审标注，无 Windows 机器可证）**：注册模板 `"exe" "%1"` 下，`Drive\shell` 传的
`D:\` 若按 CommandLineToArgvW 规则被 `"…"` 吞成 `D:"`，则盘根右键会解析失败 → 聚焦但不投递
（旧实现同样失败，非本次引入）。修法需真机验证后定（候选：解析失败时对 `X:` 补 `\` 重试，
或注册层改用 `%V`）。

