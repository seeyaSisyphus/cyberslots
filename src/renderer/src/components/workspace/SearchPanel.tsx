/**
 * SearchPanel — 右侧 dock「搜索」tab：工作区文件内容全局搜索 + 替换。
 * 主进程 searchWorkspaceText（fs:search）负责递归扫描与封顶，本组件只做
 * 查询表单与结果呈现；点击命中行经 requestFilePreviewWithFeedback 打开
 * 文件预览并定位到该行（ChatView 会自动切到 files tab）。
 *
 * 替换（按同类实现）：
 *  - 左侧 chevron 展开替换行；AB = 保留命中大小写形态；
 *  - 替换行右侧按钮 = 全部替换（对当前结果文件），文件组 hover 按钮 = 仅替换该文件；
 *  - 替换串在正则模式下支持 `$1` / `$&` / `$$` / `$<name>` 与 `\n` / `\t` 转义；
 *  - 替换只作用于**当前已执行查询**的结果文件，输入/开关改动后必须先回车重搜，
 *    避免「界面上是旧结果、实际替换了新查询」的错位；
 *  - 写盘走主进程 fs:replace（fsGuard 同源门禁、逐文件回执、失败隔离）。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, Replace, ReplaceAll } from 'lucide-react';

import type { FsReplaceResult, FsSearchFileHits } from '@shared/ipc';
import { useChatStore } from '../../store/chatStore';
import { confirmAction } from '../../store/confirmStore';
import { showToast } from '../../store/toastStore';
import {
  createDefaultSearchPanelMemory,
  ensureSessionCoordination,
  ensureSessionMemory,
  getCachedSearchGroups,
  isSessionMemoryDeleted,
  peekSessionMemory,
  setCachedSearchGroups,
} from '../../store/rightPanelMemoryStore';
import { useScrollPositionRestore } from '../../hooks/useScrollPositionRestore';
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

/** 已执行的查询形态：结果高亮与替换都按执行时参数，输入框后续改动不影响旧结果。 */
interface RanQuery {
  query: string;
  caseSensitive: boolean;
  regex: boolean;
  /** 执行时的根范围（'' = 全部根）—— 改 scope 后未重搜必须视为脏态。 */
  scope: string;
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
  const replaceInputRef = useRef<HTMLInputElement | null>(null);
  const resultsScrollRef = useRef<HTMLDivElement | null>(null);
  /** 只有用户主动展开时才聚焦替换输入（挂载时恢复的展开态不抢焦点）。 */
  const focusReplaceOnOpen = useRef(false);

  const initialMem = peekSessionMemory(sessionId)?.search ?? createDefaultSearchPanelMemory();
  const [query, setQueryState] = useState(initialMem.query);
  const [caseSensitive, setCaseSensitiveState] = useState(initialMem.caseSensitive);
  const [useRegex, setUseRegexState] = useState(initialMem.regex);
  // 多根默认全搜（''）；单根没有切换必要，选择器也不渲染。
  const [scope, setScopeState] = useState(initialMem.scope);
  const [searching, setSearching] = useState(false);
  const [ran, setRan] = useState<RanQuery | null>(initialMem.ran);
  const [groups, setGroups] = useState<FileGroup[] | null>(
    () => getCachedSearchGroups(sessionId) ?? null,
  );
  const [stats, setStats] = useState<{ hitCount: number; truncated: boolean } | null>(initialMem.stats);
  const [error, setErrorState] = useState<string | null>(initialMem.error);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(initialMem.collapsedFiles));
  // —— 替换 ——
  const [replaceOpen, setReplaceOpen] = useState(initialMem.replaceOpen);
  const [replaceText, setReplaceTextState] = useState(initialMem.replaceText);
  const [preserveCase, setPreserveCaseState] = useState(initialMem.preserveCase);
  const [replacing, setReplacing] = useState(false);
  /** 上次替换的逐文件失败清单：toast 只够说一句，失败原因需要常驻到下次搜索/替换。 */
  const [replaceFailures, setReplaceFailures] = useState<FsReplaceResult['failed']>(initialMem.replaceFailures);
  /** 同步互斥：状态更新到下一帧前挡住双击/连点造成的并发写盘。 */
  const replaceBusy = useRef(false);
  /** 替换/搜索跨越 await：会话切走后不直接把旧 UI 灌进新会话视图，而是仅按 sessionId + 代次落回记忆库。 */
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  /** 当前已执行查询：替换收尾自动重搜前比对，避免覆盖用户期间发起的新查询。 */
  const ranRef = useRef<RanQuery | null>(null);
  ranRef.current = ran;

  // Ctrl+Shift+F 打开本 tab 的聚焦信号（nonce 驱动，只在变化时聚焦 + 全选）。
  const focusTick = useChatStore((s) => s.searchFocusTick);
  const lastTick = useRef(focusTick);
  useEffect(() => {
    if (focusTick === lastTick.current) return;
    lastTick.current = focusTick;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusTick]);

  // 展开替换行后聚焦替换输入（VS Code toggle replace 同款）。
  useEffect(() => {
    if (!replaceOpen || !focusReplaceOnOpen.current) return;
    focusReplaceOnOpen.current = false;
    replaceInputRef.current?.focus();
  }, [replaceOpen]);

  // 切会话：从目标会话 Tier A/B 记忆恢复查询、选项、展开态、折叠集合与滚动位置，绝不互相串扰。
  const mountedSessionRef = useRef(sessionId);
  useLayoutEffect(() => {
    if (mountedSessionRef.current === sessionId) return;
    mountedSessionRef.current = sessionId;
    const mem = peekSessionMemory(sessionId)?.search ?? createDefaultSearchPanelMemory();
    setQueryState(mem.query);
    setCaseSensitiveState(mem.caseSensitive);
    setUseRegexState(mem.regex);
    setScopeState(mem.scope);
    setRan(mem.ran);
    setGroups(getCachedSearchGroups(sessionId) ?? null);
    setStats(mem.stats);
    setErrorState(mem.error);
    setCollapsed(new Set(mem.collapsedFiles));
    setReplaceOpen(mem.replaceOpen);
    setReplaceTextState(mem.replaceText);
    setPreserveCaseState(mem.preserveCase);
    setReplaceFailures(mem.replaceFailures);
    setSearching(false);
    setReplacing(false);
  }, [sessionId]);

  const setQuery = (next: string): void => {
    setQueryState(next);
    const mem = ensureSessionMemory(sessionId);
    if (mem) mem.search.query = next;
  };
  const toggleCaseSensitive = (): void => {
    setCaseSensitiveState((prev) => {
      const next = !prev;
      const mem = ensureSessionMemory(sessionId);
      if (mem) mem.search.caseSensitive = next;
      return next;
    });
  };
  const toggleUseRegex = (): void => {
    setUseRegexState((prev) => {
      const next = !prev;
      const mem = ensureSessionMemory(sessionId);
      if (mem) mem.search.regex = next;
      return next;
    });
  };
  const setScope = (next: string): void => {
    setScopeState(next);
    const mem = ensureSessionMemory(sessionId);
    if (mem) mem.search.scope = next;
  };
  const setReplaceText = (next: string): void => {
    setReplaceTextState(next);
    const mem = ensureSessionMemory(sessionId);
    if (mem) mem.search.replaceText = next;
  };
  const togglePreserveCase = (): void => {
    setPreserveCaseState((prev) => {
      const next = !prev;
      const mem = ensureSessionMemory(sessionId);
      if (mem) mem.search.preserveCase = next;
      return next;
    });
  };
  const setError = useCallback((next: string | null, targetSession = sessionId): void => {
    const mem = ensureSessionMemory(targetSession);
    if (mem) mem.search.error = next;
    if (sessionRef.current === targetSession) setErrorState(next);
  }, [sessionId]);

  const savedScrollTop = peekSessionMemory(sessionId)?.search.scrollTop ?? null;
  const resultsScroll = useScrollPositionRestore({
    enabled: !hidden && groups !== null && groups.length > 0,
    restoreKey: `${sessionId}\0${groups?.length ?? 0}`,
    scrollRef: resultsScrollRef,
    savedPosition: savedScrollTop !== null ? { top: savedScrollTop } : null,
    defaultPosition: { top: 0 },
    onSave: (pos) => {
      const mem = ensureSessionMemory(sessionId);
      if (mem) mem.search.scrollTop = pos.top;
    },
  });

  /** 执行一次查询（结果刷新 / 替换后重搜共用；参数必须来自已执行查询而非输入框）。 */
  const executeSearch = useCallback((q: RanQuery, targetSession = sessionId): void => {
    const coord = ensureSessionCoordination(targetSession);
    const seq = coord ? ++coord.search.searchGen : 0;
    const memStart = ensureSessionMemory(targetSession);
    if (memStart) {
      memStart.search.error = null;
      memStart.search.ran = q;
    }
    if (sessionRef.current === targetSession) {
      setErrorState(null);
      setSearching(true);
      setRan(q);
    }
    const targets = q.scope ? [q.scope] : roots;
    void Promise.all(targets.map((r) => window.cyberslots.fsSearch(r, { query: q.query, caseSensitive: q.caseSensitive, regex: q.regex })))
      .then((results) => {
        if (isSessionMemoryDeleted(targetSession)) return;
        if (coord && coord.search.searchGen !== seq) return; // 已被更新查询取代，丢弃旧响应
        const merged: FileGroup[] = [];
        let hitCount = 0;
        let truncated = false;
        results.forEach((res, i) => {
          hitCount += res.hitCount;
          truncated = truncated || res.truncated;
          for (const f of res.files) merged.push({ ...f, root: targets[i]! });
        });
        merged.sort((a, b) => a.relPath.localeCompare(b.relPath));
        const nextStats = { hitCount, truncated };
        setCachedSearchGroups(targetSession, merged);
        const memDone = ensureSessionMemory(targetSession);
        if (memDone) memDone.search.stats = nextStats;
        if (sessionRef.current === targetSession) {
          setGroups(merged);
          setStats(nextStats);
        }
      })
      .catch((err: unknown) => {
        if (isSessionMemoryDeleted(targetSession)) return;
        if (coord && coord.search.searchGen !== seq) return;
        const msg = err instanceof Error ? err.message : String(err);
        const memErr = ensureSessionMemory(targetSession);
        if (memErr) memErr.search.error = msg;
        if (sessionRef.current === targetSession) setErrorState(msg);
      })
      .finally(() => {
        if (coord && coord.search.searchGen !== seq) return;
        if (sessionRef.current === targetSession) setSearching(false);
      });
  }, [roots, sessionId]);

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
    const mem = ensureSessionMemory(sessionId);
    if (mem) {
      mem.search.replaceFailures = [];
      mem.search.scrollTop = 0;
    }
    setReplaceFailures([]);
    if (resultsScrollRef.current) resultsScrollRef.current.scrollTop = 0;
    executeSearch({ query: q, caseSensitive, regex: useRegex, scope }, sessionId);
  }, [query, caseSensitive, useRegex, scope, executeSearch, t, sessionId, setError]);

  /** 输入框/开关/范围与「已执行查询」不一致 → 结果已脏，禁止替换（先回车重搜）。 */
  const replaceStale = ran === null
    || query.trim() !== ran.query
    || caseSensitive !== ran.caseSensitive
    || useRegex !== ran.regex
    || scope !== ran.scope;
  const canReplace = !searching && !replacing && !replaceStale && !error && groups !== null && groups.length > 0;

  const openAt = (path: string, line: number): void => {
    void requestFilePreviewWithFeedback(sessionId, path, line);
  };

  const toggleCollapse = (path: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      const mem = ensureSessionMemory(sessionId);
      if (mem) mem.search.collapsedFiles = [...next];
      return next;
    });
  };

  const toggleReplace = (): void => {
    const next = !replaceOpen;
    if (next) focusReplaceOnOpen.current = true;
    setReplaceOpen(next);
    const mem = ensureSessionMemory(sessionId);
    if (mem) mem.search.replaceOpen = next;
  };

  /** 替换指定结果文件（全部替换 = 传当前全部分组；单文件 = 传该分组）。 */
  const runReplace = async (targets: FileGroup[], all = false): Promise<void> => {
    if (!ran || replaceStale || replacing || replaceBusy.current || targets.length === 0) return;
    const startedSession = sessionId;
    const coord = ensureSessionCoordination(startedSession);
    const replaceGen = coord ? ++coord.search.replaceGen : 0;
    // 多文件替换没有应用内撤销，先确认；单文件替换与 VS Code 单文件动作对齐，不打断。
    if (targets.length > 1) {
      const ok = await confirmAction({
        title: t('wspReplaceConfirmTitle'),
        message: t('wspReplaceConfirmBody', { files: targets.length }),
        confirmLabel: t('wspReplaceAll'),
        danger: true,
      });
      if (!ok || isSessionMemoryDeleted(startedSession)) return;
      if (coord && coord.search.replaceGen !== replaceGen) return;
    }
    // 按归属根分组：主进程每个 root 只接受落在其边界内的文件。
    const byRoot = new Map<string, string[]>();
    for (const g of targets) {
      const list = byRoot.get(g.root);
      if (list) list.push(g.path);
      else byRoot.set(g.root, [g.path]);
    }
    replaceBusy.current = true;
    const memStart = ensureSessionMemory(startedSession);
    if (memStart) {
      memStart.search.error = null;
      memStart.search.replaceFailures = [];
    }
    if (sessionRef.current === startedSession) {
      setReplacing(true);
      setErrorState(null);
      setReplaceFailures([]);
    }
    try {
      const results = await Promise.all([...byRoot.entries()].map(([root, files]) =>
        window.cyberslots.fsReplace(root, {
          query: ran.query,
          replaceText,
          caseSensitive: ran.caseSensitive,
          regex: ran.regex,
          preserveCase,
          files,
        }),
      ));
      if (isSessionMemoryDeleted(startedSession)) return;
      if (coord && coord.search.replaceGen !== replaceGen) return;
      const replacementCount = results.reduce((sum, r) => sum + r.replacementCount, 0);
      const changedFiles = results.reduce((sum, r) => sum + r.files.length, 0);
      const failed = results.flatMap((r) => r.failed);
      const memDone = ensureSessionMemory(startedSession);
      if (memDone) memDone.search.replaceFailures = failed;
      if (sessionRef.current === startedSession) {
        setReplaceFailures(failed);
      }
      if (failed.length > 0) {
        showToast({
          message: replacementCount > 0
            ? t('wspReplacePartial', { count: replacementCount, failed: failed.length, message: failed[0]!.message })
            : t('wspReplaceFailed', { message: failed[0]!.message }),
          kind: 'error',
        });
      } else if (replacementCount === 0) {
        showToast(t('wspReplaceNone'));
      } else if (all && stats?.truncated) {
        showToast({ message: t('wspReplaceDoneTruncated', { count: replacementCount, files: changedFiles }), kind: 'warn' });
      } else {
        showToast({ message: t('wspReplaceDone', { count: replacementCount, files: changedFiles }), kind: 'success' });
      }
      // 替换后按同一查询重搜：结果、统计与「无匹配」空态都跟手刷新。
      // 期间用户若已发起新查询，绝不拿旧查询把新结果盖掉。
      if (ranRef.current === ran) executeSearch(ran, startedSession);
    } catch (err) {
      if (isSessionMemoryDeleted(startedSession)) return;
      if (coord && coord.search.replaceGen !== replaceGen) return;
      const msg = err instanceof Error ? err.message : String(err);
      const memErr = ensureSessionMemory(startedSession);
      if (memErr) memErr.search.error = msg;
      if (sessionRef.current === startedSession) setErrorState(msg);
    } finally {
      replaceBusy.current = false;
      if (sessionRef.current === startedSession) setReplacing(false);
    }
  };

  const showRoot = !scope && roots.length > 1;

  return (
    // hidden↔visible 切换重播 panel-in 滑入动画（TerminalPanel 同款容器模式）。
    <div className={`${hidden ? 'hidden' : 'panel-in flex'} min-h-0 shrink-0 flex-col bg-bg`} style={{ width }}>
      {/* 查询表单：回车执行；左侧 chevron 展开替换行；Aa / .* 切换大小写与正则；多根时可选范围。 */}
      <div className="flex shrink-0 flex-col gap-1.5 px-2.5 py-2">
        <div className="flex items-center gap-1.5">
          <Tip content={t('wspReplaceToggle')}>
            <button
              type="button"
              onClick={toggleReplace}
              aria-label={t('wspReplaceToggle')}
              aria-expanded={replaceOpen}
              className={`flex h-7 w-5 shrink-0 items-center justify-center rounded-md transition hover:bg-bg-hover ${replaceOpen ? 'text-ink' : 'text-ink-soft hover:text-ink'}`}
            >
              <ChevronRight size={13} className={`transition-transform ${replaceOpen ? 'rotate-90' : ''}`} />
            </button>
          </Tip>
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
              onClick={toggleCaseSensitive}
              aria-label={t('wspSearchCase')}
              className={`h-7 w-7 shrink-0 rounded-md border font-mono text-[11px] transition ${caseSensitive ? 'border-accent bg-accent/15 text-ink' : 'border-line bg-bg-input text-ink-soft hover:text-ink'}`}
            >
              Aa
            </button>
          </Tip>
          <Tip content={t('wspSearchRegex')}>
            <button
              onClick={toggleUseRegex}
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

        {/* 替换行：与查询输入左缘对齐；AB = 保留大小写；右侧 = 全部替换。 */}
        {replaceOpen && (
          <div className="flex items-center gap-1.5">
            <span className="w-5 shrink-0" aria-hidden />
            <input
              ref={replaceInputRef}
              value={replaceText}
              onChange={(e) => setReplaceText(e.target.value)}
              placeholder={t('wspReplacePlaceholder')}
              aria-label={t('wspReplacePlaceholder')}
              className="h-7 min-w-0 flex-1 rounded-md border border-line bg-bg-input px-2 text-[12.5px] text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
            />
            <Tip content={t('wspReplacePreserveCase')}>
              <button
                onClick={togglePreserveCase}
                aria-label={t('wspReplacePreserveCase')}
                aria-pressed={preserveCase}
                className={`h-7 w-7 shrink-0 rounded-md border font-mono text-[11px] transition ${preserveCase ? 'border-accent bg-accent/15 text-ink' : 'border-line bg-bg-input text-ink-soft hover:text-ink'}`}
              >
                AB
              </button>
            </Tip>
            <Tip content={replaceStale && ran ? t('wspReplaceStale') : t('wspReplaceAll')}>
              <button
                onClick={() => void runReplace(groups ?? [], true)}
                disabled={!canReplace}
                aria-label={t('wspReplaceAll')}
                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition ${canReplace ? 'border-accent bg-accent/15 text-accent hover:bg-accent/25' : 'cursor-not-allowed border-line bg-bg-input text-ink-faint opacity-60'}`}
              >
                {replacing ? <BrandSpinner size={12} /> : <ReplaceAll size={13} />}
              </button>
            </Tip>
          </div>
        )}

        {/* 查询已改但未重搜：替换必须锁住，避免「看着旧结果、替换新查询」。 */}
        {replaceOpen && (!ran || replaceStale) && (
          <div className="flex items-start gap-1.5">
            <span className="w-5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 text-[10.5px] leading-4 text-ink-faint">
              {ran ? t('wspReplaceStale') : t('wspReplaceNeedSearch')}
            </span>
          </div>
        )}
      </div>

      {/* 结果统计行 */}
      {stats && groups && (
        <div className="flex shrink-0 items-center gap-2 px-2.5 pb-1 text-[11px] text-ink-faint">
          <span className="tabular-nums">{t('wspSearchStats', { files: groups.length, hits: stats.hitCount })}</span>
          {stats.truncated && <span className="truncate">{t('wspSearchTruncated')}</span>}
        </div>
      )}

      {/* 上次替换的逐文件失败清单：toast 一闪而过，权限/守卫拒绝的原因需要留在这里。 */}
      {replaceFailures.length > 0 && (
        <div role="alert" className="mx-2.5 mb-1 shrink-0 rounded-md border border-err/20 bg-err/5 px-2.5 py-1.5 text-[10.5px] leading-4 text-err">
          <div className="font-medium">{t('wspReplaceFailedFiles', { n: replaceFailures.length })}</div>
          {replaceFailures.slice(0, 3).map((f) => (
            <Tip key={f.path} content={f.message}>
              <div className="truncate">{f.relPath} — {f.message}</div>
            </Tip>
          ))}
          {replaceFailures.length > 3 && <div className="text-ink-faint">…</div>}
        </div>
      )}

      {/* 结果列表：文件分组（可折叠）+ 命中行 */}
      <div ref={resultsScrollRef} onScroll={() => resultsScroll.onScroll()} className="min-h-0 flex-1 overflow-y-auto py-1">
        {(searching || replacing) && (
          <div className="flex items-center gap-2 px-3 py-3 text-[12px] text-ink-faint">
            <BrandSpinner size={13} />
            {replacing ? t('wspReplacing') : t('wspSearchSearching')}
          </div>
        )}
        {error && <div role="alert" className="px-3 py-3 text-[12px] text-err">{error}</div>}
        {groups !== null && groups.length === 0 && !searching && !error && (
          <div className="px-3 py-3 text-[12px] text-ink-faint">{t('wspSearchNoResults')}</div>
        )}
        {groups?.map((g) => {
          const isCollapsed = collapsed.has(g.path);
          return (
            <div key={g.path} className="group">
              <div className="flex items-center gap-1.5 pr-1.5 transition hover:bg-bg-hover">
                <Tip content={g.path}>
                  <button
                    onClick={() => toggleCollapse(g.path)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 px-2.5 py-1.5 text-left"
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
                {replaceOpen && (
                  <Tip content={t('wspReplaceInFile')}>
                    <button
                      onClick={() => void runReplace([g])}
                      disabled={!canReplace}
                      aria-label={t('wspReplaceInFile')}
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded transition ${canReplace ? 'text-ink-faint opacity-0 hover:bg-bg-hover hover:text-ink focus-visible:opacity-100 group-hover:opacity-100' : 'cursor-not-allowed text-ink-faint opacity-25'}`}
                    >
                      <Replace size={12} />
                    </button>
                  </Tip>
                )}
              </div>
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
