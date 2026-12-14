# 4.13 打包与分发

## 构建产物（两种分发形态）

- `npm run dist` 一次输出两种 Windows x64 产物：
  - **NSIS 安装包**：`dist/CyberSlots-<version>-win-x64-setup.exe`
  - **免安装硬盘版（绿色版）**：`dist/CyberSlots-<version>-win-x64-portable.zip`
- 常用命令：
  - `npm run dist` / `npm run dist:win`：默认同时产出安装包 + 免安装 zip
  - `npm run dist:installer`：只产出 NSIS 安装包
  - `npm run dist:portable`：只产出免安装 zip
  - `npm run pack:dir`：只产出 `dist/win-unpacked`（开发自测）
- 构建入口统一为 `scripts/dist.mjs`：
  - 跨平台调用 electron-vite + electron-builder，不依赖 cmd 的 `set` 语法
  - 自动设置 `NO_PROXY=*` 与 electron-builder 二进制镜像环境变量
  - 检测到本地 `node_modules/electron/dist/electron.exe` 时直接用本地 Electron 目录打包，省去约 115MB 的 Electron zip 下载；Linux/macOS 交叉打 Windows 包时仍走镜像下载
  - **打包前检查闸口分两档**（2026-09-29）：
    - **通用档**（每个 dist 入口都跑）：`npm run typecheck`（类型 + AST 守卫）+ `test/packGate.smoke.test.ts`（测试基建自检，秒级）
    - **全量档**（`npm test`，~640 文件 / 12 分钟）：默认**只**在发布态入口（`dist` / `dist:win` / `dist:installer` / `dist:portable`）跑；`pack:dir` 是开发自测产物，默认免全量，要跑加 `--full-test`
    - 分档理由：全量里有一批**负载敏感**用例（真 git 子进程 / 墙钟性能断言）在 8 核满载下会假红，把「打包失败」与「代码有问题」搅成同一信号；`pack:dir` 反馈因此回到秒级
    - **单测超时口径**（2026-09-29 同步）：全局 `testTimeout` 提到 60s，显式超时一律 ≥60s。真 git/文件系统子进程在 ~650 文件并发下会被 I/O 争用顶到 20s 以上（实测 `changeTracker` 10 条用例精确卡在 20.0s/30.0s 超时线），超时提升只消除假红、不削弱断言
    - 紧急跳过：`--skip-checks`（或 `DIST_SKIP_CHECKS=1`），跳过即视为未验证产物
  - **测试基建自检不可省**（`test/packGate.smoke.test.ts`）：`createRoot` 挂载后清空 `document.body` 却不 `unmount()` 会让 vitest 记 unhandled error —— **用例全绿也把退出码打成 1**，`pack:dir` 每次必挂（2026-09-29 `Composer.goalRounds` 事故）。该自检用全仓文件扫描把它固化为可证伪的不变量

## electron-builder 配置要点

- `win.target`：`[nsis, zip]`，仅 `x64`
- `win.artifactName`：`${productName}-${version}-win-${arch}-portable.${ext}`（zip）
- `nsis.artifactName`：`${productName}-${version}-win-${arch}-setup.${ext}`（安装包）
- NSIS 安装包配置：
  - 引导式安装（`oneClick: false`），可选当前用户 / 所有用户
  - 允许修改安装目录
  - 创建桌面快捷方式与开始菜单快捷方式
  - 中英双语安装器（`zh_CN` / `en_US`）
- `signAndEditExecutable: false` + `forceCodeSigning: false`：当前不签名，规避 winCodeSign 相关联网/权限问题（但会导致 electron-builder 原生跳过 exe PE 元数据改写，由 `afterPack` 自主补齐）
- `afterPack: scripts/after-pack.cjs`：用 resedit 与 pe-library 离线向 `CyberSlots.exe` 一次性注入品牌多尺寸图标与 PE 品牌版本资源（FileDescription / ProductName / CompanyName / 版权 / 数值版本号）
- `asarUnpack: **/@lydell/node-pty*/**`：内嵌终端原生 `.node` 必须解包才能 dlopen
- `extraResources`：三端共用项（`icon.png` / `slotbot` / `notify-popup` / `relay-server` / `relay-server/mobile`）只在 `electron-builder-base.yml` 维护；平台专有侧车下沉到各自配置（Windows `computer-sidecar` 的 `.cs` / `sidecar.exe` / 指纹 + `notify-sidecar` + `icon.ico`，Linux 仅 `DesktopSidecar.py`，macOS 仅 `DesktopSidecar.js`，见下节）；`publish: null` 显式阻断 `app-update.yml` 死配置

## PE 品牌版本资源离线注入（2026-09-17）

- **背景与根因**：Windows 任务管理器中的主进程名、任务栏固定图标右键菜单标题、UAC/防火墙提示与文件属性对话框直接读取可执行文件的 PE 版本资源（Version Information Resource：`FileDescription` 与 `ProductName`），与 `package.json` 的 `productName`、`app.setName()` 或 `app.setAppUserModelId()` 无关。为规避网络环境受限与 winCodeSign 权限故障，打包配置声明了 `signAndEditExecutable: false`，导致 electron-builder 内部内置的 rcedit 元数据改写步骤被整块跳过；若 afterPack 钩子仅提取并替换图标，最终产物 exe 将永久携带 `node_modules/electron/dist/electron.exe` 的原版元信息，在任务管理器与任务栏固定项中均显示为通用「Electron」。
- **实现细节（`scripts/after-pack.cjs`）**：
  - **元数据智能推导（`brandMeta`）**：自动提取 electron-builder 上下文中的 `appInfo`，兜底回退 `package.json` 的 `productName`、`version`、`author` 与 `copyright`；exe 路径基于 `productFilename` 动态计算，不再硬编码。
  - **四段数值版本号转换（`numericVersion`）**：将语义化版本号转换为 Windows PE `VS_FIXEDFILEINFO` 要求的四段 `0–65535` 整数格式（如 `0.1.0.0`）。
  - **字符串表改写（`applyBrandVersionInfo`）**：通过 `ResEdit.Resource.VersionInfo.fromEntries` 解析既有版本资源，在保留原有语言 ID 的基础上覆盖 `CompanyName`、`FileDescription`（`CyberSlots`）、`FileVersion`、`InternalName`（`CyberSlots.exe`）、`LegalCopyright`、`OriginalFilename`（`CyberSlots.exe`）、`ProductName`（`CyberSlots`）与 `ProductVersion`，并调用 `setFileVersion` / `setProductVersion` 同步固定版本号。
  - **单次原子改写与重试（`patchExe` / `replaceWithRetry`）**：多尺寸图标（16/32/48/256 PNG）与版本资源在内存中同一份 `NtExecutableResource` 完成注入后一次性写入临时文件，并通过带退避重试的文件替换逻辑覆盖目标 exe，完整保留原有的 asar integrity 签名等其它 PE 资源。
  - **独立打补丁通道**：支持直接通过命令行运行 `node scripts/after-pack.cjs <exe-path> [icon-png]`，无需全量重打即可对既有 `dist/win-unpacked/CyberSlots.exe` 就地注入品牌元数据。
## 数据目录

- 默认数据目录：`%APPDATA%\CyberSlots`
- 支持通过 exe 同级 `data-path.json` 指针文件自定义数据目录；免安装版如需“随身数据”，可在解压目录放置 `data-path.json`（`{ "dataDir": "绝对路径" }`），或使用设置页的“数据目录”切换/迁移
- 安装版同样可用该指针文件，但默认落 `%APPDATA%`，避免 Program Files 写权限问题
- **打包后恢复 exe 旁权威指针（`restoreDataPathPointer`，2026-09-29）**：electron-builder 每次打包都会 `emptyDir(appOutDir)` 清空 `win-unpacked`，连用户/程序写在 exe 旁的 `data-path.json` 一并抹掉；此后启动只能穿透读默认目录里的兜底指引，而兜底一旦被隔离运行指向临时目录，「重建后数据目录跑到别处」就会复现。故 `scripts/dist.mjs` 在 electron-builder 之后、产物校验之前从 `%APPDATA%\CyberSlots\data-path.json` 把权威指针补回 `dist/win-unpacked/`（产物 zip/安装包已在上一阶段生成，不会带上本机专属指针）；来源指向临时目录判为污染跳过，失败仅告警不阻断打包。
- **隔离运行让位开关（`CS_USER_DATA_DIR` / `--user-data-dir`）**：主进程 `resolveUserDataDir` 认这两个开关为「本次运行别碰真实数据目录」，优先级最高且**跳过全局兜底锚点同步**；细节见 [4.10 设置](04-10-settings.md) 数据目录节。

## 打包产物完整性的两道闸口（2026-10-02 · 契约 340）

**背景与根因（功能设计遗漏）**：`electron-builder` 打包 `--dir` 时先 `emptyDir(appOutDir)` **删空** `dist/win-unpacked`，再 `copyDir` 拷 Electron 运行时。若此刻目录里还有被占用的文件（最典型：**应用自身正从该目录运行**，或它拉起的引擎 / MCP 子进程仍持有 `CyberSlots.exe`），`copyDir` 会在第一个 `unlink` 上抛 `EBUSY: resource busy or locked` 而中止 —— 结果是**被掏空但没重建**的目录：exe 与 DLL 因被占用而幸存，`resources.pak` / `locales/*.pak` / `resources/app.asar.unpacked/` 等全没了。更隐蔽的是进程**照常运行**（已打开句柄在 Windows 上依然有效），掩盖了产物已废的事实。

**当时的两处防线缺口**：

1. **闸口位置错了**：唯一的事后闸口 `verifyArtifact()` 排在 `electron-builder` **之后**，中途抛出就整段跳过，残骸因此无人拦截。
2. **判据漏了致命项**：`REQUIRED_RUNTIME_FILES` 只列运行时文件，**没有 `resources/app.asar.unpacked/`**。而 `out/main/index.js` 顶层 `import * as pty from "@lydell/node-pty"` 是**急切**导入，asar 头里该条目被标为 unpacked，解析走实体路径 —— 目录缺失时 Electron 抛 `ENOENT ... app.asar.unpacked/node_modules/@lydell/node-pty/package.json`，主进程在 `app ready` **之前**就死，只弹一个「A JavaScript error occurred in the main process」模态框（无窗口、无托盘、无中继）。缺 pak 只是降级噪声，**缺 unpacked 才是致命**。

**落地实现（`scripts/dist.mjs`）**：

- **前置闸口 `assertOutputDirFree()`**：在破坏性步骤（`electron-builder`）**之前**探测目标目录占用，占用即阻断并列出被占文件与修复指引（提示先完全退出本程序，或改用 `--config.directories.output=<其他目录>` 打包）。探测手段用 `renameSync`（同目录改名再改回）而**不是** `open` —— Windows 上被内存映射的文件 `open('r')` / `open('r+')` 都会**成功**，只有改名/删除才报 `EBUSY`，与 electron-builder 的 `unlink` 失败口径一致（实测：`icudtl.dat` 被占用时 `open` 均 OK、`rename` EBUSY）。
- **事后闸口判据补全**：新增 `REQUIRED_UNPACKED_ENTRIES`（`@lydell/node-pty` 的 `package.json` 与 `node-pty-win32-x64/conpty.node`），并入 `verifyArtifact()` 的 `missing` 列表，缺则阻断并提示「多半是上一次打包被中断留下的半拷贝目录」。
- **`scripts/ensure-electron.mjs` 加严 `isReady()`**：原判据只验「`dist/version` 匹配 + `path.txt` 匹配 + 可执行文件存在」，半截解压（exe 在、paks 缺）会被判「已就绪」并喂给 electron-builder 打进产物。现加验 `REQUIRED_RUNTIME_RESOURCES`（`resources.pak` / `chrome_100_percent.pak` / `snapshot_blob.bin` / `icudtl.dat`），并对 `dist/version` 与 `path.txt` 读值 `.trim()`（防镜像/编辑器引入尾随换行导致幂等性失效、每次白下约 115MB）。
- **刻意不纳入判据**：`version` 与 `LICENSES.chromium.html` —— builder 的 `cleanupAfterUnpack` 会**有意**删除或改名它们，任何 `--dir` 产物都没有，不是缺失。

**验证**：抽仓库内**真实现**（非另抄副本）在隔离目录跑 A/B —— 占用态阻断并列出 `icudtl.dat (EBUSY)` / `v8_context_snapshot.bin (EBUSY)` / `resources/app.asar (EBUSY)`，空闲态放行；`verifyArtifact` 对「缺 `app.asar.unpacked`」的复刻目录阻断、对完整目录放行；`node scripts/ensure-electron.mjs` 在完好运行时下秒退且零网络（exit 0）。另用隔离副本实测坐实致命性：精确复刻被掏空目录启动 → 必弹 `Error: ENOENT ... node-pty/package.json`；补回 `app.asar.unpacked` → 正常启动。

> ⚠ 该修复只保证「下次不会再这样坏」，**不能修复已经损坏的产物** —— 残骸需重新打包。

## 桌面-only 构建剖面（2026-10-31）

**背景与根因（工程能力遗漏）**：fork 本项目的人希望低成本剔除移动端，但构建链此前只有单一全量档 —— `npm run typecheck` 固定串联 `typecheck:mobile`（读 `mobile/tsconfig.json`）；`scripts/dist.mjs` 无条件执行 `ensureMobileDist()`（构建移动端 PWA 到 `mobile/dist`）与 `ensureRelayDeps()`（安装 `resources/relay-server` 依赖）；`electron-builder.yml` 固定把 `mobile/dist` 与 `resources/relay-server` 打进 `extraResources`。只想打桌面版时没有任何可跳过的入口。

**实现**：

- **profile 解析单一真源（`scripts/pack-target.mjs`）** —— 新增 `resolveProfile(argv)`，同时接受 `--profile=desktop-only`（npm script 等号形式）与 `--profile desktop-only`（命令行空格形式），缺省/空值回落 `full`；只认空格形式会让等号写法静默退回 full，故两种形态都必须支持。
- **dist 按档位跳过移动端步骤（`scripts/dist.mjs`）** —— `PROFILE === 'desktop-only'` 时跳过 `ensureMobileDist()` 与 `ensureRelayDeps()`，并打印 `[dist] Desktop-only profile: skipping ...` 显式日志；`TARGET_ARGS` 剔除 `--profile` 及其取值，避免 profile 参数被误判成发布态入口而触发全量测试。full 档（缺省）行为逐字不变。
- **新入口（`package.json`）** —— `npm run typecheck:desktop`（只跑 `tsconfig.node.json` + `tsconfig.web.json`，不含 mobile）；`npm run pack:dir:desktop`（`node scripts/dist.mjs --dir --profile=desktop-only`）。
- **接线守卫（`test/packTarget.test.ts`）** —— 锁住 profile 解析五种 argv（缺省 / `--dir` / 空格形式 / 等号形式 / 空值）、`dist.mjs` 必须消费共享 `resolveProfile`（禁止第二份 argv 解析）、`pack:dir:desktop` 必须经由 `scripts/dist.mjs` 且带 `--profile=desktop-only`。

**边界（勿误读）**：本档位只跳过「移动端构建 + 中继依赖安装」，**不改变打包资源清单**。`electron-builder.yml` 仍固定引用 `mobile/dist` 与 `resources/relay-server`，因此干净树（缺少 `mobile/dist`）执行 `pack:dir:desktop` 仍会因 `extraResources` 资源缺失而失败；「删除 `mobile/` 源码后无需改核心代码即可构建」的物理剪枝证明、主进程 remote 代码剔除均尚未建立。

**验证**：`npx vitest run test/packTarget.test.ts` 11/11 全绿（含新增 2 组）；`npm run typecheck:desktop` 双配置零报错；`resolveProfile` 手工定向 5/5。按契约 417 未跑全量。**待用户实测**：在已有 `mobile/dist` 的开发机上执行 `npm run pack:dir:desktop`，应看到两行 `Desktop-only profile: skipping ...` 日志并完成打包。

## CLI 参数 fail-closed 与 `--check` 只探测（2026-11-27 · 契约 702/703）

**背景与判据（CLI 契约设计遗漏）**：`scripts/dist.mjs` 此前只解析白名单开关 —— 认得的一一生效，**认得之外的参数一律静默忽略**并直接进入完整打包。于是「只想看看产物目录被谁占着」的维护者把参数写错一个（如 `node scripts/dist.mjs --dir --check`，而 `--check` 当时只存在于 `scripts/lock-guard.mjs`），就会启动一次完整打包，甚至与另一路 `npm run pack:dir` 并发 `emptyDir` 同一个 `dist/win-unpacked`。同目录的 `scripts/pack-target.mjs` 早已对**平台旗标** fail-closed（未登记平台 / 旗标冲突直接抛错，注释写明「不得静默按 Windows 打」），但这份严格性没有覆盖普通开关，也从未提供「只探测、不打包」的正式入口。

**实现**：

- **参数白名单单一真源（`scripts/pack-target.mjs`）** —— 导出 `PLATFORM_FLAG_LIST`（全部可识别平台旗标）与 `VALID_PROFILES`（`full` / `desktop-only`），供入口校验共用，不在 `dist.mjs` 写第二份清单。
- **`parseDistArgs(argv, env)`（`scripts/dist.mjs`）** —— fail-closed：①未登记开关（含 `--publish` 这类只由脚本内部拼给 electron-builder 的参数）与**多余位置参数**（裸 `build` / `desktop-only`）→ `DistUsageError`；②`--profile` 缺值 / 空值 / 非法值（空格与等号两种写法同等校验）；③冲突组合：`--dir` × `--installer`/`--portable`/`--target=*`、`--check` × `--skip-lock-gate`；④平台合法性与旗标冲突仍委托 `resolvePackTarget`。`main()` 捕获 `DistUsageError` → 打印 `未知参数：<arg>` + `DIST_USAGE` 并以**退出码 2** 结束（区别于打包失败的 1），`--help` / `-h` 打印用法后 0 退出。
- **`--check` 只探测模式** —— 跑完**首道**输出目录占用闸口（`assertOutputDirFree`）即打印 `[dist] 占用探测通过（<平台>，目录 …）` 并返回：不跑 typecheck、不构建移动端、不碰 `electron-builder`，也就不可能掏空产物目录。
- **告警档可见性（`formatDoneLine`）** —— `pack:dir` 的告警档（`PACK_DIR_BLOCKING_WEB_SEGMENTS` 之外的静态守卫）失败时，done 行变成 `[dist] done（注意：N 项告警档未通过）`，不再让「有告警」与「全绿」在日志末尾看起来一样（这也是一道门禁能在失败态潜伏多日的原因之一）。
- **可测试性** —— 入口改为 `isDirectExecution(import.meta.url)` 守卫，`parseDistArgs` / `formatDoneLine` / `DistUsageError` 可直接 import 断言，不需要真跑打包。

**验证**：`node scripts/dist.mjs --dir --check` → `占用探测通过` 秒退 exit 0（未触发任何构建）；`node scripts/dist.mjs --dir --bogus` → `未知参数：--bogus` + 用法、exit 2；`npx vitest run test/packTarget.test.ts test/pricingCheck.script.test.ts` → 2 文件 / 23 例全绿（含真 CLI `spawnSync` 断言退出码 2、17 组非法 argv 全抛 `DistUsageError`）；`npm run typecheck:node|web|tests` 通过。按契约 417 **未跑全量**；Windows 真机上的探测与报错文案**待用户实测**。

**行为口诀**：**「打包入口的每个开关都得登记 —— 只想探测就 `--check`，打错参数直接退出码 2，绝不闷头开打包」**。

## macOS 单架构发布闭环与运行期依赖守卫（2026-12-06 · 契约 775）

**背景（功能设计遗漏）**：macOS 1.0.2 的 x64 `.dmg` 里打进了 **arm64** 的 `@lydell/node-pty-darwin-arm64`、没有 `darwin-x64`（x64 Electron `dlopen` 报 `incompatible architecture`），且 ACP SDK 的非可选 peer 依赖 `zod` 留在 `devDependencies`（`app.asar` 里 0 个 zod 文件）。根因是「一次构建 = 一个架构 × 一份运行期依赖」从未闭环：**架构选择**由 electron-builder 在「有架构旗标但无目标类型」时回落 yml 的 `arch: [arm64, x64]`，**校验架构**由 `resolveEffectiveArchs` 另行推断，**上传产物**又 `--clobber` 整个 `dist/*.dmg|zip` —— 三处各自算，后完赛的 arm64 job 覆盖了官方 x64 资产。

- **打包参数**：`buildElectronBuilderArgs`（导出供单测）在 darwin 非 `--dir`、未给目标且带架构旗标时补齐 `dmg zip`，builder 只打目标架构；`resolveEffectiveArchs` 与之同源（`--dir` / `--target=zip|dmg` 无架构旗标 = 宿主单架构，完整发布态仍双架构）。
- **产物校验**：`unexpectedNativeUnpackedEntriesIn` 按 `nativeUnpackedEntriesByArch` 的**非目标架构**候选（hoisted / nested 两种落位）扫产物，命中即「混入异架构原生包」阻断。
- **发布闸口**：`release.yml` 禁止产出异架构 `.dmg`/`.zip`；ZIP（`ditto -xk`）与 DMG（挂载）内主程序、`pty.node`、`spawn-helper` 逐个 `lipo -archs` 断言；`Stage assets` 只上传 `CyberSlots-*-mac-${ARCH}.{dmg,zip}`；asar 检查改**逐入口**断言 `/node_modules/zod/index.js` 与 `/node_modules/zod/v4/index.js`。
- **依赖守卫（`test/packTarget.test.ts`）**：`dependencies` 递归校验**非可选 peerDependencies**（依赖包 `package.json` 解析不到也记失败，node_modules 不完整不再静默通过）；AST 扫描根从 `src/main` / `src/preload` 扩到 `src/shared` 的运行期 value import。

**验证**：`npx vitest run test/packTarget.test.ts` 覆盖真实 electron-builder 参数归一化矩阵（`--mac`、`--x64` / `--arm64`、`--target=zip|dmg`、`--dir`）、异架构 pty 阻断、传递 peer 与 AST 依赖守卫；详见 [4.373](04-373-macos-1-0-2-packaging-and-desktop-defect-closure.md)。

**行为口诀**：**「一次构建只能说一个架构 —— builder 参数、产物校验、发布上传必须同源」**；**「运行期依赖不是 import 清单 —— 传递 peerDependencies 与共享模块消费面同样是产物的一部分」**。

## macOS 降级发布 ad-hoc 重签与平台侧车分包（2026-12-14 · 契约 808）

**背景（功能设计遗漏）**：GitHub 上的 mac 安装包逐项核验后发现三处打包链路从未规划到的面 —— ① 发布链路只有「配齐 5 项 Apple Secrets 的签名 + 公证」与「一项不配就整包未签名」两态，**降级态的自洽签名从未规划**：`CSC_IDENTITY_AUTO_DISCOVERY: 'false'` 下 x64 产物 Mach-O 全无 `LC_CODE_SIGNATURE`、arm64 只残留 Electron 上游 ad-hoc 签名，而 `electron-builder` 已改名二进制并改写 `Info.plist` ⇒ bundle 封条缺失 / 失配，带 quarantine 打开易报「已损坏」而非普通未公证提示；② 打包资源只按「侧车整目录随包」规划，`resources/computer-sidecar` 的三平台源码（`.cs` / `.py` / `.js`）与 Windows 专用 `notify-sidecar` 被一并打进 mac / linux 包；③ `publish` 从未显式关闭，`electron-builder` 会从 `package.json.repository` 推断 GitHub publisher 并写出无人读取的 `Resources/app-update.yml`（内置更新直连 GitHub Releases API，无 `electron-updater` 依赖）。

- **降级态自洽签名（新增 `scripts/after-pack-mac.cjs`，挂在 `electron-builder-mac.yml` 的 `afterPack`）** —— 不能直接用 `mac.identity: "-"`：app-builder-lib@25.1.8 的 `macCodeSign.js` 会先跑 `security find-identity` 查钥匙串，`@electron/osx-sign` 默认附 `--timestamp`（要联网 Apple TSA）与 ad-hoc 冲突。钩子自己调 `/usr/bin/codesign`：
  - **四条件门控 `shouldRunAdHocSign`**：`process.platform === 'darwin'` + `context.electronPlatformName === 'darwin'` + `CS_MAC_ADHOC_SIGN === '1'` + `CSC_LINK` 为空；正式签名构建与本地默认打包一律 no-op（绝不干扰 Developer ID 与公证链）。
  - **由内向外四阶段排序 `collectAdHocSignTargets`**：`lstatSync` 遍历 `Contents/` 并**跳过所有符号链接**（防 `Versions/Current` 重复扫描与乱序），顺序固定为 **Mach-O 叶子（按深度降序）→ `.framework` / `.xpc` / `.appex` / `.plugin` / `.bundle` → 嵌套 Helper `.app` → 顶层 `.app`** —— `Contents/Frameworks/` 下 Framework 与 Helper 同深度，只按深度排会把 Helper 抢在 Framework 前签。
  - **Mach-O 判定 `isMachOFile`**：只认文件头魔数（Thin 32/64 大小端 + Fat 32/64），Fat 用 `1 ≤ nfat ≤ 16` 与最小切片长度排除同为 `0xcafebabe` 的 Java `.class`；`.asar` / `.icns` / `.pak` / 脚本一律不签。
  - **参数 `buildCodesignArgs`**：`--force --sign - --timestamp=none`，**禁 `--options runtime`**（无 Team ID 开 Hardened Runtime 的库校验会启动崩），仅 `kind === 'app'` 附 `resources/mac/entitlements.mac.plist`；签完立即 `codesign --verify --deep --strict --verbose=2` 硬校验，失败即阻断打包。
- **平台侧车分包（四份 `electron-builder*.yml`）** —— `electron-builder-base.yml` 的 `extraResources` 只留三端共用项（`icon.png` / `slotbot` / `notify-popup` / `relay-server` / `relay-server/mobile`）；`win.extraResources` 收 `computer-sidecar`（`DesktopSidecar.cs` / `sidecar.manifest` / `sidecar.exe` / `sidecar.dist.json` —— **指纹文件不可漏**，否则 `ComputerHost` 校验不到预编译产物、退回用户机运行时 csc 编译）+ `notify-sidecar` + `icon.ico`；`linux.extraResources` 只留 `DesktopSidecar.py`；`mac.extraResources` 只留 `DesktopSidecar.js`。三处都用 `filter` 精确到文件名。
- **死配置收口** —— `electron-builder-base.yml` 新增顶层 `publish: null`：`PublishManager.getPublishConfigs` 直接返回 `null`，既不推断 publisher、也不写 `Resources/app-update.yml` / `latest*.yml`。
- **发布闸口（`.github/workflows/release.yml`）** —— 降级步骤更名 `Build & package (ad-hoc signed, unnotarized)` 并注入 `CS_MAC_ADHOC_SIGN: '1'`（`signed + notarized` 步骤严禁带）；`Verify artifacts & signatures` 把 `codesign --verify --deep --strict --verbose=2` 移出 `MAC_SIGNED` 分支、对两态**一律强制**，并核 `Identifier=com.cyberslots.desktop`（降级态另核 `Signature=adhoc`，正式态保留 `stapler validate`）；新增产物硬断言：ZIP（`ditto -xk`）与 DMG（挂载）内均不含 `Contents/Resources/app-update.yml`、不含 `notify-sidecar`、含非空 `computer-sidecar/DesktopSidecar.js`、不含 `DesktopSidecar.cs` / `DesktopSidecar.py` / `sidecar.manifest`。

**验证**：`npx vitest run test/packTarget.test.ts test/lockGuard.test.ts test/platformArchitecture.contract.test.ts` **3 文件 / 85 例全绿**（`validateConfiguration` schema 校验三份配置；`PublishManager` 在 `publish: null` 下 `getPublishConfigs` / `getPublishConfigsForUpdateInfo` 均为 `null`；真实 `FileMatcher` 对三平台 `filter` 的命中集合互不串台；`after-pack-mac` 门控矩阵、Mach-O 魔数（含 Java `.class` / PNG / JS / 空文件反例）、四阶段签名序与 `--verify` 失败必须抛出）；`npm run test:platform` **60 文件 / 1157 例通过、2 例按平台跳过**；`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；`npm run lint` 91 ≤ 基线 105；`lock-guard --selftest` / `verify:artifacts` / 5 份 YAML 解析 / `git diff --check` 全通过。按契约 417 **未跑全量**。

**待实测**：macOS CI（`macos-latest`）在无 Apple Secrets 时重跑 Release —— 两架构 `.dmg` / `.zip` 内 `codesign --verify --deep --strict --verbose=2` 通过、`codesign -dv` 显示 `Signature=adhoc`；真机挂载 `.dmg` 拖入 `/Applications` 后不再报「已损坏」（仍有未公证提示，经系统设置放行或去 quarantine 后正常启动）。**能力边界**：ad-hoc 重签只解决 bundle 签名自洽，免 Gatekeeper 与跨版本覆盖升级保留 TCC 授权仍需配齐 5 项 Apple Secrets（`CSC_LINK` / `CSC_KEY_PASSWORD` / `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID`）。

**行为口诀**：**「未签名不等于不签名 —— 降级态也要自洽封条」**；**「平台专有资源只进自己那个平台的包，`publish` 显式关掉才不会有死配置」**。

## Vite 构建工具链演进路线与升级补丁

有关 Vite 5 EOL 评估、Vite 7 升级全链路验证、Vitest 4 仿真时钟守卫与 A/B 性能基准，详见专篇 [4.318 Vite 工具链演进评估与升级路线](04-318-vite-toolchain-evolution-evaluation-and-upgrade-path.md)。

> [← 返回总览](../index.md)
