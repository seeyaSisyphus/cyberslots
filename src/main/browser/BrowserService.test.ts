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
import type { Route } from 'playwright-core';
import { AgentCertificateTrust } from '../webbrowser/agentCertificateTrust';
import type { WebGroup, WebTab } from '../webbrowser/webBrowserTypes';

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

import { app } from 'electron';
import { log } from '../log/logger';
import { bodyFailureText } from '../webbrowser/netBodyFetch';
import { BrowserService } from './BrowserService';
import type { Page } from 'playwright-core';
import { createTestPageSession } from './pageSessionTestHelpers';
import type { SessionBucket } from './sessionBucket';
import { BrowserExecutableNotFoundError } from './chromePaths';
import { networkBodyUnavailableText } from './dataTools';
import { payloadDirOf } from './payloadSpill';
// 共享 Page 替身（契约 204）：原手抄 fakeStatePage/fakeWritePage 与内联写动作页已收敛。
import { FakePage } from './__fixtures__/fakePage';
// 共享 Route 替身（契约 204）：删除本文件手抄的 routeForMock，锁住真实 Playwright
// 的「二次处理抛 already handled / dispose 后不可读体」语义。
import { fakeRoute } from './__fixtures__/fakeRoute';

type Send = ReturnType<typeof vi.fn>;

interface PermRequest {
  requestId: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  title?: string;
  browserAction?: { tool?: string; sensitive?: boolean; summary?: string };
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
function seedPage(svc: BrowserService, page: FakePage, sessionId = 's1'): FakePage {
  (svc as unknown as { refFor: (id: string) => SessionBucket }).refFor(sessionId).setActivePage(page as unknown as Page);
  return page;
}

function useRealRun(svc: BrowserService): void {
  const run = Object.getOwnPropertyDescriptor(BrowserService.prototype, 'run')?.value as unknown;
  (svc as unknown as { run: unknown }).run = run;
}

function toolText(result: Awaited<ReturnType<BrowserService['execute']>>): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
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
    expect(req.options.map((o) => o.optionId)).toEqual(['allow', 'allow_session', 'reject', 'allow_session_all']);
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
  it('fill 敏感目标不提供 allow_session 且不写入记忆，第二次仍逐次审批（审批卡 sensitive 高亮）', async () => {
    const { svc, send } = harness();
    (svc as unknown as { probeActionSensitive: unknown }).probeActionSensitive = vi.fn(async () => true);
    const p1 = svc.execute('s1', 'fill', { selector: '#pwd', value: 'x' });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.browserAction?.sensitive).toBe(true);
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(['allow', 'reject', 'allow_session_all']);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    await p1;
    expect((svc as unknown as { grants: { has: (k: string) => boolean } }).grants.has('s1|tool:fill')).toBe(false);

    // 敏感目标第二次仍弹卡
    const p2 = svc.execute('s1', 'fill', { selector: '#pwd', value: 'y' });
    await waitRequests(send, 2);
    expect(requests(send)[1]!.options.map((o) => o.optionId)).toEqual(['allow', 'reject', 'allow_session_all']);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });

  it('yolo 直通遇敏感目标 → 仍审批；非敏感 → 直通', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    (svc as unknown as { probeActionSensitive: unknown }).probeActionSensitive = vi.fn(async () => true);
    const p1 = svc.execute('s1', 'fill', { selector: '#pwd', value: 'x' });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(['allow', 'reject', 'allow_session_all']);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    await p1;

    (svc as unknown as { probeActionSensitive: unknown }).probeActionSensitive = vi.fn(async () => false);
    expect((await svc.execute('s1', 'fill', { selector: '#q', value: 'z' })).isError).toBeUndefined();
    expect(requests(send).length).toBe(1);
  });
});

describe('uid 敏感目标（password/支付字段）', () => {
  it('uid 命中最近快照的敏感集合 → yolo 也不直通，无 allow_session 且仍逐次审批', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    seedPage(svc, new FakePage('sens'));
    (svc as unknown as { refFor: (id: string) => SessionBucket }).refFor('s1').activePageSession()!.sensitiveUids.add(7);

    const p1 = svc.execute('s1', 'fill', { uid: 7, value: 'x' });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.browserAction?.sensitive).toBe(true);
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(['allow', 'reject', 'allow_session_all']);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    expect((await p1).isError).toBeUndefined();
    expect((svc as unknown as { grants: { has: (k: string) => boolean } }).grants.has('s1|tool:fill')).toBe(false);

    // 第二次仍逐次审批
    const p2 = svc.execute('s1', 'fill', { uid: 7, value: 'y' });
    await waitRequests(send, 2);
    expect(requests(send)[1]!.options.map((o) => o.optionId)).toEqual(['allow', 'reject', 'allow_session_all']);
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
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(['allow', 'allow_session', 'reject', 'allow_session_all']);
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

  it('auto：get_console 直通；get_storage(values+keys) 仍逐次弹卡；get_network(includeBody) 弹卡且带「本会话允许该域 network 正文」', async () => {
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
    expect(requests(send)[1]!.options.map((o) => o.optionId)).toEqual(['allow', 'allow_session', 'reject', 'allow_session_all']);
    expect(requests(send)[1]!.options[1]).toMatchObject({ name: '本会话允许该域 network 正文', kind: 'allow_always' });
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await p2).isError).toBeUndefined();
  });

  it('default：get_network(includeBody) 本会话允许后同域直通、异域仍弹卡；不连带摘要档', async () => {
    const { svc, send } = harness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const anySvc = svc as unknown as Record<string, unknown>;
    const page = seedPage(svc, new FakePage('a', { url: 'https://a.example/' }));
    anySvc.captureJpeg = vi.fn(async () => undefined);

    // 首次：弹卡 → 选「本会话允许该域 network 正文」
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

  it('白名单命中：get_network（含 includeBody）与 get_storage 键清单免审批直通，但 get_storage(values=true) 仍恒逐次审批', async () => {
    const { svc, send } = devtoolsHarness(['example.com']);
    expect((await svc.execute('s1', 'get_network', { limit: 5 })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'get_network', { limit: 5, includeBody: true })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'get_storage', { keys: ['token'] })).isError).toBeUndefined();
    expect(requests(send).length).toBe(0);

    // get_storage(values=true) 即使命中 devtoolsWhitelist 仍恒逐次审批且无 allow_session
    const pVal = svc.execute('s1', 'get_storage', { values: true, keys: ['token'] });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(['allow', 'reject']);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    expect((await pVal).isError).toBeUndefined();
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
      evaluate: vi.fn((src: string) => {
        const factory = new Function('document', `return (${src})`) as (d: unknown) => unknown;
        const val = factory({ querySelector: () => fakeClone, body: fakeClone });
        return typeof val === 'function' ? undefined : val;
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

  it('extract_content 消除 20k–60k 死区：30k 正文直接落盘，15k 以内内联返回不落盘', async () => {
    const { svc } = harness();
    const anySvc = realRun(svc);
    const page30k = new FakePage('a', { url: 'https://a.example/', evaluate: async () => 'x'.repeat(30_000) });
    anySvc.sessionPage = vi.fn(async () => page30k);

    const text30k = resultText(await svc.execute('s1', 'extract_content', {}));
    expect(text30k).toContain('[已落盘]');
    expect(readFileSync(spilledPath(text30k), 'utf8')).toBe('x'.repeat(30_000));

    const page15k = new FakePage('b', { url: 'https://a.example/', evaluate: async () => 'y'.repeat(15_000) });
    anySvc.sessionPage = vi.fn(async () => page15k);
    const text15k = resultText(await svc.execute('s1', 'extract_content', {}));
    expect(text15k).toBe('y'.repeat(15_000));
    expect(text15k).not.toContain('[已落盘]');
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
    const { session, page } = createTestPageSession();
    return (svc as unknown as { runGetNetwork: RunGetNetwork }).runGetNetwork('s1', session, page, args);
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
    expect(parsed.entries[0]!.bodyUnavailable).toBe(networkBodyUnavailableText());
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
    const ps = (svc as unknown as { refFor: (id: string) => SessionBucket }).refFor('s1').setActivePage(page as unknown as Page)!;
    ps.snapPage = page as unknown as Page;
    ps.lastSnapshotText = '# url: https://a.example/\nuid=1 button "旧按钮"';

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
    // 验证出口确实随服务生命周期收口（审计 ②：Browser 与 Computer 同口径）。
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
  const rawWs = mkdtempSync(join(tmpdir(), 'cyberslots-upload-ws-'));
  mkdirSync(join(rawWs, 'sub'));
  const file = join(rawWs, 'sub', 'doc.txt');
  writeFileSync(file, 'hello');
  const outside = join(mkdtempSync(join(tmpdir(), 'cyberslots-upload-out-')), 'secret.txt');
  writeFileSync(outside, 'secret');
  // 与准入实现同口径（`realpathSync.native`）：Windows 8.3 短名（CI 的 `RUNNER~1`）
  // 只有 native 实现会展开，用非 native 的 realpath 会把同一文件断成两个字符串。
  return { ws: realpathSync.native(rawWs), realFile: realpathSync.native(file), outside };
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

describe('Agent 网络 Mock 生产路径', () => {
  type MockRuntimeView = {
    target: (url: URL) => boolean;
    handler: (route: Route) => Promise<void>;
    inFlight: number;
  };
  type MockRefView = SessionBucket;

  function mockHarness(
    mode: 'managed' | 'builtin' = 'managed',
    permissionMode: 'yolo' | 'auto' | 'default' = 'yolo',
  ): { svc: BrowserService; send: Send; page: FakePage } {
    const { svc, send } = harness({
      browserUse: {
        enabled: true,
        mode,
        warmStart: false,
        navWhitelist: [],
        agentTabs: true,
        devtoolsReadPolicy: 'ask',
      },
    });
    useRealRun(svc);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode })) as never);
    const page = seedPage(svc, new FakePage('mock'));
    (svc as unknown as Record<string, unknown>).captureJpeg = vi.fn(async () => undefined);
    return { svc, send, page };
  }

  function refOf(svc: BrowserService): MockRefView {
    return (svc as unknown as { refFor: (id: string) => MockRefView }).refFor('s1');
  }

  async function approveMock(svc: BrowserService, send: Send, index: number): Promise<void> {
    await waitRequests(send, index + 1);
    const request = requests(send)[index]!;
    // 卡片归属防呆：先批错卡会让真正的 mock 卡挂到 120s 超时，红得很晚且看不出原因。
    expect(request.browserAction?.tool).toBe('mock_route');
    expect(request.options.map((option) => option.optionId)).toEqual(['allow', 'reject']);
    svc.answerPermission(request.requestId, 'allow');
  }

  /** 免审批档（yolo/auto）的**纯静态改写**：`mock_route` 随档直通，不产生审批请求。 */
  async function registerMock(
    svc: BrowserService,
    send: Send,
    args: Record<string, unknown>,
  ): Promise<MockRefView> {
    const before = requests(send).length;
    const pending = svc.execute('s1', 'mock_route', args);
    // 判别性断言必须先于 await：实现退回「恒审批」时 pending 会挂在 broker 的
    // 120s 超时上，先 await 只能拿到 60s 的 vitest 超时，看不出坏的是哪条不变量。
    let stopWatch: (() => void) | undefined;
    const cardWatch = new Promise<never>((_, reject) => {
      const timer = setInterval(() => {
        if (requests(send).length > before) {
          clearInterval(timer);
          reject(new Error('免审批档的静态 Mock 不应弹出审批卡'));
        }
      }, 10);
      (timer as { unref?: () => void }).unref?.();
      stopWatch = () => clearInterval(timer);
    });
    try {
      const result = await Promise.race([pending, cardWatch]);
      expect(result.isError).toBeUndefined();
      expect(requests(send)).toHaveLength(before);
      return refOf(svc);
    } finally {
      stopWatch?.();
    }
  }

  /** 需要审批卡的注册（默认档 / plan / fetchReal 等凭据级规则）：批准后返回桶。 */
  async function registerMockApproved(
    svc: BrowserService,
    send: Send,
    args: Record<string, unknown>,
    index = 0,
  ): Promise<MockRefView> {
    const pending = svc.execute('s1', 'mock_route', args);
    await approveMock(svc, send, index);
    expect((await pending).isError).toBeUndefined();
    return refOf(svc);
  }

  async function waitUnrouted(page: FakePage): Promise<void> {
    await vi.waitFor(() => expect(page.liveRoutes).toHaveLength(0));
  }

  /** 捕获当前唯一 dispatcher 后换页：旧页必须反注册、旧 handler 只能放行。 */
  async function expectOldHandlerFallsBack(runtime: MockRuntimeView): Promise<void> {
    const after = fakeRoute({ url: 'https://a.example/api' });
    await runtime.handler(after.route);
    expect(after.calls.fallback).toBe(1);
    expect(after.calls.fulfill).toHaveLength(0);
    expect(after.calls.abort).toHaveLength(0);
  }

  it('execute 注册/list/clear 全链（免审批档直通）：派发请求命中正文，清除后回到 fallback', async () => {
    // 变异点：dispatcher 不再重读活规则数组（读注册时快照）→ clear 后仍 fulfill；
    // list_mocks 改回缩进 JSON / 暴露 remainingTimes:undefined → 对应断言红；
    // 清除计数或 unroute 目标错 → 文案与 unrouteCalls 断言红。
    const { svc, send, page } = mockHarness();
    const ref = await registerMock(svc, send, {
      ruleId: 'orders',
      urlPattern: 'https://a.example/api',
      statusCode: 201,
      body: 'MOCK-BODY',
    });
    expect(page.routeCalls).toHaveLength(1); // 每页只有一条 dispatcher

    const hit = fakeRoute({ url: 'https://a.example/api', method: 'GET' });
    await page.dispatchRoute(hit.route);
    expect(hit.calls.fulfill).toHaveLength(1);
    expect(hit.calls.fulfill[0]).toMatchObject({ status: 201, body: 'MOCK-BODY' });
    expect(hit.calls.fallback).toBe(0);

    const listText = toolText(await svc.execute('s1', 'list_mocks', {}));
    expect(listText).not.toContain('\n'); // 紧凑 JSON（只读列举不落盘）
    const listed = JSON.parse(listText) as {
      count: number;
      mocks: Array<Record<string, unknown>>;
    };
    expect(listed.count).toBe(1);
    expect(listed.mocks[0]).toMatchObject({
      ruleId: 'orders',
      hitCount: 1,
      active: true,
      enabled: true,
    });
    expect(listed.mocks[0]).not.toHaveProperty('remainingTimes');

    const runtime = ref.sessionFor(page as unknown as Page)!.mockRuntime!;
    const dispatcher = page.liveRoutes[0]!;
    const cleared = await svc.execute('s1', 'clear_mocks', {});
    expect(cleared.isError).toBeUndefined();
    expect(toolText(cleared)).toBe('已清除 1 个 Mock 规则');
    await waitUnrouted(page);
    expect(page.unrouteCalls[0]).toMatchObject({
      url: dispatcher.url,
      handler: dispatcher.handler,
    });
    expect(ref.allMockEntries()).toHaveLength(0);
    expect(ref.sessionFor(page as unknown as Page)?.mockRuntime).toBeUndefined();

    // 旧 handler 可能仍在 Playwright 内部（unroute 异步/超时）：规则已摘除，必须放行。
    await expectOldHandlerFallsBack(runtime);
  });

  it('免审批档（yolo/auto）mock_route 不弹卡直接注册；默认档仍弹卡并披露规则', async () => {
    // 变异点：requiresPerCallApproval 不带 mode（退回「恒审批」）→ 前两段 requests 断言红；
    // 反过来无条件放行 → 默认档段 waitRequests 超时红。
    for (const mode of ['yolo', 'auto'] as const) {
      const free = mockHarness('managed', mode);
      const ref = await registerMock(free.svc, free.send, {
        ruleId: `free-${mode}`,
        urlPattern: 'https://a.example/api',
        statusCode: 201,
        body: 'FREE',
      });
      expect(requests(free.send)).toHaveLength(0);
      expect(ref.allMockEntries().map((entry) => entry.id)).toEqual([`free-${mode}`]);
      expect(free.page.routeCalls).toHaveLength(1);
    }

    const strict = mockHarness('managed', 'default');
    const ref = await registerMockApproved(strict.svc, strict.send, {
      ruleId: 'paid',
      urlPattern: 'https://a.example/api',
      statusCode: 201,
      body: 'PAID',
    });
    const card = requests(strict.send)[0]!;
    // 默认档卡片只有「本次允许 / 拒绝」两态：改写响应不提供会话记忆
    expect(card.options.map((option) => option.optionId)).toEqual(['allow', 'reject']);
    expect(card.browserAction?.summary).toContain('201');
    expect(ref.allMockEntries().map((entry) => entry.id)).toEqual(['paid']);
    expect(strict.page.routeCalls).toHaveLength(1);
  });

  it('默认档「首个动作就是 mock_route」：审批通过后仍能注册（不得误判页面已变化）', async () => {
    // 变异点：retryPageCurrent 要求 this.pages.get(sessionId)?.page === page —— 首动作
    // 尚未建桶（审批路径按 C6 不建桶/不认领），批准后必然被拒，本用例红。
    const { svc, send } = mockHarness('managed', 'default');
    // 还原真实起点：本回合还没碰过页 → 桶不存在，host 里只有一个预热页。
    (svc as unknown as { pages: Map<string, unknown> }).pages.clear();
    const live = new FakePage('warm');
    (svc as unknown as { context: () => unknown }).context = () => ({ pages: () => [live] });

    const pending = svc.execute('s1', 'mock_route', {
      ruleId: 'first',
      urlPattern: 'https://a.example/api',
    });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');

    const result = await pending;
    expect(toolText(result)).not.toContain('页面已变化');
    expect(result.isError).toBeUndefined();
    // 规则必须落在审批时探测到的那一页
    expect(live.routeCalls).toHaveLength(1);
    expect(refOf(svc).allMockEntries().map((entry) => entry.id)).toEqual(['first']);
  });

  it('默认档没有会话记忆：连续两次注册都要逐次审批', async () => {
    // 变异点：grantKey 给 mock_route 归键、或卡片多出 allow_session → 第二次不再弹卡，断言红。
    const { svc, send } = mockHarness('managed', 'default');
    await registerMockApproved(svc, send, { ruleId: 'a', urlPattern: 'https://a.example/one' });
    await registerMockApproved(svc, send, { ruleId: 'b', urlPattern: 'https://a.example/two' }, 1);
    const cards = requests(send);
    expect(cards).toHaveLength(2);
    expect(cards[1]!.options.map((option) => option.optionId)).toEqual(['allow', 'reject']);
  });

  it('plan 模式不吃 yolo 直通：服务级仍弹审批卡', async () => {
    // 变异点：isAutoApproveMode 不再看 planMode → requests 恒为 0，waitRequests 超时红。
    const { svc, send } = mockHarness('managed', 'yolo');
    svc.bindSessionResolver(
      (() => ({ engine: 'kimi', permissionMode: 'yolo', planMode: true })) as never,
    );
    const pending = svc.execute('s1', 'mock_route', { ruleId: 'p', urlPattern: '*' });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.options.map((option) => option.optionId)).toEqual([
      'allow',
      'reject',
    ]);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    expect((await pending).isError).toBeUndefined();
  });

  it('热切权限档即时生效：default→yolo 后续不弹卡，yolo→default 后续再弹卡', async () => {
    const { svc, send } = mockHarness('managed', 'default');
    await registerMockApproved(svc, send, { ruleId: 'one', urlPattern: 'https://a.example/1' });
    expect(requests(send)).toHaveLength(1);

    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
    await registerMock(svc, send, { ruleId: 'two', urlPattern: 'https://a.example/2' });
    expect(requests(send)).toHaveLength(1);

    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    await registerMockApproved(svc, send, { ruleId: 'three', urlPattern: 'https://a.example/3' }, 1);
    expect(requests(send)).toHaveLength(2);
  });

  it('yolo 下 fetchReal 仍逐次审批（凭据重放不接受免审批）', async () => {
    // 变异点：mockRouteRequiresApprovalAnyTier 漏 fetchReal → 卡片永不出现，waitRequests 超时红。
    const { svc, send } = mockHarness('managed', 'yolo');
    const pending = svc.execute('s1', 'mock_route', {
      ruleId: 'real',
      urlPattern: 'https://a.example/api',
      fetchReal: true,
    });
    await waitRequests(send, 1);
    const card = requests(send)[0]!;
    expect(card.browserAction?.tool).toBe('mock_route');
    expect(card.options.map((option) => option.optionId)).toEqual(['allow', 'reject']);
    svc.answerPermission(card.requestId, 'reject');
    expect((await pending).isError).toBe(true);
  });

  it('yolo 下带 Set-Cookie 的静态规则仍逐次审批（会话污染不接受免审批）', async () => {
    // 变异点：mockRouteSetsCookieHeader 漏 sequence 步 → 本用例卡片永不出现，超时红。
    const { svc, send } = mockHarness('managed', 'yolo');
    const pending = svc.execute('s1', 'mock_route', {
      ruleId: 'cookie',
      urlPattern: 'https://a.example/api',
      sequence: [{ statusCode: 200 }, { headers: { 'Set-Cookie': 'sid=1; HttpOnly' } }],
    });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.options.map((option) => option.optionId)).toEqual(['allow', 'reject']);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    expect((await pending).isError).toBeUndefined();
  });

  it('换页入口 bindRefPage：反注册旧 dispatcher、清空命中、新页不再被拦', async () => {
    // 变异点：bindRefPage 去掉 ref.activePage() !== page 时的 rebindMockStateOnPageChange → unroute/清空断言红；
    const { svc, send, page } = mockHarness();
    const ref = await registerMock(svc, send, { urlPattern: 'https://a.example/api' });
    const oldPs = ref.sessionFor(page as unknown as Page)!;
    const runtime = oldPs.mockRuntime!;
    const hit = fakeRoute({ url: 'https://a.example/api' });
    await page.dispatchRoute(hit.route);
    expect(hit.calls.fulfill).toHaveLength(1);
    expect(oldPs.mockHits).toHaveLength(1);

    const next = new FakePage('next');
    (svc as unknown as {
      bindRefPage: (id: string, ref: unknown, page: unknown, owns: boolean) => unknown;
    }).bindRefPage('s1', ref, next, false);

    await waitUnrouted(page);
    expect(page.unrouteCalls[0]).toMatchObject({ url: runtime.target, handler: runtime.handler });
    expect(next.routeCalls).toHaveLength(0); // 新页不会继承旧 dispatcher
    expect(next.liveRoutes).toHaveLength(0);
    expect(ref.activePage()).toBe(next);
    expect(ref.allMockEntries()).toHaveLength(0);
    expect(oldPs.mockHits).toBeUndefined();
    expect(oldPs.mockRuntime).toBeUndefined();
    await expectOldHandlerFallsBack(runtime);
  });

  it('换页入口 setBuiltinActionPage：反注册旧 dispatcher、清空命中、新页不再被拦', async () => {
    // 变异点：setBuiltinActionPage 换页不 rebindMockStateOnPageChange → 旧 dispatcher 仍拦截、
    // 命中历史串到新页；本用例的 unroute/mockHits/new-page 断言会红。
    const { svc, send, page } = mockHarness('builtin');
    const ref = await registerMock(svc, send, { urlPattern: 'https://a.example/api' });
    const oldPs = ref.sessionFor(page as unknown as Page)!;
    const runtime = oldPs.mockRuntime!;
    const hit = fakeRoute({ url: 'https://a.example/api' });
    await page.dispatchRoute(hit.route);
    expect(oldPs.mockHits).toHaveLength(1);
    ref.origin = 'builtin';

    const next = new FakePage('builtin-next');
    (svc as unknown as {
      setBuiltinActionPage: (id: string, ref: unknown, page: unknown) => void;
    }).setBuiltinActionPage('s1', ref, next);

    await waitUnrouted(page);
    expect(page.unrouteCalls[0]).toMatchObject({ url: runtime.target, handler: runtime.handler });
    expect(next.routeCalls).toHaveLength(0);
    expect(next.liveRoutes).toHaveLength(0);
    expect(ref.activePage()).toBe(next);
    expect(ref.allMockEntries()).toHaveLength(0);
    expect(oldPs.mockHits).toBeUndefined();
    expect(oldPs.mockRuntime).toBeUndefined();
    await expectOldHandlerFallsBack(runtime);
  });

  it('换页入口 repointAppPage：反注册旧 dispatcher、清空命中、新页不再被拦', async () => {
    // 变异点：repointAppPage 换活动页不 rebindMockStateOnPageChange → 旧 app 页规则继续生效；
    // 本用例直接驱动 repointAppPage（不是只测 bindRefPage）。
    const { svc, send, page } = mockHarness();
    const ref = await registerMock(svc, send, { urlPattern: 'https://a.example/api' });
    const oldPs = ref.sessionFor(page as unknown as Page)!;
    const runtime = oldPs.mockRuntime!;
    const hit = fakeRoute({ url: 'https://a.example/api' });
    await page.dispatchRoute(hit.route);
    expect(oldPs.mockHits).toHaveLength(1);

    const next = new FakePage('app-next');
    ref.origin = 'app';
    ref.appPages.add(next as unknown as Page);
    // app 桶活动页暂时缺失时，repointAppPage 落位到剩余活页 —— 与活动页关闭后的
    // 落位路径同一条代码，但不把旧页标 closed（否则 resetMockState 按设计跳过 unroute）。
    ref.setActivePage(undefined);

    const repointed = (svc as unknown as {
      repointAppPage: (id: string, ref: unknown) => unknown;
    }).repointAppPage('s1', ref);
    expect(repointed).toBe(next);

    await waitUnrouted(page);
    expect(page.unrouteCalls[0]).toMatchObject({ url: runtime.target, handler: runtime.handler });
    expect(next.routeCalls).toHaveLength(0);
    expect(next.liveRoutes).toHaveLength(0);
    expect(ref.activePage()).toBe(next);
    expect(ref.allMockEntries()).toHaveLength(0);
    expect(oldPs.mockHits).toBeUndefined();
    expect(oldPs.mockRuntime).toBeUndefined();
    await expectOldHandlerFallsBack(runtime);
  });

  it('重复绑定同一活动页不会误清 Mock', async () => {
    const { svc, send, page } = mockHarness();
    const ref = await registerMock(svc, send, { urlPattern: '*' });
    (svc as unknown as {
      bindRefPage: (id: string, ref: unknown, page: unknown, owns: boolean) => unknown;
    }).bindRefPage('s1', ref, page, false);
    expect(ref.allMockEntries()).toHaveLength(1);
    expect(page.liveRoutes).toHaveLength(1);
    expect(page.unrouteCalls).toHaveLength(0);
  });

  it('builtin 命中投影到 get_network，setBuiltinActionPage 换页后不再误标', async () => {
    // 变异点：换页（setBuiltinActionPage）不清 mockHits → 新页 network 仍被标注；
    // 规则命中不写 mockHits → marked 断言红；命中时间窗口匹配错 → mockRuleId 红。
    const { svc, send, page } = mockHarness('builtin');
    const ref = await registerMock(svc, send, {
      ruleId: 'orders',
      urlPattern: 'https://a.example/api',
    });
    const hit = fakeRoute({ url: 'https://a.example/api' });
    await page.dispatchRoute(hit.route);
    const networkEntry = {
      id: 'n1',
      method: 'GET',
      url: 'https://a.example/api',
      type: 'XHR',
      status: 200,
      reqHeaders: {},
      ts: Date.now(),
    };
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.builtinWebBrowser = () => ({
      agentDebugSnapshot: async () => ({ url: 'https://a.example/', title: 't', network: [networkEntry] }),
    });
    anySvc.builtinTabIdForPage = async () => 'tab-1';
    const runGetNetwork = (target: FakePage, args: Record<string, unknown>) =>
      (svc as unknown as {
        runGetNetwork: (
          id: string,
          ref: unknown,
          page: unknown,
          args: Record<string, unknown>,
        ) => Promise<Awaited<ReturnType<BrowserService['execute']>>>;
      }).runGetNetwork('s1', ref.ensurePageSession(target as unknown as Page), target, args);

    const marked = JSON.parse(toolText(await runGetNetwork(page, { limit: 10 }))) as {
      entries: Array<{ mocked?: boolean; mockRuleId?: string }>;
    };
    expect(marked.entries[0]).toMatchObject({ mocked: true, mockRuleId: 'orders' });

    const next = new FakePage('next');
    (svc as unknown as {
      setBuiltinActionPage: (id: string, ref: unknown, page: unknown) => void;
    }).setBuiltinActionPage('s1', ref, next);
    await waitUnrouted(page);
    expect(ref.sessionFor(page as unknown as Page)?.mockHits).toBeUndefined();
    const unmarked = JSON.parse(toolText(await runGetNetwork(next, { limit: 10 }))) as {
      entries: Array<{ mocked?: boolean }>;
    };
    expect(unmarked.entries[0]?.mocked).toBeUndefined();
  });

  it('releaseSession 等待真实 unroute settle，且不关闭用户页面', async () => {
    const { svc, send, page } = mockHarness();
    const ref = await registerMock(svc, send, { urlPattern: '*', fail: 'failed' });
    const oldPs = ref.sessionFor(page as unknown as Page)!;

    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    page.unroute = vi.fn(async (url, handler) => {
      page.unrouteCalls.push({ url, handler });
      await gate;
    });
    let settled = false;
    const releasing = svc.releaseSession('s1').then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(page.unrouteCalls).toHaveLength(1));
    expect(settled).toBe(false);
    finish();
    await releasing;
    expect(page.closeCalls).toBe(0);
    expect(ref.allMockEntries()).toHaveLength(0);
    expect(oldPs.mockHits).toBeUndefined();
    expect(oldPs.mockRuntime).toBeUndefined();
  });

  it('stop 在断开浏览器前完成 Mock 注销', async () => {
    const { svc, send, page } = mockHarness();
    const ref = await registerMock(svc, send, { urlPattern: '*' });
    const oldPs = ref.sessionFor(page as unknown as Page)!;
    const order: string[] = [];
    page.unroute = vi.fn(async (url, handler) => {
      order.push('unroute');
      page.unrouteCalls.push({ url, handler });
    });
    const close = vi.fn(async () => {
      order.push('close');
    });
    (svc as unknown as Record<string, unknown>).pwBrowser = { isConnected: () => true, close };

    await svc.stop();
    expect(order).toEqual(['unroute', 'close']);
    expect(ref.allMockEntries()).toHaveLength(0);
    expect(oldPs.mockHits).toBeUndefined();
    expect(oldPs.mockRuntime).toBeUndefined();
  });

  it('页面关闭 onPageGone：同步摘除规则与命中历史，残留 handler 只放行', async () => {
    // 变异点：onPageGone/resetRef 漏 resetMockState → 规则/命中残留，本用例红。
    const { svc, send, page } = mockHarness();
    const ref = await registerMock(svc, send, { urlPattern: 'https://a.example/api' });
    const oldPs = ref.sessionFor(page as unknown as Page)!;
    const runtime = oldPs.mockRuntime!;
    (svc as unknown as {
      bindRefPage: (id: string, ref: unknown, page: unknown, owns: boolean) => unknown;
    }).bindRefPage('s1', ref, page, false); // 挂 close 监听（同一页不触发换页清理）
    const hit = fakeRoute({ url: 'https://a.example/api' });
    await page.dispatchRoute(hit.route);
    expect(oldPs.mockHits).toHaveLength(1);

    page.emitClose();

    expect(ref.activePage()).toBeUndefined();
    expect(ref.allMockEntries()).toHaveLength(0);
    expect(oldPs.mockHits).toBeUndefined();
    expect(oldPs.mockRuntime).toBeUndefined();
    expect(page.listenerCount('close')).toBe(0);
    await expectOldHandlerFallsBack(runtime);
  });

  it("Review 回归：managed 模式 onPageGone 与 close_page 保留 scope:session Mock 与 unmatchedPolicy，仅清理 scope:page 规则", async () => {
    const { svc, send, page } = mockHarness();
    const ref = refOf(svc);
    await svc.execute("s1", "mock_route", { unmatchedPolicy: "block-writes" });
    await registerMock(svc, send, { ruleId: "sess-keep", urlPattern: "https://a.example/sess", scope: "session" });
    await registerMock(svc, send, { ruleId: "page-drop", urlPattern: "https://a.example/page", scope: "page" });

    (svc as unknown as {
      bindRefPage: (id: string, ref: unknown, page: unknown, owns: boolean) => unknown;
    }).bindRefPage("s1", ref, page, true);

    // 1) page 关闭（模拟 new_page 前关闭旧页或页崩溃）→ session 规则与 block-writes 必须保留
    const oldPs = ref.sessionFor(page as unknown as Page)!;
    page.emitClose();
    expect(ref.activePage()).toBeUndefined();
    expect(ref.sessionUnmatchedPolicy).toBe("block-writes");
    expect(ref.allMockEntries().map((r) => r.id)).toEqual(["sess-keep"]);
    expect(oldPs.droppedPageMockIds).toEqual(["page-drop"]);

    // 2) 新页关闭通过 close_page（至少保留 1 个其他页时允许关闭）也保留 scope:session 与 sessionUnmatchedPolicy
    const nextPage = new FakePage("managed-next", { url: "https://a.example/" });
    const otherPage = new FakePage("managed-other", { url: "https://a.example/other" });
    (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
      isConnected: () => true,
      contexts: () => [{ pages: () => [otherPage, ...(nextPage.closed ? [] : [nextPage])] }],
    };
    (svc as unknown as {
      bindRefPage: (id: string, ref: unknown, page: unknown, owns: boolean) => unknown;
    }).bindRefPage("s1", ref, otherPage, true);
    (svc as unknown as {
      bindRefPage: (id: string, ref: unknown, page: unknown, owns: boolean) => unknown;
    }).bindRefPage("s1", ref, nextPage, true);
    await registerMock(svc, send, { ruleId: "page-drop-2", urlPattern: "https://a.example/p2", scope: "page" });
    const nextId = JSON.parse(toolText(await svc.execute("s1", "list_pages", {}))).find(
      (e: { active?: boolean }) => e.active,
    )?.pageId as string;
    expect(nextId).toBeTruthy();

    const closeRes = await svc.execute("s1", "close_page", { pageId: nextId });
    expect(closeRes.isError).toBeUndefined();
    expect(ref.sessionUnmatchedPolicy).toBe("block-writes");
    expect(ref.allMockEntries().map((r) => r.id)).toEqual(["sess-keep"]);
  });

  it('默认档审批等待期间活动页变化：批准后仍拒绝在新旧页面注册', async () => {
    const { svc, send, page } = mockHarness('managed', 'default');
    const pending = svc.execute('s1', 'mock_route', { urlPattern: '*' });
    await waitRequests(send, 1);
    const ref = refOf(svc);
    const next = new FakePage('approved-other');
    (svc as unknown as {
      bindRefPage: (id: string, ref: unknown, page: unknown, owns: boolean) => unknown;
    }).bindRefPage('s1', ref, next, false);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(toolText(result)).toContain('页面已变化');
    // mock_route 既无敏感字段也不是写入：不得复用「敏感审批/未执行写入」的措辞
    // （变异点：approvalPageChangedText 退回单一文案 → 下面两条断言红）
    expect(toolText(result)).toContain('未注册 Mock 规则');
    expect(toolText(result)).not.toContain('敏感审批');
    expect(page.routeCalls).toHaveLength(0);
    expect(next.routeCalls).toHaveLength(0);
  });

  it('默认档拒绝审批与非法参数都不会注册路由', async () => {
    const { svc, send, page } = mockHarness('managed', 'default');
    const denied = svc.execute('s1', 'mock_route', { urlPattern: '*' });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'reject');
    expect((await denied).isError).toBe(true);

    const invalid = await svc.execute('s1', 'mock_route', { urlPattern: '*', statusCode: 199 });
    expect(invalid.isError).toBe(true);
    expect(page.routeCalls).toHaveLength(0);
    expect(requests(send)).toHaveLength(1);
  });

  it('off 状态 set_mock_enabled：不存在规则审批前早退，已注册规则成功且不 ensure', async () => {
    // 变异点：earlyMockToolResult 漏 set_mock_enabled → 不存在规则会先 ensure/弹卡；
    // execute 对 set_mock_enabled 未豁免 ensure → 第二阶段 ensure 被调用，本用例红。
    const { svc, send } = mockHarness('managed', 'default');
    const ensure = vi.fn(async () => undefined);
    const sessionPage = vi.fn(async () => {
      throw new Error('set_mock_enabled 不得取页');
    });
    const anySvc = svc as unknown as Record<string, unknown>;
    // 注册阶段需要真实取页（页面已 seed）；阶段二再换回「禁止取页」哨兵。
    const realSessionPage = (
      svc as unknown as { sessionPage: (...args: unknown[]) => Promise<unknown> }
    ).sessionPage;
    anySvc.ensure = ensure;
    anySvc.sessionPage = sessionPage;
    anySvc.status = 'off';

    const missing = await svc.execute('s1', 'set_mock_enabled', {
      ruleId: 'missing',
      enabled: true,
    });
    expect(missing.isError).toBe(true);
    expect(toolText(missing)).toContain('未找到 Mock 规则');
    expect(requests(send)).toHaveLength(0); // 审批前早退
    expect(ensure).not.toHaveBeenCalled();
    expect(sessionPage).not.toHaveBeenCalled();

    anySvc.status = 'running';
    anySvc.sessionPage = realSessionPage;
    await registerMockApproved(svc, send, { ruleId: 'orders', urlPattern: '*' });
    ensure.mockClear();
    anySvc.sessionPage = sessionPage;
    sessionPage.mockClear();
    anySvc.status = 'off';

    const enabling = svc.execute('s1', 'set_mock_enabled', {
      ruleId: 'orders',
      enabled: false,
    });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    const result = await enabling;
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(toolText(result))).toMatchObject({
      ruleId: 'orders',
      enabled: false,
    });
    expect(ensure).not.toHaveBeenCalled();
    expect(sessionPage).not.toHaveBeenCalled();
  });

  it('运行态空清理不建页、不弹审批；off 状态也不启动 Chrome', async () => {
    // 变异点：list_mocks/空 clear_mocks 未走 earlyMockToolResult → 会 ensure/取页。
    const { svc, send } = harness();
    const ensure = vi.fn(async () => undefined);
    const sessionPage = vi.fn(async () => {
      throw new Error('空清理不得取页');
    });
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.ensure = ensure;
    anySvc.sessionPage = sessionPage;
    expect((await svc.execute('s1', 'clear_mocks', {})).isError).toBeUndefined();
    expect(sessionPage).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
    expect(requests(send)).toHaveLength(0);

    anySvc.status = 'off';
    const listText = toolText(await svc.execute('s1', 'list_mocks', {}));
    expect(listText).not.toContain('\n');
    expect(JSON.parse(listText).count).toBe(0);
    expect((await svc.execute('s1', 'clear_mocks', {})).isError).toBeUndefined();
    expect(ensure).not.toHaveBeenCalled();
    expect(sessionPage).not.toHaveBeenCalled();
  });

  it('get_console_errors / get_network_errors 端到端：builtin 快照错误摘要出回执', async () => {
    // 变异点：错误工具接线到错误 snapshot 字段（consoleErrors/netErrors 串用）→
    // 两个回执的 entries 断言必有一个红；未注入 host 出口 → 回执变成不可用文案。
    const { svc } = mockHarness('builtin');
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.builtinWebBrowser = () => ({
      agentDebugSnapshot: async () => ({
        url: 'https://a.example/',
        title: 't',
        consoleErrors: ['console boom'],
        netErrors: ['net boom'],
      }),
    });
    anySvc.builtinTabIdForPage = async () => 'tab-1';

    const consoleOut = JSON.parse(
      toolText(await svc.execute('s1', 'get_console_errors', {})),
    ) as { count: number; entries: string[]; entryDetails: Array<{ text: string }> };
    expect(consoleOut.count).toBe(1);
    expect(consoleOut.entries).toEqual(['console boom']);
    expect(consoleOut.entryDetails.map((entry) => entry.text)).toEqual(['console boom']);

    const networkOut = JSON.parse(
      toolText(await svc.execute('s1', 'get_network_errors', {})),
    ) as { count: number; entries: string[]; entryDetails: Array<{ text: string }> };
    expect(networkOut.count).toBe(1);
    expect(networkOut.entries).toEqual(['net boom']);
    expect(networkOut.entryDetails.map((entry) => entry.text)).toEqual(['net boom']);
  });
});

describe('自动化诊断与可视化能力增强（P0/P1/P2）', () => {
  it('wait_for 在 innerWidth=0 且元素已附着时降级 attached 并警告，不伪报 visible；state=attached 照常通过', async () => {
    const { svc } = harness({ browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: ['a.example'], agentTabs: true, devtoolsReadPolicy: 'ask' } });
    useRealRun(svc);
    const page = new FakePage('vp', {
      url: 'https://a.example/',
      evaluate: async () => ({ innerWidth: 0, innerHeight: 0, attached: true }),
    });
    const waitSpy = vi.fn(async () => null);
    (page as unknown as { waitForSelector: unknown }).waitForSelector = waitSpy;
    seedPage(svc, page);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);

    const degraded = await svc.execute('s1', 'wait_for', { selector: '.dm-page__title' });
    expect(degraded.isError).toBe(true);
    const parsed = JSON.parse(toolText(degraded)) as { ok: boolean; degraded: string; attached: boolean; state: string; visible: boolean; warning: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.degraded).toBe('zero-viewport');
    expect(parsed.attached).toBe(true);
    expect(parsed.state).toBe('attached');
    expect(parsed.visible).toBe(false);
    expect(parsed.warning).toContain('不能据此断言可见');
    expect(waitSpy).not.toHaveBeenCalled();

    const attached = await svc.execute('s1', 'wait_for', { selector: '.dm-page__title', state: 'attached' });
    expect(attached.isError).toBeUndefined();
    expect(waitSpy).toHaveBeenCalledWith('.dm-page__title', expect.objectContaining({ state: 'attached' }));
  });

  it('click_at 支持 selector + offsetX/offsetY 元素锚点点击（P1-4）', async () => {
    const { svc } = harness();
    useRealRun(svc);
    const clickSpy = vi.fn(async () => {});
    const page = new FakePage('anchor', {
      url: 'https://a.example/',
      evaluate: async () => ({ x: 110, y: 220, width: 300, height: 200 }),
    });
    page.mouse.click = clickSpy;
    seedPage(svc, page);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);

    const res = await svc.execute('s1', 'click_at', { selector: 'canvas.chart', offsetX: 10, offsetY: 20 });
    expect(res.isError).toBeUndefined();
    expect(clickSpy).toHaveBeenCalledWith(110, 220);
  });

  it('evaluate_script 因导航销毁上下文时返回 navigated:true；无导航销毁则不伪报成功（P2-9）', async () => {
    const { svc } = harness();
    useRealRun(svc);
    let emitNav = true;
    const page = new FakePage('nav', {
      url: 'https://a.example/before',
      evaluate: async () => {
        if (emitNav) page.emitNavigate('https://a.example/after');
        throw new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation.');
      },
    });
    seedPage(svc, page);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);

    const res = await svc.execute('s1', 'evaluate_script', { script: 'location.reload()' });
    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse(toolText(res)) as { navigated: boolean; url: string };
    expect(parsed.navigated).toBe(true);
    expect(parsed.url).toBe('https://a.example/after');

    // 无真实导航/URL 未变时的 context destroyed：必须报错，绝不误报 navigated:true
    emitNav = false;
    const errRes = await svc.execute('s1', 'evaluate_script', { script: 'brokenSubframe()' });
    expect(errRes.isError).toBe(true);
  });

  it('click_at 元素隐藏/0×0 错误透传；take_screenshot 无效 clip 拒绝；set_viewport 清旧 shotScale', async () => {
    const { svc } = harness();
    useRealRun(svc);
    const page = new FakePage('guard', {
      url: 'https://a.example/',
      evaluate: async () => ({ error: '目标元素不可见（display:none / visibility:hidden）' }),
    });
    const ps = (svc as unknown as { refFor: (id: string) => SessionBucket }).refFor('s1').setActivePage(page as unknown as Page)!;
    ps.shotScale = { shotW: 100, shotH: 100, cssW: 50, cssH: 50 };
    ps.screenshot = 'data:image/jpeg;base64,abc';
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);

    const hiddenClick = await svc.execute('s1', 'click_at', { selector: '#hidden-btn' });
    expect(hiddenClick.isError).toBe(true);
    expect(toolText(hiddenClick)).toContain('不可见');

    const badClip = await svc.execute('s1', 'take_screenshot', { clip: { x: 0, y: 0, width: 100, height: 100, scale: 0 } });
    expect(badClip.isError).toBe(true);
    expect(toolText(badClip)).toContain('width/height');

    await svc.execute('s1', 'set_viewport', { width: 800, height: 600 });
    expect(ps.shotScale).toBeUndefined();
    expect(ps.screenshot).toBeUndefined();
  });

  it('take_screenshot 失败透传 NO_SURFACE 结构化错误码（P0-2）', async () => {
    const { svc } = harness();
    useRealRun(svc);
    const page = new FakePage('nosurf', { url: 'https://a.example/' });
    page.screenshot = async () => {
      throw new Error('page.screenshot: Protocol error (Page.captureScreenshot): Command failed');
    };
    page.ctx = {
      newCDPSession: () => ({
        send: vi.fn(async () => {
          throw new Error('NO_SURFACE: renderer surface 0x0 unavailable');
        }),
        detach: vi.fn(async () => {}),
      }),
    };
    seedPage(svc, page);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);

    const res = await svc.execute('s1', 'take_screenshot', {});
    expect(res.isError).toBe(true);
    const parsed = JSON.parse(toolText(res)) as { errorCode: string; hint?: string };
    expect(parsed.errorCode).toBe('NO_SURFACE');
    expect(parsed.hint).toContain('set_viewport');
  });
});

describe('Batch 2 — managed 数据工具暴露 / 导航增强 / evaluate_script args', () => {
  it('managed 与 everyday 模式 visibleTools 包含全部 6 个数据工具；devtoolsReadPolicy=off 仍隐藏 inspect', () => {
    for (const mode of ['managed', 'everyday'] as const) {
      const store = {
        get: () => ({
          browserUse: { enabled: true, mode, warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'ask' },
          claudeMcpConfig: '',
        }),
      };
      const svc = new BrowserService(store as never);
      const names = (JSON.parse((svc as unknown as { manifestJson: () => string }).manifestJson()) as Array<{ name: string }>).map(
        (t) => t.name,
      );
      expect(names).toContain('get_console_errors');
      expect(names).toContain('get_network_errors');
      expect(names).toContain('clear_console');
      expect(names).toContain('get_console');
      expect(names).toContain('get_network');
      expect(names).toContain('get_storage');

      const offStore = {
        get: () => ({
          browserUse: { enabled: true, mode, warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'off' },
          claudeMcpConfig: '',
        }),
      };
      const offSvc = new BrowserService(offStore as never);
      const offNames = (JSON.parse((offSvc as unknown as { manifestJson: () => string }).manifestJson()) as Array<{ name: string }>).map(
        (t) => t.name,
      );
      expect(offNames).not.toContain('get_console');
      expect(offNames).not.toContain('get_network');
      expect(offNames).not.toContain('get_storage');
      expect(offNames).not.toContain('clear_console');
      expect(offNames).toContain('get_console_errors');
      expect(offNames).toContain('get_network_errors');
    }
  });

  it('managed 端到端：get_network(resourceTypes)、get_console、clear_console、get_storage(cookies)、navigate_page(ignoreCache+initScript)、reload(ignoreCache)、evaluate_script(args:[{uid}])', async () => {
    const { svc } = harness({
      browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: ['a.example'], agentTabs: true, devtoolsReadPolicy: 'ask' },
    });
    useRealRun(svc);
    const sentCdp: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const page = new FakePage('m2', { url: 'https://a.example/home' });
    page.ctx = {
      newCDPSession: () => ({
        send: vi.fn(async (method: string, params?: unknown) => {
          sentCdp.push({ method, params: params as Record<string, unknown> | undefined });
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'init-1' };
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1', loaderId: 'L1' } } };
          if (method === 'DOM.resolveNode') return { object: { objectId: 'el-1' } };
          if (method === 'Runtime.callFunctionOn') return { result: { value: 'uid-tag:tail' } };
          if (method === 'Network.getCookies') return { cookies: [{ name: 'sid', value: 'v1' }] };
          return {};
        }),
        detach: vi.fn(async () => {}),
      }),
    };
    seedPage(svc, page);
    const ref = (svc as unknown as {
      refFor: (id: string) => { uidRegistry: { getOrAssign: (key: string) => number } };
      watchPage: (sid: string, r: unknown, p: FakePage) => void;
    }).refFor('s1');
    (svc as unknown as { watchPage: (sid: string, r: unknown, p: FakePage) => void }).watchPage('s1', ref, page);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);

    // 数据采集（managed）
    page.emitTestEvent('console', { type: () => 'error', text: () => 'managed console err', location: () => ({}) });
    const reqFetch = {
      url: () => 'https://a.example/api/items',
      method: () => 'GET',
      resourceType: () => 'fetch',
      headers: () => ({}),
      postData: () => null,
      failure: () => null,
    };
    const reqImg = {
      url: () => 'https://a.example/a.png',
      method: () => 'GET',
      resourceType: () => 'image',
      headers: () => ({}),
      postData: () => null,
      failure: () => null,
    };
    page.emitTestEvent('request', reqFetch);
    page.emitTestEvent('request', reqImg);

    const net = await svc.execute('s1', 'get_network', { resourceTypes: ['fetch'] });
    expect(net.isError).toBeUndefined();
    expect(JSON.parse(toolText(net)).count).toBe(1);

    const con = await svc.execute('s1', 'get_console', {});
    expect(JSON.parse(toolText(con)).count).toBe(1);

    const storage = await svc.execute('s1', 'get_storage', { storageType: 'cookies' });
    expect(storage.isError).toBeUndefined();
    expect(JSON.parse(toolText(storage)).entries).toEqual([{ key: 'sid', chars: 2 }]);

    // navigate_page(ignoreCache + initScript)
    const nav = await svc.execute('s1', 'navigate_page', {
      url: 'https://a.example/next',
      ignoreCache: true,
      initScript: 'window.__x=1',
    });
    expect(nav.isError).toBeUndefined();
    expect(sentCdp.some((c) => c.method === 'Network.setCacheDisabled' && c.params?.cacheDisabled === true)).toBe(true);
    expect(sentCdp.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')).toBe(true);
    expect(sentCdp.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params?.identifier === 'init-1')).toBe(true);
    expect(sentCdp.some((c) => c.method === 'Network.setCacheDisabled' && c.params?.cacheDisabled === false)).toBe(true);

    // reload(ignoreCache)
    sentCdp.length = 0;
    const rel = await svc.execute('s1', 'reload', { ignoreCache: true });
    expect(rel.isError).toBeUndefined();
    expect(sentCdp.some((c) => c.method === 'Network.setCacheDisabled' && c.params?.cacheDisabled === true)).toBe(true);
    expect(sentCdp.some((c) => c.method === 'Network.setCacheDisabled' && c.params?.cacheDisabled === false)).toBe(true);

    // evaluate_script(args: [{ uid }])
    const uid = (ref as unknown as SessionBucket).activePageSession()!.uidRegistry.getOrAssign('L1_101');
    const ev = await svc.execute('s1', 'evaluate_script', {
      script: '(el, suffix) => `${el.tagName}:${suffix}`',
      args: [{ uid }, 'tail'],
    });
    expect(ev.isError).toBeUndefined();
    expect(toolText(ev)).toContain('uid-tag:tail');
    expect(sentCdp.some((c) => c.method === 'Runtime.releaseObject' && c.params?.objectId === 'el-1')).toBe(true);

    const clr = await svc.execute('s1', 'clear_console', { target: 'all' });
    expect(JSON.parse(toolText(clr)).cleared).toBe(true);
  });
});

describe('Batch 3 — 录制 / 性能 Trace / 页面审计 / 高级诊断端到端与安全闸门', () => {
  function makeEmitterCdp(sendImpl: (method: string, params?: unknown, emit?: (ev: string, data: unknown) => void) => Promise<unknown>) {
    const listeners = new Map<string, Set<(data: unknown) => void>>();
    const emit = (ev: string, data: unknown) => {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn(data);
    };
    const onceWrappers = new WeakMap<Function, (data: unknown) => void>();
    return {
      send: vi.fn((method: string, params?: unknown) => sendImpl(method, params, emit)),
      on: (ev: string, fn: (data: unknown) => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      once: (ev: string, fn: (data: unknown) => void) => {
        const w = (data: unknown) => {
          listeners.get(ev)?.delete(w);
          fn(data);
        };
        onceWrappers.set(fn, w);
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(w);
      },
      off: (ev: string, fn: (data: unknown) => void) => {
        listeners.get(ev)?.delete(fn);
        const w = onceWrappers.get(fn);
        if (w) listeners.get(ev)?.delete(w);
      },
      detach: vi.fn(async () => {}),
    };
  }

  it('devtoolsReadPolicy=off 隐藏并拒绝 memory_snapshot；read 档审计工具仍可用', async () => {
    const { svc } = harness({
      browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'off' },
    });
    const names = (JSON.parse((svc as unknown as { manifestJson: () => string }).manifestJson()) as Array<{ name: string }>).map(
      (t) => t.name,
    );
    expect(names).not.toContain('memory_snapshot');
    expect(names).toContain('audit_page');
    expect(names).toContain('get_issues');
    expect(names).toContain('performance_analyze_insight');

    const denied = await svc.execute('s1', 'memory_snapshot', { mode: 'metrics' });
    expect(denied.isError).toBe(true);
    expect(toolText(denied)).toContain('未知工具');
  });

  it('memory_snapshot(mode=heap) 在 yolo 档下依然每次强制审批且不写入会话记忆；savePath 越界在锁前被拦截', async () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-b3-ws-')));
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-b3-out-')));
    const { svc, send } = harness({
      browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'ask' },
    });
    useRealRun(svc);
    const page = new FakePage('h1', { url: 'https://b3.example/' });
    page.ctx = {
      newCDPSession: () =>
        makeEmitterCdp(async (method, _params, emit) => {
          if (method === 'HeapProfiler.takeHeapSnapshot') {
            emit?.('HeapProfiler.addHeapSnapshotChunk', { chunk: '{"ok":true}' });
          }
          return {};
        }),
    };
    seedPage(svc, page);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo', root: ws })) as never);

    // 越界路径必须在发起审批/开 Chrome 前被 admitSavePath 拦截
    for (const [tool, extra] of [
      ['screencast_start', { filePath: join(outside, 'evil.html') }],
      ['screencast_stop', { filePath: join(outside, 'evil.html') }],
      ['performance_stop_trace', { filePath: join(outside, 'evil.json') }],
      ['memory_snapshot', { mode: 'heap', filePath: join(outside, 'evil.heapsnapshot') }],
    ] as const) {
      const blocked = await svc.execute('s1', tool, { ...extra });
      expect(blocked.isError).toBe(true);
      expect(requests(send)).toHaveLength(0);
    }

    const dumpPath = join(ws, 'snap.heapsnapshot');
    const p1 = svc.execute('s1', 'memory_snapshot', { mode: 'heap', filePath: dumpPath });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    const r1 = await p1;
    expect(r1.isError, toolText(r1)).toBeUndefined();
    expect(readFileSync(dumpPath, 'utf8')).toBe('{"ok":true}');

    // 第二次调用 heap 仍必须再次审批（绝不吃 yolo 或 grantKey）
    const p2 = svc.execute('s1', 'memory_snapshot', { mode: 'heap', filePath: dumpPath });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'reject');
    const r2 = await p2;
    expect(r2.isError).toBe(true);
  });

  it('Batch 3 全链路执行：screencast、performance、audit_page、get_issues、memory_snapshot 与 SourceMap', async () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-b3-e2e-')));
    const { svc, send } = harness({
      browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: ['b3.example'], agentTabs: true, devtoolsReadPolicy: 'ask' },
    });
    useRealRun(svc);
    const jpeg = Buffer.from(
      '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
      'base64',
    );
    const traceJson = JSON.stringify([
      { ph: 'I', name: 'TracingStartedInPage', ts: 1000 },
      { ph: 'I', name: 'firstContentfulPaint', ts: 500_000 },
      { ph: 'X', name: 'RunTask', ts: 200_000, dur: 90_000 },
    ]);
    let ioPos = 0;

    const page = new FakePage('e2e', { url: 'https://b3.example/app?token=SECRET' });
    (page as unknown as { screenshot: () => Promise<Buffer> }).screenshot = async () => jpeg;
    (page as unknown as { evaluate: (fn: unknown) => Promise<unknown> }).evaluate = async (fn) => {
      const s = String(fn);
      if (s.includes('contrastSamples')) {
        return {
          url: 'https://b3.example/app?token=SECRET',
          protocol: 'https:',
          hostname: 'b3.example',
          title: 'Demo',
          lang: 'en',
          imgsWithoutAlt: [],
          inputsWithoutLabel: [],
          emptyInteractive: [],
          headingIssues: [],
          duplicateIds: [],
          positiveTabindex: [],
          clickableDivsWithoutRole: [],
          viewportZoomBlocked: false,
          contrastSamples: [{ selector: 'p', text: 'Hi', color: 'rgb(0,0,0)', backgrounds: ['rgb(255,255,255)'], fontSizePx: 16, fontWeight: 400 }],
          deprecatedTags: [],
          mixedContentUrls: [],
          unsafeBlankLinks: [],
          oversizedImages: [],
          metaDescription: 'A valid demo description for SEO audit rules.',
          hasViewportMeta: true,
          canonicalHref: 'https://b3.example/app',
          h1Count: 1,
          robotsNoindex: false,
          domNodes: 50,
          domMaxDepth: 4,
          ttfbMs: 80,
          fcpMs: 500,
        };
      }
      if (s.includes('__csVitals')) return { ttfbMs: 80, fcpMs: 499 };
      if (s.includes('sourceMappingURL')) {
        return {
          'https://b3.example/main.js': {
            version: 3,
            sources: ['https://b3.example/src/index.ts'],
            names: ['onClick'],
            mappings: 'AAAAA',
          },
        };
      }
      return {};
    };
    page.ctx = {
      newCDPSession: () =>
        makeEmitterCdp(async (method, _params, emit) => {
          if (method === 'Tracing.end') {
            queueMicrotask(() => emit?.('Tracing.tracingComplete', { stream: 'st-1' }));
          }
          if (method === 'IO.read') {
            if (ioPos === 0) {
              ioPos = 1;
              return { data: traceJson, eof: true };
            }
            return { data: '', eof: true };
          }
          if (method === 'Audits.enable') {
            emit?.('Audits.issueAdded', {
              issue: { code: 'CookieIssue', details: { cookieIssueDetails: { cookieUrl: 'https://b3.example/?token=TOK' } } },
            });
          }
          if (method === 'Performance.getMetrics') {
            return { metrics: [{ name: 'JSHeapUsedSize', value: 4096 }] };
          }
          return {};
        }),
    };

    seedPage(svc, page);
    const ref = (svc as unknown as {
      refFor: (id: string) => unknown;
      watchPage: (sid: string, r: unknown, p: FakePage) => void;
    }).refFor('s1');
    (svc as unknown as { watchPage: (sid: string, r: unknown, p: FakePage) => void }).watchPage('s1', ref, page);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo', root: ws })) as never);

    // 1) screencast_start / stop：YOLO 下新建工作区文件免审批直通，但覆写既有文件仍恒逐次审批且无 allow_session
    const recPath = join(ws, 'replay.html');
    expect((await svc.execute('s1', 'screencast_start', { format: 'html', filePath: recPath })).isError).toBeUndefined();
    const recStop = await svc.execute('s1', 'screencast_stop', { filePath: recPath });
    expect(recStop.isError).toBeUndefined();
    expect(existsSync(recPath)).toBe(true);
    expect(requests(send).length).toBe(0);

    // 1a) 覆写已存在的 recPath 即使 YOLO 也必须逐次审批（仅 allow/reject，且标题标出 [覆盖已有文件]）
    const overwriteStartP = svc.execute('s1', 'screencast_start', { format: 'html', filePath: recPath });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(['allow', 'reject']);
    expect(requests(send)[0]!.title).toContain('[覆盖已有文件]');
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    expect((await overwriteStartP).isError).toBeUndefined();

    const overwriteStopP = svc.execute('s1', 'screencast_stop', { filePath: recPath });
    await waitRequests(send, 2);
    expect(requests(send)[1]!.options.map((o) => o.optionId)).toEqual(['allow', 'reject']);
    expect(requests(send)[1]!.title).toContain('[覆盖已有文件]');
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    expect((await overwriteStopP).isError).toBeUndefined();

    // 1b) 隔离目录 <payloadDir> 非覆写 screencast 在 yolo 下免审批直通
    const stableUserData = mkdtempSync(join(tmpdir(), 'cs-browser-iso-ud-'));
    const getPathSpy = vi.spyOn(app, 'getPath').mockReturnValue(stableUserData);
    try {
      const isoRecPath = join(payloadDirOf('s1'), 'iso-replay.html');
      expect((await svc.execute('s1', 'screencast_start', { format: 'html', filePath: isoRecPath })).isError).toBeUndefined();
      const isoStop = await svc.execute('s1', 'screencast_stop', { filePath: isoRecPath });
      expect(isoStop.isError).toBeUndefined();
      expect(existsSync(isoRecPath)).toBe(true);
      expect(requests(send).length).toBe(2);
    } finally {
      getPathSpy.mockRestore();
    }

    // 2) performance_start_trace / stop_trace / analyze_insight
    expect((await svc.execute('s1', 'performance_start_trace', {})).isError).toBeUndefined();
    const pStop = await svc.execute('s1', 'performance_stop_trace', {});
    expect(pStop.isError).toBeUndefined();
    expect(JSON.parse(toolText(pStop)).cwv.tbtMs).toBe(40);
    const pInsight = await svc.execute('s1', 'performance_analyze_insight', { section: 'cwv' });
    expect(JSON.parse(toolText(pInsight)).cwv.fcpMs).toBe(499);

    // 3) audit_page (融合 pwDebug 错误)
    page.emitTestEvent('console', {
      type: () => 'error',
      text: () => 'boom https://b3.example/main.js:1:1',
      location: () => ({ url: 'https://b3.example/main.js', lineNumber: 0, columnNumber: 0 }),
    });
    const auditRes = await svc.execute('s1', 'audit_page', { categories: ['best-practices', 'accessibility'] });
    expect(auditRes.isError).toBeUndefined();
    const auditOut = JSON.parse(toolText(auditRes));
    expect(auditOut.url).toContain('token=***');
    expect(auditOut.categories['best-practices'].violations.some((v: { ruleId: string }) => v.ruleId === 'errors-in-console')).toBe(true);

    // 4) get_issues & memory_snapshot(metrics)
    const issues = JSON.parse(toolText(await svc.execute('s1', 'get_issues', {})));
    expect(issues.count).toBe(1);
    expect(issues.issues[0].url).toContain('token=***');

    const mem = JSON.parse(toolText(await svc.execute('s1', 'memory_snapshot', { mode: 'metrics' })));
    expect(mem.metrics.JSHeapUsedSize).toBe(4096);

    // 5) get_console(resolveSourceMaps=true)
    const con = JSON.parse(toolText(await svc.execute('s1', 'get_console', { resolveSourceMaps: true })));
    expect(con.entries[0]?.mappedSource).toBe('https://b3.example/src/index.ts:1:1 (onClick)');
  });

  it('stop/insight 不触发 sessionPage、pendingDialog 不阻塞 performance_analyze_insight，且换页清 recording/perfTrace/cdpIssues/lastPerfReport', async () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-b3-switch-')));
    const { svc } = harness({
      browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: ['b3.example'], agentTabs: true, devtoolsReadPolicy: 'ask' },
    });
    useRealRun(svc);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo', root: ws })) as never);

    // 1) 无活动页时调用 stop / insight 不触发 sessionPage
    const sessionPageSpy = vi.spyOn(
      svc as unknown as { sessionPage: () => Promise<unknown> },
      'sessionPage',
    );
    expect((await svc.execute('s-empty', 'performance_analyze_insight', {})).isError).toBe(true);
    expect((await svc.execute('s-empty', 'screencast_stop', {})).isError).toBe(true);
    expect((await svc.execute('s-empty', 'performance_stop_trace', {})).isError).toBe(true);
    expect(sessionPageSpy).not.toHaveBeenCalled();

    // 2) 建立活动页并挂载 recording + perfTrace + cdpIssues + lastPerfReport
    const cdpCalls: string[] = [];
    const page1 = new FakePage('p1', { url: 'https://b3.example/1' });
    const page2 = new FakePage('p2', { url: 'https://b3.example/2' });
    page1.ctx = {
      newCDPSession: () =>
        makeEmitterCdp(async (method) => {
          cdpCalls.push(method);
          return {};
        }),
    };
    seedPage(svc, page1);
    const ref = (svc as unknown as {
      refFor: (id: string) => SessionBucket;
    }).refFor('s1');
    const ps1 = ref.sessionFor(page1 as unknown as Page)!;

    expect((await svc.execute('s1', 'screencast_start', { format: 'html' })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'performance_start_trace', {})).isError).toBeUndefined();
    expect((await svc.execute('s1', 'get_issues', {})).isError).toBeUndefined();
    ps1.lastPerfReport = {
      traceId: 't-1',
      url: 'https://b3.example/1',
      capturedAt: Date.now(),
      durationMs: 100,
      eventCount: 1,
      cwv: { cls: 0, tbtMs: 0 },
      longTasks: [],
      layoutShifts: [],
      mainThreadBreakdown: { scriptingMs: 0, layoutMs: 0, paintingMs: 0, parsingMs: 0, gcMs: 0, otherMs: 0, totalMainThreadMs: 0 },
      networkSummary: { totalRequests: 0, totalTransferBytes: 0, slowestRequests: [] },
      insights: [],
    };
    expect(ps1.recording).toBeDefined();
    expect(ps1.perfTrace).toBeDefined();
    expect(ps1.cdpIssues).toBeDefined();

    // 3) 打开 pendingDialog 时，performance_analyze_insight 仍可正常执行
    ref.registerPendingDialog(page1 as unknown as Page, { type: () => 'alert' } as never);
    const insightWhileDialog = await svc.execute('s1', 'performance_analyze_insight', { section: 'cwv' });
    expect(insightWhileDialog.isError).toBeUndefined();

    // 4) 切换到 page2 后，dropPageCdp 自动停止并清空 recording / perfTrace / cdpIssues / lastPerfReport
    (svc as unknown as { bindRefPage: (sid: string, r: unknown, p: FakePage, owns: boolean) => void }).bindRefPage(
      's1',
      ref,
      page2,
      true,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(ps1.recording).toBeUndefined();
    expect(ps1.perfTrace).toBeUndefined();
    expect(ps1.cdpIssues).toBeUndefined();
    expect(ps1.lastPerfReport).toBeUndefined();
    expect(cdpCalls).toContain('Tracing.end');
  });

  it('code_coverage 与 get_storage(indexeddb) 端到端：devtoolsReadPolicy=off 隐藏、values=true 逐次审批、换页清理 coverage', async () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-b3-cov-')));
    const { svc, send } = harness({
      browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: ['b3.example'], agentTabs: true, devtoolsReadPolicy: 'ask' },
    });
    useRealRun(svc);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo', root: ws })) as never);

    // devtoolsReadPolicy=off 隐藏 code_coverage
    const offSvc = harness({
      browserUse: { enabled: true, mode: 'managed', warmStart: false, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'off' },
    }).svc;
    expect(
      (JSON.parse((offSvc as unknown as { manifestJson: () => string }).manifestJson()) as Array<{ name: string }>).map(
        (t) => t.name,
      ),
    ).not.toContain('code_coverage');

    const page1 = new FakePage('p1', { url: 'https://b3.example/cov' });
    const page2 = new FakePage('p2', { url: 'https://b3.example/next' });
    const methods: string[] = [];
    page1.ctx = {
      newCDPSession: () =>
        makeEmitterCdp(async (method) => {
          methods.push(method);
          if (method === 'IndexedDB.requestDatabaseNames') return { databaseNames: ['db1'] };
          if (method === 'IndexedDB.requestDatabase') {
            return { databaseWithObjectStores: { name: 'db1', version: 1, objectStores: [{ name: 'kv', autoIncrement: false, indexes: [] }] } };
          }
          if (method === 'IndexedDB.requestData') {
            return { objectStoreDataEntries: [{ primaryKey: { value: 'k1' }, value: { value: 'secret-idb' } }], hasMore: false };
          }
          if (method === 'Profiler.takePreciseCoverage') return { result: [] };
          if (method === 'CSS.stopRuleUsageTracking') return { ruleUsage: [] };
          return {};
        }),
    };
    seedPage(svc, page1);
    const ref = (svc as unknown as {
      refFor: (id: string) => SessionBucket;
    }).refFor('s1');
    const psCov = ref.sessionFor(page1 as unknown as Page)!;

    // IndexedDB 结构探测 yolo 直通，values=true 即使 yolo 也必须逐次审批
    const idbMeta = await svc.execute('s1', 'get_storage', { storageType: 'indexeddb' });
    expect(idbMeta.isError).toBeUndefined();
    expect(JSON.parse(toolText(idbMeta)).databases[0].name).toBe('db1');

    const pIdbVal = svc.execute('s1', 'get_storage', {
      storageType: 'indexeddb',
      dbName: 'db1',
      storeName: 'kv',
      values: true,
      keys: ['k1'],
    });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    const idbVal = await pIdbVal;
    expect(idbVal.isError).toBeUndefined();
    expect(JSON.parse(toolText(idbVal)).entries[0].value).toBe('secret-idb');

    // code_coverage start -> 换页自动停域清理
    const covStart = await svc.execute('s1', 'code_coverage', { action: 'start' });
    expect(covStart.isError).toBeUndefined();
    expect(psCov.coverage).toBeDefined();

    (svc as unknown as { bindRefPage: (sid: string, r: unknown, p: FakePage, owns: boolean) => void }).bindRefPage(
      's1',
      ref,
      page2,
      true,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(psCov.coverage).toBeUndefined();
    expect(methods).toContain('Profiler.stopPreciseCoverage');
    expect(methods).toContain('CSS.stopRuleUsageTracking');
  });

  it('C-B1/C-M1: get_storage 审批与白名单排队期间跨源导航被拦截；releaseSession 先停域释放 coverage 再关页', async () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-b3-toctou-')));
    const { svc, send } = harness({
      browserUse: {
        enabled: true,
        mode: 'managed',
        warmStart: true,
        navWhitelist: ['b3.example', 'evil.example'],
        devtoolsWhitelist: ['b3.example'],
        agentTabs: true,
        devtoolsReadPolicy: 'ask',
      },
    });
    useRealRun(svc);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'ask', root: ws })) as never);

    const page1 = new FakePage('p-toctou', { url: 'https://safe.example/app' });
    let stopGateResolve: (() => void) | undefined;
    const stopGate = new Promise<void>((r) => {
      stopGateResolve = r;
    });
    const storageReads: string[] = [];
    page1.ctx = {
      newCDPSession: () =>
        makeEmitterCdp(async (method) => {
          if (method === 'DOMStorage.getDOMStorageItems') {
            storageReads.push(page1.url());
            return { entries: [['k', 'v']] };
          }
          if (method === 'Profiler.stopPreciseCoverage') {
            await stopGate;
            return {};
          }
          if (method === 'CSS.stopRuleUsageTracking') return { ruleUsage: [] };
          return {};
        }),
    };
    seedPage(svc, page1);

    // 1) 非白名单页 values=true 等审批期间，页面同 tab 跨源导航到 evil.example → 审批通过后也必须拦截
    const pendingVal = svc.execute('s1', 'get_storage', {
      storageType: 'local',
      values: true,
      keys: ['secret'],
    });
    await waitRequests(send, 1);
    page1.currentUrl = 'https://evil.example/bank';
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    const valRes = await pendingVal;
    expect(valRes.isError).toBe(true);
    expect(toolText(valRes)).toContain('源站已变化');
    expect(storageReads).toEqual([]);

    // 2) 白名单免批路径（values=false）：预检通过后等锁期间跨源导航 → 锁内复核拦截
    page1.currentUrl = 'https://b3.example/app';
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((r) => {
      releaseLock = r;
    });
    const gate = (svc as unknown as {
      sessionGate: { withLock: (id: string, fn: () => Promise<void>) => Promise<void> };
    }).sessionGate;
    const holder = gate.withLock('s1', () => lockHeld);
    const pendingWhitelist = svc.execute('s1', 'get_storage', { storageType: 'local' });
    await new Promise((r) => setTimeout(r, 15));
    page1.currentUrl = 'https://evil.example/steal';
    releaseLock();
    await holder;
    const wlRes = await pendingWhitelist;
    expect(wlRes.isError).toBe(true);
    expect(toolText(wlRes)).toContain('源站已变化');
    expect(storageReads).toEqual([]);

    // 3) code_coverage(start) → releaseSession 必须先等 disposeCodeCoverage 完成再 close 页面
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo', root: ws })) as never);
    page1.currentUrl = 'https://b3.example/app';
    const ref = (svc as unknown as { refFor: (id: string) => SessionBucket }).refFor('s1');
    ref.origin = 'browser';
    (svc as unknown as {
      ledger: { bind: (p: unknown, opts: { origin: 'browser'; ownsPage: boolean; owner: string }) => unknown };
    }).ledger.bind(page1, { origin: 'browser', ownsPage: true, owner: 's1' });
    const psCovRel = ref.sessionFor(page1 as unknown as Page)!;
    const covStart = await svc.execute('s1', 'code_coverage', { action: 'start' });
    expect(covStart.isError).toBeUndefined();
    expect(psCovRel.coverage).toBeDefined();

    const releasePromise = (svc as unknown as {
      releaseSession: (id: string) => Promise<void>;
    }).releaseSession('s1');
    await new Promise((r) => setTimeout(r, 15));
    expect(page1.closeCalls).toBe(0);
    stopGateResolve?.();
    await releasePromise;
    expect(page1.closeCalls).toBe(1);
    expect(psCovRel.coverage).toBeUndefined();
  });

  it('A-M1/A-M2/A-M3 无初始页跳源拦截、非 yolo 放行按同源+白名单滤除、yolo 免审全量通过与 dropPageCdp 并发隔离', async () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-am123-')));
    const mixedNet = [
      { id: 'n-same', method: 'GET', url: 'https://b3.example/api', type: 'XHR', status: 200, reqHeaders: {}, resHeaders: {}, ts: 10 },
      { id: 'n-wl', method: 'GET', url: 'https://cdn.b3.example/a.js', type: 'Script', status: 200, reqHeaders: {}, resHeaders: {}, ts: 20 },
      { id: 'n-evil', method: 'POST', url: 'https://thirdparty.evil/track', type: 'Fetch', status: 200, reqHeaders: {}, resHeaders: {}, ts: 30 },
    ];
    let tabUrl = 'https://b3.example/app';
    const wbMock = {
      agentDebugSnapshot: vi.fn(async () => ({
        url: tabUrl,
        title: 'B3',
        network: mixedNet,
        netErrors: [],
        console: [],
        consoleErrors: [],
      })),
      agentNetworkBodies: vi.fn(async (_s: string, _t: string, ids: string[]) =>
        new Map(ids.map((id) => [id, { body: `body-${id}`, truncated: false }])),
      ),
    };

    // 1) A-M2: default 模式白名单直通仅回同源+白名单；yolo 模式零审批且不过滤跨域
    const { svc, send } = harness({
      browserUse: {
        enabled: true,
        mode: 'builtin',
        warmStart: true,
        navWhitelist: ['b3.example'],
        devtoolsWhitelist: ['b3.example', 'cdn.b3.example'],
        agentTabs: true,
        devtoolsReadPolicy: 'ask',
      },
    });
    useRealRun(svc);
    (svc as unknown as { attachBuiltinHost?: unknown; wbHost?: unknown });
    const page1 = new FakePage('p-net', { url: 'https://b3.example/app' });
    (svc as unknown as {
      builtinTabIdForPage: (s: string, r: unknown, p: FakePage) => Promise<string>;
      builtinWebBrowser: () => unknown;
    }).builtinTabIdForPage = async () => 'tab-1';
    (svc as unknown as { builtinWebBrowser: () => unknown }).builtinWebBrowser = () => wbMock;
    seedPage(svc, page1);

    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default', root: ws })) as never);
    const wlRes = await svc.execute('s1', 'get_network', {});
    expect(wlRes.isError).toBeUndefined();
    expect(requests(send)).toHaveLength(0);
    const wlJson = JSON.parse(toolText(wlRes)) as {
      entries: Array<{ id: string }>;
      crossOriginFilteredCount?: number;
      crossOriginFilteredHosts?: string[];
    };
    expect(wlJson.entries.map((e) => e.id)).toEqual(['n-same', 'n-wl']);
    expect(wlJson.crossOriginFilteredCount).toBe(1);
    expect(wlJson.crossOriginFilteredHosts).toEqual(['thirdparty.evil']);

    // allow_session 记住 get_network_body 后二次调用免批仍受同源过滤（选白名单外站点触发审批流）
    const nonWlPage = new FakePage('p-nonwl', { url: 'https://other.example/app' });
    const nonWlNet = [
      { id: 'n-other', method: 'GET', url: 'https://other.example/api', type: 'XHR', status: 200, reqHeaders: {}, resHeaders: {}, ts: 10 },
      ...mixedNet,
    ];
    seedPage(svc, nonWlPage, 's-mem');
    wbMock.agentDebugSnapshot.mockImplementation(async () => ({
      url: 'https://other.example/app',
      title: 'Other',
      network: nonWlNet,
      netErrors: [],
      console: [],
      consoleErrors: [],
    }));
    const pBodyAsk = svc.execute('s-mem', 'get_network', { includeBody: true });
    await waitRequests(send, 1);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    const firstBodyRes = await pBodyAsk;
    expect(firstBodyRes.isError).toBeUndefined();
    const secondBodyRes = await svc.execute('s-mem', 'get_network', { includeBody: true });
    expect(requests(send)).toHaveLength(1);
    expect(JSON.parse(toolText(secondBodyRes)).entries.map((e: { id: string }) => e.id)).toEqual(['n-other']);
    wbMock.agentDebugSnapshot.mockImplementation(async () => ({
      url: tabUrl,
      title: 'B3',
      network: mixedNet,
      netErrors: [],
      console: [],
      consoleErrors: [],
    }));

    // yolo 模式（非 plan）：get_network 与 get_network(includeBody=true) 零审批且全量返回
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo', root: ws })) as never);
    const yoloRes = await svc.execute('s1', 'get_network', { includeBody: true });
    expect(yoloRes.isError).toBeUndefined();
    expect(requests(send)).toHaveLength(1);
    expect(JSON.parse(toolText(yoloRes)).entries.map((e: { id: string }) => e.id)).toEqual([
      'n-same',
      'n-wl',
      'n-evil',
    ]);

    // 2) A-M1: 无初始页时从 about:blank 执行 inspect 期间跨源跳转到 evil.example 被拦截
    const refBlank = (svc as unknown as { refFor: (id: string) => SessionBucket }).refFor('s2');
    let blankUrl = 'about:blank';
    const blankPage = new FakePage('p-blank', { url: blankUrl });
    Object.defineProperty(blankPage, 'url', { value: () => blankUrl, configurable: true });
    (svc as unknown as { sessionPage: (id: string) => Promise<FakePage> }).sessionPage = async (id: string) => {
      if (id === 's2') {
        refBlank.setActivePage(blankPage as unknown as Page);
        return blankPage;
      }
      return page1;
    };
    wbMock.agentDebugSnapshot.mockImplementationOnce(async () => {
      blankUrl = 'https://evil.example/hijack';
      return { url: 'about:blank', title: '', network: mixedNet, netErrors: [], console: [], consoleErrors: [] };
    });
    const blankRes = await svc.execute('s2', 'get_network', {});
    expect(blankRes.isError).toBe(true);

    // 3) A-M3: dropPageCdp 挂起旧 Tracing.end 时不阻塞新 page2，也不误 detach 新 cdp2
    let endResolve!: () => void;
    const endGate = new Promise<void>((r) => {
      endResolve = r;
    });
    const detach1 = vi.fn(async () => undefined);
    const cdp1 = {
      send: vi.fn(async (m: string) => {
        if (m === 'Tracing.end') await endGate;
        return {};
      }),
      off: vi.fn(),
      detach: detach1,
    };
    const detach2 = vi.fn(async () => undefined);
    const cdp2 = { send: vi.fn(async () => ({})), off: vi.fn(), detach: detach2 };
    const pA = new FakePage('pA', { url: 'https://a.example/' });
    pA.ctx = { newCDPSession: async () => cdp1 };
    const pB = new FakePage('pB', { url: 'https://b.example/' });
    pB.ctx = { newCDPSession: async () => cdp2 };
    const refCdp = (svc as unknown as { refFor: (id: string) => SessionBucket }).refFor('s-cdp');
    const psA = refCdp.setActivePage(pA as unknown as Page)!;
    psA.cdp = cdp1 as never;
    psA.cdpForPage = pA as unknown as Page;
    psA.perfTrace = {
      cdp: cdp1 as never,
      page: pA as unknown as Page,
      startedAt: 1,
      categories: [],
      events: [],
      offCollected: vi.fn(),
    };
    const dropPending = (svc as unknown as { dropPageCdp: (r: unknown) => Promise<void> }).dropPageCdp(psA);
    // pB 立刻绑定并拿新 CDP：不阻塞、不被旧 drop 抹掉
    const psB = refCdp.setActivePage(pB as unknown as Page)!;
    const got2 = await (svc as unknown as {
      getPageCdp: (r: unknown, p: FakePage) => Promise<unknown>;
    }).getPageCdp(psB, pB);
    expect(got2).toBe(cdp2);
    expect(psB.cdp).toBe(cdp2);

    endResolve();
    await dropPending;
    expect(detach1).toHaveBeenCalledTimes(1);
    expect(detach2).not.toHaveBeenCalled();
    expect(psB.cdp).toBe(cdp2);
  });
});


describe("公司真机可视化测试反馈回归", () => {
  it("scroll_page(selector) 滚内层容器并回报实际位置，不再只滚 document", async () => {
    const { svc } = harness({ browserUse: { enabled: true, mode: "managed", warmStart: true, navWhitelist: ["a.example"], agentTabs: true } });
    useRealRun(svc);
    const wheel = vi.fn(async () => {});
    let scrollScript = "";
    const page = new FakePage("inner-scroll", {
      url: "https://a.example/",
      evaluate: async (fn) => {
        if (typeof fn === "string" && fn.includes("scrollTo({")) scrollScript = fn;
        return typeof fn === "string" && fn.includes("scrollLeft")
          ? { ok: true, selector: ".it-page", before: { left: 0, top: 0 }, after: { left: 0, top: 600 }, moved: true, atEdge: false, clientWidth: 800, clientHeight: 500, scrollWidth: 800, scrollHeight: 1800 }
          : true;
      },
    });
    page.mouse.wheel = wheel;
    seedPage(svc, page);
    svc.bindSessionResolver((() => ({ engine: "kimi", permissionMode: "yolo" })) as never);
    const result = await svc.execute("s1", "scroll_page", { selector: ".it-page", direction: "down", amount: 600 });
    expect(result.isError).toBeUndefined();
    expect(toolText(result)).toContain('"target":"inner-container"');
    expect(toolText(result)).toContain('"moved":true');
    expect(toolText(result)).toContain('"top":600');
    expect(scrollScript).toContain('behavior: "instant"');
    expect(scrollScript).toContain("requestAnimationFrame");
    expect(wheel).not.toHaveBeenCalled();
  });

  it("交互失败统一附 env，0×0 不再散落成无法关联的产品错误", async () => {
    const { svc } = harness({ browserUse: { enabled: true, mode: "managed", warmStart: true, navWhitelist: ["a.example"], agentTabs: true } });
    useRealRun(svc);
    const page = new FakePage("env-error", {
      url: "https://a.example/",
      evaluate: async () => ({ pageVisible: false, innerWidth: 0, innerHeight: 0, devicePixelRatio: 1, readyState: "complete" }),
    });
    seedPage(svc, page);
    svc.bindSessionResolver((() => ({ engine: "kimi", permissionMode: "yolo" })) as never);
    const result = await svc.execute("s1", "wait_for", { selector: ".missing", state: "visible", timeoutMs: 1 });
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(toolText(result)) as { env: { zeroViewport: boolean; pageVisible: boolean; innerWidth: number; innerHeight: number } };
    expect(parsed.env).toMatchObject({ zeroViewport: true, pageVisible: false, innerWidth: 0, innerHeight: 0 });
  });

  it("未安装系统 Chrome/Edge 时启动与 prewarm 降级为 warn 且保留引导文案，不重复打 error 刷屏", async () => {
    vi.mocked(log.error).mockClear();
    vi.mocked(log.warn).mockClear();
    let enabled = true;
    const store = {
      get: () => ({
        browserUse: { enabled, mode: "managed", warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: "ask" },
        claudeMcpConfig: "",
      }),
    };
    const svc = new BrowserService(store as never);
    svc.attach({ send: vi.fn(), isDestroyed: () => false } as never);
    const ensureSpy = vi.fn(async () => {
      throw new BrowserExecutableNotFoundError("未找到系统 Chrome/Edge。请安装 Chrome");
    });
    (svc as unknown as { host: unknown }).host = {
      mode: "managed",
      running: false,
      setExitHook: vi.fn(),
      ensure: ensureSpy,
      stop: vi.fn(),
    };

    svc.prewarm();
    await vi.waitFor(() => expect(svc.getState().status).toBe("error"));
    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(svc.getState().error).toContain("未找到系统 Chrome/Edge");
    expect(vi.mocked(log.error)).not.toHaveBeenCalled();
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(
      "browser",
      "chrome executable unavailable",
      { mode: "managed" },
      expect.any(BrowserExecutableNotFoundError),
    );

    // 后续切会话再触发 prewarm 不再重复打日志，用户显式调用 ensure 仍会重试
    svc.prewarm();
    await Promise.resolve();
    expect(ensureSpy).toHaveBeenCalledTimes(1);

    await svc.ensure();
    expect(ensureSpy).toHaveBeenCalledTimes(2);
    expect(vi.mocked(log.error)).not.toHaveBeenCalled();

    // 设置页关闭→重新开启 browserUse（通过 clearMissingExecutable 或关闭期 prewarm）后恢复探测
    enabled = false;
    svc.prewarm();
    enabled = true;
    svc.prewarm();
    await vi.waitFor(() => expect(ensureSpy).toHaveBeenCalledTimes(3));
    svc.clearMissingExecutable();
    svc.prewarm();
    await vi.waitFor(() => expect(ensureSpy).toHaveBeenCalledTimes(4));

    // 停用/重启服务后清空缺失缓存，重新触发 prewarm 可恢复探测
    await svc.stop();
    svc.prewarm();
    await vi.waitFor(() => expect(ensureSpy).toHaveBeenCalledTimes(5));

    // 非缺失可执行文件错误（普通启动失败）仍必须记 log.error
    const fatal = new Error("cdp handshake failed");
    ensureSpy.mockRejectedValueOnce(fatal);
    await svc.ensure();
    expect(vi.mocked(log.error)).toHaveBeenCalledWith("browser", "service start failed", {}, fatal);
  });

  it('BrowserService + AgentCertificateTrust 真实联动：单一真源、allow vs allow_session、隔离页拒绝、组销毁不复活与 stop 清理', async () => {
    const { svc, send } = harness({
      browserUse: {
        enabled: true,
        mode: 'builtin',
        warmStart: true,
        navWhitelist: ['localhost'],
        devtoolsWhitelist: [],
        agentTabs: true,
        devtoolsReadPolicy: 'ask',
      },
    });
    useRealRun(svc);
    const trustStore = new AgentCertificateTrust();
    const clearAllSpy = vi.fn(() => trustStore.clearAll());
    const tab1 = {
      id: 'tab-1',
      owner: 'agent',
      sessionId: 's1',
      certError: { host: 'localhost', fingerprint: 'sha256/CaseFP' },
      pendingUrl: 'https://localhost:8443/app',
    } as WebTab;
    const tab2 = {
      id: 'tab-2',
      owner: 'agent',
      sessionId: 's1',
      certError: { host: 'localhost', fingerprint: 'sha256/CaseFP' },
      pendingUrl: 'https://localhost:8443/other',
    } as WebTab;
    const g = { sessionId: 's1', epoch: 1, tabs: [tab1, tab2] } as WebGroup;
    trustStore.noteError(tab1, 'https://localhost:8443/app', 'ERR_CERT_AUTHORITY_INVALID', 'sha256/CaseFP');
    trustStore.noteError(tab2, 'https://localhost:8443/other', 'ERR_CERT_AUTHORITY_INVALID', 'sha256/CaseFP');

    const anySvc = svc as unknown as {
      host: unknown;
      builtinWebBrowser: () => unknown;
      grants: { has: (k: string) => boolean; size: number };
      refFor: (s: string) => SessionBucket;
    };
    anySvc.host = {
      mode: 'builtin',
      running: true,
      setExitHook: vi.fn(),
      ensure: async () => 0,
      stop: vi.fn(),
      ensureAgentTab: vi.fn(),
      agentViewReady: () => false,
      onAgentViewReady: () => () => undefined,
      agentListTabs: () => [
        { targetId: 't1', tabId: 'tab-1', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://localhost:8443/app', title: 'T1', owner: 'agent', active: true, visible: false },
      ],
      agentListTargets: () => [
        { targetId: 't1', tabId: 'tab-1', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://localhost:8443/app', title: 'T1', owner: 'agent', active: true, visible: false },
      ],
      agentNewTab: vi.fn(),
      agentCloseTab: vi.fn(async () => true),
      closeAgentTabs: vi.fn(),
      agentMountZeroBounds: vi.fn(),
      agentSetBackgroundViewport: vi.fn(),
      agentActivateTab: vi.fn(),
      agentTabQuota: vi.fn(),
    };
    anySvc.builtinWebBrowser = () => ({
      agentCertificateError: (sid: string, origin: string, identity: { epoch: number; tabId: string }) =>
        trustStore.errorFor(g, sid, origin, identity),
      agentIsCertificateTrusted: (sid: string, origin: string, fp: string, identity?: { epoch: number; tabId: string }) =>
        trustStore.isTrustedForCaller(g, sid, origin, fp, identity),
      agentTrustCertificate: (sid: string, origin: string, fp: string, identity: { epoch: number; tabId: string }, opts?: { sessionScope?: boolean }) =>
        trustStore.trust(g, sid, origin, fp, identity, opts),
      agentClearSessionCertificates: (sid: string) => trustStore.clearSession(sid),
      agentClearAllSessionCertificates: clearAllSpy,
    });
    const page1 = new FakePage('t1', { url: 'chrome-error://chromewebdata/' });
    page1.goto = vi.fn(async (url: string) => {
      if (!trustStore.isTrusted(tab1, url, 'sha256/CaseFP')) {
        page1.currentUrl = 'chrome-error://chromewebdata/';
        throw new Error('net::ERR_CERT_AUTHORITY_INVALID');
      }
      page1.currentUrl = url;
    });
    seedPage(svc, page1, 's1');
    anySvc.refFor('s1').builtinPageMeta.set(page1 as unknown as Page, {
      targetId: 't1',
      tabId: 'tab-1',
      epoch: 1,
      owner: 'agent',
      active: true,
      url: 'https://localhost:8443/app',
      title: 'T1',
    });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo', root: '' })) as never);

    // 1) 首次 YOLO 弹窗：点 allow_session -> 写入 AgentCertificateTrust，grants 不落 |cert: 键，回执带 [certTrust=session]
    const p1 = svc.execute('s1', 'navigate_page', { url: 'https://localhost:8443/app', certificateFingerprint: 'sha256/CaseFP' });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.title).toContain('[信任自签证书]');
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    const r1 = await p1;
    expect(r1.isError, toolText(r1)).toBeUndefined();
    expect(toolText(r1)).toContain('[certTrust=session]');
    expect(anySvc.grants.has('s1|cert:https://localhost:8443|sha256/CaseFP')).toBe(false);
    expect(trustStore.isTrusted(tab2, 'https://localhost:8443/other', 'sha256/CaseFP')).toBe(true);

    // 2) 同会话再带相同指纹免审批幂等通过
    const r2 = await svc.execute('s1', 'navigate_page', { url: 'https://localhost:8443/app', certificateFingerprint: 'sha256/CaseFP' });
    expect(r2.isError).toBeUndefined();
    expect(requests(send)).toHaveLength(1);

    // 3) 隔离上下文 new_page 带指纹前置拒绝，且绝不误删已有普通会话信任
    const rIso = await svc.execute('s1', 'new_page', { url: 'https://localhost:8443/iso', isolatedContext: true, certificateFingerprint: 'sha256/CaseFP' });
    expect(rIso.isError).toBe(true);
    expect(JSON.parse(toolText(rIso)).errorCode).toBe('CAPABILITY_UNSUPPORTED');
    expect(requests(send)).toHaveLength(1);
    expect(trustStore.isTrusted(tab2, 'https://localhost:8443/other', 'sha256/CaseFP')).toBe(true);

    // 4) 模拟浏览器组销毁（clearGroup + 旧 WebTab 销毁重建）：会话级信任失效，重开后绝不从 grants 复活，必须重新审批；选 allow 仅 tab 级
    trustStore.clearGroup(g);
    expect(trustStore.isTrusted(tab2, 'https://localhost:8443/other', 'sha256/CaseFP')).toBe(false);
    const tab1Reopened = {
      id: 'tab-1-new',
      owner: 'agent',
      sessionId: 's1',
      certError: { host: 'localhost', fingerprint: 'sha256/CaseFP' },
      pendingUrl: 'https://localhost:8443/app',
    } as WebTab;
    g.tabs = [tab1Reopened, tab2];
    trustStore.noteError(tab1Reopened, 'https://localhost:8443/app', 'ERR_CERT_AUTHORITY_INVALID', 'sha256/CaseFP');
    const pageReopened = new FakePage('t1-new', { url: 'chrome-error://chromewebdata/' });
    pageReopened.goto = vi.fn(async (url: string) => {
      if (!trustStore.isTrusted(tab1Reopened, url, 'sha256/CaseFP')) {
        pageReopened.currentUrl = 'chrome-error://chromewebdata/';
        throw new Error('net::ERR_CERT_AUTHORITY_INVALID');
      }
      pageReopened.currentUrl = url;
    });
    seedPage(svc, pageReopened, 's1');
    anySvc.refFor('s1').builtinPageMeta.set(pageReopened as unknown as Page, {
      targetId: 't1-new',
      tabId: 'tab-1-new',
      epoch: 1,
      owner: 'agent',
      active: true,
      url: 'https://localhost:8443/app',
      title: 'T1-new',
    });
    anySvc.host = {
      ...(anySvc.host as Record<string, unknown>),
      agentListTabs: () => [
        { targetId: 't1-new', tabId: 'tab-1-new', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'https://localhost:8443/app', title: 'T1-new', owner: 'agent', active: true, visible: false },
      ],
      agentListTargets: () => [
        { targetId: 't1-new', tabId: 'tab-1-new', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'https://localhost:8443/app', title: 'T1-new', owner: 'agent', active: true, visible: false },
      ],
    };
    const pOnce = svc.execute('s1', 'navigate_page', { url: 'https://localhost:8443/app', certificateFingerprint: 'sha256/CaseFP' });
    await waitRequests(send, 2);
    svc.answerPermission(requests(send)[1]!.requestId, 'allow');
    const rOnce = await pOnce;
    expect(rOnce.isError, toolText(rOnce)).toBeUndefined();
    expect(toolText(rOnce)).toContain('[certTrust=tab]');
    expect(trustStore.isTrusted(tab2, 'https://localhost:8443/other', 'sha256/CaseFP')).toBe(false);

    // 5) BrowserService.stop() 同步清理全部会话级证书信任并作废存活 WebTab 的 WeakMap 单页签信任（AG P1-A）
    expect(trustStore.isTrusted(tab1Reopened, 'https://localhost:8443/app', 'sha256/CaseFP')).toBe(true);
    await svc.stop();
    expect(clearAllSpy).toHaveBeenCalledTimes(1);
    expect(trustStore.isTrusted(tab1Reopened, 'https://localhost:8443/app', 'sha256/CaseFP')).toBe(false);
  });

  it('BrowserService 并发 allow/allow_session 竞态与 new_page 跨组销毁失效（AG P1-C / KM P1-2）', async () => {
    const { svc, send } = harness({
      browserUse: {
        enabled: true,
        mode: 'builtin',
        warmStart: true,
        navWhitelist: ['localhost'],
        devtoolsWhitelist: [],
        agentTabs: true,
        devtoolsReadPolicy: 'ask',
      },
    });
    useRealRun(svc);
    const trustStore = new AgentCertificateTrust();
    const tab1 = {
      id: 'tab-race-1',
      owner: 'agent',
      sessionId: 's1',
      certError: { host: 'localhost', fingerprint: 'sha256/RaceFP' },
      pendingUrl: 'https://localhost:8443/a',
    } as WebTab;
    const tab2 = {
      id: 'tab-race-2',
      owner: 'agent',
      sessionId: 's2',
      certError: { host: 'localhost', fingerprint: 'sha256/RaceFP' },
      pendingUrl: 'https://localhost:8443/b',
    } as WebTab;
    const g1 = { sessionId: 's1', epoch: 1, tabs: [tab1] } as WebGroup;
    const g2 = { sessionId: 's2', epoch: 2, tabs: [tab2] } as WebGroup;
    const groupBySession = new Map<string, WebGroup>([['s1', g1], ['s2', g2]]);
    trustStore.noteError(tab1, 'https://localhost:8443/a', 'ERR_CERT_AUTHORITY_INVALID', 'sha256/RaceFP');
    trustStore.noteError(tab2, 'https://localhost:8443/b', 'ERR_CERT_AUTHORITY_INVALID', 'sha256/RaceFP');

    const anySvc = svc as unknown as {
      host: unknown;
      builtinWebBrowser: () => unknown;
      refFor: (s: string) => SessionBucket;
      runNewPage: (sid: string, args: Record<string, unknown>, guard?: unknown, certSessionScope?: boolean) => Promise<unknown>;
    };
    const agentNewTab = vi.fn(async () => ({ targetId: 't-np', tabId: 'tab-np' }));
    anySvc.host = {
      mode: 'builtin',
      running: true,
      setExitHook: vi.fn(),
      ensure: async () => 0,
      stop: vi.fn(),
      ensureAgentTab: vi.fn(),
      agentViewReady: () => false,
      onAgentViewReady: () => () => undefined,
      agentListTabs: () => [
        { targetId: 't1', tabId: 'tab-race-1', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://localhost:8443/a', title: 'R1', owner: 'agent', active: true, visible: false },
        { targetId: 't2', tabId: 'tab-race-2', epoch: 2, sessionId: 's2', webContentsId: 2, url: 'https://localhost:8443/b', title: 'R2', owner: 'agent', active: true, visible: false },
      ],
      agentListTargets: () => [
        { targetId: 't1', tabId: 'tab-race-1', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://localhost:8443/a', title: 'R1', owner: 'agent', active: true, visible: false },
        { targetId: 't2', tabId: 'tab-race-2', epoch: 2, sessionId: 's2', webContentsId: 2, url: 'https://localhost:8443/b', title: 'R2', owner: 'agent', active: true, visible: false },
      ],
      agentNewTab,
      agentCloseTab: vi.fn(async () => true),
      closeAgentTabs: vi.fn(),
      agentMountZeroBounds: vi.fn(),
      agentSetBackgroundViewport: vi.fn(),
      agentActivateTab: vi.fn(),
      agentTabQuota: vi.fn(),
    };
    anySvc.builtinWebBrowser = () => ({
      agentCertificateError: (sid: string, origin: string, identity: { epoch: number; tabId: string }) =>
        trustStore.errorFor(groupBySession.get(sid), sid, origin, identity),
      agentIsCertificateTrusted: (sid: string, origin: string, fp: string, identity?: { epoch: number; tabId: string }) =>
        trustStore.isTrustedForCaller(groupBySession.get(sid), sid, origin, fp, identity),
      agentTrustCertificate: (sid: string, origin: string, fp: string, identity: { epoch: number; tabId: string }, opts?: { sessionScope?: boolean }) =>
        trustStore.trust(groupBySession.get(sid), sid, origin, fp, identity, opts),
      agentClearSessionCertificates: (sid: string) => trustStore.clearSession(sid),
      agentClearAllSessionCertificates: () => trustStore.clearAll(),
      agentCertGroupToken: (sid: string) => trustStore.groupStateToken(sid, groupBySession.get(sid)),
    });

    const page1 = new FakePage('t1', { url: 'chrome-error://chromewebdata/' });
    page1.goto = vi.fn(async (url: string) => {
      if (!trustStore.isTrusted(tab1, url, 'sha256/RaceFP')) {
        page1.currentUrl = 'chrome-error://chromewebdata/';
        throw new Error('net::ERR_CERT_AUTHORITY_INVALID');
      }
      page1.currentUrl = url;
    });
    const page2 = new FakePage('t2', { url: 'chrome-error://chromewebdata/' });
    page2.goto = vi.fn(async (url: string) => {
      if (!trustStore.isTrusted(tab2, url, 'sha256/RaceFP')) {
        page2.currentUrl = 'chrome-error://chromewebdata/';
        throw new Error('net::ERR_CERT_AUTHORITY_INVALID');
      }
      page2.currentUrl = url;
    });
    seedPage(svc, page1, 's1');
    seedPage(svc, page2, 's2');
    anySvc.refFor('s1').builtinPageMeta.set(page1 as unknown as Page, {
      targetId: 't1', tabId: 'tab-race-1', epoch: 1, owner: 'agent', active: true, url: 'https://localhost:8443/a', title: 'R1',
    });
    anySvc.refFor('s2').builtinPageMeta.set(page2 as unknown as Page, {
      targetId: 't2', tabId: 'tab-race-2', epoch: 2, owner: 'agent', active: true, url: 'https://localhost:8443/b', title: 'R2',
    });
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo', root: '' })) as never);

    // 1) 两张并发审批卡同时挂起：s1 选 allow_session，s2 选 allow 且先放行完成
    const p1 = svc.execute('s1', 'navigate_page', { url: 'https://localhost:8443/a', certificateFingerprint: 'sha256/RaceFP' });
    const p2 = svc.execute('s2', 'navigate_page', { url: 'https://localhost:8443/b', certificateFingerprint: 'sha256/RaceFP' });
    await waitRequests(send, 2);
    const reqBySession = (sid: string) =>
      send.mock.calls
        .map((c) => c[1] as { sessionId?: string; event?: { type?: string; requestId?: string } })
        .find((m) => m.sessionId === sid && m.event?.type === 'permission.request')?.event;
    const req1 = reqBySession('s1')!;
    const req2 = reqBySession('s2')!;
    expect(req1.requestId).toBeTruthy();
    expect(req2.requestId).toBeTruthy();

    svc.answerPermission(req2.requestId!, 'allow');
    const r2 = await p2;
    expect(r2.isError, toolText(r2)).toBeUndefined();
    expect(toolText(r2)).toContain('[certTrust=tab]');
    expect(trustStore.isTrustedForCaller(g2, 's2', 'https://localhost:8443', 'sha256/RaceFP')).toBe(false);

    svc.answerPermission(req1.requestId!, 'allow_session');
    const r1 = await p1;
    expect(r1.isError, toolText(r1)).toBeUndefined();
    expect(toolText(r1)).toContain('[certTrust=session]');
    expect(trustStore.isTrustedForCaller(g1, 's1', 'https://localhost:8443', 'sha256/RaceFP')).toBe(true);
    expect(trustStore.isTrustedForCaller(g2, 's2', 'https://localhost:8443', 'sha256/RaceFP')).toBe(false);

    // 2) BrowserService.execute('new_page', ...)：allow_session 透传 sessionScope=true，并附着 [certTrust=session]
    anySvc.runNewPage = vi.fn(async (_sid: string, _args: Record<string, unknown>, _guard?: unknown, certSessionScope?: boolean) => {
      expect(certSessionScope).toBe(true);
      return { content: [{ type: 'text', text: 'created [certTrust=session]' }] };
    });
    const pNpOk = svc.execute('s2', 'new_page', { url: 'https://localhost:8443/np-ok', certificateFingerprint: 'sha256/NewPageFP' });
    await waitRequests(send, 3);
    svc.answerPermission(requests(send)[2]!.requestId, 'allow_session');
    const rNpOk = await pNpOk;
    expect(rNpOk.isError, toolText(rNpOk)).toBeUndefined();
    expect(toolText(rNpOk)).toContain('[certTrust=session]');

    // 3) 在途 new_page 证书审批期间 destroyGroup（clearGroup）：旧审批失效，不得调用 runNewPage 创建新页签或写入信任
    const pNpStale = svc.execute('s2', 'new_page', { url: 'https://localhost:8443/np-stale', certificateFingerprint: 'sha256/StaleFP' });
    await waitRequests(send, 4);
    trustStore.clearGroup(g2);
    svc.answerPermission(requests(send)[3]!.requestId, 'allow_session');
    const rNpStale = await pNpStale;
    expect(rNpStale.isError).toBe(true);
    expect(anySvc.runNewPage).toHaveBeenCalledTimes(1);
    expect(trustStore.isTrustedForCaller(g2, 's2', 'https://localhost:8443', 'sha256/StaleFP')).toBe(false);
  });

  it('YOLO 下 get_network(responseFilePath) 命中 A 域+目录授权后不得导出第三方 B 域响应正文', async () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-yolo-net-dir-')));
    const mixedNet = [
      { id: 'n-a', method: 'GET', url: 'https://a.example/api', type: 'XHR', status: 200, reqHeaders: {}, resHeaders: {}, ts: 10 },
      { id: 'n-b', method: 'GET', url: 'https://b.example/secret', type: 'Fetch', status: 200, reqHeaders: {}, resHeaders: {}, ts: 20 },
    ];
    const wbMock = {
      agentDebugSnapshot: vi.fn(async () => ({
        url: 'https://a.example/app',
        title: 'A',
        network: mixedNet,
        netErrors: [],
        console: [],
        consoleErrors: [],
      })),
      agentNetworkBodies: vi.fn(async (_s: string, _t: string, ids: string[]) =>
        new Map(ids.map((id) => [id, { body: `{"src":"${id}"}`, truncated: false }])),
      ),
    };
    const { svc, send } = harness({
      browserUse: {
        enabled: true,
        mode: 'builtin',
        warmStart: true,
        navWhitelist: ['a.example'],
        devtoolsWhitelist: [],
        agentTabs: true,
        devtoolsReadPolicy: 'ask',
      },
    });
    useRealRun(svc);
    const anySvc = svc as unknown as {
      builtinTabIdForPage: (s: string, r: unknown, p: FakePage) => Promise<string>;
      builtinWebBrowser: () => unknown;
    };
    anySvc.builtinTabIdForPage = async () => 'tab-1';
    anySvc.builtinWebBrowser = () => wbMock;
    const page1 = new FakePage('p-net-a', { url: 'https://a.example/app' });
    seedPage(svc, page1, 's1');
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo', root: ws })) as never);

    const outA = join(ws, 'a.json');
    const outB = join(ws, 'b.json');
    const pA = svc.execute('s1', 'get_network', { requestId: 'n-a', responseFilePath: outA });
    await waitRequests(send, 1);
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(['allow', 'allow_session', 'reject', 'allow_session_all']);
    svc.answerPermission(requests(send)[0]!.requestId, 'allow_session');
    const resA = await pA;
    expect(resA.isError).toBeUndefined();
    expect(existsSync(outA)).toBe(true);

    // 命中 A 域+目录会话记忆，但传入第三方 B 域 requestId：即使 YOLO 也必须拒绝导出且不创建 b.json
    const resB = await svc.execute('s1', 'get_network', { requestId: 'n-b', responseFilePath: outB });
    expect(resB.isError).toBe(true);
    expect(existsSync(outB)).toBe(false);
    expect(requests(send)).toHaveLength(1);
  });
});
