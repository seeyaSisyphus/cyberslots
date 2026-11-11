// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import type { SessionMeta } from '@shared/types';

import { RowIndicator } from './Sidebar';
import { useChatStore } from '../store/chatStore';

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

async function render(meta: SessionMeta): Promise<string> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<RowIndicator meta={meta} raceHint={null} />);
  });
  return host.innerHTML;
}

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
});
