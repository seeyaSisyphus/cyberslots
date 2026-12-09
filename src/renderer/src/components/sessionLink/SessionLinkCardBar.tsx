/**
 * SessionLinkCardBar — 总控台 SessionCard 底部独立跨对话交互条（与原生 steerOpen 彻底隔离）。
 *
 * 把卡 A 拖到卡 B 上时，卡 B 底部弹出本迷你条并预填 `[📖 读 · A]` 胶囊：
 * - 点击胶囊可通过 `data-link-id` 锚定弹出完整设置浮层（切 📖 读 / ⚡ 派 / 选范围）；
 * - Enter / 点击发送按统一执行契约下发（仅 read 走 B 自己执行；包含 ⚡ 派则派发给目标）；
 * - 点击右上 `Maximize2` 无损移交 QuickZoom 并保活 `useSessionLinkStore` 草稿与已输入正文。
 */

import { useEffect, useState, type RefObject } from 'react';
import { CornerDownLeft, Maximize2, X } from 'lucide-react';
import {
  buildSessionLinkSubmitFingerprint,
  deriveSessionLinkExecutionPlan,
  formatSessionLinkChipScopeTag,
  reconcileSessionLinkDraftArchiveStates,
  shouldRotateSessionLinkNonce,
  type SessionLinkDraftItem,
} from '@shared/sessionLink';
import {
  buildImplicitSessionLinkPrompt,
  expandSessionLinkDisplayText,
  makeSessionLinkMarker,
  validateSessionLinkDispatchInput,
} from '@shared/sessionLinkChips';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { showToast } from '../../store/toastStore';
import { Tip } from '../Tip';
import { SessionLinkModeIcon } from './SessionLinkModeIcon';

export interface SessionLinkCardBarProps {
  sessionId: string;
  draftLinks: SessionLinkDraftItem[];
  effort?: string;
  containerRef?: RefObject<HTMLDivElement>;
  onInspectLink: (linkId: string) => void;
  onExpandZoom: (draftText: string) => void;
  onDismiss: () => void;
  disabled?: boolean;
}

export function SessionLinkCardBar({
  sessionId,
  draftLinks,
  effort,
  containerRef,
  onInspectLink,
  onExpandZoom,
  onDismiss,
  disabled = false,
}: SessionLinkCardBarProps): JSX.Element | null {
  const t = useT();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    setText('');
  }, [sessionId]);

  useEffect(() => {
    if (draftLinks.length === 0) setText('');
  }, [draftLinks.length]);

  if (draftLinks.length === 0) return null;

  const primaryTitle = draftLinks[0]?.targetTitle || draftLinks[0]?.targetSessionId || '';
  const plan = deriveSessionLinkExecutionPlan(draftLinks);
  const dispatchTarget = plan.dispatchTarget;
  const inputPlaceholder = dispatchTarget
    ? t(
        dispatchTarget.includeSourceContext
          ? 'sessionLinkDispatchPlaceholderWithCtx'
          : 'sessionLinkDispatchPlaceholder',
        { title: dispatchTarget.targetTitle || dispatchTarget.targetSessionId },
      )
    : t('sessionLinkCardBarPlaceholder', { title: primaryTitle });

  const submit = async (): Promise<void> => {
    if (sending || disabled) return;
    const linksSnapshot =
      reconcileSessionLinkDraftArchiveStates(draftLinks, (targetId) => {
        const meta = useChatStore.getState().sessions.find((m) => m.id === targetId);
        return meta ? Boolean(meta.archived) : undefined;
      }) ?? [...draftLinks];
    const submittedIds = new Set(linksSnapshot.map((l) => l.id));
    const trimmed = text.trim();
    const markerPrefix = linksSnapshot.map((l) => makeSessionLinkMarker(l.id)).join(' ');
    const plan = deriveSessionLinkExecutionPlan(linksSnapshot);
    const lang = useChatStore.getState().settings?.language === 'en' ? 'en' : 'zh';
    const fullText = trimmed
      ? `${markerPrefix} ${trimmed}`
      : !plan.hasDispatch
        ? `${markerPrefix} ${buildImplicitSessionLinkPrompt(markerPrefix, linksSnapshot, lang)}`.trim()
        : markerPrefix;

    if (plan.hasDispatch) {
      if (plan.rejectedDispatch || !plan.dispatchTarget) {
        showToast({
          message: t('sessionLinkDispatchFailedToast', { reason: t('failed') }),
          kind: 'warn',
        });
        return;
      }
      const dispatchCheck = validateSessionLinkDispatchInput({
        text: fullText,
        links: linksSnapshot,
      });
      if (!dispatchCheck.ok) {
        showToast({
          message: t('sessionLinkEmptyDispatchToast'),
          kind: 'warn',
        });
        return;
      }
    }

    setSending(true);
    try {
      if (plan.hasDispatch && plan.dispatchTarget) {
        const displayText = expandSessionLinkDisplayText(fullText, linksSnapshot) || fullText;
        const effectiveEffort =
          effort ??
          useChatStore.getState().sessions.find((s) => s.id === plan.dispatchTarget!.targetSessionId)?.effort;
        const fingerprint = buildSessionLinkSubmitFingerprint({
          text: fullText,
          links: linksSnapshot,
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        });
        const clientNonce = useSessionLinkStore.getState().resolveLinkNonce(sessionId, fingerprint);
        const ack = await window.cyberslots.sessionLinkSubmit({
          hostSessionId: sessionId,
          text: fullText,
          links: linksSnapshot,
          displayText,
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          clientNonce,
        });
        if (!ack.ok) {
          if (shouldRotateSessionLinkNonce(ack)) {
            useSessionLinkStore.getState().clearLinkNonce(sessionId);
          }
          showToast({
            message:
              ack.error ||
              t('sessionLinkDispatchFailedToast', { reason: ack.blockedReason || t('failed') }),
            kind: ack.blockedReason ? 'warn' : 'error',
          });
          return;
        }
        useSessionLinkStore.getState().clearLinkNonce(sessionId);
        const liveLinks = useSessionLinkStore.getState().getDraftLinks(sessionId);
        const remaining = liveLinks.filter((l) => !submittedIds.has(l.id));
        if (remaining.length > 0) {
          useSessionLinkStore.getState().setDraftLinks(sessionId, remaining);
        } else {
          useSessionLinkStore.getState().clearDraftLinks(sessionId);
        }
        setText('');
        return;
      }

      const outcome = await useChatStore
        .getState()
        .steerLive(sessionId, fullText, undefined, undefined, undefined, linksSnapshot);
      if (outcome === 'failed' || outcome === 'blocked') return;
      const liveLinks = useSessionLinkStore.getState().getDraftLinks(sessionId);
      const remaining = liveLinks.filter((l) => !submittedIds.has(l.id));
      if (remaining.length > 0) {
        useSessionLinkStore.getState().setDraftLinks(sessionId, remaining);
      } else {
        useSessionLinkStore.getState().clearDraftLinks(sessionId);
      }
      setText('');
      if (outcome === 'steered') showToast({ message: t('injectedIntoRunningTurn') });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      showToast({
        message: msg || t('sessionLinkDispatchFailedToast', { reason: t('failed') }),
        kind: 'error',
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      ref={containerRef}
      data-sessionlink-card-bar=""
      className="mt-2 rounded-lg border border-info/30 bg-bg-input/90 p-2"
      onClick={(e) => e.stopPropagation()}
    >
      {/* 顶行：胶囊列表 + 移交 QuickZoom / 关闭 */}
      <div className="mb-1.5 flex items-center gap-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {draftLinks.map((link) => {
            const isDispatch = link.mode === 'dispatch';
            const scopeTag = formatSessionLinkChipScopeTag(link, {
              lastTurn: t('sessionLinkScopeShortLastTurn'),
              recent3: t('sessionLinkScopeShortRecent3'),
              recent6: t('sessionLinkScopeShortRecent6'),
              full: t('sessionLinkScopeShortFull'),
              turns: t('sessionLinkScopeShortTurns'),
              sourcePrefix: t('sessionLinkChipSourcePrefix'),
            });
            return (
              <span
                key={link.id}
                data-link-id={link.id}
                className={`inline-flex max-w-[210px] items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] leading-tight transition ${
                  isDispatch
                    ? 'border-accent/45 bg-accent/12 text-ink'
                    : 'border-info/40 bg-info/10 text-ink'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onInspectLink(link.id)}
                  className="inline-flex min-w-0 cursor-pointer items-center gap-1 text-left"
                >
                  <SessionLinkModeIcon mode={link.mode} size={11} />
                  <span className="truncate font-medium">
                    {isDispatch ? t('sessionLinkDispatchChipPrefix') : t('sessionLinkReadChipPrefix')} ·{' '}
                    {link.targetTitle || link.targetSessionId}
                  </span>
                  {scopeTag ? <span className="shrink-0 text-[10px] text-ink-faint">{scopeTag}</span> : null}
                </button>
                <button
                  type="button"
                  aria-label={t('sessionLinkRemoveChip')}
                  onClick={() => useSessionLinkStore.getState().removeDraftLink(sessionId, link.id)}
                  className="ml-0.5 shrink-0 rounded p-0.5 text-ink-faint hover:bg-bg-hover hover:text-ink"
                >
                  <X size={10} />
                </button>
              </span>
            );
          })}
        </div>
        <Tip content={t('sessionLinkCardBarExpand')}>
          <button
            type="button"
            data-sessionlink-expand-zoom=""
            aria-label={t('sessionLinkCardBarExpand')}
            onClick={() => {
              const draft = text;
              setText('');
              onExpandZoom(draft);
            }}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-bg-hover hover:text-ink"
          >
            <Maximize2 size={11} />
          </button>
        </Tip>
        <Tip content={t('sessionLinkCardBarDismiss')}>
          <button
            type="button"
            aria-label={t('sessionLinkCardBarDismiss')}
            onClick={onDismiss}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-bg-hover hover:text-ink"
          >
            <X size={11} />
          </button>
        </Tip>
      </div>

      {/* 底行：输入并发送 */}
      <div className="flex items-center gap-1.5 rounded-md border border-line bg-bg px-2 py-1 focus-within:border-accent/60">
        <input
          autoFocus={!disabled}
          value={text}
          disabled={sending || disabled}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
            if (e.key === 'Escape') onDismiss();
          }}
          placeholder={inputPlaceholder}
          className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-faint disabled:cursor-not-allowed disabled:opacity-60"
        />
        <button
          type="button"
          disabled={sending || disabled}
          onClick={() => void submit()}
          aria-label={t('send')}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
        >
          <CornerDownLeft size={12} />
        </button>
      </div>
    </div>
  );
}
