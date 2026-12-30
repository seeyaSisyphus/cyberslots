/**
 * dataTools（get_console / get_network / get_storage 的纯整形与脱敏）单测。
 *
 * 只测从 BrowserService 搬出的纯函数：切片口径、脱敏（URL/header/postData/正文
 * 内嵌 URL）、includeBody 的 base64 解码与截断、values 开关。接线（采集/取体/
 * 落盘/日志）留在 BrowserService，由既有 BrowserService.test.ts 覆盖。
 *
 * 「能红」纪律（契约 203）：每个用例注释写明变异点与预期红。
 */

import { describe, expect, it } from 'vitest';

import type { WebConsoleEntry, WebNetworkEntry } from '@shared/webBrowser';

import {
  networkBodyUnavailableText,
  formatConsoleResult,
  formatErrorEntriesResult,
  formatNetworkResult,
  formatStorageResult,
  mockHitForNetworkEntry,
  type NetworkBodyOutcome,
} from './dataTools';
import { BUDGET } from './policy';

function consoleEntry(over: Partial<WebConsoleEntry> = {}): WebConsoleEntry {
  return { id: 1, level: 'info', text: 'hello', ts: 1, ...over };
}

function netEntry(over: Partial<WebNetworkEntry> = {}): WebNetworkEntry {
  return {
    id: 'n1',
    method: 'GET',
    url: 'https://a.example/api',
    type: 'XHR',
    status: 200,
    reqHeaders: {},
    resHeaders: {},
    ts: 1,
    ...over,
  };
}

describe('formatConsoleResult', () => {
  it('取最近 limit 条（slice(-limit)），count 与 JSON count 同步', () => {
    // 变异点：`snap.console.slice(-limit)` 改成 `slice(0, limit)`
    // → entries 变成 [0,1,2] → 预期红。
    const console = Array.from({ length: 10 }, (_, i) => consoleEntry({ id: i, ts: i }));
    const out = formatConsoleResult({ url: 'https://a.example/', title: 't', console }, 3);
    expect(out.count).toBe(3);
    const parsed = JSON.parse(out.text) as {
      count: number;
      total: number;
      returned: number;
      omitted: number;
      truncated: boolean;
      entries: Array<{ id: number }>;
    };
    expect(parsed.count).toBe(3);
    expect(parsed.total).toBe(10);
    expect(parsed.returned).toBe(3);
    expect(parsed.omitted).toBe(7);
    expect(parsed.truncated).toBe(true);
    expect(parsed.entries.map((e) => e.id)).toEqual([7, 8, 9]);
  });

  it('正文内嵌 URL 打码敏感 query 并剥 hash；source 同口径；snap.url 同口径', () => {
    // 变异点：删掉 redactTextUrls / redactUrlForTool（原样透传）
    // → SECRET 出现在回执里 → 预期红。
    // 变异点：换成 stripUrlSensitive（整段剥 query）→ `token=***` 断言红。
    const out = formatConsoleResult(
      {
        url: 'https://a.example/?session=S1#frag',
        title: 't',
        console: [
          consoleEntry({
            id: 5,
            text: 'boom https://a.example/p?token=SECRET#frag',
            source: 'https://b.example/x?api_key=K&q=1#h',
          }),
        ],
      },
      10,
    );
    expect(out.text).not.toContain('SECRET');
    expect(out.text).not.toContain('#frag');
    const parsed = JSON.parse(out.text) as {
      url: string;
      entries: Array<{ text: string; source?: string }>;
    };
    expect(parsed.url).toContain('session=***');
    expect(parsed.url).not.toContain('#frag');
    expect(parsed.entries[0]!.text).toContain('token=***');
    expect(parsed.entries[0]!.source).toContain('api_key=***');
    expect(parsed.entries[0]!.source).toContain('q=1');
    expect(parsed.entries[0]!.source).not.toContain('#h');
  });

  it('无 source 的条目保持 undefined（JSON 不出现 source 键）', () => {
    const out = formatConsoleResult(
      { url: 'https://a.example/', title: 't', console: [consoleEntry()] },
      10,
    );
    expect(out.text).not.toContain('"source"');
  });
});

describe('formatConsoleResult：正文行内密钥掩码', () => {
  it('console text 的 password / Bearer 打码，URL 仍按 full 档打码 query 并剥 hash', () => {
    // 变异点：只保留 redactTextUrls、不接 maskSensitiveInlineText
    // → hunter2 / Bearer 全量透出 → 预期红。
    const out = formatConsoleResult(
      {
        url: 'https://a.example/',
        title: 't',
        console: [
          consoleEntry({
            text:
              'login failed password=hunter2 Authorization: Bearer abcdefghijkl ' +
              'https://a.example/p?token=URLSECRET#frag',
          }),
        ],
      },
      10,
    );
    const text = (JSON.parse(out.text) as { entries: Array<{ text: string }> }).entries[0]!.text;
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('Bearer abcdefghijkl');
    expect(text).not.toContain('URLSECRET');
    expect(text).not.toContain('#frag');
    expect(text).toContain('Bearer abcd'); // 首四位保留（可辨认是哪把 key）
    expect(text).toContain('token=***');
  });
});

describe('formatErrorEntriesResult', () => {
  it('console/network 错误共用 20 条上限与脱敏出口（变异点：不截断或原样透传 → count/敏感断言红）', () => {
    const out = formatErrorEntriesResult(
      { url: 'https://a.example/x?token=URLSECRET#frag', title: 't' },
      Array.from({ length: 21 }, (_, index) =>
        `err-${index} password=hunter2 https://a.example/y?api_key=SECRET#h`,
      ),
    );
    const parsed = JSON.parse(out.text) as {
      url: string;
      count: number;
      total: number;
      returned: number;
      omitted: number;
      truncated: boolean;
      entries: string[];
      entryDetails: Array<{ text: string; ts: number; sourceKind: string; navigationId: number; fromPreviousDocument: boolean }>;
      items?: Array<{ text: string; ts: number; sourceKind: string; navigationId: number; fromPreviousDocument: boolean }>;
    };
    expect(out.count).toBe(20);
    expect(parsed.count).toBe(20);
    expect(parsed.total).toBe(21);
    expect(parsed.returned).toBe(20);
    expect(parsed.omitted).toBe(1);
    expect(parsed.truncated).toBe(true);
    expect(parsed.entryDetails[0]).toMatchObject({
      text: expect.stringContaining('err-1') as string,
      ts: 0,
      sourceKind: 'unknown',
      navigationId: 0,
      fromPreviousDocument: false,
    });
    expect(parsed.entryDetails[19]!.text).toContain('err-20');
    expect(parsed.entries[0]).toContain('err-1');
    expect(parsed.entries[19]).toContain('err-20');
    expect(parsed.items).toBeUndefined();
    expect(out.text).not.toContain('hunter2');
    expect(out.text).not.toContain('URLSECRET');
    expect(out.text).not.toContain('api_key=SECRET');
    expect(out.text).not.toContain('#frag');
  });
  it("混合 legacy/structured 输入时 items 保留旧条件字段，entryDetails 才统一补齐（变异点：items 复用统一对象 → 精确深等红）", () => {
    const out = formatErrorEntriesResult(
      { url: "https://a.example/", title: "t" },
      ["legacy", { text: "new", ts: 300 }],
    );
    const parsed = JSON.parse(out.text) as {
      entries: string[];
      items: Array<Record<string, unknown>>;
      entryDetails: Array<Record<string, unknown>>;
    };
    expect(parsed.entries).toEqual(["legacy", "new"]);
    expect(parsed.items).toEqual([
      { text: "legacy" },
      { text: "new", ts: 300 },
    ]);
    expect(parsed.entryDetails).toEqual([
      { text: "legacy", ts: 0, sourceKind: "unknown", navigationId: 0, fromPreviousDocument: false },
      { text: "new", ts: 300, sourceKind: "unknown", navigationId: 0, fromPreviousDocument: false },
    ]);
  });
});

describe('formatNetworkResult：脱敏', () => {
  it('Authorization / Set-Cookie 恒打码；postData 敏感键打码；URL 敏感 query 打码', () => {
    // 变异点：reqHeaders/resHeaders 不脱敏 → "Bearer T" 出现 → 预期红；
    // 变异点：postData 不脱敏 → hunter2 出现 → 预期红。
    const out = formatNetworkResult(
      {
        url: 'https://a.example/page?token=T',
        title: 't',
        network: [
          netEntry({
            url: 'https://a.example/api?token=Q',
            reqHeaders: { Authorization: 'Bearer T', Accept: 'application/json' },
            resHeaders: { 'Set-Cookie': 'a=1' },
            postData: JSON.stringify({ password: 'hunter2', q: '1' }),
          }),
        ],
      },
      10,
      false,
      undefined,
      undefined,
      undefined,
      { includeHeaders: true },
    );
    expect(out.text).not.toContain('Bearer T');
    expect(out.text).not.toContain('hunter2');
    const parsed = JSON.parse(out.text) as {
      entries: Array<{
        url: string;
        reqHeaders: Record<string, string>;
        resHeaders: Record<string, string>;
        postData?: string;
      }>;
    };
    const e = parsed.entries[0]!;
    expect(e.url).toContain('token=***');
    expect(e.reqHeaders.Authorization).toBe('***');
    expect(e.reqHeaders.Accept).toBe('application/json');
    expect(e.resHeaders['Set-Cookie']).toBe('***');
    expect(e.postData).toContain('"password":"***"');
    expect(e.postData).toContain('"q":"1"');
  });

  it('默认精简输出 method/url/status/timing，includeHeaders=true 才脱敏展开 headers', () => {
    // 变异点：默认仍无条件挂 reqHeaders/resHeaders → 两个 `not.toHaveProperty` 红；
    // includeHeaders 分支绕过 redactHeaders → Authorization 断言红。
    const snap = {
      url: 'https://a.example/',
      title: 't',
      network: [netEntry({
        reqHeaders: { Authorization: 'Bearer T', Accept: 'application/json' },
        resHeaders: { 'Content-Type': 'application/json' },
        postData: '{"q":"1"}',
      })],
      timings: { n1: { totalMs: 12 } },
    };
    const compact = JSON.parse(formatNetworkResult(snap, 10, false).text) as {
      entries: Array<Record<string, unknown>>;
    };
    expect(compact.entries[0]).toMatchObject({
      method: 'GET',
      url: 'https://a.example/api',
      status: 200,
      timings: { totalMs: 12 },
      postData: '{"q":"1"}',
    });
    expect(compact.entries[0]).not.toHaveProperty('reqHeaders');
    expect(compact.entries[0]).not.toHaveProperty('resHeaders');

    const detailed = JSON.parse(formatNetworkResult(
      snap,
      10,
      false,
      undefined,
      undefined,
      undefined,
      { includeHeaders: true },
    ).text) as { entries: Array<{ reqHeaders: Record<string, string>; resHeaders: Record<string, string> }> };
    expect(detailed.entries[0]!.reqHeaders).toEqual({ Authorization: '***', Accept: 'application/json' });
    expect(detailed.entries[0]!.resHeaders).toEqual({ 'Content-Type': 'application/json' });
  });

  it('includeBody=false：条目不挂 body / bodyUnavailable', () => {
    // 变异点：无条件挂 bodyUnavailable → `"body" in entry` 断言红。
    const out = formatNetworkResult(
      { url: 'https://a.example/', title: 't', network: [netEntry()] },
      10,
      false,
    );
    const parsed = JSON.parse(out.text) as { entries: Array<Record<string, unknown>> };
    expect('body' in parsed.entries[0]!).toBe(false);
    expect('bodyUnavailable' in parsed.entries[0]!).toBe(false);
  });

  it('limit 取最近 N 条：3 条缓冲 + limit=2 → 最终 JSON 只含最后两条', () => {
    // 变异点：`snap.network.slice(-limit)` 改成 `slice(0, limit)` → id 断言红；
    // 变异点：count 用缓冲全量而非切片长度 → 两处 count 断言红。
    const network = [
      netEntry({ id: 'n1', ts: 1 }),
      netEntry({ id: 'n2', ts: 2 }),
      netEntry({ id: 'n3', ts: 3 }),
    ];
    const out = formatNetworkResult(
      { url: 'https://a.example/', title: 't', network },
      2,
      false,
    );
    const parsed = JSON.parse(out.text) as {
      count: number;
      total: number;
      returned: number;
      omitted: number;
      truncated: boolean;
      entries: Array<{ id: string }>;
    };
    expect(out.count).toBe(2);
    expect(parsed.count).toBe(2);
    expect(parsed.total).toBe(3);
    expect(parsed.returned).toBe(2);
    expect(parsed.omitted).toBe(1);
    expect(parsed.truncated).toBe(true);
    expect(parsed.entries.map((e) => e.id)).toEqual(['n2', 'n3']);
  });

  it('includeBody=false 的最终 JSON 也不泄露：敏感头名整值打码 + 头内行内凭据/URL query + postData 兜底', () => {
    // 变异点：redactHeaders 只认 authorization/cookie/set-cookie → X-Api-Key 等四条断言红；
    // 变异点：普通头值原样透传 → X-Note / Referer 断言红；
    // 变异点：redactPostDataLike 不再做行内兜底 → postData 里的 Bearer/ghp_/POSTSECRET 断言红。
    const out = formatNetworkResult(
      {
        url: 'https://a.example/',
        title: 't',
        network: [
          netEntry({
            url: 'https://a.example/api?token=URLSECRET#frag',
            reqHeaders: {
              'X-Api-Key': 'sk-live-abcdefghij',
              'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
              'X-Auth-Token': 'tok-1234567890',
              'X-CSRF-Token': 'csrf-1234567890',
              'X-Note': 'Authorization: Bearer abcdefghijkl',
              Referer: 'https://a.example/from?token=REFSECRET&q=1#frag',
              Accept: 'application/json',
            },
            resHeaders: { 'Set-Cookie': 'sid=1', 'X-Request-Id': 'req-1' },
            postData:
              'raw Bearer abcdefghijkl ghp_abcdefghij https://a.example/p?token=POSTSECRET#frag',
          }),
        ],
      },
      10,
      false,
      undefined,
      undefined,
      undefined,
      { includeHeaders: true },
    );
    const parsed = JSON.parse(out.text) as {
      entries: Array<{
        url: string;
        reqHeaders: Record<string, string>;
        resHeaders: Record<string, string>;
        postData?: string;
      }>;
    };
    const e = parsed.entries[0]!;
    expect(e.reqHeaders['X-Api-Key']).toBe('***');
    expect(e.reqHeaders['Proxy-Authorization']).toBe('***');
    expect(e.reqHeaders['X-Auth-Token']).toBe('***');
    expect(e.reqHeaders['X-CSRF-Token']).toBe('***');
    expect(e.reqHeaders.Accept).toBe('application/json');
    expect(e.reqHeaders['X-Note']).not.toContain('Bearer abcdefghijkl');
    expect(e.reqHeaders.Referer).not.toContain('REFSECRET');
    expect(e.reqHeaders.Referer).not.toContain('#frag');
    expect(e.reqHeaders.Referer).toContain('q=1');
    expect(e.resHeaders['X-Request-Id']).toBe('req-1');
    expect(e.url).toContain('token=***');
    expect(e.postData).not.toContain('Bearer abcdefghijkl');
    expect(e.postData).not.toContain('ghp_abcdefghij');
    expect(e.postData).not.toContain('POSTSECRET');
    expect(e.postData).not.toContain('#frag');
    expect(e.postData).toContain('token=***');
    // 最终 JSON 全文（而非单字段）逐条核对：任何密钥/URL 敏感值都不得出现
    for (const secret of [
      'sk-live-abcdefghij',
      'dXNlcjpwYXNz',
      'tok-1234567890',
      'csrf-1234567890',
      'abcdefghijkl',
      'ghp_abcdefghij',
      'REFSECRET',
      'POSTSECRET',
      'URLSECRET',
      '#frag',
    ]) {
      expect(out.text).not.toContain(secret);
    }
    expect('body' in e).toBe(false);
  });
});

describe('formatNetworkResult：includeBody 正文', () => {
  it('base64 正文就地解码 + 超预算截断并重算 bodyTruncated', () => {
    // 变异点：跳过 Buffer.from(base64) 解码 → body 是 base64 串 → 前缀断言红；
    // 变异点：不重算 bodyTruncated（沿用条目原值 false）→ 断言红。
    const text = 'y'.repeat(BUDGET.networkBodyMaxChars + 1_000);
    const bodies = new Map<string, NetworkBodyOutcome>([
      ['n1', { body: Buffer.from(text, 'utf8').toString('base64'), base64Encoded: true }],
    ]);
    const out = formatNetworkResult(
      { url: 'https://a.example/', title: 't', network: [netEntry({ bodyTruncated: false })] },
      10,
      true,
      bodies,
    );
    const e = (JSON.parse(out.text) as { entries: Array<{ body: string; bodyTruncated: boolean }> })
      .entries[0]!;
    expect(e.body.startsWith('y'.repeat(BUDGET.networkBodyMaxChars))).toBe(true);
    expect(e.body).toContain(`…[已截断 1000 字符]`);
    expect(e.bodyTruncated).toBe(true);
  });

  it('恰好等于预算不截断（边界是 >，不是 >=）', () => {
    // 变异点：`text.length > BUDGET.networkBodyMaxChars` 改成 `>=`
    // → 追加截断标记且 bodyTruncated 变 true → 预期红。
    const text = 'z'.repeat(BUDGET.networkBodyMaxChars);
    const bodies = new Map<string, NetworkBodyOutcome>([
      ['n1', { body: text, base64Encoded: false }],
    ]);
    const out = formatNetworkResult(
      { url: 'https://a.example/', title: 't', network: [netEntry()] },
      10,
      true,
      bodies,
    );
    const e = (JSON.parse(out.text) as { entries: Array<{ body: string; bodyTruncated: boolean }> })
      .entries[0]!;
    expect(e.body).toBe(text);
    expect(e.bodyTruncated).toBe(false);
  });

  it('取体失败给明确原因；未提供 outcome 回落既有兜底文案', () => {
    // 变异点：忽略 outcome.unavailable（一律用兜底文案）→ 首条断言红。
    const bodies = new Map<string, NetworkBodyOutcome>([
      ['n1', { unavailable: '请求仍在加载（未收到 loadingFinished）' }],
    ]);
    const out = formatNetworkResult(
      {
        url: 'https://a.example/',
        title: 't',
        network: [netEntry({ id: 'n1' }), netEntry({ id: 'n2' })],
      },
      10,
      true,
      bodies,
    );
    const entries = (JSON.parse(out.text) as {
      entries: Array<{ bodyUnavailable?: string }>;
    }).entries;
    expect(entries[0]!.bodyUnavailable).toBe('请求仍在加载（未收到 loadingFinished）');
    expect(entries[1]!.bodyUnavailable).toBe(networkBodyUnavailableText());
  });
});

describe('formatNetworkResult：正文脱敏（断言最终 JSON）', () => {
  it('body 同时做行内密钥掩码与 URL query/hash 脱敏', () => {
    // 变异点：body 只截断不脱敏（或只做 URL 脱敏）→ hunter2 / Bearer 全量 /
    // ghp_ 全量 / URLSECRET / #frag 出现在最终 JSON → 预期红。
    const text = [
      'Authorization: Bearer abcdefghijkl',
      'password=hunter2',
      '{"token":"ghp_abcdefghij"}',
      'https://a.example/p?token=URLSECRET&q=1#frag',
    ].join('\n');
    const bodies = new Map<string, NetworkBodyOutcome>([
      ['n1', { body: text, base64Encoded: false }],
    ]);
    const out = formatNetworkResult(
      { url: 'https://a.example/', title: 't', network: [netEntry()] },
      10,
      true,
      bodies,
    );
    const e = (JSON.parse(out.text) as {
      entries: Array<{ body: string; bodyTruncated: boolean }>;
    }).entries[0]!;
    expect(e.body).not.toContain('Bearer abcdefghijkl');
    expect(e.body).not.toContain('hunter2');
    expect(e.body).not.toContain('ghp_abcdefghij');
    expect(e.body).not.toContain('URLSECRET');
    expect(e.body).not.toContain('#frag');
    expect(e.body).toContain('Bearer abcd'); // 首四位保留
    expect(e.body).toContain('token=***'); // 敏感 query 打码
    expect(e.body).toContain('q=1'); // 非敏感 query 保留
    expect(e.bodyTruncated).toBe(false);
  });

  it('先脱敏后截断：bodyTruncated 仍按原文真实长度（脱敏缩短不掩盖超预算）', () => {
    // 变异点：先 truncate 再脱敏 → 原 URL 的 token 明文留在正文里 → 预期红；
    // 变异点：bodyTruncated 改用脱敏后长度 → 脱敏后已回到预算内 → false → 预期红。
    const base = `https://a.example/p?token=${'S'.repeat(200)}#frag`;
    const text = base + 'x'.repeat(BUDGET.networkBodyMaxChars + 1 - base.length);
    expect(text.length).toBe(BUDGET.networkBodyMaxChars + 1);
    const bodies = new Map<string, NetworkBodyOutcome>([
      ['n1', { body: text, base64Encoded: false }],
    ]);
    const out = formatNetworkResult(
      { url: 'https://a.example/', title: 't', network: [netEntry()] },
      10,
      true,
      bodies,
    );
    const e = (JSON.parse(out.text) as {
      entries: Array<{ body: string; bodyTruncated: boolean }>;
    }).entries[0]!;
    expect(e.bodyTruncated).toBe(true); // 原文 4001 > 预算
    expect(e.body).not.toContain('SSSS');
    expect(e.body).not.toContain('#frag');
    expect(e.body).toContain('token=***');
    expect(e.body).not.toContain('…[已截断'); // 脱敏后长度已回到预算内
  });

  it('P1-5 超大响应正文（1MB）有界预截断后再脱敏，仍掩码截断边缘秘密并避免对全文解析 shapeOf', () => {
    const huge = `{"token":"EDGE_SECRET_VALUE_${'S'.repeat(200)}","pad":"${'y'.repeat(1_000_000)}"}`;
    const bodies = new Map<string, NetworkBodyOutcome>([
      ['n1', { body: huge, base64Encoded: false }],
    ]);
    const out = formatNetworkResult(
      { url: 'https://a.example/', title: 't', network: [netEntry()] },
      10,
      true,
      bodies,
      undefined,
      undefined,
      { includeShape: true },
    );
    const e = (JSON.parse(out.text) as {
      entries: Array<{ body: string; bodyTruncated: boolean; resShape?: string }>;
    }).entries[0]!;
    expect(e.bodyTruncated).toBe(true);
    expect(e.body).not.toContain('EDGE_SECRET_VALUE_');
    expect(e.body).toContain('…[已截断');
    expect(e.resShape).toBe('(unparsed)');
  });

  it('error 与 bodyUnavailable 同走 redactErrorEntry 出口（行内掩码 + 剥 query/hash + 限长）', () => {
    // 变异点：error 原样透传 → ERRSECRET / hunter2 / Bearer 全量出现 → 预期红；
    // 变异点：bodyUnavailable 只做 redactTextUrls → Bearer 全量出现 → 预期红。
    const bodies = new Map<string, NetworkBodyOutcome>([
      [
        'n1',
        {
          unavailable:
            '取体失败 https://a.example/y?api_key=KEYSECRET#h ' +
            'Authorization: Bearer abcdefghijkl password=hunter2',
        },
      ],
    ]);
    const out = formatNetworkResult(
      {
        url: 'https://a.example/',
        title: 't',
        network: [
          netEntry({
            error:
              'net::ERR https://a.example/x?token=ERRSECRET#frag ' +
              'password=hunter2 Authorization: Bearer abcdefghijkl',
          }),
        ],
      },
      10,
      true,
      bodies,
    );
    const e = (JSON.parse(out.text) as {
      entries: Array<{ error?: string; bodyUnavailable?: string }>;
    }).entries[0]!;
    expect(e.error).not.toContain('ERRSECRET');
    expect(e.error).not.toContain('#frag');
    expect(e.error).not.toContain('hunter2');
    expect(e.error).not.toContain('Bearer abcdefghijkl');
    expect(e.error).toContain('https://a.example/x'); // 剥 query 但保留 URL 主体
    expect(e.bodyUnavailable).not.toContain('KEYSECRET');
    expect(e.bodyUnavailable).not.toContain('#h');
    expect(e.bodyUnavailable).not.toContain('hunter2');
    expect(e.bodyUnavailable).not.toContain('Bearer abcdefghijkl');
    expect(e.bodyUnavailable).toContain('取体失败');
  });

  it('error 超长按 errorEntryMaxChars 截断（限长与掩码同一出口）', () => {
    // 变异点：error 不截断 → 全长 E 串与 500 上限断言红。
    const out = formatNetworkResult(
      {
        url: 'https://a.example/',
        title: 't',
        network: [netEntry({ error: 'E'.repeat(BUDGET.errorEntryMaxChars + 50) })],
      },
      10,
      false,
    );
    const e = (JSON.parse(out.text) as { entries: Array<{ error?: string }> }).entries[0]!;
    expect(e.error!.startsWith('E'.repeat(BUDGET.errorEntryMaxChars))).toBe(true);
    expect(e.error).toContain('…[已截断 50 字符]');
  });
});

describe('formatNetworkResult：结构化 postData 敏感键', () => {
  it('支付字段与数字 token 也按敏感键打码，普通数字字段保留', () => {
    const out = formatNetworkResult(
      {
        url: 'https://a.example/',
        title: 't',
        network: [
          netEntry({
            postData: JSON.stringify({
              cardNumber: '4111111111111111',
              cvv: 123,
              token: 987654321,
              amount: 42,
            }),
          }),
        ],
      },
      10,
      false,
    );
    const text = (JSON.parse(out.text) as { entries: Array<{ postData: string }> }).entries[0]!.postData;
    expect(text).not.toContain('4111111111111111');
    expect(text).not.toContain('987654321');
    expect(text).toContain('"cvv":"***"');
    expect(text).toContain('"token":"***"');
    expect(text).toContain('"amount":42');
  });
});

describe('formatStorageResult', () => {
  const snap = {
    origin: 'https://a.example',
    entries: [
      ['token', 'abcd1234', 8],
      ['k', 'v', 1],
    ] as Array<[string, string, number]>,
  };

  it('values=true：回传 value 且保留 chars', () => {
    // 变异点：`...(values ? { value } : {})` 改成恒不带 value → 断言红。
    const out = formatStorageResult(snap, true);
    expect(out.count).toBe(2);
    const parsed = JSON.parse(out.text) as {
      origin: string;
      values: boolean;
      entries: Array<{ key: string; chars: number; value?: string }>;
    };
    expect(parsed.origin).toBe('https://a.example');
    expect(parsed.values).toBe(true);
    expect(parsed.entries[0]).toEqual({ key: 'token', chars: 8, value: 'abcd1234' });
  });

  it('values=false：条目无 value 键（只给 key/chars），values 标记为 false', () => {
    // 变异点：无条件带 value → `"value" in entry` 断言红。
    const out = formatStorageResult(snap, false);
    const parsed = JSON.parse(out.text) as {
      values: boolean;
      entries: Array<Record<string, unknown>>;
    };
    expect(parsed.values).toBe(false);
    expect('value' in parsed.entries[0]!).toBe(false);
    expect(parsed.entries[0]).toMatchObject({ key: 'token', chars: 8 });
  });
});

describe('formatNetworkResult：Mock 命中对账', () => {
  it('按 method + URL + 最近时间标记 ruleId/hitCount/stepIndex', () => {
    const entry = netEntry({ ts: 1_000 });
    const hits = [
      { ruleId: 'old', method: 'GET', url: entry.url, ts: 100, hitCount: 1, stepIndex: 0 },
      { ruleId: 'orders', method: 'GET', url: entry.url, ts: 900, hitCount: 2, stepIndex: 1 },
      { ruleId: 'later', method: 'GET', url: entry.url, ts: 8_000, hitCount: 3, stepIndex: 0 },
    ];
    expect(mockHitForNetworkEntry(entry, hits)?.ruleId).toBe('orders');
    const out = formatNetworkResult({ url: 'https://a.example/', title: 't', network: [entry] }, 10, false, undefined, hits);
    const parsed = JSON.parse(out.text) as { entries: Array<Record<string, unknown>> };
    expect(parsed.entries[0]).toMatchObject({
      mocked: true,
      mockRuleId: 'orders',
      mockHitCount: 2,
      mockSequenceIndex: 1,
    });
  });

  it('方法、URL 不同或超出时间窗的请求不误报为 Mock', () => {
    const entry = netEntry({ ts: 1_000 });
    const hits = [
      { ruleId: 'method', method: 'POST', url: entry.url, ts: 1_000, hitCount: 1, stepIndex: 0 },
      { ruleId: 'url', method: 'GET', url: 'https://other.example/', ts: 1_000, hitCount: 1, stepIndex: 0 },
      { ruleId: 'late', method: 'GET', url: entry.url, ts: 8_000, hitCount: 1, stepIndex: 0 },
    ];
    expect(mockHitForNetworkEntry(entry, hits)).toBeUndefined();
    const out = formatNetworkResult({ url: 'https://a.example/', title: 't', network: [entry] }, 10, false, undefined, hits);
    expect(out.text).not.toContain('mockRuleId');
    expect(out.text).not.toContain('"mocked"');
  });

  it('同一命中在一次快照中只分配给一个网络条目', () => {
    const first = netEntry({ id: 'n1', ts: 1_000 });
    const second = netEntry({ id: 'n2', ts: 1_000 });
    const hits = [{ ruleId: 'once', method: 'GET', url: first.url, ts: 1_000, hitCount: 1, stepIndex: 0 }];
    const out = formatNetworkResult(
      { url: 'https://a.example/', title: 't', network: [first, second] },
      10,
      false,
      undefined,
      hits,
    );
    const parsed = JSON.parse(out.text) as { entries: Array<{ mocked?: boolean }> };
    expect(parsed.entries.filter((entry) => entry.mocked)).toHaveLength(1);
  });
});

describe('时间戳游标 / 过滤与清空基线（P1-5 / P2-6）', () => {
  it('formatErrorEntriesResult 支持 timestamped 结构按 since/methodExclude/urlPattern 过滤并输出 nextSince', () => {
    const out = formatErrorEntriesResult(
      { url: 'https://a.example/', title: 't' },
      [
        { text: 'GET https://a.example/old.js — 404', ts: 100, method: 'GET', url: 'https://a.example/old.js', status: 404 },
        { text: 'OPTIONS https://a.example/api/ping — 404', ts: 200, method: 'OPTIONS', url: 'https://a.example/api/ping', status: 404 },
        { text: 'POST https://a.example/api/save — 500', ts: 300, method: 'POST', url: 'https://a.example/api/save', status: 500 },
      ],
      { since: 150, methodExclude: ['OPTIONS'], urlPattern: '*/api/*' },
    );
    const parsed = JSON.parse(out.text) as {
      count: number;
      nextSince?: number;
      entries: string[];
      entryDetails: Array<{ text: string; ts: number; sourceKind: string; navigationId: number; fromPreviousDocument: boolean }>;
      items?: Array<{ text: string; ts: number; sourceKind: string; navigationId: number; fromPreviousDocument: boolean }>;
    };
    expect(out.count).toBe(1);
    expect(parsed.entryDetails).toEqual([{
      text: 'POST https://a.example/api/save — 500',
      ts: 300,
      sourceKind: 'unknown',
      navigationId: 0,
      fromPreviousDocument: false,
    }]);
    expect(parsed.items).toEqual([{ text: 'POST https://a.example/api/save — 500', ts: 300 }]);
    expect(parsed.entries).toEqual(['POST https://a.example/api/save — 500']);
    expect(parsed.nextSince).toBe(300);
  });

  it('formatErrorEntriesResult 传 since 时过滤无 ts 的旧格式条目并标注 legacyOmitted', () => {
    const out = formatErrorEntriesResult(
      { url: 'https://a.example/', title: 't' },
      ['legacy without ts', { text: 'fresh', ts: 500 }],
      { since: 400 },
    );
    const parsed = JSON.parse(out.text) as { entries: string[]; legacyOmitted?: number; nextSince?: number };
    expect(parsed.entries).toEqual(['fresh']);
    expect(parsed.legacyOmitted).toBe(1);
    expect(parsed.nextSince).toBe(500);
  });

  it('formatConsoleResult 与 formatNetworkResult 支持 since/level/method/urlPattern 过滤与 nextSince', () => {
    const conOut = formatConsoleResult(
      {
        url: 'https://a.example/',
        title: 't',
        console: [
          consoleEntry({ id: 1, level: 'info', text: 'old', ts: 100 }),
          consoleEntry({ id: 2, level: 'warn', text: 'hit', ts: 250 }),
          consoleEntry({ id: 3, level: 'info', text: 'skip', ts: 300 }),
        ],
      },
      10,
      { since: 200, level: 'warn' },
    );
    const conParsed = JSON.parse(conOut.text) as { count: number; nextSince?: number; entries: Array<{ text: string }> };
    expect(conParsed.count).toBe(1);
    expect(conParsed.entries.map((e) => e.text)).toEqual(['hit']);
    expect(conParsed.nextSince).toBe(250);

    const netOut = formatNetworkResult(
      {
        url: 'https://a.example/',
        title: 't',
        network: [
          netEntry({ id: 'n1', method: 'GET', url: 'https://a.example/api/orders', ts: 100 }),
          netEntry({ id: 'n2', method: 'POST', url: 'https://a.example/api/orders', ts: 250 }),
          netEntry({ id: 'n3', method: 'POST', url: 'https://a.example/other', ts: 300 }),
        ],
      },
      10,
      false,
      undefined,
      undefined,
      { since: 150, method: 'POST', urlPattern: '/api/*' },
    );
    const netParsed = JSON.parse(netOut.text) as { count: number; nextSince?: number; entries: Array<{ id: string }> };
    expect(netParsed.count).toBe(1);
    expect(netParsed.entries[0]!.id).toBe('n2');
    expect(netParsed.nextSince).toBe(250);
  });
});


describe("导航证据与跨源过滤可信度", () => {
  it("console 默认当前文档时可隐藏旧错误并明示遗漏；历史模式保留 fromPreviousDocument", () => {
    const oldEntry = { ...consoleEntry({ id: 1, text: "old" }), navigationId: 1 } as WebConsoleEntry;
    const current = { ...consoleEntry({ id: 2, text: "current" }), navigationId: 2 } as WebConsoleEntry;
    const snap = { url: "https://a.example/", title: "t", navigationId: 2, console: [oldEntry, current] };
    const scoped = JSON.parse(formatConsoleResult(snap, 20, { includePreviousDocument: false }).text) as {
      entries: Array<{ id: number }>;
      previousDocumentOmittedCount: number;
      evidenceWarnings: string[];
    };
    expect(scoped.entries.map((entry) => entry.id)).toEqual([2]);
    expect(scoped.previousDocumentOmittedCount).toBe(1);
    expect(scoped.evidenceWarnings[0]).toContain("includePreviousDocument=true");
    const all = JSON.parse(formatConsoleResult(snap, 20, { includePreviousDocument: true }).text) as {
      entries: Array<{ id: number; fromPreviousDocument?: boolean; navigationId?: number }>;
    };
    expect(all.entries[0]).toMatchObject({ id: 1, navigationId: 1, fromPreviousDocument: true });
    expect(all.entries[1]!.fromPreviousDocument).toBeUndefined();
  });

  it("console errors 同样按文档过滤，旧 ReferenceError 不污染当前结论", () => {
    const out = JSON.parse(formatErrorEntriesResult(
      { url: "https://a.example/", title: "t", navigationId: 4 },
      [
        { text: "ReferenceError: old", ts: 1, navigationId: 3 },
        { text: "TypeError: current", ts: 2, navigationId: 4 },
      ],
      { includePreviousDocument: false },
    ).text) as {
      entries: string[];
      entryDetails: Array<{ text: string; ts: number; sourceKind: string; navigationId: number; fromPreviousDocument: boolean }>;
      items?: Array<Record<string, unknown>>;
      previousDocumentOmittedCount: number;
    };
    expect(out.entryDetails).toEqual([{
      text: "TypeError: current",
      ts: 2,
      sourceKind: "unknown",
      navigationId: 4,
      fromPreviousDocument: false,
    }]);
    expect(out.items).toEqual([{ text: "TypeError: current", ts: 2, navigationId: 4 }]);
    expect(out.entries).toEqual(["TypeError: current"]);
    expect(out.previousDocumentOmittedCount).toBe(1);
  });

  it("跨源过滤警告位于摘要首部，网络历史条目保留导航标记", () => {
    const old = { ...netEntry({ id: "old", navigationId: 1 } as Partial<WebNetworkEntry>), navigationId: 1 } as WebNetworkEntry;
    const current = { ...netEntry({ id: "current", navigationId: 2 } as Partial<WebNetworkEntry>), navigationId: 2 } as WebNetworkEntry;
    const out = formatNetworkResult(
      { url: "https://a.example/", title: "t", navigationId: 2, network: [old, current] },
      20,
      false,
      undefined,
      undefined,
      { includePreviousDocument: true, currentNavigationId: 2 },
      { crossOriginFilteredCount: 3, crossOriginFilteredHosts: ["b.example"] },
    );
    const parsed = JSON.parse(out.text) as {
      evidenceWarnings: string[];
      entries: Array<{ id: string; fromPreviousDocument?: boolean }>;
    };
    expect(parsed.evidenceWarnings[0]).toContain("不能据此断言");
    expect(parsed.entries[0]).toMatchObject({ id: "old", fromPreviousDocument: true });
    expect(out.text.indexOf("evidenceWarnings")).toBeLessThan(out.text.indexOf('"count"'));
  });

  it("Major #6：includeShape && !includeBody 省略原始 postData，非敏感键普通请求值也不泄漏", () => {
    const out = formatNetworkResult(
      {
        url: "https://a.example/app",
        title: "t",
        network: [
          netEntry({
            id: "req-1",
            method: "POST",
            url: "https://a.example/api/order",
            postData: '{"customer":"VAL_REQ_99","qty":2}',
          }),
        ],
      },
      10,
      false,
      new Map([["req-1", { body: '{"orderId":"RESP_VAL_77"}', base64Encoded: false } satisfies NetworkBodyOutcome]]),
      undefined,
      undefined,
      { includeShape: true },
    );
    expect(out.text).not.toContain("VAL_REQ_99");
    expect(out.text).not.toContain("RESP_VAL_77");
    const parsed = JSON.parse(out.text) as {
      entries: Array<{ postData?: string; body?: string; reqShape?: string; resShape?: string }>;
    };
    expect(parsed.entries[0]?.postData).toBeUndefined();
    expect(parsed.entries[0]?.body).toBeUndefined();
    expect(parsed.entries[0]?.reqShape).toBe("{customer: string, qty: number}");
    expect(parsed.entries[0]?.resShape).toBe("{orderId: string}");
  });

  it("P3-1：console 与 network 发生环形缓冲淘汰时回报 bufferCap、droppedCount 与 earliestRetainedId", () => {
    const conOut = formatConsoleResult(
      {
        url: "https://a.example/",
        title: "t",
        console: [{ id: 101, level: "log", text: "BUFLOG-100", ts: 1 }],
        consoleLogEvictedSeq: 100,
        consoleBufferCap: 300,
      },
      10,
    );
    expect(JSON.parse(conOut.text)).toMatchObject({
      bufferCap: 300,
      droppedCount: 100,
      earliestRetainedId: 101,
      evidenceWarnings: [expect.stringContaining("100")],
    });

    const netOut = formatNetworkResult(
      {
        url: "https://a.example/",
        title: "t",
        network: [netEntry({ id: "req-1050" })],
        bufferEarliestId: "req-1001",
        netEvictedSeq: 50,
        networkBufferCap: 1000,
      },
      10,
      false,
    );
    expect(JSON.parse(netOut.text)).toMatchObject({
      bufferCap: 1000,
      droppedCount: 50,
      earliestRetainedId: "req-1001",
      evidenceWarnings: [expect.stringContaining("50")],
    });

    // P2-8：outcome.truncated=true 时必须回传 bodyTruncated=true 且抑制 resShape 解析
    const truncOut = formatNetworkResult(
      { url: "https://a.example/", title: "t", network: [netEntry({ id: "req-tr" })] },
      10,
      false,
      new Map([["req-tr", { body: '{"a":1}', base64Encoded: false, truncated: true } satisfies NetworkBodyOutcome]]),
      undefined,
      undefined,
      { includeShape: true },
    );
    expect(JSON.parse(truncOut.text).entries[0]).toMatchObject({
      bodyTruncated: true,
      resShape: "(unparsed)",
    });
  });
});
