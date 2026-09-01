/**
 * 桌面萌宠窗：主窗最小化或被点失焦（点窗口外空白、被外侧程序顶到后面）时，
 * 出现在桌面（透明无边框小窗，播 resources/slotbot/f1~f4 帧动画），可拖动改位置，
 * 点击恢复主窗并隐藏自身。
 *
 * 视觉增强：
 * - 物理接触动态阴影、果冻弹性形变呼吸、黑金 BrandSpinner 星芒光环；
 * - 会话状态感知（idle / running / awaiting / error）实时下发。
 *
 * 拖动手势：pet.html 里 mousedown/mouseup（指针捕获）通知 pet:drag-start/end，
 * 主进程用 screen.getCursorScreenPoint 跟随光标移动窗口（拖出窗外也不断），
 * 松手后吸附进工作区边界并把位置持久化到 settings.petPos（下次创建等同位出现）。
 *
 * 自包含子系统：页面/帧/preload 全部在 resources/slotbot/（不经过渲染层
 * 构建，dev 直接读仓库 resources，打包经 extraResources 落到 resourcesPath）。
 * 主进程只做窗口生命周期 + minimize/blur 联动 + pet:click 路由 + 拖动管理 + 状态同步。
 */

import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { join } from 'node:path';
import { IPC } from '@shared/ipc';
import type { PetMode } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import { log } from '../log/logger';

// 帧画布 924:889 等比缩到桌面尺寸（200x192 → 100x96，按需求减半）
const PET_W = 100;
const PET_H = 96;
// 拖动期间跟随光标的采样间隔（ms）
const DRAG_TICK_MS = 16;
// 松手后吸附到工作区的最小贴边余量（防整个拖出屏幕找不回来）
const DRAG_EDGE_MARGIN = 8;

export class PetWindow {
  private win: BrowserWindow | undefined;
  // 拖动跟随状态：窗口位置 + 抓起时光标（首帧量定，兼容 devicePixelRatio）
  private dragOrigin:
    | { wx: number; wy: number; cx: number; cy: number }
    | undefined;
  private dragTimer: NodeJS.Timeout | undefined;
  private sessions: SessionManager | undefined;
  private lastStatus: 'idle' | 'running' | 'awaiting' | 'error' = 'idle';

  constructor(
    private readonly getMain: () => BrowserWindow | undefined,
    private readonly settings: SettingsStore,
    sessions?: SessionManager,
  ) {
    if (sessions) this.bindSessions(sessions);

    // pet:click 只接受来自萌宠窗自身的消息（通道无鉴权，防主渲染进程误触发）。
    ipcMain.on(IPC.petClick, (e) => {
      if (e.sender !== this.win?.webContents) return;
      log.info('pet', 'pet clicked');
      const main = this.getMain();
      if (main && !main.isDestroyed()) {
        if (main.isMinimized()) main.restore();
        main.show();
        main.focus();
      }
      this.hide();
    });
    ipcMain.on(IPC.petDragStart, (e) => {
      if (e.sender !== this.win?.webContents) return;
      this.beginDrag();
    });
    ipcMain.on(IPC.petDragEnd, (e, moved) => {
      if (e.sender !== this.win?.webContents) return;
      this.endDrag(!!moved);
    });
  }

  bindSessions(sessions: SessionManager): void {
    this.sessions = sessions;
    sessions.onMetasChanged(() => this.syncStatus());
    this.syncStatus();
  }

  syncStatus(): void {
    if (!this.sessions) return;
    const list = this.sessions.list();
    let nextStatus: 'idle' | 'running' | 'awaiting' | 'error' = 'idle';
    for (const s of list) {
      if (s.status === 'awaiting') {
        nextStatus = 'awaiting';
        break;
      }
      if (s.status === 'running' || s.status === 'starting') {
        nextStatus = 'running';
      } else if (s.status === 'error' && nextStatus === 'idle') {
        nextStatus = 'error';
      }
    }
    if (this.lastStatus !== nextStatus) {
      this.lastStatus = nextStatus;
      this.pushStatus(nextStatus);
    }
  }

  private pushStatus(status: 'idle' | 'running' | 'awaiting' | 'error'): void {
    if (this.win && !this.win.isDestroyed() && this.win.webContents) {
      this.win.webContents.send('pet:status', status);
    }
  }

  /** 绑定主窗生命周期：最小化 / 失焦（点窗口外空白弃、被外侧程序顶到后面）时显示萌宠，
   *  恢复 / 获得焦点 / 显示 / 关闭时隐藏。 */
  watch(main: BrowserWindow): void {
    main.on('minimize', () => this.show());
    main.on('blur', () => this.show());
    main.on('restore', () => this.hide());
    main.on('focus', () => this.hide());
    main.on('show', () => this.hide());
    main.on('closed', () => this.destroy());
  }

  /** 设置页切换萌宠模式即时生效：off 隐藏；desktop/overlay 切换置顶层级。 */
  applyMode(): void {
    if (this.mode() === 'off') this.hide();
    if (this.win && !this.win.isDestroyed()) {
      this.win.setAlwaysOnTop(this.mode() === 'overlay');
    }
  }

  private mode(): PetMode {
    return this.settings.get().pet;
  }

  private show(): void {
    if (this.mode() === 'off') return;
    if (!this.win) this.create();
    if (!this.win) return;
    this.syncStatus();
    if (!this.win.isVisible()) {
      this.win.showInactive(); // 不抢焦点
      log.info('pet', 'pet shown', { mode: this.mode(), status: this.lastStatus });
    }
  }

  private hide(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
      log.info('pet', 'pet hidden');
    }
  }

  private destroy(): void {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = undefined;
  }

  private beginDrag(): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.stopDragTimer();
    // 抓起点：窗口左上角 + 当时光标（相对抓取偏移 = 光标 - 窗口，首帧量定）。
    const b = this.win.getBounds();
    const c = screen.getCursorScreenPoint();
    this.dragOrigin = { wx: b.x, wy: b.y, cx: c.x, cy: c.y };
    this.dragTimer = setInterval(() => this.dragTick(), DRAG_TICK_MS);
    log.info('pet', 'pet drag start');
  }

  private dragTick(): void {
    if (!this.win || this.win.isDestroyed() || !this.dragOrigin) return;
    const c = screen.getCursorScreenPoint();
    const dx = c.x - this.dragOrigin.cx;
    const dy = c.y - this.dragOrigin.cy;
    this.win.setPosition(this.dragOrigin.wx + dx, this.dragOrigin.wy + dy);
  }

  private endDrag(moved = true): void {
    this.stopDragTimer();
    this.dragOrigin = undefined;
    // moved=false = 只是点击（未真拖动），不吸附不落盘，仅停轮询。
    if (!moved || !this.win || this.win.isDestroyed()) return;
    // 收尾吸附：把窗口拉回当前所在显示器的可见工作区内，再持久化。
    const b = this.win.getBounds();
    const pos = this.clampToWorkArea(b.x, b.y, b.width, b.height);
    this.win.setPosition(pos.x, pos.y);
    this.settings.set({ petPos: pos });
    log.info('pet', 'pet dragged', { x: pos.x, y: pos.y });
  }

  private stopDragTimer(): void {
    if (this.dragTimer) {
      clearInterval(this.dragTimer);
      this.dragTimer = undefined;
    }
  }

  /** 把窗口左上角约束到对应显示器的可见工作区内（含贴边余量，防拖丢）。 */
  private clampToWorkArea(
    wx: number,
    wy: number,
    w = PET_W,
    h = PET_H,
  ): { x: number; y: number } {
    const disp = screen.getDisplayNearestPoint({ x: wx, y: wy });
    const a = disp.workArea;
    const maxX = a.x + a.width - w - DRAG_EDGE_MARGIN;
    const maxY = a.y + a.height - h - DRAG_EDGE_MARGIN;
    return {
      x: Math.min(Math.max(wx, a.x + DRAG_EDGE_MARGIN), maxX),
      y: Math.min(Math.max(wy, a.y + DRAG_EDGE_MARGIN), maxY),
    };
  }

  private create(): void {
    const dir = app.isPackaged
      ? join(process.resourcesPath, 'slotbot')
      : join(app.getAppPath(), 'resources', 'slotbot');
    // 默认右下角；若拖过则用持久化位置（并吸附回工作区，防止配置手改到屏幕外）。
    const saved = this.settings.get().petPos;
    const init = saved
      ? this.clampToWorkArea(saved.x, saved.y)
      : (() => {
          const area = screen.getPrimaryDisplay().workArea;
          return { x: area.x + area.width - PET_W - 24, y: area.y + area.height - PET_H - 24 };
        })();
    // overlay = 置顶覆盖其他程序；desktop = 普通层级（只出现在桌面，被别的程序遮挡）。
    const alwaysOnTop = this.mode() === 'overlay';
    this.win = new BrowserWindow({
      width: PET_W,
      height: PET_H,
      x: init.x,
      y: init.y,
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
        preload: join(dir, 'pet-preload.cjs'),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    this.win.on('closed', () => {
      this.win = undefined;
    });
    this.win.webContents.on('did-finish-load', () => {
      this.pushStatus(this.lastStatus);
    });
    void this.win.loadFile(join(dir, 'pet.html')).catch((e) => {
      log.warn('pet', 'pet page load failed', { dir }, e);
    });
  }
}
