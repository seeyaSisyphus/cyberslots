/**
 * @vitest-environment jsdom
 *
 * SessionPage 文件魔法贴发送管线契约测试：
 *  - 输入框持有文件魔法贴胶囊（remoteStore.draftFiles）时，发送按钮在空文本下可用；
 *  - 发送时正文末尾拼装 `name(path)` 标记（引擎语义与旧文本通道一致），
 *    路径经 fileAttachments 附件通道上送；
 *  - 发送成功后输入框与胶囊草稿清空。
 */
import { createRoot } from 'react-dom/client';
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
Element.prototype.scrollTo = (): void => undefined;
Element.prototype.scrollIntoView = vi.fn();

const { callSpy } = vi.hoisted(() => ({
  callSpy: vi.fn(),
}));

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof RpcClientModule>();
  class RpcClientMock {
    call = callSpy;
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';

const SID = 'sess-file-chip-1';

function seed(): void {
  useRemoteStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'kimi',
        title: '魔法贴测试会话',
        status: 'idle',
        updatedAt: Date.now(),
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    dispatching: {},
    drafts: { [SID]: '帮我看看这个文件' },
    draftFiles: { [SID]: [{ name: 'main.ts', path: 'D:/proj/main.ts' }] },
    runtimeBySession: {
      [SID]: {
        models: { current: 'kimi-k1', available: ['kimi-k1'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

describe('SessionPage 文件魔法贴发送', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    callSpy.mockReset();
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.send') return Promise.resolve({ accepted: true, messageId: 'msg-chip-ack' });
      return Promise.resolve(method === 'session.getMessagesTail' ? { items: [], total: 0 } : {});
    });
  });

  afterEach(() => {
    host.remove();
  });

  it('胶囊随发送拼装正文标记并上送 fileAttachments，成功后清空草稿', async () => {
    seed();
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    // 输入卡片内应渲染出魔法贴胶囊（文件名可见 + 移除钮）
    const chip = Array.from(host.querySelectorAll('span')).find((el) => el.textContent === 'main.ts');
    expect(chip).toBeTruthy();
    expect(host.querySelector('button[aria-label="移除文件引用"]')).not.toBeNull();

    // 发送按钮可用（tailLoaded 完成 + 有内容）
    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.disabled).toBe(false);

    await act(async () => {
      sendBtn?.click();
    });

    const sendCalls = callSpy.mock.calls.filter(([m]) => m === 'session.send');
    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0][1]).toMatchObject({
      sessionId: SID,
      text: '帮我看看这个文件\n\nmain.ts(D:/proj/main.ts)',
      fileAttachments: ['D:/proj/main.ts'],
    });

    // 成功后文字与胶囊草稿清空
    expect(useRemoteStore.getState().drafts[SID] ?? '').toBe('');
    expect(useRemoteStore.getState().draftFiles[SID] ?? []).toEqual([]);

    await act(async () => root.unmount());
  });

  it('空文本仅有胶囊时发送按钮可用，发送纯标记正文', async () => {
    useRemoteStore.setState({
      drafts: { [SID]: '' },
      draftFiles: { [SID]: [{ name: 'a.ts', path: 'D:/p/a.ts' }, { name: 'b.ts', path: 'D:/p/b.ts' }] },
    });
    useRemoteStore.setState({
      sessions: [
        { id: SID, engine: 'kimi', title: '魔法贴测试会话', status: 'idle', updatedAt: Date.now() } as unknown as SessionSummary,
      ],
      connState: 'ready',
      sessionsLoaded: true,
      crons: [],
      races: [],
      dispatching: {},
      runtimeBySession: {},
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtn?.disabled).toBe(false);

    await act(async () => {
      sendBtn?.click();
    });

    const sendCalls = callSpy.mock.calls.filter(([m]) => m === 'session.send');
    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0][1]).toMatchObject({
      text: 'a.ts(D:/p/a.ts)\nb.ts(D:/p/b.ts)',
      fileAttachments: ['D:/p/a.ts', 'D:/p/b.ts'],
    });

    await act(async () => root.unmount());
  });

  it('点胶囊移除钮可单独摘除引用', async () => {
    seed();
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    const removeBtn = host.querySelector('button[aria-label="移除文件引用"]') as HTMLButtonElement | null;
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn?.click();
    });

    expect(useRemoteStore.getState().draftFiles[SID] ?? []).toEqual([]);
    // 文字草稿不受影响
    expect(useRemoteStore.getState().drafts[SID]).toBe('帮我看看这个文件');

    await act(async () => root.unmount());
  });
});
