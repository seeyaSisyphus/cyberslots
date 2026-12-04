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
import type { PetBubblePayload, PetMode, ResolvedMode } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';
import { nonTaskbarWindowOptions, applyFloatingWindowTitle } from '../windowHints';
import { resolveMode } from '../windowTheme';

const SCOPE = 'pet.bubble';

export const BUBBLE_W = 312;
export const BUBBLE_H = 80;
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
  private lastPetBounds?: { x: number; y: number; width: number; height: number };
  private isExpanded = false;
  private isHiding = false;
  private bubbleHideTimer: NodeJS.Timeout | undefined;
  private currentTheme: ResolvedMode | undefined;
  private offSettingsChanged: (() => void) | undefined;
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

    ipcMain.on(IPC.petBubbleToggleExpand, (e, expanded: boolean, height: number) => {
      if (e.sender !== this.win?.webContents) return;
      this.handleToggleExpand(!!expanded, height);
    });

    ipcMain.on(IPC.petBubblePickTask, (e, sessionId: string) => {
      if (e.sender !== this.win?.webContents) return;
      log.info(SCOPE, 'task picked in bubble', { sessionId });
      this.hideBubble();
      this.onBubblePick?.({ sessionId });
    });
    this.offSettingsChanged = this.settings.onChanged?.((next) => {
      if (this.win && !this.win.isDestroyed()) this.win.webContents.send('pet:bubble-language', next.language);
    });
  }

  private resolvedTheme(): ResolvedMode {
    return this.currentTheme ?? resolveMode(this.settings.get().themeMode ?? 'light');
  }

  /** 同步主窗口主题到气泡页面（若气泡窗已预热或打开，实时下发）。 */
  setTheme(mode: ResolvedMode): void {
    this.currentTheme = mode;
    if (this.currentPayload) {
      this.currentPayload = { ...this.currentPayload, theme: mode };
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send('pet:bubble-theme', mode);
    }
  }

  showBubble(
    payload: PetBubblePayload,
    petBounds: { x: number; y: number; width: number; height: number },
    isHoverStatus = false,
  ): void {
    if (this.settings.get().pet === 'off') return;

    if (this.bubbleHideTimer) {
      clearTimeout(this.bubbleHideTimer);
      this.bubbleHideTimer = undefined;
    }
    this.isHiding = false;

    // 如果当前正展示非 hover 触发的真实通知（任务完成/审批），且本次仅为 hover 探测，不覆盖通知
    if (isHoverStatus && this.currentPayload && !this.isHoverStatus && this.win?.isVisible()) {
      this.clearDismissTimer();
      return;
    }

    const shouldExpand = !!(payload.autoExpand && (payload.tasks?.length ?? 0) > 1);
    const resolvedTheme = payload.theme ?? this.resolvedTheme();
    const enrichedPayload: PetBubblePayload = {
      ...payload,
      autoExpand: shouldExpand,
      theme: resolvedTheme,
    };

    this.currentPayload = enrichedPayload;
    this.isHoverStatus = isHoverStatus;
    this.lastPetBounds = petBounds;
    this.isExpanded = shouldExpand;
    this.clearDismissTimer();

    if (!this.win || this.win.isDestroyed()) {
      this.create();
    }
    if (!this.win) return;

    // 若悬停多任务默认直展，先按任务条数估算高度并重算坐标，避免首帧 80px 闪跳后再抬升。
    const initialH = shouldExpand
      ? Math.max(BUBBLE_H, Math.min(320, 62 + Math.min(enrichedPayload.tasks?.length ?? 2, 4) * 52))
      : BUBBLE_H;
    const { x, y, arrow, arrowOffset } = this.calculatePosition(petBounds, initialH);
    this.win.setBounds({ x, y, width: BUBBLE_W, height: initialH });

    this.win.webContents.send(IPC.petBubbleShow, {
      ...enrichedPayload,
      arrow,
      arrowOffset,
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
  isHoverActive(): boolean {
    return !!(this.currentPayload && this.isHoverStatus && this.win && !this.win.isDestroyed() && this.win.isVisible());
  }
  updatePosition(petBounds: { x: number; y: number; width: number; height: number }): void {
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;
    this.lastPetBounds = petBounds;
    const currentH = this.isExpanded ? this.win.getBounds().height : BUBBLE_H;
    const { x, y, arrow, arrowOffset } = this.calculatePosition(petBounds, currentH);
    this.win.setPosition(x, y);
    this.win.webContents.send('pet:bubble-arrow', { arrow, arrowOffset });
  }

  /** 实时更新气泡正文（运行中流式动态同步，零重载闪烁；多任务同步刷新对应行）。 */
  updateBodyText(body: string, sessionId?: string): void {
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible() || !this.currentPayload) return;
    const isPrimary = !sessionId || this.currentPayload.sessionId === sessionId;
    const matchedTask = sessionId
      ? this.currentPayload.tasks?.find((t) => t.id === sessionId)
      : undefined;
    if (!isPrimary && !matchedTask) return;
    if (isPrimary) this.currentPayload.body = body;
    if (matchedTask) matchedTask.body = body;
    this.win.webContents.send('pet:bubble-update-body', { body, sessionId });
  }

  getCurrentSessionId(): string | undefined {
    return this.currentPayload?.sessionId;
  }
  hideBubble(immediate = false): void {
    this.clearDismissTimer();
    this.currentPayload = undefined;
    this.isHoverStatus = false;
    this.isHovered = false;
    this.isExpanded = false;

    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;

    if (immediate) {
      if (this.bubbleHideTimer) {
        clearTimeout(this.bubbleHideTimer);
        this.bubbleHideTimer = undefined;
      }
      this.isHiding = false;
      this.win.hide();
      log.info(SCOPE, 'bubble hidden immediately');
      return;
    }

    if (this.isHiding) return;
    this.isHiding = true;
    this.win.webContents.send('pet:bubble-closing');

    this.bubbleHideTimer = setTimeout(() => {
      this.bubbleHideTimer = undefined;
      this.isHiding = false;
      if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
        this.win.hide();
        log.info(SCOPE, 'bubble hidden with leaving animation');
      }
    }, 160);
  }
  applyMode(mode: PetMode): void {
    if (mode === 'off') {
      this.hideBubble(true);
    } else if (this.win && !this.win.isDestroyed()) {
      this.win.setAlwaysOnTop(mode === 'overlay');
    }
  }
  getWindow(): BrowserWindow | undefined {
    return this.win;
  }


  destroy(): void {
    this.offSettingsChanged?.();
    this.offSettingsChanged = undefined;
    this.clearDismissTimer();
    if (this.bubbleHideTimer) {
      clearTimeout(this.bubbleHideTimer);
      this.bubbleHideTimer = undefined;
    }
    this.isHiding = false;
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = undefined;
  }
  calculatePosition(
    petBounds: { x: number; y: number; width: number; height: number },
    customH = BUBBLE_H,
  ): { x: number; y: number; arrow: 'down' | 'up'; arrowOffset: number } {
    const disp = screen.getDisplayNearestPoint({ x: petBounds.x, y: petBounds.y });
    const a = disp.workArea;

    // 水平居中于萌宠
    let x = Math.round(petBounds.x + (petBounds.width - BUBBLE_W) / 2);
    // 约束进屏幕可见工作区
    x = Math.max(a.x + 8, Math.min(x, a.x + a.width - BUBBLE_W - 8));

    // 计算萌宠中轴相对气泡窗口左侧的真实相对 X 偏移量
    const petCenterX = petBounds.x + petBounds.width / 2;
    const rawOffset = petCenterX - x;
    // 气泡卡片左右内边距 12px、圆角 14px、箭头半宽 7px，约束在安全范围内平滑吸附底边
    const arrowOffset = Math.round(Math.max(33, Math.min(rawOffset, BUBBLE_W - 33)));

    // 默认在萌宠上方（气泡小尖角朝下指向萌宠）
    let y = petBounds.y - customH - BUBBLE_GAP;
    let arrow: 'down' | 'up' = 'down';

    // 若上方超出工作区顶边界，则自适应翻转到萌宠下方（小尖角朝上）
    if (y < a.y + 4) {
      y = petBounds.y + petBounds.height + BUBBLE_GAP;
      arrow = 'up';
    }

    return { x, y, arrow, arrowOffset };
  }

  private handleToggleExpand(expanded: boolean, height: number): void {
    this.isExpanded = expanded;
    if (!this.win || this.win.isDestroyed() || !this.lastPetBounds) return;

    // 页面按真实卡片高度加上下阴影留白量高，避免字体行高差异挤掉底部内边距。
    if (expanded && !Number.isFinite(height)) return;
    const targetH = expanded ? Math.max(BUBBLE_H, Math.min(Math.ceil(height), 320)) : BUBBLE_H;

    const { x, y, arrow, arrowOffset } = this.calculatePosition(this.lastPetBounds, targetH);
    this.win.setBounds({ x, y, width: BUBBLE_W, height: targetH });
    this.win.webContents.send('pet:bubble-arrow', { arrow, arrowOffset });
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

  /** 静默预载气泡窗口（萌宠就绪时提前完成 loadFile，杜绝首次 hover 冷启动延迟）。 */
  warmup(): void {
    if (this.settings.get().pet === 'off') return;
    if (!this.win || this.win.isDestroyed()) {
      this.create();
    }
  }

  private create(): void {
    if (this.win && !this.win.isDestroyed()) return;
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
      // 不占任务栏/Dock：Linux 下 skipTaskbar 是 no-op，靠 toolbar 类型（见 windowHints）。
      ...nonTaskbarWindowOptions(),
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
    // 专属窗口名：合成器（如 picom 的圆角/阴影/背景模糊）按名精确排除本浮窗（见 windowHints）。
    applyFloatingWindowTitle(this.win, 'bubble');
    this.win.webContents.on('did-finish-load', () => {
      if (!this.win || this.win.isDestroyed()) return;
      this.win.webContents.send('pet:bubble-theme', this.resolvedTheme());
      this.win.webContents.send('pet:bubble-language', this.settings.get().language);
      if (this.currentPayload && this.win.isVisible()) {
        const petBounds = this.lastPetBounds;
        if (petBounds) {
          const targetH = this.isExpanded ? this.win.getBounds().height : BUBBLE_H;
          const { arrow, arrowOffset } = this.calculatePosition(petBounds, targetH);
          this.win.webContents.send(IPC.petBubbleShow, {
            ...this.currentPayload,
            theme: this.resolvedTheme(),
            arrow,
            arrowOffset,
          });
        }
      }
    });


    void this.win.loadFile(join(dir, 'bubble.html'), { query: { lang: this.settings.get().language } }).catch((e) => {
      log.warn(SCOPE, 'bubble page load failed', undefined, e);
    });
  }
}
