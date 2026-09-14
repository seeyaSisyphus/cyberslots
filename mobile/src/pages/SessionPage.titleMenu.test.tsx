/**
 * @vitest-environment jsdom
 *
 * 手机端会话标题操作菜单排版与按钮类名守卫回归测试。
 *
 * 背景：
 * 在给移动端补充 haptics 触觉反馈时，展开多行函数若误删 className，会导致
 * 「工作区与目录」与「文件与变更」等 <button> 失去 flex 与 w-full，退化为
 * inline-block 并排挤在一行折行错位（图标横排、文本挤推）。
 *
 * 契约：
 * 1. 标题操作菜单内所有动作按钮（含工作区与目录、文件与变更、重命名、终端等）
 *    必须持有统一完整的单行排版类名（flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px]）；
 * 2. 图标均使用定宽居中插槽（w-5 flex items-center justify-center），文本保持纯净左对齐。
 */
import type { Root } from 'react-dom/client';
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
const SID = 's-title-menu-test';
const now = 1_700_000_000_000;

function waitDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function seedWorkSession(id: string): void {
  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: true,
    sessions: [
      {
        id,
        title: '测试工作区会话',
        engine: 'codex',
        status: 'idle',
        cwd: 'D:/proj',
        chatMode: 'work',
        updatedAt: now,
        createdAt: now,
      } as never,
    ],
    settings: {} as never,
    streamBySession: {},
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({
        id,
        title: '测试工作区会话',
        engine: 'codex',
        status: 'idle',
        cwd: 'D:/proj',
        chatMode: 'work',
        modelId: 'gpt-5',
        createdAt: now,
        updatedAt: now,
      });
    }
    if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
      return Promise.resolve({ messages: [], total: 0, items: [] });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default'], planMode: false },
        thinking: { current: 'medium', available: ['medium'] },
      });
    }
    return Promise.resolve({});
  });
}

describe('SessionPage · 标题操作菜单排版与按钮类名守卫', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useI18nStore.getState().setLocale('zh');
    seedWorkSession(SID);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it('工作区模式下标题菜单所有按钮均包含完整 flex 与 w-full 排版类名，严禁裸 button 并排错位', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await waitDelay(50);
    });

    // 点击标题打开标题操作菜单
    const titleBtn = container.querySelector<HTMLButtonElement>('button[aria-label="对话操作"]');
    expect(titleBtn).not.toBeNull();

    await act(async () => {
      titleBtn!.click();
    });
    await act(async () => {
      await waitDelay(50);
    });

    // 找到浮层中的操作按钮组
    const workspaceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('工作区与目录')
    );
    expect(workspaceBtn).not.toBeUndefined();
    expect(workspaceBtn?.className).toContain('flex');
    expect(workspaceBtn?.className).toContain('w-full');
    expect(workspaceBtn?.className).toContain('items-center');
    expect(workspaceBtn?.className).toContain('gap-2.5');
    expect(workspaceBtn?.className).toContain('rounded-xl');
    expect(workspaceBtn?.className).toContain('px-2.5');
    expect(workspaceBtn?.className).toContain('py-2');

    const filesBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('文件与变更')
    );
    expect(filesBtn).not.toBeUndefined();
    expect(filesBtn?.className).toContain('flex');
    expect(filesBtn?.className).toContain('w-full');
    expect(filesBtn?.className).toContain('items-center');
    expect(filesBtn?.className).toContain('gap-2.5');
    expect(filesBtn?.className).toContain('rounded-xl');
    expect(filesBtn?.className).toContain('px-2.5');
    expect(filesBtn?.className).toContain('py-2');

    const renameBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('重命名')
    );
    expect(renameBtn).not.toBeUndefined();
    expect(renameBtn?.className).toContain('flex');
    expect(renameBtn?.className).toContain('w-full');

    const termBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('终端')
    );
    expect(termBtn).not.toBeUndefined();
    expect(termBtn?.className).toContain('flex');
    expect(termBtn?.className).toContain('w-full');
  });
});
