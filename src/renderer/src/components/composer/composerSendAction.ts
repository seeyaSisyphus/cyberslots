import type { MutableRefObject } from 'react';
import { applySwarmSlashPrefix } from '@shared/composerLayout';
import type { ChatSelection } from '@shared/types';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import type { MsgKey } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { showToast } from '../../store/toastStore';
import type { ChipInputHandle } from '../ChipInput';
import { annotationAttachmentPaths, type Attachment } from './composerHelpers';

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
  sendPrompt: (text: string, attachments?: string[], selections?: ChatSelection[], xagentDispatch?: XAgentDispatchSpec) => Promise<void>;
  xagentDispatch?: XAgentDispatchSpec;
  clearXAgentDraft?: () => void;
  t: (key: MsgKey) => string;
  force?: boolean;
}

export function executeComposerSend(ctx: ComposerSendContext): void {
  if (ctx.archived || ctx.hostLocked) return;
  // text state 不含胶囊文本（chip 走 attachments 独立通道）；发送时取
  // DOM 的完整序列化（含 `name(path)`），供 UserBubble 解析回行内 chip。
  const rawText = ctx.chipRef.current?.getSerializedText()?.trim() ?? ctx.text.trim();
  if (!rawText && ctx.attachments.length === 0 && ctx.selections.length === 0) return;

  // Goal 模式：发送 = 把输入作为 objective 提交，不产出普通对话回合。
  if (ctx.goalMode) {
    if (!rawText) return;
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
    ctx.collapseExpanded();
    if (ctx.inFlight && (ctx.undoing || !ctx.goalLiveEdit)) {
      useChatStore.getState().enqueueTo(ctx.sessionId, rawText, paths, undefined, { goal: true });
    } else {
      void useChatStore.getState().setGoal(rawText, paths);
    }
    ctx.chipRef.current?.focus();
    return;
  }

  // 上下文 100%：先弹确认弹窗要求压缩，避免静默丢失早期内容。
  if (ctx.ctxFull && !ctx.force) {
    ctx.setCtxFullOpen(true);
    return;
  }

  const fullText = ctx.swarmMode ? applySwarmSlashPrefix(rawText) : rawText;
  const annPaths = annotationAttachmentPaths(ctx.selections);
  const paths =
    ctx.attachments.length || annPaths.length
      ? Array.from(new Set([...ctx.attachments.map((a) => a.path), ...annPaths]))
      : undefined;
  const sels = ctx.selections.length ? ctx.selections : undefined;
  ctx.setText('');
  for (const a of ctx.attachments) if (a.preview) URL.revokeObjectURL(a.preview);
  ctx.setAttachments([]);
  ctx.setSwarmMode?.(false);
  if (sels) useChatStore.getState().clearSelections(ctx.sessionId);
  ctx.chipRef.current?.setPlainText('');
  ctx.collapseExpanded();

  if (ctx.injectable) {
    void useChatStore
      .getState()
      .steerLive(ctx.sessionId, fullText, paths, sels, ctx.xagentDispatch)
      .then((r) => {
        if (r === 'steered') showToast({ message: ctx.t('injectedIntoRunningTurn') });
      })
      .catch(() => undefined);
  } else if (ctx.inFlight) {
    useChatStore.getState().enqueue(fullText, paths, sels, ctx.xagentDispatch);
  } else {
    void ctx.sendPrompt(fullText, paths, sels, ctx.xagentDispatch);
  }
  ctx.clearXAgentDraft?.();
  ctx.chipRef.current?.focus();
}
