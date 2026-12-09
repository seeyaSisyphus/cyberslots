import type { MutableRefObject } from 'react';
import { applySwarmSlashPrefix } from '@shared/composerLayout';
import {
  buildSessionLinkSubmitFingerprint,
  deriveSessionLinkExecutionPlan,
  reconcileSessionLinkDraftArchiveStates,
  shouldRotateSessionLinkNonce,
  type SessionLinkDraftItem,
} from '@shared/sessionLink';
import {
  buildImplicitSessionLinkPrompt,
  expandSessionLinkDisplayText,
  pruneOrphanSessionLinkMarkers,
  stripSessionLinkMarkers,
  validateSessionLinkDispatchInput,
} from '@shared/sessionLinkChips';
import type { ChatSelection } from '@shared/types';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import type { MsgKey } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { showToast } from '../../store/toastStore';
import type { ChipInputHandle } from '../ChipInput';
import { annotationAttachmentPaths, type Attachment } from './composerHelpers';

export type ComposerSendOutcome = 'sent' | 'queued' | 'steered' | 'blocked' | 'failed';

const inFlightLinkDispatches = new Set<string>();

export interface SubmittedDraftClearSpec {
  submittedPlainTrimmed: string;
  submittedStatePlain: string;
  submittedSerializedTrimmed: string;
  submittedLinkIds: Set<string>;
  submittedAttPaths: Set<string>;
  submittedSelIds?: Set<string>;
  remainingLinksCount: number;
}

type ActiveComposerReconciler = (spec: SubmittedDraftClearSpec) => void;
const activeComposerReconcilers = new Map<string, Set<ActiveComposerReconciler>>();

export function registerActiveComposerReconcile(sessionId: string, fn: ActiveComposerReconciler): () => void {
  let listeners = activeComposerReconcilers.get(sessionId);
  if (!listeners) {
    listeners = new Set();
    activeComposerReconcilers.set(sessionId, listeners);
  }
  listeners.add(fn);
  return () => {
    listeners?.delete(fn);
    if (listeners && listeners.size === 0) activeComposerReconcilers.delete(sessionId);
  };
}

export function applySubmittedDraftClearToComposer(
  target: {
    chipRef: MutableRefObject<ChipInputHandle | null>;
    setText: (v: string) => void;
    setAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>;
    collapseExpanded?: () => void;
  },
  spec: SubmittedDraftClearSpec,
): void {
  const chipHandle = target.chipRef.current;
  if (!chipHandle) return;
  const liveDomTrimmed = chipHandle.getSerializedText().trim();
  const textUnchanged = liveDomTrimmed === spec.submittedSerializedTrimmed;
  if (textUnchanged) {
    target.setText('');
    chipHandle.setPlainText('');
    target.collapseExpanded?.();
  } else {
    if (chipHandle.removeSubmittedChips) {
      chipHandle.removeSubmittedChips(
        { linkIds: spec.submittedLinkIds, filePaths: spec.submittedAttPaths, selectionIds: spec.submittedSelIds },
        true,
      );
    } else {
      for (const lid of spec.submittedLinkIds) chipHandle.removeSessionLinkChip(lid, true);
    }
    if (spec.remainingLinksCount === 0 && (spec.submittedPlainTrimmed || spec.submittedStatePlain)) {
      // 只删前导已提交纯文本（trimLeadingPlainText 会局部修改文本节点并 emit），不调用 setPlainText 以免抹除并发新增的选区/文件胶囊。
      const trimmed =
        (spec.submittedPlainTrimmed && chipHandle.trimLeadingPlainText?.(spec.submittedPlainTrimmed)) ||
        (spec.submittedStatePlain &&
          spec.submittedStatePlain !== spec.submittedPlainTrimmed &&
          chipHandle.trimLeadingPlainText?.(spec.submittedStatePlain));
      if (!trimmed && !chipHandle.trimLeadingPlainText && spec.submittedPlainTrimmed) {
        const afterStrip = chipHandle.getSerializedText().trim();
        if (afterStrip.startsWith(spec.submittedPlainTrimmed)) {
          const suffix = afterStrip.slice(spec.submittedPlainTrimmed.length).trimStart();
          target.setText(suffix);
          chipHandle.setPlainText(suffix);
        }
      }
    }
  }
  target.setAttachments((prev) => {
    if (!Array.isArray(prev)) return [];
    for (const a of prev) if (spec.submittedAttPaths.has(a.path) && a.preview) URL.revokeObjectURL(a.preview);
    return prev.filter((a) => !spec.submittedAttPaths.has(a.path));
  });
}

function reconcileUnmountedChatStoreDraft(sessionId: string, spec: SubmittedDraftClearSpec): void {
  useChatStore.setState((s) => {
    const curDraft = s.drafts[sessionId] ?? '';
    const curAtts = s.draftAttachments[sessionId] ?? [];
    const curSnap = s.draftSegments[sessionId];
    let nextDraft = curDraft;
    const curTrim = curDraft.trim();
    if (curTrim === spec.submittedPlainTrimmed || curTrim === spec.submittedStatePlain) {
      nextDraft = '';
    } else if (spec.submittedPlainTrimmed && curDraft.trimStart().startsWith(spec.submittedPlainTrimmed)) {
      nextDraft = curDraft.trimStart().slice(spec.submittedPlainTrimmed.length).trimStart();
    } else if (spec.submittedStatePlain && curDraft.trimStart().startsWith(spec.submittedStatePlain)) {
      nextDraft = curDraft.trimStart().slice(spec.submittedStatePlain.length).trimStart();
    }
    const nextAtts = curAtts.filter((a) => !spec.submittedAttPaths.has(a.path));
    let nextSnap = curSnap;
    if (curSnap) {
      const filteredSegs = curSnap.segments.filter((seg) => {
        if (seg.type === 'sessionLink' && spec.submittedLinkIds.has(seg.id)) return false;
        if (seg.type === 'file' && spec.submittedAttPaths.has(seg.path)) return false;
        if ((seg.type === 'sel' || seg.type === 'ann') && spec.submittedSelIds?.has(seg.id)) return false;
        return true;
      });
      const remainingSegs = nextDraft === '' ? filteredSegs.filter((seg) => seg.type !== 'text') : filteredSegs;
      nextSnap =
        remainingSegs.length > 0 || nextDraft.length > 0
          ? { text: nextDraft, segments: remainingSegs }
          : undefined;
    }
    return {
      ...(nextDraft !== curDraft ? { drafts: { ...s.drafts, [sessionId]: nextDraft } } : {}),
      ...(nextAtts.length !== curAtts.length
        ? { draftAttachments: { ...s.draftAttachments, [sessionId]: nextAtts } }
        : {}),
      ...(nextSnap !== curSnap ? { draftSegments: { ...s.draftSegments, [sessionId]: nextSnap } } : {}),
    };
  });
}

export interface ComposerSendContext {
  sessionId: string;
  archived: boolean;
  hostLocked?: boolean;
  chipRef: MutableRefObject<ChipInputHandle | null>;
  text: string;
  attachments: Attachment[];
  selections: ChatSelection[];
  goalMode: boolean;
  swarmMode?: boolean;
  inFlight: boolean;
  undoing: boolean;
  goalLiveEdit: boolean;
  ctxFull: boolean;
  injectable: boolean;
  setText: (v: string) => void;
  setAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>;
  setGoalMode: (v: boolean) => void;
  setSwarmMode?: (v: boolean) => void;
  setCtxFullOpen: (v: boolean) => void;
  collapseExpanded: () => void;
  xagentDispatch?: XAgentDispatchSpec;
  clearXAgentDraft?: () => void;
  sessionLinks?: SessionLinkDraftItem[];
  clearSessionLinks?: () => void;
  onSent?: (outcome: ComposerSendOutcome) => void;
  t: (key: MsgKey) => string;
  force?: boolean;
  effort?: string;
}

export function executeComposerSend(ctx: ComposerSendContext): void {
  if (ctx.archived || ctx.hostLocked) return;
  // text state 不含胶囊文本（chip 走 attachments 独立通道）；发送时取
  // DOM 的完整序列化（含 `name(path)` / `⟦SL:id⟧`），并剪除无 store 背书的孤立标记防泄漏进引擎/气泡。
  const rawSerializedText = ctx.chipRef.current?.getSerializedText()?.trim() ?? ctx.text.trim();
  const storeLinks = useSessionLinkStore.getState().getDraftLinks(ctx.sessionId);
  const rawSessionLinks = ctx.sessionLinks?.length ? ctx.sessionLinks : storeLinks.length ? storeLinks : undefined;
  const sessionLinks = rawSessionLinks
    ? reconcileSessionLinkDraftArchiveStates(rawSessionLinks, (targetId) => {
        const meta = useChatStore.getState().sessions.find((m) => m.id === targetId);
        return meta ? Boolean(meta.archived) : undefined;
      })
    : undefined;
  const rawText = pruneOrphanSessionLinkMarkers(rawSerializedText, sessionLinks).trim();
  const hasLinks = (sessionLinks?.length ?? 0) > 0;
  if (!rawText && ctx.attachments.length === 0 && ctx.selections.length === 0 && !hasLinks) return;

  // Goal 模式：发送 = 把输入作为 objective 提交，不产出普通对话回合；存在跨对话胶囊时显式阻止并保留草稿。
  if (ctx.goalMode) {
    if (hasLinks) {
      showToast({ message: ctx.t('sessionLinkGoalConflictToast'), kind: 'warn' });
      return;
    }
    const goalText = stripSessionLinkMarkers(rawText).trim();
    if (!goalText) return;
    const annPaths = annotationAttachmentPaths(ctx.selections);
    const paths =
      ctx.attachments.length || annPaths.length
        ? Array.from(new Set([...ctx.attachments.map((a) => a.path), ...annPaths]))
        : undefined;
    ctx.setText('');
    for (const a of ctx.attachments) if (a.preview) URL.revokeObjectURL(a.preview);
    ctx.setAttachments([]);
    ctx.setGoalMode(false);
    ctx.chipRef.current?.setPlainText('');
    ctx.clearSessionLinks?.();
    ctx.collapseExpanded();
    if (ctx.inFlight && (ctx.undoing || !ctx.goalLiveEdit)) {
      void useChatStore
        .getState()
        .enqueueTo(ctx.sessionId, goalText, paths, undefined, { goal: true })
        .then(
          (accepted) => ctx.onSent?.(accepted === false ? 'failed' : 'queued'),
          () => ctx.onSent?.('failed'),
        );
    } else {
      void useChatStore
        .getState()
        .setGoalTo(ctx.sessionId, goalText, paths)
        .then(
          (outcome) => ctx.onSent?.(outcome),
          () => ctx.onSent?.('failed'),
        );
    }
    ctx.chipRef.current?.focus();
    return;
  }

  const linkPlan = deriveSessionLinkExecutionPlan(sessionLinks);
  const annPaths = annotationAttachmentPaths(ctx.selections);
  const paths =
    ctx.attachments.length || annPaths.length
      ? Array.from(new Set([...ctx.attachments.map((a) => a.path), ...annPaths]))
      : undefined;
  const sels = ctx.selections.length ? ctx.selections : undefined;

  // 含 ⚡ 派发胶囊：只运行目标会话 B，不在宿主 A 上跑模型；若原始派发非法/归档被拒也绝不降级到宿主。
  if (linkPlan.hasDispatch) {
    if (linkPlan.rejectedDispatch || !linkPlan.dispatchTarget || !sessionLinks?.length) {
      showToast({
        message: ctx.t('sessionLinkDispatchFailedToast').replace('{reason}', ctx.t('failed')),
        kind: 'warn',
      });
      ctx.onSent?.('blocked');
      return;
    }
    if (ctx.xagentDispatch?.targets?.length) {
      showToast({ message: ctx.t('sessionLinkXAgentConflictToast'), kind: 'warn' });
      return;
    }
    const dispatchValidation = validateSessionLinkDispatchInput({
      text: rawText,
      links: sessionLinks,
      hasAttachments: ctx.attachments.length > 0,
      hasSelections: ctx.selections.length > 0,
    });
    if (!dispatchValidation.ok) {
      showToast({ message: ctx.t('sessionLinkEmptyDispatchToast'), kind: 'warn' });
      ctx.onSent?.('blocked');
      return;
    }
    if (inFlightLinkDispatches.has(ctx.sessionId)) return;
    const fullText = rawText;
    const displayText = expandSessionLinkDisplayText(rawText, sessionLinks) || rawText;
    const effectiveEffort =
      ctx.effort ??
      useChatStore.getState().sessions.find((s) => s.id === linkPlan.dispatchTarget!.targetSessionId)?.effort;
    const fingerprint = buildSessionLinkSubmitFingerprint({
      text: fullText,
      links: sessionLinks,
      attachmentPaths: paths,
      selectionKeys: sels?.map((s) => s.id),
      ...(effectiveEffort ? { effort: effectiveEffort } : {}),
    });
    const clientNonce = useSessionLinkStore.getState().resolveLinkNonce(ctx.sessionId, fingerprint);
    const submittedSerializedTrimmed = rawSerializedText.trim();
    const submittedPlainTrimmed = stripSessionLinkMarkers(rawText).trim();
    const submittedStatePlain = ctx.text.trim();
    const submittedHadSwarm = Boolean(ctx.swarmMode);
    const submittedHadXAgent = Boolean(ctx.xagentDispatch);
    const submittedLinkIds = new Set(sessionLinks.map((l) => l.id));
    const submittedAttPaths = new Set(ctx.attachments.map((a) => a.path));
    const submittedSelIds = sels ? new Set(sels.map((s) => s.id)) : undefined;
    inFlightLinkDispatches.add(ctx.sessionId);
    void window.cyberslots
      .sessionLinkSubmit({
        hostSessionId: ctx.sessionId,
        text: fullText,
        attachments: paths,
        selections: sels,
        links: sessionLinks,
        displayText,
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        clientNonce,
      })
      .then(
        (ack) => {
          inFlightLinkDispatches.delete(ctx.sessionId);
          if (!ack.ok) {
            if (shouldRotateSessionLinkNonce(ack)) {
              useSessionLinkStore.getState().clearLinkNonce(ctx.sessionId);
            }
            showToast({
              message:
                ack.error ||
                ctx.t('sessionLinkDispatchFailedToast').replace('{reason}', ack.blockedReason || ctx.t('failed')),
              kind: ack.blockedReason ? 'warn' : 'error',
            });
            ctx.onSent?.(ack.blockedReason ? 'blocked' : 'failed');
            return;
          }
          useSessionLinkStore.getState().clearLinkNonce(ctx.sessionId);
          const liveLinks = useSessionLinkStore.getState().getDraftLinks(ctx.sessionId);
          const remainingLinks = liveLinks.filter((l) => !submittedLinkIds.has(l.id));
          if (remainingLinks.length > 0) {
            useSessionLinkStore.getState().setDraftLinks(ctx.sessionId, remainingLinks);
          } else {
            ctx.clearSessionLinks?.();
            useSessionLinkStore.getState().clearDraftLinks(ctx.sessionId);
          }
          if (submittedHadSwarm) ctx.setSwarmMode?.(false);
          const clearSpec: SubmittedDraftClearSpec = {
            submittedPlainTrimmed,
            submittedStatePlain,
            submittedSerializedTrimmed,
            submittedLinkIds,
            submittedAttPaths,
            submittedSelIds,
            remainingLinksCount: remainingLinks.length,
          };
          if (ctx.chipRef.current) {
            applySubmittedDraftClearToComposer(ctx, clearSpec);
          } else {
            // 提交在途切走导致原 Composer 卸载：先清 useChatStore 草稿快照，并通知已重挂的新实例同步清理。
            reconcileUnmountedChatStoreDraft(ctx.sessionId, clearSpec);
            for (const a of ctx.attachments) if (a.preview) URL.revokeObjectURL(a.preview);
            const activeSet = activeComposerReconcilers.get(ctx.sessionId);
            if (activeSet) {
              for (const reconcileFn of activeSet) reconcileFn(clearSpec);
            }
          }
          if (submittedSelIds) {
            for (const sid of submittedSelIds) {
              useChatStore.getState().removeSelection(ctx.sessionId, sid);
            }
          }
          if (submittedHadXAgent) ctx.clearXAgentDraft?.();
          ctx.onSent?.(ack.queued ? 'queued' : 'sent');
          ctx.chipRef.current?.focus();
        },
        (err) => {
          inFlightLinkDispatches.delete(ctx.sessionId);
          const msg = err instanceof Error ? err.message : String(err ?? '');
          showToast({
            message: msg || ctx.t('sessionLinkDispatchFailedToast').replace('{reason}', ctx.t('failed')),
            kind: 'error',
          });
          ctx.onSent?.('failed');
        },
      );
    return;
  }

  // 上下文 100%：先弹确认弹窗要求压缩，避免静默丢失早期内容。
  if (ctx.ctxFull && !ctx.force) {
    ctx.setCtxFullOpen(true);
    return;
  }

  const plainTextWithoutMarkers = stripSessionLinkMarkers(rawText).trim();
  const lang = useChatStore.getState().settings?.language === 'en' ? 'en' : 'zh';
  const promptText =
    hasLinks &&
    !linkPlan.hasDispatch &&
    !plainTextWithoutMarkers &&
    ctx.attachments.length === 0 &&
    ctx.selections.length === 0
      ? `${rawText} ${buildImplicitSessionLinkPrompt(rawText, sessionLinks!, lang)}`.trim()
      : rawText;
  const fullText = ctx.swarmMode ? applySwarmSlashPrefix(promptText) : promptText;
  ctx.setText('');
  for (const a of ctx.attachments) if (a.preview) URL.revokeObjectURL(a.preview);
  ctx.setAttachments([]);
  ctx.setSwarmMode?.(false);
  if (sels) useChatStore.getState().clearSelections(ctx.sessionId);
  ctx.chipRef.current?.setPlainText('');
  ctx.clearSessionLinks?.();
  useSessionLinkStore.getState().clearDraftLinks(ctx.sessionId);
  ctx.collapseExpanded();

  if (ctx.injectable) {
    void useChatStore
      .getState()
      .steerLive(ctx.sessionId, fullText, paths, sels, ctx.xagentDispatch, sessionLinks)
      .then(
        (r) => {
          if (r === 'steered') showToast({ message: ctx.t('injectedIntoRunningTurn') });
          ctx.onSent?.(r);
        },
        () => ctx.onSent?.('failed'),
      );
  } else {
    // 统一走 deliverOrQueuePrompt：在途入队；空闲且已有排队项（停止/错误闩锁扣留）按 FIFO 追加并带
    // resumeHeldQueue 推进旧队首，绝不越过既有队列裸发；输入框上方已有 QueuePanel，故静音重复排队 Toast。
    void useChatStore
      .getState()
      .deliverOrQueuePrompt(ctx.sessionId, {
        text: fullText,
        attachments: paths,
        selections: sels,
        xagentDispatch: ctx.xagentDispatch,
        sessionLinks,
        queuedMessage: false,
      })
      .then(
        (outcome) => ctx.onSent?.(outcome),
        () => ctx.onSent?.('failed'),
      );
  }
  ctx.clearXAgentDraft?.();
  ctx.chipRef.current?.focus();
}
