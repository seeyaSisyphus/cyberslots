/**
 * BrowserService 审批行为单测：「本会话允许」记忆命中跳过审批、敏感目标豁免、
 * auto/yolo 免审批档直通、answerPermission 新 optionId 路径、stop 清空记忆。
 * electron / playwright-core / BrowserHost / logger 全部 mock，不拉真实浏览器
 * —— run/probeActionSensitive 按用例 stub，审批走真实 requestApproval 通道。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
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

import { log } from '../log/logger';
import { bodyFailureText } from '../webbrowser/netBodyFetch';
import { BrowserService } from './BrowserService';
import { NETWORK_BODY_UNAVAILABLE_TEXT } from './dataTools';
// 共享 Page 替身（契约 204）：原手抄 fakeStatePage/fakeWritePage 与内联写动作页已收敛。
import { FakePage } from './__fixtures__/fakePage';

type Send = ReturnType<typeof vi.fn>;

interface PermRequest {
  requestId: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  title?: string;
  browserAction?: { sensitive?: boolean; summary?: string };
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

/** 审批路径只读现有页（spec C6）：把活动页放进会话桶，不再 stub sessionPage。 */
function seedPage(svc: BrowserService, page: FakePage): FakePage {
  (svc as unknown as { refFor: (id: string) => { page: unknown } }).refFor('s1').page = page;
  return page;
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

describe('审批前只读解析现有页（R2b 敏感探测回归）', () => {
  /** 已存在的 password 页：$eval 返回敏感属性（真实页面属性快照的最小替身）。 */
  function passwordPage(): FakePage {
    const page = new FakePage('a', { url: 'https://a.example/' });
    (page as unknown as { $eval: () => Promise<Record<string, string | null>> }).$eval =
      async () => ({
        type: 'password',
        name: 'pwd',
        id: 'pwd',
        autocomplete: 'current-password',
        'aria-label': null,
        placeholder: null,
      });
    return page;
  }

  /** 空桶 + 已存在未认领页：yolo 直通档，执行段 run 用真实实现。 */
  function existingPageHarness(): {
    svc: BrowserService;
    send: Send;
    page: FakePage;
    newPage: Send;
  } {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    const page = passwordPage();
    const newPage = vi.fn(async () => {
      throw new Error('探测路径不得建页');
    });
    const ctx = { pages: () => [page], newPage, newCDPSession: vi.fn() };
    (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
      isConnected: () => true,
      contexts: () => [ctx],
    };
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.run = (BrowserService.prototype as unknown as Record<string, unknown>).run;
    return { svc, send, page, newPage };
  }

  it('yolo + 空桶 + 已存在 password 页（selector）：仍触发敏感审批，审批前不 fill', async () => {
    // 变异点：probeSensitive 只读 ref.page（R2 旧实现）→ 空桶恒 false，yolo 直通
    // 直接 fill；本用例「审批卡 1 张 / sensitive 高亮 / fill 0 次」三处断言红。
    const { svc, send, newPage } = existingPageHarness();
    const anySvc = svc as unknown as Record<string, unknown>;
    const fill = vi.fn(async () => undefined);
    anySvc.fillBySelector = fill;

    const p = svc.execute('s1', 'fill', { selector: '#pwd', value: 'secret' });
    await waitRequests(send, 1);
    const req = requests(send)[0]!;
    expect(req.browserAction?.sensitive).toBe(true);
    expect(fill).not.toHaveBeenCalled();
    expect(newPage).not.toHaveBeenCalled();

    svc.answerPermission(req.requestId, 'reject');
    const r = await p;
    expect(r.isError).toBe(true);
    expect(fill).not.toHaveBeenCalled();
  });

  it('首次敏感审批等待期间导航：批准后不得写入新 URL', async () => {
    const { svc, send, page } = existingPageHarness();
    const anySvc = svc as unknown as Record<string, unknown>;
    const fill = vi.fn(async () => undefined);
    anySvc.fillBySelector = fill;

    const pending = svc.execute('s1', 'fill', { selector: '#pwd', value: 'secret' });
    await waitRequests(send, 1);
    await page.goto('https://new.example/');
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('页面已变化');
    expect(fill).not.toHaveBeenCalled();
  });

  it('执行段发现敏感：锁外补一次审批，拒绝后零写入', async () => {
    const { svc, send, page } = existingPageHarness();
    const anySvc = svc as unknown as Record<string, unknown>;
    seedPage(svc, page);
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.probeActionSensitive = vi.fn(async () => false);
    anySvc.captureJpeg = vi.fn(async () => undefined);
    const fill = vi.fn(async () => undefined);
    anySvc.fillBySelector = fill;

    const pending = svc.execute('s1', 'fill', { selector: '#pwd', value: 'secret' });
    await waitRequests(send, 1);
    expect(fill).not.toHaveBeenCalled();
    svc.answerPermission(requests(send)[0]!.requestId, 'reject');
    const r = await pending;

    expect(r.isError).toBe(true);
    expect(fill).not.toHaveBeenCalled();
    expect(requests(send)).toHaveLength(1);
  });

  it('执行段敏感审批允许：同一 Page 至多重试一次，写入一次且不重弹审批', async () => {
    const { svc, send, page } = existingPageHarness();
    const anySvc = svc as unknown as Record<string, unknown>;
    seedPage(svc, page);
    const sessionPage = vi.fn(async () => page);
    anySvc.sessionPage = sessionPage;
    anySvc.probeActionSensitive = vi.fn(async () => false);
    anySvc.captureJpeg = vi.fn(async () => undefined);
    const fill = vi.fn(async () => undefined);
    anySvc.fillBySelector = fill;

    const pending = svc.execute('s1', 'fill', { selector: '#pwd', value: 'secret' });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    const r = await pending;

    expect(r.isError).toBeUndefined();
    expect(fill).toHaveBeenCalledTimes(1);
    expect(sessionPage).toHaveBeenCalledTimes(2);
    expect(requests(send)).toHaveLength(1);
  });

  it('执行段敏感审批不持锁：等待期间后续 snapshot 可执行', async () => {
    const { svc, send, page } = existingPageHarness();
    const anySvc = svc as unknown as Record<string, unknown>;
    seedPage(svc, page);
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.probeActionSensitive = vi.fn(async () => false);
    anySvc.captureJpeg = vi.fn(async () => undefined);
    const snapshotResilient = vi.fn(async () => 'snapshot-ok');
    anySvc.snapshotResilient = snapshotResilient;
    const fill = vi.fn(async () => undefined);
    anySvc.fillBySelector = fill;

    const pending = svc.execute('s1', 'fill', { selector: '#pwd', value: 'secret' });
    await waitRequests(send, 1);
    const snapshot = svc.execute('s1', 'snapshot', {});
    await vi.waitFor(() => expect(snapshotResilient).toHaveBeenCalledTimes(1));
    expect((await snapshot).isError).toBeUndefined();
    expect(fill).not.toHaveBeenCalled();

    svc.answerPermission(requests(send)[0]!.requestId, 'reject');
    expect((await pending).isError).toBe(true);
    expect(fill).not.toHaveBeenCalled();
  });

  it('敏感审批等待期间 Page 更换：允许后也不重试、不写入', async () => {
    const { svc, send, page } = existingPageHarness();
    const anySvc = svc as unknown as Record<string, unknown>;
    seedPage(svc, page);
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.probeActionSensitive = vi.fn(async () => false);
    anySvc.captureJpeg = vi.fn(async () => undefined);
    const fill = vi.fn(async () => undefined);
    anySvc.fillBySelector = fill;

    const pending = svc.execute('s1', 'fill', { selector: '#pwd', value: 'secret' });
    await waitRequests(send, 1);
    seedPage(svc, new FakePage('replacement', { url: 'https://replacement.example/' }));
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    const r = await pending;

    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain('页面已变化');
    expect(fill).not.toHaveBeenCalled();
  });

  it('敏感审批等待期间 epoch/abort 变化：允许后仍零写入', async () => {
    const { svc, send, page } = existingPageHarness();
    const anySvc = svc as unknown as Record<string, unknown>;
    seedPage(svc, page);
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.probeActionSensitive = vi.fn(async () => false);
    anySvc.captureJpeg = vi.fn(async () => undefined);
    const fill = vi.fn(async () => undefined);
    anySvc.fillBySelector = fill;

    const pending = svc.execute('s1', 'fill', { selector: '#pwd', value: 'secret' });
    await waitRequests(send, 1);
    svc.turnEnded('s1');
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    const r = await pending;

    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain('会话已回收或回合已结束');
    expect(fill).not.toHaveBeenCalled();
  });
});

describe('inspect 档数据访问审批（E.2 验收矩阵）', () => {
  it('default：本次允许 → 再次弹卡 → 本会话允许该域 → 同域直通 → stop 后重弹', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const anySvc = svc as unknown as Record<string, unknown>;
    seedPage(svc, new FakePage('a', { url: 'https://a.example/' }));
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
    seedPage(svc, new FakePage('a', { url: 'https://a.example/' }));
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
    const page = seedPage(svc, new FakePage('a', { url: 'https://a.example/' }));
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
    page.currentUrl = 'https://b.example/';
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
    seedPage(svc, new FakePage('a', { url: 'https://example.com/' }));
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
      // 首次脚本求值永不 settle；其余 evaluate（第二次脚本 + ActionScope 的 settle 探针）
      // 立即返回 —— 用共享替身而不是裸对象：ActionScope 需要 on/off/mainFrame。
      let evaluateCalls = 0;
      const page = new FakePage('a', {
        url: 'https://a.example/',
        evaluate: () => {
          evaluateCalls++;
          return evaluateCalls === 1 ? new Promise(() => undefined) : 'done';
        },
      });
      anySvc.sessionPage = vi.fn(async () => page);
      anySvc.maybeAppendSnapshot = vi.fn(async (_ref: unknown, _page: unknown, base: string) => base);

      const first = svc.execute('s1', 'evaluate_script', { script: 'await new Promise(()=>{})' });
      await vi.advanceTimersByTimeAsync(31_000);
      const r1 = await first;
      const t1 = r1.content[0];
      expect(r1.isError).toBe(true);
      expect(t1?.type === 'text' ? t1.text : '').toContain('脚本执行超时');

      // 关键回归点：会话串行锁随超时收口放行，同会话后续调用不再排队挂死
      // （2026-08-21 jira 会话：evaluate 未回 → navigate 排队 126s 被用户打断）。
      // 假时钟下动作后还有 500ms 延迟导航观察窗（press/evaluate 档），需同步推进。
      const second = svc.execute('s1', 'evaluate_script', { script: '1+1' });
      await vi.advanceTimersByTimeAsync(600);
      const r2 = await second;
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
    // 造一个会话桶与焦点，模拟运行中状态（真实 PageRef：清场会 resetRef）。
    const anySvc = svc as unknown as Record<string, unknown>;
    (anySvc.refFor as (sid: string) => unknown).call(svc, 's1');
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
    const page = new FakePage('a', { url: 'https://a.example/', evaluate: async () => big });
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
    const page = new FakePage('a', { url: 'https://a.example/', evaluate: async () => 'x'.repeat(30_000) });
    anySvc.sessionPage = vi.fn(async () => page);

    const text = resultText(await svc.execute('s1', 'extract_content', {}));
    expect(text).toContain('…[已截断');
    expect(text).not.toContain('[已落盘]');
  });

  it('落盘写文件失败：回落既有截断兜底，不硬错', async () => {
    const { svc } = harness();
    const anySvc = realRun(svc);
    const page = new FakePage('a', { url: 'https://a.example/', evaluate: async () => 'x'.repeat(80_000) });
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

describe('get_network includeBody 批量取体（S4：委托宿主 agentNetworkBodies）', () => {
  type RunGetNetwork = (
    sessionId: string,
    ref: unknown,
    page: unknown,
    args: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;

  /** 网络条目最小面（formatNetworkResult 只读这些字段）。 */
  function netEntry(id: string): Record<string, unknown> {
    return {
      id,
      method: 'GET',
      url: `https://a.example/${id}`,
      type: 'XHR',
      status: 200,
      reqHeaders: {},
      resHeaders: {},
      ts: 1,
    };
  }

  /** builtin 宿主替身：快照 + 批量取体（S4-WB 的 agentNetworkBodies 单一入口）。 */
  function networkHost(
    network: Array<Record<string, unknown>>,
    bodies: ReadonlyMap<string, unknown> | null,
  ): { wb: Record<string, unknown>; batch: ReturnType<typeof vi.fn> } {
    const batch = vi.fn(async (_sid: string, _tab: string, _ids: readonly string[]) => bodies);
    const wb = {
      agentDebugSnapshot: async () => ({ url: 'https://a.example/', title: 't', network }),
      agentNetworkBodies: batch,
    };
    return { wb, batch };
  }

  function mount(svc: BrowserService, wb: Record<string, unknown>): void {
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.builtinWebBrowser = () => wb;
    anySvc.builtinTabIdForPage = async () => 'tab-1';
  }

  function run(svc: BrowserService, args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> {
    return (svc as unknown as { runGetNetwork: RunGetNetwork }).runGetNetwork('s1', {}, {}, args);
  }

  function lastNetworkLog(): Record<string, unknown> | undefined {
    const calls = vi.mocked(log.info).mock.calls.filter(([, msg]) => msg === 'network buffer exported');
    return calls.at(-1)?.[2] as Record<string, unknown> | undefined;
  }

  it('一次批量取体：缓冲 / CDP / 失败三态落到回执，失败码只进日志摘要', async () => {
    // 变异点：退回逐条串行（旧 agentNetworkBody 路径已删除）→ batch 调用 0 次（本用例红）；
    // 忽略 outcome.code → failures 断言红；丢掉 batch 返回的正文 → body 断言红。
    const { svc } = harness();
    const { wb, batch } = networkHost(
      [netEntry('e1'), netEntry('e2'), netEntry('e3')],
      new Map<string, unknown>([
        ['e1', { body: 'BUFFERED', base64Encoded: false }],
        ['e2', { body: '{"ok":true}', base64Encoded: false }],
        ['e3', { unavailable: bodyFailureText({ code: 'still-loading' }), code: 'still-loading' }],
      ]),
    );
    mount(svc, wb);

    const r = await run(svc, { limit: 10, includeBody: true });
    expect(r.isError).toBeUndefined();
    const parsed = JSON.parse(resultText(r)) as { entries: Array<Record<string, unknown>> };
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]![2]).toEqual(['e1', 'e2', 'e3']);
    expect(parsed.entries[0]!.body).toBe('BUFFERED');
    expect(parsed.entries[1]!.body).toBe('{"ok":true}');
    expect(parsed.entries[2]!.bodyUnavailable).toBe(bodyFailureText({ code: 'still-loading' }));
    expect(lastNetworkLog()).toMatchObject({ count: 3, includeBody: true, failures: { 'still-loading': 1 } });
  });

  it('base64 正文就地解码（文本 mime 的 base64 是编码，不是二进制）', async () => {
    // 变异点：不做 base64 解码 → body 变成 base64 串（断言红）。
    const { svc } = harness();
    const { wb } = networkHost(
      [netEntry('e1')],
      new Map([['e1', { body: Buffer.from('你好', 'utf8').toString('base64'), base64Encoded: true }]]),
    );
    mount(svc, wb);

    const parsed = JSON.parse(resultText(await run(svc, { includeBody: true }))) as {
      entries: Array<{ body?: string }>;
    };
    expect(parsed.entries[0]!.body).toBe('你好');
  });

  it('includeBody=false：不触发批量取体，条目不挂 body / bodyUnavailable', async () => {
    // 变异点：无条件取体 → batch 调用 1 次（断言红）。
    const { svc } = harness();
    const { wb, batch } = networkHost([netEntry('e1')], new Map());
    mount(svc, wb);

    const parsed = JSON.parse(resultText(await run(svc, { limit: 10 }))) as {
      entries: Array<Record<string, unknown>>;
    };
    expect(batch).not.toHaveBeenCalled();
    expect('body' in parsed.entries[0]!).toBe(false);
    expect('bodyUnavailable' in parsed.entries[0]!).toBe(false);
  });

  it('limit 取最近 N 条且 id 顺序与快照一致（批量入参不重排）', async () => {
    // 变异点：对 ids 排序/去重/传全量 → 入参断言红。
    const { svc } = harness();
    const { wb, batch } = networkHost(
      ['e1', 'e2', 'e3', 'e4', 'e5'].map(netEntry),
      new Map([['e4', { body: 'D', base64Encoded: false }], ['e5', { body: 'E', base64Encoded: false }]]),
    );
    mount(svc, wb);

    const parsed = JSON.parse(resultText(await run(svc, { limit: 2, includeBody: true }))) as {
      count: number;
      entries: Array<{ id: string; body?: string }>;
    };
    expect(batch.mock.calls[0]![2]).toEqual(['e4', 'e5']);
    expect(parsed.count).toBe(2);
    expect(parsed.entries.map((e) => e.id)).toEqual(['e4', 'e5']);
  });

  it('宿主返回 null（tab 已关 / 组缺失）：全部给兜底文案，不抛错', async () => {
    // 变异点：直接 `.get` 不做 null 守卫 → 用例抛 TypeError 红。
    const { svc } = harness();
    const { wb } = networkHost([netEntry('e1')], null);
    mount(svc, wb);

    const r = await run(svc, { includeBody: true });
    expect(r.isError).toBeUndefined();
    const parsed = JSON.parse(resultText(r)) as { entries: Array<{ bodyUnavailable?: string }> };
    expect(parsed.entries[0]!.bodyUnavailable).toBe(NETWORK_BODY_UNAVAILABLE_TEXT);
    expect(lastNetworkLog()?.failures).toBeUndefined();
  });

  it('失败码按 code 聚合（两类各一条），成功条目不计入', async () => {
    // 变异点：只记总数不分类 / 把成功也计入 → failures 断言红。
    const { svc } = harness();
    const { wb } = networkHost(
      [netEntry('e1'), netEntry('e2'), netEntry('e3')],
      new Map<string, unknown>([
        ['e1', { unavailable: bodyFailureText({ code: 'timeout' }), code: 'timeout' }],
        ['e2', { unavailable: bodyFailureText({ code: 'timeout' }), code: 'timeout' }],
        ['e3', { body: 'ok', base64Encoded: false }],
      ]),
    );
    mount(svc, wb);

    await run(svc, { includeBody: true });
    expect(lastNetworkLog()?.failures).toEqual({ timeout: 2 });
  });
});

describe('snapshot 降级链（CDP 采集失败/超时绝不硬错）', () => {
  /** 结构态页：evaluate 回 url/title/readyState（快照降级链的兜底数据源）。 */
  function fakeStatePage(): FakePage {
    return new FakePage('a', {
      url: 'https://a.example/',
      title: 'a-title',
      evaluate: async () => ({ url: 'https://a.example/', title: 'a-title', readyState: 'complete' }),
    });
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
      const page = fakeStatePage();
      page.ctx = {
        newCDPSession: async () => ({ send: () => new Promise(() => undefined), detach: async () => {} }),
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
  /** 写动作页：settle 探针走 evaluate；动作后先等 500ms 延迟导航观察窗（press_key
   *  档），假时钟下必须同步推进，否则 afterAction 的 grace 定时器永不触发。 */
  function fakeWritePage(evaluateImpl?: () => Promise<unknown>): FakePage {
    return new FakePage('a', {
      url: 'https://a.example/',
      title: 't',
      evaluate: evaluateImpl ?? (async () => undefined),
    });
  }

  it('press_key 回执前跑 DOM 静默探针（MutationObserver 脚本）', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = harness();
      const anySvc = realRun(svc);
      const page = fakeWritePage();
      anySvc.sessionPage = vi.fn(async () => page);

      const pending = svc.execute('s1', 'press_key', { keys: 'Enter' });
      await vi.advanceTimersByTimeAsync(600); // 500ms grace + settle 探针
      const r = await pending;
      expect(r.isError).toBeUndefined();
      expect(resultText(r)).toContain('已按键 Enter');
      expect(page.evaluateCalls.length).toBeGreaterThan(0);
      const script = page.evaluateCalls[0]?.pageFunction;
      expect(typeof script === 'string' && script.includes('MutationObserver')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settle 探针抛错（导航中途等）不阻塞回执', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = harness();
      const anySvc = realRun(svc);
      const page = fakeWritePage(async () => { throw new Error('执行上下文已销毁'); });
      anySvc.sessionPage = vi.fn(async () => page);

      const pending = svc.execute('s1', 'press_key', { keys: 'Tab' });
      await vi.advanceTimersByTimeAsync(600);
      const r = await pending;
      expect(r.isError).toBeUndefined();
      expect(resultText(r)).toContain('已按键 Tab');
    } finally {
      vi.useRealTimers();
    }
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

// ------------------------------------------------------------ upload_file 上传准入（spec §5.8）

/** 上传夹具：工作区（含 sub/ 目录与普通文件）+ 工作区外的诱饵文件。 */
function uploadFixture(): { ws: string; realFile: string; outside: string } {
  const ws = mkdtempSync(join(tmpdir(), 'cyberslots-upload-ws-'));
  mkdirSync(join(ws, 'sub'));
  const file = join(ws, 'sub', 'doc.txt');
  writeFileSync(file, 'hello');
  const outside = join(mkdtempSync(join(tmpdir(), 'cyberslots-upload-out-')), 'secret.txt');
  writeFileSync(outside, 'secret');
  return { ws, realFile: realpathSync(file), outside };
}

/** 上传用例 harness：真实 run + 会话工作区根（yolo 直通 / default 走审批）。 */
function uploadHarness(
  fx: { ws: string },
  opts: { mode?: 'yolo' | 'default' } = {},
): { svc: BrowserService; send: Send; anySvc: Record<string, unknown>; page: FakePage } {
  const { svc, send } = harness();
  svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: opts.mode ?? 'yolo', root: fx.ws })) as never);
  const anySvc = svc as unknown as Record<string, unknown>;
  anySvc.run = (BrowserService.prototype as unknown as Record<string, unknown>).run;
  const page = new FakePage('a', { url: 'https://a.example/' });
  anySvc.sessionPage = vi.fn(async () => page);
  anySvc.captureJpeg = vi.fn(async () => undefined);
  return { svc, send, anySvc, page };
}

describe('upload_file 上传准入接线（P0-5）', () => {
  it('合法路径：setInputFiles 收到准入返回的 realpath（执行段传原串即红）', async () => {
    // 变异点：run 里改用 String(args.path) 而不是 uploadRealPath → files 保留 `..`，
    // 与 realpath 断言不等；回执字符数同步变红。
    const fx = uploadFixture();
    const { svc, page } = uploadHarness(fx);
    const raw = `${fx.ws}/sub/../sub/doc.txt`;
    const r = await svc.execute('s1', 'upload_file', { selector: '#file', path: raw });

    expect(r.isError).toBeUndefined();
    expect(page.uploadCalls).toHaveLength(1);
    expect(page.uploadCalls[0]!.files).toBe(fx.realFile);
    expect(page.uploadCalls[0]!.files).not.toBe(raw);
    const text = resultText(r);
    expect(text).toContain(`${fx.realFile.length} 字符路径`);
    expect(text).not.toContain(fx.ws); // 回执路径无关
  });

  it('setInputFiles 抛带路径的错：回执/动作历史/日志三处都不含路径（用 err.message 即红）', async () => {
    // 变异点：catch 直接沿用 err.message → 回执、动作历史 error、日志 error 三处
    // 同时出现真实路径，三处断言同时红。
    const fx = uploadFixture();
    const { svc, page } = uploadHarness(fx);
    page.setInputFiles = async () => {
      throw new Error(`EACCES: permission denied, open '${fx.realFile}'`);
    };
    vi.mocked(log.info).mockClear();

    const r = await svc.execute('s1', 'upload_file', { selector: '#file', path: fx.realFile });

    expect(r.isError).toBe(true);
    const text = resultText(r);
    expect(text).toContain('上传失败：文件不可读或已被移动');
    expect(text).toContain(`${fx.realFile.length} 字符路径`);
    expect(text).not.toContain(fx.realFile);
    const rec = svc.getState().actions[0]!;
    expect(rec.ok).toBe(false);
    expect(rec.error).toBe(text); // 审计面与回执同一脱敏值
    expect(JSON.stringify(rec)).not.toContain(fx.realFile);
    expect(JSON.stringify(vi.mocked(log.info).mock.calls)).not.toContain(fx.realFile);
  });

  it('审批卡 title 与 preview.summary 只给 basename；日志/动作历史摘要不含完整路径', async () => {
    // 变异点：requestApproval 继续用 summarizeArgs（upload 分支曾含完整路径）→
    // title / browserAction.summary 断言红（手机端 ActionPreview 是第二条外发通道）。
    const fx = uploadFixture();
    const { svc, send } = uploadHarness(fx, { mode: 'default' });
    vi.mocked(log.info).mockClear();

    const p = svc.execute('s1', 'upload_file', { selector: '#file', path: fx.realFile });
    await waitRequests(send, 1);
    const req = requests(send)[0]!;
    expect(req.title).toContain('doc.txt');
    expect(req.title).not.toContain(fx.ws);
    expect(req.browserAction?.summary).toContain('doc.txt');
    expect(req.browserAction?.summary).not.toContain(fx.ws);

    svc.answerPermission(req.requestId, 'allow');
    expect((await p).isError).toBeUndefined();
    // 审计面（动作历史 + 日志）：只给路径字符数，不出现工作区根/文件名全路径。
    const rec = svc.getState().actions[0]!;
    expect(rec.summary).toBe(`上传文件（${fx.realFile.length} 字符路径）→ #file`);
    expect(JSON.stringify(vi.mocked(log.info).mock.calls)).not.toContain(fx.ws);
  });

  it('工作区外路径：准入先拒（不触发 ensure/sessionPage）、回执路径无关、动作历史 ok:false', async () => {
    // 变异点：把准入挪到 ensure 之后（或拒绝分支早退不 recordAction）→
    // ensureCalls 非 0 / 动作历史缺记录，两处断言同时红。
    const fx = uploadFixture();
    const { svc, anySvc } = uploadHarness(fx);
    (svc as unknown as { status: string }).status = 'off';
    const ensureCalls: number[] = [];
    anySvc.ensure = vi.fn(async () => {
      ensureCalls.push(1);
    });
    vi.mocked(log.warn).mockClear();

    const r = await svc.execute('s1', 'upload_file', { selector: '#file', path: fx.outside });

    expect(r.isError).toBe(true);
    const text = resultText(r);
    expect(text).toContain('上传被拒绝');
    expect(text).not.toContain(fx.outside);
    expect(ensureCalls).toHaveLength(0);
    expect(anySvc.sessionPage).not.toHaveBeenCalled();
    const rec = svc.getState().actions[0]!;
    expect(rec).toMatchObject({ tool: 'upload_file', ok: false });
    expect(rec.summary).toBe('上传被拒绝（outside）');
    expect(rec.error).toBeUndefined();
    const warned = vi.mocked(log.warn).mock.calls.find((c) => c[1] === 'upload path denied');
    expect(warned).toBeTruthy();
    expect(JSON.stringify(warned)).toContain('outside');
    expect(JSON.stringify(warned)).not.toContain(fx.outside);
  });

  it('合法上传仍走 write 审批（审批前不执行）；yolo 直通语义不变（不弹卡）', async () => {
    // 变异点：上传跳过审批 → 审批前 uploadCalls 断言红；yolo 也弹卡 → 请求数断言红。
    const fx = uploadFixture();

    const ask = uploadHarness(fx, { mode: 'default' });
    const p = ask.svc.execute('s1', 'upload_file', { selector: '#file', path: fx.realFile });
    await waitRequests(ask.send, 1);
    expect(ask.page.uploadCalls).toHaveLength(0);
    ask.svc.answerPermission(requests(ask.send)[0]!.requestId, 'allow');
    expect((await p).isError).toBeUndefined();
    expect(ask.page.uploadCalls).toHaveLength(1);

    const yolo = uploadHarness(fx, { mode: 'yolo' });
    const r = await yolo.svc.execute('s1', 'upload_file', { selector: '#file', path: fx.realFile });
    expect(r.isError).toBeUndefined();
    expect(requests(yolo.send)).toHaveLength(0);
    expect(yolo.page.uploadCalls).toHaveLength(1);
  });

  it('ensure() 抛错时 upload_file 不得报「文件不可读」：回落通用执行失败并保留原始错误', async () => {
    // 变异点：uploadPathChars 仍按 def.name 无条件传入（旧实现）→ 任何异常都被改写成
    // 「上传失败：文件不可读或已被移动」，本用例两处断言同时红。
    const fx = uploadFixture();
    const { svc, anySvc } = uploadHarness(fx);
    (svc as unknown as { status: string }).status = 'off';
    anySvc.ensure = vi.fn(async () => {
      throw new Error('Chrome 启动失败：spawn EACCES');
    });

    const r = await svc.execute('s1', 'upload_file', { selector: '#file', path: fx.realFile });

    expect(r.isError).toBe(true);
    const text = resultText(r);
    expect(text).toContain('执行失败：Chrome 启动失败');
    expect(text).not.toContain('文件不可读');
    // 审计面保留原始错误（不是被 upload 脱敏改写的文案）。
    const rec = svc.getState().actions[0]!;
    expect(rec.error).toContain('Chrome 启动失败');
  });
});

describe('审批路径不建页（spec C6）', () => {
  /** 空会话 harness：真实 pwBrowser 上下文 + newPage/claim 探针，run 不执行（审批被拒）。 */
  function emptySessionHarness(): {
    svc: BrowserService;
    send: Send;
    newPage: Send;
    claim: Send;
    captureJpeg: Send;
  } {
    const { svc, send } = harness();
    const anySvc = svc as unknown as Record<string, unknown>;
    const newPage = vi.fn(async () => {
      throw new Error('审批路径不得建页');
    });
    const ctx = { pages: () => [], newPage, newCDPSession: vi.fn() };
    anySvc.pwBrowser = { isConnected: () => true, contexts: () => [ctx] };
    const claim = vi.fn(() => undefined);
    anySvc.claimFirstUnclaimed = claim;
    const captureJpeg = vi.fn(async () => undefined);
    anySvc.captureJpeg = captureJpeg;
    return { svc, send, newPage, claim, captureJpeg };
  }

  it('空会话写动作（click）被拒：newPage/claim/captureJpeg 均 0 次，桶也不建', async () => {
    // 变异点：buildPreview 走 sessionPage（旧实现）→ newPage 被调用、桶被创建；
    // 拒绝后页面已存在（失败改状态）。本用例三处断言同时红。
    const { svc, send, newPage, claim, captureJpeg } = emptySessionHarness();
    const p = svc.execute('s1', 'click', { uid: 1 });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.browserAction?.summary).toContain('点击');
    svc.answerPermission(requests(send)[0]!.requestId, 'reject');
    const r = await p;

    expect(r.isError).toBe(true);
    expect(newPage).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(captureJpeg).not.toHaveBeenCalled();
    expect((svc as unknown as { pages: Map<string, unknown> }).pages.size).toBe(0);
  });

  it('空会话 inspect 动作（get_console）被拒：inspectContextHost 返回空 host，不建页', async () => {
    // 变异点：inspectContextHost 走 sessionPage（旧实现）→ 审批前建页；
    // 回执 host 归域也会落到空会话的空白页。
    const { svc, send, newPage, claim, captureJpeg } = emptySessionHarness();
    const host = await (svc as unknown as { inspectContextHost: (id: string) => Promise<string> }).inspectContextHost('s1');
    expect(host).toBe('');

    const p = svc.execute('s1', 'get_console', { limit: 10 });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'reject');
    const r = await p;

    expect(r.isError).toBe(true);
    expect(newPage).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(captureJpeg).not.toHaveBeenCalled();
    expect((svc as unknown as { pages: Map<string, unknown> }).pages.size).toBe(0);
  });

  it('无 PageRef 但 managed 已有页面：只读解析 host，不建桶、不认领、不建页', async () => {
    const { svc, newPage, claim } = emptySessionHarness();
    const page = new FakePage('existing', { url: 'https://Existing.Example/path?q=1' });
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.pwBrowser = {
      isConnected: () => true,
      contexts: () => [{ pages: () => [page], newPage }],
    };

    const host = await (svc as unknown as {
      inspectContextHost: (id: string) => Promise<string>;
    }).inspectContextHost('s1');

    expect(host).toBe('existing.example');
    expect(newPage).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect((svc as unknown as { pages: Map<string, unknown> }).pages.size).toBe(0);
  });
});
