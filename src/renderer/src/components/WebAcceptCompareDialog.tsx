/**
 * WebAcceptCompareDialog — 验收闭环「复验」并排对比浮层（V1.5 §5.6）。
 * 挂载在 App 根部，数据来自 webAcceptStore.compare：左「批注时」原图
 * （thumbDataUrl，缺则读落盘附件）/ 右「当前」重裁图（webRecapture 回包），
 * 零 API 肉眼对比。selector 失效/重截失败时给「整页截图对比」兜底。
 * 样式沿用 WebSendConfirmDialog 的全局浮层模式；Esc/点遮罩关闭。
 */

import { useEffect, useState } from 'react';

import { X } from 'lucide-react';

import { BrandSpinner } from './brand';

import { useEscClose } from '../hooks/useEscClose';
import { useT } from '../i18n';
import { useWebAcceptStore } from '../store/webAcceptStore';
import { IconButton } from './IconButton';
import OverlaySurface from './OverlaySurface';

export default function WebAcceptCompareDialog(): JSX.Element | null {
  const t = useT();
  const compare = useWebAcceptStore((s) => s.compare);
  const batch = useWebAcceptStore((s) => (compare ? (s.batches[compare.sessionId] ?? []).find((b) => b.id === compare.batchId) : undefined));
  const closeCompare = useWebAcceptStore((s) => s.closeCompare);
  const compareFull = useWebAcceptStore((s) => s.compareFull);
  const close = (): void => closeCompare();
  useEscClose(!!compare, close);

  const item = batch?.items.find((i) => i.id === compare?.itemId);
  // 原图：清单缩略图优先；缺则读批注时刻落盘的 1x 裁剪图（同 MessageItem 附件读盘口径）。
  const [originUrl, setOriginUrl] = useState<string | null>(null);
  const [showDiff, setShowDiff] = useState(true);
  useEffect(() => {
    setOriginUrl(item?.thumbDataUrl ?? null);
    setShowDiff(true);
    if (!item || item.thumbDataUrl || !item.attachmentPath) return;
    let alive = true;
    void window.cyberslots.attachmentDataUrl(item.attachmentPath).then((d) => {
      if (alive && d) setOriginUrl(d);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [item]);

  if (!compare) return null;
  const pct = typeof compare.diffRatio === 'number' ? Number((compare.diffRatio * 100).toFixed(2)) : 0;
  const cols = [
    { label: t('webAcceptBefore'), src: originUrl },
    { label: t('webAcceptNow'), src: compare.currentDataUrl ?? null },
    ...(compare.diffDataUrl && showDiff ? [{ label: t('webAcceptDiffLabel'), src: compare.diffDataUrl }] : []),
  ];
  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      source="web.acceptCompare"
      className="flex items-center justify-center modal-backdrop"
      onClick={close}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex max-h-[80vh] max-w-[94vw] flex-col rounded-2xl border border-line bg-bg p-5 shadow-2xl ${compare.diffDataUrl && showDiff ? 'w-[980px]' : 'w-[760px]'}`}
      >
        <div className="mb-3 flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-sm font-semibold">{t('webAcceptRecheck')}</span>
          {compare.phase === 'ok' && compare.diffStatus && (
            <span
              data-accept-diff-badge
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                compare.diffStatus === 'match'
                  ? 'bg-emerald-500/15 text-emerald-500'
                  : compare.diffStatus === 'dimension-mismatch'
                    ? 'bg-warn/15 text-warn'
                    : 'bg-err/15 text-err'
              }`}
            >
              {compare.diffStatus === 'match'
                ? t('webAcceptDiffMatch')
                : compare.diffStatus === 'dimension-mismatch'
                  ? t('webAcceptDiffMismatch')
                  : t('webAcceptDiffPixels', { pct, n: compare.diffPixels ?? 0 })}
            </span>
          )}
          {item && (
            <span className="min-w-0 flex-1 truncate text-[12px] text-ink-faint" title={item.selector || undefined}>
              {item.selector || t('webAcceptRegion')}{item.instruction ? ` · ${item.instruction}` : ''}
            </span>
          )}
          {compare.phase === 'ok' && compare.diffDataUrl && (
            <button
              className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              onClick={() => setShowDiff((v) => !v)}
            >
              {showDiff ? t('webAcceptHideDiff') : t('webAcceptShowDiff')}
            </button>
          )}
          <IconButton
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
            bare
            label={t('cancel')}
            onClick={close}
          >
            <X size={14} />
          </IconButton>
        </div>

        {compare.phase === 'loading' ? (
          <div className="flex items-center justify-center gap-2 py-16 text-ui text-ink-soft">
            <BrandSpinner size={15} color="var(--accent)" />
            {t('webAcceptLoading')}
          </div>
        ) : compare.phase === 'stale' || compare.phase === 'error' ? (
          <div className="flex flex-col items-center gap-3 py-10 text-center">
            <div className="text-ui text-ink-soft">
              {compare.phase === 'stale' ? t('webAcceptStale') : t('webAcceptFailed')}
            </div>
            <button
              className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
              onClick={compareFull}
            >
              {t('webAcceptFull')}
            </button>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 gap-3">
            {cols.map((col) => (
              <div key={col.label} className="flex min-w-0 flex-1 flex-col">
                <div className="mb-1 text-center text-[11.5px] text-ink-faint">{col.label}</div>
                <div className="flex min-h-40 flex-1 items-center justify-center overflow-auto rounded-lg border border-line bg-bg-input p-1">
                  {col.src
                    ? <img src={col.src} alt={col.label} className="max-h-full max-w-full object-contain" />
                    : <span className="text-[11.5px] text-ink-faint">{t('webAcceptNoImage')}</span>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </OverlaySurface>
  );
}
