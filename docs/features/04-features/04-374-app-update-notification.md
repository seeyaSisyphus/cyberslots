# 4.374 桌面端应用更新通知（一期：GitHub Release 检测 · 程序内公告卡 / 标题栏徽标 / 关于页 · 详情弹窗与按平台下载）

> 2026-12-06 落地并当轮完成对抗式只读审核（antigravity XAgent）—— 方案审核 5 个阻断 + 5 个主要问题；实现后首轮复核 2 个阻断 + 5 个主要问题，二轮 2 个主要问题 + 3 个次要问题，终轮小范围复核“可交付”、未发现遗留问题。用户先问「我在 GitHub 发布了新版 Release，用户可以弹出更新通知吗」，核实桌面端没有任何应用自身更新检查；随后要求「设计交互与界面」并说明**没有 Apple 开发者许可证**，最终拍板「不需要通知中心，程序内即可」。
>
> **判据：功能新增（缺口补齐）** —— 应用自身版本更新从未被规划：没有 `electron-updater` 依赖、没有 GitHub Release 检查、没有 IPC 面、关于页也没有入口。一期补齐「检测 → 程序内告知 → 系统浏览器下载」；应用内下载 / 安装重启留二期。
>
> 关联文档：[04-10-settings.md](04-10-settings.md)（设置页「关于」分类）、[04-11-theme-window.md](04-11-theme-window.md)（标题栏右侧通知簇）、[04-13-packaging.md](04-13-packaging.md)（Release 资产命名与发布产物）。

---

## 1. 为什么不是 `electron-updater`

- **macOS 没有 Developer ID 签名**：`electron-updater` 在 macOS 依赖 Squirrel.Mac，安装前会校验更新包与运行中应用的签名身份一致；本仓当前未签名（workflow 在缺 5 个签名 secret 时降级为 unsigned），自动替换安装做不到。
- **macOS 缺 `latest-mac.yml`**：Release workflow 只上传 `*.dmg` / `*.zip`，没有 electron-updater 需要的更新元数据。
- **Windows 未签名**：即便接 electron-updater，安装时仍会触发 SmartScreen / 杀软提示，收益不足以抵消新增依赖与配置面。

因此一期**不引入 electron-updater**，改为直接读 GitHub `releases/latest`，只做「告知 + 交给系统浏览器下载」。GitHub Release 资产本身带 `sha256:` digest，二期若做应用内下载可直接复用校验。

## 2. 检测与持久化（主进程唯一权威）

- **时机**：渲染层首帧 `appUpdateGet` 作为“主窗就绪”信号 → 8 秒后首查；运行中每 6 小时一次；主窗失焦 ≥30 分钟再回焦且距上次自动检查 ≥30 分钟补查一次；手动检查随时可触发。自动检查只在 `app.isPackaged` 且用户开启时排程，开发态只允许手动检查。
- **请求**：`net.fetch`（继承系统代理）→ `https://api.github.com/repos/<owner>/<repo>/releases/latest`，带 `accept` / `user-agent` / `x-github-api-version`，10 秒超时，显式 `cache: 'no-store'`。仓库 `owner/name` 从 `package.json` 的 `repository.url` 派生，不硬编码。
- **ETag + 快照**：ETag、`lastCheckedAt`、跳过 / 稍后提醒 / 自动检查偏好与**裁剪后的 release 快照**（tag / version / htmlUrl / publishedAt / body / assets）一起落在 `userData/app-update.json`（`writeJsonAtomicSync`）。**没有本地快照就绝不发 `If-None-Match`** —— 304 响应体为空，否则重启后会把版本与资产全部丢掉。损坏文件走 `retainCorruptCopy` 留证后从空开始。
- **限流回退**：API 返回 403 / 429 / 5xx 时回退 `github.com/<repo>/releases/latest` 取 tag。**刻意不使用 `net.fetch` 的 `Response.url`** —— Electron 官方类型文档明确声明该值不正确；改用 `electron.net.request({ redirect: 'manual' })` 监听 `redirect` 事件，从 `redirectUrl` 解析 `/releases/tag/<tag>`（不是 tag 的跳转同步 `followRedirect()` 继续跟；落 `/releases` 说明没有正式版，按失败处理）。回退成功得到**降级快照**：只有版本号与发布页地址，没有说明与资产。
- **比较与消毒**：去 `v` 前缀做 semver 数值比较（含预发布段：`1.2.3-rc1 < 1.2.3`），任一侧不可解析一律按“不构成更新”处理（宁可漏报，不可谎报）。`releases/latest` 本就不含 draft / prerelease，解析层仍做纵深防御。所有外链只认 `https:` + GitHub 域（`github.com` / `*.github.com` / `githubusercontent.com` / `*.githubusercontent.com`）；body 截断 64 KiB。
- **失败口径**：后台检查失败一律静默，只记 debug 日志；只有手动检查才把结构化错误码（`offline` / `rateLimited` / `http` / `invalidResponse` / `unknown`）回给界面，由渲染层翻译。

## 3. 程序内触点

用户明确「不需要通知中心，程序内即可」，因此一期**不写通知中心、不弹失焦右下角浮窗、手机端零改动**。四个触点：

| 触点 | 位置 | 行为 |
|---|---|---|
| 公告卡 | 顶部居中，与 Toast 同一单槽 | 自动检查发现新版时弹一次；30 秒收起到徽标；悬停暂停倒计时；启动蒙层 / 详情弹窗打开时不弹 |
| 标题栏徽标 | 标题栏右侧状态胶囊簇内、通知铃铛左侧 | 有新版本期间常驻，点击开详情；无更新零占位 |
| 关于页 | 设置 › 关于 › 版本与环境 | 状态行 + 手动「检查更新」/「查看更新」/「重试」/「恢复提醒」+ 自动检查开关 |
| 详情弹窗 | `DialogFrame` 模态 | 更新说明 + 按当前平台推荐下载 + 安装指引；只读无输入，允许点外部关闭，焦点默认落「稍后提醒」 |

- **公告卡**：`topOverlayStore` 新增最低优先级槽 `appUpdate`（高优 Toast 抢槽期间**暂停**而非重置 30 秒倒计时）；水平范围按 `[data-web-dock-placeholder]` 左缘收窄，避免窄窗 + 宽内置浏览器 Dock 时右侧按钮被原生 `WebContentsView` 盖住；卡片只在用户真正拿到槽位时计时，卸载 / 被抢占显式复位悬停态。三个决策：立即下载 / 稍后提醒（24 小时）/ 跳过此版本，另有「查看详情」。
- **详情弹窗**：`DialogFrame`，顶栏无 `border-b`、底栏无 `border-t`，关闭钮 1:1 正圆（契约 234 / 491）。下载列表按 `process.platform` + 架构别名匹配（`x64 → x64 | x86_64 | amd64`，`arm64 → arm64 | aarch64`），先按安装包后缀白名单过滤（`.blockmap` / `latest*.yml` 等元数据不展示）；推荐顺序 Windows `exe → zip`、Linux `AppImage → deb → tar.gz`、macOS `dmg → zip`；其余进「其他下载」。**Rosetta 转译只对 macOS 改推 arm64**（Windows ARM64 上跑 x64 包仍推 x64，否则会因当前只发布 x64 而清空推荐列表）。
- **macOS 安装指引**：挂载 dmg → 拖入「应用程序」替换 → 首次启动若提示无法验证开发者，走 系统设置 › 隐私与安全性 › 「仍要打开」；并提示更新后若电脑控制、语音输入或摄像头权限失效需重新开启（未签名覆盖安装会改变 `cdhash`）。文案如实，不承诺自动更新。
- **关于页状态**：检查中 / 有新版 / 手动失败 / 已跳过 / 已是最新 + 上次检查时间 / 尚未检查，不伪造成功；**已有新版时手动检查失败也同时呈现失败原因与重试**，不被新版胶囊吞掉；跳过的版本只在仍高于当前版本时展示。契约 132 同口径。
- **更新说明清洗**：渲染前剥掉 `<script>` / `<style>` / 注释、`<div align="center">` 等排版标签、shields 徽章与「Download based on your OS」下载表（本程序自带按平台列表）；`<br>` 转换行；代码围栏内的 HTML 字面量保留。随后交默认 `MdRender` 管线（不解析原始 HTML），链接一律 `target="_blank"` 经主进程转系统浏览器，外图不渲染。

## 4. 状态机与并发收口

- **权威与推送**：主进程状态是唯一权威，动作型 IPC 的返回值与 `appUpdateState` 推送同源；渲染层 `appUpdateStore` 只转发 + 管理详情弹窗开合，不复制判据。首帧**先订阅再拉取**；并发 `init()` 带代次序号，旧响应不得覆盖新推送。
- **弹窗开合**：因跳过 / 已升级等外部状态导致 `available` 变 false 时必须同步 `closeDialog()`，否则 `dialogOpen` 残留会让更高版本出现时弹窗不请自开。
- **全局快捷键**：`shortcuts.ts` 的 `anyOverlayOpen()` 纳入 `layerStore.anyOverlayOpen()`。这是本轮暴露的跨模块设计缺口 —— `DialogFrame` / `OverlaySurface` 走 layer 体系，旧守卫只认 store 级开关，弹窗打开时 Esc 会先收起后台待审批卡、数字键会误应答、可打印字符会穿透进后台输入框。新增 `shortcuts.layerOverlay.test.tsx` 按生产顺序（先 `installGlobalShortcuts` 再开弹窗）联测。
- **退出生命周期**：清理用 `will-quit` 而非 `before-quit` —— 后者在 `QuitConfirmation` 取消退出时也会同步触发，会把自动检查定时器永久停掉。聚焦 / 失焦只跟踪首帧拉取状态的主窗 `webContents.id`，忽略萌宠 / 通知 / 内置浏览器弹窗与已销毁窗口。
- **降级快照**：连续回退命中同版本时保留既有完整快照与 `degraded` 事实，不把“只有版本号”误标成完整；快照换了但没有新 ETag 时清空 ETag，防止下次 304 把新版本当旧快照。
- **稍后提醒上界**：读盘把 `snoozedUntil` 钳制在 `now + 24h` 内，系统时钟跳变不会造成长期屏蔽。

## 5. 关键文件

- 共享纯逻辑：`src/shared/appUpdate.ts`（版本比较 / release 消毒与解析 / 302 tag 解析 / 资产归类 / 说明清洗 / 持久态消毒 / 状态派生 / 可用判据）
- 主进程服务：`src/main/app/appUpdate.ts`（检查单飞 / 定时与聚焦补查 / ETag / 持久化 / 决策 / 外链白名单）
- Electron 接线：`src/main/ipc/appUpdate.ipc.ts`（`net.fetch` 端口、`net.request` 302 回退、主窗识别、`will-quit` 清理、IPC 注册）
- IPC / preload：`src/shared/ipc.ts`（`appUpdateGet|Check|Snooze|HideCard|Skip|SetAutoCheck|OpenDownload|OpenRelease|State`）、`src/preload/index.ts`
- 渲染层：`src/renderer/src/store/appUpdateStore.ts`、`components/AppUpdateBanner.tsx`、`components/AppUpdateBadge.tsx`、`components/AppUpdateDialog.tsx`、`components/SettingsAboutPane.tsx`、`src/renderer/src/App.tsx`
- 公共槽位与让位：`src/renderer/src/store/topOverlayStore.ts`（新增 `appUpdate`，优先级最低）、`src/renderer/src/hooks/useAirspaceIntersection.ts`（导出 `dockRect`）
- 快捷键守卫：`src/renderer/src/shortcuts.ts`
- i18n：`src/renderer/src/i18n/domains/settings.ts`（zh / en 各 48 个 `appUpdate*` 键）

## 6. 验证与待实测

- **定向单测**：`npx vitest run` **15 文件 / 180 例全绿**（共享纯逻辑 / 主进程服务 / `appUpdate.ipc` 的 `net.request` 回退 / store 初始化竞态 / 公告卡 / 徽标 / 详情弹窗 / 关于页 / 快捷键 × layer / `DialogFrame` / i18n parity / i18n English purity / `ipc.application`）。
- **可失败性自检（契约 203）**：三批共 24 + 11 + 4 组变异（版本比较、脚本清洗、Rosetta、资产架构、ETag / 304、降级标记、聚焦节流、打包态门控、外链白名单、悬停复位、Dock 让位、离场内容、外图、推荐排序、初始化竞态、弹窗自开、关于页错误吞没、跳过态收敛、`net.request` 回退、`will-quit` 等）全部被用例拦下；首轮 4 组漏网已补齐断言 / 删除死代码后复检转红。
- **真链路探针（一次性，未入库）**：本地版本设为 `1.0.1` 调真实 GitHub API → 识别 `v1.0.2`，解析 12 个资产（含 `sha256:` digest），Linux 推荐 `AppImage → deb → tar.gz`；第二次带 `If-None-Match` 复查仍保留完整快照，`app-update.json` 落下 ETag 与 `lastCheckedAt`。
- **类型与静态守卫**：`typecheck:node|web|mobile|tests` 通过；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `agents-md` / `notes-guard` / `check-deps` / `contract-verify` / `rpc-wire-parity` / `ipc-surface-parity`（新文件纳入跟踪后）等通过；按契约 417 **未跑全量**。
- **审核闭环**：antigravity XAgent 两轮只读审核 + 终轮小范围复核，结论「可交付」；首轮 2 个阻断（`net.fetch` 302 回退、layer 浮层快捷键穿透）与 6 个状态问题全部回改并补回归。
- **待用户实测**：① 把 `package.json` 版本临时改低后启动打包版，约 10 秒出现公告卡，版本号与 GitHub 一致；② 立即下载 → 系统浏览器开始下载对应平台资产；③ 稍后提醒 → 卡片收起、徽标仍在；④ 跳过此版本 → 徽标消失，远端出现更高版本后重新出现；⑤ 有待审批卡的会话里打开详情，Esc 只关弹窗、数字 / 字母 / 空格不穿透；⑥ 有运行中会话时发起退出再取消，后续自动检查不停止；⑦ 断网手动检查显示失败原因与重试；⑧ macOS 首次启动放行与更新后权限重授按实际系统版本确认。

## 7. 未做（二期预留）

- **应用内下载与安装重启**：Windows 可复用 `engineResumableDownload`（Range 续传 + digest 校验）并配合 `quitGuard.inspectQuitWork` 做三态确认；macOS 无签名只到「应用内下载 + 在访达中显示」，不出现「安装并重启」。
- **`electron-updater` / `latest-mac.yml`**：等有 Apple Developer ID 签名与公证后再评估；届时才需要补 mac job 的更新元数据上传。
- **手机端**：本期不推送「桌面端有新版本」，也不改手机设置页。
