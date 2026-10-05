// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import Composer from './Composer';
import SideChatPanel from './SideChatPanel';

const SID = 's-send-tip';

const session = (id: string, overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'codex',
  title: id,
  cwd: 'C:\\ws',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;

describe('Composer · 发送按钮 Tip 消除', () => {
  beforeEach(() => {
    window.cyberslots = {
      ...window.cyberslots,
      worktreeMergePrecheck: vi.fn().mockResolvedValue({ entries: [], dirty: false, mergeable: false, nothingToMerge: true }),
      sessionChangesList: vi.fn().mockResolvedValue([]),
    } as never;

    vi.stubGlobal('electron', {
      ipcRenderer: {
        invoke: vi.fn().mockResolvedValue(null),
        on: vi.fn(),
        removeListener: vi.fn(),
      },
    });

    useChatStore.setState({
      settings: { language: 'zh', browserUse: { enabled: false }, computerUse: false } as never,
      sessions: [session(SID)],
      ui: {},
      sending: {},
      dispatching: {},
      undoing: {},
      cancelling: {},
      drafts: {},
      draftAttachments: {},
      selections: {},
      efforts: {},
      codexCatalog: [{ id: 'default', name: 'Default', isDefault: true } as never],
      activeSessionId: SID,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    document.body.innerHTML = '';
  });

  it('普通空闲模式下：发送按钮不挂 Tip 悬浮浮层，且带有正确的 aria-label="发送"', () => {
    act(() => {
      root.render(<Composer sessionId={SID} />);
    });

    // 查找包含 ArrowUp 图标的发送按钮
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]');
    expect(sendBtn).not.toBeNull();

    // 模拟 pointerenter 悬停，确认不产生 Tip portal 浮层
    act(() => {
      sendBtn?.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }));
    });

    // 视口中不应出现任何包含「发送」文本的 tip 浮层
    const tips = Array.from(document.querySelectorAll('.tip-box, [role="tooltip"]'));
    expect(tips.some((el) => el.textContent?.trim() === '发送')).toBe(false);
  });

  it('SideChatPanel 空闲模式下：发送按钮不挂 Tip 悬浮浮层，且带有 aria-label="发送"', () => {
    act(() => {
      root.render(<SideChatPanel sessionId={SID} width={400} />);
    });

    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]');
    expect(sendBtn).not.toBeNull();

    act(() => {
      sendBtn?.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }));
    });

    const tips = Array.from(document.querySelectorAll('.tip-box, [role="tooltip"]'));
    expect(tips.some((el) => el.textContent?.trim() === '发送')).toBe(false);
  });
});
