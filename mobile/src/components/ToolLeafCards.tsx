import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Radar } from 'lucide-react';
import { buildRows, foldRows, type Row } from '@shared/diffRows';
import { editChangeCounts } from '@shared/editChangeCounts';
import { fmtDurationShort } from '@shared/format';
import { deriveMonitorCardViewModel } from '@shared/monitorCardViewModel';
import { findingLine, REVIEW_OUTCOME_LABEL_KEY } from '@shared/reviewFindings';
import { EDIT_VERB_PREFIX_RE } from '@shared/subagentEditExtract';
import { assertNever, toolPresentationOf } from '@shared/toolPresentation';
import { isToolCallActive } from '@shared/toolCallActivity';
import { useT } from '../i18n';
import { copyText } from '../services/clipboard';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { DiffStat } from './changeStats';
import { CompactionCard } from './CompactionCard';
import { FileTypeIcon } from './fileBrandLogos';
import { SkillProposalCard } from './SkillProposalCard';
import { Collapsible, Ic, ShellCard, ToolLine, type ToolCallMsg } from './activityLeaves';
import { resolveEditCardBody, useMessageBody } from './useToolBody';
import { useDeferredBodyAutoFetch } from './deferredBodyAutoFetch';
import { useFoldDefaults } from './streamContext';

/** 代码评审结论卡（桌面 ReviewCard 同构）：卡头条数/level/验证计数，逐条
 *  `file:line` + verdict/outcome + 摘要，点行展开失败场景。移动端无 hover，
 *  复制按钮常驻（契约 346）；文件路径点击复制坐标（移动端没有编辑器面板）。 */
export function ReviewCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const active = isToolCallActive(msg);
  const failed = msg.status === 'failed';
  const items = msg.findings?.items ?? [];
  const level = msg.findings?.level;
  const confirmed = items.filter((f) => f.verdict === 'CONFIRMED').length;
  const plausible = items.length - confirmed;
  const visible = showAll ? items : items.slice(0, 3);
  const hidden = items.length - visible.length;
  const markdown = useMemo(() => {
    const head = `## ${t('reviewTitle')} — ${t('reviewFindings', { n: items.length })}${level ? ` (${level})` : ''}`;
    const rows = items.map((f, i) => {
      const meta = [f.verdict, f.outcome, f.category].filter(Boolean).join(' · ');
      return `${i + 1}. ${meta ? `**${meta}** ` : ''}\`${findingLine(f)}\` — ${f.summary}\n   ${f.failureScenario.replace(/\n/g, '\n   ')}`;
    });
    return [head, ...rows].join('\n\n');
  }, [items, level, t]);
  const copyAll = (): void => {
    haptics.impact('light');
    void copyText(markdown).then((ok) => {
      if (ok) setCopied(true);
    });
  };
  const onHead = (): void => {
    haptics.impact('light');
    setOpen(!open);
  };
  const toggleFinding = (i: number): void => {
    haptics.impact('light');
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  };
  return (
    <div
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]' : failed ? 'border-err/30 bg-bg-panel/60' : 'border-line bg-bg-panel/60'
      }`}
    >
      <div className="flex items-center gap-2.5 px-3 py-2.5">
        <button type="button" onClick={onHead} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${active ? 'bg-accent/10 text-accent' : failed ? 'bg-err/10 text-err' : 'bg-bg-hover text-ink-faint'}`}>
            {active ? <BrandSpinner size={12} /> : <Ic name="clipCheck" size={12} />}
          </span>
          <span className="truncate text-[13px] font-semibold leading-tight text-ink">{t('reviewTitle')}</span>
          <span className="shrink-0 rounded-full bg-bg-active/70 px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-ink-faint">
            {t('reviewFindings', { n: items.length })}
          </span>
          {msg.bgFallbackSettled && (
            <span className="shrink-0 text-[11px] text-ink-faint">{t('subagentMemberUnknown')}</span>
          )}
          {level && <span className="shrink-0 rounded-full border border-line px-1.5 py-0.5 font-mono text-[10px] text-ink-faint">{level}</span>}
        </button>
        {items.length > 0 && (
          <button
            type="button"
            onClick={copyAll}
            aria-label={t('reviewCopyAll')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-faint active:bg-bg-hover"
          >
            <Ic name={copied ? 'clipCheck' : 'copy'} size={13} className={copied ? 'text-ok' : undefined} />
          </button>
        )}
        <button type="button" onClick={onHead} aria-label={open ? t('collapse') : t('expand')} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-faint active:bg-bg-hover">
          <Ic name={open ? 'chevD' : 'chevR'} size={13} />
        </button>
      </div>
      <Collapsible open={open}>
        <div className="max-h-[380px] space-y-2 overflow-auto border-t border-line/60 bg-bg-panel/40 px-3 py-2.5 scroll-quiet">
          {msg.bgFallbackSettled && <p className="text-[11px] leading-5 text-ink-faint">{t('subagentFallbackSettled')}</p>}
          {items.length === 0 ? (
            <div className="whitespace-pre-wrap break-words py-1 text-[11.5px] leading-[17px] text-ink-faint">
              {active ? t('reviewLoading') : msg.detail || t('reviewNoFindings')}
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 text-[10.5px] tabular-nums text-ink-faint">
                {confirmed > 0 && <span style={{ color: 'var(--ok)' }}>{t('reviewConfirmedCount', { n: confirmed })}</span>}
                {plausible > 0 && <span>{t('reviewPlausibleCount', { n: plausible })}</span>}
              </div>
              {visible.map((f, i) => {
                const isOpen = expanded.has(i);
                return (
                  <button
                    key={`${f.file}:${f.line ?? 0}:${i}`}
                    type="button"
                    onClick={() => toggleFinding(i)}
                    className="w-full rounded-lg border border-line/60 bg-bg-panel/50 px-2.5 py-2 text-left active:bg-bg-hover"
                  >
                    <div className="flex flex-wrap items-baseline gap-1.5">
                      <span className="font-mono text-[11px] leading-[16px] text-accent">{findingLine(f)}</span>
                      {f.verdict && (
                        <span
                          className="rounded border px-1 py-0.5 font-mono text-[9px] leading-[11px]"
                          style={
                            f.verdict === 'CONFIRMED'
                              ? { color: 'var(--ok)', borderColor: 'color-mix(in srgb, var(--ok) 30%, transparent)', background: 'color-mix(in srgb, var(--ok) 10%, transparent)' }
                              : { color: 'var(--ink-faint)', borderColor: 'var(--line)', background: 'var(--bg-active)' }
                          }
                        >
                          {f.verdict}
                        </span>
                      )}
                      {f.outcome && (
                        <span className="font-mono text-[9px] leading-[11px]" style={{ color: f.outcome === 'fixed' ? 'var(--ok)' : 'var(--ink-faint)' }}>
                          {t(REVIEW_OUTCOME_LABEL_KEY[f.outcome])}
                        </span>
                      )}
                      {f.category && (
                        <span className="font-mono text-[9px] leading-[11px]" style={{ color: 'var(--ink-faint)' }}>
                          {f.category}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-[12px] leading-[17px] text-ink">{f.shortSummary ?? f.summary}</div>
                    {isOpen && (
                      <div className="mt-1.5 whitespace-pre-wrap break-words text-[11.5px] leading-[17px]" style={{ color: 'var(--ink-soft)' }}>
                        {f.failureScenario}
                      </div>
                    )}
                  </button>
                );
              })}
              {hidden > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    setShowAll(true);
                  }}
                  className="w-full rounded-md py-1 text-[11px] text-ink-faint active:bg-bg-hover"
                >
                  {t('reviewMore', { n: hidden })}
                </button>
              )}
            </>
          )}
        </div>
      </Collapsible>
    </div>
  );
}

/** Claude Code `Monitor` 工具卡（手机端）：命令/WS 长驻观察。折叠态一行摘要，
 *  展开看目标与有界事件尾部；不把每行 stdout 灌进主对话。 */
export function MonitorCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const m = msg.monitor;
  if (!m) return <ToolLine msg={msg} />;
  // 耗时只认主进程算好的 elapsedMs（运行中由投影按主进程时钟外推，终态由适配器
  // 定格）。**绝不用本机时钟减远端 startedAt**（契约 347：主机/手机钟差会显示负值
  // 或虚高；startedAt 也不再下发），故此处刻意不传 localStartedAt。
  const { active, failed, statusKey, elapsed } = deriveMonitorCardViewModel({
    status: msg.status,
    fallbackSettled: msg.bgFallbackSettled,
    timedOut: m.timedOut,
    elapsedMs: m.elapsedMs ?? msg.elapsedMs,
    durationMs: msg.durationMs,
  });
  const statusLabel = t(statusKey);
  return (
    <div className="py-1">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 text-left"
        style={{ minHeight: 24 }}
        aria-expanded={open}
        aria-label={open ? t('bgRailCollapse') : t('bgRailExpand')}
      >
        {active ? (
          <BrandSpinner size={12} color="var(--accent)" />
        ) : (
          <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
        )}
        <Radar size={13} className="shrink-0 text-accent" strokeWidth={2} />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{msg.title || m.target}</span>
        <span className="shrink-0 text-[10.5px] text-ink-faint">{statusLabel}</span>
        {elapsed != null && (
          <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
            {fmtDurationShort(elapsed)}
          </span>
        )}
        {m.eventCount != null && (
          <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
            {t('bgMonitorEvents', { n: m.eventCount })}
          </span>
        )}
        {open ? (
          <ChevronDown size={13} className="shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight size={13} className="shrink-0 text-ink-faint" />
        )}
      </button>
      {m.lastEvent && !open && (
        <div className="mt-0.5 truncate pl-[27px] font-mono text-[11px] text-ink-faint">{m.lastEvent}</div>
      )}
      {open && (
        <div className="mt-1 rounded-lg bg-bg-input/60 p-2">
          <div className="flex items-center gap-2 font-mono text-[11.5px] text-ink-faint">
            <span className="shrink-0">{m.kind === 'ws' ? 'WS' : '$'}</span>
            <span className="min-w-0 flex-1 break-all">{m.target}</span>
            <button
              onClick={() => {
                haptics.impact('light');
                void copyText(m.target);
              }}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-accent active:bg-bg-hover"
              aria-label={t('bgMonitorCopyTarget')}
            >
              <Copy size={12} />
            </button>
          </div>
          {msg.bgFallbackSettled && (
            <p className="mt-1.5 text-[11px] leading-4 text-ink-faint">{t('subagentFallbackSettled')}</p>
          )}
          {m.events?.length ? (
            <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-5 text-ink-soft">
              {m.events.join('\n')}
            </pre>
          ) : (
            <div className="mt-1.5 text-[11px] text-ink-faint">{t('bgMonitorNoEvents')}</div>
          )}
          {(m.exitCode != null || m.timedOut) && (
            <div className="mt-1 flex gap-2 text-[11px] text-ink-faint">
              {m.exitCode != null && <span>{t('bgMonitorExitCode', { code: m.exitCode })}</span>}
              {m.timedOut && <span className="text-warn">{t('bgMonitorTimedOut')}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 独立工具叶子分派（不含 TaskCard / WorkflowCard；TurnParts.ToolStandalone 注入两张卡片槽位）。
 *  保留统一 switch 与 assertNever 穷尽性守卫（不静默降级）。 */
export function ToolStandaloneView({
  msg,
  renderTask,
  renderWorkflow,
}: {
  msg: ToolCallMsg;
  renderTask?: (msg: ToolCallMsg) => JSX.Element;
  renderWorkflow?: (msg: ToolCallMsg) => JSX.Element;
}): JSX.Element {
  const presentation = toolPresentationOf(msg);
  switch (presentation) {
    case 'skillProposal':
      return <SkillProposalCard msg={msg} />;
    case 'monitor':
      return <MonitorCard msg={msg} />;
    case 'workflow':
      return renderWorkflow ? renderWorkflow(msg) : <ToolLine msg={msg} />;
    case 'review':
      return <ReviewCard msg={msg} />;
    case 'compact':
      return <CompactionCard title={msg.title} status={msg.status} fallbackSettled={msg.bgFallbackSettled} />;
    case 'task':
      return renderTask ? renderTask(msg) : <ToolLine msg={msg} />;
    case 'edit':
      return <EditCard msg={msg} />;
    case 'shell':
      return <ShellCard msg={msg} />;
    case 'line':
      return <ToolLine msg={msg} />;
  }
  return assertNever(presentation);
}

/** 文件编辑卡片（桌面 EditCard 移动端同构移植）：
 *  - 紧凑圆角边框（rounded-lg py-1.5）：编辑中扫光 + "Generating"；
 *  - 完成后右侧 +N -N（inline-grid 4ch 4ch + gap-x-2 守卫）+ A/M/D 徽章；
 *  - 失败显 Failed，整行卡头点击展开卡内 patch/diff/detail。 */
export function EditCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  // 「默认值 + 用户覆盖」：标准档折叠；详细过程档默认展开（内部 max-h-72 内滚不变）。
  const fold = useFoldDefaults();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? fold.cardOpen;
  const active = isToolCallActive(msg);
  const proposed = msg.status === 'proposed';
  const rawTarget = (msg.locations?.[0] ?? msg.diff?.path ?? msg.title.replace(EDIT_VERB_PREFIX_RE, '')).trim();
  const file = rawTarget.split(/[\\/]/).pop()?.trim() || rawTarget;
  const { body, loading, ensure } = useMessageBody(msg);
  const { patch: effPatch, diff: effDiff, detail: effDetail, hasLoadedBody, hasDetail: bodyHasDetail } = resolveEditCardBody(msg, body, active);
  const fallbackSettled = msg.bgFallbackSettled === true;
  const hasDetail = bodyHasDetail || fallbackSettled;
  const counts = useMemo(() => (active ? null : editChangeCounts(msg)), [active, msg]);
  // 详细过程档的「默认展开」遇到按需下发的大正文时必须自己取回来（否则弹出的是一块
  // 空白的卡内区域，而点一下在当前语义里是「收起」）。经节流闸：进入可视区才排队 +
  // 全局并发上限，长历史不打请求尖峰；取回开始即锁存。
  const bodyDeferred = msg.detailDeferred === true || msg.patchDeferred === true || msg.diffDeferred === true;
  const autoFetchRef = useDeferredBodyAutoFetch(open && bodyDeferred && !hasLoadedBody && !fallbackSettled, ensure);

  return (
    <div
      ref={autoFetchRef}
      className={`overflow-hidden rounded-lg border transition ${
        active
          ? 'border-accent/25 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : proposed
            ? 'border-warn/40 bg-bg-panel/30'
            : 'border-line/45 bg-bg-panel/35'
      }`}
    >
      <button
        onClick={() => {
          if (!hasDetail) return;
          haptics.impact('light');
          if (open || hasLoadedBody || (fallbackSettled && !msg.detailDeferred && !msg.patchDeferred && !msg.diffDeferred)) {
            setUserOpen(!open);
            return;
          }
          void ensure().then((ok) => {
            if (ok || fallbackSettled) setUserOpen(true);
          });
        }}
        className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] leading-[16px] ${
          hasDetail ? '' : 'cursor-default'
        }`}
      >
        <FileTypeIcon name={file} size={13} />
        <span className="min-w-0 truncate font-mono text-ink">{file}</span>
        <span className="flex-1" />
        {active ? (
          <span className="flex shrink-0 items-center gap-1.5 self-center">
            <BrandSpinner size={12} color="var(--accent)" />
            <span className="activity-text text-[12px] font-medium" data-text="Generating">
              Generating
            </span>
          </span>
        ) : msg.bgFallbackSettled ? (
          <span className="shrink-0 text-[12px] text-ink-faint">{t('subagentMemberUnknown')}</span>
        ) : proposed ? (
          <span className="shrink-0 self-center rounded-md bg-warn/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-warn">
            Preview
          </span>
        ) : msg.status === 'failed' ? (
          <span className="shrink-0 text-[12px] font-medium text-err">Failed</span>
        ) : msg.status === 'canceled' ? (
          <span className="shrink-0 text-[12px] text-ink-faint">Canceled</span>
        ) : counts && (counts.adds > 0 || counts.dels > 0) ? (
          <DiffStat adds={counts.adds} dels={counts.dels} hideZero={true} changeKind={msg.changeKind} letterSlot />
        ) : loading ? (
          <span className="shrink-0 self-center">
            <BrandSpinner size={12} color="var(--accent)" />
          </span>
        ) : null}
      </button>
      <Collapsible open={open && (hasLoadedBody || fallbackSettled)}>
        <div className="max-h-72 overflow-auto border-t border-line bg-bg-panel px-3 py-2 text-[12px]">
          {fallbackSettled && <p className="mb-2 text-[11px] leading-5 text-ink-faint">{t('subagentFallbackSettled')}</p>}
          {effPatch ? (
            <PatchView patch={effPatch} />
          ) : effDiff ? (
            <DiffView oldText={effDiff.oldText} newText={effDiff.newText} path={effDiff.path} />
          ) : (
            <pre className="inline-block min-w-full whitespace-pre font-mono text-[11.5px] leading-5 text-ink-soft">{effDetail}</pre>
          )}
        </div>
      </Collapsible>
    </div>
  );
}

/** unified diff 逐行着色渲染（+绿 / -红 / @@ 浅色）。 */
function PatchView({ patch }: { patch: string }): JSX.Element {
  const lines = patch
    .split('\n')
    .filter((l) => !l.startsWith('---') && !l.startsWith('+++') && !l.startsWith('Index:') && !l.startsWith('='));
  return (
    <div className="inline-block min-w-full font-mono text-[11.5px] leading-5">
      {lines.map((l, i) => {
        const isAdd = l.startsWith('+');
        const isDel = l.startsWith('-');
        const isHunk = l.startsWith('@@');
        const color = isAdd ? 'text-ok' : isDel ? 'text-err' : isHunk ? 'text-accent' : 'text-ink-soft';
        const bg = isAdd ? 'bg-ok/10' : isDel ? 'bg-err/10' : undefined;
        return (
          <div key={i} className={`min-w-full whitespace-pre rounded-sm px-1 pr-3 ${color} ${bg ?? ''}`}>
            {l || '\u00A0'}
          </div>
        );
      })}
    </div>
  );
}

/** 编辑卡内 diff：oldText/newText 行级 LCS + hunk 折叠（复用 workspace/diffRows，
 *  与桌面 MessageItem DiffView 同构）。引擎上报口径不一——片段对或整文件前后文
 *  （omp ACP diff 带全文 before/after）——统一折叠未改动区，只平铺改动 hunk，
 *  避免整文件红绿双块平铺。片段对的行号是片段相对值，故不渲染行号。 */
function DiffView({ path, oldText, newText }: { path: string; oldText?: string; newText?: string }): JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const segments = useMemo(() => foldRows(buildRows(oldText ?? null, newText ?? null)), [oldText, newText]);
  const toggleGap = (idx: number): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  const renderRows = (rows: Row[]): JSX.Element[] =>
    rows.map((r, i) => {
      const tint = r.t === 'add' ? 'text-ok bg-ok/10' : r.t === 'del' ? 'text-err bg-err/10' : 'text-ink-soft';
      return (
        <div key={i} className={`flex min-w-full whitespace-pre rounded-sm px-1 pr-3 ${tint}`}>
          <span className={`w-3 shrink-0 select-none ${r.t === 'ctx' ? 'text-transparent' : ''}`}>
            {r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}
          </span>
          <span className="min-w-0">{r.text || ' '}</span>
        </div>
      );
    });
  return (
    <div>
      {path && <div className="mb-1.5 select-all break-all font-mono text-[10.5px] leading-normal text-ink-faint">{path}</div>}
      <div className="inline-block min-w-full font-mono text-[11.5px] leading-5">
        {segments.map((seg, si) =>
          seg.t === 'hunk' ? (
            <div key={si}>{renderRows(seg.rows)}</div>
          ) : (
            <div key={si}>
              <button
                onClick={() => toggleGap(si)}
                className="flex w-full items-center gap-1 rounded bg-bg-hover/50 px-1 py-0.5 text-left font-sans text-[11px] text-ink-faint transition active:bg-bg-hover"
              >
                <span className={`inline-block shrink-0 transition-transform ${expanded.has(si) ? 'rotate-90' : ''}`}>
                  <Ic name="chevR" size={11} />
                </span>
                {t('diffUnmodifiedLines', { n: seg.rows.length })}
              </button>
              {expanded.has(si) && renderRows(seg.rows)}
            </div>
          ),
        )}
      </div>
    </div>
  );
}
