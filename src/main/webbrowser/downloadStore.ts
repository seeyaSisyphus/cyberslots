/**
 * downloadStore — 内置浏览器下载记录真源（SSOT）。
 *
 * 定位：`will-download` 只报「有一条下载」，本模块负责它的**状态机 + 环形缓冲 +
 * 重名不覆盖目标路径**；`WebBrowserService` 只做 Electron DownloadItem 的事件接线
 * 与副作用（取消/暂停/打开），状态一律回落到这里。
 *
 * 三条口径（与渲染层契约一一对应）：
 *  - **路径不出主进程**：`WebDownloadItem` 投影剔除 `savePath` 与 `wcId`，渲染层只能
 *    凭 id 请求「打开 / 在文件夹中显示」——消灭「渲染层传任意路径给 openPath」的洞；
 *  - **未读 = 值得一看的终态**：完成 / 中断置 `unread`，用户自己点的「取消」不置
 *    （他自己知道），徽标只替用户记「你不在场时发生了什么」；
 *  - **环形回收只吃终态**：封顶 100 条，超限丢最旧的**已结束**条目；在途下载
 *    一律不丢（丢一条在途记录 = 用户永远看不到它失败）。
 *
 * 纯模块：不 import electron，可单测（见 downloadStore.test.ts）。
 */

import { extname, join } from 'node:path';
import type { WebDownloadItem, WebDownloadState } from '@shared/webBrowser';

/** 记录封顶（内存环形；在途条目不受封顶影响，见 trim）。 */
export const DOWNLOAD_KEEP = 100;

/** 下载记录（主进程内部形态：比投影多出落盘路径与发起方 webContents）。 */
export interface DownloadRecord {
  id: string;
  sessionId: string;
  filename: string;
  host: string;
  url: string;
  /** 绝对落盘路径；**只在主进程**（投影时剔除）。 */
  savePath: string;
  state: WebDownloadState;
  receivedBytes: number;
  totalBytes: number;
  startedAt: number;
  /** 终态时刻（在途为空）。 */
  endedAt?: number;
  /** Electron canResume：暂停 / 断点重试可用。 */
  resumable: boolean;
  /** 终态且用户未查看（完成 / 中断置位；取消不置）。 */
  unread: boolean;
  /** 发起下载的 webContents id（重试要回到原页面）；0 = 未知或已销毁。 */
  wcId: number;
}

/** 已结束（不再变化，可回收 / 可移除）。 */
export function isTerminal(state: WebDownloadState): boolean {
  return state === 'completed' || state === 'cancelled' || state === 'interrupted';
}

/**
 * 重名不覆盖：目标已存在时追加 `-<base36 时间戳>` 后缀（保留扩展名）。
 * 与旧实现（内联在 will-download 里）行为一致，抽出成纯函数以便单测。
 */
export function uniqueTargetPath(
  dir: string,
  name: string,
  exists: (p: string) => boolean,
  stamp = Date.now(),
): string {
  const first = join(dir, name);
  if (!exists(first)) return first;
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  return join(dir, `${stem}-${stamp.toString(36)}${ext}`);
}

/** 下载计数投影（进 WebViewState；明细走 snapshot/event）。 */
export interface DownloadCounts {
  active: number;
  unread: number;
  failed: number;
}

export class WebDownloadStore {
  private readonly items: DownloadRecord[] = [];
  private seq = 0;

  /** 登记一条新下载（发起即 progressing；调用方负责 setSavePath 等副作用）。 */
  add(input: {
    sessionId: string;
    filename: string;
    host: string;
    url: string;
    savePath: string;
    totalBytes: number;
    wcId: number;
    startedAt: number;
  }): DownloadRecord {
    const rec: DownloadRecord = {
      id: `dl-${(++this.seq).toString(36)}-${input.startedAt.toString(36)}`,
      sessionId: input.sessionId,
      filename: input.filename,
      host: input.host,
      url: input.url,
      savePath: input.savePath,
      state: 'progressing',
      receivedBytes: 0,
      totalBytes: input.totalBytes > 0 ? input.totalBytes : 0,
      startedAt: input.startedAt,
      resumable: false,
      unread: false,
      wcId: input.wcId,
    };
    this.items.push(rec);
    this.trim();
    return rec;
  }

  get(id: string): DownloadRecord | undefined {
    return this.items.find((r) => r.id === id);
  }

  /** 某会话的记录（**新的在前**：UI 直接渲染，进行中自然落在最上）。 */
  list(sessionId: string): DownloadRecord[] {
    return this.items.filter((r) => r.sessionId === sessionId).reverse();
  }

  /** 增量更新（进度 / 状态流转 / 可续传标记）。返回更新后的记录。 */
  patch(id: string, patch: Partial<Omit<DownloadRecord, 'id' | 'sessionId'>>): DownloadRecord | undefined {
    const rec = this.get(id);
    if (!rec) return undefined;
    Object.assign(rec, patch);
    return rec;
  }

  /** 置终态（完成 / 中断置未读；取消不置 —— 用户自己点的）。 */
  finish(id: string, state: Exclude<WebDownloadState, 'progressing' | 'paused'>, endedAt: number): DownloadRecord | undefined {
    return this.patch(id, { state, endedAt, unread: state !== 'cancelled' });
  }

  /** 移除单条（只允许终态：在途记录必须走取消，否则用户会看着它消失却仍在写盘）。 */
  remove(id: string): boolean {
    const i = this.items.findIndex((r) => r.id === id);
    const rec = i >= 0 ? this.items[i] : undefined;
    if (!rec || !isTerminal(rec.state)) return false;
    this.items.splice(i, 1);
    return true;
  }

  /** 清空某会话的**终态**记录（在途不动）；返回被移除的 id（推送用）。 */
  clearTerminal(sessionId: string): string[] {
    const gone: string[] = [];
    for (let i = this.items.length - 1; i >= 0; i--) {
      const r = this.items[i];
      if (!r || r.sessionId !== sessionId || !isTerminal(r.state)) continue;
      gone.push(r.id);
      this.items.splice(i, 1);
    }
    return gone;
  }

  /** 打开抽屉 = 已读：清零未读（返回是否有改动，调用方据此决定是否推计数）。 */
  markRead(sessionId: string): boolean {
    let changed = false;
    for (const r of this.items) {
      if (r.sessionId === sessionId && r.unread) {
        r.unread = false;
        changed = true;
      }
    }
    return changed;
  }

  counts(sessionId: string): DownloadCounts {
    let active = 0;
    let unread = 0;
    let failed = 0;
    for (const r of this.items) {
      if (r.sessionId !== sessionId) continue;
      if (!isTerminal(r.state)) active++;
      if (r.unread) {
        unread++;
        if (r.state === 'interrupted') failed++;
      }
    }
    return { active, unread, failed };
  }

  /** 渲染层投影：剔除落盘路径与发起方 id（隐私红线 + 任意路径打开防线）。 */
  toView(rec: DownloadRecord): WebDownloadItem {
    return {
      id: rec.id,
      filename: rec.filename,
      host: rec.host,
      url: rec.url,
      state: rec.state,
      receivedBytes: rec.receivedBytes,
      totalBytes: rec.totalBytes,
      startedAt: rec.startedAt,
      endedAt: rec.endedAt,
      resumable: rec.resumable,
      unread: rec.unread,
    };
  }

  /** 环形回收：超封顶丢最旧的**终态**条目；全是在途时放弃回收（保在途可见性）。 */
  private trim(): void {
    while (this.items.length > DOWNLOAD_KEEP) {
      const i = this.items.findIndex((r) => isTerminal(r.state));
      if (i < 0) return;
      this.items.splice(i, 1);
    }
  }
}
