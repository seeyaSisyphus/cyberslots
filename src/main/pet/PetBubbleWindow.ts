/**
 * 桌面萌宠气泡伴随窗：依附于萌宠本体窗口上方（自适应翻转），
 * 用于弹出任务完成、需要审批、运行中步骤摘要与空闲互动。
 *
 * 架构特性（见同类双窗解耦）：
 * - 独立透明无边框窗口，平时 hide() 绝对不阻挡桌面点击；
 * - 收到气泡通知时 showInactive() 无焦展现，不抢占主屏幕焦点；
 * - 拖动萌宠时位置实时平移跟随；
 * - 鼠标悬停暂停倒计时，移开后延时淡出；
 * - 点击气泡唤醒主窗口并直达会话。
 */

import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { join } from 'node:path';
import { IPC } from '@shared/ipc';
import type { PetBubblePayload, PetMode } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';

const SCOPE = 'pet.bubble';

export const BUBBLE_W = 260;
export const BUBBLE_H = 76;
const BUBBLE_GAP = 6;
const DEFAULT_DURATION_MS = 6500;

export interface PetBubbleClickEvent {
  sessionId?: string;
  requestId?: string;
}

export class PetBubbleWindow {
  private win: BrowserWindow | undefined;
  private dismissTimer: NodeJS.Timeout | undefined;
  private currentPayload: PetBubblePayload | undefined;
  private onBubblePick?: (event: PetBubbleClickEvent) => void;
  private isHovered = false;
  private isHoverStatus = false;
  constructor(
    private readonly settings: SettingsStore,
    onPick?: (event: PetBubbleClickEvent) => void,
  ) {
    this.onBubblePick = onPick;

    ipcMain.on(IPC.petBubbleClick, (e) => {
      if (e.sender !== this.win?.webContents) return;
      const payload = this.currentPayload;
      log.info(SCOPE, 'bubble clicked', { id: payload?.id, sessionId: payload?.sessionId });
      this.hideBubble();
      if (payload) {
        this.onBubblePick?.({
          sessionId: payload.sessionId,
          requestId: payload.requestId,
        });
      }
    });

    ipcMain.on(IPC.petBubbleDismiss, (e) => {
      if (e.sender !== this.win?.webContents) return;
      this.hideBubble();
    });

    ipcMain.on('pet:bubble-hover', (e, hovering: boolean) => {
      if (e.sender !== this.win?.webContents) return;
      this.isHovered = !!hovering;
      if (this.isHovered) {
        this.clearDismissTimer();
      } else {
        this.startDismissTimer(this.isHoverStatus ? 350 : 1800);
      }
    });
  }

  showBubble(
    payload: PetBubblePayload,
    petBounds: { x: number; y: number; width: number; height: number },
    isHoverStatus = false,
  ): void {
    if (this.settings.get().pet === 'off') return;

    // 如果当前正展示非 hover 触发的真实通知（任务完成/审批），且本次仅为 hover 探测，不覆盖通知
    if (isHoverStatus && this.currentPayload && !this.isHoverStatus && this.win?.isVisible()) {
      this.clearDismissTimer();
      return;
    }

    this.currentPayload = payload;
    this.isHoverStatus = isHoverStatus;
    this.clearDismissTimer();

    if (!this.win || this.win.isDestroyed()) {
      this.create();
    }
    if (!this.win) return;

    const { x, y, arrow } = this.calculatePosition(petBounds);
    this.win.setPosition(x, y);

    this.win.webContents.send(IPC.petBubbleShow, {
      ...payload,
      arrow,
    });

    if (!this.win.isVisible()) {
      this.win.showInactive();
    }

    // 仅非 hover 气泡自动计时淡出；hover 气泡随鼠标离开萌宠和气泡触发淡出
    if (!isHoverStatus) {
      const duration = payload.duration ?? (payload.kind === 'awaiting' ? 14000 : DEFAULT_DURATION_MS);
      this.startDismissTimer(duration);
    }
    log.info(SCOPE, 'bubble shown', { id: payload.id, kind: payload.kind, title: payload.title, isHoverStatus });
  }

  hideHoverBubble(): void {
    if (this.isHoverStatus && !this.isHovered) {
      // 给 280ms 宽限时间，便于用户光标从萌宠平移进入气泡内点击
      this.startDismissTimer(280);
    }
  }

  isNotificationActive(): boolean {
    return !!(this.currentPayload && !this.isHoverStatus && this.win && !this.win.isDestroyed() && this.win.isVisible());
  }
  updatePosition(petBounds: { x: number; y: number; width: number; height: number }): void {
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;
    const { x, y, arrow } = this.calculatePosition(petBounds);
    this.win.setPosition(x, y);
    this.win.webContents.send('pet:bubble-arrow', arrow);
  }

  hideBubble(): void {
    this.clearDismissTimer();
    this.currentPayload = undefined;
    this.isHoverStatus = false;
    this.isHovered = false;
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
      log.info(SCOPE, 'bubble hidden');
    }
  }

  applyMode(mode: PetMode): void {
    if (mode === 'off') {
      this.hideBubble();
    } else if (this.win && !this.win.isDestroyed()) {
      this.win.setAlwaysOnTop(mode === 'overlay');
    }
  }
  getWindow(): BrowserWindow | undefined {
    return this.win;
  }


  destroy(): void {
    this.clearDismissTimer();
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = undefined;
  }

  // ------------------------------------------------------------ 内部计算
  private calculatePosition(petBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): { x: number; y: number; arrow: 'down' | 'up' } {
    const disp = screen.getDisplayNearestPoint({ x: petBounds.x, y: petBounds.y });
    const a = disp.workArea;

    // 水平居中于萌宠
    let x = Math.round(petBounds.x + (petBounds.width - BUBBLE_W) / 2);
    // 约束进屏幕可见工作区
    x = Math.max(a.x + 8, Math.min(x, a.x + a.width - BUBBLE_W - 8));

    // 默认在萌宠上方（气泡小尖角朝下指向萌宠）
    let y = petBounds.y - BUBBLE_H - BUBBLE_GAP;
    let arrow: 'down' | 'up' = 'down';

    // 若上方超出工作区顶边界，则自适应翻转到萌宠下方（小尖角朝上）
    if (y < a.y + 4) {
      y = petBounds.y + petBounds.height + BUBBLE_GAP;
      arrow = 'up';
    }

    return { x, y, arrow };
  }

  private startDismissTimer(ms: number): void {
    this.clearDismissTimer();
    this.dismissTimer = setTimeout(() => {
      this.hideBubble();
    }, ms);
  }

  private clearDismissTimer(): void {
    if (this.dismissTimer) {
      clearTimeout(this.dismissTimer);
      this.dismissTimer = undefined;
    }
  }

  private create(): void {
    const dir = app.isPackaged
      ? join(process.resourcesPath, 'slotbot')
      : join(app.getAppPath(), 'resources', 'slotbot');

    const alwaysOnTop = this.settings.get().pet === 'overlay';

    this.win = new BrowserWindow({
      width: BUBBLE_W,
      height: BUBBLE_H,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      alwaysOnTop,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        preload: join(dir, 'bubble-preload.cjs'),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    this.win.on('closed', () => {
      this.win = undefined;
    });

    void this.win.loadFile(join(dir, 'bubble.html')).catch((e) => {
      log.warn(SCOPE, 'bubble page load failed', undefined, e);
    });
  }
}
