/**
 * WebDebugDrawer — 网页面板底部调试抽屉：Console / 网络 / Storage 三 tab +
 * DOM 拾取，勾选或全量组装成 agent 面向的英文报告（模板风格对齐
 * chatStore buildWebErrorReportMessage），统一走 sendPromptTo 发送。
 *
 * 数据通道：webDebugSnapshot 全量初始化 + onWebDebugEvent 增量合并（按 id
 * 去重追加，封顶与主进程环形缓冲一致）；打开期间 webDebugWatch(true)
 * 提升采集级别，关闭还原。隐私红线：条目内容只进 agent 消息，不落日志。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import { CheckSquare, ChevronLeft, Crosshair, RotateCw, Send, Square, Trash2, X } from 'lucide-react';

import type { WebConsoleEntry, WebDomPickResult, WebNetworkEntry } from '@shared/webBrowser';
import type { WebDebugCard } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { gateWebSend, scanNetworkSensitive, scanStorageSensitive, scanTextSensitive } from '../store/webSendGateStore';
import { useT } from '../i18n';

/** 本地缓冲封顶（与主进程环形缓冲一致）。 */
const CONSOLE_CAP = 300;
const NETWORK_CAP = 100;

type DbgTab = 'console' | 'network' | 'storage';
type LevelFilter = 'all' | 'error' | 'warn' | 'log';
type TypeFilter = 'all' | 'xhr' | 'doc' | 'other';

const TABS: { id: DbgTab; labelKey: 'dbgConsole' | 'dbgNetwork' | 'dbgStorage' }[] = [
  { id: 'console', labelKey: 'dbgConsole' },
  { id: 'network', labelKey: 'dbgNetwork' },
  { id: 'storage', labelKey: 'dbgStorage' },
];

/** 增量事件合并：按 id 去重追加，超出封顶丢弃最旧。 */
function mergeById<T>(prev: T[], inc: T[], cap: number, key: (e: T) => string | number): T[] {
  const seen = new Set(prev.map(key));
  const add = inc.filter((e) => !seen.has(key(e)));
  if (!add.length) return prev;
  const next = [...prev, ...add];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/** Page 归属行（title 缺省回退 url；对齐 buildWebErrorReportMessage）。 */
function pageLine(page: { title: string; url: string }): string {
  return `Page: ${page.title || page.url} — ${page.url}`;
}

/** Console 条目段（agent 面向，恒英文）。 */
function consoleSection(rows: WebConsoleEntry[]): string[] {
  return rows.map((e) => `  - [${e.level}] ${e.text}${e.source ? ` (${e.source})` : ''}`);
}

/** Console 报告模板（agent 面向，恒英文）。 */
function buildConsoleMessage(rows: WebConsoleEntry[], page: { title: string; url: string }): string {
  return [`Browser console logs (${rows.length}) — investigate`, '', pageLine(page), ...consoleSection(rows)].join('\n');
}

/** 请求头脱敏：剥掉 sec-* 与 cookie，authorization 值替换为 •••。 */
function sanitizeHeaders(headers: Record<string, string> | undefined): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(headers ?? {})) {
    const lk = k.toLowerCase();
    if (lk.startsWith('sec-') || lk === 'cookie') continue;
    out.push([k, lk === 'authorization' ? '•••' : v]);
  }
  return out;
}

/** 一组 header → 报告行（带标签；空则无）。 */
function headerBlock(label: string, headers: Record<string, string> | undefined): string[] {
  const rows = sanitizeHeaders(headers);
  return rows.length ? [label, ...rows.map(([k, v]) => `  ${k}: ${v}`)] : [];
}

/** 响应体是合法 JSON 时 pretty-print，否则原样返回。 */
function prettyBody(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

/** Network 条目段（agent 面向，恒英文）。 */
function networkSection(rows: WebNetworkEntry[]): string[] {
  const L: string[] = [];
  rows.forEach((e, i) => {
    const tail = e.status !== undefined ? String(e.status) : (e.error ?? 'failed');
    L.push('', `## ${i + 1}  ${e.method} ${e.url} — ${tail}`);
    const req = headerBlock('Request headers:', e.reqHeaders);
    if (req.length) L.push(...req);
    const res = headerBlock('Response headers:', e.resHeaders);
    if (res.length) L.push(...res);
    if (e.postData) L.push('Payload:', prettyBody(e.postData));
    if (e.body !== undefined) {
      L.push(`Response body${e.bodyTruncated ? ' (truncated)' : ''}:`, prettyBody(e.body));
    }
  });
  return L;
}

/** Network 报告模板：每条一块（## i  METHOD url — status/error + 请求头 + Payload + Response）。 */
function buildNetworkMessage(rows: WebNetworkEntry[], page: { title: string; url: string }): string {
  return [`Browser network requests (${rows.length}) — investigate`, '', pageLine(page), ...networkSection(rows)].join('\n');
}

/** Console + Network 合并报告（跨 tab 勾选一起发送）。 */
function buildMixedMessage(consoleRows: WebConsoleEntry[], networkRows: WebNetworkEntry[], page: { title: string; url: string }): string {
  const L: string[] = [
    `Browser debug data — console ${consoleRows.length} + network ${networkRows.length} — investigate`,
    '',
    pageLine(page),
  ];
  if (consoleRows.length) L.push('', '## Console', ...consoleSection(consoleRows));
  if (networkRows.length) L.push('', '## Network', ...networkSection(networkRows));
  return L.join('\n');
}

/** Console 发送卡摘要：优先 error/warn，最多 3 条。 */
function consoleSummary(rows: WebConsoleEntry[]): string[] {
  const ordered = [...rows].sort((a, b) => (a.level === 'error' ? -1 : a.level === 'warn' ? -2 : 0) - (b.level === 'error' ? -1 : b.level === 'warn' ? -2 : 0));
  return ordered.slice(0, 3).map((e) => `[${e.level}] ${e.text}`);
}

/** Network 发送卡摘要：失败请求优先，最多 3 条。 */
function networkSummary(rows: WebNetworkEntry[]): string[] {
  const ordered = [...rows].sort((a, b) => Number(isNetFail(b)) - Number(isNetFail(a)));
  return ordered.slice(0, 3).map((e) => `${e.method} ${e.url} — ${e.status ?? e.error ?? '…'}`);
}

/** Storage 发送卡摘要：key 列表，最多 3 条。 */
function storageSummary(rows: [string, string][]): string[] {
  return rows.slice(0, 3).map(([k]) => k);
}

/** Storage 报告模板：key → value 整块进 ```json fence（value 为合法 JSON 时 pretty-print）。 */
function buildStorageMessage(rows: [string, string][], page: { title: string; url: string }): string {
  const obj: Record<string, unknown> = {};
  for (const [k, v] of rows) {
    try {
      obj[k] = JSON.parse(v);
    } catch {
      obj[k] = v;
    }
  }
  const L: string[] = [`Browser localStorage (${rows.length} keys) — investigate`, ''];
  L.push(pageLine(page), '', '```json', JSON.stringify(obj, null, 2), '```');
  return L.join('\n');
}

/** DOM 拾取报告模板：selector/组件定位 + ```html fence（截断时末尾注明）。 */
function buildDomPickMessage(res: WebDomPickResult, page: { title: string; url: string }): string {
  const L: string[] = ['Rendered DOM fragment — use for styling work', ''];
  L.push(pageLine(page));
  L.push(`Target: ${res.selector}`);
  if (res.componentPath) L.push(`Component: ${res.componentPath}`);
  if (res.componentSource) L.push(`Source: ${res.componentSource}`);
  L.push('', '```html', res.html, '```');
  if (res.truncated) L.push('(fragment truncated)');
  return L.join('\n');
}

/** Console 行色调：error/warn 用左缘色条 + 低饱和底色 + 级别徽标，避免纯红文字在深色下刺眼。 */
function consoleTone(level: WebConsoleEntry['level']): { row: string; badge: string; text: string } {
  if (level === 'error') {
    return {
      row: 'border-l-2 border-l-err/60 bg-err/[0.07]',
      badge: 'bg-err/15 text-err',
      text: 'text-ink',
    };
  }
  if (level === 'warn') {
    return {
      row: 'border-l-2 border-l-warn/50 bg-warn/[0.07]',
      badge: 'bg-warn/15 text-warn',
      text: 'text-ink',
    };
  }
  return {
    row: 'border-l-2 border-l-transparent',
    badge: 'bg-bg-input text-ink-faint',
    text: 'text-ink-soft',
  };
}

/** 网络失败判定：连接失败（error）或 HTTP 4xx/5xx（着色/仅失败过滤/失败计数共用口径）。 */
function isNetFail(e: WebNetworkEntry): boolean {
  return !!e.error || (e.status !== undefined && e.status >= 400);
}

/** Network 状态着色：失败 / 4xx+ 红，2xx 绿，其余灰。 */
function statusClass(e: WebNetworkEntry): string {
  if (isNetFail(e)) return 'text-err';
  if (e.status !== undefined && e.status >= 200 && e.status < 300) return 'text-ok';
  return 'text-ink-soft';
}

/** 当前页面归属（title/url）；发送时刻现取，避免拾取期间导航后用到旧值。 */
function currentPage(sessionId: string): { title: string; url: string } {
  const v = useChatStore.getState().webViews[sessionId];
  return { title: v?.title ?? '', url: v?.url ?? '' };
}

export default function WebDebugDrawer({ sessionId }: { sessionId: string }): JSX.Element {
  const t = useT();
  // console/network/storage 对外站同样采集、可发送（发送前过脱敏确认闸）；
  // 仅 DOM 拾取对外站禁用（注入探针收紧，主进程同样守卫）。
  const ownership = useChatStore((s) => s.webViews[sessionId]?.ownership);
  const external = ownership === 'external';
  // 切 tab 时重初始化（debugWatch 主进程已跟随新活动 tab，这里重拉快照换数据源）。
  const activeTabId = useChatStore((s) => s.webViews[sessionId]?.activeTabId);

  const [tab, setTab] = useState<DbgTab>('console');
  const [search, setSearch] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [type, setType] = useState<TypeFilter>('all');
  const [onlyFailed, setOnlyFailed] = useState(false);
  const [consoleEntries, setConsoleEntries] = useState<WebConsoleEntry[]>([]);
  const [networkEntries, setNetworkEntries] = useState<WebNetworkEntry[]>([]);
  const [storageEntries, setStorageEntries] = useState<[string, string][] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [picking, setPicking] = useState(false);
  // 发送前提示词：勾选 console/network 后点发送先开这个小输入框，确认后把提示词放报告前。
  const [composeOpen, setComposeOpen] = useState(false);
  const [promptDraft, setPromptDraft] = useState('');
  // F12 风格网络详情：点击请求行后，列表区切换为该请求的 Headers/Payload/Response。
  const [netDetailId, setNetDetailId] = useState<string | null>(null);
  const [netDetailTab, setNetDetailTab] = useState<'headers' | 'payload' | 'response'>('headers');
  // F12 preserve log：默认只保留当前页（主帧导航清空），勾选后保留到 tab 生命周期。
  const [preserve, setPreserve] = useState<boolean>(() => localStorage.getItem('cs.webDebugPreserve') === '1');

  // 打开：提升采集 + 全量快照初始化 + 订阅增量（按 sessionId 过滤）；关闭：退订并还原采集。
  useEffect(() => {
    let alive = true;
    setNetDetailId(null);
    void window.cyberslots.webDebugWatch(sessionId, true, preserve).catch(() => undefined);
    void window.cyberslots
      .webDebugSnapshot(sessionId)
      .then((snap) => {
        if (!alive) return;
        setConsoleEntries(snap.console.slice(-CONSOLE_CAP));
        setNetworkEntries(snap.network.slice(-NETWORK_CAP));
      })
      .catch(() => undefined);
    const off = window.cyberslots.onWebDebugEvent((e) => {
      if (e.sessionId !== sessionId) return;
      if (e.reset) {
        setConsoleEntries([]);
        setNetworkEntries([]);
        return;
      }
      if (e.console.length) setConsoleEntries((prev) => mergeById(prev, e.console, CONSOLE_CAP, (x) => x.id));
      if (e.network.length) setNetworkEntries((prev) => mergeById(prev, e.network, NETWORK_CAP, (x) => x.id));
    });
    return () => {
      alive = false;
      off();
      void window.cyberslots.webDebugWatch(sessionId, false).catch(() => undefined);
    };
  }, [sessionId, activeTabId]);

  // Storage：首次切到该 tab 拉取一次；「刷新」按钮重拉。
  const loadStorage = useCallback((): void => {
    void window.cyberslots
      .webLocalStorage(sessionId)
      .then((r) => setStorageEntries(r?.entries ?? []))
      .catch(() => undefined);
  }, [sessionId]);
  useEffect(() => {
    if (tab === 'storage' && storageEntries === null) loadStorage();
  }, [tab, storageEntries, loadStorage]);

  const q = search.trim().toLowerCase();

  // Console 过滤：搜索（文本）+ 级别档（log 档含 log/info/debug）。
  const filteredConsole = useMemo(() => consoleEntries.filter((e) => {
    if (q && !e.text.toLowerCase().includes(q)) return false;
    if (level === 'error') return e.level === 'error';
    if (level === 'warn') return e.level === 'warn';
    if (level === 'log') return e.level === 'log' || e.level === 'info' || e.level === 'debug';
    return true;
  }), [consoleEntries, q, level]);

  // Network 过滤：搜索（URL）+ 类型档（XHR+Fetch / Document / 其他）+ 仅失败。
  const filteredNetwork = useMemo(() => networkEntries.filter((e) => {
    if (q && !e.url.toLowerCase().includes(q)) return false;
    const rt = e.type.toLowerCase();
    if (type === 'xhr' && rt !== 'xhr' && rt !== 'fetch') return false;
    if (type === 'doc' && rt !== 'document') return false;
    if (type === 'other' && (rt === 'xhr' || rt === 'fetch' || rt === 'document')) return false;
    if (onlyFailed && !isNetFail(e)) return false;
    return true;
  }), [networkEntries, q, type, onlyFailed]);

  // 网络失败计数：tab 标签角标（网络 3），不受搜索/过滤器影响。
  const netFailCount = useMemo(() => networkEntries.filter(isNetFail).length, [networkEntries]);
  // 点击 network 行后的详情（F12 风格 Headers / Payload / Response）。
  const netDetail = useMemo(
    () => (netDetailId ? networkEntries.find((e) => e.id === netDetailId) ?? null : null),
    [networkEntries, netDetailId],
  );

  // Storage 过滤：搜索（key / value）。
  const filteredStorage = useMemo(
    () => (storageEntries ?? []).filter(([k, v]) => !q || k.toLowerCase().includes(q) || v.toLowerCase().includes(q)),
    [storageEntries, q],
  );

  const togglePreserve = useCallback((next: boolean): void => {
    localStorage.setItem('cs.webDebugPreserve', next ? '1' : '0');
    setPreserve(next);
    // 抽屉开着时主进程同步 preserve 状态；关抽屉时 cleanup 不重置该 flag。
    void window.cyberslots.webDebugWatch(sessionId, true, next).catch(() => undefined);
  }, [sessionId]);

  const hasDebugData = consoleEntries.length > 0 || networkEntries.length > 0;

  /** 清空当前 tab 的调试数据：主进程清活动 tab 缓冲，reset 事件会同步本地状态。 */
  const clearDebug = useCallback((): void => {
    setConsoleEntries([]);
    setNetworkEntries([]);
    setSelected(new Set());
    setNetDetailId(null);
    void window.cyberslots.webDebugClear(sessionId).catch(() => undefined);
  }, [sessionId]);

  const toggleSel = useCallback((key: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // 当前 tab 过滤后条数（发送按钮的 n）与其中勾选数（> 0 时发所选；Storage 无行选）。
  const n = tab === 'console' ? filteredConsole.length : tab === 'network' ? filteredNetwork.length : filteredStorage.length;
  // 勾选跨 tab 持久：切到 network 再回来，console 勾选仍在；可合并一起发送。
  const selectedConsole = useMemo(() => consoleEntries.filter((e) => selected.has(`c:${e.id}`)), [consoleEntries, selected]);
  const selectedNetwork = useMemo(() => networkEntries.filter((e) => selected.has(`n:${e.id}`)), [networkEntries, selected]);
  const selectedAnyCount = selectedConsole.length + selectedNetwork.length;
  const hasCrossSelection = selectedAnyCount > 0;

  // 当前过滤结果的一键全选/取消全选（Storage 无行选，按钮仅 console/network 出现）。
  const filteredKeys = useMemo(() => {
    if (tab === 'console') return filteredConsole.map((e) => `c:${e.id}`);
    if (tab === 'network') return filteredNetwork.map((e) => `n:${e.id}`);
    return [];
  }, [tab, filteredConsole, filteredNetwork]);
  const allFilteredSelected = filteredKeys.length > 0 && filteredKeys.every((k) => selected.has(k));
  const toggleSelectAll = useCallback((): void => {
    setSelected(allFilteredSelected ? new Set() : new Set(filteredKeys));
  }, [allFilteredSelected, filteredKeys]);

  // 点发送先开提示词输入框；确认后才真正组装报告 + 走脱敏闸 + 发送。
  const onSend = useCallback((): void => {
    if (n === 0 && selectedAnyCount === 0) return;
    setPromptDraft('');
    setComposeOpen(true);
  }, [n, selectedAnyCount]);

  const doSend = useCallback((prompt: string): void => {
    const page = currentPage(sessionId);
    // 有跨 tab 勾选：优先只发勾选项（console/network 可合并成一份报告）。
    const cRows = hasCrossSelection ? selectedConsole : [];
    const nRows = hasCrossSelection ? selectedNetwork : [];
    const useCrossSelection = hasCrossSelection;
    const storageRows = !useCrossSelection && tab === 'storage' ? filteredStorage : [];
    const consoleRows = useCrossSelection
      ? cRows
      : tab === 'console'
        ? filteredConsole
        : [];
    const networkRows = useCrossSelection
      ? nRows
      : tab === 'network'
        ? filteredNetwork
        : [];
    let text: string;
    let kind: WebDebugCard['kind'];
    let sendCount: number;
    let hits: string[];
    let summary: string[];
    if (useCrossSelection && consoleRows.length && networkRows.length) {
      text = buildMixedMessage(consoleRows, networkRows, page);
      kind = 'mixed';
      sendCount = consoleRows.length + networkRows.length;
      hits = [...new Set([...scanTextSensitive(consoleRows.map((e) => e.text)), ...scanNetworkSensitive(networkRows)])];
      summary = [...consoleSummary(consoleRows), ...networkSummary(networkRows)].slice(0, 3);
    } else if (consoleRows.length) {
      text = buildConsoleMessage(consoleRows, page);
      kind = 'console';
      sendCount = consoleRows.length;
      hits = scanTextSensitive(consoleRows.map((e) => e.text));
      summary = consoleSummary(consoleRows);
    } else if (networkRows.length) {
      text = buildNetworkMessage(networkRows, page);
      kind = 'network';
      sendCount = networkRows.length;
      hits = scanNetworkSensitive(networkRows);
      summary = networkSummary(networkRows);
    } else if (storageRows.length) {
      text = buildStorageMessage(storageRows, page);
      kind = 'storage';
      sendCount = storageRows.length;
      hits = scanStorageSensitive(storageRows);
      summary = storageSummary(storageRows);
    } else {
      return;
    }
    const finalText = prompt.trim() ? `${prompt.trim()}\n\n${text}` : text;
    const card: WebDebugCard = {
      kind,
      prompt: prompt.trim() || undefined,
      url: page.url,
      n: sendCount,
      summary,
    };
    void gateWebSend({
      kind,
      n: sendCount,
      url: page.url,
      ownership: ownership ?? 'local',
      confirmEnabled: useChatStore.getState().settings?.browser.envAnnotateConfirm !== false,
      hits,
    }).then((ok) => {
      if (!ok) return; // 取消：勾选保留，方便用户删改后再发
      void useChatStore.getState()
        .sendPromptTo(sessionId, finalText, undefined, undefined, undefined, card)
        .catch(() => undefined);
      setSelected(new Set());
      setComposeOpen(false);
    });
  }, [hasCrossSelection, selectedConsole, selectedNetwork, tab, filteredConsole, filteredNetwork, filteredStorage, sessionId, ownership]);

  // DOM 拾取：主进程注入层进入点选模式，Promise resolve 出结果（取消为 null）即发送。
  const onPickDom = useCallback((): void => {
    if (picking || external) return; // 外部站点收紧：拒绝（主进程同样守卫）
    setPicking(true);
    window.cyberslots
      .webDomPick(sessionId)
      .then((res) => {
        if (!res) return;
        const page = currentPage(sessionId);
        // 工程环境同样过脱敏确认闸（DOM 片段无 key 可扫，走「页面数据可能含敏感信息」文案）。
        void gateWebSend({
          kind: 'dom',
          n: 1,
          url: page.url,
          ownership: ownership ?? 'local',
          confirmEnabled: useChatStore.getState().settings?.browser.envAnnotateConfirm !== false,
        }).then((ok) => {
          if (!ok) return;
          void useChatStore.getState()
            .sendPromptTo(sessionId, buildDomPickMessage(res, page))
            .catch(() => undefined);
        });
      })
      .catch(() => undefined)
      .finally(() => setPicking(false));
  }, [picking, external, ownership, sessionId]);

  return (
    <div className="relative flex h-[260px] shrink-0 flex-col border-t border-line">
      {/* 头部行：tab pill + 搜索 + tab 专属过滤 + DOM 拾取 + 发送 */}
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1">
        {TABS.map((tb) => (
          <button
            key={tb.id}
            className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] transition ${tab === tb.id ? 'bg-accent/15 text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'}`}
            onClick={() => setTab(tb.id)}
          >
            {t(tb.labelKey)}
            {/* 网络 tab 带失败计数（如「网络 3」；与「仅失败」过滤同一判定口径） */}
            {tb.id === 'network' && netFailCount > 0 && (
              <span className="ml-0.5 font-medium text-err">{netFailCount}</span>
            )}
          </button>
        ))}
        <input
          value={search}
          placeholder={t('dbgSearch')}
          spellCheck={false}
          className="min-w-0 flex-1 rounded-md border border-line bg-bg px-1.5 py-0.5 text-[11px] text-ink outline-none focus:border-accent"
          onChange={(e) => setSearch(e.target.value)}
        />
        <button
          className="shrink-0 rounded p-1 text-ink-soft transition hover:bg-bg-hover hover:text-err disabled:opacity-40"
          title={t('dbgClearHint')}
          disabled={!hasDebugData}
          onClick={clearDebug}
        >
          <Trash2 size={12} />
        </button>
        {tab !== 'storage' && (
          <button
            className="flex shrink-0 items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            title={t('dbgSelectAll')}
            onClick={toggleSelectAll}
          >
            {allFilteredSelected ? <CheckSquare size={11} /> : <Square size={11} />}
            {t('dbgSelectAll')}
          </button>
        )}
        <label className="flex shrink-0 cursor-pointer items-center gap-0.5 text-[11px] text-ink-soft" title={t('dbgPreserveHint')}>
          <input type="checkbox" checked={preserve} onChange={(e) => togglePreserve(e.target.checked)} />
          {t('dbgPreserve')}
        </label>
        {tab === 'console' && (
          <select
            className="shrink-0 rounded-md border border-line bg-bg px-1 py-0.5 text-[11px] text-ink-soft outline-none"
            value={level}
            onChange={(e) => setLevel(e.target.value as LevelFilter)}
          >
            <option value="all">{t('dbgLevelAll')}</option>
            <option value="error">{t('dbgLevelError')}</option>
            <option value="warn">{t('dbgLevelWarn')}</option>
            <option value="log">{t('dbgLevelLog')}</option>
          </select>
        )}
        {tab === 'network' && (
          <>
            <select
              className="shrink-0 rounded-md border border-line bg-bg px-1 py-0.5 text-[11px] text-ink-soft outline-none"
              value={type}
              onChange={(e) => setType(e.target.value as TypeFilter)}
            >
              <option value="all">{t('dbgTypeAll')}</option>
              <option value="xhr">{t('dbgTypeXhr')}</option>
              <option value="doc">{t('dbgTypeDoc')}</option>
              <option value="other">{t('dbgTypeOther')}</option>
            </select>
            <label className="flex shrink-0 cursor-pointer items-center gap-0.5 text-[11px] text-ink-soft">
              <input type="checkbox" checked={onlyFailed} onChange={(e) => setOnlyFailed(e.target.checked)} />
              {t('dbgOnlyFailed')}
            </label>
          </>
        )}
        {tab === 'storage' && (
          <button
            className="shrink-0 rounded p-1 text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
            title={t('dbgRefresh')}
            onClick={loadStorage}
          >
            <RotateCw size={12} />
          </button>
        )}
        <button
          className={`shrink-0 rounded p-1 transition disabled:opacity-40 ${picking ? 'animate-pulse text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'}`}
          disabled={picking || external}
          title={external ? t('dbgExternalDisabled') : t('dbgPickDom')}
          onClick={onPickDom}
        >
          <Crosshair size={12} />
        </button>
        <button
          className="flex shrink-0 items-center gap-1 rounded-md bg-accent px-2 py-0.5 text-[11px] font-medium text-white transition hover:opacity-90 disabled:opacity-40"
          disabled={n === 0 && selectedAnyCount === 0}
          onClick={onSend}
        >
          <Send size={11} />
          {selectedAnyCount > 0 ? t('dbgSendSelected', { n: selectedAnyCount }) : t('dbgSendAll', { n })}
        </button>
      </div>

      {/* 拾取等待提示（用户在页面上点选元素期间） */}
      {picking && (
        <div className="shrink-0 border-b border-line bg-accent/10 px-2 py-0.5 text-[11px] text-accent">
          {t('dbgPicking')}
        </div>
      )}

      {/* 发送前提示词输入框（勾选 console/network 后点发送触发） */}
      {composeOpen && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/30" onClick={() => setComposeOpen(false)}>
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-[min(520px,calc(100%-24px))] flex-col gap-2 rounded-xl border border-line bg-bg p-3 shadow-2xl"
          >
            <div className="text-[12.5px] font-semibold text-ink">{t('dbgPromptTitle')}</div>
            <textarea
              autoFocus
              value={promptDraft}
              placeholder={t('dbgPromptPlaceholder')}
              onChange={(e) => setPromptDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) doSend(promptDraft);
              }}
              className="h-24 resize-none rounded-lg border border-line bg-bg-input px-2.5 py-2 text-ui text-ink outline-none focus:border-accent"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setComposeOpen(false)}
                className="rounded-lg border border-line px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
              >
                {t('cancel')}
              </button>
              <button
                onClick={() => doSend(promptDraft)}
                className="rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
              >
                {t('dbgPromptSend')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 内容区（抽屉内唯一滚动容器） */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'network' && netDetail ? (
          <div className="flex h-full flex-col">
            <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1">
              <button
                className="flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                onClick={() => setNetDetailId(null)}
              >
                <ChevronLeft size={12} />
                {t('dbgBack')}
              </button>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-soft" title={netDetail.url}>
                {netDetail.method} {netDetail.url}
              </span>
              <span className={`font-mono text-[11px] ${statusClass(netDetail)}`}>
                {netDetail.error ? 'ERR' : (netDetail.status ?? '…')}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-0.5">
              {(['headers', 'payload', 'response'] as const).map((k) => (
                <button
                  key={k}
                  className={`rounded-full px-2 py-0.5 text-[11px] transition ${netDetailTab === k ? 'bg-accent/15 text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'}`}
                  onClick={() => setNetDetailTab(k)}
                >
                  {k === 'headers' ? t('dbgHeaders') : k === 'payload' ? t('dbgPayload') : t('dbgResponse')}
                </button>
              ))}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2 font-mono text-[11px] leading-5 text-ink-soft">
              {netDetailTab === 'headers' && (
                <>
                  <div className="mb-1 font-semibold text-ink">{t('dbgReqHeaders')}</div>
                  {sanitizeHeaders(netDetail.reqHeaders).length === 0 ? (
                    <div className="text-ink-faint">{t('dbgNoData')}</div>
                  ) : (
                    sanitizeHeaders(netDetail.reqHeaders).map(([k, v]) => (
                      <div key={`req:${k}`} className="truncate" title={`${k}: ${v}`}>
                        <span className="text-accent">{k}:</span> {v}
                      </div>
                    ))
                  )}
                  <div className="mb-1 mt-3 font-semibold text-ink">{t('dbgResHeaders')}</div>
                  {sanitizeHeaders(netDetail.resHeaders).length === 0 ? (
                    <div className="text-ink-faint">{t('dbgNoData')}</div>
                  ) : (
                    sanitizeHeaders(netDetail.resHeaders).map(([k, v]) => (
                      <div key={`res:${k}`} className="truncate" title={`${k}: ${v}`}>
                        <span className="text-accent">{k}:</span> {v}
                      </div>
                    ))
                  )}
                </>
              )}
              {netDetailTab === 'payload' && (
                netDetail.postData ? (
                  <pre className="whitespace-pre-wrap break-all text-ink-soft">{prettyBody(netDetail.postData)}</pre>
                ) : (
                  <div className="text-ink-faint">{t('dbgNoData')}</div>
                )
              )}
              {netDetailTab === 'response' && (
                netDetail.body !== undefined ? (
                  <>
                    {netDetail.bodyTruncated && <div className="mb-1 text-warn">{t('dbgTruncated')}</div>}
                    <pre className="whitespace-pre-wrap break-all text-ink-soft">{prettyBody(netDetail.body)}</pre>
                  </>
                ) : (
                  <div className="text-ink-faint">{t('dbgNoData')}</div>
                )
              )}
            </div>
          </div>
        ) : n === 0 ? (
          <div className="flex h-full items-center justify-center text-[11px] text-ink-faint">{t('dbgEmpty')}</div>
        ) : tab === 'console' ? (
          filteredConsole.map((e) => {
            const key = `c:${e.id}`;
            const tone = consoleTone(e.level);
            return (
              <label key={key} className={`flex cursor-pointer items-center gap-1.5 border-l-2 px-2 py-1 transition hover:bg-bg-hover ${tone.row}`}>
                <input type="checkbox" checked={selected.has(key)} onChange={() => toggleSel(key)} />
                <span className={`shrink-0 rounded px-1 py-px font-mono text-[9px] font-semibold leading-4 ${tone.badge}`}>
                  {e.level === 'error' ? 'ERR' : e.level === 'warn' ? 'WARN' : e.level.toUpperCase()}
                </span>
                <span className={`min-w-0 flex-1 truncate font-mono text-[11px] ${tone.text}`} title={e.text}>{e.text}</span>
              </label>
            );
          })
        ) : tab === 'network' ? (
          filteredNetwork.map((e) => {
            const key = `n:${e.id}`;
            return (
              <div key={key} className="flex items-center gap-1.5 px-2 py-0.5 transition hover:bg-bg-hover">
                <input
                  type="checkbox"
                  checked={selected.has(key)}
                  onChange={() => toggleSel(key)}
                  onClick={(ev) => ev.stopPropagation()}
                />
                <button
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  onClick={() => { setNetDetailId(e.id); setNetDetailTab('headers'); }}
                >
                  <span className="shrink-0 rounded bg-bg-input px-1 font-mono text-[10px] text-ink-soft">{e.method}</span>
                  <span className={`shrink-0 font-mono text-[11px] ${statusClass(e)}`}>{e.error ? 'ERR' : (e.status ?? '…')}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-soft" title={e.url}>{e.url}</span>
                </button>
              </div>
            );
          })
        ) : (
          filteredStorage.map(([k, v]) => (
            <div key={k} className="flex items-center gap-2 px-2 py-0.5 transition hover:bg-bg-hover">
              <span className="w-2/5 shrink-0 truncate font-mono text-[11px] text-ink" title={k}>{k}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint" title={v}>
                {v.length > 200 ? `${v.slice(0, 200)}…` : v}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
