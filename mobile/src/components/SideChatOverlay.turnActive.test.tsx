/**
 * @vitest-environment jsdom
 *
 * P1-7 回归锁：手机端 SideChatOverlay 的 `turnActive` 必须实时跟随状态变化，
 * 不能死锁在首次 sidechat.open 返回的 `branch.status`：
 *  1. `branch.status === 'starting'` 时 `turnActive` 为 false（切权限不弹忙碌生效提示）；
 *     收到 `session.stream` 后即使 `branch` prop 未变，`turnActive` 仍切为 true；
 *  2. `branch.status === 'idle'` 但 `session.getMeta` 报 `starting` 时保持 false；
 *     收到 `session.runtime` 触发 `session.getMeta` 对账为 `running` 后切为 true。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SideChatOverlay from './SideChatOverlay';
import { resetMobileSettingControllerForTest } from '../services/sessionSettingController';
import { resetMobileRuntimeCursors } from '../store/remoteRuntimePush';
import { client, useRemoteStore } from '../store/remoteStore';
import { RpcError } from '../rpc/client';
import { useI18nStore } from '../i18n';
import { zh } from '../i18n/zh';
import type { SessionRuntimeView, SidechatOpenResult } from '../rpc/protocol';

const BRANCH = 'br-turn-active';
const now = 1_700_000_000_000;

const callMock = vi.spyOn(client, 'call');
const onEventOrig = client.onEvent.bind(client);
const listeners = new Set<(method: string, params: unknown) => void>();

const makeBranch = (status: SidechatOpenResult['status']): SidechatOpenResult => ({
  id: BRANCH,
  title: '实时态分支',
  engine: 'codex',
  status,
  cwd: '/tmp/proj',
  chatMode: 'work',
  modelId: 'gpt-5',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  createdAt: now,
  updatedAt: now,
  forkSeedCount: 0,
});

const rt: SessionRuntimeView = {
  models: { current: 'gpt-5', available: ['gpt-5'] },
  modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
};

const roots: Root[] = [];
const toasts: string[] = [];

function emitEvent(method: string, params: unknown): void {
  for (const fn of listeners) fn(method, params);
}

async function renderOverlay(branch: SidechatOpenResult, onClose: () => void = () => undefined): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <SideChatOverlay
        branch={branch}
        opening={false}
        onRetry={() => undefined}
        onClose={onClose}
        onToast={(msg) => toasts.push(msg)}
      />,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  return host;
}

async function pickPermissionMode(host: HTMLElement, labelIncludes: string): Promise<void> {
  const permBtn = host.querySelector('button[aria-label="权限模式"]') as HTMLButtonElement | null;
  expect(permBtn).not.toBeNull();
  await act(async () => {
    permBtn!.click();
  });
  const opt = Array.from(document.body.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(labelIncludes),
  );
  expect(opt).toBeTruthy();
  await act(async () => {
    opt!.click();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe('SideChatOverlay 实时 turnActive（P1-7）', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    resetMobileRuntimeCursors();
    resetMobileSettingControllerForTest();
    toasts.length = 0;
    listeners.clear();
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [],
      runtimeBySession: { [BRANCH]: rt },
      streamBySession: {},
      dispatching: {},
      messagesInvalidated: {},
      draftDocs: {},
      draftImages: {},
      toast: null,
    });
    vi.spyOn(client, 'onEvent').mockImplementation((cb) => {
      listeners.add(cb);
      const off = onEventOrig(cb);
      return () => {
        listeners.delete(cb);
        off();
      };
    });
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    resetMobileRuntimeCursors();
    resetMobileSettingControllerForTest();
    vi.restoreAllMocks();
  });

  it('starting → session.stream 后即使 branch prop 未更新，turnActive 也实时切为 true', async () => {
    let metaStatus = 'starting';
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[BRANCH] ?? rt;
      if (method === 'session.getMeta') return { status: metaStatus };
      return {};
    });

    const host = await renderOverlay(makeBranch('starting'));

    // 仍在 starting：切权限传 busy=false，不弹「下轮生效」说明
    await pickPermissionMode(host, '全自动');
    expect(useRemoteStore.getState().toast).toBeNull();

    // 收到 session.stream 后进入真实运行态
    metaStatus = 'running';
    await act(async () => {
      emitEvent('session.stream', { sessionId: BRANCH, turnId: 1, append: 'hello' });
    });

    await pickPermissionMode(host, 'YOLO');
    expect(useRemoteStore.getState().toast?.message).toBe(zh.settingEffectPermNextTurn);
  });

  it('idle 开层后 getMeta 报 starting → session.runtime 触发对账变为 running 后 turnActive 置 true', async () => {
    let metaStatus = 'starting';
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[BRANCH] ?? rt;
      if (method === 'session.getMeta') return { status: metaStatus };
      return {};
    });

    const host = await renderOverlay(makeBranch('idle'));

    // getMeta 返回 starting：即使 branch.status 为 idle，也不能误判成 busy
    await pickPermissionMode(host, '全自动');
    expect(useRemoteStore.getState().toast).toBeNull();

    // 引擎真实跑到 running，session.runtime 触发一次 getMeta 刷新把 starting 退掉
    metaStatus = 'running';
    await act(async () => {
      emitEvent('session.runtime', { sessionId: BRANCH });
      await new Promise((r) => setTimeout(r, 20));
    });

    await pickPermissionMode(host, 'YOLO');
    expect(useRemoteStore.getState().toast?.message).toBe(zh.settingEffectPermNextTurn);
  });

  it('竞态 1：getMeta(starting) 在途 → session.stream 先到达 → 迟到的 getMeta(starting) 不得覆盖 turnActive', async () => {
    let resolveMeta!: (v: { status: string }) => void;
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[BRANCH] ?? rt;
      if (method === 'session.getMeta') {
        return new Promise<{ status: string }>((r) => {
          resolveMeta = r;
        });
      }
      return {};
    });

    const host = await renderOverlay(makeBranch('starting'));
    // session.stream 先行到达，状态已转为 running (turnActive=true)
    await act(async () => {
      emitEvent('session.stream', { sessionId: BRANCH, turnId: 1, append: 'streaming' });
    });
    // 迟到的旧 getMeta(starting) 回包落地，必须被代次守卫丢弃
    await act(async () => {
      resolveMeta({ status: 'starting' });
      await new Promise((r) => setTimeout(r, 15));
    });

    await pickPermissionMode(host, '全自动');
    expect(useRemoteStore.getState().toast?.message).toBe(zh.settingEffectPermNextTurn);
  });

  it('竞态 2：session.turnEnded 后迟到的同回合 session.stream 不得重燃 turnActive；新回合 turnId 正常重燃', async () => {
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[BRANCH] ?? rt;
      if (method === 'session.getMeta') return { status: 'running' };
      return {};
    });

    const host = await renderOverlay(makeBranch('running'));
    await act(async () => {
      emitEvent('session.turnEnded', { sessionId: BRANCH, turnId: 1 });
    });
    // 同回合迟到的 stream 帧必须被拦截
    await act(async () => {
      emitEvent('session.stream', { sessionId: BRANCH, turnId: 1, append: 'late tail' });
    });
    await pickPermissionMode(host, '全自动');
    expect(useRemoteStore.getState().toast).toBeNull();

    // 新回合 turnId=2 正常切为 running
    await act(async () => {
      emitEvent('session.stream', { sessionId: BRANCH, turnId: 2, append: 'new turn' });
    });
    await pickPermissionMode(host, 'YOLO');
    expect(useRemoteStore.getState().toast?.message).toBe(zh.settingEffectPermNextTurn);
  });

  it('竞态 3：getMeta(starting) 在途 → doSend 成功 → 迟到的 getMeta(starting) 不得覆盖 turnActive', async () => {
    let resolveMeta!: (v: { status: string }) => void;
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[BRANCH] ?? rt;
      if (method === 'session.getMeta') {
        return new Promise<{ status: string }>((r) => {
          resolveMeta = r;
        });
      }
      if (method === 'session.send') return { accepted: true, messageId: 'm-send-1' };
      return {};
    });

    const host = await renderOverlay(makeBranch('idle'));
    const input = host.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(input).not.toBeNull();
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    await act(async () => {
      setNativeValue?.call(input, 'hello sidechat');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label')?.includes('发送') || b.getAttribute('title')?.includes('发送'),
    );
    expect(sendBtn).toBeTruthy();
    await act(async () => {
      sendBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    // 迟到的旧 getMeta(starting) 回包落地，必须被丢弃
    await act(async () => {
      resolveMeta({ status: 'starting' });
      await new Promise((r) => setTimeout(r, 15));
    });

    await pickPermissionMode(host, '全自动');
    expect(useRemoteStore.getState().toast?.message).toBe(zh.settingEffectPermNextTurn);
  });

  it('竞态 4（P1-3）：过期的 session.getMeta 4004 错误晚于新 running/listChanged 响应到达时，不得弹删除提示或关闭 SideChat', async () => {
    const rejectListMetaQueue: Array<(err: unknown) => void> = [];
    let metaCall = 0;
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[BRANCH] ?? rt;
      if (method === 'session.getMeta') {
        metaCall += 1;
        // 第 1 次挂载 getMeta 正常返回 idle；第 2 次由首次 listChanged 触发且人为延迟并最终 4004；
        // 第 3 次（更新的请求）先行返回 running。
        if (metaCall === 1) return { status: 'idle' };
        if (metaCall === 2) {
          return new Promise<{ status: string }>((_r, rej) => {
            rejectListMetaQueue.push(rej);
          });
        }
        return { status: 'running' };
      }
      return {};
    });

    const onClose = vi.fn();
    const host = await renderOverlay(makeBranch('idle'), onClose);

    await act(async () => {
      emitEvent('session.listChanged', {});
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(rejectListMetaQueue).toHaveLength(1);

    // 较新的 listChanged 响应先行成功返回 running，刷新 reqSeq 与运行态
    await act(async () => {
      emitEvent('session.listChanged', {});
      await new Promise((r) => setTimeout(r, 20));
    });

    // 更早的第 2 次请求迟到以 4004 拒收，必须被 catch 内的 reqSeq/epoch 守卫丢弃
    await act(async () => {
      rejectListMetaQueue[0]!(new RpcError(4004, 'Session not found'));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(toasts).not.toContain(zh.sidechatDeleted);
    await pickPermissionMode(host, '全自动');
    expect(useRemoteStore.getState().toast?.message).toBe(zh.settingEffectPermNextTurn);
  });

  it('竞态 5（P1-3）：syncSidechatState 在途 getMeta 于组件卸载后迟到 4004，不得弹删除提示或关闭', async () => {
    let metaCount = 0;
    let rejectSyncMeta!: (err: unknown) => void;
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[BRANCH] ?? rt;
      if (method === 'session.getMeta') {
        metaCount += 1;
        if (metaCount === 1) return { status: 'idle' };
        return new Promise<{ status: string }>((_r, rej) => {
          rejectSyncMeta = rej;
        });
      }
      return {};
    });

    const onClose = vi.fn();
    await renderOverlay(makeBranch('idle'), onClose);

    // 断线再重连触发 syncSidechatState
    await act(async () => {
      useRemoteStore.setState({ connState: 'reconnecting' as never });
    });
    await act(async () => {
      useRemoteStore.setState({ connState: 'ready' });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(rejectSyncMeta).toBeTypeOf('function');

    // 组件卸载后再迟到 4004
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      rejectSyncMeta(new RpcError(4004, 'Session not found'));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(toasts).not.toContain(zh.sidechatDeleted);
  });

  it('竞态 6（P2-1）：listChanged 与 runtime 连续触发 getMeta 且均返回 4004 时，不被无回调请求吞掉，恰好提示并关闭一次', async () => {
    let metaCount = 0;
    let rejectA!: (err: unknown) => void;
    let rejectB!: (err: unknown) => void;
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[BRANCH] ?? rt;
      if (method === 'session.getMeta') {
        metaCount += 1;
        if (metaCount === 1) return { status: 'starting' };
        if (metaCount === 2) {
          return new Promise<{ status: string }>((_r, rej) => {
            rejectA = rej;
          });
        }
        return new Promise<{ status: string }>((_r, rej) => {
          rejectB = rej;
        });
      }
      return {};
    });

    const onClose = vi.fn();
    await renderOverlay(makeBranch('starting'), onClose);

    // 1) session.listChanged 发起 A；2) starting 状态下紧接 session.runtime 发起 B
    await act(async () => {
      emitEvent('session.listChanged', {});
      await new Promise((r) => setTimeout(r, 10));
      emitEvent('session.runtime', { sessionId: BRANCH });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(rejectA).toBeTypeOf('function');
    expect(rejectB).toBeTypeOf('function');

    // A、B 均返回真实 4004，必须恰好提示并关闭一次（不得被 B 吞掉或重复两次）
    await act(async () => {
      rejectA(new RpcError(4004, 'Session not found'));
      rejectB(new RpcError(4004, 'Session not found'));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(toasts.filter((m) => m === zh.sidechatDeleted)).toHaveLength(1);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 2_000 });
  });

  it('竞态 7（P2-3）：turnEnded 后无 turnId 的 session.toolActivity 不得重燃 turnActive；主动 starting 时允许首帧过渡', async () => {
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[BRANCH] ?? rt;
      if (method === 'session.getMeta') return { status: 'running' };
      if (method === 'session.send') return { accepted: true, messageId: 'm-send-tool' };
      return {};
    });

    const host = await renderOverlay(makeBranch('running'));
    await act(async () => {
      emitEvent('session.turnEnded', { sessionId: BRANCH, turnId: 1 });
    });
    // 无 turnId 且未处于 starting 的晚到 toolActivity 不得重燃 turnActive
    await act(async () => {
      emitEvent('session.toolActivity', { sessionId: BRANCH, acting: true });
    });
    await pickPermissionMode(host, '全自动');
    expect(useRemoteStore.getState().toast).toBeNull();

    // 主动发送进入 starting 后，无 turnId 的 toolActivity 允许平滑切为 running
    const input = host.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(input).not.toBeNull();
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    await act(async () => {
      setNativeValue?.call(input, 'trigger tool');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label')?.includes('发送') || b.getAttribute('title')?.includes('发送'),
    );
    expect(sendBtn).toBeTruthy();
    await act(async () => {
      sendBtn!.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async () => {
      emitEvent('session.toolActivity', { sessionId: BRANCH, acting: true });
    });
    await pickPermissionMode(host, 'YOLO');
    expect(useRemoteStore.getState().toast?.message).toBe(zh.settingEffectPermNextTurn);
  });
});
