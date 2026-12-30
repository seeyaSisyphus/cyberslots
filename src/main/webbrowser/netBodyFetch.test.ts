/**
 * netBodyFetch 契约（§5.7 / I14 / I15 / I16）：
 *   1. 缓冲优先：有 body 的条目零 CDP 调用；只有 body 缺失且类型可取的才进 viaCdp；
 *   2. 失败分类是单一真源：12+ 个失败码各有判据与可行动文案，不得折叠成一句 cdp-error；
 *   3. 取体有界：并发 ≤4、单条 deadline、总预算、**首条超时即熔断**；
 *   4. 结果按输入顺序返回；超时类用假时钟，不以「测试超时」当红信号。
 *
 * 变异点（改坏这里会红）：
 *   - 一律重取（忽略 e.body）→ 第 1 组 fetchOne 调用数断言红；
 *   - 删掉 finished 跟踪 / 把 body-dropped 归到 entry-evicted → 第 2 组分类断言红；
 *   - 用 Promise.all 全量并发 → 第 3 组 peak > 4 红；
 *   - 去掉 withDeadline → 第 4 组 race 得到 'pending'（不靠测试超时）；
 *   - 首超后继续补发 → 第 4 组 fetchOne 调用数 > 1 红；
 *   - 去掉总预算 → 第 5 组 budget 条目变成 cdp 且调用数 10 红。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setMainLang } from '../i18n';
import { AGENT_NET_BODY_BUDGET, NET_BODY_BUDGET } from './netBuffer';

import {
  AUTO_BODY_MAX_BYTES_ASSET,
  AUTO_BODY_MAX_BYTES_DATA,
  NET_BODY_BUDGET_MS,
  NET_BODY_CONCURRENCY,
  NET_BODY_MAX_ERROR_CHARS,
  NET_BODY_TIMEOUT_MS,
  autoBodyMaxBytesForType,
  bodyFailureText,
  classifyNetBodyFailure,
  isTextMime,
  planNetBodyFetch,
  runNetBodyFetch,
  shouldAutoFetchBody,
  type NetBodyCandidate,
  type NetBodyClassifyContext,
  type NetBodyFailure,
  type NetBodyFetchResult,
} from './netBodyFetch';

function ctx(over: Partial<NetBodyClassifyContext> = {}): NetBodyClassifyContext {
  return {
    liveSessions: new Set(['S']),
    disabledSessions: new Set<string>(),
    mimeOf: () => 'application/json',
    isFinished: finishedIds(['a']),
    ...over,
  };
}

/** 结束集合注入：真实的 `(id, hop)` 记账在 netCapture.finishedKey，本文件只验分类口径。 */
function finishedIds(ids: Iterable<string>): (entry: NetBodyCandidate) => boolean {
  const done = new Set(ids);
  return (entry) => done.has(entry.id);
}

function entry(over: Partial<NetBodyCandidate> = {}): NetBodyCandidate {
  return { id: 'a', type: 'XHR', ...over };
}

function allFinished(entries: readonly NetBodyCandidate[]): Set<string> {
  return new Set(entries.map((e) => e.id));
}

/** 有限微任务后的哨兵：实现若永不 settle，race 得到 'pending' 而不是挂死到测试超时。 */
async function microtaskSentinel(): Promise<'pending'> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
  return 'pending';
}

afterEach(() => {
  vi.useRealTimers();
});

describe('isTextMime / shouldAutoFetchBody · 自动取体准入的单一真源', () => {
  it('isTextMime：文本类命中、二进制与缺失 mime 不命中', () => {
    for (const m of [
      'application/json',
      'text/html',
      'application/javascript',
      'application/ecmascript',
      'text/css',
      'text/csv',
      'application/graphql',
      'application/yaml',
      'application/x-www-form-urlencoded',
    ]) {
      expect(isTextMime(m)).toBe(true);
    }
    for (const m of ['', 'image/png', 'application/octet-stream', 'font/woff2', 'video/mp4', 'application/pdf']) {
      expect(isTextMime(m)).toBe(false);
    }
  });

  it('已知非文本 mime：自动取体前就返回（XHR/Fetch 也不例外）', () => {
    expect(shouldAutoFetchBody('XHR', 'image/png')).toBe(false);
    expect(shouldAutoFetchBody('Fetch', 'application/octet-stream')).toBe(false);
    expect(shouldAutoFetchBody('XHR', 'application/pdf')).toBe(false);
    expect(shouldAutoFetchBody('Document', 'font/woff2')).toBe(false);
  });

  it('文本 mime：XHR/Fetch/Document/Stylesheet/Script 都自动取', () => {
    expect(shouldAutoFetchBody('XHR', 'application/json')).toBe(true);
    expect(shouldAutoFetchBody('Fetch', 'text/plain')).toBe(true);
    expect(shouldAutoFetchBody('Document', 'text/html')).toBe(true);
    expect(shouldAutoFetchBody('Stylesheet', 'text/css')).toBe(true);
    expect(shouldAutoFetchBody('Script', 'application/javascript')).toBe(true);
  });

  it('缺 mime：只有 XHR/Fetch 才探取（其余类型无法证明是文本）', () => {
    expect(shouldAutoFetchBody('XHR', '')).toBe(true);
    expect(shouldAutoFetchBody('Fetch', '')).toBe(true);
    expect(shouldAutoFetchBody('Document', '')).toBe(false);
    expect(shouldAutoFetchBody('Stylesheet', '')).toBe(false);
    expect(shouldAutoFetchBody('Script', '')).toBe(false);
  });

  it('不在取体面的类型：即使文本 mime 也不取', () => {
    expect(shouldAutoFetchBody('Image', 'image/png')).toBe(false);
    expect(shouldAutoFetchBody('Media', 'text/plain')).toBe(false);
    expect(shouldAutoFetchBody('WebSocket', 'text/plain')).toBe(false);
    expect(shouldAutoFetchBody('Preflight', 'text/plain')).toBe(false);
  });

  it('已知原始体积超上限时不自动取体（Script/Stylesheet ≤256KiB，XHR/Fetch/Document ≤1MiB），且显式取体仍走 viaCdp', () => {
    expect(autoBodyMaxBytesForType('Script')).toBe(AUTO_BODY_MAX_BYTES_ASSET);
    expect(autoBodyMaxBytesForType('Stylesheet')).toBe(AUTO_BODY_MAX_BYTES_ASSET);
    expect(autoBodyMaxBytesForType('XHR')).toBe(AUTO_BODY_MAX_BYTES_DATA);
    expect(autoBodyMaxBytesForType('Fetch')).toBe(AUTO_BODY_MAX_BYTES_DATA);
    expect(autoBodyMaxBytesForType('Document')).toBe(AUTO_BODY_MAX_BYTES_DATA);

    expect(shouldAutoFetchBody('Script', 'application/javascript', AUTO_BODY_MAX_BYTES_ASSET)).toBe(true);
    expect(shouldAutoFetchBody('Script', 'application/javascript', AUTO_BODY_MAX_BYTES_ASSET + 1)).toBe(false);
    expect(shouldAutoFetchBody('Stylesheet', 'text/css', 41_300_000)).toBe(false);
    expect(shouldAutoFetchBody('XHR', 'application/json', AUTO_BODY_MAX_BYTES_DATA)).toBe(true);
    expect(shouldAutoFetchBody('XHR', 'application/json', AUTO_BODY_MAX_BYTES_DATA + 1)).toBe(false);
    expect(shouldAutoFetchBody('Document', 'text/html', AUTO_BODY_MAX_BYTES_DATA + 1)).toBe(false);

    // 跳过自动取体后，条目不写 body / bodyTruncated，显式 planNetBodyFetch 仍路由到 viaCdp
    const skipped = entry({ id: 'big-js', type: 'Script' });
    const plan = planNetBodyFetch([skipped], ctx({ isFinished: finishedIds(['big-js']), mimeOf: () => 'application/javascript' }));
    expect(plan.items[0]).toEqual({ id: 'big-js', source: 'cdp' });
    expect(plan.viaCdp.map((e) => e.id)).toEqual(['big-js']);
  });
});

describe('classifyNetBodyFailure · 失败码单一真源', () => {
  it('entry-evicted：条目已不在缓冲里', () => {
    expect(classifyNetBodyFailure(undefined, ctx())).toEqual({ code: 'entry-evicted' });
  });

  it('body-dropped：正文因预算被丢（bodyTruncated 且无 body）', () => {
    expect(classifyNetBodyFailure(entry({ bodyTruncated: true }), ctx())).toEqual({ code: 'body-dropped' });
  });

  it('正文回收按真实原因分类，并保留实际页签预算', () => {
    // 变异点：所有 bodyTruncated 仍折叠成 body-dropped → 下面四个 code 断言红；
    // 丢掉 bodyDropBudgetBytes → 2/8MiB 文案测试红。
    expect(classifyNetBodyFailure(entry({
      bodyTruncated: true,
      bodyDropReason: 'tab-budget',
      bodyDropBudgetBytes: AGENT_NET_BODY_BUDGET,
    }), ctx())).toEqual({ code: 'body-dropped', budgetBytes: AGENT_NET_BODY_BUDGET });
    expect(classifyNetBodyFailure(entry({ bodyTruncated: true, bodyDropReason: 'old-document' }), ctx()))
      .toEqual({ code: 'old-document' });
    expect(classifyNetBodyFailure(entry({ bodyTruncated: true, bodyDropReason: 'stream-dropped', bodyDropBudgetBytes: 128 }), ctx()))
      .toEqual({ code: 'stream-dropped', budgetBytes: 128 });
    expect(classifyNetBodyFailure(entry({ bodyTruncated: true, bodyDropReason: 'global-pressure' }), ctx()))
      .toEqual({ code: 'global-pressure' });
  });

  it('bodyTruncated 但仍有正文 → 缓冲优先，不算失败', () => {
    expect(classifyNetBodyFailure(entry({ bodyTruncated: true, body: 'partial' }), ctx())).toBeNull();
  });

  it('still-loading：未收到 loadingFinished', () => {
    expect(classifyNetBodyFailure(entry({ id: 'b' }), ctx())).toEqual({ code: 'still-loading' });
  });

  it('binary：mime 非文本', () => {
    expect(classifyNetBodyFailure(entry(), ctx({ mimeOf: () => 'image/png' }))).toEqual({
      code: 'binary',
      detail: 'image/png',
    });
  });

  it('binary：base64Encoded 且 mime 非文本 / 缺失', () => {
    expect(classifyNetBodyFailure(entry({ base64Encoded: true }), ctx({ mimeOf: () => '' }))).toEqual({
      code: 'binary',
      detail: undefined,
    });
    // 文本 mime 的 base64 是编码而非二进制 → 仍可取体
    expect(classifyNetBodyFailure(entry({ base64Encoded: true }), ctx())).toBeNull();
  });

  it('type-unsupported：图片/字体/媒体/预检/长连接类型不提供正文', () => {
    for (const type of ['Image', 'Font', 'Media', 'Preflight', 'WebSocket', 'EventSource']) {
      expect(classifyNetBodyFailure(entry({ type }), ctx())).toEqual({ code: 'type-unsupported' });
    }
  });

  it('session-gone：子 target 已分离（liveSessions 不再含它）', () => {
    expect(classifyNetBodyFailure(entry({ sessionId: 'GONE' }), ctx())).toEqual({ code: 'session-gone' });
  });

  it('session-unsupported：子 target 未启用 Network 域', () => {
    expect(
      classifyNetBodyFailure(
        entry({ sessionId: 'D' }),
        ctx({ liveSessions: new Set(['S', 'D']), disabledSessions: new Set(['D']) }),
      ),
    ).toEqual({ code: 'session-unsupported' });
  });

  it('capture-not-ready：采集未就绪（不触发 ensure）', () => {
    expect(classifyNetBodyFailure(entry(), ctx({ captureReady: false }))).toEqual({ code: 'capture-not-ready' });
  });

  it('request-failed：条目带网络错误（不是 cdp-error）', () => {
    expect(classifyNetBodyFailure(entry({ error: 'net::ERR_FAILED' }), ctx())).toEqual({
      code: 'request-failed',
      detail: 'net::ERR_FAILED',
    });
  });

  it('可正常取体 → null', () => {
    expect(classifyNetBodyFailure(entry(), ctx())).toBeNull();
  });
});

describe('planNetBodyFetch · 缓冲优先与分流', () => {
  it('有正文的条目直接出，不进 viaCdp（零 CDP）', () => {
    const plan = planNetBodyFetch([entry({ body: 'hello' })], ctx({ isFinished: finishedIds([]) }));
    expect(plan.viaCdp).toEqual([]);
    expect(plan.items).toEqual([{ id: 'a', source: 'buffer', body: 'hello' }]);
  });

  it('与输入同序：buffer / failed / cdp 各归各位，viaCdp 只含待取条目', () => {
    const present = [
      entry({ id: 'a', body: 'A' }),
      entry({ id: 'b' }), // finished 只含 a → still-loading
      entry({ id: 'c' }),
    ];
    const plan = planNetBodyFetch(present, ctx({ isFinished: finishedIds(['a', 'c']) }));
    expect(plan.items.map((i) => i.source)).toEqual(['buffer', 'failed', 'cdp']);
    expect(plan.items[1]?.failure).toEqual({ code: 'still-loading' });
    expect(plan.viaCdp.map((e) => e.id)).toEqual(['c']);
  });
});

describe('runNetBodyFetch · 缓冲优先', () => {
  it('全是缓冲命中时不调用 fetchOne', async () => {
    const plan = planNetBodyFetch([entry({ body: 'A' }), entry({ id: 'b', body: 'B' })], ctx());
    const fetchOne = vi.fn<() => Promise<NetBodyFetchResult | undefined>>();
    const outcomes = await runNetBodyFetch(plan, fetchOne);
    expect(fetchOne).not.toHaveBeenCalled();
    expect(outcomes.map((o) => o.body)).toEqual(['A', 'B']);
  });
});

describe('runNetBodyFetch · 取体与顺序', () => {
  it('成功取体按输入顺序返回（fetchOne 乱序 resolve 也不打乱结果）', async () => {
    const present = [entry({ id: 'a' }), entry({ id: 'b' }), entry({ id: 'c' })];
    const plan = planNetBodyFetch(present, ctx({ isFinished: finishedIds(allFinished(present)) }));
    const outcomes = await runNetBodyFetch(plan, async (e) => {
      if (e.id === 'a') await new Promise((resolve) => setTimeout(resolve, 5));
      return { body: `body-${e.id}` };
    });
    expect(outcomes.map((o) => o.id)).toEqual(['a', 'b', 'c']);
    expect(outcomes.map((o) => o.body)).toEqual(['body-a', 'body-b', 'body-c']);
    expect(outcomes.every((o) => o.source === 'cdp')).toBe(true);
  });

  it('并发峰值 ≤ 4（全量 Promise.all 会超过）', async () => {
    const present = Array.from({ length: 8 }, (_, i) => entry({ id: `r${i}` }));
    const plan = planNetBodyFetch(present, ctx({ isFinished: finishedIds(allFinished(present)) }));
    let inflight = 0;
    let peak = 0;
    const outcomes = await runNetBodyFetch(plan, async (e) => {
      inflight++;
      peak = Math.max(peak, inflight);
      await Promise.resolve();
      inflight--;
      return { body: e.id };
    });
    expect(peak).toBe(NET_BODY_CONCURRENCY);
    expect(peak).toBeLessThanOrEqual(4);
    expect(outcomes.every((o) => o.body?.startsWith('r'))).toBe(true);
  });

  it('fetchOne reject → cdp-error（保留裁剪后的错误正文）', async () => {
    const present = [entry({ id: 'a' })];
    const plan = planNetBodyFetch(present, ctx({ isFinished: finishedIds(allFinished(present)) }));
    const outcomes = await runNetBodyFetch(plan, async () => {
      throw new Error('No resource with given identifier');
    });
    expect(outcomes[0]?.source).toBe('failed');
    expect(outcomes[0]?.failure?.code).toBe('cdp-error');
    expect(outcomes[0]?.failure?.detail).toContain('No resource');
  });

  it('fetchOne 返回无正文 → cdp-error（不静默当成功）', async () => {
    const present = [entry({ id: 'a' })];
    const plan = planNetBodyFetch(present, ctx({ isFinished: finishedIds(allFinished(present)) }));
    const outcomes = await runNetBodyFetch(plan, async () => undefined);
    expect(outcomes[0]?.failure).toEqual({ code: 'cdp-error', detail: 'CDP 未返回正文' });
  });

  it('fetchOne 返回类型化失败（取体期间续跳）→ 原样采用，不折叠成 cdp-error', async () => {
    const present = [entry({ id: 'a' })];
    const plan = planNetBodyFetch(present, ctx({ isFinished: finishedIds(allFinished(present)) }));
    const outcomes = await runNetBodyFetch(plan, async () => ({
      body: '',
      failure: { code: 'still-loading' as const },
    }));
    expect(outcomes[0]?.source).toBe('failed');
    expect(outcomes[0]?.failure).toEqual({ code: 'still-loading' });
    expect(outcomes[0]?.body).toBeUndefined();
    // 变异点：删 res.failure 分支 → 走到 `typeof res.body === 'string'` 成功分支（body=''）→ 断言红；
    // 若把类型化失败折叠成 cdp-error → failure 断言红。
  });
});

describe('runNetBodyFetch · 超时 / 熔断 / 预算', () => {
  it('单条超时 → timeout，且首超后不再发起新命令（假时钟，不靠测试超时）', async () => {
    vi.useFakeTimers();
    const present = Array.from({ length: 10 }, (_, i) => entry({ id: `r${i}` }));
    const plan = planNetBodyFetch(present, ctx({ isFinished: finishedIds(allFinished(present)) }));
    const fetchOne = vi.fn(
      (_e: NetBodyCandidate) => new Promise<NetBodyFetchResult | undefined>(() => { /* 永不 settle */ }),
    );

    const pending = runNetBodyFetch(plan, fetchOne, { concurrency: 1 });
    await vi.advanceTimersByTimeAsync(NET_BODY_TIMEOUT_MS);
    // 不用「测试超时」当红信号：没有 withDeadline 时 sentinel 会在有限微任务后返回 'pending'。
    const verdict = await Promise.race([pending.then(() => 'settled' as const), microtaskSentinel()]);
    expect(verdict).toBe('settled');

    const outcomes = await pending;
    expect(outcomes[0]?.failure?.code).toBe('timeout');
    expect(outcomes.slice(1).every((o) => o.failure?.code === 'circuit-open')).toBe(true);
    expect(fetchOne).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('总预算用尽 → 剩余条目 budget，不再发起命令（注入时钟）', async () => {
    const present = Array.from({ length: 10 }, (_, i) => entry({ id: `r${i}` }));
    const plan = planNetBodyFetch(present, ctx({ isFinished: finishedIds(allFinished(present)) }));
    let clock = 0;
    const fetchOne = vi.fn(async (e: NetBodyCandidate) => {
      clock += 1_000;
      return { body: e.id };
    });

    const outcomes = await runNetBodyFetch(plan, fetchOne, { concurrency: 1, now: () => clock });

    // 每次取体让时钟 +1s：第 6 次结束时已到 6s 预算，其后 4 条直接 budget。
    expect(fetchOne).toHaveBeenCalledTimes(6);
    expect(outcomes.slice(0, 6).every((o) => o.source === 'cdp')).toBe(true);
    expect(outcomes.slice(6).every((o) => o.failure?.code === 'budget')).toBe(true);
    expect(NET_BODY_BUDGET_MS).toBe(6_000);
  });
});

describe('bodyFailureText · 可行动文案', () => {
  const codes: NetBodyFailure[] = [
    { code: 'entry-evicted' },
    { code: 'body-dropped' },
    { code: 'old-document' },
    { code: 'stream-dropped' },
    { code: 'global-pressure' },
    { code: 'still-loading' },
    { code: 'binary', detail: 'image/png' },
    { code: 'type-unsupported' },
    { code: 'session-gone' },
    { code: 'session-unsupported' },
    { code: 'capture-not-ready' },
    { code: 'timeout' },
    { code: 'budget' },
    { code: 'circuit-open' },
    { code: 'cdp-error', detail: 'x'.repeat(500) },
    { code: 'request-failed', detail: 'net::ERR_FAILED' },
  ];

  it('每个失败码都有非空文案', () => {
    for (const failure of codes) {
      expect(bodyFailureText(failure).length).toBeGreaterThan(0);
    }
  });

  it('binary 带 mime；timeout 说明单条上限；cdp-error 截断到 120 字符', () => {
    expect(bodyFailureText({ code: 'binary', detail: 'image/png' })).toContain('image/png');
    expect(bodyFailureText({ code: 'timeout' })).toContain('2s');
    const text = bodyFailureText({ code: 'cdp-error', detail: 'x'.repeat(500) });
    expect(text).toBe(`CDP 错误：${'x'.repeat(NET_BODY_MAX_ERROR_CHARS)}`);
  });

  it('预算文案区分 agent 2MiB / user 8MiB，旧文档与全局压力绝不冒充 8MB', () => {
    const agent = bodyFailureText({ code: 'body-dropped', budgetBytes: AGENT_NET_BODY_BUDGET });
    const user = bodyFailureText({ code: 'body-dropped', budgetBytes: NET_BODY_BUDGET });
    const oldDocument = bodyFailureText({ code: 'old-document' });
    const stream = bodyFailureText({ code: 'stream-dropped', budgetBytes: 128 });
    const global = bodyFailureText({ code: 'global-pressure' });
    expect(agent).toContain('2 MiB');
    expect(agent).not.toContain('8 MiB');
    expect(user).toContain('8 MiB');
    expect(oldDocument).toContain('旧文档');
    expect(oldDocument).not.toMatch(/8\s*(?:MiB|MB)/);
    expect(stream).toContain('流帧');
    expect(stream).toContain('128');
    expect(global).toContain('全局');
    expect(global).not.toMatch(/8\s*(?:MiB|MB)/);
  });

  it('budget 与 circuit-open 同文案；request-failed 带脱敏后的错误正文', () => {
    expect(bodyFailureText({ code: 'budget' })).toBe(bodyFailureText({ code: 'circuit-open' }));
    expect(bodyFailureText({ code: 'request-failed', detail: 'net::ERR_FAILED' })).toContain('net::ERR_FAILED');
  });

  it('cdp-error / request-failed 的 detail 出口脱敏：URL query token 与 Bearer 不泄露', () => {
    const detail = 'GET https://a.example/x?token=abcdef&q=1 failed Bearer abcdefghij';
    for (const code of ['cdp-error', 'request-failed'] as const) {
      const text = bodyFailureText({ code, detail });
      expect(text).not.toContain('abcdef');
      expect(text).not.toContain('token=');
      expect(text).toContain('https://a.example/x');
      expect(text).toContain('Bearer ');
    }
  });

  afterEach(() => {
    setMainLang('zh');
  });

  it('mainLang=en 时各失败码返回英文可行动文案', () => {
    setMainLang('en');
    expect(bodyFailureText({ code: 'timeout' })).toBe('Fetching body timed out (2s); entry skipped');
    expect(bodyFailureText({ code: 'cdp-error', detail: 'bad frame' })).toBe('CDP error: bad frame');
    expect(bodyFailureText({ code: 'request-failed', detail: 'net::ERR_ABORTED' })).toBe(
      'Request failed: net::ERR_ABORTED',
    );
    expect(bodyFailureText({ code: 'binary', detail: 'image/png' })).toBe(
      'Binary response (mime image/png); body omitted',
    );
    expect(bodyFailureText({ code: 'unknown' as never })).toBe('Response body unavailable');
  });

  it('P2-7：effectiveResponseMime 回退 content-type 头，decodeUnknownBase64Text 仅放行无 NUL 合法 UTF-8', async () => {
    const { decodeUnknownBase64Text, effectiveResponseMime } = await import('./netBodyFetch');
    expect(effectiveResponseMime('', { 'Content-Type': 'application/json; charset=utf-8' })).toBe('application/json');
    expect(effectiveResponseMime('text/plain', { 'content-type': 'application/json' })).toBe('text/plain');
    expect(effectiveResponseMime(undefined, {})).toBe('');

    const jsonB64 = Buffer.from('{"mocked":true}', 'utf8').toString('base64');
    expect(decodeUnknownBase64Text(jsonB64, false)).toBe('{"mocked":true}');
    const binB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]).toString('base64');
    expect(decodeUnknownBase64Text(binB64, false)).toBeNull();
    // P2-7 / P3-1：无 NUL 的 ASCII PDF/PEM 同样 fail-closed 拒解；直报 MIME 带参数亦剥离归一化
    const pdfB64 = Buffer.from('%PDF-1.4\n1 0 obj\n%%EOF', 'latin1').toString('base64');
    expect(decodeUnknownBase64Text(pdfB64, false)).toBeNull();
    const pemB64 = Buffer.from('-----BEGIN CERTIFICATE-----\nAAAA', 'latin1').toString('base64');
    expect(decodeUnknownBase64Text(pemB64, false)).toBeNull();
    expect(effectiveResponseMime('application/octet-stream; note=text/plain', {})).toBe('application/octet-stream');
  });
});
