/**
 * EditCard — 桌面文件编辑卡片（行数变化徽章 + PatchView / DiffView 展开区）。
 * 从 MessageItem.tsx 抽出至 stream/leaves/（设计 §3.5 宿主叶子），行数统计走 `@shared/editChangeCounts`。
 */

import { useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';

import { buildRows, foldRows, type Row } from '@shared/diffRows';
import { editChangeCounts } from '@shared/editChangeCounts';
import type { UnifiedMessage } from '@shared/types';
import { isVirtualPath } from '@shared/virtualPath';
import { isToolCallActive } from '@shared/toolCallActivity';
import { useT } from '../../../i18n';
import { useChatStore } from '../../../store/chatStore';
import { BrandSpinner } from '../../brand';
import { changeStatCh, DiffStat } from '../../changeStats';
import { FileTypeIcon } from '../../FileTypeIcon';
import { Tip } from '../../Tip';
import { changesCache } from '../../workspace/useChangedFiles';
import { Collapsible } from './Collapsible';
import { useFoldDefaults, useStreamNavigateToSession } from '../StreamFoldContext';

/** 文件编辑卡片 — 矩形框：编辑中卡面扫光 + 右侧 "Generating"；
 *  完成后展示 +N −N 行数变更与 A/M/D 徽章，点击展开卡内 diff / patch。
 *
 *  已裁决的极简对齐重构：
 *  1. 彻底移除右侧变更面板独立按钮（`w-8` 图标按钮）及所有分栏边框，消除对齐断裂与无效空白槽。
 *  2. 整卡采用 px-3 对称内边距，有明细时展开卡内 diff，无明细但可定位时点击直接跳变更面板。
 *  3. 数字网格对齐：数字展示必须使用 DiffStat 网格并共享 sessionStatCh（保底 4ch 4ch），
 *     彻底防止单数时出现 13.2px 幽灵空格及三位数时将加号列向左挤推错位！
 */
export function EditCard({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; sessionId: string }): JSX.Element {
  const t = useT();
  const fold = useFoldDefaults();
  const navigateToSession = useStreamNavigateToSession();
  // 「默认值 + 用户覆盖」：标准档折叠；详细过程档默认展开（内部 max-h-72 内滚不变）。
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? fold.cardOpen;
  const active = isToolCallActive(msg);
  const proposed = msg.status === 'proposed';
  const c = msg.content;
  const fullPath = msg.locations?.[0] ?? msg.title;
  const file = fullPath.split(/[\\/]/).pop() ?? fullPath;
  const hasDetail = !active && !!(c?.patch || c?.diff || c?.text || c?.bgFallbackSettled);
  const counts = useMemo(() => (active ? null : editChangeCounts(c)), [active, c]);
  const isWork = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.chatMode === 'work');
  // 变更面板打开目标：只信 locations / diff.path（title 可能是动作短语）；
  // 内部 scheme（agent:// 等）不是磁盘文件，同主进程台账口径排除。
  const panelPath = msg.locations?.[0] ?? c?.diff?.path;
  const canOpenPanel =
    !active && !proposed && msg.status === 'completed' && isWork && !!panelPath && !isVirtualPath(panelPath);
  const clickable = canOpenPanel || hasDetail;
  // 完成态但引擎既没给行数也没给 changeKind（omp/kimi/claude 的纯文本回执）：
  // 卡面只余文件名，Tip 里诚实注明缺明细，避免「光秃秃」被误读为展示 bug。
  const noChangeInfo =
    msg.status === 'completed' && c?.changeKind == null && !(counts && (counts.adds > 0 || counts.dels > 0));
  // 当前会话统计列宽：与 ChangesBar 及 WorkspacePanel 保持完全相同的列宽口径
  const statCh = useMemo(() => {
    const entries = changesCache.get(sessionId);
    if (entries && entries.length > 0) {
      const tracked = entries.filter((e) => e.tracked !== false);
      const totalAdds = tracked.reduce((n, e) => n + e.adds, 0);
      const totalDels = tracked.reduce((n, e) => n + e.dels, 0);
      return changeStatCh([...tracked, { adds: totalAdds, dels: totalDels }, counts ?? { adds: 0, dels: 0 }], 4);
    }
    return changeStatCh(counts ? [counts] : [], 4);
  }, [sessionId, counts]);
  return (
    <div
      className={`overflow-hidden rounded-lg border transition ${
        active
          ? 'border-accent/25 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : proposed
            ? 'border-warn/40'
            : 'border-line'
      }`}
    >
      <Tip
        content={
          !hasDetail && canOpenPanel
            ? `${panelPath} — ${t('openFileInPanel')}`
            : noChangeInfo
              ? `${fullPath} — ${t('editNoChangeDetail')}`
              : fullPath
        }
        side="bottom"
      >
        <button
          onClick={() => {
            if (hasDetail) setUserOpen(!open);
            else if (canOpenPanel) {
              navigateToSession?.(sessionId);
              useChatStore.getState().requestChangePreview(sessionId, panelPath!);
            }
          }}
          className={`flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-[12px] leading-[16px] ${clickable ? 'hover:bg-bg-hover' : 'cursor-default'}`}
        >
          <FileTypeIcon name={file} />
          <span className="min-w-0 truncate font-mono text-ink">{file}</span>
          <span className="flex-1" />
          {active ? (
            <span className="flex shrink-0 items-center gap-1.5 self-center">
              <BrandSpinner size={12} className="text-accent" />
              <span className="shrink-0 text-[12px] font-medium activity-text" data-text="Generating">Generating</span>
            </span>
          ) : c?.bgFallbackSettled ? (
            <span className="shrink-0 text-[12px] text-ink-faint">{t('subagentMemberUnknown')}</span>
          ) : proposed ? (
            <span className="shrink-0 self-center rounded-md bg-warn/10 px-1.5 py-0.5 text-[12px] font-medium leading-none text-warn">{t('previewPending')}</span>
          ) : msg.status === 'failed' ? (
            <span className="shrink-0 text-[12px] font-medium text-err">Failed</span>
          ) : msg.status === 'canceled' ? (
            <span className="shrink-0 text-[12px] text-ink-faint">Canceled</span>
          ) : counts && (counts.adds > 0 || counts.dels > 0) ? (
            <DiffStat
              adds={counts.adds}
              dels={counts.dels}
              ch={statCh}
              hideZero={true}
              changeKind={c?.changeKind}
              letterSlot
            />
          ) : null}
        </button>
      </Tip>
      <Collapsible open={open && hasDetail}>
        <div className="max-h-72 overflow-auto border-t border-line bg-bg-panel px-3 py-2">
          {c?.bgFallbackSettled && <p className="mb-2 text-[11px] leading-5 text-ink-faint">{t('subagentFallbackSettled')}</p>}
          {c?.patch ? (
            <PatchView patch={c.patch} />
          ) : c?.diff ? (
            <DiffView oldText={c.diff.oldText} newText={c.diff.newText} path={c.diff.path} />
          ) : (
            <pre className="inline-block min-w-full whitespace-pre font-mono text-[12px] leading-5 text-ink-soft">{c?.text}</pre>
          )}
        </div>
      </Collapsible>
    </div>
  );
}

/** unified diff 逐行着色渲染（+绿 / -红 / @@ 浅色）。 */
function PatchView({ patch }: { patch: string }): JSX.Element {
  const lines = patch.split('\n').filter((l) => !l.startsWith('---') && !l.startsWith('+++') && !l.startsWith('Index:') && !l.startsWith('='));
  return (
    <div className="inline-block min-w-full font-mono text-[12px] leading-5">
      {lines.map((l, i) => {
        const cls = l.startsWith('+')
          ? 'bg-ok/10 text-ok'
          : l.startsWith('-')
            ? 'bg-err/10 text-err'
            : l.startsWith('@@')
              ? 'text-ink-faint'
              : 'text-ink-soft';
        return (
          <div key={i} className={`min-w-full whitespace-pre rounded-sm px-1 pr-3 ${cls}`}>
            {l || ' '}
          </div>
        );
      })}
    </div>
  );
}

/** 编辑卡内 diff：oldText/newText 行级 LCS + hunk 折叠（复用 workspace/diffRows）。
 *  引擎上报口径不一——片段对（claude old_string/new_string）或整文件前后文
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
    rows.map((r, i) => (
      <div
        key={i}
        className={`flex min-w-full whitespace-pre rounded-sm px-1 pr-3 ${r.t === 'add' ? 'bg-ok/10 text-ok' : r.t === 'del' ? 'bg-err/10 text-err' : 'text-ink-soft'}`}
      >
        <span className={`w-3 shrink-0 select-none ${r.t === 'ctx' ? 'text-transparent' : ''}`}>
          {r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}
        </span>
        <span className="min-w-0">{r.text || ' '}</span>
      </div>
    ));
  return (
    <div>
      {path && <div className="mb-1.5 select-all break-all font-mono text-[11px] text-ink-faint">{path}</div>}
      <div className="inline-block min-w-full font-mono text-[12px] leading-5">
        {segments.map((seg, si) =>
          seg.t === 'hunk' ? (
            <div key={si}>{renderRows(seg.rows)}</div>
          ) : (
            <div key={si}>
              <button
                onClick={() => toggleGap(si)}
                className="flex w-full items-center gap-1 rounded bg-bg-hover/50 px-1 py-0.5 text-left font-sans text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
              >
                <ChevronRight size={11} className={`shrink-0 transition-transform ${expanded.has(si) ? 'rotate-90' : ''}`} />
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
