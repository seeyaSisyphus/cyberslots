/**
 * @vitest-environment jsdom
 *
 * 手机端分支对话乐观打开回归（A 方案）：
 *  - 点击标题菜单「Sidechat」→ 覆盖层立即挂载（层内 BrandHero loading 占位），
 *    而非菜单消失后等 sidechat.open 返回才突然弹出；
 *  - sidechat.open 成功 → 占位态原地填充为内容态（composer + 删除钮）；
 *  - 失败 → 覆盖层保持挂载不弹回对话页，层内错误卡 + 重试；重试成功进入内容态。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  const impl = (): Promise<Record<string, never>> => Promise.resolve({});
  class RpcClientMock {
    call = vi.fn(impl);
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;

/** sidechat.open 受控 deferred 队列：每次调用入队一个，测试手动 resolve/reject。 */
type ScDeferred = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
const scQueue: ScDeferred[] = [];

const branchMeta = {
  id: 'br-1',
  title: '测试会话',
  engine: 'codex',
  status: 'idle',
  cwd: 'D:/proj',
  modelId: 'gpt-5',
  createdAt: now,
  updatedAt: now,
  forkSeedCount: 0,
};

function seedSession(id: string): void {
  useRemoteStore.setState({
    sessions: [
      { id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
    ],
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({ id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', modelId: 'gpt-5', createdAt: now, updatedAt: now });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      });
    }
    if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
      return Promise.resolve({ total: 0, items: [] });
    }
    if (method === 'sidechat.open') {
      return new Promise<unknown>((resolve, reject) => {
        scQueue.push({ resolve, reject });
      });
    }
    return Promise.resolve({});
  });
}

/** 点击标题按钮打开菜单，再点击「Sidechat」菜单项（乐观挂载入口）。 */
async function openSidechatViaMenu(): Promise<void> {
  const titleBtn = Array.from(document.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === '对话操作',
  )!;
  expect(titleBtn).toBeTruthy();
  await act(async () => { titleBtn.click(); });
  const scBtn = Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent === '🌿Sidechat',
  );
  expect(scBtn).toBeTruthy();
  await act(async () => { scBtn!.click(); });
}

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll('button')).find((b) => b.textContent === text);
}

function hasOverlayComposer(): boolean {
  return Array.from(document.querySelectorAll('textarea')).some((ta) =>
    ta.placeholder.includes('在 Sidechat 里提问'),
  );
}

describe('SessionPage 分支对话乐观打开', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [],
      digests: {},
      approvals: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      dispatching: {},
      runtimeBySession: {},
    });
    callMock.mockClear();
    scQueue.length = 0;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('点击「Sidechat」→ 覆盖层立即挂载层内 loading → RPC 返回后原地填充内容态', async () => {
    seedSession('s-sc-open');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-sc-open" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      await openSidechatViaMenu();

      // 乐观挂载：RPC 未决，覆盖层已在 DOM（loading 占位），无删除钮、无 composer
      expect(document.body.textContent).toContain('正在打开 Sidechat…');
      expect(
        Array.from(document.querySelectorAll('button')).some((b) => b.getAttribute('aria-label') === '删除 Sidechat'),
      ).toBe(false);
      expect(hasOverlayComposer()).toBe(false);
      expect(scQueue.length).toBe(1);

      // sidechat.open 返回 → 占位态原地填充为内容态
      await act(async () => { scQueue[0]!.resolve(branchMeta); });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      expect(document.body.textContent).not.toContain('正在打开 Sidechat…');
      expect(
        Array.from(document.querySelectorAll('button')).some((b) => b.getAttribute('aria-label') === '删除 Sidechat'),
      ).toBe(true);
      expect(hasOverlayComposer()).toBe(true);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('sidechat.open 失败 → 覆盖层保持挂载层内错误卡 → 重试成功进入内容态', async () => {
    seedSession('s-sc-fail');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-sc-fail" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      await openSidechatViaMenu();

      // 失败：覆盖层不弹回对话页，层内错误卡（含重试）
      await act(async () => { scQueue[0]!.reject(new Error('boom')); });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      expect(document.body.textContent).toContain('打开 Sidechat 失败');
      expect(document.body.textContent).not.toContain('正在打开 Sidechat…');
      const retryBtn = findButtonByText('重试');
      expect(retryBtn).toBeTruthy();

      // 重试：重新进入 loading，第二次 RPC 成功 → 内容态
      await act(async () => { retryBtn!.click(); });
      expect(document.body.textContent).toContain('正在打开 Sidechat…');
      expect(scQueue.length).toBe(2);
      await act(async () => { scQueue[1]!.resolve(branchMeta); });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      expect(document.body.textContent).not.toContain('打开 Sidechat 失败');
      expect(hasOverlayComposer()).toBe(true);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
