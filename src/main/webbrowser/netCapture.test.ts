/**
 * netCapture 契约（§5.7 / I14-I16）：网络事件处理的「结束标记 / 复合 id 路由 / postData 守卫 /
 * 缓冲优先取体」—— 这些逻辑从 `WebBrowserService` 搬进叶子模块后可直接单测（无需 Chrome / Electron）。
 *
 * 每条用例都写了**变异点与预期红**（契约 203）：把实现改回旧行为/删守卫，对应断言必红；
 * 超时类不靠「测试超时」当信号（用 deferred + 手动 resolve 控制 await 窗口）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const maskSpy = vi.hoisted(() => ({ fn: null as null | ReturnType<typeof vi.fn> }));
vi.mock('@shared/sensitiveText', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/sensitiveText')>();
  const wrapped = vi.fn(actual.maskSensitiveInlineText);
  maskSpy.fn = wrapped;
  return { ...actual, maskSensitiveInlineText: wrapped };
});

import type { WebNetworkEntry } from '../../shared/webBrowser';
import { CDP_NET_ENABLE_PARAMS } from './captureDebugger';
import {
  AGENT_NET_BODY_BUDGET,
  ByteWatermarkGate,
  GLOBAL_NET_BODY_BUDGET,
  GLOBAL_NET_BODY_TARGET,
  GLOBAL_TRIM_STEP_BYTES,
  NET_LOG_CAP,
  POST_DATA_MAX,
} from './netBuffer';
import {
  SUBTARGET_ENABLE_TIMEOUT_MS,
  clearNetBuffers,
  collectNetworkBodies,
  dropPreviousDocumentNetBodies,
  finishedKey,
  onAttachedToTarget,
  onNetEventSourceMessage,
  onNetExtraInfo,
  onNetFailed,
  onNetFinished,
  onNetRequest,
  onNetResponse,
  onNetWebSocketClosed,
  onNetWebSocketFrame,
  purgeNetEntryMeta,
  reclaimTabNetBodies,
  reclaimWebGroupsMemory,
  trimGlobalGroupsNetBodies,
  trimNetLog,
  type NetCaptureEntry,
  type NetCaptureTab,
} from './netCapture';

afterEach(() => {
  vi.useRealTimers();
});

function entry(over: Partial<NetCaptureEntry> = {}): NetCaptureEntry {
  return { id: '1', method: 'GET', url: 'https://a.example/', type: 'XHR', reqHeaders: {}, ts: 1, ...over };
}

function tab(over: Partial<NetCaptureTab> = {}): NetCaptureTab {
  return {
    netLog: [],
    netMime: new Map(),
    netExtra: new Map(),
    netSessions: new Map(),
    netDisabledSessions: new Set(),
    netFinished: new Set(),
    netHop: new Map(),
    netBodyBytes: 0,
    netNavPending: false,
    captureReady: true,
    dbg: null,
    ...over,
  };
}

type SendCommand = (method: string, params: Record<string, unknown>, sessionId?: string) => unknown;
type FakeDbg = { isAttached: () => boolean; sendCommand: ReturnType<typeof vi.fn> };

function fakeDbg(impl: SendCommand = () => undefined): FakeDbg {
  return {
    isAttached: () => true,
    sendCommand: vi.fn(async (method: string, params: Record<string, unknown>, sessionId?: string) =>
      impl(method, params, sessionId)),
  };
}

function attach(t: NetCaptureTab, d: FakeDbg): void {
  t.dbg = d as unknown as Electron.Debugger;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function unavailableOf(outcome: unknown): string {
  return (outcome as { unavailable: string }).unavailable;
}

describe('onNetRequest · 条目与归属', () => {
  it('子 target 复合 id 建条目时带归属；postData 按单条上限截断', () => {
    const t = tab();
    t.netSessions.set('S', 'worker');
    const pushed: WebNetworkEntry[] = [];
    onNetRequest(t, {
      requestId: 'S:9',
      type: 'XHR',
      request: { method: 'POST', url: 'https://a.example/x', postData: 'p'.repeat(POST_DATA_MAX + 10) },
    }, (e) => pushed.push(e));
    const e = t.netLog[0];
    expect(e?.id).toBe('S:9');
    expect(e?.sessionId).toBe('S');
    expect(e?.targetKind).toBe('worker');
    expect(e?.postData).toHaveLength(POST_DATA_MAX);
    expect(pushed).toHaveLength(1);
    // 变异点：postData 不 slice → 长度断言红；entryScope 传空 map → sessionId/targetKind 断言红。
  });

  it('重定向续跳：清掉上一跳的结束标记/正文/请求体/mime/error，并递增 hop', () => {
    const t = tab();
    const e = entry({ id: 'r', method: 'POST', postData: 'old-body' });
    e.body = 'old-response';
    e.bodyTruncated = true;
    e.error = 'old-error';
    t.netLog.push(e);
    t.netBodyBytes = 'old-response'.length;
    t.netFinished.add(finishedKey('r', 0));
    t.netMime.set('r', 'text/plain');
    onNetRequest(t, { requestId: 'r', request: { url: 'https://a.example/next', method: 'GET' } }, () => undefined);
    expect(t.netFinished.has(finishedKey('r', 1))).toBe(false);
    expect(t.netFinished.has(finishedKey('r', 0))).toBe(false);
    expect(e.body).toBeUndefined();
    expect(e.bodyTruncated).toBeUndefined();
    expect(e.postData).toBeUndefined();
    expect(e.error).toBeUndefined();
    expect(t.netMime.has('r')).toBe(false);
    expect(t.netHop.get('r')).toBe(1);
    expect(t.netBodyBytes).toBe(0); // 清正文必须同步扣账（审核 P1）
    // 变异点：续跳只清 netFinished → 正文/请求体断言红；不递增 hop → hop 断言红；
    // 结束标记按 id（不带 hop）记 → 第一处断言红（新 hop 继承上一跳的「已结束」）。
  });
});

describe('onNetExtraInfo / onNetResponse · 头归属与单跳语义', () => {
  it('responseReceivedExtraInfo 先到：responseReceived 不得覆盖 Set-Cookie（整幅替换 + ExtraInfo 优先）', () => {
    const t = tab();
    const e = entry({ id: 'x', type: 'XHR' });
    t.netLog.push(e);
    onNetExtraInfo(
      t,
      { requestId: 'x', headers: { 'set-cookie': 'sid=1', 'x-extra': 'e' }, statusCode: 200 },
      'res',
      () => undefined,
    );
    onNetResponse(t, {
      requestId: 'x',
      response: { url: 'https://a.example/', status: 200, headers: { 'content-type': 'application/json' } },
    }, () => undefined);
    expect(e.status).toBe(200);
    expect(e.resHeaders).toEqual({
      'content-type': 'application/json',
      'set-cookie': 'sid=1',
      'x-extra': 'e',
    });
    // 变异点：onNetResponse 里写 `e.resHeaders = p.response.headers`（整幅覆盖）→ set-cookie 断言红；
    // ExtraInfo 改为到达即并入（不等 responseReceived 对账）→ 本用例仍绿，但下一条「旧 hop 迟到」会红。
  });

  it('重定向多跳：status/resHeaders 单跳替换，不叠加上一跳的响应头与 Set-Cookie', () => {
    const t = tab();
    const e = entry({ id: 'r', type: 'Document', url: 'https://a.example/' });
    t.netLog.push(e);
    onNetExtraInfo(t, { requestId: 'r', headers: { 'set-cookie': 'hop0=1' }, statusCode: 302 }, 'res', () => undefined);
    onNetResponse(t, {
      requestId: 'r',
      response: { url: 'https://a.example/', status: 302, headers: { location: '/next' } },
    }, () => undefined);
    expect(e.resHeaders).toEqual({ location: '/next', 'set-cookie': 'hop0=1' });

    onNetRequest(t, {
      requestId: 'r',
      type: 'Document',
      redirectResponse: { status: 302, headers: { location: '/next' } },
      request: { url: 'https://a.example/next', method: 'GET', headers: { accept: 'text/html' } },
    }, () => undefined);
    expect(t.netHop.get('r')).toBe(1);
    // 上一跳的 Set-Cookie 不得残留到新 hop（单跳语义：整幅替换而不是 {...old, ...redirect}）
    expect(e.resHeaders).toEqual({ location: '/next' });

    onNetResponse(t, {
      requestId: 'r',
      response: { url: 'https://a.example/next', status: 200, headers: { 'content-type': 'text/html' } },
    }, () => undefined);
    expect(e.status).toBe(200);
    expect(e.resHeaders).toEqual({ 'content-type': 'text/html' });
    // 变异点：续跳 `resHeaders = {...existing.resHeaders, ...redirect.headers}` → 第二处断言红；
    // onNetResponse 合并而不是替换 → 第三处断言红（上一跳 location 残留）。
  });

  it('旧 hop 迟到的 responseReceivedExtraInfo：statusCode 对不上 → 丢弃，不污染新 hop', () => {
    const t = tab();
    const e = entry({ id: 'r', type: 'Document', url: 'https://a.example/' });
    t.netLog.push(e);
    onNetResponse(t, {
      requestId: 'r',
      response: { url: 'https://a.example/', status: 302, headers: { location: '/next' } },
    }, () => undefined);
    onNetRequest(t, {
      requestId: 'r',
      redirectResponse: { status: 302, headers: { location: '/next' } },
      request: { url: 'https://a.example/next' },
    }, () => undefined);
    // 上一跳的响应 ExtraInfo 现在才到（hop 已推进到 1，本跳真实响应是 200）
    onNetExtraInfo(
      t,
      { requestId: 'r', headers: { 'set-cookie': 'stale=1' }, statusCode: 302 },
      'res',
      () => undefined,
    );
    onNetResponse(t, {
      requestId: 'r',
      response: { url: 'https://a.example/next', status: 200, headers: { 'content-type': 'text/html' } },
    }, () => undefined);
    expect(e.resHeaders).toEqual({ 'content-type': 'text/html' });
    expect(e.resHeaders?.['set-cookie']).toBeUndefined();
    // 变异点：onNetExtraInfo 的 res 分支改成「到达即并入」→ stale Set-Cookie 进新 hop → 两处断言红；
    // takePendingRes 不比对 statusCode → 同样红。
  });

  it('ExtraInfo 早到暂存/重放：请求侧先于 requestWillBeSent；下一跳早到在续跳时重放', () => {
    const t = tab();
    // 早于 requestWillBeSent：暂存 → 建条目时重放
    onNetExtraInfo(t, { requestId: 'q', headers: { cookie: 'a=1' } }, 'req', () => undefined);
    onNetRequest(t, {
      requestId: 'q',
      request: { url: 'https://a.example/', headers: { 'user-agent': 'ua' } },
    }, () => undefined);
    const e = t.netLog[0];
    expect(e?.reqHeaders).toEqual({ 'user-agent': 'ua', cookie: 'a=1' });

    // 下一跳的请求侧 ExtraInfo 早于续跳到达：暂存给 hop 1，不得污染当前 hop
    onNetExtraInfo(t, { requestId: 'q', headers: { cookie: 'b=2' } }, 'req', () => undefined);
    expect(e?.reqHeaders).toEqual({ 'user-agent': 'ua', cookie: 'a=1' });
    onNetRequest(t, {
      requestId: 'q',
      redirectResponse: { status: 302, headers: {} },
      request: { url: 'https://a.example/next', headers: { 'user-agent': 'ua' } },
    }, () => undefined);
    expect(t.netHop.get('q')).toBe(1);
    expect(e?.reqHeaders).toEqual({ 'user-agent': 'ua', cookie: 'b=2' });
    // 变异点：续跳不重放本跳早到的 ExtraInfo → 第二处断言红（第二跳起 Cookie 概率性丢失）；
    // 同跳重复 ExtraInfo 直接并入 → 上一处（不污染当前 hop）断言红。
  });

  it('responseReceived 缺失：loadingFinished 兜底并入本跳 ExtraInfo（不丢 Set-Cookie）', async () => {
    const t = tab();
    const e = entry({ id: 'f', type: 'Image', url: 'https://a.example/i.png' });
    t.netLog.push(e);
    onNetExtraInfo(t, { requestId: 'f', headers: { 'set-cookie': 's=1' }, statusCode: 200 }, 'res', () => undefined);
    const pushed: WebNetworkEntry[] = [];
    await onNetFinished(t, { requestId: 'f' }, (x) => pushed.push(x));
    expect(e.resHeaders).toEqual({ 'set-cookie': 's=1' });
    expect(pushed.some((p) => p.resHeaders?.['set-cookie'] === 's=1')).toBe(true);
    // 变异点：删 onNetFinished 里的 takePendingRes 兜底 → 两处断言红（Set-Cookie 永久停在暂存里）。
  });

  it('本跳 responseReceived 缺失 + 上一跳迟到的 ExtraInfo：finished 兜底也不污染新 hop', async () => {
    const t = tab();
    const e = entry({ id: 'r', type: 'Image', url: 'https://a.example/' });
    t.netLog.push(e);
    // hop 0 的 responseReceived 漏采，直接续跳到 hop 1（redirect 基线 status=302）
    onNetRequest(t, {
      requestId: 'r',
      redirectResponse: { status: 302, headers: { location: '/next' } },
      request: { url: 'https://a.example/next' },
    }, () => undefined);
    // 上一跳的响应 ExtraInfo 迟到（hop 已是 1）
    onNetExtraInfo(
      t,
      { requestId: 'r', headers: { 'set-cookie': 'stale=1' }, statusCode: 302 },
      'res',
      () => undefined,
    );
    await onNetFinished(t, { requestId: 'r' }, () => undefined);
    expect(e.resHeaders).toEqual({ location: '/next' });
    expect(e.resHeaders?.['set-cookie']).toBeUndefined();
    // 变异点：finished 兜底把 redirect 基线 status 当「真响应状态」对账（verified 恒 true）
    // → stale Set-Cookie 被采用 → 两处断言红。
  });
});

describe('onNetResponse 先到的 partial stub · 同跳补全', () => {
  it('无 redirectResponse：requestWillBeSent 只补请求面，保留 status/resHeaders/mime/正文/结束标记，不 hop+1', () => {
    const t = tab();
    const pushed: WebNetworkEntry[] = [];
    onNetResponse(t, {
      requestId: 'p',
      type: 'XHR',
      response: {
        url: 'https://a.example/api',
        status: 201,
        headers: { 'content-type': 'application/json' },
        mimeType: 'application/json',
      },
    }, (e) => pushed.push(e));
    const stub = t.netLog[0]!;
    expect(stub.partial).toBe(true);
    expect(stub.method).toBe('?');
    // 响应面已落定：模拟正文已取到 + 结束标记已记（这两项都属响应面，补全不得清）
    stub.body = '{"ok":1}';
    t.netBodyBytes = stub.body.length;
    t.netFinished.add(finishedKey('p', 0));

    onNetRequest(t, {
      requestId: 'p',
      type: 'XHR',
      request: {
        url: 'https://a.example/api?x=1',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-note': 'hi' },
      },
    }, (e) => pushed.push(e));

    expect(t.netLog).toHaveLength(1); // 不得另建条目
    expect(t.netHop.has('p')).toBe(false); // 同跳：绝不 hop+1
    expect(stub.partial).toBeUndefined(); // stub 标记撤销（真方法/真头已到）
    expect(stub.method).toBe('POST');
    expect(stub.url).toBe('https://a.example/api?x=1');
    expect(stub.reqHeaders).toEqual({ 'content-type': 'application/json', 'x-note': 'hi' });
    // 响应面一个字节都不动
    expect(stub.status).toBe(201);
    expect(stub.resHeaders).toEqual({ 'content-type': 'application/json' });
    expect(t.netMime.get('p')).toBe('application/json');
    expect(stub.body).toBe('{"ok":1}');
    expect(t.netBodyBytes).toBe('{"ok":1}'.length);
    expect(t.netFinished.has(finishedKey('p', 0))).toBe(true);
    expect(pushed.at(-1)?.method).toBe('POST');
    // 变异点：把 partial stub 也当续跳（hop+1 / clearResponseBody / 清 status+resHeaders+mime /
    // clearFinishedOf）→ netHop、status、resHeaders、netMime、body、netFinished 六处断言红
    // （真机表现：极端时序下响应面整条丢失，面板显示「未收到响应」）。
  });

  it('同跳补全保留早到 ExtraInfo 的请求头；随后真续跳仍按 redirectResponse 走 hop+1', () => {
    const t = tab();
    onNetResponse(t, {
      requestId: 'r',
      type: 'Document',
      response: {
        url: 'https://a.example/',
        status: 302,
        headers: { location: '/next' },
        mimeType: 'text/html',
      },
    }, () => undefined);
    // 请求侧 ExtraInfo 早于 requestWillBeSent 到达（Cookie 只在那边）
    onNetExtraInfo(t, { requestId: 'r', headers: { cookie: 'sid=1' } }, 'req', () => undefined);
    onNetRequest(t, {
      requestId: 'r',
      type: 'Document',
      request: { url: 'https://a.example/', method: 'GET', headers: { 'user-agent': 'ua' } },
    }, () => undefined);
    const e = t.netLog[0]!;
    expect(e.reqHeaders).toEqual({ 'user-agent': 'ua', cookie: 'sid=1' });
    expect(e.status).toBe(302);
    expect(e.resHeaders).toEqual({ location: '/next' });
    expect(t.netHop.has('r')).toBe(false);

    // 真正的重定向：redirectResponse 存在 → 续跳照旧（hop+1、响应面让位给本跳基线）
    onNetRequest(t, {
      requestId: 'r',
      type: 'Document',
      redirectResponse: { status: 302, headers: { location: '/next' } },
      request: { url: 'https://a.example/next', method: 'GET', headers: { accept: 'text/html' } },
    }, () => undefined);
    expect(t.netHop.get('r')).toBe(1);
    expect(e.url).toBe('https://a.example/next');
    expect(e.resHeaders).toEqual({ location: '/next' });
    // 变异点：同跳补全写成 `if (existing.partial)`（不看 redirectResponse）→ 第三段 hop 断言红；
    // 补全分支整幅覆盖 reqHeaders → Cookie 断言红。
  });
});


describe('onNetFinished · 结束标记与取体路由', () => {
  it('先记结束标记；取体按条目自身 sessionId 路由（netSessions 已清也不退化成裸 id）', async () => {
    const t = tab({ netSessions: new Map() }); // 已 detach：存活登记已清
    const e = entry({ id: 'S:42', sessionId: 'S', type: 'XHR', method: 'GET' });
    t.netLog.push(e);
    const d = fakeDbg((method) => (method === 'Network.getResponseBody' ? { body: 'ok' } : undefined));
    attach(t, d);
    const pushed: WebNetworkEntry[] = [];
    await onNetFinished(t, { requestId: 'S:42' }, (x) => pushed.push(x));
    expect(t.netFinished.has(finishedKey('S:42', 0))).toBe(true);
    expect(d.sendCommand).toHaveBeenCalledWith('Network.getResponseBody', { requestId: '42' }, 'S');
    expect(e.body).toBe('ok');
    expect(pushed).toHaveLength(1);
    // 变异点：改用 splitNetEntryId(p.requestId, tab.netSessions) → netSessions 已空，sessionId
    // 丢失、requestId 变成 'S:42' → 第二处断言红（I15 的回归）。
  });

  it('缺 mime + base64：自动缓冲不按 UTF-8 解码（变异点：无条件 decode → 红）', async () => {
    const t = tab();
    const e = entry({ id: 'img', type: 'XHR' });
    t.netLog.push(e);
    attach(t, fakeDbg(() => ({ body: Buffer.from([0xff, 0x00]).toString('base64'), base64Encoded: true })));
    const pushed: WebNetworkEntry[] = [];
    await onNetFinished(t, { requestId: 'img' }, (x) => pushed.push(x));
    expect(e.body).toBeUndefined();
    expect(pushed).toHaveLength(0);
    // 变异点：删 `res.base64Encoded && !isTextMime(mime)` 守卫 → 0xff 被 UTF-8 解码后写入 → 红。
  });

  it('已知非文本 mime：自动取体前就返回，一条 getResponseBody 都不发', async () => {
    const t = tab();
    const e = entry({ id: 'png', type: 'XHR' });
    t.netLog.push(e);
    t.netMime.set('png', 'image/png');
    const d = fakeDbg(() => ({ body: 'not-fetched' }));
    attach(t, d);
    await onNetFinished(t, { requestId: 'png' }, () => undefined);
    expect(d.sendCommand).not.toHaveBeenCalled();
    expect(e.body).toBeUndefined();
    // 变异点：按旧实现「XHR 一律取体」→ sendCommand 断言红（白跑一趟 CDP 还把二进制读进主进程）。
  });

  it('缺 mime：只有 XHR/Fetch 探取，Document/Stylesheet/Script 不探取', async () => {
    const probe = tab();
    const pe = entry({ id: 'x', type: 'XHR' });
    probe.netLog.push(pe);
    const pd = fakeDbg(() => ({ body: 'probe' }));
    attach(probe, pd);
    await onNetFinished(probe, { requestId: 'x' }, () => undefined);
    expect(pd.sendCommand).toHaveBeenCalledWith('Network.getResponseBody', { requestId: 'x' }, undefined);
    expect(pe.body).toBe('probe');

    for (const type of ['Document', 'Stylesheet', 'Script']) {
      const t = tab();
      const e = entry({ id: 'd', type });
      t.netLog.push(e);
      const d = fakeDbg(() => ({ body: 'x' }));
      attach(t, d);
      await onNetFinished(t, { requestId: 'd' }, () => undefined);
      expect(d.sendCommand).not.toHaveBeenCalled();
      expect(e.body).toBeUndefined();
    }
    // 变异点：缺 mime 一律探取（不分类型）→ 循环里的断言红。
  });

  it('postData 回填守卫：await 期间条目被清 → 不写、不推幽灵更新', async () => {
    const t = tab();
    const e = entry({ id: 'p', method: 'POST', type: 'XHR' });
    t.netLog.push(e);
    const gate = deferred<{ postData?: string }>();
    const d = fakeDbg((method) => (method === 'Network.getRequestPostData' ? gate.promise : { body: 'resp' }));
    attach(t, d);
    const pushed: WebNetworkEntry[] = [];
    const done = onNetFinished(t, { requestId: 'p' }, (x) => pushed.push(x));
    clearNetBuffers(t); // 模拟 await 期间主帧导航清缓冲
    gate.resolve({ postData: 'secret-body' });
    await done;
    expect(e.postData).toBeUndefined();
    expect(pushed).toHaveLength(0);
    // 变异点：把 applyPostData 的第三参写成 true（或直接 e.postData = ...）→ 两处断言红
    // （契约 209⑤ / BP-ENG-004：异步回填必须守卫内建）。
  });

  it('不删 netMime（取体分类还要用），mime 只交 trim/clear 回收', async () => {
    const t = tab();
    const e = entry({ id: 'm', type: 'Document', method: 'GET' });
    t.netLog.push(e);
    t.netMime.set('m', 'text/html');
    const d = fakeDbg((method) => (method === 'Network.getResponseBody' ? { body: '<html>' } : undefined));
    attach(t, d);
    await onNetFinished(t, { requestId: 'm' }, () => undefined);
    expect(t.netMime.get('m')).toBe('text/html');
    // 变异点：恢复旧实现 `tab.netMime.delete(p.requestId)` → 红（之后 includeBody 分类拿不到 mime）。
  });

  it('取体 await 期间续跳：结束标记不继承给新 hop，也不取上一跳正文', async () => {
    const t = tab();
    const e = entry({ id: 'r', method: 'POST', type: 'XHR' });
    t.netLog.push(e);
    const gate = deferred<{ postData?: string }>();
    const methods: string[] = [];
    const d = fakeDbg((method) => {
      methods.push(method);
      return method === 'Network.getRequestPostData' ? gate.promise : { body: 'old-hop-body' };
    });
    attach(t, d);
    const done = onNetFinished(t, { requestId: 'r' }, () => undefined);
    // await 期间续跳到新 hop
    onNetRequest(t, {
      requestId: 'r',
      redirectResponse: { status: 302, headers: { location: '/next' } },
      request: { url: 'https://a.example/next', method: 'GET' },
    }, () => undefined);
    gate.resolve({ postData: 'p' });
    await done;
    expect(methods).toEqual(['Network.getRequestPostData']);
    expect(e.body).toBeUndefined();
    expect(e.postData).toBeUndefined();
    // 新 hop 绝不能继承上一跳的「已结束」：取体规划应给 still-loading
    expect(t.netFinished.has(finishedKey('r', 1))).toBe(false);
    const out = await collectNetworkBodies(t, ['r']);
    expect((out.get('r') as { code?: string }).code).toBe('still-loading');
    // 变异点：netFinished 只按 id 记（不按 hop）→ has(finishedKey('r', 1)) 仍为 true、
    // 规划走 CDP → 两处断言红（且会把上一跳正文交给 agent）。
  });

  it('postData 取失败后仍复核 entry+hop：续跳的新 hop 不取体', async () => {
    const t = tab();
    const e = entry({ id: 'p', method: 'POST', type: 'XHR' });
    t.netLog.push(e);
    const methods: string[] = [];
    const d = fakeDbg((method) => {
      methods.push(method);
      if (method === 'Network.getRequestPostData') return Promise.reject(new Error('No post data'));
      return { body: 'should-not-fetch' };
    });
    attach(t, d);
    const done = onNetFinished(t, { requestId: 'p' }, () => undefined);
    onNetRequest(t, {
      requestId: 'p',
      redirectResponse: { status: 303, headers: {} },
      request: { url: 'https://a.example/next', method: 'GET' },
    }, () => undefined);
    await done;
    expect(methods).toEqual(['Network.getRequestPostData']);
    expect(e.body).toBeUndefined();
    // 变异点：catch 里不复核 entry+hop（直接继续取响应体）→ methods 断言红。
  });
});

describe('onNetFailed / onNetWebSocketClosed · 结束标记', () => {
  it('onNetFailed：先记结束标记再判 ERR_ABORTED；真实失败写 error 且不删 mime', () => {
    const aborted = tab();
    aborted.netLog.push(entry({ id: 'f', type: 'XHR' }));
    const pushedAbort: WebNetworkEntry[] = [];
    onNetFailed(aborted, { requestId: 'f', errorText: 'net::ERR_ABORTED' }, (x) => pushedAbort.push(x));
    expect(aborted.netFinished.has(finishedKey('f', 0))).toBe(true);
    expect(aborted.netLog[0]?.error).toBeUndefined();
    expect(pushedAbort).toHaveLength(0);

    const failed = tab();
    failed.netLog.push(entry({ id: 'f', type: 'XHR' }));
    failed.netMime.set('f', 'application/json');
    const pushed: WebNetworkEntry[] = [];
    onNetFailed(failed, { requestId: 'f', errorText: 'net::ERR_FAILED' }, (x) => pushed.push(x));
    expect(failed.netLog[0]?.error).toBe('net::ERR_FAILED');
    expect(failed.netMime.get('f')).toBe('application/json');
    expect(pushed).toHaveLength(1);
    // 变异点：把 netFinished.add 移到 ERR_ABORTED 早退之后 → 第一处断言红；
    // 恢复 netMime.delete → 第二段 mime 断言红。
  });

  it('onNetFailed：错误正文里的 URL query 与行内凭据都脱敏', () => {
    const t = tab();
    t.netLog.push(entry({ id: 'sec', type: 'XHR' }));
    onNetFailed(t, {
      requestId: 'sec',
      errorText: 'GET https://a.example/x?token=abcdef&q=1 failed Authorization: Bearer abcdefghij',
    }, () => undefined);
    const err = t.netLog[0]?.error ?? '';
    expect(err).not.toContain('abcdef');
    expect(err).not.toContain('token=');
    expect(err).toContain('https://a.example/x');
    // 变异点：只做 redactTextUrls（漏 maskSensitiveInlineText）→ Bearer 明文留在 error 里 → 第一处断言红。
  });

  it('onNetWebSocketClosed：记结束标记并补关闭行', () => {
    const t = tab();
    const e = entry({ id: 'w', type: 'WebSocket', method: 'WS', ts: Date.now() });
    t.netLog.push(e);
    onNetWebSocketClosed(t, { requestId: 'w' }, () => undefined);
    expect(t.netFinished.has(finishedKey('w', 0))).toBe(true);
    expect(e.body).toContain('[closed]');
    // 变异点：删 netFinished.add → 第一处断言红（WS 条目永远 still-loading）。
  });
});

describe('trimNetLog / clearNetBuffers · 附属登记回收', () => {
  it('淘汰条目时连带清 mime/ExtraInfo/结束标记；清缓冲清结束标记但保留 target 登记', () => {
    const t = tab();
    t.netSessions.set('S', 'worker');
    t.netDisabledSessions.add('S');
    t.netFinished.add(finishedKey('keep-me', 0));
    clearNetBuffers(t);
    expect(t.netFinished.size).toBe(0);
    expect(t.netSessions.has('S')).toBe(true);
    expect(t.netDisabledSessions.has('S')).toBe(true);
    // 变异点：clearNetBuffers 里顺手清 netSessions/netDisabledSessions → 后两处断言红
    // （存活 target 登记被误清会让后续事件回解出失效 sessionId）。

    const trimmed = tab();
    for (let i = 0; i <= 1000; i++) trimmed.netLog.push(entry({ id: `n${i}` }));
    trimmed.netMime.set('n0', 'text/html');
    trimmed.netExtra.set('n0', { req: { a: 'b' } });
    trimmed.netFinished.add(finishedKey('n0', 0));
    trimNetLog(trimmed);
    expect(trimmed.netLog.some((e) => e.id === 'n0')).toBe(false);
    expect(trimmed.netMime.has('n0')).toBe(false);
    expect(trimmed.netExtra.has('n0')).toBe(false);
    expect(trimmed.netFinished.has(finishedKey('n0', 0))).toBe(false);
    // 变异点：trimNetLog 不删 netFinished/netMime → 对应断言红（preserve 长挂单调涨）。
  });
});

describe('onAttachedToTarget · 子 target 登记', () => {
  it('Network.enable 失败记 session-unsupported 登记，且无条件放行（不放行 = worker 卡死）', async () => {
    const t = tab();
    const d = fakeDbg((method) => {
      if (method === 'Network.enable') throw new Error('no network domain');
      return undefined;
    });
    attach(t, d);
    await onAttachedToTarget(t, { sessionId: 'W', targetInfo: { type: 'worker' } });
    expect(t.netSessions.get('W')).toBe('worker');
    expect(t.netDisabledSessions.has('W')).toBe(true);
    expect(d.sendCommand).toHaveBeenCalledWith('Runtime.enable', {}, 'W');
    expect(d.sendCommand).toHaveBeenCalledWith('Log.enable', {}, 'W');
    expect(d.sendCommand).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'W');
    // 变异点：catch 里不 add → 第二处断言红；放行移出 finally（失败就不放行）→ 第三处断言红。
  });

  it('enable 成功时清掉旧登记（重挂后不再误报 session-unsupported）', async () => {
    const t = tab();
    t.netDisabledSessions.add('W');
    attach(t, fakeDbg(() => undefined));
    await onAttachedToTarget(t, { sessionId: 'W' });
    expect(t.netDisabledSessions.has('W')).toBe(false);
    // 变异点：成功分支不 delete → 红。
  });

  it('Network.enable 悬挂：deadline 到点后仍然放行（finally 必跑，否则 worker 永久卡死）', async () => {
    vi.useFakeTimers();
    const t = tab();
    const methods: string[] = [];
    const d = fakeDbg((method) => {
      methods.push(method);
      if (method === 'Network.enable') return new Promise(() => { /* 永不 settle */ });
      return undefined;
    });
    attach(t, d);
    const pending = onAttachedToTarget(t, { sessionId: 'W', targetInfo: { type: 'worker' } });
    await vi.advanceTimersByTimeAsync(SUBTARGET_ENABLE_TIMEOUT_MS);
    await pending;
    expect(t.netDisabledSessions.has('W')).toBe(true);
    expect(methods).toContain('Runtime.runIfWaitingForDebugger');
    // 变异点：enable 不加 deadline → pending 永不 settle、advance 后 finally 不跑 → 断言红。
  });

  it('无 dbg：如实登记 session-unsupported，不静默留成「未知状态」', async () => {
    const t = tab({ dbg: null });
    await onAttachedToTarget(t, { sessionId: 'N', targetInfo: { type: 'worker' } });
    expect(t.netSessions.get('N')).toBe('worker');
    expect(t.netDisabledSessions.has('N')).toBe(true);
    // 下游取体必须给出可行动文案，而不是白发一条注定失败的 CDP 命令
    t.netLog.push(entry({ id: 'N:1', sessionId: 'N' }));
    t.netFinished.add(finishedKey('N:1', 0));
    const out = await collectNetworkBodies(t, ['N:1']);
    expect((out.get('N:1') as { code?: string }).code).toBe('session-unsupported');
    // 变异点：`if (!dbg) return;`（静默）→ 第二处断言红。
  });

  it('Round-2 K-P1-5 / Round-3 P3-4：Runtime.runIfWaitingForDebugger 超时不触发 onResumed、返回 false、清理 netSessions 并回调 onRejected', async () => {
    vi.useFakeTimers();
    const t = tab();
    const d = fakeDbg((method) => {
      if (method === 'Runtime.runIfWaitingForDebugger') return new Promise(() => { /* 永不 settle */ });
      return undefined;
    });
    attach(t, d);
    const onResumed = vi.fn();
    const onRejected = vi.fn();
    const pending = onAttachedToTarget(
      t,
      { sessionId: 'O1', targetInfo: { type: 'iframe', url: 'https://sub.example/' }, waitingForDebugger: true },
      { onResumed, onRejected },
    );
    await vi.advanceTimersByTimeAsync(SUBTARGET_ENABLE_TIMEOUT_MS);
    const ok = await pending;
    expect(ok).toBe(false);
    expect(onResumed).not.toHaveBeenCalled();
    expect(onRejected).toHaveBeenCalledWith('O1');
    expect(t.netSessions.has('O1')).toBe(false);
    expect(t.netDisabledSessions.has('O1')).toBe(true);
  });

  it('Round-2 A-P2-3/A-P2-4 / Round-3 P2-1：透传 waitingForDebugger，beforeIframeResume 失败时（含预 taint 态）一律 fail-closed 跳过所有域启用/放行、回收 netSessions 并调 onRejected', async () => {
    const t = tab();
    const methods: string[] = [];
    const d = fakeDbg((method) => {
      methods.push(method);
      return undefined;
    });
    attach(t, d);
    const seenArgs: Array<[string, string | undefined, boolean | undefined]> = [];
    const onResumed = vi.fn();
    const onRejected = vi.fn();
    const ok = await onAttachedToTarget(
      t,
      { sessionId: 'O2', targetInfo: { type: 'iframe', url: 'https://cross.example/frame' }, waitingForDebugger: true },
      {
        isTainted: () => false,
        beforeIframeResume: async (sid, url, waiting) => {
          seenArgs.push([sid, url, waiting]);
          return false;
        },
        onResumed,
        onRejected,
      },
    );
    expect(ok).toBe(false);
    expect(seenArgs).toEqual([['O2', 'https://cross.example/frame', true]]);
    expect(methods).toEqual([]);
    expect(t.netSessions.has('O2')).toBe(false);
    expect(t.netDisabledSessions.has('O2')).toBe(true);
    expect(onRejected).toHaveBeenCalledWith('O2');
    expect(onResumed).not.toHaveBeenCalled();
  });
});

describe('collectNetworkBodies · 缓冲优先与失败分类', () => {
  it('有正文零 CDP；未结束/缺失各给可行动文案；只有待取条目才发命令', async () => {
    const t = tab();
    t.netLog.push(entry({ id: 'buf', body: 'hello' }));
    t.netLog.push(entry({ id: 'loading' }));
    t.netLog.push(entry({ id: 'ready' }));
    t.netFinished.add(finishedKey('buf', 0));
    t.netFinished.add(finishedKey('ready', 0));
    const d = fakeDbg(() => ({ body: 'from-cdp' }));
    attach(t, d);
    const out = await collectNetworkBodies(t, ['buf', 'loading', 'ready', 'missing']);
    expect(out.get('buf')).toEqual({ body: 'hello', base64Encoded: false });
    expect(unavailableOf(out.get('loading'))).toContain('仍在加载');
    expect((out.get('loading') as { code?: string }).code).toBe('still-loading');
    expect(out.get('ready')).toEqual({ body: 'from-cdp', base64Encoded: false });
    expect(unavailableOf(out.get('missing'))).toContain('滑出采集缓冲');
    expect((out.get('missing') as { code?: string }).code).toBe('entry-evicted');
    expect(d.sendCommand).toHaveBeenCalledTimes(1);
    // 变异点：删缓冲优先分支（一律重取）→ 调用次数变 3 且 buf 断言红；
    // 删 finished 跟踪 → loading 走 CDP，文案断言红；unavailable 不挂 code →
    // BrowserService 的 countNetworkBodyFailures 永远计不到（日志 failures 缺失）→ code 断言红。
  });

  it('captureReady=false：全部 capture-not-ready，一条 CDP 都不发（不 ensureDebugger）', async () => {
    const t = tab({ captureReady: false });
    t.netLog.push(entry({ id: 'a' }));
    t.netFinished.add(finishedKey('a', 0));
    const d = fakeDbg(() => ({ body: 'x' }));
    attach(t, d);
    const out = await collectNetworkBodies(t, ['a']);
    expect(unavailableOf(out.get('a'))).toContain('采集未就绪');
    expect(d.sendCommand).not.toHaveBeenCalled();
    // 变异点：captureReady 传 true / 调 ensureDebugger 后再取 → 断言红（§5.7 步骤 5 的 B14 修复）。
  });

  it('取体 await 期间条目被清：末次存活复核归 entry-evicted（buffer 命中同样复核）', async () => {
    const t = tab();
    t.netLog.push(entry({ id: 'a' }));
    t.netFinished.add(finishedKey('a', 0));
    const gate = deferred<{ body?: string }>();
    const d = fakeDbg((method) => (method === 'Network.getResponseBody' ? gate.promise : undefined));
    attach(t, d);
    const pending = collectNetworkBodies(t, ['a']);
    await Promise.resolve(); // 让 fetchOne 发出（sendCommand 已同步调用）
    clearNetBuffers(t);
    gate.resolve({ body: 'late' });
    const out = await pending;
    expect(unavailableOf(out.get('a'))).toContain('滑出采集缓冲');
    // 变异点：删末次 live 复核 → 得到 {body:'late'} → 红（把已清空的正文交给 agent）。
  });

  it('取体按条目自身 sessionId 路由（不依赖复合 id 前缀的重新切分）', async () => {
    // 防御形状：条目 id 与 sessionId 不自洽（前缀缺失/被改写）时，cdpRefOf 仍按条目
    // 自身 sessionId 路由；splitNetEntryId(id, netSessions) 会丢掉 sessionId。
    const t = tab();
    t.netSessions.set('S', 'worker');
    t.netLog.push(entry({ id: '7', sessionId: 'S' }));
    t.netFinished.add(finishedKey('7', 0));
    const d = fakeDbg(() => ({ body: 'ok' }));
    attach(t, d);
    const out = await collectNetworkBodies(t, ['7']);
    expect(out.get('7')).toEqual({ body: 'ok', base64Encoded: false });
    expect(d.sendCommand).toHaveBeenCalledWith('Network.getResponseBody', { requestId: '7' }, 'S');
    // 变异点：用 splitNetEntryId(entry.id, tab.netSessions) 反解 → 无前缀时丢掉 sessionId，
    // 第二处断言红（I15：不依赖可变 netSessions 的重新切分）。
  });

  it('缺失/非文本 mime + base64：按二进制拒绝，绝不 UTF-8 解码（变异点：无条件解码 → 红）', async () => {
    const t = tab();
    t.netLog.push(entry({ id: 'bin' }));
    t.netFinished.add(finishedKey('bin', 0));
    // mime 缺失（responseReceived 漏采）且 CDP 返回 base64：无法证明是文本 → binary。
    attach(t, fakeDbg(() => ({ body: Buffer.from([0xff, 0x00, 0xfe]).toString('base64'), base64Encoded: true })));
    const out = await collectNetworkBodies(t, ['bin']);
    expect(out.get('bin')).toMatchObject({ code: 'binary' });
    expect(unavailableOf(out.get('bin'))).toContain('二进制');
  });

  it('文本 mime 的 base64 正文就地解码（不把 base64 当正文吐给 agent）', async () => {
    const t = tab();
    t.netLog.push(entry({ id: 'b64' }));
    t.netFinished.add(finishedKey('b64', 0));
    t.netMime.set('b64', 'application/json');
    attach(t, fakeDbg(() => ({ body: Buffer.from('{"ok":1}', 'utf8').toString('base64'), base64Encoded: true })));
    const out = await collectNetworkBodies(t, ['b64']);
    expect(out.get('b64')).toEqual({ body: '{"ok":1}', base64Encoded: false });
    // 变异点：不按 base64Encoded 解码 → 断言得到 base64 串 → 红。
  });

  it('取体期间续跳：返回类型化 still-loading（不是 cdp-error、不回传上一跳正文）', async () => {
    const t = tab();
    const e = entry({ id: 'r', type: 'XHR' });
    t.netLog.push(e);
    t.netFinished.add(finishedKey('r', 0));
    const gate = deferred<{ body?: string }>();
    const d = fakeDbg((method) => (method === 'Network.getResponseBody' ? gate.promise : undefined));
    attach(t, d);
    const pending = collectNetworkBodies(t, ['r']);
    await Promise.resolve(); // 让 fetchOne 发出命令
    onNetRequest(t, {
      requestId: 'r',
      redirectResponse: { status: 302, headers: {} },
      request: { url: 'https://a.example/next' },
    }, () => undefined);
    gate.resolve({ body: 'old-hop-body' });
    const out = await pending;
    expect((out.get('r') as { code?: string }).code).toBe('still-loading');
    expect(unavailableOf(out.get('r'))).toContain('仍在加载');
    expect(e.body).toBeUndefined();
    // 变异点：fetchOne 的 hop 复核返回 undefined → runNetBodyFetch 折叠成 cdp-error → code 断言红；
    // 不复核 hop → 旧正文回传 → 第三处断言红。
  });

  it('CDP timing / protocol 记录在 tab.netTimings 并随重定向与清空/淘汰回收', async () => {
    const t = tab();
    onNetRequest(t, { requestId: 't1', type: 'Fetch', request: { method: 'GET', url: 'https://a.example/data' } }, () => undefined);
    onNetResponse(t, {
      requestId: 't1',
      type: 'Fetch',
      response: {
        url: 'https://a.example/data',
        status: 200,
        protocol: 'h2',
        timing: {
          requestTime: 100,
          dnsStart: 1,
          dnsEnd: 5,
          connectStart: 5,
          sslStart: 15,
          sslEnd: 35,
          connectEnd: 35,
          sendEnd: 36,
          receiveHeadersStart: 80,
          receiveHeadersEnd: 82,
        },
      },
    }, () => undefined);
    await onNetFinished(t, { requestId: 't1', timestamp: 100.12, encodedDataLength: 2048 }, () => undefined);
    expect(t.netTimings?.get('t1')).toMatchObject({
      protocol: 'h2',
      dnsMs: 4,
      tcpMs: 10,
      tlsMs: 20,
      waitTtfbMs: 44,
      downloadMs: 38,
      totalMs: 120,
      encodedDataLength: 2048,
    });
    clearNetBuffers(t);
    expect(t.netTimings?.size).toBe(0);
  });

  it('B1/M9/m1: Builtin WS 帧先全量脱敏再进滑窗、区分截留与累计帧数，并随 purgeNetEntryMeta 彻底回收', async () => {
    const t = tab();
    onNetRequest(t, { requestId: 'ws1', type: 'WebSocket', request: { method: 'GET', url: 'wss://a.example/s' } }, () => undefined);
    // 首条超大文本帧在头部的 secret 先被脱敏，再被裁尾
    onNetWebSocketFrame(
      t,
      { requestId: 'ws1', response: { opcode: 1, payloadData: `{"token":"BUILTIN_SECRET_XYZ","p":"${'B'.repeat(135 * 1024)}"}` } },
      'sent',
      () => undefined,
    );
    onNetWebSocketFrame(t, { requestId: 'ws1', response: { opcode: 1, payloadData: 'frame-2' } }, 'received', () => undefined);

    const outcomes = await collectNetworkBodies(t, ['ws1']);
    const wsOut = outcomes.get('ws1');
    expect(wsOut && 'body' in wsOut ? wsOut.body : '').not.toContain('BUILTIN_SECRET_XYZ');
    expect(wsOut && 'body' in wsOut ? wsOut.body : '').toContain('frame-2');
    expect(wsOut && 'wsCapturedFrameCount' in wsOut ? wsOut.wsCapturedFrameCount : 0).toBe(2);
    expect(wsOut && 'wsFrameCount' in wsOut ? wsOut.wsFrameCount : 0).toBe(1);

    // 无数据帧 WS 区分仍在连接 vs 已关闭
    onNetRequest(t, { requestId: 'ws-empty', type: 'WebSocket', request: { method: 'GET', url: 'wss://a.example/empty' } }, () => undefined);
    const openOut = await collectNetworkBodies(t, ['ws-empty']);
    expect(openOut.get('ws-empty')).toMatchObject({ code: 'still-loading' });
    onNetWebSocketClosed(t, { requestId: 'ws-empty' }, () => undefined);
    // clear ws-empty body preview if open? no, empty has closed line now; verify clear via purgeNetEntryMeta
    expect((t.netAgentStreamBytes ?? 0) > 0).toBe(true);
    t.netTimings = new Map([['ws1', { totalMs: 12 }]]);
    purgeNetEntryMeta(t, 'ws1');
    purgeNetEntryMeta(t, 'ws-empty');
    expect(t.netAgentStreams?.size ?? 0).toBe(0);
    expect(t.netAgentStreamBytes ?? 0).toBe(0);
    expect(t.netTimings.size).toBe(0);
    expect(t.netFinished.size).toBe(0);
  });

  it('B1/B-m3 流预算淘汰后 SSE 与 WS 均明确返回 stream-dropped 且保留累计 capturedFrames', async () => {
    const { onNetEventSourceMessage } = await import('./netCapture');
    const t = tab();
    onNetRequest(t, { requestId: 'sse1', type: 'EventSource', request: { method: 'GET', url: 'https://a.example/sse' } }, () => undefined);
    onNetRequest(t, { requestId: 'wsCum', type: 'WebSocket', request: { method: 'GET', url: 'wss://a.example/ws' } }, () => undefined);

    onNetEventSourceMessage(t, { requestId: 'sse1', eventName: 'msg', data: 's'.repeat(600_000) }, () => undefined);
    for (let i = 0; i < 3; i++) {
      onNetWebSocketFrame(t, { requestId: 'wsCum', response: { opcode: 1, payloadData: `c${i}-${'y'.repeat(180_000)}` } }, 'received', () => undefined);
    }
    // 插入多个 WS 流触发总流预算淘汰（18 * 128KB > 2MB，淘汰最早的 sse1 与 wsCum 的帧）
    for (let i = 0; i < 18; i++) {
      const id = `wsBig-${i}`;
      onNetRequest(t, { requestId: id, type: 'WebSocket', request: { method: 'GET', url: `wss://a.example/big/${i}` } }, () => undefined);
      onNetWebSocketFrame(t, { requestId: id, response: { opcode: 1, payloadData: `b${i}-${'z'.repeat(130_000)}` } }, 'received', () => undefined);
    }
    await onNetFinished(t, { requestId: 'sse1' }, () => undefined);

    const droppedOutcomes = await collectNetworkBodies(t, ['sse1', 'wsCum']);
    expect(droppedOutcomes.get('sse1')).toMatchObject({ code: 'stream-dropped' });
    expect(droppedOutcomes.get('wsCum')).toMatchObject({ code: 'stream-dropped' });

    // 被淘汰后又收到 1 帧 → wsCapturedFrameCount 必须是累计 4，而非从 0 重计 1
    onNetWebSocketFrame(t, { requestId: 'wsCum', response: { opcode: 1, payloadData: 'after-evict' } }, 'received', () => undefined);
    const afterOutcomes = await collectNetworkBodies(t, ['wsCum']);
    const wsCumOut = afterOutcomes.get('wsCum');
    expect(wsCumOut && 'wsCapturedFrameCount' in wsCumOut ? wsCumOut.wsCapturedFrameCount : 0).toBe(4);
    expect(wsCumOut && 'wsTruncated' in wsCumOut ? wsCumOut.wsTruncated : false).toBe(true);
  });

  it('B2 超长 postData 与 responseBody 先脱敏再裁剪，截断残尾不泄密', async () => {
    const { applyResponseBody, applyPostData } = await import('./netBuffer');
    const t = tab();
    const hugeTail = 'x'.repeat(20_000);
    onNetRequest(
      t,
      {
        requestId: 'r-secret',
        type: 'XHR',
        request: {
          method: 'POST',
          url: 'https://a.example/login',
          postData: `${hugeTail}{"password":"SECRET_BEFORE_SLICE","k":"cut`,
        },
      },
      () => undefined,
    );
    expect(t.netLog[0]?.postData).not.toContain('SECRET_BEFORE_SLICE');

    const resTarget = entry();
    applyResponseBody(resTarget, `{"token":"VERY_LONG_SECRET_AT_CUT_EDGE${'9'.repeat(10_000)}`, 0, 200, true);
    expect(resTarget.body).not.toContain('VERY_LONG_SECRET_AT_CUT_EDGE');

    const postTarget = entry();
    applyPostData(postTarget, '{"authorization":"Bearer my_unclosed_secret_token_near_end', true);
    expect(postTarget.postData).not.toContain('my_unclosed_secret_token_near_end');
  });

  it('B-M1 淘汰或按 cutoff 清理后晚到 response/extraInfo 不会复活幽灵条目', async () => {
    const { WebAgentBridgeHost } = await import('./webAgentBridgeHost');
    const t = tab();
    // 1) 环形淘汰 tombstone 拦截晚到响应与 body
    for (let i = 0; i < NET_LOG_CAP + 5; i++) {
      onNetRequest(t, { requestId: `r-${i}`, type: 'XHR', request: { method: 'GET', url: `https://a.example/${i}` } }, () => undefined);
    }
    onNetResponse(t, { requestId: 'r-0', response: { status: 200, headers: {} } }, () => undefined);
    onNetExtraInfo(t, { requestId: 'r-0', headers: { Cookie: 'c=1' } }, 'req', () => undefined);
    expect(t.netLog.some((e) => e.id === 'r-0')).toBe(false);

    // 2) cutoff 局部清理后晚到事件不复活
    const fullTab = Object.assign(t, {
      id: 'tab-1',
      url: 'https://a.example/',
      title: 'T',
      consoleErrors: [] as string[],
      consoleErrorEntries: [] as Array<{ text: string; ts: number }>,
      consoleLog: [],
      netErrors: [] as string[],
      netErrorEntries: [] as Array<{ text: string; ts: number }>,
      debugPending: { console: [], network: [] },
      debugWatch: false,
    });
    const host = new WebAgentBridgeHost({
      groups: new Map([['s1', { activeTabId: 'tab-1', tabs: [fullTab] }]]),
      send: () => undefined,
      pushState: () => undefined,
    } as never);
    onNetRequest(t, { requestId: 'cutoff-id', type: 'XHR', request: { method: 'GET', url: 'https://a.example/old' } }, () => undefined);
    t.netLog[t.netLog.length - 1]!.ts = 100;
    onNetRequest(t, { requestId: 'keep-id', type: 'XHR', request: { method: 'GET', url: 'https://a.example/new' } }, () => undefined);
    t.netLog[t.netLog.length - 1]!.ts = 300;
    host.agentClearDebug('s1', 'tab-1', 'network', 200);
    onNetResponse(t, { requestId: 'cutoff-id', response: { status: 200, headers: {} } }, () => undefined);
    expect(t.netLog.some((e) => e.id === 'cutoff-id')).toBe(false);
    expect(t.netLog.some((e) => e.id === 'keep-id')).toBe(true);
  });

  it('iframe OOPIF attach 同步启用 Network / Runtime / Log 并放行等待中的执行器', async () => {
    const t = tab();
    const d = fakeDbg(() => undefined);
    attach(t, d);
    await onAttachedToTarget(t, { sessionId: 'sub-iframe-1', targetInfo: { type: 'iframe' } });
    expect(t.netSessions.get('sub-iframe-1')).toBe('iframe');
    expect(t.netDisabledSessions.has('sub-iframe-1')).toBe(false);
    expect(d.sendCommand).toHaveBeenCalledWith('Network.enable', CDP_NET_ENABLE_PARAMS, 'sub-iframe-1');
    expect(d.sendCommand).toHaveBeenCalledWith('Runtime.enable', {}, 'sub-iframe-1');
    expect(d.sendCommand).toHaveBeenCalledWith('Log.enable', {}, 'sub-iframe-1');
    expect(d.sendCommand).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'sub-iframe-1');
  });
});

describe('超大响应自动抓取闸门、agent 预算与内存回收', () => {
  it('onNetFinished：encodedDataLength 或 Content-Length 超限时跳过自动取体，显式 collectNetworkBodies 仍可走 CDP 现取', async () => {
    const t = tab();
    const bigBundle = entry({ id: 'js-41mb', type: 'Script' });
    const bigXhr = entry({
      id: 'xhr-2mb',
      type: 'XHR',
      resHeaders: { 'Content-Length': String(2 * 1024 * 1024) },
    });
    t.netLog.push(bigBundle, bigXhr);
    t.netMime.set('js-41mb', 'application/javascript');
    t.netMime.set('xhr-2mb', 'application/json');
    const d = fakeDbg((method, params) => {
      if (method === 'Network.getResponseBody') return { body: `body:${String(params.requestId)}` };
      return undefined;
    });
    attach(t, d);

    await onNetFinished(t, { requestId: 'js-41mb', encodedDataLength: 41_300_000 }, () => undefined);
    await onNetFinished(t, { requestId: 'xhr-2mb' }, () => undefined);

    expect(d.sendCommand).not.toHaveBeenCalled();
    expect(bigBundle.body).toBeUndefined();
    expect(bigBundle.bodyTruncated).toBeUndefined();
    expect(bigXhr.body).toBeUndefined();
    expect(bigXhr.bodyTruncated).toBeUndefined();

    // 显式按需取体仍可直接走 CDP 获取
    const out = await collectNetworkBodies(t, ['js-41mb', 'xhr-2mb']);
    expect(d.sendCommand).toHaveBeenCalledTimes(2);
    expect(out.get('js-41mb')).toEqual({ body: 'body:js-41mb', base64Encoded: false });
    expect(out.get('xhr-2mb')).toEqual({ body: 'body:xhr-2mb', base64Encoded: false });
  });

  it('collectNetworkBodies 按需 CDP 取体必须与自动缓冲同口径脱敏并截断（KM P1-3）', async () => {
    const t = tab();
    const secretEntry = entry({ id: 'sec-cdp', type: 'XHR' });
    const hugeEntry = entry({ id: 'huge-cdp', type: 'XHR' });
    t.netLog.push(secretEntry, hugeEntry);
    t.netMime.set('sec-cdp', 'application/json');
    t.netMime.set('huge-cdp', 'text/plain');
    t.netFinished.add(finishedKey('sec-cdp', 0));
    t.netFinished.add(finishedKey('huge-cdp', 0));
    const hugePayload = 'x'.repeat(70_000);
    const d = fakeDbg((method, params) => {
      if (method === 'Network.getResponseBody' && params.requestId === 'sec-cdp') {
        return { body: '{"token":"SECRET_BODY_XYZ","ok":true}' };
      }
      if (method === 'Network.getResponseBody' && params.requestId === 'huge-cdp') {
        return { body: hugePayload };
      }
      return undefined;
    });
    attach(t, d);

    const out = await collectNetworkBodies(t, ['sec-cdp', 'huge-cdp']);
    const secOut = out.get('sec-cdp') as { body: string; base64Encoded: boolean; truncated?: boolean };
    expect(secOut.body).not.toContain('SECRET_BODY_XYZ');
    expect(secOut.body).toContain('"ok":true');
    expect(secOut.base64Encoded).toBe(false);
    expect(secOut.truncated).toBeUndefined();

    const hugeOut = out.get('huge-cdp') as { body: string; base64Encoded: boolean; truncated?: boolean };
    expect(hugeOut.body.length).toBeLessThan(hugePayload.length);
    expect(hugeOut.truncated).toBe(true);
  });

  it('onNetFinished：非 preserve 非录制下，仅严格早于当前文档的旧请求跳过自动取体（待提交与 navId=0 不误伤）', async () => {
    const t = tab({ debugDocumentSeq: 2, debugPreserve: false, recording: false });
    const oldEntry = Object.assign(entry({ id: 'old-doc-req', type: 'XHR' }), { navigationId: 1 });
    const pendingEntry = Object.assign(entry({ id: 'pending-doc-req', type: 'XHR' }), { navigationId: 3 });
    const stubEntry = Object.assign(entry({ id: 'stub-doc-req', type: 'XHR' }), { navigationId: 0 });
    t.netLog.push(oldEntry, pendingEntry, stubEntry);
    t.netMime.set('old-doc-req', 'application/json');
    t.netMime.set('pending-doc-req', 'application/json');
    t.netMime.set('stub-doc-req', 'application/json');
    const d = fakeDbg((method, params) => {
      if (method === 'Network.getResponseBody') return { body: `ok:${String(params.requestId)}` };
      return undefined;
    });
    attach(t, d);

    await onNetFinished(t, { requestId: 'old-doc-req' }, () => undefined);
    expect(d.sendCommand).not.toHaveBeenCalled();
    expect(oldEntry.body).toBeUndefined();

    await onNetFinished(t, { requestId: 'pending-doc-req' }, () => undefined);
    await onNetFinished(t, { requestId: 'stub-doc-req' }, () => undefined);
    expect(pendingEntry.body).toBe('ok:pending-doc-req');
    expect(stubEntry.body).toBe('ok:stub-doc-req');
  });

  it('onNetFinished：gzip 压缩响应按解压估算体积拦截自动取体（50KB gzip Script 预估 300KB > 256KiB）', async () => {
    const t = tab();
    const gzScript = entry({
      id: 'gz-js',
      type: 'Script',
      resHeaders: { 'Content-Encoding': 'gzip', 'Content-Length': '50000' },
    });
    const gzJson = entry({
      id: 'gz-api',
      type: 'XHR',
      resHeaders: { 'Content-Encoding': 'br', 'Content-Length': '10000' },
    });
    t.netLog.push(gzScript, gzJson);
    t.netMime.set('gz-js', 'application/javascript');
    t.netMime.set('gz-api', 'application/json');
    const d = fakeDbg(() => ({ body: 'x' }));
    attach(t, d);

    await onNetFinished(t, { requestId: 'gz-js', encodedDataLength: 50_000 }, () => undefined);
    expect(d.sendCommand).not.toHaveBeenCalled();
    expect(gzScript.body).toBeUndefined();

    await onNetFinished(t, { requestId: 'gz-api', encodedDataLength: 10_000 }, () => undefined);
    expect(d.sendCommand).toHaveBeenCalledTimes(1);
    expect(gzJson.body).toBe('x');
  });

  it('agent tab 使用更紧的 2MiB AGENT_NET_BODY_BUDGET 淘汰最旧正文', () => {
    const t = tab({ owner: 'agent' });
    const chunk = 'x'.repeat(600 * 1024);
    for (let i = 0; i < 4; i++) {
      const item = entry({ id: `a-${i}`, body: chunk });
      t.netLog.push(item);
      t.netBodyBytes += chunk.length;
    }
    trimNetLog(t);
    expect(t.netBodyBytes).toBeLessThanOrEqual(AGENT_NET_BODY_BUDGET);
    expect(t.netLog[0]?.body).toBeUndefined();
    expect(t.netLog[0]?.bodyTruncated).toBe(true);
    expect(t.netLog[0]?.bodyDropReason).toBe('tab-budget');
    expect(t.netLog[0]?.bodyDropBudgetBytes).toBe(AGENT_NET_BODY_BUDGET);
    expect(t.netLog[3]?.body).toBe(chunk);
  });

  it('dropPreviousDocumentNetBodies / reclaimTabNetBodies 回收正文与流帧并保留元数据及 capturedFrames', async () => {
    const t = tab({ debugDocumentSeq: 2 });
    const oldHttp = Object.assign(entry({ id: 'old-http', body: 'old-http-body' }), { navigationId: 1 });
    const currHttp = Object.assign(entry({ id: 'curr-http', body: 'curr-http-body' }), { navigationId: 2 });
    const oldWs = Object.assign(entry({ id: 'old-ws', type: 'WebSocket', method: 'WS' }), { navigationId: 1 });
    t.netLog.push(oldHttp, currHttp, oldWs);
    t.netBodyBytes = 'old-http-body'.length + 'curr-http-body'.length;
    onNetWebSocketFrame(t, { requestId: 'old-ws', response: { opcode: 1, payloadData: 'ws-frame-1' } }, 'received', () => undefined);

    const dropOld = dropPreviousDocumentNetBodies(t, 2);
    expect(dropOld.droppedEntries).toBeGreaterThanOrEqual(2);
    expect(oldHttp.body).toBeUndefined();
    expect(oldHttp.bodyTruncated).toBe(true);
    expect(oldHttp.bodyDropReason).toBe('old-document');
    expect(oldHttp.navigationId).toBe(1);
    expect(currHttp.body).toBe('curr-http-body');
    expect(t.netAgentStreams?.get('old-ws')?.capturedFrames).toBe(1);
    expect(t.netAgentStreams?.get('old-ws')?.frames).toEqual([]);
    expect(t.netAgentStreamBytes).toBe(0);
    const oldOutcomes = await collectNetworkBodies(t, ['old-http', 'old-ws']);
    const oldHttpOutcome = oldOutcomes.get('old-http');
    expect(oldHttpOutcome).toMatchObject({ code: 'old-document' });
    expect(oldOutcomes.get('old-ws')).toMatchObject({ code: 'old-document' });
    expect(oldHttpOutcome && 'unavailable' in oldHttpOutcome ? oldHttpOutcome.unavailable : '')
      .not.toMatch(/8\s*(?:MiB|MB)/);

    const full = reclaimTabNetBodies(t);
    expect(full.droppedEntries).toBe(1);
    expect(currHttp.body).toBeUndefined();
    expect(currHttp.bodyDropReason).toBe('global-pressure');
    expect(currHttp.navigationId).toBe(2);
    expect(t.netBodyBytes).toBe(0);
    expect(t.netLog).toHaveLength(3);
    const fullOutcomes = await collectNetworkBodies(t, ['curr-http']);
    expect(fullOutcomes.get('curr-http')).toMatchObject({ code: 'global-pressure' });
  });

  it('trimGlobalGroupsNetBodies：超 24MiB 高水位淘汰至 ≤16MiB，优先保护录制页与当前活跃 tab', () => {
    const oldChunk = 'a'.repeat(5 * 1024 * 1024);
    const tabIdle = tab({ lastActiveAt: 100, debugDocumentSeq: 2 });
    for (let i = 0; i < 3; i++) {
      tabIdle.netLog.push(Object.assign(entry({ id: `i-${i}`, body: oldChunk }), { navigationId: i === 2 ? 2 : 1 }));
      tabIdle.netBodyBytes += oldChunk.length;
    }
    const tabRec = tab({ lastActiveAt: 50, recording: true });
    tabRec.netLog.push(entry({ id: 'rec-1', body: oldChunk }));
    tabRec.netBodyBytes = oldChunk.length;

    const tabActive = tab({ lastActiveAt: 500, debugDocumentSeq: 1 });
    tabActive.netLog.push(Object.assign(entry({ id: 'act-1', body: oldChunk }), { navigationId: 1 }));
    tabActive.netBodyBytes = oldChunk.length;

    // 总计 25MiB > 24MiB 高水位
    expect(tabIdle.netBodyBytes + tabRec.netBodyBytes + tabActive.netBodyBytes).toBeGreaterThan(GLOBAL_NET_BODY_BUDGET);

    const res = trimGlobalGroupsNetBodies([{ tabs: [tabIdle, tabRec, tabActive] }], tabActive);
    expect(res.reclaimedBytes).toBeGreaterThan(0);
    expect(tabIdle.netBodyBytes + tabRec.netBodyBytes + tabActive.netBodyBytes).toBeLessThanOrEqual(GLOBAL_NET_BODY_TARGET);
    // 录制页与受保护当前页仍保留
    expect(tabRec.netLog[0]?.body).toBe(oldChunk);
    expect(tabActive.netLog[0]?.body).toBe(oldChunk);
  });

  it('reclaimWebGroupsMemory：warn 只清旧文档并在总缓冲超 8MiB 时才压至 4MiB；severe 全量回收并裁剪 console', () => {
    const normalTab = Object.assign(tab({ debugDocumentSeq: 2 }), { debugWatch: false });
    normalTab.netLog.push(
      Object.assign(entry({ id: 'n-old', body: 'old-n' }), { navigationId: 1 }),
      Object.assign(entry({ id: 'n-curr', body: 'abc' }), { navigationId: 2 }),
    );
    normalTab.netBodyBytes = 'old-n'.length + 'abc'.length;
    const recTab = tab({ recording: true, debugDocumentSeq: 2 });
    recTab.netLog.push(
      Object.assign(entry({ id: 'r-old', body: 'old' }), { navigationId: 1 }),
      Object.assign(entry({ id: 'r-new', body: 'new' }), { navigationId: 2 }),
    );
    recTab.netBodyBytes = 6;
    const fullRec = Object.assign(recTab, {
      consoleLog: Array.from({ length: 80 }, (_, i) => ({ id: i, level: 'log', text: `m${i}`, ts: i })),
      recentConsoleFingerprints: new Map([['k', [1]]]),
      debugWatch: false,
      debugPending: { console: [{ id: 1 }], network: [] },
    });

    // 小于 8MiB 水位：warn 只清非录制页的旧文档正文，保留当前文档与录制页
    const warnSmall = reclaimWebGroupsMemory([{ tabs: [normalTab, fullRec] }], false);
    expect(warnSmall.reclaimedBodyBytes).toBe('old-n'.length);
    expect(normalTab.netLog[0]?.body).toBeUndefined();
    expect(normalTab.netLog[1]?.body).toBe('abc');
    expect(fullRec.netLog[0]?.body).toBe('old');
    expect(fullRec.consoleLog).toHaveLength(80);
    expect(fullRec.debugPending.console).toEqual([]);
    expect(fullRec.recentConsoleFingerprints.size).toBe(0);

    // 超过 8MiB 水位：warn 把非录制页当前文档压至 ≤4MiB
    const bigBody = 'x'.repeat(5 * 1024 * 1024);
    const heavyTab = tab({ debugDocumentSeq: 1 });
    heavyTab.netLog.push(
      Object.assign(entry({ id: 'h1', body: bigBody }), { navigationId: 1 }),
      Object.assign(entry({ id: 'h2', body: bigBody }), { navigationId: 1 }),
    );
    heavyTab.netBodyBytes = bigBody.length * 2;
    const warnHeavy = reclaimWebGroupsMemory([{ tabs: [heavyTab, fullRec] }], false);
    expect(warnHeavy.reclaimedBodyBytes).toBeGreaterThan(0);
    expect(heavyTab.netBodyBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(fullRec.netLog[0]?.body).toBe('old');

    const critRes = reclaimWebGroupsMemory([{ tabs: [normalTab, fullRec] }], true);
    expect(critRes.reclaimedBodyBytes).toBe('abc'.length + 'old'.length);
    expect(critRes.trimmedConsoleEntries).toBe(30);
    expect(normalTab.netLog[1]?.body).toBeUndefined();
    expect(fullRec.netLog[0]?.body).toBeUndefined();
    expect(fullRec.netLog[1]?.body).toBe('new');
    expect(fullRec.consoleLog).toHaveLength(50);
  });

  it('BoundedStreamRing 惰性脱敏：高频 WS/SSE 淘汰的常规帧零正则开销，仅在读取时对存活帧脱敏', async () => {
    const t = tab();
    onNetRequest(t, { requestId: 'ws-flood', type: 'WebSocket', request: { method: 'GET', url: 'wss://a.example/logs' } }, () => undefined);
    onNetRequest(t, { requestId: 'sse-flood', type: 'EventSource', request: { method: 'GET', url: 'https://a.example/sse-logs' } }, () => undefined);

    maskSpy.fn!.mockClear();
    const pad = 'L'.repeat(8 * 1024);
    for (let i = 0; i < 40; i++) {
      onNetWebSocketFrame(
        t,
        {
          requestId: 'ws-flood',
          response: {
            opcode: 1,
            payloadData: `frame-${i} {"token":"WS_SECRET_TOKEN_${i}"} https://a.example/api?token=URL_WS_TOK_${i} ${pad}`,
          },
        },
        'received',
        () => undefined,
      );
      onNetEventSourceMessage(
        t,
        {
          requestId: 'sse-flood',
          eventName: 'log',
          data: `event-${i} {"password":"SSE_SECRET_PWD_${i}"} https://a.example/s?api_key=URL_SSE_KEY_${i} ${pad}`,
        },
        () => undefined,
      );
    }

    // 80 帧 × ~8KiB > 128KiB 环上限，约 50 帧已淘汰；写入路径对常规帧必须零脱敏调用
    expect(maskSpy.fn).toHaveBeenCalledTimes(0);
    const wsState = t.netAgentStreams?.get('ws-flood');
    const sseState = t.netAgentStreams?.get('sse-flood');
    expect(wsState).toBeDefined();
    expect(sseState).toBeDefined();
    expect(wsState!.ring.length).toBeGreaterThan(0);
    expect(wsState!.ring.length).toBeLessThan(40);
    expect(sseState!.ring.length).toBeGreaterThan(0);
    expect(sseState!.ring.length).toBeLessThan(40);
    expect(wsState!.ring.toArray().every((f) => !f.masked)).toBe(true);

    // 显式读正文：仅对环内仍存活的帧执行一次脱敏
    const outcomes = await collectNetworkBodies(t, ['ws-flood', 'sse-flood']);
    expect(maskSpy.fn!.mock.calls.length).toBe(wsState!.ring.length + sseState!.ring.length);

    const wsOut = outcomes.get('ws-flood');
    const sseOut = outcomes.get('sse-flood');
    const wsBody = wsOut && 'body' in wsOut ? wsOut.body : '';
    const sseBody = sseOut && 'body' in sseOut ? sseOut.body : '';
    expect(wsBody).toContain('frame-39');
    expect(wsBody).not.toContain('WS_SECRET_TOKEN_39');
    expect(wsBody).not.toContain('URL_WS_TOK_39');
    expect(wsOut && 'wsCapturedFrameCount' in wsOut ? wsOut.wsCapturedFrameCount : 0).toBe(40);
    expect(wsOut && 'wsFrameCount' in wsOut ? wsOut.wsFrameCount : 0).toBe(wsState!.ring.length);
    expect(wsOut && 'wsTruncated' in wsOut ? wsOut.wsTruncated : false).toBe(true);

    expect(sseBody).toContain('event-39');
    expect(sseBody).not.toContain('SSE_SECRET_PWD_39');
    expect(sseBody).not.toContain('URL_SSE_KEY_39');
    expect(sseOut && 'wsCapturedFrameCount' in sseOut ? sseOut.wsCapturedFrameCount : 0).toBe(40);
    expect(sseOut && 'wsFrameCount' in sseOut ? sseOut.wsFrameCount : 0).toBe(sseState!.ring.length);
    // 变异点：把正则脱敏放回 appendStreamBody 热路径 → 写入后 toHaveBeenCalledTimes(0) 直接红。
  });

  it('契约 846：超 128KiB 单帧在裁尾边界附近含凭据时先有界预截断脱敏再裁尾，不切掉键名泄密且读时不重复脱敏', async () => {
    const t = tab();
    onNetRequest(t, { requestId: 'ws-edge', type: 'WebSocket', request: { method: 'GET', url: 'wss://a.example/edge' } }, () => undefined);
    onNetRequest(t, { requestId: 'ws-huge', type: 'WebSocket', request: { method: 'GET', url: 'wss://a.example/huge' } }, () => undefined);

    // 构造精确跨 128KiB 裁尾边界的帧："password":" 落在边界前被裁掉，仅值半段留在 128KiB 尾窗内；
    // 同时包含 sk-secret 边界 token。若先裁尾后脱敏，无前缀的 BOUNDARY_RAW_PASSWORD 将明文泄漏。
    const tailPad = 'B'.repeat(128 * 1024 - 24);
    const edgePayload = `${'A'.repeat(16 * 1024)}{"token":"sk-secret-boundary-99999999","password":"BOUNDARY_RAW_PASSWORD_8888","p":"${tailPad}"}`;
    // 构造 >256KiB（超过 2×maxBytes 预截断窗）的超大单帧，凭据同样位于距尾部 128KiB 边界处
    const hugePayload = `${'H'.repeat(300 * 1024)}{"token":"HUGE_FRAME_BOUNDARY_SECRET_7777","p":"${tailPad}"}`;

    maskSpy.fn!.mockClear();
    onNetWebSocketFrame(t, { requestId: 'ws-edge', response: { opcode: 1, payloadData: edgePayload } }, 'received', () => undefined);
    onNetWebSocketFrame(t, { requestId: 'ws-huge', response: { opcode: 1, payloadData: hugePayload } }, 'received', () => undefined);
    expect(maskSpy.fn).toHaveBeenCalledTimes(2);

    const edgeFrame = t.netAgentStreams?.get('ws-edge')?.ring.toArray()[0];
    const hugeFrame = t.netAgentStreams?.get('ws-huge')?.ring.toArray()[0];
    expect(edgeFrame?.masked).toBe(true);
    expect(edgeFrame!.bytes).toBeLessThanOrEqual(128 * 1024);
    expect(edgeFrame!.raw).not.toContain('BOUNDARY_RAW_PASSWORD_8888');
    expect(edgeFrame!.raw).not.toContain('sk-secret-boundary-99999999');
    expect(hugeFrame?.masked).toBe(true);
    expect(hugeFrame!.bytes).toBeLessThanOrEqual(128 * 1024);
    expect(hugeFrame!.raw).not.toContain('HUGE_FRAME_BOUNDARY_SECRET_7777');

    // 已在入环裁尾阶段完成脱敏，读取时直接复用不再重复跑正则
    maskSpy.fn!.mockClear();
    const outcomes = await collectNetworkBodies(t, ['ws-edge', 'ws-huge']);
    expect(maskSpy.fn).toHaveBeenCalledTimes(0);
    const edgeOut = outcomes.get('ws-edge');
    const hugeOut = outcomes.get('ws-huge');
    expect(edgeOut && 'body' in edgeOut ? edgeOut.body : '').not.toContain('BOUNDARY_RAW_PASSWORD_8888');
    expect(edgeOut && 'body' in edgeOut ? edgeOut.body : '').not.toContain('sk-secret-boundary-99999999');
    expect(edgeOut && 'wsTruncated' in edgeOut ? edgeOut.wsTruncated : false).toBe(true);
    expect(hugeOut && 'body' in hugeOut ? hugeOut.body : '').not.toContain('HUGE_FRAME_BOUNDARY_SECRET_7777');
    expect(hugeOut && 'wsTruncated' in hugeOut ? hugeOut.wsTruncated : false).toBe(true);
    // 变异点：truncate 钩子先 trimUtf8TailSafe 后脱敏 → BOUNDARY_RAW_PASSWORD_8888 明文泄漏直接红。
  });

  it('trimGlobalGroupsNetBodies 接入 ByteWatermarkGate：高水位上方净增长不足 64KiB 跳过全量扫描，跨步长放行', () => {
    const gate = new ByteWatermarkGate(GLOBAL_NET_BODY_BUDGET, GLOBAL_TRIM_STEP_BYTES);
    // 录制页常驻超 24MiB 高水位且受保护不可淘汰，用于模拟活跃高水位场景
    const recTab = tab({ lastActiveAt: 10, recording: true });
    const recChunk = 'r'.repeat(GLOBAL_NET_BODY_BUDGET + 100 * 1024);
    recTab.netLog.push(entry({ id: 'rec-heavy', body: recChunk }));
    recTab.netBodyBytes = recChunk.length;

    const idleTab = tab({ lastActiveAt: 20, debugDocumentSeq: 1 });
    const seed10k = 'a'.repeat(10 * 1024);
    idleTab.netLog.push(Object.assign(entry({ id: 'idle-0', body: seed10k }), { navigationId: 1 }));
    idleTab.netBodyBytes = seed10k.length;

    const groups = [{ tabs: [recTab, idleTab] }];

    // 首次越过 24MiB 高水位：放行清理 idleTab 并记录 post-trim 水位（recChunk.length）
    const first = trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate);
    expect(first).toEqual({ tabsTouched: 1, reclaimedBytes: seed10k.length });
    expect(idleTab.netBodyBytes).toBe(0);

    // 净增长 32KiB (< 64KiB 步长) → 门控拦截，跳过全量扫描与淘汰
    const chunk32k = 'b'.repeat(32 * 1024);
    idleTab.netLog.push(Object.assign(entry({ id: 'idle-1', body: chunk32k }), { navigationId: 1 }));
    idleTab.netBodyBytes += chunk32k.length;
    const skipped1 = trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate);
    expect(skipped1).toEqual({ tabsTouched: 0, reclaimedBytes: 0 });
    expect(idleTab.netBodyBytes).toBe(chunk32k.length);

    // 再增 31KiB（累计净增长 63KiB < 64KiB）→ 仍跳过
    const chunk31k = 'c'.repeat(31 * 1024);
    idleTab.netLog.push(Object.assign(entry({ id: 'idle-2', body: chunk31k }), { navigationId: 1 }));
    idleTab.netBodyBytes += chunk31k.length;
    const skipped2 = trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate);
    expect(skipped2).toEqual({ tabsTouched: 0, reclaimedBytes: 0 });
    expect(idleTab.netBodyBytes).toBe(63 * 1024);

    // 再增 1KiB（累计净增长正好 64KiB === GLOBAL_TRIM_STEP_BYTES）→ 放行并清理 idleTab
    const chunk1k = 'd'.repeat(1024);
    idleTab.netLog.push(Object.assign(entry({ id: 'idle-3', body: chunk1k }), { navigationId: 1 }));
    idleTab.netBodyBytes += chunk1k.length;
    const triggered = trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate);
    expect(triggered).toEqual({ tabsTouched: 1, reclaimedBytes: 64 * 1024 });
    expect(idleTab.netBodyBytes).toBe(0);

    // 总字节回落至高水位以下后，门控自动下调基线；再次跃过高水位时立即放行
    recTab.netLog = [];
    recTab.netBodyBytes = 0;
    const below = trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate);
    expect(below).toEqual({ tabsTouched: 0, reclaimedBytes: 0 });

    const big25m = 'e'.repeat(GLOBAL_NET_BODY_BUDGET + 1024 * 1024);
    idleTab.netLog.push(Object.assign(entry({ id: 'idle-4', body: big25m }), { navigationId: 1 }));
    idleTab.netBodyBytes = big25m.length;
    const reTriggered = trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate);
    expect(reTriggered).toEqual({ tabsTouched: 1, reclaimedBytes: big25m.length });
    expect(idleTab.netBodyBytes).toBe(0);
    // 变异点：trimGlobalGroupsNetBodies 忽略 gate 参数 → skipped1/skipped2 误淘汰直接红。
  });

  it('ByteWatermarkGate 峰值回落无死区且 WebAgentBridgeHost.clearAll 重置全局门控', async () => {
    const gate = new ByteWatermarkGate(GLOBAL_NET_BODY_BUDGET, GLOBAL_TRIM_STEP_BYTES);
    const recTab = tab({ lastActiveAt: 10, recording: true });
    const idleTab = tab({ lastActiveAt: 20, debugDocumentSeq: 1 });
    const groups = [{ tabs: [recTab, idleTab] }];

    // (a) 峰值 25MiB -> recTab 回落到仍高于 24MiB 高水位的 24MiB+100KiB -> 净增 64KiB 立即触发淘汰
    const peak25m = 'r'.repeat(GLOBAL_NET_BODY_BUDGET + 1024 * 1024);
    recTab.netLog.push(entry({ id: 'rec-peak', body: peak25m }));
    recTab.netBodyBytes = peak25m.length;
    const seed = 's'.repeat(16 * 1024);
    idleTab.netLog.push(Object.assign(entry({ id: 'idle-seed', body: seed }), { navigationId: 1 }));
    idleTab.netBodyBytes = seed.length;
    expect(trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate)).toEqual({
      tabsTouched: 1,
      reclaimedBytes: seed.length,
    });

    const lowerAboveHw = 'r'.repeat(GLOBAL_NET_BODY_BUDGET + 100 * 1024);
    recTab.netLog = [entry({ id: 'rec-lower', body: lowerAboveHw })];
    recTab.netBodyBytes = lowerAboveHw.length;
    // 首次观察到回落：不淘汰，但将 lastCheckedBytes 下调到 24MiB+100KiB
    expect(trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate)).toEqual({
      tabsTouched: 0,
      reclaimedBytes: 0,
    });
    const grow64k = 'g'.repeat(GLOBAL_TRIM_STEP_BYTES);
    idleTab.netLog.push(Object.assign(entry({ id: 'idle-grow-a', body: grow64k }), { navigationId: 1 }));
    idleTab.netBodyBytes = grow64k.length;
    expect(trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate)).toEqual({
      tabsTouched: 1,
      reclaimedBytes: grow64k.length,
    });
    expect(idleTab.netBodyBytes).toBe(0);

    // (b) 峰值 25MiB -> 未经中间检查跌破高水位（recTab 清空），随后直接回升至高水位上方 24MiB+100KiB -> 再增 64KiB 立即触发淘汰
    recTab.netLog = [entry({ id: 'rec-peak-2', body: peak25m })];
    recTab.netBodyBytes = peak25m.length;
    idleTab.netLog = [Object.assign(entry({ id: 'idle-seed-2', body: seed }), { navigationId: 1 })];
    idleTab.netBodyBytes = seed.length;
    expect(trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate)).toEqual({
      tabsTouched: 1,
      reclaimedBytes: seed.length,
    });

    // 未调用 trim：recTab 跌到 0，idleTab 直接跃过 24MiB 到 24MiB+100KiB
    recTab.netLog = [];
    recTab.netBodyBytes = 0;
    const jumpAboveHw = 'j'.repeat(GLOBAL_NET_BODY_BUDGET + 100 * 1024);
    idleTab.netLog = [Object.assign(entry({ id: 'idle-jump', body: jumpAboveHw }), { navigationId: 1 })];
    idleTab.netBodyBytes = jumpAboveHw.length;
    expect(trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate)).toEqual({
      tabsTouched: 0,
      reclaimedBytes: 0,
    });
    idleTab.netLog.push(Object.assign(entry({ id: 'idle-grow-b', body: grow64k }), { navigationId: 1 }));
    idleTab.netBodyBytes += grow64k.length;
    const trimAfterJump = trimGlobalGroupsNetBodies(groups, undefined, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET, gate);
    expect(trimAfterJump.tabsTouched).toBe(1);
    expect(trimAfterJump.reclaimedBytes).toBeGreaterThanOrEqual(jumpAboveHw.length);
    expect(idleTab.netBodyBytes).toBeLessThanOrEqual(GLOBAL_NET_BODY_TARGET);

    // WebAgentBridgeHost.clearAll() 必须重置 globalBodyGate，防止清理后沿用陈旧高水位
    const { WebAgentBridgeHost } = await import('./webAgentBridgeHost');
    const host = new WebAgentBridgeHost({
      groups: new Map(),
      send: () => undefined,
      pushState: () => undefined,
    } as never);
    const hostGate = (host as unknown as { globalBodyGate: ByteWatermarkGate }).globalBodyGate;
    hostGate.record(GLOBAL_NET_BODY_BUDGET + 2 * 1024 * 1024);
    expect(hostGate.shouldRun(GLOBAL_NET_BODY_BUDGET + 1)).toBe(false);
    host.clearAll();
    expect(hostGate.shouldRun(GLOBAL_NET_BODY_BUDGET + 1)).toBe(true);
  });

  it('契约 846 边界防绕过：>256KiB 帧经 URL 剥离缩至 <128KiB 时不暴露 -preCap 断键凭据，普通大帧仍保留完整 128KiB 尾窗', async () => {
    const t = tab();
    onNetRequest(t, { requestId: 'ws-shrink-only', type: 'WebSocket', request: { method: 'GET', url: 'wss://a.example/s1' } }, () => undefined);
    onNetRequest(t, { requestId: 'ws-shrink-tail', type: 'WebSocket', request: { method: 'GET', url: 'wss://a.example/s2' } }, () => undefined);
    onNetRequest(t, { requestId: 'ws-normal-big', type: 'WebSocket', request: { method: 'GET', url: 'wss://a.example/s3' } }, () => undefined);

    const preCap = 256 * 1024;
    // (1) "password": 精确落在 -preCap 之前被劈断，紧随其后的超大 #fragment URL 被 redactTextUrls 剥掉后总长 <128KiB
    const secretVal = '"LEAKED_SECRET_9999"';
    const urlMid = ',"u":"https://a.example/x#';
    const closeSuffix = '"}';
    const fragOnlyLen = preCap - secretVal.length - urlMid.length - closeSuffix.length;
    const shrinkOnlyPayload = `${'P'.repeat(40 * 1024)}{"password":${secretVal}${urlMid}${'f'.repeat(fragOnlyLen)}${closeSuffix}`;

    // (2) 同上断键 + >128KiB #fragment URL，但尾部保留 6KiB 正常数据 -> 断键凭据被丢弃，尾部标记仍完整保留
    const cleanTail = `","tail":"${'T'.repeat(6 * 1024)}END_MARKER_OK"}`;
    const fragTailLen = preCap - secretVal.length - urlMid.length - cleanTail.length;
    const shrinkWithTailPayload = `${'P'.repeat(40 * 1024)}{"password":${secretVal}${urlMid}${'f'.repeat(fragTailLen)}${cleanTail}`;

    // (3) 普通 >256KiB 帧（无超大 URL）：丢弃 4KiB 前缘保护区后仍剩 ~252KiB > 128KiB，完整保留 128KiB 尾窗
    const normalBigPayload = `${'N'.repeat(300 * 1024)}END_NORMAL_BIG`;

    onNetWebSocketFrame(t, { requestId: 'ws-shrink-only', response: { opcode: 1, payloadData: shrinkOnlyPayload } }, 'received', () => undefined);
    onNetWebSocketFrame(t, { requestId: 'ws-shrink-tail', response: { opcode: 1, payloadData: shrinkWithTailPayload } }, 'received', () => undefined);
    onNetWebSocketFrame(t, { requestId: 'ws-normal-big', response: { opcode: 1, payloadData: normalBigPayload } }, 'received', () => undefined);

    const shrinkOnlyFrame = t.netAgentStreams?.get('ws-shrink-only')?.ring.toArray()[0];
    const shrinkTailFrame = t.netAgentStreams?.get('ws-shrink-tail')?.ring.toArray()[0];
    const normalBigFrame = t.netAgentStreams?.get('ws-normal-big')?.ring.toArray()[0];

    expect(shrinkOnlyFrame?.masked).toBe(true);
    expect(shrinkOnlyFrame?.raw).not.toContain('LEAKED_SECRET_9999');
    expect(shrinkTailFrame?.masked).toBe(true);
    expect(shrinkTailFrame?.raw).not.toContain('LEAKED_SECRET_9999');
    expect(shrinkTailFrame?.raw).toContain('END_MARKER_OK');
    expect(normalBigFrame?.masked).toBe(true);
    expect(normalBigFrame?.bytes).toBe(128 * 1024);
    expect(normalBigFrame?.raw.endsWith('END_NORMAL_BIG')).toBe(true);

    const outcomes = await collectNetworkBodies(t, ['ws-shrink-only', 'ws-shrink-tail', 'ws-normal-big']);
    const o1 = outcomes.get('ws-shrink-only');
    const o2 = outcomes.get('ws-shrink-tail');
    const o3 = outcomes.get('ws-normal-big');
    expect(o1 && 'body' in o1 ? o1.body : '').not.toContain('LEAKED_SECRET_9999');
    expect(o2 && 'body' in o2 ? o2.body : '').not.toContain('LEAKED_SECRET_9999');
    expect(o2 && 'body' in o2 ? o2.body : '').toContain('END_MARKER_OK');
    expect(o3 && 'body' in o3 ? o3.body : '').toContain('END_NORMAL_BIG');
  });

  it('非标准/空 type 的流条目在被 2MiB 预算驱逐后仍走流分支返回 stream-dropped，绝不穿透暴露未脱敏 e.body', async () => {
    const t = tab();
    // 模拟 responseReceived 早于 requestWillBeSent 导致的空 type 存根，再经 SSE 帧写入未脱敏 e.body 与 netAgentStreams
    const stub = entry({ id: 'sse-empty-type', type: '' });
    t.netLog.push(stub);
    onNetEventSourceMessage(
      t,
      { requestId: 'sse-empty-type', eventName: 'message', data: '{"token":"RAW_STREAM_SECRET_777"}' },
      () => undefined,
    );
    expect(stub.body).toContain('RAW_STREAM_SECRET_777');

    // 用其他流把该页签推过 2MiB 预算，驱逐 sse-empty-type 的 agent ring（e.body 仍留在调试抽屉对象上）
    const fillPayload = 'Z'.repeat(120 * 1024);
    for (let i = 0; i < 20; i += 1) {
      const id = `ws-fill-${i}`;
      onNetRequest(t, { requestId: id, type: 'WebSocket', request: { method: 'GET', url: `wss://a.example/${id}` } }, () => undefined);
      onNetWebSocketFrame(t, { requestId: id, response: { opcode: 1, payloadData: fillPayload } }, 'received', () => undefined);
    }
    expect(t.netAgentStreams?.get('sse-empty-type')?.dropped).toBe(true);

    const outcomes = await collectNetworkBodies(t, ['sse-empty-type']);
    const out = outcomes.get('sse-empty-type');
    expect(out && 'code' in out ? out.code : undefined).toBe('stream-dropped');
    expect(out && 'body' in out ? out.body : '').not.toContain('RAW_STREAM_SECRET_777');
  });
});
