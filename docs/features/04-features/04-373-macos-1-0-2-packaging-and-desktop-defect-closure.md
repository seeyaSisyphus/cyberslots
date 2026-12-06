# 4.373 macOS 1.0.2 实测报告缺陷收口（单架构发布闭环 · 运行期依赖守卫 · Codex 安装判据 · 浏览器缺失分级 · mac 快捷键文案与帮助菜单 · 退出压缩闸口）

> 2026-12-06 落地并当轮审核收口（Kimi XAgent 两轮只读审核：首轮 1 P1 + 4 P2 + 2 Nit 全回改，次轮 **0 P0/P1/P2**）。用户交回 macOS 1.0.2 可视化功能测试报告（QEMU macOS 13.7.8 x86_64），要求「核实后处理」，随后「派 kimi xagent 审核」并「再审，loop 直到没有问题」。
>
> **判据：发布链路的功能设计遗漏为主 + 若干纯实现缺陷** —— ① 下载到的 x64 `.dmg` 里打进了 **arm64** 的 `@lydell/node-pty-darwin-arm64`、完全没有 `darwin-x64`（x64 Electron `dlopen` arm64 Mach-O 必报 `incompatible architecture`）；② ACP SDK 在包内、其非可选 peer 依赖 `zod` 却留在 `devDependencies`，`app.asar` 里 0 个 zod 文件 ⇒ 任何 ACP 路径 `Cannot find module 'zod/v4'`；③ 未装 `codex` CLI 时引擎选择器仍显示可用（`availableInSnapshot` 认 `config.toml` 是否存在，而本程序写目录信任时**自己创建**该文件）。①② 的根因不是「某行写错」，而是**发布链路从未把「一次构建 = 一个架构 × 一份运行期依赖」规划成闭环**：架构选择由 `electron-builder` 在「有架构旗标但没有目标类型」时回落到 yml 的 `arch: [arm64, x64]`，校验架构由 `resolveEffectiveArchs` 另一路推断，产物上传又是 `dist/*.dmg|zip` 全量 `--clobber` —— 三处各自算，arm64 job 后完赛就把臂包覆盖到官方 x64 资产上；运行期依赖则只按「`src/main` / `src/preload` 直接 import」规划，漏了**传递 peerDependencies** 与 `src/shared` 消费面。
>
> 关联文档：[04-13-packaging.md](04-13-packaging.md)（打包与产物闸口）、[04-365-macos-desktop-support.md](04-365-macos-desktop-support.md)（macOS 桌面支持）、[04-12-engine-layer.md](04-12-engine-layer.md)（引擎可用性与 CLI 探测）、[04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md)（浏览器宿主）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目 · 新增契约 775。

---

## 一、P0-1：单架构发布闭环（构建架构 / 校验架构 / 上传产物三处同源）

- **根因链**：`scripts/dist.mjs` 在 darwin 单架构发布时只向 builder 传 `--mac --x64`。实测 `app-builder-lib` 的 `computeArchToTargetNamesMap`：**有架构旗标但没有目标类型时会忽略旗标、回落 `mac.target` 的 `arch: [arm64, x64]`**（`--mac zip --x64` 才收敛为单架构）。于是 arm64 与 x64 两个 CI job 各自都产出了双架构 `.dmg`/`.zip`；而 `release.yml` 的 `Stage assets` 又无差别上传 `dist/*` 并 `--clobber` —— 后完赛的 arm64 runner 用臂包覆盖了官方 x64 资产。`verifyArtifactAt` 当时只验「目标架构的 pty 在」，对**混入的异架构原生包**没有判据。
- **改法**（[scripts/dist.mjs](../../../scripts/dist.mjs) / [scripts/pack-target.mjs](../../../scripts/pack-target.mjs)）：
  - 抽出并导出 `buildElectronBuilderArgs(target, argv)`：darwin 非 `--dir`、未显式给目标且带架构旗标时**补齐 `dmg zip`**，使 builder 只打目标架构（`--dir` 逐字不变）。
  - `resolveEffectiveArchs` 与 builder 行为对齐：`--dir` / `--target=zip` / `--target=dmg` 且无架构旗标时返回宿主单架构，完整发布态（无目标参数）仍是 `['arm64','x64']`。
  - 新增 `unexpectedNativeUnpackedEntriesIn`：遍历 `nativeUnpackedEntriesByArch` 里**非目标架构**的专属二进制（含 hoisted / nested 两种落位），产物里一命中即阻断；`verifyArtifactAt` 把「混入异架构原生包」并入失败详情。
- **发布侧**（[.github/workflows/release.yml](../../../.github/workflows/release.yml)）：`Verify artifacts` 禁止产出异架构 `.dmg`/`.zip`，对 ZIP（`ditto -xk`）与 DMG（挂载）内的主程序、`pty.node`、`spawn-helper` 逐个 `lipo -archs` 断言为当前 `matrix.arch`；`Stage assets` 只上传 `CyberSlots-*-mac-${ARCH}.{dmg,zip}`。

## 二、P0-2：运行期依赖不止「直接 import」

- **根因**：生产依赖 `@agentclientprotocol/sdk` 把 `zod`（`^3.25.0 || ^4.0.0`）声明为 **peerDependencies** 并在运行期 `import { z } from "zod/v4"`；`zod` 却放在 `devDependencies`，`electron-builder` 只打 `dependencies` ⇒ `app.asar` 无 zod。
- **改法**：[package.json](../../../package.json) / `package-lock.json` 把 `zod@4.4.3` 移入 `dependencies`；`release.yml` 的 asar 检查改为**逐入口存在性**断言（`/node_modules/zod/index.js` 与 `/node_modules/zod/v4/index.js`），不再接受「目录里有任意一个文件」。
- **守卫**（[test/packTarget.test.ts](../../../test/packTarget.test.ts)）：① 沿 `dependencies` 递归遍历，任何**非可选** peerDependencies 缺失、或依赖包 `package.json` **解析不到**（node_modules 不完整）一律记失败，不再静默 `return`；② AST 扫描 `src/main` / `src/preload` / **`src/shared`** 的运行期 value import（跳过 type-only / `require` 类型导入 / fixture），命中不在 `dependencies` 的外部包即红。

## 三、P1：Codex 可用性判据与 `~/.codex/config.toml` 自污染

- **根因（功能设计遗漏）**：`availableInSnapshot` 与 `onboarding.readStatus` 用 `exists || version !== undefined` 判安装态，而 `snap.codex.exists` 实为 **`config.toml` 是否存在**；本程序写目录信任（`codexTrustWrite`）会为未装 CLI 的用户**创建**该文件 ⇒ 下次判定可用 ⇒ 选择器不再显示「未安装」⇒ 新建 Codex 会话直接 `codex: command not found (127)`。
- **改法**（[src/shared/engines/codex.manifest.ts](../../../src/shared/engines/codex.manifest.ts)）：`availableInSnapshot` 与 `onboarding.readStatus` 一律以 **CLI 版本探到**为准（`version === undefined` ⇒ 不可用 / `missing`），`config.toml` 只作配置详情展示（`SettingsEngineCards` 的 `CodexConfigCard` 语义不变）。
- **回归锚点**：[src/shared/onboarding.test.ts](../../../src/shared/onboarding.test.ts)（仅 `config.toml` 存在、CLI 未装 ⇒ `availableInSnapshot=false` 且 `missing`）、[src/shared/engineAvailability.test.ts](../../../src/shared/engineAvailability.test.ts)。

## 四、P2-1：缺系统 Chrome 时的日志分级与预热去重

- **根因**：`resolveChromePath()` / `EverydayBrowserHost.pickLaunchTarget()` 抛普通 `Error`，`BrowserService.doEnsure()` 一律 `log.error("browser","service start failed")`；而每次会话激活的 `prewarm()` 都会重试 ⇒ 无 Chrome 的 macOS 每次启动刷一条 error。
- **改法**：[chromePaths.ts](../../../src/main/browser/chromePaths.ts) 定义 `BrowserExecutableNotFoundError`（含 `isBrowserExecutableNotFoundError` 名称兜底），`EverydayBrowserHost.pickLaunchTarget` 同用该类；`BrowserService` 对该类降级 `log.warn("browser","chrome executable unavailable")` 并记住 `missingExecutableMode`（同模式 `prewarm` 不再重探），用户显式 `ensure()` 仍重试；普通启动故障保留 `log.error`。缓存清理点：建连成功、切换宿主模式、`stop()`、`ensure()`/`prewarm()` 观察到开关关闭、以及 `settings.onChanged` 里 `browserUse.enabled` / `mode` / `warmStart` 变化（[src/main/index.ts](../../../src/main/index.ts)）。
- **回归锚点**：[BrowserService.test.ts](../../../src/main/browser/BrowserService.test.ts)（warn 分级 + 文案保留 + `prewarm` 去重 + 开关往返恢复探测 + 普通 `Error` 仍记 error，等待一律 `vi.waitFor`）、[EverydayBrowserHost.test.ts](../../../src/main/browser/EverydayBrowserHost.test.ts)（`importOriginal` 保留真实错误类 + 空候选分支）。

## 五、P2-2：macOS 快捷键文案与 `⌘⇧+点击`

- **根因（功能设计遗漏）**：快捷键文案一律按 Windows 语汇写在 i18n / JSX 字面量里（`Alt+点击` / `Ctrl+Shift+F` / `Ctrl+Enter` / `Ctrl+N`），实现却早已按平台区分主修饰键（`App.tsx` 全局键、`shouldTriggerSendKey` 接受 Meta、CodeMirror `Mod-s`）—— 文案与实际绑定分叉。
- **改法**：[shortcuts.ts](../../../src/renderer/src/shortcuts.ts) 新增 `formatShortcutText(text, isMac)`（`Ctrl+Shift+X` ⇒ `⌘⇧X`、`Alt+X` ⇒ `⌥X`、`Ctrl+Enter` ⇒ `⌘+Enter`；`Ctrl/Cmd+O` 这类已自带斜杠的写法不动）与 `isExpandLinkModifiers`（`Ctrl+Shift` 全平台，macOS 追加 `⌘⇧`；`⌘+点击` 仍走系统浏览器）。消费点：终端链接、Markdown / 文件链接 tooltip、侧栏三枚按钮、内置浏览器空态与工具条、录制复核、报错复核、输入框 `Ctrl+Enter` 提示、文件预览工具栏与 `···` 菜单。
- **回归锚点**：[shortcuts.test.ts](../../../src/renderer/src/shortcuts.test.ts)（文案矩阵 + 放大点击谓词）。

## 六、P2-3：macOS 帮助菜单

- **改法**（[appMenu.ts](../../../src/main/appMenu.ts) / [index.ts](../../../src/main/index.ts)）：darwin 菜单栏在「窗口」之后补 `role: 'help'` 的「帮助 / Help」（原生搜索框），提供「打开日志目录」（`shell.openPath(logDir())`，返回错误串与 reject 都记 warn）与「GitHub 仓库」（`shell.openExternal` + `.catch`）；非 darwin 仍清空应用菜单，语言切换重建。
- **回归锚点**：[appMenu.test.ts](../../../src/main/appMenu.test.ts)。

## 七、P2-4：退出确认与 `/compact`

- **根因**：`hasPendingWork()`（退出闸门与消息常驻淘汰共用）漏了 `compactingSessions` —— `/compact` 在途中按 `⌘Q` 不弹二次确认，压缩被硬断。
- **改法**：[sessionPromptCoordinator.ts](../../../src/main/engine/session/sessionPromptCoordinator.ts) 把 `compactingSessions` 并入判据，与 `isSessionBusy()` 对齐。
- **回归锚点**：[SessionManager.quitWork.test.ts](../../../src/main/engine/SessionManager.quitWork.test.ts)（在途压缩 ⇒ pending，完成即释放）。

## 八、验证与待实测

- **类型与静态守卫**：`npm run typecheck:node` / `tsc` web / `typecheck:mobile` / `typecheck:tests` 全部 exit 0；`hooks-guard`（1502 文件）、`airspace-guard`、`check-reuse`、`ui-guard`、`arch-budget-guard`、`agents-md`、`notes-guard`、`check-deps`、`check-engine-literals`、`contract-verify`、`test-policy-guard`（+ `--selftest`）、`xagent-boundary-guard`、`rpc-wire-parity-guard`、`engine-lifecycle-bypass-guard`、`arch-hub-guard`、`baseline-ratchet-guard`、`shell-spawn-guard`、`usage-timing-guard`、`session-setting-write-guard` 全绿。（`ipc-surface-parity-guard` 在整合态报 9 条 `IPC.appUpdate*` 缺失，指认并行会话在途的 `appUpdate` 改动，非本任务文件。）
- **定向单测（未跑全量，契约 417）**：核心与扩展批 **24 文件 / 340 例全绿**（`packTarget`、`BrowserService`、`EverydayBrowserHost`、`onboarding`、`engineAvailability`、`engineCliReadings`、`shortcuts`、`appMenu`、`SessionManager.quitWork`、`quitFlow` / `quitGuard`、`i18nParity` / `i18nEnglishPurity`、`WebBrowserPanel.*`、`WebRecordingReview`、`WebErrorReportReview`、`FilePreview.toolbarAndDiffOverview` 等）；`composer/` + `Composer.*` + `Sidebar.*` 批 **40 文件 / 240 例全绿**。改动文件定向 `oxlint --type-aware` 仅 `MdLink.tsx` 既有未使用类型导入 1 处（HEAD 即存在，按改动边界未动）。
- **审核闭环**：Claude Code XAgent 首轮在最终报告前因上游配额 429 中断（按平台规则未擅自换模型重跑）；Kimi XAgent 第 1 轮给出 1 P1（显式 `--target=zip/dmg` 无架构旗标时构建 / 校验架构分叉）+ 4 P2（依赖守卫三处盲区、`browserUse` 开关往返不清缓存、`EverydayBrowserHost` mock 与空候选未覆盖、侧栏 / 输入框 / 报错复核漏网文案）+ 2 Nit（固定 `20ms` 等待、缺反向 error 日志断言），全部回改；第 2 轮对抗性复审 **0 P0/P1/P2**，仅剩两条纯可选加固（真实 builder 矩阵补 `--target=dmg --target=zip` 组合、`clearMissingExecutable` 加代次守卫），未改以保持已测终态。
- **待用户实测（macOS）**：① 重打 `CyberSlots-<ver>-mac-x64.dmg`，确认包内无 `node-pty-darwin-arm64`、`app.asar` 含 `zod/index.js` 与 `zod/v4/index.js`，装包后内置终端与 ACP 引擎可正常启动；② 未装 `codex` CLI 但已有 `~/.codex/config.toml` 时选择器仍标「未安装」、引导为 `missing`；③ 无 Chrome 的机器反复切会话只出现一次 `chrome executable unavailable` 的 warn，设置页关掉再打开 Browser Use 能重新探测；④ 侧栏 tooltip 显示 `⌘N` / `⌘D` / `⌘F`、文件预览 `⌥Z` / `⌘S`、`⌘⇧+点击` 终端链接可打开并放大内置浏览器，顶部出现「帮助」菜单且「打开日志目录」有反应，`/compact` 期间 `⌘Q` 弹二次确认。

## 九、行为口诀

**「一次构建只能说一个架构：builder 参数、产物校验、发布上传必须同源，谁都不能自己再推一遍」**；**「运行期依赖不是 import 清单 —— 传递 peerDependencies 与共享模块消费面同样是产物的一部分」**；**「安装态只认 CLI 版本，配置文件存在只能说明写过配置」**；**「预期环境缺失是 warn，不是 error；已知缺失要能被开关重新打开」**。
