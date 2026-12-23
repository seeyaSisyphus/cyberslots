/**
 * FilePreview — read/edit a workspace file. Markdown opens in rendered
 * preview by default (spec F6); code shows with highlight.js syntax
 * colors + line numbers. Edit mode is a plain editor with save.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import CodeMirror from '@uiw/react-codemirror';
import { languages } from '@codemirror/language-data';
import { codeFolding, foldEffect, LanguageDescription, syntaxHighlighting, unfoldEffect, type LanguageSupport } from '@codemirror/language';
import { closeSearchPanel, openSearchPanel, searchPanelOpen } from '@codemirror/search';
import { Compartment, RangeSet, StateEffect, StateField } from '@codemirror/state';
import { computeStickyChain, vsFindSearch } from './cmFindPanel';
import { EditorView, GutterMarker, ViewPlugin, highlightTrailingWhitespace, keymap, lineNumberMarkers, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { MessageSquarePlus } from 'lucide-react';

import type { GitBaseContent } from '@shared/ipc';
import { useChatStore, type FilePreviewViewState } from '../../store/chatStore';
import { showToast } from '../../store/toastStore';
import {
  computeContentSignature,
  deleteCachedFilePreviewData,
  deleteFilePreviewMemory,
  getCachedFilePreviewData,
  getOrCreateFilePreviewMemory,
  isSessionMemoryDeleted,
  panelPathEq,
  panelPathKey,
  patchCachedFilePreviewGitBase,
  peekFilePreviewMemory,
  setCachedFilePreviewData,
  useRightPanelMemoryStore,
} from '../../store/rightPanelMemoryStore';
import { startDeepLinkScrollCommit } from '../../hooks/scrollRestoreCore';
import { Z_CLASS, Z_INDEX } from '../../layers/zIndex';
import { useEscClose } from '../../hooks/useEscClose';
import { useScrollPositionRestore } from '../../hooks/useScrollPositionRestore';
import { BrandSpinner } from '../brand';
import { useT } from '../../i18n';
import { copyText } from '../../lib/clipboard';
import { anyOverlayOpen } from '../../shortcuts';
import { computeLineDiff, EMPTY_LINE_DIFF, type LineDiff } from '@shared/diffRows';
import { analyzeHtmlStaticPreview } from '@shared/htmlPreview';
import { Tip } from '../Tip';
import { useCompactHeader } from './panelPaneWidths';
import { FilePreviewBanners, FilePreviewHeader, UnsavedChangesDialog } from './FilePreviewChrome';
import {
  buildDiskCacheEntry,
  buildNextFilePreviewSnap,
  classifyReloadedDiskContent,
  computeLineDiffForGitBase,
  evaluatePreviewSaveShortcut,
  isBinaryDiskText,
  isFilePreviewWritable,
  isHtmlDocExt,
  isMdDocExt,
  isPreviewableDocExt,
  isRevalidatedDiskNoop,
  isSameFilePreviewSnap,
  isSameGitBase,
  resolveHtmlScriptHeaderFlags,
  resolveInitialFileHydration,
  resolveLoadedFileMode,
  type FilePreviewMode,
  type InitialFileHydration,
} from './filePreviewHelpers';
import { enqueueFileSave, reconcileSnapshotAfterSave, subscribeFileSaved } from './fileSaveCoordinator';
import { findFilePreviewSnap } from './workspaceTabs';
import { probeRootCaseInsensitive } from './rootCaseProbe';
import {
  buildFilePreviewCmFindOptions,
  getPreviewFindBucket,
  getSavedPreviewScroll,
  isConflictAcknowledged,
  recordEditableHtmlPreference,
  resolveBinaryRecoveryMode,
  restoreEditViewMemory,
  savePreviewScroll,
  syncEditViewMemory,
  syncPreviewFindField,
} from './filePreviewMemory';

import {
  buildLineMarkers,
  buildSelectionHighlight,
  CM_BASIC_SETUP,
  CM_HIGHLIGHT,
  CM_THEME,
  collectPreviewFind,
  countTextLines,
  EMPTY_PREVIEW_FIND,
  foldedLinesField,
  FOLD_GUTTER,
  FOLD_HEURISTIC,
  FOLD_PILL_CONFIG,
  INDENT_GUIDES,
  PV_ROW_H,
  PV_TOP_PAD,
  SELECTION_LINE_HIGHLIGHT,
} from './filePreviewCodeMirror';
import {
  DiffOverview,
  EditorStatusBar,
  MdSelectionArea,
  NumberedSource,
  PreviewFindBar,
  SandboxedHtmlPreview,
} from './FilePreviewPanels';

export { buildSelectionHighlight };

// 扩展名 → highlight.js 语言的表已下沉 @shared/highlightLangs（与手机端同一份）。

const EMPTY_STICKY: Array<{ ln: number; text: string }> = [];
/** 冷读盘延迟展示 loading 的阈值（ms）：本地 SSD 常规读盘 <15ms，避免切文件时每次闪一下转圈。 */
const LOADING_INDICATOR_DELAY_MS = 120;

/**
 * 外部改盘监视的订阅登记表（模块级单例）。
 *
 * 为什么不是每个 FilePreview 各调一次 `fsWatch`：该通道是**覆盖式**语义
 * （主进程按 webContents 归属整批替换订阅集），而多个会话/多份 ChatView 可能
 * 同时挂载各自的 FilePreview —— 各自覆盖式声明会互相把对方的订阅挤掉，表现为
 * 「只有最后打开的那个文件能实时刷新」。这里在渲染层先归并成全集再声明一次。
 */
const watchRegistry = new Map<string, number>();
let watchPushTimer: ReturnType<typeof setTimeout> | null = null;

/** 归并后的订阅集推给主进程（微任务级合并：同一拍内多个实例挂载/卸载只发一次）。 */
function flushWatchRegistry(): void {
  watchPushTimer = null;
  // 老版本 preload / 测试桩可能没有这个通道：缺了就静默降级为「无实时刷新」，
  // 绝不能因为一个可选增强把预览整个打挂（手动切文件重开仍然照常工作）。
  void window.cyberslots?.fsWatch?.([...watchRegistry.keys()]);
}

function retainWatch(path: string): void {
  watchRegistry.set(path, (watchRegistry.get(path) ?? 0) + 1);
  if (watchPushTimer) clearTimeout(watchPushTimer);
  watchPushTimer = setTimeout(flushWatchRegistry, 0);
}

function releaseWatch(path: string): void {
  const n = watchRegistry.get(path);
  if (n === undefined) return;
  if (n > 1) watchRegistry.set(path, n - 1);
  else watchRegistry.delete(path);
  if (watchPushTimer) clearTimeout(watchPushTimer);
  watchPushTimer = setTimeout(flushWatchRegistry, 0);
}

interface Props {
  path: string;
  root: string;
  /** 多根 workspace：header 目录前缀补 root 名（与 ChangesList 同口径）。 */
  showRootName?: boolean;
  /** 所属会话 —— 「添加到对话」把选区卡片投递到该会话的输入框。 */
  sessionId: string;
  /** 可选链接解析会话（如从带独立 worktree 的 sidechat 打开时传分支 id，二级相对链接/Alt 打开沿用分支根）。 */
  linkSessionId?: string;
  /** 变化时重新读盘刷新（AI 编辑/回退后实时同步）。 */
  reloadKey?: string;
  /** 打开时滚动到的行号（AI 文件链接 path:line）；1-based，未提供不跳转。 */
  initialLine?: number;
  /** initialLine 的重触发信号（工作区搜索点击命中行）：同行重复点击也要重新跳转，
   *  nonce 变化即新请求；reload 同步时 nonce 不变，不重复拉回旧行。 */
  initialLineNonce?: number;
  /** 所在 WorkspacePanel 被其他 tab 隐藏时保持挂载；隐藏时关闭浮层/搜索并停用快捷键。 */
  hidden?: boolean;
  /** 工作区外只读文档（如引擎产物目录下的计划/报告）：隐藏编辑入口、禁写盘与 git 基准查询。 */
  readOnly?: boolean;
  /** 窄态单栏模式下展示「显示文件树」入口。 */
  showListToggle?: boolean;
  onShowList?: () => void;
  /** 上方已有 EditorTabBar 时隐藏本面包屑条自带的关闭按钮，避免双 X 重复。 */
  hideClose?: boolean;
  onClose: () => void;
}

type Mode = FilePreviewMode;

export default function FilePreview({ path, root, showRootName, sessionId, linkSessionId, reloadKey, initialLine, initialLineNonce, hidden = false, readOnly = false, showListToggle = false, onShowList, hideClose = false, onClose }: Props): JSX.Element {
  const effectiveLinkSessionId = linkSessionId ?? sessionId;
  const t = useT();
  const wsSignalRev = useRightPanelMemoryStore((s) => s.workspaceSignalRev[sessionId] ?? 0);
  void wsSignalRev;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const { ref: headerRef, compact } = useCompactHeader<HTMLDivElement>();
  const pathOpts = useMemo(() => ({ root, sessionId }), [root, sessionId]);
  const initialFpMem = peekFilePreviewMemory(sessionId, path, { root, sessionId });
  const initialExt = path.split(/[.]/).pop()?.toLowerCase() ?? '';
  const initialFileName = path.split(/[\\/]/).pop() ?? path;
  const initialFindBucket = getPreviewFindBucket(initialFpMem, isMdDocExt(initialExt));
  const initHydrationRef = useRef<InitialFileHydration | null>(null);
  if (initHydrationRef.current === null) {
    const persisted = findFilePreviewSnap(
      useChatStore.getState().filePreviewViews[sessionId],
      path,
      { root, sessionId },
    )?.snap;
    initHydrationRef.current = resolveInitialFileHydration({
      path,
      readOnly,
      persisted,
      htmlView: initialFpMem?.htmlView,
      cached: getCachedFilePreviewData(sessionId, path, { root, sessionId }),
    });
  }
  const initH = initHydrationRef.current;
  const explicitModeRef = useRef<boolean>(initH.modeExplicit);
  const [text, setText] = useState<string | null>(initH.text);
  const [draft, setDraft] = useState(initH.draft);
  const [truncated, setTruncated] = useState(initH.truncated);
  const [ext, setExt] = useState(initH.ext);
  const [mode, setMode] = useState<Mode>(initH.mode);
  const [consumedNonceTick, setConsumedNonceTick] = useState(0);
  const [editorReadyTick, setEditorReadyTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** 编辑模式语法高亮语言（已加载语言同步命中 desc.support，避免每次切文件先无高亮闪烁）。 */
  const [editLang, setEditLang] = useState<LanguageSupport | null>(
    () => LanguageDescription.matchFilename(languages, initialFileName)?.support ?? null,
  );
  /** git 基准（HEAD 内容 + 文件状态）；null = 未拉取/非 git。 */
  const [gitBase, setGitBase] = useState<GitBaseContent | null>(initH.gitBase);
  /** 状态栏：光标行/列 + 选区字符数。 */
  const [stat, setStat] = useState({ line: 1, col: 1, selLen: 0 });
  /** 非 null = 编辑中未保存，但 AI 已改磁盘 — 存磁盘新内容及截断元数据供冲突提示与安全加载。 */
  const [conflict, setConflict] = useState<{ text: string; truncated: boolean; ext?: string } | null>(null);
  /** 未保存确认弹窗：'close' = 关文件 / 'exit' = 退出编辑，null = 不弹。 */
  const [unsavedAsk, setUnsavedAsk] = useState<'close' | 'exit' | null>(null);
  /** 图片文件的 data URL（非 null 即图片预览态）。 */
  const [imageUrl, setImageUrl] = useState<string | null>(initH.imageUrl);
  /** 二进制文件标记（含读不出 data URL 的图片）— 只给提示，不预览不编辑。 */
  const [binary, setBinary] = useState(initH.binary);
  /** 脏草稿期间磁盘暂变为二进制的写保护标记：保留草稿可见并禁写，磁盘恢复文本后自动解除。 */
  const [diskBinary, setDiskBinary] = useState(initH.diskBinary);
  /** 大文件进入编辑态时读全量中（pencil 按钮转圈）。 */
  const [loadingFull, setLoadingFull] = useState(false);
  const fullReadSeqRef = useRef(0);
  /** 已读全量的大文件：reload 同步也要读全量，避免被截断文本顶掉。 */
  const fullLoadedRef = useRef(initH.fullLoaded);
  /** 当前 state 已经归属的 path；防止切文件那一帧把上一文件的草稿写进新 path。 */
  const loadedPathRef = useRef<string | null>(initH.hydrated && initH.text !== null ? path : null);
  /** 纯图片文件标记：reload 同步跳过（二进制文本文件不再跳过，支持外部恢复文本后自愈）。 */
  const isImageRef = useRef(initH.isImage);
  /** 记录首帧已同步水合的身份键，避免挂载首拍 useEffect 误把缓存内容清回 null 触发闪烁。 */
  const hydratedMountKeyRef = useRef<string>(initH.hydrated ? `${sessionId}\0${path}\0${readOnly ? 1 : 0}` : '');
  const binaryRef = useRef(binary);
  binaryRef.current = binary;
  const diskBinaryRef = useRef(diskBinary);
  diskBinaryRef.current = diskBinary;
  const truncatedRef = useRef(truncated);
  truncatedRef.current = truncated;
  const extRef = useRef(ext);
  extRef.current = ext;
  const isWaitingContent = text === null && !imageUrl && !binary && !error;
  const [showLoadingSpinner, setShowLoadingSpinner] = useState(false);
  useEffect(() => {
    if (!isWaitingContent) {
      setShowLoadingSpinner(false);
      return;
    }
    const timer = setTimeout(() => setShowLoadingSpinner(true), LOADING_INDICATOR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isWaitingContent, path, sessionId]);
  /** 单调读盘代次：协调首载 / reload / 全量读取 / 聚焦恢复 / 删除探针与落盘写回，确保滞后回包绝不覆写更新态。 */
  const readGenRef = useRef(0);
  const applyReloadedRef = useRef<((f: { text: string; truncated: boolean; ext: string }) => void) | null>(null);
  /** 外部改盘信号（主进程 fs:file-changed 推送）：递增即重取 git 基准 + 重读正文。
   *  与 reloadKey 分开是因为语义不同 —— reloadKey 是「AI 正在改」，本信号是
   *  「盘上已经不是我们看到的那份」，两者都要刷新但触发源与节流口径无关。 */
  const [externalNonce, setExternalNonce] = useState(0);
  /** 磁盘上的文件已不存在（orphan 态）。与 dirty **正交**：删除是外部事件而非
   *  本地编辑，故不置 dirty；内容一律保留（VS Code TextFileEditorModel 同语义）。
   *  不持久化——切会话/折叠 dock 重挂载后由 [path] 读盘失败 + 存在性探针自愈。 */
  const [deleted, setDeleted] = useState(false);

  /** 预览态（源码/纯文本视图）文件内搜索；初始从 Tier A 恢复。编辑态仍走 CodeMirror search panel。 */
  const [findOpen, setFindOpenState] = useState<boolean>(() => initialFindBucket?.findOpen ?? false);
  const [findQuery, setFindQueryState] = useState<string>(() => initialFindBucket?.findQuery ?? '');
  const [findCase, setFindCase] = useState(false);
  const [findWord, setFindWord] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [findIndex, setFindIndexState] = useState<number>(() => initialFindBucket?.findMatchIdx ?? 0);
  /** 每次 Ctrl+F 递增：让已打开的搜索条重新 focus+select 输入框（恢复态恒 0 不抢焦点）。 */
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  const suppressCmFindFocusRef = useRef(false);
  const modeRefForFind = useRef<Mode>(mode);
  modeRefForFind.current = mode;

  const setFindOpen = useCallback(
    (next: boolean): void => {
      setFindOpenState(next);
      syncPreviewFindField(sessionId, path, pathOpts, modeRefForFind.current, 'findOpen', next);
    },
    [sessionId, path, pathOpts],
  );
  const setFindQuery = useCallback(
    (next: string): void => {
      setFindQueryState(next);
      syncPreviewFindField(sessionId, path, pathOpts, modeRefForFind.current, 'findQuery', next);
    },
    [sessionId, path, pathOpts],
  );
  const setFindIndex = useCallback(
    (updater: number | ((prev: number) => number)): void => {
      setFindIndexState((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        syncPreviewFindField(sessionId, path, pathOpts, modeRefForFind.current, 'findMatchIdx', next);
        return next;
      });
    },
    [sessionId, path, pathOpts],
  );
  /** 换行偏移只在搜索面板打开后构建，平时大文件预览零额外开销。 */
  const findLineStarts = useMemo(() => {
    const starts: number[] = [0];
    if (text !== null && findOpen) {
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) starts.push(i + 1);
      }
    }
    return starts;
  }, [text, findOpen]);
  const findData = useMemo(
    () =>
      text === null || !findOpen
        ? EMPTY_PREVIEW_FIND
        : collectPreviewFind(text, findLineStarts, findQuery, findCase, findWord, findRegex),
    [text, findOpen, findLineStarts, findQuery, findCase, findWord, findRegex],
  );
  const activeFind = findData.matches[findIndex] ?? null;
  useEffect(() => {
    if (findIndex > 0 && findIndex >= findData.matches.length) setFindIndex(Math.max(0, findData.matches.length - 1));
  }, [findIndex, findData.matches.length]);

  const isMd = isMdDocExt(ext);
  const isHtml = isHtmlDocExt(ext);
  const canPreview = isMd || isHtml;
  const htmlPreviewAnalysis = useMemo(
    () => (isHtml && text !== null ? analyzeHtmlStaticPreview(draft) : null),
    [isHtml, text, draft],
  );
  const fileName = useMemo(() => path.split(/[\\/]/).pop() ?? path, [path]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const textRef = useRef(text);
  textRef.current = text;
  /** 最新 mode：reloadFromDisk 由长驻订阅（外部变更推送）触发，
   *  闭包里捕获的 mode 会是挂载期快照，必须走 ref 读当前值。 */
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const sessionPathRef = useRef({ sessionId, path });
  const fileInstanceSeqRef = useRef(0);
  if (sessionPathRef.current.sessionId !== sessionId || sessionPathRef.current.path !== path) {
    fileInstanceSeqRef.current += 1;
  }
  sessionPathRef.current = { sessionId, path };
  useEffect(() => () => {
    // 卸载时同步递增实例序号与读盘代次，确保任何在途异步写盘/读盘/删除探针回包不再污染已卸载实例或全局 store。
    fileInstanceSeqRef.current += 1;
    readGenRef.current += 1;
  }, []);
  /** onClose 的稳定引用：探针回调（异步，可能晚于一次渲染）里要用最新回调。 */
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // 始终持有最新标记表：CodeMirror StateField 的 create/update 从 ref 读取，
  // 避免扩展重建与 React 渲染的时序竞态。
  // 行级变更标记：随 git 基准 / 草稿实时重算（未保存编辑也参与，效果同 VS Code）。
  // 非 git、无变更（status 空）或新增/未跟踪文件（base null，VS Code 同款：
  // 没有「旧版本」就不做行级对比，不给整文件绿底）→ 无标记。
  const lineDiff = useMemo(() => computeLineDiffForGitBase(gitBase, draft), [gitBase, draft]);
  const lineDiffRef = useRef(lineDiff);
  lineDiffRef.current = lineDiff;

  // 拉取 git 基准：切文件时清零旧标记，到达后按当前草稿重算。
  //
  // 为什么依赖 externalNonce：git 基准（HEAD 内容 + 文件级状态码）是**磁盘事实**，
  // 不只是「打开那一刻的事实」——后台引擎把干净文件改成 M、或把 M 的文件提交掉，
  // 状态码与基准都会变。此前这里只依赖 [root, path]，于是外部改盘后 gutter 与
  // 状态徽标长期陈旧，必须关掉文件重开才对（用户实测复现）。对齐 VS Code：
  // quick diff 在「工作树变化」事件上重算（quickDiffModel.ts 的
  // `provider.onDidChangeResources → triggerDiff`），而不是只算一次。
  const gitBasePathRef = useRef<string | null>(path);
  useEffect(() => {
    if (readOnly || !root) {
      gitBasePathRef.current = path;
      setGitBase(null);
      lineDiffRef.current = EMPTY_LINE_DIFF;
      return;
    }
    let alive = true;
    // 只在**换文件**时切换缓存基准：外部改盘的刷新必须保留旧标记直到新基准到达，
    // 否则每次保存都会看到 gutter 色条闪一下再回来。
    if (gitBasePathRef.current !== path) {
      gitBasePathRef.current = path;
      const cachedGit = getCachedFilePreviewData(sessionId, path, pathOpts)?.gitBase ?? null;
      setGitBase(cachedGit);
      lineDiffRef.current = computeLineDiffForGitBase(cachedGit, draftRef.current);
    }
    void window.cyberslots.gitBaseContent(root, path).then((g) => {
      if (!alive || !g) return;
      patchCachedFilePreviewGitBase(sessionId, path, g, pathOpts);
      setGitBase((prev) => (isSameGitBase(prev, g) ? prev : g));
      // 标记表由 useMemo 随 gitBase 重算；这里只需刷新 ref 供编辑器 reconfig。
      lineDiffRef.current = computeLineDiff(g.base, draftRef.current);
    });
    return () => {
      alive = false;
    };
  }, [root, path, externalNonce, readOnly, sessionId, pathOpts]);

  // 编辑语言按扩展名匹配（language-data 内含 js/ts/py/rs/yaml/html/md 等），
  // 已加载语言直接复用 desc.support 同步上色，首次遇到新语言再异步加载。
  useEffect(() => {
    let alive = true;
    const desc = LanguageDescription.matchFilename(languages, fileName);
    if (!desc) {
      setEditLang(null);
      return () => { alive = false; };
    }
    if (desc.support) {
      setEditLang(desc.support);
      return () => { alive = false; };
    }
    setEditLang(null);
    void desc.load().then((ls) => {
      if (alive) setEditLang(ls);
    });
    return () => { alive = false; };
  }, [fileName]);

  /** 同步记录磁盘内容签名：内容真正变化时清零失效折叠态与编辑选区；同内容重挂不动。 */
  const syncContentSignature = useCallback(
    (diskText: string): void => {
      const mem = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
      if (!mem) return;
      const nextSig = computeContentSignature(diskText);
      const changed = mem.contentSignature !== null && mem.contentSignature !== nextSig;
      mem.contentSignature = nextSig;
      if (changed) {
        mem.sourceView.folds = [];
        mem.editView.cmFolds = [];
        mem.editView.selection = null;
      }
    },
    [sessionId, path, pathOpts],
  );

  /** 冲突判重：三签名（基线、草稿、磁盘）完全一致且已被用户确认「保留我的」时不再重复弹窗。 */
  const maybeSetConflict = useCallback(
    (diskText: string, currentDraft: string, baselineText: string, diskTruncated = false, diskExt?: string): void => {
      if (isConflictAcknowledged(sessionId, path, pathOpts, diskText, currentDraft, baselineText)) {
        setConflict(null);
        return;
      }
      setConflict({ text: diskText, truncated: diskTruncated, ext: diskExt });
    },
    [sessionId, path, pathOpts],
  );

  // 订阅同 (sessionId, canonicalPath) 跨挂载/批量落盘事件：同步推进存活实例的本地 text 基线
  // 并递增 readGenRef 作废早于本次落盘的在途读盘，杜绝自保存被误判 AI 冲突或被旧读盘回退。
  useEffect(() => {
    return subscribeFileSaved((ev) => {
      if (ev.sessionId !== sessionId || ev.canonicalKey !== panelPathKey(path, pathOpts)) return;
      readGenRef.current += 1;
      textRef.current = ev.savedDraft;
      setText(ev.savedDraft);
      if (ev.newerDraft !== undefined && draftRef.current === ev.savedDraft) {
        draftRef.current = ev.newerDraft;
        setDraft(ev.newerDraft);
      }
      setConflict(null);
      setDeleted(false);
    });
  }, [sessionId, path, pathOpts]);

  useEffect(() => {
    let alive = true;
    const readGen = ++readGenRef.current;
    const mountKey = `${sessionId}\0${path}\0${readOnly ? 1 : 0}`;
    const reusedInitial = hydratedMountKeyRef.current === mountKey;
    hydratedMountKeyRef.current = '';
    const existingMem = peekFilePreviewMemory(sessionId, path, pathOpts);
    const persisted: FilePreviewViewState | undefined = findFilePreviewSnap(
      useChatStore.getState().filePreviewViews[sessionId],
      path,
      pathOpts,
    )?.snap;
    const e = path.split(/[.]/).pop()?.toLowerCase() ?? '';
    const isCanPreviewExt = isPreviewableDocExt(e);
    const nextH = reusedInitial
      ? initHydrationRef.current!
      : resolveInitialFileHydration({
          path,
          readOnly,
          persisted,
          htmlView: existingMem?.htmlView,
          cached: getCachedFilePreviewData(sessionId, path, pathOpts),
        });

    setSaving(false);
    setLoadingFull(false);
    setError(null);
    setConflict(null);
    setDeleted(false); // 切文件：orphan 态归属旧文件，随新文件读盘重新判定。

    if (!reusedInitial) {
      const bucket = getPreviewFindBucket(existingMem, nextH.mode === 'preview');
      setFindOpenState(bucket?.findOpen ?? false);
      setFindFocusNonce(0);
      setFindQueryState(bucket?.findQuery ?? '');
      setFindCase(false);
      setFindWord(false);
      setFindRegex(false);
      setFindIndexState(bucket?.findMatchIdx ?? 0);

      explicitModeRef.current = nextH.modeExplicit;
      isImageRef.current = nextH.isImage;
      fullLoadedRef.current = nextH.fullLoaded;
      loadedPathRef.current = nextH.hydrated && nextH.text !== null ? path : null;
      textRef.current = nextH.text;
      draftRef.current = nextH.draft;
      setImageUrl(nextH.imageUrl);
      setBinary(nextH.binary);
      setDiskBinary(nextH.diskBinary);
      setText(nextH.text);
      setDraft(nextH.draft);
      setTruncated(nextH.truncated);
      setExt(nextH.ext);
      setMode(nextH.mode);
    }

    // 图片：优先复用 Tier B 缓存 data URL 秒开，同时后台静默复核磁盘是否变动或删除。
    if (nextH.isImage) {
      window.cyberslots
        .attachmentDataUrl(path)
        .then((url) => {
          if (!alive || readGenRef.current !== readGen) return;
          if (url) {
            setCachedFilePreviewData(sessionId, path, { kind: 'image', ext: nextH.ext, imageUrl: url }, pathOpts);
            setImageUrl((prev) => (prev === url ? prev : url));
            setBinary(false);
          } else {
            deleteCachedFilePreviewData(sessionId, path, pathOpts);
            setImageUrl(null);
            setBinary(true);
          }
        })
        .catch(() => {
          // 图片读不出：可能是「不是真图片」，也可能是已被删除。探针确认后
          // 干净则关闭、有改动则进 orphan 态（图片无草稿，实际走关闭分支）。
          if (!alive || readGenRef.current !== readGen) return;
          void confirmGone(readGen).then((gone) => {
            if (!alive || readGenRef.current !== readGen) return;
            if (gone) handleConfirmedGone();
            else {
              deleteCachedFilePreviewData(sessionId, path, pathOpts);
              setImageUrl(null);
              setBinary(true);
            }
          });
        });
      return () => {
        alive = false;
      };
    }

    window.cyberslots
      .fsRead(path, fullLoadedRef.current)
      .then((f) => {
        if (!alive || readGenRef.current !== readGen) return;
        if (nextH.hydrated) {
          if (!isBinaryDiskText(f.text)) void probeRootCaseInsensitive(sessionId, root, path);
          if (
            isRevalidatedDiskNoop(f, {
              text: textRef.current,
              draft: draftRef.current,
              truncated: truncatedRef.current,
              ext: extRef.current,
              binary: binaryRef.current,
              diskBinary: diskBinaryRef.current,
            })
          ) {
            // 磁盘与缓存完全一致：只刷新 LRU 活跃度，零 setState / 零重渲染。
            setCachedFilePreviewData(sessionId, path, buildDiskCacheEntry(f, fullLoadedRef.current), pathOpts);
            loadedPathRef.current = path;
            return;
          }
          // 已水合（脏草稿或 Tier B 缓存）：走统一 applyReloadedDiskContent，
          // 绝不冲掉用户在水合首帧后立即输入的草稿，并正确裁决冲突/二进制/截断变化。
          applyReloadedRef.current?.(f);
          return;
        }
        setCachedFilePreviewData(sessionId, path, buildDiskCacheEntry(f, fullLoadedRef.current), pathOpts);
        // 二进制探测：首 8KB 含 NUL 即判二进制（UTF-16 文本也会命中——
        // 本就按 UTF-8 读，与其乱码不如明示不可编辑）。
        if (isBinaryDiskText(f.text)) {
          setBinary(true);
          setDiskBinary(true);
          setTruncated(f.truncated);
          setExt(f.ext);
          setMode('source');
          return;
        }
        void probeRootCaseInsensitive(sessionId, root, path);
        // 大文件（>2MB 截断预览）绝不能以截断正文直接进编辑态，否则保存会半截覆写全盘；
        // 非截断可编辑代码文件若来自 fork 剥草稿残留的 'source'，收敛为直接编辑态保持体验一致。
        const resolvedMode: Mode = resolveLoadedFileMode({
          nextMode: nextH.mode,
          truncated: f.truncated,
          fullLoaded: fullLoadedRef.current,
          readOnly,
          isCanPreview: isCanPreviewExt,
          ext: f.ext || e,
          text: f.text,
          persistedMode: persisted?.mode,
          persistedExplicit: persisted?.modeExplicit,
          htmlExplicitMode: existingMem?.htmlView.explicitMode,
          userChosenMode: explicitModeRef.current ? modeRef.current : undefined,
        });
        syncContentSignature(f.text);
        loadedPathRef.current = path;
        textRef.current = f.text;
        draftRef.current = f.text;
        setText(f.text);
        setDraft(f.text);
        setTruncated(f.truncated);
        setExt(f.ext);
        setMode(resolvedMode);
      })
      .catch((e) => {
        if (!alive || readGenRef.current !== readGen) return;
        // 读盘失败：先探针确认是否已被删除（重挂载时文件可能已消失）。
        // 确认删除 → 有未保存改动则 orphan（restoreDirty 分支已恢复草稿）、
        // 干净则关闭；未确认（权限/占用）→ 维持原错误条。
        void confirmGone(readGen).then((gone) => {
          if (!alive || readGenRef.current !== readGen) return;
          if (gone) handleConfirmedGone();
          else setError(e instanceof Error ? e.message : String(e));
        });
      });
    return () => {
      alive = false;
    };
  }, [path, sessionId, readOnly]);

  // 把当前已加载文件的视图快照同步写入 chatStore。loadedPathRef 兜住 path 切换帧：
  // 脏态下（如 Markdown 在 编辑⇄预览 间切换）保留 draft/baseline 一并更新 mode；
  // 已有完全等价快照时跳过写库，避免每次切标签触发整个 WorkspacePanel 无谓重渲染。
  useEffect(() => {
    if (text === null || imageUrl || binary || loadedPathRef.current !== path) return;
    const nextSnap: FilePreviewViewState = buildNextFilePreviewSnap({
      mode,
      modeExplicit: explicitModeRef.current,
      text,
      draft,
      full: fullLoadedRef.current,
    });
    const found = findFilePreviewSnap(useChatStore.getState().filePreviewViews[sessionId], path, pathOpts);
    if (isSameFilePreviewSnap(found, path, nextSnap)) return;
    useChatStore.getState().setFilePreviewView(sessionId, path, nextSnap);
  }, [sessionId, path, pathOpts, mode, draft, text, imageUrl, binary]);

  /** 有未保存改动（草稿 ≠ 最近一次读盘/保存的内容）。字符串比较先比长度，开销可忽略。 */
  const dirty = text !== null && draft !== text;

  /** 显式关闭文件：同步摘掉快照，避免丢弃/保存并关闭后旧草稿又复活。 */
  const clearPersistedView = useCallback(() => {
    useChatStore.getState().setFilePreviewView(sessionId, path, undefined);
  }, [sessionId, path]);

  const writable = isFilePreviewWritable({
    readOnly,
    text,
    binary,
    diskBinary,
    truncated,
  });
  const showReadOnlyOutside = readOnly && text !== null && !imageUrl && !binary;

  /** 保存；无改动或不可写（只读/未加载/二进制/截断大文件）时 fail-closed 拒绝写盘。
   *  通过 fileSaveCoordinator 按路径串行化写盘，保存后保持当前视图态。 */
  const save = useCallback(async (): Promise<boolean> => {
    if (saving || !writable) return false;
    if (draft === text) return true;
    const savedDraft = draft;
    const stayMode: Mode = modeRef.current;
    const startSession = sessionPathRef.current.sessionId;
    const startPath = sessionPathRef.current.path;
    const startPathOpts = { root, sessionId: startSession };
    const startFull = fullLoadedRef.current;
    const instanceSeq = fileInstanceSeqRef.current;
    const isSameInstance = () =>
      fileInstanceSeqRef.current === instanceSeq &&
      sessionPathRef.current.sessionId === startSession &&
      sessionPathRef.current.path === startPath;
    setSaving(true);
    setError(null);
    try {
      const wrote = await enqueueFileSave(startSession, startPath, startPathOpts, async () => {
        if (isSessionMemoryDeleted(startSession)) return false;
        await window.cyberslots.fsWrite(startPath, savedDraft, root);
        const memPost = peekFilePreviewMemory(startSession, startPath, startPathOpts);
        if (memPost) {
          memPost.contentSignature = computeContentSignature(savedDraft);
          memPost.acknowledgedConflict = null;
        }
        reconcileSnapshotAfterSave(startSession, startPath, startPathOpts, savedDraft, stayMode, startFull);
        return true;
      });
      if (!wrote || !isSameInstance()) {
        return wrote;
      }
      readGenRef.current += 1;
      textRef.current = savedDraft;
      setText(savedDraft);
      setConflict(null);
      // 保存到已删除路径 = 重新创建文件（主进程 writeFileChecked 无 ENOENT 分支，
      // 静默重建；与 VS Code 同款语义）→ 退出 orphan 态。
      setDeleted(false);
      showToast({ message: t('fpSaved', { name: fileName }), kind: 'success' });
      return true;
    } catch (e) {
      if (isSameInstance()) {
        setError(e instanceof Error ? e.message : String(e));
      }
      return false;
    } finally {
      if (isSameInstance()) {
        setSaving(false);
      }
    }
  }, [writable, saving, draft, path, root, sessionId, text, pathOpts, fileName, t]);

  // keymap 引用最新 save，但不随每次输入重建扩展（避免编辑器频繁重配置）。
  const saveRef = useRef(save);
  useEffect(() => { saveRef.current = save; }, [save]);

  /** 读盘/保存失败后的失效判定：**只认「确定不存在」**，不匹配错误字符串
   *  （本地化 + Electron 包装后不可靠，且权限/占用/网络盘瞬断与真删除同形）。
   *  与 VS Code 同款二次确认（延迟 + 复探）：首次 false 后再等一拍复探，
   *  并顺带确认所属 root 是否仍在——root 也没了视为网络盘掉线，不得据此关预览。
   *  返回 true = 确认已被删除（调用方方可进 orphan / 关闭）。 */
  const confirmGone = useCallback(async (expectedReadGen?: number): Promise<boolean> => {
    const startPath = sessionPathRef.current.path;
    const startSession = sessionPathRef.current.sessionId;
    const startSeq = fileInstanceSeqRef.current;
    const isStale = (): boolean =>
      fileInstanceSeqRef.current !== startSeq ||
      sessionPathRef.current.path !== startPath ||
      sessionPathRef.current.sessionId !== startSession ||
      (expectedReadGen !== undefined && readGenRef.current !== expectedReadGen);
    const probe = async (p: string): Promise<boolean | null> => {
      try {
        return (await window.cyberslots.fsExists(p)) === false;
      } catch {
        return null; // 探测本身失败（权限/网络）→ 无法确认，不当作已删除。
      }
    };
    if ((await probe(path)) !== true || isStale()) return false;
    await new Promise((r) => setTimeout(r, 150));
    if (isStale() || (await probe(path)) !== true || isStale()) return false;
    // root 也消失 → 大概率网络盘掉线而非单文件被删；root 探测完后再次校验代次与路径。
    const rootGone = await probe(root);
    if (isStale()) return false;
    return rootGone !== true;
  }, [path, root]);

  /** 探测确认已删除后的统一收尾：有未保存改动 → 进 orphan 态保留内容；
   *  干净 → 清快照并关闭（VS Code「应用内/确认删除即关闭」语义）。 */
  const handleConfirmedGone = useCallback((): void => {
    deleteCachedFilePreviewData(sessionId, path, pathOpts);
    if (draftRef.current !== null && textRef.current !== null && draftRef.current !== textRef.current) {
      setDeleted(true);
      setError(null);
      return;
    }
    loadedPathRef.current = null;
    textRef.current = null;
    draftRef.current = '';
    setText(null);
    useChatStore.getState().setFilePreviewView(sessionId, path, undefined);
    deleteFilePreviewMemory(sessionId, path, pathOpts);
    onCloseRef.current();
  }, [sessionId, path, pathOpts]);

  /** 统一收敛重读磁盘后的内容状态：补齐二进制 NUL 检测、首载空基线守卫、脏草稿冲突保护与 >2MB 截断降级。 */
  const applyReloadedDiskContent = useCallback(
    (f: { text: string; truncated: boolean; ext: string }): void => {
      const p = sessionPathRef.current.path;
      const sid = sessionPathRef.current.sessionId;
      const opts = { root, sessionId: sid };
      const decision = classifyReloadedDiskContent(f, {
        currentText: textRef.current,
        currentDraft: draftRef.current,
        mode: modeRef.current,
      });
      setCachedFilePreviewData(sid, p, buildDiskCacheEntry(f, fullLoadedRef.current), opts);
      if (decision.kind === 'binary-dirty-error') {
        setDiskBinary(true);
        setConflict(null);
        setError(t('fpBinary'));
        return;
      }
      if (decision.kind === 'binary-clean') {
        setDiskBinary(true);
        setBinary(true);
        setConflict(null);
        setTruncated(f.truncated);
        setExt(f.ext);
        setMode('source');
        return;
      }
      setDiskBinary(false);
      const wasBinary = binaryRef.current;
      setBinary(false);
      if (decision.kind === 'dirty-conflict') {
        setError(null);
        maybeSetConflict(f.text, draftRef.current, textRef.current ?? '', f.truncated, f.ext);
        return;
      }
      if (decision.kind === 'dirty-same') {
        setError(null);
        setConflict(null);
        return;
      }
      if (decision.downgradeToSource) {
        fullLoadedRef.current = false;
        setMode('source');
      } else if (wasBinary) {
        setMode(resolveBinaryRecoveryMode(f, readOnly, fullLoadedRef.current, peekFilePreviewMemory(sid, p, opts)));
      }
      loadedPathRef.current = p;
      setError(null);
      setConflict(null);
      syncContentSignature(f.text);
      textRef.current = f.text;
      draftRef.current = f.text;
      setText(f.text);
      setDraft(f.text);
      setTruncated(f.truncated);
      setExt(f.ext);
    },
    [maybeSetConflict, syncContentSignature, t, root, readOnly],
  );
  applyReloadedRef.current = applyReloadedDiskContent;

  /** 重新读盘（AI 改动 / 回退 / 外部改盘共用）。编辑模式不覆盖未保存草稿；
   *  读盘失败走存在性探针，只对「确定不存在」收尾（干净关闭 / 脏进 orphan）。
   *
   *  一律走 ref 读最新值：本回调被多个 effect 触发（reloadKey、外部变更推送），
   *  闭包捕获的 mode/draft/text 在长驻订阅里会是挂载期的陈旧快照。 */
  const reloadFromDisk = useCallback((): void => {
    if (isImageRef.current) return; // 纯图片不当文本重读；二进制文本允许外部恢复文本后自愈
    const p = sessionPathRef.current.path;
    const readGen = ++readGenRef.current;
    void window.cyberslots
      .fsRead(p, fullLoadedRef.current)
      .then((f) => {
        // 在途期间切了文件或有更新读盘发起：本结果已过时，绝不能灌进视图。
        if (sessionPathRef.current.path !== p || readGenRef.current !== readGen) return;
        // 读盘成功 = 文件确实还在 → 无条件解除 orphan（含下面提前 return 的脏编辑
        // 分支：否则 orphan 期间被外部重建时会留下「已删除」横幅 + 文件名划线）。
        setDeleted(false);
        applyReloadedDiskContent(f);
      })
      .catch(() => {
        // 读盘失败：可能是文件被删（应用内删除信号 / AI shell rm / 回退），
        // 也可能是权限/占用等暂时性错误。走存在性探针区分，只对「确定不存在」
        // 收尾——干净则关闭，有未保存改动则进 orphan 态保留内容。
        if (sessionPathRef.current.path !== p || readGenRef.current !== readGen) return;
        void confirmGone(readGen).then((gone) => {
          if (gone && sessionPathRef.current.path === p && readGenRef.current === readGen) {
            handleConfirmedGone();
          }
        });
      });
  }, [applyReloadedDiskContent, confirmGone, handleConfirmedGone]);
  /** 稳定引用：两个触发 effect（reloadKey / 外部推送）只按各自的 nonce 重跑。
   *  直接把 reloadFromDisk 放进依赖数组会让它在 path 变化时也换身份 ——
   *  切文件会连带多打一次 fsRead（[path] 主效果已经读过一次）。 */
  const reloadRef = useRef(reloadFromDisk);
  reloadRef.current = reloadFromDisk;

  // AI 改动/回退后重新读盘 — 实时同步预览。
  // 首渲染跳过（交由上面的 [path] 效果加载）。
  const firstRef = useRef(true);
  useEffect(() => {
    if (reloadKey === undefined) return;
    if (firstRef.current) {
      firstRef.current = false;
      return;
    }
    reloadRef.current();
  }, [reloadKey]);

  // 外部改盘 → 重读正文。git 基准由上面的 [externalNonce] 效果一并重取，
  // 两者同拍刷新，gutter 与正文不会互相错位。首渲染跳过（同上）。
  const externalFirstRef = useRef(true);
  useEffect(() => {
    if (externalFirstRef.current) {
      externalFirstRef.current = false;
      return;
    }
    reloadRef.current();
  }, [externalNonce]);

  // 订阅「本文件被外部改盘」：声明式登记（模块级归并，见 watchRegistry），
  // 主进程按父目录共享 watcher + stat 指纹确认 + 去抖后推 fs:file-changed。
  // 命中本文件即递增 externalNonce —— 该信号同时驱动 git 基准重取（gutter /
  // 状态徽标）与正文重读，因此后台引擎改完盘**不需要关掉文件重开**。
  //
  // 隐藏（非当前 tab）时照常订阅：切回 files tab 那一刻必须已是新内容，
  // 而不是先看到陈旧正文再等一次刷新。
  useEffect(() => {
    const abs = path;
    retainWatch(abs);
    // 同 flushWatchRegistry：通道缺失时降级为「无实时刷新」，不抛。
    const off = window.cyberslots.onFsFileChanged?.((paths) => {
      // 规范路径比较（POSIX 区分大小写，Windows 与显式大小写不敏感根折叠）。
      if (!paths.some((p) => panelPathEq(p, abs, pathOpts))) return;
      setExternalNonce((n) => n + 1);
    });
    return () => {
      off?.();
      releaseWatch(abs);
    };
  }, [path, pathOpts]);

  // 外部删除感知（资源管理器/git 操作删；应用内删除走 fsEvents 信号，不经此）。
  // 与 FileTree 同款：窗口获得焦点 / 从后台切回时节流探测一次（2s）。
  // 此探针**不经 reloadKey**，只做存在性判定；与 reload 效果叠加时两者都只是
  // 幂等地设置 deleted，不产生重复读盘。
  const lastProbeRef = useRef(0);
  useEffect(() => {
    const probe = (): void => {
      const now = Date.now();
      if (now - lastProbeRef.current < 2000) return;
      lastProbeRef.current = now;
      const probeGen = readGenRef.current;
      void confirmGone(probeGen).then((gone) => {
        if (readGenRef.current !== probeGen) return;
        if (gone) handleConfirmedGone();
        else if (deleted) {
          // 文件回来了（外部重建/撤销删除）→ 解除 orphan 并经统一 readGenRef 重读内容。
          if (sessionPathRef.current.path !== path) return;
          setDeleted(false);
          const recoverGen = ++readGenRef.current;
          void window.cyberslots
            .fsRead(path, fullLoadedRef.current)
            .then((f) => {
              if (sessionPathRef.current.path !== path || readGenRef.current !== recoverGen) return;
              applyReloadedDiskContent(f);
            })
            .catch(() => undefined);
        }
      });
    };
    const onVis = (): void => { if (document.visibilityState === 'visible') probe(); };
    window.addEventListener('focus', probe);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('focus', probe);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [confirmGone, handleConfirmedGone, deleted, path]);

  /** 预览搜索上/下一条。 */
  const goFind = useCallback((delta: 1 | -1): void => {
    setFindIndex((i) => {
      const n = findData.matches.length;
      return n === 0 ? 0 : (i + delta + n) % n;
    });
  }, [findData.matches.length]);

  /** 虚拟化大文件 Ctrl+A 直复制全文的完成提示（行数；null = 不显示）。 */
  const [copiedAllLines, setCopiedAllLines] = useState<number | null>(null);

  /** Ctrl+A 全选【文件内容】（而非整页 DOM）。编辑态转发给 CodeMirror（焦点不在编辑器时）；
   *  md 渲染预览选渲染区，源码视图选区钳在代码列（行号列 select-none 天然排除）。
   *  虚拟化大文件 DOM 只有可视窗口、做不出整文 DOM 选区 → 直接复制全文并给完成提示。 */
  const selectAllContent = useCallback((): void => {
    if (mode === 'edit') {
      const view = editorViewRef.current;
      if (!view) return;
      view.focus();
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
      return;
    }
    const zone = contentScrollRef.current?.querySelector<HTMLElement>(isMd && mode === 'preview' ? '.md-body' : '[data-pv-code]');
    if (!zone) return;
    if (zone.hasAttribute('data-pv-virtual')) {
      const full = textRef.current ?? '';
      window.getSelection()?.removeAllRanges();
      // 反馈不是「已复制」而是行数，所以直接用 copyText 的布尔结果驱动本地提示；
      // 失败时不再假装复制成功（旧写法 .then 只在成功时跑，但成功判定依赖 promise 成立而非写入成功）。
      void copyText(full).then((ok) => {
        if (!ok) return;
        setCopiedAllLines(countTextLines(full));
        setTimeout(() => setCopiedAllLines(null), 1600);
      });
      return;
    }
    window.getSelection()?.selectAllChildren(zone);
  }, [isMd, mode]);

  // 隐藏时收起弹窗确认（不跨 tab 泄漏）；文件内 find bar / 查询状态按 Tier A 保活，切回即见。
  useEffect(() => {
    if (!hidden) return;
    setUnsavedAsk(null);
  }, [hidden]);

  // 捕获阶段优先拦截工作区预览区（含标签栏/预览正文/非编辑器按钮）的 Ctrl/Cmd+S：
  // 必须先于 ChatView 的冒泡阶段 Ctrl+S（新建 Sidechat），防止在 Markdown 实时预览或
  // 刚切标签未点进 CodeMirror 时误建 Sidechat；主 Composer 与其他输入区仍正常放行。
  const tRef = useRef(t);
  tRef.current = t;
  useEffect(() => {
    if (hidden) return;
    const onCaptureSave = (e: KeyboardEvent): void => {
      const action = evaluatePreviewSaveShortcut(e, {
        isMac: window.cyberslots?.platform === 'darwin',
        overlayOpen: anyOverlayOpen(),
        container: containerRef.current,
        readOnly: !writable,
        dirty,
      });
      if (action === 'ignore') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (action === 'save') void saveRef.current();
      else if (showReadOnlyOutside) {
        showToast({ message: tRef.current('fpReadOnlySaveBlocked'), kind: 'info' });
      }
    };
    window.addEventListener('keydown', onCaptureSave, { capture: true });
    return () => window.removeEventListener('keydown', onCaptureSave, { capture: true });
  }, [hidden, writable, dirty, showReadOnlyOutside]);

  // 文件预览打开期间接管工作区面板内的 Ctrl+F / F3 / Esc：
  // 焦点在文件树行上（没有点进文件）也能打开/导航文件内搜索，而不是误开侧栏会话搜索。
  // App.tsx 的全局 Ctrl+F 看到 data-file-preview-ready 会让路，由这里兜底。
  // 隐藏期间不接管任何快捷键（终端/其他 tab 的 Ctrl+F 不受影响）。
  useEffect(() => {
    if (hidden) return;
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('.cm-editor') || target?.closest?.('input, textarea, [contenteditable="true"]') || target?.closest?.('.xterm')) return;
      if (e.defaultPrevented) return;

      const isMac = window.cyberslots?.platform === 'darwin';
      const primaryMod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const key = e.key.toLowerCase();
      if (primaryMod && !e.shiftKey && !e.altKey && key === 'f') {
        if (mode !== 'edit' && (text === null || binary || imageUrl)) return;
        e.preventDefault();
        if (mode === 'edit') {
          const view = editorViewRef.current;
          if (view) {
            if (searchPanelOpen(view.state)) closeSearchPanel(view);
            else { view.focus(); openSearchPanel(view); }
          }
          return;
        }
        // md/html 渲染预览按行号搜索没有意义：可编辑文件切入编辑态并自动打开搜索面板，只读文件切源码视图。
        if (canPreview && mode === 'preview') {
          if (!readOnly && !truncated) {
            setFindOpen(false);
            enteringEditRef.current = true;
            pendingOpenCmFindRef.current = true;
            editScrollSaveRef.current = contentScrollRef.current?.scrollTop ?? 0;
            setMode('edit');
            return;
          }
          setMode('source');
        }
        if (findOpen) { setFindOpen(false); return; }
        setFindOpen(true);
        setFindFocusNonce((n) => n + 1);
        return;
      }
      // Ctrl+A：全选【文件内容】，不再让浏览器默认把整个页面（侧栏/文件树/头部）都选上。
      // 覆盖层（设置/定时任务等）打开时不抢键，让覆盖层保持原生全选。
      if (primaryMod && !e.shiftKey && !e.altKey && key === 'a') {
        if (text === null || binary || imageUrl || anyOverlayOpen()) return;
        e.preventDefault();
        selectAllContent();
        return;
      }
      if (!findOpen) return;
      if (e.key === 'F3') {
        e.preventDefault();
        goFind(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hidden, mode, canPreview, readOnly, truncated, text, binary, imageUrl, findOpen, goFind, selectAllContent]);

  // 预览态文件内搜索接入统一 Esc 仲裁：若其上打开了未保存确认框等更高层浮层，由顶层先消费 Esc。
  useEscClose(!hidden && findOpen, () => setFindOpen(false));

  // 当前命中滚动到视口中线（源码视图行高恒定 20px）。折叠态由 NumberedSource
  // 收到 activeFind.line 后自动展开该行所在折叠块。
  useEffect(() => {
    if (!findOpen || !activeFind) return;
    const el = contentScrollRef.current;
    if (!el) return;
    el.scrollTo({
      top: Math.max(0, (activeFind.line - 1) * PV_ROW_H + PV_TOP_PAD - el.clientHeight / 2),
      behavior: 'smooth',
    });
  }, [findOpen, activeFind]);

  /** 进入编辑：截断预览的大文件先读全量——截断草稿一旦保存会半个文件覆盖整个文件。 */
  const enteringEditRef = useRef(false);
  /** Markdown/HTML 预览态按 Ctrl+F 切入编辑态后，待 CodeMirror 就绪自动展开搜索条。 */
  const pendingOpenCmFindRef = useRef(false);
  const commitEnterEdit = useCallback(
    (sid: string, p: string, opts: { root: string; sessionId: string }, targetExt: string): void => {
      if (isPreviewableDocExt(targetExt)) explicitModeRef.current = true;
      recordEditableHtmlPreference(sid, p, opts, targetExt, readOnly, 'edit');
      setMode('edit');
    },
    [readOnly],
  );

  const enterEdit = useCallback(async (): Promise<void> => {
    if (readOnly || loadingFull) return;
    setFindOpen(false);
    // 切换前保存预览态纵向滚动位置，进入编辑后在 handleCreate 里按像素还原。
    const top = contentScrollRef.current?.scrollTop ?? 0;
    editScrollSaveRef.current = top;
    enteringEditRef.current = true;
    if (!truncated || fullLoadedRef.current) {
      commitEnterEdit(sessionId, path, pathOpts, extRef.current);
      return;
    }
    const startSession = sessionPathRef.current.sessionId;
    const startPath = sessionPathRef.current.path;
    const instanceSeq = fileInstanceSeqRef.current;
    const readGen = ++readGenRef.current;
    const fullSeq = ++fullReadSeqRef.current;
    setLoadingFull(true);
    try {
      const f = await window.cyberslots.fsRead(startPath, true);
      if (
        fileInstanceSeqRef.current !== instanceSeq ||
        sessionPathRef.current.sessionId !== startSession ||
        sessionPathRef.current.path !== startPath ||
        readGenRef.current !== readGen
      ) {
        return;
      }
      setCachedFilePreviewData(startSession, startPath, buildDiskCacheEntry(f, true), { root, sessionId: startSession });
      if (isBinaryDiskText(f.text)) {
        setBinary(true);
        setDiskBinary(true);
        setConflict(null);
        setTruncated(f.truncated);
        setExt(f.ext);
        setMode('source');
        return;
      }
      fullLoadedRef.current = true;
      loadedPathRef.current = startPath;
      setBinary(false);
      setDiskBinary(false);
      setError(null);
      setConflict(null);
      syncContentSignature(f.text);
      setText(f.text);
      setDraft(f.text);
      setTruncated(false);
      commitEnterEdit(startSession, startPath, { root, sessionId: startSession }, f.ext || extRef.current);
    } catch (e) {
      if (
        fileInstanceSeqRef.current === instanceSeq &&
        sessionPathRef.current.sessionId === startSession &&
        sessionPathRef.current.path === startPath &&
        readGenRef.current === readGen
      ) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (
        fullReadSeqRef.current === fullSeq &&
        fileInstanceSeqRef.current === instanceSeq &&
        sessionPathRef.current.sessionId === startSession &&
        sessionPathRef.current.path === startPath
      ) {
        setLoadingFull(false);
      }
    }
  }, [readOnly, loadingFull, truncated, syncContentSignature, commitEnterEdit, sessionId, path, pathOpts, root]);

  /** Markdown / HTML 二态切换（预览 ⇄ 编辑）：切回预览不弹窗丢草稿，直接实时预览未保存内容。 */
  const switchCanPreviewMode = useCallback(
    (targetMode: 'preview' | 'edit'): void => {
      if (targetMode === 'edit') {
        void enterEdit();
        return;
      }
      const exitTop = editorViewRef.current?.scrollDOM?.scrollTop ?? 0;
      const memPre = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
      if (memPre && modeRef.current === 'edit') {
        memPre.editView.scrollTop = exitTop;
      }
      explicitModeRef.current = true;
      recordEditableHtmlPreference(sessionId, path, pathOpts, extRef.current, readOnly, 'preview');
      setEditSelBtn(null);
      setFindOpen(false);
      setMode('preview');
    },
    [enterEdit, sessionId, path, pathOpts, readOnly, setFindOpen],
  );

  /** 自动换行（Alt+Z）：走 Compartment 显式 reconfig，同时记忆进 Tier A filePreviewByPath。 */
  const [wrap, setWrap] = useState<boolean>(() => initialFpMem?.wrap ?? false);
  const wrapCompartment = useMemo(() => new Compartment(), []);
  const toggleWrap = useCallback((): void => {
    setWrap((w) => {
      const next = !w;
      const mem = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
      if (mem) mem.wrap = next;
      return next;
    });
  }, [sessionId, path, pathOpts]);
  useEffect(() => {
    editorViewRef.current?.dispatch({ effects: wrapCompartment.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap, wrapCompartment]);

  /** Sticky scroll 吸附行（缩进父链，最多 3 行）+ 横向滚动同步 + gutter 宽度对齐。 */
  const [sticky, setSticky] = useState<Array<{ ln: number; text: string }>>(EMPTY_STICKY);
  const [stickyX, setStickyX] = useState(0);
  const [stickyPad, setStickyPad] = useState(12);
  const stickyKeyRef = useRef('');
  const updateSticky = useCallback((view: EditorView): void => {
    // lineBlockAtHeight 的 height 相对 documentTop（= contentDOM.top + paddingTop），
    // 首个可见像素的文档坐标 = scrollTop − paddingTop，不是 scrollTop 本身——
    // 不减会把首行取低一个 padding（8px ≈ 半行，近半数滚动位置取错基准行）。+1 落进行内。
    const firstLn = view.state.doc.lineAt(
      view.lineBlockAtHeight(Math.max(0, view.scrollDOM.scrollTop - view.documentPadding.top) + 1).from,
    ).number;
    const chain = computeStickyChain(view.state.doc, firstLn);
    const key = chain.length === 0 ? '' : chain.map((c) => c.ln).join(',');
    if (key !== stickyKeyRef.current) {
      stickyKeyRef.current = key;
      setSticky(chain);
    }
    const x = Math.round(view.scrollDOM.scrollLeft);
    setStickyX((prev) => (prev === x ? prev : x));
    // 对齐代码区左缘 = gutter 宽 + cm-line 水平 padding（12px），与编辑器主题同步。
    const pad = Math.round(view.scrollDOM.querySelector('.cm-gutters')?.getBoundingClientRect().width ?? 0) + 12;
    setStickyPad((prev) => (prev === pad ? prev : pad));
  }, []);

  /** sticky 兜底重算：CM6 的 ViewUpdate 只在 viewport 实际重算时才置 viewportChanged
   *  （上下各留 margin），margin 内的小步滚动不触发任何 flag → updateSticky 冻结，
   *  表现为「滚回顶部 sticky 条不消失」。直接监听 scrollDOM 的 scroll 事件补算
   *  （横向滚动也顺带同步 stickyX）。走 ViewPlugin 而非 handleCreate+卸载 effect：
   *  @uiw 复用同一 view 重配扩展时 plugin destroy/重建会自动换绑监听，无泄漏无重复；
   *  handleCreate 只在建 view 时跑一次，mode 切换不会重跑，清理时机对不上。 */
  const stickyScrollExt = useMemo(
    () =>
      ViewPlugin.fromClass(
        class {
          private handler: () => void;
          constructor(private view: EditorView) {
            this.handler = () => updateSticky(view);
            view.scrollDOM.addEventListener('scroll', this.handler, { passive: true });
          }
          destroy(): void {
            this.view.scrollDOM.removeEventListener('scroll', this.handler);
          }
        },
      ),
    [updateSticky],
  );

  // git 行级标记：StateField 固定配置 + 显式 StateEffect 重建。
  // 关键：不能只靠 docChanged 时才更新 —— git 基准到达 / 切文件时文档没变，
  // 旧装饰（空或上一个文件的）会一直挂着，表现为「要真的改一次才出标记」。
  // 这里由下面的 effect 派发 diffRebuild，让字段用最新行号表整体重建。
  const diffRebuild = useMemo(() => StateEffect.define<LineDiff>(), []);
  const diffField = useMemo(
    () =>
      StateField.define<{ deco: DecorationSet; markers: RangeSet<GutterMarker> }>({
        create: (state) => buildLineMarkers(state, lineDiffRef.current),
        // 重建触发条件：diffRebuild（新行号表） / docChanged（foldable/folded 重算） /
        // foldEffect|unfoldEffect（chevron down/right 翻转）。RangeSet 本身不响应 fold 状态变化，
        // 必须显式 rebuild，否则用户折/展后图标不会更新。
        update: (v, tr) => {
          for (const e of tr.effects) {
            if (e.is(diffRebuild)) return buildLineMarkers(tr.state, e.value);
          }
          if (tr.docChanged) return buildLineMarkers(tr.state, lineDiffRef.current);
          if (tr.effects.some((e) => e.is(foldEffect) || e.is(unfoldEffect))) {
            return buildLineMarkers(tr.state, lineDiffRef.current);
          }
          return v;
        },
        provide: (f) => [
          EditorView.decorations.from(f, (v) => v.deco),
          lineNumberMarkers.from(f, (v) => v.markers),
        ],
      }),
    [diffRebuild],
  );
  const diffCompartment = useMemo(() => new Compartment(), []);
  const editorViewRef = useRef<EditorView | null>(null);
  const editorScrollCleanupRef = useRef<(() => void) | null>(null);
  const updateStat = useCallback((view: EditorView): void => {
    const sel = view.state.selection.main;
    const line = view.state.doc.lineAt(sel.head);
    setStat({ line: line.number, col: sel.head - line.from + 1, selLen: Math.abs(sel.to - sel.from) });
  }, []);
  useEffect(() => {
    if (mode === 'edit') return;
    // 离开编辑态（如 Markdown/HTML 切回预览）立即清空已销毁的 EditorView 引用，
    // 防止后续 gitBase/wrap 或二次深链跳行向已销毁实例 dispatch。
    editorScrollCleanupRef.current?.();
    editorScrollCleanupRef.current = null;
    editorViewRef.current = null;
  }, [mode]);
  useEffect(
    () => () => {
      editorScrollCleanupRef.current?.();
      editorScrollCleanupRef.current = null;
      editorViewRef.current = null;
    },
    [],
  );

  /** 源码/预览态的滚动容器（编辑态由 CodeMirror 内部自滚动）。 */
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const editScrollSaveRef = useRef(0);
  /** 编辑态选区「添加到对话」浮动按钮位置与内容。 */
  const [editSelBtn, setEditSelBtn] = useState<{ top: number; left: number; startLine: number; endLine: number; text: string } | null>(null);
  const addSelection = useChatStore((s) => s.addSelection);
  const archived = useChatStore((s) => !!s.sessions?.find((m) => m.id === sessionId)?.archived);
  const addFileToChat = useCallback((): void => {
    if (archived || deleted) return;
    setEditSelBtn(null);
    useChatStore.setState((s) => ({
      pendingComposerFiles: {
        ...s.pendingComposerFiles,
        [sessionId]: [...(s.pendingComposerFiles[sessionId] ?? []), { name: fileName, path }],
      },
    }));
  }, [archived, deleted, fileName, path, sessionId]);
  /** 当前文档行数（编辑中随草稿实时变），供 DiffOverview 比例映射。 */
  const totalLines = useMemo(() => countTextLines(draft), [draft]);
  /** 代码视图（源码/编辑态）：横向滚动条需要加宽命中区（见 .pv-code-scroll）。
   *  Markdown/HTML 渲染预览是流式排版、不横向滚动，不加。 */
  const codeScroll = !(canPreview && mode === 'preview');
  const showDiffOverview =
    text !== null && (lineDiff.rows.size > 0 || lineDiff.dels.size > 0) && codeScroll;
  /** 点击概览条竖条跳转：编辑态走 CodeMirror scrollIntoView；源码态按行高比例滚。 */
  const jumpToLine = useCallback(
    (line: number): void => {
      if (mode === 'edit') {
        const view = editorViewRef.current;
        if (!view) return;
        const ln = Math.max(1, Math.min(view.state.doc.lines, Math.round(line)));
        const from = view.state.doc.line(ln).from;
        // 不调用 view.focus()：从对话文件芯片点击跳行不得抢走聊天输入框焦点。
        view.dispatch({
          selection: { anchor: from },
          effects: EditorView.scrollIntoView(from, { y: 'center' }),
        });
        return;
      }
      const el = contentScrollRef.current;
      if (!el) return;
      // 源码视图行高恒 20px（leading-5）+ 上 padding 8px；折叠会引入少量偏差，可接受。
      el.scrollTo({ top: Math.max(0, (line - 1) * 20 + 8 - el.clientHeight / 2), behavior: 'smooth' });
    },
    [mode],
  );

  /** 统一滚动位置恢复（契约 220 + 深链让位；覆盖源码/Markdown 预览/HTML 源码视图）。 */
  const fpKey = panelPathKey(path, pathOpts);
  const currentMemForScroll = peekFilePreviewMemory(sessionId, path, pathOpts);
  const deepLinkNonce = initialLine ? (initialLineNonce ?? initialLine) : null;
  const hasPendingDeepLink = Boolean(
    initialLine &&
    text !== null &&
    !binary &&
    !imageUrl &&
    deepLinkNonce !== null &&
    currentMemForScroll?.consumedLineNonce !== deepLinkNonce,
  );
  const hasPendingDeepLinkRef = useRef(hasPendingDeepLink);
  hasPendingDeepLinkRef.current = hasPendingDeepLink;
  const savedContentScroll = useMemo(
    () => getSavedPreviewScroll(currentMemForScroll, isHtml, canPreview && mode === 'preview'),
    [currentMemForScroll, isHtml, canPreview, mode, consumedNonceTick],
  );

  const contentScroll = useScrollPositionRestore({
    enabled: !hidden && text !== null && !imageUrl && !binary && mode !== 'edit' && !(isHtml && mode === 'preview'),
    restoreKey: `${sessionId}\0${fpKey}\0${mode}\0${currentMemForScroll?.contentSignature ?? ''}`,
    scrollRef: contentScrollRef,
    hasActiveDeepLink: hasPendingDeepLink,
    savedPosition: savedContentScroll,
    defaultPosition: { top: 0, left: 0 },
    onSave: (pos) => {
      savePreviewScroll(sessionId, path, pathOpts, isHtml, canPreview && modeRef.current === 'preview', pos);
    },
  });

  /** initialLine 深链定位（consumedLineNonce 严格防二次回拉；打断即标消费，绝不覆盖用户手滑滚动）。 */
  useEffect(() => {
    if (hidden || !initialLine || text === null || binary || imageUrl || deepLinkNonce === null) return;
    const mem = peekFilePreviewMemory(sessionId, path, pathOpts);
    if (mem?.consumedLineNonce === deepLinkNonce) return;
    const markConsumed = (): void => {
      const target = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
      if (target) target.consumedLineNonce = deepLinkNonce;
      setConsumedNonceTick((x) => x + 1);
    };
    if (mode === 'edit') {
      if (!editorViewRef.current) return;
      jumpToLine(initialLine);
      markConsumed();
      return;
    }
    if (isHtml && mode === 'preview') {
      markConsumed();
      return;
    }
    const el = contentScrollRef.current;
    if (!el) return;
    const targetTop = Math.max(0, (initialLine - 1) * PV_ROW_H + PV_TOP_PAD - el.clientHeight / 2);
    const cancelDeepLink = startDeepLinkScrollCommit({
      el,
      targetTop,
      behavior: 'smooth',
      isCancelled: () => sessionPathRef.current.sessionId !== sessionId || sessionPathRef.current.path !== path,
      onCommit: markConsumed,
      onAbort: markConsumed,
    });
    const flashRow = (): void => {
      const row = contentScrollRef.current?.querySelector<HTMLElement>(`[data-ln="${initialLine}"]`);
      if (!row || row.dataset.searchFlashed) return;
      row.dataset.searchFlashed = '1';
      row.classList.add('search-flash');
      setTimeout(() => {
        row.classList.remove('search-flash');
        delete row.dataset.searchFlashed;
      }, 2100);
    };
    const timers = [80, 400, 900, 1600].map((delay) => setTimeout(flashRow, delay));
    return () => {
      cancelDeepLink();
      timers.forEach(clearTimeout);
    };
  }, [hidden, initialLine, deepLinkNonce, text, binary, imageUrl, mode, isHtml, sessionId, path, pathOpts, jumpToLine, editorReadyTick]);

  const cmFindExtension = useMemo(
    () =>
      vsFindSearch(
        buildFilePreviewCmFindOptions(sessionId, path, pathOpts, {
          shouldFocusOnMount: () => {
            const skip = suppressCmFindFocusRef.current;
            suppressCmFindFocusRef.current = false;
            return !skip;
          },
        }),
      ),
    [sessionId, path, pathOpts],
  );

  const editExtensions = useMemo(
    () => [
      CM_THEME,
      // codeFolding 提供 foldState（真正隐藏行 + 渲染折叠占位胶囊）。
      // foldEffect/unfoldEffect 只有在该 field 存在时才生效；foldKeymap 只是键绑定，
      // 不注册 foldState（本版 @uiw basicSetup 不含 codeFolding，验证过源码）。
      // FOLD_PILL_CONFIG：占位渲染成「▸ ⋯ N」胶囊，点击展开（默认只有一个孤零零的 …）。
      codeFolding(FOLD_PILL_CONFIG),
      FOLD_HEURISTIC,
      FOLD_GUTTER,
      cmFindExtension,
      SELECTION_LINE_HIGHLIGHT,
      INDENT_GUIDES,
      syntaxHighlighting(CM_HIGHLIGHT),
      highlightTrailingWhitespace(),
      keymap.of([
        { key: 'Mod-f', run: (v) => { if (searchPanelOpen(v.state)) { closeSearchPanel(v); } else { openSearchPanel(v); } return true; } },
        { key: 'Mod-s', run: () => { void saveRef.current(); return true; } },
        { key: 'Alt-z', run: () => { toggleWrap(); return true; } },
      ]),
      wrapCompartment.of([]),
      foldedLinesField,
      diffCompartment.of(diffField),
      stickyScrollExt,
      ...(editLang ? [editLang] : []),
    ],
    [editLang, diffCompartment, diffField, wrapCompartment, toggleWrap, stickyScrollExt, cmFindExtension],
  );

  // 标记表变化（git 基准到达 / 每次编辑）→ 派发重建 effect，让新行号表生效。
  useEffect(() => {
    const view = editorViewRef.current;
    if (!view || !gitBase?.status) return;
    view.dispatch({ effects: diffRebuild.of(lineDiff) });
  }, [diffRebuild, gitBase, lineDiff]);

  // 稳定回调：@uiw/react-codemirror 的 reconfigure 依赖这些 prop 的引用，
  // 每次渲染传新函数会触发整套扩展重建（折叠状态被抖掉）。
  // 顺手同步写 chatStore：即使输入后立刻切会话/折叠 dock，最新一次击键
  // 也不会因 React effect 尚未提交而丢失。
  const handleChange = useCallback((v: string) => {
    setDraft(v);
    const { sessionId: sid, path: p } = sessionPathRef.current;
    if (loadedPathRef.current !== p || textRef.current === null) return;
    useChatStore.getState().setFilePreviewView(
      sid,
      p,
      buildNextFilePreviewSnap({
        mode: 'edit',
        modeExplicit: explicitModeRef.current,
        text: textRef.current,
        draft: v,
        full: fullLoadedRef.current,
      }),
    );
  }, []);
  const handleUpdate = useCallback(
    (vu: ViewUpdate) => {
      if (vu.selectionSet || vu.docChanged) {
        updateStat(vu.view);
        // 编辑态选区「添加到对话」按钮：有非空选区时计算位置，无选区时收起。
        const sel = vu.view.state.selection.main;
        if (!sel.empty) {
          const coords = vu.view.coordsAtPos(sel.to);
          const scrollerRect = vu.view.scrollDOM.getBoundingClientRect();
          if (coords) {
            const fromLine = vu.view.state.doc.lineAt(sel.from).number;
            const toLine = vu.view.state.doc.lineAt(sel.to).number;
            const selText = vu.view.state.sliceDoc(sel.from, sel.to);
            setEditSelBtn({
              // coordsAtPos 返回 viewport 坐标，portal 用 position:fixed 直接使用。
              top: coords.bottom + 6,
              left: Math.min(coords.right, scrollerRect.right - 160),
              startLine: fromLine,
              endLine: toLine,
              text: selText,
            });
          }
        } else {
          setEditSelBtn(null);
        }
      }
      // 滚动（viewportChanged 无 selectionSet）时收起选区按钮，防止按钮位置错乱。
      if (vu.viewportChanged && !vu.selectionSet && !vu.docChanged) setEditSelBtn(null);
      // sticky scroll：滚动（视口变化）/ 几何变化 / 编辑后重算父链。
      if (vu.viewportChanged || vu.docChanged || vu.geometryChanged) updateSticky(vu.view);
      if (loadedPathRef.current === path) syncEditViewMemory(sessionId, path, pathOpts, vu);
    },
    [updateStat, updateSticky, sessionId, path, pathOpts],
  );
  const handleCreate = useCallback(
    (view: EditorView) => {
      editorScrollCleanupRef.current?.();
      editorScrollCleanupRef.current = null;
      editorViewRef.current = view;
      setEditorReadyTick((n) => n + 1);
      updateStat(view);
      updateSticky(view);
      if (wrap) view.dispatch({ effects: wrapCompartment.reconfigure(EditorView.lineWrapping) });
      // 进入编辑态时往往 gitBase 还没到达（异步），上面 [gitBase, lineDiff] 那个 effect
      // 当时 editorView 还是 null 早 return 了；这里 editorView 已 ready，
      // 一旦 gitBase 就绪就立刻派一次 diffRebuild，避免「git 标识必须改一行才出来」。
      const g = lineDiffRef.current.rows.size > 0 || lineDiffRef.current.dels.size > 0;
      if (g) view.dispatch({ effects: diffRebuild.of(lineDiffRef.current) });

      const fromHandoff = enteringEditRef.current;
      enteringEditRef.current = false;
      const shouldOpenFind = pendingOpenCmFindRef.current;
      pendingOpenCmFindRef.current = false;
      const handoffTop = editScrollSaveRef.current;
      editScrollSaveRef.current = 0;
      const pendingDeepLink = hasPendingDeepLinkRef.current;

      suppressCmFindFocusRef.current = !shouldOpenFind;
      const mem = restoreEditViewMemory(sessionId, path, pathOpts, view, fromHandoff || pendingDeepLink, hidden);
      if (shouldOpenFind) {
        suppressCmFindFocusRef.current = false;
        view.focus();
        openSearchPanel(view);
      }
      suppressCmFindFocusRef.current = false;

      const targetTop = fromHandoff ? handoffTop : pendingDeepLink ? 0 : (mem?.editView.scrollTop ?? 0);
      const targetLeft = fromHandoff || pendingDeepLink ? 0 : (mem?.editView.scrollLeft ?? 0);
      let restorePending = targetTop > 0 || targetLeft > 0;
      if (restorePending) {
        requestAnimationFrame(() => {
          if (editorViewRef.current === view) {
            view.scrollDOM.scrollTop = targetTop;
            view.scrollDOM.scrollLeft = targetLeft;
          }
          restorePending = false;
        });
      }
      const onDomScroll = (): void => {
        if (restorePending || loadedPathRef.current !== path) return;
        const m = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
        if (!m) return;
        m.editView.scrollTop = view.scrollDOM.scrollTop;
        m.editView.scrollLeft = view.scrollDOM.scrollLeft;
      };
      view.scrollDOM.addEventListener('scroll', onDomScroll, { passive: true });
      editorScrollCleanupRef.current = () => view.scrollDOM.removeEventListener('scroll', onDomScroll);
    },
    [updateStat, updateSticky, diffRebuild, wrap, wrapCompartment, sessionId, path, pathOpts, hidden],
  );

  const closePreview = (): void => {
    if (dirty) setUnsavedAsk('close');
    else {
      clearPersistedView();
      onClose();
    }
  };

  const { htmlScriptBlocked, htmlLikelyEmpty } = resolveHtmlScriptHeaderFlags(htmlPreviewAnalysis);

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      data-file-preview-ready={!hidden && !imageUrl && !binary ? '' : undefined}
      data-file-mode={mode}
      className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
    >
      <FilePreviewHeader
        headerRef={headerRef}
        compact={compact}
        hidden={hidden}
        hideClose={hideClose}
        showListToggle={showListToggle}
        onShowList={onShowList}
        path={path}
        fileName={fileName}
        root={root}
        showRootName={showRootName}
        linkSessionId={effectiveLinkSessionId}
        mode={mode}
        canPreview={canPreview}
        htmlScriptBlocked={htmlScriptBlocked}
        htmlLikelyEmpty={htmlLikelyEmpty}
        imageUrl={imageUrl}
        binary={binary}
        readOnly={readOnly}
        readOnlyOutside={showReadOnlyOutside}
        archived={archived}
        deleted={deleted}
        loadingFull={loadingFull}
        saving={saving}
        dirty={dirty && writable}
        wrap={wrap}
        gitStatus={gitBase?.status}
        onToggleSource={() => {
          setFindOpen(false);
          const next: Mode = mode === 'preview' ? 'source' : 'preview';
          if (isHtml) {
            const m = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
            if (m) m.htmlView.mode = next === 'preview' ? 'preview' : 'code';
          }
          setMode(next);
        }}
        onSwitchCanPreview={switchCanPreviewMode}
        onEnterEdit={() => void enterEdit()}
        onToggleWrap={toggleWrap}
        onSave={() => void save()}
        onAddToChat={addFileToChat}
        onClose={closePreview}
      />

      <FilePreviewBanners
        readOnlyOutside={showReadOnlyOutside}
        path={path}
        linkSessionId={effectiveLinkSessionId}
        hidden={hidden}
        showDraftPreviewBanner={canPreview && mode === 'preview' && dirty && writable && !imageUrl && !binary}
        truncated={truncated}
        error={error}
        conflict={conflict?.text ?? null}
        deleted={deleted}
        dirty={dirty && writable}
        saving={saving}
        onSave={() => void save()}
        onLoadAiVersion={(diskText) => {
          const diskTruncated = conflict?.truncated ?? false;
          syncContentSignature(diskText);
          const m = peekFilePreviewMemory(sessionId, path, pathOpts);
          if (m) m.acknowledgedConflict = null;
          setCachedFilePreviewData(
            sessionId,
            path,
            { kind: 'text', text: diskText, truncated: diskTruncated, ext: conflict?.ext ?? ext, full: fullLoadedRef.current && !diskTruncated },
            pathOpts,
          );
          setText(diskText);
          setDraft(diskText);
          setTruncated(diskTruncated);
          if (diskTruncated && modeRef.current === 'edit') {
            fullLoadedRef.current = false;
            setMode('source');
          }
          setConflict(null);
        }}
        onKeepMine={(diskText) => {
          const m = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
          if (m) {
            m.acknowledgedConflict = {
              baselineSig: computeContentSignature(text) ?? '',
              draftSig: computeContentSignature(draft) ?? '',
              diskSig: computeContentSignature(diskText) ?? '',
            };
          }
          setConflict(null);
        }}
        onDiscardDeleted={() => {
          clearPersistedView();
          deleteCachedFilePreviewData(sessionId, path, pathOpts);
          deleteFilePreviewMemory(sessionId, path, pathOpts);
          onClose();
        }}
      />

      {/* 外层不滚动：给 DiffOverview 一个「视口等高」的定位锚（VS Code overview ruler
          语义——整文档按行号比例映射到可见高度）；内层才是唯一滚动容器。 */}
      <div className="relative min-h-0 flex-1">
        {/* 虚拟化大文件 Ctrl+A 无整文 DOM 选区，直复制全文后的完成提示（1.6s 自消）。 */}
        {copiedAllLines !== null && (
          <div className={`pointer-events-none absolute left-1/2 top-2 ${Z_CLASS.shellPopoverBackdrop} -translate-x-1/2 animate-[sel-pop_.14s_ease-out] rounded-full bg-ink px-3 py-1 text-[11px] text-bg shadow-lg`}>
            {t('fpCopiedAll', { n: copiedAllLines })}
          </div>
        )}
        {findOpen && mode !== 'edit' && text !== null && !imageUrl && !binary && (
          <PreviewFindBar
            query={findQuery}
            caseSensitive={findCase}
            wholeWord={findWord}
            regexp={findRegex}
            valid={findData.valid}
            total={findData.matches.length}
            capped={findData.capped}
            activeIndex={findIndex}
            onQuery={(q) => {
              setFindQuery(q);
              setFindIndex(0);
            }}
            onToggleCase={() => {
              setFindCase((v) => !v);
              setFindIndex(0);
            }}
            onToggleWord={() => {
              setFindWord((v) => !v);
              setFindIndex(0);
            }}
            onToggleRegex={() => {
              setFindRegex((v) => !v);
              setFindIndex(0);
            }}
            onPrev={() => goFind(-1)}
            onNext={() => goFind(1)}
            onClose={() => setFindOpen(false)}
            focusNonce={findFocusNonce}
          />
        )}
        <div ref={contentScrollRef} onScroll={() => contentScroll.onScroll()} className={`h-full overflow-auto${codeScroll ? ' pv-code-scroll' : ''}`}>
          {imageUrl ? (
            <div className="flex h-full items-center justify-center p-4">
              <img src={imageUrl} alt={fileName} className="max-h-full max-w-full object-contain" />
            </div>
          ) : binary ? (
            <div className="p-4 text-ui text-ink-faint">{t('fpBinary')}</div>
          ) : text === null && !error ? (
            showLoadingSpinner ? (
              <div className="flex items-center gap-2 p-4 text-ui text-ink-faint">
                <BrandSpinner size={12} color="var(--accent)" /> {t('loading')}
              </div>
            ) : (
              <div className="h-full" />
            )
          ) : text === null ? (
            <div className="p-4 text-ui text-ink-faint" data-file-load-error="" />
          ) : mode === 'edit' ? (
            <div className="flex h-full min-h-0 flex-col">
              <div className="relative min-h-0 flex-1">
                <CodeMirror
                  value={draft}
                  onChange={handleChange}
                  extensions={editExtensions}
                  height="100%"
                  theme="none"
                  className="h-full bg-bg"
                  onCreateEditor={handleCreate}
                  onUpdate={handleUpdate}
                  basicSetup={CM_BASIC_SETUP}
                />
                {/* Sticky scroll：缩进父链吸附在顶部（VS Code 同款语义），点击行跳转；
                    横向 transform 与编辑器 scrollLeft 同步，paddingLeft 对齐代码区左缘。 */}
                {sticky.length > 0 && (
                  <div data-sticky-bar="" className="absolute left-0 right-0 top-0 z-10 overflow-hidden border-b border-line/45 bg-bg">
                    {sticky.map((s) => (
                      <Tip content={`L${s.ln}`}>
                        <button
                          key={s.ln}
                          onClick={() => jumpToLine(s.ln)}
                          className="block h-5 w-full overflow-hidden text-left font-mono text-[13px] leading-5 text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
                        >
                          <span className="inline-block whitespace-pre" style={{ paddingLeft: stickyPad, transform: `translateX(${-stickyX}px)` }}>
                            {s.text}
                          </span>
                        </button>
                      </Tip>
                    ))}
                  </div>
                )}
                {/* 编辑态选区「添加到对话」浮动按钮：portal 到 body，position:fixed，
                    坐标直接用 coordsAtPos 的 viewport 坐标，不受父级 transform 干扰。 */}
                {editSelBtn && createPortal(
                  <button
                    data-airspace-safe="file-preview-selection-btn"
                    style={{ position: 'fixed', top: editSelBtn.top, left: editSelBtn.left, zIndex: Z_INDEX.shellPopover }}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      addSelection(sessionId, {
                        id: crypto.randomUUID(),
                        path,
                        fileName,
                        ext,
                        startLine: editSelBtn.startLine,
                        endLine: editSelBtn.endLine,
                        text: editSelBtn.text,
                      });
                      editorViewRef.current?.dispatch({
                        selection: { anchor: editorViewRef.current.state.selection.main.to },
                      });
                      setEditSelBtn(null);
                    }}
                    className="flex animate-[sel-pop_.14s_ease-out] items-center gap-1.5 rounded-full bg-accent py-1 pl-2.5 pr-1.5 text-[11px] font-medium text-white shadow-lg shadow-accent/25 transition hover:brightness-110 active:scale-95"
                  >
                    <MessageSquarePlus size={12} />
                    {t('addToChat')}
                    <span className="rounded-full bg-white/20 px-1.5 font-mono text-[10px] leading-4 tabular-nums">
                      {editSelBtn.startLine === editSelBtn.endLine ? `L${editSelBtn.startLine}` : `L${editSelBtn.startLine}-${editSelBtn.endLine}`}
                    </span>
                  </button>,
                  document.body,
                )}
              </div>
              {/* 状态栏：作为 flex-col 的独立行（不再 absolute），cm-scroller 横向滚动条不被覆盖。 */}
              <EditorStatusBar stat={stat} ext={ext} gitBase={gitBase} />
            </div>
          ) : isMd && mode === 'preview' ? (
            <MdSelectionArea
              text={draft}
              path={path}
              fileName={fileName}
              ext={ext}
              sessionId={sessionId}
              linkSessionId={effectiveLinkSessionId}
              readOnly={readOnly}
              addSelection={addSelection}
              t={t}
            />
          ) : isHtml && mode === 'preview' ? (
            <SandboxedHtmlPreview
              text={draft}
              path={path}
              initialScrollTop={currentMemForScroll?.htmlView.scrollTop ?? 0}
              initialDocRevision={currentMemForScroll?.htmlView.docRevision ?? 0}
              readOnly={readOnly}
              analysis={htmlPreviewAnalysis ?? undefined}
              onSwitchToCode={() => {
                if (readOnly) {
                  setFindOpen(false);
                  const m = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
                  if (m) m.htmlView.mode = 'code';
                  setMode('source');
                } else {
                  switchCanPreviewMode('edit');
                }
              }}
              onSaveScrollTop={(top) => {
                const m = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
                if (m) m.htmlView.scrollTop = top;
              }}
              onDocRevisionChange={(rev) => {
                const m = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
                if (m) m.htmlView.docRevision = rev;
              }}
            />
          ) : (
            <NumberedSource
              text={text ?? ''}
              ext={ext}
              path={path}
              fileName={fileName}
              sessionId={sessionId}
              lineDiff={lineDiff}
              scrollRef={contentScrollRef}
              findMatches={findOpen ? findData.matches : []}
              findActiveIndex={findOpen ? findIndex : -1}
              findActiveLine={findOpen ? (activeFind?.line ?? null) : null}
              initialFolds={currentMemForScroll?.sourceView.folds}
              contentSig={currentMemForScroll?.contentSignature ?? null}
              onFoldsChange={(folds) => {
                const m = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
                if (m) m.sourceView.folds = folds;
              }}
            />
          )}
        </div>
        {showDiffOverview && <DiffOverview lineDiff={lineDiff} total={totalLines} onJump={jumpToLine} />}
      </div>

      <UnsavedChangesDialog
        variant={unsavedAsk ?? 'close'}
        open={unsavedAsk !== null}
        fileName={fileName}
        saving={saving}
        onCancel={() => setUnsavedAsk(null)}
        onDiscard={() => {
          const v = unsavedAsk;
          setUnsavedAsk(null);
          // 放弃修改切回查看态：同步记录编辑态纵向滚动位置供还原。
          const exitTop = editorViewRef.current?.scrollDOM?.scrollTop ?? 0;
          const memPre = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
          if (memPre) {
            memPre.editView.scrollTop = exitTop;
            memPre.acknowledgedConflict = null;
            if (isHtml) memPre.htmlView.codeScrollTop = exitTop;
            else if (canPreview) memPre.previewView.scrollTop = exitTop;
            else memPre.sourceView.scrollTop = exitTop;
          }
          setEditSelBtn(null);
          if (v === 'close') {
            clearPersistedView();
            onClose();
          } else {
            setDraft(text ?? ''); // 放弃修改：草稿回滚到已存内容
            setMode(canPreview ? (isHtml && memPre?.htmlView.mode === 'code' ? 'source' : 'preview') : 'source');
            // 同步清掉 dirty 快照，防止随后立即切会话又复活已放弃的草稿。
            useChatStore.getState().setFilePreviewView(sessionId, path, {
              mode: canPreview ? 'preview' : 'source',
              ...(fullLoadedRef.current ? { full: true } : {}),
            });
          }
        }}
        onSaveConfirm={() => {
          const v = unsavedAsk;
          void save().then((ok) => {
            if (!ok) {
              setUnsavedAsk(null); // 保存失败：关弹窗露出编辑器顶部的错误条，草稿保留
              return;
            }
            if (v === 'close') {
              clearPersistedView();
              onClose();
            } else {
              setUnsavedAsk(null); // exit：save 成功已自行切回查看态
            }
          });
        }}
      />
    </div>
  );
}
