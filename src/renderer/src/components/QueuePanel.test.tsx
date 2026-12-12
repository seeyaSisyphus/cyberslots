// @vitest-environment jsdom
/**
 * QueuePanel 单测：纯批注排队项（text='' + selections）在折叠摘要与展开行均有可读文案。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, ChatSelection } from '@shared/types';
import { translate } from '../i18n';
import { useChatStore, type QueuedMessage } from '../store/chatStore';
import { resetInteractionStateForTest } from '../store/interactionStateStore';
import { QueuePanel } from './QueuePanel';

const SID = 's-queue-ann';
const roots: Root[] = [];

beforeEach(() => {
  // 展开偏好落在 Zustand（跨用例保留），逐用例清账。
  resetInteractionStateForTest();
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
  useChatStore.setState({ queues: {}, sessions: [] });
  resetInteractionStateForTest();
});

async function mountQueue(
  queue: QueuedMessage[],
  onViewSelection = vi.fn(),
  sessionId = SID,
  onEditItem: (item: QueuedMessage) => void = vi.fn(),
): Promise<HTMLDivElement> {
  await act(async () => {
    useChatStore.setState({
      settings: { language: 'zh' } as unknown as AppSettings,
      sessions: [
        {
          id: sessionId,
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
      queues: { [sessionId]: queue },
    });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<QueuePanel sessionId={sessionId} onEditItem={onEditItem} onViewSelection={onViewSelection} />);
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
    expect(refBtn!.className).toContain('queue-meta');
    expect(refBtn!.className).not.toContain('hidden');
    expect(hostSingle.firstElementChild!.className).toContain('queue-rail-shell');
    await act(async () => {
      refBtn!.click();
    });
    expect(onView).toHaveBeenCalledWith([sel1]);

    const hostMulti = await mountQueue([{ id: 'q2', text: '', selections: [sel1, sel2] }]);
    expect(hostMulti.textContent).toContain(
      translate('webAnnSummaryMulti', { n: 2, first: '把主按钮改成金黄色' }),
    );
  });

  it('调试数据排队项展示 4 类 webDebugCard 摘要而非原始报告，且隐藏编辑钮（普通项保留编辑钮）', async () => {
    const host = await mountQueue([
      {
        id: 'q-net',
        text: 'RAW_NETWORK_REPORT_SHOULD_NOT_SHOW',
        webDebugCard: {
          kind: 'network',
          url: 'https://demo-app.example.com/ui',
          n: 22,
          prompt: '查监控点数据',
        },
      },
      {
        id: 'q-con',
        text: 'RAW_CONSOLE_REPORT',
        webDebugCard: { kind: 'console', url: 'https://demo-app.example.com/ui', n: 3 },
      },
      {
        id: 'q-sto',
        text: 'RAW_STORAGE_REPORT',
        webDebugCard: { kind: 'storage', url: 'https://demo-app.example.com/ui', n: 4 },
      },
      {
        id: 'q-mix',
        text: 'RAW_MIXED_REPORT',
        webDebugCard: { kind: 'mixed', url: 'https://demo-app.example.com/ui', n: 7, prompt: '联合排查' },
      },
      {
        id: 'q-plain',
        text: '普通排队消息',
      },
    ]);
    expect(host.textContent).toContain('网络 · 22 条 · 查监控点数据');
    expect(host.textContent).toContain('控制台 · 3 条');
    expect(host.textContent).toContain('存储 · 4 条');
    expect(host.textContent).toContain('Console+Network · 7 条 · 联合排查');
    expect(host.textContent).not.toContain('RAW_NETWORK_REPORT_SHOULD_NOT_SHOW');
    expect(host.textContent).not.toContain('RAW_CONSOLE_REPORT');
    // 只有普通排队项显示编辑钮，4 条调试卡均不渲染编辑钮（防回填剥离 webDebugCard）
    const editBtns = host.querySelectorAll(`button[aria-label="${translate('queueEdit')}"]`);
    expect(editBtns).toHaveLength(1);
  });

  it('排队项展开与折叠摘要均展开行内 ⟦SL:id⟧ 胶囊（不暴露裸标记）', async () => {
    const host = await mountQueue([
      {
        id: 'q-sl',
        text: 'Compare ⟦SL:sl_1⟧ now',
        sessionLinks: [
          { id: 'sl_1', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
        ],
      },
    ]);
    expect(host.textContent).toContain('Compare [📖 Auth] now');
    expect(host.textContent).not.toContain('⟦SL:');

    // 折叠后摘要栏同样展示可读胶囊
    const toggleBtn = host.querySelector('button');
    await act(async () => {
      toggleBtn?.click();
    });
    expect(host.textContent).toContain('Compare [📖 Auth] now');
    expect(host.textContent).not.toContain('⟦SL:');

    // 移动端同步队列仅携带 standalone sessionLinks（正文无 ⟦SL:id⟧）时，队列行同样展示引用目标
    const mobHost = await mountQueue([
      {
        id: 'q-sl-mob',
        text: 'Check this',
        sessionLinks: [
          { id: 'sl_mob', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
        ],
      },
    ]);
    expect(mobHost.textContent).toContain('📖 Auth Check this');
  });

  it('新增队列项只在用户已位于队尾时跟随，阅读较早条目时不抢滚动位置', async () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ id: `q-tail-${i}`, text: `队列 ${i + 1}` }));
    const host = await mountQueue(items);
    const list = host.querySelector<HTMLElement>('[data-queue-scroll]')!;
    let scrollHeight = 1120;
    Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => scrollHeight });
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 172 });

    list.scrollTop = 0;
    await act(async () => {
      list.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    scrollHeight += 28;
    await act(async () => {
      useChatStore.setState({ queues: { [SID]: [...items, { id: 'q-tail-40', text: '队尾 41' }] } });
    });
    expect(list.scrollTop).toBe(0);

    list.scrollTop = scrollHeight - 172;
    await act(async () => {
      list.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    scrollHeight += 28;
    await act(async () => {
      useChatStore.setState({
        queues: {
          [SID]: [...items, { id: 'q-tail-40', text: '队尾 41' }, { id: 'q-tail-41', text: '队尾 42' }],
        },
      });
    });
    expect(list.scrollTop).toBe(scrollHeight);
  });
});

describe('QueuePanel 溢出列表操作', () => {
  it('40 条时跨屏拖拽与末条编辑、删除、steer 仍使用原始条目和索引', async () => {
    const originalActions = {
      moveQueued: useChatStore.getState().moveQueued,
      removeQueued: useChatStore.getState().removeQueued,
      steerQueued: useChatStore.getState().steerQueued,
    };
    const moveSpy = vi.fn();
    const removeSpy = vi.fn();
    const steerSpy = vi.fn().mockResolvedValue('head');
    const onEdit = vi.fn();
    try {
      useChatStore.setState({ moveQueued: moveSpy, removeQueued: removeSpy, steerQueued: steerSpy });
      const items = Array.from({ length: 40 }, (_, i) => ({ id: `q-actions-${i}`, text: `操作 ${i + 1}` }));
      const host = await mountQueue(items, undefined, SID, onEdit);
      const rows = host.querySelectorAll<HTMLElement>('.queue-row-in');
      expect(rows).toHaveLength(40);
      const last = rows[39]!;

      await act(async () => {
        rows[0]!.dispatchEvent(new MouseEvent('dragstart', { bubbles: true }));
        last.dispatchEvent(new MouseEvent('dragover', { bubbles: true, cancelable: true }));
        last.dispatchEvent(new MouseEvent('drop', { bubbles: true }));
      });
      expect(moveSpy).toHaveBeenCalledWith(SID, 0, 39);

      await act(async () => {
        last.querySelector<HTMLButtonElement>(`button[aria-label="${translate('queueEdit')}"]`)!.click();
        last.querySelector<HTMLButtonElement>(`button[aria-label="${translate('remove')}"]`)!.click();
        last.querySelector<HTMLButtonElement>(`button[aria-label="${translate('queueSteer')}"]`)!.click();
      });
      expect(onEdit).toHaveBeenCalledWith(items[39]);
      expect(removeSpy).toHaveBeenCalledWith(SID, 'q-actions-39');
      expect(steerSpy).toHaveBeenCalledWith(SID, 'q-actions-39');
    } finally {
      useChatStore.setState(originalActions);
    }
  });
});

describe('QueuePanel 展开态持久化', () => {
  const header = (host: HTMLElement): HTMLButtonElement =>
    host.querySelector('[data-rail-header] button') as HTMLButtonElement;

  it('默认展开；手动收起后新增/清空再入队都保持收起，重挂载仍收起', async () => {
    const host = await mountQueue([{ id: 'q1', text: '一' }]);
    expect(header(host).getAttribute('aria-expanded')).toBe('true');

    await act(async () => header(host).click());
    expect(header(host).getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      useChatStore.setState({
        queues: { [SID]: [{ id: 'q1', text: '一' }, { id: 'q2', text: '二' }] },
      });
    });
    expect(header(host).getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      useChatStore.setState({ queues: { [SID]: [] } });
    });
    await act(async () => {
      useChatStore.setState({ queues: { [SID]: [{ id: 'q3', text: '三' }] } });
    });
    expect(header(host).getAttribute('aria-expanded')).toBe('false');

    const remounted = await mountQueue([{ id: 'q4', text: '四' }]);
    expect(header(remounted).getAttribute('aria-expanded')).toBe('false');
  });

  it('A/B 会话展开态互相隔离', async () => {
    const hostA = await mountQueue([{ id: 'qa', text: 'A' }], undefined, 's-queue-a');
    await act(async () => header(hostA).click());
    expect(header(hostA).getAttribute('aria-expanded')).toBe('false');

    const hostB = await mountQueue([{ id: 'qb', text: 'B' }], undefined, 's-queue-b');
    expect(header(hostB).getAttribute('aria-expanded')).toBe('true');
  });
});
