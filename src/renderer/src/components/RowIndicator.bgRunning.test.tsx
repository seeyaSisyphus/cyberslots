// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import type { SessionMeta } from '@shared/types';

import { RowIndicator } from './Sidebar';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useXAgentStore } from '../store/xagentStore';
import { activityRace } from '../../../../test/sessionActivityHookFixture';

const meta = (patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's1',
  engine: 'kimi',
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...patch,
});

/** 直接单测 RowIndicator：会话必须存在于 store（统一裁决读的是 store 事实，
 *  不能靠 props 旁路）；旧 raceHint/dispatching 仅作历史直调兼容。 */
async function render(session: SessionMeta): Promise<string> {
  useChatStore.setState({ sessions: [session] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<RowIndicator meta={session} />);
  });
  const html = host.innerHTML;
  await act(async () => root.unmount());
  host.remove();
  return html;
}

beforeEach(() => {
  useChatStore.setState({ sessions: [], ui: {}, sending: {}, dispatching: {} });
  useRaceStore.setState({ races: {} });
  useXAgentStore.setState({ parentSignals: {} });
});

describe('RowIndicator · 后台任务进行中（与总控台/手机同口径）', () => {
  it('回合已收尾但后台任务存活（status=idle + bgPending）→ 品牌 spinner', async () => {
    useChatStore.setState({ ui: { s1: { bgPending: { alive: 1, pending: 0 } } } as never });
    const html = await render(meta({ status: 'idle' }));
    expect(html).toContain('brand-sparkle');
  });

  it('running 状态 → 品牌 spinner（与总控台/手机同口径）', async () => {
    useChatStore.setState({ ui: {} as never });
    const html = await render(meta({ status: 'running' }));
    expect(html).toContain('brand-sparkle');
  });

  it('引擎预热（starting）+ 后台任务存活 → 仍显示 spinner（2026-11-11 侧栏缺 loading 的回归锚点）', async () => {
    useChatStore.setState({ ui: { s1: { bgPending: { alive: 1, pending: 0 } } } as never });
    const html = await render(meta({ status: 'starting' }));
    expect(html).toContain('brand-sparkle');
  });

  it('引擎预热但无后台任务 → 仍是相对时间（不误报进行中）', async () => {
    useChatStore.setState({ ui: { s1: { bgPending: { alive: 0, pending: 0 } } } as never });
    const html = await render(meta({ status: 'starting' }));
    expect(html).not.toContain('brand-sparkle');
    expect(html.trim().length).toBeGreaterThan(0);
  });

  it('宿主赛马 planning/building 运行中 → 品牌 spinner（displayPhase=running, source=race）', async () => {
    useRaceStore.setState({
      races: {
        rp: activityRace({ id: 'rp', host: 's1', stage: 'planning', updatedAt: 100 }),
      },
    });
    expect(await render(meta({ status: 'idle' }))).toContain('brand-sparkle');

    useRaceStore.setState({
      races: {
        rb: activityRace({ id: 'rb', host: 's1', stage: 'building', updatedAt: 200 }),
      },
    });
    expect(await render(meta({ status: 'idle' }))).toContain('brand-sparkle');
  });

  it('赛马 waitingDecision → 黄问号且不显示 spinner', async () => {
    useRaceStore.setState({
      races: {
        ra: activityRace({
          id: 'ra',
          host: 's1',
          stage: 'judging',
          awaitingDecision: true,
          updatedAt: 300,
        }),
      },
    });
    const html = await render(meta({ status: 'idle' }));
    expect(html).toContain('animate-pulse');
    expect(html).not.toContain('brand-sparkle');
  });

  it('赛马 interrupted → 琥珀点（独立相位），不显示 spinner', async () => {
    useRaceStore.setState({
      races: {
        ri: activityRace({
          id: 'ri',
          host: 's1',
          stage: 'building',
          interrupted: true,
          updatedAt: 400,
        }),
      },
    });
    const html = await render(meta({ status: 'idle' }));
    expect(html).toContain('bg-warn');
    expect(html).not.toContain('brand-sparkle');
  });
});
