/**
 * SearchPanel — 右侧 dock「搜索」tab：工作区文件内容全局搜索。
 * 主进程 searchWorkspaceText（fs:search）负责递归扫描与封顶，本组件只做
 * 查询表单与结果呈现；点击命中行经 requestFilePreviewWithFeedback 打开
 * 文件预览并定位到该行（ChatView 会自动切到 files tab）。
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, Search } from 'lucide-react';

import type { FsSearchFileHits } from '@shared/ipc';
import { useChatStore } from '../../store/chatStore';
import { useT } from '../../i18n';
import { BrandSpinner } from '../brand';
import { Select } from '../Select';
import { Tip } from '../Tip';
import { requestFilePreviewWithFeedback } from '../../linkActions';

interface Props {
  sessionId: string;
  /** 会话工作区根列表（RightDock 已做 meta.cwd 兜底）。 */
  roots: string[];
  width: number;
  /** 所在 tab 未激活时保持挂载（查询与结果保活），TerminalPanel 同款容器模式。 */
  hidden: boolean;
}

/** 展示用文件分组：多根全域搜索时带归属根消歧。 */
interface FileGroup extends FsSearchFileHits {
  root: string;
}

/** 已执行的查询形态：结果高亮按执行时参数，输入框后续改动不影响旧结果。 */
interface RanQuery {
  query: string;
  caseSensitive: boolean;
  regex: boolean;
}

/** 单行内命中区间（<mark> 高亮用）：字面量循环 indexOf、正则 matchAll。 */
function matchRanges(text: string, ran: RanQuery): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  try {
    if (ran.regex) {
      const re = new RegExp(ran.query, ran.caseSensitive ? 'g' : 'gi');
      for (const m of text.matchAll(re)) {
        if (m[0].length === 0) break; // 零宽匹配不渲染 mark
        const start = m.index ?? 0;
        ranges.push([start, start + m[0].length]);
        if (ranges.length >= 200) break;
      }
    } else {
      const hay = ran.caseSensitive ? text : text.toLowerCase();
      const needle = ran.caseSensitive ? ran.query : ran.query.toLowerCase();
      let from = 0;
      for (;;) {
        const idx = hay.indexOf(needle, from);
        if (idx < 0 || ranges.length >= 200) break;
        ranges.push([idx, idx + needle.length]);
        from = idx + needle.length;
      }
    }
  } catch {
    // 非法正则等异常 —— 兜底为整行不高亮（runSearch 已前置校验，此处只是保险）。
  }
  return ranges;
}

/** 按命中区间把行文本切成 普通段 + <mark> 段。 */
function renderMarked(text: string, ranges: Array<[number, number]>): ReactNode[] {
  const out: ReactNode[] = [];
  let pos = 0;
  ranges.forEach(([s, e], i) => {
    if (s < pos) return; // 重叠区间兜底
    if (s > pos) out.push(text.slice(pos, s));
    out.push(
      <mark
        key={i}
        className="rounded-[3px] bg-accent/20 px-0.5 py-0.5 font-medium text-accent"
      >
        {text.slice(s, e)}
      </mark>,
    );
    pos = e;
  });
  if (pos < text.length) out.push(text.slice(pos));
  return out;
}

export default function SearchPanel({ sessionId, roots, width, hidden }: Props): JSX.Element {
  const t = useT();
  const inputRef = useRef<HTMLInputElement | null>(null);
  // 请求序号（last-wins）：主进程新调用会取消旧扫描，旧响应回来时序号已
  // 落后 → 丢弃，不覆盖新查询的结果与状态（同 VSCode search cancellation）。
  const reqSeq = useRef(0);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  // 多根默认全搜（''）；单根没有切换必要，选择器也不渲染。
  const [scope, setScope] = useState('');
  const [searching, setSearching] = useState(false);
  const [ran, setRan] = useState<RanQuery | null>(null);
  const [groups, setGroups] = useState<FileGroup[] | null>(null);
  const [stats, setStats] = useState<{ hitCount: number; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  // Ctrl+Shift+F 打开本 tab 的聚焦信号（nonce 驱动，只在变化时聚焦 + 全选）。
  const focusTick = useChatStore((s) => s.searchFocusTick);
  const lastTick = useRef(focusTick);
  useEffect(() => {
    if (focusTick === lastTick.current) return;
    lastTick.current = focusTick;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusTick]);

  // 切会话：roots 变了，旧结果与折叠态不再有意义；序号前进让在途响应也不落进新会话。
  useEffect(() => {
    reqSeq.current++;
    setGroups(null);
    setStats(null);
    setError(null);
    setCollapsed(new Set());
  }, [sessionId]);

  const runSearch = useCallback((): void => {
    const q = query.trim();
    if (!q) return;
    if (useRegex) {
      try {
        new RegExp(q);
      } catch {
        setError(t('wspSearchBadRegex'));
        return;
      }
    }
    // 允许打断在途搜索：主进程侧新调用取消旧扫描（last-wins epoch），
    // 这里按序号丢弃迟到的旧响应。
    const seq = ++reqSeq.current;
    setError(null);
    setSearching(true);
    setRan({ query: q, caseSensitive, regex: useRegex });
    const targets = scope ? [scope] : roots;
    void Promise.all(targets.map((r) => window.cyberslots.fsSearch(r, { query: q, caseSensitive, regex: useRegex })))
      .then((results) => {
        if (seq !== reqSeq.current) return; // 已被更新查询取代，丢弃旧响应
        const merged: FileGroup[] = [];
        let hitCount = 0;
        let truncated = false;
        results.forEach((res, i) => {
          hitCount += res.hitCount;
          truncated = truncated || res.truncated;
          for (const f of res.files) merged.push({ ...f, root: targets[i]! });
        });
        merged.sort((a, b) => a.relPath.localeCompare(b.relPath));
        setGroups(merged);
        setStats({ hitCount, truncated });
      })
      .catch((err: unknown) => {
        if (seq !== reqSeq.current) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (seq !== reqSeq.current) return;
        setSearching(false);
      });
  }, [query, useRegex, scope, roots, caseSensitive, t]);

  const openAt = (path: string, line: number): void => {
    void requestFilePreviewWithFeedback(sessionId, path, line);
  };

  const toggleCollapse = (path: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const showRoot = !scope && roots.length > 1;

  return (
    // hidden↔visible 切换重播 panel-in 滑入动画（TerminalPanel 同款容器模式）。
    <div className={`${hidden ? 'hidden' : 'panel-in flex'} min-h-0 shrink-0 flex-col bg-bg-panel`} style={{ width }}>
      {/* 查询表单：回车执行；Aa / .* 切换大小写与正则；多根时可选范围。 */}
      <div className="flex items-center gap-1.5 border-b border-line px-2.5 py-2">
        <Search size={13} className="shrink-0 text-ink-soft" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              runSearch();
            }
          }}
          placeholder={t('wspSearchPlaceholder')}
          className="h-7 min-w-0 flex-1 rounded-md border border-line bg-bg-input px-2 text-[12.5px] text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
        />
        <Tip content={t('wspSearchCase')}>
          <button
            onClick={() => setCaseSensitive((v) => !v)}
            aria-label={t('wspSearchCase')}
            className={`h-7 w-7 shrink-0 rounded-md border font-mono text-[11px] transition ${caseSensitive ? 'border-accent bg-accent/15 text-ink' : 'border-line bg-bg-input text-ink-soft hover:text-ink'}`}
          >
            Aa
          </button>
        </Tip>
        <Tip content={t('wspSearchRegex')}>
          <button
            onClick={() => setUseRegex((v) => !v)}
            aria-label={t('wspSearchRegex')}
            className={`h-7 w-7 shrink-0 rounded-md border font-mono text-[11px] transition ${useRegex ? 'border-accent bg-accent/15 text-ink' : 'border-line bg-bg-input text-ink-soft hover:text-ink'}`}
          >
            .*
          </button>
        </Tip>
        {roots.length > 1 && (
          <Select
            value={scope}
            onChange={(v) => setScope(v)}
            aria-label={t('wspSearchAllRoots')}
            className="h-7 max-w-36 shrink-0 rounded-md border border-line bg-bg-input px-1 text-[11.5px] text-ink focus:border-accent focus:outline-none"
          >
            <option value="">{t('wspSearchAllRoots')}</option>
            {roots.map((r) => (
              <option key={r} value={r}>
                {r.split(/[\\/]/).filter(Boolean).pop() ?? r}
              </option>
            ))}
          </Select>
        )}
      </div>

      {/* 结果统计行 */}
      {stats && groups && (
        <div className="flex items-center gap-2 border-b border-line px-2.5 py-1.5 text-[11px] text-ink-faint">
          <span className="tabular-nums">{t('wspSearchStats', { files: groups.length, hits: stats.hitCount })}</span>
          {stats.truncated && <span className="truncate">{t('wspSearchTruncated')}</span>}
        </div>
      )}

      {/* 结果列表：文件分组（可折叠）+ 命中行 */}
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {searching && (
          <div className="flex items-center gap-2 px-3 py-3 text-[12px] text-ink-faint">
            <BrandSpinner size={13} />
            {t('wspSearchSearching')}
          </div>
        )}
        {error && <div className="px-3 py-3 text-[12px] text-danger">{error}</div>}
        {groups !== null && groups.length === 0 && !searching && !error && (
          <div className="px-3 py-3 text-[12px] text-ink-faint">{t('wspSearchNoResults')}</div>
        )}
        {groups?.map((g) => {
          const isCollapsed = collapsed.has(g.path);
          return (
            <div key={g.path}>
              <Tip content={g.path}>
                <button
                  onClick={() => toggleCollapse(g.path)}
                  className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left transition hover:bg-bg-hover"
                >
                  <ChevronRight size={12} className={`shrink-0 text-ink-faint transition-transform ${isCollapsed ? '' : 'rotate-90'}`} />
                  <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
                    {showRoot ? `${g.root.split(/[\\/]/).filter(Boolean).pop() ?? g.root} / ${g.relPath}` : g.relPath}
                  </span>
                  <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
                    {g.hits.length}
                    {g.truncated ? '+' : ''}
                  </span>
                </button>
              </Tip>
              {!isCollapsed && g.hits.map((h) => (
                <button
                  key={h.line}
                  onClick={() => openAt(g.path, h.line)}
                  className="flex w-full items-start gap-2 py-0.5 pl-7 pr-2.5 text-left transition hover:bg-bg-hover"
                >
                  <span className="w-10 shrink-0 text-right font-mono text-[10.5px] leading-5 tabular-nums text-ink-faint">{h.line}</span>
                  <span className="min-w-0 flex-1 truncate whitespace-pre font-mono text-[11px] leading-5 text-ink-soft">
                    {ran ? renderMarked(h.text, matchRanges(h.text, ran)) : h.text}
                  </span>
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
