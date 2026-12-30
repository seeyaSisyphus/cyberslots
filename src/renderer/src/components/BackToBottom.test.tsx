// @vitest-environment jsdom
/**
 * BackToBottom 契约单测（桌面「回到底部」悬浮钮唯一实现）。
 *
 * 为什么值得一测：本组件是**双出口**件（`show=false` 不渲染 / `show=true` 渲染），
 * 此前三处（ChatView / BrowserPanel / ComputerPanel）各手写一份 —— 收口后若 `show`
 * 门禁写反或类名漂移，三处会同时中招且无处对照（AGENTS 契约 203：一个函数几个出口
 * 就要几条用例）。这里锁四件事：
 *  ① 出口只受 `show` 控制（false → null；true → 有按钮）；
 *  ② 定位/皮肤类名逐字保持（三处原本逐字相同的那串 —— 改样式必须只改这一处）；
 *  ③ 点击回调透传（三个调用点都靠它回底）；
 *  ④ 消息内容根建立独立层叠上下文，内部层级不得与视口控件竞争。
 *
 * 不测 Tip 浮层内部（那是 Tip 自己的用例范围），只用 role 定位按钮。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BackToBottom } from './BackToBottom';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import ChatView from './ChatView';

const roots: Root[] = [];

async function render(show: boolean, onClick = vi.fn()): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<BackToBottom show={show} onClick={onClick} />);
  });
  return host;
}

describe('BackToBottom · 显示门禁与胶囊几何', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('show=false 时不渲染任何按钮（组件返回 null）', async () => {
    const host = await render(false);
    expect(host.querySelector('button')).toBeNull();
  });

  it('show=true 时渲染按钮，且保留三处调用点原本逐字相同的定位与皮肤类名', async () => {
    const host = await render(true);
    const btn = host.querySelector('button');
    expect(btn).not.toBeNull();
    // 定位（相对各自滚动区壳）与皮肤：一个字符都不能变 —— 变了就是三处视觉同时漂移
    for (const cls of ['absolute', 'bottom-3', 'left-1/2', '-translate-x-1/2', 'rounded-full', 'border-line', 'bg-bg-active', 'shadow-md']) {
      expect(btn!.className).toContain(cls);
    }
  });

  it('消息内容根建立独立层叠上下文（isolate），内部任意 z-index 不得与视口控件竞争（契约 480）', async () => {
    const sid = 's-isolate-check';
    // 通用桩对列表类 IPC 返回 [] 即可；gitSessionStatus 是对象形状（repos/probeFailures），
    // 必须回 null，否则 GitBranchChip 的 pickPrimaryGitRepo 会读到 undefined.repos。
    window.cyberslots = new Proxy({}, {
      get: (_t, prop) => (prop === 'gitSessionStatus' ? () => Promise.resolve(null) : () => Promise.resolve([])),
    }) as unknown as typeof window.cyberslots;
    useChatStore.setState({
      sessions: [{ id: sid, engine: 'codex', title: 't', cwd: '/ws', chatMode: 'work', status: 'idle', createdAt: 0, updatedAt: 0 } as SessionMeta],
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<ChatView sessionId={sid} />);
    });
    const contentRoot = host.querySelector('[data-chat-scroll]')?.firstElementChild as HTMLElement | null;
    expect(contentRoot).not.toBeNull();
    expect(contentRoot!.className.split(/\s+/)).toContain('isolate');
  });

  it('点击把回调透传出去（调用点据此回底）', async () => {
    const onClick = vi.fn();
    const host = await render(true, onClick);
    await act(async () => {
      host.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
