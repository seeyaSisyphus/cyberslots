/**
 * @vitest-environment node
 *
 * 网络明细导出的**安全边界**测试（这是全仓唯一会写出「请求/响应正文」的路径）：
 *  1. headers 一律不出（cookie/authorization 是最容易漏的面）；
 *  2. 值里的凭据被掩码、长数字串（手机号/身份证）被替换；
 *  3. 被截断的 body 不导出（残片会被误读成「接口就返回这些」）；
 *  4. 条目数有上限。
 */

import { describe, expect, it } from 'vitest';

import type { WebNetworkEntry } from '../../shared/webBrowser';
import { buildNetHar, errorLine, redactExportText } from './netHar';

const net = (over: Partial<WebNetworkEntry> & { ts: number }): WebNetworkEntry => ({
  method: 'GET', url: 'https://e.example/api/x', type: 'xhr',
  status: 200, reqHeaders: {}, ...over, id: `n${over.ts}`,
} as WebNetworkEntry);

describe('redactExportText', () => {
  it('掩码凭据、URL 内敏感 query、长数字串', () => {
    const out = redactExportText('{"token":"abc123","phone":"13800138000","next":"https://a.b/c?code=ST-9"}') ?? '';
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('13800138000');
    expect(out).toContain('code=***');
  });

  it('超长截断并标记', () => {
    const out = redactExportText('x'.repeat(100), 20) ?? '';
    expect(out.endsWith('…(truncated)')).toBe(true);
  });
});

describe('buildNetHar', () => {
  it('不导出 headers；URL 打码；截断的 body 不导出', () => {
    const har = buildNetHar([
      net({ ts: 1000, method: 'POST', url: 'https://e.example/api/p?token=zzz',
        status: 500, postData: '{"password":"p@ss"}', body: '{"msg":"boom"}',
        reqHeaders: { authorization: 'Bearer secret', cookie: 'sid=1' } }),
      net({ ts: 1100, url: 'https://e.example/api/trunc', body: '{"a"', bodyTruncated: true }),
    ], 0, 2000);
    const parsed = JSON.parse(har.json) as { entries: Record<string, unknown>[] };
    expect(har.count).toBe(2);
    const dump = JSON.stringify(parsed);
    expect(dump).not.toContain('Bearer secret');
    expect(dump).not.toContain('sid=1');
    expect(dump).not.toContain('p@ss');
    expect(dump).toContain('token=***');
    expect(parsed.entries[1]?.res).toBeUndefined();
    expect(parsed.entries[1]?.resTruncated).toBe(true);
    expect(Object.keys(parsed.entries[0] ?? {})).not.toContain('reqHeaders');
  });

  it('条目数上限 60（取最近的）', () => {
    const many = Array.from({ length: 80 }, (_, i) => net({ ts: i }));
    expect(buildNetHar(many, -1, 1000).count).toBe(60);
  });
});

describe('errorLine（L1 错误面）', () => {
  it('成功请求不出行；4xx/5xx 出状态 + 脱敏正文；网络失败标 failed', () => {
    expect(errorLine(net({ ts: 1, status: 200 }))).toBeUndefined();
    expect(errorLine(net({ ts: 1, status: 500, body: '{"code":50050,"message":"分支不存在"}' })))
      .toBe('GET /api/x → 500 · {"code":50050,"message":"分支不存在"}');
    expect(errorLine(net({ ts: 1, error: 'net::ERR' }))).toBe('GET /api/x → failed');
  });
});
