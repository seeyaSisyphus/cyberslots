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
import { ArrowLeft, Code2, Eye, ExternalLink, MessageSquarePlus, MoreHorizontal, Pencil, Save, WrapText, X } from 'lucide-react';

import type { GitBaseContent } from '@shared/ipc';
import { useChatStore, pathKeyEq, type FilePreviewViewState } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { FileLabel } from '../changedFilePath';
import { useT } from '../../i18n';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { copyText } from '../../lib/clipboard';
import { useOverlayTransition, MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { anyOverlayOpen, formatShortcutText } from '../../shortcuts';
import { computeLineDiff, EMPTY_LINE_DIFF, type LineDiff } from '@shared/diffRows';
import {
  fileUrlFromPath,
  isBrowserDocumentPath,
  isBuiltinBrowserDocumentPath,
} from '@shared/localLinks';
import { Tip } from '../Tip';
import PopoverSurface from '../PopoverSurface';
import { useCompactHeader } from './panelPaneWidths';
// 「用外部程序打开」图标与目标清单真源（与 rail / 侧栏菜单共用同一份，
// 此前这里用 lucide 单色线稿、Git Bash 用通用 Git 红标，与另一处菜单两副样子）。
import { OPEN_TARGETS } from '../openTargetIcons';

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
  IconBtn,
  MdSelectionArea,
  NumberedSource,
  PreviewFindBar,
  SandboxedHtmlPreview,
} from './FilePreviewPanels';

export { buildSelectionHighlight };

// 扩展名 → highlight.js 语言的表已下沉 @shared/highlightLangs（与手机端同一份）。

/** git 状态徽标配色（与文件树 GIT_COLORS 同语义）：新增绿 / 修改琥珀 / 删除红 / 重命名蓝。 */
const GIT_BADGE_CLS: Record<string, string> = {
  M: 'bg-warn/15 text-warn',
  A: 'bg-ok/15 text-ok',
  U: 'bg-ok/15 text-ok',
  D: 'bg-err/15 text-err',
  R: 'bg-info/15 text-info',
};

/** 可直接 <img> 渲染的图片扩展名 — 命中即走 data URL 预览，不读文本。 */
const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'svg']);

const EMPTY_STICKY: Array<{ ln: number; text: string }> = [];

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
  void window.cyberslots.fsWatch?.([...watchRegistry.keys()]);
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
  onClose: () => void;
}

type Mode = 'preview' | 'source' | 'edit';

export default function FilePreview({ path, root, showRootName, sessionId, linkSessionId, reloadKey, initialLine, initialLineNonce, hidden = false, readOnly = false, showListToggle = false, onShowList, onClose }: Props): JSX.Element {
  const effectiveLinkSessionId = linkSessionId ?? sessionId;
  const t = useT();
  const { ref: headerRef, compact } = useCompactHeader<HTMLDivElement>();
  const [text, setText] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [ext, setExt] = useState('');
  const [mode, setMode] = useState<Mode>('preview');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** 编辑模式语法高亮语言（按文件名异步匹配，未命中则纯文本）。 */
  const [editLang, setEditLang] = useState<LanguageSupport | null>(null);
  /** git 基准（HEAD 内容 + 文件状态）；null = 未拉取/非 git。 */
  const [gitBase, setGitBase] = useState<GitBaseContent | null>(null);
  /** 状态栏：光标行/列 + 选区字符数。 */
  const [stat, setStat] = useState({ line: 1, col: 1, selLen: 0 });
  /** 非 null = 编辑中未保存，但 AI 已改磁盘 — 存磁盘新内容供冲突提示。 */
  const [conflict, setConflict] = useState<string | null>(null);
  /** 未保存确认弹窗：'close' = 关文件 / 'exit' = 退出编辑，null = 不弹。 */
  const [unsavedAsk, setUnsavedAsk] = useState<'close' | 'exit' | null>(null);
  /** 图片文件的 data URL（非 null 即图片预览态）。 */
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  /** 二进制文件标记（含读不出 data URL 的图片）— 只给提示，不预览不编辑。 */
  const [binary, setBinary] = useState(false);
  /** 大文件进入编辑态时读全量中（pencil 按钮转圈）。 */
  const [loadingFull, setLoadingFull] = useState(false);
  /** 已读全量的大文件：reload 同步也要读全量，避免被截断文本顶掉。 */
  const fullLoadedRef = useRef(false);
  /** 当前 state 已经归属的 path；防止切文件那一帧把上一文件的草稿写进新 path。 */
  const loadedPathRef = useRef<string | null>(null);
  /** 非文本文件（图片/二进制）：reload 同步跳过（不能当文本读盘）。 */
  const nonTextRef = useRef(false);
  /** 外部改盘信号（主进程 fs:file-changed 推送）：递增即重取 git 基准 + 重读正文。
   *  与 reloadKey 分开是因为语义不同 —— reloadKey 是「AI 正在改」，本信号是
   *  「盘上已经不是我们看到的那份」，两者都要刷新但触发源与节流口径无关。 */
  const [externalNonce, setExternalNonce] = useState(0);
  /** 磁盘上的文件已不存在（orphan 态）。与 dirty **正交**：删除是外部事件而非
   *  本地编辑，故不置 dirty；内容一律保留（VS Code TextFileEditorModel 同语义）。
   *  不持久化——切会话/折叠 dock 重挂载后由 [path] 读盘失败 + 存在性探针自愈。 */
  const [deleted, setDeleted] = useState(false);

  /** 预览态（源码/纯文本视图）文件内搜索。编辑态仍走 CodeMirror search panel。 */
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCase, setFindCase] = useState(false);
  const [findWord, setFindWord] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [findIndex, setFindIndex] = useState(0);
  /** 每次 Ctrl+F 递增：让已打开的搜索条重新 focus+select 输入框。 */
  const [findFocusNonce, setFindFocusNonce] = useState(0);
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

  const isMd = ext === 'md' || ext === 'markdown';
  const isHtml = ext === 'html' || ext === 'htm';
  const canPreview = isMd || isHtml;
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
  /** onClose 的稳定引用：探针回调（异步，可能晚于一次渲染）里要用最新回调。 */
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // 始终持有最新标记表：CodeMirror StateField 的 create/update 从 ref 读取，
  // 避免扩展重建与 React 渲染的时序竞态。
  // 行级变更标记：随 git 基准 / 草稿实时重算（未保存编辑也参与，效果同 VS Code）。
  // 非 git、无变更（status 空）或新增/未跟踪文件（base null，VS Code 同款：
  // 没有「旧版本」就不做行级对比，不给整文件绿底）→ 无标记。
  const lineDiff = useMemo(() => {
    if (!gitBase || !gitBase.status || gitBase.base == null) return EMPTY_LINE_DIFF;
    return computeLineDiff(gitBase.base, draft);
  }, [gitBase, draft]);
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
  const gitBasePathRef = useRef<string | null>(null);
  useEffect(() => {
    if (readOnly || !root) {
      gitBasePathRef.current = path;
      setGitBase(null);
      lineDiffRef.current = EMPTY_LINE_DIFF;
      return;
    }
    let alive = true;
    // 只在**换文件**时清零：外部改盘的刷新必须保留旧标记直到新基准到达，
    // 否则每次保存都会看到 gutter 色条闪一下再回来。
    if (gitBasePathRef.current !== path) {
      gitBasePathRef.current = path;
      setGitBase(null);
      lineDiffRef.current = EMPTY_LINE_DIFF;
    }
    void window.cyberslots.gitBaseContent(root, path).then((g) => {
      if (!alive) return;
      setGitBase(g);
      // 标记表由 useMemo 随 gitBase 重算；这里只需刷新 ref 供编辑器 reconfig。
      lineDiffRef.current = computeLineDiff(g.base, draftRef.current);
    });
    return () => {
      alive = false;
    };
  }, [root, path, externalNonce, readOnly]);

  // 编辑语言按扩展名匹配（language-data 内含 js/ts/py/rs/yaml/html/md 等），
  // 首次进入编辑时短暂异步加载，之后复用。
  useEffect(() => {
    let alive = true;
    setEditLang(null);
    const desc = LanguageDescription.matchFilename(languages, fileName);
    if (!desc) return () => { alive = false; };
    void desc.load().then((ls) => {
      if (alive) setEditLang(ls);
    });
    return () => { alive = false; };
  }, [fileName]);

  useEffect(() => {
    let alive = true;
    const persisted: FilePreviewViewState | undefined =
      useChatStore.getState().filePreviewViews[sessionId]?.[path];
    const restoreDirty =
      !readOnly &&
      persisted?.draft !== undefined &&
      persisted.baseline !== undefined &&
      persisted.draft !== persisted.baseline;

    // 任何一次 path 变更都先作废旧快照归属，待新文件内容真正读回后再恢复写入。
    loadedPathRef.current = null;
    setSaving(false);
    setLoadingFull(false);
    setError(null);
    setConflict(null);
    setImageUrl(null);
    setBinary(false);
    setDeleted(false); // 切文件：orphan 态归属旧文件，随新文件读盘重新判定。
    setLoadingFull(false);
    setFindOpen(false);
    setFindQuery('');
    setFindCase(false);
    setFindWord(false);
    setFindRegex(false);
    setFindIndex(0);
    fullLoadedRef.current = !readOnly && persisted?.full === true;
    nonTextRef.current = false;
    const e = path.split(/[.]/).pop()?.toLowerCase() ?? '';
    const fallbackMode = e === 'md' || e === 'markdown' || e === 'html' || e === 'htm' ? 'preview' : 'source';
    const nextMode: Mode =
      readOnly && persisted?.mode === 'edit' ? fallbackMode : (persisted?.mode ?? fallbackMode);
    // 图片：走 data URL 直接渲染；读不出来（非真图片/损坏）落回二进制提示。
    if (IMG_EXTS.has(e)) {
      nonTextRef.current = true;
      setExt(e);
      setMode('preview');
      window.cyberslots
        .attachmentDataUrl(path)
        .then((url) => {
          if (!alive) return;
          if (url) setImageUrl(url);
          else setBinary(true);
        })
        .catch(() => {
          // 图片读不出：可能是「不是真图片」，也可能是已被删除。探针确认后
          // 干净则关闭、有改动则进 orphan 态（图片无草稿，实际走关闭分支）。
          if (!alive) return;
          void confirmGone().then((gone) => { if (gone && alive) handleConfirmedGone(); else if (alive) setBinary(true); });
        });
      return () => {
        alive = false;
      };
    }
    if (restoreDirty && persisted) {
      // 切会话/折叠 dock 后重挂载：先用快照恢复编辑视图（草稿 + 磁盘基线），
      // 不让异步读盘把未保存内容顶掉；读盘后仅做冲突检测。
      setText(persisted.baseline ?? '');
      setDraft(persisted.draft ?? '');
      setMode('edit');
      setTruncated(false);
      setExt(e);
      loadedPathRef.current = path;
    } else {
      setText(null);
      setDraft('');
      setTruncated(false);
      setExt(e);
      setMode(nextMode);
    }
    window.cyberslots
      .fsRead(path, fullLoadedRef.current)
      .then((f) => {
        if (!alive) return;
        // 二进制探测：首 8KB 含 NUL 即判二进制（UTF-16 文本也会命中——
        // 本就按 UTF-8 读，与其乱码不如明示不可编辑）。
        if (f.text.slice(0, 8192).includes('\0')) {
          nonTextRef.current = true;
          setBinary(true);
          setTruncated(f.truncated);
          setExt(f.ext);
          setMode('source');
          return;
        }
        if (restoreDirty) {
          setExt(f.ext);
          setTruncated(f.truncated);
          // 离开期间磁盘被外部修改：保留草稿并提示冲突，由用户选择保留哪版。
          if (f.text !== (persisted?.baseline ?? '')) setConflict(f.text);
          return;
        }
        loadedPathRef.current = path;
        setText(f.text);
        setDraft(f.text);
        setTruncated(f.truncated);
        setExt(f.ext);
        setMode(nextMode);
      })
      .catch((e) => {
        if (!alive) return;
        // 读盘失败：先探针确认是否已被删除（重挂载时文件可能已消失）。
        // 确认删除 → 有未保存改动则 orphan（restoreDirty 分支已恢复草稿）、
        // 干净则关闭；未确认（权限/占用）→ 维持原错误条。
        void confirmGone().then((gone) => {
          if (!alive) return;
          if (gone) handleConfirmedGone();
          else setError(e instanceof Error ? e.message : String(e));
        });
      });
    return () => {
      alive = false;
    };
  }, [path, sessionId, readOnly]);

  // 把当前已加载文件的干净视图快照写入 chatStore。loadedPathRef 兜住 path 切换帧：
  // 那一帧 path 已变但 text/draft 还属于上一个文件，不能张冠李戴。
  // dirty 快照由 handleChange 在击键时同步写（最新击键不丢），这里只负责模式/读盘状态。
  useEffect(() => {
    if (text === null || imageUrl || binary || loadedPathRef.current !== path) return;
    if (draft !== text) return;
    useChatStore.getState().setFilePreviewView(sessionId, path, {
      mode,
      ...(fullLoadedRef.current ? { full: true } : {}),
    });
  }, [sessionId, path, mode, draft, text, imageUrl, binary]);

  /** 有未保存改动（草稿 ≠ 最近一次读盘/保存的内容）。字符串比较先比长度，开销可忽略。 */
  const dirty = text !== null && draft !== text;

  /** 显式关闭文件：同步摘掉快照，避免丢弃/保存并关闭后旧草稿又复活。 */
  const clearPersistedView = useCallback(() => {
    useChatStore.getState().setFilePreviewView(sessionId, path, undefined);
  }, [sessionId, path]);

  /** 保存；无改动时短路不写盘。返回是否成功（供「保存并关闭」决定是否真的关）。 */
  const save = useCallback(async (): Promise<boolean> => {
    if (readOnly || saving || draft === text) return true;
    // 保存后切回查看态，先记录编辑态纵向滚动位置供还原。
    const sd = editorViewRef.current?.scrollDOM;
    previewScrollSaveRef.current = sd?.scrollTop ?? 0;
    const startSession = sessionPathRef.current.sessionId;
    const startPath = sessionPathRef.current.path;
    const instanceSeq = fileInstanceSeqRef.current;
    const isSameInstance = () =>
      fileInstanceSeqRef.current === instanceSeq &&
      sessionPathRef.current.sessionId === startSession &&
      sessionPathRef.current.path === startPath;
    const nextViewMode = canPreview ? 'preview' : 'source';
    const nextViewFull = fullLoadedRef.current ? { full: true as const } : {};
    setSaving(true);
    setError(null);
    try {
      await window.cyberslots.fsWrite(startPath, draft, root);
      // Clear dirty snapshot for the saved file even if the user switched away mid-save.
      useChatStore.getState().setFilePreviewView(startSession, startPath, {
        mode: nextViewMode,
        ...nextViewFull,
      });
      if (!isSameInstance()) {
        return true;
      }
      setText(draft);
      setConflict(null);
      // 保存到已删除路径 = 重新创建文件（主进程 writeFileChecked 无 ENOENT 分支，
      // 静默重建；与 VS Code 同款语义）→ 退出 orphan 态。
      setDeleted(false);
      setMode(nextViewMode);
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
  }, [readOnly, saving, draft, canPreview, path, root, sessionId, text]);

  // keymap 引用最新 save，但不随每次输入重建扩展（避免编辑器频繁重配置）。
  const saveRef = useRef(save);
  useEffect(() => { saveRef.current = save; }, [save]);

  /** 读盘/保存失败后的失效判定：**只认「确定不存在」**，不匹配错误字符串
   *  （本地化 + Electron 包装后不可靠，且权限/占用/网络盘瞬断与真删除同形）。
   *  与 VS Code 同款二次确认（延迟 + 复探）：首次 false 后再等一拍复探，
   *  并顺带确认所属 root 是否仍在——root 也没了视为网络盘掉线，不得据此关预览。
   *  返回 true = 确认已被删除（调用方方可进 orphan / 关闭）。 */
  const confirmGone = useCallback(async (): Promise<boolean> => {
    const startPath = sessionPathRef.current.path;
    const startSession = sessionPathRef.current.sessionId;
    const probe = async (p: string): Promise<boolean | null> => {
      try {
        return (await window.cyberslots.fsExists(p)) === false;
      } catch {
        return null; // 探测本身失败（权限/网络）→ 无法确认，不当作已删除。
      }
    };
    if ((await probe(path)) !== true) return false;
    await new Promise((r) => setTimeout(r, 150));
    if ((await probe(path)) !== true) return false;
    // 在途期间用户可能已切到别的文件：本结果属于旧文件，绝不能作用到新文件上
    // （否则会把刚打开的文件误关 / 误挂 orphan 横幅）。
    if (sessionPathRef.current.path !== startPath || sessionPathRef.current.sessionId !== startSession) return false;
    // root 也消失 → 大概率网络盘掉线而非单文件被删；保守起见不动。
    const rootGone = await probe(root);
    return rootGone !== true;
  }, [path, root]);

  /** 探测确认已删除后的统一收尾：有未保存改动 → 进 orphan 态保留内容；
   *  干净 → 清快照并关闭（VS Code「应用内/确认删除即关闭」语义）。 */
  const handleConfirmedGone = useCallback((): void => {
    if (draftRef.current !== null && textRef.current !== null && draftRef.current !== textRef.current) {
      setDeleted(true);
      setError(null);
      return;
    }
    useChatStore.getState().setFilePreviewView(sessionId, path, undefined);
    onCloseRef.current();
  }, [sessionId, path]);

  /** 重新读盘（AI 改动 / 回退 / 外部改盘共用）。编辑模式不覆盖未保存草稿；
   *  读盘失败走存在性探针，只对「确定不存在」收尾（干净关闭 / 脏进 orphan）。
   *
   *  一律走 ref 读最新值：本回调被多个 effect 触发（reloadKey、外部变更推送），
   *  闭包捕获的 mode/draft/text 在长驻订阅里会是挂载期的陈旧快照。 */
  const reloadFromDisk = useCallback((): void => {
    if (nonTextRef.current) return; // 图片/二进制不当文本重读
    const p = sessionPathRef.current.path;
    void window.cyberslots
      .fsRead(p, fullLoadedRef.current)
      .then((f) => {
        // 在途期间切了文件：本结果属于旧文件，绝不能灌进新文件视图。
        if (sessionPathRef.current.path !== p) return;
        // 读盘成功 = 文件确实还在 → 无条件解除 orphan（含下面提前 return 的脏编辑
        // 分支：否则 orphan 期间被外部重建时会留下「已删除」横幅 + 文件名划线）。
        setDeleted(false);
        // 编辑模式且有未保存改动：磁盘也变了 → 冲突，不覆盖草稿，弹提示条。
        if (modeRef.current === 'edit' && draftRef.current !== textRef.current) {
          if (f.text !== textRef.current) setConflict(f.text);
          return;
        }
        setText(f.text);
        setDraft(f.text);
        setTruncated(f.truncated);
        setExt(f.ext);
      })
      .catch(() => {
        // 读盘失败：可能是文件被删（应用内删除信号 / AI shell rm / 回退），
        // 也可能是权限/占用等暂时性错误。走存在性探针区分，只对「确定不存在」
        // 收尾——干净则关闭，有未保存改动则进 orphan 态保留内容。
        if (sessionPathRef.current.path !== p) return;
        void confirmGone().then((gone) => { if (gone) handleConfirmedGone(); });
      });
  }, [confirmGone, handleConfirmedGone]);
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
      // 路径比较走 store 的大小写不敏感口径（Windows 盘符/大小写混用）。
      if (!paths.some((p) => pathKeyEq(p, abs))) return;
      setExternalNonce((n) => n + 1);
    });
    return () => {
      off?.();
      releaseWatch(abs);
    };
  }, [path]);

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
      void confirmGone().then((gone) => {
        if (gone) handleConfirmedGone();
        else if (deleted) {
          // 文件回来了（外部重建/撤销删除）→ 解除 orphan 并重读内容。
          // 有未保存改动时**不得**覆盖草稿：orphan 期间的编辑与重建后的磁盘内容
          // 是两版内容，按既有冲突语义交给用户二选一（同 reload 通道）。
          // 在途期间切了文件则整个放弃（否则旧文件内容会灌进新文件视图）。
          if (sessionPathRef.current.path !== path) return;
          setDeleted(false);
          void window.cyberslots
            .fsRead(path, fullLoadedRef.current)
            .then((f) => {
              if (sessionPathRef.current.path !== path) return;
              if (draftRef.current !== textRef.current) {
                if (f.text !== textRef.current) setConflict(f.text);
                return;
              }
              setText(f.text);
              setDraft(f.text);
              setTruncated(f.truncated);
              setExt(f.ext);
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

  // 隐藏时收起浮层与文件内搜索：它们不能跟着挂载态泄漏到其他 tab；
  // 未保存草稿仍留在本组件状态中，切回后原样恢复。
  useEffect(() => {
    if (!hidden) return;
    setUnsavedAsk(null);
    setFindOpen(false);
  }, [hidden]);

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
        // md 渲染预览按行号搜索没有意义：切到源码视图再开搜索（与「查看源码」同一入口）。
        if (canPreview && mode === 'preview') setMode('source');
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
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setFindOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hidden, mode, canPreview, text, binary, imageUrl, findOpen, goFind, selectAllContent]);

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
  const enterEdit = useCallback(async (): Promise<void> => {
    if (readOnly) return;
    setFindOpen(false);
    // 切换前保存预览态纵向滚动位置，进入编辑后在 handleCreate 里按像素还原。
    editScrollSaveRef.current = contentScrollRef.current?.scrollTop ?? 0;
    if (!truncated || fullLoadedRef.current) {
      setMode('edit');
      return;
    }
    const startSession = sessionPathRef.current.sessionId;
    const startPath = sessionPathRef.current.path;
    const instanceSeq = fileInstanceSeqRef.current;
    setLoadingFull(true);
    try {
      const f = await window.cyberslots.fsRead(startPath, true);
      if (
        fileInstanceSeqRef.current !== instanceSeq ||
        sessionPathRef.current.sessionId !== startSession ||
        sessionPathRef.current.path !== startPath
      ) {
        return;
      }
      fullLoadedRef.current = true;
      setText(f.text);
      setDraft(f.text);
      setTruncated(false);
      setMode('edit');
    } catch (e) {
      if (
        fileInstanceSeqRef.current === instanceSeq &&
        sessionPathRef.current.sessionId === startSession &&
        sessionPathRef.current.path === startPath
      ) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (
        fileInstanceSeqRef.current === instanceSeq &&
        sessionPathRef.current.sessionId === startSession &&
        sessionPathRef.current.path === startPath
      ) {
        setLoadingFull(false);
      }
    }
  }, [readOnly, truncated, path]);

  /** 退出编辑回查看态；有未保存改动先弹确认（保存并退出 / 放弃修改 / 取消）。 */
  const exitEdit = useCallback((): void => {
    // 切换前保存编辑态纵向滚动位置，退出后在 useEffect 里还原 contentScrollRef。
    previewScrollSaveRef.current = editorViewRef.current?.scrollDOM?.scrollTop ?? 0;
    setEditSelBtn(null);
    if (!dirty) {
      setMode(canPreview ? 'preview' : 'source');
      return;
    }
    setUnsavedAsk('exit');
  }, [dirty, canPreview]);

  /** 自动换行（Alt+Z）：走 Compartment 显式 reconfig，不进 editExtensions
   *  依赖——整套扩展重建会抖掉折叠状态。 */
  const [wrap, setWrap] = useState(false);
  const wrapCompartment = useMemo(() => new Compartment(), []);
  const toggleWrap = useCallback((): void => setWrap((w) => !w), []);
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
  const updateStat = useCallback((view: EditorView): void => {
    const sel = view.state.selection.main;
    const line = view.state.doc.lineAt(sel.head);
    setStat({ line: line.number, col: sel.head - line.from + 1, selLen: Math.abs(sel.to - sel.from) });
  }, []);
  useEffect(
    () => () => {
      editorViewRef.current = null;
    },
    [],
  );

  /** 源码/预览态的滚动容器（编辑态由 CodeMirror 内部自滚动）。 */
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  /** 切换 preview↔edit 时保存滚动位置（仅纵向）：preview/source → editScrollSaveRef，edit → previewScrollSaveRef。
   *  横向滚动跨容器硬还原会破坏 CM6 布局（cm-gutters 透明背景下与 cm-content 重叠），按纵向一维即可。 */
  const editScrollSaveRef = useRef(0);
  const previewScrollSaveRef = useRef(0);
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
        view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(ln).from, { y: 'center' }) });
        return;
      }
      const el = contentScrollRef.current;
      if (!el) return;
      // 源码视图行高恒 20px（leading-5）+ 上 padding 8px；折叠会引入少量偏差，可接受。
      el.scrollTo({ top: Math.max(0, (line - 1) * 20 + 8 - el.clientHeight / 2), behavior: 'smooth' });
    },
    [mode],
  );

  /** initialLine 消费去重键（path:line:nonce）：同文件不同行、同行重复点击
   *  都要重新跳转；reload 同步（text 变、key 不变）不重复拉回旧行。
   *  跳转后目标行脉冲高亮（search-flash）：虚拟滚动的行渲染有延迟，多时间点重试。 */
  const initialLineHandledRef = useRef('');
  useEffect(() => {
    if (!initialLine || text === null) return;
    const key = `${path}:${initialLine}:${initialLineNonce ?? 0}`;
    if (initialLineHandledRef.current === key) return;
    initialLineHandledRef.current = key;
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
    const timers = [80, 400, 900, 1600].map((delay) => setTimeout(() => {
      if (delay === 80) jumpToLine(initialLine);
      flashRow();
    }, delay));
    return () => timers.forEach(clearTimeout);
  }, [initialLine, initialLineNonce, text, jumpToLine, path]);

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
      vsFindSearch(),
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
    [editLang, diffCompartment, diffField, wrapCompartment, toggleWrap, stickyScrollExt],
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
    useChatStore.getState().setFilePreviewView(sid, p, {
      mode: 'edit',
      draft: v,
      baseline: textRef.current,
      ...(fullLoadedRef.current ? { full: true } : {}),
    });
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
    },
    [updateStat, updateSticky],
  );
  const handleCreate = useCallback(
    (view: EditorView) => {
      editorViewRef.current = view;
      updateStat(view);
      updateSticky(view);
      // 进入编辑态时往往 gitBase 还没到达（异步），上面 [gitBase, lineDiff] 那个 effect
      // 当时 editorView 还是 null 早 return 了；这里 editorView 已 ready，
      // 一旦 gitBase 就绪就立刻派一次 diffRebuild，避免「git 标识必须改一行才出来」。
      const g = lineDiffRef.current.rows.size > 0 || lineDiffRef.current.dels.size > 0;
      if (g) view.dispatch({ effects: diffRebuild.of(lineDiffRef.current) });
      // 还原从预览态切入编辑态前保存的纵向滚动位置（按像素直接设）。
      const saved = editScrollSaveRef.current;
      if (saved > 0) {
        requestAnimationFrame(() => { view.scrollDOM.scrollTop = saved; });
      }
    },
    [updateStat, updateSticky, diffRebuild],
  );
  // 从编辑态退出后（mode 变为 preview/source）还原到进编辑前的预览滚动位置。
  // 仅在真正离开 edit 时还原：preview↔source 切换共用同一滚动容器，DOM 天然
  // 保位，误还原会用陈旧快照覆盖当前位置。
  const prevModeRef = useRef(mode);
  useEffect(() => {
    const wasEdit = prevModeRef.current === 'edit';
    prevModeRef.current = mode;
    if (mode === 'edit' || !wasEdit) return;
    const saved = previewScrollSaveRef.current;
    if (saved <= 0) return;
    requestAnimationFrame(() => {
      if (contentScrollRef.current) contentScrollRef.current.scrollTop = saved;
    });
  }, [mode]);

  const closePreview = (): void => {
    if (dirty) setUnsavedAsk('close');
    else {
      clearPersistedView();
      onClose();
    }
  };

  return (
    <div data-file-preview-ready={!hidden && !imageUrl && !binary ? '' : undefined} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={headerRef} data-file-preview-header="" className="flex min-w-0 shrink-0 items-center gap-1 overflow-clip px-3 pb-1 pt-2">
        {showListToggle && onShowList && (
          <Tip content={t('wsShowFileTree')}>
            <button
              type="button"
              data-action="show-list"
              aria-label={t('wsShowFileTree')}
              onClick={onShowList}
              className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <ArrowLeft size={13} />
            </button>
          </Tip>
        )}
        {/* 截断只发生在弱化目录前缀，文件名不足时再省略（与 ChangesList 同组件同口径）。
            orphan（磁盘已删）→ 划线 + 降透明（VS Code strikethrough 同款语义）。 */}
        <span className={`min-w-0 flex-1 font-mono text-[12.5px] text-ink${deleted ? ' line-through opacity-60' : ''}`}>
          <FileLabel path={path} name={fileName} root={root} showRootName={showRootName} />
        </span>
        {compact ? (
          <>
            <FilePreviewMoreMenu
              path={path}
              sessionId={effectiveLinkSessionId}
              mode={mode}
              canPreview={canPreview}
              imageUrl={imageUrl}
              binary={binary}
              readOnly={readOnly}
              archived={archived}
              deleted={deleted}
              loadingFull={loadingFull}
              saving={saving}
              dirty={dirty}
              wrap={wrap}
              gitStatus={gitBase?.status}
              onToggleSource={() => {
                setFindOpen(false);
                setMode(mode === 'preview' ? 'source' : 'preview');
              }}
              onEnterEdit={() => void enterEdit()}
              onToggleWrap={toggleWrap}
              onSave={() => void save()}
              onExitEdit={exitEdit}
              onAddToChat={addFileToChat}
            />
            <IconBtn data-action="close" title={t('close')} onClick={closePreview}>
              <X size={13} />
            </IconBtn>
          </>
        ) : (
          <>
            {gitBase?.status && (
              <span className={`shrink-0 rounded px-1.5 py-[1px] font-mono text-[10px] font-bold ${GIT_BADGE_CLS[gitBase.status] ?? 'text-ink-faint'}`}>
                {gitBase.status}
              </span>
            )}
            {canPreview && mode !== 'edit' && !imageUrl && !binary && (
              <IconBtn
                title={mode === 'preview' ? t('fpViewSource') : t('fpPreview')}
                onClick={() => {
                  setFindOpen(false);
                  setMode(mode === 'preview' ? 'source' : 'preview');
                }}
              >
                {mode === 'preview' ? <Code2 size={13} /> : <Eye size={13} />}
              </IconBtn>
            )}
            {!readOnly && !imageUrl && !binary &&
              (mode !== 'edit' ? (
                <IconBtn data-action="edit" title={t('fpEdit')} onClick={() => void enterEdit()}>
                  {loadingFull ? <BrandSpinner size={13} color="var(--accent)" /> : <Pencil size={13} />}
                </IconBtn>
              ) : (
                <>
                  <IconBtn title={formatShortcutText(t('fpWordWrap'))} onClick={toggleWrap} accent={wrap}>
                    <WrapText size={13} />
                  </IconBtn>
                  <IconBtn
                    title={saving ? t('fpSaving') : dirty ? formatShortcutText(t('fpSave')) : t('fpNoChanges')}
                    onClick={() => void save()}
                    disabled={saving || !dirty}
                    accent={dirty && !saving}
                  >
                    {saving ? <BrandSpinner size={13} color="var(--accent)" /> : <Save size={13} />}
                  </IconBtn>
                  <IconBtn title={t('fpExitEdit')} onClick={exitEdit}>
                    <Eye size={13} />
                  </IconBtn>
                </>
              ))}
            <IconBtn
              data-action="add-to-chat"
              title={archived ? t('archivedActionDisabled') : t('addToChat')}
              disabled={archived || deleted}
              onClick={addFileToChat}
            >
              <MessageSquarePlus size={13} />
            </IconBtn>
            <OpenInMenu path={path} sessionId={effectiveLinkSessionId} />
            <IconBtn data-action="close" title={t('close')} onClick={closePreview}>
              <X size={13} />
            </IconBtn>
          </>
        )}
      </div>

      {truncated && <div className="bg-warn/10 px-2 py-1 text-[11px] text-warn">{t('fpTooLarge')}</div>}
      {error && <div className="bg-err/10 px-2 py-1 text-[11px] text-err">{error}</div>}
      {conflict !== null && (
        <div className="flex flex-wrap items-center gap-2 bg-warn/10 px-2 py-1.5 text-[11px] text-warn">
          <span className="min-w-0 flex-1">{t('fpConflict')}</span>
          <button
            onClick={() => {
              setText(conflict);
              setDraft(conflict);
              setConflict(null);
            }}
            className="shrink-0 rounded-md bg-warn/20 px-2 py-0.5 font-medium hover:bg-warn/30"
          >
            {t('fpLoadAiVersion')}
          </button>
          <button onClick={() => setConflict(null)} className="shrink-0 rounded-md px-2 py-0.5 hover:bg-bg-hover">
            {t('fpKeepMine')}
          </button>
        </div>
      )}

      {deleted && (
        <div className="flex flex-wrap items-center gap-2 bg-err/10 px-2 py-1.5 text-[11px] text-err">
          <span className="min-w-0 flex-1">{dirty ? t('fpDeletedDirty') : t('fpDeletedClean')}</span>
          {dirty ? (
            <>
              {/* 保存 = 重建文件（主进程 writeFileChecked 无 ENOENT 分支，静默重建；
                  与 VS Code「保存到已删路径即重建」同语义）。成功后 save() 内清 deleted。 */}
              <button
                onClick={() => void save()}
                disabled={saving}
                className="shrink-0 rounded-md bg-err/20 px-2 py-0.5 font-medium hover:bg-err/30 disabled:opacity-50"
              >
                {t('fpDeletedSave')}
              </button>
              <button
                onClick={() => {
                  clearPersistedView();
                  onClose();
                }}
                className="shrink-0 rounded-md px-2 py-0.5 hover:bg-bg-hover"
              >
                {t('fpDeletedDiscard')}
              </button>
            </>
          ) : (
            <button
              onClick={() => {
                clearPersistedView();
                onClose();
              }}
              className="shrink-0 rounded-md bg-err/20 px-2 py-0.5 font-medium hover:bg-err/30"
            >
              {t('close')}
            </button>
          )}
        </div>
      )}

      {/* 外层不滚动：给 DiffOverview 一个「视口等高」的定位锚（VS Code overview ruler
          语义——整文档按行号比例映射到可见高度）；内层才是唯一滚动容器。 */}
      <div className="relative min-h-0 flex-1">
        {/* 虚拟化大文件 Ctrl+A 无整文 DOM 选区，直复制全文后的完成提示（1.6s 自消）。 */}
        {copiedAllLines !== null && (
          <div className="pointer-events-none absolute left-1/2 top-2 z-40 -translate-x-1/2 animate-[sel-pop_.14s_ease-out] rounded-full bg-ink px-3 py-1 text-[11px] text-bg shadow-lg">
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
        <div ref={contentScrollRef} className={`h-full overflow-auto${codeScroll ? ' pv-code-scroll' : ''}`}>
          {imageUrl ? (
            <div className="flex h-full items-center justify-center p-4">
              <img src={imageUrl} alt={fileName} className="max-h-full max-w-full object-contain" />
            </div>
          ) : binary ? (
            <div className="p-4 text-ui text-ink-faint">{t('fpBinary')}</div>
          ) : text === null && !error ? (
            <div className="flex items-center gap-2 p-4 text-ui text-ink-faint">
              <BrandSpinner size={12} color="var(--accent)" /> {t('loading')}
            </div>
          ) : mode === 'edit' ? (
            <div className="flex h-full min-h-0 flex-col">
              <div className="relative min-h-0 flex-1">
                <CodeMirror
                  value={draft}
                  onChange={handleChange}
                  extensions={editExtensions}
                  height="100%"
                  theme="none"
                  className="h-full bg-bg-input"
                  onCreateEditor={handleCreate}
                  onUpdate={handleUpdate}
                  basicSetup={CM_BASIC_SETUP}
                />
                {/* Sticky scroll：缩进父链吸附在顶部（VS Code 同款语义），点击行跳转；
                    横向 transform 与编辑器 scrollLeft 同步，paddingLeft 对齐代码区左缘。 */}
                {sticky.length > 0 && (
                  <div data-sticky-bar="" className="absolute left-0 right-0 top-0 z-10 overflow-hidden border-b border-line/70 bg-bg-input">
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
                    style={{ position: 'fixed', top: editSelBtn.top, left: editSelBtn.left, zIndex: 9999 }}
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
              text={text ?? ''}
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
            <SandboxedHtmlPreview text={text ?? ''} path={path} />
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
          previewScrollSaveRef.current = editorViewRef.current?.scrollDOM?.scrollTop ?? 0;
          setEditSelBtn(null);
          if (v === 'close') {
            clearPersistedView();
            onClose();
          } else {
            setDraft(text ?? ''); // 放弃修改：草稿回滚到已存内容
            setMode(canPreview ? 'preview' : 'source');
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

function FilePreviewMoreMenu({
  path,
  sessionId,
  mode,
  canPreview,
  imageUrl,
  binary,
  readOnly,
  archived,
  deleted,
  loadingFull,
  saving,
  dirty,
  wrap,
  gitStatus,
  onToggleSource,
  onEnterEdit,
  onToggleWrap,
  onSave,
  onExitEdit,
  onAddToChat,
}: {
  path: string;
  sessionId: string;
  mode: Mode;
  canPreview: boolean;
  imageUrl: string | null;
  binary: boolean;
  readOnly: boolean;
  archived: boolean;
  deleted: boolean;
  loadingFull: boolean;
  saving: boolean;
  dirty: boolean;
  wrap: boolean;
  gitStatus?: string;
  onToggleSource: () => void;
  onEnterEdit: () => void;
  onToggleWrap: () => void;
  onSave: () => void;
  onExitEdit: () => void;
  onAddToChat: () => void;
}): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  useEscClose(open, () => setOpen(false));
  const close = (): void => setOpen(false);
  const run = (fn: () => void) => () => {
    close();
    fn();
  };

  const builtinOk = isBuiltinBrowserDocumentPath(path);
  const browserOk = isBrowserDocumentPath(path);
  const openBrowser = (): void => {
    close();
    if (builtinOk) void useChatStore.getState().webOpenInPanel(sessionId, fileUrlFromPath(path));
    else void window.cyberslots.openIn('browser', path);
  };

  const item = (
    action: string,
    label: string,
    icon: JSX.Element,
    onClick: () => void,
    disabled = false,
    hint?: string,
  ): JSX.Element => (
    <button
      key={action}
      type="button"
      role="menuitem"
      data-action={action}
      disabled={disabled}
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40"
    >
      <span className="flex w-4 shrink-0 items-center justify-center text-ink-soft">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="shrink-0 font-mono text-[10px] text-ink-faint">{hint}</span>}
    </button>
  );

  return (
    <>
      <Tip content={t('moreActions')}>
        <button
          ref={triggerRef}
          type="button"
          data-action="more-menu"
          aria-label={t('moreActions')}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={`shrink-0 rounded-md p-1 transition hover:bg-bg-hover hover:text-ink ${open ? 'text-ink' : 'text-ink-faint'}`}
        >
          <MoreHorizontal size={14} />
        </button>
      </Tip>
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={triggerRef}
        align="bottom-end"
        gap={4}
        fitViewport
        z="z-20"
        backdropZ="z-10"
        onDismiss={close}
        source="filePreviewMore"
        className="max-h-[min(70vh,var(--popover-avail-h,70vh))] w-max min-w-44 max-w-[min(18rem,calc(100vw-16px))] overflow-y-auto overscroll-contain scroll-quiet rounded-[14px] border border-line/70 bg-bg-input p-1.5 shadow-xl"
      >
        <div data-menu="file-preview-more" role="menu" aria-label={t('moreActions')}>
          {gitStatus && (
            <div className="flex items-center justify-between gap-3 px-2 py-1 text-[11px] text-ink-faint">
              <span>Git</span>
              <span className="rounded bg-bg-hover px-1.5 py-0.5 font-mono text-[10px] font-bold text-ink-soft">{gitStatus}</span>
            </div>
          )}
          {canPreview && mode !== 'edit' && !imageUrl && !binary && item(
            'more-toggle-source',
            mode === 'preview' ? t('fpViewSource') : t('fpPreview'),
            mode === 'preview' ? <Code2 size={13} /> : <Eye size={13} />,
            run(onToggleSource),
          )}
          {!readOnly && !imageUrl && !binary && mode !== 'edit' && item(
            'more-edit',
            t('fpEdit'),
            loadingFull ? <BrandSpinner size={13} color="var(--accent)" /> : <Pencil size={13} />,
            run(onEnterEdit),
          )}
          {!readOnly && !imageUrl && !binary && mode === 'edit' && (
            <>
              {item('more-word-wrap', formatShortcutText(t('fpWordWrap')), <WrapText size={13} />, run(onToggleWrap), false, wrap ? formatShortcutText('Alt+Z') : undefined)}
              {item(
                'more-save',
                saving ? t('fpSaving') : dirty ? formatShortcutText(t('fpSave')) : t('fpNoChanges'),
                saving ? <BrandSpinner size={13} color="var(--accent)" /> : <Save size={13} />,
                run(onSave),
                saving || !dirty,
              )}
              {item('more-exit-edit', t('fpExitEdit'), <Eye size={13} />, run(onExitEdit))}
            </>
          )}
          <div className="my-1 border-t border-line/50" />
          {item(
            'more-add-to-chat',
            archived ? t('archivedActionDisabled') : t('addToChat'),
            <MessageSquarePlus size={13} />,
            run(onAddToChat),
            archived || deleted,
          )}
          <div className="my-1 border-t border-line/50" />
          <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-ink-faint">{t('railOpenIn')}</div>
          {browserOk && item(
            builtinOk ? 'more-open-in-panel' : 'more-open-in-browser',
            builtinOk ? t('railOpenInBuiltin') : t('railOpenInSystem'),
            <ExternalLink size={14} />,
            openBrowser,
          )}
          {OPEN_TARGETS.map((tg) => item(
            `more-open-in-${tg.id}`,
            tg.labelKey ? t(tg.labelKey) : tg.label,
            <tg.icon size={15} />,
            () => {
              close();
              void window.cyberslots.openIn(tg.id, path);
            },
          ))}
        </div>
      </PopoverSurface>
    </>
  );
}

function OpenInMenu({ path, sessionId }: { path: string; sessionId: string }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  useEscClose(open, () => setOpen(false));
  const close = (): void => setOpen(false);
  // 浏览器入口与聊天链接同一道闸（见 @shared/localLinks）：只有浏览器能渲染的类型才
  // 出现在菜单里 —— md / txt / 代码等在浏览器里只会显示原始文本，预览面板才是归宿；
  // PDF 内置浏览器不渲染（WCV 未启用 Chromium PDF 阅读器），只给系统浏览器。
  const builtinOk = isBuiltinBrowserDocumentPath(path);
  const browserOk = isBrowserDocumentPath(path);
  const openBrowser = (): void => {
    close();
    if (builtinOk) void useChatStore.getState().webOpenInPanel(sessionId, fileUrlFromPath(path));
    else void window.cyberslots.openIn('browser', path);
  };
  return (
    <>
      <Tip content={t('railOpenIn')}>
        <button
          ref={triggerRef}
          type="button"
          data-action="open-in"
          aria-label={t('railOpenIn')}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={`shrink-0 rounded-md p-1 transition hover:bg-bg-hover hover:text-ink ${open ? 'text-ink' : 'text-ink-faint'}`}
        >
          <ExternalLink size={13} />
        </button>
      </Tip>
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={triggerRef}
        align="bottom-end"
        gap={4}
        fitViewport
        z="z-20"
        backdropZ="z-10"
        onDismiss={close}
        source="filePreviewOpenIn"
        className="min-w-36 max-h-[min(70vh,var(--popover-avail-h,70vh))] overflow-y-auto overscroll-contain scroll-quiet rounded-lg border border-line bg-bg-input py-1 shadow-lg"
      >
        <div data-menu="file-preview-open-in" role="menu" aria-label={t('railOpenIn')}>
          {browserOk && (
            <button
              type="button"
              role="menuitem"
              data-action="open-in-browser"
              onClick={openBrowser}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
            >
              <ExternalLink size={16} className="text-ink-softer" />
              {builtinOk ? t('railOpenInBuiltin') : t('railOpenInSystem')}
            </button>
          )}
          {OPEN_TARGETS.map((tg) => (
            <button
              key={tg.id}
              type="button"
              role="menuitem"
              data-action={`open-in-${tg.id}`}
              onClick={() => {
                close();
                void window.cyberslots.openIn(tg.id, path);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
            >
              <tg.icon size={16} />
              {tg.labelKey ? t(tg.labelKey) : tg.label}
            </button>
          ))}
        </div>
      </PopoverSurface>
    </>
  );
}

/** 未保存确认弹窗：保存 / 放弃修改 / 取消。保存中禁用按钮防重，失败不关文件。 */
function UnsavedChangesDialog({
  variant,
  open,
  fileName,
  saving,
  onCancel,
  onDiscard,
  onSaveConfirm,
}: { variant: 'close' | 'exit'; open: boolean; fileName: string; saving: boolean; onCancel: () => void; onDiscard: () => void; onSaveConfirm: () => void }): JSX.Element | null {
  const t = useT();
  useEscClose(open, onCancel);
  const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);
  if (!mounted) return null;

  return createPortal(
    <div
      data-airspace-safe="fp-unsaved"
      className={`fixed inset-0 z-40 flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
      onClick={onCancel}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-[320px] rounded-modal border border-line bg-bg px-5 pb-4 pt-4 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="text-sm font-semibold">{t('fpUnsavedTitle')}</div>
        <div className="mt-2 text-[12px] leading-5 text-ink-soft">
          {t(variant === 'close' ? 'fpUnsavedHint' : 'fpUnsavedExitHint', { name: fileName })}
        </div>
        <div className="mt-4 flex items-center justify-end gap-2">
          <button onClick={onCancel} disabled={saving} className="rounded-full px-3.5 py-1.5 text-ui text-ink-soft hover:bg-bg-hover disabled:opacity-40">
            {t('cancel')}
          </button>
          <button onClick={onDiscard} disabled={saving} className="rounded-full px-3.5 py-1.5 text-ui text-err hover:bg-err/10 disabled:opacity-40">
            {t(variant === 'close' ? 'fpDiscardClose' : 'fpDiscardExit')}
          </button>
          <button
            onClick={onSaveConfirm}
            disabled={saving}
            className="flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
          >
            {saving && <BrandSpinner size={12} color="#fff" />}
            {saving ? t('fpSaving') : t(variant === 'close' ? 'fpSaveClose' : 'fpSaveExit')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
