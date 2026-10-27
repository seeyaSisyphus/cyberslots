/**
 * WebDebugDrawer — 网页面板底部调试抽屉：Console / 网络 / Storage 三 tab +
 * DOM 拾取，勾选或全量组装成 agent 面向的英文报告（模板风格对齐
 * chatStore buildWebErrorReportMessage），统一走 sendPromptTo 发送。
 *
 * 数据通道：webDebugSnapshot 全量初始化 + onWebDebugEvent 增量合并（console 按 id
 * 去重追加、network 按 id 覆盖，封顶与主进程环形缓冲一致）；打开期间 webDebugWatch(true)
 * 提升采集级别，关闭还原。隐私红线：条目内容只进 agent 消息，不落日志。
 */

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { Ban, Check, ChevronDown, ChevronLeft, ChevronRight, Crosshair, MoreHorizontal, RotateCw, Search, Send } from 'lucide-react';

import type { WebConsoleEntry, WebDomPickResult, WebNetworkEntry } from '@shared/webBrowser';
import type { WebDebugCard } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { gateWebSend, scanNetworkSensitive, scanStorageSensitive, scanTextSensitive } from '../store/webSendGateStore';
import { useT } from '../i18n';
import { useDrawerMaxHeight } from '../hooks/useDrawerMaxHeight';
import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { usePasteImages } from '../hooks/usePasteImages';
import FadeScroll from './FadeScroll';
import { PastedImageTray } from './PastedImageTray';
import { Tip } from './Tip';
import { NET_BUCKETS, isCorsPreflight, matchesNetBuckets, netBucketCounts, netBucketOf, netTypeLabel, type NetBucket } from './webDebugNetFilter';
import { Select } from './Select';

/** 本地缓冲封顶（与主进程环形缓冲一致）。 */
const CONSOLE_CAP = 300;
const NETWORK_CAP = 1000; // 与主进程 NET_LOG_CAP 同口径（正文另有字节预算兜底）
/** 调试抽屉高度（localStorage 记忆；顶部边条可拖动调整）。 */
const DRAWER_H_KEY = 'cs.webDebugDrawerHeight';
const DRAWER_H_MIN = 180;
const DRAWER_H_DEF = 260;
const readDrawerHeight = (): number => {
  const saved = Number(localStorage.getItem(DRAWER_H_KEY));
  if (Number.isFinite(saved) && saved >= DRAWER_H_MIN && saved <= 600) return saved;
  return DRAWER_H_DEF;
};

type DbgTab = 'console' | 'network' | 'storage';
type LevelFilter = 'all' | 'error' | 'warn' | 'log';

const TABS: { id: DbgTab; labelKey: 'dbgConsole' | 'dbgNetwork' | 'dbgStorage' }[] = [
  { id: 'console', labelKey: 'dbgConsole' },
  { id: 'network', labelKey: 'dbgNetwork' },
  { id: 'storage', labelKey: 'dbgStorage' },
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

/** 网络类型多选记忆（与 cs.webDebugPreserve 同款）。 */
const TYPES_KEY = 'cs.webDebugTypes';
/** 「隐藏 CORS 预检」记忆（默认关：预检是真事务，默认藏起来会丢诊断信息）。 */
const HIDE_PREFLIGHT_KEY = 'cs.webDebugHidePreflight';
/** 抽屉窄于该宽度时：发送按钮收成图标+数字，「保留日志/全选」回落第二行，给筛选框留宽度。 */
const NARROW_ROW_PX = 460;

/** 读出记忆的类型选择：只认已知桶（旧版本残留值 / 手改值都不炸）。 */
function readNetTypes(): Set<NetBucket> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(TYPES_KEY) ?? '[]');
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((v): v is NetBucket => typeof v === 'string' && (NET_BUCKETS as readonly string[]).includes(v)));
  } catch {
    return new Set();
  }
}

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
function JsonNode({ name, value, depth }: { name?: string; value: unknown; depth: number }): JSX.Element {
  const [open, setOpen] = useState(depth < 1);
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
          onClick={() => !isEmpty && setOpen((v) => !v)}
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
              <JsonNode key={k} name={k} value={v} depth={depth + 1} />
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
function JsonBody({ text }: { text: string }): JSX.Element {
  try {
    return <JsonNode value={JSON.parse(text)} depth={0} />;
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

/** DOM 拾取报告模板：selector/组件定位/样式摘要 + ```html fence（截断时末尾注明）。
 *  instruction 为用户在设计模式确认卡里填的修改意图；截图经附件一并发送。 */
function buildDomPickMessage(
  res: WebDomPickResult,
  page: { title: string; url: string },
  instruction = '',
  screenshotAttached: boolean | undefined = undefined,
): string {
  const L: string[] = [];
  if (instruction.trim()) L.push(instruction.trim(), '');
  const hasScreenshot = screenshotAttached ?? !!res.screenshotDataUrl;
  L.push(
    hasScreenshot
      ? 'Rendered DOM fragment — use for styling work. A cropped screenshot of the element is attached.'
      : 'Rendered DOM fragment — use for styling work. (No element screenshot available.)',
    '',
  );
  L.push(pageLine(page));
  L.push(`Target: ${res.selector}`);
  if (res.elementText) L.push(`Text: ${res.elementText}`);
  if (res.componentPath) L.push(`Component: ${res.componentPath}`);
  if (res.componentSource) L.push(`Source: ${res.componentSource}`);
  if (res.styleSummary) L.push('', 'Key computed styles:', res.styleSummary);
  L.push('', '```html', res.html, '```');
  if (res.truncated) L.push('(fragment truncated)');
  return L.join('\n');
}

/** data URL → 临时 PNG 附件路径（主进程落盘 userData/pasted）。 */
async function dataUrlToAttachment(dataUrl: string): Promise<string | null> {
  const m = /^data:image\/([a-zA-Z0-9]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!m || !m[1] || !m[2]) return null;
  const ext = (m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()) || 'png';
  const b64 = m[2].replace(/\s/g, '');
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return await window.cyberslots.attachmentSaveTemp(bytes, ext);
  } catch {
    return null;
  }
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
  // console/network/storage 对外站同样采集、可发送（发送前过脱敏确认闸）；
  // 仅 DOM 拾取对外站禁用（注入探针收紧，主进程同样守卫）。
  const ownership = useChatStore((s) => s.webViews[sessionId]?.ownership);
  const external = ownership === 'external';
  // 切 tab 时重初始化（debugWatch 主进程已跟随新活动 tab，这里重拉快照换数据源）。
  const activeTabId = useChatStore((s) => s.webViews[sessionId]?.activeTabId);
  // 页面 URL：网络行拿它比对请求 origin，只给跨域请求挂 host 前缀。
  const pageUrl = useChatStore((s) => s.webViews[sessionId]?.url ?? '');

  const [tab, setTab] = useState<DbgTab>('console');
  const [search, setSearch] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  // 网络类型多选：空集 = 不筛（等价 Chrome 的 All）；localStorage 记忆。
  const [types, setTypes] = useState<Set<NetBucket>>(readNetTypes);
  const [onlyFailed, setOnlyFailed] = useState(false);
  /** 隐藏 CORS 预检（默认关：预检是真事务，默认藏起来会丢诊断信息）。 */
  const [hidePreflight, setHidePreflight] = useState<boolean>(() => localStorage.getItem(HIDE_PREFLIGHT_KEY) === '1');
  // 网络专属低频开关（仅失败 / 隐藏 CORS 预检）收进「更多」**浮层**菜单：
  // 不占列表高度（行内布局行会直接从固定高的抽屉里挖走列表可视区）。
  const [moreOpen, setMoreOpen] = useState(false);
  /** 浮层位置/尺寸：开菜单时按抽屉实时矩形量一次（宽度夹到抽屉内，高度按剩余空间封顶）。 */
  const [menuBox, setMenuBox] = useState({ width: 224, maxHeight: 200, top: 32 });
  // 抽屉窄态：发送按钮收成图标 + 数字，避免 400px 级右面板把动作组挤爆。
  const [narrow, setNarrow] = useState(false);
  const headRowRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [consoleEntries, setConsoleEntries] = useState<WebConsoleEntry[]>([]);
  const [networkEntries, setNetworkEntries] = useState<WebNetworkEntry[]>([]);
  const [storageEntries, setStorageEntries] = useState<[string, string][] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [picking, setPicking] = useState(false);
  /** DOM 拾取确认卡：截图 + DOM/样式摘要预览，确认后才发送。 */
  const [pickResult, setPickResult] = useState<WebDomPickResult | null>(null);
  const [pickDraft, setPickDraft] = useState('');
  const [pickSending, setPickSending] = useState(false);
  // 发送前提示词：勾选 console/network 后点发送先开这个小输入框，确认后把提示词放报告前。
  const [composeOpen, setComposeOpen] = useState(false);
  const [promptDraft, setPromptDraft] = useState('');
  // 两个发送输入框（提示词 / DOM 拾取确认）各自独立的粘贴图托盘：图随消息附件发送。
  const composePaste = usePasteImages();
  const pickPaste = usePasteImages();
  // F12 风格网络详情：点击请求行后，列表区切换为该请求的 Headers/Payload/Response。
  const [netDetailId, setNetDetailId] = useState<string | null>(null);
  const [netDetailTab, setNetDetailTab] = useState<'headers' | 'payload' | 'response' | 'stream'>('headers');
  // F12 preserve log：默认只保留当前页（主帧导航清空），勾选后保留到 tab 生命周期。
  const [preserve, setPreserve] = useState<boolean>(() => localStorage.getItem('cs.webDebugPreserve') === '1');
  // 调试抽屉高度：顶部边条可上下拖动，localStorage 记忆。
  const [drawerHeight, setDrawerHeight] = useState<number>(readDrawerHeight);
  const drawerDrag = useRef<{ startY: number; startH: number } | null>(null);
  const clampDrawerHeight = useCallback((h: number): number => {
    const max = Math.min(600, Math.round(window.innerHeight * 0.7));
    return Math.max(DRAWER_H_MIN, Math.min(max, Math.round(h)));
  }, []);

  // 抽屉窄态跟踪（jsdom 无 ResizeObserver 时保持宽态，测试行为确定）。
  useEffect(() => {
    const el = headRowRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const update = (): void => setNarrow(el.clientWidth < NARROW_ROW_PX);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /**
   * 抽屉高度防溢出：可用高上界 = 面板高 − 固定兄弟行 − 网页区保底（详见 hook 注释，
   * 含真实 Chromium 探针实测的裁剪量）。上界只由**不随抽屉高度变化的量**推导，
   * 否则会与 flex-1 网页面形成自我引用的收缩死循环。
   */
  const maxAvailH = useDrawerMaxHeight(rootRef);
  const renderHeight = maxAvailH === null ? drawerHeight : Math.max(0, Math.min(drawerHeight, maxAvailH));

  // 浮层菜单位置/尺寸：开菜单那一刻按抽屉实时矩形量一次（宽度不超出抽屉，高度按剩余空间封顶）。
  // 两行头部会随字体/语言变化，故 top 不写死，按头部实际高度下移。
  useLayoutEffect(() => {
    if (!moreOpen) return;
    const el = rootRef.current;
    const r = el?.getBoundingClientRect();
    if (!r) return;
    const headH = Math.round(headRowRef.current?.getBoundingClientRect().height ?? 32);
    const top = headH + 4;
    setMenuBox({
      width: Math.max(180, Math.min(240, Math.round(r.width) - 16)),
      maxHeight: Math.max(120, Math.round(r.height) - top - 8),
      top,
    });
  }, [moreOpen]);

  // 「更多」菜单 Esc 关闭。菜单是抽屉内的浮层（不占列表高度）：发送提示词弹窗 / DOM 拾取
  // 确认卡开着时不接管 Esc —— 否则 Esc 会关掉弹窗底下那一层、而弹窗本身毫无反应。
  useEscClose(moreOpen && !composeOpen && !pickResult, () => setMoreOpen(false));
  // 浮层进出场（pop-in / pop-out + overlay 淡入淡出），与全应用浮层同一动效口径。
  const { menuOpen, leaving } = useMenuAnimation(moreOpen);

  /** 类型 chip 开关：取反写入并落记忆；清空 = 回到「全部」。 */
  const toggleType = useCallback((b: NetBucket): void => {
    setTypes((prev) => {
      const next = new Set(prev);
      if (next.has(b)) next.delete(b);
      else next.add(b);
      if (next.size) localStorage.setItem(TYPES_KEY, JSON.stringify([...next]));
      else localStorage.removeItem(TYPES_KEY);
      return next;
    });
  }, []);
  const clearTypes = useCallback((): void => {
    localStorage.removeItem(TYPES_KEY);
    setTypes(new Set());
  }, []);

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
      if (e.network.length) setNetworkEntries((prev) => upsertById(prev, e.network, NETWORK_CAP, (x) => x.id));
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

  // 点发送先开提示词输入框；确认后才真正组装报告 + 走脱敏闸 + 发送。
  const onSend = useCallback((): void => {
    if (n === 0 && selectedAnyCount === 0) return;
    setPromptDraft('');
    composePaste.clear();
    setComposeOpen(true);
  }, [n, selectedAnyCount, composePaste]);

  const doSend = useCallback((prompt: string): void => {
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
    void gateWebSend({
      kind,
      n: sendCount,
      url: page.url,
      ownership: ownership ?? 'local',
      confirmEnabled: useChatStore.getState().settings?.browser.envAnnotateConfirm !== false,
      hits,
    }).then((ok) => {
      if (!ok) return; // 取消：勾选保留，方便用户删改后再发
      // 粘贴图随报告一起作为附件（托盘可见才发送，不做隐式夹带）
      const attachments = composePaste.paths.length ? composePaste.paths : undefined;
      void useChatStore.getState()
        .sendPromptTo(sessionId, finalText, attachments, undefined, undefined, card)
        .catch(() => undefined);
      composePaste.clear();
      setSelected(new Set());
      setComposeOpen(false);
    });
  }, [hasCrossSelection, selectedConsole, selectedNetwork, selectedStorage, tab, filteredConsole, filteredNetwork, filteredStorage, sessionId, ownership, composePaste]);

  // DOM 拾取：主进程注入层进入点选模式；resolve 出结果后先弹确认卡（截图/DOM/样式），
  // 用户补一句修改意图再发送（Design Mode 同款）。
  const onPickDom = useCallback((): void => {
    if (picking || external) return; // 外部站点收紧：拒绝（主进程同样守卫）
    setPicking(true);
    window.cyberslots
      .webDomPick(sessionId)
      .then((res) => {
        if (!res) return;
        setPickDraft('');
        pickPaste.clear();
        setPickResult(res);
      })
      .catch(() => undefined)
      .finally(() => setPicking(false));
  }, [picking, external, sessionId]);

  /** 确认卡发送：过脱敏闸 → 截图落盘附件 → 组 prompt → 现有发送管线。 */
  const onPickSend = useCallback(async (): Promise<void> => {
    const res = pickResult;
    if (!res || pickSending) return;
    setPickSending(true);
    const page = currentPage(sessionId);
    // 工程环境同样过脱敏确认闸（DOM 片段无 key 可扫，走「页面数据可能含敏感信息」文案）。
    const ok = await gateWebSend({
      kind: 'dom',
      n: 1,
      url: page.url,
      ownership: ownership ?? 'local',
      confirmEnabled: useChatStore.getState().settings?.browser.envAnnotateConfirm !== false,
    }).catch(() => false);
    if (!ok) {
      setPickSending(false);
      setPickResult(null);
      return;
    }
    try {
      const screenshotPath = res.screenshotDataUrl ? await dataUrlToAttachment(res.screenshotDataUrl) : null;
      // 拾取截图在前，用户粘贴的见图殿后（托盘可见才发送）
      const attachments = [...(screenshotPath ? [screenshotPath] : []), ...pickPaste.paths];
      await useChatStore.getState()
        .sendPromptTo(
          sessionId,
          buildDomPickMessage(res, page, pickDraft, !!screenshotPath),
          attachments.length ? attachments : undefined,
        )
        .catch(() => undefined);
    } finally {
      setPickSending(false);
    }
    pickPaste.clear();
    setPickResult(null);
  }, [pickResult, pickDraft, pickSending, ownership, sessionId, pickPaste]);

  // 「保留日志 / 全选」复选组：宽抽屉里挂在筛选框右侧同一行；窄抽屉（<460px）回落到
  // 第二行，否则 400px 级右栏的筛选框会被这两组文字挤成只剩图标。
  const preserveToggle = (
    <Tip content={t('dbgPreserveHint')}>
      <button
        role="checkbox"
        aria-checked={preserve}
        className="flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        onClick={() => togglePreserve(!preserve)}
      >
        <DbgCheckboxMark checked={preserve} />
        <span>{t('dbgPreserve')}</span>
      </button>
    </Tip>
  );
  const selectAllToggle = (
    <button
      role="checkbox"
      aria-checked={allFilteredSelected}
      className="flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
      onClick={toggleSelectAll}
    >
      <DbgCheckboxMark checked={allFilteredSelected} />
      <span>{t('dbgSelectAll')}</span>
    </button>
  );

  return (
    <div ref={rootRef} className="relative flex shrink-0 flex-col border-t border-line" style={{ height: renderHeight }}>
      {/* 顶部拖动条：调整抽屉高度（Chrome DevTools drawer 同款交互） */}
      <div
        className="absolute -top-1 left-0 right-0 z-20 h-2 cursor-ns-resize"
        title={t('dbgResizeHint')}
        onPointerDown={(e) => {
          e.preventDefault();
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
          // 以**渲染高**为基准：被可用高夹紧时抽屉实际就这么高，若拿偏好值当基准，
          // 手柄拖动会整体偏一段（同「所见即所拖」原则）。
          drawerDrag.current = { startY: e.clientY, startH: renderHeight };
        }}
        onPointerMove={(e) => {
          const d = drawerDrag.current;
          if (!d) return;
          const next = clampDrawerHeight(d.startH + (d.startY - e.clientY));
          setDrawerHeight(next);
          localStorage.setItem(DRAWER_H_KEY, String(next));
        }}
        onPointerUp={() => { drawerDrag.current = null; }}
        onPointerCancel={() => { drawerDrag.current = null; }}
      />
      {/* 头部两行：第一行是导航 / 清空 / 筛选 / 保留日志 / 全选；第二行是当前 tab 筛选 + 拾取 + 发送。
          宽抽屉里「保留日志 / 全选」贴着筛选框右侧同一行；窄抽屉（<460px）回落到第二行，
          否则这两组文字会把筛选框挤没。 */}
      <div ref={headRowRef} className="shrink-0 border-b border-line px-2 py-1">
        <div className="flex items-center gap-1">
          {TABS.map((tb) => (
            <button
              key={tb.id}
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
              className="flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-err disabled:opacity-40"
              disabled={!hasDebugData}
              onClick={clearDebug}
            >
              <Ban size={12} />
              <span>{t('dbgClear')}</span>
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
          {!narrow && (
            <>
              {preserveToggle}
              {selectAllToggle}
            </>
          )}
        </div>
        <div className="mt-1 flex items-center gap-1">
          {tab === 'console' && (
            <Select
              className="shrink-0 rounded-md border border-line bg-bg px-1 py-0.5 text-[11px] text-ink-soft outline-none"
              value={level}
              onChange={(v) => setLevel(v as LevelFilter)}
            >
              <option value="all">{t('dbgLevelAll')}</option>
              <option value="error">{t('dbgLevelError')}</option>
              <option value="warn">{t('dbgLevelWarn')}</option>
              <option value="log">{t('dbgLevelLog')}</option>
            </Select>
          )}
          {tab === 'storage' && (
            <Tip content={t('dbgRefresh')}>
              <button
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                onClick={loadStorage}
              >
                <RotateCw size={12} />
              </button>
            </Tip>
          )}
          {tab === 'network' && (
            <Tip content={t('dbgMore')}>
              <button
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
          )}
          {narrow && (
            <>
              {preserveToggle}
              {selectAllToggle}
            </>
          )}
          <span className="flex-1" />
          <Tip content={external ? t('dbgExternalDisabled') : t('dbgPickDom')}>
            <button
              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded transition disabled:opacity-40 ${picking ? 'animate-pulse text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'}`}
              disabled={picking || external}
              onClick={onPickDom}
            >
              <Crosshair size={12} />
            </button>
          </Tip>
          <button
            className="flex shrink-0 items-center gap-1 rounded-md bg-accent px-2 py-0.5 text-[11px] font-medium text-white transition hover:opacity-90 disabled:opacity-40"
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
            className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] transition ${types.size === 0 ? 'bg-accent/15 text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'}`}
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
                aria-pressed={on}
                className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] transition ${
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

      {/* 「更多」浮层菜单：网络专属低频筛选。
          行内布局行的代价是**直接吃掉列表高度**（抽屉总高固定，多一行 = 少一行数据），
          改成浮层后列表高度恒定、开菜单不引起任何布局位移。
          菜单恒定留在抽屉矩形内部，既不越过原生 WebContentsView（airspace 覆盖问题），
          也不需要盖住网页区的全屏遮罩。 */}
      {menuOpen && tab === 'network' && (
        <>
          {/* 抽屉内点击关闭（不覆盖网页区：那里的点击归原生 view，菜单在那里本就点不到） */}
          <div
            className={`absolute inset-0 z-20 ${leaving ? 'overlay-out' : 'overlay-in'}`}
            onClick={() => setMoreOpen(false)}
          />
          <div
            className={`absolute right-2 z-30 flex flex-col overflow-hidden rounded-lg border border-line bg-bg-panel py-1 shadow-xl ${
              leaving ? 'pop-out pointer-events-none' : 'pop-in'
            }`}
            style={{ width: menuBox.width, maxHeight: menuBox.maxHeight, top: menuBox.top }}
          >
            <div className="min-h-0 flex-1 overflow-y-auto">
              {tab === 'network' && (
                <label className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink">
                  <input type="checkbox" checked={onlyFailed} onChange={(e) => setOnlyFailed(e.target.checked)} />
                  <span className="min-w-0 flex-1 truncate">{t('dbgOnlyFailed')}</span>
                </label>
              )}
              {tab === 'network' && (
                <label className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink">
                  <input
                    type="checkbox"
                    checked={hidePreflight}
                    onChange={(e) => {
                      localStorage.setItem(HIDE_PREFLIGHT_KEY, e.target.checked ? '1' : '0');
                      setHidePreflight(e.target.checked);
                    }}
                  />
                  <span className="min-w-0 flex-1 truncate">{t('dbgHidePreflight')}</span>
                </label>
              )}
            </div>
          </div>
        </>
      )}

      {/* 拾取等待提示（用户在页面上点选元素期间） */}
      {picking && (
        <div className="shrink-0 border-b border-line bg-accent/10 px-2 py-0.5 text-[11px] text-accent">
          {t('dbgPicking')}
        </div>
      )}

      {/* DOM 拾取确认卡（Design Mode）：截图 + 定位/样式摘要 + 修改意图 */}
      {pickResult && (
        <div className="absolute inset-0 z-20 flex items-center justify-center modal-backdrop p-2">
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-full w-[min(560px,calc(100%-24px))] flex-col gap-2 overflow-hidden rounded-xl border border-line bg-bg p-3 shadow-2xl"
          >
            <div className="shrink-0 text-[12.5px] font-semibold text-ink">{t('dbgPickDomTitle')}</div>
            <div className="flex min-h-0 flex-1 gap-3 overflow-y-auto">
              <div className="w-40 shrink-0 overflow-hidden rounded-lg border border-line bg-bg-panel">
                {pickResult.screenshotDataUrl ? (
                  <img src={pickResult.screenshotDataUrl} alt={t('fpPreview')} className="h-full w-full object-contain" />
                ) : (
                  <div className="flex h-full min-h-28 items-center justify-center text-[11px] text-ink-faint">{t('dbgNoData')}</div>
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-1.5 text-[11.5px] leading-relaxed text-ink-soft">
                <div>
                  <span className="font-medium text-ink-faint">{t('dbgPickDomTarget')}:</span>{' '}
                  <code className="break-all font-mono text-[11px]">{pickResult.selector || '-'}</code>
                </div>
                {pickResult.elementText && <div className="line-clamp-2">{pickResult.elementText}</div>}
                {pickResult.componentPath && <div className="line-clamp-2"><span className="text-ink-faint">{t('dbgPickDomComponent')}:</span> {pickResult.componentPath}</div>}
                {pickResult.componentSource && <div className="line-clamp-2"><span className="text-ink-faint">{t('dbgPickDomSource')}:</span> {pickResult.componentSource}</div>}
                {pickResult.styleSummary && (
                  <div>
                    <div className="font-medium text-ink-faint">{t('dbgPickDomStyles')}</div>
                    <div className="mt-0.5 max-h-24 overflow-y-auto whitespace-pre-wrap break-all rounded-md bg-bg-input px-2 py-1 font-mono text-[10.5px]">
                      {pickResult.styleSummary}
                    </div>
                  </div>
                )}
              </div>
            </div>
            <textarea
              autoFocus
              value={pickDraft}
              placeholder={t('dbgPickDomPlaceholder')}
              onChange={(e) => setPickDraft(e.target.value)}
              onPaste={pickPaste.paste}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void onPickSend();
              }}
              className="h-16 min-h-[44px] shrink-0 resize-none rounded-lg border border-line bg-bg-input px-2.5 py-2 text-ui text-ink outline-none focus:border-accent"
            />
            <PastedImageTray images={pickPaste.images} onRemove={pickPaste.remove} className="shrink-0" />
            <div className="flex shrink-0 justify-end gap-2">
              <button
                onClick={() => { pickPaste.clear(); setPickResult(null); }}
                disabled={pickSending}
                className="rounded-lg border border-line px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-40"
              >
                {t('cancel')}
              </button>
              <button
                onClick={() => void onPickSend()}
                disabled={pickSending}
                className="rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
              >
                {t('dbgPickDomSend')}
              </button>
            </div>
          </div>
        </div>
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
                autoFocus
                value={promptDraft}
                placeholder={t('dbgPromptPlaceholder')}
                onChange={(e) => setPromptDraft(e.target.value)}
                onPaste={composePaste.paste}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) doSend(promptDraft);
                }}
                className="h-16 min-h-[48px] shrink-0 resize-none rounded-lg border border-line bg-bg-input px-2.5 py-2 text-ui text-ink outline-none focus:border-accent"
              />
              <PastedImageTray images={composePaste.images} onRemove={composePaste.remove} className="shrink-0" />
            </div>
            <div className="flex shrink-0 justify-end gap-2 pt-0.5">
              <button
                onClick={() => { composePaste.clear(); setComposeOpen(false); }}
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
            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2 font-mono text-[11px] leading-5 text-ink-soft">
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
                  <JsonBody text={netDetail.postData} />
                ) : (
                  <div className="text-ink-faint">{t('dbgNoData')}</div>
                )
              )}
              {(netDetailTab === 'response' || netDetailTab === 'stream') && (
                netDetail.body !== undefined ? (
                  <>
                    {netDetail.bodyTruncated && <div className="mb-1 text-warn">{t('dbgTruncated')}</div>}
                    <JsonBody text={netDetail.body} />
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
