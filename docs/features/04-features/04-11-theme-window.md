# 4.11 主题与窗口
- 单一配色主题（Notion 米白中性浅肤阅读向色板）× **明暗 4 档模式**：浅色 / 白色 / 深色 / 跟随系统（`ThemeMode = 'light' | 'white' | 'dark' | 'system'`，`src/shared/types.ts` `ResolvedMode` 同构）；各档一套明度变量（浅色/深色 16 个 CSS 变量，白色主题变量见下「白色主题 2026-08-21」）
- 跟随系统：渲染进程 `matchMedia('(prefers-color-scheme: dark)')` 实时监听切换；主进程建窗时用 `nativeTheme.shouldUseDarkColors` 一次性解析；`system` 只解析出浅色（米色）/深色，**不会**解析为白色（白色只能显式选择）
- 主题属性挂 `<html>` 的 `data-mode`（非根 div）：portal 到 body 的弹层（WorkspaceDialog 等）也继承主题变量；`:root` = 浅色兜底（真实主题由 preload 首帧注入，见下「启动主题防闪烁」）
- 无边框 titleBarOverlay：标题条与窗口控制按钮颜色随主题即时联动（`windowTheme.ts` `THEME_CHROME` 按明暗解析档 light/white/dark 配色 + themeSync IPC 推送已解析外观）
- 旧扁平 `theme` 字段自动迁移：dark → 深色，其余 → 默认浅色（`settings.ts` `migrate` `themeMode` 归一）；选择入口：设置页「明暗模式」Segmented 4 档 + 侧栏齿轮子菜单 `MODE_ITEMS` 4 档单选（i18n `modeLight/modeWhite/modeDark/modeSystem`）
- **按钮 hover 统一背景色（2026-07-29 用户拍板，推翻同日早前「悬浮描边品牌化」决策）**：所有可点击按钮 hover 一律背景色变化（hover:bg-bg-hover，可配 hover:text-ink），**禁用 hover:border-accent 悬浮亮品牌色边框**（用户：黄色边框难看；共清理侧栏新会话/总控台钮、新会话页三卡、赛马各钮、MissionControl chips 与卡片、选区胶囊、提问序号圈、ErrorBoundary 等 19 处）；两类 accent 边框场景不受此限：输入框聚焦态 `focus:border-accent`、常驻选中态（border-accent / ring-accent 表示当前选中项）；卡片型按钮可叠加 hover:shadow-md 增强可点感；危险操作保留语义色 hover（warn/err）
- 顶部 40px 全局拖拽条
- 单实例锁；退出防孤儿（所有引擎子进程 + 代理 + cron 随 app 关闭）
- **启动主题防闪烁（2026-08-12，首帧主题注入）**：主进程建窗时把已解析明暗经 `webPreferences.additionalArguments` 传 `--cs-theme=light|dark`（白色档同为 `white`，`main/index.ts` 与浏览器弹出窗 `WebBrowserService` 均注入）；preload 在页面脚本执行前同步挂 `<html data-mode>`（documentElement 未就绪兜底挂 DOMContentLoaded），深浅/白用户首帧即正确主题，不再出现「先浅后深 / 先深后浅」的启动闪烁；`index.css` 的 `:root` 仅作注入失败时的浅色兜底
- **白色主题「中性浅肤」（2026-08-21，方案 B 四档明暗）**：用户提请「浅色是米色（护眼奶油调），想要纯白 / 中性浅肤」——功能设计新增（非 bug：米色浅色自始是黄相 ≈48° 的暖色阶梯、成色规则禁纯白，「真正的白」需新档承载）。采纳方案 B——扩 `ThemeMode`/`ResolvedMode` 加 `'white'`（而非正交皮肤维度），复用既有明暗全管道；`index.css` 新增 `[data-mode='white']` 无彩色单明度阶梯：canvas `#ececec` / bg `#ffffff` / panel `#f7f7f7` / hover `#f0f0f0` / active `#e4e4e4` / line `#e2e2e2` / ink `#2b2c30`，品牌金 accent + 代码高亮沿用 `:root` 不变（米色阶梯内部「禁纯白」是米色自身成色规则，不受影响）。全链路消费点：原生窗口 `THEME_CHROME.white`、通知悬浮窗 `NotifyPopupWindow.POPUP_BG` + `resources/notify-popup/notify-popup.html`、内置浏览器弹窗工具条 `src/renderer/popup.html` + `popup/main.ts`、页面批注层 `annotationLayer.ts`（`setTheme` 校验由仅 dark/light 放宽收 white，原静默丢弃）；设置页 Segmented + 侧栏齿轮 MODE_ITEMS + i18n `modeWhite`（白色/White）。**既定取舍：`system` 不解析白色，白色仅显式选择**
- **品牌启动蒙层（2026-08-12，App 内全屏 BrandHero）**：启动期渲染全屏蒙层（`fixed inset-0 z-[100]`、`bg-bg-canvas`、`BrandHero size=96` + loading 文案、drag 区域可拖动窗口），盖住首帧未就绪的主界面；`init()`（会话列表 + 设置）完成且最短停留 700ms 后 280ms 淡出（淡出期 `pointer-events-none` 不挡交互），init 失败/挂起由 5s 硬超时兜底退出，绝不卡死；层级约定 z-[100] 高于 ControlGlow(z-[90]) 与各类弹层
- **主题语义色 Token 完备性补齐与全肤守卫（2026-09-12 追加）**：
  - **缺失语义色补齐（`src/renderer/src/styles/index.css`）**：此前只有暗色肤定义 `--warn`，导致浅色模式下所有 `text-warn` / `bg-warn` 等声明因变量缺失静默失效（退化为继承墨色或透明）；桌面两套皮肤均未定义 `--info` 变量，导致权限询问模式、MCP 测试中、git R 重命名等 9 处 UI 退化为无彩色。本轮补齐：`:root` 声明 `--warn: #b45309`（警示琥珀，对比度对齐 `--err`）与 `--info: #2f6feb`（信息蓝，与 `--code-title` 同色）；`[data-mode='dark']` 声明 `--info: #66b3ff`（亮蓝，对比度 7.9:1）；
  - **全肤语义 Token 完备性静态守卫（`src/renderer/src/styles/themeTokens.test.ts`）**：通过静态 AST/正则解析桌面 3 肤（米色浅色、纯白、暗色）与手机 2 肤（浅色、暗色），硬性断言 6 档语义色（`--accent`、`--accent-soft`、`--ok`、`--warn`、`--err`、`--info`）必须全部就位，新增皮肤或重整 token 遗漏定义即时飘红；
  - **赛马选手 A/B/C 徽章回归纯净品牌金（`RaceLane.tsx` / `ArtifactsPreview.tsx`）**：彻底解除历史代码借用 `text-warn` 的隐患，将选手 B 徽章锁定为 `text-accent` / `border-accent`，注释永久锁定防误改回 warn。

> [← 返回总览](../index.md)
