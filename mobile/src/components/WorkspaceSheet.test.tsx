/**
 * @vitest-environment jsdom
 *
 * WorkspaceSheet 工作区抽屉测试：
 * 1. 隔离会话：检出路径（userData\worktrees\…\cs-MMDD-xxxx）换回源仓库名/源路径展示；
 * 2. 引擎重启中（starting）与会话执行中（running）提示分开表达；
 * 3. 忙碌提示取 store 实时状态：meta 快照 starting 但 store 已 idle → 提示消失（不残留）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as RpcClientModule from '../rpc/client';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof RpcClientModule>();
  const impl = (): Promise<Record<string, never>> => Promise.resolve({});
  class RpcClientMock {
    call = vi.fn(impl);
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import { WorkspaceSheet } from './WorkspaceSheet';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SafeSessionMeta, SessionSummary } from '../rpc/protocol';

const SID = 'sess-ws-1';
const CHECKOUT = 'C:\\Users\\x\\AppData\\Roaming\\CyberSlots\\worktrees\\e4d32c21\\cs-0909-ryz4';
const SOURCE = 'D:\\ai-agent\\cyberslots';

function makeMeta(over: Partial<SafeSessionMeta> = {}): SafeSessionMeta {
  return {
    id: SID,
    engine: 'kimi',
    title: '隔离会话',
    cwd: CHECKOUT,
    workspaceRoots: [CHECKOUT],
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
    ...over,
  } as SafeSessionMeta;
}

function makeStoreSession(status: SessionSummary['status']): SessionSummary {
  return { ...makeMeta({ status }), workspaceRoots: undefined } as unknown as SessionSummary;
}

describe('WorkspaceSheet 工作区抽屉', () => {
  let host: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ sessions: [] });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    host.remove();
  });

  async function mount(meta: SafeSessionMeta): Promise<void> {
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <WorkspaceSheet open meta={meta} onClose={() => undefined} onChanged={() => undefined} />,
      );
    });
    await act(async () => {});
  }

  it('隔离会话：条目显示源项目名与源路径，不暴露检出目录名', async () => {
    await mount(
      makeMeta({
        worktreeEntries: [{ path: CHECKOUT, sourceRepo: SOURCE }],
      }),
    );
    expect(host.textContent).toContain('cyberslots');
    expect(host.textContent).not.toContain('cs-0909-ryz4');
    expect(host.textContent).not.toContain('worktrees');
  });

  it('直通目录（不在 worktreeEntries 映射内）原样展示路径', async () => {
    await mount(
      makeMeta({
        cwd: 'D:\\docs',
        workspaceRoots: ['D:\\docs'],
        worktreeEntries: [{ path: CHECKOUT, sourceRepo: SOURCE }],
      }),
    );
    expect(host.textContent).toContain('docs');
  });

  it('引擎启动中与会话进行中分开表达', async () => {
    await mount(makeMeta({ status: 'starting' }));
    expect(host.textContent).toContain('引擎启动中');
    expect(host.textContent).not.toContain('会话进行中');

    await act(async () => {
      root!.render(
        <WorkspaceSheet open meta={makeMeta({ status: 'running' })} onClose={() => undefined} onChanged={() => undefined} />,
      );
    });
    expect(host.textContent).toContain('会话进行中，结束后才能调整');
  });

  it('忙碌提示取 store 实时状态：快照 starting 但 store 已 idle → 提示消失', async () => {
    useRemoteStore.setState({ sessions: [makeStoreSession('idle')] });
    await mount(makeMeta({ status: 'starting' }));
    // store 实时 idle 覆盖陈旧快照 → 无忙碌提示、添加按钮可用
    expect(host.textContent).not.toContain('引擎启动中');
    expect(host.textContent).not.toContain('会话进行中');

    // store 转为 starting（引擎热重启）→ 出现「引擎启动中」而非「会话进行中」
    await act(async () => {
      useRemoteStore.setState({ sessions: [makeStoreSession('starting')] });
    });
    expect(host.textContent).toContain('引擎启动中');
    expect(host.textContent).not.toContain('会话进行中');
  });
});
