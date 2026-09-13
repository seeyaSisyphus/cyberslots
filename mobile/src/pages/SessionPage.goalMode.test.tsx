/**
 * @vitest-environment jsdom
 *
 * 手机端 Goal 模式回归：
 *  1. ＋ 菜单开启目标模式后，加号右侧浮出金色 Goal 图标（同 Plan 模式），
 *     发送钮同步变形为 Target；
 *  2. 引擎真实 goal 状态（session.runtime 投影）在输入框上方渲染状态横条，
 *     plan 模式激活时隐藏（二者互斥，桌面 GoalBar 同语义）。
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
import type { SessionRuntimeView } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;

function seedSession(id: string, runtime?: Partial<SessionRuntimeView>): void {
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
        capabilities: { goal: true, steer: true, fork: true, compact: true },
        ...runtime,
      });
    }
    if (method === 'session.getMessagesTail') {
      return Promise.resolve({ total: 0, items: [] });
    }
    if (method === 'session.getMessages') {
      return Promise.resolve({ total: 0, items: [] });
    }
    return Promise.resolve({});
  });
}

async function mountSession(id: string): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<SessionPage sessionId={id} />);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  return host;
}

describe('SessionPage · Goal 模式', () => {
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
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('＋ 菜单开启目标模式：加号右侧浮出 Goal 图标，发送钮变形为 Target', async () => {
    seedSession('s-goal-icon');
    await mountSession('s-goal-icon');

    // 开启前：没有任何「目标模式」图标钮（发送钮 aria 为「发送」）。
    expect(
      Array.from(document.querySelectorAll('button')).filter((b) => b.getAttribute('aria-label') === '目标模式'),
    ).toHaveLength(0);

    const moreButton = Array.from(document.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === '会话选项',
    )!;
    await act(async () => { moreButton.click(); });

    const goalLabel = Array.from(document.querySelectorAll('span')).find((s) => s.textContent === '目标模式');
    expect(goalLabel).toBeTruthy();
    const toggle = goalLabel!.closest('div.flex.items-center')!.querySelector('button')!;
    await act(async () => { toggle.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 220)); });

    // 开启后：＋ 右侧状态图标 + 发送钮（Target 变形）各一枚。
    const goalBtns = Array.from(document.querySelectorAll('button')).filter(
      (b) => b.getAttribute('aria-label') === '目标模式',
    );
    expect(goalBtns).toHaveLength(2);
  });

  it('引擎不支持原生 Goal：＋ 菜单不渲染「目标模式」行（支持则保留）', async () => {
    seedSession('s-goal-unsupported', {
      capabilities: { goal: false, steer: true, fork: true, compact: true },
    });
    await mountSession('s-goal-unsupported');

    const moreButton = Array.from(document.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === '会话选项',
    )!;
    await act(async () => { moreButton.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 220)); });

    // Plan 行仍在（对照组），Goal 行整体隐藏且不留置灰残影。
    expect(document.body.textContent).toContain('计划模式');
    expect(document.body.textContent).not.toContain('目标模式');
  });

  it('引擎 goal 状态投影：输入框上方渲染 Goal 状态横条（目标正文 + 计时）', async () => {
    seedSession('s-goal-pill', {
      goal: { objective: '收敛全部回归测试', status: 'active', tokensUsed: 10, timeUsedSeconds: 125 },
    });
    await mountSession('s-goal-pill');
    expect(document.body.textContent).toContain('目标进行中');
    expect(document.body.textContent).toContain('收敛全部回归测试');
    expect(document.body.textContent).toContain('2:05');
  });

  it('plan 模式激活时 Goal 横条隐藏（互斥，桌面 GoalBar 同语义）', async () => {
    seedSession('s-goal-plan', {
      modes: { current: 'default', available: ['default'], planMode: true },
      goal: { objective: '不应显示的目标', status: 'active', tokensUsed: 0, timeUsedSeconds: 3 },
    });
    await mountSession('s-goal-plan');
    expect(document.body.textContent).not.toContain('不应显示的目标');
  });
});
