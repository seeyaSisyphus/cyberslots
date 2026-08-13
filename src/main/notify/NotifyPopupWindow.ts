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

import type { NotificationCenterItem } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { resolveMode } from '../windowTheme';
import { log } from '../log/logger';

const SCOPE = 'notification';
/** 360 内容 + 8*2 body padding = 阴影溢出空间。 */
const POPUP_W = 376;
/** 品牌栏 ~35 + 双行内容 ~65 + body padding 16 = ~132，向上取整留余量。 */
const POPUP_H = 140;
const MARGIN = 16;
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

  // ------------------------------------------------------------ 内部

  private create(): void {
    const dir = app.isPackaged
      ? join(process.resourcesPath, 'notify-popup')
      : join(app.getAppPath(), 'resources', 'notify-popup');

    const { x, y } = this.position();

    this.win = new BrowserWindow({
      width: POPUP_W,
      height: POPUP_H,
      x,
      y,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      // 不设 focusable:false — Windows 上会导致窗口无法接收鼠标事件。
      // 改用 showInactive() 无焦显示，用户主动点击时才自然获焦。
      hasShadow: false, // 阴影由 CSS box-shadow 实现
      show: false,
      webPreferences: {
        preload: join(dir, 'notify-popup-preload.cjs'),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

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
