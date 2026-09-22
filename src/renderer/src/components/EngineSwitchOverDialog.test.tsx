// @vitest-environment jsdom
/**
 * EngineSwitchOverDialog 契约测试：
 * 1. tier==='over' 时渲染决策框，正文含预检给的三个数字（estTokens / window / 占比）；
 * 2. 「仅带最近 N 轮」→ 以 handover:{mode:'recent',turns:6} 调 sessionForkEngine 并清决策态；
 * 3. 取消 → 绝不调 fork（不建会话），只清决策态；
 * 4. 无待决策项时不渲染任何 DOM（常挂载 + open 驱动）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_ENGINE_SWITCH_RECENT_TURNS,
  type EngineSwitchPlan,
  type SessionMeta,
} from '@shared/types';

import { useChatStore } from '../store/chatStore';
import EngineSwitchOverDialog from './EngineSwitchOverDialog';

const SID = 's-over';
const TARGET = 'codex';

const PLAN: EngineSwitchPlan = {
  tier: 'over',
  seedChars: 480_000,
  estTokens: 200_000,
  window: 128_000,
  turns: 42,
  targetModelId: 'gpt-5-codex',
  ratio: 1.5625,
};

const TARGET_META: SessionMeta = {
  id: SID,
  engine: TARGET,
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
};

const roots: Root[] = [];
let forkEngine: ReturnType<typeof vi.fn>;

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return container;
}

/** 按可见文字找按钮（决策框只有两个按钮，文案即身份）。 */
function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text));
  if (!btn) throw new Error(`未找到按钮：${text}；现有：${[...container.querySelectorAll('button')].map((b) => b.textContent)}`);
  return btn as HTMLButtonElement;
}

beforeEach(() => {
  document.body.innerHTML = '';
  forkEngine = vi.fn(async () => TARGET_META);
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    {
      sessionForkEngine: forkEngine,
      sessionMessagesGet: vi.fn(async () => []),
      cronList: vi.fn(async () => []),
      sessionAppendNote: vi.fn(async () => undefined),
    },
    {
      get: (target, key) =>
        key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined),
    },
  );
  useChatStore.setState({
    sessions: [{ ...TARGET_META, engine: 'kimi' }],
    activeSessionId: SID,
    // workspaceAutoTrust：本用例集不测信任确认流。
    settings: { language: 'zh', workspaceAutoTrust: true } as never,
    engineSwitch: null,
    engineSwitchOver: { sessionId: SID, engine: TARGET, plan: PLAN },
  });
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

describe('EngineSwitchOverDialog', () => {
  it('tier=over 渲染决策框，并带出预检的三个数字', async () => {
    const container = await mount(<EngineSwitchOverDialog />);
    const text = container.textContent ?? '';
    expect(text).toContain('无法整体交接历史');
    expect(text).toContain('200000'); // estTokens
    expect(text).toContain('128000'); // window
    expect(text).toContain('156%'); // ratio 1.5625
  });

  it('「仅带最近 N 轮」→ 以 recent 档 fork 并清决策态', async () => {
    const container = await mount(<EngineSwitchOverDialog />);
    await act(async () => {
      buttonByText(container, `仅带最近 ${DEFAULT_ENGINE_SWITCH_RECENT_TURNS} 轮`).click();
    });

    expect(forkEngine).toHaveBeenCalledWith(SID, TARGET, {
      handover: { mode: 'recent', turns: DEFAULT_ENGINE_SWITCH_RECENT_TURNS },
    });
    expect(useChatStore.getState().engineSwitchOver).toBeNull();
  });

  it('取消 → 不 fork（不建会话）、只清决策态', async () => {
    const container = await mount(<EngineSwitchOverDialog />);
    await act(async () => {
      buttonByText(container, '取消').click();
    });

    expect(forkEngine).not.toHaveBeenCalled();
    expect(useChatStore.getState().engineSwitchOver).toBeNull();
  });

  it('无待决策项时不渲染（常挂载 + open 驱动）', async () => {
    useChatStore.setState({ engineSwitchOver: null });
    const container = await mount(<EngineSwitchOverDialog />);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});
