import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { composeWithFileChips, extractFileChips } from '@shared/fileChips';
import { MOBILE_IMAGE_BASE64_MAX, imageDraftIssue, imageLimitForEngine } from '@shared/mobileImagePolicy';
import {
  composeWithSelections,
  extractSelections,
  fromSelectionArtifactKind,
  parseRaceArtifactRefPath,
  selectionChipLabeler,
  toRemoteSelectionRefs,
} from '@shared/selectionChips';
import type { RaceArtifactSelection, SteerCancelResult } from '@shared/types';
import { useT } from '../../i18n';
import { RpcError } from '../../rpc/client';
import type {
  RemoteMessage,
  RemoteQueuedItem,
  RemoteSteerQueuedResult,
  RemoteUserAttachment,
  SessionRuntimeView,
  SessionSummary,
} from '../../rpc/protocol';
import {
  attachmentSendErrorMessage,
  attachmentTotalIssue,
  blockOnAttachmentTotal,
  blockOnDocumentIssue,
  documentDraftIssue,
  draftDocumentsFromPayload,
  mergeAttachmentPayload,
} from '../../services/attachments';
import { restoreQueuedDocuments } from '../../hooks/useDocumentDrafts';
import { haptics } from '../../services/haptics';
import { sendTimeoutMs } from '../../services/images';
import {
  client,
  useRemoteStore,
  workspaceFileRefs,
  type DraftDocument,
  type DraftFileRef,
  type LocalImage as DraftImage,
  type QueuedMessage,
} from '../../store/remoteStore';
import { LOCAL_QUEUE_RETRY_MAX_MS, LOCAL_QUEUE_TICK_MS } from './sessionScrollHelpers';

export interface UseSessionSendAndQueueParams {
  sessionId: string;
  session: SessionSummary | undefined;
  runtime: SessionRuntimeView | undefined;
  isZh: boolean;
  tailLoaded: boolean;
  tailLoadedRef: MutableRefObject<boolean>;
  goalMode: boolean;
  setGoalMode: Dispatch<SetStateAction<boolean>>;
  goalCapable: boolean;
  goalLiveEdit: boolean;
  cancelSkipRef: MutableRefObject<boolean>;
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
}

export interface UseSessionSendAndQueueResult {
  sending: boolean;
  setSending: Dispatch<SetStateAction<boolean>>;
  enqueuing: boolean;
  setEnqueuing: Dispatch<SetStateAction<boolean>>;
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
  refetch,
  refetchLadder,
  setQueueExpanded,
  steeringId,
  setSteeringId,
  cancellingId,
  setCancellingId,
  dispatchedIdsRef,
  steerBridgeSkipRef,
  queue,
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

  const [sending, setSending] = useState(false);
  /** busy 路径 session.enqueue 的 RPC 在途锁：防快速连点产生重复排队项。 */
  const [enqueuing, setEnqueuing] = useState(false);
  /** 正在对账/补发的本机队首 id：超时兜底项补发前是异步对账，需防 busy 多次翻转时重复派发同一项。 */
  const localDispatchInFlightRef = useRef<string | null>(null);
  /** 本机队首自动重派退避表：itemId → { attempts, nextAt }（LOCAL_QUEUE_TICK_MS 驱动）。 */
  const localRetryRef = useRef(new Map<string, { attempts: number; nextAt: number }>());
  /** 用户主动删除的队列项 id：防止已删除项在在途 RPC 失败回包时被 resurrect 回队列。 */
  const deletedQueueIdsRef = useRef(new Set<string>());
  const activeSessionIdRef = useRef(sessionId);
  activeSessionIdRef.current = sessionId;
  const lang: 'zh' | 'en' = isZh ? 'zh' : 'en';
  const selLabelT = selectionChipLabeler(lang);

  const stripSelMarkers = (msgText: string, sels?: readonly RaceArtifactSelection[]): string =>
    sels?.length ? extractSelections(msgText, sels, selLabelT).text : msgText;

  const restoreDraftClean = (
    msgText: string,
    imgs: DraftImage[],
    files: DraftFileRef[],
    docList: RemoteUserAttachment[],
    sels?: RaceArtifactSelection[],
  ): void => {
    restoreDrafts(stripSelMarkers(msgText, sels), imgs, files, docList, sels);
  };

  const resolveQueueRaceSelections = (
    q: Pick<QueuedMessage, 'localSelections' | 'selections'>,
  ): RaceArtifactSelection[] => {
    if (q.localSelections?.length) return q.localSelections;
    if (!q.selections?.length) return [];
    const out: RaceArtifactSelection[] = [];
    const artifacts = useRemoteStore.getState().raceArtifacts;
    const loadRaceArtifact = useRemoteStore.getState().loadRaceArtifact;
    for (const ref of q.selections) {
      if (ref.kind !== 'race_artifact') continue;
      const parsed = parseRaceArtifactRefPath(ref.path);
      if (!parsed) continue;
      const remoteKind = fromSelectionArtifactKind(parsed.artifactKind);
      const cached = artifacts[`${parsed.raceId}:${remoteKind}`] ?? '';
      if (!cached) void loadRaceArtifact(parsed.raceId, remoteKind);
      const rawRange = ref.rangeLabel?.trim() ?? '';
      const roleLabel = rawRange.startsWith('(') && rawRange.endsWith(')') ? rawRange.slice(1, -1) : rawRange || undefined;
      out.push({
        id: ref.id,
        kind: 'race_artifact',
        raceId: parsed.raceId,
        artifactKind: parsed.artifactKind,
        title: ref.name,
        ...(roleLabel ? { roleLabel } : {}),
        text: cached,
      });
    }
    return out;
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
    if ((st.queues[targetSessionId] ?? []).some((x) => x.id === item.id)) return;
    enqueueTo(targetSessionId, item);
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
  ): Promise<{ ok: boolean; code?: number; nonce?: string }> => {
    if (!session) return { ok: false };
    // 发送前统一判据（张数/编码完成/体积）：不可发送时绝不清空草稿、不创建乐观气泡。
    const draftIssue = imageDraftIssue(imgs ?? [], session.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (draftIssue) {
      if (!silentError) {
        if (draftIssue === 'processing') showToast('图片处理中，请稍候');
        else if (draftIssue === 'count') {
          showToast(isZh ? `最多 ${imageLimitForEngine(session.engine)} 张` : `Max ${imageLimitForEngine(session.engine)}`);
        } else {
          showToast(isZh ? '图片总体积过大，请移除部分图片或分两条发送' : 'Images are too large — remove some or split into two messages');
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
    setSending(true);
    const attachments = mergeAttachmentPayload(imgs, docsArg);
    const files: string[] | undefined = fileAtts?.length ? fileAtts : undefined;
    const sels: RaceArtifactSelection[] | undefined = selectionsArg?.length ? selectionsArg : undefined;
    const selRefs = toRemoteSelectionRefs(sels, lang);
    const localId = `pending-${nonce}`;
    if (optimistic) {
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
        },
      ]);
      if (previewsList?.length) setPreviews((pv) => ({ ...pv, [localId]: previewsList }));
    }
    let expectId: string = localId;
    try {
      const r = await client.call<{ accepted: true; messageId?: string }>(
        'session.send',
        {
          sessionId,
          text,
          nonce,
          ...(attachments ? { attachments } : {}),
          ...(files ? { fileAttachments: files } : {}),
          ...(sels ? { selections: sels } : {}),
        },
        sendTimeoutMs(attachments, 15_000, text),
      );
      expectId = r.messageId ?? localId;
      if (optimistic) {
        setPending((p) => p.map((x) => (x.id === localId ? { ...x, id: expectId } : x)));
        setPreviews((pv) => {
          if (!(localId in pv)) return pv;
          const next = { ...pv, [expectId]: pv[localId] };
          delete next[localId];
          return next;
        });
      } else {
        setPending((p) => [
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
          },
        ]);
        if (previewsList?.length) setPreviews((pv) => ({ ...pv, [expectId]: previewsList }));
      }
      void refetchLadder(expectId);
      return { ok: true, nonce };
    } catch (err) {
      setPending((p) => p.filter((x) => x.id !== localId)); // 失败撤下气泡
      setPreviews((pv) => {
        if (!(localId in pv)) return pv;
        const next = { ...pv };
        delete next[localId];
        return next;
      });
      const code = err instanceof RpcError ? err.code : undefined;
      if (!silentError) {
        if (code === 4003) showToast('会话已关闭');
        else if (code === -32602 && err instanceof RpcError && err.message.includes('file_attachment')) {
          const bad = (err as { data?: { path?: unknown } }).data?.path;
          const shown = typeof bad === 'string' && bad ? bad : (files?.[0] ?? '');
          showToast(shown ? t('fileOpenUnavailable', { path: shown }) : t('fileOpenUnavailable', { path: '-' }));
        } else if (code === -32602 && err instanceof RpcError && err.message.includes('attachment')) {
          showToast(attachmentSendErrorMessage(err.message));
        } else if (code === -32602 && err instanceof RpcError && err.message.includes('text too long')) {
          showToast(isZh ? '内容过长，超出单条消息上限' : 'Message too long');
        } else if (code === -32602 && err instanceof RpcError && err.message.includes('frame_too_large')) {
          showToast(isZh ? '内容过大，请分两条发送' : 'Message too large — split it up');
        } else if (code !== 4009) {
          showToast('发送失败，请重试'); // 4009 由调用方转排队
        }
      }
      return { ok: false, code, nonce };
    } finally {
      setSending(false);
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
  ): boolean => {
    const sels = selectionsArg?.length ? selectionsArg : undefined;
    const selRefs = toRemoteSelectionRefs(sels, lang);
    const ok = enqueueTo(sessionId, {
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
    });
    if (ok) setQueueExpanded(true);
    return ok;
  };

  /** Goal 直发（目标模式空闲提交）：乐观气泡 → session.goalSet → 对账阶梯。 */
  const sendGoal = async (text: string): Promise<void> => {
    const imgs = images;
    const files = fileChips;
    const sels = selectionChips;
    const selRefs = toRemoteSelectionRefs(sels, lang);
    const goalIssue = imageDraftIssue(imgs, session?.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (goalIssue) {
      if (goalIssue === 'processing') showToast('图片处理中，请稍候');
      else if (goalIssue === 'count') {
        showToast(isZh ? `最多 ${imageLimitForEngine(session?.engine)} 张` : `Max ${imageLimitForEngine(session?.engine)}`);
      } else {
        showToast(isZh ? '图片总体积过大，请移除部分图片或分两条发送' : 'Images are too large — remove some or split into two messages');
      }
      return;
    }
    if (blockOnDocumentIssue(docPayload, showToast)) return;
    if (blockOnAttachmentTotal(imgs, docPayload, showToast)) return;
    clearDrafts();
    const nonce = crypto.randomUUID();
    const attachments = mergeAttachmentPayload(imgs, docPayload);
    const fileAtts: string[] | undefined = files.length ? files.map((f) => f.path) : undefined;
    const localId = `pending-${nonce}`;
    setSending(true);
    setPending((p) => [
      ...p,
      {
        kind: 'user',
        id: localId,
        turnId: -1,
        text,
        createdAt: Date.now(),
        imageCount: imgs.length || undefined,
        documentCount: docPayload.length || undefined,
        documentNames: docPayload.length ? docPayload.map((d) => d.name ?? '') : undefined,
        fileAttachments: fileAtts,
        ...(selRefs ? { selections: selRefs } : {}),
        sentAsGoal: true,
      },
    ]);
    try {
      const r = await client.call<{ accepted: true; messageId?: string }>(
        'session.goalSet',
        {
          sessionId,
          text,
          nonce,
          ...(attachments ? { attachments } : {}),
          ...(fileAtts ? { fileAttachments: fileAtts } : {}),
          ...(sels.length ? { selections: sels } : {}),
        },
        sendTimeoutMs(attachments, 15_000, text),
      );
      const expectId = r.messageId ?? localId;
      setPending((p) => p.map((x) => (x.id === localId ? { ...x, id: expectId } : x)));
      void refetchLadder(expectId);
    } catch (err) {
      setPending((p) => p.filter((x) => x.id !== localId)); // 失败撤下乐观气泡
      const code = err instanceof RpcError ? err.code : undefined;
      if (code === 4009) {
        if (enqueueLocal(text, imgs, undefined, true, files, docPayload, sels)) showToast('会话正忙 · 已加入队列');
        else restoreDraftClean(text, imgs, files, docPayload, sels);
      } else if (code === -32000 || code === undefined) {
        if (enqueueLocal(text, imgs, { retryNonce: nonce }, true, files, docPayload, sels)) showToast('连接不稳定 · 已加入队列');
        else restoreDraftClean(text, imgs, files, docPayload, sels);
      } else {
        restoreDraftClean(text, imgs, files, docPayload, sels);
        if (goalCapable) setGoalMode(true);
        if (code === 4003) showToast('会话已关闭');
        else showToast(err instanceof RpcError && err.message ? err.message.slice(0, 100) : (isZh ? '目标创建失败，请重试' : 'Failed to set goal'));
      }
    } finally {
      setSending(false);
    }
  };

  /** 空闲直发路径：撞忙（4009 竞态）→ 本机排队；断连或超时 → 带原 nonce 入本机兜底队列。 */
  const sendDirect = async (text: string, opts?: { quiet?: boolean }): Promise<void> => {
    const imgs = images;
    const files = fileChips;
    const sels = selectionChips;
    clearDrafts();
    const r = await doSend(
      text,
      imgs,
      imgs.map((im) => im.previewUrl),
      opts?.quiet,
      undefined,
      false,
      files.length ? files.map((f) => f.path) : undefined,
      docPayload.length ? docPayload : undefined,
      sels.length ? sels : undefined,
    );
    if (!r.ok) {
      if (r.code === 4009) {
        if (enqueueLocal(text, imgs, undefined, undefined, files, docPayload, sels)) showToast('会话正忙 · 已加入队列');
        else restoreDraftClean(text, imgs, files, docPayload, sels);
      } else if (r.code === -32000 || r.code === undefined) {
        if (enqueueLocal(text, imgs, { retryNonce: r.nonce }, undefined, files, docPayload, sels)) showToast('连接不稳定 · 已加入队列');
        else restoreDraftClean(text, imgs, files, docPayload, sels);
      } else {
        restoreDraftClean(text, imgs, files, docPayload, sels);
      }
    }
  };

  /** 发送入口：空闲/starting 直接投递；running/awaiting/投递在途才委托桌面队列。 */
  const send = async (explicitText?: string): Promise<void> => {
    let text = (explicitText !== undefined ? explicitText : input).trim();
    if (isVoiceBusy()) {
      text = completeVoiceFinish(explicitText !== undefined ? explicitText : input).trim();
    }
    if (!tailLoaded || !tailLoadedRef.current || (!text && images.length === 0 && fileChips.length === 0 && docs.length === 0 && selectionChips.length === 0) || !session || sending || enqueuing) {
      return;
    }
    const draftIssue = imageDraftIssue(images, session.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (draftIssue) {
      if (draftIssue === 'processing') showToast('图片处理中，请稍候');
      else if (draftIssue === 'count') {
        showToast(isZh ? `最多 ${imageLimitForEngine(session.engine)} 张` : `Max ${imageLimitForEngine(session.engine)}`);
      } else {
        showToast(isZh ? '图片总体积过大，请移除部分图片或分两条发送' : 'Images are too large — remove some or split into two messages');
      }
      return;
    }
    if (!ensureDocsSendable()) return;
    if (blockOnAttachmentTotal(images, docPayload, showToast)) return;
    const asGoal = goalMode;
    if (asGoal && !text && selectionChips.length === 0) {
      showToast(t('goalNeedsText'));
      return;
    }
    const sels = explicitText === undefined ? selectionChips : [];
    const selRefs = toRemoteSelectionRefs(sels, lang);
    if (explicitText === undefined && fileChips.length > 0) text = composeWithFileChips(text, fileChips);
    if (explicitText === undefined && sels.length > 0) text = composeWithSelections(text, sels, selLabelT);
    if (asGoal) setGoalMode(false);
    haptics.impact('light');
    if (connState !== 'ready') {
      if (!enqueueLocal(text, images, undefined, asGoal, fileChips, docPayload, sels)) return;
      clearDrafts();
      showToast('未连接 · 已加入本机队列');
      return;
    }
    if (queueBusy && !(asGoal && goalLiveEdit)) {
      const imgs = images;
      const files = fileChips;
      const atts = mergeAttachmentPayload(imgs, docPayload);
      const fileAtts: string[] | undefined = files.length ? files.map((f) => f.path) : undefined;
      const clientId = crypto.randomUUID();
      const enqueued = enqueueTo(sessionId, {
        id: clientId,
        text,
        createdAt: Date.now(),
        imageCount: imgs.length || undefined,
        imageDatas: imgs.length ? imgs.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 })) : undefined,
        documentCount: docPayload.length || undefined,
        documentDatas: docPayload.length ? docPayload : undefined,
        fileAttachments: fileAtts,
        ...(selRefs ? { selections: selRefs } : {}),
        ...(sels.length ? { localSelections: sels } : {}),
        goal: asGoal || undefined,
        synced: true,
      });
      if (!enqueued) return;
      setQueueExpanded(true);
      clearDrafts();
      setEnqueuing(true);
      try {
        await client.call(
          'session.enqueue',
          {
            sessionId,
            text,
            clientId,
            ...(atts ? { attachments: atts } : {}),
            ...(fileAtts ? { fileAttachments: fileAtts } : {}),
            ...(sels.length ? { selections: sels } : {}),
            ...(asGoal ? { goal: true } : {}),
          },
          sendTimeoutMs(atts, 20_000, text),
        );
        showToast('已加入队列 · 桌面同步可见');
      } catch (err) {
        removeQueued(sessionId, clientId);
        const code = err instanceof RpcError ? err.code : undefined;
        if (code === 4005) {
          if (asGoal) void sendGoal(text);
          else void sendDirect(text, { quiet: true });
        } else if (code === 4003) {
          restoreDraftClean(text, imgs, files, docPayload, sels);
          showToast('会话已关闭');
        } else if (code === 4009) {
          restoreDraftClean(text, imgs, files, docPayload, sels);
          showToast('会话正在回退，请稍候再试');
        } else {
          const uncertain = code === -32000 || code === undefined;
          if (!enqueueLocal(text, imgs, uncertain ? { retryNonce: crypto.randomUUID(), fallbackForClientId: clientId } : undefined, asGoal, files, docPayload, sels)) {
            restoreDraftClean(text, imgs, files, docPayload, sels);
          } else {
            showToast('已加入本机队列 · 回合结束自动发送');
          }
        }
      } finally {
        setEnqueuing(false);
      }
      return;
    }
    if (asGoal) {
      void sendGoal(text);
      return;
    }
    void sendDirect(text);
  };

  const stillQueued = (id: string): boolean =>
    useRemoteStore.getState().queues[sessionId]?.some((q) => q.id === id) ?? false;
  const clearLocalDispatchInFlight = (id: string): void => {
    if (localDispatchInFlightRef.current === id) localDispatchInFlightRef.current = null;
  };
  const dispatchLocalQueued = (head: QueuedMessage): void => {
    if (localDispatchInFlightRef.current === head.id) return;
    const headSels = resolveQueueRaceSelections(head);
    if ((head.documentCount ?? 0) > 0 && !head.documentDatas?.length) {
      const restored = extractFileChips(head.text, head.fileAttachments ?? []);
      const restoredSels = extractSelections(restored.text, headSels, selLabelT);
      setInput(restoredSels.text);
      if (restored.chips.length) setDraftFiles(sessionId, restored.chips);
      if (restoredSels.selections.length) setDraftSelections?.(sessionId, restoredSels.selections);
      if (head.imageDatas?.length) {
        setImages(
          head.imageDatas.map((im) => ({
            mime: im.mime,
            dataBase64: im.dataBase64,
            previewUrl: `data:${im.mime};base64,${im.dataBase64}`,
          })),
        );
      }
      removeQueued(sessionId, head.id);
      showToast(t('attachmentQueueDocsLost'));
      return;
    }
    localDispatchInFlightRef.current = head.id;
    const resendGoal = async (): Promise<{ ok: boolean; code?: number }> => {
      const merged = mergeAttachmentPayload(head.imageDatas, head.documentDatas);
      if (
        imageDraftIssue(head.imageDatas ?? [], session?.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX }) ||
        documentDraftIssue(head.documentDatas ?? []) ||
        attachmentTotalIssue(head.imageDatas, head.documentDatas)
      ) {
        return { ok: false, code: -32602 };
      }
      try {
        await client.call(
          'session.goalSet',
          {
            sessionId,
            text: head.text,
            nonce: head.retryNonce ?? crypto.randomUUID(),
            ...(merged ? { attachments: merged } : {}),
            ...(head.fileAttachments?.length ? { fileAttachments: head.fileAttachments } : {}),
            ...(headSels.length ? { selections: headSels } : {}),
          },
          sendTimeoutMs(merged, 15_000, head.text),
        );
        return { ok: true };
      } catch (err) {
        return { ok: false, code: err instanceof RpcError ? err.code : undefined };
      }
    };
    const sendHead = (): void => {
      const reqSessionId = sessionId;
      if (!stillQueued(head.id)) {
        clearLocalDispatchInFlight(head.id);
        return;
      }
      dispatchedIdsRef.current.add(head.id);
      removeQueued(reqSessionId, head.id);
      clearLocalDispatchInFlight(head.id);
      const attempt = head.goal
        ? resendGoal()
        : doSend(head.text, head.imageDatas, undefined, true, head.retryNonce, true, head.fileAttachments, head.documentDatas, headSels.length ? headSels : undefined);
      void attempt.then((r) => {
        if (r.ok) return;
        const attempts = localRetryRef.current.get(head.id)?.attempts ?? 0;
        if (r.code === 4003 || r.code === -32602) {
          const restored = extractFileChips(head.text, head.fileAttachments ?? []);
          const restoredSels = extractSelections(restored.text, headSels, selLabelT);
          const st = useRemoteStore.getState();
          if (activeSessionIdRef.current === reqSessionId) {
            setInput(restoredSels.text);
            if (restored.chips.length) setDraftFiles(reqSessionId, restored.chips);
            if (restoredSels.selections.length) setDraftSelections?.(reqSessionId, restoredSels.selections);
            if (head.imageDatas?.length) {
              setImages(
                head.imageDatas.map((im) => ({
                  mime: im.mime,
                  dataBase64: im.dataBase64,
                  previewUrl: `data:${im.mime};base64,${im.dataBase64}`,
                })),
              );
            }
            if (head.documentDatas?.length) setDocs(draftDocumentsFromPayload(head.documentDatas));
          } else {
            st.setDraft(reqSessionId, restoredSels.text);
            if (restored.chips.length) setDraftFiles(reqSessionId, restored.chips);
            if (restoredSels.selections.length) st.setDraftSelections(reqSessionId, restoredSels.selections);
            if (head.imageDatas?.length) {
              st.setDraftImages(
                reqSessionId,
                head.imageDatas.map((im) => ({
                  mime: im.mime,
                  dataBase64: im.dataBase64,
                  previewUrl: `data:${im.mime};base64,${im.dataBase64}`,
                })),
              );
            }
          }
          showToast(r.code === 4003 ? '会话已关闭，内容已回填输入框' : t('attachmentResendBlocked'));
          return;
        }
        if (head.synced) {
          void refreshQueuedSnapshotFor(reqSessionId);
        } else {
          restoreFailedLocalQueueItem(reqSessionId, head);
        }
        if (r.code !== 4009 && attempts <= 1) showToast('队首发送失败，稍后重试');
      });
    };
    if (!head.retryNonce) {
      sendHead();
      return;
    }
    void (async () => {
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 700));
          if (!stillQueued(head.id)) return;
          const ok = await refetch(undefined);
          if (!stillQueued(head.id)) return;
          if (ok) {
            sendHead();
            return;
          }
        }
        sendHead();
      } finally {
        clearLocalDispatchInFlight(head.id);
      }
    })();
  };

  // 用户刚点过停止 → 跳过一次自动派发（同桌面语义），标记消费即清。
  const prevBusyRef = useRef(busy);
  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (!wasBusy || busy || connState !== 'ready') return;
    if (cancelSkipRef.current) {
      cancelSkipRef.current = false;
      return;
    }
    const head = queue?.[0];
    if (!head || head.synced) return;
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
      if (st.connState !== 'ready' || busyNowRef.current || cancelSkipRef.current) return;
      const head = st.queues[sessionId]?.[0];
      if (!head || head.synced || localDispatchInFlightRef.current) return;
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

  /** 桌面权威队列补拉：远端操作失败时重新对齐，不靠乐观残留硬撑。 */
  const refreshQueuedSnapshot = useCallback((): Promise<void> => {
    return refreshQueuedSnapshotFor(sessionId);
  }, [refreshQueuedSnapshotFor, sessionId]);

  /** 删除队列项：synced 项先本地乐观移除再转发桌面。 */
  const deleteQueuedItem = async (q: QueuedMessage): Promise<void> => {
    haptics.impact('light');
    if (q.synced && connState !== 'ready') {
      showToast('未连接，无法同步删除');
      return;
    }
    deletedQueueIdsRef.current.add(q.id);
    removeQueued(sessionId, q.id);
    if (!q.synced) return;
    try {
      await client.call('session.removeQueued', { sessionId, id: q.id });
    } catch {
      showToast('删除未能同步到桌面');
      void refreshQueuedSnapshot();
    }
  };

  /** 编辑队列项：回填输入框并移出队列。 */
  const editQueuedItem = (q: QueuedMessage): void => {
    haptics.impact('light');
    if (q.synced && connState !== 'ready') {
      showToast('未连接，无法同步编辑');
      return;
    }
    const fileRefs = workspaceFileRefs(q.fileAttachments) ?? [];
    const restored = extractFileChips(q.text, fileRefs);
    const raceSels = resolveQueueRaceSelections(q);
    const restoredSels = extractSelections(restored.text, raceSels, selLabelT);
    setInput(restoredSels.text);
    setDraftFiles(sessionId, restored.chips);
    setDraftSelections?.(sessionId, restoredSels.selections);
    if (fileRefs.length > restored.chips.length) showToast(t('documentsQueuedOnDesktop'));
    if (q.goal && goalCapable) setGoalMode(true);
    if (q.imageDatas?.length) {
      setImages(
        q.imageDatas.map((im) => ({
          mime: im.mime,
          dataBase64: im.dataBase64,
          previewUrl: `data:${im.mime};base64,${im.dataBase64}`,
        })),
      );
    } else {
      setImages([]);
      if (q.imageCount) showToast('图片附件保留在桌面队列中，仅回填了正文');
    }
    restoreQueuedDocuments(q.documentDatas, q.documentCount, setDocs, showToast);
    void deleteQueuedItem(q);
    inputRef.current?.focus();
  };

  /** Steer：synced 项转发桌面 QueuePanel 同款全语义；本机项走 session.steerQueued。 */
  const steerQueuedItem = async (q: QueuedMessage): Promise<void> => {
    if (steeringId || q.steering || !session) return;
    haptics.impact('light');
    const steerCapable = runtime?.capabilities?.steer ?? true;
    if (!steerCapable && (turnBusy || session.status === 'starting')) {
      const list = useRemoteStore.getState().queues[sessionId] ?? [];
      const from = list.findIndex((x) => x.id === q.id);
      if (from <= 0) {
        showToast('当前引擎不支持即时引导；已在队首，本轮结束后自动发送');
        return;
      }
      moveQueued(sessionId, from, 0);
      if (q.synced && connState === 'ready') {
        try {
          await client.call('session.moveQueued', { sessionId, id: q.id, to: 0 }, 30_000);
        } catch {
          void refreshQueuedSnapshot();
        }
      }
      showToast(connState === 'ready' ? '已插队到队首，本轮结束后自动发送' : '未连接 · 已插队到队首');
      return;
    }
    setSteeringId(q.id);
    setQueuedSteering(sessionId, q.id, true, false);
    try {
      if (q.synced) {
        await client.call<RemoteSteerQueuedResult>('session.steerQueued', { sessionId, id: q.id, text: q.text, synced: true }, 120_000);
        showToast('已请求引导');
        void refreshQueuedSnapshot();
        return;
      }
      if (connState !== 'ready') {
        const list = useRemoteStore.getState().queues[sessionId] ?? [];
        const from = list.findIndex((x) => x.id === q.id);
        if (from > 0) moveQueued(sessionId, from, 0);
        setQueuedSteering(sessionId, q.id, false, false);
        showToast('未连接 · 已插队到队首');
        return;
      }
      const attachments = mergeAttachmentPayload(q.imageDatas, q.documentDatas);
      const fileRefs = workspaceFileRefs(q.fileAttachments);
      const steerSels = resolveQueueRaceSelections(q);
      const r = await client.call<RemoteSteerQueuedResult>(
        'session.steerQueued',
        { sessionId, id: q.id, text: q.text, ...(attachments ? { attachments } : {}), ...(fileRefs?.length ? { fileAttachments: fileRefs } : {}), ...(steerSels.length ? { selections: steerSels } : {}) },
        120_000,
      );
      if (r?.steered) {
        dispatchedIdsRef.current.add(q.id);
        removeQueued(sessionId, q.id);
        showToast('已注入当前任务');
      } else {
        setQueuedSteering(sessionId, q.id, false, false);
        const list = useRemoteStore.getState().queues[sessionId] ?? [];
        const from = list.findIndex((x) => x.id === q.id);
        if (from > 0) {
          moveQueued(sessionId, from, 0);
          showToast('已插队到队首，本轮结束后自动发送');
        } else {
          showToast('当前引擎不支持即时引导；已在队首，本轮结束后自动发送');
        }
      }
    } catch (err) {
      const rpcPending = q.synced && err instanceof RpcError && err.code === -32000 && err.message === 'timeout';
      if (!rpcPending) setQueuedSteering(sessionId, q.id, false);
      if (rpcPending) {
        showToast('已请求引导');
        void refreshQueuedSnapshot();
      } else if (err instanceof RpcError && err.code === 4005) {
        const reqSessionId = sessionId;
        steerBridgeSkipRef.current.add(q.id);
        dispatchedIdsRef.current.add(q.id);
        removeQueued(reqSessionId, q.id);
        void doSend(q.text, q.imageDatas, undefined, true, q.retryNonce, undefined, q.fileAttachments, q.documentDatas).then((r) => {
          if (r.ok) return;
          if (q.synced) {
            void refreshQueuedSnapshotFor(reqSessionId);
          } else {
            restoreFailedLocalQueueItem(reqSessionId, q);
          }
        });
        showToast('会话空闲 · 已直接发送');
      } else if (err instanceof RpcError && err.code === 4009) {
        showToast('会话正在回退，请稍候再试');
      } else {
        showToast('引导失败，请重试');
        void refreshQueuedSnapshot();
      }
    } finally {
      setSteeringId(null);
    }
  };

  /** 撤回一条「引导中」的 steer。 */
  const cancelQueuedItem = async (q: QueuedMessage): Promise<void> => {
    if (!session || cancellingId || steeringId === q.id || !q.steering || q.steerAcked === false) return;
    if (runtime?.capabilities?.steerCancel !== true) return;
    haptics.impact('light');
    setCancellingId(q.id);
    try {
      const r = await client.call<{ ok: true; result: SteerCancelResult }>(
        'session.cancelSteer',
        { sessionId, messageId: q.id },
        30_000,
      );
      const result = r?.result;
      if (result === 'cancelled') {
        setQueuedSteering(sessionId, q.id, false, false);
        showToast('已撤回引导，已回到队列');
      } else if (result === 'consumed') {
        showToast('已进入当前回合，无法撤回');
      } else if (result === 'unsupported') {
        showToast('当前引擎不支持撤回引导');
        void refreshQueuedSnapshot();
      } else {
        showToast('撤回失败，请稍后重试');
        void refreshQueuedSnapshot();
      }
    } catch (err) {
      if (err instanceof RpcError && err.code === 4009) showToast('会话正在回退，请稍候再试');
      else showToast('撤回失败，请稍后重试');
      void refreshQueuedSnapshot();
    } finally {
      setCancellingId(null);
    }
  };

  return {
    sending,
    setSending,
    enqueuing,
    setEnqueuing,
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
