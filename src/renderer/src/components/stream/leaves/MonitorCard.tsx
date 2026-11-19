/**
 * MonitorCard — 桌面 Claude Code Monitor 工具卡（命令 / WebSocket 长驻观察）。
 * 从 MessageItem.tsx 抽出至 stream/leaves/（设计 §3.5 宿主叶子），状态与耗时派生
 * 复用 `@shared/monitorCardViewModel`（桌面保留运行态 `localStartedAt` 本机时钟外推）。
 */

import { useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Radar } from 'lucide-react';

import { fmtDurationShort } from '@shared/format';
import { deriveMonitorCardViewModel } from '@shared/monitorCardViewModel';
import type { UnifiedMessage } from '@shared/types';
import { useCopyFeedback } from '../../../hooks/useCopyFeedback';
import { useT } from '../../../i18n';
import { BrandSpinner } from '../../brand';
import { RowIconSlot } from '../../RowIconSlot';
import { Collapsible } from './Collapsible';
import { ToolLine } from './ToolLine';

/** Claude Code `Monitor` 工具卡：命令 / WebSocket 长驻观察。
 *  折叠态一行（描述 + 状态 + 耗时 + 事件数 + 最后事件），展开看目标与有界事件尾部；
 *  不把每行 stdout 灌进主对话（那是 ShellCard 的职责，长驻观察会淹没正文）。 */
export function MonitorCard({ msg }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }> }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { copy, isCopied } = useCopyFeedback();
  const m = msg.content?.monitor;
  if (!m) return <ToolLine msg={msg} />;
  // 终态用适配器定格的 elapsedMs（旧卡片无该字段才回退 durationMs）；运行中才按
  // 本机 startedAt 外推 —— 否则任务结束后耗时仍随墙钟增长（经 @shared/monitorCardViewModel 统一规则）。
  const { active, failed, statusKey, elapsed } = deriveMonitorCardViewModel({
    status: msg.status,
    fallbackSettled: msg.content?.bgFallbackSettled,
    timedOut: m.timedOut,
    elapsedMs: m.elapsedMs ?? msg.content?.elapsedMs,
    durationMs: msg.durationMs,
    localStartedAt: m.startedAt,
  });
  const statusLabel = t(statusKey);
  return (
    <div className="text-ui">
      <button
        onClick={() => setOpen((v) => !v)}
        className="group flex w-full items-center gap-2 text-left"
        style={{ minHeight: 20 }}
        aria-expanded={open}
        aria-label={open ? t('bgRailCollapse') : t('bgRailExpand')}
      >
        <RowIconSlot>
          {active ? (
            <BrandSpinner size={12} className="shrink-0 text-accent" />
          ) : (
            <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
          )}
        </RowIconSlot>
        <Radar size={12} className="shrink-0 text-accent" strokeWidth={2} />
        <span className="min-w-0 truncate text-[12px] leading-[20px] font-medium text-ink-soft">
          {msg.title || m.target}
        </span>
        <span className="shrink-0 text-[10.5px] leading-[20px] text-ink-faint">{statusLabel}</span>
        {elapsed != null && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">
            {fmtDurationShort(elapsed)}
          </span>
        )}
        {m.eventCount != null && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">
            {t('bgMonitorEvents', { n: m.eventCount })}
          </span>
        )}
        {m.lastEvent && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-[20px] text-ink-faint/80">
            {m.lastEvent}
          </span>
        )}
        {open ? (
          <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
        ) : (
          <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
        )}
      </button>
      <Collapsible open={open}>
        <div className="ml-[6px] mt-1 border-l-2 border-line pl-3.5">
          <div className="group flex items-center gap-2 font-mono text-[11.5px] leading-5 text-ink-faint">
            <span className="shrink-0">{m.kind === 'ws' ? 'WS' : '$'}</span>
            <span className="min-w-0 flex-1 truncate">{m.target}</span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                void copy(m.target, 'monitor');
              }}
              className="shrink-0 rounded p-0.5 text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover:opacity-100"
              aria-label={t('bgMonitorCopyTarget')}
            >
              {isCopied('monitor') ? <Check size={11} className="text-success" /> : <Copy size={11} />}
            </button>
          </div>
          {msg.content?.bgFallbackSettled && (
            <p className="mt-1 text-[11px] leading-4 text-ink-faint">{t('subagentFallbackSettled')}</p>
          )}
          {m.events?.length ? (
            <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-ink-faint">
              {m.events.join('\n')}
            </pre>
          ) : (
            <div className="mt-1 text-[11px] leading-4 text-ink-faint">{t('bgMonitorNoEvents')}</div>
          )}
          {(m.exitCode != null || m.timedOut) && (
            <div className="mt-1 flex gap-2 text-[11px] leading-4 text-ink-faint">
              {m.exitCode != null && <span>{t('bgMonitorExitCode', { code: m.exitCode })}</span>}
              {m.timedOut && <span className="text-warning">{t('bgMonitorTimedOut')}</span>}
            </div>
          )}
        </div>
      </Collapsible>
    </div>
  );
}
