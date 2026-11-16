/**
 * 内置浏览器下载管理宿主（从 WebBrowserService 拆出）：
 *  - will-download 接线（Electron DownloadItem → WebDownloadStore 状态机）
 *  - 进度节流与计数缓存推送
 *  - 打开/显示/暂停/继续/取消/断点重试动作执行
 */
import { app, shell } from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { IPC } from '../../shared/ipc';
import type { WebDownloadCmd, WebDownloadEvent, WebDownloadItem, WebDownloadState } from '../../shared/webBrowser';
import { log } from '../log/logger';
import { noteRecordSignal } from './recordEvidence';
import { WebDownloadStore, isTerminal, uniqueTargetPath, type DownloadRecord } from './downloadStore';
import { DOWNLOAD_PUSH_MS, type WebGroup, type WebTab } from './webBrowserTypes';

export interface WebDownloadEnv {
  groups: Map<string, WebGroup>;
  activeTab: (g: WebGroup) => WebTab;
  send: (channel: string, payload: unknown) => void;
  pushState: (g: WebGroup) => void;
  findTabByWc: (webContentsId: number) => { g: WebGroup; tab: WebTab } | null;
}

function safeHost(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

export class WebDownloadHost {
  private readonly downloads = new WebDownloadStore();
  private readonly liveDownloads = new Map<string, Electron.DownloadItem>();
  private readonly dlTick = new Map<string, number>();
  private readonly dlCountsCache = new Map<string, string>();

  constructor(private readonly env: WebDownloadEnv) {}

  counts(sessionId: string): { active: number; unread: number; failed: number } {
    return this.downloads.counts(sessionId);
  }

  clearCountsCache(sessionId: string): void {
    this.dlCountsCache.delete(sessionId);
  }

  clearAll(): void {
    this.liveDownloads.clear();
    this.dlTick.clear();
    this.dlCountsCache.clear();
  }

  /** will-download 接线：登记记录 → 钉死落盘路径 → 节流推进度 → 终态收口。 */
  trackDownload(item: Electron.DownloadItem, wc: Electron.WebContents | undefined): void {
    const dlHit = wc ? this.env.findTabByWc(wc.id) : null;
    if (dlHit) noteRecordSignal(dlHit.tab, 'download', String(item.getFilename() || 'download').slice(0, 60));
    const g = this.ownerGroupOfWc(wc);
    const sessionId = g?.sessionId ?? '';
    const url = item.getURL();
    const dir = join(app.getPath('downloads'), 'CyberSlots');
    try { mkdirSync(dir, { recursive: true }); } catch { /* 目录不可写时让 Electron 走默认路径 */ }
    const name = item.getFilename() || `download-${Date.now()}`;
    const target = uniqueTargetPath(dir, name, existsSync);
    item.setSavePath(target);
    const rec = this.downloads.add({
      sessionId,
      filename: name,
      host: safeHost(url),
      url,
      savePath: target,
      totalBytes: item.getTotalBytes(),
      wcId: wc && !wc.isDestroyed() ? wc.id : 0,
      startedAt: Date.now(),
    });
    this.liveDownloads.set(rec.id, item);
    // 进度：updated 触发极频 → 节流推送；状态流转（暂停 / 可续传能力变化）恒推。
    item.on('updated', () => {
      const cur = this.downloads.get(rec.id);
      // 终态守卫：done 之后迟到的 updated 不得把终态改回在途（否则该行永远不可移除、
      // downloadActive 永远 +1，且不可自愈）。
      if (!cur || isTerminal(cur.state)) return;
      const total = item.getTotalBytes();
      // 状态取值以 Electron 为准（getState 给 progressing/interrupted），
      // 暂停态由 isPaused 叠加 —— 不用布尔硬算，否则「暂停中被中断」会闪回 progressing。
      const state: WebDownloadState = item.getState() === 'interrupted'
        ? 'interrupted'
        : item.isPaused() ? 'paused' : 'progressing';
      const resumable = item.canResume();
      const changed = state !== cur.state || resumable !== cur.resumable;
      this.downloads.patch(rec.id, {
        receivedBytes: item.getReceivedBytes(),
        totalBytes: total > 0 ? total : cur.totalBytes,
        state,
        resumable,
      });
      const now = Date.now();
      if (!changed && now - (this.dlTick.get(rec.id) ?? 0) < DOWNLOAD_PUSH_MS) return;
      this.dlTick.set(rec.id, now);
      const next = this.downloads.get(rec.id);
      if (next) this.emitDownload(sessionId, next);
      if (changed) this.syncDownloadCounts(sessionId);
    });
    item.once('done', (_e, state) => {
      this.liveDownloads.delete(rec.id);
      this.dlTick.delete(rec.id);
      const terminal = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted';
      const done = this.downloads.finish(rec.id, terminal, Date.now());
      log.info('web.download', 'download finished', { path: target, state });
      if (!done) return;
      this.emitDownload(sessionId, done);
      this.syncDownloadCounts(sessionId);
    });
    this.emitDownload(sessionId, rec);
    this.syncDownloadCounts(sessionId);
    log.info('web.download', 'download started', { sessionId, host: rec.host, totalBytes: rec.totalBytes });
  }

  /** 下载发起方 → 所属组：先查组内 tab 的 view，再查原生客窗（都找不到 = 无归属）。 */
  private ownerGroupOfWc(wc: Electron.WebContents | undefined): WebGroup | null {
    if (!wc || wc.isDestroyed()) return null;
    const id = wc.id;
    for (const g of this.env.groups.values()) {
      const tab = g.tabs.find((t) => t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === id);
      if (tab) return g;
      for (const guest of g.popupGuests) {
        if (!guest.isDestroyed() && guest.webContents.id === id) return g;
      }
    }
    return null;
  }

  /** 下载明细推送（主窗 + 弹出窗同源，与 pushState 同一扇出口径）。 */
  private emitDownload(sessionId: string, rec: DownloadRecord): void {
    if (!sessionId) return;
    this.emitDownloadEvent(sessionId, { sessionId, item: this.downloads.toView(rec) });
  }

  private emitDownloadRemoved(sessionId: string, ids: string[]): void {
    if (!sessionId || ids.length === 0) return;
    this.emitDownloadEvent(sessionId, { sessionId, removed: ids });
  }

  private emitDownloadEvent(sessionId: string, evt: WebDownloadEvent): void {
    this.env.send(IPC.webDownloadEvent, evt);
    const g = this.env.groups.get(sessionId);
    if (g?.popup && !g.popup.isDestroyed()) g.popup.webContents.send(IPC.webDownloadEvent, evt);
  }

  /** 计数变化才 pushState：进度事件只走明细通道，避免逐帧全量广播。 */
  private syncDownloadCounts(sessionId: string): void {
    if (!sessionId) return;
    const g = this.env.groups.get(sessionId);
    if (!g) return;
    const c = this.downloads.counts(sessionId);
    const sig = `${c.active}|${c.unread}|${c.failed}`;
    if (this.dlCountsCache.get(sessionId) === sig) return;
    this.dlCountsCache.set(sessionId, sig);
    this.env.pushState(g);
  }

  /** 下载明细快照（新的在前）。 */
  downloadSnapshot(sessionId: string): WebDownloadItem[] {
    return this.downloads.list(sessionId).map((r) => this.downloads.toView(r));
  }

  /** 打开下载抽屉 = 已读（清零工具条徽标未读计数）。 */
  downloadMarkRead(sessionId: string): void {
    if (this.downloads.markRead(sessionId)) this.syncDownloadCounts(sessionId);
  }

  /** 清空该会话的终态下载记录（在途保留）；返回清空后的列表。 */
  downloadClear(sessionId: string): WebDownloadItem[] {
    this.emitDownloadRemoved(sessionId, this.downloads.clearTerminal(sessionId));
    this.syncDownloadCounts(sessionId);
    return this.downloadSnapshot(sessionId);
  }

  /** 单条下载动作（渲染层只给 id）。 */
  downloadCmd(sessionId: string, id: string, cmd: WebDownloadCmd): boolean {
    const rec = this.downloads.get(id);
    if (!rec || rec.sessionId !== sessionId) return false;
    switch (cmd) {
      case 'open': return this.openDownloaded(rec);
      case 'reveal': return this.revealDownloaded(rec);
      case 'pause': return this.pauseDownload(rec);
      case 'resume': return this.resumeDownload(rec);
      case 'cancel': {
        const live = this.liveDownloads.get(id);
        if (!live || isTerminal(rec.state)) return false;
        live.cancel();
        return true;
      }
      case 'retry': return this.retryDownload(rec);
      case 'remove': {
        if (!this.downloads.remove(id)) return false;
        this.emitDownloadRemoved(sessionId, [id]);
        this.syncDownloadCounts(sessionId);
        return true;
      }
      default: return false;
    }
  }

  /** 「打开」：仅已完成的存活文件。 */
  private openDownloaded(rec: DownloadRecord): boolean {
    if (rec.state !== 'completed' || !existsSync(rec.savePath)) return false;
    void shell.openPath(rec.savePath);
    return true;
  }

  /** 「在文件夹中显示」：中断/取消的记录也允许。 */
  private revealDownloaded(rec: DownloadRecord): boolean {
    if (!existsSync(rec.savePath)) return false;
    shell.showItemInFolder(rec.savePath);
    return true;
  }

  private pauseDownload(rec: DownloadRecord): boolean {
    const live = this.liveDownloads.get(rec.id);
    if (!live || isTerminal(rec.state) || live.isPaused() || !live.canResume()) return false;
    live.pause();
    this.applyLiveDownload(rec, 'paused');
    return true;
  }

  private resumeDownload(rec: DownloadRecord): boolean {
    const live = this.liveDownloads.get(rec.id);
    if (!live || isTerminal(rec.state) || !live.isPaused()) return false;
    live.resume();
    this.applyLiveDownload(rec, 'progressing');
    return true;
  }

  /** 暂停/继续立刻改状态并推送（updated 事件随后会再确认一次，幂等）。 */
  private applyLiveDownload(rec: DownloadRecord, state: WebDownloadState): void {
    const next = this.downloads.patch(rec.id, { state });
    if (!next) return;
    this.emitDownload(rec.sessionId, next);
    this.syncDownloadCounts(rec.sessionId);
  }

  /** 断点重试：回到原页面重新发起。 */
  private retryDownload(rec: DownloadRecord): boolean {
    if (!isTerminal(rec.state) || !rec.url) return false;
    const g = this.env.groups.get(rec.sessionId);
    const wc = this.retryWebContents(rec, g);
    if (!wc) return false;
    try {
      wc.downloadURL(rec.url);
    } catch {
      return false;
    }
    this.downloads.remove(rec.id);
    this.emitDownloadRemoved(rec.sessionId, [rec.id]);
    this.syncDownloadCounts(rec.sessionId);
    return true;
  }

  private retryWebContents(rec: DownloadRecord, g: WebGroup | undefined): Electron.WebContents | null {
    if (!g) return null;
    const origin = rec.wcId
      ? g.tabs.find((t) => t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === rec.wcId)
      : undefined;
    const tab = origin ?? this.env.activeTab(g);
    if (tab?.view && !tab.view.webContents.isDestroyed()) return tab.view.webContents;
    for (const guest of g.popupGuests) if (!guest.isDestroyed()) return guest.webContents;
    return null;
  }

  /** 弹出窗工具条「下载」：经 webShortcut 转发。 */
  downloadDrawerToggle(sessionId: string): void {
    this.env.send(IPC.webShortcut, { sessionId, key: 'downloaddrawer' });
  }

  /** 打开浏览器默认下载目录（Downloads/CyberSlots；路径不出主进程）。 */
  downloadOpenFolder(): boolean {
    const dir = join(app.getPath('downloads'), 'CyberSlots');
    try { mkdirSync(dir, { recursive: true }); } catch { /* noop */ }
    void shell.openPath(dir);
    return true;
  }
}
