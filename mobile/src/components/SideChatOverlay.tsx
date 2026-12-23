/**
 * SideChatOverlay — 分支对话全屏覆盖层（桌面 SideChatPanel 的移动端对等物）。
 *
 * - 打开：SessionPage 标题菜单「分支对话」→ 乐观挂载本层（branch=null 占位态
 *   内 BrandHero loading），sidechat.open 返回后原地填充（服务端幂等：同父
 *   已有活分支直接复用并返回）；失败层内错误卡 + 重试/返回，不弹回对话页；
 *   分支会话永不进首页列表，事件按 id 分键推送；
 * - 消息区：分支历史 = fork 时全量复制父会话 + 分支内新消息；种子历史仅作
 *   上下文，UI 只渲染 forkSeedCount 之后的新消息，向上分页也止于种子边界；
 * - 迷你 composer：textarea + 图片/文档附件 + 语音输入 + 发送/停止 + 模型/思考深度切换
 *   （无斜线/排队 —— session.enqueue 未对分支放行，busy 时发送钮变停止钮）；
 * - 返回钮只关覆盖层（分支保留，下次打开幂等复用）；删除钮 sidechat.close
 *   阅后即焚；打开期间借 session.listChanged 探活，4004 = 桌面侧已删即关层。
 *
 * 进出场：TerminalOverlay 同款 sheet-dock 动画，但状态机内置 —— requestClose
 * 只播离场，动画播完（mounted=false）才回调 onClose 让父级真正卸载。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, GitFork, CircleAlert, Image as ImageIcon, Lock, Mic, Paperclip, Square, Trash2 } from 'lucide-react';

import type { RemoteMessage, SidechatOpenResult } from '../rpc/protocol';
import {
  canPromoteMobileSidechat,
  clearMobileSidechatPromoteOpId,
  flushMobileSidechatPendingDeleted,
  handleMobileSidechatPromoteFailed,
  notifyMobileSidechatDeleted,
  resolveMobileSidechatReadOnlyHeader,
  runMobileSidechatPromote,
  useMobileSidechatPromoting,
} from './sideChatPromote';
import { RpcError } from '../rpc/client';
import { OLDER_PAGE_MAX_WITH_ANCHOR, adaptivePageLimit, client, fetchOlderPage, learnPageBytes, loadRuntime, loadTailWindow, useRemoteStore, type DraftDocument, type LocalImage } from '../store/remoteStore';
import { foldDefaults, resolveFoldProfile } from '@shared/transcriptFold';
import { getRuntimePushGen } from '../store/remoteRuntimePush';
import { DocumentDraftRow, HiddenAttachmentInput, ImageDraftRow } from './AttachmentDraftRow';
import { BackToBottom } from './BackToBottom';
import { Lightbox } from './Lightbox';
import { ApprovalCard } from './ApprovalCard';
import { Sheet } from './Sheet';
import { BrandSpinner } from './BrandSpinner';
import { BrandHero } from './BrandHero';
import { VoiceInputOverlay } from './VoiceInputOverlay';
import { useMobileSideChatBarLayout } from '../hooks/useMobileSideChatBarLayout';
import { ContextRing, ModelEffortPicker } from './SessionToolbar';
import { MobilePermissionTrigger } from './MobilePermissionTrigger';
import { QuestionPin } from './QuestionPin';
import { Ic, renderToolStandalone, useTurnTexts } from './TurnParts';
import { RenderItemNode, buildRenderItems, renderItemKey, type StreamRenderContext } from './StreamItems';
import { StreamRenderCtxContext, usePreSwitchErrorIds } from './streamContext';
import { OverlayScrollThumb } from './OverlayScrollThumb';
import { RowIconSlot } from './RowIconSlot';
import { SessionIdContext } from './sessionScope';
import { buildTurnConclusions, hasTailOpenActivityGroup, hasVisibleActivity, shouldShowWorkingTail } from '@shared/turnFold';
import { hasActiveBackgroundWork } from '@shared/toolPresentation';
import { summarizeTurnMetrics } from '@shared/usageSummary';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { MOBILE_Z_CLASS } from '../layers/zIndex';
import { useForeground } from '../hooks/useForeground';
import { useSessionApproval } from '../hooks/useSessionApproval';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { reconcilePendingUserItems, useMessageLightbox, useStableMessageKeys } from '../hooks/useMessageLightbox';
import { useLiveStreamMessages } from '../hooks/useLiveStream';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { useTurnCosts } from '../hooks/useTurnCosts';
import { useDocumentDrafts } from '../hooks/useDocumentDrafts';
import { useT, useI18nStore, translate } from '../i18n';
import { haptics } from '../services/haptics';
import { copyText } from '../services/clipboard';
import { addImageFiles, cacheUserImages, getCachedUserImages, sendTimeoutMs, triggerImagePicker } from '../services/images';
import {
  attachmentSendErrorMessage,
  attachmentTotalIssue,
  DRAFT_DOCUMENT_ACCEPT,
  documentDraftIssue,
  documentIssueText,
  draftDocumentsToPayload,
  mergeAttachmentPayload,
} from '../services/attachments';
import { imageDraftIssue, imageLimitForEngine, MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import {
  clampOlderPageToMinStart,
  commitOlderSlice,
  emptyWindow,
  findGapAnchorKey,
  hasOlderMessages,
  mergeTailWindow,
  olderPageAnchorId,
  renderItemHeadId,
  renderItemMessageIds,
  sliceMessagesAfterSeed,
  type MessageWindow,
} from '../pages/messageWindow';
import { trackOlderTask } from '../pages/session/sessionScrollHelpers';
import { useSessionSharedRefs } from '../pages/session/sessionSharedRefs';
import { useJumpLock } from '../pages/session/useJumpLock';
import { useSessionScroll } from '../pages/session/useSessionScroll';
import { PromptTextInsertButton } from './PromptTextInsertButton';

/** turnEnded/invalidate 后的三段式 refetch 节奏（同 SessionPage）。 */
const REFETCH_DELAYS = [150, 1000, 3500];
/** 尾部刷新窗口（分支消息量小，与 SessionPage 同值即可）。 */
const REFRESH_TAIL = 140;
/** 历史前插分页大小。 */
const OLDER_CHUNK = 150;
const OLDER_RACE_MAX_RETRIES = 2;
const OLDER_FAIL_COOLDOWN_MS = 900;

/** 触屏设备不拦截 Enter（虚拟键盘无 Shift，换行只能靠 Enter；同 SessionPage）。 */
const TOUCH = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
const EMPTY_MESSAGES: RemoteMessage[] = [];

export default function SideChatOverlay({
  branch,
  opening,
  onRetry,
  onClose,
  onPromoted,
  onToast,
}: {
  /** 分支 meta 投影；null = sidechat.open 在途或失败（乐观挂载占位态）。 */
  branch: SidechatOpenResult | null;
  /** sidechat.open 在途：占位态显示 BrandHero loading；false 且 branch=null 为失败态。 */
  opening: boolean;
  /** 失败态「重试」回调（父级重新发起 sidechat.open）。 */
  onRetry: () => void;
  onClose: () => void;
  /** 转正成功回调（关层并切到新建正式会话，不调 sidechat.close）。 */
  onPromoted?: (newSessionId: string) => void;
  onToast?: (msg: string) => void;
}): JSX.Element | null {
  const t = useT();
  const isZh = useI18nStore((s) => s.locale) === 'zh';
  const sessionId = branch?.id ?? '';
  /** fork 时从父会话继承的历史条数：仅作上下文，渲染与分页都止于该边界。 */
  const seed = branch?.forkSeedCount ?? 0;
  const refs = useSessionSharedRefs(sessionId);
  const {
    listRef,
    contentRef,
    jumpLockRef,
    stickToBottomRef,
    touchActiveRef,
    upwardGestureRef,
    userInterruptRef,
  } = refs;
  const toast = useCallback(
    (msg: string, opts?: { duration?: number }): void => {
      if (onToast) onToast(msg);
      else useRemoteStore.getState().showToast(msg, opts);
    },
    [onToast],
  );

  // ── 进出场状态机（内置）：离场播 sheet-dock-out 后才真正卸载。 ──
  const [open, setOpen] = useState(true);
  const openRef = useRef(open);
  openRef.current = open;
  const { mounted, leaving } = useEnterLeave(open, 220);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!mounted) onCloseRef.current();
  }, [mounted]);
  const closingRef = useRef(false);
  if (!open) closingRef.current = true;
  const ladderEpochRef = useRef(0);
  const ladderAbortsRef = useRef<Set<() => void>>(new Set());
  const cancelRefetchLadder = useCallback((): void => {
    ladderEpochRef.current += 1;
    const aborts = [...ladderAbortsRef.current];
    ladderAbortsRef.current.clear();
    for (const abort of aborts) abort();
  }, []);
  const promoting = useMobileSidechatPromoting(sessionId);
  const promotingRef = useRef(promoting);
  promotingRef.current = promoting;
  const [backRearmKey, setBackRearmKey] = useState(0);
  const requestClose = useCallback((force = false): void => {
    if (promotingRef.current && !force) return;
    closingRef.current = true;
    metaReqSeqRef.current += 1;
    metaStateEpochRef.current += 1;
    cancelRefetchLadder();
    refs.cancelJumpRef.current('hidden');
    setOpen(false);
  }, [cancelRefetchLadder, refs]);
  const handleBack = useCallback((): void => {
    if (promotingRef.current) {
      setBackRearmKey((k) => k + 1);
      return;
    }
    requestClose();
  }, [requestClose]);
  useBackIntercept(open, handleBack, { modal: 'sidechat' }, false, backRearmKey);

  // ── 数据订阅（store 天然按 id 分键，分支 id 对列表外无副作用）──
  const connState = useRemoteStore((s) => s.connState);
  const dispatching = useRemoteStore((s) => !!s.dispatching[sessionId]);
  const invalidated = useRemoteStore((s) => s.messagesInvalidated[sessionId] ?? 0);
  const runtime = useRemoteStore((s) => s.runtimeBySession[sessionId]);
  const setRuntime = useRemoteStore((s) => s.setRuntime);

  /** 已加载消息窗口（全局下标标定；种子历史可能部分在窗内，渲染时切片）。 */
  const [msgWindow, setMsgWindow] = useState<MessageWindow>(() => emptyWindow(sessionId));
  refs.windowRef.current = msgWindow;
  const activeWindow = msgWindow.sessionId === sessionId ? msgWindow : null;
  const messages = activeWindow ? activeWindow.items : EMPTY_MESSAGES;
  /** 首次尾部拉取完成：区分「加载中」与「空分支」。 */
  const [tailLoaded, setTailLoaded] = useState(false);
  const effectiveTailLoaded = tailLoaded && activeWindow != null;
  const [loadingOlder, setLoadingOlder] = useState(false);
  const clearOlderRetry = useCallback((): void => {
    refs.olderRetryCooldownUntilRef.current = 0;
    refs.olderFailStreakRef.current = 0;
  }, [refs]);
  const commitWindow = useCallback(
    (next: MessageWindow): void => {
      if (refs.windowRef.current === next) return;
      refs.windowRef.current = next;
      setMsgWindow(next);
    },
    [refs],
  );
  const enqueueWindowUpdate = useCallback(
    (mutate: (cur: MessageWindow) => MessageWindow | null): Promise<boolean> => {
      const run = async (): Promise<boolean> => {
        if (!mountedRef.current || closingRef.current) return false;
        const cur = refs.windowRef.current;
        const next = mutate(cur);
        if (!next || next === cur) return false;
        commitWindow(next);
        return true;
      };
      const p = refs.windowMergeChainRef.current.then(run, run);
      refs.windowMergeChainRef.current = p.then(
        () => undefined,
        () => undefined,
      );
      return p;
    },
    [commitWindow, refs],
  );
  /** 乐观回显：发送成功即上屏，refetch 拉到同 id / 同文本后撤下。 */
  const [pending, setPending] = useState<RemoteMessage[]>([]);
  const pendingRef = useRef<RemoteMessage[]>([]);
  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);
  const [sending, setSending] = useState(false);
  const onPromotedRef = useRef(onPromoted);
  onPromotedRef.current = onPromoted;
  /** 分支回合在跑：发送成功置位，session.turnEnded 复位；打开即进行中的回合
   *  取 sidechat.open 返回的 meta 状态兜底（乐观挂载时初始为 null，结果到达
   *  后由下方 [branch] 同步 effect 补判，见注释）。 */
  const [running, setRunning] = useState(
    () => branch?.status === 'starting' || branch?.status === 'running' || branch?.status === 'awaiting',
  );
  const [starting, setStarting] = useState(() => branch?.status === 'starting');
  const startingRef = useRef(branch?.status === 'starting');
  const metaReqSeqRef = useRef(0);
  const metaStateEpochRef = useRef(0);
  const endedTurnIdsRef = useRef<Set<number>>(new Set());
  const mountedRef = useRef(true);
  const notFoundHandledRef = useRef(false);
  const pendingDeletedRef = useRef(false);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  useEffect(() => {
    mountedRef.current = true;
    closingRef.current = !openRef.current;
    return () => {
      mountedRef.current = false;
      refs.sessionGenRef.current += 1;
      cancelRefetchLadder();
      metaReqSeqRef.current += 1;
      metaStateEpochRef.current += 1;
    };
  }, [cancelRefetchLadder, refs]);
  const isOpAlive = useCallback(
    (targetSessionId: string, opGen: number): boolean =>
      mountedRef.current &&
      !closingRef.current &&
      Boolean(targetSessionId) &&
      activeSessionRef.current === targetSessionId &&
      opGen === refs.sessionGenRef.current,
    [refs],
  );
  const setStartingState = useCallback((v: boolean): void => {
    startingRef.current = v;
    setStarting(v);
  }, []);
  const applyMetaStatus = useCallback(
    (status: string | undefined): void => {
      if (!status) return;
      setRunning(status === 'starting' || status === 'running' || status === 'awaiting');
      setStartingState(status === 'starting');
      if (status === 'starting' || status === 'running' || status === 'awaiting') {
        endedTurnIdsRef.current.clear();
      }
    },
    [setStartingState],
  );
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const deleteGuardRefs = useMemo(
    () => ({
      notFoundHandledRef,
      pendingDeletedRef,
      promotingRef,
      closingRef,
      toastRef,
      requestCloseRef,
      deletedText: () => translate('sidechatDeleted'),
    }),
    [],
  );
  const notifyBranchDeleted = useCallback((): void => {
    notifyMobileSidechatDeleted(deleteGuardRefs);
  }, [deleteGuardRefs]);
  useEffect(() => {
    flushMobileSidechatPendingDeleted(deleteGuardRefs, promoting);
  }, [deleteGuardRefs, promoting]);
  const pollMetaStatus = useCallback(
    (
      targetSessionId: string,
      opts?: { readonly isStale?: () => boolean; readonly onNotFound?: () => void },
    ): void => {
      const reqSeq = ++metaReqSeqRef.current;
      const epochAtStart = metaStateEpochRef.current;
      void client
        .call<{ status?: string }>('session.getMeta', { sessionId: targetSessionId }, 10_000)
        .then((meta) => {
          if (
            opts?.isStale?.() ||
            reqSeq !== metaReqSeqRef.current ||
            epochAtStart !== metaStateEpochRef.current
          ) {
            return;
          }
          applyMetaStatus(meta?.status);
        })
        .catch((err: unknown) => {
          if (
            opts?.isStale?.() ||
            reqSeq !== metaReqSeqRef.current ||
            epochAtStart !== metaStateEpochRef.current
          ) {
            return;
          }
          if (err instanceof RpcError && err.code === 4004) {
            (opts?.onNotFound ?? notifyBranchDeleted)();
          }
        });
    },
    [applyMetaStatus, notifyBranchDeleted],
  );
  const [stopping, setStopping] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [readOnlyTipOpen, setReadOnlyTipOpen] = useState(false);
  const [input, setInput] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const adjustInputHeight = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const prevScrollTop = el.scrollTop;
    el.style.height = 'auto';
    const nextHeight = Math.min(82, Math.max(52, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
    if (prevScrollTop > 0) {
      el.scrollTop = prevScrollTop;
    }
  }, []);
  useLayoutEffect(() => {
    adjustInputHeight();
  }, [input, adjustInputHeight]);
  useEffect(() => {
    window.addEventListener('resize', adjustInputHeight);
    return () => window.removeEventListener('resize', adjustInputHeight);
  }, [adjustInputHeight]);
  const settings = useRemoteStore((s) => s.settings);
  // ── STT 语音识别状态机（共享 hook：与 SessionPage 同一套收尾冲刷/防丢字逻辑）──
  const {
    sttActive,
    sttReady,
    sttVolume,
    sttLiveText,
    toggleVoiceInput,
    stopVoiceInput,
    completeVoiceFinish,
    recordSelection,
    isVoiceBusy,
  } = useVoiceInput({
    sessionId,
    // 分支输入框是本地 state：长驻回调读最新渲染值，结算写回 setInput。
    getBaseText: () => input,
    commitText: (_ownerSessionId, next, cursor) => {
      setInput(next);
      const targetEl = inputRef.current;
      if (targetEl) {
        requestAnimationFrame(() => {
          try {
            targetEl.setSelectionRange(cursor, cursor);
          } catch {
            // ignore
          }
        });
      }
    },
    getSelection: () => {
      const el = inputRef.current;
      return el ? { start: el.selectionStart, end: el.selectionEnd } : null;
    },
    onError: (message) => {
      toast(message || translate('sttError'));
    },
  });
  // 图片附件草稿按分支 id 存 store（切出/重开覆盖层不丢；同 SessionPage 机制）。
  const draftImages = useRemoteStore((s) => s.draftImages[sessionId]);
  const setDraftImages = useRemoteStore((s) => s.setDraftImages);
  const images = draftImages ?? [];
  // 文档草稿走共享 hook（状态/选择器/读取/发送前判据收口，SideChat 只做接线；传入分支引擎以对齐图片张数配额）。
  const { docs, setDocs, docInputRef, pickDocuments, addFiles, removeDocument, ensureDocsSendable } =
    useDocumentDrafts(sessionId, toast, branch?.engine);
  /** 分支会话引擎的图片张数额度（omp=5，其余=10；与主会话同一真源）。 */
  const imageLimit = imageLimitForEngine(branch?.engine);
  const setImages = useCallback(
    (update: Parameters<typeof setDraftImages>[1]): void => {
      setDraftImages(sessionId, update);
    },
    [sessionId, setDraftImages],
  );
  /** 乐观气泡的本机图片预览（object URL，按 messageId 键控，同 SessionPage）。 */
  const [previews, setPreviews] = useState<Record<string, string[]>>({});
  /** 历史用户消息图片 data URL（session.getUserImages 拉取，按 messageId 缓存）。 */
  const [userImages, setUserImages] = useState<Record<string, string[]>>(() => getCachedUserImages(sessionId) ?? {});
  const userImageFetchingRef = useRef<Set<string>>(new Set());
  const userImageMissedRef = useRef<Set<string>>(new Set());
  /** 输入框缩略图点击后的全屏预览索引（多图共用灯箱可左右滑动切换；index=null 即关闭）。 */
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const { openLightbox, closeLightbox, lightboxProps } = useMessageLightbox(
    open && branch ? sessionId : null,
  );
  const { noteIdAlias, resolveReactKey } = useStableMessageKeys(sessionId);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const busy = sending || running || dispatching;
  // 语音输入进行中优先把系统返回键用于停止录音，而不是关闭 Sidechat。
  useBackIntercept(sttActive, stopVoiceInput, { modal: 'voice-input' });
  // 删除确认弹层打开时，系统返回键先关确认层。
  useBackIntercept(showDeleteConfirm, () => setShowDeleteConfirm(false), { modal: 'sidechat-delete-confirm' });
  // ── 审批/提问应答卡（与 SessionPage 共用 useSessionApproval）：SideChat 对 none 隔离组引擎
  //    （claude/dsh/omp）仍可能触发工具审批，不能像旧实现那样把记录行直接藏掉。 ──
  const {
    currentApproval,
    showApproval,
    setShowApproval,
    openApprovalFor,
    respondApproval,
  } = useSessionApproval(sessionId, {
    messages,
    onToast: toast,
  });
  useBackIntercept(showApproval && !!currentApproval, () => setShowApproval(false), { modal: 'approval' });

  // ── 挂载：清该分支 id 的 stream/dispatching 残留（上次打开期间的回合收尾推送
  //    可能在后台/断线窗口丢失，只清这一个 id），再拉尾部窗口 + runtime。
  //    sessionId 空串 = 乐观占位态（branch 未回），不发任何 RPC；结果到达后
  //    sessionId 变化触发本 effect 重跑走正常拉取。 ──
  useEffect(() => {
    closingRef.current = !openRef.current;
    if (closingRef.current) return;
    setPending((prev) => (prev.length === 0 ? prev : []));
    setPreviews((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    userImageFetchingRef.current.clear();
    userImageMissedRef.current.clear();
    const cachedUserImgs = sessionId ? getCachedUserImages(sessionId) : undefined;
    setUserImages((prev) => {
      if (cachedUserImgs) return cachedUserImgs;
      return Object.keys(prev).length === 0 ? prev : {};
    });
    setStopping(false);
    setPreviewIndex(null);
    closeLightbox();
    if (!sessionId) {
      refs.sessionGenRef.current += 1;
      refs.cancelJumpRef.current('session-switch');
      refs.jumpCallbacksRef.current.clearAllJumpFlash();
      refs.scrollCallbacksRef.current.resetOnSwitch();
      refs.tailLoadedRef.current = false;
      setTailLoaded(false);
      refs.loadingOlderRef.current = false;
      setLoadingOlder(false);
      setSending(false);
      refs.gapAnchorKeyRef.current = null;
      if (refs.windowRef.current.sessionId !== '' || refs.windowRef.current.items.length > 0 || refs.windowRef.current.total !== 0) {
        commitWindow(emptyWindow(''));
      }
      clearOlderRetry();
      return;
    }
    // 占位态→结果到达（sessionId '' → 真实 id）：msgWindow 以空串挂载，合并
    // 函数保序沿用旧 window.sessionId，必须先重挂新 id 的空窗口再拉取，否则
    // loadOlder 的 `snap.sessionId !== sessionId` 守卫会永久拦掉向上分页。
    const opGen = ++refs.sessionGenRef.current;
    refs.cancelJumpRef.current('session-switch');
    refs.jumpCallbacksRef.current.clearAllJumpFlash();
    refs.scrollCallbacksRef.current.resetOnSwitch();
    refs.tailLoadedRef.current = false;
    setTailLoaded(false);
    refs.loadingOlderRef.current = false;
    setLoadingOlder(false);
    setSending(false);
    refs.gapAnchorKeyRef.current = null;
    commitWindow(emptyWindow(sessionId));
    clearOlderRetry();
    const st = useRemoteStore.getState();
    const d = { ...st.dispatching };
    const s = { ...st.streamBySession };
    const th = { ...st.thinkingBySession };
    delete d[sessionId];
    delete s[sessionId];
    delete th[sessionId];
    useRemoteStore.setState({ dispatching: d, streamBySession: s, thinkingBySession: th });
    let alive = true;
    notFoundHandledRef.current = false;
    pendingDeletedRef.current = false;
    endedTurnIdsRef.current.clear();
    metaReqSeqRef.current += 1;
    metaStateEpochRef.current += 1;
    void loadTailWindow(sessionId, REFRESH_TAIL)
      .then(async (r) => {
        if (!alive || !isOpAlive(sessionId, opGen)) return;
        const curSt = useRemoteStore.getState();
        if (r.stream) curSt.seedStreamSnapshot?.(sessionId, r.stream, { snapFloor: true });
        curSt.reconcileThinkingSnapshot?.(sessionId, r.thinking, r.items, { snapFloor: true });
        await enqueueWindowUpdate((cur) =>
          alive && isOpAlive(sessionId, opGen) && cur.sessionId === sessionId ? mergeTailWindow(cur, r.total, r.items) : null,
        );
        if (!alive || !isOpAlive(sessionId, opGen)) return;
        refs.tailLoadedRef.current = true;
        setTailLoaded(true);
      })
      .catch(() => undefined);
    const expectedPushGen = getRuntimePushGen(sessionId);
    void loadRuntime(sessionId)
      .then((v) => {
        if (alive && isOpAlive(sessionId, opGen)) setRuntime(sessionId, v, { expectedPushGen });
      })
      .catch(() => undefined);
    pollMetaStatus(sessionId, { isStale: () => !alive || !isOpAlive(sessionId, opGen), onNotFound: notifyBranchDeleted });
    return () => {
      alive = false;
      cancelRefetchLadder();
      metaReqSeqRef.current += 1;
      metaStateEpochRef.current += 1;
    };
  }, [sessionId, setRuntime, pollMetaStatus, notifyBranchDeleted, refs, commitWindow, enqueueWindowUpdate, clearOlderRetry, cancelRefetchLadder, isOpAlive]);

  // ── 乐观挂载补判：running 的 useState 兜底只在挂载时跑一次，而乐观流程挂载时
  //    branch 还是 null —— 结果到达（引用变化 null→result）时按 meta 状态补一次
  //    「打开即进行中」判定。branch 引用一次打开周期内只变一次，不会覆盖后续
  //    发送/turnEnded 维护的进行态。 ──
  useEffect(() => {
    if (!branch || closingRef.current) return;
    setRunning(branch.status === 'starting' || branch.status === 'running' || branch.status === 'awaiting');
    setStartingState(branch.status === 'starting');
  }, [branch, setStartingState]);

  /** 尾部刷新（invalidate/发送对账/回前台共用）：合并保留已前插历史，顺带对账乐观气泡。 */
  const refetch = useCallback(
    async (expectId?: string, opts?: { snapFloor?: boolean }): Promise<boolean> => {
      const targetSessionId = sessionId;
      const opGen = refs.sessionGenRef.current;
      if (!isOpAlive(targetSessionId, opGen)) return false;
      try {
        const r = await loadTailWindow(targetSessionId, REFRESH_TAIL);
        if (!isOpAlive(targetSessionId, opGen)) return false;
        const curSt = useRemoteStore.getState();
        const seedOpts = opts?.snapFloor ? { snapFloor: true } : undefined;
        if (r.stream) curSt.seedStreamSnapshot?.(targetSessionId, r.stream, seedOpts);
        curSt.reconcileThinkingSnapshot?.(targetSessionId, r.thinking, r.items, seedOpts);
        await enqueueWindowUpdate((cur) =>
          isOpAlive(targetSessionId, opGen) && cur.sessionId === targetSessionId
            ? mergeTailWindow(cur, r.total, r.items)
            : null,
        );
        if (!isOpAlive(targetSessionId, opGen)) return false;
        refs.tailLoadedRef.current = true;
        setTailLoaded(true);
        if (expectId && r.items.some((m) => m.id === expectId)) {
          setPending((p) => p.filter((x) => x.id !== expectId));
          return true;
        }
        // 兜底：按文本+时间窗对账，防止双气泡；同步迁移 previews 与 React key 别名。
        reconcilePendingUserItems(pendingRef.current, r.items, setPending, setPreviews, noteIdAlias);
        return expectId == null;
      } catch {
        return false;
      }
    },
    [sessionId, enqueueWindowUpdate, refs, isOpAlive, noteIdAlias],
  );
  refs.refetchRef.current = refetch;

  // 三段式：invalidate 计数变化 → 150/1000/3500ms 各试一次（同 SessionPage）。
  useEffect(() => {
    if (invalidated === 0 || closingRef.current) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const run = async (): Promise<void> => {
      for (const delay of REFETCH_DELAYS) {
        await new Promise<void>((r) => {
          timer = setTimeout(() => {
            timer = null;
            r();
          }, delay);
        });
        if (!alive || !mountedRef.current || closingRef.current) return;
        if (await refetch()) return;
      }
    };
    void run();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      timer = null;
      metaReqSeqRef.current += 1;
      metaStateEpochRef.current += 1;
    };
  }, [invalidated, refetch]);

  // 回前台与断线重连对账：锁屏/隐藏期间流式增量被跳过且 turnEnded 可能丢失，
  // 恢复后立即补拉尾窗（snapFloor 越过历史前缀）、runtime 与最新运行态。
  const syncSidechatState = useCallback((): void => {
    if (!isOpAlive(sessionId, refs.sessionGenRef.current)) return;
    const targetSessionId = sessionId;
    const opGen = refs.sessionGenRef.current;
    const isStaleSync = (): boolean => !isOpAlive(targetSessionId, opGen);
    void refetch(undefined, { snapFloor: true });
    const expectedPushGen = getRuntimePushGen(targetSessionId);
    void loadRuntime(targetSessionId)
      .then((v) => {
        if (!isStaleSync()) setRuntime(targetSessionId, v, { expectedPushGen });
      })
      .catch(() => undefined);
    pollMetaStatus(targetSessionId, {
      isStale: isStaleSync,
      onNotFound: notifyBranchDeleted,
    });
  }, [sessionId, refs, isOpAlive, refetch, setRuntime, pollMetaStatus, notifyBranchDeleted]);

  useForeground(() => {
    if (useRemoteStore.getState().connState === 'ready') syncSidechatState();
  });

  const prevConnStateRef = useRef(connState);
  useEffect(() => {
    const wasReady = prevConnStateRef.current === 'ready';
    prevConnStateRef.current = connState;
    if (!wasReady && connState === 'ready' && sessionId && tailLoaded) {
      syncSidechatState();
    }
  }, [connState, sessionId, tailLoaded, syncSidechatState]);

  // ── 事件：turnEnded 复位进行态；listChanged 探活（分支被桌面删/重启孤儿清理
  //    时 getMeta 4004 → toast + 关层）。占位态（sessionId 空串）不订阅。 ──
  useEffect(() => {
    if (!sessionId || closingRef.current) return;
    let cancelled = false;
    const opGen = refs.sessionGenRef.current;
    const isEventStale = (): boolean => cancelled || !isOpAlive(sessionId, opGen);
    const off = client.onEvent((method, params) => {
      if (isEventStale()) return;
      const p = (params ?? {}) as { sessionId?: string; ended?: boolean; turnId?: unknown; acting?: unknown };
      if (method === 'session.turnEnded') {
        if (p.sessionId !== sessionId) return;
        if (typeof p.turnId === 'number' && Number.isFinite(p.turnId)) {
          endedTurnIdsRef.current.add(p.turnId);
          if (endedTurnIdsRef.current.size > 32) {
            const oldest = endedTurnIdsRef.current.values().next().value;
            if (oldest !== undefined) endedTurnIdsRef.current.delete(oldest);
          }
        }
        metaStateEpochRef.current += 1;
        metaReqSeqRef.current += 1;
        setRunning(false);
        setStartingState(false);
        setSending(false);
        return;
      }
      if (method === 'session.toolActivity' && p.acting !== false) {
        if (p.sessionId !== sessionId) return;
        if (typeof p.turnId === 'number' && endedTurnIdsRef.current.has(p.turnId)) {
          return;
        }
        // toolActivity 协议不带 turnId，仅在主动发起（starting）阶段作为首帧信号拉起 running，
        // 避免 turnEnded 之后迟到的 toolActivity / 残留尾帧在无 turnId 可校验时误重燃进行态。
        if (!startingRef.current && typeof p.turnId !== 'number') return;
        metaStateEpochRef.current += 1;
        metaReqSeqRef.current += 1;
        setRunning(true);
        setStartingState(false);
        return;
      }
      if (
        method === 'session.stream' ||
        (method === 'session.thinking' && p.ended !== true)
      ) {
        if (p.sessionId !== sessionId) return;
        if (typeof p.turnId === 'number' && endedTurnIdsRef.current.has(p.turnId)) {
          return;
        }
        metaStateEpochRef.current += 1;
        metaReqSeqRef.current += 1;
        setRunning(true);
        setStartingState(false);
        return;
      }
      if (method === 'session.runtime' && p.sessionId === sessionId && startingRef.current) {
        pollMetaStatus(sessionId, { isStale: isEventStale, onNotFound: notifyBranchDeleted });
        return;
      }
      if (method === 'session.listChanged') {
        pollMetaStatus(sessionId, {
          isStale: isEventStale,
          onNotFound: notifyBranchDeleted,
        });
      }
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [sessionId, setStartingState, pollMetaStatus, notifyBranchDeleted, isOpAlive, refs]);

  /** 向上翻页：有窗口内部缺口先回填，否则补窗口紧上方一页（不下探种子历史）。 */
  const loadOlder = useCallback(
    (opts: { auto?: boolean; manual?: boolean; trigger?: 'scroll' | 'program' } = {}): Promise<void> => {
      const opGen = refs.sessionGenRef.current;
      if (!isOpAlive(sessionId, opGen)) return Promise.resolve();
      const manual = opts.manual === true;
      if (manual) clearOlderRetry();
      return trackOlderTask(
        refs.olderInFlightRef,
        (async () => {
          const initialSnap = refs.windowRef.current;
          if (
            !isOpAlive(sessionId, opGen) ||
            refs.loadingOlderRef.current ||
            initialSnap.sessionId !== sessionId ||
            !hasOlderMessages(initialSnap, seed)
          ) {
            return;
          }
          if (opts.trigger === 'scroll' && !manual) {
            if (refs.jumpLockRef.current.active) return;
            if (performance.now() < refs.olderRetryCooldownUntilRef.current) return;
          }
          refs.loadingOlderRef.current = true;
          setLoadingOlder(true);
          let failed = false;
          let loadedAny = false;
          try {
            for (let raceAttempt = 0; raceAttempt <= OLDER_RACE_MAX_RETRIES; raceAttempt++) {
              const snap = refs.windowRef.current;
              if (!isOpAlive(sessionId, opGen) || snap.sessionId !== sessionId || !hasOlderMessages(snap, seed)) {
                break;
              }
              const gap = snap.gap != null && snap.gap.end > seed ? snap.gap : undefined;
              // 页长上限按「有锚点」压：锚点那条要与页数据同请求取回，占一个位置（见 OLDER_PAGE_MAX_WITH_ANCHOR）。
              const chunk = Math.min(adaptivePageLimit(sessionId, OLDER_CHUNK), OLDER_PAGE_MAX_WITH_ANCHOR);
              const fetchStart = gap ? Math.max(seed, gap.start, gap.end - chunk) : Math.max(seed, snap.start - chunk);
              const limit = gap ? gap.end - fetchStart : snap.start - fetchStart;
              if (limit <= 0) break;
              const anchorId = olderPageAnchorId(snap);
              const rawPage = await fetchOlderPage(sessionId, fetchStart, limit, anchorId, snap.total);
              if (!isOpAlive(sessionId, opGen)) return;
              if (rawPage?.anchorMissing) {
                const resynced = await refetch();
                if (!isOpAlive(sessionId, opGen)) return;
                if (resynced) {
                  loadedAny = true;
                  if (raceAttempt < OLDER_RACE_MAX_RETRIES && hasOlderMessages(refs.windowRef.current, seed)) continue;
                  break;
                }
                failed = true;
                break;
              }
              // 锚点对不上 / 短页 / 无锚点时的 total 不符：丢弃本批并进入冷却。
              if (!rawPage) {
                failed = true;
                break;
              }
              const page = clampOlderPageToMinStart(rawPage, seed);
              if (page.items.length > 0) learnPageBytes(sessionId, page.items.length, page.items);
              const ok = await refs.scrollCallbacksRef.current.waitForScrollIdleBeforePrepend(
                opGen,
                snap,
                fetchStart,
                page.items,
                page.start,
              );
              if (!ok) {
                if (!isOpAlive(sessionId, opGen) || refs.windowRef.current.sessionId !== sessionId) return;
                if (raceAttempt < OLDER_RACE_MAX_RETRIES && hasOlderMessages(refs.windowRef.current, seed)) continue;
                failed = true;
                break;
              }
              if (!isOpAlive(sessionId, opGen)) return;
              const commit = await commitOlderSlice({
                enqueueWindowUpdate,
                snap,
                fetchStart,
                items: page.items,
                pageTotal: page.total,
                resolvedStart: page.start,
                minStart: seed,
                sessionId,
                beforeApply: () => {
                  refs.scrollCallbacksRef.current.capturePrependAnchor(gap ? refs.gapAnchorKeyRef.current : null, !!gap);
                  refs.windowCommitPinRef.current = refs.scrollCallbacksRef.current.shouldPinWindowCommit();
                },
              });
              if (!isOpAlive(sessionId, opGen)) return;
              if (commit.outcome === 'applied' || commit.outcome === 'satisfied') {
                clearOlderRetry();
                loadedAny = true;
                break;
              }
              if (raceAttempt < OLDER_RACE_MAX_RETRIES && hasOlderMessages(refs.windowRef.current, seed)) continue;
              failed = true;
              break;
            }
          } catch {
            failed = true; /* 静默：滚到顶/点击可再触发 */
          } finally {
            if (isOpAlive(sessionId, opGen)) {
              if (failed && !loadedAny) {
                refs.olderFailStreakRef.current += 1;
                refs.olderRetryCooldownUntilRef.current =
                  performance.now() +
                  Math.min(8_000, OLDER_FAIL_COOLDOWN_MS * Math.pow(2, Math.min(3, refs.olderFailStreakRef.current - 1)));
              }
              refs.loadingOlderRef.current = false;
              setLoadingOlder(false);
            }
          }
        })(),
      );
    },
    [sessionId, seed, refetch, enqueueWindowUpdate, refs, clearOlderRetry, isOpAlive],
  );

  // ── 发送 / 停止（迷你 doSend：图片走 session.send attachments；4009 busy 只提示不转队列）──
  /** 发送后的对账阶梯：拉到 messageId 即停（乐观气泡被真实消息顶替）。 */
  const refetchLadder = useCallback(
    async (expectId: string): Promise<void> => {
      const targetSessionId = activeSessionRef.current;
      const opGen = refs.sessionGenRef.current;
      const ladderEpoch = ladderEpochRef.current;
      for (const delay of [600, 1500, 3000, 6000, 10_000]) {
        const proceeded = await new Promise<boolean>((resolve) => {
          let settled = false;
          const finish = (ok: boolean): void => {
            if (settled) return;
            settled = true;
            ladderAbortsRef.current.delete(abort);
            resolve(ok);
          };
          const timer = setTimeout(() => finish(true), delay);
          const abort = (): void => {
            clearTimeout(timer);
            finish(false);
          };
          ladderAbortsRef.current.add(abort);
        });
        if (!proceeded || ladderEpoch !== ladderEpochRef.current || !isOpAlive(targetSessionId, opGen)) {
          return;
        }
        if (await refetch(expectId)) return;
        if (ladderEpoch !== ladderEpochRef.current || !isOpAlive(targetSessionId, opGen)) {
          return;
        }
      }
    },
    [refetch, refs, isOpAlive],
  );

  const doSend = async (text: string, imgs?: LocalImage[], docDrafts?: DraftDocument[]): Promise<void> => {
    // 发送前统一判据：不可发送时不撤草稿、不创建乐观气泡。
    const draftIssue = imageDraftIssue(imgs ?? [], branch?.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (draftIssue) {
      if (draftIssue === 'processing') toast(isZh ? '图片处理中，请稍候' : 'Processing images…');
      else if (draftIssue === 'count') toast(isZh ? `最多 ${imageLimitForEngine(branch?.engine)} 张` : `Max ${imageLimitForEngine(branch?.engine)}`);
      else toast(isZh ? '图片总体积过大，请移除部分图片或分两条发送' : 'Images are too large — remove some or split into two messages');
      return;
    }
    const docIssue = documentDraftIssue(docDrafts ?? []);
    if (docIssue) {
      toast(documentIssueText(docIssue));
      return;
    }
    // nonce 一次一换：连续发送同文本不命中服务端 120s 去重（同 SessionPage）。
    const nonce = crypto.randomUUID();
    setSending(true);
    const localId = `pending-${nonce}`;
    // 图片与文档合并为一条 attachments（服务端按 MIME 分流校验与落盘）——
    // 合并口径走共享 `mergeAttachmentPayload`（契约 202：不留第二份手写实现）。
    const attachments = mergeAttachmentPayload(imgs, draftDocumentsToPayload(docDrafts ?? []));
    setPending((p) => [
      ...p,
      {
        kind: 'user',
        id: localId,
        turnId: -1,
        text,
        createdAt: Date.now(),
        imageCount: imgs?.length || undefined,
        documentCount: docDrafts?.length || undefined,
        documentNames: docDrafts?.length ? docDrafts.map((d) => d.name) : undefined,
      },
    ]);
    if (imgs?.length) setPreviews((pv) => ({ ...pv, [localId]: imgs.map((im) => im.previewUrl) }));
    const targetSessionId = sessionId;
    const opGen = refs.sessionGenRef.current;
    try {
      const r = await client.call<{ accepted: true; messageId?: string }>(
        'session.send',
        { sessionId: targetSessionId, text, nonce, ...(attachments ? { attachments } : {}) },
        sendTimeoutMs(attachments, 15_000, text),
      );
      if (!isOpAlive(targetSessionId, opGen)) return;
      const expectId = r.messageId ?? localId;
      if (expectId !== localId) {
        noteIdAlias(localId, expectId);
        setPending((p) => p.map((x) => (x.id === localId ? { ...x, id: expectId } : x)));
        setPreviews((pv) => {
          if (!(localId in pv)) return pv;
          const next = { ...pv, [expectId]: pv[localId] };
          delete next[localId];
          return next;
        });
      }
      endedTurnIdsRef.current.clear();
      metaStateEpochRef.current += 1;
      metaReqSeqRef.current += 1;
      setRunning(true);
      setStartingState(false);
      void refetchLadder(expectId);
    } catch (err) {
      if (!isOpAlive(targetSessionId, opGen)) return;
      setPending((p) => p.filter((x) => x.id !== localId)); // 失败撤下气泡
      setPreviews((pv) => {
        if (!(localId in pv)) return pv;
        const next = { ...pv };
        delete next[localId];
        return next;
      });
      setInput(text); // 失败恢复输入框、图片与文档，不丢用户内容
      if (imgs?.length) setImages(imgs);
      if (docDrafts?.length) setDocs(docDrafts);
      const code = err instanceof RpcError ? err.code : 0;
      // busy（4009）不转排队（session.enqueue 未对分支放行），只提示。
      if (code === 4009) toast(isZh ? 'Sidechat 执行中，请稍候' : 'Sidechat is busy');
      else if (code === 4003) toast(isZh ? '会话已关闭' : 'Session closed');
      else if (code === -32602 && err instanceof RpcError && err.message.includes('attachment')) {
        toast(attachmentSendErrorMessage(err.message));
      } else if (code === -32602 && err instanceof RpcError && err.message.includes('frame_too_large')) {
        toast(isZh ? '内容过大，请分两条发送' : 'Message too large — split it up');
      } else toast(isZh ? '发送失败，请重试' : 'Send failed, please retry');
    } finally {
      if (isOpAlive(targetSessionId, opGen)) setSending(false);
    }
  };

  const send = async (): Promise<void> => {
    let text = input.trim();
    if (isVoiceBusy()) {
      // 录音中（含收尾冲刷窗口）点击发送：同步结算全部识别文本后投递
      text = completeVoiceFinish().trim();
    }
    if (closingRef.current || !tailLoaded || (!text && images.length === 0 && docs.length === 0) || busy || promotingRef.current) return;
    // 发送前统一判据（张数/编码完成/体积）：超限保留草稿并阻止发送。
    const draftIssue = imageDraftIssue(images, branch?.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (draftIssue) {
      if (draftIssue === 'processing') toast(isZh ? '图片处理中，请稍候' : 'Processing images…');
      else if (draftIssue === 'count') toast(isZh ? `最多 ${imageLimitForEngine(branch?.engine)} 张` : `Max ${imageLimitForEngine(branch?.engine)}`);
      else toast(isZh ? '图片总体积过大，请移除部分图片或分两条发送' : 'Images are too large — remove some or split into two messages');
      return;
    }
    // 文档判据走共享 hook（读 store 当前草稿；有阻碍时 toast 并保留草稿）。
    if (!ensureDocsSendable()) return;
    // 图片 + 文档合计整帧预算（服务端 totalBase64 同源；分桶各自通过仍可能合计超限）。
    if (attachmentTotalIssue(images, docs)) {
      toast(t('attachmentTooLarge'));
      return;
    }
    haptics.impact('light');
    const imgs = images;
    const docDrafts = docs;
    setInput('');
    setImages([]);
    setDocs([]);
    await doSend(text, imgs, docDrafts);
  };

  const stopTurn = async (): Promise<void> => {
    if (closingRef.current || stopping || sending || promotingRef.current || !busy) return;
    const targetSessionId = sessionId;
    const opGen = refs.sessionGenRef.current;
    setStopping(true);
    try {
      await client.call('session.cancel', { sessionId: targetSessionId }, 30_000);
      if (!isOpAlive(targetSessionId, opGen)) return;
      toast(t('stopped'));
    } catch {
      if (!isOpAlive(targetSessionId, opGen)) return;
      toast(t('failed'));
    } finally {
      if (isOpAlive(targetSessionId, opGen)) setStopping(false);
    }
  };

  // ── 删除分支（阅后即焚；自定义应用内确认弹层，不用系统原生弹窗）──
  const onDelete = (): void => {
    if (closingRef.current || deleting || promotingRef.current) return;
    setShowDeleteConfirm(true);
  };

  const confirmDelete = async (): Promise<void> => {
    if (closingRef.current || deleting || promotingRef.current) return;
    const targetSessionId = sessionId;
    const opGen = refs.sessionGenRef.current;
    setShowDeleteConfirm(false);
    haptics.impact('medium');
    setDeleting(true);
    try {
      await client.call('sidechat.close', { sessionId: targetSessionId }, 30_000);
      clearMobileSidechatPromoteOpId(targetSessionId);
      if (!isOpAlive(targetSessionId, opGen)) return;
      toast(t('sidechatDeleted'));
      requestClose();
    } catch {
      if (!isOpAlive(targetSessionId, opGen)) return;
      toast(t('failed'));
      setDeleting(false);
    }
  };

  // ── 转正分支（保留原只读 sidechat 不关闭，挂到父会话下并跳转新正式对话）──
  const onPromote = (): Promise<void> =>
    runMobileSidechatPromote({
      sessionId,
      opGen: refs.sessionGenRef.current,
      closing: closingRef.current,
      deleting,
      visibleMessages: visibleBase,
      promotingRef,
      canPromote: canPromoteMobileSidechat({ effectiveTailLoaded, visibleMessages: visibleBase, busy, deleting, promoting, sttActive, voiceBusy: isVoiceBusy(), connState }),
      isOpAlive,
      toast,
      t,
      onPromoted: onPromotedRef.current,
      onSucceeded: () => {
        pendingDeletedRef.current = false;
      },
      onFailed: (err) => handleMobileSidechatPromoteFailed(deleteGuardRefs, err),
      requestClose,
    });

  const handleCopy = useCallback(
    (text: string): void => {
      // copyText 永不抛（非安全上下文下 navigator.clipboard 是 undefined），
      // 用返回值决定提示：旧写法的 .catch 接不住属性访问的同步抛。
      // 文案走模块级 translate：useT() 的 t 每渲染返回新闭包，进 deps 会把 streamCtx 打穿。
      void copyText(text).then((ok) => toast(translate(ok ? 'copied' : 'copyFailed')));
    },
    [toast],
  );

  // ── 展示列表构建（同 SessionPage 管线）：种子历史切片 → 流式回显按落盘段
  //    原位对齐 → 未对账乐观气泡 → 相邻过程块归组 + 已结束回合折叠。 ──
  const visibleBase = useMemo(
    () => (activeWindow ? sliceMessagesAfterSeed(activeWindow, seed) : EMPTY_MESSAGES),
    [activeWindow, seed],
  );
  const visibleGap = activeWindow?.gap != null && activeWindow.gap.end > seed ? activeWindow.gap : undefined;
  const echo = useLiveStreamMessages(sessionId || undefined, visibleBase, {
    enabled: effectiveTailLoaded && Boolean(sessionId),
  });
  const shown = useMemo(
    () => [
      ...echo.base,
      ...pending.filter((p) => !echo.base.some((m) => m.id === p.id)),
      ...(echo.liveThinking ? [echo.liveThinking] : []),
      ...(echo.live ? [echo.live] : []),
    ],
    [echo.base, echo.liveThinking, echo.live, pending],
  );
  const {
    atBottom,
    setAtBottom,
    hasScrolledTop,
    onListUserIntent,
    onListWheel,
    onListScroll,
    scrollToBottom,
  } = useSessionScroll({
    sessionId,
    messages,
    hasMessages: shown.length > 0,
    listLoaded: effectiveTailLoaded,
    sessionReady: !!branch,
    refs,
    loadOlder,
    clearOlderAutoRetry: clearOlderRetry,
  });
  const onJumpError = useCallback(() => {
    toast(translate('jumpOlderFailed'));
  }, [toast]);
  const {
    jumping,
    pagingOlder,
    handleJumpToQuestion,
  } = useJumpLock({
    sessionId,
    refs,
    minStart: seed,
    loadOlder,
    enqueueWindowUpdate,
    setAtBottom,
    enableSearchHighlight: false,
    onJumpError,
  });
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (jumpLockRef.current.active) return;
    if (stickToBottomRef.current && !touchActiveRef.current && !userInterruptRef.current && !upwardGestureRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, sending, busy]);

  /** 拉取历史用户消息图片（懒加载 + 内存缓存，同 SessionPage）：分支重开后
   *  投影只回传 imageCount，按 messageId 批量取 data URL 供缩略图/灯箱。 */
  const loadUserImages = useCallback(
    async (ids: string[]): Promise<void> => {
      const targetSessionId = sessionId;
      const opGen = refs.sessionGenRef.current;
      if (!isOpAlive(targetSessionId, opGen)) return;
      const missing = ids
        .filter((id) => !userImages[id]?.length && !previews[id]?.length && !userImageFetchingRef.current.has(id) && !userImageMissedRef.current.has(id));
      if (missing.length === 0) return;
      for (const id of missing) userImageFetchingRef.current.add(id);
      try {
        const result = await client.call<Record<string, string[]>>('session.getUserImages', { sessionId: targetSessionId, messageIds: missing }, 45_000);
        if (!isOpAlive(targetSessionId, opGen)) return;
        const next: Record<string, string[]> = {};
        for (const [id, urls] of Object.entries(result)) {
          if (urls?.length) next[id] = urls;
        }
        if (Object.keys(next).length > 0) {
          cacheUserImages(targetSessionId, next);
          setUserImages((prev) => ({ ...prev, ...next }));
        }
        for (const id of missing) {
          if (!next[id]) userImageMissedRef.current.add(id);
        }
      } catch {
        // 老桌面没有该 RPC / 网络失败：保留 📷 计数徽标，不阻塞消息展示。
      } finally {
        if (isOpAlive(targetSessionId, opGen)) {
          for (const id of missing) userImageFetchingRef.current.delete(id);
        }
      }
    },
    [sessionId, previews, userImages, refs, isOpAlive],
  );

  // 历史用户消息图片懒加载：只对「有 imageCount 且还没有本地预览/缓存」的消息请求。
  const missingUserImageIds = useMemo(() => {
    if (!activeWindow || !sessionId) return [];
    const ids: string[] = [];
    for (const m of shown) {
      if (m.kind === 'user' && m.imageCount && !previews[m.id]?.length && !userImages[m.id]?.length) ids.push(m.id);
    }
    return ids;
  }, [activeWindow, sessionId, shown, previews, userImages]);
  useEffect(() => {
    if (missingUserImageIds.length === 0 || closingRef.current) return;
    void loadUserImages(missingUserImageIds);
  }, [missingUserImageIds, loadUserImages]);
  const taskRunSettled = !!branch && !running && !hasActiveBackgroundWork(runtime?.bg, runtime?.backgroundTasks);
  // 流尾驻留的宿主信号：`running` 含 starting，冷启动不算真实在途（同 SessionPage）；由状态流实时跟踪。
  const turnActive = running && !starting;
  // 渲染管线唯一真源：@shared/streamItems.buildRenderItems（分组 → 回合折叠），
  // 与 SessionPage / 赛马泳道 / 子代理转录同一出口（契约 202/315）。
  const items = useMemo(
    () =>
      buildRenderItems(shown, {
        taskRunSettled,
        goalActive: runtime?.goal?.status === 'active',
        retryPending: !!runtime?.retry && runtime.retry.phase !== 'exhausted',
        allowTaskRunFold: !visibleGap,
        turnActive,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shown, taskRunSettled, runtime?.goal?.status, runtime?.retry, visibleGap, turnActive],
  );
  // 流尾活动组驻留：与 send / Working 分支共用（防止第二份进行态）。
  const tailHold = turnActive && hasTailOpenActivityGroup(shown);
  const turnTexts = useTurnTexts(messages);
  const turnConclusions = useMemo(() => buildTurnConclusions(messages), [messages]);
  // 审批/提问记录行不再过滤：none 隔离组引擎（claude/dsh/omp）的分支仍可能
  // 触发工具审批，记录行点击走 onOpenApproval 打开 ApprovalCard（P2-3）。
  const visibleItems = items;
  const gapAnchorKey = useMemo(
    () => (visibleGap && activeWindow ? findGapAnchorKey(items, activeWindow) : null),
    [items, activeWindow, visibleGap],
  );
  refs.gapAnchorKeyRef.current = gapAnchorKey;
  // 单回合过程指标与费用（与 SessionPage 共用同一实现）：分支 sessionId 就绪后才发 RPC。
  const turnMetrics = useMemo(() => summarizeTurnMetrics(messages), [messages]);
  const turnCosts = useTurnCosts(sessionId || undefined, messages);
  const preSwitchErrorIds = usePreSwitchErrorIds(messages);
  /** 本机预览优先、历史 data URL 兜底（同 MessageBubble.previews 口径）。 */
  const userPreviews = useCallback(
    (id: string): string[] | undefined => previews[id] ?? userImages[id],
    [previews, userImages],
  );
  // 渲染项上下文：**身份必须稳定**，否则 RenderItemNode 的 memo 全部失效（契约 315）——
  // 依赖全部经 useCallback/useMemo 收敛，回调体走模块级 translate，不进 useT 的新闭包。
  // 分支对话没有回退通路：直接隐藏「回退到此处」，不渲染禁用按钮（共用组件的
  // 「场景没有的能力就隐藏」原则；禁用项仍占菜单宽度并造成可点错觉）。
  const awaiting = branch?.status === 'awaiting';
  const bgActive = hasActiveBackgroundWork(runtime?.bg, runtime?.backgroundTasks);
  const streamCtx = useMemo<StreamRenderContext>(
    () => ({
      sessionEngine: branch?.engine,
      sessionModelId: branch?.modelId,
      turnTexts,
      turnConclusions,
      turnMetrics,
      turnCosts,
      onToast: toast,
      onCopyUserPrompt: handleCopy,
      onOpenApproval: openApprovalFor,
      hideUndo: true,
      allowWriteControlOps: branch?.readOnlyPolicy?.allowWriteControlOps ?? false,
      busy,
      awaiting,
      bgActive,
      userPreviews,
      onOpenLightbox: openLightbox,
      renderToolCall: renderToolStandalone,
      preSwitchErrorIds,
      // 折叠默认值：分支会话自己的引擎 × 手机端独立开关。
      fold: foldDefaults(resolveFoldProfile(settings?.mobileVerboseTranscript, branch?.engine), 'mobile'),
    }),
    [branch?.engine, branch?.modelId, branch?.readOnlyPolicy?.allowWriteControlOps, turnTexts, turnConclusions, turnMetrics, turnCosts, preSwitchErrorIds, toast, handleCopy, openApprovalFor, busy, awaiting, bgActive, userPreviews, openLightbox, settings?.mobileVerboseTranscript],
  );
  // 键盘避让：整屏浮层根节点按系统输入法占高让出底部空间（resizes-content 生效时恒 0，零介入），
  // 让列尾 shrink-0 的 composer 抬到键盘上方；不依赖内核是否自动平移可视视口。
  const kbInset = useKeyboardInset();
  const sideBarLayout = useMobileSideChatBarLayout({
    engine: branch?.engine,
    runtime,
    canMutateMode: (runtime?.readOnlyPolicy ?? branch?.readOnlyPolicy)?.modeMutable === true,
    hasVoice: Boolean(settings?.stt?.enabled),
  });

  if (!mounted) return null;

  // ── 占位态（乐观挂载）：branch 未回 = 层内 loading（BrandHero 面板级），
  //    失败 = 层内错误卡 + 重试/返回 —— 不弹回对话页、不用 toast。无 composer、
  //    无删除钮（分支会话 id 未知，任何操作都无从谈起）。 ──
  if (!branch) {
    return (
      <div
        className={`sheet-track fixed inset-0 ${MOBILE_Z_CLASS.sheet} flex flex-col safe-top-inset safe-bottom-spacer ${leaving ? 'sheet-dock-out pointer-events-none' : 'sheet-dock-in'}`}
        style={{ background: 'var(--bg)', paddingBottom: kbInset || undefined }}
      >
        <div
          className="relative z-10 flex shrink-0 items-center gap-2 px-3.5 py-2.5"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <button
            onClick={() => {
              haptics.impact('light');
              requestClose();
            }}
            aria-label={t('navBack')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <Ic name="chevL" size={18} />
          </button>
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[14px] font-medium leading-tight">{t('sidechatTitle')}</span>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-8 pb-16 text-center">
          {opening ? (
            <>
              <BrandHero size={64} />
              <span className="text-[12px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                {t('sidechatOpening')}
              </span>
            </>
          ) : (
            <div className="view-enter flex flex-col items-center gap-3">
              <CircleAlert size={20} style={{ color: 'var(--err)' }} />
              <span className="text-[13px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
                {t('sidechatOpenFailed')}
              </span>
              <div className="mt-1 flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    requestClose();
                  }}
                  className="rounded-xl px-4 py-2 text-[13px] font-medium transition active:scale-[0.98]"
                  style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
                >
                  {t('navBack')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    onRetry();
                  }}
                  className="rounded-xl px-4 py-2 text-[13px] font-medium text-white transition active:scale-[0.98]"
                  style={{ background: 'var(--accent)' }}
                >
                  {t('retry')}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const { canMutateMode, readOnlyBadge } = resolveMobileSidechatReadOnlyHeader({
    branchPolicy: branch.readOnlyPolicy,
    runtimePolicy: runtime?.readOnlyPolicy,
    engine: branch.engine,
    t,
  });

  const workingRow = (
    <div className="flex items-center gap-2 text-[13px]">
      <RowIconSlot>
        <BrandSpinner size={14} color="var(--accent)" />
      </RowIconSlot>
      <span className="activity-text font-medium" data-text={sending ? (isZh ? '派发中' : 'Sending') : 'Working'}>
        {sending ? (isZh ? '派发中' : 'Sending') : 'Working'}
      </span>
    </div>
  );

  const usedReactKeys = new Set<string>();

  return (
    <div
      className={`sheet-track fixed inset-0 ${MOBILE_Z_CLASS.sheet} flex flex-col safe-top-inset safe-bottom-spacer ${leaving ? 'sheet-dock-out pointer-events-none' : 'sheet-dock-in'}`}
      style={{ background: 'var(--bg)', paddingBottom: kbInset || undefined }}
    >
      {/* 头部：高通透毛玻璃、零分割线（移动端一体化规范） */}
      <div
        className="relative z-10 flex shrink-0 items-center gap-2 px-3.5 py-2.5"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        {/* 返回：仅关覆盖层，分支保留（下次打开幂等复用）；转正在途禁止关闭防丢反馈与跳转 */}
        <button
          type="button"
          disabled={promoting}
          onClick={() => {
            if (promotingRef.current) return;
            haptics.impact('light');
            requestClose();
          }}
          aria-label={t('navBack')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-35"
        >
          <Ic name="chevL" size={18} />
        </button>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[14px] font-medium leading-tight">{t('sidechatTitle')}</span>
          {!!branch.forkAnchorText && (
            <span className="truncate text-[11px] leading-tight" style={{ color: 'var(--ink-faint)' }}>
              {branch.forkAnchorText}
            </span>
          )}
        </div>
        {readOnlyBadge && (
          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => {
                haptics.selection();
                setReadOnlyTipOpen((v) => !v);
              }}
              aria-label={readOnlyBadge.tip}
              aria-expanded={readOnlyTipOpen}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] active:scale-95"
              style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
            >
              <Lock size={11} />
              <span>{readOnlyBadge.label}</span>
            </button>
            {readOnlyTipOpen && (
              <div
                role="tooltip"
                className={`absolute right-0 top-full ${MOBILE_Z_CLASS.highSheet} mt-1 w-64 rounded-xl px-3 py-2 text-[11px] leading-relaxed shadow-lg`}
                style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
              >
                {readOnlyBadge.lines.map((line) => (
                  <p key={line} className="m-0">
                    {line}
                  </p>
                ))}
              </div>
            )}
          </div>
        )}
        {/* 转正为正式对话（紧随只读胶囊后，保留当前 Sidechat 不关闭） */}
        <button
          type="button"
          onClick={() => void onPromote()}
          disabled={!canPromoteMobileSidechat({ effectiveTailLoaded, visibleMessages: visibleBase, busy, deleting, promoting, sttActive, voiceBusy: isVoiceBusy(), connState })}
          aria-label={t('sidechatPromote')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-35"
        >
          {promoting ? <BrandSpinner size={14} color="var(--accent)" /> : <ArrowUpRight size={16} />}
        </button>
        {/* 删除分支（阅后即焚；主对话不受影响） */}
        <button
          onClick={() => void onDelete()}
          disabled={deleting || promoting}
          aria-label={t('sidechatDelete')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-err disabled:opacity-35"
        >
          {deleting ? <BrandSpinner size={14} color="var(--err)" /> : <Trash2 size={16} />}
        </button>
      </div>

      {/* 消息区（min-h-0：flex 子项收缩到剩余高度；overscroll 由 session-scroll 管控）
          滚动条策略与主对话正文同源（`no-scrollbar` + 对称 `px-4`，契约 96/357）：
          分支里也是同一套提问气泡，滚动条一旦占位就会把气泡挤窄、在换行边界上重排。 */}
      <div className="relative min-h-0 min-w-0 w-full flex-1">
        <div
          ref={listRef}
          onScroll={onListScroll}
          onPointerDown={onListUserIntent}
          onWheel={onListWheel}
          className="session-scroll no-scrollbar h-full overflow-y-auto overflow-x-hidden px-4 pt-2.5 pb-3"
          style={{
            WebkitMaskImage: hasScrolledTop
              ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 100%)'
              : undefined,
            maskImage: hasScrolledTop
              ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 100%)'
              : undefined,
          }}
        >
          <div ref={contentRef} className={`space-y-2 ${visibleItems.length === 0 ? 'flex min-h-full flex-col items-center justify-center' : ''}`}>
            {effectiveTailLoaded && activeWindow != null && hasOlderMessages(activeWindow, seed) && (
              <div className="history-loader-in flex justify-center py-1">
                {/* 点击 + 上滑双通道（同 SessionPage）：首屏不满一屏时点击是唯一入口。 */}
                <button
                  onClick={() => void loadOlder({ manual: true })}
                  disabled={loadingOlder}
                  className="flex min-h-[26px] items-center gap-1.5 rounded-full px-3 py-1 text-[11px] leading-[16px]"
                  style={{
                    color: loadingOlder ? 'var(--ink-soft)' : 'var(--ink-faint)',
                    background: 'var(--bg-panel)',
                    border: '1px solid var(--line)',
                  }}
                >
                  {loadingOlder ? (
                    <>
                      <BrandSpinner size={11} color="var(--accent)" /> {t('loadingOlder')}
                    </>
                  ) : (
                    <span>↑ {t('loadOlderMessages')}</span>
                  )}
                </button>
              </div>
            )}
            {visibleItems.length === 0 ? (
              !effectiveTailLoaded ? (
                <div className="flex flex-col items-center justify-center gap-2 py-8 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                  <BrandSpinner size={32} color="var(--brand-star)" />
                  <span>{t('loading')}</span>
                </div>
              ) : busy ? (
                <div className="flex justify-center py-10">{workingRow}</div>
              ) : (
                /* 空分支：分叉缝提示（同桌面 ForkSeam 文案语义） */
                <div className="flex flex-col items-center justify-center gap-2 px-8 py-10 text-center">
                  <GitFork size={18} className="rotate-180" style={{ color: 'var(--ink-faint)' }} />
                  <span className="text-[12px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                    {t('sidechatEmpty')}
                  </span>
                  <span className="text-[11px]" style={{ color: 'var(--ink-faint)', opacity: 0.7 }}>
                    {t('sidechatEphemeral')}
                  </span>
                </div>
              )
            ) : (
              <StreamRenderCtxContext.Provider value={streamCtx}>
              <div className="view-enter space-y-2">
                {visibleItems.map((it) => {
                  const key = renderItemKey(it);
                  const reactKey = resolveReactKey(key, usedReactKeys);
                  const headId = renderItemHeadId(it);
                  return (
                    <div
                      key={reactKey}
                      data-item-key={key}
                      data-msg-id={headId ?? key}
                      data-message-ids={renderItemMessageIds(it).join(' ')}
                      className="min-w-0 max-w-full"
                    >
                      {/* 侧分支同样渲染工具卡：注入本分支会话 id，否则大正文
                          （*Deferred）在此不可达 —— 与 SessionPage 同一条容忍路径。 */}
                      <SessionIdContext.Provider value={sessionId}>
                        <RenderItemNode it={it} ctx={streamCtx} />
                      </SessionIdContext.Provider>
                    </div>
                  );
                })}
              </div>
              </StreamRenderCtxContext.Provider>
            )}
            {/* 回合进行中指示：流尾已有可见活动则静默，防同词重复（同 SessionPage）；
                并同样要求「流尾确有未收尾回合」——分支的回合状态投影也可能晚于消息流
                落地，只按 busy 门控会在「已停止」统计行下留一行虚假 Working…（契约 8）。 */}
            {effectiveTailLoaded && visibleItems.length > 0 && busy && !hasVisibleActivity(shown) && !tailHold && (sending || shouldShowWorkingTail(shown, { turnActive })) && workingRow}
          </div>
        </div>
        <OverlayScrollThumb scrollRef={listRef} sessionId={sessionId} />
        <QuestionPin
          sessionId={sessionId}
          scrollRef={listRef}
          messages={shown}
          hidden={!effectiveTailLoaded}
          jumping={jumping}
          loading={pagingOlder}
          windowStart={activeWindow?.start ?? 0}
          windowMinStart={seed}
          windowGapStart={visibleGap?.start}
          windowGapEnd={visibleGap?.end}
          windowGapTailKey={gapAnchorKey ?? undefined}
          windowTotal={activeWindow?.total ?? 0}
          onJump={handleJumpToQuestion}
        />
        <BackToBottom show={!atBottom} onClick={scrollToBottom} />
      </div>

      {/* 迷你 composer（无斜线/排队）：与 SessionPage 输入区同构 ——
          一张圆角卡片，无边框输入框 + 底部控件行融为一体；图片附件条同 SessionPage。 */}
      <div className="shrink-0 px-3.5 pb-3 pt-1">
        <Lightbox {...lightboxProps} />
        <Lightbox
          srcs={images.map((im) => im.previewUrl)}
          index={previewIndex}
          onIndexChange={setPreviewIndex}
          onClose={() => setPreviewIndex(null)}
        />
        {/* 实时语音输入灵动微抽屉（Sidechat 迷你 composer 同款） */}
        <VoiceInputOverlay
          active={sttActive}
          ready={sttReady}
          interimText={sttLiveText}
          volume={sttVolume}
          onComplete={stopVoiceInput}
        />
        {/* 隐藏的相册选择入口（同 SessionPage）：共享 HiddenAttachmentInput（契约 202） */}
        <HiddenAttachmentInput
          inputRef={fileInputRef}
          accept="image/*"
          onFiles={(files) => { if (!promotingRef.current) addImageFiles(files, images, setImages, toast, { limit: imageLimit }); }}
        />
        {/* 隐藏的文件选择入口（非图片附件）：与相册同一派发纪律，accept 由共享策略派生 */}
        <HiddenAttachmentInput
          inputRef={docInputRef}
          accept={DRAFT_DOCUMENT_ACCEPT}
          onFiles={(files) => { if (!promotingRef.current) addFiles(files); }}
        />
        <div
          ref={sideBarLayout.cardRef}
          className="relative rounded-modal shadow-sm transition"
          style={{
            border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
            background: 'var(--bg-input)',
          }}
        >
          {/* 图片草稿行：共享 ImageDraftRow（与主输入卡/长文放大框同几何，契约 70/202） */}
          <ImageDraftRow
            images={images}
            onOpen={(i) => setPreviewIndex(i)}
            onRemove={(url) => {
              if (sending || promotingRef.current) return;
              if (url.startsWith('blob:')) {
                try { URL.revokeObjectURL(url); } catch { /* ignore */ }
              }
              setImages((list) => list.filter((x) => x.previewUrl !== url));
            }}
          />
          <DocumentDraftRow docs={docs} onRemove={sending || promoting ? undefined : removeDocument} />
          <textarea
            ref={inputRef}
            value={input}
            disabled={promoting}
            onChange={(e) => setInput(e.target.value)}
            onSelect={(e) => recordSelection(e.currentTarget)}
            onClick={(e) => recordSelection(e.currentTarget)}
            onKeyUp={(e) => recordSelection(e.currentTarget)}
            onFocus={(e) => recordSelection(e.currentTarget)}
            onPaste={(e) => {
              if (promotingRef.current) { e.preventDefault(); return; }
              const items = Array.from(e.clipboardData?.items ?? []);
              const imageItems = items.filter((it) => it.type.startsWith('image/'));
              if (imageItems.length > 0) {
                e.preventDefault();
                const files = imageItems.map((it) => it.getAsFile()).filter((f): f is File => !!f);
                addImageFiles(files, images, setImages, toast, { limit: imageLimit });
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !TOUCH) {
                e.preventDefault();
                if (!tailLoaded) return;
                void send();
              }
            }}
            enterKeyHint={TOUCH ? 'enter' : 'send'}
            rows={1}
            placeholder={t('sidechatPlaceholder')}
            className={`no-scrollbar max-h-[82px] min-h-[52px] w-full resize-none overflow-y-auto bg-transparent pl-[18px] pr-4 ${images.length > 0 || docs.length > 0 ? 'pt-1.5' : 'pt-3'} pb-1 text-[13px] leading-[20px] outline-none`}
            style={{ color: 'var(--ink)' }}
          />
          {/* Sidechat 没有加号菜单：附件与语音固定内联，不消费主会话的位置偏好。 */}
          <div className="flex items-center px-2 pb-2">
            <div className="flex shrink-0 items-center gap-1">
              <PromptTextInsertButton
                value={input}
                targetRef={inputRef}
                onChange={setInput}
                onToast={toast}
                disabled={sending || promoting || sttActive || isVoiceBusy()}
              />
              <button
                type="button"
                onClick={() => triggerImagePicker(fileInputRef.current)}
                disabled={sending || promoting}
                aria-label={t('addImage')}
                className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition hover:text-ink active:bg-bg-hover active:text-ink active:scale-90 disabled:opacity-40"
              >
                <ImageIcon size={16} />
              </button>
              <button
                type="button"
                onClick={() => pickDocuments()}
                disabled={sending || promoting}
                aria-label={t('addFile')}
                className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition hover:text-ink active:bg-bg-hover active:text-ink active:scale-90 disabled:opacity-40"
              >
                <Paperclip size={16} />
              </button>
              {canMutateMode && (
                <MobilePermissionTrigger
                  sessionId={sessionId}
                  engine={branch.engine}
                  runtime={runtime}
                  fallbackMode={branch.permissionMode}
                  busy={turnActive}
                />
              )}
            </div>
            {/* 弹性空位：把模型/思考深度/上下文/语音/发送推到右侧 */}
            <div className="min-w-0 flex-1" />
            {/* 右侧控制组：思考深度、上下文、语音、发送按钮严格等距对齐 */}
            <div className="flex min-w-0 shrink items-center gap-1.5">
              {runtime && (
                <>
                  {/* busy 显式传层内 running（真在跑的回合）：分支会话不在会话列表里，
                      store 查不到它的 status，缺省判定会误判成空闲；口径与桌面
                      effectBusy（running/awaiting）同源。 */}
                  <ModelEffortPicker
                    sessionId={sessionId}
                    runtime={runtime}
                    engine={branch.engine}
                    onToast={toast}
                    busy={turnActive}
                    disabled={promoting}
                    hideEffort={sideBarLayout.hideEffort}
                    hideModelProvider={sideBarLayout.hideModelProvider}
                  />
                  {!sideBarLayout.hideContextRing && (
                    <ContextRing sessionId={sessionId} runtime={runtime} busy={busy || promoting} disabled={promoting} />
                  )}
                </>
              )}
              {settings?.stt?.enabled && (
                <button
                  type="button"
                  onClick={toggleVoiceInput}
                  disabled={promoting}
                  aria-label={sttActive ? t('voiceTapToStop') : t('sttTitle')}
                  aria-pressed={sttActive}
                  className={`relative flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90 ${
                    sttActive ? 'voice-recording-active text-white' : 'text-ink-soft'
                  }`}
                  style={{
                    background: sttActive ? 'var(--err)' : 'transparent',
                    boxShadow: sttActive ? '0 0 14px rgba(220, 38, 38, 0.35)' : 'none',
                  }}
                >
                  {sttActive ? <Square size={12} fill="currentColor" /> : <Mic size={15} />}
                </button>
              )}
            {sending ? (
              <button
                disabled
                aria-label={t('send')}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150"
                style={{ background: 'var(--accent)', opacity: 0.9 }}
              >
                <BrandSpinner size={15} color="#fff" />
              </button>
            ) : busy ? (
              <button
                onClick={() => void stopTurn()}
                disabled={stopping || promoting}
                aria-label={t('stopTurn')}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90"
                style={{ background: 'var(--ink)', color: 'var(--bg)', opacity: stopping ? 0.8 : 1 }}
              >
                {stopping ? <BrandSpinner size={14} color="currentColor" /> : <Ic name="stop" size={13} />}
              </button>
            ) : (
              <button
                onClick={() => void send()}
                disabled={promoting || !tailLoaded || (!input.trim() && !sttActive && images.length === 0 && docs.length === 0)}
                aria-label={t('send')}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150 active:scale-90 disabled:opacity-30 disabled:pointer-events-none"
                style={{
                  background: 'var(--accent)',
                  opacity: (promoting || !tailLoaded || (!input.trim() && !sttActive && images.length === 0 && docs.length === 0)) ? 0.3 : 1,
                }}
              >
                <Ic name="send" size={15} />
              </button>
            )}
            </div>
          </div>
        </div>
      </div>
      {/* 审批/提问应答卡：与 SessionPage 同源 */}
      <Sheet open={showApproval && !!currentApproval} onClose={() => setShowApproval(false)}>
        {currentApproval && (
          <ApprovalCard
            key={currentApproval.requestId}
            card={currentApproval}
            showSession={false}
            onSnooze={() => setShowApproval(false)}
            onClose={() => void respondApproval(null)}
            onDone={() => {
              /* 应答成功：等 resolved 推送移除本卡（自动收起或切下一张）。 */
            }}
          />
        )}
      </Sheet>
      {/* 删除确认：应用内自定义弹层（不用系统原生 confirm/alert） */}
      {showDeleteConfirm && (
        <div
          className={`fixed inset-0 ${MOBILE_Z_CLASS.confirm} flex items-center justify-center bg-black/45 px-8 backdrop-blur-sm`}
          role="dialog"
          aria-modal="true"
          onClick={() => setShowDeleteConfirm(false)}
        >
          <div
            className="w-full max-w-xs rounded-2xl p-5 shadow-2xl"
            style={{ background: 'var(--bg)', border: '1px solid var(--line)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-[15px] font-semibold leading-tight" style={{ color: 'var(--ink)' }}>
              {t('sidechatDelete')}
            </div>
            <div className="mt-2 text-[13px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
              {t('sidechatDeleteConfirm')}
            </div>
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                className="rounded-xl px-4 py-2 text-[13px] font-medium transition active:scale-[0.98]"
                style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                onClick={() => void confirmDelete()}
                className="rounded-xl px-4 py-2 text-[13px] font-medium text-white transition active:scale-[0.98]"
                style={{ background: 'var(--err)' }}
              >
                {t('confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
