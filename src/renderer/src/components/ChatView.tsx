/**
 * ChatView — conversation stream + composer for the active session.
 * Right side hosts the RightDock: a codex-style tabbed panel where
 * 文件/变更/Agents、多个终端、多个 sidechat 分支与 plan 预览并列成
 * tab。The icon rail is persistent; its top button folds/expands the
 * dock (item 3/4/8).
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Bug,
  CalendarClock,
  CalendarPlus,
  FileDiff,
  FileDown,
  FolderPlus,
  FolderTree,
  GitBranch,
  Globe,
  GitFork,
  Layers,
  ListTodo,
  Lock,
  LockOpen,
  MessagesSquare,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Search,
  SquareTerminal,
  Trash2,
} from 'lucide-react';

import { useChatStore, type TerminalTab } from '../store/chatStore';
import { useCustomAcpStore } from '../store/customAcpStore';
import { ACP_MANIFEST, isCustomAcpEngine } from '@shared/engines';
import { customAcpDisplayLabel } from '@shared/customAcp';
import { runSingleSessionArchive, runSingleSessionDelete, sessionActionBlockedKey } from '../store/chatStoreManageActions';
import { showToast } from '../store/toastStore';
import { useRaceStore } from '../store/raceStore';
import { useNotificationStore } from '../store/notificationStore';
import { useSessionActivityWithSidechat } from '../hooks/useSessionActivity';
import { isSessionBoundToTask } from '@shared/cronTargets';
import { fmtTurnElapsed } from '@shared/format';
import type { UnifiedMessage } from '@shared/types';
import { worktreeIsolateIneligibleMessageSpec, type WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';
import type { WebViewState } from '@shared/webBrowser';
import { useT } from '../i18n';
import { useEscClose } from '../hooks/useEscClose';
import { rlog } from '../log/logger';
import { noteSearchHighlightEnd, noteSearchHighlightStart } from '../log/searchNavPerf';
import { activeFirstRoots, sessionWorkspaceRoots, worktreeDisplayRoot } from '../workspaceContext';
import { formatShortcutText, inCodeMirror } from '../shortcuts';
import Composer from './Composer';
import RightDock, { SIDE_PENDING, SIDE_PREFIX, TERM_PREFIX } from './RightDock';
import { RaceHorse } from './RaceHorse';
import OpenInRail from './OpenInRail';
import DotMenu from './DotMenu';
import { ConversationColumnShell } from './stream/ConversationColumnShell';
import { resolveComposerHostForSurface } from './stream/conversationSurface';
import { StreamViewport } from './stream/StreamViewport';
import SessionWorkspaceDialog from './workspace/SessionWorkspaceDialog';
import WorktreeMigrateDialog from './WorktreeMigrateDialog';
import GitBranchChip from './git/GitBranchChip';
import DshModeChip from './DshModeChip';
import { SessionUsageChip } from './SessionUsageChip';
import { summarizeDesktopSessionDeleteWarning } from './hostRaceDeleteWarn';
import { nextRunAtAny } from './mission/cronNext';
import { ChatStreamEmptyState } from './ChatStreamEmptyState';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import PlanetOrbit from './PlanetOrbit';
import { useOverlayHostStore } from '../store/overlayHostStore';
import LayerRoot from '../layers/LayerRoot';
import { LayerScopeProvider } from '../layers/LayerScope';
import { isSidechatRouteAlive } from '../store/chatStoreHelpers';
import {
  beginSidechatOpening,
  finishSidechatOpening,
  useRightPanelMemoryStore,
} from '../store/rightPanelMemoryStore';
import { chatViewScrollCache, useStickToBottom } from '../hooks/useStickToBottom';
import { IconButton } from './IconButton';
import PopoverSurface from './PopoverSurface';
import {
  DEFAULT_CHAT_HEADER_LAYOUT,
  resolveChatHeaderLayout,
  resolveHeartbeatView,
  type ChatHeaderLayout,
} from './chatHeaderLayout';

const EMPTY_IDS: string[] = [];
const EMPTY_TERMS: TerminalTab[] = [];
/** 无消息时的稳定空数组：选择器/可选链每次返回新 [] 会让共享贴底 hook 的
 *  items 依赖每渲染都变（hook 文档要求 items 为稳定引用）。 */
const EMPTY_MESSAGES: UnifiedMessage[] = [];

/** 「页签加载了网页」判定：空白新页（'' / about:blank）不算，其余（含 error/crashed 态）都算。 */
function isLoadedPageUrl(url: string | undefined): boolean {
  const u = (url ?? '').trim();
  return u !== '' && u !== 'about:blank';
}

/**
 * 「有页签已载入网页」判定（内置浏览器 rail 钮的图标高亮源）：组内任一 tab —— 含冻结的
 * 后台 / agent tab —— 已真正载入页面即为真，**与页面进行状态无关**（loading / ready /
 * error / crashed 一律算）；空白新页与整组销毁（tabs 清空）天然为假。
 * 未处于内置浏览器前台页签（面板折叠，或面板展开但停在文件/终端等其他 tab）时，
 * 该信号把图标点成 accent 色；切换到内置浏览器前台页签则由 active 的背景色接管。
 */
export function hasLoadedWebPage(state: WebViewState | undefined): boolean {
  if (!state) return false;
  return (state.tabs ?? []).some((tb) => !tb.tainted && isLoadedPageUrl(tb.url)) || (!state.tainted && isLoadedPageUrl(state.url));
}

// 切会话滚动位置复用共享 chatViewScrollCache（由 sessionMemoryLifecycle 在会话删除/对账时同步清理）。

export default function ChatView({ sessionId }: { sessionId: string }): JSX.Element {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const customAcpProfiles = useCustomAcpStore((s) => s.snapshot.profiles);
  const isCustomAcp = Boolean(meta && isCustomAcpEngine(meta.engine));
  const archived = !!meta?.archived;
  const { activity, hostSidechat } = useSessionActivityWithSidechat(sessionId);
  const persistedMessages = useChatStore((s) => s.ui[sessionId]?.messages) ?? EMPTY_MESSAGES;
  const hydrated = useChatStore((s) => s.ui[sessionId]?.hydrated === true);
  const hydrateError = useChatStore((s) => s.ui[sessionId]?.hydrateError);
  const pending = useChatStore((s) => s.pendingMessages[sessionId]) ?? EMPTY_MESSAGES;
  const creating = useChatStore((s) => s.creating);
  // 发送/主进程投递在途（用户刚发消息、引擎尚未回 starting/running 的窗口），
  // 心跳与忙碌提示统一按「启动中」处理，避免误显空闲或「执行中」。
  const dispatching = useChatStore((s) => !!(s.sending[sessionId] || s.dispatching[sessionId]));
  // 无值用模块级常量回退：选择器若每次快照都返回新的 []，会让 ChatView
  // 在任意无关 store 更新时无谓重渲染（与 Sidebar 白屏教训同类）。
  const sidechatIds = useChatStore((s) => s.sidechats[sessionId]) ?? EMPTY_IDS;
  const terms = useChatStore((s) => s.terminals[sessionId]) ?? EMPTY_TERMS;
  const planPreviewId = useChatStore((s) => s.planPreview[sessionId]);
  const pendingFilePreview = useChatStore((s) => s.pendingFilePreview[sessionId]);
  const pendingChangePreview = useChatStore((s) => s.pendingChangePreview[sessionId]);
  const openSidechat = useChatStore((s) => s.openSidechat);
  const rightPanel = useChatStore((s) => s.rightPanels[sessionId]);
  const setRightPanel = useChatStore((s) => s.setRightPanel);
  // Open in 的文件夹候选：cwd 置首（primary）+ workspace 其他根去重（同 RightDock termFolders）。
  const workspace = useChatStore((s) => s.settings?.workspaces.find((w) => w.id === meta?.workspaceId));
  const panelOpen = rightPanel?.open ?? false;
  const activeTab = rightPanel?.activeTab ?? 'files';
  // 内置浏览器状态：录制高敏报警 / 加载动态任务态 / 后台已载页面（rail 图标高亮源）
  const webView = useChatStore((s) => s.webViews[sessionId]);
  const webRecording = webView?.recording.active ?? false;
  const webLoading = webView?.status === 'loading';
  // rail 图标高亮条件 = 有页签已载入网页（判定见 hasLoadedWebPage，不管页面进行状态）；
  // 未处于内置浏览器前台页签（面板折叠，或展开在其他 tab）时保持 glow，切到内置浏览器前台则由 active 背景色接管。
  const webLoaded = hasLoadedWebPage(webView);
  const webTabFocused = panelOpen && activeTab === 'web';
  const webRailTip = useMemo(() => {
    // webLoaded 是函数结果（非别名条件），TS 收不到收窄 —— 显式判 webView 拿窄类型。
    if (!webView || !webLoaded) return t('railWeb');
    const tabsCount = webView.tabs?.length ?? 1;
    const pageTitle = webView.tainted ? '' : (webView.title || webView.url);
    return (
      <div className="flex max-w-[240px] flex-col gap-0.5 text-left">
        <div className="flex items-center gap-1.5 font-medium">
          <span>{t('railWeb')}</span>
          {webLoading && <span className="text-[11px] text-accent">· {t('railWebLoading')}</span>}
          {webView.popped && <span className="text-[11px] text-ink-faint">· {t('railWebPopped')}</span>}
          {!webLoading && !webView.popped && tabsCount > 1 && (
            <span className="text-[11px] text-ink-faint">({t('railWebTabsCount', { n: tabsCount })})</span>
          )}
        </div>
        {pageTitle && (
          <div className="truncate text-[11px] text-ink-soft">
            {pageTitle}
          </div>
        )}
      </div>
    );
  }, [webLoaded, webView, webLoading, t]);
  const sidechatOpening = useRightPanelMemoryStore((s) => !!s.sidechatOpening[sessionId]);
  // 标题内联重命名（⋯ 菜单触发）：Enter/blur 提交，Esc 取消，空标题不提交。
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  // 桌面正在查看本会话 = 该会话关联通知在源头上已消费。这里补的是「通知在
  // 会话打开之后才产生」的实时场景（打开瞬间由 sessionMarkRead 主进程处理）。
  const unreadForSession = useNotificationStore((s) => s.items.some((n) => n.sessionId === sessionId && !n.read));
  useEffect(() => {
    if (!unreadForSession) return;
    void window.cyberslots.notificationMarkReadForSession(sessionId);
  }, [sessionId, unreadForSession]);
  const [workspaceDialog, setWorkspaceDialog] = useState<{ open: boolean; view: 'add' | 'manage' } | null>(null);
  // 普通空闲会话派生隔离 worktree：确认框开关 + 打开 ⋯ 菜单时懒查预检（null = 尚未查）。
  const [migrateOpen, setMigrateOpen] = useState(false);
  const [isolatePrecheck, setIsolatePrecheck] = useState<WorktreeIsolatePrecheck | null>(null);
  const [isolateChecking, setIsolateChecking] = useState(false);
  const [deleteWarnText, setDeleteWarnText] = useState<string | null>(null);
  const isolateSessionRef = useRef(sessionId);
  isolateSessionRef.current = sessionId;
  const isolateNonceRef = useRef(0);
  const changesRefreshTick = useChatStore((s) => s.changesRefreshTick[sessionId] ?? 0);
  // 顶栏窄列档位：ResizeObserver + 12px 迟滞（纯决策见 chatHeaderLayout）。
  // useLayoutEffect 在首帧绘制前同步测宽，避免 340px 先按宽档闪一帧；
  // jsdom 下 clientWidth=0 / 无 ResizeObserver 时回落宽档，不误判紧凑。
  const headerRef = useRef<HTMLElement | null>(null);
  const [headerLayout, setHeaderLayout] = useState<ChatHeaderLayout>(DEFAULT_CHAT_HEADER_LAYOUT);
  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const update = (): void => {
      const width = el.clientWidth;
      setHeaderLayout((prev) => {
        const next = resolveChatHeaderLayout(width, prev);
        return next.compact === prev.compact &&
          next.hideSecondaryCwd === prev.hideSecondaryCwd &&
          next.hideBranchText === prev.hideBranchText &&
          next.narrowBranch === prev.narrowBranch &&
          next.cwdMaxTier === prev.cwdMaxTier
          ? prev
          : next;
      });
    };
    update();
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const messages = useMemo(
    () => (pending.length > 0 ? [...persistedMessages, ...pending] : persistedMessages),
    [persistedMessages, pending],
  );
  const isWork = meta?.chatMode === 'work';
  // 定时任务徽标：只统计绑定到本会话的任务；hover 显示数量与最近一次触发时刻。
  const cronTasks = useChatStore((s) => s.cronTasks);
  const myCrons = useMemo(() => cronTasks.filter((x) => isSessionBoundToTask(x, sessionId)), [cronTasks, sessionId]);
  const nextCronAt = useMemo(() => {
    let best: number | null = null;
    for (const task of myCrons) {
      // 归档会自动停用绑定任务；统一不把已停用任务算进「下次运行」。
      if (!task.enabled) continue;
      // 一次性任务看 onceAt（已触发自动停用的不再参与最近触发计算）；周期任务扫 cron。
      const n = task.onceAt != null ? task.onceAt : nextRunAtAny(task.crons?.length ? task.crons : [task.cron]);
      if (n != null && (best === null || n < best)) best = n;
    }
    return best;
  }, [myCrons]);
  const workspaceRoots = isWork && meta ? sessionWorkspaceRoots(meta, workspace) : [];
  const openFolders = isWork && meta ? activeFirstRoots(meta, workspace) : [];
  // 展示口径：worktree 会话的头部胶囊/Tip 显示用户侧源目录（内部检出路径
  // 是实现细节，隔离身份由分支 chip 承担）；终端等操作位仍用真实生效路径。
  const displayRoots = meta?.worktree ? workspaceRoots.map((r) => worktreeDisplayRoot(meta.worktree, r)) : workspaceRoots;
  const displayCwd = meta?.worktree ? worktreeDisplayRoot(meta.worktree, meta.cwd) : meta?.cwd;
  const workspaceLabel = displayRoots
    .map((p) => p.split(/[\\/]/).filter(Boolean).pop() ?? p)
    .join(' + ');
  const workspaceBusyReason: 'starting' | 'running' | 'awaiting' | null = meta
    ? meta.status === 'starting'
      ? 'starting'
      : meta.status === 'running'
        ? 'running'
        : meta.status === 'awaiting'
          ? 'awaiting'
          : dispatching
            ? 'starting'
            : null
    : null;
  const workspaceBusy = workspaceBusyReason !== null;
  const workspaceBusyTitle =
    workspaceBusyReason === 'starting'
      ? t('slotBusyStarting')
      : workspaceBusyReason === 'awaiting'
        ? t('slotBusyAwaiting')
        : workspaceBusyReason === 'running'
          ? t('slotBusy')
          : undefined;
  const archiveBlocked = archived ? false : activity.archiveBlocked;
  const archiveBlockedKey = sessionActionBlockedKey(meta, activity, 'archive');
  const archiveBlockedTitle = archiveBlockedKey ? t(archiveBlockedKey) : undefined;
  const deleteBlocked = activity.archiveBlocked;
  const deleteBlockedKey = sessionActionBlockedKey(meta, activity, 'delete');
  const deleteBlockedTitle = deleteBlockedKey ? t(deleteBlockedKey) : t('deleteBlockedBusy');
  // 切会话时关掉上一个会话的工作区弹窗（组件实例跨会话复用）。
  useEffect(() => {
    setWorkspaceDialog(null);
    setMigrateOpen(false);
  }, [sessionId]);

  // 切会话、会话状态/归档/worktree/目录集变化或变更清单刷新时清掉隔离预检缓存。
  const workspaceRootsKey = workspaceRoots.join('|');
  const hasWorktree = Boolean(meta?.worktree);
  useEffect(() => {
    isolateNonceRef.current += 1;
    setIsolatePrecheck(null);
    setIsolateChecking(false);
    return () => {
      isolateNonceRef.current += 1;
    };
  }, [sessionId, meta?.status, meta?.archived, hasWorktree, workspaceRootsKey, changesRefreshTick]);

  // ── 贴底跟随 + 切会话恢复 ──
  // 实现下沉到共享件 useStickToBottom（桌面唯一真源，含「输入层立即打断 + 位置归属
  // 校验 + 粘性打断复挂门禁」三道闸）—— 本组件此前那份私有实现正是「流式输出时上滑
  // 又被自动贴底」的复发点（ResizeObserver 抢在滚轮 scroll 事件之前钉底）。
  // 滚动位置保存在 onScroll 里实时进行（不在 effect 里保存——effect 在 DOM 已换成
  // 新会话内容后才执行，读到的 scrollTop/scrollHeight 是新会话的垃圾值）。
  // 冻结进入会话时刻的 restoreRatio 快照（与 useStickToBottom:501 严格同口径）：
  // 防止会话中途上滚写回 wasAtBottom=false 后翻转触发全量同步挂载风暴与 QuestionPin 落点偏移。
  // 若携带搜索高亮进入目标会话，搜索锚点窗口优先于旧比例恢复。
  const searchHighlight = useChatStore((s) => s.searchHighlight);
  const initialRestoreAnchor = useMemo(
    () =>
      useChatStore.getState().searchHighlight?.sessionId === sessionId && useChatStore.getState().searchHighlight?.messageId
        ? null
        : chatViewScrollCache.restoreAnchor(sessionId),
    [sessionId],
  );
  const hasRestoreRatio = useMemo(
    () =>
      initialRestoreAnchor == null &&
      !(useChatStore.getState().searchHighlight?.sessionId === sessionId && useChatStore.getState().searchHighlight?.messageId) &&
      chatViewScrollCache.restoreRatio(sessionId) != null,
    [sessionId, initialRestoreAnchor],
  );
  const stick = useStickToBottom(messages, sessionId, {
    restoreAnchor: () => {
      const sh = useChatStore.getState().searchHighlight;
      if (sh?.sessionId === sessionId && sh.messageId) return null;
      return chatViewScrollCache.restoreAnchor(sessionId);
    },
    restoreRatio: () => {
      const sh = useChatStore.getState().searchHighlight;
      if (sh?.sessionId === sessionId && sh.messageId) return null;
      return chatViewScrollCache.restoreRatio(sessionId);
    },
    onPersist: (el, atBottom) => chatViewScrollCache.save(sessionId, el, atBottom),
  });
  const { scrollRef } = stick;

  // 搜索高亮到达或带高亮切入会话时，在提交后 useLayoutEffect 同步打断贴底守卫，
  // 防止 useStickToBottom([resetKey]) 把 scrollTop 推入 4800px 底部占位块引发后续 rAF 补挂风暴。
  useLayoutEffect(() => {
    if (searchHighlight?.sessionId === sessionId && searchHighlight.messageId) {
      stick.interrupt();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchHighlight, sessionId]);

  // 搜索高亮定位 — searchHighlight 是一次性信号：滚动到目标消息并闪烁后
  // 必须清掉。否则信号残留 → 用户切到别的会话再切回时旧锚点重放「跳闪」，
  // 并被切会话的贴底 guard 拽回底部（表现：闪一下又跳回底部）。
  // 信号属于别的会话（用户已切走）→ 直接丢弃；
  // 目标消息未渲染（水合中）→ 退避重试（总窗口约 3s）后放弃并清信号。
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flashTimersRef = useRef(new Map<HTMLElement, ReturnType<typeof setTimeout>>());
  useEffect(
    () => () => {
      clearTimeout(settleTimerRef.current);
      for (const [node, t] of flashTimersRef.current) {
        clearTimeout(t);
        node.classList.remove('search-flash');
      }
      flashTimersRef.current.clear();
    },
    [sessionId],
  );
  useEffect(() => {
    if (!searchHighlight) return;
    if (searchHighlight.sessionId !== sessionId) {
      // 信号属于其他会话 — 丢弃，防切回时旧锚点重放。
      useChatStore.setState({ searchHighlight: null });
      return;
    }
    if (!searchHighlight.messageId) return;
    clearTimeout(settleTimerRef.current);
    settleTimerRef.current = undefined;
    const { messageId, nonce } = searchHighlight;
    const highlightStartedAt = noteSearchHighlightStart({ sessionId, messageId, nonce });
    let finished = false;
    // 提前解除切会话钉底守卫与待定比例恢复，防 200ms 定位窗口内把视图拽离搜索锚点窗口。
    stick.interrupt();
    // 水合可能分帧完成：找不到目标节点时按梯度退避重试；折叠组自动展开与水合退避各记独立预算，
    // 避免长水合耗尽延迟预算后误闪外层折叠容器。
    const delays = [200, 300, 500, 800, 1200];
    const MAX_GROUP_EXPAND_ATTEMPTS = 8;
    let attempt = 0;
    let groupExpandAttempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(messageId) : messageId;
    const tryScroll = (): void => {
      // 外层任务 Worked for 把阶段正文收进了折叠子树：先找精确非 worked/tool-group/snapshot-group 容器的 data-msg-id
      //（防止第一项即目标时误命中外层容器）；找不到时等折叠组自动打开后再落定到精确卡片。
      const root = scrollRef.current;
      const exactMatches = root?.querySelectorAll(
        `[data-msg-id="${esc}"]:not([data-worked-group]):not([data-tool-group]):not([data-snapshot-group])`,
      );
      let el = (
        exactMatches && exactMatches.length > 0 ? exactMatches[exactMatches.length - 1] : null
      ) as HTMLElement | null;
      if (!el) {
        const wrapperMatches = root?.querySelectorAll(`[data-message-ids~="${esc}"]`);
        const wrapper = (
          wrapperMatches && wrapperMatches.length > 0 ? wrapperMatches[wrapperMatches.length - 1] : null
        ) as HTMLElement | null;
        if (wrapper) {
          const isGroup =
            wrapper.hasAttribute('data-worked-group') ||
            wrapper.hasAttribute('data-tool-group') ||
            wrapper.hasAttribute('data-snapshot-group');
          if (isGroup && groupExpandAttempts < MAX_GROUP_EXPAND_ATTEMPTS) {
            groupExpandAttempts += 1;
            timer = setTimeout(tryScroll, 80);
            return;
          }
          el = wrapper;
        }
      }
      if (!el) {
        if (attempt < delays.length - 1) {
          timer = setTimeout(tryScroll, delays[++attempt]!);
        } else {
          // 超窗未找到 — 清信号避免残留。
          finished = true;
          noteSearchHighlightEnd({
            sessionId,
            messageId,
            nonce,
            startedAt: highlightStartedAt,
            outcome: 'timeout',
            attempts: attempt + 1,
            groupExpandAttempts,
          });
          useChatStore.setState({ searchHighlight: null });
        }
        return;
      }
      // 刻意离开底部并先置粘性打断（契约 856）：阻止会话切换 guard 与在途推流把视图拽回底部。
      stick.interrupt();
      const rootRect = root?.getBoundingClientRect();
      const beforeRect = el.getBoundingClientRect();
      // 跨渐进占位块的远距搜索跳定位必须瞬时落位，防止异步 smooth 滚动尚未离开 4800px 占位时
      // 清空 searchHighlight 解锁 directIo 32 项/帧前插风暴把目标推离视口。
      const farPlaceholderJump =
        Boolean(root?.querySelector('[data-progressive-placeholder]')) &&
        rootRect != null &&
        rootRect.height > 0 &&
        (beforeRect.bottom < rootRect.top - rootRect.height || beforeRect.top > rootRect.bottom + rootRect.height);
      el.scrollIntoView({ block: 'center', behavior: farPlaceholderJump ? 'instant' : 'smooth' });
      if (el.closest('[data-worked-group], [data-tool-group], [data-snapshot-group]')) {
        // 用组件级 ref 持住二段对齐定时器：下方清 searchHighlight 会立即触发本 effect cleanup，
        // 若挂在局部变量并随 cleanup clearTimeout，240ms 的折叠展开后补齐会被瞬间取消而失效。
        settleTimerRef.current = setTimeout(() => {
          settleTimerRef.current = undefined;
          if (!el?.isConnected) return;
          const afterRect = el.getBoundingClientRect();
          if (Math.abs(afterRect.top - beforeRect.top) > 16 || Math.abs(afterRect.height - beforeRect.height) > 16) {
            el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        }, 240);
      }
      const prevFlashTimer = flashTimersRef.current.get(el);
      if (prevFlashTimer) clearTimeout(prevFlashTimer);
      el.classList.add('search-flash');
      flashTimersRef.current.set(
        el,
        setTimeout(() => {
          flashTimersRef.current.delete(el);
          el.classList.remove('search-flash');
        }, 2000),
      );
      finished = true;
      noteSearchHighlightEnd({
        sessionId,
        messageId,
        nonce,
        startedAt: highlightStartedAt,
        outcome: 'located',
        attempts: attempt + 1,
        groupExpandAttempts,
      });
      useChatStore.setState({ searchHighlight: null }); // 消费即清
    };
    timer = setTimeout(tryScroll, delays[0]!);
    return () => {
      clearTimeout(timer);
      if (!finished) {
        noteSearchHighlightEnd({
          sessionId,
          messageId,
          nonce,
          startedAt: highlightStartedAt,
          outcome: 'aborted',
          attempts: attempt,
          groupExpandAttempts,
        });
      }
    };
    // stick.interrupt 每次渲染都是新闭包，但它只读 ref、无捕获状态，不入依赖安全
    // （入依赖会让 effect 每次渲染重跑、把退避重试链打断）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchHighlight, sessionId]);

  const planMsg = planPreviewId
    ? messages.find((m) => m.id === planPreviewId && m.kind === 'text')
    : undefined;
  const planText = planMsg && planMsg.kind === 'text' ? planMsg.text : undefined;

  // 当前会话可用的 tab 集合（顺序 = dock tab 栏顺序）。
  const allTabs = [
    ...(isWork ? ['files', 'changes', 'search'] : []),
    ...terms.map((tm) => `${TERM_PREFIX}${tm.id}`),
    ...sidechatIds.map((id) => `${SIDE_PREFIX}${id}`),
    ...(sidechatOpening ? [SIDE_PENDING] : []), // fork 进行中的占位 tab
    ...(planText !== undefined ? ['plan'] : []),
    'web', // 内置浏览器：所有会话可用，固定 tab（与 RightDock 一致）
  ];
  const tabsKey = allTabs.join('|');

  // Plan 模式产出计划后自动弹出 plan tab（item 8）。
  useEffect(() => {
    if (planPreviewId) {
      setRightPanel(sessionId, { activeTab: 'plan', open: true });
    }
  }, [planPreviewId, sessionId, setRightPanel]);

  // AI 正文文件 chip 点击 → 开 files tab（信号不在这清除 — 由 WorkspacePanel
  // 挂载后消费并清除，保证点击时 dock 未开也能正确落地）。
  useEffect(() => {
    if (pendingFilePreview) {
      setRightPanel(sessionId, { activeTab: 'files', open: true });
    }
  }, [pendingFilePreview, sessionId, setRightPanel]);

  // 编辑工具卡点击 → 开 changes tab（信号同上，由 WorkspacePanel 消费清除）。
  useEffect(() => {
    if (pendingChangePreview) {
      setRightPanel(sessionId, { activeTab: 'changes', open: true });
    }
  }, [pendingChangePreview, sessionId, setRightPanel]);

  // 切会话时退出重命名编辑态（组件实例跨会话复用）。
  useEffect(() => setRenaming(false), [sessionId]);

  // 切会话 / 关 tab 后校验 activeTab 合法性：失效则回退首个 tab 或收起。
  useEffect(() => {
    if (!panelOpen || allTabs.includes(activeTab)) return;
    if (allTabs.length) setRightPanel(sessionId, { activeTab: allTabs[0]! });
    else setRightPanel(sessionId, { open: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelOpen, activeTab, tabsKey, sessionId, setRightPanel]);

  // 正在查看某个 sidechat 分支 tab 时同步消账已读 / 中断标记（覆盖从 RaceView 返回等重新挂载场景）。
  const viewingSidechatId =
    panelOpen && activeTab.startsWith(SIDE_PREFIX) ? activeTab.slice(SIDE_PREFIX.length) : null;
  const viewingSidechatNeedsRead = useChatStore((s) => {
    if (!viewingSidechatId) return false;
    const branch = s.sessions.find((m) => m.id === viewingSidechatId);
    return Boolean(branch && (branch.unread || branch.interrupted));
  });
  useEffect(() => {
    if (!viewingSidechatId || !viewingSidechatNeedsRead) return;
    if (!sidechatIds.includes(viewingSidechatId)) return;
    void window.cyberslots?.sessionMarkRead?.(viewingSidechatId);
    useChatStore.setState((s) => ({
      sessions: s.sessions.map((m) =>
        m.id === viewingSidechatId ? { ...m, unread: false, interrupted: undefined } : m,
      ),
    }));
  }, [viewingSidechatId, viewingSidechatNeedsRead, sidechatIds]);

  const openTab = (tab: string): void => {
    setRightPanel(sessionId, { activeTab: tab, open: true });
  };

  /** 提交重命名：仅非空且有变化才落库（renameSession 已同步侧栏）。 */
  const commitRename = (): void => {
    setRenaming(false);
    const next = titleDraft.trim();
    if (!next || !meta || next === meta.title) return;
    void useChatStore.getState().renameSession(sessionId, next);
  };

  /** 新开终端 tab；cwd 由调用方选定（rail 默认 primary，"+"菜单可选其他根）。 */
  const addTerminalTab = (cwd: string): void =>
    openTab(`${TERM_PREFIX}${useChatStore.getState().addTerminal(sessionId, cwd)}`);

  /** 新开 sidechat 分支 tab：乐观先开占位 tab（fork/引擎唤醒在后台跑），
   *  fork 完成后原地换成真实分支面板，避免点击后干等 loading。 */
  const addSidechatTab = async (): Promise<void> => {
    const token = beginSidechatOpening(sessionId);
    openTab(SIDE_PENDING);
    try {
      const id = await openSidechat(sessionId);
      // 校验契约 762：仅当宿主仍与分支连通且右侧仍停留在 SIDE_PENDING 时才切入真实分支；
      // 若期间曾切走对话再切回，rightPanels[sessionId].activeTab 仍保留，回切后即可见。
      const st = useChatStore.getState();
      if (isSidechatRouteAlive(st.sessions, id, sessionId) && st.rightPanels[sessionId]?.activeTab === SIDE_PENDING) {
        setRightPanel(sessionId, { activeTab: `${SIDE_PREFIX}${id}` });
      }
    } finally {
      finishSidechatOpening(sessionId, token);
    }
  };

  // Ctrl+S 新建当前对话的 sidechat（主 Composer 输入框聚焦时也可用）。
  // 跳过终端（Ctrl+S 是 XOFF 流量控制）、INPUT/TEXTAREA（sidechat 输入框里
  // 无操作）与 CodeMirror 文件编辑器（Ctrl+S 是保存，CM keymap 已接管），
  // 让原处理优先。
  const addSidechatTabRef = useRef(addSidechatTab);
  addSidechatTabRef.current = addSidechatTab;
  const isCustomAcpRef = useRef(isCustomAcp);
  isCustomAcpRef.current = isCustomAcp;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || e.key.toLowerCase() !== 's') return;
      if (isCustomAcpRef.current) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.('.xterm')) return;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return;
      if (inCodeMirror(el)) return;
      e.preventDefault();
      void addSidechatTabRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /** rail 终端钮：只负责「打开/激活终端」；面板开合由顶部专用按钮负责。
   *  有终端 → 激活最近一个；没有 → 多目录 workspace 先弹菜单选目录
   *  （返回 'menu' 交给钮内下拉），单目录直接在 cwd 新开。 */
  const onRailTerminal = (): 'menu' | undefined => {
    if (terms.length) openTab(`${TERM_PREFIX}${terms[terms.length - 1]!.id}`);
    else if (openFolders.length > 1) return 'menu';
    else if (meta) addTerminalTab(meta.cwd);
    return;
  };

  /** rail sidechat 钮：有分支 → 优先切到优先级最高（awaiting/error/unread/running）分支；没有 → 新建一个分支。
   *  新建多个分支的入口在 dock tab 栏右侧的 "+"（右 dock 里 sidechatIds 派生）。 */
  const onRailSidechat = async (): Promise<void> => {
    const targetId = hostSidechat.priorityTargetId ?? sidechatIds[0];
    if (targetId) openTab(`${SIDE_PREFIX}${targetId}`);
    else await addSidechatTab();
  };

  /** 关 tab：动态 tab 同步清理台账，激活态落到邻居；没剩下则收起。 */
  const closeTab = (tab: string): void => {
    const idx = allTabs.indexOf(tab);
    const remaining = allTabs.filter((x) => x !== tab);
    if (tab === 'plan') useChatStore.getState().setPlanPreview(sessionId, undefined);
    else if (tab.startsWith(TERM_PREFIX)) useChatStore.getState().removeTerminal(sessionId, tab.slice(TERM_PREFIX.length));
    else if (tab.startsWith(SIDE_PREFIX)) void useChatStore.getState().closeSidechat(tab.slice(SIDE_PREFIX.length));
    if (activeTab === tab) {
      // plan 预览 tab 是自动弹出的（planPreview 置位即弹）：关掉它时 dock 跟随
      // 收起（与 PlanDocCard「收起预览」按钮同一先例），不落到邻居 tab 留空转面板。
      if (tab === 'plan') {
        setRightPanel(sessionId, { open: false });
        return;
      }
      const neighbor = remaining[Math.min(Math.max(idx, 0), remaining.length - 1)];
      if (neighbor) setRightPanel(sessionId, { activeTab: neighbor });
      else setRightPanel(sessionId, { open: false });
    }
  };

  // 稳定化 RightDock 回调引用：配合 memo(RightDock)，流式期 messages 变化不再拖拽右侧栏 60Hz 重渲染。
  const closeTabRef = useRef(closeTab);
  closeTabRef.current = closeTab;
  const addTerminalTabRef = useRef(addTerminalTab);
  addTerminalTabRef.current = addTerminalTab;
  const onSelectRightTab = useCallback(
    (tab: string) => setRightPanel(sessionId, { activeTab: tab }),
    [sessionId, setRightPanel],
  );
  const onCloseRightTab = useCallback((tab: string) => closeTabRef.current(tab), []);
  const onAddRightTerminal = useCallback((cwd: string) => addTerminalTabRef.current(cwd), []);
  const onAddRightSidechat = useCallback(() => {
    void addSidechatTabRef.current();
  }, []);

  // 顶部按钮：折叠/展开右侧 dock（图标 rail 本身常驻不折叠）。
  const toggleRightPanel = async (): Promise<void> => {
    if (panelOpen) {
      // 折叠时若停在 plan tab，清掉预览标记，否则上面的 effect 会立刻重新弹出。
      if (activeTab === 'plan') useChatStore.getState().setPlanPreview(sessionId, undefined);
      setRightPanel(sessionId, { open: false });
      return;
    }
    if (allTabs.length) {
      const nextTab = allTabs.includes(activeTab) ? activeTab : allTabs[0]!;
      setRightPanel(sessionId, { activeTab: nextTab, open: true });
      return;
    }
    // chat 会话且没有任何 tab → 直接开一个 sidechat 分支。
    if (meta) await addSidechatTab();
  };

  // sidechat rail 提示：禁用态要给出原因（引擎启动中 / 分支创建中），
  // 未打开 sidechat tab 时透出分支的待确认/报错/未读/运行中状态。
  const sidechatRailTip =
    meta?.status === 'starting'
      ? t('railBranchStarting')
      : sidechatOpening || creating
        ? t('sidechatPending')
        : hostSidechat.hasAwaiting
          ? t('sidechatBadgeAwaitingTip')
          : hostSidechat.hasError
            ? t('sidechatBadgeErrorTip')
            : hostSidechat.hasRunning && hostSidechat.hasUnread
              ? t('sidechatBadgeRunningAndUnreadTip')
              : hostSidechat.hasUnread
                ? t('sidechatBadgeUnreadTip')
                : hostSidechat.hasRunning
                  ? t('sidechatBadgeRunningTip')
                  : t('railBranch');
  const sidechatTabFocused = panelOpen && activeTab.startsWith(SIDE_PREFIX);
  const sidechatRailBadge = sidechatTabFocused
    ? undefined
    : hostSidechat.hasAwaiting
      ? 'warn'
      : hostSidechat.hasError
        ? 'err'
        : hostSidechat.hasUnread
          ? 'accent'
          : undefined;

  // 右侧图标 rail 快捷按钮（顺序 = 从上到下）：
  // ② 工作区（文件/变更）③ 开发环境（终端/外部打开）
  // ④ 会话分支（sidechat）⑤ AI 工具（内置浏览器）。
  // 分区之间用 RailSeparator 细线；条件组缺席时分隔线随组一起消失，不留悬挂线。
  const railButtons = (
    <>
      {/* ② 工作区：文件 / 变更 / 搜索 */}
      {isWork && (
        <>
          <RailButton
            title={t('railFiles')}
            active={panelOpen && activeTab === 'files'}
            topbarGroup="workspace-row"
            onClick={() => openTab('files')}
          >
            <FolderTree size={16} />
          </RailButton>
          <RailButton
            title={t('railChanges')}
            active={panelOpen && activeTab === 'changes'}
            onClick={() => openTab('changes')}
          >
            <FileDiff size={16} />
          </RailButton>
          <RailButton
            title={formatShortcutText(t('railSearch'))}
            active={panelOpen && activeTab === 'search'}
            onClick={() => {
              openTab('search');
              useChatStore.getState().requestSearchFocus();
            }}
          >
            <Search size={16} />
          </RailButton>
        </>
      )}
      {isWork && <RailSeparator />}

      {/* ③ 开发环境：内嵌终端 / 外部程序打开 */}
      {isWork && (
        <>
          <TermRailButton
            title={t('railTerminal')}
            active={panelOpen && activeTab.startsWith(TERM_PREFIX)}
            folders={openFolders}
            onClick={onRailTerminal}
            onPickFolder={addTerminalTab}
          />
          {/* 用外部程序打开当前工作目录（workspace 多根时菜单内选文件夹） */}
          <OpenInRail folders={openFolders} />
        </>
      )}
      {isWork && <RailSeparator />}

      {/* ④ 会话分支：sidechat（自定义 ACP 首期不支持） */}
      {meta && !isCustomAcp && (
        <RailButton
          title={sidechatRailTip}
          active={sidechatTabFocused}
          badge={sidechatRailBadge}
          orbit={hostSidechat.hasRunning && !sidechatTabFocused}
          glow={hostSidechat.hasAttentionOrUnread && !sidechatTabFocused}
          disabled={creating || sidechatOpening || meta.status === 'starting'}
          onClick={() => void onRailSidechat()}
          onHover={() => void window.cyberslots.sessionWarmUp(sessionId)} // 悬停预热父引擎，fork 免等唤醒
        >
          {sidechatOpening ? <BrandSpinner size={16} className="text-accent" /> : <MessagesSquare size={16} />}
        </RailButton>
      )}
      {meta && !isCustomAcp && <RailSeparator />}

      {/* ⑤ AI 工具：内置浏览器（网页） */}
      <RailButton
        title={webRailTip}
        ariaLabel={t('railWeb')}
        active={webTabFocused}
        badge={webRecording ? 'record' : undefined}
        orbit={webLoading}
        glow={webLoaded && !webTabFocused}
        onClick={() => openTab('web')}
      >
        <Globe size={16} />
      </RailButton>
    </>
  );

  // 会话列登记为浮层宿主（ColumnOverlay portal 目标）：dock「网页」tab 的
  // WebContentsView 恒在 HTML 之上（airspace），浮层收敛进会话列物理避开。
  // ref 回调在卸载时收到 null，自动清宿主。
  const columnHostRef = useCallback((el: HTMLDivElement | null) => {
    useOverlayHostStore.getState().setHost(el);
  }, []);
  const overlayActive = useOverlayHostStore((s) => s.activeCount > 0);

  return (
    <LayerScopeProvider scope="column">
    <div className="relative flex h-full min-w-0">
      {/* 中间列保底宽度 — 防右侧 dock 把会话流/Composer 挤成条（溢出时由 dock 一侧收缩） */}
      <div className="relative flex h-full min-w-[340px] flex-1 flex-col">
        <header ref={headerRef} className={`flex h-12 shrink-0 items-center gap-3 px-5 ${overlayActive ? 'pointer-events-none select-none' : ''}`}>
          {/* 左簇：会话身份（标题/锁/定时/菜单/cwd/worktree/dsh），可收缩让位 */}
          <div className="flex min-w-0 flex-1 items-center gap-3">
          {renaming ? (
            <input
              autoFocus
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitRename();
                else if (e.key === 'Escape') setRenaming(false);
              }}
              onBlur={commitRename}
              className="w-64 min-w-0 max-w-full rounded-md border border-line bg-bg-input px-2 py-0.5 text-sm font-medium outline-none transition focus:border-accent"
            />
          ) : (
            <span className="min-w-0 truncate text-sm font-medium">{meta?.title ?? t('sessionFallback')}</span>
          )}
          {!renaming && meta?.locked && <Lock size={13} className="shrink-0 text-ink-faint" />}
          {!renaming && myCrons.length > 0 && (
            // 定时任务徽标：只读指示本对话挂了 N 个定时任务；hover 看数量与最近触发，
            // 点击打开「查看本会话定时任务」。下移 1px 与右侧 ⋯ 菜单同款光学校正
            // （relative top-px 而非 translate-y-px：避免常驻 transform 合成层丢 LCD 抗锯齿）。
            // 图标 -translate-y-px 反向补偿：真实窗口原生分辨率截屏软质心实测（dpr=1，
            // scripts/_real-analyze.cjs）图标墨迹带 21..33 比标题 20..33 整体低 ~1px
            // （质心 +0.98），外层 translate-y-px 对图标是过头校正，回移 1px 后≈标题质心；
            // 数字不做位移：实测 num-title=-0.10 已居中（10.5px mono 数字在 items-center
            // 下天然抵消外层 +1px），动 0.5px 会被 dpr=1 栅格化吸附、1px 直接过头。
            <span className="relative top-px flex shrink-0 items-center">
              <IconButton
                onClick={() => useChatStore.getState().openCronListForSession(sessionId)}
                bare
                label={`${t('cronTitleBadge', { count: myCrons.length })}${nextCronAt ? ` · ${t('cronTitleNext', { time: new Date(nextCronAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })}` : ''}`}
                className="flex items-center gap-1 rounded-md px-1 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-accent"
              >
                <CalendarClock size={13} className="self-center -translate-y-px" />
                <span className="self-center font-mono text-[10.5px] leading-none">{myCrons.length}</span>
              </IconButton>
            </span>
          )}
          {meta && (
            // 下移 1px 光学校正：⋯ 圆点在图标几何中心 = 标题 em 盒心；
            // 拉丁小写墨迹心比 em 盒心低 ~1.6px（CJK 墨迹填满 em 盒无此偏差），
            // 下移 1px 两种文字都落在 ±1px 内（FileChip 同款校正，见品牌规范）；
            // relative top-px 而非 translate-y-px：避免常驻 transform 合成层丢 LCD 抗锯齿。
            <span className="relative top-px flex shrink-0 items-center">
              <DotMenu
                hoverReveal={false}
                align="left"
                onOpenChange={(open) => {
                  if (open) {
                    setDeleteWarnText(
                      summarizeDesktopSessionDeleteWarning(useRaceStore.getState().races, sessionId, t).warningText,
                    );
                  }
                  // 在隔离 Worktree 中继续：仅非归档、空闲的普通 work 会话每次打开菜单重查预检，
                  // 依赖自增 isolateNonceRef 丢弃迟到旧回包；失败置 null 以便重试或进弹窗处理。
                  if (!open || !meta || meta.chatMode !== 'work' || meta.worktree || archived || workspaceBusy) {
                    return;
                  }
                  const targetSessionId = sessionId;
                  const nonce = ++isolateNonceRef.current;
                  setIsolateChecking(true);
                  Promise.resolve()
                    .then(() => window.cyberslots.worktreeIsolatePrecheck({ sessionId: targetSessionId }))
                    .then((res) => {
                      if (isolateSessionRef.current !== targetSessionId || isolateNonceRef.current !== nonce) return;
                      setIsolatePrecheck(res ?? null);
                    })
                    .catch((err) => {
                      if (isolateSessionRef.current !== targetSessionId || isolateNonceRef.current !== nonce) return;
                      rlog.error('chat', 'worktreeIsolatePrecheck ipc failed', { sessionId: targetSessionId }, err);
                      setIsolatePrecheck(null);
                    })
                    .finally(() => {
                      if (isolateSessionRef.current === targetSessionId && isolateNonceRef.current === nonce) {
                        setIsolateChecking(false);
                      }
                    });
                }}
              items={[
                // === 组 1：基础配置与工作区 ===
                {
                  icon: <Pencil size={13} />,
                  label: t('renameChat'),
                  onClick: () => {
                    setTitleDraft(meta.title ?? '');
                    setRenaming(true);
                  },
                },
                ...(isWork
                  ? [
                      {
                        icon: workspaceRoots.length > 1 ? <Layers size={13} /> : <FolderPlus size={13} />,
                        label: workspaceRoots.length > 1 ? t('menuWorkspaceManage') : t('menuWorkspaceAdd'),
                        disabled: archived || workspaceBusy,
                        title: archived ? t('archivedActionDisabled') : workspaceBusyTitle,
                        onClick: () =>
                          setWorkspaceDialog({
                            open: true,
                            view: workspaceRoots.length > 1 ? 'manage' : 'add',
                          }),
                      },
                    ]
                  : []),
                // 普通空闲会话派生隔离 worktree：禁用原因与诊断由主进程预检统一下发。
                ...(isWork && !meta.worktree
                  ? [
                      {
                        icon: <GitBranch size={13} />,
                        label: t('worktreeIsolateMenu'),
                        disabled: archived || workspaceBusy || isolateChecking,
                        title: archived
                          ? t('archivedActionDisabled')
                          : workspaceBusy
                            ? workspaceBusyTitle
                            : isolateChecking
                              ? t('worktreeIsolateChecking')
                              : isolatePrecheck && !isolatePrecheck.eligible
                                ? (() => {
                                    const spec = worktreeIsolateIneligibleMessageSpec(isolatePrecheck);
                                    return t(spec.key, spec.params);
                                  })()
                                : undefined,
                        onClick: () => setMigrateOpen(true),
                      },
                    ]
                  : []),
                // === 组 2：状态、结构与生命周期 ===
                {
                  icon: meta.pinned ? <PinOff size={13} /> : <Pin size={13} />,
                  label: meta.pinned ? t('unpinChat') : t('pinChat'),
                  disabled: archived,
                  title: archived ? t('archivedActionDisabled') : undefined,
                  divider: true,
                  onClick: () => void useChatStore.getState().pinSession(sessionId, !meta.pinned),
                },
                {
                  icon: meta.locked ? <LockOpen size={13} /> : <Lock size={13} />,
                  label: meta.locked ? t('unlockChat') : t('lockChat'),
                  disabled: archived,
                  title: archived ? t('archivedActionDisabled') : undefined,
                  onClick: () => void useChatStore.getState().lockSession(sessionId, !meta.locked),
                },
                {
                  icon: <GitFork size={13} />,
                  label: t('forkChat'),
                  disabled: creating,
                  onClick: () => void useChatStore.getState().forkSession(sessionId),
                },
                {
                  icon: archived ? <ArchiveRestore size={13} /> : <Archive size={13} />,
                  label: archived ? t('unarchiveChat') : t('archiveChat'),
                  confirmLabel: archived ? undefined : t('confirmArchive'),
                  disabled: archived ? false : archiveBlocked,
                  title: archived ? undefined : archiveBlockedTitle,
                  onClick: () => runSingleSessionArchive(useChatStore.getState().archiveSession, sessionId, !archived),
                },
                {
                  icon: <Trash2 size={13} />,
                  label: t('deleteChat'),
                  confirmLabel: t('confirmDelete'),
                  danger: true,
                  closeOnConfirm: true,
                  disabled: deleteBlocked,
                  title: deleteBlocked ? deleteBlockedTitle : deleteWarnText ?? undefined,
                  onClick: () => runSingleSessionDelete(useChatStore.getState().requestDeleteSession, sessionId),
                },
                // === 组 3：定时任务自动化（自定义 ACP 首期不支持） ===
                ...(!isCustomAcp
                  ? [
                      {
                        icon: <CalendarPlus size={13} />,
                        label: t('cronStripAdd'),
                        disabled: archived,
                        title: archived ? t('archivedActionDisabled') : undefined,
                        divider: true,
                        onClick: () => useChatStore.getState().openCronForSession(sessionId),
                      },
                      {
                        icon: <ListTodo size={13} />,
                        label: t('cronViewForChat'),
                        onClick: () => useChatStore.getState().openCronListForSession(sessionId),
                      },
                    ]
                  : []),
                // === 组 4：数据导出 ===
                {
                  icon: <FileDown size={13} />,
                  label: t('exportChat'),
                  divider: true,
                  onClick: () => {
                    void window.cyberslots
                      .sessionExport(sessionId)
                      .then((r) => {
                        const text = r.canceled
                          ? null
                          : r.error
                            ? t('exportFailed', { msg: r.error })
                            : t('exportSuccess', { path: r.path ?? '' });
                        // 导出回执是瞬态操作反馈（契约 306），走 Toast 不落消息流。
                        if (text) showToast({ message: text, kind: r.error ? 'error' : 'success' });
                      })
                      .catch((err) =>
                        showToast({
                          message: t('exportFailed', { msg: err instanceof Error ? err.message : String(err) }),
                          kind: 'error',
                        }),
                      );
                  },
                },
                {
                  icon: <Bug size={13} />,
                  label: t('exportLogs'),
                  title: t('exportLogsHint'),
                  onClick: () => {
                    void window.cyberslots
                      .sessionExportLogs(sessionId)
                      .then((r) => {
                        const text = r.canceled
                          ? null
                          : r.error
                            ? t('exportFailed', { msg: r.error })
                            : t('exportLogsSuccess', { path: r.path ?? '' });
                        // 同上：瞬态回执走 Toast。
                        if (text) showToast({ message: text, kind: r.error ? 'error' : 'success' });
                      })
                      .catch((err) =>
                        showToast({
                          message: t('exportFailed', { msg: err instanceof Error ? err.message : String(err) }),
                          kind: 'error',
                        }),
                      );
                  },
                },
              ]}
              />
            </span>
          )}
          {isWork && meta && !headerLayout.hideSecondaryCwd && (
            // pt/pb 非对称光学校正（离屏墨迹实测 scripts/_badge-align.cjs）：11px mono
            // 路径文字墨迹质心比标题/图标/定时任务计数高 ~1.1px（py 对称 3px 时），
            // 改 pt4/pb2 把文字压下 1px，胶囊盒总高不变保持几何居中，全行收敛 ±0.4px 内。
            // 多目录工作区默认显示目录名集合（A + B），悬浮逐行展示完整路径与 active。
            // worktree 会话一律显示源目录（displayRoots），隔离检出路径只在分支 chip 里。
            <Tip
              content={
                <div className="space-y-1">
                  {displayRoots.map((root) => (
                    <div key={root} className={`flex items-center gap-1.5 ${root === displayCwd ? 'text-accent' : 'text-ink'}`}>
                      {root === displayCwd && <span className="size-1.5 rounded-full bg-accent" />}
                      <span className="font-mono">{root}</span>
                    </div>
                  ))}
                </div>
              }
            >
              <span
                className={`min-w-0 truncate rounded-md bg-bg-panel px-2 pb-[2px] pt-[4px] font-mono text-[11px] leading-[1.2] text-ink-soft ${
                  headerLayout.cwdMaxTier === 'sm'
                    ? 'max-w-[120px]'
                    : headerLayout.cwdMaxTier === 'md'
                      ? 'max-w-[160px]'
                      : 'max-w-64'
                }`}
              >
                {displayRoots.length > 1 ? workspaceLabel : displayCwd}
              </span>
            </Tip>
          )}
          {isWork && meta && (
            <GitBranchChip
              sessionId={sessionId}
              worktree={meta.worktree}
              hideText={headerLayout.hideBranchText}
              narrow={headerLayout.narrowBranch}
            />
          )}
          {/* dsh 模式 chip（只读）：模式是会话身份、事后不可改，且没有别的显示面 */}
          <DshModeChip meta={meta} compact={headerLayout.compact} />
          </div>
          {/* 右簇：状态与用量，固定不收缩，保证 Heartbeat 永不换行 */}
          <div className="flex shrink-0 items-center gap-3 whitespace-nowrap">
            <SessionUsageChip sessionId={sessionId} />
            <Heartbeat
              sessionId={sessionId}
              busy={meta?.status === 'running' || meta?.status === 'awaiting' || dispatching}
              awaiting={meta?.status === 'awaiting'}
              compact={headerLayout.compact}
            />
          </div>
        </header>

        {/* 宿主容器（ColumnOverlay portal 目标）：位于 header 下方，弹窗遮罩从标题栏下方起跑，保留对话标题清晰 */}
        <ConversationColumnShell surface="main">
          <div ref={columnHostRef} data-column-host="" className="relative flex min-h-0 flex-1 flex-col">
            {/* 赛马角色会话不在侧栏，落进来后靠面包屑标明归属与回路 */}
            {meta?.raceId && <RaceCrumb raceId={meta.raceId} />}

            <StreamViewport
              surface="main"
              sessionId={sessionId}
              messages={messages}
              hasRestoreRatio={hasRestoreRatio}
              restoreAnchorId={initialRestoreAnchor?.anchorId}
              stick={stick}
              showList={hydrated || messages.length > 0}
              allowTurnChanges={meta?.chatMode === 'work' && Boolean(meta?.cwd) && !meta?.sidechat && !meta?.raceId}
              emptyContent={
                <ChatStreamEmptyState
                  sessionId={sessionId}
                  hydrated={hydrated}
                  hydrateError={hydrateError}
                  status={meta?.status}
                />
              }
            />

            {(() => {
              if (!meta || !isCustomAcp || archived) return null;
              const profile = meta.customAcpEngineId
                ? customAcpProfiles.find((p) => p.id === meta.customAcpEngineId)
                : undefined;
              const name = customAcpDisplayLabel(
                meta.engine,
                meta.customAcpEngineId,
                customAcpProfiles,
                meta.customAcpEngineLabel,
              );
              let text: string | null = null;
              let canOpenSettings = false;
              if (!profile) {
                text = t('customAcpReadOnlyBannerDeleted', { name });
              } else if (!profile.enabled) {
                text = t('customAcpReadOnlyBannerDisabled', { name });
                canOpenSettings = true;
              } else if (profile.needsRebind) {
                text = t('customAcpReadOnlyBannerNeedsRebind', { name });
                canOpenSettings = true;
              } else if (
                meta.acpResumable === false &&
                Boolean(meta.engineSessionId) &&
                (meta.status === 'closed' || meta.status === 'error')
              ) {
                text = t('customAcpReadOnlyBannerNoResume');
              }
              if (!text) return null;
              return (
                <div className="mx-5 mb-2 flex items-center justify-between gap-3 rounded-xl bg-warn/10 px-3.5 py-2 text-[12px] text-warn">
                  <span className="min-w-0 flex-1 leading-snug">{text}</span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {canOpenSettings && (
                      <button
                        type="button"
                        onClick={() => useChatStore.getState().openSettings({ engine: ACP_MANIFEST.id })}
                        className="rounded-lg bg-warn/15 px-2.5 py-1 text-[11.5px] font-medium text-warn transition hover:bg-warn/25"
                      >
                        {t('settings')}
                      </button>
                    )}
                    {profile?.enabled && !profile.needsRebind && (
                      <button
                        type="button"
                        disabled={creating}
                        onClick={() => void useChatStore.getState().forkSession(sessionId)}
                        className="rounded-lg bg-bg px-2.5 py-1 text-[11.5px] font-medium text-ink transition hover:bg-bg-hover disabled:opacity-50"
                      >
                        {t('customAcpContinueNewSession')}
                      </button>
                    )}
                  </div>
                </div>
              );
            })()}
            <Composer sessionId={sessionId} hostMode={resolveComposerHostForSurface('main')} />
            {/* 列内浮层的持久 scope root：必须是 columnHost 的最后一个子节点，
                zIndex 55 高于 Composer 内 z-50 的 hover 卡，低于 window root 60。 */}
            <LayerRoot scope="column" />
          </div>
        </ConversationColumnShell>
      </div>

      {/* 右侧 dock：统一 tab 化的辅助面板（文件/变更/Agents/终端/sidechat/plan）。
          DockReveal 做宽度过渡，中间消息区随之平滑让位而非瞬移。 */}
      <DockReveal open={panelOpen && !!meta && allTabs.length > 0}>
        {meta && allTabs.length > 0 && (
          <RightDock
            sessionId={sessionId}
            meta={meta}
            activeTab={activeTab}
            terms={terms}
            sidechatIds={sidechatIds}
            pendingSidechat={sidechatOpening}
            planText={planText}
            creating={creating || sidechatOpening}
            onSelectTab={onSelectRightTab}
            onCloseTab={onCloseRightTab}
            onAddTerminal={onAddRightTerminal}
            onAddSidechat={onAddRightSidechat}
          />
        )}
      </DockReveal>

      {/* 会话级工作区管理弹窗：单项目 = 添加项目，多目录 = 管理本会话工作区 */}
      {meta && workspaceDialog && (
        <SessionWorkspaceDialog
          sessionId={sessionId}
          meta={meta}
          workspace={workspace}
          open={workspaceDialog.open}
          initialView={workspaceDialog.view}
          onClose={() => setWorkspaceDialog(null)}
        />
      )}

      {/* 普通空闲会话派生隔离 worktree 确认框 */}
      {meta && (
        <WorktreeMigrateDialog
          sessionId={sessionId}
          open={migrateOpen}
          initialPrecheck={isolatePrecheck}
          onClose={() => setMigrateOpen(false)}
        />
      )}

      {/* 右侧快捷图标 rail — 常驻不折叠；宽度统一为 w-12 (48px) 与顶部 h-12 形成 48×48 正方形槽位 */}
      <div className="flex w-12 shrink-0 flex-col items-center">
        {/* ① 顶部面板控制区：h-12 (48px) 居中 32×32 展开按钮，上下左右 4 方向均为 8px 恒定间距；
            底部分割线位于 bottom-0 (y=48px)，与左侧 RightDock tab 栏 border-b 像素级绝对齐平 */}
        <div className="relative flex h-12 w-full shrink-0 items-center justify-center">
          <RailButton
            title={panelOpen ? t('collapseRail') : t('expandRail')}
            active={panelOpen}
            onClick={() => void toggleRightPanel()}
          >
            {panelOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
          </RailButton>
          <div aria-hidden="true" className="absolute bottom-0 inset-x-0 mx-auto h-px w-5 bg-line" />
        </div>

        {/* ② 下方快捷按钮列表：pt-2 确保首个按钮距分割线同样保持 8px 间距 */}
        <div className="flex flex-col items-center gap-1 py-2">
          {railButtons}
        </div>
      </div>
    </div>
    </LayerScopeProvider>
  );
}

/** 赛马角色会话面包屑：角色会话被侧栏隐藏（赛马寄生设计），从赛马视图
 *  「↗ 打开执行会话」等入口跳进来后，靠这条横幅看清自己在哪、
 *  一键回赛马视图或回发起该赛马的宿主对话。 */
function RaceCrumb({ raceId }: { raceId: string }): JSX.Element | null {  const t = useT();
  const race = useRaceStore((s) => s.races[raceId]);
  const openRace = useRaceStore((s) => s.openRace);
  const selectSession = useChatStore((s) => s.selectSession);
  if (!race) return null;
  return (
    <div className="mx-5 mb-1 flex shrink-0 items-center gap-2 rounded-lg border border-line bg-bg-panel px-3 py-1.5 text-[12px] text-ink-soft">
      <RaceHorse size={16} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate" title={race.prompt}>
        {t('chatRaceRoleBanner', { prompt: race.prompt })}
      </span>
      <button
        onClick={() => openRace(raceId)}
        className="shrink-0 rounded-md border border-line px-2 py-0.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
      >
        {t('chatBackToRace')}
      </button>
      {race.parentSessionId && (
        <button
          onClick={() => selectSession(race.parentSessionId!)}
          className="shrink-0 rounded-md border border-line px-2 py-0.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          {t('chatBackToHost')}
        </button>
      )}
    </div>
  );
}

/**
 * Heartbeat — liveness indicator for the running turn. Network drops
 * rarely raise an error, they just go silent; this surfaces "seconds
 * since the last engine event" and escalates color when it stalls.
 */
export const Heartbeat = memo(function Heartbeat({
  sessionId,
  busy,
  awaiting,
  compact = false,
}: {
  sessionId: string;
  busy: boolean;
  awaiting?: boolean;
  /** 顶栏紧凑档：只显示圆点 + 秒数/短授权词，完整状态走 Tip 与 aria-label。 */
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  // 秒级量化订阅：Heartbeat UI 仅按秒展示，避免每 16ms 毫秒时间戳把组件拖成 60Hz 重渲染。
  const lastActivitySec = useChatStore((s) => {
    const ts = s.ui[sessionId]?.lastActivityAt;
    return ts ? Math.floor(ts / 1000) : 0;
  });
  // 本轮计时起点：store 在 空闲→忙碌 跳变时盖章（sendPromptTo / goal / 赛马
  // 回投 / dispatching / 引擎自发回合的状态兜底），turn.ended 或状态回落清除。
  // 不按消息流推算 —— 被杀回合没有 turn_end，重启续聊会把旧消息误当本轮起点。
  const turnStart = useChatStore((s) => s.ui[sessionId]?.turnStartedAt);
  const [, tick] = useState(0);

  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [busy]);

  if (!busy || !lastActivitySec) return null;
  const idleSec = Math.max(0, Math.floor(Date.now() / 1000) - lastActivitySec);
  // 状态/阈值/文案/颜色/Tip 全部由 chatHeaderLayout 的单一事实源求解，
  // 12s / 45s 不允许在组件里再写一遍。
  const view = resolveHeartbeatView({
    awaiting: !!awaiting,
    idleSec,
    turnStart,
    now: Date.now(),
    fmtElapsed: fmtTurnElapsed,
    labels: {
      working: t('hbWorking'),
      waiting: t('hbWaiting'),
      stalled: t('hbStalled'),
      awaitingPerm: t('hbAwaitingPerm'),
      awaitingPermShort: t('hbAwaitingPermShort'),
      idleSince: t('chatIdleSince', { s: idleSec }),
    },
  });

  return (
    <Tip content={view.tooltip}>
      <div
        className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
        aria-label={view.ariaLabel}
      >
        <span className={`h-1.5 w-1.5 shrink-0 translate-y-px rounded-full ${view.dotClass}`} />
        <span className={`whitespace-nowrap text-[11px] tabular-nums ${view.toneClass}`}>
          {compact ? view.compactLabel : view.normalLabel}
        </span>
      </div>
    </Tip>
  );
});

/**
 * DockReveal — 右侧 dock 的开合宽度过渡容器。grid 列宽 0fr↔1fr 连续插值，
 * 让 dock 从右缘滑入/滑出的同时，中间消息区同步平滑让位（而非瞬移回流）。
 * 收起时等过渡结束再卸载子树。
 */
export function DockReveal({ open, children }: { open: boolean; children: React.ReactNode }): JSX.Element | null {
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      // 仅在尚未展开且容器宽度已为 0 时直接卸载；收起中途极快折返（容器仍有宽）继续走过渡 + 兜底定时器。
      const curW = containerRef.current?.getBoundingClientRect().width ?? 0;
      if (!expandedRef.current && curW <= 0) {
        setExpanded(false);
        setMounted(false);
        return;
      }
      setExpanded(false);
      // 兜底防 transitionend 丢失（如系统减少动效或标签页节流）。
      const fallback = window.setTimeout(() => setMounted(false), 350);
      return () => window.clearTimeout(fallback);
    }
    setMounted(true);
    // 先以 0fr 挂载，隔帧再展开，保证过渡动画触发；同步追踪内外层 rAF 清理防快速折返卡在 1fr。
    let cancelled = false;
    let innerRaf = 0;
    const outerRaf = requestAnimationFrame(() => {
      if (cancelled) return;
      innerRaf = requestAnimationFrame(() => {
        if (!cancelled) setExpanded(true);
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(outerRaf);
      if (innerRaf) cancelAnimationFrame(innerRaf);
    };
  }, [open]);

  if (!mounted) return null;
  return (
    <div
      ref={containerRef}
      // min-w-0（非 shrink-0）：窗口不够宽时由 dock 被裁剪收缩，中间列保住保底宽度
      // justify-end：轨道右对齐，保证收合过渡中面板内容右缘焊死在右侧 rail 上，不发生脱轨向左收拢
      className="grid h-full min-h-0 min-w-0 justify-end"
      // minmax(0, …fr)：裸 1fr 的隐式最小宽度是内容宽（minmax(auto,1fr)），
      // 窄窗口下轨道拒绝收缩会把 dock 整体顶出屏外；锁死最小 0 才能
      // 落地「裁剪而非溢出」的设计（dock 贴右缘露出可用部分）。
      // 行高同样必须 minmax(0,1fr)：auto 行高按内容撑高，面板内部
      // 的 overflow-y-auto 永远等不到触发，超高内容会被外层直接裁剪。
      style={{
        gridTemplateColumns: expanded ? 'minmax(0, 1fr)' : 'minmax(0, 0fr)',
        gridTemplateRows: 'minmax(0, 1fr)',
        transition: 'grid-template-columns 280ms cubic-bezier(0.32, 0.72, 0, 1)',
      }}
      onTransitionEnd={(e) => {
        if (e.target === e.currentTarget && e.propertyName === 'grid-template-columns' && !open) setMounted(false);
      }}
    >
      {/* 右对齐 + 裁剪：收窄时 dock 保持贴右缘，呈现从右滑入/滑出。
          overflow-clip：禁止程序化滚动（xterm 聚焦/scrollIntoView 会把
          overflow-hidden 容器滚出错位，同 App 主容器的踩坑） */}
      <div className="flex min-w-0 justify-end overflow-clip">{children}</div>
    </div>
  );
}

/** 右侧图标 rail 的分组分隔线（分区之间的细横线）。 */
function RailSeparator(): JSX.Element {
  return <div aria-hidden="true" className="my-1 h-px w-5 bg-line" />;
}

export function RailButton({
  title,
  ariaLabel,
  active,
  disabled,
  onClick,
  onHover,
  badge,
  orbit,
  glow,
  topbarGroup,
  children,
}: {
  title: React.ReactNode;
  ariaLabel?: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  /** 悬停回调（如提前预热引擎）。 */
  onHover?: () => void;
  /** 角标：折叠态下的觉醒信号（面板收起时唯一可见状态指示）。
   *  录制是「正在监听」级别的高敏状态，必须在 chrome 上权威可见 ——
   *  页内条虽由 closed shadow root 保护，但恶意页面仍可移除/伪造该 host，
   *  故页内条不能作为唯一真相。sidechat 同步借 `'accent' | 'warn' | 'err'` 表达未读/待确认/报错。 */
  badge?: 'record' | 'accent' | 'warn' | 'err';
  /** 天体引力公转动效：动态任务态（如网页加载中） */
  orbit?: boolean;
  /** 后台有货态：当前未聚焦该面板（面板折叠，或展开在别的 tab）但后台有内容/状态时的信号 ——
   *  只把图标点亮成 accent 色，不给背景色（背景色是「面板已展开且当前 tab 就是它」的 active 专属）；
   *  与 orbit / badge 互不压制：不管页面进行状态，图标恒亮。 */
  glow?: boolean;
  /** 可选顶栏内容轴同组锚点（公理 A3 / 几何 lint）。 */
  topbarGroup?: string;
  children: React.ReactNode;
}): JSX.Element {
  // 视觉权重：active（展开且选中）> glow（后台有货）> 默认。
  const tone = active
    ? 'bg-accent-soft text-accent'
    : glow
      ? 'text-accent hover:bg-bg-hover'
      : 'text-ink hover:bg-bg-hover hover:text-accent';
  const badgeCls =
    badge === 'record'
      ? 'animate-pulse bg-err'
      : badge === 'warn'
        ? 'animate-pulse bg-warn'
        : badge === 'err'
          ? 'bg-err'
          : badge === 'accent'
            ? 'bg-accent'
            : null;
  const accessibleName = ariaLabel ?? (typeof title === 'string' ? title : undefined);
  return (
    <Tip content={title} side="left">
      <button
        aria-label={accessibleName}
        data-topbar-group={topbarGroup}
        disabled={disabled}
        onClick={onClick}
        onPointerEnter={onHover}
        className={`relative flex h-8 w-8 items-center justify-center rounded-lg transition disabled:opacity-40 ${tone}`}
      >
        {children}
        {orbit && <PlanetOrbit orbitRadius={12.5} starSizes={[2.2, 1.8, 1.5]} />}
        {badgeCls && (
          <span aria-hidden="true" className={`absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full ${badgeCls}`} />
        )}
      </button>
    </Tip>
  );
}

const termBasename = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/**
 * TermRailButton — rail 终端钮：onClick 返回 'menu' 时（多目录 workspace
 * 要新开终端）弹出向左菜单选工作目录，交互与下方 OpenInRail 一致
 * （fixed 定位规避 overflow 裁剪，Esc/点空处关闭）；条目样式同 RightDock
 * 「+」菜单（新终端 · 目录名 + primary 徽标）。
 */
function TermRailButton({
  title,
  active,
  folders,
  onClick,
  onPickFolder,
}: {
  title: string;
  active: boolean;
  folders: string[];
  onClick: () => 'menu' | undefined;
  onPickFolder: (cwd: string) => void;
}): JSX.Element {
  const t = useT();
  // airspace：多目录菜单向左展开可能伸进 dock「网页」原生 view 区域；
  // PopoverSurface 只在矩形真实相交时登记 popover reason（airspace 统一契约）。
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);

  useEscClose(open, () => setOpen(false));

  return (
    <div className="relative">
      <Tip content={title} side="left">
      <button
        ref={btnRef}
        data-testid="rail-terminal-btn"
        onClick={() => {
          if (open) setOpen(false);
          else if (onClick() === 'menu') setOpen(true);
        }}
        className={`flex h-8 w-8 items-center justify-center rounded-lg transition ${
          active || open ? 'bg-accent-soft text-accent' : 'text-ink hover:bg-bg-hover hover:text-accent'
        }`}
      >
        <SquareTerminal size={16} />
      </button>
      </Tip>
      <PopoverSurface
        open={open}
        anchorRef={btnRef}
        align="left-end"
        gap={6}
        z="z-20"
        backdropZ="z-10"
        animated={false}
        onDismiss={() => setOpen(false)}
        source="rail.term"
        className="max-h-[70vh] min-w-52 overflow-y-auto rounded-lg border border-line bg-bg-input py-1 shadow-lg"
      >
        {folders.map((f, i) => (
          <button
            key={f}
            title={f}
            onClick={() => {
              setOpen(false);
              onPickFolder(f);
            }}
            className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover"
          >
            <SquareTerminal size={13} className="shrink-0 text-ink-soft" />
            <span className="min-w-0 flex-1 truncate">
              {t('dockNewTerminal')} · {termBasename(f)}
            </span>
            {i === 0 && (
              <span className="shrink-0 rounded border border-line px-1 text-[9.5px] text-ink-faint">{t('primaryFolder')}</span>
            )}
          </button>
        ))}
      </PopoverSurface>
    </div>
  );
}
