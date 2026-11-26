/**
 * QuotaChannelSummaryView — 多通道 5h/7d 窗口额度明细列表（跨端唯一表现件，契约 455 / 566）。
 *
 * 纯表现层：禁 useT / store / 平台全局，通道名、窗口名与倒计时文本均由双端包装器注入。
 */

import { Fragment } from 'react';

export type QuotaChannelTone = 'ok' | 'warn' | 'err';

export interface QuotaChannelWindowLineItem {
  window: '5h' | 'weekly';
  label: string;
  percent: number;
  tone: QuotaChannelTone;
  resetsText?: string;
}

export interface QuotaChannelLineItem {
  key: string;
  dotClass: string;
  label: string;
  highlight?: boolean;
  percent: number;
  tone: QuotaChannelTone;
  resetsText?: string;
  windows?: readonly QuotaChannelWindowLineItem[];
}

export interface QuotaChannelSummaryViewProps {
  channels: readonly QuotaChannelLineItem[];
  staleText?: string;
  className?: string;
}

const TONE_TEXT_CLASS: Record<QuotaChannelTone, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  err: 'text-err',
};

function buildChannelLayouts(channels: readonly QuotaChannelLineItem[]): Array<{
  ch: QuotaChannelLineItem;
  spacerRow?: number;
  startRow: number;
  windows: readonly QuotaChannelWindowLineItem[];
}> {
  let nextRow = 1;
  return channels.map((ch, ci) => {
    const spacerRow = ci > 0 ? nextRow++ : undefined;
    const windows: readonly QuotaChannelWindowLineItem[] =
      ch.windows && ch.windows.length > 0
        ? ch.windows
        : [{ window: '5h', label: '', percent: ch.percent, tone: ch.tone, resetsText: ch.resetsText }];
    const startRow = nextRow;
    nextRow += windows.length;
    return { ch, spacerRow, startRow, windows };
  });
}

export function QuotaChannelSummaryView({
  channels,
  staleText,
  className = '',
}: QuotaChannelSummaryViewProps): JSX.Element | null {
  if (channels.length === 0) return null;
  const layouts = buildChannelLayouts(channels);
  return (
    <div className={`space-y-1 text-[11px] leading-4 tabular-nums ${className}`}>
      <div className="grid grid-cols-[4rem_auto_2.5rem_minmax(0,1fr)] items-baseline gap-x-2 gap-y-0.5">
        {layouts.map(({ ch, spacerRow, startRow, windows }) => (
          <Fragment key={ch.key}>
            {spacerRow !== undefined && (
              <div aria-hidden="true" className="h-0.5" style={{ gridColumn: '1 / -1', gridRow: spacerRow }} />
            )}
            <span
              className="flex min-w-0 items-center gap-1 self-center whitespace-nowrap"
              style={{
                gridColumn: 1,
                gridRow: windows.length > 1 ? `${startRow} / span ${windows.length}` : startRow,
              }}
            >
              <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${ch.dotClass}`} />
              <span className={`truncate ${ch.highlight ? 'font-medium text-ink' : 'text-ink-faint'}`}>{ch.label}</span>
            </span>
            {windows.map((w, wi) => {
              const row = startRow + wi;
              return (
                <Fragment key={`${ch.key}-${w.window}`}>
                  <span
                    className="self-baseline whitespace-nowrap text-[10.5px] text-ink-faint"
                    style={{ gridColumn: 2, gridRow: row }}
                  >
                    {w.label}
                  </span>
                  <span
                    className={`justify-self-end self-baseline whitespace-nowrap text-right font-medium ${TONE_TEXT_CLASS[w.tone]}`}
                    style={{ gridColumn: 3, gridRow: row }}
                  >
                    {w.percent}%
                  </span>
                  {w.resetsText ? (
                    <span
                      className="truncate self-baseline pl-1 text-[10.5px] text-ink-faint"
                      style={{ gridColumn: 4, gridRow: row }}
                    >
                      {w.resetsText}
                    </span>
                  ) : (
                    <span aria-hidden="true" style={{ gridColumn: 4, gridRow: row }} />
                  )}
                </Fragment>
              );
            })}
          </Fragment>
        ))}
      </div>
      {staleText ? (
        <div data-account-stale className="text-[10px] text-ink-faint">
          {staleText}
        </div>
      ) : null}
    </div>
  );
}
