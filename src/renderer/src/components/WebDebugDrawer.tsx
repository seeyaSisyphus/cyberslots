/**
 * WebDebugDrawer — 网页面板底部调试抽屉：Console / 网络 / Storage 三 tab，
 * 勾选或全量组装成 agent 面向的英文报告（模板风格对齐
 * chatStore buildWebErrorReportMessage），统一走 deliverOrQueuePrompt 投递/排队。
 *
 * 数据通道：webDebugSnapshot 全量初始化 + onWebDebugEvent 增量合并（console 按 id
 * 去重追加、network 按 id 覆盖，封顶与主进程环形缓冲一致）；打开期间 webDebugWatch(true)
 * 提升采集级别，关闭还原。隐私红线：条目内容只进 agent 消息，不落日志。
 */

import { Fragment, forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ButtonHTMLAttributes } from 'react';

import { Ban, Check, ChevronDown, ChevronLeft, ChevronRight, MoreHorizontal, RotateCw, Search, Send } from 'lucide-react';

import type { WebConsoleEntry, WebNetworkEntry } from '@shared/webBrowser';
import type { WebDebugCard } from '@shared/types';
import { NET_BUCKETS, type NetBucket } from '@shared/uiPreferences';
import { useChatStore } from '../store/chatStore';
import {
  bumpWebTabPasteEpoch,
  getOrCreateWebTabMemory,
  getWebTabCoord,
  isSessionMemoryDeleted,
  peekWebTabMemory,
  resolveWebTabKey,
} from '../store/rightPanelMemoryStore';
import { showToast } from '../store/toastStore';
import { gateWebSend, scanNetworkSensitive, scanStorageSensitive, scanTextSensitive } from '../store/webSendGateStore';
import { readUiPreference, writeUiPreference } from '../store/uiPreferenceStore';
import { useT } from '../i18n';
import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { usePasteImages } from '../hooks/usePasteImages';
import { useResizableDrawerHeight } from '../hooks/useResizableDrawerHeight';
import { useScrollPositionRestore } from '../hooks/useScrollPositionRestore';
import { useSendKeyHandler } from '../hooks/useSendKeyHandler';
import FadeScroll from './FadeScroll';
import { PastedImageTray } from './PastedImageTray';
import { Tip } from './Tip';
import { isCorsPreflight, matchesNetBuckets, netBucketCounts, netBucketOf, netTypeLabel } from './webDebugNetFilter';

/** 本地缓冲封顶（与主进程环形缓冲一致）。 */
const CONSOLE_CAP = 300;
const NETWORK_CAP = 1000; // 与主进程 NET_LOG_CAP 同口径（正文另有字节预算兜底）
/** 调试抽屉高度记在 UI 偏好中心（顶部边条可拖动调整）。 */
const DRAWER_H_DEF = 260;

type DbgTab = 'console' | 'network' | 'storage';
type LevelFilter = 'all' | 'error' | 'warn' | 'log';

const TABS: { id: DbgTab; labelKey: 'dbgConsole' | 'dbgNetwork' | 'dbgStorage' }[] = [
  { id: 'console', labelKey: 'dbgConsole' },
  { id: 'network', labelKey: 'dbgNetwork' },
  { id: 'storage', labelKey: 'dbgStorage' },
];

/** 控制台级别过滤胶囊配置（顺序固定：全部 → 错误 → 警告 → 日志）。 */
const LEVEL_FILTERS: { id: LevelFilter; labelKey: 'dbgLevelAll' | 'dbgLevelError' | 'dbgLevelWarn' | 'dbgLevelLog' }[] = [
  { id: 'all', labelKey: 'dbgLevelAll' },
  { id: 'error', labelKey: 'dbgLevelError' },
  { id: 'warn', labelKey: 'dbgLevelWarn' },
  { id: 'log', labelKey: 'dbgLevelLog' },
];

/** 类型 chip 的文案 key（顺序即 NET_BUCKETS 的顺序）。 */
const BUCKET_I18N: Record<NetBucket, 'dbgTypeXhr' | 'dbgTypeDoc' | 'dbgTypeCss' | 'dbgTypeJs' | 'dbgTypeFont' | 'dbgTypeImg' | 'dbgTypeMedia' | 'dbgTypeWs' | 'dbgTypeSse' | 'dbgTypeOther'> = {
  xhr: 'dbgTypeXhr',
  doc: 'dbgTypeDoc',
  css: 'dbgTypeCss',
  js: 'dbgTypeJs',
  font: 'dbgTypeFont',
  img: 'dbgTypeImg',
  media: 'dbgTypeMedia',
  ws: 'dbgTypeWs',
  sse: 'dbgTypeSse',
  other: 'dbgTypeOther',
};

/** 抽屉窄态切换阈值：小于该宽度时网络高级过滤收进左锚定「更多」浮层，清空/发送钮同步紧凑化。 */
const NARROW_ROW_PX = 460;

/**
 * 调试抽屉的方形复选标记：勾选框**恒在文字左侧**，勾选态实色底 + 白勾（Chrome 同款语义）。
 * 契约 219：桌面端不用原生 input，用按钮 + role="checkbox" 自绘。
 */
function DbgCheckboxMark({ checked }: { checked: boolean }): JSX.Element {
  return (
    <span
      aria-hidden="true"
      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border transition-colors ${
        checked ? 'border-accent bg-accent text-white' : 'border-ink-faint/45 bg-bg'
      }`}
    >
      {checked && <Check size={10} strokeWidth={3} />}
    </span>
  );
}

interface DbgCheckboxProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'role'> {
  checked: boolean;
  label: string;
  menuItem?: boolean;
}

/** 调试抽屉头部与窄屏浮层共用的自绘复选框按钮（契约 219；forwardRef 供 <Tip> 挂接触发器）。 */
const DbgCheckbox = forwardRef<HTMLButtonElement, DbgCheckboxProps>(function DbgCheckbox(
  { checked, label, menuItem = false, className, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      role="checkbox"
      aria-checked={checked}
      className={
        menuItem
          ? `flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink${className ? ` ${className}` : ''}`
          : `flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink${className ? ` ${className}` : ''}`
      }
      {...rest}
    >
      <DbgCheckboxMark checked={checked} />
      <span className={menuItem ? 'min-w-0 flex-1 truncate' : undefined}>{label}</span>
    </button>
  );
});

/** 增量事件合并（Console）：按 id 去重追加，超出封顶丢弃最旧 —— console 一行一个 id，天然只增不改。 */
function mergeById<T>(prev: T[], inc: T[], cap: number, key: (e: T) => string | number): T[] {
  const seen = new Set(prev.map(key));
  const add = inc.filter((e) => !seen.has(key(e)));
  if (!add.length) return prev;
  const next = [...prev, ...add];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/**
 * 增量事件合并（Network）：同 id **覆盖**，而不是去重丢弃。
 *
 * 主进程对一条请求会多次推送同一个 id：`responseReceived` 补状态码/响应头、
 * `loadingFinished` 补 postData/响应体、WebSocket 每帧把新帧追加进 `body`、SSE 每个
 * 事件同理。按 id 去重追加（Console 那种语义）会把这些更新全部丢掉 —— 表现就是抽屉
 * 打开后新产生的请求行状态永远停在 `…`、明细永远空白，WebSocket 更是只剩一行 `WS …`
 * （WS 条目的状态码/握手头/全部帧全靠同 id 更新进场）。覆盖时**保持原插入位置**：
 * 行按起始时间排序，不因后续更新而跳动（Chrome 同款）。封顶口径与主进程环形缓冲一致：
 * 超限丢最旧。
 *
 * 每次有数据的 flush 都会重建数组（条目经 IPC structured clone 进来恒是新引用，不存在
 * 「内容没变就不用换」的快速路径）；300ms 节流 + 封顶 100 条，这点拷贝可忽略。
 */
function upsertById<T>(prev: T[], inc: T[], cap: number, key: (e: T) => string | number): T[] {
  const pos = new Map<string | number, number>();
  prev.forEach((e, i) => pos.set(key(e), i));
  const next = [...prev];
  for (const e of inc) {
    const k = key(e);
    const i = pos.get(k);
    if (i === undefined) {
      pos.set(k, next.length);
      next.push(e);
    } else {
      next[i] = e;
    }
  }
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

/** 外发脱敏（**只用于发给 Agent 的报告**）：剥掉 sec-* 与 cookie，authorization 值替换为 •••。 */
function sanitizeHeaders(headers: Record<string, string> | undefined): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(headers ?? {})) {
    const lk = k.toLowerCase();
    if (lk.startsWith('sec-') || lk === 'cookie') continue;
    out.push([k, lk === 'authorization' ? '•••' : v]);
  }
  return out;
}

/** 面板内展示用的头：**不剥 Cookie / sec-*** —— 它们正是排查跨域、登录态问题的关键，
 *  剥掉等于让用户对着「没有 Cookie」发呆（缺陷：ExtraInfo 没订阅时结构性看不到）。
 *  只有 authorization（明文凭据，唯一值即致命）仍然打码。外发路径不受影响：报告走
 *  sanitizeHeaders，见 buildNetworkMessage / networkSection。 */
function displayHeaders(headers: Record<string, string> | undefined): [string, string][] {
  return Object.entries(headers ?? {}).map(([k, v]) => [k, k.toLowerCase() === 'authorization' ? '•••' : v]);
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

/** 生成类似 Chrome DevTools 的紧凑内联对象/数组预览字符串 */
function formatPreview(val: unknown, depth = 0): string {
  if (val === null) return 'null';
  if (val === undefined) return 'undefined';
  if (typeof val === 'string') {
    const s = val.length > 30 ? val.slice(0, 30) + '…' : val;
    return JSON.stringify(s);
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return String(val);
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return '[]';
    if (depth > 0) return `Array(${val.length})`;
    const items: string[] = [];
    let len = 0;
    for (const item of val) {
      if (items.length >= 4 || len > 60) {
        items.push('…');
        break;
      }
      const p = formatPreview(item, depth + 1);
      items.push(p);
      len += p.length;
    }
    return `[${items.join(', ')}]`;
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    if (depth > 1) return '{…}';
    const items: string[] = [];
    let len = 0;
    for (const [k, v] of entries) {
      if (items.length >= 4 || len > 80) {
        items.push('…');
        break;
      }
      const p = formatPreview(v, depth + 1);
      items.push(`${k}: ${p}`);
      len += k.length + p.length;
    }
    return `{${items.join(', ')}}`;
  }
  return String(val);
}

/** 单个 JSON 节点：类似 Chrome DevTools 展示内联 preview 与属性树 */
function JsonNode({
  name,
  value,
  depth,
  nodePath,
  expandedPaths,
  onTogglePath,
}: {
  name?: string;
  value: unknown;
  depth: number;
  nodePath?: string;
  expandedPaths?: ReadonlySet<string>;
  onTogglePath?: (path: string, nextOpen: boolean) => void;
}): JSX.Element {
  const persistedOpen =
    nodePath && expandedPaths
      ? depth < 1
        ? !expandedPaths.has(`!${nodePath}`)
        : expandedPaths.has(nodePath)
      : depth < 1;
  const [open, setOpen] = useState(persistedOpen);
  useEffect(() => {
    setOpen(persistedOpen);
  }, [persistedOpen]);
  const isObj = value !== null && typeof value === 'object' && !Array.isArray(value);
  const isArr = Array.isArray(value);
  if (isObj || isArr) {
    const entries = isArr
      ? (value as unknown[]).map((v, i) => [String(i), v] as const)
      : Object.entries(value as Record<string, unknown>);
    const isEmpty = entries.length === 0;
    const preview = formatPreview(value);
    return (
      <div>
        <button
          className="inline-flex items-center gap-1 rounded px-0.5 text-left font-mono text-[11px] leading-5 text-ink-soft transition hover:bg-bg-hover"
          onClick={() => {
            if (isEmpty) return;
            const next = !open;
            setOpen(next);
            if (nodePath && onTogglePath) onTogglePath(nodePath, next);
          }}
        >
          {!isEmpty && (open ? (
            <ChevronDown size={10} className="shrink-0 text-ink-faint" />
          ) : (
            <ChevronRight size={10} className="shrink-0 text-ink-faint" />
          ))}
          {name !== undefined && <span className="text-ink-soft">{name}: </span>}
          <span className="text-ink-faint">{preview}</span>
        </button>
        {open && !isEmpty && (
          <div className="ml-3 border-l border-line/60 pl-2">
            {entries.map(([k, v]) => (
              <JsonNode
                key={k}
                name={k}
                value={v}
                depth={depth + 1}
                nodePath={nodePath ? `${nodePath}.${k}` : undefined}
                expandedPaths={expandedPaths}
                onTogglePath={onTogglePath}
              />
            ))}
          </div>
        )}
      </div>
    );
  }
  const text = value === null
    ? 'null'
    : typeof value === 'string'
      ? `"${value}"`
      : String(value);
  const color = value === null
    ? 'text-ink-faint'
    : typeof value === 'string'
      ? 'text-ok'
      : typeof value === 'number'
        ? 'text-info'
        : typeof value === 'boolean'
          ? 'text-warn'
          : 'text-ink-soft';
  return (
    <div className="inline-flex items-center gap-1 font-mono text-[11px] leading-5">
      <span className="w-2.5 shrink-0" />
      {name !== undefined && <span className="text-ink-soft">{name}: </span>}
      <span className={color}>{text}</span>
    </div>
  );
}

/** JSON 正文渲染：合法 JSON 用可展开树；非 JSON 退回 pre 原文。 */
function JsonBody({
  text,
  scopePath,
  expandedPaths,
  onTogglePath,
}: {
  text: string;
  scopePath?: string;
  expandedPaths?: ReadonlySet<string>;
  onTogglePath?: (path: string, nextOpen: boolean) => void;
}): JSX.Element {
  try {
    return (
      <JsonNode
        value={JSON.parse(text)}
        depth={0}
        nodePath={scopePath}
        expandedPaths={expandedPaths}
        onTogglePath={onTogglePath}
      />
    );
  } catch {
    return <pre className="whitespace-pre-wrap break-all text-ink-soft">{text}</pre>;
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

/** Storage 段：key → value 对象 JSON fence（与单发 storage 同构）。 */
function storageSection(rows: [string, string][]): string[] {
  const obj: Record<string, unknown> = {};
  for (const [k, v] of rows) {
    try {
      obj[k] = JSON.parse(v);
    } catch {
      obj[k] = v;
    }
  }
  return ['## Storage', '```json', JSON.stringify(obj, null, 2), '```'];
}

/** Console / Network / Storage 任意组合合并报告（跨 tab 勾选一起发送）。 */
function buildMixedMessage(
  consoleRows: WebConsoleEntry[],
  networkRows: WebNetworkEntry[],
  storageRows: [string, string][],
  page: { title: string; url: string },
): string {
  const counts = [
    consoleRows.length ? `console ${consoleRows.length}` : '',
    networkRows.length ? `network ${networkRows.length}` : '',
    storageRows.length ? `storage ${storageRows.length}` : '',
  ].filter(Boolean).join(' + ');
  const L: string[] = [`Browser debug data — ${counts} — investigate`, '', pageLine(page)];
  if (consoleRows.length) L.push('', '## Console', ...consoleSection(consoleRows));
  if (networkRows.length) L.push('', '## Network', ...networkSection(networkRows));
  if (storageRows.length) L.push('', ...storageSection(storageRows));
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

/**
 * 网络行「接口名」（对标 Chrome Network 列表 Name 列的心智）：剥掉 `scheme://host:port`
 * 只留 path + query —— 同一页面里绝大多数请求同源，host 每行重复纯噪音，去掉后真正
 * 有区别的接口路径才排得下；跨域请求（CDN / 第三方接口）额外给一段暗色 host 前缀防混淆。
 * 请求协议只认 http(s) 与 ws(s)（后者同样进网络列表），其余（about: / data: / blob: /
 * file: / chrome-extension:）与解析失败原样返回；根路径回落 host，对齐 Chrome 对文档请求
 * 的命名。完整 URL 不丢：悬停 Tip 仍是它，详情页顶栏与发 agent 的报告也照旧用全量。
 */
function netRowLabel(raw: string, pageUrl: string): { host: string; name: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { host: '', name: raw };
  }
  const scheme = u.protocol;
  const ws = scheme === 'ws:' || scheme === 'wss:';
  if (scheme !== 'http:' && scheme !== 'https:' && !ws) return { host: '', name: raw };
  let page: URL | null = null;
  try {
    page = new URL(pageUrl);
  } catch {
    page = null;
  }
  // 页面 origin 未知（刚打开主进程还没推状态、或 opaque origin 的 about:blank / file: 页）
  // 时按同源处理，免得整列都挂上 host 前缀 —— 此时无法判定同源，宁可少前缀也不误剥。
  const pageRef = page && page.origin !== 'null' ? { origin: page.origin, host: page.host } : null;
  // 跨域：http(s) 比 origin（含协议与端口）；ws(s) 的 `URL.origin` 恒为 'null'，只能比 host。
  const cross = !!pageRef && (ws ? u.host !== pageRef.host : u.origin !== pageRef.origin);
  return {
    host: cross ? u.host : '',
    name: u.pathname === '/' && !u.search ? u.host : `${u.pathname}${u.search}`,
  };
}

/** 当前页面归属（title/url）；发送时刻现取，避免拾取期间导航后用到旧值。 */
function currentPage(sessionId: string): { title: string; url: string } {
  const v = useChatStore.getState().webViews[sessionId];
  return { title: v?.title ?? '', url: v?.url ?? '' };
}

export default function WebDebugDrawer({ sessionId }: { sessionId: string }): JSX.Element {
  const t = useT();
  const webView = useChatStore((s) => s.webViews[sessionId]);
  // console/network/storage 对外站同样采集、可发送（发送前过脱敏确认闸）。
  const ownership = webView?.ownership;
  // 切 tab 时重初始化（debugWatch 主进程已跟随新活动 tab，这里重拉快照换数据源）。
  const activeTabId = webView?.activeTabId;
  // 页面 URL：网络行拿它比对请求 origin，只给跨域请求挂 host 前缀。
  const pageUrl = webView?.url ?? '';
  const { epoch, tabId } = resolveWebTabKey(webView);
  const initialDbg = peekWebTabMemory(sessionId, epoch, tabId)?.debugDrawer;

  const [tab, setTabState] = useState<DbgTab>(() => initialDbg?.subTab ?? 'console');
  const [search, setSearchState] = useState(() => initialDbg?.consoleFilter.search ?? '');
  const [level, setLevelState] = useState<LevelFilter>(() => initialDbg?.consoleFilter.level ?? 'all');
  // 网络类型多选：空集 = 不筛（等价 Chrome 的 All）；UI 偏好中心记忆。
  const [types, setTypes] = useState<Set<NetBucket>>(() => new Set(readUiPreference('webDebugTypes')));
  const [onlyFailed, setOnlyFailedState] = useState(() => initialDbg?.netFilter.onlyFailed ?? false);
  /** 隐藏 CORS 预检（默认关：预检是真事务，默认藏起来会丢诊断信息）。 */
  const [hidePreflight, setHidePreflight] = useState<boolean>(() => readUiPreference('webDebugHidePreflight'));
  // 网络开关（仅失败 / 隐藏 CORS 预检）在宽抽屉直接平铺于第二行；窄抽屉收进左锚定「更多」浮层，
  // 避免第二行拥挤折行或挤占列表高度。
  const [moreOpen, setMoreOpen] = useState(false);
  /** 浮层位置/尺寸：开菜单时按触发按钮与抽屉实时矩形量一次，左缘贴齐触发钮、不越出抽屉。 */
  const [menuBox, setMenuBox] = useState({ width: 200, maxHeight: 200, top: 32, left: 8 });
  // 抽屉窄态：发送/清空按钮收紧，网络筛选开关收进左锚定浮层，给 400px 级右栏留足空间。
  const [narrow, setNarrow] = useState(false);
  const headRowRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const detailScrollRef = useRef<HTMLDivElement>(null);
  const [consoleEntries, setConsoleEntries] = useState<WebConsoleEntry[]>([]);
  const [networkEntries, setNetworkEntries] = useState<WebNetworkEntry[]>([]);
  const [storageEntries, setStorageEntries] = useState<[string, string][] | null>(null);
  const [selected, setSelectedState] = useState<Set<string>>(() => new Set(initialDbg?.selectedKeys ?? []));
  // 发送前提示词：勾选 console/network 后点发送先开这个小输入框，确认后把提示词放报告前。
  const [composeOpen, setComposeOpenState] = useState(() => initialDbg?.composeOpen ?? false);
  const [composeFocusNonce, setComposeFocusNonce] = useState(0);
  const composeInputRef = useRef<HTMLTextAreaElement>(null);
  const [promptDraft, setPromptDraftState] = useState(() => initialDbg?.promptDraft ?? '');
  // 普通报告发送防重入闩 + 代次令牌（覆盖 gateWebSend 与 deliverOrQueuePrompt 异步窗口）。
  const [composeSending, setComposeSending] = useState(false);
  const composeSendingRef = useRef(false);
  const sendGenRef = useRef(0);
  const currentKeyRef = useRef(`${sessionId}\0${epoch}\0${tabId}`);
  currentKeyRef.current = `${sessionId}\0${epoch}\0${tabId}`;
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  const composePasteOwner = useMemo(
    () => ({
      sessionId,
      epoch,
      tabId,
      surface: 'debug-compose' as const,
      getPaths: () => peekWebTabMemory(sessionId, epoch, tabId)?.debugDrawer.composePastedImagePaths ?? [],
      setPaths: (next: string[]) => {
        const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
        if (tm) tm.debugDrawer.composePastedImagePaths = next;
      },
    }),
    [sessionId, epoch, tabId],
  );
  // 提示词发送框的粘贴图托盘：图随消息附件发送。
  const composePaste = usePasteImages({ owner: composePasteOwner });
  // F12 风格网络详情：点击请求行后，列表区切换为该请求的 Headers/Payload/Response。
  const [netDetailId, setNetDetailIdState] = useState<string | null>(() => initialDbg?.netDetailId ?? null);
  const [netDetailTab, setNetDetailTabState] = useState<'headers' | 'payload' | 'response' | 'stream'>(
    () => initialDbg?.netDetailTab ?? 'headers',
  );
  const [jsonExpandedPaths, setJsonExpandedPaths] = useState<Set<string>>(
    () => new Set(initialDbg?.jsonExpandedPaths ?? []),
  );
  // F12 preserve log：默认只保留当前页（主帧导航清空），勾选后保留到 tab 生命周期。
  const [preserve, setPreserve] = useState<boolean>(() => readUiPreference('webDebugPreserve'));

  const setTab = useCallback((next: DbgTab): void => {
    setTabState(next);
    const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
    if (tm) tm.debugDrawer.subTab = next;
  }, [sessionId, epoch, tabId]);

  const setSearch = useCallback((next: string): void => {
    setSearchState(next);
    const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
    if (tm) tm.debugDrawer.consoleFilter.search = next;
  }, [sessionId, epoch, tabId]);

  const setLevel = useCallback((next: LevelFilter): void => {
    setLevelState(next);
    const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
    if (tm) tm.debugDrawer.consoleFilter.level = next;
  }, [sessionId, epoch, tabId]);

  const setOnlyFailed = useCallback((updater: boolean | ((v: boolean) => boolean)): void => {
    setOnlyFailedState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
      if (tm) tm.debugDrawer.netFilter.onlyFailed = next;
      return next;
    });
  }, [sessionId, epoch, tabId]);

  const setSelected = useCallback((updater: Set<string> | ((prev: Set<string>) => Set<string>)): void => {
    setSelectedState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
      if (tm) tm.debugDrawer.selectedKeys = [...next];
      return next;
    });
  }, [sessionId, epoch, tabId]);

  const setComposeOpen = useCallback((next: boolean): void => {
    setComposeOpenState(next);
    const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
    if (tm) tm.debugDrawer.composeOpen = next;
  }, [sessionId, epoch, tabId]);

  const setPromptDraft = useCallback((next: string): void => {
    setPromptDraftState(next);
    const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
    if (tm) tm.debugDrawer.promptDraft = next;
  }, [sessionId, epoch, tabId]);

  const setNetDetailId = useCallback((next: string | null): void => {
    setNetDetailIdState(next);
    const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
    if (tm) tm.debugDrawer.netDetailId = next;
  }, [sessionId, epoch, tabId]);

  const setNetDetailTab = useCallback((next: 'headers' | 'payload' | 'response' | 'stream'): void => {
    setNetDetailTabState(next);
    const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
    if (tm) tm.debugDrawer.netDetailTab = next;
  }, [sessionId, epoch, tabId]);

  const handleToggleJsonPath = useCallback((nodePath: string, nextOpen: boolean): void => {
    setJsonExpandedPaths((prev) => {
      const next = new Set(prev);
      const segments = nodePath.split('.').length - 1;
      if (segments < 1) {
        if (nextOpen) next.delete(`!${nodePath}`);
        else next.add(`!${nodePath}`);
      } else {
        if (nextOpen) next.add(nodePath);
        else next.delete(nodePath);
      }
      const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
      if (tm) tm.debugDrawer.jsonExpandedPaths = [...next];
      return next;
    });
  }, [sessionId, epoch, tabId]);

  // 切会话 / 切 (epoch, tabId) 时从 Tier A 恢复完整抽屉状态，避免旧 tab 状态串入新 tab。
  const mountedKeyRef = useRef(`${sessionId}\0${epoch}\0${tabId}`);
  useLayoutEffect(() => {
    const nextKey = `${sessionId}\0${epoch}\0${tabId}`;
    if (mountedKeyRef.current === nextKey) return;
    mountedKeyRef.current = nextKey;
    const dbg = peekWebTabMemory(sessionId, epoch, tabId)?.debugDrawer;
    setTabState(dbg?.subTab ?? 'console');
    setSearchState(dbg?.consoleFilter.search ?? '');
    setLevelState(dbg?.consoleFilter.level ?? 'all');
    setOnlyFailedState(dbg?.netFilter.onlyFailed ?? false);
    setSelectedState(new Set(dbg?.selectedKeys ?? []));
    setComposeOpenState(dbg?.composeOpen ?? false);
    setComposeFocusNonce(0);
    setPromptDraftState(dbg?.promptDraft ?? '');
    setNetDetailIdState(dbg?.netDetailId ?? null);
    setNetDetailTabState(dbg?.netDetailTab ?? 'headers');
    setJsonExpandedPaths(new Set(dbg?.jsonExpandedPaths ?? []));
    setStorageEntries(null);
  }, [sessionId, epoch, tabId]);
  // 调试抽屉高度：顶部边条可上下拖动，偏好中心记忆 + 可用高上界夹紧（「所见即所拖」）。
  const { renderHeight, dragHandleProps } = useResizableDrawerHeight({
    rootRef,
    preferenceId: 'webDebugDrawerHeight',
    defaultHeight: DRAWER_H_DEF,
    minHeight: 180,
    maxHeight: 600,
    maxViewportRatio: 0.7,
  });

  // 抽屉窄态跟踪（< NARROW_ROW_PX 时收紧按钮与网络高级筛选）。
  useEffect(() => {
    const el = headRowRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const update = (): void => setNarrow(el.clientWidth < NARROW_ROW_PX);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 浮层菜单位置/尺寸：按触发钮实际位置紧贴其下方左对齐弹出，并夹在抽屉矩形内（不碰网页区）。
  useLayoutEffect(() => {
    if (!moreOpen) return;
    const rootRect = rootRef.current?.getBoundingClientRect();
    if (!rootRect) return;
    const headRect = headRowRef.current?.getBoundingClientRect();
    const btnRect = moreBtnRef.current?.getBoundingClientRect();
    const width = Math.max(168, Math.min(220, Math.round(rootRect.width) - 16));
    const anchorBottom = btnRect && btnRect.height > 0 ? btnRect.bottom - rootRect.top : (headRect ? headRect.height : 32);
    const top = Math.max(4, Math.round(anchorBottom + 4));
    const rawLeft = btnRect ? Math.round(btnRect.left - rootRect.left) : 8;
    const left = Math.max(8, Math.min(rawLeft, Math.max(8, Math.round(rootRect.width) - width - 8)));
    setMenuBox({
      width,
      maxHeight: Math.max(96, Math.round(rootRect.height) - top - 8),
      top,
      left,
    });
  }, [moreOpen, narrow, tab]);

  // 切换会话或卸载时失效在途发送代次，避免异步回包误关新会话弹窗或清空新选择。
  useEffect(() => {
    sendGenRef.current += 1;
    composeSendingRef.current = false;
    setComposeSending(false);
    return () => {
      sendGenRef.current += 1;
      composeSendingRef.current = false;
    };
  }, [sessionId, epoch, tabId]);

  // 回到宽屏或离开网络 tab 时收起窄屏浮层，避免残留开启态。
  useEffect(() => {
    if ((!narrow || tab !== 'network') && moreOpen) setMoreOpen(false);
  }, [narrow, tab, moreOpen]);

  // 「更多」菜单 Esc 关闭。菜单是抽屉内的浮层（不占列表高度）：发送提示词弹窗开着时
  // 不接管 Esc —— 否则 Esc 会关掉弹窗底下那一层、而弹窗本身毫无反应。
  useEscClose(moreOpen && narrow && tab === 'network' && !composeOpen, () => setMoreOpen(false));
  // 浮层进出场（pop-in / pop-out + overlay 淡入淡出），与全应用浮层同一动效口径。
  const { menuOpen, leaving } = useMenuAnimation(moreOpen && narrow && tab === 'network');

  /** 类型 chip 开关：取反写入并落记忆；清空 = 回到「全部」。 */
  const toggleType = useCallback((b: NetBucket): void => {
    setTypes((prev) => {
      const next = new Set(prev);
      if (next.has(b)) next.delete(b);
      else next.add(b);
      writeUiPreference('webDebugTypes', [...next]);
      return next;
    });
  }, []);
  const clearTypes = useCallback((): void => {
    writeUiPreference('webDebugTypes', []);
    setTypes(new Set());
  }, []);

  // 打开：提升采集 + 全量快照初始化 + 订阅增量（按 sessionId 过滤）；关闭：退订并还原采集。
  useEffect(() => {
    let alive = true;
    const targetSession = sessionId;
    const targetEpoch = epoch;
    const targetTabId = tabId;
    const targetKey = `${targetSession}\0${targetEpoch}\0${targetTabId}`;
    const coord = getWebTabCoord(targetSession, targetEpoch, targetTabId);
    const snapGen = coord ? ++coord.debugSnapshotGen : 0;
    void window.cyberslots.webDebugWatch(targetSession, true, preserve).catch(() => undefined);
    void window.cyberslots
      .webDebugSnapshot(targetSession)
      .then((snap) => {
        if (isSessionMemoryDeleted(targetSession)) return;
        if (coord && coord.debugSnapshotGen !== snapGen) return;
        if (!alive || currentKeyRef.current !== targetKey) return;
        setConsoleEntries(snap.console.slice(-CONSOLE_CAP));
        setNetworkEntries(snap.network.slice(-NETWORK_CAP));
      })
      .catch(() => undefined);
    const off = window.cyberslots.onWebDebugEvent((e) => {
      if (e.sessionId !== targetSession || currentKeyRef.current !== targetKey) return;
      if (e.epoch !== undefined && e.epoch > 0 && e.epoch !== targetEpoch) return;
      if (e.tabId !== undefined && e.tabId !== '' && e.tabId !== targetTabId) return;
      if (e.reset) {
        setConsoleEntries([]);
        setNetworkEntries([]);
        return;
      }
      if (e.console.length) setConsoleEntries((prev) => mergeById(prev, e.console, CONSOLE_CAP, (x) => x.id));
      if (e.network.length) setNetworkEntries((prev) => upsertById(prev, e.network, NETWORK_CAP, (x) => x.id));
    });
    return () => {
      alive = false;
      off();
      void window.cyberslots.webDebugWatch(targetSession, false).catch(() => undefined);
    };
  }, [sessionId, activeTabId, epoch, tabId]);

  // Storage：首次切到该 tab 拉取一次；「刷新」按钮重拉。
  const loadStorage = useCallback((): void => {
    const targetSession = sessionId;
    const targetEpoch = epoch;
    const targetTabId = tabId;
    const targetKey = `${targetSession}\0${targetEpoch}\0${targetTabId}`;
    const coord = getWebTabCoord(targetSession, targetEpoch, targetTabId);
    const storageGen = coord ? ++coord.storageSnapshotGen : 0;
    void window.cyberslots
      .webLocalStorage(targetSession)
      .then((r) => {
        if (isSessionMemoryDeleted(targetSession)) return;
        if (coord && coord.storageSnapshotGen !== storageGen) return;
        if (currentKeyRef.current !== targetKey) return;
        setStorageEntries(r?.entries ?? []);
      })
      .catch(() => undefined);
  }, [sessionId, epoch, tabId]);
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

  // Console 各级别条数（全量口，不受关键词或当前级别筛选影响，与网络类型条数一致）。
  const consoleCounts = useMemo<Record<LevelFilter, number>>(() => {
    let error = 0;
    let warn = 0;
    let log = 0;
    for (const e of consoleEntries) {
      if (e.level === 'error') error += 1;
      else if (e.level === 'warn') warn += 1;
      else log += 1;
    }
    return { all: consoleEntries.length, error, warn, log };
  }, [consoleEntries]);

  // Network 过滤：搜索（URL）+ 类型多选（同维度 OR；空集 = 不筛）+ 仅失败。
  const filteredNetwork = useMemo(() => networkEntries.filter((e) => {
    if (q && !e.url.toLowerCase().includes(q)) return false;
    if (!matchesNetBuckets(e, types)) return false;
    if (hidePreflight && isCorsPreflight(e)) return false;
    if (onlyFailed && !isNetFail(e)) return false;
    return true;
  }), [networkEntries, q, types, onlyFailed, hidePreflight]);

  // 网络失败计数：tab 标签角标（网络 3），不受搜索/过滤器影响。
  const netFailCount = useMemo(() => networkEntries.filter(isNetFail).length, [networkEntries]);
  // 各类型条数：chip 右侧灰字，同样不受搜索/筛选影响（否则一筛就全变 0，读不出列表构成）。
  const netBucketCount = useMemo(() => netBucketCounts(networkEntries), [networkEntries]);
  // 点击 network 行后的详情（F12 风格 Headers / Payload / Response）。
  const netDetail = useMemo(
    () => (netDetailId ? networkEntries.find((e) => e.id === netDetailId) ?? null : null),
    [networkEntries, netDetailId],
  );

  // 列表 / 网络详情滚动恢复（Tier A debugDrawer）
  const savedListScroll = peekWebTabMemory(sessionId, epoch, tabId)?.debugDrawer.listScrollTop ?? null;
  const listScroll = useScrollPositionRestore({
    enabled: !(tab === 'network' && !!netDetail),
    restoreKey: `${sessionId}\0${epoch}\0${tabId}\0${tab}`,
    scrollRef: listScrollRef,
    savedPosition: savedListScroll !== null ? { top: savedListScroll } : null,
    defaultPosition: { top: 0 },
    onSave: (pos) => {
      const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
      if (tm) tm.debugDrawer.listScrollTop = pos.top;
    },
  });
  const savedDetailScroll = peekWebTabMemory(sessionId, epoch, tabId)?.debugDrawer.netDetailScrollTop ?? null;
  const detailScroll = useScrollPositionRestore({
    enabled: tab === 'network' && !!netDetail,
    restoreKey: `${sessionId}\0${epoch}\0${tabId}\0${netDetail?.id ?? ''}\0${netDetailTab}`,
    scrollRef: detailScrollRef,
    savedPosition: savedDetailScroll !== null ? { top: savedDetailScroll } : null,
    defaultPosition: { top: 0 },
    onSave: (pos) => {
      const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
      if (tm) tm.debugDrawer.netDetailScrollTop = pos.top;
    },
  });

  // Storage 过滤：搜索（key / value）。
  const filteredStorage = useMemo(
    () => (storageEntries ?? []).filter(([k, v]) => !q || k.toLowerCase().includes(q) || v.toLowerCase().includes(q)),
    [storageEntries, q],
  );

  const togglePreserve = useCallback((next: boolean): void => {
    writeUiPreference('webDebugPreserve', next);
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

  // 当前 tab 过滤后条数（发送按钮的 n）与其中勾选数（> 0 时发所选）。
  const n = tab === 'console' ? filteredConsole.length : tab === 'network' ? filteredNetwork.length : filteredStorage.length;
  // 勾选跨 tab 持久：console/network/storage 均可各自勾选，切 tab 不丢，可合并一起发送。
  const selectedConsole = useMemo(() => consoleEntries.filter((e) => selected.has(`c:${e.id}`)), [consoleEntries, selected]);
  const selectedNetwork = useMemo(() => networkEntries.filter((e) => selected.has(`n:${e.id}`)), [networkEntries, selected]);
  const selectedStorage = useMemo(
    () => (storageEntries ?? []).filter(([k]) => selected.has(`s:${k}`)),
    [storageEntries, selected],
  );
  const selectedAnyCount = selectedConsole.length + selectedNetwork.length + selectedStorage.length;
  const hasCrossSelection = selectedAnyCount > 0;

  // 当前过滤结果的一键全选/取消全选（console/network/storage 都有行选）。
  const filteredKeys = useMemo(() => {
    if (tab === 'console') return filteredConsole.map((e) => `c:${e.id}`);
    if (tab === 'network') return filteredNetwork.map((e) => `n:${e.id}`);
    if (tab === 'storage') return filteredStorage.map(([k]) => `s:${k}`);
    return [];
  }, [tab, filteredConsole, filteredNetwork, filteredStorage]);
  const allFilteredSelected = filteredKeys.length > 0 && filteredKeys.every((k) => selected.has(k));
  const toggleSelectAll = useCallback((): void => {
    setSelected(allFilteredSelected ? new Set() : new Set(filteredKeys));
  }, [allFilteredSelected, filteredKeys]);

  // 仅当用户主动点击「发送」新打开 compose 弹窗时聚焦输入框，切回记忆态时不抢焦点。
  useEffect(() => {
    if (!composeOpen || composeFocusNonce <= 0) return;
    composeInputRef.current?.focus();
  }, [composeOpen, composeFocusNonce]);

  // 点发送先开提示词输入框；确认后才真正组装报告 + 走脱敏闸 + 发送。
  const onSend = useCallback((): void => {
    if (n === 0 && selectedAnyCount === 0) return;
    setPromptDraft('');
    composePaste.clear();
    setComposeOpen(true);
    setComposeFocusNonce((c) => c + 1);
  }, [n, selectedAnyCount, composePaste, setComposeOpen, setPromptDraft]);

  const doSend = useCallback((prompt: string): void => {
    if (composeSendingRef.current) return;
    if (useChatStore.getState().sessions.find((m) => m.id === sessionId)?.archived) {
      showToast({ message: t('inputArchived'), kind: 'error' });
      return;
    }
    const page = currentPage(sessionId);
    // 有任意勾选：优先只发勾选项（console/network/storage 可任意组合成一份报告）；
    // 无勾选：发送当前 tab 的过滤结果（保持原有整体发送语义）。
    const useSelection = hasCrossSelection;
    const consoleRows = useSelection ? selectedConsole : tab === 'console' ? filteredConsole : [];
    const networkRows = useSelection ? selectedNetwork : tab === 'network' ? filteredNetwork : [];
    const storageRows = useSelection ? selectedStorage : tab === 'storage' ? filteredStorage : [];
    const kinds = [
      consoleRows.length ? 'console' : '',
      networkRows.length ? 'network' : '',
      storageRows.length ? 'storage' : '',
    ].filter(Boolean);
    if (!kinds.length) return;
    let text: string;
    let kind: WebDebugCard['kind'];
    let sendCount: number;
    let hits: string[];
    let summary: string[];
    if (kinds.length > 1) {
      text = buildMixedMessage(consoleRows, networkRows, storageRows, page);
      kind = 'mixed';
      sendCount = consoleRows.length + networkRows.length + storageRows.length;
      hits = [...new Set([
        ...scanTextSensitive(consoleRows.map((e) => e.text)),
        ...scanNetworkSensitive(networkRows),
        ...scanStorageSensitive(storageRows),
      ])];
      summary = [...consoleSummary(consoleRows), ...networkSummary(networkRows), ...storageSummary(storageRows)].slice(0, 3);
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
    } else {
      text = buildStorageMessage(storageRows, page);
      kind = 'storage';
      sendCount = storageRows.length;
      hits = scanStorageSensitive(storageRows);
      summary = storageSummary(storageRows);
    }
    const finalText = prompt.trim() ? `${prompt.trim()}\n\n${text}` : text;
    const card: WebDebugCard = {
      kind,
      prompt: prompt.trim() || undefined,
      url: page.url,
      n: sendCount,
      summary,
    };
    composeSendingRef.current = true;
    setComposeSending(true);
    const targetSession = sessionId;
    const targetEpoch = epoch;
    const targetTabId = tabId;
    const targetKey = `${targetSession}\0${targetEpoch}\0${targetTabId}`;
    const coord = getWebTabCoord(targetSession, targetEpoch, targetTabId);
    const sendTabGen = coord ? ++coord.debugSendGen : 0;
    const gen = ++sendGenRef.current;
    void (async () => {
      try {
        const ok = await gateWebSend({
          kind,
          n: sendCount,
          url: page.url,
          ownership: ownership ?? 'local',
          confirmEnabled: useChatStore.getState().settings?.browser.envAnnotateConfirm !== false,
          hits,
        });
        if (isSessionMemoryDeleted(targetSession)) return;
        if (coord && coord.debugSendGen !== sendTabGen) return;
        if (!ok || sendGenRef.current !== gen || currentKeyRef.current !== targetKey) return; // 取消或已失效：勾选保留，方便用户删改后再发
        // 粘贴图随报告一起作为附件（托盘可见才发送，不做隐式夹带）
        const attachments = composePaste.paths.length ? composePaste.paths : undefined;
        const outcome = await useChatStore.getState().deliverOrQueuePrompt(targetSession, {
          text: finalText,
          attachments,
          webDebugCard: card,
        });
        if (isSessionMemoryDeleted(targetSession)) return;
        if (coord && coord.debugSendGen !== sendTabGen) return;
        if (outcome !== 'sent' && outcome !== 'queued') return;
        bumpWebTabPasteEpoch(targetSession, targetEpoch, targetTabId);
        const tm = peekWebTabMemory(targetSession, targetEpoch, targetTabId);
        if (tm) {
          tm.debugDrawer.composeOpen = false;
          tm.debugDrawer.promptDraft = '';
          tm.debugDrawer.composePastedImagePaths = [];
          tm.debugDrawer.selectedKeys = [];
        }
        if (sendGenRef.current === gen && currentKeyRef.current === targetKey) {
          composePaste.clear();
          setSelected(new Set());
          setComposeOpen(false);
          setPromptDraft('');
        }
      } finally {
        if (sendGenRef.current === gen && sessionRef.current === targetSession) {
          composeSendingRef.current = false;
          setComposeSending(false);
        }
      }
    })();
  }, [hasCrossSelection, selectedConsole, selectedNetwork, selectedStorage, tab, filteredConsole, filteredNetwork, filteredStorage, sessionId, epoch, tabId, ownership, composePaste, setComposeOpen, setPromptDraft, setSelected, t]);

  const onComposeKeyDown = useSendKeyHandler<HTMLTextAreaElement>({
    mode: 'ctrl-enter',
    onSend: () => {
      if (!composeSendingRef.current) doSend(promptDraft);
    },
  });

  const toggleHidePreflight = useCallback((next: boolean): void => {
    writeUiPreference('webDebugHidePreflight', next);
    setHidePreflight(next);
  }, []);

  const netToggleItems = [
    {
      id: 'onlyFailed',
      label: t('dbgOnlyFailed'),
      checked: onlyFailed,
      onToggle: () => setOnlyFailed((v) => !v),
    },
    {
      id: 'hidePreflight',
      label: t('dbgHidePreflight'),
      checked: hidePreflight,
      onToggle: () => toggleHidePreflight(!hidePreflight),
    },
  ];

  // 「保留日志 / 全选」复选组：统一置于第二行右侧，与左侧当前 tab 筛选同排对齐（存储 tab 不展示「保留日志」）。
  const preserveToggle = (
    <Tip content={t('dbgPreserveHint')}>
      <DbgCheckbox checked={preserve} label={t('dbgPreserve')} onClick={() => togglePreserve(!preserve)} />
    </Tip>
  );
  const selectAllToggle = (
    <DbgCheckbox checked={allFilteredSelected} label={t('dbgSelectAll')} onClick={toggleSelectAll} />
  );

  return (
    <div ref={rootRef} className="relative flex shrink-0 flex-col border-t border-line" style={{ height: renderHeight }}>
      {/* 顶部拖动条：调整抽屉高度（Chrome DevTools drawer 同款交互） */}
      <div
        className="absolute -top-1 left-0 right-0 z-20 h-2 cursor-ns-resize"
        title={t('dbgResizeHint')}
        {...dragHandleProps}
      />
      {/* 头部两行：第一行全局主控（Tab / 清空 / 关键词过滤 / 发送）；第二行当前 tab 筛选 + 保留日志/全选。 */}
      <div ref={headRowRef} className="shrink-0 border-b border-line px-2 py-1">
        <div className="flex items-center gap-1">
          {TABS.map((tb) => (
            <button
              key={tb.id}
              type="button"
              className={`inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] transition ${tab === tb.id ? 'bg-accent/15 text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'}`}
              onClick={() => {
                setTab(tb.id);
                setMoreOpen(false);
              }}
            >
              {t(tb.labelKey)}
              {/* 网络 tab 带失败计数（如「网络 3」；与「仅失败」过滤同一判定口径） */}
              {tb.id === 'network' && netFailCount > 0 && (
                <span className="ml-0.5 font-medium text-err">{netFailCount}</span>
              )}
            </button>
          ))}
          <Tip content={t('dbgClearHint')}>
            <button
              type="button"
              className={`flex h-5 shrink-0 items-center justify-center gap-1 rounded-md text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-err disabled:opacity-40 ${
                narrow ? 'w-5' : 'px-1.5'
              }`}
              disabled={!hasDebugData}
              onClick={clearDebug}
            >
              <Ban size={12} />
              {!narrow && <span>{t('dbgClear')}</span>}
            </button>
          </Tip>
          <div className="flex h-5 min-w-0 flex-1 items-center gap-1 rounded-md border border-line bg-bg px-1.5 focus-within:border-accent">
            <Search size={12} className="shrink-0 text-ink-faint" />
            <input
              value={search}
              placeholder={t('dbgSearch')}
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent text-[11px] text-ink outline-none placeholder:text-ink-faint"
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="flex h-5 shrink-0 items-center gap-1 rounded-md bg-accent px-2 text-[11px] font-medium text-white transition hover:opacity-90 disabled:opacity-40"
            disabled={n === 0 && selectedAnyCount === 0}
            onClick={onSend}
          >
            {/* 窄抽屉只留数字；宽抽屉给完整「发送全部（n）」。 */}
            {narrow
              ? <span className="font-mono text-[10px]">{selectedAnyCount > 0 ? selectedAnyCount : n}</span>
              : selectedAnyCount > 0 ? t('dbgSendSelected', { n: selectedAnyCount }) : t('dbgSendAll', { n })}
            <Send size={11} />
          </button>
        </div>
        <div className="mt-1 flex items-center gap-1">
          {tab === 'console' && (
            <FadeScroll
              axis="x"
              from="panel"
              className="min-w-0 flex-1"
              scrollClassName="no-scrollbar flex items-center gap-1 whitespace-nowrap"
            >
              {LEVEL_FILTERS.map((lv) => {
                const on = level === lv.id;
                const count = consoleCounts[lv.id];
                const empty = count === 0;
                const countTone = on
                  ? 'text-accent/70'
                  : lv.id === 'error' && count > 0
                    ? 'font-medium text-err'
                    : lv.id === 'warn' && count > 0
                      ? 'font-medium text-warn'
                      : 'text-ink-faint';
                return (
                  <button
                    key={lv.id}
                    type="button"
                    aria-pressed={on}
                    className={`inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] transition ${
                      on ? 'bg-accent/15 text-accent' : empty ? 'text-ink-faint hover:bg-bg-hover' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
                    }`}
                    onClick={() => setLevel(lv.id)}
                  >
                    {t(lv.labelKey)}
                    <span className={`ml-1 font-mono text-[10px] ${countTone}`}>{count}</span>
                  </button>
                );
              })}
            </FadeScroll>
          )}
          {tab === 'storage' && (
            <>
              <Tip content={t('dbgRefresh')}>
                <button
                  type="button"
                  className="flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                  onClick={loadStorage}
                >
                  <RotateCw size={12} />
                  <span>{t('dbgRefresh')}</span>
                </button>
              </Tip>
              <span className="flex-1" />
            </>
          )}
          {tab === 'network' && (
            <>
              {narrow ? (
                <Tip content={t('dbgMore')}>
                  <button
                    ref={moreBtnRef}
                    type="button"
                    className={`relative flex h-5 w-5 shrink-0 items-center justify-center rounded transition ${moreOpen ? 'bg-bg-hover text-ink' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'}`}
                    aria-expanded={moreOpen}
                    onClick={() => setMoreOpen((v) => !v)}
                  >
                    <MoreHorizontal size={13} />
                    {/* 菜单内有过滤生效（网络列表被静默筛掉）时亮一点提示，免得用户去找不存在的行。 */}
                    {(onlyFailed || hidePreflight) && (
                      <span className="absolute right-0 top-0 h-1 w-1 rounded-full bg-warn" />
                    )}
                  </button>
                </Tip>
              ) : (
                <div className="flex min-w-0 items-center gap-1">
                  {netToggleItems.map((item) => (
                    <DbgCheckbox
                      key={item.id}
                      checked={item.checked}
                      label={item.label}
                      onClick={item.onToggle}
                    />
                  ))}
                </div>
              )}
              <span className="flex-1" />
            </>
          )}
          <div className="flex shrink-0 items-center gap-1">
            {tab !== 'storage' && preserveToggle}
            {selectAllToggle}
          </div>
        </div>
      </div>

      {/* 网络类型行（Chrome 同款类型筛选，独占一行：横向是唯一的稀缺轴，纵向不稀缺）：
          多选 = 同维度 OR，空集 = 全部；右侧灰字是该类型条数（不受筛选影响）。
          溢出横滚 + 两端渐隐（FadeScroll，非 mask-image —— mask 会丢小字号 ClearType）。 */}
      {tab === 'network' && (
        <FadeScroll
          axis="x"
          from="panel"
          className="shrink-0 border-b border-line"
          scrollClassName="no-scrollbar flex items-center gap-1 whitespace-nowrap px-2 py-1"
        >
          <button
            type="button"
            className={`inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] transition ${types.size === 0 ? 'bg-accent/15 text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'}`}
            onClick={clearTypes}
          >
            {t('dbgTypeAll')}
          </button>
          {NET_BUCKETS.map((b) => {
            const on = types.has(b);
            const empty = netBucketCount[b] === 0;
            return (
              <button
                key={b}
                type="button"
                aria-pressed={on}
                className={`inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] transition ${
                  on ? 'bg-accent/15 text-accent' : empty ? 'text-ink-faint hover:bg-bg-hover' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
                }`}
                onClick={() => toggleType(b)}
              >
                {t(BUCKET_I18N[b])}
                <span className={`ml-1 font-mono text-[10px] ${on ? 'text-accent/70' : 'text-ink-faint'}`}>{netBucketCount[b]}</span>
              </button>
            );
          })}
        </FadeScroll>
      )}

      {/* 「更多」浮层菜单（仅窄抽屉网络 tab 出现）：左缘锚定触发按钮，紧贴其下方弹出。
          菜单恒定留在抽屉矩形内部，既不越过原生 WebContentsView，也不占列表可视高度。 */}
      {menuOpen && tab === 'network' && narrow && (
        <>
          {/* 抽屉内点击关闭（不覆盖网页区：那里的点击归原生 view，菜单在那里本就点不到） */}
          <div
            className={`absolute inset-0 z-20 ${leaving ? 'overlay-out' : 'overlay-in'}`}
            onClick={() => setMoreOpen(false)}
          />
          <div
            className={`absolute z-30 flex flex-col overflow-hidden rounded-xl border border-line/70 bg-bg-input p-1 shadow-xl ${
              leaving ? 'pop-out pointer-events-none' : 'pop-in'
            }`}
            style={{ left: menuBox.left, top: menuBox.top, width: menuBox.width, maxHeight: menuBox.maxHeight }}
          >
            <div className="min-h-0 flex-1 overflow-y-auto">
              {netToggleItems.map((item) => (
                <DbgCheckbox
                  key={item.id}
                  checked={item.checked}
                  label={item.label}
                  onClick={item.onToggle}
                  menuItem
                />
              ))}
            </div>
          </div>
        </>
      )}

      {/* 发送前提示词输入框（勾选 console/network 后点发送触发） */}
      {composeOpen && (
        <div className="absolute inset-0 z-20 flex items-center justify-center modal-backdrop p-2">
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-full w-[min(520px,calc(100%-24px))] flex-col gap-2 overflow-hidden rounded-xl border border-line bg-bg p-3 shadow-2xl"
          >
            <div className="shrink-0 text-[12.5px] font-semibold text-ink">{t('dbgPromptTitle')}</div>
            <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pr-0.5">
              <textarea
                ref={composeInputRef}
                value={promptDraft}
                placeholder={t('dbgPromptPlaceholder')}
                onChange={(e) => setPromptDraft(e.target.value)}
                onPaste={composePaste.paste}
                onKeyDown={onComposeKeyDown}
                className="h-16 min-h-[48px] shrink-0 resize-none rounded-lg border border-line bg-bg-input px-2.5 py-2 text-ui text-ink outline-none focus:border-accent"
              />
              <PastedImageTray images={composePaste.images} onRemove={composePaste.remove} className="shrink-0" />
            </div>
            <div className="flex shrink-0 justify-end gap-2 pt-0.5">
              <button
                onClick={() => {
                  sendGenRef.current += 1;
                  composeSendingRef.current = false;
                  setComposeSending(false);
                  const coord = getWebTabCoord(sessionId, epoch, tabId);
                  if (coord) coord.debugSendGen += 1;
                  composePaste.clear();
                  setPromptDraft('');
                  setComposeOpen(false);
                }}
                className="rounded-lg border border-line px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
              >
                {t('cancel')}
              </button>
              <button
                disabled={composeSending || composePaste.saving}
                onClick={() => doSend(promptDraft)}
                className="rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
              >
                {t('dbgPromptSend')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 内容区（抽屉内唯一滚动容器） */}
      <div ref={listScrollRef} onScroll={() => listScroll.onScroll()} className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'network' && netDetail ? (
          <div className="flex h-full flex-col">
            <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-2 py-1">
              <button
                className="flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] leading-5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                onClick={() => setNetDetailId(null)}
              >
                <ChevronLeft size={12} className="shrink-0" />
                <span className="leading-5">{t('dbgBack')}</span>
              </button>
              <Tip content={netDetail.url} onlyOverflow>
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-5 text-ink-soft">
                  {netDetail.method} {netDetail.url}
                </span>
              </Tip>
              <span className={`shrink-0 font-mono text-[11px] leading-5 ${statusClass(netDetail)}`}>
                {netDetail.error ? 'ERR' : (netDetail.status ?? '…')}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-0.5">
              {(netDetail.type === 'WebSocket' || netDetail.type === 'EventSource'
                ? (['headers', 'stream'] as const)
                : (['headers', 'payload', 'response'] as const)
              ).map((k) => (
                <button
                  key={k}
                  className={`rounded-full px-2 py-0.5 text-[11px] transition ${netDetailTab === k ? 'bg-accent/15 text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'}`}
                  onClick={() => setNetDetailTab(k)}
                >
                  {k === 'headers' ? t('dbgHeaders') : k === 'payload' ? t('dbgPayload') : k === 'stream' ? t('dbgStream') : t('dbgResponse')}
                </button>
              ))}
            </div>
            <div ref={detailScrollRef} onScroll={() => detailScroll.onScroll()} className="min-h-0 flex-1 overflow-y-auto px-3 py-2 font-mono text-[11px] leading-5 text-ink-soft">
              {netDetailTab === 'headers' && (
                <>
                  <div className="mb-1 font-semibold text-ink">{t('dbgReqHeaders')}</div>
                  {displayHeaders(netDetail.reqHeaders).length === 0 ? (
                    // partial（只采到响应、没采到请求）：明写原因 + **可用/缺失/范围三行清单** ——
                    // 用户真正想知道的是「这一行还剩下什么能用、影响面有多大」，而不是笼统的「无数据」。
                    netDetail.partial ? (
                      <div className="space-y-0.5">
                        <div className="text-warn">{t('dbgReqHeadersMissing')}</div>
                        <div className="text-ink-faint">{t('dbgPartialAvailable')}</div>
                        <div className="text-ink-faint">{t('dbgPartialMissing')}</div>
                        <div className="text-ink-faint">{t('dbgPartialScope')}</div>
                      </div>
                    ) : (
                      <div className="text-ink-faint">{t('dbgNoData')}</div>
                    )
                  ) : (
                    displayHeaders(netDetail.reqHeaders).map(([k, v]) => (
                      <Tip content={`${k}: ${v}`} key={`req:${k}`} onlyOverflow>
                        <div className="truncate">
                          <span className="text-accent">{k}:</span> {v}
                        </div>
                      </Tip>
                    ))
                  )}
                  <div className="mb-1 mt-3 font-semibold text-ink">{t('dbgResHeaders')}</div>
                  {displayHeaders(netDetail.resHeaders).length === 0 ? (
                    <div className="text-ink-faint">{t('dbgNoData')}</div>
                  ) : (
                    displayHeaders(netDetail.resHeaders).map(([k, v]) => (
                      <Tip content={`${k}: ${v}`} key={`res:${k}`} onlyOverflow>
                        <div className="truncate">
                          <span className="text-accent">{k}:</span> {v}
                        </div>
                      </Tip>
                    ))
                  )}
                  {/* 明写脱敏口径：面板里看得见 Cookie 是排查需要，外发报告里不会有 */}
                  <div className="mt-3 text-[10.5px] leading-4 text-ink-faint">{t('dbgHeadersSendNote')}</div>
                </>
              )}
              {netDetailTab === 'payload' && (
                netDetail.postData ? (
                  <JsonBody
                    text={netDetail.postData}
                    scopePath={`${netDetail.id}:payload`}
                    expandedPaths={jsonExpandedPaths}
                    onTogglePath={handleToggleJsonPath}
                  />
                ) : (
                  <div className="text-ink-faint">{t('dbgNoData')}</div>
                )
              )}
              {(netDetailTab === 'response' || netDetailTab === 'stream') && (
                netDetail.body !== undefined ? (
                  <>
                    {netDetail.bodyTruncated && <div className="mb-1 text-warn">{t('dbgTruncated')}</div>}
                    <JsonBody
                      text={netDetail.body}
                      scopePath={`${netDetail.id}:${netDetailTab}`}
                      expandedPaths={jsonExpandedPaths}
                      onTogglePath={handleToggleJsonPath}
                    />
                  </>
                ) : netDetail.bodyTruncated ? (
                  // 正文被缓冲预算丢掉了（条目还在）——明写原因，别显示成「没有响应体」
                  <div className="text-warn">{t('dbgBodyDropped')}</div>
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
                <Tip content={e.text} onlyOverflow><span className={`min-w-0 flex-1 truncate font-mono text-[11px] ${tone.text}`}>{e.text}</span></Tip>
              </label>
            );
          })
        ) : tab === 'network' ? (
          filteredNetwork.map((e) => {
            const key = `n:${e.id}`;
            const label = netRowLabel(e.url, pageUrl);
            return (
              <Fragment key={key}>
              {/* 导航分隔（preserve 开时不清缓冲，没有它两页的请求读不出边界） */}
              {e.navStart && (
                <div className="flex items-center gap-2 px-2 pt-1.5 pb-0.5 text-[10px] leading-3 text-ink-faint">
                  <span className="h-px min-w-2 flex-1 bg-line" />
                  {t('dbgNavDivider')}
                  <span className="h-px min-w-2 flex-1 bg-line" />
                </div>
              )}
              <div className="flex items-center gap-1.5 px-2 py-0.5 transition hover:bg-bg-hover">
                <input
                  type="checkbox"
                  checked={selected.has(key)}
                  onChange={() => toggleSel(key)}
                  onClick={(ev) => ev.stopPropagation()}
                />
                <button
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  onClick={() => {
                    setNetDetailId(e.id);
                    const bucket = netBucketOf(e);
                    setNetDetailTab(bucket === 'ws' || bucket === 'sse' ? 'stream' : 'headers');
                  }}
                >
                  <span className="shrink-0 w-14 text-center rounded bg-bg-input px-1 font-mono text-[10px] leading-4 text-ink-soft">{e.method}</span>
                  <span className={`shrink-0 w-7 font-mono text-[11px] leading-4 ${statusClass(e)}`}>{e.error ? 'ERR' : (e.status ?? '…')}</span>
                  {/* type 列（Chrome 同款）：预检显式标 preflight，子 target 附 ·worker/·iframe ——
                      同一 OPTIONS 出现在两个分类里，靠这一列自解释 */}
                  <span className={`shrink-0 w-[58px] truncate font-mono text-[10px] leading-4 ${isCorsPreflight(e) ? 'text-warn' : 'text-ink-faint'}`}>
                    {netTypeLabel(e)}
                  </span>
                  <Tip content={e.url} onlyOverflow>
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-4 text-ink-soft">
                      {/* 跨域才有 host 前缀（暗色弱化），同源直接是接口路径 */}
                      {label.host && <span className="text-ink-faint">{label.host}</span>}
                      {label.name}
                    </span>
                  </Tip>
                </button>
              </div>
              </Fragment>
            );
          })
        ) : (
          filteredStorage.map(([k, v]) => {
            const key = `s:${k}`;
            return (
              <label key={key} className="flex cursor-pointer items-center gap-2 px-2 py-0.5 transition hover:bg-bg-hover">
                <input type="checkbox" checked={selected.has(key)} onChange={() => toggleSel(key)} />
                <Tip content={k} onlyOverflow><span className="w-2/5 shrink-0 truncate font-mono text-[11px] text-ink">{k}</span></Tip>
                <Tip content={v} onlyOverflow><span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint">
                  {v.length > 200 ? `${v.slice(0, 200)}…` : v}
                </span></Tip>
              </label>
            );
          })
        )}
      </div>
    </div>
  );
}
