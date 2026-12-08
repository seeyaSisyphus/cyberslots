/**
 * NotificationCenter —— 应用内通知中心（永不丢的兜底通道）。
 *
 * 无论窗口是否聚焦，taskComplete / question / error / goal / cron 事件都先落库
 * 并全量推送渲染层；失焦时弹品牌化悬浮窗（NotifyPopupWindow 替代 OS 原生 toast），
 * 聚焦时由渲染层直接弹气泡。数据落 userData/notifications.json，容量上限
 * NOTIFY_CAP 条（超出丢最旧）。
 *
 * 只记摘要（kind/count/ms），通知正文不进本程序日志。
 */

import { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { NotificationCenterItem, NotificationKind, ResolvedMode } from '@shared/types';
import { IPC } from '@shared/ipc';
import { app } from 'electron';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';
import { reportPersistError, retainCorruptCopy, writeJsonAtomicSync } from '../util/atomicFile';
import { NotifyPopupWindow } from './NotifyPopupWindow';

const SCOPE = 'notification';
const NOTIFY_CAP = 200;

interface RecordInfo {
  kind: NotificationKind;
  title: string;
  body: string;
  sessionId?: string;
  /** question 通知对应的 permission.request 请求 id（审批完成时精确已读）。 */
  requestId?: string;
}

export class NotificationCenter {
  private items: NotificationCenterItem[] = [];
  private loaded = false;
  private readonly popup: NotifyPopupWindow;
  /** 远程控制旁路（docs/远程控制实施规格.md §4.6 #4）：push() 开头用最新
   *  items 回调一次，RemoteService 据此向手机推 notification.updated。 */
  private onChanged?: (items: NotificationCenterItem[]) => void;
  private onNotifyListeners = new Set<(item: NotificationCenterItem) => void>();

  constructor(
    settings: SettingsStore,
    private readonly getMainWindow?: () => BrowserWindow | undefined,
  ) {
    this.popup = new NotifyPopupWindow(settings);
  }

  /** 注册全量变更回调（RemoteService；undefined = 取消）。 */
  setOnChanged(cb: ((items: NotificationCenterItem[]) => void) | undefined): void {
    this.onChanged = cb;
  }

  /** 实时同步已打开通知弹窗的外观主题。 */
  setTheme(mode: ResolvedMode): void {
    this.popup.setTheme(mode);
  }

  /** 订阅单条新增通知事件（桌面萌宠等旁路消费）。返回取消订阅函数。 */
  onNotification(cb: (item: NotificationCenterItem) => void): () => void {
    this.onNotifyListeners.add(cb);
    return () => this.onNotifyListeners.delete(cb);
  }

  /** 记录一条通知：落库 + 推送渲染层 + 失焦时弹品牌化悬浮窗。 */
  record(info: RecordInfo): void {
    this.ensureLoaded();
    const item: NotificationCenterItem = {
      id: randomUUID(),
      sessionId: info.sessionId,
      kind: info.kind,
      title: info.title,
      body: info.body,
      createdAt: Date.now(),
      read: false,
      focusedAtCreate: !!BrowserWindow.getFocusedWindow(),
      requestId: info.requestId,
    };
    this.items.unshift(item);
    if (this.items.length > NOTIFY_CAP) this.items.length = NOTIFY_CAP;
    this.persist();
    this.push();
    if (!item.focusedAtCreate) this.toast(item);
    for (const listener of this.onNotifyListeners) {
      try {
        listener(item);
      } catch (err) {
        log.warn(SCOPE, 'onNotification listener error', undefined, err);
      }
    }
    log.info(SCOPE, 'recorded', { kind: info.kind, total: this.items.length, focused: item.focusedAtCreate });
  }

  /** 全部记录（最新在前）。 */
  list(): NotificationCenterItem[] {
    this.ensureLoaded();
    return this.items;
  }

  /** 单条置已读；返回最新列表。 */
  markRead(id: string): NotificationCenterItem[] {
    this.ensureLoaded();
    const it = this.items.find((x) => x.id === id);
    if (it && !it.read) {
      it.read = true;
      this.persist();
      this.push();
    }
    return this.items;
  }

  /** 某会话相关通知全部置已读（打开会话 / 会话级标已读时调用）。 */
  markReadForSession(sessionId: string): NotificationCenterItem[] {
    this.ensureLoaded();
    return this.markMatching((it) => it.sessionId === sessionId);
  }

  /** 某会话的某类通知置已读（回合收尾时清残留 question 等）。 */
  markReadForKind(sessionId: string, kind: NotificationKind): NotificationCenterItem[] {
    this.ensureLoaded();
    return this.markMatching((it) => it.sessionId === sessionId && it.kind === kind);
  }

  /** 批量将指定会话集合的指定类型通知置已读（单次遍历、至多一次落盘与推送）。 */
  markReadForSessionKinds(
    sessionIds: readonly string[],
    kinds: readonly NotificationKind[],
  ): NotificationCenterItem[] {
    this.ensureLoaded();
    if (sessionIds.length === 0 || kinds.length === 0) return this.items;
    const idSet = new Set(sessionIds.filter((id) => id.length > 0));
    const kindSet = new Set(kinds);
    if (idSet.size === 0) return this.items;
    return this.markMatching(
      (it) => typeof it.sessionId === 'string' && idSet.has(it.sessionId) && kindSet.has(it.kind),
    );
  }

  /** question 通知按 permission.request id 精确置已读。
   *  旧数据没有 requestId：仅在找不到精确匹配时，清掉同会话无 requestId 的
   *  question 通知作为迁移兜底（不误伤已带 id 的其它待审批卡）。 */
  markReadForRequest(sessionId: string, requestId: string): NotificationCenterItem[] {
    this.ensureLoaded();
    let changed = false;
    let exactFound = false;
    for (const it of this.items) {
      if (it.sessionId === sessionId && it.requestId === requestId) {
        exactFound = true;
        if (!it.read) {
          it.read = true;
          changed = true;
        }
      }
    }
    if (!exactFound) {
      for (const it of this.items) {
        if (!it.read && it.sessionId === sessionId && it.kind === 'question' && !it.requestId) {
          it.read = true;
          changed = true;
        }
      }
    }
    if (changed) {
      this.persist();
      this.push();
    }
    return this.items;
  }

  /** 全部置已读；返回最新列表。 */
  markAllRead(): NotificationCenterItem[] {
    this.ensureLoaded();
    let changed = false;
    for (const it of this.items) {
      if (!it.read) {
        it.read = true;
        changed = true;
      }
    }
    if (changed) {
      this.persist();
      this.push();
    }
    return this.items;
  }

  /** 清空已读记录（未读保留）；返回最新列表。 */
  clearRead(): NotificationCenterItem[] {
    this.ensureLoaded();
    const before = this.items.length;
    this.items = this.items.filter((x) => !x.read);
    if (this.items.length !== before) {
      this.persist();
      this.push();
    }
    return this.items;
  }

  // ------------------------------------------------------------ 内部
  private markMatching(predicate: (item: NotificationCenterItem) => boolean): NotificationCenterItem[] {
    let changed = false;
    for (const it of this.items) {
      if (!it.read && predicate(it)) {
        it.read = true;
        changed = true;
      }
    }
    if (changed) {
      this.persist();
      this.push();
    }
    return this.items;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const f = this.file();
      if (!existsSync(f)) return;
      const raw = readFileSync(f, 'utf8');
      const parsed = JSON.parse(raw) as NotificationCenterItem[];
      this.items = Array.isArray(parsed)
        ? parsed
            .filter((x) => x && typeof x.id === 'string' && typeof x.title === 'string')
            .slice(0, NOTIFY_CAP)
        : [];
    } catch (err) {
      // 损坏留证（2026-09-15 磁盘写满事故曾把本文件截成半个 JSON）。
      const kept = retainCorruptCopy(this.file());
      log.warn(SCOPE, 'notification store load failed, starting empty', { file: this.file(), kept }, err);
      this.items = [];
    }
  }

  private file(): string {
    return join(app.getPath('userData'), 'notifications.json');
  }

  private persist(): void {
    try {
      writeJsonAtomicSync(this.file(), this.items);
    } catch (err) {
      reportPersistError(SCOPE, this.file(), err);
    }
  }

  /** 全量推送渲染层（所有未销毁窗口）+ 远程旁路回调。 */
  private push(): void {
    const items = this.list();
    try {
      this.onChanged?.(items);
    } catch {
      /* 旁路异常隔离，不影响渲染层推送 */
    }
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed()) continue;
      const wc = w.webContents;
      if (wc.isLoading()) continue; // 未就绪窗口等其 init 时自行拉全量
      wc.send(IPC.notificationCenterPush, items);
    }
  }

  /** 失焦专用：品牌化悬浮窗 + 点击路由回会话（聚焦场景由渲染层气泡表达）。 */
  private toast(item: NotificationCenterItem): void {
    this.popup.show({
      ...item,
      onPick: () => {
        this.focusMainWindow();
        const wc = this.mainWindow()?.webContents;
        if (wc && !wc.isDestroyed() && item.sessionId) {
          wc.send(IPC.sessionActivate, item.sessionId);
          log.info(SCOPE, 'popup clicked, activate session', { sessionId: item.sessionId });
        }
      },
    });
  }

  /** 当前主窗口：优先注入的主窗引用（萌宠窗/通知弹窗也是 BrowserWindow，
   *  纯靠 getAllWindows 顺序兜底可能抓错）；未注入或已销毁时退化兜底。 */
  private mainWindow(): BrowserWindow | undefined {
    const injected = this.getMainWindow?.();
    if (injected && !injected.isDestroyed()) return injected;
    return BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
  }

  private focusMainWindow(): void {
    const win = this.mainWindow();
    if (!win) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  }
}

// ------------------------------------------------------------ 延迟初始化

let _nc: NotificationCenter | undefined;

/** app ready 后、首次使用前调用一次。 */
export function initNotificationCenter(
  settings: SettingsStore,
  getMainWindow?: () => BrowserWindow | undefined,
): void {
  _nc = new NotificationCenter(settings, getMainWindow);
}

/**
 * 延迟初始化的单例访问器 — 所有调用点（IPC handler / SessionManager /
 * CronService）都在 app ready 之后，先 initNotificationCenter 再访问。
 */
export function notificationCenter(): NotificationCenter {
  if (!_nc) throw new Error('NotificationCenter not initialized — call initNotificationCenter first');
  return _nc;
}

/** 安全同步当前已打开的通知悬浮窗主题（通知中心尚未初始化时静默跳过）。 */
export function syncNotificationPopupTheme(mode: ResolvedMode): void {
  _nc?.setTheme(mode);
}
