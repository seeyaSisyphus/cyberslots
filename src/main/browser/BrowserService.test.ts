/**
 * BrowserService 审批行为单测：「本会话允许」记忆命中跳过审批、敏感目标豁免、
 * auto/yolo 免审批档直通、answerPermission 新 optionId 路径、stop 清空记忆。
 * electron / playwright-core / BrowserHost / logger 全部 mock，不拉真实浏览器
 * —— run/probeActionSensitive 按用例 stub，审批走真实 requestApproval 通道。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  const store = { get: () => ({ browserUse: true, browserNavWhitelist: [], claudeMcpConfig: '', ...settings }) };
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
    expect(req.options[1]).toMatchObject({ name: '本会话允许', kind: 'allow_always' });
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
