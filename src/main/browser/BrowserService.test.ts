/**
 * BrowserService 审批行为单测：「本会话允许」记忆命中跳过审批、敏感目标豁免、
 * auto/yolo 免审批档直通、answerPermission 新 optionId 路径、stop 清空记忆。
 * electron / playwright-core / BrowserHost / logger 全部 mock，不拉真实浏览器
 * —— run/probeActionSensitive 按用例 stub，审批走真实 requestApproval 通道。
 */

import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-browser-test-')) },
}));

vi.mock('playwright-core', () => ({ chromium: { connectOverCDP: vi.fn() } }));

vi.mock('./BrowserHost', () => ({
  BrowserHost: class {
    running = true;
    exitHook: (() => void) | undefined;
    setExitHook(fn: () => void): void {
      this.exitHook = fn;
    }
    async ensure(): Promise<number> {
      return 0;
    }
    stop(): void {}
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { BrowserService } from './BrowserService';

type Send = ReturnType<typeof vi.fn>;

interface PermRequest {
  requestId: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  browserAction?: { sensitive?: boolean };
}

function harness(settings?: Record<string, unknown>): { svc: BrowserService; send: Send } {
  const store = { get: () => ({ browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'ask' }, claudeMcpConfig: '', ...settings }) };
  const svc = new BrowserService(store as never);
  (svc as unknown as { status: string }).status = 'running';
  // execute() 的 CDP 活性检查：测试不拉真实浏览器，假装连接健康。
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = { isConnected: () => true };
  (svc as unknown as { run: unknown }).run = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  const send = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);
  return { svc, send };
}

/** 已发出的 permission.request 事件（按发送顺序）。 */
function requests(send: Send): PermRequest[] {
  return send.mock.calls
    .map((c) => (c[1] as { event?: { type?: string } }).event)
    .filter((e) => e?.type === 'permission.request') as unknown as PermRequest[];
}

async function waitRequests(send: Send, count: number): Promise<void> {
  await vi.waitFor(() => expect(requests(send).length).toBe(count));
}

describe('本会话允许（allow_session）', () => {
  it('审批卡选项：允许 / 本会话允许 / 拒绝（本会话允许居中，kind=allow_always）', async () => {
    const { svc, send } = harness();
    const p = svc.execute('s1', 'click', { uid: 1 });
    await waitRequests(send, 1);
    const req = requests(send)[0]!;
    expect(req.options.map((o) => o.optionId)).toEqual(['allow', 'allow_session', 'reject']);
    expect(req.options[1]).toMatchObject({ name: '本会话允许该域', kind: 'allow_always' });
    svc.answerPermission(req.requestId, 'reject');
    expect((await p).isError).toBe(true);
  });

  it('allow_session 应答后同会话同工具不再弹卡；异工具（evaluate_script）仍审批', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { uid: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    expect((await p1).isError).toBeUndefined();

    // 记忆命中：直接放行，无新审批卡
    expect((await svc.execute('s1', 'click', { uid: 2 })).isError).toBeUndefined();
    expect(requests(send).length).toBe(1);

    // 工具粒度校验：允许 click ≠ 允许 evaluate_script
    const p3 = svc.execute('s1', 'evaluate_script', { script: '1+1' });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p3).isError).toBeUndefined();
  });

  it('allow 单次放行不记忆：下次同工具仍弹卡', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { uid: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    await p1;
    const p2 = svc.execute('s1', 'click', { uid: 2 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });

  it('navigate 白名单外按 host 记忆：同 host 直通、异 host 仍审批', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'navigate_page', { url: 'https://example.com/a' });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    await p1;

    expect((await svc.execute('s1', 'navigate_page', { url: 'https://example.com/b?x=1' })).isError).toBeUndefined();
    expect(requests(send).length).toBe(1);

    const p3 = svc.execute('s1', 'navigate_page', { url: 'https://other.net/' });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'reject');
    expect((await p3).isError).toBe(true);
  });

  it('stop 清空记忆：之后同工具重新审批', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { uid: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    await p1;

    await svc.stop();
    (svc as unknown as { status: string }).status = 'running';
    const p2 = svc.execute('s1', 'click', { uid: 2 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });
});

describe('敏感目标豁免（password/支付字段不吃记忆与直通）', () => {
  it('fill 记忆命中但目标敏感 → 仍逐次审批（审批卡 sensitive 高亮）', async () => {
    const { svc, send } = harness();
    (svc as unknown as { probeActionSensitive: unknown }).probeActionSensitive = vi.fn(async () => true);
    const p1 = svc.execute('s1', 'fill', { selector: '#pwd', value: 'x' });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.browserAction?.sensitive).toBe(true);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    await p1;

    // 记忆已写入，但敏感目标第二次仍弹卡
    const p2 = svc.execute('s1', 'fill', { selector: '#pwd', value: 'y' });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });

  it('yolo 直通遇敏感目标 → 仍审批；非敏感 → 直通', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    (svc as unknown as { probeActionSensitive: unknown }).probeActionSensitive = vi.fn(async () => true);
    const p1 = svc.execute('s1', 'fill', { selector: '#pwd', value: 'x' });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    await p1;

    (svc as unknown as { probeActionSensitive: unknown }).probeActionSensitive = vi.fn(async () => false);
    expect((await svc.execute('s1', 'fill', { selector: '#q', value: 'z' })).isError).toBeUndefined();
    expect(requests(send).length).toBe(1);
  });
});

describe('uid 敏感目标（password/支付字段）', () => {
  it('uid 命中最近快照的敏感集合 → yolo 也不直通，仍逐次审批', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    (svc as unknown as { refFor: (id: string) => { sensitiveUids: Set<number> } }).refFor('s1').sensitiveUids.add(7);

    const p1 = svc.execute('s1', 'fill', { uid: 7, value: 'x' });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.browserAction?.sensitive).toBe(true);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    expect((await p1).isError).toBeUndefined();

    // 已写入 allow_session 记忆，但敏感 uid 仍不吃记忆
    const p2 = svc.execute('s1', 'fill', { uid: 7, value: 'y' });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });
});

describe('inspect 档数据访问审批（E.2 验收矩阵）', () => {
  it('default：本次允许 → 再次弹卡 → 本会话允许该域 → 同域直通 → stop 后重弹', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.sessionPage = vi.fn(async () => ({ url: () => 'https://a.example/' }));
    anySvc.captureJpeg = vi.fn(async () => undefined);

    const p1 = svc.execute('s1', 'get_console', { limit: 10 });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(['allow', 'allow_session', 'reject']);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    expect((await p1).isError).toBeUndefined();

    const p2 = svc.execute('s1', 'get_console', { limit: 10 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow_session');
    expect((await p2).isError).toBeUndefined();

    const p3 = svc.execute('s1', 'get_console', { limit: 10 });
    expect((await p3).isError).toBeUndefined();
    expect(requests(send).length).toBe(2);

    await svc.stop();
    (svc as unknown as { status: string }).status = 'running';
    (svc as unknown as { pwBrowser: unknown }).pwBrowser = { isConnected: () => true };

    const p4 = svc.execute('s1', 'get_console', { limit: 10 });
    await waitRequests(send, 3);
    svc.answerPermission(requests(send)[2]!.requestId, 'allow');
    expect((await p4).isError).toBeUndefined();
  });

  it('auto：get_console 直通；get_storage(values+keys) 仍逐次弹卡；get_network(includeBody) 弹卡且带「本会话允许所有 network」', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'auto' })) as never);
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.sessionPage = vi.fn(async () => ({ url: () => 'https://a.example/' }));
    anySvc.captureJpeg = vi.fn(async () => undefined);

    expect((await svc.execute('s1', 'get_console', { limit: 10 })).isError).toBeUndefined();
    expect(requests(send).length).toBe(0);

    const p1 = svc.execute('s1', 'get_storage', { values: true, keys: ['token'] });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(['allow', 'reject']);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    expect((await p1).isError).toBeUndefined();

    const p2 = svc.execute('s1', 'get_network', { limit: 5, includeBody: true });
    await waitRequests(send, 2);
    expect(requests(send)[1]!.options.map((o) => o.optionId)).toEqual(['allow', 'allow_session', 'reject']);
    expect(requests(send)[1]!.options[1]).toMatchObject({ name: '本会话允许所有 network', kind: 'allow_always' });
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });

  it('default：get_network(includeBody) 本会话允许后同域直通、异域仍弹卡；不连带摘要档', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const anySvc = svc as unknown as Record<string, unknown>;
    let pageUrl = 'https://a.example/';
    anySvc.sessionPage = vi.fn(async () => ({ url: () => pageUrl }));
    anySvc.captureJpeg = vi.fn(async () => undefined);

    // 首次：弹卡 → 选「本会话允许所有 network」
    const p1 = svc.execute('s1', 'get_network', { limit: 5, includeBody: true });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.options[1]!.optionId).toBe('allow_session');
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    expect((await p1).isError).toBeUndefined();

    // 记忆命中：同域 includeBody 直通，无新审批卡
    expect((await svc.execute('s1', 'get_network', { limit: 5, includeBody: true })).isError).toBeUndefined();
    expect(requests(send).length).toBe(1);

    // 记忆不连带摘要档：同域无 includeBody 仍按 default 弹卡
    const p3 = svc.execute('s1', 'get_network', { limit: 5 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p3).isError).toBeUndefined();

    // 异域：记忆不跨 host
    pageUrl = 'https://b.example/';
    const p4 = svc.execute('s1', 'get_network', { limit: 5, includeBody: true });
    await waitRequests(send, 3);
    svc.answerPermission(requests(send)[2]!.requestId, 'allow');
    expect((await p4).isError).toBeUndefined();
  });

  it("devtoolsReadPolicy='off'：inspect 工具不在 MCP manifest，read 错误摘要仍在", () => {
    const store = {
      get: () => ({
        browserUse: { enabled: true, mode: 'builtin', warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'off' },
        claudeMcpConfig: '',
      }),
    };
    const svc = new BrowserService(store as never);
    const manifest = JSON.parse((svc as unknown as { manifestJson: () => string }).manifestJson()) as Array<{ name: string }>;
    const names = manifest.map((t) => t.name);
    expect(names).not.toContain('get_console');
    expect(names).not.toContain('get_network');
    expect(names).not.toContain('get_storage');
    expect(names).toContain('get_console_errors');
    expect(names).toContain('get_network_errors');
  });
});


describe('数据采集域名白名单（devtoolsWhitelist）豁免', () => {
  function devtoolsHarness(devtoolsWhitelist: string[]): { svc: BrowserService; send: Send } {
    const { svc, send } = harness({ browserUse: { enabled: true, mode: 'builtin', warmStart: true, navWhitelist: [], devtoolsWhitelist, agentTabs: true, devtoolsReadPolicy: 'ask' } });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.sessionPage = vi.fn(async () => ({ url: () => 'https://example.com/' }));
    anySvc.captureJpeg = vi.fn(async () => undefined);
    return { svc, send };
  }

  it('白名单命中：get_network / get_storage（含 values/includeBody 深读档）免审批直通', async () => {
    const { svc, send } = devtoolsHarness(['example.com']);
    expect((await svc.execute('s1', 'get_network', { limit: 5 })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'get_network', { limit: 5, includeBody: true })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'get_storage', { values: true, keys: ['token'] })).isError).toBeUndefined();
    expect(requests(send).length).toBe(0);
  });

  it('白名单命中不豁免 get_console：仍逐次审批', async () => {
    const { svc, send } = devtoolsHarness(['example.com']);
    const p = svc.execute('s1', 'get_console', { limit: 10 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    expect((await p).isError).toBeUndefined();
  });

  it('白名单外 host：get_storage(values) 仍逐次审批（逐次审批底线）', async () => {
    const { svc, send } = devtoolsHarness(['other.net']);
    const p = svc.execute('s1', 'get_storage', { values: true, keys: ['token'] });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(['allow', 'reject']);
    svc.answerPermission(requests(send)[0]!.requestId, 'reject');
    expect((await p).isError).toBe(true);
  });
});

describe('免审批档直通（auto/yolo）', () => {
  it('yolo：write 与白名单外 navigate 免审批直接执行', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    expect((await svc.execute('s1', 'click', { uid: 1 })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'navigate_page', { url: 'https://nope.example/' })).isError).toBeUndefined();
    expect(requests(send).length).toBe(0);
  });

  it('auto 同义通透；default/未知会话照旧审批（fail-closed）', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'auto' })) as never);
    expect((await svc.execute('s1', 'scroll_page', { direction: 'down' })).isError).toBeUndefined();
    expect(requests(send).length).toBe(0);

    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const p1 = svc.execute('s1', 'scroll_page', { direction: 'up' });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    await p1;

    svc.bindSessionResolver((() => undefined) as never);
    const p2 = svc.execute('s1', 'scroll_page', { direction: 'up' });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });

  it('evaluate_script 页内脚本永不 settle：30s 硬预算收口并释放会话串行锁', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = harness();
      svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
      const anySvc = svc as unknown as Record<string, unknown>;
      // harness 把 run 整体 stub 了；本用例要测真实执行体的 evaluate 预算，换回原型实现。
      anySvc.run = (BrowserService.prototype as unknown as Record<string, unknown>).run;
      const page = {
        evaluate: vi
          .fn()
          .mockImplementationOnce(() => new Promise(() => undefined)) // 永不 settle（页内轮询条件永不成立类脚本）
          .mockImplementationOnce(async () => 'done'),
        url: () => 'https://a.example/',
      };
      anySvc.sessionPage = vi.fn(async () => page);
      anySvc.waitAfterAction = vi.fn(async () => undefined);
      anySvc.maybeAppendSnapshot = vi.fn(async (_ref: unknown, _page: unknown, base: string) => base);

      const first = svc.execute('s1', 'evaluate_script', { script: 'await new Promise(()=>{})' });
      await vi.advanceTimersByTimeAsync(31_000);
      const r1 = await first;
      const t1 = r1.content[0];
      expect(r1.isError).toBe(true);
      expect(t1?.type === 'text' ? t1.text : '').toContain('脚本执行超时');

      // 关键回归点：会话串行锁随超时收口放行，同会话后续调用不再排队挂死
      // （2026-08-21 jira 会话：evaluate 未回 → navigate 排队 126s 被用户打断）。
      const r2 = await svc.execute('s1', 'evaluate_script', { script: '1+1' });
      const t2 = r2.content[0];
      expect(r2.isError).toBeUndefined();
      expect(t2?.type === 'text' ? t2.text : '').toContain('done');
    } finally {
      vi.useRealTimers();
    }
  });

  it('extract_content 注入脚本可被真实 JS 解析器解析执行（模板串转义回归）', async () => {
    const { svc } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.run = (BrowserService.prototype as unknown as Record<string, unknown>).run;
    // 假页面：捕获注入的脚本源码，交给真实 JS 引擎解析 + 最小 DOM 桩执行。
    // 转义回退（模板串里 \\n 写成 \n → 字面换行落进正则/字符串字面量）时
    // new Function 直接抛 SyntaxError —— 与页面侧 page.evaluate 的失败方式一致。
    const fakeClone: Record<string, unknown> = { querySelectorAll: () => [], innerText: '标题\n\n\n\n正文\r\n末行', textContent: '' };
    fakeClone.cloneNode = () => fakeClone;
    const page = {
      evaluate: vi.fn((src: string, [selector]: [string]) => {
        const factory = new Function('document', `return (${src})`) as (d: unknown) => (s: string) => unknown;
        return factory({ querySelector: () => fakeClone, body: fakeClone })(selector);
      }),
      url: () => 'https://a.example/',
    };
    anySvc.sessionPage = vi.fn(async () => page);

    const r = await svc.execute('s1', 'extract_content', {});
    const t = r.content[0];
    expect(r.isError).toBeUndefined();
    const text = t?.type === 'text' ? t.text : '';
    expect(text).toContain('标题\n\n正文\n末行'); // \r 剥离、\n{3,} 折叠为 \n\n
    expect(text).not.toContain('\n\n\n');
  });
});

describe('answerPermission optionId 路径', () => {
  it('未知 requestId 静默忽略；取消/reject 判拒绝且不写记忆', async () => {
    const { svc, send } = harness();
    expect(() => svc.answerPermission('browser:nope', 'allow_session')).not.toThrow();

    const p1 = svc.execute('s1', 'click', { uid: 1 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, undefined);
    expect((await p1).isError).toBe(true);

    const p2 = svc.execute('s1', 'click', { uid: 2 });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'reject');
    expect((await p2).isError).toBe(true);

    // 两次均未通过 → 无记忆：第三次仍弹卡
    const p3 = svc.execute('s1', 'click', { uid: 3 });
    await waitRequests(send, 3);
    svc.answerPermission(requests(send)[2]!.requestId, 'allow');
    await p3;
  });
});

describe('Chrome 进程退出自愈（用户手关受管浏览器）', () => {
  it('exit 钩子：状态回 off、桶/焦点清场、面板推送', async () => {
    const { svc, send } = harness();
    // 造一个会话桶与焦点，模拟运行中状态
    (svc as unknown as { pages: Map<string, unknown> }).pages.set('s1', {});
    (svc as unknown as { focusSessionId: string }).focusSessionId = 's1';
    send.mockClear();

    (svc as unknown as { host: { exitHook?: () => void } }).host.exitHook?.();

    const st = svc.getState();
    expect(st.status).toBe('off');
    expect(st.error).toBeUndefined();
    expect(st.focusSessionId).toBeUndefined();
    expect((svc as unknown as { pages: Map<string, unknown> }).pages.size).toBe(0);
    expect((svc as unknown as { pwBrowser: unknown }).pwBrowser).toBeUndefined();
    // 面板即时反映（pushState 发 browserEvent）
    expect(send.mock.calls.length).toBeGreaterThan(0);
  });

  it('execute 双保险：CDP 断连但状态漏同步为 running 时，当场清场并 ensure 重拉', async () => {
    const { svc } = harness();
    // 断连：isConnected=false，但 status 仍是 running（漏同步场景）
    (svc as unknown as { pwBrowser: unknown }).pwBrowser = { isConnected: () => false };
    const ensureCalls: number[] = [];
    (svc as unknown as { ensure: unknown }).ensure = vi.fn(async () => {
      ensureCalls.push(1);
      (svc as unknown as { status: string }).status = 'running';
      (svc as unknown as { pwBrowser: unknown }).pwBrowser = { isConnected: () => true };
      return svc.getState();
    });

    const res = await svc.execute('s1', 'list_pages', {});
    expect(res.isError).toBeUndefined();
    expect(ensureCalls.length).toBe(1);
    expect(svc.getState().status).toBe('running');
  });

  it('stop() 后的 exit 钩子幂等：不覆盖 stop 的清场结果', async () => {
    const { svc } = harness();
    await svc.stop();
    expect(() => (svc as unknown as { host: { exitHook?: () => void } }).host.exitHook?.()).not.toThrow();
    expect(svc.getState().status).toBe('off');
  });
});


// ------------------------------------------------------------ token 效率 + 可靠性改造

/** 换回真实 run 执行体 + yolo 直通（harness 默认把 run 整体 stub 了）。 */
function realRun(svc: BrowserService): Record<string, unknown> {
  svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
  const anySvc = svc as unknown as Record<string, unknown>;
  anySvc.run = (BrowserService.prototype as unknown as Record<string, unknown>).run;
  return anySvc;
}

function resultText(r: { content: Array<{ type: string; text?: string }> }): string {
  const c = r.content[0];
  return c && c.type === 'text' ? (c.text ?? '') : '';
}

/** 从落盘回执文本里提取文件路径（`已写入文件：\n<path>\n`）。 */
function spilledPath(text: string): string {
  const m = /已写入文件：\n(.+)\n/.exec(text);
  expect(m, '回执应携带落盘文件路径').toBeTruthy();
  return m![1]!;
}

describe('大载荷落盘（extract_content / get_console / get_network）', () => {
  it('extract_content 超落盘阈值：完整内容写文件，结果只回头部摘录+路径+总字符数', async () => {
    const { svc } = harness();
    const anySvc = realRun(svc);
    const big = '正文'.repeat(40_000); // 80k 字符 > 60k 落盘阈值
    const page = { evaluate: vi.fn(async () => big), url: () => 'https://a.example/' };
    anySvc.sessionPage = vi.fn(async () => page);

    const r = await svc.execute('s1', 'extract_content', {});
    expect(r.isError).toBeUndefined();
    const text = resultText(r);
    expect(text).toContain('[已落盘]');
    expect(text).toContain(`${big.length} 字符`);
    expect(text).toContain('分页查看');
    expect(text.length).toBeLessThan(6_000); // 头部摘录 4k + 说明，绝不回灌全量
    const file = spilledPath(text);
    expect(file).toContain('browser-payloads');
    expect(readFileSync(file, 'utf8')).toBe(big); // 文件里是未截断全量
  });

  it('extract_content 介于截断与落盘阈值之间：既有截断行为不变（不落盘）', async () => {
    const { svc } = harness();
    const anySvc = realRun(svc);
    const page = { evaluate: vi.fn(async () => 'x'.repeat(30_000)), url: () => 'https://a.example/' };
    anySvc.sessionPage = vi.fn(async () => page);

    const text = resultText(await svc.execute('s1', 'extract_content', {}));
    expect(text).toContain('…[已截断');
    expect(text).not.toContain('[已落盘]');
  });

  it('落盘写文件失败：回落既有截断兜底，不硬错', async () => {
    const { svc } = harness();
    const anySvc = realRun(svc);
    const page = { evaluate: vi.fn(async () => 'x'.repeat(80_000)), url: () => 'https://a.example/' };
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.spillPayload = vi.fn(() => undefined); // 模拟磁盘写失败

    const text = resultText(await svc.execute('s1', 'extract_content', {}));
    expect(text).toContain('…[已截断');
    expect(text).not.toContain('[已落盘]');
  });

  it('get_console 超落盘阈值：脱敏后 JSON 全量写文件，回执头部保留 url/count 元信息', async () => {
    const { svc } = harness();
    const anySvc = svc as unknown as Record<string, unknown>;
    const entries = Array.from({ length: 40 }, (_, i) => ({ id: i, level: 'info', text: `log-${i}-` + 'y'.repeat(2_000), ts: i }));
    anySvc.builtinWebBrowser = () => ({
      agentDebugSnapshot: async () => ({ url: 'https://a.example/', title: 't', console: entries }),
    });
    anySvc.builtinTabIdForPage = async () => 'tab-1';

    const r = await (svc as unknown as { runGetConsole: (s: string, ref: unknown, p: unknown, a: unknown) => Promise<{ content: Array<{ type: string; text?: string }> }> })
      .runGetConsole('s1', {}, {}, { limit: 40 });
    const text = resultText(r);
    expect(text).toContain('[已落盘]');
    expect(text).toContain('"count": 40'); // 头部摘录保留元信息
    expect(text.length).toBeLessThan(6_000);
    const full = JSON.parse(readFileSync(spilledPath(text), 'utf8')) as { count: number; entries: unknown[] };
    expect(full.count).toBe(40);
    expect(full.entries).toHaveLength(40); // 文件里是全量条目
  });
});

describe('snapshot 降级链（CDP 采集失败/超时绝不硬错）', () => {
  function fakeStatePage(): Record<string, unknown> {
    return {
      url: () => 'https://a.example/',
      title: async () => 'a-title',
      evaluate: vi.fn(async () => ({ url: 'https://a.example/', title: 'a-title', readyState: 'complete' })),
    };
  }

  it('有最近一次成功快照 → 标注 stale 返回缓存（不抛硬错误）', async () => {
    const { svc } = harness();
    const anySvc = realRun(svc);
    const page = fakeStatePage();
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.getPageCdp = vi.fn(async () => { throw new Error('cdp down'); });
    // 同页二次快照（换页会清缓存，走不到 stale 分支）
    const ref = (svc as unknown as { refFor: (id: string) => { snapPage: unknown; lastSnapshotText: string | undefined } }).refFor('s1');
    ref.snapPage = page;
    ref.lastSnapshotText = '# url: https://a.example/\nuid=1 button "旧按钮"';

    const r = await svc.execute('s1', 'snapshot', {});
    expect(r.isError).toBeUndefined();
    const text = resultText(r);
    expect(text).toContain('stale');
    expect(text).toContain('快照采集失败');
    expect(text).toContain('uid=1 button "旧按钮"');
  });

  it('无缓存 → 降级为 url/title/readyState 结构态文本并明确标注', async () => {
    const { svc } = harness();
    const anySvc = realRun(svc);
    anySvc.sessionPage = vi.fn(async () => fakeStatePage());
    anySvc.getPageCdp = vi.fn(async () => { throw new Error('cdp down'); });

    const r = await svc.execute('s1', 'snapshot', {});
    expect(r.isError).toBeUndefined();
    const text = resultText(r);
    expect(text).toContain('快照不可用');
    expect(text).toContain('降级状态');
    expect(text).toContain('# url: https://a.example/');
    expect(text).toContain('# title: a-title');
    expect(text).toContain('# readyState: complete');
  });

  it('CDP 采集卡死：10s 硬预算收口走降级链，会话锁放行不挂死', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = harness();
      const anySvc = realRun(svc);
      const page = {
        ...fakeStatePage(),
        context: () => ({ newCDPSession: async () => ({ send: () => new Promise(() => undefined), detach: async () => {} }) }),
      };
      anySvc.sessionPage = vi.fn(async () => page);

      const p = svc.execute('s1', 'snapshot', {});
      await vi.advanceTimersByTimeAsync(11_000);
      const r = await p;
      expect(r.isError).toBeUndefined();
      expect(resultText(r)).toContain('快照不可用');

      // 锁已放行：后续调用立刻可执行（每次卡死采集都各自吃 10s 硬预算后降级）
      const p2 = svc.execute('s1', 'snapshot', {});
      await vi.advanceTimersByTimeAsync(11_000);
      const r2 = await p2;
      expect(r2.isError).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('写动作 settle（回执前有上限 DOM 静默）', () => {
  function fakeWritePage(evaluateImpl?: () => Promise<unknown>): { page: Record<string, unknown>; evaluate: ReturnType<typeof vi.fn> } {
    const evaluate = vi.fn(evaluateImpl ?? (async () => undefined));
    return {
      evaluate,
      page: {
        url: () => 'https://a.example/',
        title: async () => 't',
        keyboard: { press: vi.fn(async () => undefined) },
        waitForNavigation: () => new Promise(() => undefined), // 不触发导航：80ms 监听窗口放行
        evaluate,
      },
    };
  }

  it('press_key 回执前跑 DOM 静默探针（MutationObserver 脚本）', async () => {
    const { svc } = harness();
    const anySvc = realRun(svc);
    const { page, evaluate } = fakeWritePage();
    anySvc.sessionPage = vi.fn(async () => page);

    const r = await svc.execute('s1', 'press_key', { keys: 'Enter' });
    expect(r.isError).toBeUndefined();
    expect(resultText(r)).toContain('已按键 Enter');
    expect(evaluate).toHaveBeenCalled();
    const script = evaluate.mock.calls[0]?.[0];
    expect(typeof script === 'string' && script.includes('MutationObserver')).toBe(true);
  });

  it('settle 探针抛错（导航中途等）不阻塞回执', async () => {
    const { svc } = harness();
    const anySvc = realRun(svc);
    const { page } = fakeWritePage(async () => { throw new Error('执行上下文已销毁'); });
    anySvc.sessionPage = vi.fn(async () => page);

    const r = await svc.execute('s1', 'press_key', { keys: 'Tab' });
    expect(r.isError).toBeUndefined();
    expect(resultText(r)).toContain('已按键 Tab');
  });
});

describe('MCP 注册面（委托 McpLoopback，状态所有权唯一）', () => {
  it('ACP spec 携带会话 id 与已物化脚本；stop 关出口并删 endpoint.json', async () => {
    const { svc } = harness();

    const [spec] = svc.acpMcpServers('s1');
    expect(spec!.name).toBe('cyberslots-browser');
    expect(spec!.args[0]).toMatch(/browser-mcp[/\\]server\.mjs$/);
    expect(existsSync(spec!.args[0]!)).toBe(true);

    const env = Object.fromEntries(spec!.env.map((e) => [e.name, e.value]));
    expect(env.CYBERSLOTS_SESSION_ID).toBe('s1');
    expect(env.CYBERSLOTS_MCP_TOKEN).toMatch(/^[0-9a-f]{32}$/);

    // spec 创建点预热是异步的（fire-and-forget）：等 endpoint.json 落盘再 stop，
    // 验证出口确实随服务生命周期收口（审计 ②：Browser 与 Computer/Vision 同口径）。
    const endpoint = join(dirname(spec!.args[0]!), 'endpoint.json');
    await vi.waitFor(() => expect(existsSync(endpoint)).toBe(true), { timeout: 5_000 });

    await svc.stop();
    expect(existsSync(endpoint)).toBe(false);
  });
});

describe('挂起审批的回收收尾（stop / releaseSession，委托 ApprovalBroker）', () => {
  it('stop：挂起审批按拒绝收尾并解锁卡片（permission.resolved optionId undefined）', async () => {
    const { svc, send } = harness();
    const p = svc.execute('s1', 'click', { uid: 1 });
    await waitRequests(send, 1);
    const requestId = requests(send)[0]!.requestId;

    await svc.stop();
    expect((await p).isError).toBe(true);

    const resolved = send.mock.calls
      .map((c) => (c[1] as { event?: { type?: string; requestId?: string; optionId?: string } }).event)
      .filter((e) => e?.type === 'permission.resolved');
    expect(resolved.map((e) => e?.requestId)).toEqual([requestId]);
    expect(resolved[0]?.optionId).toBeUndefined();
  });

  it('releaseSession：只拒该会话的挂起审批，其他会话仍可正常应答', async () => {
    const { svc, send } = harness();
    const p1 = svc.execute('s1', 'click', { uid: 1 });
    await waitRequests(send, 1);
    const p2 = svc.execute('s2', 'click', { uid: 2 });
    await waitRequests(send, 2);

    await svc.releaseSession('s1');
    expect((await p1).isError).toBe(true);

    // 其他会话的挂起未受影响：应答后照常放行执行，不重弹审批卡
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
    expect(requests(send).length).toBe(2);
  });
});
