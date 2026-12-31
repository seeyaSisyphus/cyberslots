import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import { extractFileChips } from '@shared/fileChips';
import { raceArtifactCacheKey } from '@shared/raceArtifactCacheKey';
import { MOBILE_IMAGE_BASE64_MAX, imageDraftIssue } from '@shared/mobileImagePolicy';
import {
  extractSelections,
  fromSelectionArtifactKind,
  parseRaceArtifactRefPath,
  type SelectionChipLabelT,
} from '@shared/selectionChips';
import { sanitizeSessionLinkDraftItems, type SessionLinkDraftItem } from '@shared/sessionLink';
import { stripSessionLinkMarkers } from '@shared/sessionLinkChips';
import { appendDraftText } from '@shared/text';
import type { RaceArtifactSelection, SteerCancelResult } from '@shared/types';
import { withoutXAgentDispatchId } from '@shared/xagentDispatch';
import { useMobileSessionLinkStore } from '../../store/sessionLinkStore';
import { canMobileSessionTriggerXAgent } from './xagentMobileCapability';

import { restoreQueuedDocuments } from '../../hooks/useDocumentDrafts';
import type { MobileMsgKey } from '../../i18n';
import { RpcError } from '../../rpc/client';
import type { RemoteSteerQueuedResult, RemoteUserAttachment, SessionRuntimeView, SessionSummary } from '../../rpc/protocol';
import {
  appendUniqueDraftItems,
  attachmentTotalIssue,
  documentDraftIssue,
  draftDocumentsFromPayload,
  mergeAttachmentPayload,
} from '../../services/attachments';
import { haptics } from '../../services/haptics';
import { sendTimeoutMs } from '../../services/images';
import { activeMobileBypassRaceHostLockKey } from '../useSessionRaceRelay';
import {
  client,
  useRemoteStore,
  workspaceFileRefs,
  type DraftDocument,
  type DraftFileRef,
  type LocalImage as DraftImage,
  type QueuedMessage,
} from '../../store/remoteStore';

/** 从队列项恢复完整的赛马产物选区（内存完整版优先；缺失时按 path + store 缓存重建）。 */
export function resolveQueueRaceSelections(
  q: Pick<QueuedMessage, 'localSelections' | 'selections'>,
): RaceArtifactSelection[] {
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
    const cached = artifacts[raceArtifactCacheKey(parsed.raceId, remoteKind)] ?? '';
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
}

export interface SessionQueueActionsHost {
  sessionId: string;
  session: SessionSummary | undefined;
  runtime: SessionRuntimeView | undefined;
  connState: string;
  turnBusy: boolean;
  goalCapable: boolean;
  selLabelT: SelectionChipLabelT;
  t: (key: MobileMsgKey) => string;
  showToast: (msg: string) => void;
  removeQueued: (sessionId: string, id: string) => void;
  moveQueued: (sessionId: string, from: number, to: number) => void;
  setQueuedSteering: (sessionId: string, id: string, steering: boolean, steerAcked?: boolean) => void;
  setInput: (value: string) => void;
  setImages: (update: DraftImage[] | ((prev: DraftImage[]) => DraftImage[])) => void;
  setDraftFiles: (sessionId: string, files: DraftFileRef[]) => void;
  setDraftSelections?: (sessionId: string, selections: RaceArtifactSelection[]) => void;
  setDocs: Dispatch<SetStateAction<DraftDocument[]>>;
  setGoalMode: Dispatch<SetStateAction<boolean>>;
  setXagentOpen: Dispatch<SetStateAction<boolean>>;
  inputRef: RefObject<HTMLTextAreaElement>;
  steeringId: string | null;
  setSteeringId: Dispatch<SetStateAction<string | null>>;
  cancellingId: string | null;
  setCancellingId: Dispatch<SetStateAction<string | null>>;
  localDispatchInFlightRef: MutableRefObject<string | null>;
  localRetryRef: MutableRefObject<Map<string, { attempts: number; nextAt: number }>>;
  activeSessionIdRef: MutableRefObject<string>;
  dispatchedIdsRef: MutableRefObject<Set<string>>;
  steerBridgeSkipRef: MutableRefObject<Set<string>>;
  stillQueued: (id: string) => boolean;
  clearLocalDispatchInFlight: (id: string) => void;
  restoreFailedLocalQueueItem: (targetSessionId: string, item: QueuedMessage) => void;
  pauseLocalXAgentQueueItem: (targetSessionId: string, item: QueuedMessage, notify?: boolean) => void;
  refreshQueuedSnapshot: () => Promise<void>;
  refreshQueuedSnapshotFor: (targetSessionId: string) => Promise<void>;
  deleteQueuedItem: (q: QueuedMessage) => Promise<void>;
  refetch: (expectId?: string) => Promise<boolean>;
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
    targetSessionId?: string,
  ) => Promise<{ ok: boolean; code?: number; nonce?: string }>;
}

function appendTextToDraft(host: SessionQueueActionsHost, targetSessionId: string, text: string, active: boolean): void {
  const store = useRemoteStore.getState();
  const next = appendDraftText(store.drafts[targetSessionId] ?? '', text);
  if (active) host.setInput(next);
  else store.setDraft(targetSessionId, next);
}

function appendSessionLinks(targetSessionId: string, links: SessionLinkDraftItem[] | undefined): void {
  if (!links) return;
  const store = useMobileSessionLinkStore.getState();
  store.setDraftLinks(
    targetSessionId,
    appendUniqueDraftItems(store.getDraftLinks(targetSessionId), links, (item) => item.id),
  );
}

/** 派发本机队列队首项（含超时兜底对账、不可逆错误回填与失败重试退避）。 */
export function dispatchLocalQueuedAction(host: SessionQueueActionsHost, head: QueuedMessage): void {
  const { sessionId, session } = host;
  if (host.localDispatchInFlightRef.current === head.id) return;
  const headSels = resolveQueueRaceSelections(head);
  if (head.xagentDispatch) {
    const st = useRemoteStore.getState();
    const currentSession = st.sessions.find((item) => item.id === sessionId) ?? session;
    if (!canMobileSessionTriggerXAgent(currentSession, st.settings)) {
      host.pauseLocalXAgentQueueItem(sessionId, head, st.settings !== null);
      return;
    }
  }
  if ((head.documentCount ?? 0) > 0 && !head.documentDatas?.length) {
    const restored = extractFileChips(head.text, head.fileAttachments ?? []);
    const restoredSels = extractSelections(restored.text, headSels, host.selLabelT);
    const cleanText = stripSessionLinkMarkers(restoredSels.text).trimStart();
    appendTextToDraft(host, sessionId, cleanText, true);
    const store = useRemoteStore.getState();
    if (restored.chips.length) {
      store.setDraftFiles(sessionId, (current) => appendUniqueDraftItems(current, restored.chips, (item) => item.path));
    }
    if (restoredSels.selections.length) {
      store.setDraftSelections(sessionId, (current) =>
        appendUniqueDraftItems(current, restoredSels.selections, (item) => item.id),
      );
    }
    store.setDraftXAgent(sessionId, withoutXAgentDispatchId(head.xagentDispatch));
    appendSessionLinks(sessionId, head.goal ? undefined : sanitizeSessionLinkDraftItems(head.sessionLinks));
    if (head.imageDatas?.length) {
      const restoredImages = head.imageDatas.map((im) => ({
        mime: im.mime,
        dataBase64: im.dataBase64,
        previewUrl: `data:${im.mime};base64,${im.dataBase64}`,
      }));
      store.setDraftImages(sessionId, (current) => appendUniqueDraftItems(current, restoredImages, (item) => item.previewUrl));
    }
    host.removeQueued(sessionId, head.id);
    host.showToast(host.t('attachmentQueueDocsLost'));
    return;
  }
  host.localDispatchInFlightRef.current = head.id;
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
    if (!host.stillQueued(head.id)) {
      host.clearLocalDispatchInFlight(head.id);
      return;
    }
    host.dispatchedIdsRef.current.add(head.id);
    host.removeQueued(reqSessionId, head.id);
    host.clearLocalDispatchInFlight(head.id);
    const attempt = head.goal
      ? resendGoal()
      : host.doSend(head.text, head.imageDatas, undefined, true, head.retryNonce, true, head.fileAttachments, head.documentDatas, headSels.length ? headSels : undefined, head.xagentDispatch, head.sessionLinks, reqSessionId);
    void attempt.then((r) => {
      if (r.ok) return;
      const attempts = host.localRetryRef.current.get(head.id)?.attempts ?? 0;
      if (r.code === 4003 || r.code === -32602) {
        const restored = extractFileChips(head.text, head.fileAttachments ?? []);
        const restoredSels = extractSelections(restored.text, headSels, host.selLabelT);
        const cleanText = stripSessionLinkMarkers(restoredSels.text).trimStart();
        const st = useRemoteStore.getState();
        appendTextToDraft(host, reqSessionId, cleanText, host.activeSessionIdRef.current === reqSessionId);
        if (restored.chips.length) {
          st.setDraftFiles(reqSessionId, (current) => appendUniqueDraftItems(current, restored.chips, (item) => item.path));
        }
        if (restoredSels.selections.length) {
          st.setDraftSelections(reqSessionId, (current) =>
            appendUniqueDraftItems(current, restoredSels.selections, (item) => item.id),
          );
        }
        if (head.imageDatas?.length) {
          const restoredImages = head.imageDatas.map((im) => ({
            mime: im.mime,
            dataBase64: im.dataBase64,
            previewUrl: `data:${im.mime};base64,${im.dataBase64}`,
          }));
          st.setDraftImages(reqSessionId, (current) => appendUniqueDraftItems(current, restoredImages, (item) => item.previewUrl));
        }
        if (head.documentDatas?.length) {
          const restoredDocs = draftDocumentsFromPayload(head.documentDatas);
          st.setDraftDocs(reqSessionId, (current) =>
            appendUniqueDraftItems(current, restoredDocs, (item) => `${item.name}\0${item.mime}\0${item.dataBase64}`),
          );
        }
        st.setDraftXAgent(reqSessionId, head.goal ? undefined : withoutXAgentDispatchId(head.xagentDispatch));
        appendSessionLinks(reqSessionId, head.goal ? undefined : sanitizeSessionLinkDraftItems(head.sessionLinks));
        host.showToast(r.code === 4003 ? host.t('closedDraftRestored') : host.t('attachmentResendBlocked'));
        return;
      }
      if (r.code === 4012) {
        host.pauseLocalXAgentQueueItem(reqSessionId, head, attempts <= 1);
        return;
      }
      if (head.synced) {
        void host.refreshQueuedSnapshotFor(reqSessionId);
      } else {
        host.restoreFailedLocalQueueItem(reqSessionId, head);
      }
      if (r.code !== 4009 && attempts <= 1) host.showToast(host.t('queueHeadFailed'));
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
        if (!host.stillQueued(head.id)) return;
        const ok = await host.refetch(undefined);
        if (!host.stillQueued(head.id)) return;
        if (ok) {
          sendHead();
          return;
        }
      }
      sendHead();
    } finally {
      host.clearLocalDispatchInFlight(head.id);
    }
  })();
}

/** 编辑队列项：回填输入框并移出队列。 */
export function editQueuedItemAction(host: SessionQueueActionsHost, q: QueuedMessage): void {
  const { sessionId } = host;
  haptics.impact('light');
  if (q.synced && host.connState !== 'ready') {
    host.showToast(host.t('offlineEditSync'));
    return;
  }
  // 主机侧非赛马选区（页面批注 / 代码 / 终端选区）无法在手机端无损编辑，阻止误删队列项。
  if (q.selections?.some((s) => s.kind !== 'race_artifact')) {
    host.showToast(host.t('desktopSelectionEditBlocked'));
    return;
  }
  const fileRefs = workspaceFileRefs(q.fileAttachments) ?? [];
  const restored = extractFileChips(q.text, fileRefs);
  const raceSels = resolveQueueRaceSelections(q);
  const restoredSels = extractSelections(restored.text, raceSels, host.selLabelT);
  const cleanText = stripSessionLinkMarkers(restoredSels.text).trimStart();
  appendTextToDraft(host, sessionId, cleanText, true);
  const store = useRemoteStore.getState();
  if (restored.chips.length) {
    store.setDraftFiles(sessionId, (current) => appendUniqueDraftItems(current, restored.chips, (item) => item.path));
  }
  if (restoredSels.selections.length) {
    store.setDraftSelections(sessionId, (current) =>
      appendUniqueDraftItems(current, restoredSels.selections, (item) => item.id),
    );
  }
  store.setDraftXAgent(sessionId, q.goal ? undefined : withoutXAgentDispatchId(q.xagentDispatch));
  appendSessionLinks(sessionId, q.goal ? undefined : sanitizeSessionLinkDraftItems(q.sessionLinks));
  if (q.goal) host.setXagentOpen(false);
  host.setGoalMode(!!q.goal && host.goalCapable);
  if (fileRefs.length > restored.chips.length) host.showToast(host.t('documentsQueuedOnDesktop'));
  if (q.imageDatas?.length) {
    const restoredImages = q.imageDatas.map((im) => ({
      mime: im.mime,
      dataBase64: im.dataBase64,
      previewUrl: `data:${im.mime};base64,${im.dataBase64}`,
    }));
    store.setDraftImages(sessionId, (current) => appendUniqueDraftItems(current, restoredImages, (item) => item.previewUrl));
  } else if (q.imageCount) {
    host.showToast(host.t('imageKeptInQueue'));
  }
  restoreQueuedDocuments(q.documentDatas, q.documentCount, host.setDocs, host.showToast);
  void host.deleteQueuedItem(q);
  host.inputRef.current?.focus();
}

/** Steer：synced 项转发桌面 QueuePanel 同款全语义；本机项走 session.steerQueued。 */
export async function steerQueuedItemAction(host: SessionQueueActionsHost, q: QueuedMessage): Promise<void> {
  const { sessionId, session, runtime, connState } = host;
  if (host.steeringId || q.steering || !session) return;
  haptics.impact('light');
  if (q.xagentDispatch) {
    const st = useRemoteStore.getState();
    const currentSession = st.sessions.find((item) => item.id === sessionId) ?? session;
    if (!canMobileSessionTriggerXAgent(currentSession, st.settings)) {
      if (!q.synced) host.pauseLocalXAgentQueueItem(sessionId, q, st.settings !== null);
      else host.showToast(host.t('xagentQueueUnavailable'));
      return;
    }
  }
  const steerCapable = runtime?.capabilities?.steer ?? true;
  if (!steerCapable && (host.turnBusy || session.status === 'starting')) {
    const list = useRemoteStore.getState().queues[sessionId] ?? [];
    const from = list.findIndex((x) => x.id === q.id);
    if (from <= 0) {
      host.showToast(host.t('steerUnsupportedQueued'));
      return;
    }
    host.moveQueued(sessionId, from, 0);
    if (q.synced && connState === 'ready') {
      try {
        await client.call('session.moveQueued', { sessionId, id: q.id, to: 0 }, 30_000);
      } catch {
        void host.refreshQueuedSnapshot();
      }
    }
    host.showToast(connState === 'ready' ? host.t('jumpedToHead') : host.t('offlineJumpedHead'));
    return;
  }
  const steerSels = resolveQueueRaceSelections(q);
  host.setSteeringId(q.id);
  host.setQueuedSteering(sessionId, q.id, true, false);
  const bypassRaceHostLockKey = activeMobileBypassRaceHostLockKey(sessionId);
  try {
    if (q.synced) {
      const r = await client.call<RemoteSteerQueuedResult>(
        'session.steerQueued',
        {
          sessionId,
          id: q.id,
          text: q.text,
          synced: true,
          ...(bypassRaceHostLockKey ? { bypassRaceHostLockKey } : {}),
        },
        120_000,
      );
      if (r?.outcome === 'held') {
        host.setQueuedSteering(sessionId, q.id, false, false);
        host.showToast(host.t('steerHeldOnStop'));
      } else {
        host.showToast(host.t('steerRequested'));
      }
      void host.refreshQueuedSnapshot();
      return;
    }
    if (connState !== 'ready') {
      const list = useRemoteStore.getState().queues[sessionId] ?? [];
      const from = list.findIndex((x) => x.id === q.id);
      if (from > 0) host.moveQueued(sessionId, from, 0);
      host.setQueuedSteering(sessionId, q.id, false, false);
      host.showToast(host.t('offlineJumpedHead'));
      return;
    }
    const attachments = mergeAttachmentPayload(q.imageDatas, q.documentDatas);
    const fileRefs = workspaceFileRefs(q.fileAttachments);
    const r = await client.call<RemoteSteerQueuedResult>(
      'session.steerQueued',
      {
        sessionId,
        id: q.id,
        text: q.text,
        ...(attachments ? { attachments } : {}),
        ...(fileRefs?.length ? { fileAttachments: fileRefs } : {}),
        ...(steerSels.length ? { selections: steerSels } : {}),
        ...(q.xagentDispatch ? { xagentDispatch: q.xagentDispatch } : {}),
        ...(q.sessionLinks?.length ? { sessionLinks: q.sessionLinks } : {}),
        ...(bypassRaceHostLockKey ? { bypassRaceHostLockKey } : {}),
      },
      120_000,
    );
    if (r?.steered) {
      // 仅代表适配器受理，不代表模型已消费：原位留队标已受理，等真实 user.echo
      // 落盘后由 refetch 移除；若中途停止则由 session.steerCancelled 复位，绝不画假气泡。
      host.setQueuedSteering(sessionId, q.id, true, true);
      host.showToast(host.t('steerRequested'));
    } else if (r?.outcome === 'held') {
      host.setQueuedSteering(sessionId, q.id, false, false);
      host.showToast(host.t('steerHeldOnStop'));
    } else {
      host.setQueuedSteering(sessionId, q.id, false, false);
      const list = useRemoteStore.getState().queues[sessionId] ?? [];
      const from = list.findIndex((x) => x.id === q.id);
      if (from > 0) {
        host.moveQueued(sessionId, from, 0);
        host.showToast(host.t('jumpedToHead'));
      } else {
        host.showToast(host.t('steerUnsupportedQueued'));
      }
    }
  } catch (err) {
    const rpcPending = q.synced && err instanceof RpcError && err.code === -32000 && err.message === 'timeout';
    if (!rpcPending) host.setQueuedSteering(sessionId, q.id, false);
    if (rpcPending) {
      host.showToast(host.t('steerRequested'));
      void host.refreshQueuedSnapshot();
    } else if (err instanceof RpcError && err.code === 4012) {
      if (!q.synced) host.pauseLocalXAgentQueueItem(sessionId, q);
      else {
        host.showToast(host.t('xagentQueueUnavailable'));
        void host.refreshQueuedSnapshot();
      }
    } else if (err instanceof RpcError && err.code === 4005) {
      const reqSessionId = sessionId;
      host.steerBridgeSkipRef.current.add(q.id);
      host.dispatchedIdsRef.current.add(q.id);
      host.removeQueued(reqSessionId, q.id);
      void host.doSend(q.text, q.imageDatas, undefined, true, q.retryNonce, true, q.fileAttachments, q.documentDatas, steerSels.length ? steerSels : undefined, q.xagentDispatch, q.sessionLinks, reqSessionId).then((r) => {
        if (r.ok) {
          host.showToast(host.t('sentDirectly'));
          return;
        }
        if (r.code === 4012 && !q.synced) {
          host.pauseLocalXAgentQueueItem(reqSessionId, q);
          return;
        }
        if (q.synced) void host.refreshQueuedSnapshotFor(reqSessionId);
        else host.restoreFailedLocalQueueItem(reqSessionId, q);
        if (r.code === 4012) host.showToast(host.t('xagentQueueUnavailable'));
        else if (r.code === 4003) host.showToast(host.t('sessionClosed'));
        else if (r.code === 4009) host.showToast(host.t('revertingRetry'));
        else host.showToast(host.t('queueHeadFailed'));
      });
    } else if (err instanceof RpcError && err.code === 4009) {
      host.showToast(host.t('revertingRetry'));
    } else {
      host.showToast(host.t('steerFailed'));
      void host.refreshQueuedSnapshot();
    }
  } finally {
    host.setSteeringId((prev) => (prev === q.id ? null : prev));
  }
}

/** 撤回一条「引导中」的 steer。 */
export async function cancelQueuedItemAction(host: SessionQueueActionsHost, q: QueuedMessage): Promise<void> {
  const { sessionId, session, runtime } = host;
  if (!session || host.cancellingId || host.steeringId === q.id || !q.steering || q.steerAcked === false) return;
  if (runtime?.capabilities?.steerCancel !== true) return;
  haptics.impact('light');
  host.setCancellingId(q.id);
  try {
    const r = await client.call<{ ok: true; result: SteerCancelResult }>(
      'session.cancelSteer',
      { sessionId, messageId: q.id },
      30_000,
    );
    const result = r?.result;
    if (result === 'cancelled') {
      host.setQueuedSteering(sessionId, q.id, false, false);
      host.showToast(host.t('steerWithdrawn'));
    } else if (result === 'consumed') {
      host.showToast(host.t('steerInTurn'));
    } else if (result === 'unsupported') {
      host.showToast(host.t('steerWithdrawUnsupported'));
      void host.refreshQueuedSnapshot();
    } else {
      host.showToast(host.t('steerWithdrawFailed'));
      void host.refreshQueuedSnapshot();
    }
  } catch (err) {
    if (err instanceof RpcError && err.code === 4009) host.showToast(host.t('revertingRetry'));
    else host.showToast(host.t('steerWithdrawFailed'));
    void host.refreshQueuedSnapshot();
  } finally {
    host.setCancellingId((prev) => (prev === q.id ? null : prev));
  }
}
