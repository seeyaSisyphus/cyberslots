/**
 * windowHints.ts —— 浮窗「不占任务栏/Dock」的窗口级平台提示（跨平台差异收敛点）。
 *
 * 背景（2026-10-11 实测，Electron 44.5.1 + XFCE/xfwm4 + libwnck，Linux/X11）：
 * - Electron 的 `skipTaskbar` 官方标注 `@platform darwin,win32`，在 Linux 是 no-op：
 *   萌宠窗实测 `_NET_WM_STATE` 既无 SKIP_TASKBAR 也无 SKIP_PAGER，libwnck
 *   `is_skip_tasklist()=False` —— 与主窗并列多占一个任务栏/Dock 项；
 * - Linux 改用 `type: 'toolbar'` 后 GTK 下发 `_NET_WM_WINDOW_TYPE_TOOLBAR`，WM 据此补
 *   SKIP_TASKBAR + SKIP_PAGER（libwnck `is_skip_tasklist()=True`），且实测不破坏：
 *   透明渲染、showInactive 无焦展现、点击命中与 setPosition 拖动（置顶 ABOVE 亦正常）。
 * - win32：`skipTaskbar` 走 `ITaskbarList::DeleteTab`（Electron 44.5.1
 *   `native_window_views.cc` 的 `SetSkipTaskbar`）——对「创建即隐藏、之后反复
 *   show/hide」的浮窗不持久：任务栏按钮会在窗口再次显示时回来；改走 `type:'toolbar'`
 *   → `WS_EX_TOOLWINDOW`（窗口样式，壳层每次显示重新判定，任务栏与 Alt+Tab 均不再出现）。
 * - darwin：`SetSkipTaskbar` 是空实现（`native_window_mac.mm`），`type` 也只认
 *   desktop/textured/panel；Dock 本就按 App 单图标（逐窗不产生 Dock 项），逐窗可排除的
 *   只剩 Mission Control —— `hiddenInMissionControl` → `NSWindowCollectionBehaviorTransient`。
 *
 * 适用对象：不应出现在任务栏/Dock 的伴随型浮窗（桌面萌宠、伴随气泡、失焦通知浮窗）。
 * 反例（勿套用）：内置浏览器「弹出到独立窗口」是用户显式弹出的正式窗口，
 * 任务栏条目是其应有行为（见 WebBrowserService 弹窗标题设计）。
 *
 * 覆盖边界：仓库默认走 X11/XWayland（无 ozone/wayland 开关），本修复在该路径有效；
 * 原生 Wayland 会话下 `type` 无对应 xdg-shell 语义（无效也无害，不会更糟）。
 *
 * 2026-10-11 追加（契约 301/392 同域，用户实拍报障「机器人周围还有背景色」）：
 * 合成器（picom `shadow` / `corner-radius` / `blur-background`）会把**透明浮窗**当成
 * 普通窗口处理 —— 阴影在窗口矩形边缘压出一圈灰带、圆角硬裁四角、dual_kawase 背景模糊
 * 把透明区糊成一块不透明底色。实测（关掉 picom 前后逐像素对比）：窗内透明区本身是
 * 真透明（`_NET_WM_OPAQUE_REGION` 为空、Depth 32 ARGB），灰框完全来自合成器侧
 * （窗外 x-2/x-4/x-6 px 出现 227→239→247 的阴影渐变，开启前恒为背景色 255）。
 *
 * 为什么是「窗口名」而不是 WM_CLASS：Electron 44.5.1/Linux 下 WM_CLASS 恒为
 * 可执行文件名（实测 `app.setName()` 与 `win.setTitle()` 都改不动 WM_CLASS，只改
 * `_NET_WM_NAME`/`WM_NAME`），应用侧唯一能给出的**单窗级**判据就是窗口名；
 * 窗口类型（toolbar）是**类级**判据，见 nonTaskbarWindowOptions。
 * 因此浮窗必须带上 FLOATING_WINDOW_TITLES 里的专属名，用户才能按名字精确排除，
 * 而不必连带把主窗（class 同为 cyberslots）一起排除掉。
 */
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';

/** 浮窗「不占系统任务栏/Dock」的构造选项：win/mac 各自走真实生效的机制，见文件头注释。 */
export function nonTaskbarWindowOptions(
  platform: NodeJS.Platform = process.platform,
): Pick<BrowserWindowConstructorOptions, 'skipTaskbar' | 'type' | 'hiddenInMissionControl'> {
  if (platform === 'darwin') return { skipTaskbar: true, hiddenInMissionControl: true };
  // linux / win32（及未知类 Unix）：窗口类型是唯一在 show/hide 之后仍生效的机制。
  return { skipTaskbar: true, type: 'toolbar' };
}

/** 透明浮窗的专属窗口名（Linux 下落到 `_NET_WM_NAME`/`WM_NAME`，供合成器按名排除）。 */
export const FLOATING_WINDOW_TITLES = {
  pet: 'CyberSlots Pet',
  bubble: 'CyberSlots Bubble',
} as const;

export type FloatingWindowKind = keyof typeof FLOATING_WINDOW_TITLES;

/** 给透明浮窗带上专属窗口名（picom 等合成器据此排除圆角/阴影/背景模糊）。
 *
 * 仅 Linux 生效：win32/darwin 的合成器不会把透明浮窗当普通窗口做毛玻璃与投影，
 * 且两平台窗口标题可能被系统 UI 呈现（Dock/任务栏预览），保持既有行为零变化。
 * 必须在窗口构造后、show 之前调用 —— 标题在 X11 侧是随窗口映射一起下发的。 */
export function applyFloatingWindowTitle(
  win: Pick<BrowserWindow, 'setTitle'>,
  kind: FloatingWindowKind,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'linux') return;
  win.setTitle(FLOATING_WINDOW_TITLES[kind]);
}
