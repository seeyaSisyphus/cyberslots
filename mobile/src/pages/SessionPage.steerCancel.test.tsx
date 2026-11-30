/**
 * @vitest-environment jsdom
 *
 * 移动端「引导中可撤回」：steering 行在能力位 steerCancel=true 且引擎已受理
 * （steerAcked !== false）时显示撤回按钮；撤回成功只清 steering、队列项保留原位
 * （不回填输入框）；consumed / unsupported 如实提示。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

const { callSpy } = vi.hoisted(() => ({ callSpy: vi.fn() }));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), { call: callSpy }),
);

import SessionPage from './SessionPage';
import { useRemoteStore, type QueuedMessage } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { RpcError } from '../rpc/client';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';

const SID = 'sess-steer-cancel';
const QID = 'q-cancel-1';

const BASE_RUNTIME = {
  models: { current: 'claude-sonnet-5-5', available: ['claude-sonnet-5-5'] },
  modes: { current: 'default', available: ['default'], planMode: false },
  capabilities: { goal: true, steer: true, fork: true, compact: true, steerCancel: true },
};

function runtimeWith(steerCancel: boolean): SessionRuntimeView {
  return {
    ...BASE_RUNTIME,
    capabilities: { ...BASE_RUNTIME.capabilities, steerCancel },
  } as unknown as SessionRuntimeView;
}

function seed(opts: { steering?: boolean; steerAcked?: boolean; steerCancel?: boolean; synced?: boolean } = {}): void {
  const steerCancel = opts.steerCancel ?? true;
  useRemoteStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'claude',
        title: '撤回引导测试',
        status: 'running',
        updatedAt: Date.now(),
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    dispatching: {},
    toast: null,
    queues: {
      [SID]: [
        {
          id: QID,
          text: '并行pull',
          steering: opts.steering ?? true,
          steerAcked: opts.steerAcked,
          createdAt: Date.now(),
          synced: opts.synced ?? true,
        } as QueuedMessage,
      ],
    },
    drafts: {},
    runtimeBySession: { [SID]: runtimeWith(steerCancel) },
  });
}

function mockCalls(result: 'cancelled' | 'consumed' | 'unsupported' | 'unknown', steerCancel = true): void {
  const runtime = runtimeWith(steerCancel);
  callSpy.mockImplementation(async (method: string) => {
    if (method === 'session.getMessages' || method === 'session.getMessagesTail') return { total: 0, items: [] };
    if (method === 'session.getRuntime') return runtime;
    if (method === 'session.getQueued') {
      return { sessionId: SID, items: useRemoteStore.getState().queues[SID] ?? [] };
    }
    if (method === 'session.cancelSteer') return { ok: true, result };
    return {};
  });
}

const findButton = (label: string): HTMLButtonElement | undefined =>
  Array.from(document.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === label) as
    | HTMLButtonElement
    | undefined;

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
};

describe('SessionPage · 引导中可撤回 steer', () => {
  let host: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    callSpy.mockReset();
    mockCalls('cancelled');
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    host.remove();
  });

  async function renderPage(onRender?: React.ProfilerProps['onRender']): Promise<void> {
    root = createRoot(host);
    await act(async () => {
      root!.render(
        onRender ? (
          <React.Profiler id="steer-test" onRender={onRender}>
            <SessionPage sessionId={SID} />
          </React.Profiler>
        ) : (
          <SessionPage sessionId={SID} />
        ),
      );
    });
    await flush();
  }

  it('引导中的行显示撤回按钮；撤回成功只清 steering、队列项保留原位', async () => {
    seed({ synced: true, steerAcked: true });
    await renderPage();

    const cancelBtn = findButton('撤回引导');
    expect(cancelBtn, '引导中且能力位为 true 时应显示撤回按钮').toBeTruthy();
    expect(findButton('编辑'), '引导中隐藏编辑').toBeUndefined();
    expect(findButton('删除'), '引导中隐藏删除').toBeUndefined();

    await act(async () => {
      cancelBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const called = callSpy.mock.calls.some(([method, raw]) => {
      const params = raw as { sessionId?: string; messageId?: string } | undefined;
      return method === 'session.cancelSteer' && params?.sessionId === SID && params?.messageId === QID;
    });
    expect(called, '应调用 session.cancelSteer 且携带队列项 id').toBe(true);

    const queue = useRemoteStore.getState().queues[SID] ?? [];
    const item = queue.find((q) => q.id === QID);
    expect(item, '撤回成功后队列项必须保留在原位').toBeTruthy();
    expect(queue[0]?.id, '撤回不改变队列位置').toBe(QID);
    expect(item!.steering, '撤回成功只清 steering 标记').toBe(false);
    expect(findButton('撤回引导')).toBeUndefined();
    expect(findButton('引导'), '撤回成功后恢复普通排队行的引导按钮').toBeTruthy();
    expect(findButton('编辑'), '撤回成功后恢复编辑').toBeTruthy();
    expect(findButton('删除'), '撤回成功后恢复删除').toBeTruthy();
  });

  it('steerAcked=false（引擎尚未受理）：只显示 spinner，不显示撤回按钮', async () => {
    seed({ synced: true, steerAcked: false });
    await renderPage();

    expect(findButton('撤回引导'), '受理前不得出现 X').toBeUndefined();
    expect(findButton('引导中'), '受理前显示 spinner').toBeTruthy();
  });

  it('capabilities.steerCancel=false：不显示撤回按钮', async () => {
    seed({ synced: true, steerAcked: true, steerCancel: false });
    mockCalls('cancelled', false);
    await renderPage();

    expect(findButton('撤回引导')).toBeUndefined();
    expect(findButton('引导')?.disabled, '不支持撤回时引导按钮保持禁用').toBe(true);
  });

  it('consumed：保持 steering，并如实提示已进入当前回合', async () => {
    seed({ synced: true, steerAcked: true });
    mockCalls('consumed');
    await renderPage();

    const cancelBtn = findButton('撤回引导');
    expect(cancelBtn).toBeTruthy();
    await act(async () => {
      cancelBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const item = useRemoteStore.getState().queues[SID]?.find((q) => q.id === QID);
    expect(item!.steering, 'consumed 时必须保持 steering，等 user.echo 收口').toBe(true);
    expect(useRemoteStore.getState().toast?.message).toBe('已进入当前回合，无法撤回');
  });

  it('unsupported：保持 steering 并如实提示', async () => {
    seed({ synced: true, steerAcked: true });
    mockCalls('unsupported');
    await renderPage();

    const cancelBtn = findButton('撤回引导');
    expect(cancelBtn).toBeTruthy();
    await act(async () => {
      cancelBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const item = useRemoteStore.getState().queues[SID]?.find((q) => q.id === QID);
    expect(item!.steering, 'unsupported 时不得静默删除或清标记').toBe(true);
    expect(useRemoteStore.getState().toast?.message).toBe('当前引擎不支持撤回引导');
  });

  it('服务端 pending：保留未决态，不谎报失败也不冒设 steerAcked', async () => {
    seed({ synced: true, steering: false, steerAcked: false });
    const base = callSpy.getMockImplementation()!;
    callSpy.mockImplementation((method: string, ...args: unknown[]) => {
      if (method === 'session.steerQueued') return Promise.resolve({ ok: true, pending: true });
      return base(method, ...args);
    });
    await renderPage();

    await act(async () => {
      findButton('引导')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const item = useRemoteStore.getState().queues[SID]?.find((q) => q.id === QID);
    expect(item).toMatchObject({ steering: true, steerAcked: false });
    expect(useRemoteStore.getState().toast?.message).toBe('已请求引导');
    expect(callSpy.mock.calls.filter(([method]) => method === 'session.steerQueued')).toHaveLength(1);
  });

  it('RPC 自身 timeout：同样按未决对账，不清 steering、不报引导失败', async () => {
    seed({ synced: true, steering: false, steerAcked: false });
    const base = callSpy.getMockImplementation()!;
    callSpy.mockImplementation((method: string, ...args: unknown[]) => {
      if (method === 'session.steerQueued') return Promise.reject(new RpcError(-32000, 'timeout'));
      return base(method, ...args);
    });
    await renderPage();

    await act(async () => {
      findButton('引导')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const item = useRemoteStore.getState().queues[SID]?.find((q) => q.id === QID);
    expect(item).toMatchObject({ steering: true, steerAcked: false });
    expect(useRemoteStore.getState().toast?.message).toBe('已请求引导');
    expect(useRemoteStore.getState().toast?.message).not.toBe('引导失败，请重试');
  });

  it('空闲 sent 窗口：快照未回前不设 steerAcked，快照消费后队列才移除', async () => {
    seed({ synced: true, steering: false, steerAcked: false });
    const base = callSpy.getMockImplementation()!;
    let holdSnapshot = false;
    let releaseSnapshot!: () => void;
    callSpy.mockImplementation((method: string, ...args: unknown[]) => {
      if (method === 'session.steerQueued') return Promise.resolve({ ok: true });
      if (method === 'session.getQueued' && holdSnapshot) {
        return new Promise<{ sessionId: string; items: never[] }>((resolve) => {
          releaseSnapshot = () => resolve({ sessionId: SID, items: [] });
        });
      }
      return base(method, ...args);
    });
    await renderPage();

    holdSnapshot = true;
    await act(async () => {
      findButton('引导')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const item = useRemoteStore.getState().queues[SID]?.find((q) => q.id === QID);
    expect(item, '快照未回前队列仍保留').toMatchObject({ steering: true, steerAcked: false });
    releaseSnapshot();
    await flush();
    expect(useRemoteStore.getState().queues[SID] ?? []).toHaveLength(0);
  });

  it('快照补泡触发钉底时，不覆盖滚动事件刚判定的离底态', async () => {
    seed({ synced: true, steering: false, steerAcked: false });
    const base = callSpy.getMockImplementation()!;
    let steered = false;
    callSpy.mockImplementation((method: string, ...args: unknown[]) => {
      if (method === 'session.steerQueued') {
        steered = true;
        return Promise.resolve({ ok: true });
      }
      if (method === 'session.getQueued' && steered) return Promise.resolve({ sessionId: SID, items: [] });
      return base(method, ...args);
    });
    let commits = 0;
    await renderPage(() => {
      commits += 1;
    });

    const scroller = host.querySelector('.session-scroll') as HTMLElement;
    expect(scroller).toBeTruthy();
    let scrollTop = 1340;
    let pinWrites = 0;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 600 });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: () => {
        pinWrites += 1;
        scrollTop = 1340;
        scroller.dispatchEvent(new Event('scroll'));
      },
    });

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(findButton('回到底部'), '前置条件：真实滚动事件必须先把页面判为离底').toBeTruthy();

    await act(async () => {
      findButton('引导')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    commits = 0;
    await act(async () => {
      useRemoteStore.setState({ streamBySession: { [SID]: { turnId: 1, text: 'steer 后新到的正文', ended: true } } });
    });

    expect(host.textContent).toContain('steer 后新到的正文');
    expect(pinWrites, '前置条件：流式更新必须真实触发钉底写入').toBeGreaterThan(0);
    expect(commits, '正文上屏与滴漏对齐外，不得再叠加 atBottom 往返提交').toBe(2);
    expect(findButton('回到底部'), '滚动事件已判离底后，钉底 effect 不得再无条件写回 true').toBeTruthy();
  });

  it('中断后旧回合 ended 流式正文尚未清掉时再发新消息，旧流式正文不得排在新提问气泡下面', async () => {
    seed({ steering: false, steerAcked: false });
    useRemoteStore.setState({
      sessions: [
        {
          id: SID,
          engine: 'antigravity',
          title: '中断重发时序测试',
          status: 'idle',
          updatedAt: Date.now(),
        } as unknown as SessionSummary,
      ],
      queues: { [SID]: [] },
      streamBySession: { [SID]: { turnId: 1, text: '被打断前流式正文', ended: true } },
    });
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return {
          total: 1,
          items: [{ kind: 'user', id: 'u-old', turnId: 1, text: '旧问题', createdAt: 1000 }],
        };
      }
      if (method === 'session.getRuntime') return BASE_RUNTIME;
      if (method === 'session.getQueued') return { sessionId: SID, items: [] };
      if (method === 'session.send') {
        return { accepted: true, messageId: 'm-new' };
      }
      return {};
    });
    await renderPage();

    const textarea = host.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, '中断后的新问题');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      findButton('发送')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const fullText = host.textContent ?? '';
    const staleIdx = fullText.indexOf('被打断前流式正文');
    const newIdx = fullText.indexOf('中断后的新问题');
    expect(staleIdx).toBeGreaterThan(-1);
    expect(newIdx).toBeGreaterThan(-1);
    expect(staleIdx, '旧流式正文必须位于新提问之前，绝不能插到新提问下方').toBeLessThan(newIdx);
  });

  it('中断后 stream.ended=false 但 base 已有旧回合提问时再发新消息，旧流式仍排在新提问之前', async () => {
    seed({ steering: false, steerAcked: false });
    useRemoteStore.setState({
      sessions: [
        {
          id: SID,
          engine: 'antigravity',
          title: '未闭合旧流式重发测试',
          status: 'idle',
          updatedAt: Date.now(),
        } as unknown as SessionSummary,
      ],
      queues: { [SID]: [] },
      streamBySession: { [SID]: { turnId: 1, text: '旧回合未标ended的流式', ended: false } },
    });
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return {
          total: 1,
          items: [{ kind: 'user', id: 'u-1', turnId: 1, text: '旧提问', createdAt: 1000 }],
        };
      }
      if (method === 'session.getRuntime') return BASE_RUNTIME;
      if (method === 'session.getQueued') return { sessionId: SID, items: [] };
      if (method === 'session.send') return { accepted: true, messageId: 'm-next' };
      return {};
    });
    await renderPage();

    const textarea = host.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, '紧接发送的新问题');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      findButton('发送')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const fullText = host.textContent ?? '';
    expect(fullText.indexOf('旧回合未标ended的流式')).toBeLessThan(fullText.indexOf('紧接发送的新问题'));
  });

  it('正常回合极速结束而 base 尚无新回合消息时，提问仍排在流式回答上方', async () => {
    seed({ steering: false, steerAcked: false });
    useRemoteStore.setState({
      sessions: [
        {
          id: SID,
          engine: 'kimi',
          title: '快回排布测试',
          status: 'idle',
          updatedAt: Date.now(),
        } as unknown as SessionSummary,
      ],
      queues: { [SID]: [] },
      streamBySession: {},
    });
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return {
          total: 2,
          items: [
            { kind: 'user', id: 'u-1', turnId: 1, text: '第一问', createdAt: 1000 },
            { kind: 'turn_end', id: 'te-1', turnId: 1, createdAt: 1100 },
          ],
        };
      }
      if (method === 'session.getRuntime') return BASE_RUNTIME;
      if (method === 'session.getQueued') return { sessionId: SID, items: [] };
      if (method === 'session.send') {
        useRemoteStore.setState({ streamBySession: { [SID]: { turnId: 2, text: '极速回答2', ended: true } } });
        return { accepted: true, messageId: 'm-fast-2' };
      }
      return {};
    });
    await renderPage();

    const textarea = host.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, '第二问快速发送');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      findButton('发送')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const fullText = host.textContent ?? '';
    const qIdx = fullText.indexOf('第二问快速发送');
    const aIdx = fullText.indexOf('极速回答2');
    expect(qIdx).toBeGreaterThan(-1);
    expect(aIdx).toBeGreaterThan(-1);
    expect(qIdx, '新回合乐观提问必须仍在快回流式回答之前').toBeLessThan(aIdx);
  });

  it('P0-2 非 synced 本机队列 steer 受理后留队不画假气泡，收到 session.steerCancelled 原位复位', async () => {
    const { applyRemoteStoreEvent } = await import('../store/remoteStoreEvents');
    seed({ synced: false, steering: false, steerAcked: false });
    const base = callSpy.getMockImplementation()!;
    callSpy.mockImplementation((method: string, ...args: unknown[]) => {
      if (method === 'session.getQueued') {
        return Promise.resolve({ sessionId: SID, items: [] });
      }
      if (method === 'session.steerQueued') {
        return Promise.resolve({ ok: true, steered: true, outcome: 'steered' });
      }
      return base(method, ...args);
    });
    await renderPage();

    await act(async () => {
      findButton('引导')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    // 受理后必须原位留在队列，且消息流中不得出现假桥接气泡
    const afterAccept = useRemoteStore.getState().queues[SID]?.find((q) => q.id === QID);
    expect(afterAccept).toMatchObject({ id: QID, synced: false, steering: true, steerAcked: true });
    expect(useRemoteStore.getState().toast?.message).toBe('已请求引导');
    const messageArea = host.querySelector('.session-scroll');
    expect(messageArea?.textContent ?? '').not.toContain('并行pull');

    // 停止回合后主机推送 session.steerCancelled → 本机项清 steering、原位保留、仍无假气泡
    await act(async () => {
      applyRemoteStoreEvent(
        'session.steerCancelled',
        { sessionId: SID, messageId: QID, reason: 'engine' },
        useRemoteStore.setState,
        useRemoteStore.getState,
        {
          call: callSpy as unknown as <T = unknown>(method: string) => Promise<T>,
          scheduleListRefresh: () => undefined,
          scheduleDigestRefresh: () => undefined,
          isSessionBuried: () => false,
          foldRuntimePush: () => undefined,
          foldUsagePush: () => undefined,
          clearCtxOverflow: () => undefined,
        },
      );
    });
    await flush();

    const afterCancel = useRemoteStore.getState().queues[SID]?.find((q) => q.id === QID);
    expect(afterCancel).toMatchObject({ id: QID, synced: false, steering: false, steerAcked: false });
    expect(messageArea?.textContent ?? '').not.toContain('并行pull');
  });

  it('P0-2 停止扣留 outcome=held（非 synced 与 synced）不移队首且提示原位保留', async () => {
    useRemoteStore.setState({
      sessions: [
        {
          id: SID,
          engine: 'omp',
          title: '停止扣留测试',
          status: 'running',
          updatedAt: Date.now(),
        } as unknown as SessionSummary,
      ],
      connState: 'ready',
      sessionsLoaded: true,
      crons: [],
      races: [],
      dispatching: {},
      toast: null,
      queues: {
        [SID]: [
          { id: 'q-first', text: '第一条', createdAt: 1000, synced: false } as QueuedMessage,
          { id: QID, text: '第二条引导', createdAt: 2000, synced: false } as QueuedMessage,
        ],
      },
      drafts: {},
      runtimeBySession: { [SID]: runtimeWith(false) },
    });
    const base = callSpy.getMockImplementation()!;
    callSpy.mockImplementation((method: string, ...args: unknown[]) => {
      if (method === 'session.steerQueued') {
        return Promise.resolve({ ok: true, steered: false, outcome: 'held' });
      }
      return base(method, ...args);
    });
    await renderPage();

    const steerBtns = Array.from(document.querySelectorAll('button')).filter(
      (b) => b.getAttribute('aria-label') === '引导',
    );
    expect(steerBtns.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      steerBtns[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    // 顺序必须维持 ['q-first', QID]（不跳队首），steering 复位，提示原位保留
    expect((useRemoteStore.getState().queues[SID] ?? []).map((q) => q.id)).toEqual(['q-first', QID]);
    expect(useRemoteStore.getState().queues[SID]?.[1]).toMatchObject({ steering: false, steerAcked: false });
    expect(useRemoteStore.getState().toast?.message).toBe('对话已停止，消息已保留在队列原位');
  });
});
