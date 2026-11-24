// @vitest-environment jsdom
/**
 * Sidebar 行内归档闸口的 awaiting 判据回归测试（2026-09-29 残留审计修复）。
 *
 * 背景：`awaiting`（引擎正等用户应答）必须拦住归档 —— 此刻归档不停引擎，
 * 随后若删除会让等在 `turn.ended` 上的调用方（赛马 runTurn / 自动重试链）
 * 永远等不到终态。本次在 ChatView / chatStore / 主进程 setArchived / 手机 RPC
 * 四处补齐了该判据，但 **Sidebar 两处（模块级 archiveBlocked 与 SessionRow
 * 行内按钮）一度漏补** —— ChatView 的注释却自述「与侧栏同口径」。
 *
 * 漏补的后果不是数据损坏（store 兜底会静默 return），而是 **UI 死点击**：
 * 按钮保持可用、点了没反应、无任何提示；批量归档还会把 awaiting 会话算进
 * eligible 导致计数失真。本文件锁住「入口层契约与动作层一致」。
 *
 * 定位方式说明：归档按钮的文案走 `Tip`（hover 才渲染到 portal，且不落
 * `title` 属性），故这里按**可观察行为**断言 —— 行内归档按钮（尺寸特征
 * `h-[17px] w-[17px]`，见下方 helper 注释）是否 `disabled`。
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import Sidebar from './Sidebar';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useXAgentStore } from '../store/xagentStore';
import type { SessionMeta } from '@shared/types';
import { activityRace } from '../../../../test/sessionActivityHookFixture';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const baseSession = (overrides: Partial<SessionMeta>): SessionMeta => ({
  id: 's-1',
  engine: 'kimi',
  title: '会话标题',
  createdAt: 300,
  updatedAt: 300,
  status: 'idle',
  cwd: '',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  archived: false,
  ...overrides,
});

/** 行内归档按钮：以**尺寸 + 禁用态**定位。
 *
 *  刻意**不用** `cursor-not-allowed` 作判据 —— 它在 Sidebar 里还出现在引擎选择
 *  菜单的不可用行（`Sidebar.tsx` 约 1070 行）。虽然该菜单默认不渲染，靠「恰好
 *  没渲染」来区分是脆弱假绿；`h-[17px] w-[17px]` 是归档按钮独有的尺寸特征。 */
function archiveButtons(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll('button')).filter((b) =>
    (b.className ?? '').includes('h-[17px]') && (b.className ?? '').includes('w-[17px]'),
  );
}

function disabledArchiveCount(container: HTMLElement): number {
  return archiveButtons(container).filter((b) => b.disabled).length;
}

async function mountSidebar(container: HTMLElement): Promise<Root> {
  const root = createRoot(container);
  await act(async () => {
    root.render(<Sidebar />);
  });
  return root;
}

describe('Sidebar 行内归档闸口 · awaiting 判据', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useChatStore.setState({
      sessions: [],
      sending: {},
      dispatching: {},
      ui: {},
      archivedOpen: false,
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [],
      },
    });
    useRaceStore.setState({ races: {} });
    useXAgentStore.setState({ parentSignals: {} });
    return () => {
      const r = root;
      if (r) {
        act(() => {
          r.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  it('★ awaiting 会话的行内归档按钮被禁用（入口层与动作层同口径）', async () => {
    useChatStore.setState({ sessions: [baseSession({ id: 's1', status: 'awaiting' })] });
    root = await mountSidebar(container);

    expect(disabledArchiveCount(container)).toBeGreaterThan(0);
  });

  it('idle 会话的行内归档按钮可用（不误伤正常路径）', async () => {
    useChatStore.setState({ sessions: [baseSession({ id: 's2', status: 'idle' })] });
    root = await mountSidebar(container);

    expect(disabledArchiveCount(container)).toBe(0);
  });

  it('running 会话仍被拦（既有行为不回归）', async () => {
    useChatStore.setState({ sessions: [baseSession({ id: 's3', status: 'running' })] });
    root = await mountSidebar(container);

    expect(disabledArchiveCount(container)).toBeGreaterThan(0);
  });

  it('starting 会话仍被拦（既有行为不回归）', async () => {
    useChatStore.setState({ sessions: [baseSession({ id: 's4', status: 'starting' })] });
    root = await mountSidebar(container);

    expect(disabledArchiveCount(container)).toBeGreaterThan(0);
  });

  it('宿主赛马运行/等决策时拦归档；单独 interrupted 可归档（独立相位）', async () => {
    useChatStore.setState({ sessions: [baseSession({ id: 's5', status: 'idle' })] });

    useRaceStore.setState({
      races: { r1: activityRace({ id: 'r1', host: 's5', stage: 'building', updatedAt: 100 }) },
    });
    root = await mountSidebar(container);
    expect(disabledArchiveCount(container), '赛马 running 必须拦归档').toBeGreaterThan(0);
    await act(async () => root?.unmount());
    container.innerHTML = '';

    useRaceStore.setState({
      races: {
        r2: activityRace({
          id: 'r2',
          host: 's5',
          stage: 'judging',
          awaitingDecision: true,
          updatedAt: 200,
        }),
      },
    });
    root = await mountSidebar(container);
    expect(disabledArchiveCount(container), '赛马 awaiting 必须拦归档').toBeGreaterThan(0);
    await act(async () => root?.unmount());
    container.innerHTML = '';

    useRaceStore.setState({
      races: {
        r3: activityRace({ id: 'r3', host: 's5', stage: 'building', interrupted: true, updatedAt: 300 }),
      },
    });
    root = await mountSidebar(container);
    expect(disabledArchiveCount(container), '赛马 interrupted 不拦归档').toBe(0);
  });
});
