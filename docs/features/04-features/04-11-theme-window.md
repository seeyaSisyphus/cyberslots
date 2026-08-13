# 4.11 主题与窗口
- 二维主题：**明暗模式**（浅色 / 深色 / 跟随系统）× **配色主题**（Notion 米白默认 / Solarized 暖阳 / Everforest 森林）；均为阅读向色板，每套含明、暗两个变体（各 16 个 CSS 变量）
- 跟随系统：渲染进程 `matchMedia('(prefers-color-scheme: dark)')` 实时监听切换；主进程建窗时用 `nativeTheme.shouldUseDarkColors` 一次性解析
- 主题属性挂 `<html>` 的 `data-palette`/`data-mode`（非根 div）：portal 到 body 的弹层（WorkspaceDialog 等）也继承主题变量；`:root` = notion 浅色兜底（真实主题由 preload 首帧注入，见下「启动主题防闪烁」）
- 无边框 titleBarOverlay：标题条与窗口控制按钮颜色随主题即时联动（`windowTheme.ts` 按 6 组 palette-mode 配色 + themeSync IPC 推送已解析外观）
- 旧扁平 `theme` 字段自动迁移：notion/light → 浅色+notion，dark → 深色+notion；选择入口：设置页「明暗模式」「配色主题」两个选项 + 侧栏齿轮子菜单分组单选
- **按钮 hover 统一背景色（2026-07-29 用户拍板，推翻同日早前「悬浮描边品牌化」决策）**：所有可点击按钮 hover 一律背景色变化（hover:bg-bg-hover，可配 hover:text-ink），**禁用 hover:border-accent 悬浮亮品牌色边框**（用户：黄色边框难看；共清理侧栏新会话/总控台钮、新会话页三卡、赛马各钮、MissionControl chips 与卡片、选区胶囊、提问序号圈、ErrorBoundary 等 19 处）；两类 accent 边框场景不受此限：输入框聚焦态 `focus:border-accent`、常驻选中态（border-accent / ring-accent 表示当前选中项）；卡片型按钮可叠加 hover:shadow-md 增强可点感；危险操作保留语义色 hover（warn/err）
- 顶部 40px 全局拖拽条
- 单实例锁；退出防孤儿（所有引擎子进程 + 代理 + cron 随 app 关闭）
- **启动主题防闪烁（2026-08-12，首帧主题注入）**：主进程建窗时把已解析明暗经 `webPreferences.additionalArguments` 传 `--cs-theme=light|dark`；preload 在页面脚本执行前同步挂 `<html data-mode>`（documentElement 未就绪兜底挂 DOMContentLoaded），深浅用户首帧即正确主题，不再出现「先浅后深 / 先深后浅」的启动闪烁；`index.css` 的 `:root` 仅作注入失败时的浅色兜底
- **品牌启动蒙层（2026-08-12，App 内全屏 BrandHero）**：启动期渲染全屏蒙层（`fixed inset-0 z-[100]`、`bg-bg-canvas`、`BrandHero size=96` + loading 文案、drag 区域可拖动窗口），盖住首帧未就绪的主界面；`init()`（会话列表 + 设置）完成且最短停留 700ms 后 280ms 淡出（淡出期 `pointer-events-none` 不挡交互），init 失败/挂起由 5s 硬超时兜底退出，绝不卡死；层级约定 z-[100] 高于 ControlGlow(z-[90]) 与各类弹层

> [← 返回总览](../index.md)
