/**
 * ErrorCard — 桌面流内错误卡片（分层诊断 + 原文展开 + 重试/接管/重载控制）。
 * 从 MessageItem.tsx 抽出至 stream/leaves/（设计 §3.5 宿主叶子）。
 */

import { useEffect, useState } from 'react';
import { Check, ChevronRight, CircleAlert, Copy, RotateCcw } from 'lucide-react';

import { errorCardView, retryCountdownSeconds } from '@shared/errorDetail';
import type { UnifiedMessage } from '@shared/types';
import { useCopyFeedback } from '../../../hooks/useCopyFeedback';
import { useT } from '../../../i18n';
import { useChatStore } from '../../../store/chatStore';
import { Tip } from '../../Tip';
import { Collapsible } from './Collapsible';

function useRetryCountdown(nextAt?: number): number {
  const [left, setLeft] = useState(() => retryCountdownSeconds(nextAt));
  useEffect(() => {
    if (!nextAt) return;
    const tick = (): void => setLeft(retryCountdownSeconds(nextAt));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [nextAt]);
  return left;
}

export function ErrorCard({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'error' }>; sessionId: string }): JSX.Element {
  const t = useT();
  const continueTurn = useChatStore((s) => s.continueTurn);
  const cancelTurnRetry = useChatStore((s) => s.cancelTurnRetry);
  const retryTurnNow = useChatStore((s) => s.retryTurnNow);
  const retry = msg.retry;
  const countdown = useRetryCountdown(retry?.nextAt);
  const attempt = retry?.attempt;
  const maxAttempts = retry?.maxAttempts ?? attempt ?? 0;
  const isRateLimit = retry?.reason === 'rate-limit';
  const waiting = retry && !retry.exhausted && !retry.recovered && !retry.cancelled && retry.nextAt !== undefined && attempt !== undefined;
  const running = retry && !retry.exhausted && !retry.recovered && !retry.cancelled && retry.nextAt === undefined && attempt !== undefined;
  // 分层诊断信息（来源徽标 / 错误码 / HTTP 状态 / 脱敏原文）。旧消息与无诊断信息的
  // 错误没有 detail —— 此时卡面**完全维持旧观感**（只有 message + 重试行）。
  //
  // 展示判定走 `@shared/errorDetail.errorCardView`（契约 24 单一真源）：手机端
  // `ErrorBubble` 消费同一函数，两端对同一份 detail 必然得出相同结论。
  const view = errorCardView(msg.detail);
  const [rawOpen, setRawOpen] = useState(false);
  const [takeoverArmed, setTakeoverArmed] = useState(false);
  const [takeoverError, setTakeoverError] = useState<string | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const { isCopied, copy } = useCopyFeedback();
  const canTakeover = msg.detail?.code === 'session-occupied';
  const canReload = msg.detail?.code === 'session-stale';
  const doTakeover = async (): Promise<void> => {
    try {
      await window.cyberslots.sessionTakeover(sessionId);
      setTakeoverArmed(false);
      setTakeoverError(null);
    } catch (err) {
      setTakeoverError(err instanceof Error ? err.message : String(err));
    }
  };
  const doReload = async (): Promise<void> => {
    try {
      await window.cyberslots.sessionReload(sessionId);
      setReloadError(null);
    } catch (err) {
      setReloadError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div className="flex items-start gap-2 rounded-xl border border-err/30 bg-err/5 px-4 py-2.5 text-ui text-err">
      <CircleAlert size={15} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        {/* 长 JSON/URL 无空格串强制任意点断行，否则撑破卡片边框 */}
        <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
          {view.messageKey
            ? t(view.messageKey as Parameters<typeof t>[0], view.messageParams)
            : msg.message}
        </span>
        {view.hasMeta && (
          <div
            data-testid="error-meta"
            className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-faint"
          >
            {view.badgeKey && (
              <span className="rounded border border-line px-1.5 py-px leading-4">{t(view.badgeKey)}</span>
            )}
            {view.code && <span className="font-mono [overflow-wrap:anywhere]">{view.code}</span>}
            {view.status !== undefined && <span className="font-mono">HTTP {view.status}</span>}
          </div>
        )}
        {/* 原文入口：**有内容才给**（无 raw 时不渲染，杜绝「点了展开一片空白」）。 */}
        {view.rawText && (
          <>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-faint">
              <button
                type="button"
                onClick={() => setRawOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded border border-line px-1.5 py-px leading-4 transition hover:bg-bg-hover hover:text-ink"
              >
                <ChevronRight
                  size={11}
                  className={'transition-transform ' + (rawOpen ? 'rotate-90' : '')}
                />
                {rawOpen ? t('errRawHide') : t('errRawShow')}
              </button>
              {view.rawTruncated && <span>{t('errRawTruncated', { n: String(view.rawChars) })}</span>}
            </div>
            <Collapsible open={rawOpen}>
              <div className="mt-1.5">
                <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg bg-bg px-3 py-2 font-mono text-[12px] leading-5 text-ink-soft">
                  {view.rawText}
                </pre>
                <div className="mt-1 flex justify-end">
                  <Tip content={isCopied() ? t('copied') : t('errRawCopy')}>
                    <button
                      type="button"
                      onClick={() => void copy(view.rawText!)}
                      className="inline-flex items-center gap-1 rounded border border-line px-1.5 py-px text-[11px] leading-4 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      {isCopied() ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
                    </button>
                  </Tip>
                </div>
              </div>
            </Collapsible>
          </>
        )}
        {canReload && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-soft">
            <button
              type="button"
              onClick={() => void doReload()}
              className="rounded-full border border-line px-2.5 py-1 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              {t('kimiReload')}
            </button>
            {reloadError && <span className="text-err">{reloadError}</span>}
          </div>
        )}
        {canTakeover && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-soft">
            {takeoverArmed ? (
              <>
                <span className="text-ink-soft">{t('kimiTakeoverWarning')}</span>
                <button
                  type="button"
                  onClick={() => void doTakeover()}
                  className="rounded-full border border-err/30 px-2.5 py-1 text-err transition hover:bg-err/10"
                >
                  {t('kimiTakeoverConfirm')}
                </button>
                <button
                  type="button"
                  onClick={() => setTakeoverArmed(false)}
                  className="rounded-full border border-line px-2.5 py-1 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {t('cancel')}
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setTakeoverArmed(true)}
                className="rounded-full border border-err/30 px-2.5 py-1 text-err transition hover:bg-err/10"
              >
                {t('kimiTakeover')}
              </button>
            )}
            {takeoverError && <span className="text-err">{takeoverError}</span>}
          </div>
        )}
        {retry?.exhausted ? (
          <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-ink-soft">
            <span>
              {t('errorRetryExhausted', { n: String(attempt ?? maxAttempts) })}
            </span>
            <button
              onClick={() => void continueTurn(sessionId)}
              className="inline-flex items-center gap-1 rounded-lg border border-err/30 px-2.5 py-1 text-err transition hover:bg-err/10"
            >
              <RotateCcw size={12} />
              {t('errorRetryCurrent')}
            </button>
          </div>
        ) : waiting ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-soft">
            <span>
              {t(isRateLimit ? 'errorRetryRateLimitAttempt' : 'errorRetryAttempt', {
                attempt: String(attempt),
                max: String(maxAttempts),
                seconds: String(countdown),
              })}
            </span>
            {retry?.canRetryNow === true && (
              <button
                onClick={() => void retryTurnNow(sessionId)}
                className="rounded-lg border border-line px-2.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                {t('errorRetryNow')}
              </button>
            )}
            <button
              onClick={() => void cancelTurnRetry(sessionId)}
              className="rounded-lg border border-line px-2.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              {t('errorRetryCancel')}
            </button>
          </div>
        ) : running ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-soft">
            <span>
              {t(isRateLimit ? 'errorRetryRateLimitRunning' : 'errorRetryRunning', {
                attempt: String(attempt),
                max: String(maxAttempts),
              })}
            </span>
            <button
              onClick={() => void cancelTurnRetry(sessionId)}
              className="rounded-lg border border-line px-2.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              {t('errorRetryCancel')}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
