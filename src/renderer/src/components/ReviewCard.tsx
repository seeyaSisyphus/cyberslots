/**
 * ReviewCard — 代码评审结论卡（claude `ReportFindings`）。
 *
 * 引擎把 `/code-review` 的发现按严重度降序一次性上报：每条带文件/行号/摘要/
 * 失败场景/验证状态（CONFIRMED | PLAUSIBLE），修复后重报时另带 outcome。
 * 本卡把这份结构变成可扫、可跳、可复制的清单：
 *   · 卡头：条数 + 引擎自报 level + 验证状态计数；
 *   · 每条：`file:line`（work 模式可点开变更面板）+ 验证/处置徽标 + 摘要，
 *     点行展开失败场景全文；
 *   · 卡头复制按钮输出整份 Markdown，便于贴进 issue / PR。
 *
 * 刻意不做：一键应用修复（工具只报告，不带 patch）、跨调用合并（无稳定批次 id）、
 * 把 verdict 当严重度排序（数组顺序才是严重度）。
 */

import { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, ClipboardCheck, Copy } from 'lucide-react';
import type { ReviewFinding, UnifiedMessage } from '@shared/types';
import { findingLine, REVIEW_OUTCOME_LABEL_KEY } from '@shared/reviewFindings';
import { isVirtualPath } from '@shared/virtualPath';
import { isToolCallActive } from '@shared/toolCallActivity';
import { useT } from '../i18n';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useChatStore } from '../store/chatStore';
import { BrandSpinner } from './brand';
import { useStreamNavigateToSession } from './stream/StreamFoldContext';
import { Tip } from './Tip';

type ToolMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

/** 折叠态默认展示的条数（其余走 `+N more`；展开后卡内滚动）。 */
const VISIBLE_LIMIT = 5;

export function ReviewCard({ msg, sessionId }: { msg: ToolMsg; sessionId: string }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const { isCopied, copy } = useCopyFeedback();
  const active = isToolCallActive(msg);
  const failed = msg.status === 'failed';
  const findings = msg.content?.findings;
  const items = findings?.items ?? [];
  const confirmed = items.filter((f) => f.verdict === 'CONFIRMED').length;
  const plausible = items.length - confirmed;
  const isWork = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.chatMode === 'work');
  const navigateToSession = useStreamNavigateToSession();

  const markdown = useMemo(() => {
    const head = `## ${t('reviewTitle')} — ${t('reviewFindings', { n: items.length })}${findings?.level ? ` (${findings.level})` : ''}`;
    const rows = items.map((f, i) => {
      const meta = [f.verdict, f.outcome, f.category].filter(Boolean).join(' · ');
      return `${i + 1}. ${meta ? `**${meta}** ` : ''}\`${findingLine(f)}\` — ${f.summary}\n   ${f.failureScenario.replace(/\n/g, '\n   ')}`;
    });
    return [head, ...rows].join('\n\n');
  }, [findings?.level, items, t]);

  const toggleFinding = (i: number): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  };

  const openFile = (f: ReviewFinding): void => {
    if (!isWork || msg.status !== 'completed' || isVirtualPath(f.file)) return;
    navigateToSession?.(sessionId);
    useChatStore.getState().requestChangePreview(sessionId, f.file, f.line);
  };

  const visible = showAll ? items : items.slice(0, VISIBLE_LIMIT);
  const hidden = items.length - visible.length;

  return (
    <div
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]' : failed ? 'border-err/30 bg-bg-panel/50' : 'border-line bg-bg-panel/50'
      }`}
    >
      <div className="flex items-center gap-2.5 px-3.5 py-2.5">
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${active ? 'bg-accent/10 text-accent' : failed ? 'bg-err/10 text-err' : 'bg-bg-hover text-ink-faint'}`}>
            {active ? <BrandSpinner size={12} /> : <ClipboardCheck size={12} />}
          </span>
          <span className="truncate text-[13px] font-semibold leading-tight text-ink">{t('reviewTitle')}</span>
          <span className="shrink-0 rounded-full bg-bg-active/70 px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-ink-faint">
            {t('reviewFindings', { n: items.length })}
          </span>
          {msg.content?.bgFallbackSettled && (
            <span className="shrink-0 text-[11px] text-ink-faint">{t('subagentMemberUnknown')}</span>
          )}
          {findings?.level && (
            <span className="shrink-0 rounded-full border border-line px-1.5 py-0.5 font-mono text-[10px] text-ink-faint">
              {findings.level}
            </span>
          )}
          {items.length > 0 && (
            <span className="hidden shrink-0 items-center gap-1.5 text-[10.5px] tabular-nums text-ink-faint sm:flex">
              {confirmed > 0 && <span className="text-ok">{t('reviewConfirmedCount', { n: confirmed })}</span>}
              {plausible > 0 && <span>{t('reviewPlausibleCount', { n: plausible })}</span>}
            </span>
          )}
        </button>
        {items.length > 0 && (
          <Tip content={t('reviewCopyAll')} side="top">
            <button
              type="button"
              onClick={() => void copy(markdown, 'all')}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              aria-label={t('reviewCopyAll')}
            >
              {isCopied('all') ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
            </button>
          </Tip>
        )}
        <button type="button" onClick={() => setOpen(!open)} className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-bg-hover" aria-label={open ? t('reviewCollapse') : t('reviewExpand')}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      </div>
      {open && (
        <div className="max-h-[440px] space-y-2 overflow-auto border-t border-line/60 bg-bg-panel/40 px-3.5 py-2.5 scroll-quiet">
          {msg.content?.bgFallbackSettled && (
            <p className="text-[11px] leading-5 text-ink-faint">{t('subagentFallbackSettled')}</p>
          )}
          {items.length === 0 ? (
            <div className="whitespace-pre-wrap break-words py-1 text-[11.5px] leading-[17px] text-ink-faint">
              {active ? t('reviewLoading') : msg.content?.text || t('reviewNoFindings')}
            </div>
          ) : (
            <>
              {visible.map((f, i) => {
                const isOpen = expanded.has(i);
                const canOpenFile = isWork && msg.status === 'completed' && !isVirtualPath(f.file);
                return (
                  <div key={`${f.file}:${f.line ?? 0}:${i}`} className="rounded-lg border border-line/60 bg-bg-panel/50">
                    <div className="flex items-start gap-2 px-2.5 py-1.5">
                      <Tip content={canOpenFile ? t('reviewOpenFile') : findingLine(f)} side="top">
                        <button
                          type="button"
                          onClick={() => openFile(f)}
                          className={`shrink-0 font-mono text-[11px] leading-[16px] ${canOpenFile ? 'text-accent hover:underline' : 'cursor-default text-ink-soft'}`}
                        >
                          {findingLine(f)}
                        </button>
                      </Tip>
                      {f.verdict && (
                        <span
                          className={`shrink-0 rounded border px-1 py-0.5 font-mono text-[9.5px] leading-[11px] ${
                            f.verdict === 'CONFIRMED'
                              ? 'border-ok/30 bg-ok/10 text-ok'
                              : 'border-line bg-bg-active/40 text-ink-faint'
                          }`}
                        >
                          {f.verdict}
                        </span>
                      )}
                      {f.outcome && (
                        <span className={`shrink-0 font-mono text-[9.5px] leading-[11px] ${f.outcome === 'fixed' ? 'text-ok' : 'text-ink-faint'}`}>
                          {t(REVIEW_OUTCOME_LABEL_KEY[f.outcome])}
                        </span>
                      )}
                      {f.category && <span className="shrink-0 font-mono text-[9.5px] leading-[11px] text-ink-faint/80">{f.category}</span>}
                    </div>
                    <button type="button" onClick={() => toggleFinding(i)} className="flex w-full items-start gap-1.5 px-2.5 pb-1.5 text-left">
                      <span className="min-w-0 flex-1 text-[12px] leading-[17px] text-ink">{f.shortSummary ?? f.summary}</span>
                      <span className="mt-[2px] shrink-0 text-ink-faint">{isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}</span>
                    </button>
                    {isOpen && (
                      <div className="space-y-1 border-t border-line/40 px-2.5 py-1.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-faint">{t('reviewFailureScenario')}</div>
                        <div className="whitespace-pre-wrap break-words text-[11.5px] leading-[17px] text-ink-soft">{f.failureScenario}</div>
                        {f.shortSummary && f.shortSummary !== f.summary && <div className="text-[11px] leading-[16px] text-ink-faint">{f.summary}</div>}
                      </div>
                    )}
                  </div>
                );
              })}
              {hidden > 0 && (
                <button type="button" onClick={() => setShowAll(true)} className="w-full rounded-md py-1 text-[11px] text-ink-faint hover:bg-bg-hover hover:text-ink">
                  {t('reviewMore', { n: hidden })}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
