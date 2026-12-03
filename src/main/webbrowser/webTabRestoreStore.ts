/**
 * webTabRestoreStore — 内置浏览器页签跨重启持久化与恢复（类似 Chrome「继续浏览上次打开的网页」）。
 *
 * 设计约束：
 *  - 落盘：`userData/web-tabs.json`，原子写（writeJsonAtomicSync）+ 损坏留证（readJsonFile）；
 *  - 懒初始化：构造期不碰 `app.getPath('userData')`（避免无 app mock 的单测崩溃）；
 *  - 只保存 `owner === 'user'` 且非隔离分区（`!ephemeralPartition && !partitionOverride`）的合法页签；
 *    `agent` tab、空白页（'' / about:blank）与被本地文件闸门拦截的 URL 一律不落盘；
 *  - 保留 query 与 hash（还原单页路由与查询页），但剥离 URL 内嵌的 username/password；
 *  - **隐私红线**：绝不把任何 URL 或页面标题写入日志（只记计数/sessionId）；
 *  - **零内存恢复**：恢复出的页签以 `frozen: true, keepAlive: false, view: null` 挂载到会话组，
 *    直到用户点开面板、激活页签或触发导航时才惰性创建 WebContentsView 并加载。
 */

import { app } from 'electron';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  WEB_TAB_LIMIT_DEFAULT,
  WEB_TAB_LIMIT_MAX,
  WEB_VIEWPORT_PRESETS,
  type WebOwnershipRule,
  type WebSessionInfo,
  type WebViewportPreset,
} from '../../shared/webBrowser';
import { log } from '../log/logger';
import { reportPersistError, writeJsonAtomicSync } from '../util/atomicFile';
import { readJsonFile } from '../util/jsonFile';
import { isBlockedFileNavigation } from './fileNavGuard';
import { classifyWebUrl, normalizeNavUrl } from './urlClassify';
import type { WebGroup, WebTab } from './webBrowserTypes';

/** 持久化组上限（按最近更新时间降序保留，防历史孤儿无限膨胀）。 */
const MAX_PERSISTED_GROUPS = 100;
/** 单组落盘页签硬上限（与设置页上限对齐，即使设置下调，落盘不超常规容积）。 */
const MAX_PERSISTED_TABS = WEB_TAB_LIMIT_MAX;
/** 导航/切页高频变更的防抖落盘间隔（ms）。 */
const PERSIST_DEBOUNCE_MS = 800;

export interface PersistedWebTab {
  url: string;
  title: string;
}

export interface PersistedWebGroup {
  root: string;
  activeIndex: number;
  viewportPreset?: WebViewportPreset;
  tabs: PersistedWebTab[];
  updatedAt: number;
}

export interface RestorableWebGroup {
  sessionId: string;
  root: string;
  activeIndex: number;
  viewportPreset?: WebViewportPreset;
  tabs: PersistedWebTab[];
}

interface StoreFile {
  groups: Record<string, PersistedWebGroup>;
}

function isViewportPreset(v: unknown): v is WebViewportPreset {
  return v === 'adaptive' || WEB_VIEWPORT_PRESETS.some((p) => p.id === v);
}

/** 校验并归一化可恢复 URL：仅放行 http(s) 与允许渲染的 file 文档，剥离 userinfo。 */
export function sanitizeRestorableUrl(rawUrl: string): string | null {
  const raw = rawUrl.trim();
  if (!raw || raw.toLowerCase() === 'about:blank') return null;
  const normalized = normalizeNavUrl(raw);
  if (!normalized) return null;
  if (isBlockedFileNavigation(normalized)) return null;
  try {
    const u = new URL(normalized);
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:') return null;
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      u.username = '';
      u.password = '';
    }
    return u.href;
  } catch {
    return null;
  }
}

function sanitizeTitle(rawTitle: unknown, fallbackUrl: string): string {
  if (typeof rawTitle === 'string') {
    const t = rawTitle.trim().slice(0, 300);
    if (t) return t;
  }
  try {
    const u = new URL(fallbackUrl);
    return (u.hostname || fallbackUrl).slice(0, 300);
  } catch {
    return fallbackUrl.slice(0, 300);
  }
}

function sanitizeGroupEntry(raw: unknown): PersistedWebGroup | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.root !== 'string' || !Array.isArray(o.tabs)) return null;

  const rawActiveIdx = typeof o.activeIndex === 'number' && Number.isInteger(o.activeIndex) ? o.activeIndex : 0;
  const tabs: PersistedWebTab[] = [];
  let activeIndex = 0;

  for (let i = 0; i < o.tabs.length && tabs.length < MAX_PERSISTED_TABS; i++) {
    const item = o.tabs[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.url !== 'string') continue;
    const url = sanitizeRestorableUrl(rec.url);
    if (!url) continue;
    if (i === rawActiveIdx) activeIndex = tabs.length;
    tabs.push({ url, title: sanitizeTitle(rec.title, url) });
  }

  if (tabs.length === 0) return null;
  return {
    root: o.root,
    activeIndex: Math.max(0, Math.min(activeIndex, tabs.length - 1)),
    ...(isViewportPreset(o.viewportPreset) ? { viewportPreset: o.viewportPreset } : {}),
    tabs,
    updatedAt: typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? o.updatedAt : Date.now(),
  };
}

/** 从运行时 WebGroup 抽取可持久化快照；无有效用户页签时返回 null。 */
export function extractPersistableGroup(g: WebGroup): PersistedWebGroup | null {
  const tabs: PersistedWebTab[] = [];
  let activeIndex = -1;
  let origActiveIdx = -1;
  const keptOrigIndices: number[] = [];

  for (let i = 0; i < g.tabs.length && tabs.length < MAX_PERSISTED_TABS; i++) {
    const tab = g.tabs[i]!;
    if (tab.id === g.activeTabId) origActiveIdx = i;
    if (tab.owner !== 'user' || tab.ephemeralPartition || tab.partitionOverride) continue;
    const url = sanitizeRestorableUrl(tab.url);
    if (!url) continue;
    if (tab.id === g.activeTabId) activeIndex = tabs.length;
    keptOrigIndices.push(i);
    tabs.push({ url, title: sanitizeTitle(tab.title, url) });
  }

  if (tabs.length === 0) return null;
  if (activeIndex < 0) {
    // 原活动页签是空白页或 agent 页签时，贴近原位置落到最近的合法用户页签。
    let bestPos = 0;
    if (origActiveIdx >= 0) {
      let bestDist = Infinity;
      for (let k = 0; k < keptOrigIndices.length; k++) {
        const d = Math.abs(keptOrigIndices[k]! - origActiveIdx);
        if (d < bestDist) {
          bestDist = d;
          bestPos = k;
        }
      }
    }
    activeIndex = bestPos;
  }

  return {
    root: g.root,
    activeIndex,
    viewportPreset: g.viewportPreset,
    tabs,
    updatedAt: Date.now(),
  };
}

function samePersistedGroup(a: PersistedWebGroup | undefined, b: PersistedWebGroup): boolean {
  if (!a) return false;
  if (a.root !== b.root || a.activeIndex !== b.activeIndex) return false;
  if ((a.viewportPreset ?? 'adaptive') !== (b.viewportPreset ?? 'adaptive')) return false;
  if (a.tabs.length !== b.tabs.length) return false;
  for (let i = 0; i < a.tabs.length; i++) {
    if (a.tabs[i]!.url !== b.tabs[i]!.url || a.tabs[i]!.title !== b.tabs[i]!.title) return false;
  }
  return true;
}

/** 根据持久化记录构建休眠态（frozen: true, view: null）的运行时 WebTab。 */
export function createRestoredTab(params: {
  id: string;
  sessionId: string;
  root: string;
  url: string;
  title: string;
  ownershipRules: WebOwnershipRule[];
}): WebTab {
  return {
    id: params.id,
    owner: 'user',
    sessionId: params.sessionId,
    view: null,
    frozen: true,
    keepAlive: false,
    zeroMounted: false,
    status: 'ready',
    url: params.url,
    title: params.title,
    ownership: classifyWebUrl(params.url, params.root, params.ownershipRules),
    annotating: false,
    recording: false,
    recordPaused: false,
    recordSteps: [],
    recordStartedAt: 0,
    recordPausedAt: 0,
    recordPausedMs: 0,
    recordDrainUntil: 0,
    recordSignals: [],
    recordCropDirs: new Set(),
    agentInputUntil: 0,
    consoleErrors: [],
    consoleErrorEntries: [],
    netErrors: [],
    netErrorEntries: [],
    consoleLog: [],
    consoleSeq: 0,
    netLog: [],
    netMime: new Map(),
    netExtra: new Map(),
    netSessions: new Map(),
    netDisabledSessions: new Set(),
    netFinished: new Set(),
    netHop: new Map(),
    netBodyBytes: 0,
    netNavPending: false,
    blankNavIndexes: [],
    debugWatch: false,
    debugPreserve: false,
    debugDocumentSeq: 1,
    debugPending: { console: [], network: [] },
    debugFlushTimer: null,
    captureReady: false,
    frameReady: false,
    layerReady: false,
    initPromise: null,
    captureEpoch: 0,
    captureWarmup: null,
    navSeq: 0,
    dead: false,
    devtoolsOpen: false,
    lastActiveAt: 0,
    dbg: null,
    debuggerDeferred: false,
    mainFrameId: null,
    isoContextId: null,
    layerContexts: new Map(),
  };
}

/** 按持久化快照构建休眠态 WebGroup（全部页签为 frozen: true，零视图占用）。 */
export function buildRestoredGroup(params: {
  saved: RestorableWebGroup;
  partition: string;
  epoch: number;
  defaultViewport: WebViewportPreset;
  ownershipRules: WebOwnershipRule[];
}): WebGroup | null {
  const { saved } = params;
  const g: WebGroup = {
    sessionId: saved.sessionId,
    root: saved.root,
    partition: params.partition,
    epoch: params.epoch,
    tabs: [],
    activeTabId: '',
    tabSeq: 0,
    dockRect: null,
    dockCssRect: null,
    visible: false,
    narrowViewport: false,
    viewportPreset: saved.viewportPreset ?? params.defaultViewport,
    debugWatchWanted: false,
    popped: false,
    popup: null,
    popupOverlayOpen: false,
    popupGuests: new Set(),
    permDecisions: new Map(),
    annotations: [],
  };
  for (const item of saved.tabs) {
    g.tabs.push(createRestoredTab({
      id: `tab-${++g.tabSeq}`,
      sessionId: g.sessionId,
      root: g.root,
      url: item.url,
      title: item.title,
      ownershipRules: params.ownershipRules,
    }));
  }
  if (g.tabs.length === 0) return null;
  g.activeTabId = g.tabs[saved.activeIndex]?.id ?? g.tabs[0]!.id;
  return g;
}

export class WebTabRestoreStore {
  private loaded = false;
  private dirty = false;
  private readonly groups = new Map<string, PersistedWebGroup>();
  private readonly resolvedSessions = new Set<string>();
  private writeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly dataDirOverride?: string | null) {}

  private resolveDir(): string | null {
    if (this.dataDirOverride !== undefined) return this.dataDirOverride;
    try {
      return app?.getPath?.('userData') || null;
    } catch {
      return null;
    }
  }

  private filePath(): string | null {
    const dir = this.resolveDir();
    return dir ? join(dir, 'web-tabs.json') : null;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const f = this.filePath();
    if (!f) return;
    const raw = readJsonFile(f, 'web.tabRestore') as Partial<StoreFile> | undefined;
    if (!raw || typeof raw !== 'object' || !raw.groups || typeof raw.groups !== 'object' || Array.isArray(raw.groups)) {
      return;
    }
    const entries: Array<[string, PersistedWebGroup]> = [];
    for (const [sid, val] of Object.entries(raw.groups)) {
      if (!sid) continue;
      const clean = sanitizeGroupEntry(val);
      if (clean) entries.push([sid, clean]);
    }
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    for (const [sid, clean] of entries.slice(0, MAX_PERSISTED_GROUPS)) {
      this.groups.set(sid, clean);
    }
  }

  private trimToCap(): void {
    if (this.groups.size <= MAX_PERSISTED_GROUPS) return;
    const sorted = [...this.groups.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    this.groups.clear();
    for (const [sid, g] of sorted.slice(0, MAX_PERSISTED_GROUPS)) {
      this.groups.set(sid, g);
    }
  }

  private writeNow(): void {
    if (!this.dirty) return;
    const dir = this.resolveDir();
    const f = this.filePath();
    if (!dir || !f) {
      this.dirty = false;
      return;
    }
    this.trimToCap();
    const payload: StoreFile = { groups: Object.fromEntries(this.groups.entries()) };
    try {
      mkdirSync(dir, { recursive: true });
      writeJsonAtomicSync(f, payload);
      this.dirty = false;
    } catch (err) {
      reportPersistError('web.tabRestore', f, err);
    }
  }

  private schedulePersist(): void {
    if (!this.dirty) return;
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.writeNow();
    }, PERSIST_DEBOUNCE_MS);
    this.writeTimer.unref?.();
  }

  /** 记录或更新单个会话的页签快照（防抖写盘）；开关关闭时清空已有落盘。 */
  noteGroup(g: WebGroup, enabled: boolean): void {
    if (!enabled) {
      this.clearAll();
      return;
    }
    this.ensureLoaded();
    this.resolvedSessions.add(g.sessionId);
    const snap = extractPersistableGroup(g);
    const prev = this.groups.get(g.sessionId);
    if (!snap) {
      if (prev !== undefined) {
        this.groups.delete(g.sessionId);
        this.dirty = true;
        this.schedulePersist();
      }
      return;
    }
    if (samePersistedGroup(prev, snap)) return;
    this.groups.set(g.sessionId, snap);
    this.dirty = true;
    this.schedulePersist();
  }

  /** 用户主动关闭浏览器 / 关闭最后页签 / 删除或归档会话时移除持久化快照。 */
  removeGroup(sessionId: string): void {
    this.ensureLoaded();
    this.resolvedSessions.add(sessionId);
    if (!this.groups.delete(sessionId)) return;
    this.dirty = true;
    this.schedulePersist();
  }

  /** 关闭「重启恢复」开关时立即清空已保存的页签快照。 */
  clearAll(): void {
    this.ensureLoaded();
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    if (this.groups.size === 0) return;
    this.groups.clear();
    this.dirty = true;
    this.writeNow();
  }

  /** 结合存活会话清单解析本轮启动待恢复的组，同时裁剪已删除/归档/换根的过期条目。 */
  pendingForSync(
    alive: readonly WebSessionInfo[],
    enabled: boolean,
    tabLimit: number,
    existingSessionIds: ReadonlySet<string>,
  ): RestorableWebGroup[] {
    this.ensureLoaded();
    if (!enabled) {
      this.clearAll();
      return [];
    }
    const metaById = new Map(alive.map((s) => [s.id, s]));
    const cap = Math.max(1, Math.min(MAX_PERSISTED_TABS, Math.round(tabLimit || WEB_TAB_LIMIT_DEFAULT)));
    const out: RestorableWebGroup[] = [];
    let pruned = false;

    for (const [sid, saved] of [...this.groups.entries()]) {
      const meta = metaById.get(sid);
      if (!meta || meta.archived || meta.root !== saved.root) {
        this.groups.delete(sid);
        this.resolvedSessions.add(sid);
        pruned = true;
        continue;
      }
      if (this.resolvedSessions.has(sid) || existingSessionIds.has(sid)) {
        this.resolvedSessions.add(sid);
        continue;
      }
      this.resolvedSessions.add(sid);
      const tabs = saved.tabs.slice(0, cap);
      if (tabs.length === 0) continue;
      out.push({
        sessionId: sid,
        root: saved.root,
        activeIndex: Math.max(0, Math.min(saved.activeIndex, tabs.length - 1)),
        viewportPreset: saved.viewportPreset,
        tabs,
      });
    }

    if (pruned) {
      this.dirty = true;
      this.schedulePersist();
    }
    if (out.length > 0) {
      log.info('web.tabRestore', 'restored browser tab groups', {
        groups: out.length,
        tabs: out.reduce((sum, g) => sum + g.tabs.length, 0),
      });
    }
    return out;
  }

  /** 应用退出前同步冲刷所有存活组到磁盘（调用时机：destroyGroup 清空内存之前）。 */
  flush(liveGroups: Iterable<WebGroup>, enabled: boolean): void {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    if (!enabled) {
      this.clearAll();
      return;
    }
    this.ensureLoaded();
    for (const g of liveGroups) {
      const snap = extractPersistableGroup(g);
      const prev = this.groups.get(g.sessionId);
      if (!snap) {
        if (prev !== undefined) {
          this.groups.delete(g.sessionId);
          this.dirty = true;
        }
      } else if (!samePersistedGroup(prev, snap)) {
        this.groups.set(g.sessionId, snap);
        this.dirty = true;
      }
    }
    this.writeNow();
  }
}
