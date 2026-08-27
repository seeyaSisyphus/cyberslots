/**
 * ChangeDiffView  手机端只读变更 diff 视图（ChangeTracker before/after）。
 * 复用桌面 diffRows 的 LCS 与 hunk 折叠逻辑；只读，不提供接受/回退/批注。
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import type { RemoteSessionChangeDiff } from '../../rpc/protocol';
import { client } from '../../store/remoteStore';
import { rpcErrorMessage } from '../../rpc/errors';
import { BrandSpinner } from '../BrandSpinner';
import { buildRows, foldRows, type Row } from './diffRows';

export function ChangeDiffView({ sessionId, path, refreshKey }: { sessionId: string; path: string; refreshKey: number | string }): JSX.Element {
  const [data, setData] = useState<RemoteSessionChangeDiff | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const lastLoadedPathRef = useRef('');

  useEffect(() => {
    let alive = true;
    const firstLoad = lastLoadedPathRef.current !== path;
    lastLoadedPathRef.current = path;
    if (firstLoad) setLoading(true);
    setError('');
    client
      .call<RemoteSessionChangeDiff>('session.changesDiff', { sessionId, path }, 30_000)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setExpanded(new Set());
      })
      .catch((err) => {
        if (!alive) return;
        setError(rpcErrorMessage(err, '读取 diff 失败'));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [sessionId, path, refreshKey]);

  const rows = useMemo(() => (data ? buildRows(data.before, data.after) : null), [data]);
  const segments = useMemo(() => (rows ? foldRows(rows) : null), [rows]);
  const adds = rows?.reduce((n, r) => n + (r.t === 'add' ? 1 : 0), 0) ?? 0;
  const dels = rows?.reduce((n, r) => n + (r.t === 'del' ? 1 : 0), 0) ?? 0;
  const firstHunk = segments?.findIndex((s) => s.t === 'hunk') ?? -1;

  useEffect(() => {
    if (!data) return;
    const id = requestAnimationFrame(() => {
      document.querySelector('[data-first-hunk]')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(id);
  }, [data]);

  const toggleGap = (idx: number): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });

  const renderRows = (list: Row[]): JSX.Element[] =>
    list.map((r, i) => {
      const tint = r.t === 'add' ? 'var(--ok)' : r.t === 'del' ? 'var(--err)' : undefined;
      return (
        <div key={`${r.oldN ?? 'x'}-${r.newN ?? 'x'}-${i}`} className="pv-diff-row flex" style={{ background: r.t === 'add' ? 'color-mix(in srgb, var(--ok) 10%, transparent)' : r.t === 'del' ? 'color-mix(in srgb, var(--err) 10%, transparent)' : undefined }}>
          <span className="pv-diff-old shrink-0 select-none pr-2 text-right font-mono text-[11px] leading-5" style={{ color: 'var(--ink-faint)' }}>
            {r.oldN ?? ''}
          </span>
          <span className="pv-diff-new shrink-0 select-none pr-2 text-right font-mono text-[11px] leading-5" style={{ color: 'var(--ink-faint)' }}>
            {r.newN ?? ''}
          </span>
          <span className="pv-diff-mark shrink-0 select-none pr-2 font-mono text-[11px] leading-5" style={{ color: tint ?? 'transparent' }}>
            {r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}
          </span>
          <span className="whitespace-pre pr-3 font-mono text-[11.5px] leading-5" style={{ color: 'var(--ink)' }}>
            {r.text || ' '}
          </span>
        </div>
      );
    });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2" style={{ borderColor: 'var(--line)' }}>
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium">{path.split(/[\\/]/).pop() ?? path}</span>
        <span className="shrink-0 font-mono text-[11px]" style={{ color: 'var(--ok)' }}>
          +{adds}
        </span>
        <span className="shrink-0 font-mono text-[11px]" style={{ color: 'var(--err)' }}>
          -{dels}
        </span>
      </div>
      {data?.truncated && (
        <div className="shrink-0 border-b px-3 py-1.5 text-[11px]" style={{ borderColor: 'var(--line)', color: 'var(--warn)' }}>
          diff 内容过大，仅显示前后各 512KB。
        </div>
      )}
      <div className="pv-diff-scroll min-h-0 flex-1 overflow-auto" style={{ background: 'var(--bg-panel)', overscrollBehavior: 'contain' }}>
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandSpinner size={14} /> 正在读取 diff
          </div>
        ) : error ? (
          <div className="px-4 py-8 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            {error}
          </div>
        ) : segments && segments.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            没有内容差异
          </div>
        ) : (
          segments?.map((seg, si) =>
            seg.t === 'hunk' ? (
              <div key={si} {...(si === firstHunk ? { 'data-first-hunk': true } : {})}>
                {renderRows(seg.rows)}
              </div>
            ) : (
              <div key={si}>
                <button
                  onClick={() => toggleGap(si)}
                  className="flex w-full items-center gap-1 px-2 py-0.5 text-left text-[11px]"
                  style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}
                >
                  <span className={`inline-block transition-transform ${expanded.has(si) ? 'rotate-90' : ''}`}></span>
                  {seg.rows.length} 行未改动
                </button>
                {expanded.has(si) && renderRows(seg.rows)}
              </div>
            ),
          )
        )}
      </div>
    </div>
  );
}
