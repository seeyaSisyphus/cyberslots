// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { describeTowerFailure } from '../components/SessionToolbar';
import { client, useRemoteStore } from '../store/remoteStore';
import { translate, useI18nStore } from '../i18n';
import { RpcError } from '../rpc/client';
import type { SessionRuntimeView } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');
const roots: Root[] = [];
const now = 1_700_000_000_000;
const SID = 's-tower-error';
const OWNED_DETAIL =
  'KAP POST /sessions/session_new/profile → another live session owns the workspace tower ' +
  '(session /engine-onboard pi (session_owner)) (code 50001)';

function seedSession(): void {
  useRemoteStore.setState({
    sessions: [
      { id: SID, title: '测试会话', engine: 'kimi', status: 'idle', cwd: '/repo', updatedAt: now, createdAt: now } as never,
    ],
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({
        id: SID,
        title: '测试会话',
        engine: 'kimi',
        status: 'idle',
        cwd: '/repo',
        modelId: 'kimi/k3.1-pro',
        createdAt: now,
        updatedAt: now,
      });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'kimi/k3.1-pro', available: ['kimi/k3.1-pro'] },
        modes: { current: 'default', available: ['default'], planMode: false },
        thinking: { current: 'medium', available: ['medium'] },
        capabilities: { tower: true, goal: true, steer: true, fork: true, compact: true },
      } satisfies Partial<SessionRuntimeView>);
    }
    if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
      return Promise.resolve({ total: 0, items: [], messages: [] });
    }
    if (method === 'session.setTower') {
      return Promise.reject(new RpcError(4000, OWNED_DETAIL));
    }
    return Promise.resolve({});
  });
}

async function mountSession(): Promise<void> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<SessionPage sessionId={SID} />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll('button')).find((button) => button.textContent?.trim() === text);
}

describe('手机端塔失败原因', () => {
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
    seedSession();
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    useRemoteStore.setState({ toast: null });
  });

  it.each([
    ['experiment-off', 'towerErrExperimentOff'],
    ['the tower experiment is disabled; enable it with KIMI_CODE_EXPERIMENTAL_TOWER=1', 'towerErrExperimentOff'],
    ['feature-not-assembled', 'towerErrNotAssembled'],
    ['the tower feature is not assembled in this process; a restart is required', 'towerErrNotAssembled'],
    ['owned-by-live-session', 'towerErrOwned'],
    [OWNED_DETAIL, 'towerErrOwned'],
    ['not-main-agent', 'towerErrNotMain'],
    ['tower mode is only supported by the main agent', 'towerErrNotMain'],
  ] as const)('识别失败：%s', (detail, key) => {
    expect(describeTowerFailure(new Error(detail))).toBe(translate(key));
  });

  it('git/base 前置校验保留主进程的具体处置说明', () => {
    const detail = '此目录不是 git 仓库：塔需要 git 工作树，请先执行 git init 并提交。';
    expect(describeTowerFailure(new Error(detail))).toBe(detail);
  });

  it('未知错误仍携带原始 detail', () => {
    expect(describeTowerFailure(new Error('unexpected disk failure'))).toBe(
      translate('towerErrGeneric', { detail: 'unexpected disk failure' }),
    );
  });

  it('完整点击链：占用失败显示具体原因，且不补拉 runtime', async () => {
    await mountSession();
    const moreButton = Array.from(document.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === '会话选项',
    );
    expect(moreButton).toBeDefined();
    await act(async () => {
      moreButton!.click();
    });

    const towerLabel = Array.from(document.querySelectorAll('span')).find((span) => span.textContent === '塔');
    expect(towerLabel).toBeDefined();
    const toggle = towerLabel!.closest('div.flex.items-center')!.querySelector('button')!;
    await act(async () => {
      toggle.click();
    });
    expect(buttonByText('开塔')).toBeDefined();

    const runtimeCallsBefore = callMock.mock.calls.filter(([method]) => method === 'session.getRuntime').length;
    await act(async () => {
      buttonByText('开塔')!.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(callMock).toHaveBeenCalledWith('session.setTower', { sessionId: SID, active: true }, 60_000);
    expect(useRemoteStore.getState().toast?.message).toBe(translate('towerErrOwned'));
    expect(useRemoteStore.getState().toast?.message).not.toBe(translate('failed'));
    expect(callMock.mock.calls.filter(([method]) => method === 'session.getRuntime')).toHaveLength(runtimeCallsBefore);
  });

  it('计划实施无审批直发：投递失败时不得提前标记 planImplemented 且按钮保持可重试；重试成功后才落标', async () => {
    let sendShouldFail = true;
    const planMessage = {
      id: 'm-plan-1',
      kind: 'text',
      role: 'assistant',
      turnId: 1,
      createdAt: now,
      planDoc: true,
      text: '# 实施计划\n\n1. 修复队列\n2. 补测试',
    };
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getMeta') {
        return Promise.resolve({
          id: SID,
          title: '测试会话',
          engine: 'kimi',
          status: 'idle',
          cwd: '/repo',
          modelId: 'kimi/k3.1-pro',
          createdAt: now,
          updatedAt: now,
        });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'kimi/k3.1-pro', available: ['kimi/k3.1-pro'] },
          modes: { current: 'default', available: ['default'], planMode: true },
          thinking: { current: 'medium', available: ['medium'] },
          capabilities: { tower: true, goal: true, steer: true, fork: true, compact: true },
        } satisfies Partial<SessionRuntimeView>);
      }
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return Promise.resolve({ total: 1, items: [planMessage], messages: [planMessage] });
      }
      if (method === 'session.setPlanMode') {
        return Promise.resolve({});
      }
      if (method === 'session.send') {
        if (sendShouldFail) return Promise.reject(new RpcError(4000, 'send failed'));
        return Promise.resolve({ accepted: true, messageId: 'm-impl-ok' });
      }
      if (method === 'session.markPlanImplemented') {
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });

    await mountSession();

    const findImplementBtn = (): HTMLButtonElement | undefined =>
      Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('按此计划实施'));

    // 首次点击：session.send 失败 → 不得调用 session.markPlanImplemented，按钮保持可见可重试
    expect(findImplementBtn()).toBeDefined();
    await act(async () => {
      findImplementBtn()!.click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(callMock.mock.calls.filter(([m]) => m === 'session.send')).toHaveLength(1);
    expect(callMock.mock.calls.filter(([m]) => m === 'session.markPlanImplemented')).toHaveLength(0);
    expect(findImplementBtn()).toBeDefined();

    // 第二次重试：session.send 成功 → 触发 session.markPlanImplemented 且按钮隐藏
    sendShouldFail = false;
    await act(async () => {
      findImplementBtn()!.click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(callMock.mock.calls.filter(([m]) => m === 'session.send')).toHaveLength(2);
    expect(callMock.mock.calls.filter(([m]) => m === 'session.markPlanImplemented')).toEqual([
      ['session.markPlanImplemented', { sessionId: SID, messageId: 'm-plan-1' }, 10_000],
    ]);
    expect(findImplementBtn()).toBeUndefined();
  });
});
