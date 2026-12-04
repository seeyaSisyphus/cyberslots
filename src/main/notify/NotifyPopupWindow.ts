/**
 * NotifyPopupWindow — 失焦时替代 OS toast 的品牌化悬浮窗。
 *
 * 自定义无边框 BrowserWindow，加载 resources/notify-popup/notify-popup.html，
 * 外观复刻渲染层 NotificationBanner（品牌标识 + 语义色条 + 圆角卡片），
 * 定位在主显示器右下角。showInactive() 无焦显示不抢焦点。
 *
 * 复用窗口：快速连续弹多条时只更新内容 + 重置定时器（避免窗口频繁创建闪烁）。
 */

import { BrowserWindow, ipcMain, screen } from 'electron';
import { join } from 'node:path';
import { app } from 'electron';

import type { NotificationCenterItem, ResolvedMode } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { resolveMode } from '../windowTheme';
import { log } from '../log/logger';
import { nonTaskbarWindowOptions } from '../windowHints';

const SCOPE = 'notification';
/** 卡片铺满整窗，不再为阴影溢出预留透明边（透明窗口会禁用 ClearType）。 */
const POPUP_W = 360;
/** 品牌栏 44 + 双行内容 70 ≈ 114；留 10px 余量应对 Windows 字体度量差异。 */
const POPUP_H = 124;
const MARGIN = 16;
/** 与 notify-popup.html 的 --bg-panel 保持一致；不透明底是子像素文字渲染的前提。 */
const POPUP_BG: Record<ResolvedMode, string> = {
  light: '#f6f4f2',
  white: '#f3f4f6',
  dark: '#242220',
};
/**
 * 卡死兜底时间：正常的自动消失（4.5s、悬停暂停）由弹窗页面自己负责
 * （见 notify-popup.html），主进程这个定时器只在页面加载失败/脚本卡死、
 * dismiss 永远到不了的时候强制关窗，防止置顶废窗滞留。
 */
const FAILSAFE_MS = 30_000;

interface PopupItem extends NotificationCenterItem {
  onPick?: () => void;
}

export class NotifyPopupWindow {
  private win: BrowserWindow | undefined;
  private timer: NodeJS.Timeout | undefined;
  private pendingItem: PopupItem | undefined;

  constructor(private readonly settings: SettingsStore) {
    ipcMain.on('notify-popup:dismiss', () => this.close());
    ipcMain.on('notify-popup:pick', () => {
      const onPick = this.pendingItem?.onPick;
      this.close();
      onPick?.();
    });
  }

  show(item: PopupItem): void {
    clearTimeout(this.timer);
    this.pendingItem = item;

    if (this.win && !this.win.isDestroyed()) {
      this.sendShow(item);
    } else {
      this.create();
    }

    this.timer = setTimeout(() => this.close(), FAILSAFE_MS);
  }

  /** 实时同步已打开通知弹窗的外观主题（跟随系统或手动切换主题时生效）。 */
  setTheme(mode: ResolvedMode): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.setBackgroundColor(POPUP_BG[mode] ?? POPUP_BG.light);
    this.win.webContents.send('notify-popup:theme', mode);
  }

  // ------------------------------------------------------------ 内部

  private create(): void {
    const dir = app.isPackaged
      ? join(process.resourcesPath, 'notify-popup')
      : join(app.getAppPath(), 'resources', 'notify-popup');

    const { x, y } = this.position();
    const theme = resolveMode(this.settings.get().themeMode);

    this.win = new BrowserWindow({
      width: POPUP_W,
      height: POPUP_H,
      x,
      y,
      frame: false,
      roundedCorners: false,
      // 透明窗口在 Windows/Chromium 下必定退化为灰阶文字渲染（CSS 无法补救），
      // 必须用不透明窗口 + 随主题背景色才能拿到 ClearType 子像素渲染。
      transparent: false,
      backgroundColor: POPUP_BG[theme] ?? POPUP_BG.light,
      resizable: false,
      minimizable: false,
      maximizable: false,
      alwaysOnTop: true,
      // 不占任务栏/Dock：Linux 下 skipTaskbar 是 no-op，靠 toolbar 类型（见 windowHints）。
      ...nonTaskbarWindowOptions(),
      // 不设 focusable:false — Windows 上会导致窗口无法接收鼠标事件。
      // 改用 showInactive() 无焦显示，用户主动点击时才自然获焦。
      hasShadow: false,
      show: false,
      webPreferences: {
        preload: join(dir, 'notify-popup-preload.cjs'),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    // Win11 DWM 会给无边框窗口自动加圆角；用户要求通知窗为直角。
    // 显式设置整窗矩形 region，让四角按窗口矩形硬裁（Win10 下为幂等操作）。
    if (process.platform === 'win32') {
      try {
        this.win.setShape([{ x: 0, y: 0, width: POPUP_W, height: POPUP_H }]);
      } catch (err) {
        log.warn(SCOPE, 'notify popup setShape failed', undefined, err);
      }
    }

    this.win.on('closed', () => {
      this.win = undefined;
      this.pendingItem = undefined;
    });

    // 本地捕获 win：then 回调时 this.win 可能已被替换/关闭。
    const win = this.win;
    void win.loadFile(join(dir, 'notify-popup.html')).then(() => {
      if (this.win !== win || win.isDestroyed()) return;
      // 发最新 pendingItem 而非创建时的 item：页面加载期间到达的新通知经
      // 复用路径 sendShow 会丢失（webContents 未就绪），这里以最新为准兜底，
      // 避免「显示的是 A、点击跳到 B」的内容错配。
      const latest = this.pendingItem;
      if (!latest) {
        this.close();
        return;
      }
      this.sendShow(latest);
      win.showInactive();
    }).catch((e) => {
      log.warn(SCOPE, 'notify popup load failed', undefined, e);
    });
  }

  private sendShow(item: NotificationCenterItem): void {
    const theme = resolveMode(this.settings.get().themeMode);
    // 复用窗口跨主题切换时同步窗口底色，避免旧主题底色残留。
    this.win?.setBackgroundColor(POPUP_BG[theme] ?? POPUP_BG.light);
    this.win?.webContents.send('notify-popup:show', {
      title: item.title,
      body: item.body,
      kind: item.kind,
      theme,
    });
  }

  private position(): { x: number; y: number } {
    const area = screen.getPrimaryDisplay().workArea;
    return {
      x: area.x + area.width - POPUP_W - MARGIN,
      y: area.y + area.height - POPUP_H - MARGIN,
    };
  }

  close(): void {
    clearTimeout(this.timer);
    if (this.win && !this.win.isDestroyed()) {
      this.win.close();
    }
    this.win = undefined;
    this.pendingItem = undefined;
  }
}
