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



vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import {
  flushMobileSidechatPendingDeleted,
  handleMobileSidechatPromoteFailed,
  notifyMobileSidechatDeleted,
  resetMobileSidechatPromoteForTest,
  runMobileSidechatPromote,
  type MobileSidechatDeleteGuardRefs,
} from '../components/sideChatPromote';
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
        usage: { used: 1000, size: 10000 },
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
  const initialHash = window.location.hash;
  beforeEach(() => {
    resetMobileSidechatPromoteForTest();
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
    resetMobileSidechatPromoteForTest();
    window.history.replaceState(null, '', initialHash || '#');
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

  it('空分支与仅含 system 消息禁用转正按钮；错误 reason 正确提示；点击调 sidechat.promote 并切换 hash 路由', async () => {
    const { RpcError } = await import('../rpc/client');
    const runEmptyCase = async (
      id: string,
      items: Array<Record<string, unknown>>,
    ): Promise<void> => {
      seedSession(id);
      const base = callMock.getMockImplementation()!;
      callMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
          return Promise.resolve({ total: items.length, items });
        }
        return base(method, params as never);
      });
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      try {
        await act(async () => { root.render(<SessionPage sessionId={id} />); });
        await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
        await openSidechatViaMenu();
        await act(async () => { scQueue[0]!.resolve(branchMeta); });
        await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
        const btn = Array.from(document.querySelectorAll('button')).find(
          (b) => b.getAttribute('aria-label') === '转为正式对话',
        ) as HTMLButtonElement | undefined;
        expect(btn).toBeTruthy();
        expect(btn!.disabled).toBe(true);
      } finally {
        await act(async () => { root.unmount(); });
        document.body.innerHTML = '';
        scQueue.length = 0;
      }
    };

    await runEmptyCase('s-sc-empty', []);
    await runEmptyCase('s-sc-sysonly', [
      { id: 'sys-1', kind: 'system', turnId: -1, text: '仅提示', createdAt: now },
    ]);

    window.history.replaceState(null, '', '#session/s-sc-promote');
    seedSession('s-sc-promote');
    let promoteAttempt = 0;
    let resolveThird!: (v: unknown) => void;
    const baseImpl = callMock.getMockImplementation()!;
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({
          total: 2,
          items: [
            { id: 'u-1', kind: 'user', turnId: 1, text: '你好', createdAt: now },
            { id: 'a-1', kind: 'text', turnId: 1, text: '世界', streaming: false, createdAt: now + 1 },
          ],
        });
      }
      if (method === 'sidechat.promote') {
        promoteAttempt += 1;
        if (promoteAttempt === 1) {
          return Promise.reject(new RpcError(4009, 'busy', { reason: 'busy' }));
        }
        if (promoteAttempt === 2) {
          return Promise.reject(new RpcError(-32602, 'empty', { reason: 'empty-sidechat' }));
        }
        if (promoteAttempt === 3) {
          return Promise.reject(new RpcError(4009, 'conflict', { reason: 'conflict' }));
        }
        if (promoteAttempt === 4) {
          return Promise.reject(new RpcError(-32602, 'worktree failed'));
        }
        return new Promise((resolve) => { resolveThird = resolve; });
      }
      return baseImpl(method, params as never);
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-sc-promote" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      await openSidechatViaMenu();
      await act(async () => { scQueue[0]!.resolve(branchMeta); });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const readOnlyBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('只读分支'),
      ) as HTMLButtonElement | undefined;
      const promoteBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '转为正式对话',
      ) as HTMLButtonElement | undefined;
      const deleteBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '删除 Sidechat',
      ) as HTMLButtonElement | undefined;
      expect(readOnlyBtn).toBeTruthy();
      expect(promoteBtn).toBeTruthy();
      expect(deleteBtn).toBeTruthy();
      expect(promoteBtn!.disabled).toBe(false);
      // 顺序：只读胶囊 → 转正 → 删除
      expect(readOnlyBtn!.compareDocumentPosition(promoteBtn!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(promoteBtn!.compareDocumentPosition(deleteBtn!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      // busy / empty-sidechat / conflict / -32602 worktree 失败均映射正确提示，不互相误报
      await act(async () => { promoteBtn!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(useRemoteStore.getState().toast?.message).toBe('请等当前回复完成后再转正');
      await act(async () => { promoteBtn!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(useRemoteStore.getState().toast?.message).toBe('先发一条消息后再转正');
      await act(async () => { promoteBtn!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(useRemoteStore.getState().toast?.message).toBe('转正失败');
      await act(async () => { promoteBtn!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(useRemoteStore.getState().toast?.message).toBe('转正失败');

      // 第五次在途：验证 ModelEffortPicker / ContextRing / textarea / 返回 / 删除 / 附件 全部禁用，且已打开的模型 Sheet 自动关闭
      const modelBtnBefore = Array.from(document.querySelectorAll('button')).filter(
        (b) => (b.getAttribute('aria-label') ?? '').startsWith('模型:'),
      ).pop() as HTMLButtonElement;
      expect(modelBtnBefore).toBeTruthy();
      await act(async () => { modelBtnBefore.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(document.querySelectorAll('.sheet-card-fade-in').length).toBeGreaterThan(0);
      const backBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '返回',
      ) as HTMLButtonElement | undefined;
      expect(backBtn).toBeTruthy();

      await act(async () => { promoteBtn!.click(); });
      const modelBtnsInFlight = Array.from(document.querySelectorAll('button')).filter(
        (b) => (b.getAttribute('aria-label') ?? '').startsWith('模型:'),
      ) as HTMLButtonElement[];
      expect(modelBtnsInFlight.length).toBeGreaterThan(0);
      expect(modelBtnsInFlight[modelBtnsInFlight.length - 1]!.disabled).toBe(true);
      const contextBtn = Array.from(document.querySelectorAll('button')).filter(
        (b) => b.getAttribute('aria-label') === '上下文占用',
      ).pop() as HTMLButtonElement | undefined;
      expect(contextBtn).toBeTruthy();
      expect(contextBtn!.disabled).toBe(true);
      expect(backBtn!.disabled).toBe(true);
      expect(deleteBtn!.disabled).toBe(true);
      const scTextarea = Array.from(document.querySelectorAll('textarea')).find((ta) =>
        ta.placeholder.includes('在 Sidechat 里提问'),
      )!;
      expect(scTextarea.disabled).toBe(true);
      // 在途点击返回按钮不得关闭浮层
      await act(async () => { backBtn!.click(); });
      expect(hasOverlayComposer()).toBe(true);
      // 已打开的模型 Sheet 应已开始退场（不再有 pointer-events: auto 的活动卡片）
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(document.querySelectorAll('.sheet-card-fade-in').length).toBe(0);

      await act(async () => {
        resolveThird({
          sessionId: 'promoted-1',
          session: {
            id: 'promoted-1',
            parentId: 's-sc-promote',
            title: '⑂ 测试会话',
            engine: 'codex',
            status: 'idle',
            cwd: 'D:/proj',
            updatedAt: now + 2,
            createdAt: now + 2,
          },
        });
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 320)); });

      const promoteCalls = callMock.mock.calls.filter(([m]) => m === 'sidechat.promote');
      expect(promoteCalls.length).toBe(5);
      const opId0 = (promoteCalls[0]![1] as { opId?: string }).opId;
      expect(opId0).toBeTruthy();
      for (let i = 1; i < 5; i += 1) {
        expect((promoteCalls[i]![1] as { opId?: string }).opId).toBe(opId0);
      }
      expect(callMock.mock.calls.map(([m]) => m)).not.toContain('sidechat.close');
      expect(window.location.hash).toBe('#session/promoted-1');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('P1-1：移动端失败后内容未变复用 opId，内容变更轮换新 opId；重挂不丢在途去重', async () => {
    const baseMsgs = [
      { id: 'u-1', kind: 'user', turnId: 1, text: '你好', createdAt: now },
      { id: 'a-1', kind: 'text', turnId: 1, text: '世界', streaming: false, createdAt: now + 1 },
    ];
    let releaseFirst!: (v: unknown) => void;
    let callCount = 0;
    callMock.mockImplementation((method: string) => {
      if (method === 'sidechat.promote') {
        callCount += 1;
        if (callCount === 1 || callCount === 2) return Promise.reject(new Error('ETIMEDOUT'));
        if (callCount === 3) return new Promise((resolve) => { releaseFirst = resolve; });
        return Promise.resolve({ sessionId: 'p-final' });
      }
      return Promise.resolve({});
    });
    const makeDeps = (visibleMessages: typeof baseMsgs) => ({
      sessionId: 'sc-fp-mob',
      opGen: 1,
      closing: false,
      deleting: false,
      visibleMessages,
      promotingRef: { current: false },
      canPromote: true,
      isOpAlive: () => true,
      toast: vi.fn(),
      t: (k: 'sidechatPromoted' | 'sidechatPromoteBusyTip' | 'sidechatPromoteEmptyTip' | 'sidechatPromoteFailed') => k,
      requestClose: vi.fn(),
    });
    await runMobileSidechatPromote(makeDeps(baseMsgs));
    await runMobileSidechatPromote(makeDeps(baseMsgs));
    const pInflight = runMobileSidechatPromote(makeDeps([...baseMsgs, { id: 'u-2', kind: 'user', turnId: 2, text: '追问', createdAt: now + 2 }]));
    // 模拟浮层卸载重挂再点一次：module 级 inflight 去重不得重复发 RPC
    const pDup = runMobileSidechatPromote(makeDeps([...baseMsgs, { id: 'u-2', kind: 'user', turnId: 2, text: '追问', createdAt: now + 2 }]));
    expect(callMock.mock.calls.filter(([m]) => m === 'sidechat.promote').length).toBe(3);
    releaseFirst({ sessionId: 'p-3' });
    await Promise.all([pInflight, pDup]);
    const calls = callMock.mock.calls.filter(([m]) => m === 'sidechat.promote');
    const op0 = (calls[0]![1] as { opId: string }).opId;
    const op1 = (calls[1]![1] as { opId: string }).opId;
    const op2 = (calls[2]![1] as { opId: string }).opId;
    expect(op1).toBe(op0);
    expect(op2).not.toBe(op0);
  });

  it('Round-6 P1：转正在途收到桌面删除 4004 不锁死 notFoundHandledRef，失败收尾后统一提示已删除并关闭浮层', async () => {
    const { RpcError } = await import('../rpc/client');
    const eventListeners: Array<(method: string, params: unknown) => void> = [];
    const onEventSpy = vi.spyOn(client, 'onEvent').mockImplementation((cb) => {
      eventListeners.push(cb as (method: string, params: unknown) => void);
      return () => {
        const idx = eventListeners.indexOf(cb as (method: string, params: unknown) => void);
        if (idx >= 0) eventListeners.splice(idx, 1);
      };
    });
    let rejectPromote!: (e: unknown) => void;
    let deletedOnHost = false;
    window.history.replaceState(null, '', '#session/s-sc-del-race');
    seedSession('s-sc-del-race');
    const baseImpl = callMock.getMockImplementation()!;
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({
          total: 2,
          items: [
            { id: 'u-1', kind: 'user', turnId: 1, text: '你好', createdAt: now },
            { id: 'a-1', kind: 'text', turnId: 1, text: '世界', streaming: false, createdAt: now + 1 },
          ],
        });
      }
      if (method === 'session.getMeta' && deletedOnHost) {
        return Promise.reject(new RpcError(4004, 'not found'));
      }
      if (method === 'sidechat.promote') {
        return new Promise((_resolve, reject) => { rejectPromote = reject; });
      }
      return baseImpl(method, params as never);
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(<SessionPage sessionId="s-sc-del-race" />); });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      await openSidechatViaMenu();
      await act(async () => { scQueue[0]!.resolve(branchMeta); });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const promoteBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '转为正式对话',
      ) as HTMLButtonElement;
      expect(promoteBtn).toBeTruthy();
      await act(async () => { promoteBtn.click(); });

      const toastMessages: string[] = [];
      const unsubToast = useRemoteStore.subscribe((s, prev) => {
        if (s.toast && s.toast !== prev.toast) toastMessages.push(s.toast.message);
      });
      // 模拟桌面端在转正在途时删除分支并广播 listChanged -> pollMetaStatus 返回 4004
      deletedOnHost = true;
      await act(async () => {
        for (const cb of [...eventListeners]) cb('session.listChanged', {});
        await new Promise((r) => setTimeout(r, 30));
      });
      // 在途期不提前关闭浮层，也不提前弹出删除 toast
      expect(hasOverlayComposer()).toBe(true);
      expect(useRemoteStore.getState().toast).toBeNull();
      expect(toastMessages).toEqual([]);

      // promote 以非 4004 失败收尾：仍凭 pendingDeletedRef 统一提示一次「Sidechat 已删除」（而非「转正失败」）并关闭浮层
      await act(async () => {
        rejectPromote(new Error('network error'));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 320));
      });
      expect(toastMessages).toEqual(['Sidechat 已删除']);
      expect(useRemoteStore.getState().toast?.message).toBe('Sidechat 已删除');
      expect(hasOverlayComposer()).toBe(false);
      unsubToast();
    } finally {
      onEventSpy.mockRestore();
      await act(async () => { root.unmount(); });
    }
  });

  it('Round-7：parent-not-found 4004 不误判已删除关窗；重挂 flush 与成功清零分支覆盖', async () => {
    const { RpcError } = await import('../rpc/client');
    const makeRefs = () => {
      const toast = vi.fn();
      const close = vi.fn();
      const refs: MobileSidechatDeleteGuardRefs = {
        notFoundHandledRef: { current: false },
        pendingDeletedRef: { current: false },
        promotingRef: { current: true },
        closingRef: { current: false },
        toastRef: { current: toast },
        requestCloseRef: { current: close },
        deletedText: () => 'Sidechat 已删除',
      };
      return { refs, toast, close };
    };

    // 1) parent-not-found（含 reason 或 parentId）不得误报已删除/强关
    const parentGone = makeRefs();
    expect(
      handleMobileSidechatPromoteFailed(
        parentGone.refs,
        new RpcError(4004, 'parent gone', { sessionId: 'br-1', parentId: 'host-1', reason: 'parent-not-found' }),
      ),
    ).toBe(false);
    expect(parentGone.toast).not.toHaveBeenCalled();
    expect(parentGone.close).not.toHaveBeenCalled();

    // 2) 分支自身 4004 触发删除提示 + force=true 关窗
    const selfGone = makeRefs();
    expect(
      handleMobileSidechatPromoteFailed(selfGone.refs, new RpcError(4004, 'not found', { sessionId: 'br-1' })),
    ).toBe(true);
    expect(selfGone.toast).toHaveBeenCalledTimes(1);
    expect(selfGone.close).toHaveBeenCalledWith(true);

    // 3) 重挂后 promoting true -> false：flush 收敛 pendingDeletedRef
    const remount = makeRefs();
    notifyMobileSidechatDeleted(remount.refs);
    expect(remount.toast).not.toHaveBeenCalled();
    flushMobileSidechatPendingDeleted(remount.refs, true);
    expect(remount.toast).not.toHaveBeenCalled();
    remount.refs.promotingRef.current = false;
    flushMobileSidechatPendingDeleted(remount.refs, false);
    expect(remount.toast).toHaveBeenCalledTimes(1);
    expect(remount.close).toHaveBeenCalledWith(true);
    // 再次 flush 不重复提示
    flushMobileSidechatPendingDeleted(remount.refs, false);
    expect(remount.toast).toHaveBeenCalledTimes(1);

    // 4) 成功路径清零 pendingDeletedRef 后 flush 不误弹删除提示
    const succeeded = makeRefs();
    notifyMobileSidechatDeleted(succeeded.refs);
    succeeded.refs.pendingDeletedRef.current = false;
    succeeded.refs.promotingRef.current = false;
    flushMobileSidechatPendingDeleted(succeeded.refs, false);
    expect(succeeded.toast).not.toHaveBeenCalled();
    expect(succeeded.close).not.toHaveBeenCalled();
  });
});
