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

import { Crosshair, RotateCw, Send } from 'lucide-react';

import type { WebConsoleEntry, WebDomPickResult, WebNetworkEntry } from '@shared/webBrowser';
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

/** Console 报告模板（agent 面向，恒英文）。 */
function buildConsoleMessage(rows: WebConsoleEntry[], page: { title: string; url: string }): string {
  const L: string[] = [`Browser console logs (${rows.length}) — investigate`, ''];
  L.push(pageLine(page));
  L.push(...rows.map((e) => `  - [${e.level}] ${e.text}${e.source ? ` (${e.source})` : ''}`));
  return L.join('\n');
}

/** 请求头脱敏：剥掉 sec-* 与 cookie，authorization 值替换为 •••。 */
function sanitizeHeaders(headers: Record<string, string>): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk.startsWith('sec-') || lk === 'cookie') continue;
    out.push([k, lk === 'authorization' ? '•••' : v]);
  }
  return out;
}

/** 响应体是合法 JSON 时 pretty-print，否则原样返回。 */
function prettyBody(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

/** Network 报告模板：每条一块（## i  METHOD url — status/error + 请求头 + Payload + Response）。 */
function buildNetworkMessage(rows: WebNetworkEntry[], page: { title: string; url: string }): string {
  const L: string[] = [`Browser network requests (${rows.length}) — investigate`, ''];
  L.push(pageLine(page));
  rows.forEach((e, i) => {
    const tail = e.status !== undefined ? String(e.status) : (e.error ?? 'failed');
    L.push('', `## ${i + 1}  ${e.method} ${e.url} — ${tail}`);
    const headers = sanitizeHeaders(e.reqHeaders);
    if (headers.length) L.push('Request headers:', ...headers.map(([k, v]) => `  ${k}: ${v}`));
    if (e.postData) L.push(`Payload: ${e.postData}`);
    if (e.body !== undefined) {
      L.push(`Response${e.bodyTruncated ? ' (truncated)' : ''}:`, prettyBody(e.body));
    }
  });
  return L.join('\n');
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

/** Console 级别色点：error 红 / warn 黄 / 其他灰。 */
function levelDot(level: WebConsoleEntry['level']): string {
  if (level === 'error') return 'bg-err';
  if (level === 'warn') return 'bg-warn';
  return 'bg-ink-faint';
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

  // 打开：提升采集 + 全量快照初始化 + 订阅增量（按 sessionId 过滤）；关闭：退订并还原采集。
  useEffect(() => {
    let alive = true;
    void window.cyberslots.webDebugWatch(sessionId, true).catch(() => undefined);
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

  // Storage 过滤：搜索（key / value）。
  const filteredStorage = useMemo(
    () => (storageEntries ?? []).filter(([k, v]) => !q || k.toLowerCase().includes(q) || v.toLowerCase().includes(q)),
    [storageEntries, q],
  );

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
  const selConsole = tab === 'console' ? filteredConsole.filter((e) => selected.has(`c:${e.id}`)) : [];
  const selNetwork = tab === 'network' ? filteredNetwork.filter((e) => selected.has(`n:${e.id}`)) : [];
  const selCount = tab === 'console' ? selConsole.length : tab === 'network' ? selNetwork.length : 0;

  // 发送：组装英文报告走现有发送管线，发完清空勾选。工程环境先过脱敏确认闸
  //（按 tab 扫敏感 key：console 文本 key=value / network 请求头+Payload / storage key）。
  const onSend = useCallback((): void => {
    if (n === 0) return;
    const page = currentPage(sessionId);
    const text = tab === 'console'
      ? buildConsoleMessage(selConsole.length ? selConsole : filteredConsole, page)
      : tab === 'network'
        ? buildNetworkMessage(selNetwork.length ? selNetwork : filteredNetwork, page)
        : buildStorageMessage(filteredStorage, page);
    const hits = tab === 'console'
      ? scanTextSensitive((selConsole.length ? selConsole : filteredConsole).map((e) => e.text))
      : tab === 'network'
        ? scanNetworkSensitive(selNetwork.length ? selNetwork : filteredNetwork)
        : scanStorageSensitive(filteredStorage);
    void gateWebSend({
      kind: tab,
      n,
      url: page.url,
      ownership: ownership ?? 'local',
      confirmEnabled: useChatStore.getState().settings?.browser.envAnnotateConfirm !== false,
      hits,
    }).then((ok) => {
      if (!ok) return; // 取消：勾选保留，方便用户删改后再发
      void useChatStore.getState().sendPromptTo(sessionId, text).catch(() => undefined);
      setSelected(new Set());
    });
  }, [n, tab, sessionId, ownership, selConsole, selNetwork, filteredConsole, filteredNetwork, filteredStorage]);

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
    <div className="flex h-[260px] shrink-0 flex-col border-t border-line">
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
          disabled={n === 0}
          onClick={onSend}
        >
          <Send size={11} />
          {selCount > 0 ? t('dbgSendSelected', { n }) : t('dbgSendAll', { n })}
        </button>
      </div>

      {/* 拾取等待提示（用户在页面上点选元素期间） */}
      {picking && (
        <div className="shrink-0 border-b border-line bg-accent/10 px-2 py-0.5 text-[11px] text-accent">
          {t('dbgPicking')}
        </div>
      )}

      {/* 内容区（抽屉内唯一滚动容器） */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {n === 0 ? (
          <div className="flex h-full items-center justify-center text-[11px] text-ink-faint">{t('dbgEmpty')}</div>
        ) : tab === 'console' ? (
          filteredConsole.map((e) => {
            const key = `c:${e.id}`;
            return (
              <label key={key} className="flex cursor-pointer items-center gap-1.5 px-2 py-0.5 transition hover:bg-bg-hover">
                <input type="checkbox" checked={selected.has(key)} onChange={() => toggleSel(key)} />
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${levelDot(e.level)}`} />
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-soft" title={e.text}>{e.text}</span>
              </label>
            );
          })
        ) : tab === 'network' ? (
          filteredNetwork.map((e) => {
            const key = `n:${e.id}`;
            return (
              <label key={key} className="flex cursor-pointer items-center gap-1.5 px-2 py-0.5 transition hover:bg-bg-hover">
                <input type="checkbox" checked={selected.has(key)} onChange={() => toggleSel(key)} />
                <span className="shrink-0 rounded bg-bg-input px-1 font-mono text-[10px] text-ink-soft">{e.method}</span>
                <span className={`shrink-0 font-mono text-[11px] ${statusClass(e)}`}>{e.error ? 'ERR' : (e.status ?? '…')}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-soft" title={e.url}>{e.url}</span>
              </label>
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
