/**
 * webDebugNetFilter — 调试抽屉网络列表的「类型分桶 + 多选筛选」纯逻辑。
 *
 * 桶口径对齐 Chrome DevTools Network 的类型筛选（Fetch/XHR、Doc、CSS、JS、Font、Img、
 * Media、WS、Other），按 CDP `Network.requestWillBeSent.type` 直接分 —— 采集侧一行未动
 * （`WebBrowserService` 本来就把 `type` 全量推给渲染层）。差异点两处：
 *   - 本工程额外保留自有桶 **SSE**（Chrome 没有该类型筛选，EventSource 在 Chrome 里并入 Other）；
 *   - **Wasm 不做**（CDP 的 ResourceType 里没有 Wasm，要靠 mime 嗅探，成本与收益不成比例），
 *     冷门类型（Manifest / TextTrack / Ping / Preflight / SignedExchange…）统一归 `other`。
 *
 * 多选语义 = **同维度 OR**（选中若干类型即并集），**空集 = 不筛**（等价 Chrome 的 All）。
 * 空集而不是"全选全部桶"，是为了让「新出现的类型自动可见」——否则用户勾过一轮之后，
 * 新类型的请求会被静默挡在门外。
 */

import type { WebNetworkEntry } from '@shared/webBrowser';

/** 类型桶（顺序即 chip 行顺序，与 Chrome 的排列一致，SSE 插在 WS 之后）。 */
export const NET_BUCKETS = ['xhr', 'doc', 'css', 'js', 'font', 'img', 'media', 'ws', 'sse', 'other'] as const;

export type NetBucket = (typeof NET_BUCKETS)[number];

/** 条目 → 桶。`type` 为空/未知时按 URL 兜底：`.css` / `.js` 文件，以及 CSS API 那种
 *  以 `/css?family=…` 结尾的路径（旧口径只覆盖了后者，`.css` 文件会漏成 other，本次补齐）。 */
export function netBucketOf(e: Pick<WebNetworkEntry, 'type' | 'url'>): NetBucket {
  const t = e.type.toLowerCase();
  if (t === 'xhr' || t === 'fetch') return 'xhr';
  if (t === 'document') return 'doc';
  if (t === 'stylesheet' || /\.css([?#]|$)/i.test(e.url) || /(^|\/)css([?]|$)/i.test(e.url)) return 'css';
  if (t === 'script' || /\.js([?#]|$)/i.test(e.url)) return 'js';
  if (t === 'font') return 'font';
  if (t === 'image') return 'img';
  if (t === 'media' || t === 'texttrack') return 'media';
  if (t === 'websocket') return 'ws';
  if (t === 'eventsource' || t === 'sse' || /text\/event-stream/i.test(e.url)) return 'sse';
  return 'other';
}

/** 是否命中当前类型选择（空集 = 全通过）。 */
export function matchesNetBuckets(e: Pick<WebNetworkEntry, 'type' | 'url'>, selected: ReadonlySet<NetBucket>): boolean {
  return selected.size === 0 || selected.has(netBucketOf(e));
}

/** 各桶条数（chip 右侧灰字用）。调用方传的是**未筛选**的全量条目 —— 计数不随筛选变化，
 *  与 tab 上的失败角标同一口径，避免"一筛计数就变 0"的迷惑。 */
export function netBucketCounts(entries: readonly Pick<WebNetworkEntry, 'type' | 'url'>[]): Record<NetBucket, number> {
  const out = {} as Record<NetBucket, number>;
  for (const b of NET_BUCKETS) out[b] = 0;
  for (const e of entries) out[netBucketOf(e)] += 1;
  return out;
}
