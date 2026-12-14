/**
 * rightPanelMemoryStore — 右侧 dock（RightDock）全子面板的纯内存状态中心（零落盘）。
 *
 * 严格分层（v11）：
 *  - Tier A（`session-bound`，随会话删除/对账同步销毁，会话存活期永不 LRU 淘汰）：
 *    RightDock 条栏滚动与专注宽度、WorkspacePanel / ChangesList / FileTree / FilePreview /
 *    DiffView / SearchPanel / TerminalPanel / SideChat / PlanDocPanel / WebBrowserPanel 的
 *    UI 语义态、用户草稿与滚动位置。
 *  - Tier B（`BoundedPayloadLru`，条数 + 轻量字节双上限）：
 *    仅存可重取的只读派生载荷（FileTree.children、DiffView.data、SearchPanel.groups、changesCache）。
 *  - Tier C（独立协调与代次注册表，Non-LRU）：
 *    请求并发代次（防跨挂载迟到覆盖）、Web 写序列三游标与快照代次、粘贴保存代次/token 协调表。
 *
 * 硬约束：
 *  1. 零新增 `localStorage` / `sessionStorage` / 磁盘写入；
 *  2. 仅存可结构化数据（严禁存 DOM / EditorView / xterm Terminal / Observer / Promise / blob URL）；
 *  3. 通过 `SessionScopedRegistry` + 封装的类管理底层 Map，零模块顶层裸 `*Cache = new Map()`；
 *  4. 字节估算只做有界采样（深度 <= 4 / 节点 <= 128，契约 786），严禁全量 `JSON.stringify`。
 */

import { create, type StoreApi, type UseBoundStore } from 'zustand';

import type { FsNode, FsReplaceResult, FsSearchFileHits, SessionChangeEntry } from '@shared/ipc';
import { samplePayloadBytes } from '@shared/channelPerfPolicy';
import { SessionScopedRegistry } from '@shared/sessionScopedRegistry';
import type { WebDebugCard } from '@shared/types';

// ── 平台与根目录感知的路径规范化（v11 §1.2）────────────────────────────────────

const WIN_DRIVE_RE = /^[a-zA-Z]:(?:[\\/]|$)/;
const WIN_UNC_RE = /^(?:\\\\|\/\/[^/])/;
const EXTENDED_WIN_PREFIX_BACK = '\\\\?\\';
const EXTENDED_WIN_PREFIX_SLASH = '//?/';

/** 判断路径字符串本身是否为 Windows 形态（盘符或 UNC，含 extended-length 前缀）。 */
export function isWindowsFlavorPath(p: string): boolean {
  const s = stripExtendedWinPrefix(p);
  return WIN_DRIVE_RE.test(s) || WIN_UNC_RE.test(s);
}

function stripExtendedWinPrefix(p: string): string {
  const prefix = p.startsWith(EXTENDED_WIN_PREFIX_BACK)
    ? EXTENDED_WIN_PREFIX_BACK
    : p.startsWith(EXTENDED_WIN_PREFIX_SLASH)
      ? EXTENDED_WIN_PREFIX_SLASH
      : '';
  if (!prefix) return p;
  const rest = p.slice(prefix.length);
  if (/^UNC[\\/]/i.test(rest)) return `\\\\${rest.slice(4)}`;
  if (/^[a-zA-Z]:[\\/]/.test(rest)) return rest;
  return p;
}

export interface CanonicalPathOptions {
  /** 可选所属工作区根，用于推导根目录是否 Windows / 已证实大小写不敏感。 */
  root?: string;
  /** 显式声明大小写不敏感根（如已探明的大小写不敏感挂载）。 */
  caseInsensitive?: boolean;
  /** 若提供 sessionId，会查询该会话已确认的大小写不敏感根登记表。 */
  sessionId?: string;
}

/**
 * 规范化路径索引键（POSIX 默认保留大小写，绝不把 WSL `/mnt/c/...` 强行等同 `C:\...`）：
 *  - Windows 形态 / 已确认大小写不敏感根：折叠 `\` -> `/`、去冗余斜杠与尾斜杠（保盘根）、转小写；
 *  - POSIX 形态：折叠冗余 `/`、去尾 `/`（保 `/`），严格保留大小写。
 */
export function panelPathKey(rawPath: string, opts?: CanonicalPathOptions): string {
  if (!rawPath) return '';
  let s = stripExtendedWinPrefix(rawPath);
  const win = isWindowsFlavorPath(s) || (opts?.root ? isWindowsFlavorPath(opts.root) : false);
  const sessionRootInsensitive =
    opts?.sessionId && opts.root
      ? isConfirmedCaseInsensitiveRoot(opts.sessionId, opts.root)
      : opts?.sessionId
        ? matchesSessionInsensitiveRoot(opts.sessionId, s)
        : false;
  const foldCase = win || opts?.caseInsensitive === true || sessionRootInsensitive;

  if (win) {
    const isUnc = s.startsWith('\\\\') || s.startsWith('//');
    s = s.replace(/\\/g, '/');
    if (isUnc) {
      const body = s.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
      s = `//${body}`;
    } else {
      s = s.replace(/\/{2,}/g, '/');
    }
    while (s.length > 1 && s.endsWith('/')) {
      if (/^[a-zA-Z]:\/$/.test(s)) break;
      s = s.slice(0, -1);
    }
    if (/^[a-zA-Z]:\/$/.test(s)) s = s.slice(0, 2);
    return foldCase ? s.toLowerCase() : s;
  }

  // POSIX：反斜杠可能是合法文件名字符；只处理冗余 `/`（保留单 `/` 根）。
  s = s.replace(/\/{2,}/g, '/');
  while (s.length > 1 && s.endsWith('/')) {
    s = s.slice(0, -1);
  }
  return foldCase ? s.toLowerCase() : s;
}

/** `a` 与 `b` 是否在同一根语义下指向同一 canonical path。 */
export function panelPathEq(a: string, b: string, opts?: CanonicalPathOptions): boolean {
  return panelPathKey(a, opts) === panelPathKey(b, opts);
}

/** `p` 是否等于 `dir` 或位于其子树下（前缀按分隔符对齐，绝不误判 `/repo/src2` 属于 `/repo/src`）。 */
export function isPathSameOrUnder(p: string, dir: string, opts?: CanonicalPathOptions): boolean {
  const k = panelPathKey(p, opts);
  const d = panelPathKey(dir, opts);
  if (!k || !d) return false;
  if (k === d) return true;
  if (d === '/') return k.startsWith('/');
  return k.startsWith(`${d}/`);
}

/** 将 `p` 从 `oldDir` 重定位到 `newDir`（保留原路径分隔符风格与大小写）。不命中返回 null。 */
export function rebaseCanonicalPath(
  p: string,
  oldDir: string,
  newDir: string,
  dir: boolean,
  opts?: CanonicalPathOptions,
): string | null {
  const kp = panelPathKey(p, opts);
  const ko = panelPathKey(oldDir, opts);
  if (!kp || !ko) return null;
  if (kp === ko) return newDir;
  const underPrefix = ko === '/' ? '/' : `${ko}/`;
  if (!dir || !kp.startsWith(underPrefix)) return null;

  // 相对后缀切自 strip 前缀后的原串末尾，保留真实文件名大小写。
  const rawStripped = stripExtendedWinPrefix(p).replace(/[\\/]+$/, '');
  const oldStrippedLen = stripExtendedWinPrefix(oldDir).replace(/[\\/]+$/, '').length;
  let rel = rawStripped.slice(oldStrippedLen);
  if (rel.startsWith('/') || rel.startsWith('\\')) rel = rel.slice(1);
  if (!rel) return newDir;
  const sep = newDir.includes('\\') && !newDir.includes('/') ? '\\' : '/';
  const base = newDir.endsWith('/') || newDir.endsWith('\\') ? newDir.slice(0, -1) : newDir;
  return `${base}${sep}${isWindowsFlavorPath(newDir) ? rel.replace(/[\\/]/g, sep) : rel}`;
}

/** 从 roots 中选出 `targetPath` 的归属根（POSIX 区分大小写；Windows 不区分）。 */
export function findOwnerRoot(
  targetPath: string,
  roots: readonly string[],
  sessionId?: string,
): string {
  let best: string | undefined;
  let bestLen = -1;
  for (const r of roots) {
    if (isPathSameOrUnder(targetPath, r, { root: r, sessionId })) {
      const kLen = panelPathKey(r, { root: r, sessionId }).length;
      if (kLen > bestLen) {
        best = r;
        bestLen = kLen;
      }
    }
  }
  return best ?? roots[0] ?? '';
}

/** 轻量内容指纹（双 32 位 FNV-1a + 字符长度），零 JSON 序列化、零大字符串常驻拷贝。 */
export function computeContentSignature(text: string | null | undefined): string | null {
  if (text == null) return null;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

// ── 契约 786 有界轻量字节估算（复用共享采样原语，严禁 JSON.stringify）────────────

export function estimatePayloadBytes(value: unknown): number {
  return Math.max(16, samplePayloadBytes(value, 4, 128).bytes);
}

// ── Tier B 双上限（条数 + 估算字节）LRU 容器（契约 786）───────────────────────

interface LruItem<V> {
  value: V;
  bytes: number;
  sessionId: string;
  canonicalPath?: string;
}

class BoundedPayloadLru<K, V> {
  private readonly entries = new Map<K, LruItem<V>>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get currentBytes(): number {
    return this.totalBytes;
  }

  get(key: K): V | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }

  has(key: K): boolean {
    return this.entries.has(key);
  }

  set(key: K, value: V, sessionId: string, canonicalPath?: string): void {
    const bytes = Math.max(16, estimatePayloadBytes(value));
    const prev = this.entries.get(key);
    if (prev) {
      this.entries.delete(key);
      this.totalBytes -= prev.bytes;
    }
    // 单条超过总字节预算时不强塞以保证总内存有界
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { value, bytes, sessionId, canonicalPath });
    this.totalBytes += bytes;
    this.evictOverBudget();
  }

  delete(key: K): boolean {
    const prev = this.entries.get(key);
    if (!prev) return false;
    this.entries.delete(key);
    this.totalBytes -= prev.bytes;
    return true;
  }

  deleteBySession(sessionId: string): void {
    for (const [key, item] of [...this.entries.entries()]) {
      if (item.sessionId === sessionId) {
        this.entries.delete(key);
        this.totalBytes -= item.bytes;
      }
    }
  }

  entriesForSession(sessionId: string): Array<[K, LruItem<V>]> {
    const out: Array<[K, LruItem<V>]> = [];
    for (const [k, item] of this.entries.entries()) {
      if (item.sessionId === sessionId) out.push([k, item]);
    }
    return out;
  }

  sessionIds(): string[] {
    const out = new Set<string>();
    for (const item of this.entries.values()) out.add(item.sessionId);
    return [...out];
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  private evictOverBudget(): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      const item = this.entries.get(oldest.value);
      this.entries.delete(oldest.value);
      if (item) this.totalBytes -= item.bytes;
    }
  }
}

// ── Tier A 状态类型定义（v11 §1.3.A）─────────────────────────────────────────

export interface RightDockMemory {
  tabStripScrollLeft: number;
  focusWidth: number | null;
}

export interface ExternalDiffGateMemory {
  at: number;
  path: string;
  baselineSettledGen: number | undefined;
  baselineChanges: SessionChangeEntry[];
  sawLoading: boolean;
}

export interface ChangesListMemory {
  committedOpen: boolean;
  ignoredOpen: boolean;
  safetyDismissedTs: number;
  scrollTop: number;
}

export interface WorkspaceMemory {
  narrowShowList: boolean;
  fsProbeNonce: number;
  revertConflicts: string[];
  externalDiffGate: ExternalDiffGateMemory | null;
  changesList: ChangesListMemory;
}

export interface FileTreeNodeRef {
  path: string;
  canonicalKey: string;
  dir: boolean;
}

export interface FileTreeClipboardRef {
  op: 'copy' | 'cut';
  path: string;
  canonicalKey: string;
  dir: boolean;
}

export interface FileTreeMemory {
  /** canonicalKey -> rawPath */
  expanded: Record<string, string>;
  collapsedRoots: Record<string, string>;
  filter: string;
  clipboard: FileTreeClipboardRef | null;
  selectedNode: FileTreeNodeRef | null;
  focusedNode: FileTreeNodeRef | null;
  scrollTop: number;
  scrollLeft: number;
}

export interface FilePreviewAcknowledgedConflict {
  baselineSig: string;
  draftSig: string;
  diskSig: string;
}

export interface FilePreviewSourceMemory {
  scrollTop: number;
  scrollLeft: number;
  folds: number[];
  findOpen: boolean;
  findQuery: string;
  findMatchIdx: number;
}

export interface FilePreviewMarkdownMemory {
  scrollTop: number;
  findOpen: boolean;
  findQuery: string;
  findMatchIdx: number;
}

export interface FilePreviewEditMemory {
  scrollTop: number;
  scrollLeft: number;
  selection: { anchor: number; head: number } | null;
  cmFolds: Array<{ from: number; to: number }>;
  findOpen: boolean;
  findQuery: string;
  findCase: boolean;
  findRegex: boolean;
  findWholeWord: boolean;
  replaceOpen: boolean;
  replaceText: string;
}

export interface FilePreviewHtmlMemory {
  mode: 'code' | 'preview';
  scrollTop: number;
  codeScrollTop: number;
  codeScrollLeft: number;
  docRevision: number;
}

export interface FilePreviewMemory {
  rawPath: string;
  canonicalKey: string;
  wrap: boolean;
  contentSignature: string | null;
  consumedLineNonce: number | null;
  acknowledgedConflict: FilePreviewAcknowledgedConflict | null;
  sourceView: FilePreviewSourceMemory;
  previewView: FilePreviewMarkdownMemory;
  editView: FilePreviewEditMemory;
  htmlView: FilePreviewHtmlMemory;
}

export interface DiffPaneScroll {
  top: number;
  left: number;
}

export interface DiffScrollEntry {
  body?: DiffPaneScroll;
  before?: DiffPaneScroll;
  after?: DiffPaneScroll;
}

export interface DiffCommentDraftMemory {
  line?: number;
  draft: string;
  anchorText?: string;
  staleLineFallback?: number;
}

export interface DiffViewMemory {
  rawPath: string;
  canonicalKey: string;
  contentSignature: string | null;
  expanded: boolean;
  expandedGaps?: number[];
  scrollByLayout: Partial<Record<'inline' | 'side' | 'stack', DiffScrollEntry>>;
  commentDraft: DiffCommentDraftMemory | null;
}

export interface SearchRanQueryMemory {
  query: string;
  caseSensitive: boolean;
  regex: boolean;
  scope: string;
}

export interface SearchPanelMemory {
  query: string;
  caseSensitive: boolean;
  regex: boolean;
  scope: string;
  ran: SearchRanQueryMemory | null;
  preserveCase: boolean;
  stats: { hitCount: number; truncated: boolean } | null;
  error: string | null;
  replaceOpen: boolean;
  replaceText: string;
  collapsedFiles: string[];
  replaceFailures: FsReplaceResult['failed'];
  scrollTop: number;
}

export interface TerminalScrollMemory {
  atBottom: boolean;
  offsetFromBottomRows: number;
}

export interface SideChatScrollMemory {
  ratio: number;
  atBottom: boolean;
}

export interface PlanAnnotationPopupDraftMemory {
  top: number;
  left: number;
  selectedText: string;
  editingId?: string;
  inputValue: string;
}

export interface PlanDocPanelMemory {
  previewMsgId: string;
  scrollTop: number;
  footInput: string;
  annotationPopupDraft: PlanAnnotationPopupDraftMemory | null;
}

export interface WebSessionMemory {
  drawerOpen: boolean;
  downloadOpen: boolean;
  errorReviewOpen: boolean;
  tabStripScrollLeft: number;
  bookmarkStripScrollLeft: number;
  downloadDrawer: { scrollTop: number };
  annotationsUi: { editingAnnId: string | null; editingAnnDraft: string; listScrollTop: number };
  acceptanceUi: { scrollTop: number };
}

export interface WebRecordingReviewMemory {
  startedAt: number;
  includeNet: boolean;
  draft: string;
  pastedImagePaths: string[];
  stepsScrollTop: number;
}

export interface WebErrorReviewMemory {
  draft: string;
  pastedImagePaths: string[];
  scrollTop: number;
}

export interface WebDebugDrawerMemory {
  subTab: 'console' | 'network' | 'storage';
  consoleFilter: { search: string; level: 'all' | 'error' | 'warn' | 'log' };
  netFilter: { onlyFailed: boolean };
  selectedKeys: string[];
  netDetailId: string | null;
  netDetailTab: 'headers' | 'payload' | 'response' | 'stream';
  jsonExpandedPaths: string[];
  listScrollTop: number;
  netDetailScrollTop: number;
  composeOpen: boolean;
  promptDraft: string;
  composePastedImagePaths: string[];
}

export interface WebTabMemory {
  dirtyUrlInput: string | null;
  findOpen: boolean;
  findText: string;
  recordReviewOpen: boolean;
  reviewDismissedStartedAt: number | null;
  recordingReview: WebRecordingReviewMemory | null;
  errorReview: WebErrorReviewMemory;
  debugDrawer: WebDebugDrawerMemory;
}

export interface SessionRightPanelMemory {
  dock: RightDockMemory;
  workspace: WorkspaceMemory;
  fileTree: FileTreeMemory;
  filePreviewByPath: Map<string, FilePreviewMemory>;
  diffViewByPath: Map<string, DiffViewMemory>;
  search: SearchPanelMemory;
  terminalById: Map<string, TerminalScrollMemory>;
  sidechatScroll: SideChatScrollMemory | null;
  planDocByMsgId: Map<string, PlanDocPanelMemory>;
  web: {
    session: WebSessionMemory;
    tabsByEpochKey: Map<string, WebTabMemory>;
  };
}

// ── Tier C 协调与代次类型（Non-LRU，v11 §1.3.C）────────────────────────────────

export interface WebTabCoordination {
  recordSnapshotGen: number;
  errorReportGen: number;
  debugSnapshotGen: number;
  storageSnapshotGen: number;
  debugSendGen: number;
  findGen: number;
  latestWriteGen: number;
  settledWriteGen: number;
}

export interface PasteOwnerCoordination {
  draftEpoch: number;
  pendingSaveTokens: Set<string>;
}

export interface SessionCoordinationState {
  changes: {
    inflight: boolean;
    fetchGen: number;
    settledGen: number;
    lastExternalRefreshAt: number;
  };
  fileTree: {
    refreshGen: number;
    dirReadGenByDir: Map<string, number>;
  };
  search: {
    searchGen: number;
    replaceGen: number;
  };
  diffFetchGen: number;
  planGen: number;
  rootCaseProbed: Set<string>;
  rootCaseProbing: Set<string>;
  webSession: {
    stateSnapshotGen: number;
    downloadSnapshotGen: number;
    annotationsSnapshotGen: number;
  };
  writeGenSeq: number;
  webByTabEpoch: Map<string, WebTabCoordination>;
  pasteByOwner: Map<string, PasteOwnerCoordination>;
}

// ── 工厂函数（确保全量默认值一致且可结构化）─────────────────────────────────────

export function createDefaultFilePreviewMemory(rawPath: string, canonicalKey: string): FilePreviewMemory {
  return {
    rawPath,
    canonicalKey,
    wrap: false,
    contentSignature: null,
    consumedLineNonce: null,
    acknowledgedConflict: null,
    sourceView: { scrollTop: 0, scrollLeft: 0, folds: [], findOpen: false, findQuery: '', findMatchIdx: 0 },
    previewView: { scrollTop: 0, findOpen: false, findQuery: '', findMatchIdx: 0 },
    editView: {
      scrollTop: 0,
      scrollLeft: 0,
      selection: null,
      cmFolds: [],
      findOpen: false,
      findQuery: '',
      findCase: false,
      findRegex: false,
      findWholeWord: false,
      replaceOpen: false,
      replaceText: '',
    },
    htmlView: { mode: 'preview', scrollTop: 0, codeScrollTop: 0, codeScrollLeft: 0, docRevision: 0 },
  };
}

export function createDefaultDiffViewMemory(rawPath: string, canonicalKey: string): DiffViewMemory {
  return {
    rawPath,
    canonicalKey,
    contentSignature: null,
    expanded: true,
    expandedGaps: [],
    scrollByLayout: {},
    commentDraft: null,
  };
}

export function createDefaultSearchPanelMemory(): SearchPanelMemory {
  return {
    query: '',
    caseSensitive: false,
    regex: false,
    scope: '',
    ran: null,
    preserveCase: false,
    stats: null,
    error: null,
    replaceOpen: false,
    replaceText: '',
    collapsedFiles: [],
    replaceFailures: [],
    scrollTop: 0,
  };
}

export function createDefaultWebTabMemory(): WebTabMemory {
  return {
    dirtyUrlInput: null,
    findOpen: false,
    findText: '',
    recordReviewOpen: false,
    reviewDismissedStartedAt: null,
    recordingReview: null,
    errorReview: { draft: '', pastedImagePaths: [], scrollTop: 0 },
    debugDrawer: {
      subTab: 'console',
      consoleFilter: { search: '', level: 'all' },
      netFilter: { onlyFailed: false },
      selectedKeys: [],
      netDetailId: null,
      netDetailTab: 'headers',
      jsonExpandedPaths: [],
      listScrollTop: 0,
      netDetailScrollTop: 0,
      composeOpen: false,
      promptDraft: '',
      composePastedImagePaths: [],
    },
  };
}

function createDefaultSessionMemory(): SessionRightPanelMemory {
  return {
    dock: { tabStripScrollLeft: 0, focusWidth: null },
    workspace: {
      narrowShowList: false,
      fsProbeNonce: 0,
      revertConflicts: [],
      externalDiffGate: null,
      changesList: { committedOpen: true, ignoredOpen: false, safetyDismissedTs: 0, scrollTop: 0 },
    },
    fileTree: {
      expanded: {},
      collapsedRoots: {},
      filter: '',
      clipboard: null,
      selectedNode: null,
      focusedNode: null,
      scrollTop: 0,
      scrollLeft: 0,
    },
    filePreviewByPath: new Map(),
    diffViewByPath: new Map(),
    search: createDefaultSearchPanelMemory(),
    terminalById: new Map(),
    sidechatScroll: null,
    planDocByMsgId: new Map(),
    web: {
      session: {
        drawerOpen: false,
        downloadOpen: false,
        errorReviewOpen: false,
        tabStripScrollLeft: 0,
        bookmarkStripScrollLeft: 0,
        downloadDrawer: { scrollTop: 0 },
        annotationsUi: { editingAnnId: null, editingAnnDraft: '', listScrollTop: 0 },
        acceptanceUi: { scrollTop: 0 },
      },
      tabsByEpochKey: new Map(),
    },
  };
}

function createDefaultCoordination(): SessionCoordinationState {
  return {
    changes: { inflight: false, fetchGen: 0, settledGen: 0, lastExternalRefreshAt: 0 },
    fileTree: { refreshGen: 0, dirReadGenByDir: new Map() },
    search: { searchGen: 0, replaceGen: 0 },
    diffFetchGen: 0,
    planGen: 0,
    rootCaseProbed: new Set(),
    rootCaseProbing: new Set(),
    webSession: { stateSnapshotGen: 0, downloadSnapshotGen: 0, annotationsSnapshotGen: 0 },
    writeGenSeq: 0,
    webByTabEpoch: new Map(),
    pasteByOwner: new Map(),
  };
}

// ── 注册表与有界 LRU 容器（全部经 SessionScopedRegistry / 类封装）────────────────

const sessionRegistry = new SessionScopedRegistry({ evictionPolicy: { kind: 'session-bound' } });
const tierABuckets = sessionRegistry.createMap<string, SessionRightPanelMemory>();
const tierCBuckets = sessionRegistry.createMap<string, SessionCoordinationState>();
/** 已证实大小写不敏感的根（sessionId -> Set<canonicalKey>）。 */
const insensitiveRootsBySession = sessionRegistry.createMap<string, Set<string>>();
/** 会话激活/创建单调时钟（用于对账期区分「过期遗留」与「并发新创建」）。 */
const liveClockBySession = sessionRegistry.createMap<string, number>();
let sessionLivenessClock: () => number = () => Date.now();
/** 已删会话墓碑（有界 LRU Set 封顶 512，防止长会话累计泄漏）：拦截删除之后晚归的异步写回，新会话激活时解除。 */
const MAX_DELETED_TOMBSTONES = 512;
const deletedTombstones = new Set<string>();
const sessionDisposeListeners = new Set<(sessionId: string | null) => void>();

function recordDeletedTombstone(sessionId: string): void {
  deletedTombstones.delete(sessionId);
  deletedTombstones.add(sessionId);
  while (deletedTombstones.size > MAX_DELETED_TOMBSTONES) {
    const oldest = deletedTombstones.values().next().value;
    if (oldest === undefined) break;
    deletedTombstones.delete(oldest);
  }
}

export function setSessionMemoryLivenessClock(fn: () => number): void {
  sessionLivenessClock = fn;
}

export function getSessionMemoryLiveAt(sessionId: string): number {
  return liveClockBySession.get(sessionId) ?? 0;
}

export function onRightPanelSessionDisposed(listener: (sessionId: string | null) => void): () => void {
  sessionDisposeListeners.add(listener);
  return () => {
    sessionDisposeListeners.delete(listener);
  };
}

// Tier B 只读可重取派生缓存（双上限）
const fileTreeChildrenLru = new BoundedPayloadLru<string, { rawPath: string; nodes: FsNode[] }>(240, 8 * 1024 * 1024);
const diffDataLru = new BoundedPayloadLru<string, { rawPath: string; payload: unknown }>(64, 16 * 1024 * 1024);
export interface SearchGroupCacheItem extends FsSearchFileHits {
  root: string;
}
const searchGroupsLru = new BoundedPayloadLru<string, SearchGroupCacheItem[]>(32, 16 * 1024 * 1024);
export interface ChangesLruEntry {
  changes: SessionChangeEntry[];
  settledGen: number;
}
const changesLru = new BoundedPayloadLru<string, ChangesLruEntry>(64, 8 * 1024 * 1024);

function makeTierBPathKey(sessionId: string, canonicalKey: string): string {
  return `${sessionId}\0${canonicalKey}`;
}

export function makeWebTabEpochKey(epoch: number, tabId: string): string {
  return `${epoch}\0${tabId}`;
}

/** 从 WebViewState 解析规范 (epoch, tabId)；兼容测试 stub 缺省 epoch 的场景。 */
export function resolveWebTabKey(
  view?: { status?: string; epoch?: number; activeTabId?: string } | null,
): { epoch: number; tabId: string } {
  if (view?.status === 'off') return { epoch: 0, tabId: '' };
  const epoch = view?.epoch && view.epoch > 0 ? view.epoch : 1;
  const tabId = view?.activeTabId || 'default';
  return { epoch, tabId };
}

function isConfirmedCaseInsensitiveRoot(sessionId: string, root: string): boolean {
  const set = insensitiveRootsBySession.get(sessionId);
  if (!set || set.size === 0) return false;
  const k = panelPathKey(root, { caseInsensitive: true });
  return set.has(k);
}

function matchesSessionInsensitiveRoot(sessionId: string, rawPath: string): boolean {
  const set = insensitiveRootsBySession.get(sessionId);
  if (!set || set.size === 0) return false;
  const lower = panelPathKey(rawPath, { caseInsensitive: true });
  for (const rl of set) {
    if (lower === rl || lower.startsWith(`${rl}/`)) return true;
  }
  return false;
}

function rekeyCanonicalRecordForRoot(
  record: Record<string, string>,
  sessionId: string,
  root: string,
): Record<string, string> {
  const opts: CanonicalPathOptions = { root, sessionId };
  const next: Record<string, string> = {};
  for (const [k, rawPath] of Object.entries(record)) {
    const newKey = isPathSameOrUnder(rawPath, root, opts) ? panelPathKey(rawPath, opts) : k;
    if (!(newKey in next)) next[newKey] = rawPath;
  }
  return next;
}

function mergeFilePreviewCollisions(existing: FilePreviewMemory, incoming: FilePreviewMemory): FilePreviewMemory {
  const hasEdit = (e: FilePreviewMemory): boolean =>
    e.editView.selection !== null || e.editView.cmFolds.length > 0 || e.editView.findOpen || Boolean(e.editView.findQuery);
  const hasSource = (e: FilePreviewMemory): boolean =>
    e.sourceView.scrollTop > 0 || e.sourceView.folds.length > 0 || e.sourceView.findOpen || Boolean(e.sourceView.findQuery);
  return {
    ...existing,
    wrap: existing.wrap || incoming.wrap,
    contentSignature: incoming.contentSignature ?? existing.contentSignature,
    consumedLineNonce: incoming.consumedLineNonce ?? existing.consumedLineNonce,
    acknowledgedConflict: incoming.acknowledgedConflict ?? existing.acknowledgedConflict,
    sourceView: hasSource(incoming) && !hasSource(existing) ? incoming.sourceView : existing.sourceView,
    previewView: incoming.previewView.scrollTop > 0 || incoming.previewView.findOpen ? incoming.previewView : existing.previewView,
    editView: hasEdit(incoming) && !hasEdit(existing) ? incoming.editView : existing.editView,
    htmlView: incoming.htmlView.docRevision > existing.htmlView.docRevision ? incoming.htmlView : existing.htmlView,
  };
}

function mergeDiffViewCollisions(existing: DiffViewMemory, incoming: DiffViewMemory): DiffViewMemory {
  return {
    ...existing,
    contentSignature: incoming.contentSignature ?? existing.contentSignature,
    expanded: existing.expanded || incoming.expanded,
    expandedGaps:
      (incoming.expandedGaps?.length ?? 0) >= (existing.expandedGaps?.length ?? 0)
        ? incoming.expandedGaps
        : existing.expandedGaps,
    scrollByLayout: { ...existing.scrollByLayout, ...incoming.scrollByLayout },
    commentDraft: incoming.commentDraft ?? existing.commentDraft,
  };
}

function rekeyPathMapForInsensitiveRoot<T extends { rawPath: string; canonicalKey: string }>(
  map: Map<string, T>,
  sessionId: string,
  root: string,
  merge: (existing: T, incoming: T) => T,
): Map<string, T> {
  const opts: CanonicalPathOptions = { root, sessionId };
  const next = new Map<string, T>();
  for (const [k, item] of map.entries()) {
    const newKey = isPathSameOrUnder(item.rawPath, root, opts) ? panelPathKey(item.rawPath, opts) : k;
    const updated = newKey === k ? item : { ...item, canonicalKey: newKey };
    const existing = next.get(newKey);
    next.set(newKey, existing ? merge(existing, updated) : updated);
  }
  return next;
}

function rekeyTierBLruForInsensitiveRoot<V extends { rawPath: string }>(
  lru: BoundedPayloadLru<string, V>,
  sessionId: string,
  root: string,
): void {
  const opts: CanonicalPathOptions = { root, sessionId };
  for (const [oldMapKey, item] of lru.entriesForSession(sessionId)) {
    if (!isPathSameOrUnder(item.value.rawPath, root, opts)) continue;
    const newCk = panelPathKey(item.value.rawPath, opts);
    const newMapKey = makeTierBPathKey(sessionId, newCk);
    if (newMapKey === oldMapKey) continue;
    lru.delete(oldMapKey);
    if (!lru.has(newMapKey)) {
      lru.set(newMapKey, item.value, sessionId, newCk);
    }
  }
}

function rekeySessionPathsForInsensitiveRoot(sessionId: string, root: string): void {
  const opts: CanonicalPathOptions = { root, sessionId };
  const mem = tierABuckets.get(sessionId);
  if (mem) {
    mem.fileTree.expanded = rekeyCanonicalRecordForRoot(mem.fileTree.expanded, sessionId, root);
    mem.fileTree.collapsedRoots = rekeyCanonicalRecordForRoot(mem.fileTree.collapsedRoots, sessionId, root);
    for (const ref of [mem.fileTree.selectedNode, mem.fileTree.focusedNode, mem.fileTree.clipboard]) {
      if (ref && isPathSameOrUnder(ref.path, root, opts)) {
        ref.canonicalKey = panelPathKey(ref.path, opts);
      }
    }
    mem.filePreviewByPath = rekeyPathMapForInsensitiveRoot(
      mem.filePreviewByPath,
      sessionId,
      root,
      mergeFilePreviewCollisions,
    );
    mem.diffViewByPath = rekeyPathMapForInsensitiveRoot(
      mem.diffViewByPath,
      sessionId,
      root,
      mergeDiffViewCollisions,
    );
  }
  rekeyTierBLruForInsensitiveRoot(fileTreeChildrenLru, sessionId, root);
  rekeyTierBLruForInsensitiveRoot(diffDataLru, sessionId, root);
}

export function confirmRootCaseInsensitive(sessionId: string, root: string, insensitive: boolean): void {
  if (!sessionId || !root || deletedTombstones.has(sessionId)) return;
  const key = panelPathKey(root, { caseInsensitive: true });
  let set = insensitiveRootsBySession.get(sessionId);
  if (insensitive) {
    const already = set?.has(key) ?? false;
    if (!set) {
      set = new Set();
      insensitiveRootsBySession.set(sessionId, set);
    }
    set.add(key);
    if (!already) {
      rekeySessionPathsForInsensitiveRoot(sessionId, root);
      bumpSignalRev('workspaceSignalRev', sessionId);
    }
  } else {
    set?.delete(key);
  }
}

// ── Reactive 轻量信号 Store（供跨组件异步写回即时唤醒在位组件 & ChatView SIDE_PENDING）──

export interface RightPanelSignalState {
  /** 宿主会话 id -> 正在创建 sidechat 分支中。 */
  sidechatOpening: Record<string, boolean>;
  /** 异步请求代次防重入：仅最新请求结束/匹配时清除 OPENING。 */
  sidechatOpeningTokens: Record<string, number>;
  /** 按会话版本号：doRevert 异步写回 / fsEvent / 外部快照到达时自增唤醒在位 UI。 */
  workspaceSignalRev: Record<string, number>;
  pasteSignalRev: Record<string, number>;
  webSignalRev: Record<string, number>;
}

export const useRightPanelMemoryStore: UseBoundStore<StoreApi<RightPanelSignalState>> =
  create<RightPanelSignalState>(() => ({
    sidechatOpening: {},
    sidechatOpeningTokens: {},
    workspaceSignalRev: {},
    pasteSignalRev: {},
    webSignalRev: {},
  }));

function bumpSignalRev(
  slice: 'workspaceSignalRev' | 'pasteSignalRev' | 'webSignalRev',
  sessionId: string,
): void {
  useRightPanelMemoryStore.setState((s) => ({
    [slice]: { ...s[slice], [sessionId]: (s[slice][sessionId] ?? 0) + 1 },
  }));
}

// ── 生命周期与读写 API ──────────────────────────────────────────────────────────

export function isSessionMemoryDeleted(sessionId: string): boolean {
  return !sessionId || deletedTombstones.has(sessionId);
}

export function markSessionMemoryLive(sessionId: string, touchedAt?: number): void {
  if (!sessionId) return;
  deletedTombstones.delete(sessionId);
  if (touchedAt !== undefined) {
    const prev = liveClockBySession.get(sessionId) ?? 0;
    if (touchedAt > prev) liveClockBySession.set(sessionId, touchedAt);
  } else if (!liveClockBySession.has(sessionId)) {
    liveClockBySession.set(sessionId, sessionLivenessClock());
  }
}

export function listAllRightPanelTrackedSessionIds(): string[] {
  const ids = new Set<string>();
  for (const k of tierABuckets.keys()) ids.add(k);
  for (const k of tierCBuckets.keys()) ids.add(k);
  for (const k of insensitiveRootsBySession.keys()) ids.add(k);
  for (const k of liveClockBySession.keys()) ids.add(k);
  for (const k of fileTreeChildrenLru.sessionIds()) ids.add(k);
  for (const k of diffDataLru.sessionIds()) ids.add(k);
  for (const k of searchGroupsLru.sessionIds()) ids.add(k);
  for (const k of changesLru.sessionIds()) ids.add(k);
  return [...ids];
}

export function beginRootCaseProbe(sessionId: string, root: string): boolean {
  const coord = ensureSessionCoordination(sessionId);
  if (!coord || !root) return false;
  const rk = panelPathKey(root);
  if (coord.rootCaseProbed.has(rk) || coord.rootCaseProbing.has(rk)) return false;
  coord.rootCaseProbing.add(rk);
  return true;
}

export function finishRootCaseProbe(sessionId: string, root: string, settled: boolean): void {
  const coord = peekSessionCoordination(sessionId);
  if (!coord || !root) return;
  const rk = panelPathKey(root);
  coord.rootCaseProbing.delete(rk);
  if (settled) coord.rootCaseProbed.add(rk);
}

export function beginSidechatOpening(sessionId: string): number {
  markSessionMemoryLive(sessionId);
  let nextToken = 1;
  useRightPanelMemoryStore.setState((s) => {
    nextToken = (s.sidechatOpeningTokens[sessionId] ?? 0) + 1;
    return {
      sidechatOpening: { ...s.sidechatOpening, [sessionId]: true },
      sidechatOpeningTokens: { ...s.sidechatOpeningTokens, [sessionId]: nextToken },
    };
  });
  return nextToken;
}

export function finishSidechatOpening(sessionId: string, token: number): void {
  useRightPanelMemoryStore.setState((s) => {
    if (s.sidechatOpeningTokens[sessionId] !== token) return {};
    return {
      sidechatOpening: { ...s.sidechatOpening, [sessionId]: false },
    };
  });
}

export function ensureSessionMemory(sessionId: string): SessionRightPanelMemory | null {
  if (!sessionId || deletedTombstones.has(sessionId)) return null;
  if (!liveClockBySession.has(sessionId)) {
    liveClockBySession.set(sessionId, sessionLivenessClock());
  }
  let bucket = tierABuckets.get(sessionId);
  if (!bucket) {
    bucket = createDefaultSessionMemory();
    tierABuckets.set(sessionId, bucket);
  }
  return bucket;
}

export function peekSessionMemory(sessionId: string): SessionRightPanelMemory | null {
  if (!sessionId || deletedTombstones.has(sessionId)) return null;
  return tierABuckets.get(sessionId) ?? null;
}

export function ensureSessionCoordination(sessionId: string): SessionCoordinationState | null {
  if (!sessionId || deletedTombstones.has(sessionId)) return null;
  if (!liveClockBySession.has(sessionId)) {
    liveClockBySession.set(sessionId, sessionLivenessClock());
  }
  let coord = tierCBuckets.get(sessionId);
  if (!coord) {
    coord = createDefaultCoordination();
    tierCBuckets.set(sessionId, coord);
  }
  return coord;
}

export function peekSessionCoordination(sessionId: string): SessionCoordinationState | null {
  if (!sessionId || deletedTombstones.has(sessionId)) return null;
  return tierCBuckets.get(sessionId) ?? null;
}

/** 仅用于测试与生命周期回收；异步场景请配合 deletedTombstones 使用。 */
export function disposeRightPanelSession(sessionId: string, opts?: { tombstone?: boolean }): void {
  if (!sessionId) return;
  if (opts?.tombstone !== false) recordDeletedTombstone(sessionId);
  sessionRegistry.disposeSession(sessionId);
  fileTreeChildrenLru.deleteBySession(sessionId);
  diffDataLru.deleteBySession(sessionId);
  searchGroupsLru.deleteBySession(sessionId);
  changesLru.deleteBySession(sessionId);
  for (const fn of sessionDisposeListeners) fn(sessionId);

  useRightPanelMemoryStore.setState((s) => {
    const nextOpening = { ...s.sidechatOpening };
    const nextTokens = { ...s.sidechatOpeningTokens };
    const nextWs = { ...s.workspaceSignalRev };
    const nextPaste = { ...s.pasteSignalRev };
    const nextWeb = { ...s.webSignalRev };
    delete nextOpening[sessionId];
    delete nextTokens[sessionId];
    delete nextWs[sessionId];
    delete nextPaste[sessionId];
    delete nextWeb[sessionId];
    return {
      sidechatOpening: nextOpening,
      sidechatOpeningTokens: nextTokens,
      workspaceSignalRev: nextWs,
      pasteSignalRev: nextPaste,
      webSignalRev: nextWeb,
    };
  });
}

export function resetAllRightPanelMemoryForTest(): void {
  sessionRegistry.disposeAll();
  deletedTombstones.clear();
  fileTreeChildrenLru.clear();
  diffDataLru.clear();
  searchGroupsLru.clear();
  changesLru.clear();
  for (const fn of sessionDisposeListeners) fn(null);
  useRightPanelMemoryStore.setState({
    sidechatOpening: {},
    sidechatOpeningTokens: {},
    workspaceSignalRev: {},
    pasteSignalRev: {},
    webSignalRev: {},
  });
}

// ── FilePreview / DiffView 细粒度读写助手 ─────────────────────────────────────

export function getOrCreateFilePreviewMemory(
  sessionId: string,
  rawPath: string,
  opts?: CanonicalPathOptions,
): FilePreviewMemory | null {
  const mem = ensureSessionMemory(sessionId);
  if (!mem) return null;
  const key = panelPathKey(rawPath, { ...opts, sessionId });
  let entry = mem.filePreviewByPath.get(key);
  if (!entry) {
    entry = createDefaultFilePreviewMemory(rawPath, key);
    mem.filePreviewByPath.set(key, entry);
  } else {
    entry.rawPath = rawPath;
  }
  return entry;
}

export function peekFilePreviewMemory(
  sessionId: string,
  rawPath: string,
  opts?: CanonicalPathOptions,
): FilePreviewMemory | null {
  const mem = peekSessionMemory(sessionId);
  if (!mem) return null;
  const key = panelPathKey(rawPath, { ...opts, sessionId });
  return mem.filePreviewByPath.get(key) ?? null;
}

export function deleteFilePreviewMemory(
  sessionId: string,
  rawPath: string,
  opts?: CanonicalPathOptions,
): boolean {
  const mem = peekSessionMemory(sessionId);
  if (!mem) return false;
  const key = panelPathKey(rawPath, { ...opts, sessionId });
  return mem.filePreviewByPath.delete(key);
}

export function getOrCreateDiffViewMemory(
  sessionId: string,
  rawPath: string,
  opts?: CanonicalPathOptions,
): DiffViewMemory | null {
  const mem = ensureSessionMemory(sessionId);
  if (!mem) return null;
  const key = panelPathKey(rawPath, { ...opts, sessionId });
  let entry = mem.diffViewByPath.get(key);
  if (!entry) {
    entry = createDefaultDiffViewMemory(rawPath, key);
    mem.diffViewByPath.set(key, entry);
  } else {
    entry.rawPath = rawPath;
  }
  return entry;
}

export function peekDiffViewMemory(
  sessionId: string,
  rawPath: string,
  opts?: CanonicalPathOptions,
): DiffViewMemory | null {
  const mem = peekSessionMemory(sessionId);
  if (!mem) return null;
  const key = panelPathKey(rawPath, { ...opts, sessionId });
  return mem.diffViewByPath.get(key) ?? null;
}

// ── Terminal 子资源记忆 ──────────────────────────────────────────────────────

export function getTerminalScrollMemory(sessionId: string, termId: string): TerminalScrollMemory | null {
  const mem = peekSessionMemory(sessionId);
  return mem?.terminalById.get(termId) ?? null;
}

export function setTerminalScrollMemory(
  sessionId: string,
  termId: string,
  scroll: TerminalScrollMemory,
): void {
  const mem = ensureSessionMemory(sessionId);
  if (!mem) return;
  mem.terminalById.set(termId, scroll);
}

export function deleteTerminalMemory(sessionId: string, termId: string): void {
  const mem = peekSessionMemory(sessionId);
  mem?.terminalById.delete(termId);
}

export function getOrCreatePlanDocMemory(
  sessionId: string,
  previewMsgId: string,
): PlanDocPanelMemory | null {
  const mem = ensureSessionMemory(sessionId);
  if (!mem) return null;
  const key = previewMsgId || 'plan';
  let entry = mem.planDocByMsgId.get(key);
  if (!entry) {
    entry = {
      previewMsgId: key,
      scrollTop: 0,
      footInput: '',
      annotationPopupDraft: null,
    };
    mem.planDocByMsgId.set(key, entry);
  }
  return entry;
}

export function peekPlanDocMemory(
  sessionId: string,
  previewMsgId: string,
): PlanDocPanelMemory | null {
  const mem = peekSessionMemory(sessionId);
  if (!mem) return null;
  return mem.planDocByMsgId.get(previewMsgId || 'plan') ?? null;
}

export function deletePlanDocMemory(sessionId: string, previewMsgId: string): void {
  const mem = peekSessionMemory(sessionId);
  mem?.planDocByMsgId.delete(previewMsgId || 'plan');
}

// ── Workspace 异步状态写回（doRevert / changes 等）──────────────────────────────

export function writeRevertConflictsMemory(sessionId: string, conflicts: string[]): void {
  const mem = ensureSessionMemory(sessionId);
  if (!mem) return;
  mem.workspace.revertConflicts = [...conflicts];
  bumpSignalRev('workspaceSignalRev', sessionId);
}

export function notifyWorkspaceSignalChanged(sessionId: string): void {
  if (isSessionMemoryDeleted(sessionId)) return;
  bumpSignalRev('workspaceSignalRev', sessionId);
}

// ── Web Tab `(epoch, tabId)` 隔离记忆 & 代次 / 游标管理 ───────────────────────

export function getOrCreateWebTabMemory(
  sessionId: string,
  epoch: number,
  tabId: string,
): WebTabMemory | null {
  if (!tabId || epoch <= 0) return null;
  const mem = ensureSessionMemory(sessionId);
  if (!mem) return null;
  const k = makeWebTabEpochKey(epoch, tabId);
  let entry = mem.web.tabsByEpochKey.get(k);
  if (!entry) {
    entry = createDefaultWebTabMemory();
    mem.web.tabsByEpochKey.set(k, entry);
  }
  return entry;
}

export function peekWebTabMemory(sessionId: string, epoch: number, tabId: string): WebTabMemory | null {
  if (!tabId || epoch <= 0) return null;
  const mem = peekSessionMemory(sessionId);
  if (!mem) return null;
  return mem.web.tabsByEpochKey.get(makeWebTabEpochKey(epoch, tabId)) ?? null;
}

export function deleteWebTabMemory(sessionId: string, epoch: number, tabId: string): void {
  if (!tabId) return;
  const k = makeWebTabEpochKey(epoch, tabId);
  const mem = peekSessionMemory(sessionId);
  mem?.web.tabsByEpochKey.delete(k);
  const coord = peekSessionCoordination(sessionId);
  coord?.webByTabEpoch.delete(k);
  bumpWebTabPasteEpoch(sessionId, epoch, tabId);
  bumpSignalRev('webSignalRev', sessionId);
}

/** epoch === 0 (WEB_VIEW_OFF) 或 epoch 递增时清理所有旧 epoch 下的 tab 记忆。 */
export function pruneStaleWebEpochs(sessionId: string, activeEpoch: number): void {
  const mem = peekSessionMemory(sessionId);
  const coord = peekSessionCoordination(sessionId);
  if (!mem && !coord) return;
  const prefix = `${activeEpoch}\0`;
  if (mem) {
    for (const k of [...mem.web.tabsByEpochKey.keys()]) {
      if (activeEpoch <= 0 || !k.startsWith(prefix)) mem.web.tabsByEpochKey.delete(k);
    }
    if (activeEpoch <= 0) {
      mem.web.session.drawerOpen = false;
      mem.web.session.errorReviewOpen = false;
    }
  }
  if (coord) {
    for (const k of [...coord.webByTabEpoch.keys()]) {
      if (activeEpoch <= 0 || !k.startsWith(prefix)) coord.webByTabEpoch.delete(k);
    }
    for (const ownerKey of [...coord.pasteByOwner.keys()]) {
      if (!ownerKey.startsWith('web:')) continue;
      if (activeEpoch <= 0 || !ownerKey.startsWith(`web:${activeEpoch}:`)) {
        const rec = coord.pasteByOwner.get(ownerKey);
        if (rec) {
          rec.draftEpoch += 1;
          rec.pendingSaveTokens.clear();
        }
        coord.pasteByOwner.delete(ownerKey);
      }
    }
  }
}

export function getWebTabCoord(
  sessionId: string,
  epoch: number,
  tabId: string,
): WebTabCoordination | null {
  if (!tabId || epoch <= 0) return null;
  const coord = ensureSessionCoordination(sessionId);
  if (!coord) return null;
  const k = makeWebTabEpochKey(epoch, tabId);
  let entry = coord.webByTabEpoch.get(k);
  if (!entry) {
    entry = {
      recordSnapshotGen: 0,
      errorReportGen: 0,
      debugSnapshotGen: 0,
      storageSnapshotGen: 0,
      debugSendGen: 0,
      findGen: 0,
      latestWriteGen: 0,
      settledWriteGen: 0,
    };
    coord.webByTabEpoch.set(k, entry);
  }
  return entry;
}

export function peekWebTabCoord(
  sessionId: string,
  epoch: number,
  tabId: string,
): WebTabCoordination | null {
  if (!tabId || epoch <= 0) return null;
  const coord = peekSessionCoordination(sessionId);
  if (!coord) return null;
  return coord.webByTabEpoch.get(makeWebTabEpochKey(epoch, tabId)) ?? null;
}

export function allocateWebWriteGen(sessionId: string, epoch: number, tabId: string): number {
  const coord = ensureSessionCoordination(sessionId);
  const tabCoord = getWebTabCoord(sessionId, epoch, tabId);
  if (!coord || !tabCoord) return 0;
  coord.writeGenSeq += 1;
  tabCoord.latestWriteGen = coord.writeGenSeq;
  return coord.writeGenSeq;
}

export function recordSettledWebWriteGen(
  sessionId: string,
  epoch: number,
  tabId: string,
  writeGen: number,
  settledFromMain?: number,
): boolean {
  const tabCoord = peekWebTabCoord(sessionId, epoch, tabId);
  if (!tabCoord) return false;
  if (settledFromMain !== undefined && settledFromMain > tabCoord.settledWriteGen) {
    tabCoord.settledWriteGen = settledFromMain;
  } else if (writeGen > tabCoord.settledWriteGen) {
    tabCoord.settledWriteGen = writeGen;
  }
  return writeGen >= tabCoord.latestWriteGen;
}

export function isWebWriteSettled(sessionId: string, epoch: number, tabId: string): boolean {
  const tabCoord = peekWebTabCoord(sessionId, epoch, tabId);
  return !tabCoord || tabCoord.settledWriteGen >= tabCoord.latestWriteGen;
}

// ── 粘贴保存协调表（v11 §1.3.C.4 & §3.4）──────────────────────────────────────

export type WebPasteSurface = 'recording-review' | 'error-review' | 'debug-compose';

export function makeWebPasteOwnerKey(epoch: number, tabId: string, surface: WebPasteSurface): string {
  return `web:${epoch}:${tabId}:${surface}`;
}

function getOrCreatePasteOwner(sessionId: string, ownerKey: string): PasteOwnerCoordination | null {
  const coord = ensureSessionCoordination(sessionId);
  if (!coord) return null;
  let rec = coord.pasteByOwner.get(ownerKey);
  if (!rec) {
    rec = { draftEpoch: 1, pendingSaveTokens: new Set() };
    coord.pasteByOwner.set(ownerKey, rec);
  }
  return rec;
}

export function getPasteDraftEpoch(sessionId: string, ownerKey: string): number {
  return peekSessionCoordination(sessionId)?.pasteByOwner.get(ownerKey)?.draftEpoch ?? 1;
}

export function beginPasteSave(sessionId: string, ownerKey: string, token: string): number | null {
  const rec = getOrCreatePasteOwner(sessionId, ownerKey);
  if (!rec) return null;
  rec.pendingSaveTokens.add(token);
  bumpSignalRev('pasteSignalRev', sessionId);
  return rec.draftEpoch;
}

export function endPasteSave(sessionId: string, ownerKey: string, token: string): void {
  const rec = peekSessionCoordination(sessionId)?.pasteByOwner.get(ownerKey);
  if (!rec) return;
  rec.pendingSaveTokens.delete(token);
  bumpSignalRev('pasteSignalRev', sessionId);
}

export function isPasteSaveValid(sessionId: string, ownerKey: string, epoch: number): boolean {
  if (isSessionMemoryDeleted(sessionId)) return false;
  const rec = peekSessionCoordination(sessionId)?.pasteByOwner.get(ownerKey);
  return !!rec && rec.draftEpoch === epoch;
}

export function bumpPasteDraftEpoch(sessionId: string, ownerKey: string): number {
  const rec = getOrCreatePasteOwner(sessionId, ownerKey);
  if (!rec) return 0;
  rec.draftEpoch += 1;
  rec.pendingSaveTokens.clear();
  bumpSignalRev('pasteSignalRev', sessionId);
  return rec.draftEpoch;
}

export function bumpWebTabPasteEpoch(sessionId: string, epoch: number, tabId: string): void {
  const surfaces: WebPasteSurface[] = ['recording-review', 'error-review', 'debug-compose'];
  for (const s of surfaces) {
    const k = makeWebPasteOwnerKey(epoch, tabId, s);
    const rec = peekSessionCoordination(sessionId)?.pasteByOwner.get(k);
    if (rec) {
      rec.draftEpoch += 1;
      rec.pendingSaveTokens.clear();
    }
  }
  bumpSignalRev('pasteSignalRev', sessionId);
}

export function isPasteSavingForOwner(sessionId: string, ownerKey: string): boolean {
  const rec = peekSessionCoordination(sessionId)?.pasteByOwner.get(ownerKey);
  return !!rec && rec.pendingSaveTokens.size > 0;
}

/** 原子追加粘贴完成后的图片路径到 Web 复核/Compose 草稿（已切走或跨代则严格丢弃）。 */
export function appendSavedWebPasteImage(
  sessionId: string,
  epoch: number,
  tabId: string,
  surface: WebPasteSurface,
  draftEpoch: number,
  savedPath: string,
): boolean {
  const ownerKey = makeWebPasteOwnerKey(epoch, tabId, surface);
  if (!isPasteSaveValid(sessionId, ownerKey, draftEpoch)) return false;
  const tabMem = getOrCreateWebTabMemory(sessionId, epoch, tabId);
  if (!tabMem) return false;
  if (surface === 'recording-review') {
    if (!tabMem.recordingReview) {
      tabMem.recordingReview = {
        startedAt: Date.now(),
        includeNet: false,
        draft: '',
        pastedImagePaths: [],
        stepsScrollTop: 0,
      };
    }
    if (!tabMem.recordingReview.pastedImagePaths.includes(savedPath)) {
      tabMem.recordingReview.pastedImagePaths = [...tabMem.recordingReview.pastedImagePaths, savedPath];
    }
  } else if (surface === 'error-review') {
    if (!tabMem.errorReview.pastedImagePaths.includes(savedPath)) {
      tabMem.errorReview.pastedImagePaths = [...tabMem.errorReview.pastedImagePaths, savedPath];
    }
  } else {
    if (!tabMem.debugDrawer.composePastedImagePaths.includes(savedPath)) {
      tabMem.debugDrawer.composePastedImagePaths = [
        ...tabMem.debugDrawer.composePastedImagePaths,
        savedPath,
      ];
    }
  }
  bumpSignalRev('pasteSignalRev', sessionId);
  return true;
}

// ── Tier B 读写接口 ───────────────────────────────────────────────────────────

export function getCachedTreeChildren(
  sessionId: string,
  rawDir: string,
  opts?: CanonicalPathOptions,
): FsNode[] | undefined {
  if (isSessionMemoryDeleted(sessionId)) return undefined;
  const k = makeTierBPathKey(sessionId, panelPathKey(rawDir, { ...opts, sessionId }));
  return fileTreeChildrenLru.get(k)?.nodes;
}

export function setCachedTreeChildren(
  sessionId: string,
  rawDir: string,
  nodes: FsNode[],
  opts?: CanonicalPathOptions,
): void {
  if (isSessionMemoryDeleted(sessionId)) return;
  const ck = panelPathKey(rawDir, { ...opts, sessionId });
  fileTreeChildrenLru.set(makeTierBPathKey(sessionId, ck), { rawPath: rawDir, nodes }, sessionId, ck);
}

export function deleteCachedTreeChildren(
  sessionId: string,
  rawDir: string,
  opts?: CanonicalPathOptions,
): void {
  const ck = panelPathKey(rawDir, { ...opts, sessionId });
  fileTreeChildrenLru.delete(makeTierBPathKey(sessionId, ck));
}

export function getCachedDiffData<T = unknown>(
  sessionId: string,
  rawPath: string,
  opts?: CanonicalPathOptions,
): T | undefined {
  if (isSessionMemoryDeleted(sessionId)) return undefined;
  const k = makeTierBPathKey(sessionId, panelPathKey(rawPath, { ...opts, sessionId }));
  return diffDataLru.get(k)?.payload as T | undefined;
}

export function setCachedDiffData(
  sessionId: string,
  rawPath: string,
  payload: unknown,
  opts?: CanonicalPathOptions,
): void {
  if (isSessionMemoryDeleted(sessionId)) return;
  const ck = panelPathKey(rawPath, { ...opts, sessionId });
  diffDataLru.set(makeTierBPathKey(sessionId, ck), { rawPath, payload }, sessionId, ck);
}

export function getCachedSearchGroups(sessionId: string): SearchGroupCacheItem[] | undefined {
  if (isSessionMemoryDeleted(sessionId)) return undefined;
  return searchGroupsLru.get(sessionId);
}

export function setCachedSearchGroups(sessionId: string, groups: SearchGroupCacheItem[]): void {
  if (isSessionMemoryDeleted(sessionId)) return;
  searchGroupsLru.set(sessionId, groups, sessionId);
}

export function deleteCachedSearchGroups(sessionId: string): void {
  searchGroupsLru.delete(sessionId);
}

export function getCachedChanges(sessionId: string): ChangesLruEntry | undefined {
  if (isSessionMemoryDeleted(sessionId)) return undefined;
  return changesLru.get(sessionId);
}

export function setCachedChanges(sessionId: string, entry: ChangesLruEntry): void {
  if (isSessionMemoryDeleted(sessionId)) return;
  changesLru.set(sessionId, entry, sessionId);
}

export function deleteCachedChanges(sessionId: string): void {
  changesLru.delete(sessionId);
}

export function clearAllCachedChangesForTest(): void {
  changesLru.clear();
}

export function getTierBStatsForTest(): {
  treeChildrenEntries: number;
  diffDataEntries: number;
  searchGroupsEntries: number;
  changesEntries: number;
} {
  return {
    treeChildrenEntries: fileTreeChildrenLru.size,
    diffDataEntries: diffDataLru.size,
    searchGroupsEntries: searchGroupsLru.size,
    changesEntries: changesLru.size,
  };
}

export function listSessionTierBPathsForMove(sessionId: string): {
  treeDirs: Array<{ oldMapKey: string; rawPath: string; canonicalKey: string; nodes: FsNode[] }>;
  diffs: Array<{ oldMapKey: string; rawPath: string; canonicalKey: string; payload: unknown }>;
} {
  return {
    treeDirs: fileTreeChildrenLru
      .entriesForSession(sessionId)
      .filter((entry): entry is [string, LruItem<{ rawPath: string; nodes: FsNode[] }> & { canonicalPath: string }] =>
        typeof entry[1].canonicalPath === 'string',
      )
      .map(([oldMapKey, item]) => ({
        oldMapKey,
        rawPath: item.value.rawPath,
        canonicalKey: item.canonicalPath,
        nodes: item.value.nodes,
      })),
    diffs: diffDataLru
      .entriesForSession(sessionId)
      .filter((entry): entry is [string, LruItem<{ rawPath: string; payload: unknown }> & { canonicalPath: string }] =>
        typeof entry[1].canonicalPath === 'string',
      )
      .map(([oldMapKey, item]) => ({
        oldMapKey,
        rawPath: item.value.rawPath,
        canonicalKey: item.canonicalPath,
        payload: item.value.payload,
      })),
  };
}

export function replaceMovedTierBKeys(
  sessionId: string,
  treeMoves: Array<{ oldMapKey: string; newRawPath: string; newCanonicalKey: string; nodes: FsNode[] }>,
  treeDeletes: string[],
  diffMoves: Array<{ oldMapKey: string; newRawPath: string; newCanonicalKey: string; payload: unknown }>,
  diffDeletes: string[],
): void {
  for (const k of treeDeletes) fileTreeChildrenLru.delete(k);
  for (const m of treeMoves) {
    fileTreeChildrenLru.delete(m.oldMapKey);
    fileTreeChildrenLru.set(
      makeTierBPathKey(sessionId, m.newCanonicalKey),
      { rawPath: m.newRawPath, nodes: m.nodes },
      sessionId,
      m.newCanonicalKey,
    );
  }
  for (const k of diffDeletes) diffDataLru.delete(k);
  for (const m of diffMoves) {
    diffDataLru.delete(m.oldMapKey);
    diffDataLru.set(
      makeTierBPathKey(sessionId, m.newCanonicalKey),
      { rawPath: m.newRawPath, payload: m.payload },
      sessionId,
      m.newCanonicalKey,
    );
  }
}

export function notifyWebSignalChanged(sessionId: string): void {
  if (isSessionMemoryDeleted(sessionId)) return;
  bumpSignalRev('webSignalRev', sessionId);
}

/** 用于 WebRecorded step 与 ErrorReportReview / DebugDrawer 等读取卡片引用（保留接口边界）。 */
export type { WebDebugCard };
