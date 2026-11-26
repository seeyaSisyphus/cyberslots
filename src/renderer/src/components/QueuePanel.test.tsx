// @vitest-environment jsdom
/**
 * QueuePanel 单测：纯批注排队项（text='' + selections）在折叠摘要与展开行均有可读文案。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, ChatSelection } from '@shared/types';
import { translate } from '../i18n';
import { useChatStore, type QueuedMessage } from '../store/chatStore';
import { QueuePanel } from './QueuePanel';

const SID = 's-queue-ann';
const roots: Root[] = [];

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
  useChatStore.setState({ queues: {}, sessions: [] });
});

async function mountQueue(queue: QueuedMessage[], onViewSelection = vi.fn()): Promise<HTMLDivElement> {
  await act(async () => {
    useChatStore.setState({
      settings: { language: 'zh' } as unknown as AppSettings,
      sessions: [
        {
          id: SID,
          engine: 'claude',
          title: 't',
          cwd: '/tmp',
          chatMode: 'work',
          modelId: 'default',
          permissionMode: 'default',
          planMode: false,
          status: 'running',
          createdAt: 0,
          updatedAt: 0,
          pinned: false,
        },
      ],
      queues: { [SID]: queue },
    });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<QueuePanel sessionId={SID} onEditItem={vi.fn()} onViewSelection={onViewSelection} />);
  });
  return host;
}

describe('QueuePanel 批注排队展示', () => {
  it('单条与多条纯批注排队项展示可读摘要与批注数量徽标', async () => {
    const sel1: ChatSelection = {
      id: 'a1',
      kind: 'annotation',
      instruction: '把主按钮改成金黄色',
      url: 'http://localhost:5173',
    };
    const sel2: ChatSelection = {
      id: 'a2',
      kind: 'annotation',
      instruction: '缩小卡片圆角',
      url: 'http://localhost:5173',
    };

    const onView = vi.fn();
    const hostSingle = await mountQueue([{ id: 'q1', text: '', selections: [sel1] }], onView);
    expect(hostSingle.textContent).toContain('🔖');
    expect(hostSingle.textContent).toContain(translate('annChipLabel', { text: '把主按钮改成金黄色' }));

    const refBtn = Array.from(hostSingle.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(translate('selRefs')),
    );
    expect(refBtn).toBeTruthy();
    await act(async () => {
      refBtn!.click();
    });
    expect(onView).toHaveBeenCalledWith([sel1]);

    const hostMulti = await mountQueue([{ id: 'q2', text: '', selections: [sel1, sel2] }]);
    expect(hostMulti.textContent).toContain(
      translate('webAnnSummaryMulti', { n: 2, first: '把主按钮改成金黄色' }),
    );
  });
});
