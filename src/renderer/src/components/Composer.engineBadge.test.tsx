// @vitest-environment jsdom
// 需要 jsdom：渲染层模块（logger.ts 等）模块级访问 window。

/**
 * EngineBadge 切引擎入口契约回归。
 *
 * 背景：下拉项此前直接 `void forkToEngine(sessionId, other)` —— 绕过预检，
 * 全量装不下时由主进程静默把历史压成有损种子（用户不知情）。
 * 现在必须走 `beginEngineSwitch`（预检 → 直接切 / 弹决策框）。
 *
 * 同时钉住：未安装引擎仍置灰不可选（原行为不变）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { useChatStore } from '../store/chatStore';
import { EngineBadge } from './Composer';

const SID = 's-badge';

const meta = (engine: SessionMeta['engine']): SessionMeta => ({
  id: SID,
  engine,
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const roots: Root[] = [];
let beginSwitch: ReturnType<typeof vi.fn>;
let forkDirect: ReturnType<typeof vi.fn>;

async function mount(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<EngineBadge sessionId={SID} onSwitchEngine={() => {}} />);
  });
  return container;
}

function itemByText(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text));
  if (!btn) throw new Error(`未找到「${text}」`);
  return btn as HTMLButtonElement;
}

beforeEach(() => {
  document.body.innerHTML = '';
  beginSwitch = vi.fn(async () => undefined);
  forkDirect = vi.fn(async () => undefined);
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    {},
    { get: () => () => Promise.resolve(undefined) },
  );
  useChatStore.setState({
    sessions: [meta('kimi')],
    activeSessionId: SID,
    settings: { language: 'zh' } as never,
    engineAvailability: null,
    engineSwitch: null,
    engineSwitchOver: null,
    // 直接替换动作实现：下拉项点到的必须是这两个里的哪一个，就是本测试的全部。
    beginEngineSwitch: beginSwitch as never,
    forkToEngine: forkDirect as never,
  } as never);
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('EngineBadge — 切引擎入口', () => {
  it('点另一个引擎走 beginEngineSwitch（预检），不直接 fork', async () => {
    const container = await mount();
    // 打开下拉（徽章按钮本身无文字，取容器内第一个按钮）。
    await act(async () => {
      container.querySelectorAll('button')[0]!.click();
    });
    await act(async () => {
      itemByText(container, 'Codex').click();
    });

    expect(beginSwitch).toHaveBeenCalledWith(SID, 'codex');
    expect(forkDirect).not.toHaveBeenCalled();
  });

  it('未安装的引擎置灰不可选（不触发任何切换）', async () => {
    useChatStore.setState({ engineAvailability: { kimi: true, codex: false } } as never);
    const container = await mount();
    await act(async () => {
      container.querySelectorAll('button')[0]!.click();
    });
    await act(async () => {
      itemByText(container, 'Codex').click();
    });

    expect(beginSwitch).not.toHaveBeenCalled();
    expect(forkDirect).not.toHaveBeenCalled();
  });

  it('切换在途：徽章禁用、下拉不展开', async () => {
    useChatStore.setState({ engineSwitch: { sessionId: SID, engine: 'codex' } } as never);
    const container = await mount();
    const badge = container.querySelectorAll('button')[0] as HTMLButtonElement;
    expect(badge.disabled).toBe(true);
    await act(async () => {
      badge.click();
    });
    expect(container.textContent ?? '').not.toContain('Codex');
  });
});
