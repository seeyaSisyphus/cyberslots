/**
 * 桌面萌宠窗：主窗最小化或被点失焦（点窗口外空白、被外侧程序顶到后面）时，
 * 出现在桌面（透明无边框小窗，播 resources/slotbot/f1~f4 帧动画），可拖动改位置，
 * 点击恢复主窗并隐藏自身。
 *
 * 视觉增强：
 * - 物理接触动态阴影、果冻弹性形变呼吸、黑金 BrandSpinner 星芒光环；
 * - 动态面屏 LED 表情（idle / running / analyzing / awaiting / completed / error / dragging）；
 * - 双窗解耦头顶气泡伴随窗（PetBubbleWindow），任务完成庆祝、审批提醒与工作摘要。
 *
 * 拖动手势：pet.html 里 mousedown/mouseup（指针捕获）通知 pet:drag-start/end，
 * 主进程用 screen.getCursorScreenPoint 跟随光标移动窗口（拖出窗外也不断），
 * 拖动期间实时带动头顶气泡平移，松手后吸附进工作区边界并把位置持久化到 settings.petPos。
 *
 * 自包含子系统：页面/帧/preload 全部在 resources/slotbot/（不经过渲染层
 * 构建，dev 直接读仓库 resources，打包经 extraResources 落到 resourcesPath）。
 * 主进程只做窗口生命周期 + minimize/blur 联动 + pet:click 路由 + 拖动管理 + 状态与气泡同步。
 */

import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { join } from 'node:path';
import { IPC } from '@shared/ipc';
import type { PetBubblePayload, PetMode, PetMood, PetTaskItem, ResolvedMode, SessionMeta } from '@shared/types';
import {
  boardSessionLane,
  collapseChainedAncestors,
  isBoardCandidateSession,
} from '@shared/boardSessions';
import {
  NO_HOST_RACE,
  indexRacesByHost,
  resolveSessionActivity,
  summarizeHostRaces,
  type HostRaceSummary,
  type SessionActivitySnapshot,
} from '@shared/sessionActivity';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { DomainEventBus } from '../app/domainEventBus';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import { notificationCenter } from '../notify/NotificationCenter';
import type { NotificationCenterItem } from '@shared/types';
import type { DevicePerformanceMetrics } from '@shared/deviceMetrics';
import { L } from '../i18n';
import { getDeviceMonitor } from '../system/deviceMonitor';
import { log } from '../log/logger';
import { nonTaskbarWindowOptions, applyFloatingWindowTitle } from '../windowHints';
import { resolveMode } from '../windowTheme';
import { PetBubbleWindow } from './PetBubbleWindow';

// 帧画布 924:889 等比缩到桌面尺寸（200x192 → 100x96，按需求减半）
export const PET_W = 100;
export const PET_H = 96;
// 拖动期间跟随光标的采样间隔（ms）
const DRAG_TICK_MS = 16;
// 松手后吸附到工作区的最小贴边余量（防整个拖出屏幕找不回来）
const DRAG_EDGE_MARGIN = 8;

/** 萌宠只读赛马投影端口（RaceManager.viewModels 的结构子集）。 */
export interface PetRaceSource {
  viewModels(opts: { includeBodies: false }): readonly RaceViewModel[];
}

/** 领域事件总线的最小只读订阅面（race.updated → 立即 syncStatus）。 */
export type PetRaceEventBus = Pick<DomainEventBus, 'on'>;

interface BoardActivityRow {
  session: SessionMeta;
  lane: ReturnType<typeof boardSessionLane>;
  activity: SessionActivitySnapshot;
  hostRace: HostRaceSummary;
}

export class PetWindow {
  private win: BrowserWindow | undefined;
  // 拖动跟随状态：窗口位置 + 抓起时光标（首帧量定，兼容 devicePixelRatio）
  private dragOrigin:
    | { wx: number; wy: number; cx: number; cy: number }
    | undefined;
  private dragTimer: NodeJS.Timeout | undefined;
  private sessions: SessionManager | undefined;
  private raceSource: PetRaceSource | undefined;
  private offRaceUpdated?: () => void;
  private lastMood: PetMood = 'idle';
  private tempMoodTimer: NodeJS.Timeout | undefined;
  private readonly bubble: PetBubbleWindow;
  private offNotification?: () => void;
  private offLiveActivity?: () => void;
  private hideTimer: NodeJS.Timeout | undefined;
  private offDeviceOverload?: () => void;
  private offDeviceNormal?: () => void;
  private isHiding = false;

  constructor(
    private readonly getMain: () => BrowserWindow | undefined,
    private readonly settings: SettingsStore,
    sessions?: SessionManager,
  ) {
    this.bubble = new PetBubbleWindow(this.settings, ({ sessionId }) => {
      this.focusMain(sessionId);
    });
    this.bubble.setTheme(resolveMode(this.settings.get().themeMode ?? 'light'));

    if (sessions) this.bindSessions(sessions);

    try {
      this.offNotification = notificationCenter().onNotification((item) => {
        this.handleNotification(item);
      });
    } catch (err) {
      log.warn('pet', 'subscribe notificationCenter failed', undefined, err);
    }
    try {
      this.offDeviceOverload = getDeviceMonitor().onOverload((metrics) => {
        this.handleDeviceOverload(metrics);
      });
      this.offDeviceNormal = getDeviceMonitor().onNormal(() => {
        this.syncStatus();
      });
    } catch (err) {
      log.warn('pet', 'subscribe deviceMonitor failed', undefined, err);
    }

    // pet:click 只接受来自萌宠窗自身的消息（通道无鉴权，防主渲染进程误触发）。
    ipcMain.on(IPC.petClick, (e) => {
      if (e.sender !== this.win?.webContents) return;
      log.info('pet', 'pet clicked');
      this.focusMain();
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
    ipcMain.on(IPC.petHover, (e, hovering: boolean) => {
      if (e.sender !== this.win?.webContents) return;
      this.handlePetHover(!!hovering);
    });
  }

  private getMainWin(): BrowserWindow | undefined {
    const injected = this.getMain?.();
    if (injected && !injected.isDestroyed()) return injected;
    return BrowserWindow.getAllWindows().find(
      (w) => !w.isDestroyed() && w !== this.win && w !== this.bubble.getWindow(),
    );
  }

  private focusMain(sessionId?: string): void {
    const main = this.getMainWin();
    if (main && !main.isDestroyed()) {
      if (main.isMinimized()) main.restore();
      if (!main.isVisible()) main.show();
      main.focus();
      if (sessionId) {
        main.webContents.send(IPC.sessionActivate, sessionId);
        log.info('pet', 'activate session', { sessionId });
      }
    }
  }

  /** 同步主窗口外观主题到萌宠伴随气泡。 */
  setTheme(mode: ResolvedMode): void {
    this.bubble.setTheme(mode);
  }

  private handlePetHover(hovering: boolean): void {
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;

    if (hovering) {
      if (this.bubble.isNotificationActive()) return;

      const content = this.getStatusBubbleContent();
      this.bubble.showBubble(
        {
          id: `status-${Date.now()}`,
          kind: content.kind,
          title: content.title,
          body: content.body,
          sessionId: content.sessionId,
          tasks: content.tasks,
          autoExpand: (content.tasks?.length ?? 0) > 1,
        },
        this.win.getBounds(),
        true,
      );
    } else {
      this.bubble.hideHoverBubble();
    }
  }

  /** 组装看板会话的共享活跃快照：先按 `isBoardCandidateSession` 过滤再评估活性；
   *  赛马投影只读 `includeBodies:false`，活跃态（投递中/后台运行中/宿主赛马活跃）传入以防折叠。
   *  每次调用都取最新快照（不缓存旧赛马态）。 */
  private boardActivityRows(): BoardActivityRow[] {
    const models = this.raceSource?.viewModels({ includeBodies: false }) ?? [];
    const summaries = new Map<string, HostRaceSummary>();
    for (const [hostId, list] of indexRacesByHost(models)) {
      summaries.set(hostId, summarizeHostRaces(list));
    }
    const candidates = (this.sessions?.list() ?? []).filter(isBoardCandidateSession);
    const snapshotById = new Map<string, { activity: SessionActivitySnapshot; hostRace: HostRaceSummary }>();
    const activeIds = new Set<string>();
    for (const session of candidates) {
      const hostRace = summaries.get(session.id) ?? NO_HOST_RACE;
      const activity = resolveSessionActivity({
        status: session.status,
        dispatching: this.sessions?.isDispatching(session.id),
        bg: this.sessions?.backgroundCountsFor(session.id),
        backgroundTasks: this.sessions?.backgroundTasksSnapshot(session.id)?.tasks,
        interrupted: Boolean(session.interrupted),
        hostRace,
      });
      snapshotById.set(session.id, { activity, hostRace });
      if (activity.inFlight || activity.bgRunning || activity.raceActive) activeIds.add(session.id);
    }
    return collapseChainedAncestors(candidates, activeIds.size > 0 ? { activeIds } : undefined).map((session) => {
      const { activity, hostRace } = snapshotById.get(session.id)!;
      return {
        session,
        lane: boardSessionLane(session, activity.inFlight, activity.bgRunning),
        activity,
        hostRace,
      };
    });
  }

  /** 单会话任务类别：awaiting > error > working（与既有仲裁同序）。
   *  仅赛马宿主也纳入：running → working、awaiting → awaiting、interrupted → error。 */
  private boardTaskKind(row: BoardActivityRow): PetTaskItem['kind'] | null {
    const { session, lane, activity } = row;
    if (
      (lane === 'inbox' && session.status === 'awaiting') ||
      (activity.displayPhase === 'awaiting' && activity.source === 'race')
    ) {
      return 'awaiting';
    }
    if (lane === 'inbox' || lane === 'interrupted' || activity.isInterrupted) return 'error';
    if (lane === 'running' || activity.isRunning) return 'working';
    return null;
  }

  private getActiveTasks(): PetTaskItem[] {
    const tasks: PetTaskItem[] = [];

    for (const row of this.boardActivityRows()) {
      const kind = this.boardTaskKind(row);
      if (!kind) continue;
      const s = row.session;
      if (kind === 'awaiting') {
        tasks.push({
          id: s.id,
          title: s.title || L('等待你的审批', 'Awaiting your approval'),
          kind: 'awaiting',
          body: L('有权限或方案待确认 · 点击快速处理', 'Permission or plan needs confirmation · tap to handle'),
        });
      } else if (kind === 'error') {
        tasks.push({
          id: s.id,
          title: s.title || L('任务遇到异常中断', 'Task interrupted'),
          kind: 'error',
          body:
            s.interrupted || row.hostRace.hasInterrupted
              ? L('任务已被手动打断', 'Task was interrupted manually')
              : L('发生执行报错或阻断 · 点击排查问题', 'Execution error or blockage · tap to inspect'),
        });
      } else {
        const live = this.sessions?.getLiveSnippet(s.id);
        tasks.push({
          id: s.id,
          title: s.title || L('正在执行任务中', 'Task in progress'),
          kind: 'working',
          body: live || L('正在思考与处理任务…', 'Thinking and working on the task…'),
        });
      }
    }

    // 紧迫度仲裁排序：待审批 (0) > 报错中断 (1) > 运行中 (2)
    const rank: Record<PetTaskItem['kind'], number> = { awaiting: 0, error: 1, working: 2 };
    tasks.sort((a, b) => rank[a.kind] - rank[b.kind]);
    return tasks;
  }

  private getStatusBubbleContent(): {
    title: string;
    body: string;
    kind: 'info' | 'working' | 'analyzing' | 'awaiting' | 'completed' | 'error';
    sessionId?: string;
    tasks?: PetTaskItem[];
  } {
    const activeTasks = this.getActiveTasks();

    const top = activeTasks[0];
    if (top) {
      return {
        title: top.title,
        body: top.body,
        kind: top.kind,
        sessionId: top.id,
        tasks: activeTasks.length > 1 ? activeTasks : undefined,
      };
    }

    if (this.lastMood === 'completed') {
      return {
        title: L('任务已圆满完成 ✦', 'Task completed ✦'),
        body: L('最新轮次结果就绪 · 点击查看', 'Latest results are ready · tap to view'),
        kind: 'completed',
      };
    }

    if (this.lastMood === 'analyzing') {
      return {
        title: L('正在深度思考中…', 'Deep in thought…'),
        body: L('正在分析上下文与策略 · 请稍候', 'Analyzing context and strategy · please wait'),
        kind: 'analyzing',
      };
    }

    return {
      title: L('SlotBot 伴侣 · 待命中 ✦', 'SlotBot companion · standing by ✦'),
      body: L('所有引擎就绪 · 点击随时唤醒主界面', 'All engines ready · tap to open the main window'),
      kind: 'info',
    };
  }

  bindSessions(sessions: SessionManager): void {
    this.sessions = sessions;
    sessions.onMetasChanged(() => this.syncStatus());
    this.offLiveActivity = sessions.onLiveActivity((sessionId, snippet) => {
      this.handleLiveActivity(sessionId, snippet);
    });
    this.syncStatus();
  }

  /** 绑定赛马只读投影与 race.updated 事件：每次状态收集都取最新 viewModels，
   *  事件到达即 syncStatus。重复绑定先退旧 listener（destroy 成对退订）。 */
  bindRaces(raceSource: PetRaceSource, domainBus: PetRaceEventBus): void {
    this.raceSource = raceSource;
    this.offRaceUpdated?.();
    this.offRaceUpdated = domainBus.on('race.updated', () => this.syncStatus());
    this.syncStatus();
  }

  private handleLiveActivity(sessionId: string, snippet: string): void {
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;
    if (this.bubble.isHoverActive() || this.bubble.isNotificationActive()) {
      this.bubble.updateBodyText(snippet, sessionId);
    }
  }

  syncStatus(): void {
    if (!this.sessions) return;
    // 如果处于临时庆祝/报错等心境期，先不打断动画
    if (this.tempMoodTimer) return;

    let nextMood: PetMood = 'idle';
    for (const row of this.boardActivityRows()) {
      const kind = this.boardTaskKind(row);
      if (kind === 'awaiting') {
        nextMood = 'awaiting';
        break;
      }
      if (kind === 'working') {
        nextMood = 'running';
      } else if (kind === 'error' && nextMood === 'idle') {
        nextMood = 'error';
      }
    }
    if (this.lastMood !== nextMood) {
      this.lastMood = nextMood;
      this.pushMood(nextMood);
    }
  }

  /** 下发心境给萌宠窗（通过新通道 pet:mood 与原有兼容通道 pet:status）。 */
  private pushMood(mood: PetMood): void {
    if (this.win && !this.win.isDestroyed() && this.win.webContents) {
      this.win.webContents.send(IPC.petMood, mood);
      this.win.webContents.send('pet:status', mood);
    }
  }

  /** 触发临时心境（如完成大奖庆祝），持续 durationMs 后自然切回基准心境。 */
  private setTempMood(mood: PetMood, durationMs: number): void {
    if (this.tempMoodTimer) {
      clearTimeout(this.tempMoodTimer);
      this.tempMoodTimer = undefined;
    }
    this.lastMood = mood;
    this.pushMood(mood);
    this.tempMoodTimer = setTimeout(() => {
      this.tempMoodTimer = undefined;
      this.syncStatus();
    }, durationMs);
  }

  /** 处理通知中心产生的新通知（当萌宠可见时，联动神态并弹出头顶气泡）。 */
  private handleNotification(item: NotificationCenterItem): void {
    if (this.mode() === 'off') return;
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;

    if (item.kind === 'taskComplete') {
      // 任务完成：庆祝大笑跳跃 + 爆散金粉粒子 + 弹出完成气泡
      this.setTempMood('completed', 3800);
      this.showBubble({
        id: item.id,
        kind: 'completed',
        title: item.title,
        body: item.body,
        sessionId: item.sessionId,
        duration: 6000,
      });
    } else if (item.kind === 'question') {
      // 需要确认：急切招手眨眼 + 弹出审批气泡
      this.pushMood('awaiting');
      this.showBubble({
        id: item.id,
        kind: 'awaiting',
        title: item.title,
        body: item.body,
        sessionId: item.sessionId,
        requestId: item.requestId,
        duration: 15000,
      });
    } else if (item.kind === 'error') {
      // 出错：眩晕眼 + 机身震颤 + 报错气泡
      this.setTempMood('error', 4200);
      this.showBubble({
        id: item.id,
        kind: 'error',
        title: item.title,
        body: item.body,
        sessionId: item.sessionId,
        duration: 7500,
      });
    }
  }
  private handleDeviceOverload(metrics: DevicePerformanceMetrics): void {
    if (this.mode() === 'off') return;
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;

    this.setTempMood('error', 5000);
    this.showBubble({
      id: `dev-overload-${metrics.timestamp}`,
      kind: 'error',
      title: L('电脑高负载运转中 ⚡', 'High system load ⚡'),
      body: L(`CPU ${metrics.cpuPercent}% · 内存 ${metrics.memoryPercent}%`, `CPU ${metrics.cpuPercent}% · memory ${metrics.memoryPercent}%`),
      duration: 6500,
    });
  }

  /** 弹出萌宠头顶气泡。 */
  showBubble(payload: PetBubblePayload): void {
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;
    this.bubble.showBubble(payload, this.win.getBounds());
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
    const m = this.mode();
    if (m === 'off') {
      this.hide();
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.setAlwaysOnTop(m === 'overlay');
    }
    this.bubble.applyMode(m);
  }

  private mode(): PetMode {
    return this.settings.get().pet;
  }

  private show(): void {
    if (this.mode() === 'off') return;
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = undefined;
      this.isHiding = false;
    }
    if (!this.win) this.create();
    if (!this.win) return;
    this.syncStatus();
    this.bubble.warmup();
    if (!this.win.isVisible()) {
      this.win.showInactive(); // 不抢焦点
      this.win.webContents.send('pet:entering');
      log.info('pet', 'pet shown', { mode: this.mode(), status: this.lastMood });
    }
  }

  private hide(immediate = false): void {
    this.bubble.hideBubble();
    if (this.tempMoodTimer) {
      clearTimeout(this.tempMoodTimer);
      this.tempMoodTimer = undefined;
    }
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;

    if (immediate) {
      if (this.hideTimer) {
        clearTimeout(this.hideTimer);
        this.hideTimer = undefined;
      }
      this.isHiding = false;
      this.win.hide();
      log.info('pet', 'pet hidden immediately');
      return;
    }

    if (this.isHiding) return;
    this.isHiding = true;
    this.win.webContents.send('pet:leaving');

    this.hideTimer = setTimeout(() => {
      this.hideTimer = undefined;
      this.isHiding = false;
      if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
        this.win.hide();
        log.info('pet', 'pet hidden with dive-out animation');
      }
    }, 200);
  }

  private destroy(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = undefined;
    }
    this.isHiding = false;
    this.bubble.destroy();
    this.offNotification?.();
    this.offLiveActivity?.();
    this.offRaceUpdated?.();
    this.offRaceUpdated = undefined;
    this.offDeviceOverload?.();
    this.offDeviceNormal?.();
    if (this.tempMoodTimer) {
      clearTimeout(this.tempMoodTimer);
      this.tempMoodTimer = undefined;
    }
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
    const nx = this.dragOrigin.wx + dx;
    const ny = this.dragOrigin.wy + dy;
    this.win.setPosition(nx, ny);
    this.bubble.updatePosition({ x: nx, y: ny, width: PET_W, height: PET_H });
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
    this.bubble.updatePosition({ x: pos.x, y: pos.y, width: PET_W, height: PET_H });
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
      // 不占任务栏/Dock：Linux 下 skipTaskbar 是 no-op，靠 toolbar 类型（见 windowHints）。
      ...nonTaskbarWindowOptions(),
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
    // 专属窗口名：合成器（如 picom 的圆角/阴影/背景模糊）按名精确排除本浮窗，
    // 不必连带排除 class 同为 cyberslots 的主窗（见 windowHints 的 2026-10-11 追加）。
    applyFloatingWindowTitle(this.win, 'pet');
    this.win.webContents.on('did-finish-load', () => {
      this.pushMood(this.lastMood);
    });
    void this.win.loadFile(join(dir, 'pet.html')).catch((e) => {
      log.warn('pet', 'pet page load failed', { dir }, e);
    });
  }
}
