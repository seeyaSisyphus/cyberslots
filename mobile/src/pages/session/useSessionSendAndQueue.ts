import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { applySwarmSlashPrefix } from '@shared/composerLayout';
import { composeWithFileChips } from '@shared/fileChips';
import { withoutXAgentDispatchId } from '@shared/xagentDispatch';
import { MOBILE_IMAGE_BASE64_MAX, imageDraftIssue, imageLimitForEngine } from '@shared/mobileImagePolicy';
import {
  composeWithSelections,
  extractSelections,
  selectionChipLabeler,
  toRemoteSelectionRefs,
} from '@shared/selectionChips';
import {
  MAX_SESSION_LINK_DRAFT_ITEMS,
  SESSION_LINK_MIN_PROTOCOL_VERSION,
  buildSessionLinkSubmitFingerprint,
  deriveSessionLinkExecutionPlan,
  reconcileSessionLinkDraftArchiveStates,
  sanitizeSessionLinkDraftItems,
  shouldRotateSessionLinkNonce,
  type SessionLinkDispatchAck,
  type SessionLinkDraftItem,
} from '@shared/sessionLink';
import {
  buildImplicitSessionLinkPrompt,
  stripSessionLinkMarkers,
  validateSessionLinkDispatchInput,
} from '@shared/sessionLinkChips';
import type { RaceArtifactSelection } from '@shared/types';
import { useMobileSessionLinkStore } from '../../store/sessionLinkStore';
import { useT } from '../../i18n';
import { RpcError } from '../../rpc/client';
import type {
  RemoteMessage,
  RemoteQueuedItem,
  RemoteUserAttachment,
  SessionRuntimeView,
  SessionSummary,
} from '../../rpc/protocol';
import {
  appendUniqueDraftItems,
  attachmentSendErrorMessage,
  attachmentTotalIssue,
  blockOnAttachmentTotal,
  blockOnDocumentIssue,
  mergeAttachmentPayload,
} from '../../services/attachments';
import { haptics } from '../../services/haptics';
import { sendTimeoutMs } from '../../services/images';
import { activeMobileBypassRaceHostLockKey } from '../useSessionRaceRelay';
import {
  client,
  useRemoteStore,
  type DraftDocument,
  type DraftFileRef,
  type LocalImage as DraftImage,
  type QueuedMessage,
} from '../../store/remoteStore';
import {
  cancelQueuedItemAction,
  dispatchLocalQueuedAction,
  editQueuedItemAction,
  steerQueuedItemAction,
  type SessionQueueActionsHost,
} from './sessionQueueActions';
import { LOCAL_QUEUE_RETRY_MAX_MS, LOCAL_QUEUE_TICK_MS } from './sessionScrollHelpers';
import { findLocalHeadMove } from '../localQueueReconcile';
import { canMobileSessionTriggerXAgent } from './xagentMobileCapability';

export interface UseSessionSendAndQueueParams {
  sessionId: string;
  session: SessionSummary | undefined;
  runtime: SessionRuntimeView | undefined;
  isZh: boolean;
  tailLoaded: boolean;
  tailLoadedRef: MutableRefObject<boolean>;
  goalMode: boolean;
  setGoalMode: Dispatch<SetStateAction<boolean>>;
  swarmMode?: boolean;
  setSwarmMode?: Dispatch<SetStateAction<boolean>>;
  setXagentOpen: Dispatch<SetStateAction<boolean>>;
  goalCapable: boolean;
  goalLiveEdit: boolean;
  cancelSkipRef: MutableRefObject<Set<string>>;
  input: string;
  setInput: (value: string) => void;
  images: DraftImage[];
  setImages: (update: DraftImage[] | ((prev: DraftImage[]) => DraftImage[])) => void;
  fileChips: DraftFileRef[];
  setDraftFiles: (sessionId: string, files: DraftFileRef[]) => void;
  selectionChips?: RaceArtifactSelection[];
  setDraftSelections?: (sessionId: string, selections: RaceArtifactSelection[]) => void;
  docs: DraftDocument[];
  docPayload: RemoteUserAttachment[];
  setDocs: Dispatch<SetStateAction<DraftDocument[]>>;
  ensureDocsSendable: () => boolean;
  clearDrafts: () => void;
  restoreDrafts: (
    text: string,
    imgs: DraftImage[],
    files: DraftFileRef[],
    docsPayload: RemoteUserAttachment[],
    selections?: RaceArtifactSelection[],
  ) => void;
  inputRef: RefObject<HTMLTextAreaElement>;
  isVoiceBusy: () => boolean;
  completeVoiceFinish: (fallbackText?: string) => string;
  setPending: Dispatch<SetStateAction<RemoteMessage[]>>;
  setPreviews: Dispatch<SetStateAction<Record<string, string[]>>>;
  noteIdAlias?: (fromId: string, toId: string) => void;
  refetch: (expectId?: string) => Promise<boolean>;
  refetchLadder: (expectId: string) => Promise<void>;
  setQueueExpanded: Dispatch<SetStateAction<boolean>>;
  steeringId: string | null;
  setSteeringId: Dispatch<SetStateAction<string | null>>;
  cancellingId: string | null;
  setCancellingId: Dispatch<SetStateAction<string | null>>;
  dispatchedIdsRef: MutableRefObject<Set<string>>;
  steerBridgeSkipRef: MutableRefObject<Set<string>>;
  queue: QueuedMessage[] | undefined;
  effort?: string;
}

export interface UseSessionSendAndQueueResult {
  sending: boolean;
  enqueuing: boolean;
  queueBusy: boolean;
  turnBusy: boolean;
  busy: boolean;
  isStarting: boolean;
  inFlight: boolean;
  awaiting: boolean;
  doSend: (
    text: string,
    imgs?: { mime: string; dataBase64: string }[],
    previews?: string[],
    optimistic?: boolean,
    nonceOverride?: string,
    silentError?: boolean,
    fileAtts?: string[],
    docs?: RemoteUserAttachment[],
    selections?: RaceArtifactSelection[],
    xagentDispatch?: import('@shared/xagentDispatch').XAgentDispatchSpec,
    sessionLinks?: SessionLinkDraftItem[],
  ) => Promise<{ ok: boolean; code?: number; nonce?: string }>;
  send: (explicitText?: string) => Promise<void>;
  refreshQueuedSnapshot: () => Promise<void>;
  deleteQueuedItem: (q: QueuedMessage) => Promise<void>;
  editQueuedItem: (q: QueuedMessage) => void;
  steerQueuedItem: (q: QueuedMessage) => Promise<void>;
  cancelQueuedItem: (q: QueuedMessage) => Promise<void>;
}

export function useSessionSendAndQueue({
  sessionId,
  session,
  runtime,
  isZh,
  tailLoaded,
  tailLoadedRef,
  goalMode,
  setGoalMode,
  swarmMode,
  setSwarmMode,
  setXagentOpen,
  goalCapable,
  goalLiveEdit,
  cancelSkipRef,
  input,
  setInput,
  images,
  setImages,
  fileChips,
  setDraftFiles,
  selectionChips = [],
  setDraftSelections,
  docs,
  docPayload,
  setDocs,
  ensureDocsSendable,
  clearDrafts,
  restoreDrafts,
  inputRef,
  isVoiceBusy,
  completeVoiceFinish,
  setPending,
  setPreviews,
  noteIdAlias,
  refetch,
  refetchLadder,
  steeringId,
  setSteeringId,
  cancellingId,
  setCancellingId,
  dispatchedIdsRef,
  steerBridgeSkipRef,
  queue,
  effort,
}: UseSessionSendAndQueueParams): UseSessionSendAndQueueResult {
  const t = useT();
  const connState = useRemoteStore((s) => s.connState);
  const dispatching = useRemoteStore((s) => s.dispatching);
  const showToast = useRemoteStore((s) => s.showToast);
  const enqueueTo = useRemoteStore((s) => s.enqueueTo);
  const removeQueued = useRemoteStore((s) => s.removeQueued);
  const moveQueued = useRemoteStore((s) => s.moveQueued);
  const setQueuedSteering = useRemoteStore((s) => s.setQueuedSteering);
  const applyQueuedSnapshot = useRemoteStore((s) => s.applyQueuedSnapshot);
  const xagentDispatch = useRemoteStore((s) => s.draftXAgent[sessionId]);
  const setDraftXAgent = useRemoteStore((s) => s.setDraftXAgent);
  const draftSessionLinks = useMobileSessionLinkStore((s) => s.drafts[sessionId]);
  const settings = useRemoteStore((s) => s.settings);
  const canTriggerXAgentNow = canMobileSessionTriggerXAgent(session, settings);

  const [sendingBySession, setSendingBySession] = useState<Record<string, true>>({});
  /** busy 路径 session.enqueue 的 RPC 在途锁（按 sessionId 隔离，切换会话不误锁新会话）。 */
  const [enqueuingBySession, setEnqueuingBySession] = useState<Record<string, true>>({});
  const sending = Boolean(sendingBySession[sessionId]);
  const enqueuing = Boolean(enqueuingBySession[sessionId]);
  /** 正在对账/补发的本机队首 id：超时兜底项补发前是异步对账，需防 busy 多次翻转时重复派发同一项。 */
  const localDispatchInFlightRef = useRef<string | null>(null);
  /** 本机队首自动重派退避表：itemId → { attempts, nextAt }（LOCAL_QUEUE_TICK_MS 驱动）。 */
  const localRetryRef = useRef(new Map<string, { attempts: number; nextAt: number }>());
  /** 用户主动删除的队列项 id：防止已删除项在在途 RPC 失败回包时被 resurrect 回队列。 */
  const deletedQueueIdsRef = useRef(new Set<string>());
  const activeSessionIdRef = useRef(sessionId);
  activeSessionIdRef.current = sessionId;
  const setSendingFor = useCallback((sid: string, active: boolean): void => {
    if (!sid) return;
    setSendingBySession((prev) => {
      if (Boolean(prev[sid]) === active) return prev;
      if (!active) {
        const next = { ...prev };
        delete next[sid];
        return next;
      }
      return { ...prev, [sid]: true };
    });
  }, []);
  const setEnqueuingFor = useCallback((sid: string, active: boolean): void => {
    if (!sid) return;
    setEnqueuingBySession((prev) => {
      if (Boolean(prev[sid]) === active) return prev;
      if (!active) {
        const next = { ...prev };
        delete next[sid];
        return next;
      }
      return { ...prev, [sid]: true };
    });
  }, []);
  const liveDraftRef = useRef({ sessionId, input, images, fileChips, docPayload, selectionChips, xagentDispatch });
  liveDraftRef.current = { sessionId, input, images, fileChips, docPayload, selectionChips, xagentDispatch };
  const clearSubmittedDrafts = (): void => {
    clearDrafts();
    // clearDrafts() 的 React state 清空是异步提交的；若提交前渲染未及更新、RPC 已快速失败，
    // 须同步重置 liveDraftRef，防 restoreFailedDraft 把同一份旧正文再拼进 mergedText。
    liveDraftRef.current = {
      sessionId,
      input: '',
      images: [],
      fileChips: [],
      docPayload: [],
      selectionChips: [],
      xagentDispatch: undefined,
    };
  };
  const lang: 'zh' | 'en' = isZh ? 'zh' : 'en';
  const selLabelT = selectionChipLabeler(lang);

  const migrateOptimisticPreviews = (localId: string, expectId: string, previewsList: string[], keepLocalCheck: boolean): void => {
    setPreviews((pv) => {
      const next = { ...pv };
      if (keepLocalCheck && localId in next) {
        next[expectId] = next[localId];
        delete next[localId];
      } else {
        next[expectId] = previewsList;
      }
      return next;
    });
  };

  const dropOptimisticPreviews = (localId: string): void => {
    setPreviews((pv) => {
      if (!(localId in pv)) return pv;
      const next = { ...pv };
      delete next[localId];
      return next;
    });
  };

  const stripSelMarkers = (msgText: string, sels?: readonly RaceArtifactSelection[]): string =>
    sels?.length ? extractSelections(msgText, sels, selLabelT).text : msgText;

  const restoreFailedDraft = (
    submittedSessionId: string,
    submittedRawText: string,
    submittedImgs: DraftImage[],
    submittedFiles: DraftFileRef[],
    submittedDocs: RemoteUserAttachment[],
    submittedSels: RaceArtifactSelection[],
    submittedLinks?: readonly SessionLinkDraftItem[],
    submittedXAgent?: import('@shared/xagentDispatch').XAgentDispatchSpec,
    goal = false,
  ): void => {
    const store = useRemoteStore.getState();
    const slStore = useMobileSessionLinkStore.getState();
    const liveLinks = slStore.getDraftLinks(submittedSessionId);
    const liveXAgent = store.draftXAgent[submittedSessionId];
    const cleanFailed = stripSessionLinkMarkers(stripSelMarkers(submittedRawText, submittedSels)).trim();
    const onSameSession =
      activeSessionIdRef.current === submittedSessionId &&
      liveDraftRef.current.sessionId === submittedSessionId;
    const docKey = (x: RemoteUserAttachment) =>
      `${x.name ?? ''}:${x.mime}:${x.dataBase64.length}:${x.dataBase64.slice(0, 24)}`;
    const failedLinks = goal ? [] : [...(submittedLinks ?? [])];
    const liveLinkIds = new Set(liveLinks.map((x) => x.id));
    const mergedLinks = sanitizeSessionLinkDraftItems(
      [...liveLinks, ...failedLinks.filter((x) => !liveLinkIds.has(x.id))].slice(0, MAX_SESSION_LINK_DRAFT_ITEMS),
      slStore.settings.defaultReadScope,
    );

    if (!onSameSession) {
      const liveText = store.drafts[submittedSessionId] ?? '';
      const liveStoreImgs = store.draftImages[submittedSessionId] ?? [];
      const liveStoreFiles = store.draftFiles[submittedSessionId] ?? [];
      const liveStoreDocs = store.draftDocs[submittedSessionId] ?? [];
      const liveStoreSels = store.draftSelections[submittedSessionId] ?? [];
      const mergedText = [liveText, cleanFailed].filter((s) => s.trim().length > 0).join('\n\n');
      const restoredDocs: DraftDocument[] = submittedDocs.map((d, i) => ({
        key: `sl_restored_${Date.now()}_${i}`,
        name: d.name || `document_${i + 1}`,
        mime: d.mime,
        size: Math.floor((d.dataBase64.length * 3) / 4),
        dataBase64: d.dataBase64,
      }));
      store.setDraft(submittedSessionId, mergedText);
      store.setDraftImages(
        submittedSessionId,
        appendUniqueDraftItems(liveStoreImgs, submittedImgs, (x) => x.previewUrl),
      );
      store.setDraftFiles(
        submittedSessionId,
        appendUniqueDraftItems(liveStoreFiles, submittedFiles, (x) => x.path),
      );
      store.setDraftDocs(
        submittedSessionId,
        appendUniqueDraftItems(liveStoreDocs, restoredDocs, docKey),
      );
      store.setDraftSelections(
        submittedSessionId,
        appendUniqueDraftItems(liveStoreSels, submittedSels, (x) => x.id),
      );
      store.setDraftXAgent(
        submittedSessionId,
        goal ? withoutXAgentDispatchId(liveXAgent) : withoutXAgentDispatchId(liveXAgent ?? submittedXAgent),
      );
      slStore.setDraftLinks(submittedSessionId, mergedLinks);
      return;
    }

    const live = liveDraftRef.current;
    const hasInFlightEdits = Boolean(
      live.input.trim() ||
        live.images.length > 0 ||
        live.fileChips.length > 0 ||
        live.docPayload.length > 0 ||
        live.selectionChips.length > 0 ||
        liveLinks.length > 0 ||
        liveXAgent?.targets?.length,
    );
    const mergedText = hasInFlightEdits
      ? [live.input, cleanFailed].filter((s) => s.trim().length > 0).join('\n\n')
      : cleanFailed;
    const mergedImgs = hasInFlightEdits
      ? appendUniqueDraftItems(live.images, submittedImgs, (x) => x.previewUrl)
      : submittedImgs;
    const mergedFiles = hasInFlightEdits
      ? appendUniqueDraftItems(live.fileChips, submittedFiles, (x) => x.path)
      : submittedFiles;
    const mergedDocs = hasInFlightEdits
      ? appendUniqueDraftItems(live.docPayload, submittedDocs, docKey)
      : submittedDocs;
    const mergedSels = hasInFlightEdits
      ? appendUniqueDraftItems(live.selectionChips, submittedSels, (x) => x.id)
      : submittedSels;
    const nextXAgent = goal
      ? withoutXAgentDispatchId(liveXAgent ?? live.xagentDispatch)
      : withoutXAgentDispatchId(liveXAgent ?? live.xagentDispatch ?? submittedXAgent);

    restoreDrafts(mergedText, mergedImgs, mergedFiles, mergedDocs, mergedSels);
    if (!hasInFlightEdits) {
      setGoalMode(goal && goalCapable && !mergedLinks?.length);
      if (goal && !nextXAgent?.targets?.length) setXagentOpen(false);
    }
    setDraftXAgent(submittedSessionId, nextXAgent);
    slStore.setDraftLinks(submittedSessionId, mergedLinks);
  };

  /** 桌面权威队列补拉（按显式 targetSessionId）：远端操作失败或 4005 兜底失败时重新对齐，不靠乐观残留硬撑。 */
  const refreshQueuedSnapshotFor = useCallback(
    async (targetSessionId: string): Promise<void> => {
      if (useRemoteStore.getState().connState !== 'ready') return;
      try {
        const r = await client.call<{ sessionId: string; items: RemoteQueuedItem[] }>(
          'session.getQueued',
          { sessionId: targetSessionId },
          20_000,
        );
        if (r && Array.isArray(r.items)) applyQueuedSnapshot(targetSessionId, r.items);
      } catch {
        /* 静默：下次连接/进页还会补拉 */
      }
    },
    [applyQueuedSnapshot],
  );

  const restoreFailedLocalQueueItem = (targetSessionId: string, item: QueuedMessage): void => {
    const st = useRemoteStore.getState();
    const meta = st.sessions.find((x) => x.id === targetSessionId);
    if (!meta || !!meta.archivedAt || meta.status === 'closed') return;
    if (deletedQueueIdsRef.current.has(item.id)) return;
    if (!(st.queues[targetSessionId] ?? []).some((x) => x.id === item.id)) enqueueTo(targetSessionId, item);
    const move = findLocalHeadMove(useRemoteStore.getState().queues[targetSessionId] ?? [], item.id);
    if (move) moveQueued(targetSessionId, move.from, move.to);
  };

  const pauseLocalXAgentQueueItem = (targetSessionId: string, item: QueuedMessage, notify = true): void => {
    restoreFailedLocalQueueItem(targetSessionId, item);
    localRetryRef.current.set(item.id, { attempts: 99, nextAt: Number.POSITIVE_INFINITY });
    if (notify) showToast(t('xagentQueueUnavailable'));
  };

  const awaiting = session?.status === 'awaiting';
  // 发送入口的排队边界（与桌面 session.send 预检同口径）：starting 必须直发 ——
  // 服务端会等引擎启动完成后投递 prompt；若折进队列，新建会话没有 turn.ended
  // 触发点，首条消息会滞留到引擎 idle 才派发，白白多等一整段启动时间。
  const queueBusy = !!session && (session.status === 'running' || awaiting || !!dispatching[sessionId]);
  // 桌面同款双轨：turnBusy = 可中止的回合在跑；inFlight = 广义在途
  const turnBusy = sending || queueBusy;
  // busy = 真正的进行态；closed 是「只读终态」，不算 busy
  const busy = turnBusy || (!!session && session.status === 'starting');
  const isStarting = !!session && session.status === 'starting' && !dispatching[sessionId];
  const inFlight = turnBusy || (!!session && !!dispatching[sessionId]);

  /** 实际投递：乐观上屏 → session.send（即时返回）→ 对账阶梯。 */
  const doSend = async (
    text: string,
    imgs?: { mime: string; dataBase64: string }[],
    previewsList?: string[],
    optimistic = true,
    nonceOverride?: string,
    silentError = false,
    fileAtts?: string[],
    docsArg?: RemoteUserAttachment[],
    selectionsArg?: RaceArtifactSelection[],
    xagentDispatchArg?: import('@shared/xagentDispatch').XAgentDispatchSpec,
    sessionLinksArg?: SessionLinkDraftItem[],
    targetSessionIdOverride?: string,
  ): Promise<{ ok: boolean; code?: number; nonce?: string }> => {
    const reqSessionId = targetSessionIdOverride ?? sessionId;
    const stSessions = useRemoteStore.getState();
    const targetSession =
      stSessions.sessions.find((item) => item.id === reqSessionId) ??
      (reqSessionId === sessionId ? session : undefined);
    if (!targetSession) return { ok: false };
    if (xagentDispatchArg) {
      if (!canMobileSessionTriggerXAgent(targetSession, stSessions.settings)) {
        if (!silentError) showToast(t('xagentUnavailable'));
        return { ok: false, code: 4012 };
      }
    }
    // 发送前统一判据（张数/编码完成/体积）：不可发送时绝不清空草稿、不创建乐观气泡。
    const draftIssue = imageDraftIssue(imgs ?? [], targetSession.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (draftIssue) {
      if (!silentError) {
        if (draftIssue === 'processing') showToast(t('imgProcessing'));
        else if (draftIssue === 'count') {
          showToast(t('imgMaxCount', { n: imageLimitForEngine(targetSession.engine) }));
        } else {
          showToast(t('imgTooLarge'));
        }
      }
      return { ok: false, code: -32602 };
    }
    // 文档与图片分桶校验：合并数组只用于载荷，绝不让文档吃掉图片额度。
    if (blockOnDocumentIssue(docsArg, showToast, silentError)) return { ok: false, code: -32602 };
    // 分桶各自通过后仍须查图片+文档合计整帧预算；静默重试路径不刷屏。
    if (attachmentTotalIssue(imgs, docsArg)) {
      if (!silentError) showToast(t('attachmentTooLarge'));
      return { ok: false, code: -32602 };
    }
    const nonce = nonceOverride ?? crypto.randomUUID();
    cancelSkipRef.current.delete(reqSessionId);
    setSendingFor(reqSessionId, true);
    const attachments = mergeAttachmentPayload(imgs, docsArg);
    const files: string[] | undefined = fileAtts?.length ? fileAtts : undefined;
    const sels: RaceArtifactSelection[] | undefined = selectionsArg?.length ? selectionsArg : undefined;
    const selRefs = toRemoteSelectionRefs(sels, lang);
    const localId = `pending-${nonce}`;
    if (optimistic && activeSessionIdRef.current === reqSessionId) {
      setPending((p) => [
        ...p,
        {
          kind: 'user',
          id: localId,
          turnId: -1,
          text,
          createdAt: Date.now(),
          imageCount: imgs?.length || undefined,
          documentCount: docsArg?.length || undefined,
          documentNames: docsArg?.length ? docsArg.map((d) => d.name ?? '') : undefined,
          fileAttachments: files,
          ...(selRefs ? { selections: selRefs } : {}),
          ...(xagentDispatchArg ? { xagentDispatch: xagentDispatchArg } : {}),
          ...(sessionLinksArg?.length ? { sessionLinks: sessionLinksArg } : {}),
        },
      ]);
      if (previewsList?.length) setPreviews((pv) => ({ ...pv, [localId]: previewsList }));
    }
    let expectId: string = localId;
    try {
      const bypassRaceHostLockKey = activeMobileBypassRaceHostLockKey(reqSessionId);
      const r = await client.call<{ accepted: true; messageId?: string }>(
        'session.send',
        {
          sessionId: reqSessionId,
          text,
          nonce,
          ...(attachments ? { attachments } : {}),
          ...(files ? { fileAttachments: files } : {}),
          ...(sels ? { selections: sels } : {}),
          ...(xagentDispatchArg ? { xagentDispatch: xagentDispatchArg } : {}),
          ...(sessionLinksArg?.length ? { sessionLinks: sessionLinksArg } : {}),
          ...(bypassRaceHostLockKey ? { bypassRaceHostLockKey } : {}),
        },
        sendTimeoutMs(attachments, 15_000, text),
      );
      expectId = r.messageId ?? localId;
      if (activeSessionIdRef.current === reqSessionId) {
        if (optimistic && expectId !== localId) noteIdAlias?.(localId, expectId);
        setPending((p) => {
          const hasLocal = optimistic && p.some((x) => x.id === localId);
          if (hasLocal) return p.map((x) => (x.id === localId ? { ...x, id: expectId } : x));
          return [
            ...p.filter((x) => x.id !== expectId),
            {
              kind: 'user',
              id: expectId,
              turnId: -1,
              text,
              createdAt: Date.now(),
              imageCount: imgs?.length || undefined,
              documentCount: docsArg?.length || undefined,
              documentNames: docsArg?.length ? docsArg.map((d) => d.name ?? '') : undefined,
              fileAttachments: files,
              ...(selRefs ? { selections: selRefs } : {}),
              ...(xagentDispatchArg ? { xagentDispatch: xagentDispatchArg } : {}),
              ...(sessionLinksArg?.length ? { sessionLinks: sessionLinksArg } : {}),
            },
          ];
        });
        if (previewsList?.length) {
          migrateOptimisticPreviews(localId, expectId, previewsList, optimistic);
        }
        void refetchLadder(expectId);
      }
      return { ok: true, nonce };
    } catch (err) {
      if (activeSessionIdRef.current === reqSessionId) {
        setPending((p) => p.filter((x) => x.id !== localId)); // 失败撤下气泡
        dropOptimisticPreviews(localId);
      }
      const code = err instanceof RpcError ? err.code : undefined;
      if (!silentError) {
        if (code === 4003) showToast(t('sessionClosed'));
        else if (code === -32602 && err instanceof RpcError && err.message.includes('file_attachment')) {
          const bad = (err as { data?: { path?: unknown } }).data?.path;
          const shown = typeof bad === 'string' && bad ? bad : (files?.[0] ?? '');
          showToast(shown ? t('fileOpenUnavailable', { path: shown }) : t('fileOpenUnavailable', { path: '-' }));
        } else if (code === -32602 && err instanceof RpcError && err.message.includes('attachment')) {
          showToast(attachmentSendErrorMessage(err.message));
        } else if (code === -32602 && err instanceof RpcError && err.message.includes('text too long')) {
          showToast(t('messageTooLong'));
        } else if (code === -32602 && err instanceof RpcError && err.message.includes('frame_too_large')) {
          showToast(t('messageTooLarge'));
        } else if (code === 4012) {
          showToast(t('xagentUnavailable'));
        } else if (code !== 4009) {
          showToast(t('sendFailed')); // 4009 由调用方转排队
        }
      }
      return { ok: false, code, nonce };
    } finally {
      setSendingFor(reqSessionId, false);
    }
  };

  /** 本机排队入列（RPC 委托失败/直发撞忙的兜底；持久化，刷新不丢）。 */
  const enqueueLocal = (
    text: string,
    imgs?: { mime: string; dataBase64: string }[],
    fallback?: { retryNonce?: string; fallbackForClientId?: string },
    goal?: boolean,
    files?: DraftFileRef[],
    docsArg?: RemoteUserAttachment[],
    selectionsArg?: RaceArtifactSelection[],
    xagentDispatchArg?: import('@shared/xagentDispatch').XAgentDispatchSpec,
    sessionLinksArg?: SessionLinkDraftItem[],
    targetSessionIdOverride?: string,
  ): boolean => {
    const targetSid = targetSessionIdOverride ?? sessionId;
    const sels = selectionsArg?.length ? selectionsArg : undefined;
    const selRefs = toRemoteSelectionRefs(sels, lang);
    const item: QueuedMessage = {
      id: crypto.randomUUID(),
      text,
      createdAt: Date.now(),
      imageCount: imgs?.length || undefined,
      imageDatas: imgs?.length ? imgs.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 })) : undefined,
      documentCount: docsArg?.length || undefined,
      documentDatas: docsArg?.length ? docsArg : undefined,
      fileAttachments: files?.length ? files.map((f) => f.path) : undefined,
      ...(selRefs ? { selections: selRefs } : {}),
      ...(sels ? { localSelections: sels } : {}),
      retryNonce: fallback?.retryNonce,
      fallbackForClientId: fallback?.fallbackForClientId,
      goal: goal || undefined,
      ...(xagentDispatchArg ? { xagentDispatch: xagentDispatchArg } : {}),
      ...(sessionLinksArg?.length ? { sessionLinks: sessionLinksArg } : {}),
    };
    const ok = enqueueTo(targetSid, item);
    if (ok) {
      if (xagentDispatchArg) {
        const st = useRemoteStore.getState();
        const currentSession =
          st.sessions.find((entry) => entry.id === targetSid) ?? (targetSid === sessionId ? session : undefined);
        if (!canMobileSessionTriggerXAgent(currentSession, st.settings)) {
          pauseLocalXAgentQueueItem(targetSid, item, st.settings !== null);
        }
      }
    }
    return ok;
  };

  const sendGoalSnapshot = async (
    reqSessionId: string,
    text: string,
    imgs: DraftImage[],
    files: DraftFileRef[],
    docsSnap: RemoteUserAttachment[],
    sels: RaceArtifactSelection[],
  ): Promise<void> => {
    const selRefs = toRemoteSelectionRefs(sels, lang);
    const nonce = crypto.randomUUID();
    const attachments = mergeAttachmentPayload(imgs, docsSnap);
    const fileAtts: string[] | undefined = files.length ? files.map((f) => f.path) : undefined;
    const localId = `pending-${nonce}`;
    const previewsList = imgs.length ? imgs.map((im) => im.previewUrl) : undefined;
    cancelSkipRef.current.delete(reqSessionId);
    setSendingFor(reqSessionId, true);
    if (activeSessionIdRef.current === reqSessionId) {
      setPending((p) => [
        ...p,
        {
          kind: 'user',
          id: localId,
          turnId: -1,
          text,
          createdAt: Date.now(),
          imageCount: imgs.length || undefined,
          documentCount: docsSnap.length || undefined,
          documentNames: docsSnap.length ? docsSnap.map((d) => d.name ?? '') : undefined,
          fileAttachments: fileAtts,
          ...(selRefs ? { selections: selRefs } : {}),
          sentAsGoal: true,
        },
      ]);
      if (previewsList?.length) setPreviews((pv) => ({ ...pv, [localId]: previewsList }));
    }
    try {
      const bypassRaceHostLockKey = activeMobileBypassRaceHostLockKey(reqSessionId);
      const r = await client.call<{ accepted: true; messageId?: string }>(
        'session.goalSet',
        {
          sessionId: reqSessionId,
          text,
          nonce,
          ...(attachments ? { attachments } : {}),
          ...(fileAtts ? { fileAttachments: fileAtts } : {}),
          ...(sels.length ? { selections: sels } : {}),
          ...(bypassRaceHostLockKey ? { bypassRaceHostLockKey } : {}),
        },
        sendTimeoutMs(attachments, 15_000, text),
      );
      const expectId = r.messageId ?? localId;
      if (activeSessionIdRef.current === reqSessionId) {
        if (expectId !== localId) noteIdAlias?.(localId, expectId);
        setPending((p) => {
          if (p.some((x) => x.id === localId)) return p.map((x) => (x.id === localId ? { ...x, id: expectId } : x));
          return [
            ...p.filter((x) => x.id !== expectId),
            {
              kind: 'user',
              id: expectId,
              turnId: -1,
              text,
              createdAt: Date.now(),
              imageCount: imgs.length || undefined,
              documentCount: docsSnap.length || undefined,
              documentNames: docsSnap.length ? docsSnap.map((d) => d.name ?? '') : undefined,
              fileAttachments: fileAtts,
              ...(selRefs ? { selections: selRefs } : {}),
              sentAsGoal: true,
            },
          ];
        });
        if (previewsList?.length) {
          migrateOptimisticPreviews(localId, expectId, previewsList, true);
        }
        void refetchLadder(expectId);
      }
    } catch (err) {
      if (activeSessionIdRef.current === reqSessionId) {
        setPending((p) => p.filter((x) => x.id !== localId)); // 失败撤下乐观气泡
        dropOptimisticPreviews(localId);
      }
      const code = err instanceof RpcError ? err.code : undefined;
      if (code === 4009) {
        if (enqueueLocal(text, imgs, undefined, true, files, docsSnap, sels, undefined, undefined, reqSessionId)) {
          showToast(t('queuedBusy'));
        } else {
          restoreFailedDraft(reqSessionId, text, imgs, files, docsSnap, sels, undefined, undefined, true);
        }
      } else if (code === -32000 || code === undefined) {
        if (
          enqueueLocal(
            text,
            imgs,
            { retryNonce: nonce },
            true,
            files,
            docsSnap,
            sels,
            undefined,
            undefined,
            reqSessionId,
          )
        ) {
          showToast(t('queuedUnstable'));
        } else {
          restoreFailedDraft(reqSessionId, text, imgs, files, docsSnap, sels, undefined, undefined, true);
        }
      } else {
        restoreFailedDraft(reqSessionId, text, imgs, files, docsSnap, sels, undefined, undefined, true);
        if (
          goalCapable &&
          activeSessionIdRef.current === reqSessionId &&
          !useMobileSessionLinkStore.getState().getDraftLinks(reqSessionId).length
        ) {
          setGoalMode(true);
        }
        if (code === 4003) showToast(t('sessionClosed'));
        else showToast(err instanceof RpcError && err.message ? err.message.slice(0, 100) : t('goalCreateFailed'));
      }
    } finally {
      setSendingFor(reqSessionId, false);
    }
  };

  /** Goal 直发（目标模式空闲提交）：乐观气泡 → session.goalSet → 对账阶梯。 */
  const sendGoal = async (text: string): Promise<void> => {
    const imgs = images;
    const files = fileChips;
    const docsSnap = docPayload;
    const sels = selectionChips;
    const goalIssue = imageDraftIssue(imgs, session?.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (goalIssue) {
      if (goalIssue === 'processing') showToast(t('imgProcessing'));
      else if (goalIssue === 'count') {
        showToast(t('imgMaxCount', { n: imageLimitForEngine(session?.engine) }));
      } else {
        showToast(t('imgTooLarge'));
      }
      return;
    }
    if (blockOnDocumentIssue(docsSnap, showToast)) return;
    if (blockOnAttachmentTotal(imgs, docsSnap, showToast)) return;
    const reqSessionId = sessionId;
    clearSubmittedDrafts();
    await sendGoalSnapshot(reqSessionId, text, imgs, files, docsSnap, sels);
  };

  const sendDirectSnapshot = async (
    reqSessionId: string,
    text: string,
    imgs: DraftImage[],
    files: DraftFileRef[],
    docsSnap: RemoteUserAttachment[],
    sels: RaceArtifactSelection[],
    xagent: import('@shared/xagentDispatch').XAgentDispatchSpec | undefined,
    activeLinks: SessionLinkDraftItem[] | undefined,
    opts?: { quiet?: boolean },
    rawRestoreText?: string,
  ): Promise<void> => {
    const restoreText = rawRestoreText ?? text;
    const r = await doSend(
      text,
      imgs,
      imgs.map((im) => im.previewUrl),
      opts?.quiet,
      undefined,
      false,
      files.length ? files.map((f) => f.path) : undefined,
      docsSnap.length ? docsSnap : undefined,
      sels.length ? sels : undefined,
      xagent,
      activeLinks,
      reqSessionId,
    );
    if (!r.ok) {
      if (r.code === 4009) {
        if (enqueueLocal(text, imgs, undefined, undefined, files, docsSnap, sels, xagent, activeLinks, reqSessionId)) {
          showToast(t('queuedBusy'));
        } else {
          restoreFailedDraft(reqSessionId, restoreText, imgs, files, docsSnap, sels, activeLinks, xagent, false);
        }
      } else if (r.code === -32000 || r.code === undefined) {
        if (
          enqueueLocal(
            text,
            imgs,
            { retryNonce: r.nonce },
            undefined,
            files,
            docsSnap,
            sels,
            xagent,
            activeLinks,
            reqSessionId,
          )
        ) {
          showToast(t('queuedUnstable'));
        } else {
          restoreFailedDraft(reqSessionId, restoreText, imgs, files, docsSnap, sels, activeLinks, xagent, false);
        }
      } else {
        restoreFailedDraft(reqSessionId, restoreText, imgs, files, docsSnap, sels, activeLinks, xagent, false);
      }
    }
  };

  /** 空闲直发路径：撞忙（4009 竞态）→ 本机排队；断连或超时 → 带原 nonce 入本机兜底队列。 */
  const sendDirect = async (
    text: string,
    opts?: { quiet?: boolean },
    linksArg?: SessionLinkDraftItem[],
    rawRestoreText?: string,
  ): Promise<void> => {
    const imgs = images;
    const files = fileChips;
    const docsSnap = docPayload;
    const sels = selectionChips;
    const activeLinks = linksArg !== undefined ? (linksArg.length ? linksArg : undefined) : draftSessionLinks?.length ? draftSessionLinks : undefined;
    const reqSessionId = sessionId;
    clearSubmittedDrafts();
    await sendDirectSnapshot(
      reqSessionId,
      text,
      imgs,
      files,
      docsSnap,
      sels,
      xagentDispatch,
      activeLinks,
      opts,
      rawRestoreText,
    );
  };

  /** 发送入口：空闲/starting 直接投递；running/awaiting/投递在途才委托桌面队列。 */
  const send = async (explicitText?: string): Promise<void> => {
    let text = (explicitText !== undefined ? explicitText : input).trim();
    if (isVoiceBusy()) {
      text = completeVoiceFinish(explicitText !== undefined ? explicitText : input).trim();
    }
    const rawLinks = explicitText === undefined ? (draftSessionLinks ?? []) : [];
    const activeLinks =
      rawLinks.length > 0
        ? (reconcileSessionLinkDraftArchiveStates(rawLinks, (targetId) => {
            const state = useRemoteStore.getState();
            const live = state.sessions.find((m) => m.id === targetId);
            if (live) return Boolean(live.archivedAt);
            if (Array.isArray(state.archivedSessions) && state.archivedSessions.some((m) => m.id === targetId)) {
              return true;
            }
            return undefined;
          }) ?? [])
        : [];
    if (
      !tailLoaded ||
      !tailLoadedRef.current ||
      (!text && images.length === 0 && fileChips.length === 0 && docs.length === 0 && selectionChips.length === 0 && activeLinks.length === 0) ||
      !session ||
      sending ||
      enqueuing
    ) {
      return;
    }
    const draftIssue = imageDraftIssue(images, session.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (draftIssue) {
      if (draftIssue === 'processing') showToast(t('imgProcessing'));
      else if (draftIssue === 'count') {
        showToast(t('imgMaxCount', { n: imageLimitForEngine(session.engine) }));
      } else {
        showToast(t('imgTooLarge'));
      }
      return;
    }
    if (!ensureDocsSendable()) return;
    if (blockOnAttachmentTotal(images, docPayload, showToast)) return;
    const asGoal = goalMode;
    if (asGoal && activeLinks.length > 0) {
      showToast(t('sessionLinkGoalConflictToast'));
      return;
    }
    if (activeLinks.length > 0) {
      const slStore = useMobileSessionLinkStore.getState();
      const proto = useRemoteStore.getState().settings?.sessionLinkProtocolVersion;
      const slHostSupported =
        slStore.hostSupported ||
        (typeof proto === 'number' && Number.isInteger(proto) && proto >= SESSION_LINK_MIN_PROTOCOL_VERSION);
      if (!slHostSupported) {
        showToast(t('sessionLinkProtocolMismatch'));
        return;
      }
    }
    if (asGoal && !text && selectionChips.length === 0) {
      showToast(t('goalNeedsText'));
      return;
    }
    const rawText = text;
    const linkPlan = !asGoal && activeLinks.length > 0 ? deriveSessionLinkExecutionPlan(activeLinks) : null;
    if (linkPlan?.hasDispatch && (linkPlan.rejectedDispatch || !linkPlan.dispatchTarget)) {
      showToast(t('sessionLinkDispatchFailedToast', { reason: t('failed') }));
      return;
    }
    if (linkPlan?.hasDispatch && xagentDispatch?.targets?.length) {
      showToast(t('sessionLinkXAgentConflictToast'));
      return;
    }
    if (linkPlan?.hasDispatch) {
      const dispatchCheck = validateSessionLinkDispatchInput({
        text: rawText,
        links: activeLinks,
        hasAttachments: images.length > 0 || fileChips.length > 0 || docs.length > 0,
        hasSelections: selectionChips.length > 0,
      });
      if (!dispatchCheck.ok) {
        showToast(t('sessionLinkEmptyDispatchToast'));
        return;
      }
    }
    const readLinksArg = !asGoal && activeLinks.length > 0 && !linkPlan?.hasDispatch ? [...activeLinks] : undefined;
    const asSwarm = !asGoal && !linkPlan?.hasDispatch && !!swarmMode;
    const sels = explicitText === undefined ? selectionChips : [];
    const selRefs = toRemoteSelectionRefs(sels, lang);
    if (explicitText === undefined && fileChips.length > 0) text = composeWithFileChips(text, fileChips);
    if (explicitText === undefined && sels.length > 0) text = composeWithSelections(text, sels, selLabelT);
    if (!asGoal && activeLinks.length > 0 && !text.trim()) {
      text = buildImplicitSessionLinkPrompt(text, activeLinks, lang);
    }
    if (asSwarm) text = applySwarmSlashPrefix(text);
    if (asGoal) setGoalMode(false);
    if (asSwarm) setSwarmMode?.(false);
    haptics.impact('light');
    if (linkPlan?.hasDispatch && linkPlan.dispatchTarget) {
      if (connState !== 'ready') {
        showToast(t('sendFailed'));
        return;
      }
      const submittedSessionId = sessionId;
      const submittedXAgent = xagentDispatch;
      const imgs = images;
      const files = fileChips;
      const atts = mergeAttachmentPayload(imgs, docPayload);
      const fileAtts: string[] | undefined = files.length ? files.map((f) => f.path) : undefined;
      const linksSnapshot = [...activeLinks];
      const dispatchTitle = linkPlan.dispatchTarget.targetTitle || linkPlan.dispatchTarget.targetSessionId;
      const effectiveEffort =
        effort ??
        useRemoteStore.getState().sessions.find((s) => s.id === linkPlan.dispatchTarget!.targetSessionId)?.effort;
      const fingerprint = buildSessionLinkSubmitFingerprint({
        text,
        links: linksSnapshot,
        attachmentPaths: [
          ...(atts?.map((a) => `${a.name ?? ''}:${a.mime}:${a.dataBase64}`) ?? []),
          ...(fileAtts ?? []),
        ],
        selectionKeys: sels.map((s) => s.id),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      });
      const slStore = useMobileSessionLinkStore.getState();
      const clientNonce = slStore.resolveLinkNonce(submittedSessionId, fingerprint);
      clearSubmittedDrafts();
      slStore.clearDraftLinks(submittedSessionId);
      setSendingFor(submittedSessionId, true);
      try {
        const ack = await client.call<SessionLinkDispatchAck>(
          'sessionLink.submit',
          {
            hostSessionId: submittedSessionId,
            text,
            links: linksSnapshot,
            ...(atts ? { attachments: atts } : {}),
            ...(fileAtts ? { fileAttachments: fileAtts } : {}),
            ...(sels.length ? { selections: sels } : {}),
            ...(effectiveEffort ? { effort: effectiveEffort } : {}),
            clientNonce,
          },
          sendTimeoutMs(atts, 20_000, text),
        );
        if (ack?.ok) {
          useMobileSessionLinkStore.getState().clearLinkNonce(submittedSessionId);
          showToast(t('sessionLinkDispatchSucceeded', { title: dispatchTitle }));
        } else {
          if (shouldRotateSessionLinkNonce(ack)) {
            useMobileSessionLinkStore.getState().clearLinkNonce(submittedSessionId);
          }
          restoreFailedDraft(
            submittedSessionId,
            rawText,
            imgs,
            files,
            docPayload,
            sels,
            linksSnapshot,
            submittedXAgent,
            false,
          );
          const reason = ack?.error || ack?.blockedReason || t('sendFailed');
          showToast(t('sessionLinkDispatchFailedToast', { reason }));
        }
      } catch (err) {
        restoreFailedDraft(
          submittedSessionId,
          rawText,
          imgs,
          files,
          docPayload,
          sels,
          linksSnapshot,
          submittedXAgent,
          false,
        );
        if (err instanceof RpcError && err.code === -32601) {
          showToast(t('sessionLinkProtocolMismatch'));
        } else {
          const reason = err instanceof RpcError && err.message ? err.message : t('sendFailed');
          showToast(t('sessionLinkDispatchFailedToast', { reason }));
        }
      } finally {
        setSendingFor(submittedSessionId, false);
      }
      return;
    }
    if (connState !== 'ready') {
      const xagentBlocked = !!xagentDispatch && !canTriggerXAgentNow;
      if (!enqueueLocal(text, images, undefined, asGoal, fileChips, docPayload, sels, asGoal ? undefined : xagentDispatch, readLinksArg)) return;
      clearSubmittedDrafts();
      if (!xagentBlocked || useRemoteStore.getState().settings === null) showToast(t('queuedLocal'));
      return;
    }
    if (queueBusy && !(asGoal && goalLiveEdit)) {
      const imgs = images;
      const files = fileChips;
      const docsSnap = docPayload;
      const atts = mergeAttachmentPayload(imgs, docsSnap);
      const fileAtts: string[] | undefined = files.length ? files.map((f) => f.path) : undefined;
      const queuedXAgentDispatch = asGoal ? undefined : xagentDispatch;
      if (queuedXAgentDispatch && !canTriggerXAgentNow) {
        if (enqueueLocal(text, imgs, undefined, false, files, docsSnap, sels, queuedXAgentDispatch, readLinksArg)) {
          clearSubmittedDrafts();
          if (useRemoteStore.getState().settings === null) showToast(t('queuedLocal'));
        }
        return;
      }
      const clientId = crypto.randomUUID();
      const enqueued = enqueueTo(sessionId, {
        id: clientId,
        text,
        createdAt: Date.now(),
        imageCount: imgs.length || undefined,
        imageDatas: imgs.length ? imgs.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 })) : undefined,
        documentCount: docsSnap.length || undefined,
        documentDatas: docsSnap.length ? docsSnap : undefined,
        fileAttachments: fileAtts,
        ...(selRefs ? { selections: selRefs } : {}),
        ...(sels.length ? { localSelections: sels } : {}),
        goal: asGoal || undefined,
        ...(queuedXAgentDispatch ? { xagentDispatch: queuedXAgentDispatch } : {}),
        ...(readLinksArg ? { sessionLinks: readLinksArg } : {}),
        synced: true,
      });
      if (!enqueued) return;
      const enqSessionId = sessionId;
      clearSubmittedDrafts();
      setEnqueuingFor(enqSessionId, true);
      try {
        const bypassRaceHostLockKey = activeMobileBypassRaceHostLockKey(enqSessionId);
        await client.call(
          'session.enqueue',
          {
            sessionId: enqSessionId,
            text,
            clientId,
            ...(atts ? { attachments: atts } : {}),
            ...(fileAtts ? { fileAttachments: fileAtts } : {}),
            ...(sels.length ? { selections: sels } : {}),
            ...(asGoal ? { goal: true } : {}),
            ...(queuedXAgentDispatch ? { xagentDispatch: queuedXAgentDispatch } : {}),
            ...(readLinksArg ? { sessionLinks: readLinksArg } : {}),
            ...(bypassRaceHostLockKey ? { bypassRaceHostLockKey } : {}),
          },
          sendTimeoutMs(atts, 20_000, text),
        );
        showToast(t('queuedSynced'));
      } catch (err) {
        removeQueued(enqSessionId, clientId);
        const code = err instanceof RpcError ? err.code : undefined;
        if (code === 4012) {
          restoreFailedDraft(enqSessionId, rawText, imgs, files, docsSnap, sels, readLinksArg, queuedXAgentDispatch, false);
          showToast(t('xagentUnavailable'));
        } else if (code === 4005) {
          if (asGoal) {
            void sendGoalSnapshot(enqSessionId, text, imgs, files, docsSnap, sels);
          } else {
            void sendDirectSnapshot(
              enqSessionId,
              text,
              imgs,
              files,
              docsSnap,
              sels,
              queuedXAgentDispatch,
              readLinksArg,
              { quiet: true },
              rawText,
            );
          }
        } else if (code === 4003) {
          restoreFailedDraft(enqSessionId, rawText, imgs, files, docsSnap, sels, readLinksArg, queuedXAgentDispatch, asGoal);
          showToast(t('sessionClosed'));
        } else if (code === 4009) {
          restoreFailedDraft(enqSessionId, rawText, imgs, files, docsSnap, sels, readLinksArg, queuedXAgentDispatch, asGoal);
          showToast(t('revertingRetry'));
        } else {
          const uncertain = code === -32000 || code === undefined;
          if (
            !enqueueLocal(
              text,
              imgs,
              uncertain ? { retryNonce: crypto.randomUUID(), fallbackForClientId: clientId } : undefined,
              asGoal,
              files,
              docsSnap,
              sels,
              queuedXAgentDispatch,
              readLinksArg,
              enqSessionId,
            )
          ) {
            restoreFailedDraft(
              enqSessionId,
              rawText,
              imgs,
              files,
              docsSnap,
              sels,
              readLinksArg,
              queuedXAgentDispatch,
              asGoal,
            );
          } else {
            showToast(t('queuedLocalAutoSend'));
          }
        }
      } finally {
        setEnqueuingFor(enqSessionId, false);
      }
      return;
    }
    if (asGoal) {
      void sendGoal(text);
      return;
    }
    void sendDirect(text, undefined, readLinksArg, rawText);
  };

  const stillQueued = (id: string): boolean =>
    useRemoteStore.getState().queues[sessionId]?.some((q) => q.id === id) ?? false;
  const clearLocalDispatchInFlight = (id: string): void => {
    if (localDispatchInFlightRef.current === id) localDispatchInFlightRef.current = null;
  };
  const queueActionHost = (): SessionQueueActionsHost => ({
    sessionId,
    session,
    runtime,
    connState,
    turnBusy,
    goalCapable,
    selLabelT,
    t,
    showToast,
    removeQueued,
    moveQueued,
    setQueuedSteering,
    setInput,
    setImages,
    setDraftFiles,
    setDraftSelections,
    setDocs,
    setGoalMode,
    setXagentOpen,
    inputRef,
    steeringId,
    setSteeringId,
    cancellingId,
    setCancellingId,
    localDispatchInFlightRef,
    localRetryRef,
    activeSessionIdRef,
    dispatchedIdsRef,
    steerBridgeSkipRef,
    stillQueued,
    clearLocalDispatchInFlight,
    restoreFailedLocalQueueItem,
    pauseLocalXAgentQueueItem,
    refreshQueuedSnapshot: () => refreshQueuedSnapshotFor(sessionId),
    refreshQueuedSnapshotFor,
    deleteQueuedItem,
    refetch,
    doSend,
  });

  const dispatchLocalQueued = (head: QueuedMessage): void => {
    dispatchLocalQueuedAction(queueActionHost(), head);
  };

  // 用户点过停止 → 持久扣留本机队列自动派发（对齐桌面 userStopLatch），仅由用户新发送解除。
  const prevBusyRef = useRef(busy);
  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (!wasBusy || busy || connState !== 'ready') return;
    if (cancelSkipRef.current.has(sessionId)) {
      return;
    }
    const head = queue?.[0];
    if (!head || head.synced || head.paused || head.steering || localDispatchInFlightRef.current) return;
    const rec = localRetryRef.current.get(head.id);
    if (rec && Date.now() < rec.nextAt) return;
    dispatchLocalQueued(head);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, connState]);

  const busyNowRef = useRef(false);
  busyNowRef.current = busy || enqueuing;
  const dispatchRef = useRef(dispatchLocalQueued);
  dispatchRef.current = dispatchLocalQueued;
  useEffect(() => {
    const timer = setInterval(() => {
      const st = useRemoteStore.getState();
      if (st.connState !== 'ready' || busyNowRef.current || cancelSkipRef.current.has(sessionId)) return;
      const head = st.queues[sessionId]?.[0];
      if (!head || head.synced || head.paused || head.steering || localDispatchInFlightRef.current) return;
      const now = Date.now();
      const rec = localRetryRef.current.get(head.id);
      if (rec && now < rec.nextAt) return;
      localRetryRef.current.set(head.id, {
        attempts: (rec?.attempts ?? 0) + 1,
        nextAt: now + Math.min(LOCAL_QUEUE_RETRY_MAX_MS, LOCAL_QUEUE_TICK_MS * 2 ** (rec?.attempts ?? 0)),
      });
      dispatchRef.current(head);
    }, LOCAL_QUEUE_TICK_MS);
    return () => {
      clearInterval(timer);
      localRetryRef.current.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useEffect(() => {
    if (!canTriggerXAgentNow) return;
    let unblocked = false;
    for (const [id, rec] of localRetryRef.current.entries()) {
      if (!Number.isFinite(rec.nextAt)) {
        localRetryRef.current.delete(id);
        unblocked = true;
      }
    }
    if (!unblocked) return;
    const st = useRemoteStore.getState();
    if (st.connState !== 'ready' || busyNowRef.current || cancelSkipRef.current.has(sessionId)) return;
    const head = st.queues[sessionId]?.[0];
    if (!head || head.synced || head.paused || localDispatchInFlightRef.current) return;
    const rec = localRetryRef.current.get(head.id);
    if (rec && Date.now() < rec.nextAt) return;
    dispatchRef.current(head);
  }, [sessionId, canTriggerXAgentNow]);

  /** 桌面权威队列补拉：远端操作失败时重新对齐，不靠乐观残留硬撑。 */
  const refreshQueuedSnapshot = useCallback((): Promise<void> => {
    return refreshQueuedSnapshotFor(sessionId);
  }, [refreshQueuedSnapshotFor, sessionId]);

  /** 删除队列项：synced 项先本地乐观移除再转发桌面。 */
  const deleteQueuedItem = async (q: QueuedMessage): Promise<void> => {
    haptics.impact('light');
    if (q.synced && connState !== 'ready') {
      showToast(t('offlineDeleteSync'));
      return;
    }
    deletedQueueIdsRef.current.add(q.id);
    removeQueued(sessionId, q.id);
    if (!q.synced) return;
    try {
      await client.call('session.removeQueued', { sessionId, id: q.id });
    } catch {
      showToast(t('deleteSyncFailed'));
      void refreshQueuedSnapshot();
    }
  };

  /** 编辑队列项：回填输入框并移出队列。 */
  const editQueuedItem = (q: QueuedMessage): void => {
    editQueuedItemAction(queueActionHost(), q);
  };

  /** Steer：synced 项转发桌面 QueuePanel 同款全语义；本机项走 session.steerQueued。 */
  const steerQueuedItem = async (q: QueuedMessage): Promise<void> => {
    await steerQueuedItemAction(queueActionHost(), q);
  };

  /** 撤回一条「引导中」的 steer。 */
  const cancelQueuedItem = async (q: QueuedMessage): Promise<void> => {
    await cancelQueuedItemAction(queueActionHost(), q);
  };

  return {
    sending,
    enqueuing,
    queueBusy,
    turnBusy,
    busy,
    isStarting,
    inFlight,
    awaiting,
    doSend,
    send,
    refreshQueuedSnapshot,
    deleteQueuedItem,
    editQueuedItem,
    steerQueuedItem,
    cancelQueuedItem,
  };
}
