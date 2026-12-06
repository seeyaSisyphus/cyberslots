/**
 * WebErrorReportReview — 「一键反馈报错」的发送前复核层。
 *
 * 为什么补这一层：报错按钮此前直接发送，用户没有机会补一句「期望是什么」，
 * 也无法把截图/设计稿贴进同一条消息。这里复用 Composer 粘贴管线与调试抽屉的
 * 复核语义：报错数据仍是主进程快照，用户确认后才过脱敏闸并发送。
 */

import { useEffect, useState } from 'react';
import { Send, TriangleAlert, X } from 'lucide-react';

import type { WebErrorReport } from '@shared/webBrowser';
import { useEscClose } from '../hooks/useEscClose';
import { usePasteImages } from '../hooks/usePasteImages';
import { useSendKeyHandler } from '../hooks/useSendKeyHandler';
import { useT } from '../i18n';
import { formatShortcutText } from '../shortcuts';
import { useChatStore } from '../store/chatStore';
import { BrandSpinner } from './brand';
import { PastedImageTray } from './PastedImageTray';

export default function WebErrorReportReview({ sessionId, onClose }: {
  sessionId: string;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const sendWebErrorReport = useChatStore((s) => s.sendWebErrorReport);
  const [report, setReport] = useState<WebErrorReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const paste = usePasteImages();

  useEscClose(!sending, () => { if (!sending) onClose(); });

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setFailed(false);
    void window.cyberslots
      .webErrorReport(sessionId)
      .then((next) => {
        if (!alive) return;
        setReport(next);
        setLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setFailed(true);
        setLoading(false);
      });
    return () => { alive = false; };
  }, [sessionId]);

  const errorCount = (report?.consoleErrors.length ?? 0) + (report?.netErrors.length ?? 0);
  const canSend = !!report && errorCount > 0 && !sending && !loading;

  const submit = async (): Promise<void> => {
    if (!canSend) return;
    setSending(true);
    const ok = await sendWebErrorReport(sessionId, {
      note: note.trim() || undefined,
      attachments: paste.paths,
    });
    setSending(false);
    // 脱敏闸取消时保留复核层与用户草稿；发送/入队成功才关闭。
    if (!ok) return;
    paste.clear();
    onClose();
  };
  const onKeyDown = useSendKeyHandler<HTMLTextAreaElement>({
    mode: 'ctrl-enter',
    onSend: () => void submit(),
  });

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center modal-backdrop p-3">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('webErrReviewTitle')}
        className="flex max-h-full w-[min(560px,100%)] flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl"
      >
        <div className="flex shrink-0 items-center gap-2 px-4 pt-3.5 pb-2">
          <TriangleAlert size={15} className="shrink-0 text-err" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold text-ink">{t('webErrReviewTitle')}</div>
            <div className="truncate text-[10.5px] text-ink-faint">{formatShortcutText(t('webErrReviewHint'))}</div>
          </div>
          <button
            type="button"
            aria-label={t('cancel')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
            disabled={sending}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-ink-faint">
              <BrandSpinner size={14} />
              {t('webErrReviewLoading')}
            </div>
          ) : failed || !report ? (
            <div className="rounded-lg border border-line bg-bg-input px-3 py-3 text-[12px] text-ink-faint">
              {t('webErrReviewLoadFailed')}
            </div>
          ) : errorCount === 0 ? (
            <div className="rounded-lg border border-line bg-bg-input px-3 py-3 text-[12px] text-ink-faint">
              {t('webErrReviewEmpty')}
            </div>
          ) : (
            <div className="mb-2.5 rounded-lg border border-line bg-bg-input px-3 py-2.5">
              <div className="text-[12px] font-medium text-ink">
                {t('webErrReviewCounts', { c: report.consoleErrors.length, n: report.netErrors.length })}
              </div>
              <div className="mt-1 truncate text-[11px] text-ink-soft">
                {report.title || report.url}
              </div>
              <div className="mt-0.5 truncate text-[10.5px] text-ink-faint">
                {report.url}
              </div>
            </div>
          )}

          <textarea
            autoFocus
            rows={3}
            value={note}
            disabled={loading || failed || errorCount === 0}
            placeholder={t('webErrReviewPlaceholder')}
            className="w-full resize-none rounded-lg border border-line bg-bg-input px-2.5 py-2 text-[12px] leading-5 text-ink outline-none focus:border-accent disabled:opacity-50"
            onChange={(e) => setNote(e.target.value)}
            onPaste={paste.paste}
            onKeyDown={onKeyDown}
          />
          <div className="mt-2">
            <PastedImageTray images={paste.images} onRemove={paste.remove} />
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 px-4 pb-3.5 pt-2">
          <button
            type="button"
            disabled={sending}
            className="rounded-lg border border-line px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-40"
            onClick={onClose}
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            disabled={!canSend}
            className="flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
            onClick={() => void submit()}
          >
            {sending ? <BrandSpinner size={12} color="#fff" /> : <Send size={12} />}
            {t('dbgPromptSend')}
          </button>
        </div>
      </div>
    </div>
  );
}
