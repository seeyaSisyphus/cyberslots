# 4.365 macOS 桌面端首版支持（打包产物闸口 · GUI 登录 PATH 水合 · open-file 与外部目录投递 · Finder 快速操作 · LaunchAgent 自启 · 进程归属台账与孤儿清扫 · Computer Use JXA 侧车 · 红绿灯安全区与菜单）

> 2026-12-01 落地并当轮审核收口。用户诉求：**把已支持 Windows / Linux 的桌面客户端完整搬到 macOS**（安装包、引擎 CLI 可执行、系统右键打开文件夹、开机自启、Computer Use 桌面操作、红绿灯安全区），并随后要求「只读审核这批未提交改动，只报可复现问题（P0–P3）」「架构合理吗？不会以后不好维护吧」。审核结论按 P0–P3 全部回改（纯代码 bug 入 [bug-patterns](../../bug-patterns/index.md) `BP-PROC-012`），功能面缺口按本文补齐。
>
> **判据：跨平台能力新增（darwin 作为第三个宿主平台）+ 一处平台面功能设计遗漏** —— 此前所有平台叶子只按 Windows / Linux 两个宿主规划：打包目标表只有 win32 / linux，产物闸口只认 `win-unpacked` / `linux-unpacked`；GUI 应用从 Dock 启动时拿不到登录 shell 的 `PATH`（nvm / fnm / Homebrew 装的引擎 CLI 一律「未安装」）；`process.platform === 'darwin'` 的进程组杀语义（`kill(-pid)` 只对组长有效、`ps` 无 `/proc`）没有任何适配，引擎宿主退出后残留的 server 只能靠「命令行正则盲杀」；桌面操作侧车只有 C#（Windows）与 Python（Linux）。**遗漏项**：`parentWatchdog` 的身份校验只按 Linux 规划，`DshServerHost` 调用点从未传 `serverIdentity` —— macOS 上「应用硬死 → 看门狗收尾 dsh server」这条链路等于没有。
>
> 关联文档：[04-12-engine-layer.md](04-12-engine-layer.md)（引擎宿主与 CLI 解析）、[04-10-settings.md](04-10-settings.md)（开机自启 / 系统右键菜单卡片）、[04-356-browser-devtools-parity-security-hardening-and-computer-fallback.md](04-356-browser-devtools-parity-security-hardening-and-computer-fallback.md)（Computer Use 侧车与坐标空间）、[04-41-desktop-shell-chat-ux.md](04-41-desktop-shell-chat-ux.md)（菜单 / 退出编排）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目 · 契约 741。

---

## 一、打包与产物闸口：darwin 进「单一真源」表

- **打包配置**：新增 `electron-builder-mac.yml`（`extends: electron-builder-base.yml`）—— `dmg` + `zip` 双目标、`arm64` / `x64` 双架构、`hardenedRuntime` + `resources/mac/entitlements.mac.plist`、`LSMinimumSystemVersion 13.0`、`NSCamera/NSMicrophone/NSScreenCapture` 三条用途串、`CFBundleDocumentTypes` 声明 `public.folder`（Finder「用 CyberSlots 打开文件夹」）。公共配置上移到 `electron-builder-base.yml`，三个平台配置只留各自专有段。
- **`scripts/pack-target.mjs` 扩表**：`PACK_TARGETS.darwin` 给出 `configFile` / `builderFlag` / `appOutDirName`（`mac-arm64` 与 x64 的 `mac`）/ `executableRelative`（`CyberSlots.app/Contents/MacOS/CyberSlots`）/ `resourcesRelative` / `frameworkResourcesRelative` / `localesRelative`（`.lproj`）/ 双架构 `nativeUnpackedEntriesByArch`（`@lydell/node-pty-darwin-arm64|x64`）。
- **产物体检硬闸**：新增 `validateBinaryFile`（存在 + 非空 + 常规文件 + **Mach-O / FAT 头 CPU 类型匹配目标架构**，`requireMachO` 时假桩必红）与 `requiredDarwinFrameworkBinariesFor`（Electron Framework + Helper / Renderer / GPU / Plugin 五个二进制）。`scripts/dist.mjs` 的 `verifyArtifactAt` 改为逐项体检（主程序、Framework、Helper、`Info.plist`、运行时资源、asarUnpack 原生包、`.lproj`），`scripts/ensure-electron.mjs` 用同一套判据判断本机 Electron 运行时是否就绪（缺 ARM 切片会重新下载，而不是拿 x64 顶着用）。
- **`scripts/lock-guard.mjs`**：按 `resolveEffectiveArchs` 逐架构探测 `dist/mac` / `dist/mac-arm64`；**目标目录已被删也要扫进程**（macOS 允许 unlink 正在运行的二进制，旧逻辑「目录不存在 → 跳过探测」会放出幽灵实例）。
- **图标**：`scripts/gen-icon.mjs` 补齐标准 ICNS 尺寸族（`icp4/icp5/icp6/ic11/ic12/ic07/ic08/ic13/ic09/ic14/ic10`），`resources/icon.icns` 由同源 PNG 生成（`icp6` 由 64 改为规范的 48）。
- **CI / 发布**：`.github/workflows/ci.yml` 的 platform lane 加 `macos-latest`（同一份 `scripts/test-platform.mjs` 清单，清单新增 `fs/browse`、`processIdentity`、`processOwnership`、`orphanSweep`、`lanRelayReclaim`、`ComputerHost` / `ComputerService`、`chromeImport`）；`release.yml` 新增 macOS 构建矩阵与**产物自检**（`unzip -t` / `hdiutil verify` 先验容器；ZIP 用 `ditto -xk` 解包 —— `unzip` 会丢扩展属性与签名元数据；挂载后 `codesign --verify --deep --strict` + `stapler validate`；**先 `hdiutil detach` 再 `xcrun stapler staple`**，不往已挂载的镜像尾部写 ticket），并把「Release 已存在」收紧为**只允许草稿**（公开 Release 直接失败，禁止重跑覆盖现网资产）。

## 二、GUI 登录 PATH 水合：Dock 启动也能找到引擎 CLI

- **`src/main/platform/loginShellPath.ts`**（新）：`$SHELL -ilc` 带标记输出（`__CYBERSLOTS_LOGIN_ENV_START__` / `_END_`）→ `parseLoginShellEnvMarker` 解出环境 → `mergeDarwinPath` 与静态候选（`/opt/homebrew/bin`、`/usr/local/bin`、fnm / nvm / volta / asdf / mise / pnpm / bun 的受管 bin 目录）合并去重；有硬超时，失败静默回落静态表。`applyDarwinStaticPathFallback` 在 `app.whenReady` 之前先落一版，保证建窗期的 `spawn` 也有 PATH。
- **一次性门闩**：`setDarwinLoginShellEnvReady(promise)` / `waitForDarwinLoginShellEnv()` —— 水合在启动期异步进行，**所有会拉起引擎 CLI 的 IPC**（`engineConfigsGet`、`engineCliVersionsGet`、`sessionCreate`、`sessionPrompt`、`sessionWarmUp`、`terminalCreate`）先 `await` 它，避免「刚启动时全部报未安装、几秒后又好了」。
- **水合完成后通知渲染层**：`IPC.darwinLoginEnvReady`（带 `applied`）→ 渲染层只在 `applied === true` 时重拉引擎配置 / opencode 与 dsh 目录 / CLI 版本（`applied=false` 时不白抄一遍缓存、也不打乱版本代次守卫）。
- **`src/main/engine/systemNode.ts`**：候选过滤改为「真实磁盘模式下：常规文件 + POSIX 可执行位 + 真实 `process.versions.node` 探针（≤4 次且总预算 2.5s）」，排除同名目录、坏软链、`--version` 失效 shim、非 Node 输出；自身排除先比 realpath（软链到 Electron 不算独立 Node）。

## 三、外部目录投递：open-file / 命令行 / 右键菜单同一条队列

- **`src/main/externalFolderDelivery.ts`**（新）：「待投递队列 + 序号 ACK」。去重判据仍只走 `externalFolderGate.decideExternalFolderDelivery` 单一真源；队列只负责**顺序与重放** —— 渲染层未 ACK 的条目在下一次 `did-finish-load` 重放（窗口重载、首帧竞态都不会丢），已 ACK 的不重复投递。
- **`src/main/index.ts`**：`app.on('open-file')`（macOS 主入口，含 `event.preventDefault()`）、命令行 argv、`second-instance` 三条来源统一 `enqueueExternalFolder`；窗口还在加载时只置 `pendingShowExternalFolder`，加载完成再 `flush`；ACK 走 `IPC.appOpenExternalFolderAck`（校验 `event.sender === mainWindow.webContents`）。
- **`src/preload/index.ts`**：`onAppOpenExternalFolder` 支持**监听器注册前**到达的投递（早期缓冲 ≤64 条），投递后回 ACK；`deliveredExternalFolderIds` 去重，避免重放把用户已进入的会话硬拉回新建会话页。
- **单实例自愈链**：`isSweptArgv` / `readExternalFolderSource` / `readExternalFolderTarget` 从 argv 解析来源与目标（`bootId` 每次启动唯一），`decideLockFailureAction` 区分「正常让位」与「swept 自我重启不再二次抢锁」。
- **渲染层落点**：`chatStore.openExternalFolder` 落 `externalProjectTarget` 并写 `sessionStorage`，reload 后自动恢复；只有显式新建 / 取消才清除。命中同项目已有工作会话时定位侧栏而不新建。

## 四、Finder 快速操作（右键「用 CyberSlots 打开」）

- **`src/main/platform/contextMenu/backends/darwin.ts`**：写 `~/Library/Services/Open with CyberSlots.workflow`，`Info.plist` 补齐 `CFBundleIdentifier` / `CFBundleName` / `CFBundlePackageType` / `CFBundleShortVersionString|CFBundleVersion`（取宿主 `.app` 版本）/ 可选 `CFBundleIconFile` + `Contents/Resources/icon.icns`（从宿主 `.app` 拷入），`document.wflow` 声明 `public.folder` → `com.apple.finder`。
- **安全写盘**：先写 `*.tmp-<pid>-<ts>` 再 `rename` 换入；旧目录先 `rename` 成 `*.bak-*`，失败回滚并把备份路径与回滚错误一起回给用户（不静默丢用户文件）。
- **归属校验**：只有「两个文件都在且带 CyberSlots 标记」才算本程序所有；`Info.plist` / `document.wflow` 都缺且目录**只有空壳**才算半成品残留可覆盖；**目录里混了别人的文件一律拒绝写入**（不 wipe 用户内容）。
- **状态对账**：`probeStatus` 比较期望 `Info.plist` 全文、`document.wflow` 全文、`icon.icns` 字节与登记路径，任一漂移即 `pathMismatch`（升级后图标 / 版本 / 菜单语言变化会自动重写一次）。`enable` 后 `refreshServices()`（`/System/Library/CoreServices/pbs -update`，3s 超时，失败不影响写入结果）。

## 五、LaunchAgent 开机自启（三态，不猜）

- **`src/main/platform/darwinAutostart.ts`**（新）：plist 落 `~/Library/LaunchAgents/com.cyberslots.desktop.plist`（`RunAtLoad` + `LimitLoadToSessionType Aqua` + `ProcessType Interactive`，绝不做 `bootout` + `bootstrap` —— 若本进程由 launchd 拉起，`bootout` 会把自己杀掉）。
- **三态读取** `darwinAutostartState()` → `enabled` / `disabled` / `unknown`：plist 缺失 = `disabled`；plist 读不出或 XML 损坏 = `unknown`；`launchctl print-disabled` **失败也判 `unknown`**（旧实现把失败当「未禁用」= 谎报已开）。`parseLaunchAgentPlist` 缺 `RunAtLoad` 按 `false`（此前默认 `true` 会把手工删过的 plist 判成已开）。
- **写盘可回滚**：改 plist 前先读原文；读不出就**拒改**（`unreadable LaunchAgent plist`）；`launchctl enable|disable` 失败时按原文恢复（首次启用则删掉刚写的新文件）并抛出带 `stderr` 的可读错误；回滚自身失败时把备份路径一并发给用户。
- **自愈与迁移**：`healDarwinAutostart()` 只在状态确为 `enabled` 且 `ProgramArguments[0]` 漂移（`.app` 换位置 / 升级）时重写；**旧版 Electron `openAtLogin` 登录项**在 plist 缺失时迁成 LaunchAgent 再清理旧项；三态为 `unknown` 时绝不覆写。
- **设置页**：`LoginItemStatus.queryFailed` 让「读不到」与「确定关闭」分开显示（琥珀提示「可重新拨动开关重试」），失败不清掉用户的偏好值；`setEnabled` 抛错时前端 `.catch` 回读真实状态而不是留在乐观态。

## 六、进程治理：归属台账 + 身份复核 + fail-closed

- **`src/main/platform/processOwnership.ts`**（新）：`userData/darwin-managed-children.json` 记录 `{ pid, ppid, parentIdentity, childIdentity, pathHint, kind, createdAt }`；`mkdir` 目录锁 + `owner.json`（token / pid / 身份），死锁可核验回收；损坏的台账先另存 `*.corrupt-*` 再重置（留证不发呆）。当前登记者：`opencode-serve`、`kap-server`、`computer-sidecar`。
- **`src/main/orphanSweep.ts`**：darwin 孤儿**只认台账** —— 子进程 `lstart` 身份一致 + `pathHint` 命中 + 原父确认已死（或父 PID 已复用）才判定孤儿；仅命令行正则命中而**未登记**的进程只记 `unverifiedCount` 计数，绝不发信号（旧实现按正则盲杀，会打掉别的 IDE 的 server）。全流程有 4s 墙钟预算；SIGKILL 升级前再复核一次身份，读不到即 fail-closed 并保留台账。
- **`src/main/platform/parentWatchdog.ts`**：darwin 改为「按周期快照本进程组成员身份 + 根进程身份复核」——根进程先死也只会清身份可复核的成员；**没有身份令牌就不杀**（旧实现「3s 后无条件整组 SIGKILL」在 macOS 上会误伤复用 PID 的新进程）。`spawnParentWatchdog` 在 darwin 上**自动补读根进程身份**（`DshServerHost` 的老调用点因此无需改签名，功能遗漏就此补齐），kimi / opencode 宿主在身份瞬时不可读时重试一次、仍读不到则**跳过看门狗并留警告**而不是盲杀。
- **`src/main/platform/processTree.ts` / `processIdentity.ts`**：`ps` 枚举失败不再等同「无后代」（抛错交给调用方），darwin 组杀改为「按组成员逐个身份复核后单发信号」，`maxBuffer` / 超时失败一律 fail-closed；`identity()` 与同步版一起识别僵尸态（`stat` 列含 `Z`，含 BSD 的 `Z+` / `Z<`）并固定 `LC_ALL=C`；`waitExit` 遇身份读不到**不再当成「已退出」**（继续轮询、不升级信号）。同步与异步身份读取都收敛到 `processIdentity.ts`（`processOwnership` 只再导出、`processTree` / `parentWatchdog` 直接从这里取，平台叶子不再反向依赖台账模块）。
- **`src/main/remote/lanRelayReclaim.ts`**：darwin 端口占位者先做**正向归属核验**（`lsof` 确认监听 + `ps -E -ww` 环境中 `ELECTRON_RUN_AS_NODE=1` / `RELAY_PORT=<port>` / `RELAY_PARENT_PID=<pid>` 三项齐全 —— 不带 `-ww` 时环境尾部会被终端列宽截断）才算本程序中继，未通过即 `foreign` 绝不杀；杀前锚定 `lstart` 身份，`ps` 空输出或身份不可读一律报错（拒绝假绿）。进程探活与后代枚举复用 `processIdentity.alive` 与 `processTree.collectDarwinDescendantPids`（不再自写一套 `ps` 树 BFS），`orphanSweep` 的组成员枚举走依赖注入且按 PID 去重后单发信号。
- **口诀**：**「台账 + 身份 + 原父死」三证齐全才敢杀；读不到身份 = 无法证明 = 什么都不做。**

## 七、路径身份：APFS 大小写 / NFC-NFD / 单全局指针

- **`src/main/util/pathIdentity.ts`**：新增 `physicalPathKey` / `samePhysicalPath` / `isPathWithinPhysical` / `canonicalPathOrAncestorOf`。卷的大小写敏感性按**卷级**（`stat.dev`）缓存并只做只读探测（以**最近已存在的祖先目录**做大小写互换的同一 inode 比对，或 `/usr/bin/stat -f %Sf` 的 `case-insensitive` 标记），探测失败（含尚未创建的尾段 `ENOENT`、只读目录）不固化负缓存、也不再往用户目录写临时探针文件；键一律 `.normalize('NFC')`。
- **`src/main/config/dataDir.ts`**：macOS 打包态**只有一个全局指针**（`~/Library/Application Support/CyberSlots/data-path.json`，即 `defaultDataDir()` 内），因此「迁移后删除旧默认目录」必须**保留该指针**：逐项把同级旧条目移入回收站、`data-path.json` 原地留写，校验可回读后才清 `pending-remove` 标记；删除失败则保留标记下次重试。迁移目标校验改走物理身份 + 祖先归一（符号链接别名、尚未创建的子目录都能识别「就是当前目录 / 在它内部 / 包含它」）。Win/Linux 的「临时目录指针」过滤回到**仅单指针平台**生效，不再误伤 exe 旁指针。
- **`src/main/config/pathRebase.ts`**：新增 `{ caseInsensitive }` 选项，键先 NFC 再可选折叠大小写；前缀定位改为按「路径段边界」推进（NFD 输入 + NFC 旧根不再截断在组合音标中间，产出损坏路径）。
- **`src/main/fs/browse.ts`**：`/Volumes` 挂载点探测移到子进程（`/usr/bin/stat -L -f '%HT|%m'`，主进程 libuv 线程池不再被失联 SMB/NFS 拖死），并发上限 2、400ms 超时、超时挂载进 30s 冷却表；`/Volumes` 里指向 `/` 的根卷软链先 `readlink` 跳过。
- **浏览器 profile 身份**：`src/main/util/chromeProfiles.ts` 同时扫 `/Applications` 与 `~/Applications`；`src/main/webbrowser/chromeImport.ts` 给非稳定版渠道（Beta / Canary / Brave…）的导入 id 加渠道段，Chrome / Edge 稳定版保留旧 id（`chrome-Default` 不变，不会让已导入记录失配）。

## 八、Computer Use：JXA 侧车与 macOS 限制矩阵

- **`resources/computer-sidecar/DesktopSidecar.js`**（新，`osascript -l JavaScript`）：与 C# / Python 侧车同一套 stdio JSON Lines 协议。AX 树（角色映射 / 交互性 / 元信息 / 时间预算 / 上限 600）、`CGEvent` 键鼠注入、窗口枚举（`CGWindowList` + AX 回填标题与最小化态）、截图（`screencapture` + `sips` 缩到 ≤1568px + 空白帧检测）。
- **稳定性取舍**：`.app` 一律经 `/usr/bin/open` 拉起（把应用绑进侧车进程树会被一起杀）；`runCommand` 用临时文件接 stdout/stderr 而非管道（同步读取管道会死锁），超时先 `terminate` 再 `kill -9`；`matchAxWindow` 失配返回 `null` 而不是回退 `axWins[0]`（否则会激活错的窗口）；文本输入优先 **non-clipboard Unicode 键入**（≤400 字符不碰剪贴板，Unicode 缓冲经 `NSData`（UTF-16）取 `bytes` 传给 `CGEventKeyboardSetUnicodeString` 的 C 指针参数，失败即 `try/catch` 回退剪贴板路径 —— 直传 JS 数组在 JXA 桥里不可靠），剪贴板路径先克隆全部 pasteboard item 再恢复；后台插入用 `AXSelectedText`（`AXValue` 整值覆盖只在后台空输入框上成立，已禁用）。
- **`src/main/computer/ComputerService.ts`**：TCC 预检 —— 辅助功能只对**需要 AX 的工具**（`tree` / `activate` / `click` / `double_click` / `right_click` / `type` / `scroll` / `hotkey`）与远程触控预检，`screenshot` / `list_windows` 不被拦（否则只授了屏幕录制的用户连看图都做不了），首拒时经 `isTrustedAccessibilityClient(true)` 触发一次系统授权提示；屏幕录制只在 `denied` / `restricted` 时拦，`not-determined` / `unknown` 放行首帧（否则「还没弹过系统授权」会被误拦）；macOS 后台模式先做**能力矩阵前置拒绝**（滚动 / 组合键 / handle 坐标点击 / 后台双击与右键一律拒绝 —— 侧车本身只支持元素 id 的单击与文本插入），在弹审批卡之前就回可读错误。
- **坐标空间单一真源**：`pointerSpaceSize(primary)` —— Linux X11 用物理像素（`size × scaleFactor`），Win 96-DPI 与 macOS 用逻辑点；`space:"shot"` 映射按会话独立记账（不跨会话串用），主屏显示参数变化即失效，无有效基准时**拒绝**而不是原样透传。

## 九、桌面壳层：红绿灯安全区、菜单与退出

- **首帧缩放**：`--cs-zoom=<factor>` 经 `additionalArguments` 进 preload，在页面脚本前写 `--cs-zoom`（macOS 红绿灯安全区按真实缩放预留，避免首帧跳一下）；主窗与内置浏览器弹出窗都在 `did-finish-load` 重新 `applyZoom` + `syncPopupChromeVars`。
- **菜单**：darwin 才装自建菜单（`buildAppMenuTemplate` 非 darwin 返回 `null`，Windows / Linux 保持无菜单）；「全选」不再直接用 `{ role: 'selectAll' }`，而是 `routeSelectAll(focused, main)` —— 焦点在主窗时发 `IPC.appSelectAll` 由 preload 在 `document.activeElement ?? window` 上派发合成事件（`FilePreview` 需要接管全选，输入框/编辑器/终端不受影响），焦点在 `WebContentsView` / 弹窗 / DevTools 时直接 `focused.selectAll()`。
- **退出编排**（`src/main/quitFlow.ts`）：`cleaning` 态让「清理在途时再次 Cmd+Q / 托盘退出」继续被 `preventDefault` 拦截（不重复清理、不绕过清理直接退出）；异步清理有墙钟上限（默认 15s，超时告警后 best-effort 退出），`restart()` 在清理在途时也不抢跑。退出确认文案含「有任务未结束 / 定时任务不会运行」两类原因。
- **弹出窗 locale**：切换语言即 `IPC.webChromeLocale` 推送，弹出窗重载并保留当前主题，不靠用户重开窗口。

## 十、验证与待实测

- **定向验证（本机 Linux，无 Mac 真机）**：平台清单 `npm run test:platform` → **60 文件 / 1101 例通过、2 例按平台跳过**；补充 11 个文件（外部目录投递 / 目录门禁 / 计算机侧车 / 菜单 / 退出 / i18n）→ **230 例通过**。`npm run typecheck:node|web|mobile|tests` 四段 exit 0（含全链静态架构守卫），改动面 `oxlint --type-aware -D no-unused-vars -D no-floating-promises` **0 warning / 0 error**；`lock-guard --selftest`、`dist --mac --dir --check`、`verify:artifacts`、工作流 YAML 解析、`git diff --check` 均通过。按契约 417 **未跑全量**。
- **静态审核结论（只读）**：多轮跨引擎审核（dsh × 3、kimi × 6，另加用户侧复核报告）覆盖 darwin 相关 80+ 处改动，按 P0–P3 出报告并**当轮全部回改** —— P0 系统 Node 探针恒失败；P1 全选路由、NFD 前缀截断、投递 FIFO 倒置、看门狗无身份、进程树身份泄漏、APFS 大小写探测、临时目录指针误伤；P2 台账空锁死锁、僵尸态漏判、`waitExit` 把读不到当已退出、侧车启动取消、后台能力矩阵、JXA Unicode 直传、发布流程先挂载后 staple、`systemNode` 缓存不分键；P3 设置页失败回读 / 弹出窗主题与语言 / `ps -ww` / 进程探活去重。重复实现已收口：`processIdentity` 是同步 + 异步身份的唯一真源，`lanRelayReclaim` 复用 `processIdentity.alive` 与 `processTree` 的后代解析。
- **待用户实测（必须真机，不谎报）**：① 装包后从**访达 / Dock** 冷启动（非终端），设置页引擎卡片应直接显示已安装（不是几秒后才好）；② 访达里右键文件夹 →「快速操作 → Open with CyberSlots」应新建会话并预选该目录，图标与版本随 app 更新；③ 设置 →「开机自启」开关拨动后重启登录，app 应自动起来；关掉开关重启不应再起；④ 杀掉 app 进程（`kill -9`）后引擎 server 应在 5s 内被看门狗清理，`ps` 无残留 `opencode serve` / `kimi web`；⑤ Computer Use 首次截图应弹系统「屏幕录制」授权，授权后截图有内容、桌面点击/键入生效；⑥ 内置浏览器弹出窗在浅色 / 白色 / 暗色三主题下红绿灯不被遮挡、`Cmd+A` 在输入框、聊天正文、网页、DevTools 各自全选正确。

## 十一、2026-12-02 追加：JXA 侧车六处桥接缺陷回改（真机实测 D1–D6，纯代码 bug，`BP-COMPUTER-003`，契约 759）

> 平台面真机实测（OSX-KVM + QEMU，macOS 13.7.8 x86_64，Electron 44.5.1 打包产物 `dist/mac/CyberSlots.app`）：同一条链路里侧车协议本身是好的 —— 畸形 JSON / 空行 / 缺 id / 缺 method / 100 KB 超长行 / 未知方法全部正确处理，`kill -9` 侧车后下次 `computerEnsure()` 冷启 **465ms** 自愈；但**六处 JXA 桥接语义被当成普通 JS / Objective-C 语义**使用，导致窗口枚举与控件树整块不可用、连发命令直接杀进程。

- **① 判据：纯代码 bug（非功能设计遗漏）** —— 侧车的功能设计（stdio JSON Lines 协议、AX 树、`CGEvent` 键鼠、窗口枚举、截图与缩放）在 §八 已完整规划，缺陷全部落在实现：JXA 的 C 函数桥、`null` 桥、常量表、容器元素包装与 `NSNotFound` 语义都与 AppKit / ObjC 原生写法不同。按 `BP-COMPUTER-003` 登记；可用能力矩阵与平台限制矩阵不变。
- **② D1 连发命令只回第 1 条随后进程崩（`subdataWithRange: range {0, 9223372036854775808} exceeds data length 0`）** —— `rangeOfDataOptionsRange(...)` 返回的 `nlRange.location` 在 JXA 里是**字符串**、`$.NSNotFound` 根本不存在（`undefined`），`=== $.NSNotFound` 恒 false ⇒ 把 `NSNotFound` 当行长切片，越界抛错直接结束进程。改法：循环内先取 `var bufLen = Number(buf.length)`（0 即 break），`nlLoc` / `nlLen` 一律 `Number(...)`，判据改为 `!(nlLoc >= 0) || nlLen <= 0 || nlLoc >= bufLen` 才 break；换行分隔用的 `NSData` 提到循环外复用，不再每条命令重建。
- **③ D2 截图 / `launch` 崩 `-[NSNull objectForKey:]: unrecognized selector`** —— JXA 里 JS `null` 桥接成 **`NSNull` 对象**（不是 nil），传给 `NSError**` / `attributes` 这类可空指针参数即触发 `unrecognized selector`。改法：6 处可空指针参数（`removeItemAtPathError` ×3、`createFileAtPathContentsAttributes` ×2、`contentsOfDirectoryAtPathError` ×1）一律传 `$()`。
- **④ D3 `list_windows` 恒 `{"windows":[]}` / `tree`·`click` 恒报「未授予辅助功能」（即使已授权）** —— JXA **不自动桥接** ApplicationServices / CoreGraphics / CoreFoundation 的 C 函数：未绑定时 `CGWindowListCopyWindowInfo` 返回 `null`、`AXIsProcessTrusted()` 返回 `undefined`。改法：新增 `bindNativeApis()` 用 `ObjC.bindFunction` 显式声明 **22 个**符号（AX 7 / CF 2 / CG 13，含 `AXUIElementSetMessagingTimeout` 的 `float` 形参与 `CGEventCreateScrollWheelEvent2` 三轴变体），逐条 `try/catch`，缺失符号退化为调用点可读错误而不是启动即崩。
- **⑤ D4 `$.kCGNullWindowID` 取到 `undefined`** —— 该常量在 JXA 里不存在，作为 `CGWindowListCopyWindowInfo` 第二参传入即错。改法：字面量 `0`。
- **⑥ D5 `launch` 对 Finder / Terminal / TextEdit / Safari 全部报「按名称找不到应用」** —— `ObjC.unwrap(contentsOfDirectoryAtPathError(...))` 的**元素仍是桥接对象**，`String(entries[j])` 得到 `[id NSTaggedPointerString]`，`\.app$` 永不匹配。改法：`String(ObjC.unwrap(entries[j]))` 后再比 stem（fuzzy match 与 `CFBundleName` 兜底保持不变）。
- **⑦ D6 授权后 `tree` 仍恒空（`visit d=0 role=[] kids=0`）** —— `axCopyArray` 用 `$.CFArrayGetValueAtIndex` 取到的是 `[object Ref]` 包装，属性全读不到。改法：`ObjC.unwrap(val)` 后 `Array.isArray` 判定（单次遍历，不再逐元素取 C 返回值）。
- **⑧ 顺带收口**：`scroll` 优先 `CGEventCreateScrollWheelEvent2`（三轴），符号缺失时回落单轴旧变体，滚轮在两种系统上都可用。
- **⑨ 验证** —— `src/main/computer/DesktopSidecar.test.ts` 新增 6 条静态守卫（禁 `$.NSNotFound` / `kCGNullWindowID` / `CFArrayGetValueAtIndex`；要求 `Number(nlRange.location)` / `Number(nlRange.length)` / `ObjC.unwrap(entries[j])` / 关键绑定符号与 `$()` 约定，并禁 `removeItemAtPathError(... , null)` 等三族写法，外加一条 macOS-only 冒烟：`osascript -l JavaScript` 连发 3 条 `get_screen_size` 全部返回有效 JSON，非 darwin 按平台跳过）。本机（Linux）`npx vitest run src/main/computer/DesktopSidecar.test.ts` → **5 passed / 1 skipped**；`npm run typecheck` 四段 exit 0。按契约 417 **未跑全量**。
- **⑩ 修好后同一台 VM 已实测可用** —— `get_screen_size` / `list_windows`（真实窗口列表）/ `capture_screen`（真实 JPEG，`maxDim` 64–4096 缩放、矩形截图、`blank` 判据均正确）/ `tree`（授权后输出完整控件树）/ `click(id)` 走 AXPress（实测点开 macOS Apple 菜单）；`activate` / `hotkey` / `scroll`（参数名是 `delta`）/ `double_click` / `right_click` 均返回成功；`type({id,text})` 的 AX 值写入成功（`setCode=0`）但 SwiftUI 应用不重绘、无焦点时 CGEvent 路径静默无效 —— 属平台限制，不在本次改动面。
- **待用户实测（真机）** —— 授予辅助功能 + 屏幕录制后：① 连续发 5 条以上命令（含 `get_screen_size` ×3）进程不崩、逐条返回；② `list_windows` 有真实窗口、`tree` 有控件树、`click(id)` 生效；③ `launch({ name: 'Safari' })` 等按名称能起应用；④ `capture_screen` 有内容（`capture_window` 在 VM 的窗口服务器下受限，属环境限制，非代码缺陷）。

> 行为口诀：**「JXA 不是 ObjC 运行时 —— C 函数要先 `bindFunction`，空指针要传 `$()`，`NSNotFound` 是 `undefined` 不是常量，容器里的元素还是包装对象」**。

## 十二、2026-12-04 追加：退出期台账看门狗的关机语义（纯实现缺陷，非功能设计遗漏）

> 现场来自 macOS 复测日志：`{"scope":"platform.ownership","msg":"darwin registry watchdog exited unexpectedly","data":{"signal":"SIGTERM","attempt":1,"willRetry":true}}`。用户初判为「主动换代后重试却用 unexpectedly 表达」，复核后**纠正**：本模块没有「主动换代」通道，正常退役走 stdin 写 `retire-clean`（见 §六）。真实根因是**退出期竞态**。

- **① 根因** —— `registryWatchdog` 与主进程同为 `process.execPath`（`ELECTRON_RUN_AS_NODE=1`），外部 `pkill` / 同一批 `SIGTERM` 会同时打中主进程与看门狗；而 `stopDarwinRegistryWatchdogAsync()` 要等到 `before-quit` 的异步清理（`sessions.disposeAll()`）**收尾后**才调用并把 `registryWatchdogStopped` 置真。看门狗在这个清理窗口先被 `SIGTERM` 打死时，`wd.once('exit')` 看到的仍是「运行期异常退出」：既打出误导性的 `warn(… unexpectedly, willRetry: true)`，又在退出途中排程 1s 后的**重建定时器**。属纯实现/时序缺陷（缺一个「已进入不可逆退出流」的状态位），不是功能设计遗漏。
- **② 改法（`src/main/platform/processOwnership.ts`）** —— 新增 `registryWatchdogShuttingDown` 与导出 `beginDarwinRegistryWatchdogShutdown()`：只置关机标志并清掉重连定时器，**不发 `retire-clean`**（清理期若主进程遭 `SIGKILL`，看门狗仍需承担孤儿清扫保护，退役仍由清理收尾的 `stopDarwinRegistryWatchdogAsync` / 同步兜底负责）。`ensureDarwinRegistryWatchdog` 与重建定时器回调都加该标志；退出期的 `exit` 事件降为 `log.debug('darwin registry watchdog exited during shutdown')` 且**不排程重建**。`stopDarwinRegistryWatchdog(Async)` 同样置位（幂等）；另加 `resetDarwinRegistryWatchdogForTest()` 供单测隔离。
- **③ 接线（`src/main/index.ts`）** —— 在两处不可逆退出入口立即标记：`QuitFlow` 的 `setQuitting`（用户取消退出确认时**不**触发，此时清理未开始）与 `process.once('SIGTERM')` 处理器（抢在同批 `SIGTERM` 打死看门狗之后、`before-quit` 之前）。
- **④ 刻意保留的行为** —— **运行期**看门狗真被外部信号杀掉时，仍是 `warn` + 1s/3s/10s 退避自愈（那是真的「崩溃保护丢失」），绝不把所有 `SIGTERM` 一律降级成 debug。
- **⑤ 回归锚点（`src/main/platform/processOwnership.test.ts`）** —— 新增用例：调 `beginDarwinRegistryWatchdogShutdown()` 后看门狗因 `SIGTERM` 退出 → 只打 debug、不打 warn、不排程重建、也不提前向 stdin 写 `retire-clean`；未标记的运行期同类退出仍打 warn 并走退避重试。`afterEach` 调用 `resetDarwinRegistryWatchdogForTest()` 防跨用例污染。
- **验证与待实测** —— 定向 16 文件 315 例全绿；按契约 417 **未跑全量**。**待用户实测**：macOS 上先让一个受管子进程（opencode / kimi / dsh server）就位使看门狗在位，再 `Cmd+Q` 或 `pkill` 退出 —— 日志应为 `debug` 级 `darwin registry watchdog exited during shutdown`，不再出现 `exited unexpectedly (SIGTERM, willRetry: true)`。

> 行为口诀：**「退出期看门狗只许安静离场，不许重建；运行期意外死亡仍要 warn + 退避 —— 两件事不能混用一句话」**。

> [← 返回总览](../index.md)
