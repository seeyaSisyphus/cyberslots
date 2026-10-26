/**
 * BrowserService 日常浏览器模式单测：宿主按 settings.browserUseMode 切换、
 * 只认领空白页（不抢用户正在用的标签）、select_page 接续用户标签、回收时不
 * 关闭用户原有页面（本会话新建的标签才关）。electron / playwright-core /
 * hostFactory / logger 全部 mock，page 层用共享替身（__fixtures__/fakePage.ts）。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-browser-everyday-test-')) },
}));

vi.mock('playwright-core', () => ({ chromium: { connectOverCDP: vi.fn() } }));

const hostStop = vi.fn();
vi.mock('./hostFactory', () => ({
  createBrowserHost: vi.fn(() => ({
    mode: 'everyday',
    running: true,
    setExitHook: vi.fn(),
    ensure: async () => 0,
    stop: hostStop,
  })),
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { BrowserService } from './BrowserService';
// 共享 Page 替身（契约 204）：原手抄 FakePage 已收敛到 __fixtures__/fakePage.ts。
import { FakePage } from './__fixtures__/fakePage';

type Send = ReturnType<typeof vi.fn>;

interface ToolResultWire {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

interface Harness {
  svc: BrowserService;
  send: Send;
  pages: FakePage[];
  newPage: Send;
}

function harness(initial: FakePage[] = []): Harness {
  const store = { get: () => ({ browserUse: { enabled: true, mode: 'everyday', warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'ask' }, claudeMcpConfig: '' }) };
  const svc = new BrowserService(store as never);
  (svc as unknown as { status: string }).status = 'running';
  const pages = [...initial];
  const newPage = vi.fn(async () => {
    const p = new FakePage(`P${pages.length + 1}`);
    pages.push(p);
    return p;
  });
  const ctx = { pages: () => pages.filter((p) => !p.closed), newPage };
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
    isConnected: () => true,
    contexts: () => [ctx],
    close: async () => {},
  };
  const send = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);
  svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
  return { svc, send, pages, newPage };
}

function textOf(result: ToolResultWire): string {
  const c = result.content[0];
  return c && c.type === 'text' ? c.text : '';
}

describe('日常浏览器模式（browserUseMode=everyday）', () => {
  it('getState 携带 everyday 模式（面板提示用）', () => {
    const { svc } = harness();
    expect(svc.getState().mode).toBe('everyday');
  });

  it('只认领空白页：用户正在用的标签绝不被抢，回收时认领的空白页也不关', async () => {
    const userTab = new FakePage('user', { url: 'https://u.example/' });
    const blankTab = new FakePage('blank');
    const { svc, newPage } = harness([userTab, blankTab]);

    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    // 复用了空白页而非新开；用户标签未被导航
    expect(newPage).not.toHaveBeenCalled();
    expect(blankTab.gotoCalls).toEqual(['https://a.example/']);
    expect(userTab.gotoCalls).toEqual([]);

    await svc.releaseSession('s1');
    // 认领的既有空白页不是本会话资源：回收不关；用户标签更不关
    expect(blankTab.closed).toBe(false);
    expect(userTab.closed).toBe(false);
  });

  it('只有用户非空白标签时直接新开（绝不抢），新开的标签回收时关闭', async () => {
    const userTab = new FakePage('user', { url: 'https://u.example/' });
    const { svc, pages, newPage } = harness([userTab]);

    await svc.execute('s1', 'navigate_page', { url: 'https://b.example/' });
    expect(newPage).toHaveBeenCalledTimes(1);
    const agentTab = pages.find((p) => p !== userTab)!;
    expect(agentTab.gotoCalls).toEqual(['https://b.example/']);

    await svc.releaseSession('s1');
    expect(agentTab.closed).toBe(true); // 本会话新建 → 回收关闭
    expect(userTab.closed).toBe(false); // 用户原有 → 绝不关
  });

  it('select_page 接续用户标签：切换后回收不关用户页，会话自建页先关闭', async () => {
    const userTab = new FakePage('user', { url: 'https://u.example/' });
    const { svc, pages, newPage } = harness([userTab]);

    await svc.execute('s1', 'navigate_page', { url: 'https://b.example/' });
    const agentTab = pages.find((p) => p !== userTab)!;

    type Listed = { pageId: string; url: string; active: boolean; owner: string };
    const listed = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
    const userPageId = listed.find((e) => e.url === 'https://u.example/')!.pageId;
    expect(listed.find((e) => e.owner === 'self')).toBeTruthy();
    expect(listed.find((e) => e.url === 'https://u.example/')).toMatchObject({ owner: 'unclaimed' });

    // 非法/不存在参数给可行动文案（index 已移除）
    const bad1 = await svc.execute('s1', 'select_page', {});
    expect(bad1.isError).toBe(true);
    expect(textOf(bad1)).toContain('pageId');
    const bad2 = await svc.execute('s1', 'select_page', { pageId: 'p-missing-0' });
    expect(bad2.isError).toBe(true);
    expect(textOf(bad2)).toContain('不可用');

    // 按 pageId 切换到用户标签
    const ok = await svc.execute('s1', 'select_page', { pageId: userPageId });
    expect(ok.isError).toBeUndefined();
    expect(textOf(ok)).toContain('user-title');
    expect(agentTab.closed).toBe(true); // 会话自建标签在切换时关闭
    expect(newPage).toHaveBeenCalledTimes(1);

    // 后续工具作用在用户标签上
    const snap = textOf(await svc.execute('s1', 'list_pages', {}));
    expect(snap).toContain('https://u.example/');
    expect(snap).toContain('"active": true');

    await svc.releaseSession('s1');
    expect(userTab.closed).toBe(false); // 接管的用户标签回收不关
  });

  it('everyday close_page：接管的用户标签拒绝关闭，本会话自建页可关', async () => {
    const userTab = new FakePage('user', { url: 'https://u.example/' });
    const { svc, pages } = harness([userTab]);

    await svc.execute('s1', 'navigate_page', { url: 'https://b.example/' });
    type Listed = { pageId: string; url: string; owned: boolean; owner: string };
    const first = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
    const userPageId = first.find((e) => e.url === 'https://u.example/')!.pageId;

    // 认领用户页 → 自建页在切换时关闭；再 new_page 得到一个自建页（用户页不关）。
    const sel = await svc.execute('s1', 'select_page', { pageId: userPageId });
    expect(sel.isError).toBeUndefined();
    const beforeNew = new Set(pages);
    const created = await svc.execute('s1', 'new_page', { url: 'https://c.example/' });
    expect(created.isError).toBeUndefined();
    // 必须取**本次 new_page 新增的页**：旧实现取 pages.find(p => p !== userTab)
    // 会拿到 select_page 时已关闭的旧自建页，close 断言恒真（假绿）。
    const agentTab = pages.find((p) => !beforeNew.has(p));
    expect(agentTab).toBeDefined();

    const listed = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
    const agentPageId = listed.find((e) => e.owned)!.pageId;
    expect(listed.find((e) => e.pageId === userPageId)).toMatchObject({ owned: false });

    // 用户原有标签：即使已被本会话认领，也不允许 agent 关闭。
    const denied = await svc.execute('s1', 'close_page', { pageId: userPageId });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain('用户原有标签页受保护');
    expect(userTab.closed).toBe(false);

    const closed = await svc.execute('s1', 'close_page', { pageId: agentPageId });
    expect(closed.isError).toBeUndefined();
    expect(agentTab!.closed).toBe(true);
  });
});
