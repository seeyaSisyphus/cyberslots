/**
 * System, settings, dataDir, window/tray, autostart, contextMenu, storage, titleGen, notifications IPC domain registration.
 */

import { app, BrowserWindow, dialog, ipcMain, nativeImage, shell } from 'electron';
import { IPC } from '@shared/ipc';
import { isRaceActive } from '@shared/race';
import type { SettingsWritePatch } from '@shared/remote';
import { redactAppSettingsForRenderer } from '@shared/stt';
import type { WindowAppearance } from '@shared/types';
import { getDataDirStatus, inspectDataDir, migrateDataDir, scheduleOldDataDirRemoval, setDataDir } from '../config/dataDir';
import { L } from '../i18n';
import { log, logDir, setLogRetentionDays, sweepOldShards, writeRendererLogs } from '../log/logger';
import { notificationCenter, syncNotificationPopupTheme } from '../notify/NotificationCenter';
import { loginItemStatus, setLoginItemEnabled } from '../platform/autostart';
import { contextMenuLabel, disableContextMenu, enableContextMenu, getContextMenuStatus } from '../platform/contextMenu';
import { explainScript } from '../scriptExplain';
import { invalidateStorageUsage, scanStorageUsage } from '../storage/storageUsage';
import { getDesktopAppVersion } from '../appVersion';
import { generateTitle } from '../titleGen';
import { setPricingExcluded, setUserPricing } from '../usage/pricing';
import { handleIpc as handle } from '../util/ipcHandle';
import { clampZoom, setZoomFactor } from '../windowState';
import { applyWindowTheme, resolveMode } from '../windowTheme';
import type { IpcRegisterContext } from './types';

export function registerSystemIpc({
  sessions,
  directUsage,
  settings,
  cron,
  race,
  pet,
  broadcastSettings,
  apps,
  relaunchApp,
}: IpcRegisterContext): void {
  // 渲染进程日志批量落盘（send/on，无应答）；日志目录查询与打开。
  ipcMain.on(IPC.logWrite, (_e, entries: Parameters<typeof writeRendererLogs>[0]) => writeRendererLogs(entries));
  handle(IPC.logsDir, () => logDir());
  handle(IPC.logsOpenDir, async () => {
    const err = await shell.openPath(logDir());
    if (err) log.warn('log', 'open log dir failed', { err });
  });

  handle(IPC.settingsGet, () => redactAppSettingsForRenderer(settings.get()));
  // 用户费率覆盖/排除注入费率模块（启动初始 + 每次变更）— 估算与设置页表同步生效。
  setUserPricing(settings.get().userPricing);
  setPricingExcluded(settings.get().pricingExcluded);
  handle(IPC.settingsSet, (_e, rawPatch: SettingsWritePatch) => {
    // 公共写入链（权威 before / 增量黑名单归一 / 落库 / 语言·子代理·内置代理·kimi·
    // 费率副作用）收口在应用服务层，与手机 RPC `settings.update` 共用同一实现；
    // 这里只保留桌面专属副作用（萌宠/登录项/缩放/日志保留）与广播，顺序同迁移前。
    const { before, patch, next } = apps.settings.update(rawPatch);
    pet?.applyMode(); // 桌面萌宠显示模式即时生效（off 隐藏 / desktop、overlay 切置顶层级）
    if (patch.openAtLogin !== undefined) setLoginItemEnabled(next.openAtLogin === true);
    // 缩放落地后由 windowState 的 hook 统一通知内置浏览器重算让位（见 setZoomFactor 注释）。
    if (patch.zoomFactor !== undefined) setZoomFactor(next.zoomFactor ?? 1, settings);
    // 日志保留时长变更 → 立即按新阈值清一轮过期分片（启动时那轮按旧值清过）。
    if (patch.logRetentionDays !== undefined) {
      setLogRetentionDays(next.logRetentionDays);
      const swept = sweepOldShards();
      if (swept > 0) log.info('settings', 'log retention changed, swept expired shards', { days: next.logRetentionDays, swept });
    }
    // 跨端下发：与手机 RPC `settings.update` 同口径（那条走 rpcHandler.broadcastSettings）。
    // 两条写入路径共用同一 settings.json 真源，只写不推会让手机端持旧快照渲染与回写。
    // `before` 一并带上：模型展示黑名单的副作用判定要 before/after 对比
    //（不是「键存在」判定），少它就会出现「桌面改了黑名单、手机端选择器不更新」。
    // 注意：broadcastSettings 为主进程内部回调（非直接 IPC 出口）；若未来直接向渲染层推送必须先经 redactAppSettingsForRenderer。
    broadcastSettings?.(next, before);
    return redactAppSettingsForRenderer(next);
  });
  handle(IPC.browserAutomationConfirmAll, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined;
    const confirmOpts: Electron.MessageBoxOptions = {
      type: 'warning',
      buttons: [L('取消', 'Cancel'), L('确认启用全自动', 'Enable Full Automation')],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: L('启用浏览器全自动免批', 'Enable Browser Full Automation'),
      message: L(
        '确定将浏览器全自动等级设为「全部站点（all）」吗？',
        'Set browser automation level to "All sites (all)"?',
      ),
      detail: L(
        '仅在 YOLO 模式且非 Plan 模式下生效：允许自动填写敏感字段、读取下载内容、连续重复点击与读取网络响应体。以下硬底线仍强制拦截：Plan 模式、覆写已有文件、get_storage(values=true)、heap 快照、高危 mock、tainted/cs-secret://、fsGuard 禁令、路径越界与日常标签页保护。',
        'Only active in YOLO mode outside Plan mode: bypasses approval for sensitive field input, download reads, repeated clicks, and network response bodies. Hard floor remains enforced: Plan mode, file overwrites, get_storage(values=true), heap snapshots, risky mocks, tainted/cs-secret://, fsGuard deny rules, path boundaries, and daily tab protection.',
      ),
    };
    const res = win ? await dialog.showMessageBox(win, confirmOpts) : await dialog.showMessageBox(confirmOpts);
    if (res.response !== 1) return redactAppSettingsForRenderer(settings.get());
    const before = settings.get();
    const next = settings.confirmBrowserAutomationAll();
    log.warn('settings', 'browserUse.automationLevel upgraded to all via native confirmation');
    broadcastSettings?.(next, before);
    return redactAppSettingsForRenderer(next);
  });
  // 数据目录：get 返回本次启动生效目录；status 返回含默认/指针/重启态的完整状态；set 写指针文件（'' = 恢复默认），
  // 目录不存在由主进程在下次启动时自动创建。
  handle(IPC.dataDirGet, () => app.getPath('userData'));
  handle(IPC.dataDirStatus, () => getDataDirStatus());
  handle(IPC.dataDirSet, (_e, path: string) => setDataDir(path));
  // 迁移：inspect 预览目标（路径/非空警告）；migrate-check 前置闸口
  //（运行中会话/赛马/定时任务 → 渲染层提示先停止再迁移，主进程 migrate 同样拒绝）；
  // migrate 复制完全量数据才写指针，进度经 data-dir:migrate-progress 节流推送
  //（含总百分比，窗口已销毁则丢弃）。
  handle(IPC.dataDirInspect, (_e, path: string) => inspectDataDir(path));
  handle(IPC.dataDirMigrateCheck, () => {
    const runningSessions = sessions.list().filter((m) => m.status === 'running' || m.status === 'starting' || m.status === 'awaiting').length;
    const activeRaces = race.list().filter(isRaceActive).length;
    const runningCrons = cron.runningCount();
    return { runningSessions, activeRaces, runningCrons };
  });
  handle(IPC.dataDirMigrate, (e, path: string) => {
    // 双保险：渲染层 migrate-check 通过后用户仍可能抢跑（赛马刚好到点），
    // 主进程再拦一道 —— 复制期间写数据会把半成品落进新目录。
    const running = sessions.list().filter((m) => m.status === 'running' || m.status === 'starting' || m.status === 'awaiting').length;
    const races = race.list().filter(isRaceActive).length;
    const crons = cron.runningCount();
    if (running + races + crons > 0) {
      throw new Error(L('有任务正在进行，请先停止后再迁移', 'Tasks are running; stop them before migrating'));
    }
    return migrateDataDir(path, (p) => {
      if (!e.sender.isDestroyed()) e.sender.send(IPC.dataDirMigrateProgress, p);
    });
  });
  // 删除原目录 = 写待删标记，实际删除延迟到重启后（Chromium 句柄释放）。
  handle(IPC.dataDirRemoveOld, (_e, path: string) => scheduleOldDataDirRemoval(path));
  handle(IPC.appRelaunch, () => {
    if (relaunchApp) {
      relaunchApp();
      return;
    }
    app.relaunch();
    app.quit();
  });
  handle(IPC.appInfoGet, () => ({
    version: getDesktopAppVersion(),
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? '',
    platform: process.platform,
    arch: process.arch,
  }));
  handle(IPC.appLoginItemGet, () => loginItemStatus());
  handle(IPC.appLoginItemSet, (_e, enabled: boolean) => setLoginItemEnabled(!!enabled));
  // 查询失败（注册表被安全软件拦截 / Linux 配置文件不可读）时 enabled 回退到用户偏好并带
  // queryFailed，渲染层据其提示「状态未知」—— 严禁把未知态谎报成「关」。语言随设置传下去：
  // 生效后端的显示名（Linux 各文件管理器）与菜单文案都要本地化。
  handle(IPC.appContextMenuGet, () =>
    getContextMenuStatus(settings.get().contextMenuEnabled === true, settings.get().language),
  );
  handle(IPC.appContextMenuSet, async (_e, enabled: boolean) => {
    const lang = settings.get().language;
    const res = enabled
      ? await enableContextMenu(contextMenuLabel(lang), lang)
      : await disableContextMenu(lang);
    // 注册/注销成功才落偏好；失败保持原值，由返回的实时状态驱动开关回落。
    if (res.success) settings.set({ contextMenuEnabled: enabled });
    return getContextMenuStatus(enabled, lang);
  });
  handle(IPC.appZoomGet, () => clampZoom(settings.get().zoomFactor));
  // 缩放落地后的内置浏览器重算由 windowState 的 hook 统一负责（见 setZoomFactor 注释）。
  handle(IPC.appZoomSet, (_e, factor: number) => setZoomFactor(factor, settings));
  // 自绘窗口控制（Linux 红绿灯三键，契约 144）：目标窗口 = 调用方 webContents 所在窗口
  // （主窗与内置浏览器弹窗共用同一组通道）。win32/darwin 渲染层不渲染自绘三键，不会调用。
  handle(IPC.windowMinimize, (e) => {
    BrowserWindow.fromWebContents(e.sender)?.minimize();
  });
  handle(IPC.windowToggleMaximize, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  handle(IPC.windowClose, (e) => {
    // close() 走窗口既有 close 流程（Windows 托盘拦截 / 其余平台直接关闭），不绕行 destroy。
    BrowserWindow.fromWebContents(e.sender)?.close();
  });
  handle(IPC.windowChromeState, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    return { focused: win?.isFocused() ?? true, maximized: win?.isMaximized() ?? false };
  });
  // 存储占用：分类统计带缓存；清理/压缩后失效缓存，前端重扫拿新值。
  handle(IPC.storageUsageGet, (_e, force?: boolean) => scanStorageUsage(!!force));
  handle(IPC.storageShadowClean, async () => {
    try {
      const r = await sessions.shadowMaintenance('clean');
      return r.clean;
    } finally {
      invalidateStorageUsage();
    }
  });
  handle(IPC.storageShadowGc, async () => {
    try {
      const r = await sessions.shadowMaintenance('gc');
      return r.gc;
    } finally {
      invalidateStorageUsage();
    }
  });
  handle(IPC.storageShadowPruneArchived, async () => {
    try {
      const r = await sessions.shadowMaintenance('prune-archived');
      return r.gc;
    } finally {
      invalidateStorageUsage();
    }
  });
  handle(IPC.storageShadowRepos, () => sessions.listShadowRepos());
  handle(IPC.storageShadowDestroyRepo, async (_e, name: string) => {
    if (typeof name !== 'string' || !/^[0-9a-f]{40}$/i.test(name)) {
      throw new Error('Invalid shadow repository name');
    }
    try {
      return await sessions.destroyShadowRepo(name);
    } finally {
      invalidateStorageUsage();
    }
  });
  // AI 生成会话标题 — key 只在主进程使用；失败返回 null 由渲染层回退。
  handle(IPC.titleGenerate, (_e, text: string) => generateTitle(settings.get().titleGen, text, directUsage));
  // AI 解读审批弹窗中的危险脚本/命令用途与风险。
  handle(IPC.scriptExplain, (_e, params: { script: string; title?: string }) =>
    explainScript(settings.get().titleGen, params, directUsage),
  );

  handle(IPC.systemThemeGet, () => resolveMode(settings.get().themeMode) === 'dark');

  handle(IPC.themeSync, (e, appearance: WindowAppearance) => {
    // system 模式下以主进程 nativeTheme 为唯一权威，防止崩溃重载时陈旧 matchMedia 反向覆盖原生窗口/气泡/通知。
    const effective: WindowAppearance =
      settings.get().themeMode === 'system'
        ? { ...appearance, mode: resolveMode('system') }
        : appearance;
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win) applyWindowTheme(win, effective);
    pet?.setTheme(effective.mode);
    syncNotificationPopupTheme(effective.mode);
  });

  // 任务栏/Dock 角标：Windows 用 overlay icon，macOS 用 app.dock.setBadge，null = 清除。
  handle(IPC.badgeSet, (e, dataUrl: string | null, description: string) => {
    if (process.platform === 'darwin') {
      const rawCount = /^\s*(\d+)/.exec(description)?.[1];
      const n = rawCount ? Number(rawCount) : NaN;
      const badge = dataUrl ? (Number.isFinite(n) ? (n > 99 ? '99+' : String(n)) : '•') : '';
      app.dock?.setBadge(badge);
    }
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    win.setOverlayIcon(dataUrl ? nativeImage.createFromDataURL(dataUrl) : null, description);
  });

  handle(IPC.notificationList, () => notificationCenter().list());
  handle(IPC.notificationMarkRead, (_e, id: string) => notificationCenter().markRead(id));
  handle(IPC.notificationMarkReadForSession, (_e, sessionId: string) =>
    notificationCenter().markReadForSession(sessionId),
  );
  handle(IPC.notificationMarkAllRead, () => notificationCenter().markAllRead());
  handle(IPC.notificationClearRead, () => notificationCenter().clearRead());
}
