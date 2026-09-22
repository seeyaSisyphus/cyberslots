/**
 * webDebugNetFilter 契约（调试抽屉网络类型筛选）：
 *   1. 分桶按 CDP 资源类型走，对齐 Chrome 的筛选粒度；SSE 是本工程自有桶，
 *      冷门类型（Manifest / TextTrack / Ping…）归 other（不做 Wasm）；
 *   2. `type` 缺失时按 URL 后缀兜底（CSS/JS 与旧口径一致，不回归）；
 *   3. 多选 = 同维度 OR；**空集 = 不筛**（新类型自动可见，不被历史勾选静默挡住）；
 *   4. 计数用未筛选的全量条目算，且覆盖全部桶（含 0）。
 */
import { describe, expect, it } from 'vitest';

import { isCorsPreflight, matchesNetBuckets, NET_BUCKETS, netBucketCounts, netBucketOf, netTypeLabel, type NetBucket } from './webDebugNetFilter';

const at = (type: string, url = 'http://localhost:4511/x'): { type: string; url: string } => ({ type, url });
const sel = (...b: NetBucket[]): Set<NetBucket> => new Set(b);

describe('netBucketOf', () => {
  it('按 CDP 资源类型分桶，对齐 Chrome 的筛选粒度', () => {
    expect(netBucketOf(at('XHR'))).toBe('xhr');
    expect(netBucketOf(at('Fetch'))).toBe('xhr');
    expect(netBucketOf(at('Document'))).toBe('doc');
    expect(netBucketOf(at('Stylesheet'))).toBe('css');
    expect(netBucketOf(at('Script'))).toBe('js');
    expect(netBucketOf(at('Font'))).toBe('font');
    expect(netBucketOf(at('Image'))).toBe('img');
    expect(netBucketOf(at('Media'))).toBe('media');
    expect(netBucketOf(at('TextTrack'))).toBe('media'); // 字幕/音轨并入媒体
    expect(netBucketOf(at('WebSocket'))).toBe('ws');
    expect(netBucketOf(at('EventSource'))).toBe('sse');
  });

  it('冷门与未知类型归 other（不做 Wasm / Manifest 单列）', () => {
    expect(netBucketOf(at('Manifest'))).toBe('other');
    expect(netBucketOf(at('Ping'))).toBe('other');
    expect(netBucketOf(at('Preflight'))).toBe('other');
    expect(netBucketOf(at(''))).toBe('other');
  });

  it('type 缺失时按 URL 兜底：.css / .js 文件 + /css?family= 式 CSS API', () => {
    expect(netBucketOf(at('', 'http://localhost:4511/assets/app.css'))).toBe('css');
    expect(netBucketOf(at('', 'http://localhost:4511/assets/app.css?v=2'))).toBe('css');
    expect(netBucketOf(at('', 'https://fonts.googleapis.com/css?family=Inter'))).toBe('css'); // 旧口径就认的形态
    expect(netBucketOf(at('', 'http://localhost:4511/assets/app.js'))).toBe('js');
    expect(netBucketOf(at('', 'http://localhost:4511/assets/app.js?v=2'))).toBe('js');
    expect(netBucketOf(at('', 'http://localhost:4511/assets/app.js#v2'))).toBe('js'); // 与 .css 那条口径对齐（含 #）
    expect(netBucketOf(at('', 'http://localhost:4511/stream'))).toBe('other');
  });
});

describe('isCorsPreflight / netTypeLabel（缺陷：「同一个 OPTIONS 出现在两个分类」）', () => {
  it('跨域 OPTIONS 的预检跳被认出（type=Other 或 Preflight 都算）', () => {
    expect(isCorsPreflight({ type: 'Other', method: 'OPTIONS' })).toBe(true);
    expect(isCorsPreflight({ type: 'Preflight', method: 'OPTIONS' })).toBe(true);
  });

  it('同源 OPTIONS 与「应用自己发的跨域 OPTIONS 本体」都不算预检', () => {
    expect(isCorsPreflight({ type: 'XHR', method: 'OPTIONS' })).toBe(false);   // 同源：不触发预检
    expect(isCorsPreflight({ type: 'Fetch', method: 'OPTIONS' })).toBe(false); // 本体那一跳
    expect(isCorsPreflight({ type: 'Fetch', method: 'POST' })).toBe(false);
  });

  it('type 列：预检显式标 preflight（否则会被读成「重复的 OPTIONS」）', () => {
    expect(netTypeLabel({ type: 'Preflight', method: 'OPTIONS', url: 'https://x.test/cors' })).toBe('preflight');
    expect(netTypeLabel({ type: 'Other', method: 'OPTIONS', url: 'https://x.test/cors' })).toBe('preflight');
    expect(netTypeLabel({ type: 'Fetch', method: 'POST', url: 'https://x.test/cors' })).toBe('xhr');
    expect(netTypeLabel({ type: 'XHR', method: 'OPTIONS', url: 'http://x.test/opt' })).toBe('xhr');
  });

  it('type 列：子 target（OOPIF / Worker）的请求附归属后缀', () => {
    expect(netTypeLabel({ type: 'Fetch', method: 'GET', url: 'http://x.test/api/w', targetKind: 'worker' })).toBe('xhr·worker');
    expect(netTypeLabel({ type: 'Document', method: 'GET', url: 'http://x.test/f', targetKind: 'iframe' })).toBe('doc·iframe');
  });
});

describe('matchesNetBuckets', () => {
  it('空集 = 不筛（等价 Chrome 的 All）', () => {
    expect(matchesNetBuckets(at('Image'), sel())).toBe(true);
    expect(matchesNetBuckets(at('Manifest'), sel())).toBe(true);
  });

  it('多选 = 同维度 OR', () => {
    const picked = sel('img', 'js');
    expect(matchesNetBuckets(at('Image'), picked)).toBe(true);
    expect(matchesNetBuckets(at('Script'), picked)).toBe(true);
    expect(matchesNetBuckets(at('XHR'), picked)).toBe(false);
    expect(matchesNetBuckets(at('Manifest'), picked)).toBe(false); // other 未被选中
  });

  it('选中 other 能把冷门类型捞出来', () => {
    expect(matchesNetBuckets(at('Manifest'), sel('other'))).toBe(true);
  });
});

describe('netBucketCounts', () => {
  it('覆盖全部桶（含 0），计数不因筛选而变（调用方传全量）', () => {
    const counts = netBucketCounts([at('XHR'), at('XHR'), at('Image'), at('Manifest'), at('WebSocket')]);
    expect(Object.keys(counts).sort()).toEqual([...NET_BUCKETS].sort());
    expect(counts.xhr).toBe(2);
    expect(counts.img).toBe(1);
    expect(counts.other).toBe(1);
    expect(counts.ws).toBe(1);
    expect(counts.sse).toBe(0);
    expect(counts.font).toBe(0);
  });

  it('空列表全 0', () => {
    const counts = netBucketCounts([]);
    expect(NET_BUCKETS.every((b) => counts[b] === 0)).toBe(true);
  });
});
